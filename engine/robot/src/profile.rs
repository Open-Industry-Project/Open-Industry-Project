//! One scalar profile per move. A via point hands off early while previous
//! moves finish as tails. Line speeds are millimetres per second.
use crate::path::row_at;

pub fn landing([lo, hi, turn, from, to]: [f64; 5]) -> f64 {
    let inside = |v| v >= lo && v <= hi;
    if inside(to) {
        return to;
    }
    if turn != 0. {
        let mut d = ((to - from + 180.) % 360.) - 180.;
        if d < -180. {
            d += 360.
        }
        if inside(from + d) {
            return from + d;
        }
    }
    to.max(lo).min(hi)
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn land() -> *const f64 {
    crate::run(|data, out| out.extend(data.as_chunks::<5>().0.iter().copied().map(landing)))
}

#[derive(Clone, Default)]
struct Segment {
    from: Vec<f64>,
    span: Vec<f64>,
    rows: Vec<f64>,
    rate: Vec<f64>,
    length: f64,
    progress: f64,
    velocity: f64,
    scale: f64,
}
impl Segment {
    fn new(from: &[f64], data: &[f64], scale: f64, length: f64) -> Self {
        let n = from.len();
        let (goal, rate, rows) = if length < 0. {
            (data, &[][..], &[][..])
        } else {
            let (rate, rows) = data.split_at(n);
            (&rows[rows.len() - n..], rate, rows)
        };
        let span: Vec<_> = goal.iter().zip(from).map(|(g, f)| g - f).collect();
        Self {
            length: if length < 0. {
                span.iter().map(|x| x.abs()).fold(0., f64::max)
            } else {
                length
            },
            from: from.to_vec(),
            span,
            scale,
            rows: rows.to_vec(),
            rate: rate.to_vec(),
            ..Self::default()
        }
    }

    fn line(&self) -> bool {
        !self.rows.is_empty()
    }
    fn moving(&self) -> bool {
        self.progress < self.length
    }
    fn fraction(&self) -> f64 {
        if self.length > 1e-6 {
            self.progress / self.length
        } else {
            1.
        }
    }

    fn limit(&self, own: &[f64], all: f64, line: f64) -> f64 {
        if !self.line() && (own.is_empty() || self.length <= 0.) {
            return all;
        }
        let mut best = if self.line() { line } else { f64::INFINITY };
        for (i, span) in self.span.iter().enumerate() {
            let v = own.get(i).copied().filter(|x| *x > 0.).unwrap_or(all);
            if self.line() {
                if self.rate[i] > 0. {
                    best = best.min(v / self.rate[i])
                }
            } else if span.abs() > 0. {
                best = best.min(v * self.length / span.abs())
            }
        }
        if best.is_finite() { best } else { all }
    }

    fn advance(&mut self, dt: f64, speed: f64, accel: f64) {
        // Account for the distance covered in the braking tick itself.
        let h = accel * dt / 2.;
        let stop = (h * h + 2. * accel * (self.length - self.progress).max(0.)).sqrt() - h;
        let goal = speed.min(stop);
        let step = (accel * dt).abs();
        if goal.is_finite() && step.is_finite() {
            let d = goal - self.velocity;
            if d > step {
                self.velocity += step
            } else if d < -step {
                self.velocity -= step
            } else {
                self.velocity = goal
            }
        }
        self.progress += self.velocity * dt;
        if self.progress >= self.length {
            self.progress = self.length;
            self.velocity = 0.
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Motion {
    pub endpoint: Vec<f64>,
    active: Segment,
    tails: Vec<Segment>,
    scratch: Vec<f64>,
}
impl Motion {
    /// Keep solved rows and the exact span of each overlapping move. Recomputing
    /// spans from rounded endpoints can change the next velocity sample.
    pub fn capture(&self, out: &mut Vec<f64>) {
        out.extend(&self.endpoint);
        out.push(self.tails.len() as f64);
        for seg in std::iter::once(&self.active).chain(&self.tails) {
            out.extend([
                seg.length,
                seg.progress,
                seg.velocity,
                seg.scale,
                seg.rows.len() as f64,
            ]);
            out.extend(&seg.from);
            out.extend(&seg.span);
            out.extend(&seg.rate);
            out.extend(&seg.rows);
        }
    }

    pub fn restore(data: &[f64], n: usize) -> Option<Self> {
        let (endpoint, data) = data.split_at_checked(n)?;
        let (&count, mut data) = data.split_first()?;
        let mut read = || {
            let (&[length, progress, velocity, scale, size], rest) = data.split_first_chunk()?;
            let (from, rest) = rest.split_at_checked(n)?;
            let (span, rest) = rest.split_at_checked(n)?;
            let (rate, rest) = rest.split_at_checked(if size == 0. { 0 } else { n })?;
            let (rows, rest) = rest.split_at_checked(size as usize)?;
            if !rows.is_empty() && (n == 0 || !rows.len().is_multiple_of(n)) {
                return None;
            }
            data = rest;
            Some(Segment {
                from: from.to_vec(),
                span: span.to_vec(),
                rate: rate.to_vec(),
                rows: rows.to_vec(),
                length,
                progress,
                velocity,
                scale,
            })
        };
        let active = read()?;
        let mut tails = Vec::new();
        for _ in 0..count as usize {
            tails.push(read()?);
        }
        data.is_empty().then(|| Self {
            endpoint: endpoint.to_vec(),
            active,
            tails,
            scratch: Vec::new(),
        })
    }

    pub fn reset(&mut self, pose: &[f64]) {
        self.endpoint.clear();
        self.endpoint.extend(pose);
        self.active = Segment::new(pose, pose, 1., -1.);
        self.tails.clear();
    }

    /// A blend starts at the previous endpoint while the old segment runs out.
    pub fn start(&mut self, data: &[f64], scale: f64, length: f64) {
        let next = Segment::new(&self.endpoint, data, scale, length);
        self.endpoint.clear();
        self.endpoint
            .extend(next.from.iter().zip(&next.span).map(|(x, d)| x + d));
        let old = std::mem::replace(&mut self.active, next);
        if old.moving() {
            self.tails.push(old)
        }
    }

    pub fn over(&self, via: bool, blend: f64, line_blend: f64) -> bool {
        let s = &self.active;
        if !via {
            return !s.moving() && self.tails.is_empty();
        }
        let window = if s.line() { line_blend } else { blend };
        s.length - s.progress <= window.min(s.length / 3.)
    }

    pub fn tick(&mut self, control: Control, out: &mut Vec<f64>) {
        out.clear();
        let Control {
            enabled,
            dt,
            speed,
            accel,
            line_speed,
            speeds,
            accels,
        } = control;
        let active = &mut self.active;
        let cap = active.limit(speeds, speed, line_speed);
        let mixed = active.line() || self.tails.iter().any(Segment::line);
        let mut used = 0.;
        for tail in &mut self.tails {
            let limit = tail.limit(speeds, speed, line_speed);
            let max = if enabled { limit * tail.scale } else { 0. };
            tail.advance(dt, max, tail.limit(accels, accel, f64::INFINITY));
            // Convert tails to fractions of their own cap when units differ.
            if !mixed {
                used += tail.velocity
            } else if limit > 0. {
                used += tail.velocity / limit * cap
            }
        }
        let max = if enabled {
            (cap * active.scale - used).max(0.)
        } else {
            0.
        };
        active.advance(dt, max, active.limit(accels, accel, f64::INFINITY));
        let t = active.fraction();
        let n = active.from.len();
        if active.line() {
            out.resize(n, 0.);
            row_at(&active.rows, t, out);
        } else {
            out.extend(active.from.iter().zip(&active.span).map(|(f, d)| f + d * t))
        }
        for tail in &self.tails {
            let u = tail.fraction();
            if tail.line() {
                self.scratch.resize(n, 0.);
                row_at(&tail.rows, u, &mut self.scratch);
                for (i, v) in out.iter_mut().enumerate() {
                    *v = *v + self.scratch[i] - (tail.from[i] + tail.span[i])
                }
            } else {
                for (v, d) in out.iter_mut().zip(&tail.span) {
                    *v += d * (u - 1.)
                }
            }
        }
        self.tails.retain(Segment::moving)
    }
}

pub(super) struct Control<'a> {
    pub enabled: bool,
    pub dt: f64,
    pub speed: f64,
    pub accel: f64,
    pub line_speed: f64,
    pub speeds: &'a [f64],
    pub accels: &'a [f64],
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_blended_line_keeps_its_solved_rows_and_velocity() {
        let control = || Control {
            enabled: true,
            dt: 0.01,
            speed: 100.,
            accel: 500.,
            line_speed: 120.,
            speeds: &[],
            accels: &[],
        };
        let mut source = Motion::default();
        source.reset(&[0.]);
        source.start(&[1., 0., 32., 72.], 0.8, 90.);
        let mut actual = Vec::new();
        let mut expected = Vec::new();
        for _ in 0..90 {
            source.tick(control(), &mut expected);
        }
        source.start(&[120.], 1., -1.);
        assert_eq!(source.tails.len(), 1);
        let mut saved = Vec::new();
        source.capture(&mut saved);
        let mut copy = Motion::restore(&saved, 1).unwrap();
        for _ in 0..120 {
            source.tick(control(), &mut expected);
            copy.tick(control(), &mut actual);
            assert_eq!(actual, expected);
        }
        assert_eq!(actual, [120.]);
    }

    #[test]
    fn a_taught_turn_uses_the_taught_branch_unless_out_of_range() {
        assert_eq!(landing([-360., 360., 1., 0., 350.]), 350.);
        assert_eq!(landing([-180., 180., 1., 0., 350.]), -10.);
        assert_eq!(landing([-180., 180., 0., 0., 350.]), 180.);
    }

    #[test]
    fn stop_brakes_every_tick_and_resume_reaches_the_same_end() {
        let mut s = Segment::new(&[0.], &[20.], 1., -1.);
        for _ in 0..10 {
            s.advance(0.01, 5., 10.)
        }
        let start = s.progress;
        for _ in 0..11 {
            s.advance(0.01, 0., 10.)
        }
        assert!(s.progress > start && s.progress < 20.);
        assert_eq!(s.velocity, 0.);
        for _ in 0..500 {
            s.advance(0.01, 5., 10.)
        }
        assert_eq!(s.progress, 20.);
        assert_eq!(s.velocity, 0.);
    }
}
