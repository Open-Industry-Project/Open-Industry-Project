//! Side-guard collision wall generators for belt, curved and swept conveyors.

use crate::belt_path::{
    BeltSegment, belt_guard_chords, build_belt_path, merge_collinear_chords,
};
use crate::deck_colliders::MAX_SEGMENT_DEG;
use crate::guard_junction::FRAME_WALL_THICKNESS;
use crate::math::{atan2, cos, hypot, js_sign, sin};
use crate::sweep_path::{SweepRowFrame, sweep_pose_at, sweep_stations};
use std::f64::consts::PI;

pub const GUARD_THICKNESS: f64 = 0.005;
pub const GUARD_COLLISION_THICKNESS: f64 = 0.05;
const DEG: f64 = PI / 180.0;

#[derive(Clone, Copy, Debug)]
pub struct GuardWall {
    pub side: i32,
    pub index: usize,
    pub pos: [f64; 3],
    pub quat: [f64; 4],
    pub half_len: f64,
    pub hy: f64,
    pub hz: f64,
}

#[inline]
pub fn yaw_tilt_quat(rotation_y: f64, angle: f64) -> [f64; 4] {
    let sa = sin(rotation_y / 2.0);
    let ca = cos(rotation_y / 2.0);
    let sb = sin(angle / 2.0);
    let cb = cos(angle / 2.0);
    [sa * sb, sa * cb, ca * sb, ca * cb]
}

#[inline]
fn yaw_quat(yaw: f64) -> [f64; 4] {
    [0.0, sin(yaw / 2.0), 0.0, cos(yaw / 2.0)]
}

#[inline]
fn rotate_xz(x: f64, z: f64, rot_y: f64) -> (f64, f64) {
    let c = cos(rot_y);
    let s = sin(rot_y);
    (x * c + z * s, -x * s + z * c)
}

