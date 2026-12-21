//! UI frames use the same whole, retained and changed PLC columns as
//! the editor's record decoder. Review and independent probes stay whole.
use super::{Group, Plc, Value};
use crate::{World, presentation::columns};
use std::borrow::Borrow;

#[derive(Default)]
pub(crate) struct IoFrames {
    inputs: Column,
    outputs: Column,
}

#[derive(Default)]
struct Column {
    sent: bool,
    last: Vec<(String, Value)>,
    changed: Vec<usize>,
}

impl Column {
    fn write<'a, V: Borrow<Value>>(
        &mut self,
        frame: &mut Value,
        field: &'static str,
        rows: impl Iterator<Item = (&'a String, V)>,
    ) {
        let mut whole = !self.sent;
        let mut length = 0;
        self.changed.clear();
        for (i, (name, value)) in rows.enumerate() {
            let now = value.borrow();
            length += 1;
            if let Some((key, old)) = self.last.get_mut(i) {
                if key != name {
                    key.clone_from(name);
                    whole = true;
                }
                if !columns::equal(old, now) {
                    old.clone_from(now);
                    if !whole {
                        self.changed.push(i);
                    }
                }
            } else {
                self.last.push((name.clone(), now.clone()));
                whole = true;
            }
        }
        // A new key set or order needs a fresh baseline. This also clears
        // values when a PLC input loses its last writer.
        if whole || length != self.last.len() {
            self.last.truncate(length);
            self.sent = true;
            frame[field] = Value::Object(self.last.iter().cloned().collect());
        } else if self.changed.is_empty() {
            let kept = frame
                .as_object_mut()
                .unwrap()
                .entry("ioKept")
                .or_insert_with(|| Value::Array(Vec::new()));
            kept.as_array_mut().unwrap().push(field.into());
        } else {
            frame["ioPatches"][field] = columns::patch(length, &self.changed, |i| {
                let (name, value) = &self.last[i];
                (name, value)
            });
        }
    }
}

impl Group {
    pub(super) fn primary(&self) -> Option<&Plc> {
        (self.members.len() == 1
            && self.names[0].is_none()
            && self.network.is_none()
            && self.previous_outputs.is_empty())
        .then(|| &self.members[0])
    }
}

