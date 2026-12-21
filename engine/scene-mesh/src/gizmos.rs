//! Transform gizmo layout/hit-testing, ring rotation drag, axis/plane translation drag,
//! and resize polyline nearest-point math (`src/render/scene/{transform,resize}.ts`).
use crate::camera::{add, dot, hypot3, ray_plane, scale, sub, unit};
use crate::ink::{CamParams, InkBuf, circle_hit_distance};

pub const HANDLE_NONE: u32 = 0;
pub const HANDLE_X: u32 = 1;
pub const HANDLE_Y: u32 = 2;
pub const HANDLE_Z: u32 = 3;
pub const HANDLE_YZ: u32 = 4;
pub const HANDLE_XZ: u32 = 5;
pub const HANDLE_XY: u32 = 6;
pub const HANDLE_VIEW: u32 = 7;
pub const HANDLE_ROT_X: u32 = 8;
pub const HANDLE_ROT_Y: u32 = 9;
pub const HANDLE_ROT_Z: u32 = 10;
pub const HANDLE_ROT_VIEW: u32 = 11;
pub const HANDLE_ROT_TRACKBALL: u32 = 12;

const RADIUS: f64 = 95.0;
const COLORS: [u32; 4] = [0xce8681, 0x8ab384, 0x7ca8ca, 0xbfc1c4];
const HOVER_COLORS: [u32; 4] = [0xccbcbb, 0xbcc5bc, 0xbbc2cc, 0xc9cacb];

#[inline]
pub fn rgba(color: u32, alpha: f64) -> u32 {
    let a = ((255.0 * alpha) + 0.5).floor() as u32;
    ((color >> 16) & 255) | (color & 0xff00) | ((color & 255) << 16) | (a << 24)
}

#[inline]
fn handle_color(i: usize, active: bool, opacity: f64) -> u32 {
    if active {
        rgba(HOVER_COLORS[i], 1.0)
    } else {
        rgba(COLORS[i], opacity)
    }
}

#[inline]
fn step(x: f64, increment: f64) -> f64 {
    if increment > 0.0 {
        (x / increment).round() * increment
    } else {
        x
    }
}

#[inline]
fn dist_2d_seg(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let dx = bx - ax;
    let dy = by - ay;
    let denom = dx * dx + dy * dy;
    let t = if denom != 0.0 {
        (((px - ax) * dx + (py - ay) * dy) / denom).clamp(0.0, 1.0)
    } else {
        0.0
    };
    (px - ax - dx * t).hypot(py - ay - dy * t)
}

#[inline]
fn cam_ray(cam: &CamParams, x: f64, y: f64) -> ([f64; 3], [f64; 3]) {
    let sc = 2.0 * cam.tan / cam.height;
    let dx = (x - cam.left - cam.width * 0.5) * sc;
    let dy = (cam.height * 0.5 - y + cam.top) * sc;
    let offset = add(scale(cam.right, dx), scale(cam.up, dy));
    if cam.ortho {
        (add(cam.eye, scale(offset, cam.distance)), cam.forward)
    } else {
        (cam.eye, unit(add(cam.forward, offset)))
    }
}

#[inline]
fn cam_metres(cam: &CamParams, px: f64, p: [f64; 3]) -> f64 {
    let dist = if cam.ortho {
        cam.distance
    } else {
        dot(sub(p, cam.eye), cam.forward)
    };
    px * 2.0 * cam.tan * dist.max(cam.near) / cam.height
}

pub fn line_parameter(origin: [f64; 3], axis: [f64; 3], ray_origin: [f64; 3], ray_dir: [f64; 3]) -> Option<f64> {
    let v = sub(ray_origin, origin);
    let d = dot(axis, ray_dir);
    let det = 1.0 - d * d;
    if det < 1e-7 {
        None
    } else {
        Some((dot(axis, v) - d * dot(ray_dir, v)) / det)
    }
}

