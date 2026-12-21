//! The part kernel chooses commands using feedback from the previous
//! tick. Servo motion then poses each joint for this tick's contact solve.
use super::{GripIndex, Inputs, Joint, Mechanism, Signal, Value, number, run};
use oip_axis::Servo;

const AXES: [&str; 3] = ["x", "y", "z"];

#[derive(Clone)]
pub(in crate::rig) struct Gantry {
    axes: [Servo; 3],
    joints: [Joint; 3],
    grip: GripIndex,
    data: [f64; 34],
}

impl Gantry {
    pub(super) fn new(v: &Value, m: &mut Mechanism) -> Result<Self, String> {
        let axis = |name: &str| {
            let p = &v["axes"][name];
            Servo::new(
                number(&p["position"]),
                number(&p["min"]),
                number(&p["max"]),
                number(&p["maxVelocity"]),
                number(&p["maxAccel"]),
                number(&p["maxDecel"]),
                number(&p["tolerance"]),
            )
        };
        let p = &v["params"];
        let mut data = [0.; 34];
        data[1] = match p["mode"].as_str() {
            Some("follow") => 2.,
            Some("position") => 1.,
            _ => 0.,
        };
        data[8..13].copy_from_slice(
            &["frameLength", "frameWidth", "frameHeight", "speed", "accel"].map(|k| number(&p[k])),
        );
        data[22..25].fill(f64::NAN);
        Ok(Self {
            axes: [axis("x")?, axis("y")?, axis("z")?],
            joints: AXES.map(|name| m.bind_joint(name)),
            grip: m.bind_grip("gripper"),
            data,
        })
    }

