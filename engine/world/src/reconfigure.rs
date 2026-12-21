//! Rebind one isolated placement between steps. All solver and signal slots
//! belong to the freshly bound world.
use crate::{Behavior, Part, PartLayout};

impl Part {
    pub(crate) fn transfer_from(
        &mut self,
        old: &mut Part,
        old_cfg: &PartLayout,
        new_cfg: &PartLayout,
        retain_feedback: bool,
    ) -> Result<bool, String> {
        if old.id != self.id
            || old_cfg.row["packageId"] != new_cfg.row["packageId"]
            || [old.rig.as_ref(), self.rig.as_ref()]
                .into_iter()
                .flatten()
                .any(|rig| rig.has_magazines())
        {
            return Ok(false);
        }
        match (&mut self.behavior, &old.behavior) {
            (Behavior::Passive, Behavior::Passive) => {}
            (Behavior::Device(next), Behavior::Device(prior)) => {
                if !next.transfer_from(
                    prior,
                    (&old_cfg.row, &new_cfg.row),
                    (&old.frame, &mut self.frame),
                    retain_feedback,
                )? {
                    return Ok(false);
                }
            }
            _ => return Ok(false),
        }
        match (&mut self.drive, &mut old.drive) {
            (None, None) => {}
            (Some(next), Some(prior)) => {
                if !next.transfer_from(prior) {
                    return Ok(false);
                }
            }
            _ => return Ok(false),
        }
        if let Some(rig) = &mut self.rig {
            rig.sync_joints(&self.frame.joints);
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use crate::Project;
    use serde_json::{Value, json};
    use std::{fs, path::Path};

    fn trial(example: &str, source: Option<&str>, intervals: Value) -> Option<Value> {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../examples/oip-script")
            .join(example);
        let read = |name| fs::read_to_string(dir.join(name)).unwrap();
        let mut pkg: Value = serde_json::from_str(&read("manifest.json")).unwrap();
        let source = source.map_or_else(|| read("behavior.oips"), str::to_owned);
        pkg["params"] = oip_script::compile_value(&source)["params"].take();
        pkg["behavior"] = source.into();
        let project = json!({
            "name":example,"version":9,"simHz":60,
            "scene":{"version":4,"parts":[{"id":"trial","type":"part","packageId":pkg["id"],
                "params":{},"position":[0,1,0],"rotationY":0}]},
            "packages":[pkg]
        });
        Project::from_bytes(
            include_bytes!("../web/catalog.json"),
            serde_json::to_vec(&project).unwrap(),
            1 << 20,
        )
        .unwrap()
        .component_sequence(intervals)
        .unwrap()
        .map(|result| result["samples"].clone())
    }

    fn close(actual: &Value, expected: f64) {
        assert!(
            (actual.as_f64().unwrap() - expected).abs() < 1e-9,
            "{actual} != {expected}"
        );
    }

    #[test]
    fn persistent_fields_follow_the_program_and_feedback_follows_the_bound_name() {
        let source = r#"oip Trial {
            input demand: bool = "Demand";
            output held: bool = "Held";
            output ticks: dint = "Count";
            param gain: number = 1;
            state count: number = 0;
            next count = count + gain;
            write held = demand || previous(held);
            write ticks = count;
        }"#;
        let samples = trial(
            "array-io",
            Some(source),
            json!([
                {"steps":2,"inputs":{"Demand":true}},
                {"steps":1,"params":{"demand":"Start"}},
                {"steps":1,"params":{"demand":"Start","held":"Memory"}},
                {"steps":1,"inputs":{"Start":true}},
                {"steps":1,"params":{"demand":"Start","held":"Memory","gain":2}}
            ]),
        )
        .unwrap();
        assert_eq!(samples[1]["tags.Held"], true);
        assert!(samples[2].get("tags.Held").is_none());
        assert_eq!(samples[2]["tags.Memory"], false);
        assert_eq!(samples[3]["tags.Memory"], true);
        assert_eq!(samples[4]["tags.Memory"], false);
        close(&samples[4]["tags.Count"], 7.);
    }

    #[test]
    fn a_wide_rewire_retains_record_fields_and_local_feedback_on_the_last_lane() {
        let source = r#"oip Lanes {
            record Lane { occupied: bool, arrival: bool }
            input eyes: [bool; 10000] = "Eye";
            output counts: [dint; 10000] = "Count";
            state lanes: [Lane; 10000] = [Lane(false, false); 10000];
            for i in 0..len(lanes) {
              next lanes[i].occupied = eyes[i];
              next lanes[i].arrival = eyes[i] && !lanes[i].occupied;
              write counts[i] = previous(counts)[i] + (lanes[i].arrival ? 1 : 0);
            }
        }"#;
        let samples = trial(
            "array-io",
            Some(source),
            json!([
                {"steps":1,"inputs":{"Eye[9999]":true},"select":[]},
                {"steps":2,"params":{"eyes":"Photo"},"inputs":{"Photo[9999]":true},
                 "select":["tags.Count[0]","tags.Count[9999]"]},
                {"steps":1,"select":[]},
                {"steps":1,"inputs":{"Photo[9999]":true},"select":["tags.Count[9999]"]}
            ]),
        )
        .unwrap();
        close(&samples[1]["tags.Count[0]"], 0.);
        close(&samples[1]["tags.Count[9999]"], 1.);
        close(&samples[3]["tags.Count[9999]"], 2.);
    }

