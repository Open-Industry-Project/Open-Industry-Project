//! Non-conveyor snapping kernels: edge flush (`flushOnEdges`) and 3D surface
//! rest/align poses (`surfaceRestPose`, `surfaceAlignPose`).
//! Uses only `motion.{sin,cos,tan,atan2}` so the crate's Wasm import contract stays unchanged.
use crate::math::{atan2, cos, hypot, sin};
use std::f64::consts::{FRAC_PI_2, PI, TAU};

fn normalize_angle(yaw: f64) -> f64 {
    let mut a = yaw % TAU;
    if a > PI {
        a -= TAU;
    } else if a <= -PI {
        a += TAU;
    }
    a
}

fn angle_diff(a: f64, b: f64) -> f64 {
    normalize_angle(a - b)
}

fn rot_xz(x: f64, z: f64, yaw: f64) -> (f64, f64) {
    let c = cos(yaw);
    let s = sin(yaw);
    (x * c + z * s, -x * s + z * c)
}

fn forward_xz(yaw: f64) -> (f64, f64) {
    (cos(yaw), -sin(yaw))
}

fn to_world_xz(px: f64, pz: f64, yaw: f64, lx: f64, lz: f64) -> (f64, f64) {
    let (rx, rz) = rot_xz(lx, lz, yaw);
    (px + rx, pz + rz)
}

fn to_local_xz(px: f64, pz: f64, yaw: f64, wx: f64, wz: f64) -> (f64, f64) {
    rot_xz(wx - px, wz - pz, -yaw)
}

fn dir_yaw(x: f64, z: f64) -> f64 {
    atan2(-z, x)
}

fn nearer_yaw(proposed: f64, a: f64, b: f64) -> f64 {
    let da = angle_diff(a, proposed).abs();
    let db = angle_diff(b, proposed).abs();
    normalize_angle(if da <= db { a } else { b })
}

fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

fn quat_from_yxz(rx: f64, ry: f64, rz: f64) -> [f64; 4] {
    let (x, y, z) = (rx * 0.5, ry * 0.5, rz * 0.5);
    let (c1, c2, c3) = (cos(x), cos(y), cos(z));
    let (s1, s2, s3) = (sin(x), sin(y), sin(z));
    [
        s1 * c2 * c3 + c1 * s2 * s3,
        c1 * s2 * c3 - s1 * c2 * s3,
        c1 * c2 * s3 - s1 * s2 * c3,
        c1 * c2 * c3 + s1 * s2 * s3,
    ]
}

fn q_apply(q: [f64; 4], v: [f64; 3]) -> [f64; 3] {
    let [qx, qy, qz, qw] = q;
    let [vx, vy, vz] = v;
    let tx = 2.0 * (qy * vz - qz * vy);
    let ty = 2.0 * (qz * vx - qx * vz);
    let tz = 2.0 * (qx * vy - qy * vx);
    [
        vx + qw * tx + (qy * tz - qz * ty),
        vy + qw * ty + (qz * tx - qx * tz),
        vz + qw * tz + (qx * ty - qy * tx),
    ]
}

fn rect_world_edges(tx: f64, tz: f64, tyaw: f64, cx: f64, cz: f64, hx: f64, hz: f64) -> [[f64; 6]; 4] {
    let locals = [
        (cx + hx, cz - hz, cx + hx, cz + hz, 1.0, 0.0),
        (cx - hx, cz + hz, cx - hx, cz - hz, -1.0, 0.0),
        (cx - hx, cz + hz, cx + hx, cz + hz, 0.0, 1.0),
        (cx + hx, cz - hz, cx - hx, cz - hz, 0.0, -1.0),
    ];
    let mut out = [[0.0; 6]; 4];
    for (i, &(ax, az, bx, bz, ox, oz)) in locals.iter().enumerate() {
        let (wax, waz) = to_world_xz(tx, tz, tyaw, ax, az);
        let (wbx, wbz) = to_world_xz(tx, tz, tyaw, bx, bz);
        let (wox, woz) = rot_xz(ox, oz, tyaw);
        out[i] = [wax, waz, wbx, wbz, wox, woz];
    }
    out
}

