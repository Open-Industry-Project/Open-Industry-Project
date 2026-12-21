//! Pure geometry kernels for platform/stair structure connections, deck notch carving,
//! railing post-run cutting, and side-guard opening interval algebra.
use crate::math::{cos, sin};

const CONTACT_TOLERANCE: f64 = 0.15;
const MIN_OPENING: f64 = 0.05;
const LANDING_CLEARANCE: f64 = 0.001;
const POST_MERGE_EPS: f64 = 0.06;
const GUARD_EPS: f64 = 1e-4;

fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

fn quant(v: f64) -> f64 {
    js_round(v * 1e3) / 1e3
}

fn rot_xz(x: f64, z: f64, yaw: f64) -> (f64, f64) {
    let c = cos(yaw);
    let s = sin(yaw);
    (x * c + z * s, -x * s + z * c)
}

fn to_world_xz(px: f64, pz: f64, yaw: f64, lx: f64, lz: f64) -> (f64, f64) {
    let (rx, rz) = rot_xz(lx, lz, yaw);
    (px + rx, pz + rz)
}

fn to_local_xz(px: f64, pz: f64, yaw: f64, wx: f64, wz: f64) -> (f64, f64) {
    rot_xz(wx - px, wz - pz, -yaw)
}

fn merge_ranges(mut ranges: Vec<[f64; 2]>) -> Vec<[f64; 2]> {
    if ranges.len() < 2 {
        return ranges;
    }
    ranges.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let mut out = vec![ranges[0]];
    for r in ranges.into_iter().skip(1) {
        let last = out.last_mut().unwrap();
        if r[0] <= last[1] {
            last[1] = last[1].max(r[1]);
        } else {
            out.push(r);
        }
    }
    out
}

/// Platform host input for structure connection derivation.
pub struct PlatformInput {
    pub px: f64,
    pub py: f64,
    pub pz: f64,
    pub yaw: f64,
    pub hl: f64,
    pub hw: f64,
}

/// Edge-mount guest input for structure connection derivation.
pub struct GuestInput {
    pub px: f64,
    pub py: f64,
    pub pz: f64,
    pub yaw: f64,
    pub width: f64,
    pub at: [f64; 3],
    pub facing_into: bool,
    pub opens: bool,
    pub notch: bool,
    pub lift: bool,
}

/// Connection result for one platform host.
pub struct PlatformResult {
    pub host_index: usize,
    /// Four edge lists: `[posX, negX, posZ, negZ]`.
    pub openings: [Vec<[f64; 2]>; 4],
    /// Deck notches `[x0, x1, z0, z1]`.
    pub notches: Vec<[f64; 4]>,
}