/// Closest point on a 3D guard-wall polyline (`wall_s[i]`, `wall_p[3*i..3*i+3]`) to screen pixel `(x, y)`.
/// Returns `Some((px_dist, arc_s))`.
pub fn nearest_wall_point(
    cam: &CamParams,
    wall_s: &[f64],
    wall_p: &[f64],
    x: f64,
    y: f64,
) -> Option<(f64, f64)> {
    let n = wall_s.len();
    if n < 2 || wall_p.len() < n * 3 {
        return None;
    }
    let (ro, rd) = cam_ray(cam, x, y);
    let mut best: Option<(f64, f64)> = None;
    for i in 1..n {
        let a = [wall_p[3 * (i - 1)], wall_p[3 * (i - 1) + 1], wall_p[3 * (i - 1) + 2]];
        let b = [wall_p[3 * i], wall_p[3 * i + 1], wall_p[3 * i + 2]];
        let d = sub(b, a);
        let len = hypot3(d);
        let t = (line_parameter(a, unit(d), ro, rd).unwrap_or(0.0) / if len != 0.0 { len } else { 1.0 })
            .clamp(0.0, 1.0);
        let w = add(a, scale(d, t));
        if dot(sub(w, cam.eye), cam.forward) <= 0.0 {
            continue;
        }
        let (qx, qy) = cam.project(w);
        let px = (qx - x).hypot(qy - y);
        if best.is_none_or(|(bpx, _)| px < bpx) {
            best = Some((px, wall_s[i - 1] * (1.0 - t) + wall_s[i] * t));
        }
    }
    best
}

fn q_apply(axis: [f64; 3], rad: f64, v: [f64; 3]) -> [f64; 3] {
    let half = rad * 0.5;
    let s = half.sin();
    let (qx, qy, qz, qw) = (axis[0] * s, axis[1] * s, axis[2] * s, half.cos());
    let tx = 2.0 * (qy * v[2] - qz * v[1]);
    let ty = 2.0 * (qz * v[0] - qx * v[2]);
    let tz = 2.0 * (qx * v[1] - qy * v[0]);
    [
        v[0] + qw * tx + (qy * tz - qz * ty),
        v[1] + qw * ty + (qz * tx - qx * tz),
        v[2] + qw * tz + (qx * ty - qy * tx),
    ]
}

#[allow(clippy::too_many_arguments)]
pub fn draw_ring_wedge(
    ink: &mut InkBuf,
    cam: &CamParams,
    center: [f64; 3],
    axis: [f64; 3],
    start_dir: [f64; 3],
    sc: f64,
    displayed: f64,
    cursor: Option<[f64; 3]>,
) {
    let color = COLORS[1];
    let edge = rgba(color, 0.85);
    let (cx, cy) = cam.project(center);
    let sweep = displayed.clamp(-2.0 * std::f64::consts::PI, 2.0 * std::f64::consts::PI);
    ink.circle_lines(cam, center, axis, sc, false, 1.0, rgba(color, 0.65));
    let a = scale(start_dir, sc);
    let (sx, sy) = cam.project(add(center, a));
    let mut prev_x = sx;
    let mut prev_y = sy;
    let count = ((sweep.abs() * 20.0).ceil() as usize).min(128);
    let fill = rgba(color, 0.2);
    for i in 1..=count {
        let p = add(center, q_apply(axis, sweep * (i as f64) / (count as f64), a));
        let (px, py) = cam.project(p);
        ink.triangle(cx, cy, prev_x, prev_y, px, py, fill);
        prev_x = px;
        prev_y = py;
    }
    ink.line(cx, cy, sx, sy, 1.0, edge);
    ink.line(cx, cy, prev_x, prev_y, 1.0, edge);
    if let Some(cur) = cursor {
        let (kx, ky) = cam.project(cur);
        ink.line(cx, cy, kx, ky, 1.0, edge);
    }
}

