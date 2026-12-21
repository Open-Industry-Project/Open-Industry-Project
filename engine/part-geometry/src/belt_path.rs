//! Multi-segment belt conveyor paths, fillet corners, collision descriptors and guard chords.
//!
//! The path lives in the part's local X-Y plane: +X is segment 0's tangent, +Z is
//! cross-belt (constant), and tilt rotates around +Z. Tail-origin: segment 0 starts
//! at local (0, 0).

use crate::math::{atan2, cos, hypot, js_sign, sin, tan};
use std::f64::consts::PI;

pub const BELT_BEND_SUBDIVISIONS: usize = 4;
pub const BELT_MAX_TILT_DEG: f64 = 89.0;
const DEG: f64 = PI / 180.0;
const CHORD_ANGLE_TOL: f64 = 1e-3;
const CHORD_JOIN_TOL: f64 = 1e-4;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BeltSegment {
    pub length: f64,
    pub tilt_deg: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BeltRun {
    pub x: f64,
    pub y: f64,
    pub angle: f64,
    pub eff_length: f64,
    pub s_start: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BeltJoint {
    pub cx: f64,
    pub cy: f64,
    pub tpx: f64,
    pub tpy: f64,
    pub turning: f64,
    pub radius: f64,
    pub inset: f64,
    pub arc_length: f64,
    pub s_start: f64,
    pub angle_in: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BeltBounds {
    pub min_x: f64,
    pub max_x: f64,
    pub min_y: f64,
    pub max_y: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BeltPath {
    pub height: f64,
    pub runs: Vec<BeltRun>,
    pub joints: Vec<BeltJoint>,
    pub top_length: f64,
    pub loop_length: f64,
    pub bounds: BeltBounds,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BeltPose {
    pub x: f64,
    pub y: f64,
    pub angle: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum BeltCollider {
    Box {
        cx: f64,
        cy: f64,
        angle: f64,
        length: f64,
        height: f64,
        tan_x: f64,
        tan_y: f64,
    },
    Hull {
        points: [[f64; 2]; 4],
        tan_x: f64,
        tan_y: f64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BeltGuardChord {
    pub mid_x: f64,
    pub mid_y: f64,
    pub len: f64,
    pub angle: f64,
}

/// Tangent arc rounding one polyline corner: `(inset, radius)`.
/// The inset is capped at half of each adjacent edge so adjacent arcs never overlap.
pub fn fillet_corner(radius: f64, turn: f64, in_len: f64, out_len: f64) -> (f64, f64) {
    let tan_half = tan(turn / 2.0);
    let want = radius * tan_half;
    let inset = want.min(in_len * 0.5).min(out_len * 0.5);
    let out_r = if inset < want { inset / tan_half } else { radius };
    (inset, out_r)
}

#[inline]
fn clamp_tilt(deg: f64) -> f64 {
    deg.clamp(-BELT_MAX_TILT_DEG, BELT_MAX_TILT_DEG)
}

/// Each segment's tangent angle and the signed turn into it (rad).
pub fn belt_segment_angles(segments: &[BeltSegment]) -> (Vec<f64>, Vec<f64>) {
    let max = BELT_MAX_TILT_DEG * DEG;
    let mut angles = Vec::with_capacity(segments.len());
    let mut turns = Vec::with_capacity(segments.len());
    let mut tilt = 0.0;
    for seg in segments {
        let mut turn = clamp_tilt(seg.tilt_deg) * DEG;
        let next = tilt + turn;
        if next > max {
            turn = max - tilt;
        } else if next < -max {
            turn = -max - tilt;
        }
        tilt = if next > max {
            max
        } else if next < -max {
            -max
        } else {
            next
        };
        angles.push(tilt);
        turns.push(turn);
    }
    (angles, turns)
}

/// Un-inset segment frames `(corners, tangents)` with tail at `(0, 0)`.
pub fn belt_segment_frames(segments: &[BeltSegment]) -> (Vec<[f64; 2]>, Vec<[f64; 2]>) {
    let mut corners = Vec::with_capacity(segments.len() + 1);
    let mut tangents = Vec::with_capacity(segments.len());
    corners.push([0.0, 0.0]);
    let (angles, _) = belt_segment_angles(segments);
    let mut x = 0.0;
    let mut y = 0.0;
    for (seg, &tilt) in segments.iter().zip(&angles) {
        let c = cos(tilt);
        let s = sin(tilt);
        tangents.push([c, s]);
        x += c * seg.length;
        y += s * seg.length;
        corners.push([x, y]);
    }
    (corners, tangents)
}

/// Horizontal (local X) span of the belt run.
pub fn belt_horizontal_extent(segments: &[BeltSegment]) -> f64 {
    let (corners, _) = belt_segment_frames(segments);
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for p in corners {
        if p[0] < lo {
            lo = p[0];
        }
        if p[0] > hi {
            hi = p[0];
        }
    }
    (hi - lo).max(0.0)
}

/// Build the tail-origin belt path for a sequence of segments and belt height.
pub fn build_belt_path(segments: &[BeltSegment], height: f64) -> BeltPath {
    let r = height.max(0.0);
    let n = segments.len();
    let mut runs = Vec::with_capacity(n);
    let mut joints = Vec::with_capacity(n.saturating_sub(1));
    let (angles, turns) = belt_segment_angles(segments);

    let mut insets = vec![0.0; n];
    let mut radii = vec![r; n];
    for i in 1..n {
        let turn = turns[i].abs();
        if turn <= 1e-9 || r <= 0.0 {
            continue;
        }
        let (inset, rad) = fillet_corner(r, turn, segments[i - 1].length, segments[i].length);
        insets[i] = inset;
        radii[i] = rad;
    }

    let mut corner_x = 0.0;
    let mut corner_y = 0.0;
    let mut s = 0.0;

    for i in 0..n {
        let seg = segments[i];
        let angle = angles[i];
        let inset_start = insets[i];
        let inset_end = if i + 1 < n { insets[i + 1] } else { 0.0 };
        let ca = cos(angle);
        let sa = sin(angle);

        let eff_length = seg.length - inset_start - inset_end;
        runs.push(BeltRun {
            x: corner_x + ca * inset_start,
            y: corner_y + sa * inset_start,
            angle,
            eff_length,
            s_start: s,
        });
        s += eff_length.max(0.0);

        if i + 1 >= n {
            break;
        }

        let turn = turns[i + 1];
        let corner_out_x = corner_x + ca * seg.length;
        let corner_out_y = corner_y + sa * seg.length;
        if turn.abs() > 1e-9 && r > 0.0 {
            let inset = insets[i + 1];
            let radius = radii[i + 1];
            let tpx = corner_out_x - ca * inset;
            let tpy = corner_out_y - sa * inset;
            let left_x = -sa;
            let left_y = ca;
            let sign = js_sign(turn);
            let arc_length = radius * turn.abs();
            joints.push(BeltJoint {
                cx: tpx + left_x * sign * radius,
                cy: tpy + left_y * sign * radius,
                tpx,
                tpy,
                turning: turn,
                radius,
                inset,
                arc_length,
                s_start: s,
                angle_in: angle,
            });
            s += arc_length;
        } else {
            joints.push(BeltJoint {
                cx: corner_out_x,
                cy: corner_out_y,
                tpx: corner_out_x,
                tpy: corner_out_y,
                turning: 0.0,
                radius: r,
                inset: 0.0,
                arc_length: 0.0,
                s_start: s,
                angle_in: angle,
            });
        }

        corner_x = corner_out_x;
        corner_y = corner_out_y;
    }

    let (corners, _) = belt_segment_frames(segments);
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for p in corners {
        if p[0] < min_x {
            min_x = p[0];
        }
        if p[0] > max_x {
            max_x = p[0];
        }
        if p[1] < min_y {
            min_y = p[1];
        }
        if p[1] > max_y {
            max_y = p[1];
        }
    }

    let pulley_arc = PI * (r / 2.0);
    BeltPath {
        height: r,
        runs,
        joints,
        top_length: s,
        loop_length: 2.0 * s + 2.0 * pulley_arc,
        bounds: BeltBounds {
            min_x,
            max_x,
            min_y,
            max_y,
        },
    }
}

/// Sample the top surface at arc-length `s_in` (clamped to `[0, top_length]`).
pub fn sample_belt_path(path: &BeltPath, s_in: f64) -> BeltPose {
    if path.runs.is_empty() {
        return BeltPose {
            x: 0.0,
            y: 0.0,
            angle: 0.0,
        };
    }
    let s = s_in.max(0.0).min(path.top_length);
    for i in 0..path.runs.len() {
        let run = path.runs[i];
        let run_len = run.eff_length.max(0.0);
        let run_end = run.s_start + run_len;
        if s <= run_end + 1e-9 {
            let along = s - run.s_start;
            return BeltPose {
                x: run.x + cos(run.angle) * along,
                y: run.y + sin(run.angle) * along,
                angle: run.angle,
            };
        }
        if let Some(&jt) = path.joints.get(i) {
            let arc_end = jt.s_start + jt.arc_length;
            if s <= arc_end + 1e-9 {
                let sign = js_sign(jt.turning);
                let theta = ((s - jt.s_start) / jt.radius.max(1e-9)) * sign;
                let c = cos(theta);
                let sn = sin(theta);
                let dx = jt.tpx - jt.cx;
                let dy = jt.tpy - jt.cy;
                return BeltPose {
                    x: jt.cx + dx * c - dy * sn,
                    y: jt.cy + dx * sn + dy * c,
                    angle: jt.angle_in + theta,
                };
            }
        }
    }
    let last = *path.runs.last().unwrap();
    let along = last.eff_length.max(0.0);
    BeltPose {
        x: last.x + cos(last.angle) * along,
        y: last.y + sin(last.angle) * along,
        angle: last.angle,
    }
}

pub fn sample_belt_path_ext(path: &BeltPath, s: f64) -> BeltPose {
    if s < 0.0 {
        let sp = sample_belt_path(path, 0.0);
        return BeltPose {
            x: sp.x + cos(sp.angle) * s,
            y: sp.y + sin(sp.angle) * s,
            angle: sp.angle,
        };
    }
    if s > path.top_length {
        let ep = sample_belt_path(path, path.top_length);
        let d = s - path.top_length;
        return BeltPose {
            x: ep.x + cos(ep.angle) * d,
            y: ep.y + sin(ep.angle) * d,
            angle: ep.angle,
        };
    }
    sample_belt_path(path, s)
}

/// Map a part-local X to top-surface arc-length s (clamped to `[0, top_length]`).
pub fn belt_x_to_s(path: &BeltPath, x_local: f64) -> f64 {
    let start = sample_belt_path(path, 0.0);
    let end = sample_belt_path(path, path.top_length);
    if x_local <= start.x {
        return 0.0;
    }
    if x_local >= end.x {
        return path.top_length;
    }
    for i in 0..path.runs.len() {
        let run = path.runs[i];
        let len = run.eff_length.max(0.0);
        let x0 = run.x;
        let x1 = run.x + cos(run.angle) * len;
        let lo = x0.min(x1);
        let hi = x0.max(x1);
        if x_local >= lo - 1e-9 && x_local <= hi + 1e-9 {
            let span = x1 - x0;
            let t = if span.abs() < 1e-9 {
                0.0
            } else {
                (x_local - x0) / span
            };
            return run.s_start + len * t.clamp(0.0, 1.0);
        }
        if let Some(&jt) = path.joints.get(i) {
            let a = sample_belt_path(path, jt.s_start);
            let b = sample_belt_path(path, jt.s_start + jt.arc_length);
            let lo = a.x.min(b.x);
            let hi = a.x.max(b.x);
            if x_local >= lo - 1e-9 && x_local <= hi + 1e-9 {
                let span = b.x - a.x;
                let t = if span.abs() < 1e-9 {
                    0.0
                } else {
                    (x_local - a.x) / span
                };
                return jt.s_start + jt.arc_length * t.clamp(0.0, 1.0);
            }
        }
    }
    path.top_length
}

pub fn belt_x_to_s_ext(path: &BeltPath, x_local: f64) -> f64 {
    let start = sample_belt_path(path, 0.0);
    let end = sample_belt_path(path, path.top_length);
    if x_local < start.x {
        let c = cos(start.angle);
        return if c.abs() > 1e-6 {
            (x_local - start.x) / c
        } else {
            0.0
        };
    }
    if x_local > end.x {
        let c = cos(end.angle);
        return path.top_length
            + if c.abs() > 1e-6 {
                (x_local - end.x) / c
            } else {
                0.0
            };
    }
    belt_x_to_s(path, x_local)
}

/// Collision layout: one box per straight run and `BELT_BEND_SUBDIVISIONS` convex prisms per bend.
pub fn belt_colliders(path: &BeltPath, min_length: f64) -> Vec<BeltCollider> {
    let mut out = Vec::new();
    if path.runs.is_empty() || path.height <= 0.0 {
        return out;
    }
    let height = path.height;
    let pulley = height * 0.5;
    let last = path.runs.len() - 1;
    for (i, &run) in path.runs.iter().enumerate() {
        let run_len = run.eff_length;
        if run_len <= min_length {
            continue;
        }
        let ext_back = if i == 0 { pulley } else { 0.0 };
        let ext_front = if i == last { pulley } else { 0.0 };
        let box_len = run_len + ext_back + ext_front;
        let ca = cos(run.angle);
        let sa = sin(run.angle);
        let along_mid = box_len * 0.5 - ext_back;
        let nx = -sa;
        let ny = ca;
        out.push(BeltCollider::Box {
            cx: run.x + ca * along_mid + nx * (-height * 0.5),
            cy: run.y + sa * along_mid + ny * (-height * 0.5),
            angle: run.angle,
            length: box_len,
            height,
            tan_x: ca,
            tan_y: sa,
        });
    }
    for &jt in &path.joints {
        if jt.radius <= 0.0 || jt.turning.abs() <= 1e-4 {
            continue;
        }
        let sign = js_sign(jt.turning);
        let dx0 = jt.tpx - jt.cx;
        let dy0 = jt.tpy - jt.cy;
        let depth = if sign < 0.0 {
            height.min(jt.radius)
        } else {
            height
        };
        let inv_r = 1.0 / jt.radius.max(1e-9);
        let arc_point = |ang: f64| -> (f64, f64, f64, f64) {
            let c = cos(ang);
            let sn = sin(ang);
            let px = jt.cx + dx0 * c - dy0 * sn;
            let py = jt.cy + dx0 * sn + dy0 * c;
            let nx = sign * (jt.cx - px) * inv_r;
            let ny = sign * (jt.cy - py) * inv_r;
            (px, py, nx, ny)
        };
        for k in 0..BELT_BEND_SUBDIVISIONS {
            let ang_back = (k as f64 / BELT_BEND_SUBDIVISIONS as f64) * jt.turning;
            let ang_front = ((k + 1) as f64 / BELT_BEND_SUBDIVISIONS as f64) * jt.turning;
            let ang_mid = (ang_back + ang_front) * 0.5;
            let (bx, by, bnx, bny) = arc_point(ang_back);
            let (fx, fy, fnx, fny) = arc_point(ang_front);
            let points = [
                [bx, by],
                [bx - bnx * depth, by - bny * depth],
                [fx, fy],
                [fx - fnx * depth, fy - fny * depth],
            ];
            out.push(BeltCollider::Hull {
                points,
                tan_x: cos(jt.angle_in + ang_mid),
                tan_y: sin(jt.angle_in + ang_mid),
            });
        }
    }
    out
}

fn kept_spans(s0: f64, s1: f64, openings: &[[f64; 2]]) -> Vec<[f64; 2]> {
    if s1 - s0 <= 1e-4 {
        return Vec::new();
    }
    let mut clamped: Vec<[f64; 2]> = Vec::new();
    for &[a, b] in openings {
        let lo = a.max(s0);
        let hi = b.min(s1);
        if hi - lo > 1e-4 {
            clamped.push([lo, hi]);
        }
    }
    if clamped.is_empty() {
        return vec![[s0, s1]];
    }
    for i in 1..clamped.len() {
        let key = clamped[i];
        let mut j = i;
        while j > 0 && clamped[j - 1][0] > key[0] {
            clamped[j] = clamped[j - 1];
            j -= 1;
        }
        clamped[j] = key;
    }
    let mut merged: Vec<[f64; 2]> = vec![clamped[0]];
    for &r in clamped.iter().skip(1) {
        let last = merged.last_mut().unwrap();
        if r[0] <= last[1] {
            last[1] = last[1].max(r[1]);
        } else {
            merged.push(r);
        }
    }
    let mut out = Vec::new();
    let mut cursor = s0;
    for [lo, hi] in merged {
        if lo - cursor > 1e-4 {
            out.push([cursor, lo]);
        }
        cursor = hi;
    }
    if s1 - cursor > 1e-4 {
        out.push([cursor, s1]);
    }
    out
}

/// Side-guard / frame wall chords following the path surface, split around openings.
pub fn belt_guard_chords(
    path: &BeltPath,
    openings_x: &[[f64; 2]],
    openings_s_extra: &[[f64; 2]],
    extend_ends: bool,
    bend_subdiv: usize,
) -> Vec<BeltGuardChord> {
    let bend_subdiv = bend_subdiv.max(1);
    let pulley = path.height / 2.0;
    let mut openings_s = Vec::with_capacity(openings_x.len() + openings_s_extra.len());
    for &[a, b] in openings_x {
        let sa = belt_x_to_s_ext(path, a);
        let sb = belt_x_to_s_ext(path, b);
        openings_s.push(if sa <= sb { [sa, sb] } else { [sb, sa] });
    }
    openings_s.extend_from_slice(openings_s_extra);

    let mut elements: Vec<[f64; 2]> = Vec::new();
    if extend_ends && pulley > 1e-6 {
        elements.push([-pulley, 0.0]);
    }
    for i in 0..path.runs.len() {
        let run = path.runs[i];
        elements.push([run.s_start, run.s_start + run.eff_length.max(0.0)]);
        if let Some(&jt) = path.joints.get(i) {
            let a = jt.s_start;
            let b = jt.s_start + jt.arc_length;
            for k in 0..bend_subdiv {
                elements.push([
                    a + ((b - a) * k as f64) / bend_subdiv as f64,
                    a + ((b - a) * (k + 1) as f64) / bend_subdiv as f64,
                ]);
            }
        }
    }
    if extend_ends && pulley > 1e-6 {
        elements.push([path.top_length, path.top_length + pulley]);
    }

    let mut out = Vec::new();
    for [e0, e1] in elements {
        for [sa, sb] in kept_spans(e0, e1, &openings_s) {
            let pa = sample_belt_path_ext(path, sa);
            let pb = sample_belt_path_ext(path, sb);
            let dx = pb.x - pa.x;
            let dy = pb.y - pa.y;
            let len = hypot(dx, dy);
            if len <= 1e-4 {
                continue;
            }
            out.push(BeltGuardChord {
                mid_x: (pa.x + pb.x) / 2.0,
                mid_y: (pa.y + pb.y) / 2.0,
                len,
                angle: atan2(dy, dx),
            });
        }
    }
    out
}

/// Collapse consecutive collinear, touching guard chords into one longer chord.
pub fn merge_collinear_chords(chords: &[BeltGuardChord]) -> Vec<BeltGuardChord> {
    if chords.len() < 2 {
        return chords.to_vec();
    }
    let endpoints = |c: BeltGuardChord| -> (f64, f64, f64, f64) {
        let hx = (cos(c.angle) * c.len) / 2.0;
        let hy = (sin(c.angle) * c.len) / 2.0;
        (c.mid_x - hx, c.mid_y - hy, c.mid_x + hx, c.mid_y + hy)
    };
    let mut out = vec![chords[0]];
    for &c in chords.iter().skip(1) {
        let last = *out.last().unwrap();
        let da = atan2(sin(c.angle - last.angle), cos(c.angle - last.angle)).abs();
        let (lax, lay, lbx, lby) = endpoints(last);
        let (cax, cay, cbx, cby) = endpoints(c);
        if da <= CHORD_ANGLE_TOL && hypot(cax - lbx, cay - lby) <= CHORD_JOIN_TOL {
            *out.last_mut().unwrap() = BeltGuardChord {
                mid_x: (lax + cbx) / 2.0,
                mid_y: (lay + cby) / 2.0,
                len: last.len + c.len,
                angle: last.angle,
            };
        } else {
            out.push(c);
        }
    }
    out
}
