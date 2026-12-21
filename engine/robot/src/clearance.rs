//! Static clearance of the posed arm and its load. Broad-phase bounds span
//! the move until the next sample. Only nearby obstacles need finer samples.
#[cfg(target_arch = "wasm32")]
use crate::run;
use crate::{math::*, path::row_at};

const TOUCH: f64 = 0.005;
const FINE: f64 = 0.02;
const STRETCH: f64 = 0.25;
const MAX_SAMPLES: f64 = 2000.;

fn vec3(data: &[f64]) -> V {
    [data[0], data[1], data[2]]
}
fn push(out: &mut Vec<f64>, id: f64, c: V, half: V, q: Q) {
    out.push(id);
    out.extend(c);
    out.extend(half);
    out.extend(q);
}
fn shrink(half: V) -> V {
    half.map(|v| (v - TOUCH).max(0.))
}

// A model without moving colliders gets a slim box along each bone.
fn skeleton(points: &[[f64; 3]], out: &mut Vec<f64>) {
    let mut last = None;
    for (i, &p) in points.iter().enumerate() {
        if p[0].is_nan() {
            continue;
        }
        if let Some((id, a)) = last {
            let d = sub(p, a);
            let length = len(d);
            if length > 1e-3 {
                let [x, y, z] = unit(d);
                let q = if 1. + x < 1e-9 {
                    [0., 0., 1., 0.]
                } else {
                    q_unit([0., -z, y, 1. + x])
                };
                push(out, id, scale(add(a, p), 0.5), [length / 2., 0.05, 0.05], q);
            }
        }
        last = Some((i as f64, p));
    }
}

