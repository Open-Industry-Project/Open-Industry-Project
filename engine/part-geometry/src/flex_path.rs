//! Flex conveyor Catmull-Rom path and equal-chord hinge fitting.

use crate::math::{atan2, hypot};
use std::f64::consts::PI;

const SAMPLES: usize = 24;

#[derive(Clone, Debug)]
pub struct FlexStations {
    pub stations: Vec<[f64; 2]>,
    pub headings: Vec<f64>,
    pub turns: Vec<f64>,
    pub pitch: f64,
    pub max_hinge: f64,
}

pub fn flex_polyline(points: &[[f64; 2]]) -> Vec<[f64; 2]> {
    let mut ctrl = Vec::with_capacity(points.len() + 2);
    ctrl.push([0.0, 0.0]);
    for &[x, z] in points {
        if x.is_finite() && z.is_finite() {
            ctrl.push([x, z]);
        }
    }
    if ctrl.len() < 2 {
        ctrl.push([1.0, 0.0]);
    }
    let h0 = hypot(ctrl[1][0], ctrl[1][1]);
    let d0 = if h0 != 0.0 { h0 } else { 1.0 };
    let last = *ctrl.last().unwrap();
    let prev = ctrl[ctrl.len() - 2];

    let mut ext = Vec::with_capacity(ctrl.len() + 2);
    ext.push([ctrl[1][0] - 2.0 * d0, ctrl[1][1]]);
    ext.extend_from_slice(&ctrl);
    ext.push([2.0 * last[0] - prev[0], 2.0 * last[1] - prev[1]]);

    let mut out = Vec::with_capacity((ext.len() - 3) * SAMPLES + 1);
    out.push([0.0, 0.0]);
    for i in 1..(ext.len() - 2) {
        let p0 = ext[i - 1];
        let p1 = ext[i];
        let p2 = ext[i + 1];
        let p3 = ext[i + 2];
        for k in 1..=SAMPLES {
            let t = k as f64 / SAMPLES as f64;
            let t2 = t * t;
            let t3 = t2 * t;
            let catmull = |a: f64, b: f64, cc: f64, d: f64| {
                0.5 * (2.0 * b
                    + (-a + cc) * t
                    + (2.0 * a - 5.0 * b + 4.0 * cc - d) * t2
                    + (-a + 3.0 * b - 3.0 * cc + d) * t3)
            };
            out.push([
                catmull(p0[0], p1[0], p2[0], p3[0]),
                catmull(p0[1], p1[1], p2[1], p3[1]),
            ]);
        }
    }
    out
}

fn step_chord(poly: &[[f64; 2]], from: [f64; 2], seg: usize, d: f64) -> Option<([f64; 2], usize)> {
    for i in seg..(poly.len() - 1) {
        let a = poly[i];
        let b = poly[i + 1];
        if hypot(b[0] - from[0], b[1] - from[1]) < d {
            continue;
        }
        let dx = b[0] - a[0];
        let dz = b[1] - a[1];
        let fx = a[0] - from[0];
        let fz = a[1] - from[1];
        let a_coef = dx * dx + dz * dz;
        let b_coef = 2.0 * (fx * dx + fz * dz);
        let c_coef = fx * fx + fz * fz - d * d;
        let disc = (b_coef * b_coef - 4.0 * a_coef * c_coef).max(0.0);
        let t = if a_coef > 0.0 {
            ((-b_coef + disc.sqrt()) / (2.0 * a_coef)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        return Some(([a[0] + t * dx, a[1] + t * dz], i));
    }
    None
}

pub fn flex_stations(points: &[[f64; 2]], n: usize) -> FlexStations {
    let poly = flex_polyline(points);
    let end = *poly.last().unwrap();
    let mut arc = 0.0;
    for i in 1..poly.len() {
        arc += hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
    }
    let nf = n as f64;
    let mut lo = hypot(end[0], end[1]) / nf;
    let mut hi = arc / nf;
    let mut best: Vec<[f64; 2]> = Vec::new();
    for _ in 0..48 {
        let d = (lo + hi) / 2.0;
        let mut st = Vec::with_capacity(n + 1);
        st.push([0.0, 0.0]);
        let mut seg = 0;
        let mut ok = true;
        for _ in 0..n {
            if let Some((at, next_seg)) = step_chord(&poly, *st.last().unwrap(), seg, d) {
                st.push(at);
                seg = next_seg;
            } else {
                ok = false;
                break;
            }
        }
        if !ok {
            hi = d;
            continue;
        }
        let last = *st.last().unwrap();
        best = st;
        if hypot(end[0] - last[0], end[1] - last[1]) > 1e-9 && seg < poly.len() - 1 {
            lo = d;
        } else {
            hi = d;
        }
    }
    if best.len() != n + 1 {
        best = (0..=n)
            .map(|k| [(end[0] * k as f64) / nf, (end[1] * k as f64) / nf])
            .collect();
    }
    let mut headings = Vec::with_capacity(n);
    for k in 0..n {
        headings.push(atan2(-(best[k + 1][1] - best[k][1]), best[k + 1][0] - best[k][0]));
    }
    let pitch = hypot(best[1][0] - best[0][0], best[1][1] - best[0][1]);
    let mut turns = Vec::with_capacity(n);
    let mut max_hinge = 0.0_f64;
    for k in 0..n {
        let mut d = headings[k] - if k == 0 { 0.0 } else { headings[k - 1] };
        while d > PI {
            d -= 2.0 * PI;
        }
        while d < -PI {
            d += 2.0 * PI;
        }
        if d.abs() > max_hinge {
            max_hinge = d.abs();
        }
        turns.push(d);
    }
    FlexStations {
        stations: best,
        headings,
        turns,
        pitch,
        max_hinge,
    }
}
