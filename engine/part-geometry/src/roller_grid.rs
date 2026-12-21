//! World-space roller pitch grid (`rollerStations`) and neighbor-aware anchor
//! propagation (`resolveRollerGrids`) for straight and curved roller beds.
use crate::math::{cos, hypot, sin};
use std::collections::{BTreeSet, HashMap};

const NEIGHBOUR_CENTER_RADIUS: f64 = 8.0;
const END_CONTACT_DISTANCE: f64 = 0.15;
const COLLINEAR_DOT: f64 = 0.99;

fn fposmod(a: f64, b: f64) -> f64 {
    let r = a % b;
    if r < 0.0 { r + b } else { r }
}

/// Local +X offsets of each roller on a straight world-phase roller bed.
#[allow(clippy::too_many_arguments)]
pub fn roller_stations(
    px: f64,
    pz: f64,
    yaw: f64,
    lo: f64,
    hi: f64,
    radius: f64,
    pitch: f64,
    anchor: Option<[f64; 2]>,
    nudge_lo: bool,
    nudge_hi: bool,
) -> Vec<f64> {
    if pitch <= 0.0 || hi <= lo {
        return Vec::new();
    }
    let fx = cos(yaw);
    let fz = -sin(yaw);
    let s_origin = px * fx + pz * fz;
    let has_anchor = anchor.is_some();
    let anchor_s = anchor.map_or(0.0, |[ax, az]| ax * fx + az * fz);
    let to_anchor = anchor_s - s_origin;
    let mut phase = fposmod(to_anchor, pitch);
    if pitch - phase < 1e-6 {
        phase = 0.0;
    }

    let mut out = Vec::new();
    let mut x = phase + ((lo - phase) / pitch).ceil() * pitch;
    while x < hi {
        if x >= lo && !(has_anchor && (x - to_anchor).abs() < pitch * 0.5) {
            out.push(x);
        }
        x += pitch;
    }
    if !out.is_empty() && radius > 0.0 {
        if nudge_lo {
            out[0] = out[0].max(lo + radius);
        }
        if nudge_hi {
            let last = out.len() - 1;
            out[last] = out[last].min(hi - radius);
        }
    }
    out
}

/// One participant in the scene roller-grid graph.
pub struct GridNodeInput {
    pub is_straight: bool,
    pub is_curve: bool,
    pub axle_back: f64,
    pub axis: [f64; 2],
    pub rise: f64,
    pub center: [f64; 2],
    /// Each end is `(is_front, x, y, z)`.
    pub ends: Vec<(bool, f64, f64, f64)>,
}

/// Resolved grid entry for a straight node (indexed by input node index).
pub struct ResolvedGrid {
    pub node_index: usize,
    pub anchor: Option<[f64; 3]>,
    pub nudge_lo: bool,
    pub nudge_hi: bool,
}

fn cell(v: f64) -> i64 {
    (v / END_CONTACT_DISTANCE).floor() as i64
}

fn js_sign(v: f64) -> f64 {
    if v > 0.0 {
        1.0
    } else if v < 0.0 {
        -1.0
    } else {
        0.0
    }
}

