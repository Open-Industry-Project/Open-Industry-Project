//! Put the running world back at an earlier step of its own recording, then
//! continue from there. The nearest keyframe is restored and the recorded
//! inputs are run again up to the step. A run that does not reach the recorded
//! state goes back to where it was.
use super::{Instant, Output, Run, external::Images, input_code, tags::History};
use crate::{SceneEdits, World, WorldSnapshot, presentation::ReviewMotion, review::apply_input};
use oip_recording::inputs::Mark;
use oip_runtime::Runtime;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;

const KEEP_SHARE: f64 = 0.005;

pub(super) struct Keyframe {
    world: WorldSnapshot,
    edits: Option<SceneEdits>,
    guided_scene: Option<Arc<Value>>,
    drives: ReviewMotion,
    adopted: Vec<String>,
    external: Images,
    mark: Mark,
    /// Inputs, breakpoint settings and program changes before this state.
    inputs: usize,
    breakpoints: usize,
    programs: u32,
}

/// Where the replayed inputs ended, and what they charge to the recording.
struct Reached {
    inputs: usize,
    breakpoints: usize,
    programs: u32,
    external: Images,
    drives: ReviewMotion,
    charges: Vec<(f64, usize, u32)>,
}

/// What a person still held at a step, from the inputs before it.
#[derive(Default)]
struct Held {
    grabbed: BTreeSet<u64>,
    carried: BTreeSet<String>,
    frozen: BTreeSet<String>,
    adopted: BTreeSet<String>,
    walking: bool,
    forces: Value,
}

impl Held {
    fn at(inputs: &[Value]) -> Self {
        fn set<T: Ord>(held: &mut BTreeSet<T>, key: Option<T>, on: bool) {
            if let Some(key) = key {
                if on {
                    held.insert(key);
                } else {
                    held.remove(&key);
                }
            }
        }
        let mut now = Self {
            forces: json!({}),
            ..Default::default()
        };
        for row in inputs {
            let input = &row["input"];
            let part = || input["partId"].as_str().map(str::to_owned);
            match input["type"].as_str().unwrap_or("") {
                "grabBody" => set(&mut now.grabbed, input["bodyId"].as_u64(), true),
                "releaseBody" => set(&mut now.grabbed, input["bodyId"].as_u64(), false),
                "holdBody" => set(&mut now.carried, part(), input["held"] == true),
                "freezeBody" => set(&mut now.frozen, part(), input["frozen"] == true),
                "adopt" => set(&mut now.adopted, part(), true),
                "setPilotBody" => now.walking = !input["position"].is_null(),
                "setForces" => now.forces.clone_from(&input["forces"]),
                _ => {}
            }
        }
        now
    }

    /// The hands that held these are gone, so the bodies are let go.
    fn releases(&self) -> Vec<Value> {
        let mut out = Vec::new();
        for id in &self.grabbed {
            out.push(json!({"type":"releaseBody","bodyId":id}));
        }
        for id in &self.carried {
            out.push(json!({"type":"holdBody","partId":id,"held":false}));
        }
        if self.walking {
            out.push(json!({"type":"setPilotBody","position":null}));
        }
        out
    }
}

/// Part rows by ID, without boxes that belong to the run.
fn authored<'a>(rows: &'a [Value], run: &BTreeSet<String>) -> Vec<(&'a str, &'a Value)> {
    let mut rows: Vec<_> = rows
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?, row)))
        .filter(|(id, _)| !run.contains(*id))
        .collect();
    rows.sort_by_key(|(id, _)| *id);
    rows
}

impl<P: Output> Run<P> {
    fn keyframe(&mut self) -> Result<Keyframe, String> {
        self.motion.track_drives(&self.world);
        Ok(Keyframe {
            world: self.world.snapshot()?,
            edits: self.edits.clone(),
            guided_scene: self.guided_scene.clone(),
            drives: self.motion.drives(),
            adopted: self.adopted.clone(),
            external: self.external.clone(),
            mark: self.history.mark(),
            inputs: self.inputs.len(),
            breakpoints: self.breakpoint_changes.len(),
            programs: self.programs,
        })
    }