/// Compute translation delta for move/pad/view drag. Returns `Some([dx, dy, dz])` or `None` if no plane hit.
#[allow(clippy::too_many_arguments)]
pub fn translate_delta(
    press_origin: [f64; 3],
    press_dir: [f64; 3],
    cur_origin: [f64; 3],
    cur_dir: [f64; 3],
    center: [f64; 3],
    frame: &[[f64; 3]; 3],
    sight: [f64; 3],
    forward: [f64; 3],
    ortho: bool,
    handle: u32,
    lock_mask: u32,
    snap_translate: f64,
) -> Option<[f64; 3]> {
    let index: Option<usize> = match handle {
        HANDLE_X => Some(0),
        HANDLE_Y => Some(1),
        HANDLE_Z => Some(2),
        _ => None,
    };
    let pad: Option<usize> = match handle {
        HANDLE_YZ => Some(0),
        HANDLE_XZ => Some(1),
        HANDLE_XY => Some(2),
        _ => None,
    };
    let normal = if let Some(i) = index {
        let axis = frame[i];
        unit(sub(sight, scale(axis, dot(axis, sight))))
    } else if let Some(p) = pad {
        frame[p]
    } else {
        forward
    };
    let from = ray_plane(press_origin, press_dir, center, normal, ortho)?;
    let to = ray_plane(cur_origin, cur_dir, center, normal, ortho)?;
    let v = sub(to, from);
    let mut sum = [0.0f64; 3];
    for j in 0..3 {
        if index.is_some_and(|i| i != j) || pad == Some(j) || (lock_mask & (1 << j)) != 0 {
            continue;
        }
        let a = frame[j];
        sum = add(sum, scale(a, step(dot(v, a), snap_translate)));
    }
    let max = 20.0 * hypot3(sub(center, press_origin));
    if hypot3(sum) > max {
        Some(scale(unit(sum), max))
    } else {
        Some(sum)
    }
}