impl IoFrames {
    pub(crate) fn frame(&mut self, world: &World, watch: bool) -> Option<Value> {
        let group = world.plc.as_ref()?;
        let commands = &world.commands;
        // Controllers publish one merged image. A row of small panels can
        // change as many cells as a single large machine.
        if self.inputs.sent
            || group
                .members
                .iter()
                .map(|p| p.inputs.names.len() + p.outputs.names.len())
                .sum::<usize>()
                >= columns::BANK
        {
            if let Some(plc) = group.primary() {
                let mut frame = plc.status(watch);
                self.inputs.write(&mut frame, "inputs", plc.input_values());
                let count = if plc.scans() == 0 { 0 } else { commands.len() };
                self.outputs
                    .write(&mut frame, "outputs", commands.iter().take(count));
                return Some(frame);
            }
            let mut frame = group.status(watch);
            // A retiring image can overlap a peer's newly bound names.
            if group.shared_inputs || group.members.iter().any(Plc::has_previous_inputs) {
                self.inputs
                    .write(&mut frame, "inputs", group.inputs().iter());
            } else {
                self.inputs
                    .write(&mut frame, "inputs", group.input_values());
            }
            if group.previous_outputs.is_empty() {
                self.outputs
                    .write(&mut frame, "outputs", group.output_values(commands));
            } else {
                self.outputs
                    .write(&mut frame, "outputs", group.outputs(commands).iter());
            }
            return Some(frame);
        }
        Some(group.frame(commands, watch))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn world(members: Value) -> World {
        let mut plan = crate::tests::factory();
        plan["hz"] = 100.into();
        plan["plc"] = json!({"hz":100,"members":members});
        World::from_plan(plan).unwrap()
    }

    fn check(frames: &mut IoFrames, world: &World) -> Value {
        let full = world.plc_frame(true).unwrap();
        let frame = frames.frame(world, true).unwrap();
        for (name, column) in [("inputs", &frames.inputs), ("outputs", &frames.outputs)] {
            assert!(column.sent);
            assert!(
                column
                    .last
                    .iter()
                    .map(|(k, v)| (k, v))
                    .eq(full[name].as_object().unwrap().iter())
            );
        }
        for name in ["scansRun", "overruns", "scanTimes", "machinePlcs", "watch"] {
            assert_eq!(frame.get(name), full.get(name));
        }
        full
    }

    #[test]
    fn interleaved_text_inputs_borrow_the_last_completed_image() {
        for prefix in ["", "Peer::"] {
            let controller = (!prefix.is_empty()).then_some("Peer");
            let mut world = world(json!([{"controller":controller, "hz":100, "periodSec":0.01,
                "source":"VAR_INPUT Label:STRING; Count:DINT; Spare:STRING; Ready:BOOL;
                    Description:WSTRING; Pad:ARRAY[0..63] OF BOOL; END_VAR"}]));
            let name = |tag: &str| format!("{prefix}{tag}");
            let label = name("Label");
            let description = name("Description");
            world.input(&label, "rack A".into()).unwrap();
            world.input(&name("Count"), (-7).into()).unwrap();
            world.input(&name("Ready"), true.into()).unwrap();
            world.input(&description, "crème".into()).unwrap();
            world.step().unwrap();
            world.step().unwrap();

            let mut frames = IoFrames::default();
            let first = frames.frame(&world, false).unwrap();
            assert_eq!(first["inputs"][&label], "rack A");
            assert_eq!(first["inputs"][name("Count")], -7.);
            assert_eq!(first["inputs"][name("Ready")], true);
            assert_eq!(first["inputs"][&description], "crème");
            assert!(first["inputs"].get(name("Spare")).is_none());
            let member = &world.plc.as_ref().unwrap().members[0];
            assert_eq!(
                member
                    .input_values()
                    .filter(|(_, value)| matches!(value, std::borrow::Cow::Borrowed(_)))
                    .count(),
                2
            );

            world.input(&description, "箱".into()).unwrap();
            assert_eq!(
                frames.frame(&world, false).unwrap()["ioKept"],
                json!(["inputs", "outputs"])
            );
            world.step().unwrap();
            let changed = frames.frame(&world, false).unwrap();
            assert_eq!(
                changed["ioPatches"]["inputs"]["set"],
                json!({(description.clone()):"箱"})
            );
            world.input(&name("Spare"), "spare".into()).unwrap();
            world.step().unwrap();
            let next = check(&mut frames, &world);
            assert_eq!(next["inputs"][name("Spare")], "spare");
            assert_eq!(next["inputs"][&description], "箱");
        }
    }

    #[test]
    fn two_wide_controllers_publish_only_the_changed_pair() {
        let member = |name: &str| {
            json!({"controller": name, "hz":100, "periodSec":0.01,
            "source": "VAR_INPUT Eye: ARRAY[0..4999] OF BOOL; END_VAR
                VAR_OUTPUT Lamp: ARRAY[0..4999] OF BOOL; END_VAR Lamp[4999] := Eye[4999];"})
        };
        let mut world = world(json!([member("A"), member("B")]));
        for prefix in ["A", "B"] {
            for i in 0..5000 {
                world
                    .input(&format!("{prefix}::Eye[{i}]"), true.into())
                    .unwrap();
            }
        }
        world.step().unwrap();
        world.step().unwrap();
        let mut frames = IoFrames::default();
        let first = frames.frame(&world, false).unwrap();
        assert_eq!(first["inputs"].as_object().unwrap().len(), 10000);
        assert_eq!(first["outputs"].as_object().unwrap().len(), 10000);
        assert_eq!(first["outputs"]["B::Lamp[4999]"], true);
        assert_eq!(
            frames.frame(&world, false).unwrap()["ioKept"],
            json!(["inputs", "outputs"])
        );
        world.input("B::Eye[4999]", false.into()).unwrap();
        world.step().unwrap();
        assert_eq!(
            frames.frame(&world, false).unwrap()["ioPatches"],
            json!({
                "inputs":{"set":{"B::Eye[4999]":false}},
                "outputs":{"set":{"B::Lamp[4999]":false}}
            })
        );
    }

    #[test]
    fn external_drives_and_forces_keep_controller_order_during_rebind() {
        let mut world = world(json!([
            {"controller": null,"hz":100,"periodSec":0.04,"outputs":["A","B"],
             "source":"VAR A, B : DINT; END_VAR A := 1; B := 2;"},
            {"controller": "Peer","hz":100,"periodSec":0.01,
             "source":"VAR_INPUT Eye: ARRAY[0..63] OF BOOL; END_VAR
                VAR_OUTPUT Lamp : DINT; END_VAR Lamp := 9;"}
        ]));
        let mut frames = IoFrames::default();
        world.step().unwrap();
        world.step().unwrap();
        assert_eq!(
            check(&mut frames, &world)["outputs"],
            json!({"Peer::Lamp":9.})
        );
        assert!(
            world
                .control(&json!({"type":"setDrivenTags","tags":["Peer::Lamp","Extra","B","A"]}))
                .unwrap()
        );
        assert!(
            world
                .control(&json!({"type":"setTags","tags":{"A":-5,"Extra":7}}))
                .unwrap()
        );
        world
            .plc_command(&json!({"type":"setForces","forces":{"A":42}}))
            .unwrap();
        for _ in 0..4 {
            world.step().unwrap();
        }
        assert_eq!(check(&mut frames, &world)["outputs"]["A"], 42.);
        assert!(
            world
                .control(&json!({"type":"rebindProgram","wired":{"inputs":[],"outputs":["B","A"]}}))
                .unwrap()
        );
        let held = check(&mut frames, &world);
        assert_eq!(
            held["outputs"]
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            ["A", "B", "Peer::Lamp"]
        );
        assert_eq!(held["outputs"], json!({"A":42.,"B":2.,"Peer::Lamp":9.}));
        assert_eq!(world.bus.command(world.bus.drive("A")), -5.);
        world
            .plc_command(&json!({"type":"setForces","forces":{}}))
            .unwrap();
        assert!(world.control(&json!({"type":"setTags","tags":{}})).unwrap());
        for _ in 0..5 {
            world.step().unwrap();
        }
        let released = check(&mut frames, &world);
        assert_eq!(
            released["outputs"]
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            ["B", "A", "Peer::Lamp"]
        );
        assert_eq!(released["outputs"], json!({"B":2.,"A":1.,"Peer::Lamp":9.}));
    }

    #[test]
    fn a_network_placeholder_and_offline_machines_keep_their_published_images() {
        let mut world = world(json!([
            {"controller":null,"hz":100,"networkOnly":true,"source":"","inputs":[],"outputs":[]},
            {"controller":"$machine/A","machinePlc":"A","hz":100,"periodSec":0.01,
             "source":"VAR_INPUT Shared:DINT; Trip:BOOL; END_VAR VAR_OUTPUT Running:BOOL; Live:DINT; END_VAR
                VAR Divisor:DINT; END_VAR Running:=TRUE; Live:=5; IF Trip THEN Live:=Live/Divisor; END_IF;"},
            {"controller":"$machine/B","machinePlc":"B","hz":100,"periodSec":0.02,
             "source":"VAR_INPUT Shared:DINT; Pad:ARRAY[0..63] OF BOOL; END_VAR VAR_OUTPUT Count:DINT; END_VAR Count:=Shared;"}
        ]));
        let mut frames = IoFrames::default();
        let control = |world: &mut World, action: &str| {
            world
                .plc_command(&json!({"type":"controlMachinePlc","name":"B","action":action}))
                .unwrap();
        };
        control(&mut world, "stop");
        let stopped = check(&mut frames, &world);
        assert_eq!(stopped["outputs"], json!({"Count":0.}));
        assert_eq!(stopped["machinePlcs"].as_array().unwrap().len(), 2);
        control(&mut world, "start");
        world.input("Shared", 1.into()).unwrap();
        world.input("Trip", false.into()).unwrap();
        for _ in 0..3 {
            world.step().unwrap();
        }
        world.input("Shared", 2.into()).unwrap();
        world.step().unwrap();
        let slower = check(&mut frames, &world);
        assert_eq!(slower["scansRun"], 3);
        assert_eq!(slower["inputs"], json!({"Shared":1.,"Trip":false}));
        assert_eq!(
            slower["outputs"],
            json!({"Running":true,"Live":5.,"Count":1.})
        );
        world.input("Trip", true.into()).unwrap();
        world.step().unwrap();
        let fault = check(&mut frames, &world);
        assert_eq!(fault["machinePlcs"][0]["state"], "faulted");
        assert_eq!(
            fault["outputs"],
            json!({"Running":false,"Live":0.,"Count":2.})
        );
    }

    #[test]
    fn columns_keep_order_clear_departing_names_and_preserve_negative_zero() {
        let mut column = Column::default();
        let mut send = |values: Value| {
            let mut frame = json!({});
            column.write(&mut frame, "inputs", values.as_object().unwrap().iter());
            frame
        };
        let first = json!({"A":0.0,"B":"start","C":true,"D":1});
        assert_eq!(send(first.clone())["inputs"], first);
        assert_eq!(send(first), json!({"ioKept":["inputs"]}));
        let patch = send(json!({"A":-0.0,"B":"run","C":true,"D":1}));
        let set = &patch["ioPatches"]["inputs"]["set"];
        assert!(set["A"].as_f64().unwrap().is_sign_negative());
        assert_eq!(set["B"], "run");
        assert_eq!(set.as_object().unwrap().len(), 2);
        let reordered = json!({"B":"run","A":-0.0,"C":true,"D":1});
        let whole = send(reordered);
        assert!(
            whole["inputs"]
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .eq(["B", "A", "C", "D"])
        );
        let smaller = json!({"B":"run","A":-0.0});
        assert_eq!(send(smaller.clone())["inputs"], smaller);
        assert_eq!(send(json!({})), json!({"inputs":{}}));
    }

    #[test]
    fn one_changed_pair_keeps_wide_publications_small() {
        let mut streams = IoFrames::default();
        let mut bank: crate::Tags = (0..10_000)
            .map(|i| (format!("Eye[{i}]"), false.into()))
            .collect();
        let mut send = |values: &crate::Tags| {
            let mut state = json!({});
            streams.inputs.write(&mut state, "inputs", values.iter());
            streams.outputs.write(&mut state, "outputs", values.iter());
            state
        };
        assert_eq!(send(&bank)["outputs"].as_object().unwrap().len(), 10_000);
        assert_eq!(send(&bank), json!({"ioKept":["inputs","outputs"]}));
        bank["Eye[9999]"] = true.into();
        let frame = send(&bank);
        let patch = json!({"set":{"Eye[9999]":true}});
        assert_eq!(frame, json!({"ioPatches":{"inputs":patch,"outputs":patch}}));
        for value in bank.values_mut() {
            *value = true.into();
        }
        assert_eq!(
            send(&bank)["ioPatches"]["inputs"]["values"],
            "1".repeat(10_000)
        );
    }
}