pub fn solids_into(data: &[f64], bodies: usize, k: f64, carrying: bool, out: &mut Vec<f64>) {
    let (data, load) = data.split_at(data.len() - if carrying { 13 } else { 0 });
    if bodies == 0 {
        skeleton(data.as_chunks::<3>().0, out)
    } else {
        for (i, b) in data.as_chunks::<10>().0.iter().enumerate() {
            push(
                out,
                i as f64,
                scale(vec3(b), k),
                shrink(scale(vec3(&b[3..]), k)),
                b[6..].try_into().unwrap(),
            )
        }
    }
    if carrying {
        // The yaw of a held load is unknown. Bound it with a square footprint.
        let [w, h, d] = vec3(load);
        let side = w.max(d);
        let grip = vec3(&load[3..]);
        let dir = apply(load[6..10].try_into().unwrap(), vec3(&load[10..]));
        let [x, y, z] = scale(dir, -1.);
        let q = if 1. + y < 1e-9 {
            [1., 0., 0., 0.]
        } else {
            q_unit([z, 0., -x, 1. + y])
        };
        push(
            out,
            -1.,
            add(grip, scale(dir, h / 2.)),
            shrink(scale([side, h, side], 0.5)),
            q,
        )
    }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn solids(bodies: usize, k: f64, carrying: bool) -> *const f64 {
    run(|data, out| solids_into(data, bodies, k, carrying, out))
}

// Every solid contributes to the last joint above it. Sum the chain
// downstream of each joint to bound motion at any intermediate angle.
pub fn reach_into(data: &[f64], n: usize, out: &mut Vec<f64>) {
    let (points, solids) = data.split_at(n * 3);
    let points = points.as_chunks::<3>().0;
    out.resize(n, 0.);
    for s in solids.as_chunks::<8>().0 {
        if s[0] < 0. {
            continue;
        }
        let i = s[0] as usize;
        let radius =
            len(sub(vec3(&s[1..]), points[i])) + len(vec3(&s[4..])) + s[7] * 2. * TOUCH;
        out[i] = out[i].max(radius)
    }
    for i in (1..n).rev() {
        out[i - 1] = out[i - 1].max(len(sub(points[i], points[i - 1])) + out[i])
    }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn reach(n: usize) -> *const f64 {
    run(|data, out| reach_into(data, n, out))
}

fn sweep(reach: &[f64], rows: &[f64]) -> f64 {
    let n = reach.len();
    let mut peak = 0_f64;
    for k in 1..rows.len() / n {
        let (before, after) = rows.split_at(k * n);
        let travel = (0..n)
            .map(|i| {
                let d = (after[i] - before[before.len() - n + i]).abs();
                if reach[i] < 0. {
                    d / 1000.
                } else {
                    d.to_radians() * reach[i]
                }
            })
            .sum::<f64>();
        peak = peak.max(travel);
    }
    // A wrist can turn faster at one end of a line. An average would
    // underestimate its displacement over stretches at that end.
    peak * (rows.len() / n - 1) as f64
}

pub fn samples_into(data: &[f64], n: usize, fine: usize, from: f64, to: f64, out: &mut Vec<f64>) {
    if n == 0 {
        return;
    }
    let (rows, count, grow) = if fine > 0 {
        (data, fine, 0.)
    } else {
        let (reach, rows) = data.split_at(n);
        let travel = sweep(reach, rows);
        let count = (travel / STRETCH).ceil().clamp(1., MAX_SAMPLES);
        (rows, count as usize, travel / count)
    };
    let mut row = vec![0.; n];
    for k in 0..count {
        let t = |i: usize| from + (to - from) * i as f64 / count as f64;
        row_at(rows, t(k), &mut row);
        out.extend([t(k), t(k + 1), grow]);
        out.extend_from_slice(&row)
    }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn samples(n: usize, fine: usize, from: f64, to: f64) -> *const f64 {
    run(|data, out| samples_into(data, n, fine, from, to, out))
}

struct Bounds {
    min: V,
    max: V,
}
impl Bounds {
    fn empty() -> Self {
        Self {
            min: [f64::INFINITY; 3],
            max: [f64::NEG_INFINITY; 3],
        }
    }
    fn include(&mut self, b: &Self) {
        for i in 0..3 {
            self.min[i] = self.min[i].min(b.min[i]);
            self.max[i] = self.max[i].max(b.max[i])
        }
    }
    fn apart(&self, b: &Self) -> bool {
        (0..3).any(|i| self.min[i] > b.max[i] || b.min[i] > self.max[i])
    }
}

struct Solid {
    center: V,
    half: V,
    axes: [V; 3],
    bounds: Bounds,
}

impl Solid {
    fn new(row: &[f64], origin: V, yaw: Q, grow: f64) -> Self {
        let center = add(origin, apply(yaw, vec3(row)));
        let half = vec3(&row[3..]);
        let q = row[6..10].try_into().unwrap();
        let axes = [X, Y, Z].map(|a| apply(yaw, apply(q, a)));
        let radius = [X, Y, Z].map(|a| projection(half, axes, a) + grow);
        Self {
            center,
            half: add(half, [grow; 3]),
            axes,
            bounds: Bounds {
                min: sub(center, radius),
                max: add(center, radius),
            },
        }
    }
    fn overlaps(&self, b: &Self) -> bool {
        if self.bounds.apart(&b.bounds) {
            return false;
        }
        let d = sub(b.center, self.center);
        let separates = |axis: V| {
            dot(axis, axis) >= 1e-18
                && dot(d, axis).abs()
                    > projection(self.half, self.axes, axis) + projection(b.half, b.axes, axis)
        };
        // Six face normals and nine edge cross products.
        !self.axes.into_iter().any(separates)
            && !b.axes.into_iter().any(separates)
            && !self
                .axes
                .iter()
                .any(|&a| b.axes.iter().any(|&c| separates(cross(a, c))))
    }
}

fn projection(half: V, axes: [V; 3], axis: V) -> f64 {
    half[0] * dot(axes[0], axis).abs()
        + half[1] * dot(axes[1], axis).abs()
        + half[2] * dot(axes[2], axis).abs()
}
fn yaw(angle: f64) -> Q {
    let (s, c) = (angle * 0.5).sin_cos();
    [0., s, 0., c]
}

/// One row per pose group followed by the local solids it owns. All solids
/// of a coarse group describe the same stretch and need only one refinement.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn clash_groups(groups: usize) -> *const f64 {
    run(|data, out| group_hits(data, groups, out))
}

pub fn group_hits(data: &[f64], groups: usize, out: &mut Vec<f64>) {
    let origin = vec3(data);
    let q = yaw(data[3]);
    let mut rest = &data[4..];
    let mut bounds = Bounds::empty();
    let mut arm = Vec::new();
    let mut spans = Vec::with_capacity(groups);
    for _ in 0..groups {
        let count = rest[0] as usize;
        let grow = if rest[1] > FINE { rest[1] } else { 0. };
        let (boxes, tail) = rest[2..].split_at(count * 10);
        rest = tail;
        let start = arm.len();
        arm.reserve(count);
        for row in boxes.as_chunks::<10>().0 {
            let solid = Solid::new(row, origin, q, grow);
            bounds.include(&solid.bounds);
            arm.push(solid);
        }
        spans.push((start..arm.len(), grow));
    }
    let near: Vec<_> = rest
        .as_chunks::<14>()
        .0
        .iter()
        .enumerate()
        .filter_map(|(i, o)| {
            let b = Solid::new(o, vec3(&o[10..]), yaw(o[13]), 0.);
            (!bounds.apart(&b.bounds)).then_some((i, b))
        })
        .collect();
    if near.is_empty() {
        return;
    }
    for (group, (span, grow)) in spans.into_iter().enumerate() {
        'links: for (link, s) in arm[span].iter().enumerate() {
            for (other, b) in &near {
                if !s.overlaps(b) {
                    continue;
                }
                if grow > 0. {
                    let samples = (grow / FINE).ceil().min(MAX_SAMPLES);
                    out.extend([group as f64, link as f64, -samples]);
                    break 'links;
                }
                out.extend([group as f64, link as f64, *other as f64]);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_refinement_per_stretch_but_every_exact_box_is_reported() {
        let row = [0., 0., 0., 0.1, 0.1, 0.1, 0., 0., 0., 1.];
        let mut data = vec![0.; 4];
        for grow in [0.25, 0.25, 0.] {
            data.extend([2., grow]);
            data.extend(row);
            data.extend(row);
        }
        for _ in 0..2 {
            data.extend(row);
            data.extend([0.; 4]);
        }
        let mut pairs = vec![];
        group_hits(&data, 3, &mut pairs);
        assert_eq!(
            pairs,
            [
                0., 0., -13., 1., 0., -13., 2., 0., 0., 2., 0., 1., 2., 1., 0., 2., 1., 1.
            ]
        );
    }

    #[test]
    fn bounds_only_cull_distant_boxes() {
        let row = [0., 0., 0., 1., 0.1, 0.1, 0., 0., 0., 1.];
        let q = yaw(std::f64::consts::FRAC_PI_4);
        let a = Solid::new(&row, [0.; 3], q, 0.);
        let b = Solid::new(&row, [0.25, 0., 0.25], q, 0.);
        assert!(!a.bounds.apart(&b.bounds));
        assert!(!a.overlaps(&b));
        assert!(Solid::new(&row, [0.; 3], q, 0.2).overlaps(&b));
    }
    #[test]
    fn fastest_interval_bounds_a_variable_rate_path() {
        assert_eq!(sweep(&[-1.], &[0., 100., 500.]), 0.8)
    }
}
