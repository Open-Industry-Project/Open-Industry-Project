//! Independent local controllers share one latched input image per world step.
//! I/O names are scoped at attach. Watch paths keep the configured instance.
//! Distributed machine PLCs share qualified instance names and exchange peer
//! outputs at step boundaries through the Rust signal network.
use super::{ControllerImage, Plc, PlcSnapshot, Publication, ScanError, Tags};
mod rebind;
mod stream;
use crate::bus::{Bus, OPEN, Signal};
use oip_runtime::plc::dispatch::{self, Op};
use oip_signals::Network;
use serde_json::{Map, Value, json};
use std::{
    borrow::Cow,
    cell::RefCell,
    collections::{HashMap, HashSet},
};
pub(crate) use stream::IoFrames;

const PROJECT_PLC: &str = "$project";
const MAX_MACHINE_DELAY_MS: u64 = 60_000;
const ACTIONS: [&str; 5] = ["stop", "start", "restart", "disconnect", "connect"];

#[derive(Clone)]
struct Machine {
    name: String,
    slot: usize,
    off: Vec<Value>,
    output: Vec<Value>,
    fault: Option<String>,
    resync: bool,
}

#[derive(Clone, Copy)]
struct Channel {
    source: usize,
    target: usize,
    source_port: usize,
    target_port: usize,
}

struct MachineNet {
    net: RefCell<Network>,
    channels: Vec<Channel>,
    text_outputs: Vec<(usize, usize, usize)>,
}

impl Clone for MachineNet {
    fn clone(&self) -> Self {
        Self {
            net: RefCell::new(self.net.borrow().clone()),
            channels: self.channels.clone(),
            text_outputs: self.text_outputs.clone(),
        }
    }
}

#[derive(Clone)]
struct PreviousOutputs {
    names: Vec<String>,
    retired: Vec<(usize, usize)>,
}

fn state_name(status: u8) -> &'static str {
    match status & 3 {
        0 => "running",
        1 => "stopped",
        _ => "faulted",
    }
}

fn machine_status(machine: &Machine, status: u8, scans: u64) -> Value {
    let mut obj = Map::new();
    obj.insert("name".into(), machine.name.clone().into());
    obj.insert("state".into(), state_name(status).into());
    obj.insert("connected".into(), (status & 4 == 0).into());
    obj.insert("scans".into(), scans.into());
    if let Some(fault) = &machine.fault {
        obj.insert("fault".into(), fault.clone().into());
    }
    Value::Object(obj)
}

pub(crate) struct Group {
    pub(super) members: Vec<Plc>,
    pub(super) traces: super::watch::Traces,
    names: Vec<Option<String>>,
    roles: Vec<u8>,
    machines: Vec<Option<Machine>>,
    network: Option<MachineNet>,
    dirty: bool,
    pub(super) retired_from: Option<usize>,
    previous_outputs: Vec<Option<PreviousOutputs>>,
    shared_inputs: bool,
    main: usize,
    instances: HashMap<String, usize>,
    devices: HashMap<String, usize>,
}

pub(crate) struct GroupSnapshot {
    members: Vec<PlcSnapshot>,
    names: Vec<Option<String>>,
    roles: Vec<u8>,
    machines: Vec<Option<Machine>>,
    network: Option<MachineNet>,
    dirty: bool,
    retired_from: Option<usize>,
    previous_outputs: Vec<Option<PreviousOutputs>>,
    shared_inputs: bool,
    main: usize,
    instances: HashMap<String, usize>,
    devices: HashMap<String, usize>,
}

impl GroupSnapshot {
    pub(crate) fn approx_bytes(&self) -> usize {
        self.members
            .iter()
            .map(PlcSnapshot::approx_bytes)
            .sum::<usize>()
            + 2048
    }

    pub(crate) fn restore(&self) -> Result<Group, String> {
        let members = self
            .members
            .iter()
            .map(PlcSnapshot::restore)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Group {
            members,
            traces: super::watch::Traces::default(),
            names: self.names.clone(),
            roles: self.roles.clone(),
            machines: self.machines.clone(),
            network: self.network.clone(),
            dirty: self.dirty,
            retired_from: self.retired_from,
            previous_outputs: self.previous_outputs.clone(),
            shared_inputs: self.shared_inputs,
            main: self.main,
            instances: self.instances.clone(),
            devices: self.devices.clone(),
        })
    }

    pub(crate) fn restore_into(&self, target: &mut Group) -> Result<(), String> {
        if target.members.len() != self.members.len() {
            *target = self.restore()?;
            return Ok(());
        }
        for (dst, src) in target.members.iter_mut().zip(&self.members) {
            src.restore_into(dst)?;
        }
        target.traces = super::watch::Traces::default();
        target.names.clone_from(&self.names);
        target.roles.clone_from(&self.roles);
        target.machines.clone_from(&self.machines);
        target.network.clone_from(&self.network);
        target.dirty = self.dirty;
        target.retired_from = self.retired_from;
        target.previous_outputs.clone_from(&self.previous_outputs);
        target.shared_inputs = self.shared_inputs;
        target.main = self.main;
        target.instances.clone_from(&self.instances);
        target.devices.clone_from(&self.devices);
        Ok(())
    }
}

