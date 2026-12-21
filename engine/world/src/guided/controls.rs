//! Operator inputs share the button and stack light state machines with contact worlds.
use super::io::{Command, key, number, row};
use super::{Part, PartRows, Tags};
use crate::bus::Bus;
use crate::frame::Field;
use crate::{checkpoint, devices::Device};
use oip_kernel::Stroke;
use oip_recording::state::{State, digest};
use serde_json::Value;

#[derive(Clone)]
pub(super) struct Panel {
    part: usize,
    pub id: String,
    device: Device,
    used: bool,
    idle: bool,
    published: bool,
}

impl Panel {
    pub fn new(v: &Value, parts: &PartRows<'_>) -> Result<Self, String> {
        let lamps = v["ops"]
            .as_array()
            .is_some_and(|ops| ops.len() == 1 && ops[0]["kind"] == "lampBank");
        if v["kind"] != "button" && v["reader"]["kind"] != "tower" && !lamps {
            return Err("Unsupported guided panel control".into());
        }
        Ok(Self {
            part: row(parts, v)?,
            id: key(v, "id").to_owned(),
            device: Device::new(v)?,
            used: false,
            idle: false,
            published: false,
        })
    }

    pub fn bind_bus(&mut self, bus: &mut Bus, driven: &Tags, parts: &[Part]) {
        self.device.bind_bus(bus, driven, &parts[self.part].frame);
    }

    pub fn operate(&mut self) {
        self.used = self.device.operate();
    }

    pub fn into_device(self) -> (String, Device) {
        (self.id, self.device)
    }

    pub fn advance(&mut self, parts: &mut [Part], dt: f64, bus: &mut Bus) -> Result<(), String> {
        let f = &mut parts[self.part].frame;
        self.device
            .tick_attached(f, dt, &crate::Sensors::default(), (None, None), bus)?;
        self.idle = self.device.panel_idle();
        self.used = false;
        self.published = true;
        Ok(())
    }

    pub fn hash(panels: &[Self], parts: &[Part], seed: u32, state: &mut State) -> u32 {
        if panels.is_empty() {
            return seed;
        }
        state.begin();
        state.token(b'[', 0.);
        for p in panels {
            state.token(b'[', 0.);
            checkpoint::string(state, &p.id, false);
            for v in [p.used, p.idle] {
                state.token(if v { b't' } else { b'f' }, 0.);
            }
            if p.published {
                let f = &parts[p.part].frame;
                for fields in [&f.values, &f.lamps] {
                    if fields.is_empty() {
                        state.token(b'0', 0.);
                    } else {
                        checkpoint::encode_object(state, fields);
                    }
                }
                checkpoint::encode_object(state, &f.sub_poses);
            } else {
                state.token(b'0', 0.);
                state.token(b'0', 0.);
                state.token(b'{', 0.);
                state.token(b'}', 0.);
            }
            state.token(b']', 0.);
        }
        state.token(b']', 0.);
        state.hash(seed) as u32
    }
}

#[derive(Clone)]
pub(super) struct Stop {
    part: usize,
    pub id: String,
    pub tag: Command,
    joint: Field,
    hand: Field,
    stroke: Stroke,
    active: bool,
    pub used: bool,
    normalized: f64,
    pub before: f64,
    pub after: f64,
}

impl Stop {
    pub fn new(v: &Value, parts: &PartRows<'_>) -> Result<Self, String> {
        let op = &v["op"];
        if op["kind"] != "jointActuator" {
            return Err("Invalid blade actuator".into());
        }
        Ok(Self {
            part: row(parts, v)?,
            id: key(v, "id").to_owned(),
            tag: key(op, "tag").into(),
            joint: key(op, "joint").into(),
            hand: key(op, "hand").into(),
            stroke: Stroke {
                timed: true,
                cylinder: false,
                gate: false,
                stroke: number(&op["stroke"]),
                travel: number(&op["seconds"]),
                retract: 0.,
            },
            active: op["initial"] == true,
            used: false,
            normalized: f64::NAN,
            before: 0.,
            after: 0.,
        })
    }

    pub fn advance(&mut self, parts: &mut [Part], dt: f64, bus: &Bus) -> bool {
        let prior = self.active;
        if self.tag.pin.driven() {
            self.active = self.tag.pin.value(bus) != 0.;
        } else if self.used {
            self.active = !self.active;
        }
        self.used = false;
        self.before = self.after;
        let next = self.stroke.advance(self.normalized, self.active, dt);
        let changed = prior != self.active || next.position != self.normalized;
        self.normalized = next.position;
        self.after = self.normalized * self.stroke.stroke;
        if changed {
            let frame = &mut parts[self.part].frame;
            self.joint.set(&mut frame.joints, self.after);
            self.hand.set(&mut frame.values, self.active);
        }
        changed
    }

    pub fn hash(&self, seed: u32) -> u32 {
        digest(
            seed,
            bytemuck::cast_slice(&[
                self.normalized,
                f64::from(self.active),
                f64::from(self.used),
            ]),
        )
    }

    pub fn snapshot(&self) -> (&str, f64, bool, bool) {
        (&self.id, self.normalized, self.active, self.used)
    }
}