/// Draw transform gizmo handles into `ink` (if `draw_ink`) and hit-test `pointer` (if `Some`).
/// `mode`: 0=all, 1=move, 2=rotate. Updates `quadrant` in-place when `!dragging`.
#[allow(clippy::too_many_arguments)]
pub fn transform_layout(
    cam: &CamParams,
    ink: Option<&mut InkBuf>,
    center: [f64; 3],
    frame: &[[f64; 3]; 3],
    mode: u32,
    lock_move_mask: u32,
    lock_rotate: bool,
    rotate_yaw_only: bool,
    trackball: bool,
    dragging: bool,
    quadrant: &mut [f64; 3],
    active: u32,
    pointer: Option<(f64, f64)>,
) -> u32 {
    if dot(sub(center, cam.eye), cam.forward) < cam.near {
        return HANDLE_NONE;
    }
    let (cx, cy) = cam.project(center);
    let r = cam_metres(cam, RADIUS, center).max(0.0001);
    let sight = cam.sight(center);
    let mut best = HANDLE_NONE;
    let mut score = f64::INFINITY;
    let mut offer = |h: u32, d: f64, priority: f64, limit: f64| {
        if d <= limit && priority + d < score {
            score = priority + d;
            best = h;
        }
    };
    let mut ink = ink;

    if mode != 1 && !lock_rotate {
        if mode == 2 && trackball && !rotate_yaw_only {
            if let Some((px, py)) = pointer {
                offer(HANDLE_ROT_TRACKBALL, (px - cx).hypot(py - cy), 60.0, RADIUS);
            }
            if active == HANDLE_ROT_TRACKBALL
                && let Some(buf) = ink.as_deref_mut()
            {
                buf.disc(cx, cy, RADIUS * 0.88, rgba(0xffffff, 0.06), 0, 0, 0.0);
            }
        }
        let ring_handles = [HANDLE_ROT_X, HANDLE_ROT_Y, HANDLE_ROT_Z, HANDLE_ROT_VIEW];
        for i in (0..4).rev() {
            if rotate_yaw_only && i != 1 {
                continue;
            }
            let handle = ring_handles[i];
            let axis = if i < 3 { frame[i] } else { sight };
            let rad = if i == 3 { r * 1.14 } else { r };
            let near_only = !rotate_yaw_only;
            if let Some(buf) = ink.as_deref_mut() {
                let col = handle_color(i, active == handle, if i == 3 { 0.96 } else { 0.99 });
                let w = RADIUS * if i == 3 { 0.036 } else { 0.04 };
                buf.circle_lines(cam, center, axis, rad, near_only, w, col);
            }
            if let Some((px, py)) = pointer {
                let d = circle_hit_distance(cam, center, axis, rad, near_only, px, py);
                offer(handle, d, if i == 3 { 40.0 } else { 25.0 }, 8.0);
            }
        }
    }

    if mode != 2 {
        if !dragging {
            for i in 0..3 {
                let d = dot(frame[i], sight);
                if d.abs() > 0.02 {
                    quadrant[i] = if d > 0.0 { -1.0 } else { 1.0 };
                }
            }
        }
        let ray = pointer.map(|(px, py)| cam_ray(cam, px, py));
        let axis_handles = [HANDLE_X, HANDLE_Y, HANDLE_Z];
        let pad_handles = [HANDLE_YZ, HANDLE_XZ, HANDLE_XY];
        for i in 0..3 {
            let axis = frame[i];
            let handle = axis_handles[i];
            let facing = dot(axis, sight).abs();
            if (lock_move_mask & (1 << i)) == 0 && facing < 0.985 {
                let (ax, ay) = cam.project(add(center, scale(axis, 0.1 * r)));
                let (bx, by) = cam.project(add(center, scale(axis, 1.24 * r)));
                if let Some(buf) = ink.as_deref_mut() {
                    let base_pt = add(center, scale(axis, 1.02 * r));
                    let (base_x, base_y) = cam.project(base_pt);
                    let sc = r / cam_metres(cam, 1.0, base_pt);
                    buf.arrow(
                        ax,
                        ay,
                        bx,
                        by,
                        base_x,
                        base_y,
                        RADIUS * 0.03,
                        sc * 0.06,
                        facing,
                        handle_color(i, active == handle, 1.0),
                    );
                }
                if let Some((px, py)) = pointer {
                    offer(handle, dist_2d_seg(px, py, ax, ay, bx, by), 0.0, 8.0);
                }
            }
            let u = (i + 1) % 3;
            let v = (i + 2) % 3;
            if (lock_move_mask & (1 << u)) != 0 || (lock_move_mask & (1 << v)) != 0 || facing < 0.25 {
                continue;
            }
            let a = frame[u];
            let b = frame[v];
            let pad = pad_handles[i];
            let sx = quadrant[u];
            let sy = quadrant[v];
            if let Some(buf) = ink.as_deref_mut() {
                let pt = |x: f64, y: f64| {
                    cam.project(add(
                        center,
                        add(scale(a, x * r * sx), scale(b, y * r * sy)),
                    ))
                };
                let (p0x, p0y) = pt(0.28, 0.28);
                let (p1x, p1y) = pt(0.56, 0.28);
                let (p2x, p2y) = pt(0.56, 0.56);
                let (p3x, p3y) = pt(0.28, 0.56);
                let col = handle_color(i, active == pad, 0.4);
                buf.quad(p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y, col, col);
            }
            if let Some((ro, rd)) = ray
                && let Some(hit) = ray_plane(ro, rd, center, axis, cam.ortho)
            {
                let dv = sub(hit, center);
                let d = (sx * dot(dv, a) / r - 0.42)
                    .abs()
                    .max((sy * dot(dv, b) / r - 0.42).abs());
                offer(pad, d, if d <= 0.14 { -1.0 } else { 10.0 }, 0.21);
            }
        }
    }
    best
}
