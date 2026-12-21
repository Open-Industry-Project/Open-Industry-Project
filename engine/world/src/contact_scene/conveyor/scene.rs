//! Resolve neighbouring guard cuts before assigning body and facet indices.
//! A merged run belongs to the same placement in contact and guided worlds.
use super::*;
use oip_part_geometry::{
    belt_path::{BeltPath, belt_horizontal_extent},
    guard_junction::{Cut, Host, Mover, kept_segments},
    guard_runs::{WallInput, merge_guard_runs},
    spatial::visit_contacts,
};
use std::collections::HashMap;

struct Station<'a> {
    id: &'a str,
    origin: [f64; 3],
    path: Option<BeltPath>,
    mover: Mover,
    ends: [[f64; 6]; 2],
    lo: f64,
    hi: f64,
    bed: Bed,
}

fn rounded(v: f64) -> f64 {
    (v * 1e4 + 0.5).floor() / 1e4
}

impl<'a> Station<'a> {
    fn new(part: &'a Value, recipe: &Value) -> Option<Self> {
        let id = part["id"].as_str()?;
        let origin: [f64; 3] = serde_json::from_value(part["position"].clone()).ok()?;
        let [x, y, z] = origin;
        let yaw = part["rotationY"].as_f64()?;
        let (c, s) = (libm::cos(yaw), libm::sin(yaw));
        let mut bed = Bed::new(recipe, part)?;
        let (lo, hi, back, front, path) = if let Some(branch) = bed.branch {
            let half = match branch {
                Branch::Curve(curve) => curve.extent(bed.width),
                Branch::Spur(_) => bed.length / 2.,
            };
            (-half, half, -half, half, None)
        } else if bed.segments.is_empty() {
            let half = bed.length / 2.;
            for (trims, holes) in bed.trims.iter_mut().zip(&bed.openings) {
                for [a, b] in holes {
                    let a = a.clamp(0., bed.length);
                    let b = b.clamp(0., bed.length);
                    if b - a > 1e-4 {
                        trims.push([rounded(a - half), rounded(b - half)]);
                    }
                }
            }
            (-half, half, -half, half, None)
        } else {
            (
                0.,
                belt_horizontal_extent(&bed.segments).max(1e-3),
                bed.ends[1][0],
                bed.ends[0][0],
                Some(build_belt_path(&bed.segments, bed.height)),
            )
        };
        let spur = match bed.branch {
            Some(Branch::Spur(spur)) => Some(spur),
            _ => None,
        };
        let mover = Mover {
            x,
            z,
            yaw,
            width: bed.width,
            slope: libm::cos(bed.incline),
            spur: spur.is_some(),
            faces: spur.map_or([back, front, back, front], |s| s.faces),
        };
        let ends = bed.ends.map(|[u, v, w, dx, dz]| {
            [
                x + (u * c + w * s),
                y + v,
                z + (w * c - u * s),
                dx * c + dz * s,
                dz * c - dx * s,
                if spur.is_some() {
                    bed.width / dx.abs()
                } else {
                    bed.width
                },
            ]
        });
        Some(Self {
            id,
            origin,
            path,
            mover,
            ends,
            lo,
            hi,
            bed,
        })
    }

    fn host(&self) -> Host<'_> {
        Host {
            position: self.origin,
            cos: libm::cos(self.mover.yaw),
            sin: libm::sin(self.mover.yaw),
            lo: self.lo,
            hi: self.hi,
            half_width: self.bed.width / 2.,
            slope: self.mover.slope,
            rise: libm::tan(self.bed.incline),
            path: self.path.as_ref(),
            tolerance: 0.15,
            contact_height: 0.15,
        }
    }

    fn area(&self) -> [f64; 6] {
        let [x, _, z] = self.origin;
        let radius = self.lo.abs().max(self.hi.abs()) + self.bed.width / 2. + self.bed.height;
        [
            x - radius,
            x + radius,
            z - radius,
            z + radius,
            f64::NEG_INFINITY,
            f64::INFINITY,
        ]
    }
}

impl Bed {
    pub(crate) fn spans(&self, index: usize, wall: &GuardWall) -> Option<Vec<[f64; 2]>> {
        if let Some(spans) = self.spans.get(&index) {
            return Some(spans.clone());
        }
        if self.segments.is_empty() && self.branch.is_none() {
            let i = usize::from(wall.side > 0);
            let [a, b] = self.bounds[i];
            if a.is_some() || b.is_some() || !self.trims[i].is_empty() {
                return Some(kept_segments(
                    a.unwrap_or(-wall.half_len),
                    b.unwrap_or(wall.half_len),
                    &self.trims[i],
                ));
            }
        }
        None
    }
}

// A turntable and a mounted pusher cut openings but have no rails to trim.
// Use seat height for mounts and the unrotated deck for turntables.
fn guard_contacts(part: &Value, recipe: &Value, ends: &mut Vec<[f64; 6]>) -> Option<()> {
    let get = |key: &str| part["params"].get(key).unwrap_or(&recipe["defaults"][key]);
    let [x, y, z]: [f64; 3] = serde_json::from_value(part["position"].clone()).ok()?;
    let yaw = part["rotationY"].as_f64()?;
    let (c, s) = (libm::cos(yaw), libm::sin(yaw));
    if recipe["parts"][0]["motor"]["kind"] == "turntable" {
        let width = positive(get("width"))?;
        let radius = crate::contact_scene::turntable_radius(width)?;
        for dir in [1., -1.] {
            ends.push([
                x + dir * radius * c,
                y,
                z - dir * radius * s,
                dir * c,
                -dir * s,
                width,
            ]);
        }
    } else {
        let mounts = recipe["snap"]["mounts"].as_array()?;
        let bounds = &recipe["geometry"]["bounds"];
        if bounds["params"]
            .as_array()
            .is_some_and(|terms| terms.iter().any(|p| p["field"] == "length"))
        {
            return None;
        }
        let width = positive(&bounds["length"])?;
        for mount in mounts {
            let [u, v, w]: [f64; 3] = serde_json::from_value(mount["at"].clone()).ok()?;
            let dy = mount["yOffsetParam"]
                .as_str()
                .and_then(|key| get(key).as_f64())
                .or_else(|| mount["yOffset"].as_f64())
                .unwrap_or_default();
            let dir = if mount["face"] == "out" { 1. } else { -1. };
            ends.push([
                x + (u * c + w * s),
                y + v + dy,
                z + (w * c - u * s),
                dir * s,
                dir * c,
                width,
            ]);
        }
    }
    Some(())
}

