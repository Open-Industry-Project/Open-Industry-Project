//! A straight move is solved once. Playback and clearance sample the same rows.
use crate::ik::*;
use crate::math::*;

pub fn offset(index: f64, [nx, nz, dx, dz, dy, turn]: [f64; 6]) -> V {
    let x = (index % nx) * dx;
    let z = ((index / nx).floor() % nz) * dz;
    let (s, c) = libm::sincos(turn);
    [
        c * x + s * z,
        (index / (nx * nz)).floor() * dy,
        -s * x + c * z,
    ]
}

pub fn row_at(rows: &[f64], u: f64, out: &mut [f64]) {
    let n = out.len();
    if n == 0 {
        return;
    }
    let count = rows.len() / n;
    if count <= 1 {
        out.copy_from_slice(rows);
        return;
    }
    let f = u.clamp(0., 1.) * (count - 1) as f64;
    let k = (f as usize).min(count - 2);
    for (i, v) in out.iter_mut().enumerate() {
        *v = mix(rows[k * n + i], rows[(k + 1) * n + i], f - k as f64);
    }
}

fn slerp(a: Q, b: Q, d: f64, t: f64) -> Q {
    let b = if d < 0. { b.map(|x| -x) } else { b };
    if d.abs() > 0.9995 {
        return q_unit(std::array::from_fn(|i| mix(a[i], b[i], t)));
    }
    let angle = libm::acos(d.abs());
    let left = libm::sin((1. - t) * angle) / libm::sin(angle);
    let right = libm::sin(t * angle) / libm::sin(angle);
    std::array::from_fn(|i| a[i] * left + b[i] * right)
}

pub struct Line {
    pub length: f64,
    pub rows: Vec<f64>,
    pub rate: Vec<f64>,
}
pub enum Failure {
    Missing,
    Reach {
        along: f64,
        stuck: Option<usize>,
        miss: f64,
        turn: f64,
    },
    Singular {
        along: f64,
        joint: usize,
        step: f64,
        spacing: f64,
    },
    Configuration {
        joint: usize,
        at: f64,
        want: f64,
    },
}
impl<F: FnMut(usize, &[f64], &mut [Pose])> Arm<F> {
    fn native(&self, row: &[f64]) -> Vec<f64> {
        row.iter()
            .zip(&self.joints)
            .map(|(x, j)| x / j.units())
            .collect()
    }
    fn tool(&mut self, values: &[f64], link: usize) -> Result<Pose, Failure> {
        (self.forward)(0, values, &mut self.poses);
        Ok(Pose {
            pos: self.poses.get(self.end).ok_or(Failure::Missing)?.pos,
            q: self.poses.get(link).ok_or(Failure::Missing)?.q,
        })
    }

    pub fn slot(&mut self, mut goal: Goal, row: &[f64]) -> Option<Solution> {
        let start = self.native(row);
        let tool = self
            .tool(&start, goal.approach.map_or(self.end, |a| a.link))
            .ok()?;
        goal.target = add(tool.pos, goal.target);
        if let Some(a) = &mut goal.approach {
            a.toward = unit(apply(tool.q, a.axis));
            goal.face = Some(Axis::new(a.link, X, apply(tool.q, X)));
        }
        goal.tolerance = [0.002, std::f64::consts::PI / 180.];
        let mut s = self.keeping(goal, &start, 0.1);
        for (x, j) in s.values.iter_mut().zip(&self.joints) {
            *x *= j.units()
        }
        Some(s)
    }

    pub fn line(&mut self, goal: Goal, from: &[f64], to: &[f64]) -> Result<Line, Failure> {
        let n = self.joints.len();
        let (link, point) = goal.approach.map_or((self.end, Z), |a| (a.link, a.axis));
        let hold = n >= 6 || goal.approach.is_some();
        let mut values = self.native(from);
        let a = self.tool(&values, link)?;
        let b = self.tool(&self.native(to), link)?;
        let span = sub(b.pos, a.pos);
        let d = a.q.iter().zip(b.q).map(|(x, y)| x * y).sum::<f64>();
        let turn = if hold {
            2. * libm::acos(d.abs().min(1.))
        } else {
            0.
        };
        // Count pure rotation as travel at a 100 mm radius.
        let length = len(span).max(turn * 0.1) * 1000.;
        let count = (length / 5.).ceil().clamp(1., 600.) as usize;
        let spacing = length / count as f64;
        let mut rows = Vec::with_capacity((count + 1) * n);
        rows.extend_from_slice(from);
        let mut rate = vec![0_f64; n];
        for k in 1..=count {
            let t = k as f64 / count as f64;
            let q = slerp(a.q, b.q, d, t);
            let next = Goal {
                target: add(a.pos, scale(span, t)),
                approach: hold.then(|| Axis::new(link, point, apply(q, point))),
                face: (n >= 6).then(|| Axis::new(link, X, apply(q, X))),
                ..goal
            };
            // Bias redundant axes toward their taught positions.
            for i in 0..n {
                values[i] += (to[i] - from[i]) / self.joints[i].units() / count as f64
            }
            let r = self.solve(next, values, 0);
            values = r.values;
            let along = (spacing * k as f64).round();
            if r.miss > 0.0005 || r.turn > 0.5_f64.to_radians() {
                let stuck = self
                    .joints
                    .iter()
                    .zip(&values)
                    .position(|(j, v)| *v <= j.min + 1e-6 || *v >= j.max - 1e-6);
                return Err(Failure::Reach {
                    along,
                    stuck,
                    miss: r.miss,
                    turn: r.turn,
                });
            }
            for i in 0..n {
                let v = values[i] * self.joints[i].units();
                let step = (v - rows[(k - 1) * n + i]).abs();
                if spacing > 0. {
                    let change = step / spacing;
                    if change > 2. {
                        return Err(Failure::Singular {
                            along,
                            joint: i,
                            step,
                            spacing,
                        });
                    }
                    rate[i] = rate[i].max(change)
                }
                rows.push(v)
            }
        }
        for (i, joint) in self.joints.iter().enumerate() {
            let at = rows[count * n + i];
            let want = to[i];
            let mut delta = at - want;
            if joint.turn {
                delta -= 360. * (delta / 360.).round()
            }
            if delta.abs() > 1. {
                return Err(Failure::Configuration { joint: i, at, want });
            }
            rows[count * n + i] = at - delta;
        }
        Ok(Line { length, rows, rate })
    }
}
