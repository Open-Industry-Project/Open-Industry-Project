//! Headless and agent replay. Run the recorded input schedule once and return
//! observations only at requested steps. A retest keeps going after divergence.
use super::{Cursor, Playback, Recording};
#[cfg(test)]
mod tests;
use crate::World;
use oip_recording::plan::{Outcome, Plan, Position};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

const LISTED: usize = 200;
const ROWS: usize = 100;
const EVENTS: usize = 50;
const MAX_PROBES: usize = 20;

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Verify,
    Compare,
    Probe,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Include {
    plc: bool,
    cargo: bool,
    parts: bool,
}

#[derive(Deserialize)]
pub(super) struct Analysis {
    mode: Mode,
    #[serde(default)]
    steps: Vec<u64>,
    #[serde(default)]
    include: Include,
    #[serde(rename = "match")]
    filter: Option<String>,
    cargo: Option<Vec<u32>>,
    #[serde(default)]
    parts: Vec<String>,
    #[serde(skip)]
    samples: Vec<Value>,
    #[serde(skip)]
    first_plc: Option<u64>,
    #[serde(skip)]
    first_world: Option<u64>,
}

impl Analysis {
    pub(super) fn difference(&mut self, step: u64, plc: bool) {
        let first = if plc {
            &mut self.first_plc
        } else {
            &mut self.first_world
        };
        first.get_or_insert(step);
    }

    pub(super) fn sample(&mut self, cursor: &Cursor, variables: &[String]) {
        let world = &cursor.world;
        let mut sample =
            json!({"step": world.steps(), "time": world.steps() as f64 / f64::from(world.hz())});
        if self.include.plc {
            sample["plc"] = plc(world, variables, self.filter.as_deref());
        }
        if self.include.parts {
            sample["parts"] = parts(world, &self.parts);
        }
        if self.include.cargo {
            sample["cargo"] = cargo(world, self.cargo.as_deref());
        }
        self.samples.push(sample);
    }

    fn finish(self, world: &mut World, outcome: Outcome, pos: Position) -> Value {
        let mut report = json!({});
        if let Some(step) = self.first_plc {
            report["firstPlcDifference"] = step.into();
        }
        if let Some(step) = self.first_world {
            report["firstWorldDifference"] = step.into();
        }
        if self.mode != Mode::Probe && matches!(outcome, Outcome::Finished | Outcome::FinalMismatch)
        {
            world.finish_flow();
            let (mut facts, overflow) = world.drain_events();
            let mut counts = serde_json::Map::new();
            for kind in facts.iter().filter_map(|f| f["kind"].as_str()) {
                let n = counts.entry(kind).or_insert(Value::from(0_u64));
                *n = (n.as_u64().unwrap_or_default() + 1).into();
            }
            report["counts"] = Value::Object(counts);
            report["omitted"] = (overflow + facts.len().saturating_sub(EVENTS)).into();
            facts.truncate(EVENTS);
            report["events"] = Value::Array(facts);
        }
        let mismatch = match outcome {
            Outcome::PlcMismatch => Some("plc"),
            Outcome::WorldMismatch | Outcome::FinalMismatch => Some("world"),
            _ => None,
        };
        let mut result = json!({
            "type":"analysis", "step":pos.step as u64, "checked":pos.checked,
            "mismatch":mismatch, "report":report
        });
        if self.mode == Mode::Probe {
            result["states"] = Value::Array(self.samples);
        }
        result
    }
}

