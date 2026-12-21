//! Rig conveying-deck geometry checks (`core/rig/rigDecks.ts`):
//! 12-plane OBB-in-AABB clipping, lane obstruction & wall clearance solver,
//! port reach against conveying decks, and straight-bed alignment checks.

use std::collections::HashMap;

const RISE: f64 = 0.002;
const INSET: f64 = 0.02;
const WALL: f64 = 0.03;
const DIP: f64 = 0.005;
const HANG: f64 = 0.1;
const PORT_RISE: f64 = 0.05;

#[derive(Clone, Copy, Debug)]
pub struct Box3 {
    pub min: [f64; 3],
    pub max: [f64; 3],
}

#[derive(Clone, Copy, Debug)]
pub struct Pose {
    pub pos: [f64; 3],
    pub quat: [f64; 4],
}

fn q_apply(q: [f64; 4], v: [f64; 3]) -> [f64; 3] {
    let [qx, qy, qz, qw] = q;
    let [x, y, z] = v;
    let tx = 2.0 * (qy * z - qz * y);
    let ty = 2.0 * (qz * x - qx * z);
    let tz = 2.0 * (qx * y - qy * x);
    [
        x + qw * tx + (qy * tz - qz * ty),
        y + qw * ty + (qz * tx - qx * tz),
        z + qw * tz + (qx * ty - qy * tx),
    ]
}

fn q_conj(q: [f64; 4]) -> [f64; 4] {
    [-q[0], -q[1], -q[2], q[3]]
}

