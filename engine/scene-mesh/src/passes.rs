//! Scene compilation passes: warehouse layout/dock/column matrices, leg station matrices,
//! shell roof framing, orbit snap, grip box overlay, robot joint arcs, guard wall polylines,
//! selection highlight packing, and cargo carry/diff helpers.
use std::f64::consts::{FRAC_PI_2, FRAC_PI_4, PI};

use crate::camera::{add, mul4, scale};
use crate::hardware::leg_pieces;
use crate::ink::{CamParams, InkBuf};

const ORBIT_SNAP_STEP: f64 = FRAC_PI_4;
const ORBIT_SNAP_THRESHOLD: f64 = 10.0 * PI / 180.0;

fn from_trs(pos: [f64; 3], quat: [f64; 4], sc: [f64; 3]) -> [f64; 16] {
    let [x, y, z, w] = quat;
    let (x2, y2, z2) = (x + x, y + y, z + z);
    let (xx, xy, xz) = (x * x2, x * y2, x * z2);
    let (yy, yz, zz) = (y * y2, y * z2, z * z2);
    let (wx, wy, wz) = (w * x2, w * y2, w * z2);
    let [sx, sy, sz] = sc;
    [
        (1.0 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0.0,
        (xy - wz) * sy, (1.0 - (xx + zz)) * sy, (yz + wx) * sy, 0.0,
        (xz + wy) * sz, (yz - wx) * sz, (1.0 - (xx + yy)) * sz, 0.0,
        pos[0], pos[1], pos[2], 1.0,
    ]
}

fn q_axis(axis: [f64; 3], rad: f64) -> [f64; 4] {
    let h = rad * 0.5;
    let s = h.sin();
    [axis[0] * s, axis[1] * s, axis[2] * s, h.cos()]
}

fn q_apply(q: [f64; 4], v: [f64; 3]) -> [f64; 3] {
    let [qx, qy, qz, qw] = q;
    let tx = 2.0 * (qy * v[2] - qz * v[1]);
    let ty = 2.0 * (qz * v[0] - qx * v[2]);
    let tz = 2.0 * (qx * v[1] - qy * v[0]);
    [
        v[0] + qw * tx + (qy * tz - qz * ty),
        v[1] + qw * ty + (qz * tx - qx * tz),
        v[2] + qw * tz + (qx * ty - qy * tx),
    ]
}

fn apply_mat(m: &[f64; 16], p: [f64; 3]) -> [f64; 3] {
    [
        m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
        m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
        m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
    ]
}

// ---- Warehouse ----

/// Compute tile fit transform from bounding box `(min, max)`, section size `s`, and half-wall height.
pub fn warehouse_tile_fit(
    min: [f64; 3],
    max: [f64; 3],
    section_size: f64,
    half_wall_height: f64,
) -> Option<(f64, [f64; 3], [f64; 16])> {
    let width = max[0] - min[0];
    if !width.is_finite() || width <= 0.0 {
        return None;
    }
    let sc = section_size / width;
    let steps = [width, width * (half_wall_height / section_size), width];
    let anchor = [
        (min[0] / steps[0]).round() * steps[0],
        (min[1] / steps[1]).round() * steps[1],
        (min[2] / steps[2]).round() * steps[2],
    ];
    let fit = from_trs(
        [-anchor[0] * sc, -anchor[1] * sc, -anchor[2] * sc],
        [0.0, 0.0, 0.0, 1.0],
        [sc, sc, sc],
    );
    Some((width, anchor, fit))
}

/// Compute local matrices for moving dock hardware (`kind`: 0=Door, 1=Lift_Main, 2=Lift_Lip).
pub fn warehouse_dock_leaf(
    base: &[f64; 16],
    mesh: &[f64; 16],
    amount: f64,
    dock_opening_height: f64,
    kind: u32,
) -> [f64; 16] {
    let id_q = [0.0, 0.0, 0.0, 1.0];
    let id_s = [1.0, 1.0, 1.0];
    let motion = match kind {
        0 => from_trs([0.0, dock_opening_height * amount, 0.0], id_q, id_s),
        1 => {
            let a = from_trs([0.0, 0.0, 2.4], q_axis([1.0, 0.0, 0.0], amount * 3.0 * PI / 180.0), id_s);
            let b = from_trs([0.0, 0.0, -2.4], id_q, id_s);
            mul4(&a, &b)
        }
        _ => {
            let a = from_trs([0.0, 0.0, 2.4], q_axis([1.0, 0.0, 0.0], amount * 3.0 * PI / 180.0), id_s);
            let b = from_trs([0.0, 0.0, -2.4], id_q, id_s);
            let ramp = mul4(&a, &b);
            let lip = from_trs([0.0, 0.0, 0.0], q_axis([1.0, 0.0, 0.0], -85.0 * (1.0 - amount) * PI / 180.0), id_s);
            mul4(&ramp, &lip)
        }
    };
    let tmp = mul4(base, &motion);
    mul4(&tmp, mesh)
}

/// Generate all 4 local transforms (left flange, right flange, web, yellow guard) per interior column.
pub fn warehouse_columns(xz_pairs: &[f64], height: f64, size: f64, out: &mut Vec<f64>) {
    out.clear();
    let count = xz_pairs.len() / 2;
    out.reserve(count * 4 * 16);
    let id_q = [0.0, 0.0, 0.0, 1.0];
    for i in 0..count {
        let x = xz_pairs[2 * i];
        let z = xz_pairs[2 * i + 1];
        for side in [-1.0f64, 1.0] {
            let m = from_trs(
                [x + side * (size * 0.5 - 0.0125), height * 0.5, z],
                id_q,
                [0.025, height, size],
            );
            out.extend_from_slice(&m);
        }
        let web = from_trs([x, height * 0.5, z], id_q, [size - 0.05, height, 0.015]);
        out.extend_from_slice(&web);
        let guard = from_trs([x, 0.6, z], id_q, [0.5, 1.2, 0.5]);
        out.extend_from_slice(&guard);
    }
}

// ---- Hardware leg station matrices ----

/// Compute local matrices for all channel boxes and bolts at one conveyor support leg station.
pub fn leg_station_matrices(
    base: &[f64; 16],
    width: f64,
    height: f64,
    dir: f64,
    frame_depth: Option<f64>,
    room: f64,
    slope: f64,
    out: &mut Vec<f64>,
) -> (usize, usize) {
    let (boxes, bolts) = leg_pieces(width, height, dir, frame_depth, room, slope);
    out.clear();
    out.reserve((boxes.len() + bolts.len()) * 16);
    let sqrt1_2 = std::f64::consts::FRAC_1_SQRT_2;
    for b in &boxes {
        let (px, py, pz, sx, sy, sz, rz, side) = (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]);
        let has_rz = !rz.is_nan() && rz != 0.0;
        let angle = if has_rz { (rz - FRAC_PI_2) * 0.5 } else { 0.0 };
        let plate = side == 0.0 && pz != 0.0;
        let sc = if plate {
            [sz, sx, sy]
        } else if side == 0.0 {
            [sx, sz, sy]
        } else if has_rz {
            [sy, sx, sz]
        } else {
            [sx, sy, sz]
        };
        let turn = if plate {
            [-0.5, 0.5, 0.5, 0.5]
        } else if side == 0.0 {
            [-sqrt1_2, 0.0, 0.0, sqrt1_2]
        } else if side < 0.0 {
            [-angle.sin(), angle.cos(), 0.0, 0.0]
        } else {
            [0.0, 0.0, angle.sin(), angle.cos()]
        };
        let local = mul4(base, &from_trs([px, py, pz], turn, sc));
        out.extend_from_slice(&local);
    }
    for b in &bolts {
        let (px, py, pz, sx, sy, sz, up) = (b[0], b[1], b[2], b[3], b[4], b[5], b[9]);
        let turn = if up != 0.0 {
            [0.0, 0.0, 0.0, 1.0]
        } else {
            let sgn = if pz > 0.0 { 1.0 } else if pz < 0.0 { -1.0 } else { 0.0 };
            q_axis([1.0, 0.0, 0.0], sgn * FRAC_PI_2)
        };
        let local = mul4(base, &from_trs([px, py, pz], turn, [sx, sz, sy]));
        out.extend_from_slice(&local);
    }
    (boxes.len(), bolts.len())
}

