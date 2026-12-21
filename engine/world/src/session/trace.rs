//! Live traces use a wall-clock window even while paused. Recording samples
//! travel with the UI publications and carry the editor's recording epoch.
use super::{Duration, Instant, Output, Run, Value, json};

#[derive(Default)]
pub(super) struct Monitor {
    pub(super) watch: Option<Value>,
    live: Option<(Value, Instant)>,
}

impl<P: Output> Run<P> {
    /// A live trace belongs to one controller. A recording keeps its watch
    /// selection across attachments, with fresh readers for the new arena.
    pub(super) fn stop_traces(&mut self) -> Result<(), String> {
        self.finish_trace(true)?;
        self.drain_scans(true)
    }

    pub(super) fn record_watch(&mut self, msg: Value) -> Result<(), String> {
        self.drain_scans(true)?;
        let names: Vec<String> =
            serde_json::from_value(msg["names"].clone()).map_err(|e| e.to_string())?;
        if names.is_empty() {
            self.monitor.watch = None;
        } else {
            if self.world.has_plc() && !self.world.start_trace(names, true) {
                let t = self.time();
                P::post(
                    json!({"type":"scanChanges","epoch":msg["epoch"],"delta":{"from":t,"to":t,"changes":[],"unavailable":true}}),
                )?;
            }
            self.monitor.watch = Some(msg);
        }
        Ok(())
    }

    pub(super) fn drain_scans(&mut self, stop: bool) -> Result<(), String> {
        if let Some(watch) = &self.monitor.watch
            && let Some(delta) = self.world.drain_scans(stop)
        {
            P::post(json!({"type":"scanChanges","epoch":watch["epoch"],"delta":delta}))?;
        }
        Ok(())
    }

    pub(super) fn trace_tags(&mut self, msg: &Value) -> Result<(), String> {
        let fail = |reason: &str| {
            P::post(json!({"type":"traced","seq":msg["seq"],"result":{"error":reason}}))
        };
        if !self.world.has_plc() {
            return fail("No running PLC program");
        }
        if self.monitor.live.is_some() {
            return fail("A PLC trace is already running");
        }
        let names: Vec<String> = serde_json::from_value(msg["names"].clone()).unwrap_or_default();
        let seconds = msg["seconds"].as_f64().unwrap_or(0.);
        if !(1..=64).contains(&names.len()) || seconds <= 0. || seconds > 30. {
            return fail("Choose 1 to 64 PLC variables and a trace duration of at most 30 seconds");
        }
        if !self.world.start_trace(names, false) {
            return fail("Cannot trace this selection. Try fewer variables or shorter names.");
        }
        self.monitor.live = Some((
            msg["seq"].clone(),
            Instant::now() + Duration::from_secs_f64(seconds),
        ));
        Ok(())
    }

    pub(super) fn trace_wait(&mut self, timeout: Duration) -> Result<Duration, String> {
        if let Some((_, until)) = self.monitor.live {
            let left = until.saturating_duration_since(Instant::now());
            if !left.is_zero() {
                return Ok(timeout.min(left));
            }
            self.finish_trace(false)?;
        }
        Ok(timeout)
    }

