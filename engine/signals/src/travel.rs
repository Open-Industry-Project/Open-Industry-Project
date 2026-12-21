//! Conveyor encoders advance at the owning part's position in the step,
//! including ticks on which only the counter is active.

// Twelve twelfths of a pitch need not sum to exactly one.
const SLACK: f64 = 1e-9;

#[derive(Clone, Default)]
struct Counter {
    speed: f64,
    pitch: f64,
    odo: f64,
    since: f64,
    pulse: bool,
}

impl Counter {
    fn advance(&mut self, dt: f64) -> bool {
        self.since += self.speed.abs() * dt;
        self.pulse = self.since >= self.pitch * (1. - SLACK);
        if self.pulse {
            // Crossing several pitches in a single step gives one pulse.
            let pitches = (self.since / self.pitch + SLACK).floor().max(1.);
            self.since = (self.since - self.pitch * pitches).max(0.);
        }
        self.odo += self.speed * dt;
        self.pulse
    }
}

#[derive(Clone, Default)]
pub struct Travel {
    rows: Vec<Counter>,
    free: Vec<usize>,
}

signal_methods! {
    Travel, COUNTERS,

    fn travel_create(&mut self, odo: f64, since: f64, speed: f64, pitch: f64, pulse: bool) -> usize {
        let counter = Counter { odo, since, speed, pitch, pulse };
        if let Some(slot) = self.free.pop() {
            self.rows[slot] = counter;
            slot
        } else {
            self.rows.push(counter);
            self.rows.len() - 1
        }
    }

    fn travel_release(&mut self, slot: usize) {
        self.free.push(slot)
    }

    fn travel_stop(&mut self, slot: usize) {
        self.rows[slot].speed = 0.;
    }

    fn travel_advance(&mut self, slot: usize, dt: f64) -> bool {
        self.rows[slot].advance(dt)
    }

    fn travel_command(&mut self, slot: usize, dt: f64, speed: f64, pitch: f64) -> bool {
        let row = &mut self.rows[slot];
        row.speed = speed;
        row.pitch = pitch;
        row.advance(dt)
    }

    fn travel_speed(&mut self, slot: usize) -> f64 {
        self.rows[slot].speed
    }

    fn travel_pitch(&mut self, slot: usize) -> f64 {
        self.rows[slot].pitch
    }

    fn travel_odo(&mut self, slot: usize) -> f64 {
        self.rows[slot].odo
    }

    fn travel_since(&mut self, slot: usize) -> f64 {
        self.rows[slot].since
    }

    fn travel_pulse(&mut self, slot: usize) -> bool {
        self.rows[slot].pulse
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_the_pulse_then_advances_signed_distance() {
        let mut row = Counter {
            speed: -1.,
            pitch: 1.,
            odo: 2.25,
            since: 0.25,
            pulse: true,
        };
        assert!(row.pulse);
        assert!(!row.advance(0.5));
        assert!(row.advance(2.5));
        assert_eq!(row.odo, -0.75);
        assert_eq!(row.since, 0.25);
    }
}
