//! Flat transfers have one support plane. Two adjacent drives can
//! supply different friction impulses without a collision at the joint.
use super::Belt;

type Join = [f64; 3]; // distance from feed, traction, downstream speed

pub(super) struct Transfers<'a> {
    ends: &'a [f64],
    joins: &'a [Join],
    reversible: bool,
}

impl<'a> Transfers<'a> {
    pub(super) fn new(ends: &'a [f64], joins: &'a [Join], lanes: &[Belt]) -> Result<Self, usize> {
        let mut first = 0;
        let mut reversible = false;
        for (&end, lane) in ends.iter().zip(lanes) {
            let last = super::index(end)?;
            let mut prev = f64::NEG_INFINITY;
            for &[at, mu, speed] in joins.get(first..last).ok_or(0usize)? {
                if !at.is_finite()
                    || !(lane.end - lane.length < at && at < lane.end)
                    || at - prev < 2. * lane.hx - 1e-7
                    || !mu.is_finite()
                    || mu < 0.
                    || !speed.is_finite()
                {
                    return Err(0);
                }
                reversible |= speed < 0.;
                prev = at;
            }
            first = last;
        }
        if first != joins.len() {
            return Err(0);
        }
        Ok(Self {
            ends,
            joins,
            reversible,
        })
    }

    pub(super) fn reversing(&self, index: usize) -> bool {
        self.reversible && self.lane(index).iter().any(|j| j[2] < 0.)
    }

    pub(super) fn lane(&self, index: usize) -> &[Join] {
        if self.ends.is_empty() {
            return &[];
        }
        let start = if index == 0 {
            0
        } else {
            self.ends[index - 1] as usize
        };
        &self.joins[start..self.ends[index] as usize]
    }
}

#[derive(Clone, Copy)]
pub struct Traction {
    low: f64,
    high: f64,
    grip: f64,
    net: f64,
}

impl Traction {
    pub fn single(speed: f64, grip: f64) -> Self {
        Self {
            low: speed,
            high: speed,
            grip,
            net: 0.,
        }
    }

    // A group sliding across one joint has the same two sticking
    // speeds. Forces outside and between them add independently.
    pub fn combine(self, other: Self) -> Option<Self> {
        let low = self.low.min(other.low);
        let high = self.high.max(other.high);
        let net = |t: Self| {
            if t.high == low {
                Some(-t.grip)
            } else if t.low == high {
                Some(t.grip)
            } else if t.low == low && t.high == high {
                Some(t.net.max(-t.grip).min(t.grip))
            } else {
                None
            }
        };
        Some(Self {
            low,
            high,
            grip: self.grip + other.grip,
            net: net(self)? + net(other)?,
        })
    }

    pub fn split_stop(self) -> bool {
        (self.low == 0.) != (self.high == 0.)
    }

    pub fn limit(self, normal: f64) -> f64 {
        self.grip * normal
    }

    pub fn stopped(self) -> bool {
        self.low == 0. && self.high == 0.
    }

    // Outside the two surface speeds both drives pull in one direction.
    // Between them they oppose each other. Clamp to the impulse that
    // reaches either speed so a sticking contact can stay there.
    pub fn impulse(self, slip: f64, normal: f64, current: f64, inverse: f64) -> f64 {
        let limit = self.limit(normal);
        let low = current + (self.low - slip) * inverse;
        let target = if self.low == self.high {
            low
        } else {
            let high = current + (self.high - slip) * inverse;
            (self.net * normal).max(low).min(high)
        };
        target.min(limit).max(-limit)
    }

    /// Distance covered in a step that changes speed from `v0` to `v1`.
    /// Steady friction gives a slipping load the average of the two. A load
    /// that ends at a surface speed is gripped and moves with that surface.
    pub fn travel(self, v0: f64, v1: f64, dt: f64) -> f64 {
        let gripped = |speed: f64| (v1 - speed).abs() < 1e-6;
        if gripped(self.low) || gripped(self.high) {
            v1 * dt
        } else {
            (v0 + v1) * 0.5 * dt
        }
    }

    pub fn tangent(self, up: f64) -> Self {
        if up <= 0.42261827 {
            return Self::single(0., self.grip);
        }
        Self {
            low: -self.high * up,
            high: -self.low * up,
            grip: self.grip,
            net: -self.net,
        }
    }

    pub fn with_load(self, load: f64) -> Self {
        Self {
            grip: self.grip * load,
            net: self.net * load,
            ..self
        }
    }

    /// The right-hand surface carries a fraction of the footprint.
    pub fn across(
        speed: f64,
        mu: f64,
        other: f64,
        other_mu: f64,
        fraction: f64,
        aspect: f64,
    ) -> Self {
        let left = (1. - fraction) * mu;
        let right = fraction * other_mu;
        if speed == other {
            return Traction::single(speed, left + right);
        }
        // The pressure centre shifts by -hy * acceleration / gravity.
        // Solve for the net grip with that shift included. The loaded
        // side alone bounds the impulse even for a tall, narrow case.
        let direction = (other - speed).signum();
        let balance = 1. + direction * (mu + other_mu) * aspect / 2.;
        let net = direction * (right - left) / balance.max(1e-9);
        Traction {
            low: speed.min(other),
            high: speed.max(other),
            grip: left + right,
            net,
        }
    }
}

impl Belt {
    pub(super) fn traction(&self, joins: &[Join], s: f64) -> Traction {
        if joins.is_empty() {
            return Traction::single(self.speed, self.mu);
        }
        let i = joins.partition_point(|j| j[0] <= s - self.hx);
        let [_, mu, speed] = if i == 0 {
            [0., self.mu, self.speed]
        } else {
            joins[i - 1]
        };
        let Some(&[at, other_mu, other]) = joins.get(i) else {
            return Traction::single(speed, mu);
        };
        if at >= s + self.hx {
            return Traction::single(speed, mu);
        }
        let fraction = 0.5 + 0.5 * (s - at) / self.hx;
        Traction::across(speed, mu, other, other_mu, fraction, self.hy / self.hx)
    }
}
