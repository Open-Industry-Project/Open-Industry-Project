//! Swept conveying deck geometry: constant-curvature, constant-pitch rows.
//!
//! Plan heading `h` runs from local +X toward -Z: travel is `(cos h, -sin h)` and
//! a positive radius turns from +X toward -Z.

use crate::math::{atan2, cos, hypot, js_sign, sin};
use std::f64::consts::PI;

pub const SWEEP_MAX_ROWS: usize = 64;
pub const SWEEP_MAX_TURNS: f64 = 32.0;
const STRAIGHT_R: f64 = 1000.0;
const TWO_PI: f64 = PI * 2.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SweepRow {
    pub length: f64,
    pub radius: f64,
    pub rise: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SweepPose {
    pub x: f64,
    pub z: f64,
    pub y: f64,
    pub heading: f64,
    pub radius: f64,
    pub grade: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SweepRowFrame {
    pub row: SweepRow,
    pub s0: f64,
    pub start: SweepPose,
    pub end: SweepPose,
    pub cx: f64,
    pub cz: f64,
    pub turn: f64,
    pub rise_per_rad: f64,
    pub grade: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SweepCandidate {
    pub row: usize,
    pub s: f64,
    pub pose: SweepPose,
    pub lateral: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SweepStation {
    pub s: f64,
    pub row: usize,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SweepRowDrive {
    pub omega: f64,
    pub rise_per_rad: f64,
    pub vx: f64,
    pub vy: f64,
    pub vz: f64,
}

#[inline]
pub fn is_straight(radius: f64) -> bool {
    !radius.is_finite() || radius.abs() < 1e-9 || radius.abs() >= STRAIGHT_R
}

pub fn sweep_frames(rows: &[SweepRow]) -> Vec<SweepRowFrame> {
    let mut out = Vec::with_capacity(rows.len());
    let mut x = 0.0;
    let mut z = 0.0;
    let mut y = 0.0;
    let mut h = 0.0;
    let mut s0 = 0.0;
    for &row in rows {
        let length = row.length.max(1e-6);
        let straight = is_straight(row.radius);
        let r = if straight { 0.0 } else { row.radius };
        let grade = row.rise / length;
        let turn = if straight { 0.0 } else { length / r };
        let rise_per_rad = if straight || turn == 0.0 {
            0.0
        } else {
            row.rise / turn
        };
        let start = SweepPose {
            x,
            z,
            y,
            heading: h,
            radius: r,
            grade,
        };
        let cx = if straight { f64::NAN } else { x - r * sin(h) };
        let cz = if straight { f64::NAN } else { z - r * cos(h) };
        if straight {
            x += cos(h) * length;
            z += -sin(h) * length;
        } else {
            h += turn;
            x = cx + r * sin(h);
            z = cz + r * cos(h);
        }
        y += row.rise;
        let end = SweepPose {
            x,
            z,
            y,
            heading: h,
            radius: r,
            grade,
        };
        out.push(SweepRowFrame {
            row,
            s0,
            start,
            end,
            cx,
            cz,
            turn,
            rise_per_rad,
            grade,
        });
        s0 += length;
    }
    out
}

pub fn sweep_length(frames: &[SweepRowFrame]) -> f64 {
    match frames.last() {
        Some(last) => last.s0 + last.row.length.max(1e-6),
        None => 0.0,
    }
}

pub fn sweep_pose_at(frames: &[SweepRowFrame], s: f64) -> Option<SweepPose> {
    if frames.is_empty() {
        return None;
    }
    let total = sweep_length(frames);
    let sc = s.max(0.0).min(total);
    let mut i = frames.len() - 1;
    for (k, f) in frames.iter().enumerate() {
        if sc <= f.s0 + f.row.length.max(1e-6) + 1e-9 {
            i = k;
            break;
        }
    }
    let f = frames[i];
    let t = (sc - f.s0).max(0.0).min(f.row.length.max(1e-6));
    let y = f.start.y + f.grade * t;
    if is_straight(f.row.radius) {
        let h = f.start.heading;
        return Some(SweepPose {
            x: f.start.x + cos(h) * t,
            z: f.start.z - sin(h) * t,
            y,
            heading: h,
            radius: 0.0,
            grade: f.grade,
        });
    }
    let r = f.row.radius;
    let h = f.start.heading + t / r;
    Some(SweepPose {
        x: f.cx + r * sin(h),
        z: f.cz + r * cos(h),
        y,
        heading: h,
        radius: r,
        grade: f.grade,
    })
}

pub fn sweep_candidates_at(
    frames: &[SweepRowFrame],
    width: f64,
    lx: f64,
    lz: f64,
) -> Vec<SweepCandidate> {
    let hw = width / 2.0;
    let mut out: Vec<SweepCandidate> = Vec::new();
    for (i, &f) in frames.iter().enumerate() {
        let length = f.row.length.max(1e-6);
        if is_straight(f.row.radius) {
            let x0 = f.start.x.min(f.end.x) - hw;
            let x1 = f.start.x.max(f.end.x) + hw;
            let z0 = f.start.z.min(f.end.z) - hw;
            let z1 = f.start.z.max(f.end.z) + hw;
            if lx < x0 || lx > x1 || lz < z0 || lz > z1 {
                continue;
            }
            let h = f.start.heading;
            let ux = cos(h);
            let uz = -sin(h);
            let t = (lx - f.start.x) * ux + (lz - f.start.z) * uz;
            if t < -1e-9 || t > length + 1e-9 {
                continue;
            }
            let lateral = (lx - f.start.x) * -sin(h) + (lz - f.start.z) * -cos(h);
            if lateral.abs() > hw + 1e-9 {
                continue;
            }
            if let Some(pose) = sweep_pose_at(frames, f.s0 + t) {
                out.push(SweepCandidate {
                    row: i,
                    s: f.s0 + t,
                    pose,
                    lateral,
                });
            }
            continue;
        }
        let r = f.row.radius;
        let ar = r.abs();
        let d = hypot(lx - f.cx, lz - f.cz);
        if d < ar - hw - 1e-9 || d > ar + hw + 1e-9 {
            continue;
        }
        let sgn = js_sign(r);
        let hp = atan2(sgn * (lx - f.cx), sgn * (lz - f.cz));
        let lateral = r - sgn * d;
        // The turn is already a signed angle. Apply the radius only when
        // converting each candidate heading back to distance along the row.
        let k_lo = ((0.0_f64.min(f.turn) - (hp - f.start.heading)) / TWO_PI).floor() as i64 - 1;
        let k_hi = ((0.0_f64.max(f.turn) - (hp - f.start.heading)) / TWO_PI).ceil() as i64 + 1;
        for k in k_lo..=k_hi {
            let t = r * (hp + k as f64 * TWO_PI - f.start.heading);
            if t < -1e-9 || t > length + 1e-9 {
                continue;
            }
            let s = f.s0 + t.max(0.0).min(length);
            if let Some(pose) = sweep_pose_at(frames, s) {
                out.push(SweepCandidate {
                    row: i,
                    s,
                    pose,
                    lateral,
                });
            }
        }
    }
    for i in 1..out.len() {
        let key = out[i];
        let mut j = i;
        while j > 0 && out[j - 1].s > key.s {
            out[j] = out[j - 1];
            j -= 1;
        }
        out[j] = key;
    }
    out
}

pub fn sweep_flow(pose: SweepPose) -> [f64; 3] {
    let k = 1.0 / hypot(1.0, pose.grade);
    [cos(pose.heading) * k, pose.grade * k, -sin(pose.heading) * k]
}

pub fn sweep_normal(pose: SweepPose) -> [f64; 3] {
    let k = 1.0 / hypot(1.0, pose.grade);
    [
        -pose.grade * cos(pose.heading) * k,
        k,
        pose.grade * sin(pose.heading) * k,
    ]
}

pub fn sweep_stations(frames: &[SweepRowFrame], seg_rad: f64) -> Vec<SweepStation> {
    if frames.is_empty() {
        return Vec::new();
    }
    let mut out = vec![SweepStation { s: 0.0, row: 0 }];
    let step = seg_rad.max(1e-3);
    for (i, &f) in frames.iter().enumerate() {
        let length = f.row.length.max(1e-6);
        let steps = if f.turn == 0.0 {
            1
        } else {
            ((f.turn.abs() / step).ceil() as usize).max(1)
        };
        for k in 1..=steps {
            out.push(SweepStation {
                s: f.s0 + (length * k as f64) / steps as f64,
                row: i,
            });
        }
    }
    out
}

pub fn sweep_row_drive(f: SweepRowFrame, speed: f64) -> SweepRowDrive {
    let along = 1.0 / hypot(1.0, f.grade);
    if is_straight(f.row.radius) {
        let h = f.start.heading;
        return SweepRowDrive {
            omega: 0.0,
            rise_per_rad: 0.0,
            vx: cos(h) * speed * along,
            vy: f.grade * speed * along,
            vz: -sin(h) * speed * along,
        };
    }
    SweepRowDrive {
        omega: (speed * along) / f.row.radius,
        rise_per_rad: f.rise_per_rad,
        vx: 0.0,
        vy: 0.0,
        vz: 0.0,
    }
}
