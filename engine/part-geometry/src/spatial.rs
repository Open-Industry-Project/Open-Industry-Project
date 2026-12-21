//! Spatial candidates for layout, line connections and robot obstacles.
use crate::math::{cos, hypot, sin};

/// Sort targets by one axis and retain the largest upper bound in each prefix.
/// Check exact contact only in the remaining interval. Restore declaration
/// order so a different indexing axis cannot change a tied join or warning.
fn visit<const N: usize>(
    queries: &[[f64; N]],
    targets: &[[f64; N]],
    margin: f64,
    span: impl Fn(&[f64; N], usize) -> (f64, f64),
    accepts: impl Fn(&[f64; N], &[f64; N]) -> bool,
    mut emit: impl FnMut(usize, usize),
) {
    if queries.is_empty() || targets.is_empty() {
        return;
    }
    let spread = |axis| {
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        for t in targets {
            let (a, b) = span(t, axis);
            lo = lo.min(a);
            hi = hi.max(b);
        }
        hi - lo
    };
    let axis = usize::from(spread(1) > spread(0));
    let mut sorted: Vec<_> = targets
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let (lo, hi) = span(t, axis);
            (lo, hi, i)
        })
        .collect();
    sorted.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
    let mut high = f64::NEG_INFINITY;
    for (_, hi, _) in &mut sorted {
        high = high.max(*hi);
        *hi = high;
    }
    let mut hits = Vec::new();
    for (i, q) in queries.iter().enumerate() {
        let (lo, hi) = span(q, axis);
        let start = sorted.partition_point(|&(_, b, _)| b < lo - margin);
        hits.clear();
        for &(a, _, j) in &sorted[start..] {
            if a - margin > hi {
                break;
            }
            if accepts(q, &targets[j]) {
                hits.push(j);
            }
        }
        hits.sort_unstable();
        for &j in &hits {
            emit(i, j);
        }
    }
}

pub fn contacts(queries: &[[f64; 6]], targets: &[[f64; 6]], xz: f64, y: f64, out: &mut Vec<f64>) {
    visit_contacts(queries, targets, xz, y, |i, j| {
        out.extend([i as f64, j as f64])
    })
}

pub fn visit_contacts(
    queries: &[[f64; 6]],
    targets: &[[f64; 6]],
    xz: f64,
    y: f64,
    emit: impl FnMut(usize, usize),
) {
    visit(
        queries,
        targets,
        xz,
        |r, k| (r[k * 2], r[k * 2 + 1]),
        |a, b| {
            a[0] - xz < b[1]
                && b[0] - xz < a[1]
                && a[2] - xz < b[3]
                && b[2] - xz < a[3]
                && (a[4] - b[5]).max(b[4] - a[5]) < y
        },
        emit,
    );
}

pub fn discs(queries: &[[f64; 3]], targets: &[[f64; 3]], margin: f64, out: &mut Vec<f64>) {
    // The exact radius test includes equality. Allow roundoff when bounding it.
    visit(
        queries,
        targets,
        margin + 1e-9,
        |r, k| (r[k] - r[2], r[k] + r[2]),
        |a, b| hypot(a[0] - b[0], a[1] - b[1]) <= a[2] + b[2] + margin,
        |i, j| out.extend([i as f64, j as f64]),
    );
}