impl Recording {
    pub(super) fn analyze(
        &mut self,
        mut analysis: Analysis,
        variables: &[String],
        catalog: &[u8],
    ) -> Result<Value, String> {
        let log = &mut self.log;
        let end = log["end"].as_u64().ok_or("Invalid replay length")?;
        let probe = analysis.mode == Mode::Probe;
        if probe == analysis.steps.is_empty()
            || analysis.steps.len() > MAX_PROBES
            || !analysis.steps.is_sorted()
            || analysis.steps.last().is_some_and(|&t| t > end)
        {
            return Err("Invalid replay probes".into());
        }
        let last = analysis.steps.last().copied().unwrap_or(end);
        let mut stop = end;
        let mut checks = Vec::new();
        for row in log["checks"].as_array().ok_or("Missing checks")? {
            let step = row["step"].as_u64().ok_or("Missing step")?;
            let plc = if row["plc"].is_null() {
                f64::NAN
            } else {
                row["plc"].as_f64().ok_or("Invalid PLC hash")?
            };
            checks.push([
                step as f64,
                plc,
                row["world"].as_f64().ok_or("Missing hash")?,
            ]);
            if step >= last && step < end {
                stop = step;
                break;
            }
        }
        let Value::Array(inputs) = log["inputs"].take() else {
            return Err("Missing inputs".into());
        };
        let times: Vec<_> = inputs
            .iter()
            .map(|row| row["step"].as_f64().unwrap_or(f64::NAN))
            .take_while(|step| stop == end || *step <= stop as f64)
            .collect();
        let probes: Vec<_> = analysis.steps.iter().map(|&t| t as f64).collect();
        let plan = Plan {
            inputs: &times,
            checks: &checks,
            probes: &probes,
            stop: stop as f64,
            end: end as f64,
            final_world: log["finalWorld"].as_f64().ok_or("Missing final hash")?,
        };
        let mut cursor = self.fresh_cursor(inputs)?;
        if !probe {
            cursor.world.collect_flow_facts();
        }
        let mut pos = Position {
            step: 0.,
            next: 0,
            checked: 0,
        };
        let compare = analysis.mode != Mode::Verify;
        let outcome = plan.run(
            &mut Playback {
                cursor: &mut cursor,
                scene: &self.scene,
                catalog,
                variables,
                analysis: Some(&mut analysis),
            },
            &mut pos,
            compare,
        );
        if cursor.failed || outcome == Outcome::Invalid {
            return Err("Unsupported replay input or invalid timeline".into());
        }
        Ok(analysis.finish(&mut cursor.world, outcome, pos))
    }
}

fn listed(values: &Value, pattern: Option<&str>) -> Value {
    let mut result = serde_json::Map::new();
    let mut total = 0;
    for (key, value) in values.as_object().into_iter().flatten() {
        if pattern.is_some_and(|m| !key.to_lowercase().contains(m)) {
            continue;
        }
        if total < LISTED {
            result.insert(key.clone(), value.clone());
        }
        total += 1;
    }
    let mut row = json!({});
    row["values"] = Value::Object(result);
    if total > LISTED {
        row["total"] = total.into();
    }
    row
}

fn plc(world: &World, variables: &[String], filter: Option<&str>) -> Value {
    let Some(mut frame) = world.plc_frame(variables.is_empty()) else {
        return Value::Null;
    };
    let filter = filter.filter(|s| !s.is_empty()).map(str::to_lowercase);
    let mut state = json!({});
    if variables.is_empty() {
        state["listed"] = listed(&frame["watch"], filter.as_deref());
    } else {
        let mut values = serde_json::Map::new();
        let mut missing = Vec::new();
        for name in variables {
            if let Some(value) = world.plc_watch(name) {
                values.insert(name.clone(), value);
            } else {
                missing.push(name);
            }
        }
        state["variables"] = Value::Object(values);
        if !missing.is_empty() {
            state["missing"] = json!(missing);
        }
    }
    for key in ["inputs", "outputs"] {
        state[key] = listed(&frame[key], filter.as_deref());
    }
    if let Value::Array(mut machines) = frame["machinePlcs"].take() {
        if machines.len() > LISTED {
            state["machinePlcCount"] = machines.len().into();
            machines.truncate(LISTED);
        }
        state["machinePlcs"] = Value::Array(machines);
    }
    state
}

fn fields(values: &crate::frame::Fields) -> Value {
    Value::Object(values.clone().into_iter().collect())
}

