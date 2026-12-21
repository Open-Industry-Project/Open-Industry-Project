//! Adapt the same device records and robot jobs used by the part host.
use super::{GripIndex, Joint, Mechanism, Value, decode};
use crate::{
    bus::{Bus, Input, Signal},
    put,
};
use oip_robot::JobController;
use oip_signals::{builtin, schedule};

#[path = "gantry.rs"]
mod gantry;
#[path = "robot.rs"]
mod robot;

pub(super) struct Inputs<'a> {
    pub dt: f64,
    pub used: bool,
    pub bus: &'a Bus,
    pub pins: &'a super::ports::Commands,
    pub sensors: &'a crate::sensors::MachineSensors,
    pub params: &'a Value,
}

fn number(v: &Value) -> f64 {
    v.as_f64().unwrap_or_else(|| f64::from(v == true))
}

// These settings feed the controller directly. Parameters which also size
// geometry require a separate placement binding.
const AGV: [&str; 5] = [
    "driveSpeed",
    "turnSpeed",
    "liftSpeed",
    "maxLiftHeight",
    "reverseRange",
];
const DISPENSER: [&str; 6] = [
    "capacity",
    "stock",
    "autoFeed",
    "autoRefill",
    "liftSpeed",
    "forkTime",
];
const WRAPPER: [&str; 6] = [
    "rpm",
    "liftSpeed",
    "overlap",
    "autoWrap",
    "baseTurns",
    "topTurns",
];

pub(crate) fn scalar_settings(kind: &str) -> &'static [&'static str] {
    match kind {
        "agv" => &AGV,
        "dispenser" => &DISPENSER,
        "wrapper" => &WRAPPER,
        _ => &[],
    }
}

impl Inputs<'_> {
    fn read(&self, pin: Input) -> f64 {
        pin.value(self.bus)
    }
    fn on(&self, pin: Input) -> bool {
        self.read(pin) != 0.
    }
    fn enabled(&self) -> bool {
        self.pins.enable.enabled(self.bus)
    }

    // A hand press lasts one tick and never changes the PLC edge memory.
    fn request(&self, pin: Input, previous: f64) -> (bool, bool) {
        if !pin.driven() {
            return (false, self.used);
        }
        let level = self.on(pin);
        (level, level && previous == 0.)
    }
}

fn run(kind: u32, d: &mut [f64]) -> Result<(), String> {
    if !builtin::step(kind, d) {
        return Err("Invalid device state".into());
    }
    Ok(())
}

#[derive(Clone)]
pub(super) struct Agv {
    data: [f64; 32],
    joints: [Joint; 6],
    grip: GripIndex,
    waypoints: Vec<Option<[f64; 4]>>,
}

#[derive(Clone)]
pub(super) enum Controller {
    External,
    // Every rig stores this enum, including rigs driven by external actuators.
    Agv(Box<Agv>),
    Dispenser(Box<[f64; 60]>, [Joint; 3]),
    Wrapper(Box<[f64; 29]>, [Joint; 2]),
    Robot(Box<Robot>),
    Gantry(Box<gantry::Gantry>),
}

impl Controller {
    pub fn new(v: &Value, m: &mut Mechanism) -> Result<Self, String> {
        let p = &v["params"];
        Ok(match v["kind"].as_str() {
            Some("agv") => {
                let mut data = [0.; 32];
                data[12..17].copy_from_slice(&AGV.map(|k| number(&p[k])));
                let waypoints: Vec<_> = p["waypoints"]
                    .as_array()
                    .ok_or("Missing AGV route")?
                    .iter()
                    .map(|row| {
                        row.is_array()
                            .then(|| std::array::from_fn(|i| number(&row[i])))
                    })
                    .collect();
                let first = waypoints
                    .first()
                    .and_then(Option::as_ref)
                    .ok_or("Missing AGV route")?;
                data[17..21].copy_from_slice(first);
                Self::Agv(Box::new(Agv {
                    data,
                    joints: ["lift", "piston", "wheelLF", "wheelRF", "wheelLR", "wheelRR"]
                        .map(|name| m.bind_joint(name)),
                    grip: m.bind_grip("gripper"),
                    waypoints,
                }))
            }
            Some("dispenser") => {
                let mut d = Box::new([0.; 60]);
                d[..6].copy_from_slice(&DISPENSER.map(|k| number(&p[k])));
                if let Some(link) = m.links.iter().position(|name| name == "pos") {
                    for i in 0..m.heights.len() {
                        m.add_grip(format!("pos#{i}"), link, Some(i));
                    }
                }
                Self::Dispenser(d, ["lift", "forkW", "forkE"].map(|name| m.bind_joint(name)))
            }
            Some("wrapper") => {
                let mut d = Box::new([0.; 29]);
                d[6..12].copy_from_slice(&WRAPPER.map(|k| number(&p[k])));
                if p["overlap"].is_null() {
                    d[8] = 60.;
                }
                Self::Wrapper(d, ["arm", "lift"].map(|name| m.bind_joint(name)))
            }
            Some("robot") => Self::Robot(Box::new(Robot::new(&v["robot"], p, m)?)),
            Some("gantry") => Self::Gantry(Box::new(gantry::Gantry::new(v, m)?)),
            _ => Self::External,
        })
    }

