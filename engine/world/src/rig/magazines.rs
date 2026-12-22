//! A magazine owns the moving copies of a gripper link. The signals crate
//! decides which grips to close and when to advance the queue.
use super::{IDENTITY, Pose, Rig};
use crate::cargo::{Cargo, GripPort, Source, Spec};
use crate::{Frame, Sensors};
use serde::Deserialize;
use serde_json::{Value, json};

const MAX_SPAWNS_PER_TICK: usize = 8;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    name: String,
    product: String,
    spec: Option<Spec>,
    parent: Option<usize>,
    rest: [f64; 3],
    quat: [f64; 4],
    item_at: [f64; 3],
    places: Vec<[f64; 3]>,
    out: [f64; 3],
    stock: f64,
    starts_full: bool,
    speed: f64,
    move_time: f64,
    travel: f64,
    outlet: Option<String>,
    intake: Option<String>,
}

#[derive(Clone)]
pub(super) struct Magazine {
    name: String,
    runtime: oip_signals::Magazine,
    product: String,
    source: Option<Source>,
    parent: Option<usize>,
    link: usize,
    rest: [f64; 3],
    targets: Vec<usize>,
    copies: Vec<Pose>,
    quat: [f64; 4],
    item_at: [f64; 3],
    outlet: Option<usize>,
    intake: Option<usize>,
    grips: Vec<GripPort>,
    held: Vec<u8>,
    closed: Vec<u8>,
    positions: Vec<f64>,
    published: Vec<f64>,
    local: Vec<Pose>,
    grip_revision: u64,
}

impl Rig {
    pub(crate) fn bind_magazines(
        &mut self,
        id: &str,
        plan: &Value,
        sensors: &mut Sensors,
    ) -> Result<(), String> {
        let Some(bindings) = plan.get("magazines") else {
            return Ok(());
        };
        let m = &self.mechanism;
        for value in bindings.as_array().ok_or("Missing magazine array")? {
            let b: Binding = serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            let n = b.places.len();
            let link = m
                .links
                .iter()
                .position(|name| *name == b.name)
                .ok_or("Missing magazine link")?;
            let mut targets = Vec::new();
            for (mount, copy) in self
                .targets
                .copies
                .iter()
                .zip(plan["copies"].as_array().ok_or("Missing copies")?)
            {
                if copy["name"] == b.name {
                    if copy["instance"].as_u64() != Some(targets.len() as u64) {
                        return Err("Invalid magazine copy order".into());
                    }
                    targets.push(mount.at);
                }
            }
            if !(1..=8192).contains(&n)
                || (!targets.is_empty() && targets.len() != n)
                || b.parent.is_some_and(|i| i >= m.links.len())
                || b.starts_full != b.spec.is_some()
                || b.spec
                    .as_ref()
                    .is_some_and(|s| s.soft || s.product != b.product)
                || self.magazines.iter().any(|v| v.name == b.name)
            {
                return Err(format!("Invalid magazine {}", b.name));
            }
            let mut runtime = oip_signals::Magazine::from_places(b.places.as_flattened());
            let [x, y, z] = b.out;
            runtime.magazine_configure(
                b.starts_full,
                b.stock,
                b.speed,
                b.move_time,
                b.travel,
                x,
                y,
                z,
            );
            self.magazines.push(Magazine {
                source: b
                    .spec
                    .map(|spec| Source::magazine(id, m.root.p, m.fwd, spec)),
                local: if b.parent.is_some() && b.starts_full {
                    vec![IDENTITY; m.links.len()]
                } else {
                    Vec::new()
                },
                grips: vec![GripPort::default(); n],
                name: b.name,
                runtime,
                product: b.product,
                parent: b.parent,
                link,
                rest: b.rest,
                targets,
                copies: vec![IDENTITY; n],
                quat: b.quat,
                item_at: b.item_at,
                outlet: b
                    .outlet
                    .as_deref()
                    .map(|name| sensors.collect_zone(name))
                    .transpose()?,
                intake: b
                    .intake
                    .as_deref()
                    .map(|name| sensors.collect_zone(name))
                    .transpose()?,
                held: vec![0; n],
                closed: vec![0; n],
                positions: vec![0.; n * 3],
                published: vec![f64::NAN; n * 3],
                grip_revision: u64::MAX,
            });
        }
        Ok(())
    }

    pub(crate) fn has_magazines(&self) -> bool {
        !self.magazines.is_empty()
    }

    pub(crate) fn magazine_names(&self) -> impl Iterator<Item = &str> {
        self.magazines.iter().map(|m| m.name.as_str())
    }

    pub(crate) fn magazine_index(&self, link: &str) -> Option<usize> {
        self.magazines.iter().position(|m| m.name == link)
    }

    /// The count and the empty flag the last step left.
    pub(crate) fn magazine_stock(&self, index: usize) -> (usize, bool) {
        self.magazines[index].runtime.stock()
    }

    pub(crate) fn dispense(&mut self, link: &str) -> bool {
        let Some(magazine) = self.magazines.iter_mut().find(|m| m.name == link) else {
            return false;
        };
        magazine.runtime.magazine_request();
        true
    }

