//! Damped least squares in native joint units. Each iteration reads positions
//! and axes from the same rig pose buffer the simulator draws.
use crate::math::*;
use std::f64::consts::PI;

const WEIGHT: f64 = 0.25; // metres per radian of orientation error
const TOL: [f64; 2] = [1e-4, 1e-4];

#[derive(Default, Copy, Clone, bytemuck::Zeroable, bytemuck::Pod)]
#[repr(C)]
pub struct Pose {
    pub pos: V,
    pub q: Q,
}

#[derive(Copy, Clone)]
pub struct Joint {
    pub link: usize,
    pub axis: V,
    pub turn: bool,
    pub min: f64,
    pub max: f64,
}

impl Joint {
    pub fn units(&self) -> f64 {
        if self.turn { 180. / PI } else { 1000. }
    }
    fn limit(&self, x: f64) -> f64 {
        x.max(self.min).min(self.max)
    }
}

#[derive(Copy, Clone)]
pub struct Axis {
    pub link: usize,
    pub axis: V,
    pub toward: V,
}
impl Axis {
    pub fn new(link: usize, axis: V, toward: V) -> Self {
        Self {
            link,
            axis,
            toward: unit(toward),
        }
    }
    fn at(self, poses: &[Pose]) -> Option<V> {
        Some(unit(apply(poses.get(self.link)?.q, self.axis)))
    }
}

#[derive(Copy, Clone)]
pub struct Goal {
    pub target: V,
    pub approach: Option<Axis>,
    pub face: Option<Axis>,
    pub tolerance: [f64; 2],
}

pub struct Solution {
    pub values: Vec<f64>,
    pub seed: usize,
    pub miss: f64,
    pub turn: f64,
}

impl Solution {
    fn score(&self) -> f64 {
        self.miss + self.turn * WEIGHT
    }
    pub fn reached(&self) -> bool {
        self.miss < 0.002 && self.turn < PI / 180.
    }
}

#[derive(Clone)]
pub struct Arm<F = fn(usize, &[f64], &mut [Pose])> {
    pub joints: Vec<Joint>,
    pub end: usize,
    pub scale: f64,
    pub poses: Vec<Pose>,
    pub forward: F,
}

// Jᵀ (J Jᵀ + λ² I)⁻¹ e. Partial pivoting keeps the tiny system stable
// when the arm straightens and axes become parallel.
pub fn damped(j: &[f64], mut y: [f64; 6], m: usize, out: &mut [f64], damping: f64) {
    let n = out.len();
    let mut a = [[0.; 6]; 6];
    for r in 0..m {
        for c in 0..=r {
            let mut s = if c == r { damping * damping } else { 0. };
            for k in 0..n {
                s += j[r * n + k] * j[c * n + k]
            }
            a[r][c] = s;
            a[c][r] = s;
        }
    }
    for col in 0..m {
        let mut pivot = col;
        for r in col + 1..m {
            if a[r][col].abs() > a[pivot][col].abs() {
                pivot = r
            }
        }
        a.swap(col, pivot);
        y.swap(col, pivot);
        let row = a[col];
        for r in col + 1..m {
            let f = a[r][col] / row[col];
            for (v, p) in a[r][col..m].iter_mut().zip(&row[col..m]) {
                *v -= f * p
            }
            y[r] -= f * y[col];
        }
    }
    for r in (0..m).rev() {
        let mut s = y[r];
        for (p, v) in a[r][r + 1..m].iter().zip(&y[r + 1..m]) {
            s -= p * v
        }
        y[r] = s / a[r][r];
    }
    for (k, v) in out.iter_mut().enumerate() {
        *v = (0..m).map(|r| j[r * n + k] * y[r]).sum()
    }
}

