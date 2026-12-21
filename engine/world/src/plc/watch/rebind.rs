//! Wiring changes select other cells of the same program. The compiler's
//! scalar offsets and compact-array strides already live in the Watch index.
use super::{Plc, Ports, cells::Wiring};
use serde_json::Value;
use std::collections::HashSet;

impl Plc {
    pub(in crate::plc) fn rewire(
        &self,
        wired: &Value,
        scope: Option<&str>,
        peer_inputs: &[(usize, &str)],
        peer_outputs: &[(usize, &str)],
    ) -> Option<(Ports, Ports)> {
        // The editor retains the current controller links and machine
        // parameters when the scene changes. A new connection needs validation.
        let links = |v: &Value| v["links"].as_array().is_some_and(|rows| !rows.is_empty());
        let params = |v: &Value| v["parameters"].as_object().is_some_and(|o| !o.is_empty());
        if (links(wired) || links(&self.config)) && wired["links"] != self.config["links"]
            || (params(wired) || params(&self.config))
                && wired["parameters"] != self.config["parameters"]
        {
            return None;
        }
        let prefix = scope.map(|name| format!("{name}::")).unwrap_or_default();
        let lookup = |name: &str| {
            self.watch
                .cells
                .port(name, self.config["aliases"][name].as_str())
        };
        let mut taken = HashSet::new();
        let mut select = |previous: &Ports,
                          key: &str,
                          direction: Wiring,
                          peers: &[(usize, &str)]|
         -> Option<Ports> {
            let mut names = Vec::new();
            for scoped in &previous.names {
                let name = scoped.strip_prefix(&prefix)?;
                if lookup(name)?.1 == Wiring::Fixed {
                    taken.insert(name.to_owned());
                    names.push(name.to_owned());
                }
            }
            for value in wired[key].as_array()? {
                let name = value.as_str()?;
                if let Some((_, role)) = lookup(name)
                    && (role == Wiring::Local || role == direction)
                    && taken.insert(name.to_owned())
                {
                    names.push(name.to_owned());
                }
            }
            // The same cell can be selected by a part and several links.
            // Keep network-only cells after the part ports, in channel order.
            for &(_, name) in peers {
                if taken.insert(name.to_owned()) {
                    names.push(name.to_owned());
                }
            }
            let mut ports = Ports::resolve(names, |name| lookup(name).map(|p| p.0)).ok()?;
            if !prefix.is_empty() {
                for name in &mut ports.names {
                    name.insert_str(0, &prefix);
                }
            }
            Some(ports)
        };
        let inputs = select(&self.inputs, "inputs", Wiring::Input, peer_inputs)?;
        let outputs = select(&self.outputs, "outputs", Wiring::Output, peer_outputs)?;
        Some((inputs, outputs))
    }

    pub(in crate::plc) fn replace_ports(&mut self, mut inputs: Ports, mut outputs: Ports) {
        // Until a new release, Watch still describes the last completed scan.
        if self.scans() != 0 && self.watch.previous_inputs.is_none() {
            self.watch.previous_inputs = Some(self.watch.inputs(&self.inputs));
        }
        self.reset_input_buffers(inputs.names.len());
        inputs.batches = self.inputs.batches;
        outputs.batches = self.outputs.batches;
        self.inputs = inputs;
        self.outputs = outputs;
        self.refresh_outputs = true;
    }

    pub(in crate::plc) fn reset_input_buffers(&mut self, len: usize) {
        self.watch.latched = vec![0; len];
        self.watch.values = vec![0.; len];
        self.watch.texts.clear();
        self.input_kinds = vec![0; len];
    }
}