// ---- Shell roof framing & orbit snap ----

/// Compute camera stand-off distance limited under any enclosing building roof.
/// `shells`: flat `[x, y, z, rotY, hx, hz, eave]` per building (stride 7).
pub fn distance_under_roof(
    center: [f64; 3],
    dir: [f64; 3],
    dist: f64,
    shells: &[f64],
    min_dist: f64,
    roof_hide_sin: f64,
    clearance: f64,
) -> f64 {
    if dir[1] <= 0.0 || dir[1] >= roof_hide_sin {
        return dist;
    }
    let mut out = dist;
    for s in shells.chunks_exact(7) {
        let dx = center[0] - s[0];
        let dz = center[2] - s[2];
        let c = s[3].cos();
        let n = s[3].sin();
        let lx = c * dx - n * dz;
        let lz = n * dx + c * dz;
        if lx.abs() > s[4] || lz.abs() > s[5] {
            continue;
        }
        let ceiling = s[1] + s[6] - clearance;
        if center[1] >= ceiling {
            continue;
        }
        out = out.min(((ceiling - center[1]) / dir[1]).max(min_dist));
    }
    out
}

pub fn snap_orbit_angles(theta: f64, phi: f64, min_phi: f64, max_phi: f64) -> Option<(f64, f64, bool)> {
    let ti = (theta / ORBIT_SNAP_STEP).round();
    let pi = (phi / ORBIT_SNAP_STEP).round();
    if (theta - ti * ORBIT_SNAP_STEP).abs() >= ORBIT_SNAP_THRESHOLD {
        return None;
    }
    if (phi - pi * ORBIT_SNAP_STEP).abs() >= ORBIT_SNAP_THRESHOLD {
        return None;
    }
    let straight_side = (ti as i64) % 2 == 0;
    let clamped_phi = (pi * ORBIT_SNAP_STEP).clamp(min_phi, max_phi);
    let axis = straight_side && (pi == 0.0 || pi == 2.0);
    Some((ti * ORBIT_SNAP_STEP, clamped_phi, axis))
}