fn parts(world: &World, wanted: &[String]) -> Value {
    if wanted.is_empty() {
        let mut tags = serde_json::Map::new();
        let mut total = 0;
        for (id, frame) in world.frames().filter(|(_, f)| !f.tags.is_empty()) {
            if total < ROWS {
                tags.insert(id.to_owned(), fields(&frame.tags));
            }
            total += 1;
        }
        let mut result = json!({});
        result["tags"] = Value::Object(tags);
        if total > ROWS {
            result["total"] = total.into();
        }
        return result;
    }
    let mut out = serde_json::Map::new();
    for id in wanted {
        out.insert(id.clone(), json!({"tags":{}}));
    }
    for (id, f) in world.frames() {
        let Some(row) = out.get_mut(id) else {
            continue;
        };
        row["tags"] = fields(&f.tags);
        for (key, map) in [
            ("joints", &f.joints),
            ("values", &f.values),
            ("lamps", &f.lamps),
        ] {
            if !map.is_empty() {
                row[key] = fields(map);
            }
        }
        if let Some(speed) = f.speed {
            row["speed"] = speed.into();
        }
    }
    if world.steps() == 0 {
        // Conveyors start stopped. The first parts step samples the beams.
        let driven = world
            .parts
            .iter()
            .filter(|p| p.drive.is_some())
            .map(|p| p.id.as_str());
        let guided = world.guided.iter().flat_map(|g| g.conveyor_ids());
        for id in driven.chain(guided) {
            if let Some(row) = out.get_mut(id) {
                row["speed"] = 0.into();
            }
        }
        return Value::Object(out);
    }
    for (id, name, distance, color, hit) in world.motion_beams() {
        if let Some(row) = out.get_mut(id) {
            row["beams"][name] = json!({"distance":distance, "color":color, "hit":hit});
        }
    }
    for (id, name, marks) in world.beam_marks() {
        if let Some(row) = out.get_mut(id) {
            row["beams"][name]["marks"] = Value::Object(marks.clone());
        }
    }
    Value::Object(out)
}

// Match the editor's Math.round at half units, including negative coordinates.
fn round(value: f64) -> f64 {
    crate::publication::round(value * 1e4) / 1e4 + 0.
}

fn cargo(world: &World, wanted: Option<&[u32]>) -> Value {
    let selection = wanted.map(|ids| ids.iter().copied().collect::<HashSet<_>>());
    let mut rows = Vec::new();
    let mut total = 0;
    let layout = world.motion_layout();
    let mut shells = world.parcel_bounds();
    let detail = world.cargo_detail();
    let mut velocities = std::collections::HashMap::new();
    for (index, id) in detail["ids"].as_array().into_iter().flatten().enumerate() {
        if let Some(id) = id.as_u64() {
            velocities.insert(id as u32, index * 3);
        }
    }
    let mut contacts = std::collections::HashMap::new();
    for pair in detail["touching"].as_array().into_iter().flatten() {
        if let Some(id) = pair[0].as_u64() {
            contacts.insert(id as u32, &pair[1]);
        }
    }
    for (i, (id, pose)) in world.motion().enumerate() {
        if selection.as_ref().is_some_and(|ids| !ids.contains(&id)) {
            continue;
        }
        total += 1;
        if total > ROWS {
            break;
        }
        let mut body = json!({
            "id":id,
            "position":pose[..3].iter().map(|&n| round(f64::from(n))).collect::<Vec<_>>(),
            "rotation":pose[3..].iter().map(|&n| round(f64::from(n))).collect::<Vec<_>>(),
            "velocity":null,
            "touching":contacts.get(&id).copied().cloned().unwrap_or_else(|| json!([]))
        });
        if let Some(bounds) = shells.remove(&id) {
            body["shellBounds"] = bounds;
        }
        if let Some(part) = layout["partIds"][i].as_str().filter(|s| !s.is_empty()) {
            body["part"] = part.into();
        }
        if let Some(&j) = velocities.get(&id)
            && let Some(vector) = detail["velocities"]
                .as_array()
                .and_then(|v| v.get(j..j + 3))
        {
            body["velocity"] = json!(
                vector
                    .iter()
                    .filter_map(Value::as_f64)
                    .map(round)
                    .collect::<Vec<_>>()
            );
        }
        rows.push(body);
    }
    let mut result = json!({"count":world.products()});
    if total > ROWS {
        result["shown"] = ROWS.into();
    }
    if let Some(wanted) = wanted {
        let mut unseen = HashSet::new();
        let absent = wanted
            .iter()
            .filter(|&&id| unseen.insert(id) && !rows.iter().any(|row| row["id"] == id))
            .collect::<Vec<_>>();
        if !absent.is_empty() {
            result["absent"] = json!(absent);
        }
    }
    result["bodies"] = Value::Array(rows);
    result
}