    pub fn tick(
        &mut self,
        io: &Inputs,
        m: &mut Mechanism,
        out: &mut Vec<Signal>,
    ) -> Result<(), String> {
        out.clear();
        match self {
            Self::External => {}
            Self::Robot(robot) => robot.tick(io, m, out)?,
            Self::Gantry(gantry) => gantry.tick(io, m, out)?,
            Self::Agv(agv) => {
                let [lift, piston, wheels @ ..] = &agv.joints;
                let d = &mut agv.data;
                let [x, _, z] = m.root.p;
                let [fx, fy, fz] = m.fwd;
                let execute = io.on(io.pins.execute);
                let index = (io.read(io.pins.command) + 0.5).floor();
                let command = if execute && d[6] == 0. && index >= 0. {
                    agv.waypoints.get(index as usize).and_then(Option::as_ref)
                } else {
                    None
                };
                d[..8].copy_from_slice(&[
                    io.dt,
                    x,
                    z,
                    fx,
                    fz,
                    f64::from(io.on(io.pins.fork)),
                    f64::from(execute),
                    f64::from(command.is_some()),
                ]);
                if let Some(point) = command {
                    d[8..12].copy_from_slice(point);
                }
                run(1, d.as_mut())?;
                m.joint(*lift, d[24]);
                m.joint(*piston, d[31]);
                m.set_grip(agv.grip, d[25] != 0.);
                for wheel in wheels {
                    m.joint(*wheel, d[23]);
                }
                put(&mut m.outputs.lamps, "beacon", d[28] != 0.);
                out.push(Signal::flag(d[30] != 0.));
                let mut drive = [16., x, z, fx, fy, fz, d[26], d[27]];
                schedule::commands::commit(&mut drive, 1, io.dt);
                m.dirty |= x != drive[1] || z != drive[2] || fx != drive[3] || fz != drive[5];
                m.root.p = [drive[1], m.root.p[1], drive[2]];
                m.fwd = [drive[3], 0., drive[5]];
                let h = libm::atan2(-drive[5], drive[3]) / 2.;
                m.root.q = [0., libm::sin(h), 0., libm::cos(h)];
                m.outputs.pos = Some(m.root.p);
                m.outputs.fwd = Some(m.fwd);
            }
            Self::Wrapper(d, [arm, lift]) => {
                let (level, trigger) = io.request(io.pins.start, d[4]);
                let eye = io.enabled() && d[19] == 1. && io.sensors.eye;
                d[..6].copy_from_slice(&[
                    io.dt,
                    io.sensors.station as f64,
                    f64::from(io.pins.start.driven()),
                    f64::from(io.enabled()),
                    f64::from(trigger),
                    f64::from(eye),
                ]);
                run(3, d.as_mut())?;
                d[4] = f64::from(level);
                m.joint(*arm, d[12]);
                m.joint(*lift, d[13]);
                put(&mut m.outputs.lamps, "beacon", d[18] != 0.);
                out.extend([d[16] != 0., d[17] != 0., io.sensors.in_position].map(Signal::flag));
            }
            Self::Dispenser(d, [lift, west, east]) => {
                let (level, trigger) = io.request(io.pins.dispense, d[8]);
                d[6..10].copy_from_slice(&[
                    io.dt,
                    f64::from(io.pins.dispense.driven()),
                    f64::from(trigger),
                    f64::from(io.enabled()),
                ]);
                d[10..15].copy_from_slice(&io.sensors.dispenser);
                let mut measured = 0u16;
                for g in &m.grips {
                    if let Some(i) = g.copy.filter(|&i| i < 10 && g.held) {
                        measured |= 1 << i;
                    }
                }
                d[15] = measured.into();
                d[16] = schedule::clock_unbound(d[16], io.dt, 1.);
                run(2, d.as_mut())?;
                d[8] = f64::from(level);
                m.joint(*lift, d[17]);
                m.joint(*west, d[18]);
                m.joint(*east, d[18]);
                let mut changed = false;
                for i in 0..m.heights.len() {
                    let y = if i < 10 { d[35 + i] } else { -40. };
                    changed |= m.heights[i] != y;
                    m.heights[i] = y;
                    let on = i < 10 && (d[25] as u16 & (1 << i)) != 0;
                    if let Some(grip) = m.grips.get_mut(i) {
                        m.dirty |= grip.closed != on;
                        grip.closed = on;
                    }
                }
                m.dirty |= changed;
                put(&mut m.outputs.lamps, "ready", d[19] != 0.);
                put(&mut m.outputs.lamps, "low", d[20] != 0.);
                out.extend([
                    Signal::flag(d[21] != 0.),
                    Signal::flag(d[13] != 0.),
                    Signal::number(d[22], false),
                    Signal::number(d[23], false),
                ]);
            }
        }
        Ok(())
    }
}