// ---- Grip box overlay & robot joint arc ----

/// Draw all 12 clipped edges of an oriented grip box into `InkBuf` in one call.
pub fn grip_draw_box(
    ink: &mut InkBuf,
    cam: &CamParams,
    frame: &[f64; 16],
    offset: [f64; 3],
    half: [f64; 3],
    width: f64,
    color: u32,
) {
    let local = from_trs(offset, [0.0, 0.0, 0.0, 1.0], [1.0, 1.0, 1.0]);
    let m = mul4(frame, &local);
    let mut pts = [[0.0f64; 3]; 8];
    for (i, pt) in pts.iter_mut().enumerate() {
        let p = [
            if (i & 1) != 0 { half[0] } else { -half[0] },
            if (i & 2) != 0 { half[1] } else { -half[1] },
            if (i & 4) != 0 { half[2] } else { -half[2] },
        ];
        *pt = apply_mat(&m, p);
    }
    for i in 0..8 {
        for bit in [1usize, 2, 4] {
            if (i & bit) == 0 {
                ink.segment(cam, pts[i], pts[i + bit], width, color);
            }
        }
    }
}

/// Emit 65 3D points `[x, y, z, ...]` along a revolute joint's limit arc.
pub fn robot_arc_points(
    center: [f64; 3],
    axis: [f64; 3],
    arm: [f64; 3],
    lo: f64,
    hi: f64,
    angle: f64,
    out: &mut Vec<f64>,
) {
    out.clear();
    out.reserve(65 * 3);
    let arc = (hi - lo).min(2.0 * PI);
    for n in 0..=64 {
        let q = q_axis(axis, lo - angle + arc * (n as f64) / 64.0);
        let p = add(center, q_apply(q, arm));
        out.extend_from_slice(&p);
    }
}

// ---- Guard wall world-space polyline projection ----

/// Project `(x, y, angle)` samples along left/right guard walls into world XYZ coordinates.
pub fn guard_wall_world_points(
    part_pos: [f64; 3],
    rot_y: f64,
    samples_xya: &[f64],
    lift: f64,
    half_w: f64,
    z_sign: f64,
    out: &mut Vec<f64>,
) {
    let c = rot_y.cos();
    let s = rot_y.sin();
    let lz = z_sign * half_w;
    out.clear();
    out.reserve(samples_xya.len());
    for chunk in samples_xya.chunks_exact(3) {
        let lx = chunk[0] - chunk[2].sin() * lift;
        let ly = chunk[1] + chunk[2].cos() * lift;
        let wx = part_pos[0] + lx * c + lz * s;
        let wz = part_pos[2] - lx * s + lz * c;
        out.push(wx);
        out.push(part_pos[1] + ly);
        out.push(wz);
    }
}

// ---- Selection highlight sort & pack ----

/// Sort `(row, color)` pairs ascending by `row` into `[row0, col0, row1, col1, ...]`.
pub fn pack_highlights(rows: &[u32], colors: &[u32], out: &mut Vec<u32>) {
    let n = rows.len().min(colors.len());
    let mut pairs: Vec<(u32, u32)> = (0..n).map(|i| (rows[i], colors[i])).collect();
    pairs.sort_unstable_by_key(|&(r, _)| r);
    out.clear();
    out.reserve(n * 2);
    for (r, c) in pairs {
        out.push(r);
        out.push(c);
    }
}

// ---- Cargo carry interpolation ----

/// Compute interpolated world matrix for a held cargo item with yaw-only rotation.
pub fn cargo_carry_matrix(
    from: [f64; 3],
    target: [f64; 3],
    dt: f64,
    remaining: f64,
    has_remaining: bool,
    yaw: f64,
) -> [f64; 16] {
    let pos = if has_remaining {
        let t = dt / remaining;
        add(from, scale([target[0] - from[0], target[1] - from[1], target[2] - from[2]], t))
    } else {
        target
    };
    from_trs(pos, q_axis([0.0, 1.0, 0.0], yaw), [1.0, 1.0, 1.0])
}