/// The running module of each member that has one.
pub(crate) struct Parked(Vec<Option<Box<super::module::Runner>>>);

impl Group {
    /// None when a controller module's state cannot be shown to copy whole.
    pub(crate) fn snapshot(&self) -> Option<GroupSnapshot> {
        Some(GroupSnapshot {
            members: self
                .members
                .iter()
                .map(Plc::snapshot)
                .collect::<Option<_>>()?,
            names: self.names.clone(),
            roles: self.roles.clone(),
            machines: self.machines.clone(),
            network: self.network.clone(),
            dirty: self.dirty,
            retired_from: self.retired_from,
            previous_outputs: self.previous_outputs.clone(),
            shared_inputs: self.shared_inputs,
            main: self.main,
            instances: self.instances.clone(),
            devices: self.devices.clone(),
        })
    }

    /// Take the running modules out, so a replay cannot change them. The group
    /// is of no use until a snapshot or `unpark` puts modules back.
    pub(crate) fn park(&mut self) -> Parked {
        Parked(self.members.iter_mut().map(|m| m.module.take()).collect())
    }

    pub(crate) fn unpark(&mut self, parked: Parked) {
        for (member, module) in self.members.iter_mut().zip(parked.0) {
            member.module = module;
        }
    }

    /// The fault of a controller module that did not start.
    pub(crate) fn start_fault(&self) -> Option<super::fault::Fault> {
        self.members.iter().find_map(Plc::start_fault)
    }

    fn rows(config: &Value) -> Result<&[Value], String> {
        match config.get("members") {
            None => Ok(std::slice::from_ref(config)),
            Some(rows) => rows
                .as_array()
                .filter(|r| !r.is_empty())
                .map(Vec::as_slice)
                .ok_or_else(|| "Missing local controllers".into()),
        }
    }

    pub(crate) fn compile(config: &Value) -> Result<Vec<ControllerImage>, String> {
        Self::rows(config)?
            .iter()
            .map(ControllerImage::compile)
            .collect()
    }

    pub(crate) fn check_frequency(config: &Value, hz: u32) -> Result<(), String> {
        if config["hz"].as_u64() != Some(u64::from(hz)) {
            return Err("inconsistent PLC and world frequency".into());
        }
        Ok(())
    }

    pub(crate) fn new(config: &Value) -> Result<Self, String> {
        Self::from_images(config, None)
    }

    pub(crate) fn has_project_program(&self) -> bool {
        self.names[self.main].is_none() && self.roles[self.main] != 2
    }

    pub(crate) fn can_select_ports(&self, controller: Option<&str>) -> bool {
        self.names
            .iter()
            .zip(&self.roles)
            .any(|(name, role)| name.as_deref() == controller && *role == 0)
    }