    pub(super) fn finish_trace(&mut self, stopped: bool) -> Result<(), String> {
        if let Some((seq, _)) = self.monitor.live.take() {
            let mut result = self
                .world
                .finish_trace()
                .unwrap_or_else(|| json!({"error":"The PLC could not return the trace"}));
            result["to"] = self.time().into();
            if stopped {
                result["stopped"] =
                    "The program stopped or was replaced before the window ended".into();
            }
            P::post(json!({"type":"traced","seq":seq,"result":result}))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::{
        World,
        session::{Output, Session},
    };
    use serde_json::{Value, json};
    use std::cell::RefCell;

    thread_local! {
        static REPLIES: RefCell<Vec<Value>> = const { RefCell::new(Vec::new()) };
    }

    struct Capture;

    impl Output for Capture {
        const NATIVE: bool = false;

        fn catalog(&self) -> &[u8] {
            &[]
        }

        fn send(header: &Value, _: &[f32], _: &[&[u8]]) -> Result<(), String> {
            if matches!(
                header["type"].as_str(),
                Some(
                    "traced"
                        | "scanChanges"
                        | "tagChanges"
                        | "requiresHost"
                        | "runLog"
                        | "plcFault"
                )
            ) {
                REPLIES.with_borrow_mut(|replies| replies.push(header.clone()));
            }
            Ok(())
        }

        fn stop(&mut self) {}
        fn track_drives(&mut self, _: &World) {}
        fn sample(&mut self, _: &World, _: bool) -> Result<u32, String> {
            Ok(0)
        }

        fn tick(
            &mut self,
            _: &World,
            _: bool,
            _: bool,
        ) -> Result<Option<(Value, Vec<f32>)>, String> {
            Ok(None)
        }
    }

    #[test]
    fn handoff_delivers_pending_tags_once_before_the_checkpoint() {
        for engine_requested in [false, true] {
            let mut session = Session::start(
                json!({"type":"init","plan":crate::tests::factory(),"recordInputs":true,
                    "commands":[{"type":"setPaused","paused":true}]}),
                false,
                Capture,
            )
            .unwrap();
            // Capture.tick declines UI frames, so both changes are pending.
            for pulse in [true, false] {
                session
                    .command(json!({"type":"setTags","tags":{"Pulse":pulse}}))
                    .unwrap();
                session.command(json!({"type":"step","steps":1})).unwrap();
                session.pump().unwrap();
            }
            if engine_requested {
                session.run.transfer().unwrap();
            }
            session.command(json!({"type":"handoff","seq":3})).unwrap();
            let replies = REPLIES.take();
            assert_eq!(replies.len(), if engine_requested { 3 } else { 2 });
            assert_eq!(
                replies[0],
                json!({"type":"tagChanges","changes":[
                    {"t":0., "tag":"Pulse", "value":true},
                    {"t":1./60., "tag":"Pulse", "value":false}
                ]})
            );
            if engine_requested {
                assert_eq!(replies[1]["type"], "requiresHost");
            }
            let checkpoint = replies.last().unwrap();
            assert_eq!(checkpoint["type"], "runLog");
            assert_eq!(checkpoint["log"]["end"], 2);
            assert!(session.run.tags.is_none());
        }
    }

    #[test]
    fn tag_history_retains_intermediate_pulses_and_link_precedence() {
        use oip_runtime::{Host, Phase};
        let mut plan = crate::tests::factory();
        plan["plc"] = json!({
            "hz":60, "periodSec":1. / 60.,
            "source":"VAR_OUTPUT Pulse : BOOL; END_VAR Pulse := NOT Pulse;"
        });
        let mut session = Session::start(
            json!({"type":"init","plan":plan,"recordInputs":true}),
            false,
            Capture,
        )
        .unwrap();
        let tick = |session: &mut Session<Capture>| {
            session.run.call(Phase::Begin, 0., 0.).unwrap();
        };
        let drain = |session: &mut Session<Capture>| {
            session
                .run
                .tags
                .as_mut()
                .unwrap()
                .drain()
                .unwrap_or_else(|| json!([]))
        };
        tick(&mut session);
        assert_eq!(drain(&mut session), json!([]));
        tick(&mut session);
        tick(&mut session);
        assert_eq!(
            drain(&mut session),
            json!([
                {"t":1./60., "tag":"Pulse", "value":true},
                {"t":2./60., "tag":"Pulse", "value":false}
            ])
        );
        session
            .command(json!({"type":"setTags", "tags":{"Text":"hello","Pulse":false}}))
            .unwrap();
        tick(&mut session);
        assert_eq!(
            drain(&mut session),
            json!([{"t":3./60., "tag":"Text","value":"hello"}])
        );
        session
            .command(json!({"type":"setTags", "tags":{"Pulse":false, "Text":"world"}}))
            .unwrap();
        tick(&mut session);
        assert_eq!(
            drain(&mut session),
            json!([{"t":4./60., "tag":"Text","value":"world"}])
        );
        session
            .command(json!({"type":"setTags","tags":{}}))
            .unwrap();
        tick(&mut session);
        assert_eq!(
            drain(&mut session),
            json!([{"t":5./60., "tag":"Pulse","value":true}])
        );
        let record = |on| json!({"type":"recordWatch","recordTags":on,"epoch":1,"names":[]});
        session.command(record(false)).unwrap();
        assert!(session.run.tags.is_none());
        tick(&mut session);
        session.command(record(true)).unwrap();
        assert_eq!(
            REPLIES.take()[0]["changes"],
            json!([{"t":7./60., "tag":"Pulse","value":false}])
        );
    }

    #[test]
    fn controller_history_starts_at_each_members_first_release() {
        use oip_runtime::{Host, Phase};
        let mut plan = crate::tests::factory();
        plan["hz"] = 100.into();
        plan["plc"] = json!({"hz":100,"members":[
            {"controller":null,"hz":100,"periodSec":0.04,"source":"VAR_OUTPUT Slow : BOOL; END_VAR"},
            {"controller":"Peer","hz":100,"periodSec":0.01,"source":"VAR_OUTPUT Fast : BOOL; END_VAR Fast := TRUE;"}
        ]});
        let mut session = Session::start(
            json!({"type":"init","plan":plan,"recordInputs":true}),
            false,
            Capture,
        )
        .unwrap();
        for _ in 0..8 {
            session.run.call(Phase::Begin, 0., 0.).unwrap();
        }
        assert_eq!(
            session.run.tags.as_mut().unwrap().drain().unwrap(),
            json!([
                {"t":0.01, "tag":"Peer::Fast", "value":true},
                {"t":0.04, "tag":"Slow", "value":false}
            ])
        );
    }

    #[test]
    fn wide_writer_history_flushes_in_order_and_only_repeats_changed_cells() {
        use oip_runtime::{Host, Phase};
        let mut session = Session::start(
            json!({"type":"init","plan":crate::tests::factory()}),
            false,
            Capture,
        )
        .unwrap();
        assert!(session.run.tags.is_none());
        session
            .command(json!({"type":"recordWatch","names":[],"recordTags":true}))
            .unwrap();
        let tick = |session: &mut Session<Capture>| {
            session.run.call(Phase::Begin, 0., 0.).unwrap();
        };
        let row = &mut session.run.world.parts[0].frame.tags;
        row.extend((0..20_000).map(|i| (format!("Lamp[{i}]"), Value::Bool(false))));
        tick(&mut session);
        let early = REPLIES.take();
        let mut rows: Vec<_> = early
            .iter()
            .flat_map(|m| m["changes"].as_array().unwrap())
            .collect();
        assert!(!rows.is_empty());
        assert!(rows.len() < 20_000);
        let last = session.run.tags.as_mut().unwrap().drain().unwrap();
        rows.extend(last.as_array().unwrap());
        assert_eq!(rows.len(), 20_000);
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row["tag"], format!("Lamp[{i}]"));
            assert_eq!(row["part"], "floor");
            assert_eq!(row["value"], false);
        }
        tick(&mut session);
        assert!(session.run.tags.as_mut().unwrap().drain().is_none());
        session.run.world.parts[0].frame.tags["Lamp[9999]"] = true.into();
        tick(&mut session);
        let changes = session.run.tags.as_mut().unwrap().drain().unwrap();
        assert_eq!(
            changes,
            json!([{"t":2./60., "tag":"Lamp[9999]", "value":true, "part":"floor"}])
        );
    }