fn nearest_rect_edge(edges: &[[f64; 6]; 4], px: f64, pz: f64) -> (usize, f64, f64) {
    let mut best_idx = 0;
    let mut best_cx = px;
    let mut best_cz = pz;
    let mut best_d = f64::INFINITY;
    for (i, e) in edges.iter().enumerate() {
        let (cx, cz) = closest_on_seg_xz(px, pz, e[0], e[1], e[2], e[3]);
        let d = hypot(px - cx, pz - cz);
        if d < best_d {
            best_d = d;
            best_idx = i;
            best_cx = cx;
            best_cz = cz;
        }
    }
    (best_idx, best_cx, best_cz)
}

fn clamp_along_edge(edge: [f64; 6], cx: f64, cz: f64, half: f64) -> (f64, f64) {
    let ex = edge[2] - edge[0];
    let ez = edge[3] - edge[1];
    let len = hypot(ex, ez);
    if len < 0.01 {
        return (cx, cz);
    }
    let dirx = ex / len;
    let dirz = ez / len;
    let t = if 2.0 * half >= len {
        len * 0.5
    } else {
        ((cx - edge[0]) * dirx + (cz - edge[1]) * dirz).clamp(half, len - half)
    };
    (edge[0] + dirx * t, edge[1] + dirz * t)
}

/// XZ overlap check between moving footprint at proposed pose and target footprint.
#[allow(clippy::too_many_arguments)]
pub fn body_overlaps_xz(
    mx: f64,
    mz: f64,
    myaw: f64,
    mcx: f64,
    mcz: f64,
    mhx: f64,
    mhz: f64,
    tx: f64,
    tz: f64,
    tyaw: f64,
    tcx: f64,
    tcz: f64,
    thx: f64,
    thz: f64,
) -> bool {
    let corners = [
        (mcx - mhx, mcz - mhz),
        (mcx + mhx, mcz - mhz),
        (mcx - mhx, mcz + mhz),
        (mcx + mhx, mcz + mhz),
    ];
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_z = f64::INFINITY;
    let mut max_z = f64::NEG_INFINITY;
    for (sx, sz) in corners {
        let (wx, wz) = to_world_xz(mx, mz, myaw, sx, sz);
        let (lx, lz) = to_local_xz(tx, tz, tyaw, wx, wz);
        min_x = min_x.min(lx);
        max_x = max_x.max(lx);
        min_z = min_z.min(lz);
        max_z = max_z.max(lz);
    }
    min_x < tcx + thx && max_x > tcx - thx && min_z < tcz + thz && max_z > tcz - thz
}

/// End-to-end chain snap (`snapEdges.ts::snapChain`).
/// Returns `[x, y, z, yaw, cost, jx, jy, jz, is_corner, moving_plus_end, target_plus_end]`.
#[allow(clippy::too_many_arguments)]
pub fn snap_chain(
    px: f64,
    py: f64,
    pz: f64,
    pyaw: f64,
    m_len: f64,
    tx: f64,
    ty: f64,
    tz: f64,
    tyaw: f64,
    t_len: f64,
    reach: f64,
    height_tol: f64,
    height_weight: f64,
) -> Option<[f64; 11]> {
    let dy = (py - ty).abs();
    if dy > height_tol {
        return None;
    }
    let (tfx, tfz) = forward_xz(tyaw);
    let t_half = t_len * 0.5;
    let m_half = m_len * 0.5;
    let (fmx, fmz) = forward_xz(pyaw);

    if (fmx * tfx + fmz * tfz).abs() >= 0.5 {
        let d = t_half + m_half;
        let c0 = (tx + tfx * d, tz + tfz * d, true);
        let c1 = (tx - tfx * d, tz - tfz * d, false);
        let c = if hypot(px - c0.0, pz - c0.1) <= hypot(px - c1.0, pz - c1.1) {
            c0
        } else {
            c1
        };
        let mv = hypot(px - c.0, pz - c.1);
        if mv > reach {
            return None;
        }
        let sign = if c.2 { 1.0 } else { -1.0 };
        let yaw = nearer_yaw(pyaw, tyaw, tyaw + PI);
        return Some([
            c.0,
            ty,
            c.1,
            yaw,
            mv + height_weight * dy,
            tx + sign * tfx * t_half,
            ty,
            tz + sign * tfz * t_half,
            0.0,
            0.0,
            if c.2 { 1.0 } else { 0.0 },
        ]);
    }

    let mut cx = -tfz;
    let mut cz = tfx;
    if fmx * cx + fmz * cz < 0.0 {
        cx = -cx;
        cz = -cz;
    }
    let corner_yaw = normalize_angle(dir_yaw(cx, cz));
    let t_ends = [
        (tx + tfx * t_half, tz + tfz * t_half, true),
        (tx - tfx * t_half, tz - tfz * t_half, false),
    ];
    let mut best_x = px;
    let mut best_z = pz;
    let mut best_end = t_ends[0];
    let mut moving_plus_end = true;
    let mut best_d2 = f64::INFINITY;
    for te in t_ends {
        for m_sign in [1.0, -1.0] {
            let x = te.0 - m_sign * cx * m_half;
            let z = te.1 - m_sign * cz * m_half;
            let d2 = (px - x) * (px - x) + (pz - z) * (pz - z);
            if d2 < best_d2 {
                best_d2 = d2;
                best_x = x;
                best_z = z;
                best_end = te;
                moving_plus_end = m_sign > 0.0;
            }
        }
    }
    let mv = hypot(px - best_x, pz - best_z);
    if mv > reach {
        return None;
    }
    Some([
        best_x,
        ty,
        best_z,
        corner_yaw,
        mv + height_weight * dy,
        best_end.0,
        ty,
        best_end.1,
        1.0,
        if moving_plus_end { 1.0 } else { 0.0 },
        if best_end.2 { 1.0 } else { 0.0 },
    ])
}