#[derive(Clone)]
pub(super) struct Robot {
    controller: JobController,
    solver: Option<robot::Solver>,
    result: Vec<f64>,
    joints: Vec<(Joint, f64)>,
    tool_joint: Option<Joint>,
    hand_joint: Option<Joint>,
    tool: GripIndex,
    hand: GripIndex,
    active: Option<GripIndex>,
    jobs: bool,
    lamp: Option<String>,
    execute: bool,
    reset: bool,
}

impl Robot {
    fn new(v: &Value, params: &Value, m: &mut Mechanism) -> Result<Self, String> {
        let table = &v["table"];
        let data = decode(&table["data"])?;
        let mut controller = JobController::default();
        let mut joints = Vec::new();
        for j in v["joints"].as_array().ok_or("Missing robot joints")? {
            joints.push((
                m.bind_joint(j["name"].as_str().ok_or("Missing joint name")?),
                j["toNative"].as_f64().ok_or("Missing joint unit")?,
            ));
        }
        let n = joints.len();
        if n == 0
            || !controller.load(
                &data,
                n as u32,
                number(&table["poses"]) as u32,
                number(&table["blends"]) as u32,
                number(&table["jobs"]),
            )
        {
            return Err("Invalid robot job table".into());
        }
        let tool = v["tool"].as_str().map(|name| m.bind_grip(name));
        let hand = v["hand"].as_str().map(|name| m.bind_grip(name));
        let active = if hand.is_some() && params["tool"].as_str().unwrap_or("hand") == "hand" {
            hand
        } else {
            tool
        };
        Ok(Self {
            controller,
            solver: robot::Solver::new(&v["solver"], n)?,
            joints,
            result: vec![0.; 22 + 2 * n],
            tool_joint: v["toolJoint"].as_str().map(|s| m.bind_joint(s)),
            hand_joint: v["handJoint"].as_str().map(|s| m.bind_joint(s)),
            tool: tool.unwrap_or_default(),
            hand: hand.unwrap_or_default(),
            active,
            jobs: params.get("jobs").is_some(),
            lamp: v["lamp"].as_str().map(str::to_owned),
            execute: false,
            reset: false,
        })
    }