    #[test]
    fn main_scan_trap_freezes_the_last_completed_tick_and_only_detaches_the_controller() {
        let source = "VAR d : INT; q : INT; END_VAR\nq := DIV(10, d);";
        let mut plan = crate::tests::factory();
        plan["plc"] = json!({"hz":60, "periodSec":0.01, "source":source});
        let mut headless = World::from_plan(plan.clone()).unwrap();
        headless.step().unwrap();
        let (last_world, _) = headless.hashes().unwrap();
        assert_eq!(
            headless.step().unwrap_err(),
            "PLC scan failed: division by zero (line 2, column 6)"
        );
        for boundary in [
            json!(null),
            json!({"type":"writePlcVars","values":{"d":2}}),
            json!({"type":"rebindProgram","wired":{"inputs":[],"outputs":[]}}),
            json!({"type":"applyProgram","source":source.replace("10","20")}),
        ] {
            let mut session = Session::start(
                json!({"type":"init","plan":plan,"recordInputs":true,
                    "commands":[
                        {"type":"runProgram","runs":[{"controller":null,"source":source,"periodSec":0.01}]},
                        {"type":"setPaused","paused":true}
                    ]}),
                false,
                Capture,
            ).unwrap();
            session.command(json!({"type":"step","steps":1})).unwrap();
            session.pump().unwrap();
            assert!(session.run.world.has_plc());
            assert!(REPLIES.take().is_empty());
            session
                .command(json!({"type":"traceTags","names":["q"],"seq":7,"seconds":10}))
                .unwrap();
            if !boundary.is_null() {
                session.command(boundary).unwrap();
                assert!(!session.run.world.has_plc());
            }
            for _ in 0..3 {
                session.command(json!({"type":"step","steps":1})).unwrap();
                session.pump().unwrap();
            }
            let replies = REPLIES.take();
            assert_eq!(replies.len(), 2, "{replies:?}");
            assert!(replies[0]["result"]["stopped"].is_string());
            assert_eq!(
                replies[1],
                json!({
                    "type":"plcFault", "message":"division by zero", "line":2, "col":6,
                    "offset":source.find("DIV").unwrap()
                })
            );
            assert!(!session.run.world.has_plc());
            assert_eq!(session.run.world.steps(), 4);
            let log = session.run.frozen.as_ref().unwrap();
            assert_eq!(log["cutoff"], "fault");
            assert!(log["cutoffMessage"].as_str().unwrap().contains("(line "));
            assert_eq!(log["end"], 1);
            assert_eq!(log["finalWorld"], last_world);
            assert_eq!(log["inputs"].as_array().unwrap().len(), 1);
            assert_eq!(
                session.run.inputs[1],
                json!({"step":1,"input":{"type":"stopProgram"}})
            );
            session.command(json!({"type":"runProgram","runs":[{
                "controller":null,"source":source.replace("d : INT;","d : INT := 2;"),"periodSec":0.01
            }]})).unwrap();
            session.command(json!({"type":"step","steps":1})).unwrap();
            session.pump().unwrap();
            assert!(session.run.world.has_plc());
            assert!(REPLIES.take().is_empty());
        }
    }