    /// Keep a keyframe of this step. A run without one still plays and records.
    /// Copying a large world takes several milliseconds, so the copies are
    /// spaced to stay below KEEP_SHARE of the elapsed time.
    pub(super) fn keep(&mut self) {
        let step = self.world.steps();
        let start = Instant::now();
        if self.keys.contains(step) || self.next_key.is_some_and(|t| start < t) {
            return;
        }
        if let Ok(key) = self.keyframe() {
            self.keys.push(step, key.world.approx_bytes(), key);
        }
        self.next_key = Some(start + start.elapsed().div_f64(KEEP_SHARE));
    }

    fn restore(&mut self, key: &Keyframe) -> Result<(), String> {
        self.world.restore_snapshot(&key.world)?;
        self.edits.clone_from(&key.edits);
        self.guided_scene.clone_from(&key.guided_scene);
        self.adopted.clone_from(&key.adopted);
        Ok(())
    }

    fn scene_rows(&self) -> Option<&[Value]> {
        match (&self.edits, &self.guided_scene) {
            (Some(edits), _) => Some(edits.rows()),
            (None, Some(scene)) => scene["parts"].as_array().map(Vec::as_slice),
            (None, None) => None,
        }
    }

    /// Run the recorded inputs from a keyframe to `step`, publishing nothing.
    fn replay(&mut self, key: &Keyframe, step: u64, expected: &Value) -> Result<Reached, String> {
        self.restore(key)?;
        let mut at = Reached {
            inputs: key.inputs,
            breakpoints: key.breakpoints,
            programs: key.programs,
            external: key.external.clone(),
            drives: key.drives.clone(),
            charges: Vec::new(),
        };
        let checks = self.history.checks_after(key.mark).to_vec();
        let mut checks = checks.iter();
        let mut check = checks.next();
        loop {
            let now = self.world.steps();
            while let Some(change) = self.breakpoint_changes.get(at.breakpoints)
                && change["step"].as_u64().is_some_and(|s| s <= now)
            {
                self.world.configure_breakpoints(&change["config"])?;
                at.breakpoints += 1;
            }
            if now >= step {
                break;
            }
            while let Some(row) = self.inputs.get(at.inputs)
                && row["step"].as_u64().is_some_and(|s| s <= now)
            {
                let input = at.external.complete(row);
                let op = input["type"].as_str().unwrap_or("");
                let code = input_code(op);
                at.charges
                    .push((now as f64, crate::input_bytes(&input), code));
                at.programs += u32::from(matches!(code, 1..=3));
                at.inputs += 1;
                let edit = matches!(op, "update" | "updatePatch");
                // A fixed layout only accepted rows that already matched it.
                let fixed = self.edits.is_none() && self.guided_scene.is_none();
                if !(edit && fixed)
                    && !apply_input(
                        &mut self.world,
                        &mut self.edits,
                        &input,
                        self.guided_scene.as_deref().unwrap_or(&Value::Null),
                        self.motion.catalog(),
                    )?
                {
                    return Err(format!("The recorded {op} was not accepted"));
                }
                if op == "adopt" {
                    self.adopted
                        .extend(input["partId"].as_str().map(str::to_owned));
                } else if op == "update" {
                    self.adopted.clear();
                }
                if !self.world.is_guided() {
                    self.guided_scene = None;
                }
            }
            self.world.step_scene(
                self.guided_scene.as_deref().unwrap_or(&Value::Null),
                self.motion.catalog(),
                &mut self.edits,
            )?;
            if self.world.steps() != now + 1 {
                return Err("The world stopped before the step".into());
            }
            if !self.world.is_guided() {
                self.guided_scene = None;
            }
            at.drives.track(&self.world);
            // Edge, hold and zone state advance. The hits were already reported.
            self.world.check_breakpoints();
            if let Some(&[s, plc, world]) = check
                && s <= (now + 1) as f64
            {
                let (digest, controller) = self.world.hashes()?;
                if f64::from(digest) != world
                    || controller.map(f64::from) != plc.is_finite().then_some(plc)
                {
                    return Err(format!("The run differs from its recording at step {s}"));
                }
                check = checks.next();
            }
        }
        if expected["world"].is_i64() {
            let (digest, controller) = self.world.hashes()?;
            if expected["world"] != digest || expected["plc"] != json!(controller) {
                return Err("The run differs from the replayed step".into());
            }
        }
        Ok(at)
    }