    fn tick(
        &mut self,
        io: &Inputs,
        m: &mut Mechanism,
        out: &mut Vec<Signal>,
    ) -> Result<(), String> {
        let width = self
            .active
            .and_then(|key| key.0)
            .map_or(f64::NAN, |row| m.grips[row].width);
        let execute = io.on(io.pins.execute) && !self.execute;
        let reset = io.on(io.pins.reset) && !self.reset;
        self.execute = io.on(io.pins.execute);
        self.reset = io.on(io.pins.reset);
        let mut inputs = 0u8;
        for (i, pin) in io.pins.discrete.iter().enumerate() {
            if io.on(*pin) {
                inputs |= 1 << i;
            }
        }
        let sample = [
            io.dt,
            0.,
            if io.pins.enable.driven() {
                f64::from(io.on(io.pins.enable))
            } else {
                f64::NAN
            },
            if io.pins.stop.driven() && io.pins.stop.present(io.bus) {
                f64::from(io.on(io.pins.stop))
            } else {
                f64::NAN
            },
            f64::from(execute),
            f64::from(reset),
            if execute {
                io.read(io.pins.command)
            } else {
                0.
            },
            if execute { io.read(io.pins.index) } else { 0. },
            f64::from(io.on(io.pins.gripper)),
            inputs.into(),
            f64::from(self.active.is_some()),
            width,
        ];
        let r = &mut self.result;
        let mut len = self.controller.tick(&sample, r);
        let mut solver_error: Option<&'static str> = None;
        // A pattern move may also request a line from the current pose to the
        // solved slot. Both replies belong to this tick, including failures.
        while len != 0 && r[0] != 0. {
            let mode = r[0];
            let (data, length) = match &mut self.solver {
                Some(solver) => solver.solve(&r[..len as usize]),
                None => (&[][..], -2.),
            };
            if length == -2. {
                solver_error = Some(if mode == 1. {
                    "the requested pattern slot is out of reach"
                } else {
                    "the straight line path could not be solved"
                });
            }
            len = self.controller.solved(data, length, r);
        }
        if len == 0 {
            return Err("Robot tick failed".into());
        }
        let n = self.joints.len();
        if len as usize > 17 + n {
            m.failed = Some(robot_failure_text(
                io.params,
                &r[17 + n..len as usize],
                solver_error,
            ));
        }
        for (i, &(joint, unit)) in self.joints.iter().enumerate() {
            m.joint(joint, r[17 + i] * unit);
        }
        if let Some(joint) = self.tool_joint {
            m.joint(joint, r[5]);
        }
        if let Some(joint) = self.hand_joint {
            m.joint(joint, r[6]);
        }
        m.set_grip(self.tool, r[3] != 0.);
        m.set_grip(self.hand, r[4] != 0.);
        if let Some(name) = &self.lamp {
            put(&mut m.outputs.lamps, name, r[3] != 0.);
        }
        out.extend(r[7..17].iter().map(|v| Signal::flag(*v != 0.)));
        if self.jobs {
            put(&mut m.outputs.values, "jobs", r[2]);
        }
        Ok(())
    }
}

fn robot_failure_text(params: &Value, failure: &[f64], solver_error: Option<&str>) -> String {
    let job = failure.first().copied().unwrap_or(0.);
    let step = failure.get(1).copied().unwrap_or(0.);
    let row = failure.get(2).copied().unwrap_or(-1.);
    let index = failure.get(3).copied().unwrap_or(0.);
    let grip_sec = failure.get(4).copied().unwrap_or(0.);
    if row == -1. {
        let stop = params["stopTag"].as_str().unwrap_or("").trim();
        let action = if job != 0. {
            format!("job {job} held at step {step}; after Reset, Execute takes it up there")
        } else {
            "the move ended".to_owned()
        };
        return format!("the safety stop {stop} opened: {action} and the robot waits for Reset");
    }
    let entry = params["jobs"]
        .as_array()
        .and_then(|jobs| jobs.get(row as usize))
        .and_then(Value::as_array);
    let cell = |i: usize| entry.and_then(|r| r.get(i)).map_or(0., number);
    let (op, a, b, c) = (cell(1) as i64, cell(2), cell(3), cell(4));
    let (what, why) = match op {
        2 => (
            "checked grip".to_owned(),
            format!("the gripper held nothing {grip_sec} s after it closed"),
        ),
        4 => {
            let key = format!("in{}Tag", a as i64 + 1);
            let tag = params[&key].as_str().unwrap_or("").trim();
            let state = if b == 1. { "on" } else { "off" };
            let label = if tag.is_empty() {
                String::new()
            } else {
                format!(" {tag}")
            };
            (
                format!("wait for input {}{label} {state}", a as i64 + 1),
                format!("it was not {state} within the {c} s limit"),
            )
        }
        _ => {
            let to = if op == 6 { a + index } else { a };
            let mut what = if op == 7 {
                format!("move to slot {index} of the pattern from waypoint {a}")
            } else {
                format!("move to waypoint {a}")
            };
            if op == 6 {
                what.push_str(&format!(" + index {index}"));
            }
            if b == 2. || b == 3. {
                what.push_str(" in a straight line");
            }
            let count = params["waypoints"].as_array().map_or(0, Vec::len);
            let why = solver_error
                .map(str::to_owned)
                .unwrap_or_else(|| format!("the robot has no waypoint {to} (it has {count})"));
            (what, why)
        }
    };
    format!("job {job} step {step} ({what}) failed: {why}. The job ended there")
}