impl<F: FnMut(usize, &[f64], &mut [Pose])> Arm<F> {
    pub fn solve(&mut self, goal: Goal, values: Vec<f64>, seed: usize) -> Solution {
        let n = self.joints.len();
        let m = if goal.approach.is_some() || goal.face.is_some() {
            6
        } else {
            3
        };
        let mut result = Solution {
            values,
            seed,
            miss: f64::INFINITY,
            turn: 0.,
        };
        let mut jac = vec![0.; n * m];
        let mut dq = vec![0.; n];
        for iter in 0..=300 {
            (self.forward)(seed, &result.values, &mut self.poses);
            let Some(end) = self.poses.get(self.end) else {
                result.turn = PI;
                break;
            };
            let err = sub(goal.target, end.pos);
            result.miss = len(err);
            result.turn = 0.;
            let mut e = [0.; 6];
            e[..3].copy_from_slice(&err);
            let mut approach = None;
            for constraint in [goal.approach, goal.face].into_iter().flatten() {
                let Some(a) = constraint.at(&self.poses) else {
                    result.turn = PI;
                    return result;
                };
                let normal = cross(a, constraint.toward);
                let angle = libm::atan2(len(normal), dot(a, constraint.toward));
                result.turn = result.turn.max(angle);
                // At a half-turn the cross product vanishes. Turn the face
                // around the tool's approach to keep its direction.
                let axis = if len(normal) > 1e-9 {
                    unit(normal)
                } else {
                    perpendicular(a, approach)
                };
                for (v, d) in e[3..].iter_mut().zip(axis) {
                    *v += d * angle * WEIGHT
                }
                approach.get_or_insert(a);
            }
            if (result.miss < goal.tolerance[0] && result.turn < goal.tolerance[1])
                || iter == 300
                || n == 0
            {
                break;
            }
            for (k, joint) in self.joints.iter().enumerate() {
                let Some(p) = self.poses.get(joint.link) else {
                    continue;
                };
                let axis = unit(apply(p.q, joint.axis));
                let delta = if joint.turn {
                    if m == 6 {
                        // Leave rotation about a single constrained axis free.
                        let turn = if goal.face.is_some() {
                            axis
                        } else {
                            let a = approach.unwrap();
                            sub(axis, scale(a, dot(axis, a)))
                        };
                        for r in 0..3 {
                            jac[(r + 3) * n + k] = turn[r] * WEIGHT
                        }
                    }
                    cross(axis, sub(end.pos, p.pos))
                } else {
                    scale(axis, self.scale)
                };
                for r in 0..3 {
                    jac[r * n + k] = delta[r]
                }
            }
            damped(&jac, e, m, &mut dq, 0.02);
            let largest = dq.iter().map(|x| x.abs()).fold(0.2, f64::max);
            let step = 0.2 / largest;
            for ((x, joint), d) in result.values.iter_mut().zip(&self.joints).zip(&dq) {
                *x = joint.limit(*x + d * step)
            }
        }
        result
    }

    // Swing about the base to avoid cutting through it. A joint limit
    // on a large swing can make the longer way round the only solution.
    pub fn keeping(&mut self, goal: Goal, start: &[f64], step_length: f64) -> Solution {
        (self.forward)(0, start, &mut self.poses);
        let Some(&from) = self.poses.get(self.end) else {
            return self.solve(goal, start.to_vec(), 0);
        };
        let a0 = goal.approach.and_then(|a| a.at(&self.poses));
        let f0 = goal.face.and_then(|a| a.at(&self.poses));
        let swing = self.joints.first().filter(|j| j.turn).and_then(|j| {
            let p = self.poses.get(j.link)?;
            let axis = unit(apply(p.q, j.axis));
            let around = |point| {
                let d = sub(point, p.pos);
                let h = dot(d, axis);
                let radial = sub(d, scale(axis, h));
                (h, len(radial), unit(radial))
            };
            let (h0, r0, d0) = around(from.pos);
            let (h1, r1, d1) = around(goal.target);
            let angle = libm::atan2(dot(cross(d0, d1), axis), dot(d0, d1));
            (r0 > 1e-3 && r1 > 1e-3).then_some((axis, p.pos, h0, r0, d0, h1, r1, angle))
        });
        let mut walk = |angle: f64| {
            let distance = match swing {
                Some((_, _, h0, r0, _, h1, r1, _)) => len([angle * r0.max(r1), r1 - r0, h1 - h0]),
                None => len(sub(goal.target, from.pos)),
            };
            let steps = if step_length > 0. {
                (distance / step_length).ceil().clamp(2., 24.) as usize
            } else {
                24
            };
            let mut values = start.to_vec();
            for k in 1..steps {
                let t = k as f64 / steps as f64;
                let spun = |v| match swing {
                    Some((axis, ..)) => rotate(v, axis, angle * t),
                    None => v,
                };
                let mut next = goal;
                next.target = match swing {
                    Some((axis, p, h0, r0, d0, h1, r1, _)) => add(
                        add(p, scale(axis, mix(h0, h1, t))),
                        scale(spun(d0), mix(r0, r1, t)),
                    ),
                    None => add(from.pos, scale(sub(goal.target, from.pos), t)),
                };
                if let (Some(a), Some(v)) = (&mut next.approach, a0) {
                    a.toward = turn_toward(spun(v), a.toward, t, None)
                }
                if let (Some(f), Some(v)) = (&mut next.face, f0) {
                    f.toward = turn_toward(spun(v), f.toward, t, next.approach.map(|a| a.toward))
                }
                values = self.solve(next, values, 0).values;
            }
            self.solve(
                Goal {
                    tolerance: TOL,
                    ..goal
                },
                values,
                0,
            )
        };
        let angle = swing.map_or(0., |s| s.7);
        let best = walk(angle);
        if !best.reached() && angle.abs() > PI / 2. {
            let other = walk(angle - angle.signum() * 2. * PI);
            if other.score() < best.score() {
                return other;
            }
        }
        best
    }