    #[test]
    fn a_prebound_plc_accepts_commands_only_after_the_attachment() {
        let source = "VAR Count : DINT; END_VAR Count := Count + 1;";
        let mut plan = crate::tests::factory();
        plan["plc"] = json!({"hz":60, "periodSec":0.01, "source":source});
        let attach = json!({"type":"runProgram","runs":[{"controller":null,"source":source}]});
        let force = json!({"type":"setForces","forces":{"Count":17}});
        let run = |commands: Value| {
            let mut session = Session::start(
                json!({"type":"init","plan":plan,"recordInputs":true,"commands":commands}),
                false,
                Capture,
            )
            .unwrap();
            let run = &mut session.run;
            for _ in 0..6 {
                run.world.step().unwrap();
            }
            assert_eq!(run.inputs.len(), commands.as_array().unwrap().len());
            run.world.hashes().unwrap().1.unwrap()
        };
        let plain = run(json!([attach]));
        let forced = run(json!([attach, force]));
        assert_ne!(plain, forced);
        assert_eq!(run(json!([force, attach])), plain);
        assert_eq!(run(json!([force])), forced);
    }

    #[test]
    fn attachment_budget_counts_only_the_replayable_input() {
        let logged = json!({"type":"runProgram","runs":[{
            "controller":null, "source":"VAR n : DINT; END_VAR n := n + 1;",
            "periodSec":0.01, "wired":{"inputs":[],"outputs":[]}
        }]});
        let mut attach = logged.clone();
        attach["nativePorts"] = json!({"inputs":[],"outputs":[],"aliases":{}});
        let mut session = Session::start(
            json!({"type":"init","plan":crate::tests::factory(),"recordInputs":true,
                "commands":[attach.clone()]}),
            false,
            Capture,
        )
        .unwrap();
        session.command(attach).unwrap();
        assert_eq!(session.run.inputs.len(), 2);
        for entry in &session.run.inputs {
            assert_eq!(entry["input"], logged);
        }
        let bytes = 2 * crate::input_bytes(&logged);
        assert!(session.run.history.fits(1, bytes + 1));
        assert!(!session.run.history.fits(1, bytes));
    }