/// Edge-mount snap along a host deck rim (`snapEdges.ts::snapEdgeMount`).
/// Returns `[x, y, z, yaw, cost, jx, jy, jz]`.
#[allow(clippy::too_many_arguments)]
pub fn snap_edge_mount(
    px: f64,
    py: f64,
    pz: f64,
    tx: f64,
    ty: f64,
    tz: f64,
    tyaw: f64,
    d_len: f64,
    d_wid: f64,
    along: f64,
    outward_offset: f64,
    reach: f64,
    height_tol: f64,
    height_weight: f64,
) -> Option<[f64; 8]> {
    let dy = (py - ty).abs();
    if dy > height_tol {
        return None;
    }
    let edges = rect_world_edges(tx, tz, tyaw, 0.0, 0.0, d_len * 0.5, d_wid * 0.5);
    let (idx, cx, cz) = nearest_rect_edge(&edges, px, pz);
    let edge = edges[idx];
    let (jx, jz) = clamp_along_edge(edge, cx, cz, along * 0.5);
    let yaw = normalize_angle(atan2(edge[4], edge[5]));
    let x = jx + edge[4] * outward_offset;
    let z = jz + edge[5] * outward_offset;
    let mv = hypot(x - px, z - pz);
    if mv > reach {
        return None;
    }
    Some([x, ty, z, yaw, mv + height_weight * dy, jx, ty, jz])
}

/// Edge-mount snap facing into a host deck (`snapEdges.ts::snapEdgeMountInto`).
/// Returns `[x, y, z, yaw, cost, jx, jy, jz]`.
#[allow(clippy::too_many_arguments)]
pub fn snap_edge_mount_into(
    px: f64,
    py: f64,
    pz: f64,
    tx: f64,
    ty: f64,
    tz: f64,
    tyaw: f64,
    d_len: f64,
    d_wid: f64,
    width: f64,
    at_x: f64,
    at_z: f64,
    base_y: f64,
    reach: f64,
    height_tol: f64,
    height_weight: f64,
) -> Option<[f64; 8]> {
    let edges = rect_world_edges(tx, tz, tyaw, 0.0, 0.0, d_len * 0.5, d_wid * 0.5);
    let (idx, cx, cz) = nearest_rect_edge(&edges, px, pz);
    let edge = edges[idx];
    let (jx, jz) = clamp_along_edge(edge, cx, cz, width * 0.5);
    let yaw = dir_yaw(-edge[4], -edge[5]);
    let (bx, bz) = rot_xz(at_x, at_z, yaw);
    let x = jx - bx;
    let z = jz - bz;
    let mv = hypot(x - px, z - pz);
    if mv > reach {
        return None;
    }
    let dy = (py - base_y).abs();
    if dy > height_tol {
        return None;
    }
    Some([x, base_y, z, yaw, mv + height_weight * dy, jx, ty, jz])
}