    pub(crate) fn from_images(
        config: &Value,
        images: Option<&[ControllerImage]>,
    ) -> Result<Self, String> {
        let rows = Self::rows(config)?;
        let distributed = rows.iter().any(|r| r["machinePlc"].is_string());
        let mut members = Vec::new();
        let mut main = 0;
        let mut names = Vec::new();
        let mut roles = Vec::new();
        let mut machines = Vec::new();
        let mut seen = HashSet::new();
        let mut seen_machines = HashSet::new();
        let mut instances = HashMap::new();
        let mut devices = HashMap::new();
        let mut outputs = HashSet::new();
        let mut machine_slots = 0usize;
        for (i, row) in rows.iter().enumerate() {
            if row["hz"] != config["hz"] {
                return Err("Inconsistent PLC frequency".into());
            }
            let machine_plc = match row.get("machinePlc") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() => Some(s.as_str()),
                _ => return Err("Invalid machine PLC name".into()),
            };
            let name = if row["controller"].is_null() {
                main = i;
                None
            } else {
                Some(
                    row["controller"]
                        .as_str()
                        .filter(|s| !s.is_empty() && !s.contains("::"))
                        .ok_or("Invalid local controller name")?
                        .to_owned(),
                )
            };
            if !seen.insert(name.as_deref().map(str::to_ascii_uppercase)) {
                return Err("Duplicate local controller".into());
            }
            let network_only = distributed
                && name.is_none()
                && !row["module"].is_object()
                && (row["networkOnly"] == true || row["source"].as_str() == Some(""));
            if !row["device"].is_null() {
                let device = row["device"]["name"]
                    .as_str()
                    .ok_or("Missing PLC device name")?;
                if Some(device) != machine_plc
                    || devices.insert(device.to_ascii_uppercase(), i).is_some()
                {
                    return Err("Inconsistent PLC device owner".into());
                }
            }
            let mut plc = match images {
                Some(images) => {
                    let compiled = images.get(i).ok_or("Missing controller image")?;
                    Plc::from_image(row, compiled)?
                }
                None => Plc::new(row)?,
            };
            if machine_plc.is_none()
                && let Some(prefix) = &name
            {
                for port in plc.inputs.names.iter_mut().chain(&mut plc.outputs.names) {
                    *port = format!("{prefix}::{port}");
                }
            }
            if !plc.outputs.names.iter().all(|s| outputs.insert(s.clone())) {
                return Err("Conflicting PLC output ownership".into());
            }
            if let Some(paths) = row["instances"].as_array() {
                for path in paths {
                    let key = path
                        .as_str()
                        .ok_or("Invalid controller instance")?
                        .to_ascii_uppercase();
                    if instances.insert(key, i).is_some() {
                        return Err("Duplicate controller instance".into());
                    }
                }
            }
            let machine_name = machine_plc.map(str::to_owned).or_else(|| {
                (distributed && name.is_none() && !network_only).then(|| PROJECT_PLC.to_owned())
            });
            let machine = if let Some(mname) = machine_name {
                if !seen_machines.insert(mname.to_ascii_uppercase()) {
                    return Err("Duplicate machine PLC".into());
                }
                let slot = machine_slots;
                machine_slots += 1;
                Some(Machine {
                    name: mname,
                    slot,
                    off: plc.offline_outputs(),
                    output: Vec::new(),
                    fault: None,
                    resync: false,
                })
            } else {
                None
            };
            let role = if network_only {
                2
            } else if machine.is_some() {
                1
            } else {
                0
            };
            members.push(plc);
            names.push(name);
            roles.push(role);
            machines.push(machine);
        }
        let mut group = Self {
            members,
            names,
            roles,
            machines,
            network: None,
            dirty: false,
            retired_from: None,
            previous_outputs: Vec::new(),
            shared_inputs: false,
            main,
            instances,
            devices,
            traces: Default::default(),
        };
        if distributed {
            let mut net = Network::default();
            net.net_init(machine_slots);
            let mut channels = Vec::new();
            let mut destinations = HashSet::new();
            let links = config["network"].as_array().into_iter().flatten().chain(
                rows.iter()
                    .filter_map(|r| r["network"].as_array())
                    .flatten(),
            );
            let ports = std::cell::LazyCell::new(|| {
                group
                    .members
                    .iter()
                    .map(|plc| {
                        [&plc.inputs, &plc.outputs].map(|ports| {
                            ports
                                .names
                                .iter()
                                .enumerate()
                                .map(|(i, name)| (name.as_str(), i))
                                .collect::<HashMap<_, _>>()
                        })
                    })
                    .collect::<Vec<_>>()
            });
            for link in links {
                let from = link["from"].as_str().ok_or("Missing PLC network source")?;
                let to = link["to"].as_str().ok_or("Missing PLC network target")?;
                let source = group.owner(from);
                let target = group.owner(to);
                let (Some(&source_port), Some(&target_port)) =
                    (ports[source][1].get(from), ports[target][0].get(to))
                else {
                    return Err(format!("Invalid PLC network link \"{from}\" to \"{to}\"."));
                };
                if source == target
                    || group.machines[source].is_none()
                    || group.machines[target].is_none()
                    || (group.members[source].outputs.formats[source_port] == super::TEXT)
                        != (group.members[target].inputs.formats[target_port] == super::TEXT)
                {
                    return Err(format!("Invalid PLC network link \"{from}\" to \"{to}\"."));
                }
                if !destinations.insert((target, target_port)) {
                    return Err(format!("More than one PLC link drives \"{to}\"."));
                }
                let delay = match link.get("delayMs") {
                    None | Some(Value::Null) => 0u64,
                    Some(v) => v
                        .as_u64()
                        .filter(|&d| d <= MAX_MACHINE_DELAY_MS)
                        .ok_or("Invalid PLC network delay.")?,
                };
                let (kind, _) = group.members[target].inputs.offline(target_port);
                let source_slot = group.machines[source].as_ref().unwrap().slot;
                let target_slot = group.machines[target].as_ref().unwrap().slot;
                net.net_link(source_slot, target_slot, delay as f64, kind);
                channels.push(Channel {
                    source,
                    target,
                    source_port,
                    target_port,
                });
            }
            group.network = Some(MachineNet {
                net: RefCell::new(net),
                channels,
                text_outputs: Vec::new(),
            });
        }
        Ok(group)
    }

    pub(crate) fn driven(&self) -> Vec<String> {
        self.members.iter().flat_map(Plc::driven).collect()
    }

    fn remember_outputs(&mut self, index: usize, names: &[String]) {
        let member = &mut self.members[index];
        if member.scans() == 0
            || member.outputs.names == names
            || self.machines[index].as_ref().is_some_and(|m| m.resync)
        {
            return;
        }
        self.previous_outputs.resize_with(self.roles.len(), || None);
        self.previous_outputs[index].get_or_insert_with(|| PreviousOutputs {
            names: std::mem::take(&mut member.outputs.names),
            retired: Vec::new(),
        });
    }

    pub(super) fn release_retired(&mut self, commands: &mut Tags, bus: &mut Bus) {
        let Some(first) = self.retired_from else {
            return;
        };
        // Rewiring preserves the other controllers' clocks. A fast peer
        // cannot release the old image of a slower controller.
        let mut waiting = false;
        for (i, old) in self.previous_outputs.iter_mut().enumerate() {
            let Some(image) = old else { continue };
            if self.members[i].refresh_outputs
                && self.machines[i].as_ref().is_none_or(|m| !m.resync)
            {
                waiting = true;
                continue;
            }
            for &(index, pin) in &image.retired {
                bus.release(pin..pin + 1);
                commands[&image.names[index]] = Value::Null;
            }
            *old = None;
        }
        if waiting {
            return;
        }
        self.previous_outputs.clear();
        self.retired_from = None;
        bus.release(first..commands.len());
        super::watch::keep_prefix(commands, first);
        let mut start = 0;
        for (member, machine) in self.members.iter().zip(&self.machines) {
            let end = start + member.outputs.names.len();
            if member.scans() == 0 && machine.as_ref().is_none_or(|m| m.output.is_empty()) {
                // A slower peer has not joined the new image yet.
                bus.release(start..end);
                for name in &member.outputs.names {
                    commands[name] = Value::Bool(false);
                }
            } else {
                // Text is published directly into the command image. Drop
                // any numeric value left by an output with the same name.
                for &(pin, _) in &member.outputs.published {
                    if pin != OPEN {
                        bus.release(pin..pin + 1);
                    }
                }
            }
            start = end;
        }
    }

    pub(crate) fn bind_bus(&mut self, bus: &mut Bus, labels: &HashSet<&str>) {
        for plc in &mut self.members {
            plc.bind_bus(bus, labels);
        }
        // A shared input keeps its first position and its last sampled value.
        // Only groups with collisions need to merge those rows at publication.
        self.shared_inputs = self.primary().is_none() && {
            let mut seen = HashSet::new();
            self.members
                .iter()
                .zip(&self.roles)
                .filter(|(_, role)| **role != 2)
                .flat_map(|(member, _)| &member.inputs.names)
                .any(|name| !seen.insert(name))
        };
        if let Some(first) = self.retired_from {
            for previous in self.previous_outputs.iter_mut().flatten() {
                previous.retired.clear();
                for (i, name) in previous.names.iter().enumerate() {
                    let pin = bus.drive(name);
                    if pin >= first && pin != OPEN {
                        previous.retired.push((i, pin));
                    }
                }
            }
        }
        bus.complete_controller_inputs();
        if let Some(net) = &mut self.network {
            net.text_outputs.clear();
            for (member, plc) in self.members.iter().enumerate() {
                if self.machines[member].is_none() {
                    continue;
                }
                for &(local, _) in &plc.outputs.texts {
                    let dst = bus.drive(&plc.outputs.names[local]);
                    if dst != OPEN {
                        net.text_outputs.push((dst, member, local));
                    }
                }
            }
            net.text_outputs.sort_unstable();
        }
    }

    pub(crate) fn hash(&self) -> i32 {
        let mut hash = 0x811c9dc5u32;
        for plc in &self.members {
            hash = oip_recording::state::digest(hash, plc.program.arena());
        }
        if let Some(mnet) = &self.network {
            let snap = mnet.net.borrow_mut().snapshot();
            hash = oip_recording::state::digest(hash, &snap);
            let controls: Vec<Value> = self
                .members
                .iter()
                .enumerate()
                .map(|(i, member)| {
                    let Some(m) = &self.machines[i] else {
                        return Value::Null;
                    };
                    let status = mnet.net.borrow_mut().net_status(m.slot);
                    machine_status(m, status, member.scans())
                })
                .collect();
            let mut writer = oip_recording::state::State::default();
            writer.begin();
            crate::checkpoint::encode(&mut writer, &Value::Array(controls));
            hash = writer.hash(hash) as u32;
        }
        hash as i32
    }

    pub(crate) fn scans(&self) -> u64 {
        self.members.iter().map(Plc::scans).sum()
    }

    pub(super) fn batches(&self) -> (u64, u64, u64) {
        self.members.iter().fold((0, 0, 0), |(a, b, c), p| {
            (a + p.inputs.batches, b + p.outputs.batches, c + p.bodies)
        })
    }

    fn publish_outputs(&mut self, outputs: &mut Tags) {
        self.dirty = false;
        for (member, machine) in self.members.iter().zip(&self.machines) {
            let Some(m) = machine else { continue };
            for (k, v) in member.outputs.names.iter().zip(&m.output) {
                outputs.insert(k.clone(), v.clone());
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn scan(
        &mut self,
        step: u64,
        inputs: &Tags,
        outputs: &mut Tags,
    ) -> Result<(), String> {
        let mut bus = super::test_bus(outputs, self.driven());
        self.bind_bus(&mut bus, &HashSet::new());
        bus.latch(inputs);
        self.scan_bus(step, outputs, &mut bus)
            .map_err(ScanError::into_string)?;
        outputs.retain(|_, v| !v.is_null());
        Ok(())
    }

    pub(crate) fn scan_bus(
        &mut self,
        step: u64,
        outputs: &mut Tags,
        bus: &mut Bus,
    ) -> Result<(), ScanError> {
        let dt = self.members[0].dt;
        let boundary = step as f64 * dt;
        self.traces.advance(boundary);
        let mut published = false;
        let Some(mnet) = &self.network else {
            for (i, member) in self.members.iter_mut().enumerate() {
                let before = member.outputs.batches;
                member.sample_checked(Publication::Commands(outputs), bus, |behind, arena| {
                    self.traces.sample(i, arena, boundary, behind)
                })?;
                published |= member.outputs.batches != before;
            }
            bus.commit(outputs);
            if published {
                self.release_retired(outputs, bus);
            }
            return Ok(());
        };

        let mut pending_fault = None;
        let mut host_error: Option<String> = None;
        let roles = &self.roles;
        let members = &mut self.members;
        let machines = &mut self.machines;
        let traces = &mut self.traces;
        let dirty = &mut self.dirty;

        let ok = dispatch::group(roles, true, step == 0, *dirty, |op, i| match op {
            Op::Network => {
                let mut net = mnet.net.borrow_mut();
                for (idx, ch) in mnet.channels.iter().enumerate() {
                    let pin = members[ch.source].outputs.pins[ch.source_port];
                    if pin != OPEN {
                        let sample = if machines[ch.source].as_ref().unwrap().output.is_empty() {
                            Signal::default()
                        } else {
                            bus.outputs[pin]
                        };
                        net.net_sample(idx, sample.kind, sample.value);
                        continue;
                    }
                    let value = machines[ch.source]
                        .as_ref()
                        .and_then(|m| m.output.get(ch.source_port))
                        .and_then(Value::as_str);
                    if let Some(text) = value {
                        net.sample_text(idx, text);
                    } else {
                        net.net_sample(idx, 0, 0.);
                    }
                }
                net.net_advance(dt);
                for (idx, ch) in mnet.channels.iter().enumerate() {
                    let pin = members[ch.target].inputs.pins[ch.target_port];
                    let kind = net.net_kind(idx);
                    if kind == 3 {
                        bus.receive(pin, net.received_text(idx));
                    } else {
                        bus.publish(pin, Signal::number(net.net_value(idx), kind == 1));
                    }
                }
                0
            }
            Op::Running => {
                let slot = machines[i].as_ref().unwrap().slot;
                u32::from((mnet.net.borrow_mut().net_status(slot) & 3) == 0)
            }
            Op::Controller => {
                let member = &mut members[i];
                let result = if let Some(machine) = &mut machines[i] {
                    let mut fresh = Vec::new();
                    let target = if machine.resync {
                        &mut fresh
                    } else {
                        &mut machine.output
                    };
                    let res = member.sample_checked(
                        Publication::Machine(target),
                        bus,
                        |behind, arena| traces.sample(i, arena, boundary, behind),
                    );
                    if machine.resync && matches!(res, Ok(true)) {
                        machine.output = fresh;
                        machine.resync = false;
                    }
                    res
                } else {
                    member.sample_checked(Publication::Commands(outputs), bus, |behind, arena| {
                        traces.sample(i, arena, boundary, behind)
                    })
                };
                match result {
                    Ok(true) => 1,
                    Ok(false) => 0,
                    Err(ScanError::Fault(msg)) => {
                        pending_fault = Some(msg);
                        2
                    }
                    Err(ScanError::Host(msg)) => {
                        host_error = Some(msg);
                        3
                    }
                }
            }
            Op::Fault => {
                let machine = machines[i].as_mut().unwrap();
                mnet.net.borrow_mut().net_fault(machine.slot);
                machine.fault = pending_fault.take().map(|fault| fault.to_string());
                machine.output = machine.off.clone();
                machine.resync = true;
                0
            }
            Op::Publish => {
                published = true;
                *dirty = false;
                for (i, m) in machines.iter().enumerate() {
                    let Some(m) = m else { continue };
                    for (&pin, value) in members[i].outputs.pins.iter().zip(&m.output) {
                        if pin != OPEN {
                            bus.stage(pin, Signal::read(value));
                        }
                    }
                }
                let mut commands = outputs.values_mut();
                let mut at = 0;
                for &(index, member, local) in &mnet.text_outputs {
                    let Some(dst) = index.checked_sub(at).and_then(|skip| commands.nth(skip))
                    else {
                        host_error = Some("Invalid machine text output binding".into());
                        return 3;
                    };
                    at = index + 1;
                    let Some(Value::String(from)) =
                        machines[member].as_ref().unwrap().output.get(local)
                    else {
                        continue;
                    };
                    if let Value::String(to) = dst {
                        if to != from {
                            to.clone_from(from);
                        }
                    } else {
                        *dst = Value::String(from.clone());
                    }
                }
                0
            }
            _ => {
                host_error = Some("Unexpected PLC group operation".into());
                3
            }
        });
        if !ok {
            return Err(host_error
                .map(ScanError::Host)
                .or_else(|| pending_fault.map(ScanError::Fault))
                .unwrap_or_else(|| ScanError::Host("PLC group dispatch failed".into())));
        }
        bus.commit(outputs);
        if published {
            self.release_retired(outputs, bus);
        }
        Ok(())
    }

    pub(super) fn trial_scope(&self, index: usize) -> Option<&str> {
        if self.machines[index].is_some() {
            None
        } else {
            self.names[index].as_deref()
        }
    }

    pub(super) fn owner(&self, name: &str) -> usize {
        if let Some((device, _)) = name.split_once("::")
            && let Some(owner) = self.devices.get(&device.to_ascii_uppercase())
        {
            return *owner;
        }
        name.split_once('.')
            .and_then(|(instance, _)| self.instances.get(&instance.to_ascii_uppercase()).copied())
            .unwrap_or(self.main)
    }

    // A named local controller exposes "Cell::Count" to its parts, while
    // its program still declares "Count". Device paths keep their prefix.
    pub(super) fn local_watch<'a>(&self, name: &'a str) -> Option<(usize, &'a str)> {
        let (controller, tag) = name.split_once("::")?;
        let index = self.names.iter().position(|n| {
            n.as_deref()
                .is_some_and(|n| n.eq_ignore_ascii_case(controller))
        })?;
        self.machines[index].is_none().then_some((index, tag))
    }

    pub(super) fn prepare_edit<'a>(&self, source: &'a str) -> Option<super::PreparedEdit<'a>> {
        if self.members.len() != 1 || self.names[0].is_some() || self.network.is_some() {
            return None;
        }
        self.members[0].prepare_edit(source)
    }

    pub(super) fn commit_edit(
        &mut self,
        edit: super::PreparedEdit,
        warm: bool,
        editor: Option<&Value>,
    ) -> Result<Option<bool>, String> {
        let moved = self.members[0].commit_edit(edit, warm, editor)?;
        if moved == Some(true) {
            // Traces hold arena offsets.
            self.rebind_traces();
        }
        Ok(moved)
    }

    #[cfg(test)]
    pub(super) fn apply_program(&mut self, source: &str, warm: bool) -> Result<bool, String> {
        let Some(edit) = self.prepare_edit(source) else {
            return Ok(false);
        };
        Ok(self.commit_edit(edit, warm, None)?.is_some())
    }

    pub(super) fn writable(&self) -> Vec<String> {
        self.members
            .iter()
            .enumerate()
            .filter(|(i, _)| self.roles[*i] != 2)
            .flat_map(|(i, member)| {
                member
                    .writable()
                    .into_iter()
                    .filter(move |s| self.owner(s) == i)
            })
            .collect()
    }

    pub(super) fn writable_values(&self) -> Vec<String> {
        self.members
            .iter()
            .enumerate()
            .filter(|(i, _)| self.roles[*i] != 2)
            .flat_map(|(i, member)| {
                member
                    .writable_values()
                    .into_iter()
                    .filter(move |s| self.owner(s) == i)
            })
            .collect()
    }

    pub(super) fn watch_instance(&self) -> Option<&str> {
        self.members[self.main].config["watchInstance"].as_str()
    }

    pub(super) fn writable_scalars(&self) -> Vec<(&str, super::watch::ScalarAccess)> {
        let mut scalars: Vec<_> = self
            .members
            .iter()
            .enumerate()
            .filter(|(i, _)| self.roles[*i] != 2)
            .flat_map(|(i, member)| {
                member
                    .writable_scalars()
                    .filter(move |(name, _)| self.owner(name) == i)
            })
            .collect();
        scalars.sort_unstable_by_key(|&(name, _)| name);
        scalars
    }

    pub(super) fn writable_arrays(&self) -> Vec<super::watch::ArrayColumn<'_>> {
        let mut arrays: Vec<_> = self
            .members
            .iter()
            .enumerate()
            .filter(|(i, _)| self.roles[*i] != 2)
            .flat_map(|(i, member)| {
                member
                    .writable_arrays()
                    .filter(move |(name, ..)| self.owner(name) == i)
            })
            .collect();
        arrays.sort_unstable();
        arrays
    }

    /// Stop and restart publish the machine's offline image immediately.
    pub(super) fn command(&mut self, msg: &Value, outputs: &mut Tags) -> Result<bool, String> {
        if msg["type"] == "controlMachinePlc" {
            let name = msg["name"].as_str().ok_or("Missing machine PLC name")?;
            let action = msg["action"].as_str().ok_or("Missing machine PLC action")?;
            let code = ACTIONS
                .iter()
                .position(|&a| a == action)
                .ok_or("Invalid machine PLC action")? as u8;
            let Some(mnet) = &self.network else {
                return Ok(false);
            };
            let Some(i) = self
                .machines
                .iter()
                .position(|m| m.as_ref().is_some_and(|m| m.name == name))
            else {
                return Ok(false);
            };
            if action == "restart" {
                self.members[i].restart()?;
                self.machines[i].as_mut().unwrap().fault = None;
            }
            let slot = self.machines[i].as_ref().unwrap().slot;
            mnet.net.borrow_mut().net_action(slot, code);
            if action == "stop" || action == "restart" {
                let m = self.machines[i].as_mut().unwrap();
                m.output = m.off.clone();
                m.resync = true;
                self.publish_outputs(outputs);
                return Ok(true);
            }
            return Ok(false);
        }
        if self.members.len() == 1 && self.names[0].is_none() && self.network.is_none() {
            self.members[0].command(msg)?;
            return Ok(false);
        }
        match msg["type"].as_str() {
            Some("setForces") => {
                let mut split = vec![Tags::new(); self.members.len()];
                for (name, v) in msg["forces"].as_object().ok_or("Missing PLC forces")? {
                    split[self.owner(name)].insert(name.clone(), v.clone());
                }
                // A bad name on a later device must not clear earlier holds.
                let mut prepared = Vec::new();
                let mut modules = Vec::new();
                for (member, forces) in self.members.iter_mut().zip(split) {
                    if member.module.is_some() {
                        modules.push((member, forces));
                        continue;
                    }
                    let words = member.watch.prepare_hold(&member.program, &forces)?;
                    prepared.push((member, forces, words));
                }
                for (member, forces, words) in prepared {
                    member
                        .watch
                        .install_hold(&mut member.program, &forces, &words)?;
                }
                for (member, forces) in modules {
                    member.hold_module(&forces);
                }
                Ok(())
            }
            Some("writePlcVars") => {
                self.write_values(msg["values"].as_object().ok_or("Missing PLC writes")?)
            }
            Some("forceTag") => {
                let i = self.owner(msg["name"].as_str().ok_or("Missing PLC variable")?);
                if self.roles[i] == 2 {
                    return Err("Missing PLC variable".into());
                }
                self.members[i].command(msg)
            }
            Some("resetScanTimes") => self
                .members
                .iter_mut()
                .enumerate()
                .filter(|(i, _)| self.roles[*i] != 2)
                .try_for_each(|(_, m)| m.command(msg)),
            Some("setScanPeriod") if !self.has_project_program() => Ok(()),
            _ => self.members[self.main].command(msg),
        }?;
        Ok(false)
    }

    pub(crate) fn frame(&self, commands: &Tags, watch: bool) -> Value {
        if let Some(plc) = self.primary() {
            return plc.frame(commands, watch);
        }
        let mut frame = self.status(watch);
        frame["inputs"] = Value::Object(self.inputs());
        frame["outputs"] = Value::Object(self.outputs(commands));
        frame
    }

    fn input_values(&self) -> impl Iterator<Item = (&String, Cow<'_, Value>)> {
        self.members
            .iter()
            .zip(&self.roles)
            .filter(|(_, role)| **role != 2)
            .flat_map(|(member, _)| member.input_values())
    }

    fn inputs(&self) -> Tags {
        self.input_values()
            .map(|(name, value)| (name.clone(), value.into_owned()))
            .collect()
    }

    pub(crate) fn output_values<'a>(
        &'a self,
        commands: &'a Tags,
    ) -> impl Iterator<Item = (&'a String, &'a Value)> {
        // Commands follow driven() order. Advance past unreleased rows too.
        // An old image held across a wiring edit can still have a different order.
        let mut ordered = commands.iter();
        self.members
            .iter()
            .enumerate()
            .flat_map(|(i, member)| {
                let previous = self.previous_outputs.get(i).and_then(Option::as_ref);
                let names = previous.map_or(&member.outputs.names, |old| &old.names);
                let machine = if previous.is_none() {
                    self.machines[i].as_ref()
                } else {
                    None
                };
                let released = self.roles[i] != 2 && member.scans() != 0;
                names
                    .iter()
                    .enumerate()
                    .map(move |(slot, name)| (name, slot, machine, released))
            })
            .filter_map(move |(name, slot, machine, released)| {
                let row = ordered.next();
                let value = if let Some(machine) = machine {
                    machine.output.get(slot)?
                } else if released {
                    match row {
                        Some((key, value)) if key == name => value,
                        _ => commands.get(name)?,
                    }
                } else {
                    return None;
                };
                Some((name, value))
            })
    }

    fn outputs(&self, commands: &Tags) -> Tags {
        self.output_values(commands)
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect()
    }

    fn status(&self, watch: bool) -> Value {
        let mut values = Tags::new();
        let mut times = Vec::new();
        let mut overruns = 0.0;
        let mut primary = Tags::new();
        let mut machine_plcs = Vec::new();
        let mut first_scans = None;
        for (i, member) in self.members.iter().enumerate() {
            if self.roles[i] == 2 {
                continue;
            }
            if first_scans.is_none() {
                first_scans = Some(member.scans());
            }
            let mut shot = member.status(watch);
            if let (Some(machine), Some(mnet)) = (&self.machines[i], &self.network) {
                let status = mnet.net.borrow_mut().net_status(machine.slot);
                machine_plcs.push(machine_status(machine, status, member.scans()));
            }
            overruns += shot["overruns"].as_f64().unwrap_or(0.0);
            if let Value::Array(tasks) = shot["scanTimes"].take() {
                let prefix = self.names[i]
                    .as_deref()
                    .map(|ctrl| self.machines[i].as_ref().map_or(ctrl, |m| m.name.as_str()));
                for mut row in tasks {
                    if let Some(name) = prefix {
                        let task = row["task"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .unwrap_or("Main");
                        row["task"] = format!("{name}::{task}").into();
                    }
                    times.push(row);
                }
            }
            if let Value::Object(other) = shot["watch"].take() {
                if self.names[i].is_none() {
                    primary = other;
                } else {
                    values.extend(other);
                }
            }
        }
        let scans_run = if self.roles[self.main] != 2 {
            self.members[self.main].scans()
        } else {
            first_scans.unwrap_or(0)
        };
        let mut result = json!({"scansRun":scans_run,
             "overruns":overruns, "scanTimes":times});
        if self.network.is_some() {
            result["machinePlcs"] = Value::Array(machine_plcs);
        }
        if watch {
            values.extend(primary);
            result["watch"] = Value::Object(values);
        }
        result
    }
}