    fn refuse(msg: &Value, reason: &str) -> Result<(), String> {
        P::post(json!({"type":"rewound","seq":msg["seq"],"accepted":false,"reason":reason}))
    }

    pub(super) fn rewind(&mut self, clock: &mut Runtime, msg: &Value) -> Result<(), String> {
        if !self.paused {
            return Self::refuse(msg, "Pause the simulation first");
        }
        let end = match &self.frozen {
            Some(log) => log["end"].as_u64(),
            None => self.recording.then(|| self.world.steps()),
        };
        let Some(step) = msg["step"]
            .as_u64()
            .filter(|&step| step > 0 && end.is_some_and(|end| step <= end))
        else {
            return Self::refuse(msg, "The step is outside the recorded run");
        };
        self.stop_traces()?;
        self.monitor.watch = None;
        if let Some(tags) = &mut self.tags {
            tags.flush::<P>()?;
        }
        self.motion.stop();
        // The running module goes on after a failed replay when its state does not copy.
        let mut parked = None;
        let backup = match self.keyframe() {
            Ok(backup) => backup,
            Err(_) => {
                parked = self.world.plc.as_mut().map(|plc| plc.park());
                self.keyframe()?
            }
        };
        let times = (self.world.physics_time, self.world.plc_time);
        let mut keys = std::mem::take(&mut self.keys);
        let reached = match keys.before(step) {
            Some(key) => self
                .replay(key, step, msg)
                .map(|reached| (reached, key.mark)),
            None => Err("The run has no keyframe before the step".into()),
        };
        // The host's performance counters keep counting.
        (self.world.physics_time, self.world.plc_time) = times;
        let (reached, mark) = match reached {
            Ok(reached) => reached,
            Err(reason) => {
                self.keys = keys;
                self.restore(&backup)?;
                if let (Some(plc), Some(parked)) = (&mut self.world.plc, parked) {
                    plc.unpark(parked);
                }
                return Self::refuse(msg, &reason);
            }
        };
        keys.truncate(step);
        self.keys = keys;
        let checks: Vec<_> = self
            .history
            .checks_after(mark)
            .iter()
            .copied()
            .filter(|check| check[0] <= step as f64)
            .collect();
        self.history.rewind(mark);
        for (at, bytes, code) in reached.charges {
            self.history.commit(at, bytes, code);
        }
        for [at, plc, world] in checks {
            self.history.check(at, plc, world, usize::MAX);
        }
        let dropped = self.inputs.split_off(reached.inputs);
        self.external = reached.external;
        self.programs = reached.programs;
        // Breakpoints belong to the session, so the latest settings stay.
        let settings = self.breakpoint_changes.split_off(reached.breakpoints).pop();
        if let Some(mut settings) = settings {
            self.world.configure_breakpoints(&settings["config"])?;
            settings["step"] = step.into();
            self.breakpoint_changes.push(settings);
        }
        self.world.drain_logged_hits();
        self.hit = None;
        self.published_hit = None;
        self.cutoff = None;
        self.recording = true;
        let disabled = self
            .frozen
            .take()
            .is_some_and(|log| log["cutoff"] == "disabled");
        if self.tags.is_some() {
            self.tags = Some(History::resume::<P>(&self.world, self.scene_revision)?);
        }
        if let Some(io) = &mut self.plc_frames {
            *io = Default::default();
        }
        self.motion.rewind(reached.drives);
        self.last_watch = None;
        self.last_frame = None;
        self.operable_dirty = true;
        clock.rewind(step, self)?;
        let held = Held::at(&self.inputs);
        self.report(msg, &backup, &held, &dropped)?;
        if disabled {
            self.cut("disabled")?;
        }
        for release in held.releases() {
            self.command(clock, release, super::CommandStage::Live)?;
        }
        Ok(())
    }

