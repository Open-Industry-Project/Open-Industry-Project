//! Conveyor leg station placement, H-stand piece generation, bolt/profile meshes,
//! and steel UV unwrapping. Matches `engine/drawing/src/belt/supports.rs`.
use crate::{VERTEX_WORDS, pack_mesh};

const LEG_FRAME_WALL: f64 = 0.01;
const LEG_UPRIGHT_HALF_X: f64 = 0.0508;
const LEG_UPRIGHT_DEPTH: f64 = 0.0445;
const LEG_PLATE_TOP: f64 = 0.009;
const LEG_CHANNEL_DEPTH: f64 = 0.076;
const LEG_FOOT_HALF_X: f64 = 0.0762;
const LEG_BRACKET_RISE: f64 = 0.127;
const LEG_BRACKET_TOP_CLEAR: f64 = 0.045;
const LEG_MOUNT_OFFSET: f64 = 0.02;
const LEG_KNEE_MAX: f64 = 0.6;
const LEG_BOLT_R: f64 = 0.009;
const LEG_BOLT_DEPTH: f64 = 0.007;
const LEG_TAIL_OFFSET: f64 = 0.15;
const LEG_SPACING: f64 = 3.05;
const LEG_CLEARANCE: f64 = 1.0;

/// Packed row layout: `[px, py, pz, sx, sy, sz, rz_or_nan, side_or_0, is_bolt, up]` (10 f64s per piece).
pub const LEG_PIECE_STRIDE: usize = 10;