/// Face-mount snap onto a host footprint box (`snapFace.ts::snapFaceMount`).
/// Returns `[x, y, z, rx, ry, rz, cost, jx, jy, jz, override, face_idx]`
/// where `face_idx`: 0=`+X`, 1=`-X`, 2=`+Z`, 3=`-Z`, 4=`top`.
#[allow(clippy::too_many_arguments)]
pub fn snap_face_mount(
    px: f64,
    py: f64,
    pz: f64,
    pyaw: f64,
    tilt_x: f64,
    tilt_z: f64,
    m_fp: [f64; 4], // mcx, mcz, mhx, mhz
    mount: [f64; 5], // at_x, at_y, at_z, y_offset, outward_offset
    face_out: bool,
    tx: f64,
    ty: f64,
    tz: f64,
    tyaw: f64,
    t_fp: [f64; 6], // tcx, tcz, thx, thz, ty0, ty1
    is_conveyor: bool,
    face_threshold: f64,
    rot_weight: f64,
    top_reach: f64,
    min_y_overlap: f64,
) -> Option<[f64; 12]> {
    let [tcx, tcz, thx, thz, ty0_rel, ty1_rel] = t_fp;
    if thx < 0.01 || thz < 0.01 {
        return None;
    }
    let y0 = ty + ty0_rel;
    let y1 = ty + ty1_rel;
    if y1 - y0 < min_y_overlap {
        return None;
    }
    let [at_x, at_y, at_z, y_offset, off] = mount;
    let point = [at_x, at_y + y_offset, at_z];
    let (seat_x, seat_y, seat_z) = if tilt_x != 0.0 || tilt_z != 0.0 {
        let at = q_apply(quat_from_yxz(tilt_x, pyaw, tilt_z), point);
        (px + at[0], py + at[1], pz + at[2])
    } else {
        let (sx, sz) = to_world_xz(px, pz, pyaw, at_x, at_z);
        (sx, py + point[1], sz)
    };
    let (lx, lz) = to_local_xz(tx, tz, tyaw, seat_x, seat_z);
    let over_top = (lx - tcx).abs() <= thx && (lz - tcz).abs() <= thz && seat_y >= y1 - top_reach;
    if over_top && !is_conveyor {
        let yaw = normalize_angle(tyaw + js_round(angle_diff(pyaw, tyaw) / FRAC_PI_2) * FRAC_PI_2);
        let tilt = if face_out { -FRAC_PI_2 } else { FRAC_PI_2 };
        let at = q_apply(quat_from_yxz(tilt, yaw, 0.0), point);
        let x = seat_x - at[0];
        let y = y1 - at[1] + off;
        let z = seat_z - at[2];
        let turn = angle_diff(yaw, pyaw).abs();
        let cost = ((x - px) * (x - px) + (y - py) * (y - py) + (z - pz) * (z - pz)).sqrt()
            + rot_weight * turn;
        return Some([x, y, z, tilt, yaw, 0.0, cost, seat_x, y1, seat_z, 1.0, 4.0]);
    }
    let edges = rect_world_edges(tx, tz, tyaw, tcx, tcz, thx, thz);
    let (idx, cx, cz) = nearest_rect_edge(&edges, seat_x, seat_z);
    let edge = edges[idx];
    let contact_y = seat_y.clamp(y0, y1);
    let (dzx, dzz) = if face_out {
        (edge[4], edge[5])
    } else {
        (-edge[4], -edge[5])
    };
    let yaw = normalize_angle(atan2(dzx, dzz));
    let (rx, rz) = rot_xz(at_x, at_z, yaw);
    let x = cx - rx + edge[4] * off;
    let z = cz - rz + edge[5] * off;
    let y = contact_y - at_y - y_offset;
    let gate_dist = ((seat_x - cx) * (seat_x - cx)
        + (seat_y - contact_y) * (seat_y - contact_y)
        + (seat_z - cz) * (seat_z - cz))
        .sqrt();
    let over = body_overlaps_xz(
        px, pz, pyaw, m_fp[0], m_fp[1], m_fp[2], m_fp[3], tx, tz, tyaw, tcx, tcz, thx, thz,
    );
    if !over && gate_dist > face_threshold {
        return None;
    }
    let rot = angle_diff(yaw, pyaw).abs();
    let rank_dist = ((x - px) * (x - px) + (y - py) * (y - py) + (z - pz) * (z - pz)).sqrt();
    Some([
        x,
        y,
        z,
        0.0,
        yaw,
        0.0,
        rank_dist + rot_weight * rot,
        cx,
        contact_y,
        cz,
        if over { 1.0 } else { 0.0 },
        idx as f64,
    ])
}