    /// Tell the editor what the world holds now. The document stays as the
    /// person has it, so an edit made after the step must be sent again.
    fn report(
        &self,
        msg: &Value,
        backup: &Keyframe,
        held: &Held,
        dropped: &[Value],
    ) -> Result<(), String> {
        let world: &World = &self.world;
        let is = |row: &Value, kinds: &[&str]| {
            row["input"]["type"]
                .as_str()
                .is_some_and(|op| kinds.contains(&op))
        };
        // The host names the boxes it added to the scene for this run only.
        let named = msg["run"].as_array().into_iter().flatten();
        let mut run = held.adopted.clone();
        run.extend(named.filter_map(|id| id.as_str().map(str::to_owned)));
        run.extend(
            dropped
                .iter()
                .filter(|row| is(row, &["adopt"]))
                .filter_map(|row| row["input"]["partId"].as_str().map(str::to_owned)),
        );
        let was = match (&backup.edits, &backup.guided_scene) {
            (Some(edits), _) => Some(edits.rows().as_slice()),
            (None, Some(scene)) => scene["parts"].as_array().map(Vec::as_slice),
            (None, None) => None,
        };
        let edited = dropped
            .iter()
            .any(|row| is(row, &["update", "updatePatch"]))
            && match (was, self.scene_rows()) {
                (Some(was), Some(now)) => authored(was, &run) != authored(now, &run),
                _ => true,
            };
        let live = |id: &&String| world.has_live_product(id);
        let rows = self.scene_rows().unwrap_or_default();
        let cargo: Vec<_> = run
            .iter()
            .filter(live)
            .map(|id| {
                let part = rows.iter().find(|row| row["id"] == id.as_str());
                json!({"id":id,"part":part})
            })
            .collect();
        let packages: BTreeSet<_> = dropped
            .iter()
            .filter(|row| is(row, &["reloadPackage"]))
            .filter_map(|row| row["input"]["pkg"]["id"].as_str())
            .collect();
        P::post(json!({
            "type":"rewound", "seq":msg["seq"], "accepted":true, "step":world.steps(),
            "programs":self.programs, "forces":held.forces,
            "frozen":held.frozen.iter().filter(live).collect::<Vec<_>>(),
            "cargo":cargo, "facts":world.events(), "edited":edited, "packages":packages,
            "guided":world.is_guided(), "editable":self.edits.is_some() || self.guided_scene.is_some(),
            "plc":world.has_plc(), "watchInstance":world.watch_instance(),
            "writableScalars":world.writable_scalars(), "writableArrays":world.writable_arrays(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use crate::{
        World,
        presentation::{Presentation, ReviewMotion},
        session::{Output, Session},
    };
    use serde_json::{Value, json};
    use std::cell::RefCell;

    const CATALOG: &[u8] = include_bytes!("../../web/catalog.json");

    thread_local! {
        static REPLIES: RefCell<Vec<Value>> = const { RefCell::new(Vec::new()) };
    }

    #[derive(Default)]
    struct Screen {
        presentation: Presentation,
        layout: u32,
        revision: Option<u64>,
    }

    impl Output for Screen {
        const NATIVE: bool = false;
        fn catalog(&self) -> &[u8] {
            CATALOG
        }
        fn send(header: &Value, _: &[f32], _: &[&[u8]]) -> Result<(), String> {
            REPLIES.with_borrow_mut(|replies| replies.push(header.clone()));
            Ok(())
        }
        fn stop(&mut self) {}
        fn track_drives(&mut self, world: &World) {
            self.presentation.track(world);
        }
        fn drives(&self) -> ReviewMotion {
            self.presentation.drives()
        }
        fn rewind(&mut self, drives: ReviewMotion) {
            self.presentation.rewind(drives);
            self.revision = None;
        }
        fn sample(&mut self, _: &World, _: bool) -> Result<u32, String> {
            Ok(0)
        }
        fn tick(
            &mut self,
            world: &World,
            _: bool,
            _: bool,
        ) -> Result<Option<(Value, Vec<f32>)>, String> {
            self.track_drives(world);
            if self.revision != Some(world.layout_revision()) {
                self.revision = Some(world.layout_revision());
                self.layout += 1;
            }
            let mut header = json!({});
            let poses = self.presentation.emit(world, self.layout, &mut header);
            Ok(Some((header, poses)))
        }
    }

    impl Session<Screen> {
        fn send(&mut self, msg: Value) -> &mut Self {
            self.command(msg).unwrap();
            self
        }
        fn to(&mut self, step: u64) -> &mut Self {
            let steps = step - self.run.world.steps();
            self.send(json!({"type":"step","steps":steps}));
            while self.run.world.steps() < step {
                self.pump().unwrap();
            }
            self
        }
        fn log(&mut self) -> Value {
            REPLIES.take();
            self.send(json!({"type":"readRun","seq":1}));
            REPLIES.take().pop().unwrap()["log"].take()
        }
        /// Every tag change published since the last call.
        fn tags(&mut self) -> Vec<Value> {
            self.pump().unwrap();
            REPLIES
                .take()
                .iter()
                .filter_map(|m| m["tagChanges"].as_array().or(m["changes"].as_array()))
                .flatten()
                .cloned()
                .collect()
        }
        fn rewind_to(&mut self, step: u64, digest: Value) -> Value {
            let mut msg = json!({"type":"rewind","seq":7,"step":step});
            if digest.is_object() {
                msg["world"] = digest["world"].clone();
                msg["plc"] = digest["plc"].clone();
            }
            self.send(msg);
            let replies = REPLIES.take();
            let at = replies.iter().position(|m| m["type"] == "rewound").unwrap();
            replies[at].clone()
        }
        fn digest(&self) -> Value {
            self.run.world.checkpoint().unwrap()
        }
    }

    fn start(plan: Value, scene: Value) -> Session<Screen> {
        REPLIES.take();
        Session::start(
            json!({"type":"init","plan":plan,"scene":scene,"recordInputs":true,
                "commands":[{"type":"setPaused","paused":true}]}),
            false,
            Screen::default(),
        )
        .unwrap()
    }

    /// At a shift of 25 m a box leaves the guided range near step 290.
    fn jam() -> Session<Screen> {
        let mut document = oip_project::load(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../examples/projects/jam-detect"),
        )
        .unwrap();
        for part in document["scene"]["parts"].as_array_mut().unwrap() {
            part["position"][0] = (part["position"][0].as_f64().unwrap() + 25.).into();
        }
        let mut plan = crate::compile_project(CATALOG, &document, 60).unwrap();
        let scene = plan["transfer"].take()["scene"].take();
        start(plan, scene)
    }

    fn force(on: bool) -> Value {
        json!({"type":"forceTag","name":"Start","value":on})
    }

    #[test]
    fn a_rewound_run_records_the_same_history_as_an_uninterrupted_one() {
        let begin = |session: &mut Session<Screen>| {
            session.to(30).send(force(true)).to(36).send(force(false));
        };
        let mut plain = jam();
        begin(&mut plain);
        plain.to(200);
        let at = plain.digest();
        plain.tags();
        let drives = plain.run.motion.drives();
        plain.to(500);
        let tags = plain.tags();
        assert!(!plain.run.world.is_guided());
        let log = plain.log();

        // Leave guided motion, change the future by hand, then go back twice.
        let mut session = jam();
        begin(&mut session);
        session.to(330).send(force(true));
        session.to(430);
        assert!(!session.run.world.is_guided());
        for _ in 0..2 {
            let reply = session.rewind_to(200, at.clone());
            assert_eq!(reply["accepted"], true, "{reply}");
            assert_eq!(reply["guided"], true);
            assert_eq!(reply["edited"], false);
            assert_eq!(session.digest(), at);
            assert_eq!(
                session.run.motion.drives().frame(&session.run.world),
                drives.frame(&session.run.world)
            );
            session.tags();
            session.to(500);
            assert_eq!(session.tags(), tags);
            assert_eq!(session.log(), log);
        }
        // Inputs at the step belong to the future that was left.
        assert_eq!(session.rewind_to(36, Value::Null)["accepted"], true);
        assert_eq!(session.log()["inputs"].as_array().unwrap().len(), 1);
        session.to(200);
        assert_ne!(session.digest(), at);
    }

    #[test]
    fn a_refused_rewind_leaves_the_run_where_it_was() {
        let mut session = jam();
        session.to(30).send(force(true)).to(150);
        let (at, log) = (session.digest(), session.log());
        for (step, digest) in [
            (0, Value::Null),
            (151, Value::Null),
            (90, json!({"world":1,"plc":2})),
        ] {
            let reply = session.rewind_to(step, digest);
            assert_eq!(reply["accepted"], false, "{reply}");
            assert_eq!(session.digest(), at);
            assert_eq!(session.log(), log);
        }
        session.send(json!({"type":"setPaused","paused":false}));
        assert_eq!(session.rewind_to(90, Value::Null)["accepted"], false);
        session.send(json!({"type":"setPaused","paused":true}));
        session.send(json!({"type":"endCapture"}));
        assert_eq!(session.rewind_to(90, Value::Null)["accepted"], true);
        assert_eq!(session.log()["cutoff"], "disabled");
        assert_eq!(session.log()["end"], 90);
    }

    #[test]
    fn a_program_that_faulted_can_be_fixed_before_the_fault() {
        let source = "VAR n : INT; q : INT; END_VAR\nn := n + 1; q := DIV(10, 100 - n);";
        let mut plan = crate::tests::factory();
        plan["plc"] = json!({"hz":60,"periodSec":1. / 60.,"source":source});
        let mut session = start(plan, Value::Null);
        session.to(150);
        assert!(!session.run.world.has_plc());
        assert_eq!(session.run.programs, 1);
        let reply = session.rewind_to(80, Value::Null);
        assert_eq!(reply["accepted"], true, "{reply}");
        assert_eq!(reply["plc"], true);
        assert_eq!(reply["programs"], 0);
        // The first scan follows the first step.
        assert_eq!(session.run.world.plc_watch("n"), Some(json!(79.)));
        let fixed = source.replace("100 - n", "1000 - n");
        session.send(json!({"type":"applyProgram","source":fixed,"seq":3}));
        assert!(REPLIES.take().iter().any(|m| m["accepted"] == true));
        session.to(150);
        assert_eq!(session.run.world.plc_watch("n"), Some(json!(149.)));
        let log = session.log();
        assert!(log["cutoff"].is_null());
        assert_eq!(log["inputs"][0]["step"], 80);
    }

    #[test]
    fn external_images_continue_from_the_step() {
        let image = |n: u64| {
            let tags: crate::Tags = (0..200)
                .map(|i| (format!("Remote[{i}]"), json!(i + n * u64::from(i == 7))))
                .collect();
            json!({"type":"setTags","tags":tags})
        };
        let run = |session: &mut Session<Screen>, from: u64, to: u64| {
            for n in from..to {
                session.send(image(n)).to(n + 1);
            }
        };
        let mut plain = start(crate::tests::factory(), Value::Null);
        run(&mut plain, 0, 130);
        let mut session = start(crate::tests::factory(), Value::Null);
        run(&mut session, 0, 125);
        session.send(json!({"type":"setTags","tags":{}}));
        assert_eq!(session.rewind_to(100, Value::Null)["accepted"], true);
        run(&mut session, 100, 130);
        assert_eq!(session.run.inputs, plain.run.inputs);
        assert_eq!(session.log(), plain.log());
    }

    #[test]
    fn hands_let_go_and_later_edits_are_reported() {
        let mut session = jam();
        session.send(json!({"type":"setPilotBody","position":[0,1,3]}));
        session.to(70);
        session.send(json!({"type":"setForces","forces":{"Start":true}}));
        session.to(80);
        session.send(json!({"type":"setForces","forces":{}}));
        session.send(json!({"type":"setPilotBody","position":null}));
        session.to(130);
        let reply = session.rewind_to(75, Value::Null);
        assert_eq!(reply["forces"], json!({"Start":true}), "{reply}");
        assert_eq!(reply["edited"], false);
        let rows = session.log()["inputs"].take();
        assert_eq!(
            rows.as_array().unwrap().last().unwrap(),
            &json!({"step":75,"input":{"type":"setPilotBody","position":null}})
        );
    }
}