    // Base-two van der Corput samples, deterministic across imports and runs.
    fn spread(&self, k: usize) -> Vec<f64> {
        let start = k * self.joints.len();
        self.joints
            .iter()
            .enumerate()
            .map(|(i, j)| {
                let v = ((start + i + 1) as u32).reverse_bits() as f64 / 4294967296.;
                mix(j.min, j.max, 0.1 + 0.8 * v)
            })
            .collect()
    }

    pub fn search(&mut self, goal: Goal, starts: &[f64], count: usize) -> Solution {
        let n = self.joints.len();
        let first = if count > 0 {
            starts[..n].to_vec()
        } else {
            vec![0.; n]
        };
        let distance = |s: &Solution| {
            s.values
                .iter()
                .zip(&first)
                .map(|(x, y)| (x - y) * (x - y))
                .sum::<f64>()
        };
        let mut best = None;
        for k in 0..count + 16 {
            let result = if k < count {
                self.solve(goal, starts[k * n..][..n].to_vec(), k)
            } else {
                self.solve(goal, self.spread(k - count), 0)
            };
            if count > 0 && k == 0 && result.reached() {
                return result;
            }
            if best.as_ref().is_none_or(|b: &Solution| {
                if result.reached() {
                    !b.reached() || distance(&result) < distance(b)
                } else {
                    !b.reached() && result.score() < b.score()
                }
            }) {
                best = Some(result)
            }
        }
        best.unwrap()
    }

    pub fn ready(&mut self, mut goal: Goal) -> Option<Solution> {
        let n = self.joints.len();
        if n < 3 || self.joints.iter().any(|j| !j.turn) {
            return None;
        }
        let zero: Vec<_> = self.joints.iter().map(|j| j.limit(0.)).collect();
        (self.forward)(0, &zero, &mut self.poses);
        let base = self.poses.get(self.joints[0].link)?.pos;
        let mut length = 0.;
        let mut prev = base;
        for link in self.joints.iter().map(|j| j.link).chain([self.end]) {
            let point = self.poses.get(link)?.pos;
            length += len(sub(point, prev));
            prev = point;
        }
        goal.target = add(base, [0.4 * length, 0.15 * length, 0.]);
        goal.approach.as_mut()?.toward = scale(Y, -1.);
        let elbow = |arm: &Self| {
            arm.joints[1..n - 1]
                .iter()
                .map(|j| arm.poses[j.link].pos[1])
                .fold(f64::NEG_INFINITY, f64::max)
        };
        let spread = |s: &Solution| s.values.iter().map(|x| x * x).sum::<f64>();
        let mut candidates = vec![];
        let mut top = f64::NEG_INFINITY;
        for k in 0..=48 {
            let seed = if k == 0 {
                zero.clone()
            } else {
                self.spread(k - 1)
            };
            let s = self.solve(goal, seed, 0);
            if s.reached() {
                let h = elbow(self);
                top = top.max(h);
                candidates.push((s, h))
            }
        }
        let mut best = candidates
            .into_iter()
            .filter(|(_, h)| *h > top - 0.02)
            .map(|(s, _)| s)
            .min_by(|a, b| spread(a).total_cmp(&spread(b)))?;
        // A redundant axis can move closer to zero at the same grip pose.
        for _ in 0..4 {
            let s = self.solve(goal, best.values.iter().map(|x| x * 0.5).collect(), 0);
            if !s.reached() || elbow(self) < top - 0.02 || spread(&s) >= spread(&best) {
                break;
            }
            best = s;
        }
        Some(best)
    }
}
