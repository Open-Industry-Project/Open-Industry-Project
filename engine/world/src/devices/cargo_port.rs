use super::*;

#[derive(Clone)]
pub(super) struct CargoPort {
    kind: u8,
    mark: String,
    valid: Field,
    command: [String; 2],
    inputs: [Input; 2],
    pub(super) local: Option<[LocalPort; 2]>,
    reading: Option<f64>,
    pending: Option<(usize, f64)>,
}

impl CargoPort {
    pub(super) fn new(spec: &Value) -> Result<Self, String> {
        let kind = match (key(spec, "kind"), key(spec, "type")) {
            ("cargoMark", "REAL") => 0,
            ("cargoMark", "BOOL") => 1,
            ("cargoMark", "INT") => 2,
            ("cargoMark", "DINT") => 3,
            ("cargoMass", "REAL") => 4,
            _ => return Err("Invalid cargo port type".into()),
        };
        Ok(Self {
            kind,
            mark: key(spec, "mark").into(),
            valid: Field::from(key(spec, "valid")),
            command: ["enable", "value"].map(|name| key(spec, name).into()),
            inputs: Default::default(),
            local: spec["enableFrom"]
                .as_str()
                .map(|name| [LocalPort::new(name), LocalPort::new(key(spec, "valueFrom"))]),
            reading: None,
            pending: None,
        })
    }

    pub(super) fn bind(&mut self, io: &mut LogicIo, frame: &Frame, bus: &mut Bus, driven: &Tags) {
        if let Some(locals) = &mut self.local {
            for port in locals {
                port.bind(io, frame);
            }
        } else {
            self.inputs = self.command.each_ref().map(|s| Input::bind(bus, driven, s));
        }
    }

    pub(super) fn sample(
        &mut self,
        hit: Option<(u32, Option<&Tags>)>,
        cargo: &crate::Cargo,
        bus: &Bus,
        io: &LogicIo,
    ) {
        self.reading = None;
        self.pending = None;
        let Some((id, marks)) = hit else { return };
        let Some(row) = cargo.by_id(id) else { return };
        let (enable, value) = if let Some([enable, value]) = &self.local {
            (enable.value(io) != 0., value.value(io))
        } else {
            let [enable, value] = self.inputs;
            (enable.value(bus) != 0. && value.bound(), value.value(bus))
        };
        let (sample, writable) = if self.kind == 4 {
            let kg = cargo.mass(row);
            (kg, kg.is_some())
        } else {
            let raw = marks.and_then(|m| m.get(&self.mark));
            let sample = raw.and_then(|v| {
                if self.kind == 1 {
                    v.as_bool().map(f64::from)
                } else {
                    v.as_f64()
                }
            });
            (sample, raw.is_none() || sample.is_some())
        };
        let flags = cargo_flags(
            self.kind,
            sample.unwrap_or(f64::NAN),
            writable,
            enable,
            value,
        );
        if flags & HIGH != 0 {
            self.reading = sample;
        }
        if flags & WRITE != 0 {
            self.pending = Some((row, value));
        }
    }

    fn typed(&self, x: f64) -> Value {
        if self.kind == 1 {
            Value::Bool(x != 0.)
        } else {
            x.into()
        }
    }

    pub(super) fn publish(&mut self, tag: &mut Field, frame: &mut Frame) {
        tag.set(&mut frame.tags, self.typed(self.reading.unwrap_or(0.)));
        self.valid.set(&mut frame.tags, self.reading.is_some());
    }
}

impl Device {
    // Read the entire placement before applying writes in source order.
    // Rows stay valid until a dispenser or sink runs.
    pub(crate) fn apply_cargo(
        &mut self,
        cargo: &mut crate::Cargo,
        rig: Option<&Rig>,
    ) -> Result<(), String> {
        for &i in &self.cargo_ports {
            match &mut self.components[i].op {
                Operation::Cargo(port) => {
                    if let Some((row, value)) = port.pending {
                        if port.kind == 4 {
                            cargo.set_mass(row, value)?;
                        } else {
                            cargo.mark_hit(row, &port.mark, port.typed(value));
                        }
                    }
                }
                Operation::Zone(port) => port.apply(cargo, rig)?,
                _ => (),
            }
        }
        Ok(())
    }

    /// Swapping a product moves cargo rows, so this runs after every effect
    /// that uses rows.
    pub(crate) fn change_products(
        &mut self,
        id: &str,
        cargo: &mut crate::Cargo,
    ) -> Result<(), String> {
        for &i in &self.cargo_ports {
            if let Operation::Zone(port) = &mut self.components[i].op {
                port.change(id, cargo)?;
            }
        }
        Ok(())
    }

    /// Dressing heights are measured from the part's origin, at height `y`.
    pub(crate) fn set_floor(&mut self, y: f64) {
        for component in &mut self.components {
            if let Operation::Zone(port) = &mut component.op {
                port.set_floor(y);
            }
        }
    }

    pub(crate) fn zones(&self) -> impl Iterator<Item = &str> {
        self.cargo_ports
            .iter()
            .filter_map(|&i| match &self.components[i].op {
                Operation::Zone(port) => Some(port.zone.as_str()),
                _ => None,
            })
    }
}
