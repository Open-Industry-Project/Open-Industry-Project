//! Bind a placement's names once. A trial keeps the checked program and
//! ordered ports while each run owns its pins, registers and output history.
use super::*;
use oip_signals::devices::LogicImage;
use std::sync::Arc;

#[derive(Deserialize)]
struct Port {
    tag: String,
    #[serde(rename = "type")]
    kind: Type,
    #[serde(default)]
    previous: bool,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "UPPERCASE")]
enum Type {
    Bool,
    Int,
    Dint,
    Real,
}

#[derive(Deserialize)]
pub(super) struct Script {
    pub id: String,
    pub interface: String,
    pub params: Value,
}

struct Layout {
    inputs: Box<[Port]>,
    outputs: Box<[Port]>,
    script: Option<Script>,
}

pub(crate) struct Template {
    layout: Arc<Layout>,
    image: LogicImage,
}

impl Template {
    pub(crate) fn parse(spec: &Value) -> Result<Self, String> {
        let ports = |name: &str| {
            if spec[name]
                .as_array()
                .is_none_or(|rows| rows.len() > LogicImage::SLOTS)
            {
                return Err(format!("Invalid logic {name}"));
            }
            Box::<[Port]>::deserialize(&spec[name])
                .map_err(|e| format!("Invalid logic {name}: {e}"))
        };
        let inputs = ports("inputs")?;
        let outputs = ports("outputs")?;
        let script = spec
            .get("script")
            .map(Script::deserialize)
            .transpose()
            .map_err(|err| format!("Invalid OIP binding: {err}"))?;
        let fields = spec["fields"].as_array().ok_or("Missing logic fields")?;
        let words = |name: &str, limit| {
            if spec[name]
                .as_array()
                .is_none_or(|values| values.len() > limit)
            {
                return Err(format!("Invalid logic {name}"));
            }
            Box::<[f64]>::deserialize(&spec[name]).map_err(|e| format!("Invalid logic {name}: {e}"))
        };
        let registers = words("registers", LogicImage::SLOTS)?;
        let code = words("code", 5 * LogicImage::SLOTS)?;
        let image = LogicImage::new(fields.len(), registers, &code, inputs.len(), outputs.len())
            .ok_or("Invalid logic program")?;
        Ok(Self {
            layout: Arc::new(Layout {
                inputs,
                outputs,
                script,
            }),
            image,
        })
    }

    pub(super) fn start(&self, plan: &mut Plan, row: usize) -> Result<Box<Logic>, String> {
        if !plan.bind_image(row, &self.image) {
            return Err("Invalid logic component row".into());
        }
        Ok(Box::new(Logic {
            layout: Arc::clone(&self.layout),
            inputs: Vec::with_capacity(self.layout.inputs.len()),
            outputs: Vec::with_capacity(self.layout.outputs.len()),
        }))
    }
}

#[derive(Clone, Copy)]
enum Reader {
    Drive(usize),
    Previous(usize),
}

#[derive(Clone)]
pub(super) struct Logic {
    layout: Arc<Layout>,
    inputs: Vec<Reader>,
    outputs: Vec<(usize, bool)>,
}

impl Logic {
    pub(super) fn script(&self) -> Option<&Script> {
        self.layout.script.as_ref()
    }

    pub(super) fn bind_outputs(
        &mut self,
        io: &mut LogicIo,
        bus: &mut Bus,
        mut initial: Option<&mut Fields>,
    ) {
        self.outputs.clear();
        for port in &self.layout.outputs {
            let pin = bus.sensor(&port.tag);
            self.outputs.push((pin, port.kind == Type::Bool));
            if pin != OPEN {
                bus.writer(pin, io.row.unwrap());
                io.outputs.insert(port.tag.clone(), pin);
                if let Some(tags) = &mut initial {
                    tags.insert(port.tag.clone(), Value::Null);
                }
            }
        }
    }

    pub(super) fn bind_inputs(
        &mut self,
        io: &mut LogicIo,
        bus: &mut Bus,
        driven: &Tags,
        frame: &Frame,
    ) {
        self.inputs.clear();
        for port in &self.layout.inputs {
            self.inputs.push(if port.previous {
                Reader::Previous(io.remember(&port.tag, &frame.tags))
            } else if !port.tag.is_empty() && driven.contains_key(&port.tag) {
                let pin = bus.drive(&port.tag);
                bus.watch(pin, io.row.unwrap());
                Reader::Drive(pin)
            } else {
                Reader::Drive(OPEN)
            });
        }
    }

    pub(super) fn sample(&self, inputs: &mut [f64], bus: &Bus, io: &LogicIo) -> bool {
        let mut changed = false;
        for (slot, port) in inputs.iter_mut().zip(&self.inputs) {
            let next = match *port {
                Reader::Previous(pin) => io.previous[pin].1,
                Reader::Drive(pin) => bus.command(pin),
            };
            changed |= slot.to_bits() != next.to_bits();
            *slot = next;
        }
        changed
    }

    pub(super) fn restore_feedback(&self, io: &mut LogicIo, tags: &Fields) {
        for (reader, port) in self.inputs.iter().zip(&self.layout.inputs) {
            if let Reader::Previous(index) = *reader {
                io.previous[index].1 = signal(tags, &port.tag);
            }
        }
    }

    pub(super) fn aligned(&self, order: &[usize]) -> bool {
        !order.is_empty()
            && !order.contains(&OPEN)
            && order
                .iter()
                .copied()
                .eq(self.outputs.iter().map(|&(pin, _)| pin))
    }

    /// With one writer and one fixed field per port, the bus still holds
    /// this placement's last sample. Only changed cells need a frame write.
    pub(super) fn publish_aligned(&self, outputs: &[f64], bus: &mut Bus, tags: &mut Fields) {
        for (i, (&value, &(pin, bit))) in outputs.iter().zip(&self.outputs).enumerate() {
            let old = &mut bus.samples[pin];
            let sample = Signal::number(value, bit);
            if old.kind != sample.kind || old.value.to_bits() != value.to_bits() {
                *old = sample;
                *tags.get_index_mut(i).unwrap().1 = sample.json();
            }
        }
    }

    pub(super) fn publish(&self, outputs: &[f64], bus: &mut Bus, mut first: Option<&mut Fields>) {
        for (i, (&value, &(pin, bit))) in outputs.iter().zip(&self.outputs).enumerate() {
            if pin != OPEN {
                let sample = Signal::number(value, bit);
                bus.samples[pin] = sample;
                if let Some(tags) = &mut first {
                    put(tags, &self.layout.outputs[i].tag, sample.json());
                }
            }
        }
    }
}
