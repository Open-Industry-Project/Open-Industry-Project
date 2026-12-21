//! Six-axis robot reference FK, point/segment-to-box distances, sensor beam aim/transform,
//! and conveyor flow arrow centerline sampling & transforms.
use crate::camera::{add, cross, hypot3, mul4, scale, sub, unit};

const ROBOT_JOINT_IS_Y: [bool; 6] = [true, false, false, true, false, true];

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

fn q_from_axis_angle(axis: [f64; 3], rad: f64) -> [f64; 4] {
    let half = rad * 0.5;
    let s = half.sin();
    [axis[0] * s, axis[1] * s, axis[2] * s, half.cos()]
}

fn col3(m: &[f64; 16], c: usize) -> [f64; 3] {
    let o = c * 4;
    [m[o], m[o + 1], m[o + 2]]
}

fn apply_mat(m: &[f64; 16], p: [f64; 3]) -> [f64; 3] {
    [
        m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
        m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
        m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
    ]
}

/// Extract normalized orientation quaternion from upper 3x3 of affine matrix (matching `core/geometry/affine.ts`).
fn mat_orientation(m: &[f64; 16]) -> [f64; 4] {
    let mut x = unit(col3(m, 0));
    let y = unit(col3(m, 1));
    let z = unit(col3(m, 2));
    if crate::camera::dot(cross(x, y), z) < 0.0 {
        x = scale(x, -1.0);
    }
    let trace = x[0] + y[1] + z[2];
    let q = if trace > 0.0 {
        [y[2] - z[1], z[0] - x[2], x[1] - y[0], 1.0 + trace]
    } else if x[0] > y[1] && x[0] > z[2] {
        [1.0 + 2.0 * x[0] - trace, y[0] + x[1], z[0] + x[2], y[2] - z[1]]
    } else if y[1] > z[2] {
        [y[0] + x[1], 1.0 + 2.0 * y[1] - trace, z[1] + y[2], z[0] - x[2]]
    } else {
        [z[0] + x[2], z[1] + y[2], 1.0 + 2.0 * z[2] - trace, x[1] - y[0]]
    };
    let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if len > 0.0 {
        [q[0] / len, q[1] / len, q[2] / len, q[3] / len]
    } else {
        [0.0, 0.0, 0.0, 1.0]
    }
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

/// Returns 36 f64s: gripper[3], approach[3], plateAxis[3], chain[9 * 3].
pub fn robot_forward_kinematics(
    angles_deg: [f64; 6],
    position: [f64; 3],
    rot_y_rad: f64,
    sc: f64,
) -> [f64; 36] {
    let y = [0.0, 1.0, 0.0];
    let z = [0.0, 0.0, 1.0];
    let shoulder = from_trs([0.0, 0.9, 0.0], [0.0, 0.0, 0.0, 1.0], [1.0, 1.0, 1.0]);
    let elbow = from_trs(
        [0.014725149, 1.3262625, -0.00687705],
        [0.0, 0.0, 0.0, 1.0],
        [1.0, 1.0, 0.9999999],
    );
    let mut world = from_trs(position, q_from_axis_angle(y, rot_y_rad), [1.0, 1.0, 1.0]);
    let mut chain = [[0.0f64; 3]; 9];
    let mut ci = 0usize;
    let mut place = |local: [f64; 16]| {
        world = mul4(&world, &local);
        chain[ci] = col3(&world, 3);
        ci += 1;
    };
    let joint_offsets: [(usize, [f64; 3], bool); 6] = [
        (0, [0.0, 0.0, 0.0], true),
        (1, [-0.72657037, -0.34717786, -0.0024254583], false),
        (2, [-0.018255234, 0.018255234, -0.09700517], false),
        (3, [0.11355525, 0.87549424, 0.09818761], false),
        (4, [0.0, 0.33123374, 0.0], false),
        (5, [0.0, 0.21365428, 0.0], false),
    ];
    for (idx, offset, use_scale) in joint_offsets {
        let axis = if ROBOT_JOINT_IS_Y[idx] { y } else { z };
        let q = q_from_axis_angle(axis, angles_deg[idx] * std::f64::consts::PI / 180.0);
        let s = if use_scale { [sc, sc, sc] } else { [1.0, 1.0, 1.0] };
        place(from_trs(offset, q, s));
        if idx == 0 {
            place(shoulder);
        } else if idx == 1 {
            place(elbow);
        }
    }
    place(from_trs([0.0, 0.165672, 0.0], [0.0, 0.0, 0.0, 1.0], [1.0, 1.0, 1.0]));

    let mut out = [0.0f64; 36];
    out[0..3].copy_from_slice(&col3(&world, 3));
    out[3..6].copy_from_slice(&unit(col3(&world, 1)));
    out[6..9].copy_from_slice(&unit(col3(&world, 0)));
    for (i, c) in chain.iter().enumerate() {
        out[9 + i * 3..12 + i * 3].copy_from_slice(c);
    }
    out
}

pub fn point_box_distance(p: [f64; 3], min: [f64; 3], max: [f64; 3]) -> f64 {
    let dx = 0.0f64.max(min[0] - p[0]).max(p[0] - max[0]);
    let dy = 0.0f64.max(min[1] - p[1]).max(p[1] - max[1]);
    let dz = 0.0f64.max(min[2] - p[2]).max(p[2] - max[2]);
    hypot3([dx, dy, dz])
}

pub fn segment_box_distance(
    a: [f64; 3],
    b: [f64; 3],
    min: [f64; 3],
    max: [f64; 3],
    samples: u32,
) -> f64 {
    let n = samples.max(1);
    let delta = sub(b, a);
    let mut d = f64::INFINITY;
    for i in 0..=n {
        let p = add(a, scale(delta, i as f64 / n as f64));
        d = d.min(point_box_distance(p, min, max));
    }
    d
}

pub fn beam_aim(world: &[f64; 16], axis: [f64; 3], offset: [f64; 3]) -> ([f64; 3], [f64; 3]) {
    (apply_mat(world, offset), unit(q_apply(mat_orientation(world), axis)))
}

pub fn beam_transform(start: [f64; 3], dir: [f64; 3], length: f64, radius: f64) -> [f64; 16] {
    let ref_v = if dir[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let side = unit(cross(dir, ref_v));
    let x = scale(side, radius);
    let y = scale(dir, length);
    let z = scale(cross(side, dir), radius);
    let c = add(start, scale(dir, length * 0.5));
    [
        x[0], x[1], x[2], 0.0,
        y[0], y[1], y[2], 0.0,
        z[0], z[1], z[2], 0.0,
        c[0], c[1], c[2], 1.0,
    ]
}

pub fn arrow_along_matrix(
    a: [f64; 3],
    b: [f64; 3],
    cone: bool,
    shaft_radius: f64,
    head_radius: f64,
    head_height: f64,
) -> [f64; 16] {
    let diff = sub(b, a);
    let dir = unit(diff);
    let width = if cone { head_radius } else { shaft_radius };
    let ref_v = if dir[2].abs() > 0.98 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 0.0, 1.0]
    };
    let x = unit(cross(dir, ref_v));
    let z = cross(x, dir);
    let axis = if cone { scale(dir, head_height) } else { diff };
    let base = if cone { b } else { a };
    let center = add(base, scale(axis, 0.5));
    let sx = scale(x, width);
    let sz = scale(z, width);
    [
        sx[0], sx[1], sx[2], 0.0,
        axis[0], axis[1], axis[2], 0.0,
        sz[0], sz[1], sz[2], 0.0,
        center[0], center[1], center[2], 1.0,
    ]
}

