//! A component trial has one placement, no PLC and an external command image.
//! Compile the part source once. Only a parameter edit replaces its bound layout.
use super::Project;
use crate::{
    Factory, Frame, Tags, World, compile_scene, contact_scene, project, session::CAPTURE_LIMIT,
};
use serde::{
    Deserialize, Deserializer,
    de::{Error, SeqAccess, Visitor},
};
use serde_json::{Value, json};
use std::collections::HashMap;

const REPORT_TOO_BIG: &str =
    "Part trial report exceeds 64 MiB. Select fewer fields or checkpoints.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Interval {
    steps: u64,
    #[serde(default)]
    inputs: Tags,
    params: Option<Tags>,
    select: Option<Vec<String>>,
}

// Stream native rows into the same decoder used by the worker. A file can
// contain millions of short rows before it reaches the transport byte limit.
struct Intervals;

impl<'de> Visitor<'de> for Intervals {
    type Value = Vec<Interval>;

    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a nonempty array of component intervals")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let limit = CAPTURE_LIMIT / crate::input_bytes(&Value::Object(Tags::new()));
        if seq.size_hint().is_some_and(|n| n > limit) {
            return Err(A::Error::custom(REPORT_TOO_BIG));
        }
        let mut rows = Vec::new();
        let mut total = 0_u64;
        while let Some(fields) = seq.next_element::<Tags>()? {
            let i = rows.len() + 1;
            if i > limit {
                return Err(A::Error::custom(REPORT_TOO_BIG));
            }
            for name in ["params", "select"] {
                if fields.get(name).is_some_and(Value::is_null) {
                    return Err(A::Error::custom(format!("Checkpoint {i}: Invalid {name}")));
                }
            }
            let row = Interval::deserialize(Value::Object(fields))
                .map_err(|e| A::Error::custom(format!("Checkpoint {i}: {e}")))?;
            if row.steps == 0 || row.steps > 9_007_199_254_740_991 - total {
                return Err(A::Error::custom(format!(
                    "Checkpoint {i}: Expected positive whole steps within the simulation clock range"
                )));
            }
            total += row.steps;
            if let Some((key, _)) = row
                .inputs
                .iter()
                .find(|(_, v)| !v.is_boolean() && !v.is_number())
            {
                return Err(A::Error::custom(format!(
                    "Checkpoint {i}: Expected a number or boolean for {key}"
                )));
            }
            rows.push(row);
        }
        if rows.is_empty() {
            return Err(A::Error::invalid_length(0, &self));
        }
        Ok(rows)
    }
}

fn sample(frame: &Frame, select: Option<&[String]>) -> Value {
    let mut result = Tags::new();
    let groups = [
        ("tags", &frame.tags),
        ("joints", &frame.joints),
        ("lamps", &frame.lamps),
        ("values", &frame.values),
    ];
    if let Some(names) = select {
        for name in names {
            if let Some((group, key)) = name.split_once('.')
                && let Some((_, fields)) = groups.iter().find(|(k, _)| *k == group)
                && let Some(value) = fields.get(key)
            {
                result.insert(name.clone(), value.clone());
            }
        }
    } else {
        for (group, fields) in groups {
            for (key, value) in fields {
                result.insert(format!("{group}.{key}"), value.clone());
            }
        }
    }
    Value::Object(result)
}

fn check_params(defaults: &Value, params: &Tags, i: usize) -> Result<(), String> {
    for (name, value) in params {
        let Some(default) = defaults.get(name) else {
            return Err(format!("Checkpoint {i}: Unknown parameter {name}"));
        };
        if !default.is_null() && std::mem::discriminant(default) != std::mem::discriminant(value) {
            return Err(format!(
                "Checkpoint {i}: Invalid value for parameter {name}"
            ));
        }
    }
    Ok(())
}

