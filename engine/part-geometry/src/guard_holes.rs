//! Sensor-beam holes through straight and curved conveyor side guards (`guardHoles.ts`).
use crate::belt_path::{BeltPath, belt_x_to_s_ext, sample_belt_path_ext};
use crate::math::{atan2, cos, hypot, sin};

const GUARD_LIP_T: f64 = 0.005;
const HOLE_EDGE_CLEAR: f64 = 0.005;

#[derive(Clone, Copy)]
pub struct BeamSegment {
    pub a: [f64; 3],
    pub b: [f64; 3],
    pub lens: f64,
}

fn behind_and_leaving(t: f64, lens: f64, inward: bool) -> bool {
    t < lens && !inward
}

fn hole_y(rel: f64, guard_height: f64, hole_radius: f64) -> f64 {
    let y_min = hole_radius + HOLE_EDGE_CLEAR;
    let y_max = guard_height - GUARD_LIP_T - hole_radius - HOLE_EDGE_CLEAR;
    rel.min(y_max).max(y_min)
}

fn crosses_sheet(rel: f64, guard_height: f64) -> bool {
    rel >= -0.005 && rel <= guard_height
}

fn round_4(v: f64) -> f64 {
    (v * 1e4 + 0.5).floor() / 1e4
}

fn sort_holes(list: &mut [[f64; 2]]) {
    for i in 1..list.len() {
        let mut j = i;
        while j > 0 && list[j - 1][0] > list[j][0] {
            list.swap(j - 1, j);
            j -= 1;
        }
    }
}

fn push_hole(list: &mut Vec<[f64; 2]>, x: f64, y: f64, min_gap: f64) {
    if list.iter().any(|h| (h[0] - x).abs() < min_gap) {
        return;
    }
    list.push([round_4(x), round_4(y)]);
}

fn plan_distance_row(px: f64, pz: f64, r: &[f64; 7]) -> f64 {
    let dx = r[3] - r[0];
    let dz = r[5] - r[2];
    let len2 = dx * dx + dz * dz;
    let t = if len2 < 1e-12 {
        0.0
    } else {
        (((px - r[0]) * dx + (pz - r[2]) * dz) / len2).clamp(0.0, 1.0)
    };
    hypot(px - (r[0] + dx * t), pz - (r[2] + dz * t))
}

fn to_local_xz(hx: f64, hz: f64, c: f64, s: f64, wx: f64, wz: f64) -> (f64, f64) {
    let dx = wx - hx;
    let dz = wz - hz;
    (dx * c - dz * s, dx * s + dz * c)
}

#[allow(clippy::too_many_arguments)]
pub fn straight_holes_rows(
    pos: [f64; 3],
    yaw: f64,
    hw: f64,
    slope: f64,
    rise: f64,
    left_span: [f64; 2],
    right_span: [f64; 2],
    left_up: bool,
    right_up: bool,
    guard_height: f64,
    guard_plane: f64,
    hole_radius: f64,
    hole_panel: f64,
    reach: f64,
    path: Option<&BeltPath>,
    beams: &[[f64; 7]],
) -> (Vec<[f64; 2]>, Vec<[f64; 2]>) {
    let c = cos(yaw);
    let s = sin(yaw);
    let zg = hw + guard_plane;
    let mut left = Vec::new();
    let mut right = Vec::new();
    for r in beams {
        if plan_distance_row(pos[0], pos[2], r) > reach {
            continue;
        }
        let (lax, laz) = to_local_xz(pos[0], pos[2], c, s, r[0], r[2]);
        let (lbx, lbz) = to_local_xz(pos[0], pos[2], c, s, r[3], r[5]);
        let dz = lbz - laz;
        if dz.abs() < 1e-9 {
            continue;
        }
        for side in [-1.0f64, 1.0] {
            if (side < 0.0 && !left_up) || (side > 0.0 && !right_up) {
                continue;
            }
            let t = (side * zg - laz) / dz;
            if !(0.0..=1.0).contains(&t) {
                continue;
            }
            if behind_and_leaving(t, r[6], side * dz < 0.0) {
                continue;
            }
            let plan_x = lax + (lbx - lax) * t;
            let x = plan_x / slope;
            let [lo, hi] = if side < 0.0 { left_span } else { right_span };
            if x < lo || x > hi {
                continue;
            }
            let surf_y = match path {
                Some(bp) => pos[1] + sample_belt_path_ext(bp, belt_x_to_s_ext(bp, plan_x)).y,
                None => pos[1] + plan_x * rise,
            };
            let rel = (r[1] + (r[4] - r[1]) * t - surf_y) * slope;
            if !crosses_sheet(rel, guard_height) {
                continue;
            }
            let dst = if side < 0.0 { &mut left } else { &mut right };
            push_hole(dst, x, hole_y(rel, guard_height, hole_radius), hole_panel);
        }
    }
    sort_holes(&mut left);
    sort_holes(&mut right);
    (left, right)
}