/// Compute platform openings, deck notches, and guest top lifts across all hosts and guests.
pub fn compute_structure_connections(
    platforms: &[PlatformInput],
    guests: &[GuestInput],
) -> (Vec<PlatformResult>, Vec<(usize, f64)>) {
    let mut results = Vec::new();
    let mut lifts: Vec<Option<f64>> = vec![None; guests.len()];

    for (hi, host) in platforms.iter().enumerate() {
        let mut openings: [Vec<[f64; 2]>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        let mut notches = Vec::new();
        let deck_top = host.py;

        for (gi, g) in guests.iter().enumerate() {
            let top_y = g.py + g.at[1];
            let mut met: Vec<(usize, f64, f64)> = Vec::new();
            if (top_y - deck_top).abs() <= CONTACT_TOLERANCE {
                let half = g.width * 0.5;
                let (cwx, cwz) = to_world_xz(g.px, g.pz, g.yaw, g.at[0], g.at[2]);
                let (awx, awz) = if g.facing_into {
                    to_world_xz(g.px, g.pz, g.yaw, g.at[0], g.at[2] - half)
                } else {
                    to_world_xz(g.px, g.pz, g.yaw, -half, 0.0)
                };
                let (bwx, bwz) = if g.facing_into {
                    to_world_xz(g.px, g.pz, g.yaw, g.at[0], g.at[2] + half)
                } else {
                    to_world_xz(g.px, g.pz, g.yaw, half, 0.0)
                };
                let (cx, cz) = to_local_xz(host.px, host.pz, host.yaw, cwx, cwz);
                let (ax, az) = to_local_xz(host.px, host.pz, host.yaw, awx, awz);
                let (bx, bz) = to_local_xz(host.px, host.pz, host.yaw, bwx, bwz);
                let z_min = cz.min(az).min(bz);
                let z_max = cz.max(az).max(bz);
                let x_min = cx.min(ax).min(bx);
                let x_max = cx.max(ax).max(bx);
                let mut push_meet = |edge: usize, lo: f64, hi_v: f64| {
                    if hi_v - lo > 0.01 {
                        met.push((edge, lo, hi_v));
                    }
                };
                if (cx - host.hl).abs() < CONTACT_TOLERANCE {
                    push_meet(0, z_min.max(-host.hw), z_max.min(host.hw));
                }
                if (cx + host.hl).abs() < CONTACT_TOLERANCE {
                    push_meet(1, z_min.max(-host.hw), z_max.min(host.hw));
                }
                if (cz - host.hw).abs() < CONTACT_TOLERANCE {
                    push_meet(2, x_min.max(-host.hl), x_max.min(host.hl));
                }
                if (cz + host.hw).abs() < CONTACT_TOLERANCE {
                    push_meet(3, x_min.max(-host.hl), x_max.min(host.hl));
                }
            }
            if !met.is_empty() {
                if g.opens {
                    for &(edge, lo, hi_v) in &met {
                        if hi_v - lo > MIN_OPENING {
                            openings[edge].push([quant(lo), quant(hi_v)]);
                        }
                    }
                }
                if g.lift {
                    lifts[gi] = Some(quant(deck_top - top_y + LANDING_CLEARANCE));
                }
            }
            if g.notch && g.py < deck_top - CONTACT_TOLERANCE && top_y >= deck_top - CONTACT_TOLERANCE {
                let half = g.width * 0.5;
                let locals = [
                    (0.0, -half),
                    (0.0, half),
                    (g.at[0], -half),
                    (g.at[0], half),
                ];
                let mut min_x = f64::INFINITY;
                let mut max_x = f64::NEG_INFINITY;
                let mut min_z = f64::INFINITY;
                let mut max_z = f64::NEG_INFINITY;
                for (lx, lz) in locals {
                    let (wx, wz) = to_world_xz(g.px, g.pz, g.yaw, lx, lz);
                    let (px, pz) = to_local_xz(host.px, host.pz, host.yaw, wx, wz);
                    min_x = min_x.min(px);
                    max_x = max_x.max(px);
                    min_z = min_z.min(pz);
                    max_z = max_z.max(pz);
                }
                let x0 = min_x.max(-host.hl);
                let x1 = max_x.min(host.hl);
                let z0 = min_z.max(-host.hw);
                let z1 = max_z.min(host.hw);
                if x1 - x0 > MIN_OPENING && z1 - z0 > MIN_OPENING {
                    notches.push([quant(x0), quant(x1), quant(z0), quant(z1)]);
                }
            }
        }

        for edge in &mut openings {
            *edge = merge_ranges(std::mem::take(edge));
        }
        if openings.iter().any(|e| !e.is_empty()) || !notches.is_empty() {
            results.push(PlatformResult {
                host_index: hi,
                openings,
                notches,
            });
        }
    }

    let lift_pairs: Vec<(usize, f64)> = lifts
        .into_iter()
        .enumerate()
        .filter_map(|(i, v)| v.map(|lift| (i, lift)))
        .collect();
    (results, lift_pairs)
}

/// Filter post deltas by openings along `axis` and synthesize framing posts at opening boundaries.
pub fn cut_post_deltas(
    deltas: &[[f64; 3]],
    axis: usize,
    openings: &[[f64; 2]],
) -> (Vec<[f64; 3]>, Vec<[f64; 3]>) {
    if openings.is_empty() || axis > 2 {
        return (deltas.to_vec(), Vec::new());
    }
    let mut kept = Vec::new();
    let mut kept_coords = Vec::new();
    for &d in deltas {
        let coord = d[axis];
        if openings
            .iter()
            .any(|&[a, b]| coord >= a - 1e-4 && coord <= b + 1e-4)
        {
            continue;
        }
        kept.push(d);
        kept_coords.push(coord);
    }
    let mut framing = Vec::new();
    let (lo, hi) = if deltas.is_empty() {
        (0.0, 0.0)
    } else {
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        for d in deltas {
            lo = lo.min(d[axis]);
            hi = hi.max(d[axis]);
        }
        (lo, hi)
    };
    let proto = deltas.first().copied().unwrap_or([0.0, 0.0, 0.0]);
    for &[a, b] in openings {
        for edge in [a, b] {
            if edge < lo - 1e-4 || edge > hi + 1e-4 {
                continue;
            }
            if kept_coords.iter().any(|&c| (c - edge).abs() < POST_MERGE_EPS) {
                continue;
            }
            let mut d = proto;
            d[axis] = edge;
            framing.push(d);
            kept_coords.push(edge);
        }
    }
    (kept, framing)
}

/// Carve complement strip rectangles around rectangular deck notches (`structureCuts.ts::deckStripRects`).
pub fn deck_strip_rects(hl: f64, hw: f64, notches: &[[f64; 4]]) -> Vec<[f64; 4]> {
    let mut rects = vec![[-hl, hl, -hw, hw]];
    for &[nx0, nx1, nz0, nz1] in notches {
        let mut next = Vec::new();
        for [rx0, rx1, rz0, rz1] in rects {
            if nx1 <= rx0 + 1e-3 || nx0 >= rx1 - 1e-3 || nz1 <= rz0 + 1e-3 || nz0 >= rz1 - 1e-3 {
                next.push([rx0, rx1, rz0, rz1]);
                continue;
            }
            if nx0 > rx0 + 1e-3 {
                next.push([rx0, nx0, rz0, rz1]);
            }
            if nx1 < rx1 - 1e-3 {
                next.push([nx1, rx1, rz0, rz1]);
            }
            let mx0 = rx0.max(nx0);
            let mx1 = rx1.min(nx1);
            if nz0 > rz0 + 1e-3 {
                next.push([mx0, mx1, rz0, nz0]);
            }
            if nz1 < rz1 - 1e-3 {
                next.push([mx0, mx1, nz1, rz1]);
            }
        }
        rects = next;
    }
    rects
        .into_iter()
        .filter(|&[x0, x1, z0, z1]| x1 - x0 > 1e-3 && z1 - z0 > 1e-3)
        .collect()
}

/// Clamp and split authored guard openings into left/right straight ranges (`guardOpeningEdit.ts::straightGuardOpenings`).
/// Each input row is `[arcStart, arcEnd, sideCode]` where `sideCode`: -1 = left, 1 = right, 0 = both.
pub fn straight_guard_openings(rows: &[[f64; 3]], length: f64) -> (Vec<[f64; 2]>, Vec<[f64; 2]>) {
    let mut left = Vec::new();
    let mut right = Vec::new();
    for &[start, end, side] in rows {
        if end <= start {
            continue;
        }
        let a = start.clamp(0.0, length);
        let b = end.clamp(0.0, length);
        if b - a <= GUARD_EPS {
            continue;
        }
        if side <= 0.0 {
            left.push([a, b]);
        }
        if side >= 0.0 {
            right.push([a, b]);
        }
    }
    (left, right)
}

pub struct LegDeckInput {
    pub px: f64,
    pub pz: f64,
    pub yaw: f64,
    pub hl: f64,
    pub hw: f64,
    pub top: f64,
}

pub struct LeggedInput {
    pub px: f64,
    pub py: f64,
    pub pz: f64,
    pub yaw: f64,
    pub stand: f64,
    pub cx: f64,
    pub cz: f64,
    pub hx: f64,
}

fn clip_seg_2d(ax: f64, az: f64, bx: f64, bz: f64, hl: f64, hw: f64) -> Option<[f64; 2]> {
    let mut t0 = 0.0_f64;
    let mut t1 = 1.0_f64;
    for (p, d, h) in [(ax, bx - ax, hl), (az, bz - az, hw)] {
        if d.abs() < 1e-12 {
            if p.abs() > h {
                return None;
            }
            continue;
        }
        let mut lo = (-h - p) / d;
        let mut hi = (h - p) / d;
        if lo > hi {
            std::mem::swap(&mut lo, &mut hi);
        }
        if lo > t0 {
            t0 = lo;
        }
        if hi < t1 {
            t1 = hi;
        }
        if t0 >= t1 {
            return None;
        }
    }
    Some([t0, t1])
}

fn quant_mm(v: f64) -> f64 {
    let q = (v * 1e3 + 0.5).floor() / 1e3;
    if q == 0.0 { 0.0 } else { q }
}

/// Geometry-derived per-leg footing rows `[x0, x1, dy]` per legged part (`core/legRests.ts`).
pub fn compute_leg_rests(
    decks: &[LegDeckInput],
    legged: &[LeggedInput],
    floor_surface_y: f64,
) -> Vec<(usize, Vec<[f64; 3]>)> {
    const MIN_DECK_DROP: f64 = 0.05;
    const OWN_FLOOR_TOLERANCE: f64 = 0.05;
    const MIN_DY: f64 = 0.002;
    const MIN_ROW_WIDTH: f64 = 0.02;

    if decks.is_empty() || legged.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (idx, p) in legged.iter().enumerate() {
        let own_floor = p.py - p.stand;
        let x0 = p.cx - p.hx;
        let x1 = p.cx + p.hx;
        if !(x1 - x0 > MIN_ROW_WIDTH) {
            continue;
        }
        let cp = cos(p.yaw);
        let sp = sin(p.yaw);
        let aw_x = p.px + x0 * cp + p.cz * sp;
        let aw_z = p.pz - x0 * sp + p.cz * cp;
        let bw_x = p.px + x1 * cp + p.cz * sp;
        let bw_z = p.pz - x1 * sp + p.cz * cp;

        let mut supports: Vec<(f64, f64, f64)> = Vec::new();
        let mut on_deck = false;
        for d in decks {
            if !(d.top <= p.py - MIN_DECK_DROP) {
                continue;
            }
            let cd = cos(d.yaw);
            let sd = sin(d.yaw);
            let adx = aw_x - d.px;
            let adz = aw_z - d.pz;
            let ax = adx * cd - adz * sd;
            let az = adx * sd + adz * cd;
            let bdx = bw_x - d.px;
            let bdz = bw_z - d.pz;
            let bx = bdx * cd - bdz * sd;
            let bz = bdx * sd + bdz * cd;
            let Some([t0, t1]) = clip_seg_2d(ax, az, bx, bz, d.hl, d.hw) else {
                continue;
            };
            if (d.top - own_floor).abs() <= OWN_FLOOR_TOLERANCE {
                on_deck = true;
            }
            supports.push((x0 + t0 * (x1 - x0), x0 + t1 * (x1 - x0), d.top));
        }
        if supports.is_empty() {
            continue;
        }
        let mut cuts = Vec::with_capacity(2 + supports.len() * 2);
        cuts.push(x0);
        cuts.push(x1);
        for &(s0, s1, _) in &supports {
            cuts.push(s0);
            cuts.push(s1);
        }
        cuts.sort_by(|a, b| a.total_cmp(b));
        let mut rows: Vec<[f64; 3]> = Vec::new();
        for w in cuts.windows(2) {
            let lo = w[0];
            let hi = w[1];
            if !(hi - lo > 1e-9) {
                continue;
            }
            let mid = (lo + hi) / 2.0;
            let mut top: Option<f64> = None;
            for &(s0, s1, st) in &supports {
                if mid >= s0 && mid <= s1 && top.is_none_or(|t| st > t) {
                    top = Some(st);
                }
            }
            let top = match top {
                Some(t) => t,
                None => {
                    if !on_deck {
                        continue;
                    }
                    floor_surface_y
                }
            };
            let dy = top - own_floor;
            if dy.abs() <= MIN_DY {
                continue;
            }
            let qdy = quant_mm(dy);
            let qlo = quant_mm(lo);
            let qhi = quant_mm(hi);
            if let Some(last) = rows.last_mut()
                && last[2] == qdy
                && (last[1] - qlo).abs() <= 1e-9
            {
                last[1] = qhi;
            } else {
                rows.push([qlo, qhi, qdy]);
            }
        }
        rows.retain(|r| r[1] - r[0] > MIN_ROW_WIDTH);
        if !rows.is_empty() {
            out.push((idx, rows));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deck_strip_rects_carves_corner_notch() {
        let strips = deck_strip_rects(2.0, 1.0, &[[1.0, 2.0, 0.0, 1.0]]);
        assert_eq!(strips.len(), 2);
        assert_eq!(strips[0], [-2.0, 1.0, -1.0, 1.0]);
        assert_eq!(strips[1], [1.0, 2.0, -1.0, 0.0]);
    }

    #[test]
    fn cut_post_deltas_drops_interior_and_adds_framing() {
        let deltas = [[0.0, 0.0, -2.0], [0.0, 0.0, -1.0], [0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 0.0, 2.0]];
        let (kept, framing) = cut_post_deltas(&deltas, 2, &[[-0.5, 0.5]]);
        assert_eq!(kept.len(), 4);
        assert_eq!(framing.len(), 2);
        assert!((framing[0][2] - -0.5).abs() < 1e-12);
        assert!((framing[1][2] - 0.5).abs() < 1e-12);
    }
}
