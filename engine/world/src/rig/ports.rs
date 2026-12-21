//! Port layouts for the built-in machine controllers. The joint solver
//! reads commands through the same slots as an OIP Script device.
use super::controllers::Controller;
use crate::{
    Tags,
    bus::{Bus, Input, Signal},
};
use serde_json::Value;

#[derive(Clone)]
pub(super) struct Commands {
    pub enable: Input,
    pub execute: Input,
    pub command: Input,
    pub reset: Input,
    pub stop: Input,
    pub start: Input,
    pub index: Input,
    pub gripper: Input,
    pub fork: Input,
    pub dispense: Input,
    pub target: [Input; 3],
    pub discrete: [Input; 4],
}

#[derive(Clone)]
pub(super) struct Ports {
    pub commands: Commands,
    // One result per controller output. Repeated destinations share
    // a public column and the last declared writer wins.
    pub results: Vec<Signal>,
    slots: Vec<usize>,
    columns: Vec<usize>,
    initial: Option<crate::frame::Fields>,
}

impl Ports {
    pub fn bind(controller: &Controller, params: &Value, bus: &mut Bus, driven: &Tags) -> Self {
        let name = |key: &str| params[key].as_str().unwrap_or("");
        let mut input = |key| Input::bind(bus, driven, name(key));
        let commands = Commands {
            enable: input("enableTag"),
            execute: input("executeTag"),
            command: input("commandTag"),
            reset: input("resetTag"),
            stop: input("stopTag"),
            start: input("startTag"),
            index: input("indexTag"),
            gripper: input("gripperTag"),
            fork: input("forkTag"),
            dispense: input("dispenseTag"),
            target: ["targetXTag", "targetYTag", "targetZTag"].map(&mut input),
            discrete: ["in1Tag", "in2Tag", "in3Tag", "in4Tag"].map(&mut input),
        };
        let fields: &[&str] = match controller {
            Controller::External => &[],
            Controller::Agv(..) => &["doneTag"],
            Controller::Wrapper(..) => &["busyTag", "doneTag", "inPositionTag"],
            Controller::Dispenser(..) => &["busyTag", "bayTag", "countTag", "levelTag"],
            Controller::Robot(_) => &[
                "doneTag",
                "readyTag",
                "busyTag",
                "faultTag",
                "stoppedTag",
                "homeTag",
                "out1Tag",
                "out2Tag",
                "out3Tag",
                "out4Tag",
            ],
            Controller::Gantry(_) => &[
                "doneTag",
                "faultTag",
                "actualXTag",
                "actualYTag",
                "actualZTag",
            ],
        };
        let mut initial = crate::frame::Fields::new();
        let mut slots = Vec::with_capacity(fields.len());
        let mut columns = Vec::new();
        for field in fields {
            let tag = name(field);
            let pin = bus.sensor(tag);
            slots.push(pin);
            if !tag.is_empty() && initial.insert(tag.into(), Value::Null).is_none() {
                columns.push(pin);
            }
        }
        Self {
            commands,
            slots,
            columns,
            initial: Some(initial),
            results: Vec::with_capacity(fields.len()),
        }
    }

    pub fn publish(
        &mut self,
        bus: &mut Bus,
        tags: &mut crate::frame::Fields,
    ) -> Result<(), String> {
        if self.slots.len() != self.results.len() {
            return Err("Incomplete machine controller output".into());
        }
        if let Some(names) = self.initial.take() {
            *tags = names;
        }
        for (&slot, &value) in self.slots.iter().zip(&self.results) {
            bus.publish(slot, value);
        }
        for (out, &slot) in tags.values_mut().zip(&self.columns) {
            *out = bus.samples[slot].json();
        }
        Ok(())
    }
}
