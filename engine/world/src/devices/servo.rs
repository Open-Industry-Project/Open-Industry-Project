//! A script's servo drive runs the same motion axis as the servo function
//! blocks. It reads its commands and feedback before the axis steps, so the
//! tags describe the position the previous step left.
use super::*;
use oip_axis::motion_axis::{AxisConfig, ModuloDirection, MotionAxis, MoveDynamics};

#[derive(Clone)]
pub(super) struct ServoDrive {
    joint: Field,
    axis: MotionAxis,
    velocity: bool,
    speed: f64,
    /// PLC units per joint unit, for positions and for speeds.
    scale: f64,
    speed_scale: f64,
    pub target: Target,
    /// The target and speed of the last accepted move.
    sent: Option<(f64, f64)>,
    report: Field,
    at_speed: Field,
    position: Field,
    arrived: Field,
}

/// Where a drive gets its target.
#[derive(Clone)]
pub(super) enum Target {
    Command,
    Signal(LocalPort),
    /// An output of the part's script that has no tag.
    Slot(usize),
}

impl Target {
    pub fn new(spec: &Value) -> Self {
        Self::field(spec, "target")
    }

    pub fn field(spec: &Value, field: &str) -> Self {
        if let Some(slot) = spec[format!("{field}Slot")].as_u64() {
            Self::Slot(slot as usize)
        } else if let Some(name) = spec[format!("{field}From")].as_str() {
            Self::Signal(LocalPort::new(name))
        } else {
            Self::Command
        }
    }

    /// The script runs after the drives, so a slot holds the preceding step's
    /// value, like a named signal.
    pub fn read(&self, command: Input, bus: &Bus, io: &LogicIo, outputs: &[f64]) -> f64 {
        match self {
            Self::Command if command.driven() => command.value(bus),
            Self::Command => f64::NAN,
            Self::Signal(local) => local.value(io),
            Self::Slot(slot) => outputs.get(*slot).copied().unwrap_or(f64::NAN),
        }
    }
}

fn dynamics(velocity: f64) -> MoveDynamics {
    MoveDynamics {
        velocity,
        accel: None,
        decel: None,
        buffered: false,
    }
}

impl ServoDrive {
    pub fn new(spec: &Value) -> Result<Self, String> {
        let p = &spec["motion"];
        let word = |name: &str| {
            p[name]
                .as_f64()
                .ok_or_else(|| format!("Missing servo setting {name}"))
        };
        let field = |name| Field::from(key(spec, name));
        Ok(Self {
            joint: field("servo"),
            axis: MotionAxis::new(
                AxisConfig {
                    min: word("min")?,
                    max: word("max")?,
                    max_velocity: word("maxVelocity")?,
                    max_accel: word("maxAccel")?,
                    max_decel: word("maxDecel")?,
                    limit_decel: word("limitDecel")?,
                    modulo: word("modulo")?,
                    tolerance: word("tolerance")?,
                    homing_ticks: word("homingTicks")? as u32,
                },
                word("position")?,
            ),
            velocity: spec["velocity"] == true,
            speed: number(&spec["speed"]),
            scale: number(&spec["scale"]),
            speed_scale: number(&spec["speedScale"]),
            target: Target::new(spec),
            sent: None,
            report: field("speedParam"),
            at_speed: field("atSpeedTag"),
            position: field("positionTag"),
            arrived: field("inPositionTag"),
        })
    }

    pub fn same_axis(&self, other: &Self) -> bool {
        self.joint.name == other.joint.name
            && self.velocity == other.velocity
            && self.axis.cfg == other.axis.cfg
    }

    /// Continue the motion another binding of this drive has under way.
    pub fn carry(&mut self, prior: &Self) {
        self.axis = prior.axis.clone();
        self.sent = prior.sent;
    }

    /// `command` is the run signal, or the target in PLC units. `speed` is the
    /// speed tag's value when one is named.
    pub fn tick(&mut self, command: f64, speed: Option<f64>, dt: f64, frame: &mut Frame) {
        let axis = &mut self.axis;
        let max = axis.cfg.max_velocity;
        let asked = speed.unwrap_or(self.speed);
        axis.power(true);
        if self.velocity {
            let run = command.is_finite() && command != 0. && asked.is_finite();
            let v = if run {
                (asked / self.speed_scale).clamp(-max, max)
            } else {
                0.
            };
            axis.move_velocity(v, dynamics(max));
            self.at_speed.set(
                &mut frame.tags,
                v != 0. && (axis.v - v).abs() <= v.abs() * 0.02,
            );
        } else {
            let v = max.min((asked / self.speed_scale).abs());
            let moving = !axis.in_position();
            let fresh = self
                .sent
                .is_none_or(|(at, rate)| at != command || (rate != v && moving));
            let target = command / self.scale;
            // A stop at a software limit would trip the axis, so a target past
            // one is held there. A wrapping axis has no ends.
            let goal = if axis.cfg.modulo > 0. {
                target
            } else {
                target.clamp(axis.cfg.min, axis.cfg.max)
            };
            // A refused move is sent again on the next step.
            if command.is_finite()
                && v > 0.
                && fresh
                && axis.move_absolute(goal, dynamics(v), ModuloDirection::Shortest) > 0
            {
                self.sent = Some((command, v));
            }
            self.position
                .set(&mut frame.tags, axis.position() * self.scale);
            let reached = self.sent.is_some_and(|(at, _)| at == command)
                && (goal - target).abs() <= 1e-6 * target.abs().max(1.);
            self.arrived
                .set(&mut frame.tags, reached && axis.in_position());
        }
        if asked.is_finite() {
            self.report.set(&mut frame.values, asked);
        }
        axis.step(dt);
        self.joint.set(&mut frame.joints, axis.x);
    }
}