/// Pick the nearer side rail of a host bed and project `(px, pz)` onto it (`snapRails.ts::railPair`).
/// Returns `[ax, az, bx, bz, outX, outZ, contactX, contactZ]`.
#[allow(clippy::too_many_arguments)]
pub fn rail_pick_contact(
    px: f64,
    pz: f64,
    tx: f64,
    tz: f64,
    tyaw: f64,
    x0: f64,
    x1: f64,
    width: f64,
) -> [f64; 8] {
    let xm = (x0 + x1) * 0.5;
    let hw = width * 0.5;
    let (lcx, lcz) = to_world_xz(tx, tz, tyaw, xm, -hw);
    let (rcx, rcz) = to_world_xz(tx, tz, tyaw, xm, hw);
    let left = hypot(px - lcx, pz - lcz) <= hypot(px - rcx, pz - rcz);
    let side_z = if left { -hw } else { hw };
    let (ax, az) = to_world_xz(tx, tz, tyaw, x0, side_z);
    let (bx, bz) = to_world_xz(tx, tz, tyaw, x1, side_z);
    let (ox, oz) = rot_xz(0.0, if left { -1.0 } else { 1.0 }, tyaw);
    let (cx, cz) = closest_on_seg_xz(px, pz, ax, az, bx, bz);
    [ax, az, bx, bz, ox, oz, cx, cz]
}

/// Point-to-segment rail seat solver (`snapRails.ts::seatOnRail`).
/// Returns `[x, y, z, yaw, cost, jx, jy, jz, override]`.
#[allow(clippy::too_many_arguments)]
pub fn seat_on_rail(
    px: f64,
    py: f64,
    pz: f64,
    pyaw: f64,
    m_fp: [f64; 4], // mcx, mcz, mhx, mhz
    mount: [f64; 5], // at_x, at_y, at_z, y_offset, outward_offset
    face_inward: bool,
    contact: [f64; 3], // cx, guard_y, cz
    outward: [f64; 2], // ox, oz
    tx: f64,
    tz: f64,
    tyaw: f64,
    t_fp: [f64; 4], // tcx, tcz, thx, thz
    visible_threshold: f64,
    facing_dot: f64,
) -> Option<[f64; 9]> {
    let [at_x, at_y, at_z, y_offset, outward_offset] = mount;
    let [cx, guard_y, cz] = contact;
    let [ox, oz] = outward;
    let (dzx, dzz) = if face_inward { (-ox, -oz) } else { (ox, oz) };
    let yaw = normalize_angle(atan2(dzx, dzz));
    let (rx, rz) = rot_xz(at_x, at_z, yaw);
    let x = cx - rx + ox * outward_offset;
    let z = cz - rz + oz * outward_offset;
    let y = guard_y - at_y - y_offset;

    let (fmx, fmz) = forward_xz(pyaw);
    let (fcx, fcz) = forward_xz(yaw);
    let alignment = fmx * fcx + fmz * fcz;
    let rank_dist = ((x - px) * (x - px) + (y - py) * (y - py) + (z - pz) * (z - pz)).sqrt();
    let over = body_overlaps_xz(
        px, pz, pyaw, m_fp[0], m_fp[1], m_fp[2], m_fp[3], tx, tz, tyaw, t_fp[0], t_fp[1], t_fp[2],
        t_fp[3],
    );
    let (seat_x, seat_z) = to_world_xz(px, pz, pyaw, at_x, at_z);
    let gate_dist = if over {
        rank_dist
    } else {
        hypot(seat_x - cx, seat_z - cz)
    };
    if !face_inward && alignment < facing_dot && gate_dist > visible_threshold {
        return None;
    }
    if !over && gate_dist > visible_threshold {
        return None;
    }
    Some([
        x,
        y,
        z,
        yaw,
        rank_dist + (1.0 - alignment) * 2.0,
        cx,
        guard_y,
        cz,
        if over { 1.0 } else { 0.0 },
    ])
}