    pub(super) fn tick(
        &mut self,
        io: &Inputs,
        m: &mut Mechanism,
        out: &mut Vec<Signal>,
    ) -> Result<(), String> {
        let d = &mut self.data;
        let execute = io.on(io.pins.execute);
        d[0] = io.dt;
        d[2] = f64::from(io.enabled());
        d[3] = f64::from(execute && d[4] == 0.);
        d[4] = f64::from(execute);
        if d[1] == 0. {
            let index = (io.read(io.pins.command) + 0.5).floor();
            let row = &io.params["waypoints"][index as usize];
            if d[3] != 0. && index >= 0. && row.is_array() {
                d[5..8].copy_from_slice(&[0, 1, 2].map(|i: usize| number(&row[i])));
            } else {
                d[5] = f64::NAN;
            }
        } else {
            d[5..8].copy_from_slice(&io.pins.target.map(|k| io.read(k)));
        }
        for axis in &mut self.axes {
            axis.power(d[2] != 0.);
        }
        loop {
            let mut masks = [0u8; 3];
            for (i, axis) in self.axes.iter().enumerate() {
                d[13 + i] = axis.position();
                masks[0] |= u8::from(axis.fault()) << i;
                masks[1] |= u8::from(axis.following()) << i;
                masks[2] |= u8::from(axis.done(d[19 + i] as i32)) << i;
            }
            d[16..19].copy_from_slice(&masks.map(f64::from));
            run(5, d)?;
            let request = d[30] as u8;
            if request == 0 {
                break;
            }
            for (i, axis) in self.axes.iter_mut().enumerate() {
                if request <= 2 {
                    axis.reset();
                }
                d[19 + i] = match request {
                    1 => continue,
                    2 => axis.move_absolute(d[5 + i], d[11] * d[31 + i], d[12] * d[31 + i]),
                    3 => axis.follow(d[5 + i]),
                    _ => return Err("Invalid gantry request".into()),
                } as f64;
            }
        }
        let grip = if !io.pins.gripper.bound() {
            io.params["vacuumOn"] == true
        } else {
            io.on(io.pins.gripper)
        };
        m.set_grip(self.grip, grip);
        crate::put(&mut m.outputs.lamps, "vacuumLamp", grip);
        out.extend([d[28] != 0., d[27] != 0.].map(Signal::flag));
        for (i, axis) in self.axes.iter_mut().enumerate() {
            if d[29] as u8 & (1 << i) != 0 {
                axis.halt();
            }
            out.push(Signal::number(axis.position(), false));
            axis.step(io.dt);
            m.joint(self.joints[i], axis.position());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Tags,
        bus::Bus,
        rig::{Controller, ports::Ports},
    };
    use oip_motion::rig::IDENTITY;
    use serde_json::json;

    fn run_ticks(
        mode: &str,
        n: usize,
        mut update: impl FnMut(usize, &mut Tags),
    ) -> Vec<crate::Frame> {
        let mut binding = json!({"params": {
            "mode":mode, "executeTag":"Go", "commandTag":"Cmd", "doneTag":"Done", "faultTag":"Fault",
            "targetXTag":"X", "targetYTag":"Y", "targetZTag":"Z", "actualXTag":"Actual", "gripperTag":"Grip",
            "frameLength":4, "frameWidth":2, "frameHeight":1, "speed":1, "accel":5,
            "waypoints":[[0.,0.,0.],[-1.4,0.6,0.7]]
        }});
        for (name, min, max) in [("x", -1.94, 1.94), ("y", -0.94, 0.94), ("z", 0., 0.775)] {
            binding["axes"][name] = json!({"min":min, "max":max, "maxVelocity":10, "maxAccel":50,
                "maxDecel":50, "position":0, "tolerance":1e-6});
        }
        let mut m = Mechanism {
            links: vec!["gripper".into()],
            joints: AXES
                .into_iter()
                .enumerate()
                .map(|(i, name)| (name.into(), i))
                .collect(),
            commands: vec![0.; 3],
            grips: vec![],
            root: IDENTITY,
            fwd: [1., 0., 0.],
            outputs: Default::default(),
            failed: None,
            dirty: true,
            scale: 1.,
            magazine_rest: [0.; 3],
            heights: vec![],
        };
        let mut controller = Controller::Gantry(Box::new(Gantry::new(&binding, &mut m).unwrap()));
        let mut frames = Vec::new();
        let mut tags = Tags::new();
        for step in 0..n {
            update(step, &mut tags);
            let mut bus = Bus::default();
            bus.bind(&tags, &tags);
            let mut ports = Ports::bind(&controller, &binding["params"], &mut bus, &tags);
            let io = Inputs {
                dt: 1. / 60.,
                used: false,
                bus: &bus,
                pins: &ports.commands,
                sensors: &crate::sensors::MachineSensors::default(),
                params: &binding["params"],
            };
            controller.tick(&io, &mut m, &mut ports.results).unwrap();
            ports.publish(&mut bus, &mut m.outputs.tags).unwrap();
            frames.push(m.outputs.clone());
        }
        frames
    }

    #[test]
    fn coordinated_waypoint_and_previous_sample_feedback() {
        let frames = run_ticks("waypoints", 120, |step, tags| {
            tags.insert("Go".into(), (step == 1).into());
            tags.insert("Cmd".into(), 1.into());
            tags.insert("Grip".into(), true.into());
        });
        for pair in frames.windows(2) {
            let x = pair[1].joints["x"].as_f64().unwrap();
            let y = pair[1].joints["y"].as_f64().unwrap();
            assert!((x / -1.4 - y / 0.6).abs() < 1e-9);
            assert_eq!(pair[1].tags["Actual"], pair[0].joints["x"]);
        }
        assert_eq!(frames[1].tags["Done"], false);
        let last = frames.last().unwrap();
        assert_eq!(last.tags["Done"], true);
        assert_eq!(last.joints["x"], -1.4);
        assert_eq!(last.lamps["vacuumLamp"], true);
    }

    #[test]
    fn follower_clamps_and_position_drive_brakes_on_the_same_limit() {
        for mode in ["follow", "position"] {
            let frames = run_ticks(mode, 240, |step, tags| {
                tags.insert("Go".into(), (step >= 1).into());
                tags.insert("Z".into(), 1.into());
            });
            assert!(
                frames
                    .iter()
                    .all(|f| f.joints["z"].as_f64().unwrap() <= 0.775)
            );
            let last = frames.last().unwrap();
            assert_eq!(last.tags["Fault"], mode == "position");
            assert_eq!(last.tags["Done"], mode == "position");
            if mode == "follow" {
                assert_eq!(last.joints["z"], 0.775);
            }
        }
    }
}