pub(crate) fn resolve<'a>(
    parts: impl IntoIterator<Item = (&'a Value, &'a Value)>,
) -> Option<HashMap<&'a str, Bed>> {
    let mut stations = Vec::new();
    let mut openers = Vec::new();
    for (part, recipe) in parts {
        if matches!(
            kind(recipe),
            Some(BELT | ROLLER | CURVE | CURVED_ROLLER | SPUR | SPUR_ROLLER)
        ) || authored::straight(recipe)
        {
            stations.push(Station::new(part, recipe)?);
        } else if recipe["snap"]["mounts"].is_array()
            || (recipe["declaration"].is_object()
                && recipe["conveyor"].is_object()
                && !authored::jointed(recipe))
            || recipe["ends"].as_array().is_some_and(|v| !v.is_empty())
        {
            openers.push((part, recipe));
        }
    }
    if stations.is_empty() {
        return Some(HashMap::new());
    }
    let mut contacts = Vec::new();
    let mut mounted = Vec::new();
    for (part, recipe) in openers {
        guard_contacts(part, recipe, &mut contacts)?;
        mounted.resize(contacts.len(), recipe["snap"]["mounts"].is_array());
    }
    let bounds: Vec<_> = stations.iter().map(Station::area).collect();
    let points: Vec<_> = contacts
        .iter()
        .map(|&[x, y, z, ..]| [x, x, z, z, y, y])
        .collect();
    visit_contacts(&bounds, &points, 0.15, 0.15, |i, j| {
        // A spur accepts a mounted arm but no side merge. An arc's
        // chord guards never open, even beside another conveyor.
        match stations[i].bed.branch {
            Some(Branch::Curve(_)) => return,
            Some(Branch::Spur(_)) if !mounted[j] => return,
            _ => (),
        }
        let mut opening = None;
        stations[i]
            .host()
            .cuts(None, std::slice::from_ref(&contacts[j]), |cut| {
                if let Cut::Opening { side, lo, hi } = cut {
                    opening = Some((usize::from(side > 0.), [rounded(lo), rounded(hi)]));
                }
            });
        if let Some((side, span)) = opening {
            stations[i].bed.trims[side].push(span);
        }
    });
    let mut changes = Vec::new();
    visit_contacts(&bounds, &bounds, 0.15, 0.15, |i, j| {
        if i != j && stations[i].bed.branch.is_none() {
            let mover = &stations[j];
            let shape =
                (!matches!(mover.bed.branch, Some(Branch::Curve(_)))).then_some(&mover.mover);
            stations[i]
                .host()
                .cuts(shape, &mover.ends, |cut| changes.push((i, j, cut)));
        }
    });
    for (i, j, cut) in changes {
        match cut {
            Cut::Opening { side, lo, hi } => {
                stations[i].bed.trims[usize::from(side > 0.)].push([rounded(lo), rounded(hi)])
            }
            Cut::Rail { side, dir, x, .. } => {
                stations[j].bed.bounds[usize::from(side > 0.)][usize::from(dir > 0)] = Some(x)
            }
            Cut::Mitre { .. } => (),
        }
    }
    let mut ids: Vec<_> = stations.iter().map(|s| s.id).collect();
    ids.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let ranks: HashMap<_, _> = ids
        .into_iter()
        .enumerate()
        .map(|(i, id)| (id, i as u32))
        .collect();
    let mut walls = Vec::new();
    let mut owners = Vec::new();
    for (i, station) in stations.iter_mut().enumerate() {
        let bed = &mut station.bed;
        if !bed.segments.is_empty() {
            for (trims, [back, front]) in bed.trims.iter_mut().zip(bed.bounds) {
                if let Some(a) = back {
                    trims.push([-1e3, a]);
                }
                if let Some(b) = front {
                    trims.push([b, 1e3]);
                }
            }
        }
        if !bed.authored {
            bed.placed = bed.walls(station.origin, station.mover.yaw);
        }
        for (j, wall) in bed.placed.iter().enumerate() {
            let spans = bed
                .spans(j, wall)
                .unwrap_or_else(|| vec![[-wall.half_len, wall.half_len]]);
            if spans.is_empty() {
                continue;
            }
            owners.push((i, j));
            walls.push(WallInput {
                part_rank: ranks[station.id],
                origin: wall.pos,
                axis: rotate(wall.quat, [1., 0., 0.]),
                hy: wall.hy,
                hz: wall.hz,
                spans,
            });
        }
    }
    for patch in merge_guard_runs(&walls) {
        let (i, j) = owners[patch.wall_index];
        stations[i].bed.spans.insert(j, patch.spans);
    }
    Some(stations.into_iter().map(|s| (s.id, s.bed)).collect())
}