/// Track snap onto a level roller conveyor's rendered stations (`snapTrack.ts::snapTrack`).
/// Returns `[x, y, z, yaw, cost, jx, jy, jz, adopted_spacing]`.
#[allow(clippy::too_many_arguments)]
pub fn snap_track(
    px: f64,
    py: f64,
    pz: f64,
    pyaw: f64,
    tx: f64,
    ty_base: f64,
    tz: f64,
    tyaw: f64,
    host_len: f64,
    host_wid: f64,
    target_local_y: f64,
    pitch: f64,
    is_lanes: bool,
    chains: f64,
    authored_spacing: f64, // <= 0 or NaN means none
    param_lo: f64,
    param_hi: f64,
    engage_dist: f64,
    height_tol: f64,
    visible_threshold: f64,
    height_weight: f64,
    stations: &[f64],
) -> Option<[f64; 9]> {
    const EPS: f64 = 1e-7;
    if pitch <= 0.0 || stations.len() < 2 {
        return None;
    }
    let ty = ty_base + target_local_y;
    let dy = (py - ty).abs();
    if dy > height_tol {
        return None;
    }
    let (ax, az) = to_local_xz(tx, tz, tyaw, px, pz);
    let hw = host_wid * 0.5;
    let x1 = host_len * 0.5;
    let x0 = -x1;
    let ddx = (x0 - ax).max(ax - x1).max(0.0);
    let ddz = (az.abs() - hw).max(0.0);
    if hypot(ddx, ddz) > engage_dist {
        return None;
    }
    let usable: Vec<f64> = stations
        .iter()
        .copied()
        .filter(|&s| s >= x0 && s <= x1)
        .collect();
    if usable.len() < 2 {
        return None;
    }
    let first = usable[0];
    let last = *usable.last().unwrap();
    let (anchor_x, adopted_spacing) = if is_lanes {
        let chains_i = (js_round(chains) as i64).max(1);
        let spacing = if authored_spacing.is_finite() && authored_spacing > 0.0 {
            let k_min = if param_lo.is_finite() {
                ((param_lo / pitch - EPS).ceil() as f64).max(1.0)
            } else {
                1.0
            };
            let k_max = if param_hi.is_finite() {
                (param_hi / pitch + EPS).floor()
            } else {
                f64::INFINITY
            };
            if k_max < k_min {
                k_max.max(1.0) * pitch
            } else {
                js_round(authored_spacing / pitch).clamp(k_min, k_max) * pitch
            }
        } else {
            pitch
        };
        let steps = js_round(spacing / pitch) as i64;
        let extent = ((chains_i - 1) as f64 * spacing) * 0.5;
        let base = if chains_i % 2 == 0 && steps % 2 == 1 {
            first
        } else {
            first + pitch * 0.5
        };
        let mut n = js_round((ax - base) / pitch);
        let lo = first + pitch * 0.5 + extent;
        let hi = last - pitch * 0.5 - extent;
        let n_min = ((lo - base - EPS) / pitch).ceil();
        let n_max = ((hi - base + EPS) / pitch).floor();
        if n_max >= n_min {
            n = n.clamp(n_min, n_max);
        }
        (base + n * pitch, spacing)
    } else {
        let mut anchor = (usable[0] + usable[1]) * 0.5;
        let mut best_gap = f64::INFINITY;
        for i in 0..usable.len() - 1 {
            let mid = (usable[i] + usable[i + 1]) * 0.5;
            let d = (ax - mid).abs();
            if d < best_gap {
                best_gap = d;
                anchor = mid;
            }
        }
        (anchor, 0.0)
    };
    let yaw = nearer_yaw(pyaw, tyaw, tyaw + PI);
    let (wx, wz) = to_world_xz(tx, tz, tyaw, anchor_x, 0.0);
    let mv = hypot(wx - px, wz - pz);
    if mv > visible_threshold {
        return None;
    }
    Some([
        wx,
        ty,
        wz,
        yaw,
        mv + height_weight * dy,
        wx,
        ty,
        wz,
        adopted_spacing,
    ])
}