    pub(crate) fn step_magazines(
        &mut self,
        id: &str,
        hz: u32,
        sensors: &Sensors,
        cargo: &mut Cargo,
        part_start: usize,
        frame: &mut Frame,
    ) -> Result<(), String> {
        // A source on this part takes the first requests. Only publish the
        // stock we add here. Unserved places stay queued until the next tick.
        let first = cargo.boxes.len();
        for mag in &mut self.magazines {
            let started = mag.runtime.magazine_started();
            let occupied =
                started && sensors.magazine_contains(mag.outlet, &mag.product, false, cargo);
            let loose = started && sensors.magazine_contains(mag.intake, &mag.product, true, cargo);
            let mut next = mag.runtime.step_columns(
                1. / hz as f64,
                cargo.step_count as f64 / hz as f64,
                occupied,
                loose,
                &mag.held,
                &mut mag.closed,
                &mut mag.positions,
            );
            if next >= 0 {
                let source = mag.source.as_mut().ok_or("Missing magazine stock")?;
                source.place(self.mechanism.root.p, self.mechanism.fwd);
                let parent = if let Some(i) = mag.parent {
                    // World placement is applied by Source::spawn, once.
                    self.fk.place(
                        &self.mechanism.commands,
                        &mut mag.local,
                        self.incline,
                        IDENTITY,
                    );
                    mag.local[i]
                } else {
                    IDENTITY
                };
                while next >= 0 && cargo.boxes.len() - part_start < MAX_SPAWNS_PER_TICK {
                    let p = std::array::from_fn(|j| {
                        mag.positions[next as usize * 3 + j] + mag.item_at[j]
                    });
                    let pose = parent.compose(Pose { p, q: mag.quat });
                    let [x, _, z] = crate::contact_scene::conveyor::rotate(pose.q, [1., 0., 0.]);
                    let yaw = if x.hypot(z) > 1e-6 {
                        libm::atan2(-z, x)
                    } else {
                        0.
                    };
                    // The host omits zero yaw. Preserve positive zero in the
                    // quaternion bytes used by contact recording hashes.
                    cargo.make_stock(source, pose.p, if yaw == 0. { 0. } else { yaw })?;
                    next = mag.runtime.magazine_made();
                }
            }
            if mag.published != mag.positions {
                // Poses in the frame are parent-local. The solver and grips
                // share the inverse-link transform for each moving copy.
                let [x, y, z, w] = mag.quat;
                let inverse = Pose {
                    p: [0.; 3],
                    q: [-x, -y, -z, w],
                };
                if !frame.sub_poses.contains_key(&mag.name) {
                    let poses = mag
                        .positions
                        .as_chunks::<3>()
                        .0
                        .iter()
                        .map(|p| json!({"position":p,"quat":mag.quat}))
                        .collect::<Vec<_>>();
                    frame
                        .sub_poses
                        .insert(mag.name.clone(), json!({"instances":poses}));
                }
                let poses = &mut frame.sub_poses[&mag.name]["instances"];
                for (i, position) in mag.positions.as_chunks::<3>().0.iter().enumerate() {
                    if position == &mag.published[3 * i..3 * i + 3] {
                        continue;
                    }
                    let p = std::array::from_fn(|j| position[j] - mag.rest[j]);
                    mag.copies[i] = inverse.compose(Pose { p, q: mag.quat });
                    if let Some(&at) = mag.targets.get(i) {
                        self.targets.data[at..at + 7].copy_from_slice(bytemuck::cast_slice(
                            std::slice::from_ref(&mag.copies[i]),
                        ));
                        self.mechanism.dirty = true;
                    }
                    let out = &mut poses[i]["position"];
                    for j in 0..3 {
                        out[j] = position[j].into();
                    }
                }
                mag.published.copy_from_slice(&mag.positions);
                mag.grip_revision = u64::MAX;
            }
        }
        cargo.publish_dispensed(first, id)
    }

    pub(super) fn grip_magazines(&mut self, cargo: &mut Cargo, part: &str) -> Result<(), String> {
        for mag in &mut self.magazines {
            let link = self.poses[mag.link];
            let moved = self.moved_last || mag.grip_revision != cargo.grip_revision;
            for i in 0..mag.grips.len() {
                // An empty, closed hand keeps looking for new stock. A parked
                // hand that still holds its item needs no physics writes.
                if !moved
                    && (mag.held[i] != 0 || cargo.boxes.is_empty())
                    && mag.held[i] == mag.closed[i]
                {
                    continue;
                }
                if mag.held[i] == 0 && mag.closed[i] == 0 {
                    continue;
                }
                let pose = link.compose(mag.copies[i]);
                let (held, _) = cargo.grip(
                    part,
                    &mag.name,
                    &mut mag.grips[i],
                    mag.closed[i] != 0,
                    bytemuck::cast(pose),
                )?;
                mag.held[i] = held as u8;
            }
            mag.grip_revision = cargo.grip_revision;
        }
        Ok(())
    }
}
