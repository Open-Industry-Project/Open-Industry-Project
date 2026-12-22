//! A script drives its whole part over the floor. The commands and the reported
//! pose belong to the same step, so a script that reads the pose back sees
//! where the vehicle stands.
use super::*;

#[derive(Clone)]
pub(super) struct Vehicle {
    /// The commands are a point to reach instead of the two speeds.
    steer: bool,
    commands: [usize; 2],
    speed: f64,
    turn_rate: f64,
    /// PLC units per radian.
    scale: f64,
    pose: [Field; 3],
    start: [f64; 3],
}

fn heading(fwd: [f64; 3]) -> f64 {
    libm::atan2(-fwd[2], fwd[0])
}

/// The speeds that turn toward a point and stop on it. Facing away, the vehicle
/// turns on the spot.
fn steer(
    ([x, _, z], fwd): ([f64; 3], [f64; 3]),
    to: [f64; 2],
    [speed, rate]: [f64; 2],
    dt: f64,
) -> [f64; 2] {
    let (dx, dz) = (to[0] - x, to[1] - z);
    let away = libm::atan2(-dz, dx) - heading(fwd);
    let error = libm::atan2(libm::sin(away), libm::cos(away));
    let forward = speed.min(libm::hypot(dx, dz) / dt) * libm::cos(error).max(0.);
    [forward, (error / dt).clamp(-rate, rate)]
}

impl Vehicle {
    pub fn new(spec: &Value) -> Result<Self, String> {
        let commands = Deserialize::deserialize(&spec["commands"])
            .map_err(|e| format!("Vehicle commands: {e}"))?;
        let field = |name| Field::from(key(spec, name));
        Ok(Self {
            steer: spec["steer"] == true,
            commands,
            speed: number(&spec["speed"]),
            turn_rate: number(&spec["turnRate"]),
            scale: number(&spec["scale"]),
            pose: ["xTag", "zTag", "headingTag"].map(field),
            start: [0.; 3],
        })
    }

    fn report(&self, ([x, _, z], fwd): ([f64; 3], [f64; 3])) -> [f64; 3] {
        [x, z, heading(fwd) * self.scale]
    }

    pub fn mount(&mut self, rig: &mut Rig) {
        self.start = self.report(rig.mount());
    }

    /// The script's first step reads where the vehicle was placed.
    pub fn start(&self, io: &mut LogicIo, frame: &Frame) {
        for (tag, value) in self.pose.iter().zip(self.start) {
            if !frame.tags.contains_key(&tag.name)
                && let Some(&slot) = io.local.get(&tag.name)
            {
                io.previous[slot].1 = value;
            }
        }
    }
}

impl Device {
    /// Runs after the script, as the rows do.
    pub(crate) fn drive_vehicle(&mut self, rig: &mut Rig, dt: f64, frame: &mut Frame) {
        let Some(row) = self.vehicle else { return };
        let last = self.components.len() - 1;
        let Operation::Vehicle(vehicle) = &mut self.components[row].op else {
            return;
        };
        let outputs = self.plan.logic_outputs(last).unwrap_or(&[]);
        let command = vehicle
            .commands
            .map(|slot| outputs.get(slot).copied().unwrap_or(0.));
        let [forward, turn] = if vehicle.steer {
            let limits = [vehicle.speed, vehicle.turn_rate];
            steer(rig.mount(), command, limits, dt)
        } else {
            [command[0], command[1] / vehicle.scale]
        };
        let pose = rig.drive_base(forward, turn, dt, frame);
        let report = vehicle.report(pose);
        for (tag, value) in vehicle.pose.iter_mut().zip(report) {
            tag.set(&mut frame.tags, value);
        }
    }
}
