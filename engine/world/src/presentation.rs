//! Editor samples are independent of the platform's renderer and transport.
pub(crate) mod columns;
use crate::{Dressing, Tags, World};
use serde_json::{Value, json};

#[derive(Clone, Default)]
struct Drive {
    speed: Option<f64>,
    time: f64,
    travel: f64,
    distance: f64,
    reverse: bool,
}

impl Drive {
    // Commands take effect at the beginning of their step. Integrate at
    // every speed change even when the editor misses several commands.
    fn update(&mut self, speed: f64, time: f64) -> bool {
        if self.speed == Some(speed) {
            return false;
        }
        let previous = self.speed.replace(speed).unwrap_or(0.);
        let delta = previous * (time - self.time);
        self.time = time;
        self.travel += delta;
        self.distance += delta.abs();
        self.reverse = (if speed == 0. { previous } else { speed }) < 0.;
        true
    }
}

/// Keep belt travel at solver frequency, including between UI frames.
#[derive(Default)]
pub struct Presentation {
    drives: Vec<Drive>,
    editor: Editor,
}

impl Presentation {
    /// A live editor decodes changed cells in stable tag banks.
    pub fn compact_io(&mut self) {
        self.editor.tag_changes = Some(Vec::new());
    }

    pub fn track(&mut self, world: &World) -> bool {
        let start = world.steps().saturating_sub(1) as f64 / world.hz() as f64;
        self.drives
            .resize_with(world.frames().len(), Drive::default);
        let mut changed = false;
        for ((_, frame), drive) in world.frames().zip(&mut self.drives) {
            if let Some(speed) = frame.speed
                && drive.update(speed, start)
            {
                changed = true;
            }
        }
        self.editor.drives_changed |= changed;
        changed
    }

    /// Belt travel at the last tracked step, for a keyframe.
    pub fn drives(&self) -> ReviewMotion {
        ReviewMotion(self.drives.clone())
    }

    /// Continue from an earlier step. The next sample needs a new layout.
    pub fn rewind(&mut self, drives: ReviewMotion) {
        self.drives = drives.0;
        self.editor.drives_changed = true;
    }

    pub fn emit(&mut self, world: &World, layout: u32, header: &mut Value) -> Vec<f32> {
        self.editor.emit(world, layout, &self.drives, header)
    }
}

/// Review builds one independent sample. It has no access to the running
/// publisher or its shared motion stream.
#[derive(Clone, Default)]
pub struct ReviewMotion(Vec<Drive>);
impl ReviewMotion {
    pub fn track(&mut self, world: &World) {
        self.0.resize_with(world.frames().len(), Drive::default);
        let start = world.steps().saturating_sub(1) as f64 / world.hz() as f64;
        for ((_, frame), drive) in world.frames().zip(&mut self.0) {
            if let Some(speed) = frame.speed {
                drive.update(speed, start);
            }
        }
    }
    pub fn sample(&self, world: &World, variables: &[String]) -> (Value, Vec<f32>) {
        let (mut header, poses) = self.frame(world);
        let mut plc = world.plc_frame(variables.is_empty()).unwrap_or_default();
        if !variables.is_empty() && !plc.is_null() {
            let watch = variables
                .iter()
                .filter_map(|name| world.plc_watch(name).map(|value| (name.clone(), value)))
                .collect();
            plc["watch"] = Value::Object(watch);
        }
        header["plc"] = plc;
        (header, poses)
    }
    pub(crate) fn frame(&self, world: &World) -> (Value, Vec<f32>) {
        let mut header = json!({"type":"frame","count":world.products(),"simTime":world.steps() as f64/world.hz() as f64,
            "step":world.steps()});
        let poses = Editor::default().emit(world, 1, &self.0, &mut header);
        (header, poses)
    }
}

#[derive(Default)]
struct Editor {
    layout: u32,
    poses: Vec<[f32; 7]>,
    records: Tags,
    tag_changes: Option<Vec<usize>>,
    drives_changed: bool,
    beams: Vec<(f64, [f64; 3], bool)>,
    marked_beams: bool,
    dressings: Vec<Dressing>,
}