/// A sink can reach several lanes. Prefer the lane it overlaps, then a nearby
/// lane whose machine encloses the sink, a nearby lane, and finally a body.
pub fn sink_links(zones: &[[f64; 6]], parts: &[[f64; 12]], out: &mut Vec<f64>) {
    let overlaps = |a: &[f64], b: &[f64]| {
        [0, 2, 4]
            .into_iter()
            .all(|i| a[i + 1].min(b[i + 1]) - a[i].max(b[i]) > 0.005)
    };
    let reaches = |a: &[f64], b: &[f64]| {
        let gap = |i: usize| (a[i] - b[i + 1]).max(b[i] - a[i + 1]).max(0.);
        gap(4) <= 0.15 && hypot(gap(0), gap(2)) <= 0.15
    };
    let mut best = 4;
    for (i, bounds) in parts.iter().enumerate() {
        let (lane, body) = bounds.split_at(6);
        let tier = if zones.iter().any(|b| overlaps(b, lane)) {
            0
        } else {
            match (
                zones.iter().any(|b| reaches(b, lane)),
                zones.iter().any(|b| overlaps(b, body)),
            ) {
                (true, true) => 1,
                (true, false) => 2,
                (false, true) => 3,
                _ => continue,
            }
        };
        if tier < best {
            out.clear();
            best = tier;
        }
        if tier == best {
            out.push(i as f64);
        }
    }
}

/// Intersect the footprint with each column on both rectangles' axes.
/// Use the first column in declaration order for the finding.
pub fn column_hits(
    columns: &[[f64; 2]],
    parts: &[[f64; 7]],
    yaw: f64,
    half: f64,
    out: &mut Vec<f64>,
) {
    for (i, &[x, z, turn, cx, cz, hx, hz]) in parts.iter().enumerate() {
        let (c, s) = (cos(turn), sin(turn));
        let (ca, sa) = (cos(yaw - turn), sin(yaw - turn));
        let reach = half * (ca.abs() + sa.abs());
        if let Some(j) = columns.iter().position(|&[wx, wz]| {
            let dx = (wx - x) * c - (wz - z) * s - cx;
            let dz = (wx - x) * s + (wz - z) * c - cz;
            dx.abs() < hx + reach
                && dz.abs() < hz + reach
                && (dx * ca - dz * sa).abs() < half + hx * ca.abs() + hz * sa.abs()
                && (dx * sa + dz * ca).abs() < half + hx * sa.abs() + hz * ca.abs()
        }) {
            out.extend([i as f64, j as f64]);
        }
    }
}

/// An end facing across the closed side of a spur cannot feed it.
pub fn spur_hits(hosts: &[[f64; 11]], ends: &[[f64; 6]], xz: f64, y: f64, out: &mut Vec<f64>) {
    for (i, &[id, x, base, z, yaw, hw, slope, l0, l1, r0, r1]) in hosts.iter().enumerate() {
        let (c, s) = (cos(yaw), sin(yaw));
        let mut last = None;
        for &[other, wx, wy, wz, ox, oz] in ends {
            if other == id || last == Some(other) || (wy - base).abs() > y {
                continue;
            }
            let local_z = |a: f64, b: f64| (a - x) * s + (b - z) * c;
            let at = local_z(wx, wz);
            if (at.abs() - hw).abs() > xz {
                continue;
            }
            let (lo, hi, side) = if at < 0. { (l0, l1, -1.) } else { (r0, r1, 1.) };
            let along = ((wx - x) * c - (wz - z) * s) / slope;
            if along < lo - xz || along > hi + xz {
                continue;
            }
            if (local_z(wx + ox, wz + oz) - at) * side < -std::f64::consts::FRAC_1_SQRT_2 {
                out.extend([i as f64, other]);
                last = Some(other);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidate_order_and_exact_thresholds() {
        let mut out = Vec::new();
        discs(
            &[[0., 0., 1.]],
            &[[2.5, 0., 1.], [0., 9., 1.], [-1., 0., 1.]],
            0.5,
            &mut out,
        );
        assert_eq!(out, [0., 0., 0., 2.]);
        out.clear();
        contacts(
            &[[0., 1., 0., 1., 0., 1.]],
            &[
                [1.25, 2., 0., 1., 0., 1.],
                [1.24, 2., 0., 1., 1.5, 2.],
                [1.24, 2., 0., 1., 1.49, 2.],
            ],
            0.25,
            0.5,
            &mut out,
        );
        assert_eq!(out, [0., 2.]);
    }
}