fn closest_on_seg_xz(px: f64, pz: f64, ax: f64, az: f64, bx: f64, bz: f64) -> (f64, f64) {
    let dx = bx - ax;
    let dz = bz - az;
    let len2 = dx * dx + dz * dz;
    if len2 < 1e-12 {
        return (ax, az);
    }
    let t = (((px - ax) * dx + (pz - az) * dz) / len2).clamp(0.0, 1.0);
    (ax + t * dx, az + t * dz)
}

/// Edge-flush solver shared by `snapTile` and `snapFaceFlush` (`snapShared.ts::flushOnEdges`).
/// Each edge is `[ax, az, bx, bz, outX, outZ]`.
/// Each face is `[cx, cz, outX, outZ, alongHalf]`.
/// Returns `Some([x, z, yaw, rot, move_dist, jx, jz])`.
#[allow(clippy::too_many_arguments)]
pub fn flush_on_edges(
    px: f64,
    pz: f64,
    proposed_yaw: f64,
    target_yaw: f64,
    threshold: f64,
    rot_weight: f64,
    corners: bool,
    edges: &[[f64; 6]],
    faces: &[[f64; 5]],
) -> Option<[f64; 7]> {
    let mut best: Option<[f64; 7]> = None;
    let mut best_cost = f64::INFINITY;
    for &[ax, az, bx, bz, out_x, out_z] in edges {
        let ex = bx - ax;
        let ez = bz - az;
        let e_len = hypot(ex, ez);
        let (dx, dz) = if e_len > 1e-4 {
            (ex / e_len, ez / e_len)
        } else {
            (1.0, 0.0)
        };
        for &[mcx, mcz, mox, moz, along_half] in faces {
            let mut yaw = target_yaw;
            let mut best_dot = f64::NEG_INFINITY;
            for k in 0..4 {
                let cand = target_yaw + (k as f64) * FRAC_PI_2;
                let (ox, oz) = rot_xz(mox, moz, cand);
                let d = -(ox * out_x + oz * out_z);
                if d > best_dot {
                    best_dot = d;
                    yaw = cand;
                }
            }
            let (rcx, rcz) = rot_xz(mcx, mcz, yaw);
            let mut spots = [(0.0f64, 0.0f64); 3];
            spots[0] = closest_on_seg_xz(px + rcx, pz + rcz, ax, az, bx, bz);
            let n_spots = if corners && e_len > 1e-4 {
                spots[1] = (ax + dx * along_half, az + dz * along_half);
                spots[2] = (bx - dx * along_half, bz - dz * along_half);
                3
            } else {
                1
            };
            let rot = angle_diff(yaw, proposed_yaw).abs();
            for &(sx, sz) in &spots[..n_spots] {
                let x = sx - rcx;
                let z = sz - rcz;
                let mv = hypot(x - px, z - pz);
                if mv > threshold {
                    continue;
                }
                let cost = mv + rot_weight * rot;
                if cost < best_cost {
                    best_cost = cost;
                    best = Some([x, z, yaw, rot, mv, sx, sz]);
                }
            }
        }
    }
    best
}

fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn unit3(v: [f64; 3]) -> [f64; 3] {
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if len == 0.0 {
        [0.0, 0.0, 0.0]
    } else {
        [v[0] / len, v[1] / len, v[2] / len]
    }
}

fn rot_y3(v: [f64; 3], yaw: f64) -> [f64; 3] {
    let (x, z) = rot_xz(v[0], v[2], yaw);
    [x, v[1], z]
}

fn basis_from_yxz(ex: f64, ey: f64, ez: f64) -> [[f64; 3]; 3] {
    let (cz, sz) = (cos(ez), sin(ez));
    let (cx, sx) = (cos(ex), sin(ex));
    let (cy, sy) = (cos(ey), sin(ey));
    [
        [cz * cy + sz * sx * sy, sz * cx, -cz * sy + sz * sx * cy],
        [-sz * cy + cz * sx * sy, cz * cx, sz * sy + cz * sx * cy],
        [cx * sy, -sx, cx * cy],
    ]
}