impl World {
    pub(crate) fn publish_links(&self, header: &mut Value) {
        let mut links = Tags::new();
        let mut start = 0;
        for (part, poses) in self.motion_links() {
            links.insert(part.to_owned(), json!([start, poses.len()]));
            start += poses.len();
        }
        header["nativeLinks"] = Value::Object(links);
        header["nativeBeams"] = json!(
            self.motion_beams()
                .map(|(part, name, ..)| (part, name))
                .collect::<Vec<_>>()
        );
    }
}

impl Editor {
    fn emit(
        &mut self,
        world: &World,
        layout: u32,
        drives: &[Drive],
        header: &mut Value,
    ) -> Vec<f32> {
        // The ring can change layout between editor samples. Compare with
        // the last delivered layout, never with the preceding solver step.
        let changed = self.layout != layout;
        if changed {
            self.layout = layout;
            let Value::Object(columns) = world.motion_layout() else {
                unreachable!()
            };
            header.as_object_mut().unwrap().extend(columns);
            world.publish_links(header);
            self.poses.resize(world.products(), [0.; 7]);
        }
        let mut payload = Vec::new();
        let mut rows = Vec::new();
        for (i, (_, pose)) in world.motion().enumerate() {
            if changed || self.poses[i] != *pose {
                self.poses[i] = *pose;
                payload.extend_from_slice(pose);
                if !changed {
                    rows.push(i);
                }
            }
        }
        if !changed && rows.len() < world.products() {
            header["poseRows"] = json!(rows);
        }
        let films = world.dressings();
        if changed {
            header["dressings"] = json!(films);
            films.clone_into(&mut self.dressings);
        } else if films != self.dressings {
            let mut updates = Vec::new();
            for (i, film) in films.iter().enumerate() {
                if let Some(previous) = self.dressings.get_mut(i) {
                    if previous == film {
                        continue;
                    }
                    previous.clone_from(film);
                } else {
                    self.dressings.push(film.clone());
                }
                updates.push((i, film));
            }
            self.dressings.truncate(films.len());
            header["dressingsPatch"] = json!({"length": films.len(), "changed": updates});
        }
        self.records(world, drives, header, changed);
        let mut surfaces = Vec::new();
        world.for_each_parcel(|id, vertices| {
            surfaces.push((id, vertices.len()));
            payload.extend_from_slice(vertices);
        });
        if !surfaces.is_empty() {
            header["surfaces"] = json!(surfaces);
        }
        payload
    }

    // The layout fixes beam order. Mark payloads can change even when the
    // distance and color stay constant, including when the last mark clears.
    fn beams_changed(&mut self, world: &World, layout_changed: bool) -> bool {
        let marked = world.beam_marks().next().is_some();
        let mut beams = layout_changed || marked || self.marked_beams;
        self.marked_beams = marked;
        let mut n = 0;
        for (_, _, distance, color, hit) in world.motion_beams() {
            let reading = (distance, color, hit);
            if let Some(old) = self.beams.get_mut(n) {
                beams |= *old != reading;
                *old = reading;
            } else {
                self.beams.push(reading);
                beams = true;
            }
            n += 1;
        }
        beams |= self.beams.len() != n;
        self.beams.truncate(n);
        beams
    }