pub fn leg_pieces(
    width: f64,
    height: f64,
    dir: f64,
    frame_depth: Option<f64>,
    room: f64,
    slope: f64,
) -> (Vec<[f64; LEG_PIECE_STRIDE]>, Vec<[f64; LEG_PIECE_STRIDE]>) {
    let mut boxes = Vec::new();
    let mut bolts = Vec::new();
    let hw = width / 2.0;

    let push_box = |out: &mut Vec<[f64; LEG_PIECE_STRIDE]>,
                    x0: f64,
                    y0: f64,
                    z0: f64,
                    x1: f64,
                    y1: f64,
                    z1: f64,
                    side: f64| {
        out.push([
            (x0 + x1) / 2.0,
            (y0 + y1) / 2.0,
            (z0 + z1) / 2.0,
            (x1 - x0).max(1e-4),
            (y1 - y0).max(1e-4),
            (z1 - z0).max(1e-4),
            f64::NAN,
            side,
            0.0,
            0.0,
        ]);
    };
    let push_bolt = |out: &mut Vec<[f64; LEG_PIECE_STRIDE]>, x: f64, y: f64, z: f64, up: bool| {
        out.push([
            x,
            y,
            z,
            LEG_BOLT_R,
            LEG_BOLT_R,
            LEG_BOLT_DEPTH,
            f64::NAN,
            0.0,
            1.0,
            if up { 1.0 } else { 0.0 },
        ]);
    };
    let face = hw + LEG_FRAME_WALL;
    let mount = face + LEG_MOUNT_OFFSET;
    let push_mount_bolt =
        |out: &mut Vec<[f64; LEG_PIECE_STRIDE]>, x: f64, y: f64, side: f64, front: f64, rail: bool| {
            let back = if rail { face - 0.005 } else { face };
            let cap = front + LEG_BOLT_DEPTH;
            out.push([
                x,
                y,
                side * (back + cap) / 2.0,
                LEG_BOLT_R,
                LEG_BOLT_R,
                cap - back,
                f64::NAN,
                0.0,
                1.0,
                0.0,
            ]);
        };

    let lw = LEG_UPRIGHT_HALF_X;
    let ld = LEG_UPRIGHT_DEPTH.min((hw - 0.02).max(0.02));
    let pt = LEG_PLATE_TOP;
    let ch = LEG_CHANNEL_DEPTH.min(height - pt - 0.004);
    let fall = lw * slope.abs();
    let reach = LEG_KNEE_MAX.min(0.45 * height).min(room);
    let tele = if height > 0.45 { 0.3 } else { 0.0 };
    let rise = match frame_depth {
        Some(fd) => 0.0f64.max(LEG_BRACKET_RISE.min(fd - LEG_BRACKET_TOP_CLEAR)),
        None => LEG_BRACKET_RISE,
    };

    for sg in 0..2 {
        let s = if sg == 0 { 1.0 } else { -1.0 };
        let zo = s * face;
        let zi = s * (face - ld);
        let zc = s * (face - ld / 2.0);
        let lo = zo.min(zi);
        let hi = zo.max(zi);
        if tele > 0.0 {
            push_box(&mut boxes, -0.042, pt, lo + ld * 0.11, 0.042, tele, hi - ld * 0.11, -s);
            push_box(&mut boxes, -lw, tele - 0.05, lo, lw, height, hi, s);
            push_bolt(&mut bolts, -0.025, tele - 0.025, zo + s * 0.0035, false);
            push_bolt(&mut bolts, 0.025, tele - 0.025, zo + s * 0.0035, false);
        } else {
            push_box(&mut boxes, -lw, pt, lo, lw, height, hi, s);
        }
        let half = 0.0508f64.min(zc.abs() - 0.001);
        push_box(&mut boxes, -LEG_FOOT_HALF_X, 0.0, zc - half, LEG_FOOT_HALF_X, pt, zc + half, 0.0);
        push_bolt(&mut bolts, -0.061, pt + 0.0035, zc, true);
        push_bolt(&mut bolts, 0.061, pt + 0.0035, zc, true);

        let bi = s * mount;
        let bo = s * (mount + 0.006);
        let seat = mount + 0.006 * 0.11;
        push_box(&mut boxes, -0.019, height - ch, bi.min(bo), 0.019, height + fall + rise, bi.max(bo), -s);
        for up in [0.04, 0.1] {
            if up + LEG_BOLT_R <= rise {
                push_mount_bolt(&mut bolts, 0.0, height + fall + up, s, seat, true);
            }
        }
        push_mount_bolt(&mut bolts, 0.0, height - ch / 2.0, s, seat, false);
        if dir != 0.0 && height > 1.0 && reach >= 0.16 {
            let d = reach;
            let ax = 0.0;
            let ay = height - d;
            let bx = dir * d;
            let by = height + fall + 0.05 + bx * slope;
            let len = (bx - ax).hypot(by - ay);
            let ux = (bx - ax) / len;
            let uy = (by - ay) / len;
            let kd = 0.038 - LEG_MOUNT_OFFSET;
            boxes.push([
                (ax + bx) / 2.0,
                (ay + by) / 2.0,
                s * (mount + kd / 2.0),
                len,
                0.032,
                kd,
                (by - ay).atan2(bx - ax),
                s,
                0.0,
                0.0,
            ]);
            push_mount_bolt(&mut bolts, ax + ux * 0.03, ay + uy * 0.03, s, mount + kd, false);
            push_mount_bolt(&mut bolts, bx - ux * 0.016, by - uy * 0.016, s, mount + kd, true);
        }
    }
    let zin = face - ld * 0.11;
    push_box(&mut boxes, -0.0222, height - ch, -zin, 0.0222, height, zin, 0.0);
    if height >= 0.6 {
        let n = ((height / 0.9).floor() as isize).clamp(1, 3) as usize;
        let y0 = tele + 0.1;
        let y1 = height - ch - 0.1;
        if y1 > y0 {
            for k in 0..n {
                let y = y0 + ((k + 1) as f64 * (y1 - y0)) / (n + 1) as f64;
                push_box(&mut boxes, -0.0222, y - 0.019, -zin, 0.0222, y + 0.019, zin, 0.0);
            }
        }
    }
    (boxes, bolts)
}

