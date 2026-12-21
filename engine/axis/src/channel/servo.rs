//! A rig samples each servo once after its part has issued the tick's
//! commands. PLC channels can resample a scan, so they also keep a baseline.
use super::{
    Axis, HALT, IN_ERROR, INVALID_TARGET, Input, Limits, MOVE_ABSOLUTE, Mode, NOT_POWERED,
    POWER_OFF, POWER_ON, RESET, State, VecDeque,
};

#[derive(Clone)]
pub struct Servo {
    axis: Axis,
    limits: Limits,
    speed: f64,
    acceleration: f64,
    tolerance: f64,
}

impl Servo {
    pub fn new(
        position: f64,
        min: f64,
        max: f64,
        speed: f64,
        acceleration: f64,
        deceleration: f64,
        tolerance: f64,
    ) -> Result<Self, &'static str> {
        if !position.is_finite()
            || !min.is_finite()
            || !max.is_finite()
            || !(min..=max).contains(&position)
            || [speed, acceleration, deceleration, tolerance]
                .into_iter()
                .any(|v| !v.is_finite() || v <= 0.)
        {
            return Err("Invalid linear servo limits");
        }
        let mut axis = Axis::default();
        axis.point.x = position;
        Ok(Self {
            axis,
            limits: Limits::new(true, max, min, deceleration),
            speed,
            acceleration,
            tolerance,
        })
    }

    pub fn position(&self) -> f64 {
        self.axis.point.x
    }
    pub fn done(&self, id: i32) -> bool {
        id > 0 && self.axis.done == id
    }
    pub fn fault(&self) -> bool {
        self.axis.state == State::ErrorStop
    }
    pub fn following(&self) -> bool {
        self.axis.state == State::Continuous
    }

    fn issue(&mut self, input: Input) -> i32 {
        // The rig issues only unbuffered commands.
        self.axis.command(input, &mut VecDeque::new())
    }
    pub fn power(&mut self, on: bool) {
        self.issue(Input {
            cmd: if on { POWER_ON } else { POWER_OFF },
            ..Default::default()
        });
    }
    pub fn reset(&mut self) {
        self.issue(Input {
            cmd: RESET,
            ..Default::default()
        });
    }
    pub fn halt(&mut self) {
        self.issue(Input {
            cmd: HALT,
            dec: self.limits.dec,
            ..Default::default()
        });
    }
    pub fn move_absolute(&mut self, position: f64, speed: f64, acceleration: f64) -> i32 {
        // The channel must see invalid dynamics. f64::min would turn a NaN
        // into a valid full-speed command.
        let cap = |limit| {
            if acceleration.is_finite() {
                acceleration.min(limit)
            } else {
                acceleration
            }
        };
        self.issue(Input {
            cmd: MOVE_ABSOLUTE,
            position,
            velocity: speed.abs().clamp(0., self.speed),
            acc: cap(self.acceleration),
            dec: cap(self.limits.dec),
            buffered: false,
        })
    }
    pub fn follow(&mut self, target: f64) -> i32 {
        if !self.axis.powered {
            return -NOT_POWERED;
        }
        if self.fault() {
            return -IN_ERROR;
        }
        if !target.is_finite() {
            return -INVALID_TARGET;
        }
        if !self.following() {
            self.axis.accept();
            self.axis.mode = Mode::Idle;
            self.axis.state = State::Continuous;
        }
        self.axis.goal = target.clamp(self.limits.lo, self.limits.hi);
        self.axis.id
    }
    pub fn step(&mut self, dt: f64) {
        if !self.following() {
            self.axis.step(dt, self.limits, &VecDeque::new());
        } else if dt > 0. {
            // A streamed target can change every tick. Clamp travel to the
            // servo speed and preserve the resulting velocity for Halt.
            let cap = dt * self.speed;
            let point = &mut self.axis.point;
            let delta = (self.axis.goal - point.x).clamp(-cap, cap);
            point.v = delta / dt;
            point.x += delta;
            if (self.axis.goal - point.x).abs() <= self.tolerance {
                point.x = self.axis.goal;
            }
        }
    }
}