// Inspect the bound rows before Factory moves their program images. Only
// external inputs count. A sensor's BOOL override is also a valid command.
fn check_inputs<'a>(plan: &'a Value, intervals: &[Interval], offset: usize) -> Result<(), String> {
    let rows = intervals.iter().take_while(|row| row.params.is_none());
    if !rows.clone().any(|row| !row.inputs.is_empty()) {
        return Ok(());
    }
    let mut numeric = HashMap::new();
    let mut add = |key: &'a Value, number| {
        if let Some(key) = key.as_str().filter(|s| !s.is_empty()) {
            numeric.entry(key).or_insert(number);
        }
    };
    let part = &plan["parts"][0];
    let guided = &plan["guided"]["spec"];
    let list = |v: &'a Value| v.as_array().into_iter().flatten();
    for drive in std::iter::once(&part["drive"]).chain(list(&guided["belts"]).map(|b| &b["drive"]))
    {
        add(&drive["setpoint"], true);
        add(&drive["run"], false);
    }
    for feed in list(&plan["cargo"]["feeds"]) {
        add(&feed["run"], false);
    }
    for feed in list(&guided["spawners"]) {
        add(&feed["runTag"], false);
    }
    for eye in list(&guided["eyes"]) {
        if eye["measurement"].is_null() {
            add(&eye["tag"], false);
            add(&eye["curtain"]["muting"], false);
        }
    }
    let ops = list(&part["ops"])
        .chain(list(&guided["controls"]).flat_map(|c| list(&c["ops"])))
        .chain(list(&guided["stops"]).map(|s| &s["op"]))
        .chain(list(&guided["sinks"]).map(|s| &s["op"]));
    for op in ops {
        match op["kind"].as_str() {
            Some("logic") => {
                for port in list(&op["inputs"]).filter(|p| p["previous"] != true) {
                    add(&port["tag"], port["type"] != "BOOL");
                }
            }
            Some("cargoMark" | "cargoMass") => {
                add(&op["enable"], false);
                add(&op["value"], op["type"] != "BOOL");
            }
            Some("zoneMark") => {
                add(&op["tag"], false);
                add(&op["setpoint"], op["type"] != "BOOL");
            }
            Some("distance" | "color" | "loadCell" | "contact") => (),
            _ => {
                add(&op["setpoint"], true);
                add(&op["angle"], true);
                add(&op["muting"], false);
                add(&op["run"], false);
                add(&op["tag"], op["kind"] == "lampBank");
            }
        }
    }
    for (i, row) in rows.enumerate() {
        let checkpoint = offset + i + 1;
        for (key, value) in &row.inputs {
            let Some(&number) = numeric.get(key.as_str()) else {
                return Err(format!("Checkpoint {checkpoint}: Unknown input {key}"));
            };
            if number != value.is_number() {
                let ty = if number {
                    "a finite setpoint"
                } else {
                    "a boolean"
                };
                return Err(format!("Checkpoint {checkpoint}: Expected {ty} for {key}"));
            }
        }
    }
    Ok(())
}

struct Placement {
    layout: Factory,
    world: World,
}

impl Placement {
    fn bind(plan: Value, intervals: &[Interval], offset: usize) -> Result<Self, String> {
        check_inputs(&plan, intervals, offset)?;
        let layout: Factory =
            serde_json::from_value(plan).map_err(|e| format!("Invalid part layout: {e}"))?;
        let world = World::instantiate(&layout, &Value::Null, None)?;
        Ok(Self { layout, world })
    }

    fn isolated(&self) -> bool {
        self.world.contact.is_some()
            && self.world.parts.len() == 1
            && ["stock", "feeds", "dispensers", "changes", "wrappers", "grips", "units"]
                .into_iter()
                .all(|field| {
                    self.layout.cargo[field]
                        .as_array()
                        .is_none_or(Vec::is_empty)
                })
    }

    fn inherit(&mut self, previous: &mut Self, feedback: bool) -> Result<bool, String> {
        if !self.isolated() || !previous.isolated() {
            return Ok(false);
        }
        let handle = self.world.contact_id();
        let part = &mut self.world.parts[0];
        if !part.transfer_from(
            &mut previous.world.parts[0],
            &previous.layout.parts[0],
            &self.layout.parts[0],
            feedback,
        )? {
            return Ok(false);
        }
        if let Some(rig) = &mut part.rig {
            rig.drive(handle)?;
            part.sensors.update(rig);
        }
        self.world.steps = previous.world.steps();
        Ok(true)
    }
}