fn q_mul(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    [
        a[0] * b[3] + a[3] * b[0] + a[1] * b[2] - a[2] * b[1],
        a[1] * b[3] + a[3] * b[1] + a[2] * b[0] - a[0] * b[2],
        a[2] * b[3] + a[3] * b[2] + a[0] * b[1] - a[1] * b[0],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

fn dot3(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn grow(min: &mut [f64; 3], max: &mut [f64; 3], p: [f64; 3]) {
    for k in 0..3 {
        if p[k] < min[k] {
            min[k] = p[k];
        }
        if p[k] > max[k] {
            max[k] = p[k];
        }
    }
}

pub fn world_box(half: [f64; 3], pose: Pose) -> Box3 {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for i in 0..8 {
        let corner = [
            if i & 1 != 0 { half[0] } else { -half[0] },
            if i & 2 != 0 { half[1] } else { -half[1] },
            if i & 4 != 0 { half[2] } else { -half[2] },
        ];
        let c = q_apply(pose.quat, corner);
        grow(
            &mut min,
            &mut max,
            [c[0] + pose.pos[0], c[1] + pose.pos[1], c[2] + pose.pos[2]],
        );
    }
    Box3 { min, max }
}

/// Axis-aligned bounding box of the intersection of a rotated box `(half, pose)` and an axis-aligned `region`.
pub fn clip_box(half: [f64; 3], pose: Pose, region: Box3) -> Option<Box3> {
    let u = [
        q_apply(pose.quat, [1.0, 0.0, 0.0]),
        q_apply(pose.quat, [0.0, 1.0, 0.0]),
        q_apply(pose.quat, [0.0, 0.0, 1.0]),
    ];
    let mut faces: [([f64; 3], f64); 12] = [([0.0; 3], 0.0); 12];
    for i in 0..3 {
        let n = u[i];
        let at = dot3(n, pose.pos);
        faces[i * 4] = (n, at + half[i]);
        faces[i * 4 + 1] = ([-n[0], -n[1], -n[2]], -at + half[i]);
        let mut e = [0.0; 3];
        e[i] = 1.0;
        faces[i * 4 + 2] = (e, region.max[i]);
        faces[i * 4 + 3] = ([-e[0], -e[1], -e[2]], -region.min[i]);
    }
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for a in 0..12 {
        for b in (a + 1)..12 {
            let ab = cross3(faces[a].0, faces[b].0);
            for c in (b + 1)..12 {
                let det = dot3(faces[c].0, ab);
                if det.abs() < 1e-9 {
                    continue;
                }
                let bc = cross3(faces[b].0, faces[c].0);
                let ca = cross3(faces[c].0, faces[a].0);
                let (ka, kb, kc) = (faces[a].1, faces[b].1, faces[c].1);
                let x = [
                    (ka * bc[0] + kb * ca[0] + kc * ab[0]) / det,
                    (ka * bc[1] + kb * ca[1] + kc * ab[1]) / det,
                    (ka * bc[2] + kb * ca[2] + kc * ab[2]) / det,
                ];
                if faces.iter().any(|&(n, k)| dot3(n, x) > k + 1e-7) {
                    continue;
                }
                grow(&mut min, &mut max, x);
            }
        }
    }
    if min[0].is_finite() {
        Some(Box3 { min, max })
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug)]
pub struct LaneDeckInput {
    pub id: u32,
    pub pose: Pose,
    pub half: [f64; 3],
    pub level: bool,
    pub carrier_id: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct LaneSolidInput {
    pub id: u32,
    pub pose: Pose,
    pub half: [f64; 3],
    pub carrier_id: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct LanePortInput {
    pub at: [f64; 3],
    pub out: [f64; 2],
    pub width: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct LaneSolidResult {
    pub solid_id: u32,
    pub deck_id: u32,
    pub surface_y: f64,
    pub top_y: f64,
    pub inset: f64,
    pub past: Option<f64>,
    pub hang: Option<f64>,
    pub free: Option<f64>,
    pub wall: bool,
}

fn runs_of(deck_box: Box3, ports: &[LanePortInput]) -> Vec<usize> {
    let mut has_x = false;
    let mut has_z = false;
    for p in ports {
        if (p.at[1] - deck_box.max[1]).abs() > PORT_RISE {
            continue;
        }
        let axis = if p.out[0].abs() >= p.out[1].abs() { 0 } else { 2 };
        let across = if axis == 0 { 2 } else { 0 };
        let half = p.width / 2.0;
        if (p.at[across] + half).min(deck_box.max[across]) - (p.at[across] - half).max(deck_box.min[across]) > INSET {
            if axis == 0 {
                has_x = true;
            } else {
                has_z = true;
            }
        }
    }
    if has_x || has_z {
        let mut out = Vec::with_capacity(2);
        if has_x {
            out.push(0);
        }
        if has_z {
            out.push(2);
        }
        return out;
    }
    let lx = deck_box.max[0] - deck_box.min[0];
    let lz = deck_box.max[2] - deck_box.min[2];
    let mut out = Vec::with_capacity(2);
    if lx >= 0.9 * lz {
        out.push(0);
    }
    if lz >= 0.9 * lx {
        out.push(2);
    }
    out
}

fn past_decks(b: Box3, level_boxes: &[Box3], top: f64, runs: &[usize]) -> f64 {
    let mut past = f64::NEG_INFINITY;
    for &axis in runs {
        let other = if axis == 0 { 2 } else { 0 };
        let mut min_axis = f64::INFINITY;
        let mut max_axis = f64::NEG_INFINITY;
        let mut any = false;
        for d in level_boxes {
            if (d.max[1] - top).abs() > RISE {
                continue;
            }
            if b.max[other].min(d.max[other]) - b.min[other].max(d.min[other]) > INSET {
                any = true;
                if d.min[axis] < min_axis {
                    min_axis = d.min[axis];
                }
                if d.max[axis] > max_axis {
                    max_axis = d.max[axis];
                }
            }
        }
        if any {
            past = past.max(min_axis - b.min[axis]).max(b.max[axis] - max_axis);
        }
    }
    past
}

struct LaneWall {
    solid: LaneSolidResult,
    deck_idx: usize,
    axis: usize,
    edge: i8,
    from: f64,
    to: f64,
}

pub fn lane_solids(
    decks: &[LaneDeckInput],
    solids: &[LaneSolidInput],
    ports: &[LanePortInput],
    load: Option<(f64, f64)>,
) -> Vec<LaneSolidResult> {
    if decks.is_empty() {
        return Vec::new();
    }
    let high = load.map_or(HANG, |(_, h)| h);
    let invs: Vec<[f64; 4]> = decks.iter().map(|d| q_conj(d.pose.quat)).collect();

    let mut cached_views: Vec<Option<(Vec<usize>, Vec<Box3>)>> = vec![None; decks.len()];
    fn ensure_view<'a>(
        cached_views: &'a mut [Option<(Vec<usize>, Vec<Box3>)>],
        di: usize,
        decks: &[LaneDeckInput],
        invs: &[[f64; 4]],
        ports: &[LanePortInput],
    ) -> (&'a [usize], &'a [Box3]) {
        if cached_views[di].is_none() {
            let d = decks[di];
            let inv = invs[di];
            let own = Box3 {
                min: [-d.half[0], -d.half[1], -d.half[2]],
                max: [d.half[0], d.half[1], d.half[2]],
            };
            let level = if d.level {
                let mut v = Vec::new();
                for (oi, o) in decks.iter().enumerate() {
                    if o.level && o.carrier_id == d.carrier_id {
                        if oi == di {
                            v.push(own);
                        } else {
                            let rel = Pose {
                                pos: q_apply(
                                    inv,
                                    [
                                        o.pose.pos[0] - d.pose.pos[0],
                                        o.pose.pos[1] - d.pose.pos[1],
                                        o.pose.pos[2] - d.pose.pos[2],
                                    ],
                                ),
                                quat: q_mul(inv, o.pose.quat),
                            };
                            v.push(world_box(o.half, rel));
                        }
                    }
                }
                v
            } else {
                vec![own]
            };
            let runs = if d.level {
                let ports_in: Vec<LanePortInput> = ports
                    .iter()
                    .map(|p| {
                        let at = q_apply(
                            inv,
                            [
                                p.at[0] - d.pose.pos[0],
                                p.at[1] - d.pose.pos[1],
                                p.at[2] - d.pose.pos[2],
                            ],
                        );
                        let out = q_apply(inv, [p.out[0], 0.0, p.out[1]]);
                        LanePortInput {
                            at,
                            out: [out[0], out[2]],
                            width: p.width,
                        }
                    })
                    .collect();
                runs_of(own, &ports_in)
            } else {
                vec![0]
            };
            cached_views[di] = Some((runs, level));
        }
        let (r, l) = cached_views[di].as_ref().unwrap();
        (r.as_slice(), l.as_slice())
    }

    let mut blocked: HashMap<u32, LaneSolidResult> = HashMap::new();
    let mut walls: Vec<LaneWall> = Vec::new();

    for s in solids {
        for (di, d) in decks.iter().enumerate() {
            if d.carrier_id != s.carrier_id {
                continue;
            }
            let inv = invs[di];
            let rel = Pose {
                pos: q_apply(
                    inv,
                    [
                        s.pose.pos[0] - d.pose.pos[0],
                        s.pose.pos[1] - d.pose.pos[1],
                        s.pose.pos[2] - d.pose.pos[2],
                    ],
                ),
                quat: q_mul(inv, s.pose.quat),
            };
            let b = world_box(s.half, rel);
            let top = d.half[1];
            let surface_y = q_apply(d.pose.quat, [0.0, top, 0.0])[1] + d.pose.pos[1];
            let top_y = world_box(s.half, s.pose).max[1];
            if b.max[1] <= top + RISE {
                if !d.level || b.max[1] <= top - DIP {
                    continue;
                }
                let ix = b.max[0].min(d.half[0]) - b.min[0].max(-d.half[0]);
                let iz = b.max[2].min(d.half[2]) - b.min[2].max(-d.half[2]);
                if !(ix > INSET || (ix > 0.0 && ix >= b.max[0] - b.min[0] - 1e-9))
                    || !(iz > INSET || (iz > 0.0 && iz >= b.max[2] - b.min[2] - 1e-9))
                {
                    continue;
                }
                let (runs, level) = ensure_view(&mut cached_views, di, decks, &invs, ports);
                let past = past_decks(b, level, top, runs);
                if past <= -INSET {
                    continue;
                }
                blocked.insert(
                    s.id,
                    LaneSolidResult {
                        solid_id: s.id,
                        deck_id: d.id,
                        surface_y,
                        top_y,
                        inset: ix.min(iz),
                        past: Some(past),
                        hang: None,
                        free: None,
                        wall: false,
                    },
                );
                break;
            }
            if b.min[1] >= top + high {
                continue;
            }
            let Some(c) = clip_box(
                s.half,
                rel,
                Box3 {
                    min: [-d.half[0], top + RISE, -d.half[2]],
                    max: [d.half[0], top + high, d.half[2]],
                },
            ) else {
                continue;
            };
            let ix = c.max[0] - c.min[0];
            let iz = c.max[2] - c.min[2];
            if !(ix > INSET || (ix > 0.0 && ix >= b.max[0] - b.min[0] - 1e-6))
                || !(iz > INSET || (iz > 0.0 && iz >= b.max[2] - b.min[2] - 1e-6))
            {
                continue;
            }
            let hang = (c.min[1] > top + RISE + 1e-6).then_some(c.min[1] - top);
            let (runs, _) = ensure_view(&mut cached_views, di, decks, &invs, ports);
            let mut side_found: Option<(usize, i8)> = None;
            for a in [0usize, 2usize] {
                if runs.len() != 2 && runs.contains(&a) {
                    continue;
                }
                let lo = c.min[a] <= -d.half[a] + 1e-6;
                let hi = c.max[a] >= d.half[a] - 1e-6;
                if lo != hi {
                    side_found = Some((a, if lo { -1 } else { 1 }));
                    break;
                }
            }
            if let Some((side, edge)) = side_found
                && c.max[1] > top + WALL
            {
                let along = if side == 0 { 2 } else { 0 };
                let solid = LaneSolidResult {
                    solid_id: s.id,
                    deck_id: d.id,
                    surface_y,
                    top_y,
                    inset: if side == 0 { ix } else { iz },
                    past: None,
                    hang,
                    free: None,
                    wall: true,
                };
                walls.push(LaneWall {
                    solid,
                    deck_idx: di,
                    axis: side,
                    edge,
                    from: c.min[along],
                    to: c.max[along],
                });
                continue;
            }
            blocked.insert(
                s.id,
                LaneSolidResult {
                    solid_id: s.id,
                    deck_id: d.id,
                    surface_y,
                    top_y,
                    inset: ix.min(iz),
                    past: None,
                    hang,
                    free: None,
                    wall: false,
                },
            );
            break;
        }
    }

    let mut passed: HashMap<u32, LaneSolidResult> = HashMap::new();
    for w in &walls {
        if blocked.contains_key(&w.solid.solid_id) {
            continue;
        }
        let mut other = 0.0_f64;
        for o in &walls {
            if o.deck_idx != w.deck_idx
                || o.axis != w.axis
                || o.edge == w.edge
                || o.solid.solid_id == w.solid.solid_id
            {
                continue;
            }
            if o.to.min(w.to) - o.from.max(w.from) > 0.0 {
                other = other.max(o.solid.inset);
            }
        }
        let lane = 2.0 * decks[w.deck_idx].half[w.axis];
        let free = (lane - w.solid.inset - other).max(0.0);
        let mut solid = w.solid;
        solid.free = Some(free);
        let too_narrow = match load {
            Some((lw, _)) => free < lw,
            None => free < lane / 2.0,
        };
        if too_narrow {
            solid.wall = false;
            let replace = blocked
                .get(&solid.solid_id)
                .is_none_or(|was| was.free.unwrap_or(f64::INFINITY) > free);
            if replace {
                blocked.insert(solid.solid_id, solid);
            }
        } else {
            let replace = passed
                .get(&solid.solid_id)
                .is_none_or(|was| was.free.unwrap_or(f64::INFINITY) > free);
            if replace {
                passed.insert(solid.solid_id, solid);
            }
        }
    }

    let mut out = Vec::new();
    for s in solids {
        if let Some(&r) = blocked.get(&s.id).or_else(|| passed.get(&s.id)) {
            out.push(r);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_box_clips_axis_aligned_overlap() {
        let res = clip_box(
            [1.0, 1.0, 1.0],
            Pose { pos: [0.5, 0.0, 0.0], quat: [0.0, 0.0, 0.0, 1.0] },
            Box3 { min: [0.0, -0.5, -0.5], max: [2.0, 0.5, 0.5] },
        )
        .unwrap();
        assert!((res.min[0] - 0.0).abs() < 1e-9);
        assert!((res.max[0] - 1.5).abs() < 1e-9);
        assert!((res.max[1] - 0.5).abs() < 1e-9);
    }
}
