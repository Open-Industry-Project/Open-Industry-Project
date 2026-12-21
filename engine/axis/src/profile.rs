//! The PLC channel samples a trapezoid at elapsed time from its initial
//! position and velocity. A reversal can add an initial braking phase.

use serde::{Deserialize, Serialize};

#[derive(Default, Clone, Copy, Serialize, Deserialize)]
pub(super) struct Sample {
    pub x: f64,
    pub v: f64,
}

#[derive(Default, Clone, Copy, Serialize, Deserialize)]
struct Phase {
    acceleration: f64,
    seconds: f64,
}

#[derive(Default, Clone, Copy, Serialize, Deserialize)]
pub(super) struct Profile {
    start: Sample,
    phases: [Phase; 4],
    used: usize,
    elapsed: f64,
}

impl Profile {
    pub fn valid(&self) -> bool {
        self.used <= self.phases.len()
    }

    fn phase(&mut self, acceleration: f64, seconds: f64) {
        self.phases[self.used] = Phase {
            acceleration,
            seconds,
        };
        self.used += 1;
    }

    pub fn brake(start: Sample, dec: f64) -> Self {
        let mut plan = Self {
            start,
            ..Self::default()
        };
        if start.v != 0. {
            plan.phase(-start.v.signum() * dec, start.v.abs() / dec);
        }
        plan
    }

    pub fn velocity(start: Sample, target: f64, acc: f64, dec: f64) -> Self {
        let mut plan = Self {
            start,
            ..Self::default()
        };
        let mut v = start.v;
        if v != 0. && (target == 0. || v.signum() != target.signum()) {
            plan = Self::brake(start, dec);
            v = 0.;
        }
        if target != v {
            let rate = if target.abs() > v.abs() { acc } else { dec };
            plan.phase((target - v).signum() * rate, (target - v).abs() / rate);
        }
        plan.phase(0., f64::INFINITY);
        plan
    }

    pub fn position(start: Sample, goal: f64, speed: f64, acc: f64, dec: f64) -> Self {
        let mut plan = Self {
            start,
            ..Self::default()
        };
        let mut delta = goal - start.x;
        let mut direction = if delta != 0. {
            delta.signum()
        } else {
            start.v.signum()
        };
        let mut v = start.v * direction;
        if v < 0. || v * v / (2. * dec) > delta.abs() * (1. + 1e-12) + 1e-12 {
            // Brake when moving away or unable to stop before the goal.
            plan = Self::brake(start, dec);
            delta = goal - (start.x + start.v * (start.v.abs() / dec) / 2.);
            direction = delta.signum();
            v = 0.;
        }
        let distance = delta.abs();
        if distance == 0. {
            return plan;
        }
        let (peak, first) = if v > speed {
            plan.phase(-direction * dec, (v - speed) / dec);
            (speed, (v * v - speed * speed) / (2. * dec))
        } else {
            let peak = ((2. * acc * dec * distance + dec * v * v) / (acc + dec))
                .sqrt()
                .min(speed);
            if peak > v {
                plan.phase(direction * acc, (peak - v) / acc);
            }
            (peak, (peak * peak - v * v) / (2. * acc))
        };
        let cruise = distance - first - peak * peak / (2. * dec);
        if cruise > 0. && peak > 0. {
            plan.phase(0., cruise / peak);
        }
        if peak > 0. {
            plan.phase(-direction * dec, peak / dec);
        }
        plan
    }

    pub fn advance(&mut self, dt: f64) -> (Sample, bool) {
        self.elapsed += dt;
        let mut left = self.elapsed;
        let mut point = self.start;
        for &Phase {
            acceleration: a,
            seconds,
        } in &self.phases[..self.used]
        {
            if seconds == f64::INFINITY {
                point.x += point.v * left;
                return (point, true);
            }
            let t = left.min(seconds);
            if t != 0. {
                point.x = point.x + point.v * t + 0.5 * a * t * t;
                point.v += a * t;
            }
            left -= t;
            if left <= 0. && t < seconds {
                return (point, false);
            }
        }
        (point, true)
    }

    pub fn finish(&mut self) {
        self.used = 0;
    }
}