    fn records(
        &mut self,
        world: &World,
        drives: &[Drive],
        header: &mut Value,
        layout_changed: bool,
    ) {
        let speeds = std::mem::take(&mut self.drives_changed) || layout_changed;
        let beams = self.beams_changed(world, layout_changed);
        // Compare the borrowed machine tables before allocating any JSON.
        // Most factories have many constant command and feedback columns.
        const FIELDS: [&str; 6] = [
            "joints",
            "subPoses",
            "lamps",
            "displays",
            "values",
            "copySpeeds",
        ];
        fn columns(f: &crate::Frame) -> [&crate::frame::Fields; 6] {
            [
                &f.joints,
                &f.sub_poses,
                &f.lamps,
                &f.displays,
                &f.values,
                &f.copy_speeds,
            ]
        }
        columns::tags(world, &mut self.records, header, self.tag_changes.as_mut());
        let mut rebuild = [layout_changed; FIELDS.len()];
        let mut counts = [0usize; FIELDS.len()];
        if !layout_changed {
            let before = FIELDS.map(|name| self.records[name].as_object().unwrap());
            for (id, frame) in world.frames() {
                for (i, row) in columns(frame).into_iter().enumerate() {
                    if !rebuild[i] && !row.is_empty() {
                        counts[i] += 1;
                        rebuild[i] = before[i]
                            .get(id)
                            .and_then(Value::as_object)
                            .is_none_or(|last| !last.iter().eq(row));
                    }
                }
            }
            for i in 0..FIELDS.len() {
                rebuild[i] |= counts[i] != before[i].len();
            }
        }
        // An absent column retains its last snapshot. An empty one clears it.
        let mut next = Tags::new();
        for (field, include) in FIELDS.into_iter().zip(rebuild).chain([
            ("basePoses", true),
            ("conveyorSpeeds", speeds),
            ("conveyorMotion", speeds),
            ("beamHits", beams),
            ("marks", true),
        ]) {
            if include {
                next.insert(field.into(), Value::Object(Tags::new()));
            }
        }
        for ((id, frame), drive) in world.frames().zip(drives) {
            for (i, row) in columns(frame).into_iter().enumerate() {
                if rebuild[i] && !row.is_empty() {
                    next[FIELDS[i]][id] = Value::Object(row.clone().into_iter().collect());
                }
            }
            if let (Some(pos), Some(fwd)) = (frame.pos, frame.fwd) {
                next["basePoses"][id] = json!({"pos":pos, "yaw": (-fwd[2]).atan2(fwd[0])});
            }
            if speeds && let Some(speed) = frame.speed {
                next["conveyorSpeeds"][id] = speed.into();
                next["conveyorMotion"][id] = json!({"time":drive.time, "travel":drive.travel,
                    "distance":drive.distance, "reverse":drive.reverse});
            }
        }
        if beams {
            for (id, name, distance, color, hit) in world.motion_beams() {
                next["beamHits"][id][name] = json!({"distance":distance, "color":color, "hit":hit});
            }
            for (id, name, marks) in world.beam_marks() {
                next["beamHits"][id][name]["marks"] = Value::Object(marks.clone());
            }
        }
        for (id, marks) in world.product_marks() {
            next["marks"][id] = Value::Object(marks.clone());
        }
        for (key, value) in next {
            let Some(before) = self.records.get_mut(&key) else {
                header[key.as_str()] = value.clone();
                self.records.insert(key, value);
                continue;
            };
            if *before == value {
                continue;
            }
            let mut set = Tags::new();
            let old = before.as_object().unwrap();
            let now = value.as_object().unwrap();
            for (part, row) in now {
                if old.get(part) != Some(row) {
                    set.insert(part.clone(), row.clone());
                }
            }
            let drop: Vec<_> = old.keys().filter(|part| !now.contains_key(*part)).collect();
            let patch = &mut header["recordPatches"][key.as_str()];
            patch["set"] = Value::Object(set);
            patch["drop"] = Value::Array(
                drop.into_iter()
                    .map(|id| Value::String(id.clone()))
                    .collect(),
            );
            *before = value;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn factory() -> World {
        let mut floor = [0f32; 25];
        floor[6] = 1.;
        floor[18] = 1.;
        floor[21..24].copy_from_slice(&[2., 0.1, 2.]);
        let product = json!({
            "kind":0,"product":"box","caps":0,"half":[0.25,0.25,0.25],
            "color":[1,0,0],"mass":3,"friction":0.5,"sensor":[],
            "pieces":[{"pose":[0,0,0,0,0,0,1],"geometry":[0,0,0.25,0.25,0.25,0]}]
        });
        let feed = json!({
            "id":"feed","run":"run","count":"made","pos":[1,1,0],"fwd":[1,0,0],
            "offset":[0,0,0],"yaw":0,"floor":-0.25,"periodSec":1,"disabled":false,
            "rearm":false,"keepSpacing":true,"spec":product
        });
        World::from_plan(json!({
            "version":1, "hz":60, "plc":null,
            "layout":{"bodies":[{"pieces":1,"words":floor.map(f32::to_bits)}],
                "floors":[1],"decks":[],"facets":[],"seams":[],"stock":[]},
            "parts":[{"id":"feed","packageId":"oip.box-spawner",
                "beams":[{"name":"eye","dir":[1,0,0],"origin":[0,1.25,0],"range":2}]}],
            "cargo":{"restitution":0, "stock":[], "units":[], "grips":[], "dispensers":[],
                "feeds":[feed]}
        }))
        .unwrap()
    }

    #[test]
    fn retained_records_match_full_snapshots_after_skipped_steps_and_replacement() {
        let mut world = factory();
        let mut retained = Editor::default();
        let mut drive = ReviewMotion::default();
        for i in 1..=125 {
            world.step().unwrap();
            drive.track(&world);
            if i % 5 != 0 {
                continue;
            }
            let mut header = json!({});
            let layout = world.layout_revision() as u32 + 1;
            retained.emit(&world, layout, &drive.0, &mut header);
            let mut full = Editor::default();
            full.emit(&world, layout, &drive.0, &mut json!({}));
            assert_eq!(retained.records, full.records);
            let mut same = json!({});
            retained.emit(&world, layout, &drive.0, &mut same);
            assert!(same.get("recordPatches").is_none());
        }
        let mut replacement = factory();
        replacement.step().unwrap();
        let mut header = json!({});
        retained.emit(&replacement, u32::MAX, &drive.0, &mut header);
        let mut full = Editor::default();
        full.emit(&replacement, 1, &drive.0, &mut json!({}));
        assert_eq!(retained.records, full.records);
    }

    #[test]
    fn reordered_and_replaced_tag_rows_reset_the_dense_baseline() {
        for compact in [false, true] {
            let mut world = factory();
            let mut publisher = Presentation::default();
            if compact {
                publisher.compact_io();
            }
            publisher.track(&world);
            let mut send = |world: &World, layout| {
                let mut header = json!({});
                publisher.emit(world, layout, &mut header);
                header
            };
            fn row(world: &mut World) -> &mut crate::frame::Fields {
                &mut world.parts[0].frame.tags
            }
            let n = columns::BANK;
            for i in 0..n {
                row(&mut world).insert(format!("A[{i}]"), Value::Bool(false));
            }
            assert_eq!(send(&world, 1)["tags"]["feed"]["A[0]"], false);
            row(&mut world).swap_indices(0, 1);
            let changed = send(&world, 1);
            let updated = changed["recordPatches"]["tags"]["set"]["feed"]
                .as_object()
                .unwrap();
            assert_eq!(updated.keys().next().unwrap(), "A[1]");
            for bit in row(&mut world).values_mut().take(n - 1) {
                *bit = true.into();
            }
            row(&mut world).swap_indices(1, n - 1);
            let replaced = send(&world, 2);
            assert_eq!(
                replaced["recordPatches"]["tags"]["set"]["feed"]["A[0]"],
                true
            );
            for bit in row(&mut world).values_mut() {
                *bit = (!bit.as_bool().unwrap()).into();
            }
            let next = send(&world, 2);
            let patch = &next["recordPatches"]["tags"];
            if compact {
                assert_eq!(
                    patch["cells"]["feed"]["values"],
                    format!("01{}", "0".repeat(n - 2))
                );
            } else {
                assert_eq!(patch["set"]["feed"][format!("A[{}]", n - 1)], true);
            }
            row(&mut world).clear();
            assert_eq!(
                send(&world, 2)["recordPatches"]["tags"]["drop"],
                json!(["feed"])
            );
            row(&mut world).insert("level".into(), 0.0.into());
            send(&world, 2);
            row(&mut world)["level"] = (-0.0).into();
            let signed = send(&world, 2);
            assert!(
                signed["recordPatches"]["tags"]["set"]["feed"]["level"]
                    .as_f64()
                    .unwrap()
                    .is_sign_negative()
            );
            assert!(send(&world, 2).get("recordPatches").is_none());
        }
    }

    #[test]
    fn belt_reversals_between_ui_samples_preserve_total_distance() {
        let mut d = Drive::default();
        assert!(d.update(2., 0.));
        assert!(!d.update(2., 1.));
        assert!(d.update(-1., 2.));
        assert!(d.update(0., 5.));
        assert!(d.reverse);
        assert_eq!(d.travel, 1.);
        assert_eq!(d.distance, 7.);
    }
}