/// Resample 2D flex stations `[x0, z0, x1, z1, ...]` along the middle 60% into 3D arrow points `[x, lift, z]`.
pub fn flow_flex_points(stations_xz: &[f64], lift: f64, sample_step: f64) -> Vec<f64> {
    let m = stations_xz.len() / 2;
    if m < 2 {
        return Vec::new();
    }
    let mut cum = Vec::with_capacity(m);
    cum.push(0.0f64);
    for i in 1..m {
        let dx = stations_xz[2 * i] - stations_xz[2 * (i - 1)];
        let dz = stations_xz[2 * i + 1] - stations_xz[2 * (i - 1) + 1];
        cum.push(cum[i - 1] + dx.hypot(dz));
    }
    let total = *cum.last().unwrap();
    if total < 0.3 {
        return Vec::new();
    }
    let s0 = total * 0.2;
    let s1 = total * 0.8;
    let n = (((s1 - s0) / sample_step).ceil() as usize).max(2);
    let mut out = Vec::with_capacity((n + 1) * 3);
    for k in 0..=n {
        let s = s0 + ((s1 - s0) * k as f64) / n as f64;
        let mut i = 1usize;
        while i < m - 1 && cum[i] < s {
            i += 1;
        }
        let span = cum[i] - cum[i - 1];
        let t = if span != 0.0 { (s - cum[i - 1]) / span } else { 0.0 };
        let x = stations_xz[2 * (i - 1)] + (stations_xz[2 * i] - stations_xz[2 * (i - 1)]) * t;
        let z = stations_xz[2 * (i - 1) + 1] + (stations_xz[2 * i + 1] - stations_xz[2 * (i - 1) + 1]) * t;
        out.extend_from_slice(&[x, lift, z]);
    }
    out
}

pub fn flow_arc_points(inner_radius: f64, width: f64, sweep_deg: f64, lift: f64) -> Vec<f64> {
    let sweep = sweep_deg * std::f64::consts::PI / 180.0;
    if sweep.abs() < 0.05 {
        return Vec::new();
    }
    let rc = inner_radius + width * 0.5;
    let t0 = sweep * 0.1;
    let t1 = sweep * 0.9;
    let n = ((sweep_deg.abs() * 0.8 / 10.0).ceil() as usize).max(2);
    let mut out = Vec::with_capacity((n + 1) * 3);
    for i in 0..=n {
        let t = t0 + ((t1 - t0) * i as f64) / n as f64;
        out.extend_from_slice(&[rc * t.cos(), lift, -rc * t.sin()]);
    }
    out
}