impl Project {
    /// Sample one placement after each group of whole steps. An unsupported
    /// layout or state transfer returns None. Simulation failures propagate.
    pub fn component_sequence(self, intervals: Value) -> Result<Option<Value>, String> {
        self.run_intervals(intervals.deserialize_seq(Intervals))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn component_sequence_file(self, path: &std::path::Path) -> Result<Option<Value>, String> {
        use std::io::{BufReader, Read};
        let file = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if !meta.is_file() {
            return Err("Expected a part interval file".into());
        }
        const TOO_BIG: &str = "Part intervals exceed 64 MiB";
        if meta.len() > CAPTURE_LIMIT as u64 {
            return Err(TOO_BIG.into());
        }
        let mut reader = BufReader::new(file).take(CAPTURE_LIMIT as u64 + 1);
        let mut json = serde_json::Deserializer::from_reader(&mut reader);
        let rows = json.deserialize_seq(Intervals).and_then(|rows| {
            json.end()?;
            Ok(rows)
        });
        if reader.limit() == 0 {
            return Err(TOO_BIG.into());
        }
        self.run_intervals(rows)
    }

    fn run_intervals(
        self,
        rows: serde_json::Result<Vec<Interval>>,
    ) -> Result<Option<Value>, String> {
        let mut intervals = rows.map_err(|e| format!("Invalid component sequence: {e}"))?;
        let Self {
            mut catalog,
            document,
        } = self;
        let scene = &document["scene"];
        let [part] = scene["parts"].as_array().map_or(&[][..], Vec::as_slice) else {
            return Err("A component sequence requires one placement".into());
        };
        if part["type"] != "part"
            || document["stProgram"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        {
            return Err("A component sequence requires a part without a PLC".into());
        }
        let Some(package) = document["packages"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|pkg| pkg["id"] == part["packageId"])
        else {
            return Ok(None);
        };
        let hz = oip_project::sim_hz(&document);
        let Ok(packages) = project::packages(&mut catalog, &document) else {
            return Ok(None);
        };
        let mut request = json!({"hz":hz, "scene":{"version":scene["version"],"parts":[part],"packages":packages},
            "commands":[],"standalone":true});
        let changing = intervals.iter().any(|row| row.params.is_some());
        let (layout, recipe) = if changing {
            let recipe = catalog["binding"]["catalog"]["contact"]
                .as_array()
                .and_then(|rows| rows.iter().find(|r| r["id"] == part["packageId"]))
                .ok_or("Missing part recipe")?;
            for (i, row) in intervals.iter().enumerate() {
                if let Some(params) = &row.params {
                    check_params(&recipe["defaults"], params, i + 1)?;
                }
            }
            (contact_scene::compile(&catalog, &request), recipe)
        } else {
            (compile_scene(catalog.take(), &request).ok(), &Value::Null)
        };
        let Some(layout) = layout else {
            return Ok(None);
        };
        let mut placement = Placement::bind(layout, &intervals, 0)?;
        if placement.world.parts.len() != 1 {
            return Ok(None);
        }
        let mut bytes = 0usize;
        let mut samples = Vec::with_capacity(intervals.len());
        for i in 0..intervals.len() {
            if let Some(params) = intervals[i].params.take() {
                let prior = &mut request["scene"]["parts"][0]["params"];
                let feedback = project::retains_feedback(
                    recipe,
                    package,
                    prior.as_object().ok_or("Missing part parameters")?,
                    &params,
                );
                *prior = Value::Object(params);
                let Some(layout) = contact_scene::compile(&catalog, &request) else {
                    return Ok(None);
                };
                let mut next = Placement::bind(layout, &intervals[i..], i)?;
                if !next
                    .world
                    .trial_inputs(std::mem::take(&mut intervals[i].inputs))?
                    || !next.inherit(&mut placement, feedback)?
                {
                    return Ok(None);
                }
                placement = next;
            } else if !placement
                .world
                .trial_inputs(std::mem::take(&mut intervals[i].inputs))?
            {
                return Ok(None);
            }
            let row = &intervals[i];
            let world = &mut placement.world;
            for _ in 0..row.steps {
                world
                    .step()
                    .map_err(|e| format!("Part step {}: {e}", world.steps() + 1))?;
                if world.guided_exit() {
                    return Err("Part trial requires a transfer to general contacts".into());
                }
            }
            let values = sample(&world.parts[0].frame, row.select.as_deref());
            bytes = bytes.saturating_add(crate::input_bytes(&values));
            if bytes > CAPTURE_LIMIT {
                return Err(REPORT_TOO_BIG.into());
            }
            samples.push(values);
        }
        let mut result = json!({"hz":hz});
        result["samples"] = Value::Array(samples);
        Ok(Some(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> Project {
        let mut package: Value = serde_json::from_str(include_str!(
            "../../../../../examples/oip-script/actuator-cycle/manifest.json"
        ))
        .unwrap();
        package["behavior"] = r#"oip Memory {
            input key: bool = "Key";
            output led: bool = "Led";
            write led = key || previous(led);
        }"#
        .into();
        let doc = json!({
            "name":"Sequence","version":9,"packages":[package],
            "scene":{"version":4,"parts":[{
                "id":"trial","type":"part","packageId":package["id"],
                "position":[0,1,0],"rotationY":0,"params":{}
            }]}
        });
        Project::from_document(include_bytes!("../../../web/catalog.json"), doc).unwrap()
    }

    #[test]
    fn both_transports_reject_malformed_rows_and_unsafe_totals() {
        for raw in [
            json!([]),
            json!([[1, {}, null, null]]),
            json!([{"steps":0}]),
            json!([{"steps":1,"expect":{}}]),
            json!([{"steps":1,"select":null}]),
            json!([{"steps":1,"inputs":{"A":"abc"}}]),
            json!([{"steps":9_007_199_254_740_991u64},{"steps":1}]),
        ] {
            let bytes = serde_json::to_vec(&raw).unwrap();
            assert!(raw.deserialize_seq(Intervals).is_err());
            assert!(
                serde_json::Deserializer::from_slice(&bytes)
                    .deserialize_seq(Intervals)
                    .is_err()
            );
        }
        let max = CAPTURE_LIMIT / crate::input_bytes(&json!({}));
        let rows = Value::Array(vec![Value::Null; max + 1]);
        assert!(
            rows.deserialize_seq(Intervals)
                .err()
                .unwrap()
                .to_string()
                .contains("64 MiB")
        );
    }

    #[test]
    fn compiled_ports_reject_output_writes_wrong_types_and_stale_names() {
        for (rows, detail) in [
            (
                json!([{"steps":1,"inputs":{"Led":true}}]),
                "Unknown input Led",
            ),
            (
                json!([{"steps":1,"inputs":{"Key":1}}]),
                "Expected a boolean for Key",
            ),
            (
                json!([{"steps":1,"params":{"typo":1}}]),
                "Unknown parameter typo",
            ),
            (
                json!([{"steps":1,"params":{"key":1}}]),
                "Invalid value for parameter key",
            ),
            (
                json!([{"steps":1},{"steps":1,"params":{"key":"Next"},"inputs":{"Key":true}}]),
                "Checkpoint 2: Unknown input Key",
            ),
        ] {
            let message = project().component_sequence(rows).unwrap_err();
            assert!(message.contains(detail), "{message}");
        }
    }

    #[test]
    fn folder_schema_retains_previous_on_a_rewire() {
        let rows = json!([
            {"steps":1,"inputs":{"Key":true}},
            {"steps":1,"params":{"key":"Next"},"inputs":{"Next":false}},
        ]);
        let report = project().component_sequence(rows).unwrap().unwrap();
        assert_eq!(report["samples"][1]["tags.Led"], true);
    }
}
