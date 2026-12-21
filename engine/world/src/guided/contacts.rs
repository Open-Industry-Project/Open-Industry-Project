//! Snapshot-only contact labels. Sleeping and pinned cases still count as touching.
use super::{
    Line,
    io::{key, number},
    list,
};
use oip_cargo_geometry::host::{self as geo, Bounds, Group, Pose, Session, V};
use serde_json::Value;
use std::collections::BTreeSet;

// Shared tolerance with the contact world's detail view.
const GAP: f64 = 0.005;

#[derive(Clone)]
pub(super) struct Collider {
    name: String,
    pose: Pose,
    half: V,
    bounds: Bounds,
    stop: Option<usize>,
    cargo: Option<usize>,
}

impl Collider {
    fn new(name: String, pose: Pose, half: V) -> Self {
        Self {
            name,
            pose,
            half,
            bounds: pose.bounds(half, 0.),
            stop: None,
            cargo: None,
        }
    }

    pub fn compile(spec: &Value) -> Result<Vec<Self>, String> {
        let mut shapes = Vec::new();
        let solids = spec["solids"].as_array().map_or(&[][..], Vec::as_slice);
        let belts = list(&spec["belts"])?;
        let stops = list(&spec["stops"])?;
        for (i, b) in solids.iter().chain(belts).chain(stops).enumerate() {
            let name = key(b, "id");
            let p = ["x", "y", "z"].map(|k| number(&b[k]));
            let half = ["hx", "hy", "hz"].map(|k| number(&b[k]));
            let (s, c) = (number(&b["yaw"]) * 0.5).sin_cos();
            let yaw = [0., s, 0., c];
            let rotate = |pitch: f64| {
                let (s, c) = (pitch * 0.5).sin_cos();
                geo::mul(yaw, [0., 0., s, c])
            };
            if let Some(panels) = b["panels"].as_array() {
                for f in panels {
                    let [dx, _, dz] = geo::apply(yaw, [number(&f["x"]), 0., 0.]);
                    let p = [p[0] + dx, number(&f["y"]), p[2] + dz];
                    let q = rotate(number(&f["s"]).atan2(number(&f["c"])));
                    shapes.push(Self::new(
                        name.into(),
                        Pose { p, q },
                        [number(&f["hx"]), number(&f["hy"]), half[2]],
                    ));
                }
            } else if b["shape"].is_object() {
                let q =
                    serde_json::from_value(b["shape"]["q"].clone()).map_err(|e| e.to_string())?;
                let half = serde_json::from_value(b["shape"]["half"].clone())
                    .map_err(|e| e.to_string())?;
                shapes.push(Self::new(name.into(), Pose { p, q }, half));
            } else {
                let mut shape = Self::new(
                    name.into(),
                    Pose {
                        p,
                        q: rotate(number(&b["pitch"])),
                    },
                    half,
                );
                if let Some(index) = i.checked_sub(solids.len() + belts.len()) {
                    shape.stop = Some(index);
                    shape.name.push_str(" (collider)");
                }
                shapes.push(shape);
            }
        }
        Ok(shapes)
    }
}

impl Line {
    /// A stopped load can touch the blade even while sleeping. Test
    /// only the blades at their published positions when a stall starts.
    pub(crate) fn stall_contacts(&self, cargo: &[f32; 7], half: V) -> Vec<String> {
        if self.stops.is_empty() {
            return Vec::new();
        }
        let pose = Pose::read(&cargo.map(f64::from));
        let mut query = Session::default();
        let mut params = [0.; 13];
        params[10..].copy_from_slice(&half);
        let mut touching = Vec::new();
        for blade in &self.colliders {
            let Some(i) = blade.stop else { continue };
            let mut at = blade.pose;
            at.p[1] += self.stops[i].after;
            params[..3].copy_from_slice(&blade.half.map(|h| h + GAP));
            at.relative(pose).write(&mut params[3..10]);
            if query.command(Group::Geometry, &mut params, || geo::boxes_overlap()) {
                touching.push(blade.name.clone());
            }
        }
        touching
    }

    pub(super) fn touching(&self) -> Vec<(u32, BTreeSet<String>)> {
        if self.bodies.is_empty() {
            return Vec::new();
        }
        let mut boxes = self.colliders.clone();
        for b in &mut boxes {
            if let Some(i) = b.stop {
                b.pose.p[1] += self.stops[i].after;
                b.bounds = b.pose.bounds(b.half, 0.);
            }
        }
        let mut span = Bounds {
            lo: [f64::INFINITY; 3],
            hi: [f64::NEG_INFINITY; 3],
        };
        let mut contacts = Vec::with_capacity(self.bodies.len());
        for (i, body) in self.bodies.iter().enumerate() {
            let pose = Pose::read(&body.pose.map(f64::from));
            let half = self.sources[body.feed].half.map(|v| f64::from(v as f32));
            let mut b = Collider::new(format!("cargo {}", body.id), pose, half);
            b.cargo = Some(i);
            let mut names = BTreeSet::new();
            if b.bounds.lo[1] <= GAP {
                names.insert("floor".into());
            }
            contacts.push((body.id, names));
            for k in [0, 2] {
                span.lo[k] = span.lo[k].min(b.bounds.lo[k]);
                span.hi[k] = span.hi[k].max(b.bounds.hi[k]);
            }
            boxes.push(b);
        }
        let axis = if span.hi[0] - span.lo[0] >= span.hi[2] - span.lo[2] {
            0
        } else {
            2
        };
        boxes.sort_by(|a, b| a.bounds.lo[axis].total_cmp(&b.bounds.lo[axis]));
        let mut geo = Session::default();
        let mut params = [0.; 13];
        for (i, a) in boxes.iter().enumerate() {
            params[..3].copy_from_slice(&a.half.map(|v| v + GAP));
            for b in &boxes[i + 1..] {
                if b.bounds.lo[axis] > a.bounds.hi[axis] + GAP {
                    break;
                }
                if a.cargo.is_none() && b.cargo.is_none() {
                    continue;
                }
                if [1, 2 - axis].iter().any(|&k| {
                    a.bounds.lo[k] > b.bounds.hi[k] + GAP || b.bounds.lo[k] > a.bounds.hi[k] + GAP
                }) {
                    continue;
                }
                a.pose.relative(b.pose).write(&mut params[3..10]);
                params[10..].copy_from_slice(&b.half);
                if geo.command(Group::Geometry, &mut params, || geo::boxes_overlap()) {
                    if let Some(i) = a.cargo {
                        contacts[i].1.insert(b.name.clone());
                    }
                    if let Some(i) = b.cargo {
                        contacts[i].1.insert(a.name.clone());
                    }
                }
            }
        }
        contacts
    }
}