#[allow(clippy::too_many_arguments)]
pub fn straight_holes(
    pos: [f64; 3],
    yaw: f64,
    hw: f64,
    slope: f64,
    rise: f64,
    left_span: [f64; 2],
    right_span: [f64; 2],
    left_up: bool,
    right_up: bool,
    guard_height: f64,
    guard_plane: f64,
    hole_radius: f64,
    hole_panel: f64,
    reach: f64,
    path: Option<&BeltPath>,
    beams: &[BeamSegment],
) -> (Vec<[f64; 2]>, Vec<[f64; 2]>) {
    let rows: Vec<[f64; 7]> = beams
        .iter()
        .map(|b| [b.a[0], b.a[1], b.a[2], b.b[0], b.b[1], b.b[2], b.lens])
        .collect();
    straight_holes_rows(
        pos,
        yaw,
        hw,
        slope,
        rise,
        left_span,
        right_span,
        left_up,
        right_up,
        guard_height,
        guard_plane,
        hole_radius,
        hole_panel,
        reach,
        path,
        &rows,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn curved_holes_rows(
    pos: [f64; 3],
    yaw: f64,
    inner_radius: f64,
    width: f64,
    sweep: f64,
    inner_up: bool,
    outer_up: bool,
    guard_height: f64,
    guard_plane: f64,
    hole_radius: f64,
    hole_panel: f64,
    reach: f64,
    beams: &[[f64; 7]],
) -> (Vec<[f64; 2]>, Vec<[f64; 2]>) {
    let c = cos(yaw);
    let s = sin(yaw);
    let hw = width * 0.5;
    let rc = inner_radius + hw;
    let mut left = Vec::new();
    let mut right = Vec::new();
    for r_row in beams {
        if plan_distance_row(pos[0], pos[2], r_row) > reach {
            continue;
        }
        let (lax, laz) = to_local_xz(pos[0], pos[2], c, s, r_row[0], r_row[2]);
        let (lbx, lbz) = to_local_xz(pos[0], pos[2], c, s, r_row[3], r_row[5]);
        let dx = lbx - lax;
        let dz = lbz - laz;
        let a_coeff = dx * dx + dz * dz;
        if a_coeff < 1e-12 {
            continue;
        }
        for side in [-1.0f64, 1.0] {
            if (side < 0.0 && !inner_up) || (side > 0.0 && !outer_up) {
                continue;
            }
            let r = rc + side * (hw + guard_plane);
            if r <= 0.0 {
                continue;
            }
            let b_coeff = 2.0 * (lax * dx + laz * dz);
            let c_coeff = lax * lax + laz * laz - r * r;
            let disc = b_coeff * b_coeff - 4.0 * a_coeff * c_coeff;
            if disc < 0.0 {
                continue;
            }
            let sq = disc.sqrt();
            for t in [(-b_coeff - sq) / (2.0 * a_coeff), (-b_coeff + sq) / (2.0 * a_coeff)] {
                if !(0.0..=1.0).contains(&t) {
                    continue;
                }
                let px = lax + dx * t;
                let pz = laz + dz * t;
                if behind_and_leaving(t, r_row[6], side * (px * dx + pz * dz) < 0.0) {
                    continue;
                }
                let ang = atan2(-pz, px);
                if ang < 0.0 || ang > sweep {
                    continue;
                }
                let rel = r_row[1] + (r_row[4] - r_row[1]) * t - pos[1];
                if !crosses_sheet(rel, guard_height) {
                    continue;
                }
                let dst = if side < 0.0 { &mut left } else { &mut right };
                push_hole(dst, ang, hole_y(rel, guard_height, hole_radius), hole_panel / r);
            }
        }
    }
    sort_holes(&mut left);
    sort_holes(&mut right);
    (left, right)
}

#[allow(clippy::too_many_arguments)]
pub fn curved_holes(
    pos: [f64; 3],
    yaw: f64,
    inner_radius: f64,
    width: f64,
    sweep: f64,
    inner_up: bool,
    outer_up: bool,
    guard_height: f64,
    guard_plane: f64,
    hole_radius: f64,
    hole_panel: f64,
    reach: f64,
    beams: &[BeamSegment],
) -> (Vec<[f64; 2]>, Vec<[f64; 2]>) {
    let rows: Vec<[f64; 7]> = beams
        .iter()
        .map(|b| [b.a[0], b.a[1], b.a[2], b.b[0], b.b[1], b.b[2], b.lens])
        .collect();
    curved_holes_rows(
        pos,
        yaw,
        inner_radius,
        width,
        sweep,
        inner_up,
        outer_up,
        guard_height,
        guard_plane,
        hole_radius,
        hole_panel,
        reach,
        &rows,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn straight_beam_cuts_both_side_guards() {
        let beam = BeamSegment {
            a: [0.0, 0.85, -0.5],
            b: [0.0, 0.85, 0.5],
            lens: 0.03,
        };
        let (left, right) = straight_holes(
            [0.0, 0.8, 0.0],
            0.0,
            0.3,
            1.0,
            0.0,
            [-1.0, 1.0],
            [-1.0, 1.0],
            true,
            true,
            0.1,
            0.0125,
            0.015,
            0.06,
            2.0,
            None,
            &[beam],
        );
        assert_eq!(left.len(), 1);
        assert_eq!(right.len(), 1);
        assert!((left[0][0] - 0.0).abs() < 1e-4);
        assert!((left[0][1] - 0.05).abs() < 1e-4);
    }
}