    #[test]
    fn external_images_keep_their_original_recording_charge_and_cutoff() {
        let mut session = Session::start(
            json!({"type":"init","plan":crate::tests::factory(),"recordInputs":true}),
            false,
            Capture,
        )
        .unwrap();
        let tags: crate::Tags = (0..10_000)
            .map(|i| (format!("Remote::Drive[{i}]"), json!(i)))
            .collect();
        let first = json!({"type":"setTags","tags":tags});
        let mut next = first.clone();
        next["tags"]["Remote::Drive[9999]"] = json!(-7);
        session.command(first.clone()).unwrap();
        session.command(first.clone()).unwrap();
        session.run.world.step().unwrap();
        session.command(next.clone()).unwrap();
        let bytes = 2 * crate::input_bytes(&first) + crate::input_bytes(&next);
        assert!(session.run.history.fits(1, bytes + 1));
        assert!(!session.run.history.fits(1, bytes));
        let compact = &session.run.inputs;
        assert_eq!(compact[1]["tagPatch"], true);
        assert_eq!(
            compact[2]["tagPatch"],
            json!({"set":{"Remote::Drive[9999]":-7}})
        );
        assert!(serde_json::to_vec(&compact[1..]).unwrap().len() < 256);
        session.command(json!({"type":"endCapture"})).unwrap();
        session.command(first.clone()).unwrap();
        let saved = session.run.frozen.as_ref().unwrap();
        assert_eq!(saved["end"], 1);
        assert_eq!(saved["cutoff"], "disabled");
        assert_eq!(
            saved["inputs"],
            json!([
                {"step":0,"input":first},{"step":0,"input":first},{"step":1,"input":next}
            ])
        );
        let (handoff, _) = session.run.snapshot().unwrap();
        assert_eq!(
            handoff["inputs"][3]["tagPatch"]["set"]["Remote::Drive[9999]"],
            9999
        );
    }

    #[test]
    fn recording_follows_attachments_and_live_traces_end_with_their_program() {
        let mut session = Session::start(
            json!({"type":"init","plan":crate::tests::factory(),"commands":[
                {"type":"recordWatch","names":["Counts[-1]"],"epoch":17}
            ]}),
            false,
            Capture,
        )
        .unwrap();
        let attach = |n: u32| {
            json!({"type":"runProgram","runs":[{
                "controller":null, "periodSec":0.01,
                "source":format!("VAR Counts : ARRAY[-1..1] OF DINT; END_VAR Counts[-1] := Counts[-1] + {n};")
            }]})
        };
        session.command(attach(1)).unwrap();
        for n in 1..=3 {
            session
                .command(json!({
                    "type":"traceTags","names":["Counts[-1]"],"seq":n,"seconds":10
                }))
                .unwrap();
            // Replace the program before the next publication can drain its scans.
            session.run.world.step().unwrap();
            session.run.world.step().unwrap();
            if n == 1 {
                session.command(attach(2)).unwrap();
            } else {
                session.command(json!({"type":"stopProgram"})).unwrap();
            }
            let replies = REPLIES.take();
            assert_eq!(replies.len(), 2);
            let trace = &replies[0];
            assert_eq!(trace["seq"], n);
            assert!(trace["result"]["stopped"].is_string());
            let recording = &replies[1];
            assert_eq!(recording["epoch"], 17);
            for batch in [&trace["result"], &recording["delta"]] {
                assert_eq!(batch["initial"]["Counts[-1]"], 0.);
                assert_eq!(batch["changes"][0]["tag"], "Counts[-1]");
                assert_eq!(batch["changes"][0]["value"], f64::from(n));
            }
            if n == 2 {
                session.command(attach(3)).unwrap();
            }
        }
    }
}