fn footprint_support(
    fp: [f64; 6], // hx, hz, y0, y1, cx, cz
    basis: [[f64; 3]; 3],
    n: [f64; 3],
) -> f64 {
    let [hx, hz, y0, y1, fcx, fcz] = fp;
    let [bx, by, bz] = basis;
    let nx = bx[0] * n[0] + bx[1] * n[1] + bx[2] * n[2];
    let ny = by[0] * n[0] + by[1] * n[1] + by[2] * n[2];
    let nz = bz[0] * n[0] + bz[1] * n[1] + bz[2] * n[2];
    let min_y = if ny >= 0.0 { ny * y0 } else { ny * y1 };
    -(nx * fcx - nx.abs() * hx + nz * fcz - nz.abs() * hz + min_y)
}

fn asin_via_atan2(v: f64) -> f64 {
    let c = v.clamp(-1.0, 1.0);
    atan2(c, (1.0 - c * c).max(0.0).sqrt())
}

/// Rest pose on a surface plane keeping current orientation (`snapSurfacePose.ts::surfaceRestPose`).
pub fn surface_rest_pose(
    fp: [f64; 6],
    rot: [f64; 3], // ex, ey, ez
    point: [f64; 3],
    normal: [f64; 3],
) -> [f64; 3] {
    let n = unit3(normal);
    let basis = basis_from_yxz(rot[0], rot[1], rot[2]);
    let support = footprint_support(fp, basis, n);
    [
        point[0] + n[0] * support,
        point[1] + n[1] * support,
        point[2] + n[2] * support,
    ]
}

/// Align chosen local axis onto surface normal and compute YXZ Euler + support position
/// (`snapSurfacePose.ts::surfaceAlignPose`). Returns `[px, py, pz, rx, ry, rz]`.
pub fn surface_align_pose(
    fp: [f64; 6],
    point: [f64; 3],
    normal: [f64; 3],
    align_axis: i32,
    extra_yaw: f64,
) -> [f64; 6] {
    let n = unit3(normal);
    let axis = align_axis.rem_euclid(6);
    let sign = if axis >= 3 { -1.0 } else { 1.0 };
    let d = [sign * n[0], sign * n[1], sign * n[2]];
    let h = if d[1].abs() > 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let hd = h[0] * d[0] + h[1] * d[1] + h[2] * d[2];
    let u = unit3([h[0] - hd * d[0], h[1] - hd * d[1], h[2] - hd * d[2]]);
    let (mut bx, mut by, mut bz) = match axis % 3 {
        0 => (d, u, cross3(d, u)),
        1 => (u, d, cross3(u, d)),
        _ => (cross3(u, d), u, d),
    };
    if extra_yaw != 0.0 {
        bx = rot_y3(bx, extra_yaw);
        by = rot_y3(by, extra_yaw);
        bz = rot_y3(bz, extra_yaw);
    }
    let zy = bz[1].clamp(-1.0, 1.0);
    let ex = asin_via_atan2(-zy);
    let (ey, ez) = if zy.abs() < 0.9999999 {
        (atan2(bz[0], bz[2]), atan2(bx[1], by[1]))
    } else {
        (atan2(-bx[2], bx[0]), 0.0)
    };
    let support = footprint_support(fp, [bx, by, bz], n);
    let near0 = |v: f64| if v.abs() < 1e-12 { 0.0 } else { v };
    [
        point[0] + n[0] * support,
        point[1] + n[1] * support,
        point[2] + n[2] * support,
        near0(ex),
        normalize_angle(ey),
        near0(ez),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surface_align_lays_box_flat_on_tilted_plane() {
        let n = unit3([0.0, 1.0, 0.25]);
        let res = surface_align_pose([0.5, 0.5, 0.0, 1.0, 0.0, 0.0], [1.0, 2.0, 3.0], n, 1, 0.0);
        // Base sits at y0=0, so support along normal is 0 and position == point.
        assert!((res[0] - 1.0).abs() < 1e-12);
        assert!((res[1] - 2.0).abs() < 1e-12);
        assert!((res[2] - 3.0).abs() < 1e-12);
        assert!(res[3].abs() > 0.2);
    }
}