/// Resolve curve anchors, collinear butt flags, and fixed-point anchor propagation.
pub fn resolve_roller_grids(nodes: &[GridNodeInput]) -> Vec<ResolvedGrid> {
    let n = nodes.len();
    let mut anchors: Vec<Option<[f64; 3]>> = vec![None; n];
    let mut butt_front = vec![false; n];
    let mut butt_back = vec![false; n];
    let mut collinear_straights: Vec<Vec<usize>> = vec![Vec::new(); n];

    let mut buckets: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
    for (i, node) in nodes.iter().enumerate() {
        for &(_, ex, _, ez) in &node.ends {
            buckets.entry((cell(ex), cell(ez))).or_default().push(i);
        }
    }

    let mut near = BTreeSet::new();
    for (si, s) in nodes.iter().enumerate() {
        if !s.is_straight {
            continue;
        }
        near.clear();
        for &(_, ex, _, ez) in &s.ends {
            let cx = cell(ex);
            let cz = cell(ez);
            for dx in -1..=1 {
                for dz in -1..=1 {
                    if let Some(list) = buckets.get(&(cx + dx, cz + dz)) {
                        for &oi in list {
                            if oi != si {
                                near.insert(oi);
                            }
                        }
                    }
                }
            }
        }
        for &oi in &near {
            let o = &nodes[oi];
            if hypot(s.center[0] - o.center[0], s.center[1] - o.center[1]) > NEIGHBOUR_CENTER_RADIUS {
                continue;
            }
            let plan_dot = s.axis[0] * o.axis[0] + s.axis[1] * o.axis[1];
            let collinear = plan_dot.abs() > COLLINEAR_DOT
                && (s.rise - js_sign(plan_dot) * o.rise).abs() < 1e-6;
            for &(_, oex, oey, oez) in &o.ends {
                for &(se_front, sex, sey, sez) in &s.ends {
                    let dx = sex - oex;
                    let dy = sey - oey;
                    let dz = sez - oez;
                    let d = (dx * dx + dy * dy + dz * dz).sqrt();
                    if d >= END_CONTACT_DISTANCE {
                        continue;
                    }
                    if collinear {
                        if se_front {
                            butt_front[si] = true;
                        } else {
                            butt_back[si] = true;
                        }
                        if o.is_straight {
                            collinear_straights[si].push(oi);
                        }
                    }
                    if o.is_curve && s.rise == 0.0 {
                        let proj = (sex - s.center[0]) * s.axis[0] + (sez - s.center[1]) * s.axis[1];
                        let away = if proj > 0.0 {
                            1.0
                        } else if proj < 0.0 {
                            -1.0
                        } else {
                            1.0
                        };
                        anchors[si] = Some([
                            oex + away * o.axle_back * s.axis[0],
                            oey,
                            oez + away * o.axle_back * s.axis[1],
                        ]);
                    }
                }
            }
        }
    }

    for _ in 0..=n {
        let mut changed = false;
        for si in 0..n {
            if !nodes[si].is_straight || anchors[si].is_some() {
                continue;
            }
            for &ni in &collinear_straights[si] {
                if let Some(a) = anchors[ni] {
                    anchors[si] = Some(a);
                    changed = true;
                    break;
                }
            }
        }
        if !changed {
            break;
        }
    }

    let mut out = Vec::new();
    for (i, node) in nodes.iter().enumerate() {
        if !node.is_straight {
            continue;
        }
        out.push(ResolvedGrid {
            node_index: i,
            anchor: anchors[i],
            nudge_lo: !butt_back[i],
            nudge_hi: !butt_front[i],
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stations_nudge_edges_when_unbutted() {
        let s = roller_stations(0.0, 0.0, 0.0, -1.0, 1.0, 0.025, 0.1, None, true, true);
        assert!(s.len() >= 19);
        assert!((s[0] - -0.975).abs() < 1e-9);
        assert!((s[s.len() - 1] - 0.975).abs() < 1e-9);
    }

    #[test]
    fn curve_anchor_propagates_down_straight_chain() {
        let nodes = vec![
            GridNodeInput {
                is_straight: false,
                is_curve: true,
                axle_back: 0.0,
                axis: [1.0, 0.0],
                rise: 0.0,
                center: [0.0, 0.0],
                ends: vec![(true, 1.0, 0.8, 0.0)],
            },
            GridNodeInput {
                is_straight: true,
                is_curve: false,
                axle_back: 0.0,
                axis: [1.0, 0.0],
                rise: 0.0,
                center: [2.0, 0.0],
                ends: vec![(false, 1.0, 0.8, 0.0), (true, 3.0, 0.8, 0.0)],
            },
            GridNodeInput {
                is_straight: true,
                is_curve: false,
                axle_back: 0.0,
                axis: [1.0, 0.0],
                rise: 0.0,
                center: [4.0, 0.0],
                ends: vec![(false, 3.0, 0.8, 0.0), (true, 5.0, 0.8, 0.0)],
            },
        ];
        let grids = resolve_roller_grids(&nodes);
        assert_eq!(grids.len(), 2);
        assert_eq!(grids[0].anchor, Some([1.0, 0.8, 0.0]));
        assert_eq!(grids[1].anchor, Some([1.0, 0.8, 0.0]));
        assert!(!grids[0].nudge_hi);
        assert!(!grids[1].nudge_lo);
    }
}
