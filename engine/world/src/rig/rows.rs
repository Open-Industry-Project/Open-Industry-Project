//! A row's items stand where the part's script puts them, each on its own.
//! An item can also carry a belt and a gripper of its own.
use super::{GripIndex, IDENTITY, Pose, Rig, bridge};
use crate::Frame;
use crate::contact_scene::conveyor::rotate;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Binding {
    name: String,
    rest: [f64; 3],
    quat: [f64; 4],
    /// The items' rest positions beside the link, in its parent's frame.
    places: Vec<[f64; 3]>,
    /// The body and the contact slot of each item's belt.
    #[serde(default)]
    belts: Vec<(u32, usize)>,
}

#[derive(Clone)]
struct Belt {
    body: u32,
    slot: usize,
    speed: f64,
    running: bool,
}

#[derive(Clone)]
pub(super) struct Row {
    name: String,
    link: usize,
    /// Each item seen from the link.
    pub(super) local: Vec<Pose>,
    grips: Vec<GripIndex>,
    belts: Vec<Belt>,
    rest: Pose,
    inverse: Pose,
    places: Vec<[f64; 3]>,
    targets: Vec<usize>,
    last: Vec<[f64; 6]>,
}

/// Turns about X, then Y, then Z, as a rig link's rotation.
fn turn(angles: &[f64]) -> [f64; 4] {
    let [x, y, z] = std::array::from_fn(|i| libm::sin(angles[i] / 2.));
    let [a, b, c] = std::array::from_fn(|i| libm::cos(angles[i] / 2.));
    [
        x * b * c + a * y * z,
        a * y * c - x * b * z,
        a * b * z + x * y * c,
        a * b * c - x * y * z,
    ]
}

impl Rig {
    pub(super) fn bind_rows(&mut self, plan: &Value) -> Result<(), String> {
        let Some(rows) = plan.get("rows") else {
            return Ok(());
        };
        for value in rows.as_array().ok_or("Missing row table")? {
            let b = Binding::deserialize(value).map_err(|e| format!("Row: {e}"))?;
            let targets: Vec<_> = self
                .targets
                .copies
                .iter()
                .zip(plan["copies"].as_array().ok_or("Missing copies")?)
                .filter(|(_, copy)| copy["name"] == b.name)
                .map(|(mount, _)| mount.at)
                .collect();
            if !targets.is_empty() && targets.len() != b.places.len() {
                return Err(format!("Invalid row {}", b.name));
            }
            let [x, y, z, w] = b.quat;
            let back = Pose {
                p: [0.; 3],
                q: [-x, -y, -z, w],
            };
            let away = back.compose(Pose {
                p: b.rest.map(|v| -v),
                ..IDENTITY
            });
            let link = self
                .mechanism
                .links
                .iter()
                .position(|name| *name == b.name)
                .ok_or("Missing row link")?;
            if !b.belts.is_empty() && b.belts.len() != b.places.len() {
                return Err(format!("Invalid belts on row {}", b.name));
            }
            let inverse = Pose { p: away.p, ..back };
            self.rows.push(Row {
                name: b.name,
                link,
                local: b
                    .places
                    .iter()
                    .map(|&p| inverse.compose(Pose { p, q: b.quat }))
                    .collect(),
                grips: Vec::new(),
                belts: b
                    .belts
                    .into_iter()
                    .map(|(body, slot)| Belt {
                        body,
                        slot,
                        speed: 0.,
                        running: false,
                    })
                    .collect(),
                rest: Pose {
                    p: b.rest,
                    q: b.quat,
                },
                inverse,
                last: vec![[f64::NAN; 6]; b.places.len()],
                places: b.places,
                targets,
            });
        }
        Ok(())
    }

    pub(crate) fn row_index(&self, name: &str) -> Option<usize> {
        self.rows.iter().position(|row| row.name == name)
    }