    #[test]
    fn a_fixed_speed_deck_publishes_the_new_signal_at_unchanged_speed() {
        let source = r#"oip Conveyor {
            output status: bool = "Moving";
            param length: number = 1.2;
            param width: number = 1;
            param showBeams: bool = false;
            param speed: number = 0.4;
            component surfaceDrive { speedParam: "speed", runningTagParam: "status" };
        }"#;
        let samples = trial(
            "checkweigher",
            Some(source),
            json!([
                {"steps":3},
                {"steps":1,"params":{"status":"Running"}}
            ]),
        )
        .unwrap();
        assert_eq!(samples[0]["tags.Moving"], true);
        assert_eq!(samples[1]["tags.Running"], true);
        assert!(samples[1].get("tags.Moving").is_none());
        close(&samples[1]["values.speed"], 0.4);
    }

    #[test]
    fn a_moving_joint_keeps_its_latch_when_the_new_pin_is_released() {
        let samples = trial(
            "blade-stop",
            None,
            json!([
                {"steps":1,"inputs":{"Raise":false}},
                {"steps":3,"inputs":{"Raise":true}},
                {"steps":1,"params":{"tag":"Open"}},
                {"steps":1,"inputs":{"Open":false}}
            ]),
        )
        .unwrap();
        close(&samples[1]["joints.raise"], 0.03);
        close(&samples[2]["joints.raise"], 0.04);
        assert_eq!(samples[2]["values.active"], true);
        close(&samples[3]["joints.raise"], 0.03);
        assert_eq!(samples[3]["values.active"], false);
    }

    #[test]
    fn a_rewire_preserves_the_ramp_and_restarts_only_a_changed_encoder() {
        let samples = trial("accumulation-conveyor", None, json!([
            {"steps":4},
            {"steps":1,"params":{"enable":"Gate"}},
            {"steps":10},
            {"steps":1,"params":{"enable":"Gate","release":"Open"}},
            {"steps":1,"params":{"enable":"Gate","release":"Open","travel":"Meter"}},
            {"steps":1,"params":{"enable":"Gate","release":"Open","travel":"Meter","pitch":0.01}}
        ])).unwrap();
        close(&samples[0]["values.speed"], 0.25);
        close(&samples[1]["values.speed"], 1. / 3.);
        close(&samples[1]["tags.Travel"], 1. / 72.);
        assert_eq!(samples[3]["tags.Pulse"], true);
        assert!(samples[4].get("tags.Travel").is_none());
        close(&samples[4]["tags.Meter"], 0.5 / 60.);
        close(&samples[5]["values.speed"], 5. / 12.);
        close(&samples[5]["tags.Meter"], 5. / 720.);
    }

    #[test]
    fn a_changed_stroke_declines_the_transfer() {
        assert!(
            trial(
                "blade-stop",
                None,
                json!([
                    {"steps":1,"inputs":{"Raise":true}},
                    {"steps":1,"params":{"raiseHeight":0.06}}
                ])
            )
            .is_none()
        );
    }
}