#[allow(clippy::too_many_arguments)]
pub fn belt_guard_walls(
    segments: &[BeltSegment],
    height: f64,
    width: f64,
    guard_height: f64,
    left_guard: bool,
    right_guard: bool,
    px: f64,
    py: f64,
    pz: f64,
    rotation_y: f64,
    left_trims: &[[f64; 2]],
    right_trims: &[[f64; 2]],
    left_openings_s: &[[f64; 2]],
    right_openings_s: &[[f64; 2]],
) -> Vec<GuardWall> {
    if !left_guard && !right_guard {
        return Vec::new();
    }
    let path = build_belt_path(segments, height);
    let hy = (guard_height + GUARD_THICKNESS) / 2.0;
    let guard_n = (guard_height - GUARD_THICKNESS) / 2.0;
    let gz = width / 2.0 + FRAME_WALL_THICKNESS + GUARD_COLLISION_THICKNESS / 2.0;
    let hz = GUARD_COLLISION_THICKNESS / 2.0;
    let mut out = Vec::new();

    for (side, on, trims, openings_s) in [
        (-1_i32, left_guard, left_trims, left_openings_s),
        (1_i32, right_guard, right_trims, right_openings_s),
    ] {
        if !on {
            continue;
        }
        let chords = merge_collinear_chords(&belt_guard_chords(&path, trims, openings_s, true, 4));
        let mut idx = 0;
        for chord in chords {
            if chord.len <= 1e-3 {
                continue;
            }
            let nx = -sin(chord.angle);
            let ny = cos(chord.angle);
            let (rx, rz) = rotate_xz(chord.mid_x + nx * guard_n, side as f64 * gz, rotation_y);
            out.push(GuardWall {
                side,
                index: idx,
                pos: [px + rx, py + chord.mid_y + ny * guard_n, pz + rz],
                quat: yaw_tilt_quat(rotation_y, chord.angle),
                half_len: chord.len / 2.0,
                hy,
                hz,
            });
            idx += 1;
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub fn curved_guard_walls(
    inner_radius: f64,
    width: f64,
    sweep_deg: f64,
    guard_height: f64,
    inner_guard: bool,
    outer_guard: bool,
    stub: f64,
    px: f64,
    py: f64,
    pz: f64,
    rotation_y: f64,
) -> Vec<GuardWall> {
    let hy = (guard_height + GUARD_THICKNESS) / 2.0;
    let cy = py + (guard_height - GUARD_THICKNESS) / 2.0;
    let hz = GUARD_COLLISION_THICKNESS / 2.0;
    let sweep = sweep_deg * DEG;
    let segs = ((sweep_deg / MAX_SEGMENT_DEG).ceil() as usize).max(1);
    let dt = sweep / segs as f64;
    let inner_face = inner_radius - FRAME_WALL_THICKNESS;
    let outer_face = inner_radius + width + FRAME_WALL_THICKNESS;
    let rails = [
        (inner_guard, inner_face - hz, inner_face - hz, -1_i32),
        (
            outer_guard,
            (outer_face + hz) / cos(dt / 2.0),
            outer_face + hz,
            1_i32,
        ),
    ];
    let mut out = Vec::new();
    for (on, gr, stub_r, side) in rails {
        if !on || gr <= 0.0 {
            continue;
        }
        let mut idx = 0;
        let chord = 2.0 * gr * sin(dt / 2.0);
        for s in 0..segs {
            let t0 = s as f64 * dt;
            let t1 = (s + 1) as f64 * dt;
            let lx = (gr * cos(t0) + gr * cos(t1)) / 2.0;
            let lz = (-gr * sin(t0) - gr * sin(t1)) / 2.0;
            let (rx, rz) = rotate_xz(lx, lz, rotation_y);
            out.push(GuardWall {
                side,
                index: idx,
                pos: [px + rx, cy, pz + rz],
                quat: yaw_quat(rotation_y + (s as f64 + 0.5) * dt + PI / 2.0),
                half_len: chord / 2.0 + 0.005,
                hy,
                hz,
            });
            idx += 1;
        }
        if stub > 0.0 {
            let (bx, bz) = rotate_xz(stub_r, stub / 2.0, rotation_y);
            out.push(GuardWall {
                side,
                index: idx,
                pos: [px + bx, cy, pz + bz],
                quat: yaw_quat(rotation_y + PI / 2.0),
                half_len: stub / 2.0,
                hy,
                hz,
            });
            idx += 1;

            let tox = -sin(sweep);
            let toz = -cos(sweep);
            let (fx, fz) = rotate_xz(
                stub_r * cos(sweep) + tox * (stub / 2.0),
                -stub_r * sin(sweep) + toz * (stub / 2.0),
                rotation_y,
            );
            out.push(GuardWall {
                side,
                index: idx,
                pos: [px + fx, cy, pz + fz],
                quat: yaw_quat(rotation_y + sweep + PI / 2.0),
                half_len: stub / 2.0,
                hy,
                hz,
            });
        }
    }
    out
}

fn place_lateral(f: SweepRowFrame, lateral: f64, seg_len: f64) -> f64 {
    if f.turn == 0.0 {
        return lateral;
    }
    let r = f.row.radius;
    let ar = r.abs();
    let sgn = js_sign(r);
    let d = ar - sgn * lateral;
    if d <= ar {
        return lateral;
    }
    sgn * (ar - d / cos((seg_len / r).abs() / 2.0))
}

#[allow(clippy::too_many_arguments)]
pub fn swept_guard_walls(
    frames: &[SweepRowFrame],
    width: f64,
    guard_height: f64,
    left_guard: bool,
    right_guard: bool,
    px: f64,
    py: f64,
    pz: f64,
    rotation_y: f64,
) -> Vec<GuardWall> {
    if (!left_guard && !right_guard) || frames.is_empty() {
        return Vec::new();
    }
    let hy = (guard_height + GUARD_THICKNESS) / 2.0;
    let hz = GUARD_COLLISION_THICKNESS / 2.0;
    let guard_n = (guard_height - GUARD_THICKNESS) / 2.0;
    let off = width / 2.0 + FRAME_WALL_THICKNESS + hz;
    let stations = sweep_stations(frames, MAX_SEGMENT_DEG * DEG);
    let mut out = Vec::new();

    for (on, sign, side) in [(left_guard, 1.0_f64, -1_i32), (right_guard, -1.0_f64, 1_i32)] {
        if !on {
            continue;
        }
        let mut idx = 0;
        for k in 1..stations.len() {
            let sa = stations[k - 1].s;
            let sb = stations[k].s;
            if sb - sa <= 1e-6 {
                continue;
            }
            let lateral = place_lateral(frames[stations[k].row], sign * off, sb - sa);
            let pa = sweep_pose_at(frames, sa).unwrap();
            let pb = sweep_pose_at(frames, sb).unwrap();
            let ax = pa.x - lateral * sin(pa.heading);
            let az = pa.z - lateral * cos(pa.heading);
            let bx = pb.x - lateral * sin(pb.heading);
            let bz = pb.z - lateral * cos(pb.heading);
            let dx = bx - ax;
            let dz = bz - az;
            let dy = pb.y - pa.y;
            let plan_len = hypot(dx, dz);
            if plan_len <= 1e-6 {
                continue;
            }
            let yaw = atan2(-dz, dx);
            let tilt = atan2(dy, plan_len);
            let n = -guard_n * sin(tilt);
            let (rx, rz) = rotate_xz(
                (ax + bx) / 2.0 + n * cos(yaw),
                (az + bz) / 2.0 - n * sin(yaw),
                rotation_y,
            );
            out.push(GuardWall {
                side,
                index: idx,
                pos: [px + rx, py + (pa.y + pb.y) / 2.0 + guard_n * cos(tilt), pz + rz],
                quat: yaw_tilt_quat(rotation_y + yaw, tilt),
                half_len: hypot(plan_len, dy) / 2.0,
                hy,
                hz,
            });
            idx += 1;
        }
    }
    out
}