    /// `axis` gives an item's commanded value on one of six axes, if any.
    pub(crate) fn pose_row(
        &mut self,
        index: usize,
        turned: bool,
        axis: impl Fn(usize, usize) -> Option<f64>,
        frame: &mut Frame,
    ) {
        let row = &mut self.rows[index];
        let n = row.places.len();
        // An edit can keep the frame and replace the rig, or the reverse.
        if frame
            .sub_poses
            .get(&row.name)
            .is_none_or(|poses| poses["instances"].as_array().is_none_or(|a| a.len() != n))
        {
            row.last.fill([f64::NAN; 6]);
            frame
                .sub_poses
                .insert(row.name.clone(), json!({"instances":vec![Value::Null; n]}));
        }
        let poses = &mut frame.sub_poses[&row.name]["instances"];
        for i in 0..n {
            let commands: [_; 6] = std::array::from_fn(|k| axis(i, k));
            if commands.iter().all(Option::is_none) {
                continue;
            }
            let next: [f64; 6] = std::array::from_fn(|k| {
                commands[k].unwrap_or(if k < 3 { row.places[i][k] } else { 0. })
            });
            if next == row.last[i] || next.iter().any(|v| !v.is_finite()) {
                continue;
            }
            row.last[i] = next;
            let p = [next[0], next[1], next[2]];
            let q = if turned { turn(&next[3..]) } else { row.rest.q };
            let local = row.inverse.compose(Pose { p, q });
            row.local[i] = local;
            // A gripper follows an item that has no body.
            self.mechanism.dirty |= !row.grips.is_empty();
            if let Some(&at) = row.targets.get(i) {
                self.targets.data[at..at + 7]
                    .copy_from_slice(bytemuck::cast_slice(std::slice::from_ref(&local)));
                self.mechanism.dirty = true;
            }
            poses[i] = json!({"position":p});
            if turned {
                poses[i]["rotation"] = json!(next[3..]);
            }
        }
    }

    pub(crate) fn bind_row_grips(&mut self, index: usize) {
        let row = &mut self.rows[index];
        for i in 0..row.places.len() {
            let grip = self
                .mechanism
                .add_grip(format!("{}#{i}", row.name), row.link, Some(i));
            self.mechanism.grips.last_mut().unwrap().row = Some(index);
            row.grips.push(grip);
        }
    }

    /// Closes the gripper of an item and says whether it holds a load. An item
    /// past the end of the row has none.
    pub(crate) fn grip_item(&mut self, index: usize, item: usize, on: bool) -> bool {
        self.rows[index]
            .grips
            .get(item)
            .is_some_and(|&grip| self.mechanism.set_grip(grip, on))
    }

    /// Sets the belt speed of every item in m/s. Items without a command stand still.
    pub(crate) fn run_belts(
        &mut self,
        index: usize,
        speed: impl Fn(usize) -> f64,
        frame: &mut Frame,
    ) {
        let row = &mut self.rows[index];
        let mut changed = !frame.copy_speeds.contains_key(&row.name);
        for (i, belt) in row.belts.iter_mut().enumerate() {
            let next = Some(speed(i)).filter(|v| v.is_finite()).unwrap_or(0.);
            changed |= belt.speed != next;
            belt.speed = next;
        }
        if changed {
            let speeds: Value = row.belts.iter().map(|belt| belt.speed).collect();
            crate::frame::put(&mut frame.copy_speeds, &row.name, speeds);
        }
    }

    /// Contacts take a belt's velocity in the scene. The body's own motion is
    /// added at each contact.
    pub(crate) fn drive_belts(
        &mut self,
        world: usize,
        facets: &mut [[f64; 16]],
        started: &mut Vec<u32>,
    ) -> Result<(), String> {
        for belt in self.rows.iter_mut().flat_map(|row| &mut row.belts) {
            let running = belt.speed != 0.;
            if !running && !belt.running {
                continue;
            }
            if running && !belt.running {
                started.push(belt.body);
            }
            belt.running = running;
            let velocity = if running {
                let rotation =
                    bridge::with_buffers(world, |b| b.factory.state(belt.body).map(|s| s.rotation))
                        .flatten()
                        .ok_or("Invalid belt body")?;
                rotate(rotation.map(f64::from), [belt.speed, 0., 0.])
            } else {
                [0.; 3]
            };
            let facet = facets.get_mut(belt.slot).ok_or("Invalid belt slot")?;
            let old = *facet;
            facet[0] = 1.;
            facet[1..4].copy_from_slice(&velocity);
            if old != *facet {
                bridge::with_buffers(world, |b| *b.factory.drive_mut(belt.slot) = *facet);
            }
        }
        Ok(())
    }
}