pub fn leg_stations(span: f64, center: f64) -> Vec<f64> {
    if span <= 0.0 {
        return Vec::new();
    }
    if span < 2.0 * LEG_TAIL_OFFSET + 0.16 {
        return if span >= LEG_TAIL_OFFSET {
            vec![center + span / 2.0]
        } else {
            Vec::new()
        };
    }
    let s_min = LEG_TAIL_OFFSET;
    let s_max = span - LEG_TAIL_OFFSET;
    let mut out = Vec::new();
    if s_min <= span {
        out.push(s_min);
    }
    let first = ((s_min + LEG_CLEARANCE) / LEG_SPACING).ceil() * LEG_SPACING;
    let last = ((s_max - LEG_CLEARANCE) / LEG_SPACING).floor() * LEG_SPACING;
    let mut s = first;
    while s <= last + 1e-6 {
        out.push(s);
        s += LEG_SPACING;
    }
    if s_max >= 0.0 && s_max <= span && (s_max - s_min).abs() > 1e-6 {
        out.push(s_max);
    }
    for v in &mut out {
        *v += center;
    }
    out
}

/// Hex bolt head mesh (sides + top cap, flat shaded) packed into 11-word vertices.
pub fn bolt_head_mesh(out_vertices: &mut Vec<f32>, out_indices: &mut Vec<u32>) -> ([f32; 3], [f32; 3]) {
    let mut positions = Vec::with_capacity(30 * 3);
    let mut normals = Vec::with_capacity(30 * 3);
    let mut uvs = Vec::with_capacity(30 * 2);
    out_indices.clear();
    let point = |i: usize, y: f64| -> [f64; 3] {
        let a = (i as f64) * std::f64::consts::PI / 3.0;
        [a.sin(), y, a.cos()]
    };
    for i in 0..6 {
        let a = point(i, -0.5);
        let b = point(i + 1, -0.5);
        let c = point(i + 1, 0.5);
        let d = point(i, 0.5);
        let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        let cr = [
            ab[1] * ac[2] - ab[2] * ac[1],
            ab[2] * ac[0] - ab[0] * ac[2],
            ab[0] * ac[1] - ab[1] * ac[0],
        ];
        let len = (cr[0] * cr[0] + cr[1] * cr[1] + cr[2] * cr[2]).sqrt();
        let n = [(cr[0] / len) as f32, (cr[1] / len) as f32, (cr[2] / len) as f32];
        let start = (positions.len() / 3) as u32;
        for p in [a, b, c, d] {
            positions.extend_from_slice(&[p[0] as f32, p[1] as f32, p[2] as f32]);
            normals.extend_from_slice(&n);
        }
        uvs.extend_from_slice(&[0.4f32, 0.8, 0.6, 0.8, 0.6, 0.95, 0.4, 0.95]);
        out_indices.extend_from_slice(&[start, start + 1, start + 2, start, start + 2, start + 3]);
    }
    let first = (positions.len() / 3) as u32;
    for i in 0..6 {
        let p = point(i, 0.5);
        positions.extend_from_slice(&[p[0] as f32, p[1] as f32, p[2] as f32]);
        normals.extend_from_slice(&[0.0f32, 1.0, 0.0]);
        uvs.push(((32.0 + 24.0 * p[0]) / 256.0) as f32);
        uvs.push(((224.0 + 24.0 * p[2]) / 256.0) as f32);
        if i > 1 {
            out_indices.extend_from_slice(&[first, first + (i as u32) - 1, first + i as u32]);
        }
    }
    pack_mesh(&positions, out_indices, &normals, &uvs, &[], &[], 0, out_vertices).unwrap()
}

/// Reproject cube UVs along `axis` (0, 1, or 2) in-place on 11-word vertices.
pub fn profile_cube_uvs(vertices: &mut [f32], axis: usize) {
    let a = (axis + 1) % 3;
    let b = (axis + 2) % 3;
    for row in vertices.chunks_exact_mut(VERTEX_WORDS) {
        row[6] = row[axis];
        row[7] = if row[3 + b].abs() > 0.5 {
            row[a]
        } else if axis != 0 && row[3 + a].abs() > 0.5 {
            row[b]
        } else {
            0.0
        };
    }
}

/// Reproject formed-bank UVs from vertex XY normalized to `[-0.5, 0.5]`.
pub fn project_bank_uvs(vertices: &mut [f32], min_x: f32, min_y: f32, span_x: f32, span_y: f32) {
    for row in vertices.chunks_exact_mut(VERTEX_WORDS) {
        row[6] = (row[0] - min_x) / span_x - 0.5;
        row[7] = (row[1] - min_y) / span_y - 0.5;
    }
}
