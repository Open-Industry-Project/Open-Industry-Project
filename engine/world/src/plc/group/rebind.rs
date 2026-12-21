//! A live wiring edit changes one controller's ports. Keep the same
//! scheduler, network queues, held forces and compiled program.
use super::super::Ports;
use super::Group;
use crate::World;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[cfg(test)]
mod tests;

struct Rebind {
    inputs: Ports,
    outputs: Ports,
    channels: Vec<(usize, usize)>,
}

impl Group {
    fn prepare_rebind(&self, index: usize, wired: &Value) -> Option<Rebind> {
        let member = &self.members[index];
        let scope = self.names[index]
            .as_deref()
            .filter(|_| self.machines[index].is_none());
        // The live network owns the endpoints and any pending deliveries.
        // Moving a part port can change their indices without changing a link.
        let mut targets = Vec::new();
        let mut sources = Vec::new();
        if let Some(network) = &self.network {
            for (i, ch) in network.channels.iter().enumerate() {
                if ch.source == index {
                    sources.push((i, member.outputs.names[ch.source_port].as_str()));
                } else if ch.target == index {
                    targets.push((i, member.inputs.names[ch.target_port].as_str()));
                }
            }
        }
        let (inputs, outputs) = member.rewire(wired, scope, &targets, &sources)?;
        let used: HashSet<_> = outputs.names.iter().collect();
        if self.members.iter().enumerate().any(|(i, other)| {
            i != index && other.outputs.names.iter().any(|name| used.contains(name))
        }) {
            return None;
        }
        let mut channels = Vec::with_capacity(targets.len() + sources.len());
        for (endpoints, ports) in [(targets, &inputs), (sources, &outputs)] {
            if endpoints.is_empty() {
                continue;
            }
            let slots: HashMap<_, _> = ports
                .names
                .iter()
                .enumerate()
                .map(|(i, name)| (name.as_str(), i))
                .collect();
            for (channel, name) in endpoints {
                channels.push((channel, *slots.get(name)?));
            }
        }
        Some(Rebind {
            inputs,
            outputs,
            channels,
        })
    }

    fn rebind(&mut self, index: usize, edit: Rebind) {
        let Rebind {
            inputs,
            outputs,
            channels,
        } = edit;
        if let Some(network) = &mut self.network {
            for (channel, pin) in channels {
                let ch = &mut network.channels[channel];
                if ch.source == index {
                    ch.source_port = pin;
                } else {
                    ch.target_port = pin;
                }
            }
        }
        let member = &self.members[index];
        if let Some(machine) = &mut self.machines[index] {
            let previous: HashMap<_, _> =
                member.outputs.names.iter().zip(&machine.output).collect();
            let off: Vec<_> = (0..outputs.names.len())
                .map(|i| outputs.offline(i).1)
                .collect();
            if !machine.output.is_empty() {
                machine.output = outputs
                    .names
                    .iter()
                    .zip(&off)
                    .map(|(name, fallback)| previous.get(name).copied().unwrap_or(fallback).clone())
                    .collect();
            }
            machine.off = off;
        }
        self.remember_outputs(index, &outputs.names);
        self.members[index].replace_ports(inputs, outputs);
    }
}

impl World {
    pub(crate) fn rebind_program(
        &mut self,
        msg: &Value,
        scene: &Value,
        catalog: &[u8],
        edits: &mut Option<crate::SceneEdits>,
    ) -> Result<bool, crate::plc::ScanError> {
        let controller = match msg.get("controller") {
            None | Some(Value::Null) => None,
            Some(Value::String(name)) => Some(name.as_str()),
            _ => return Ok(false),
        };
        let Some(plc) = &self.plc else {
            return Ok(true);
        };
        let Some(index) = plc.names.iter().position(|n| n.as_deref() == controller) else {
            // A queued edit can outlive its controller.
            self.try_scans()?;
            return Ok(true);
        };
        // A declined edit must not advance a pending scan before handoff.
        let Some(edit) = plc.prepare_rebind(index, &msg["wired"]) else {
            return Ok(false);
        };
        if !self
            .prepare_drives(&edit.outputs.names, scene, catalog, edits)
            .map_err(crate::plc::ScanError::Host)?
        {
            return Ok(false);
        }
        self.try_scans()?;
        let plc = self.plc.as_mut().unwrap();
        let member = &plc.members[index];
        if edit.inputs.names == member.inputs.names && edit.outputs.names == member.outputs.names {
            return Ok(true);
        }
        plc.rebind(index, edit);
        let names = plc.driven();
        self.replace_outputs(names);
        self.bind_bus();
        Ok(true)
    }
}
