//! Per-step controller and writer values, independent of the frame cadence.
//! Slot order is stable until an I/O binding or a writer's membership changes.
use super::{Output, Run, Value, World, json};
use std::collections::HashMap;
use std::rc::Rc;

// Flush dense bursts separately. Limit both event count and escaped JSON size
// so a long pause between publications cannot grow an unbounded queue.
const MAX_CHANGES: usize = 16_384;
const MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default, Clone)]
enum Sample {
    #[default]
    Missing,
    Flag(bool),
    Number(f64),
    Text(Rc<str>),
}

impl Sample {
    fn replace(&mut self, value: &Value) -> bool {
        match (&*self, value) {
            (Self::Flag(a), Value::Bool(b)) if a == b => return false,
            (Self::Number(a), Value::Number(b))
                if Some(a.to_bits()) == b.as_f64().map(f64::to_bits) =>
            {
                return false;
            }
            (Self::Text(a), Value::String(b)) if &**a == b => return false,
            _ => {}
        }
        *self = match value {
            Value::Bool(v) => Self::Flag(*v),
            Value::Number(v) => Self::Number(v.as_f64().unwrap_or_default()),
            Value::String(v) => Self::Text(Rc::from(v.as_str())),
            _ => return false,
        };
        true
    }

    fn json(self) -> Value {
        match self {
            Self::Flag(v) => v.into(),
            Self::Number(v) => v.into(),
            Self::Text(v) => v.as_ref().into(),
            Self::Missing => unreachable!(),
        }
    }
}

#[test]
fn sample_keeps_transitions_between_signed_zeros() {
    let mut held = Sample::Missing;
    for value in [0.0_f64, -0.0, 0.0] {
        assert!(held.replace(&json!(value)));
        assert!(!held.replace(&json!(value)));
        assert_eq!(
            held.clone().json().as_f64().unwrap().to_bits(),
            value.to_bits()
        );
    }
}

struct Change {
    time: f64,
    part: Option<Rc<str>>,
    tag: Rc<str>,
    value: Sample,
}

#[derive(Default)]
struct Pending {
    changes: Vec<Change>,
    bytes: usize,
    muted: bool,
}

impl Pending {
    fn push<P: Output>(
        &mut self,
        time: f64,
        part: &Option<Rc<str>>,
        cell: &Cell,
    ) -> Result<(), String> {
        if self.muted {
            return Ok(());
        }
        let text = match &cell.value {
            Sample::Text(s) => s.len(),
            _ => 0,
        };
        let units = cell.tag.len() + part.as_deref().map_or(0, str::len) + text;
        let bytes = 128usize.saturating_add(units.saturating_mul(6));
        if self.changes.len() >= MAX_CHANGES || self.bytes.saturating_add(bytes) > MAX_BYTES {
            self.flush::<P>()?;
        }
        self.changes.push(Change {
            time,
            part: part.clone(),
            tag: Rc::clone(&cell.tag),
            value: cell.value.clone(),
        });
        self.bytes = self.bytes.saturating_add(bytes);
        if self.bytes >= MAX_BYTES {
            self.flush::<P>()?;
        }
        Ok(())
    }

    fn drain(&mut self) -> Option<Value> {
        if self.changes.is_empty() {
            return None;
        }
        self.bytes = 0;
        Some(Value::Array(
            self.changes
                .drain(..)
                .map(|event| {
                    let mut row = json!({"t":event.time, "tag":event.tag.as_ref()});
                    row["value"] = event.value.json();
                    if let Some(part) = event.part {
                        row["part"] = part.as_ref().into();
                    }
                    row
                })
                .collect(),
        ))
    }

    fn flush<P: Output>(&mut self) -> Result<(), String> {
        if let Some(changes) = self.drain() {
            let mut header = json!({"type":"tagChanges"});
            header["changes"] = changes;
            P::post(header)?;
        }
        Ok(())
    }
}

struct Cell {
    tag: Rc<str>,
    value: Sample,
}

#[derive(Default)]
struct Row {
    part: Option<Rc<str>>,
    cells: Vec<Cell>,
}

impl Row {
    fn bind<'a, I: Iterator<Item = &'a String>>(&mut self, names: impl Fn() -> I) {
        if self
            .cells
            .iter()
            .map(|c| &*c.tag)
            .eq(names().map(String::as_str))
        {
            return;
        }
        let mut old: HashMap<_, _> = self.cells.drain(..).map(|c| (c.tag, c.value)).collect();
        self.cells.extend(names().map(|name| {
            let (tag, value) = old
                .remove_entry(name.as_str())
                .unwrap_or_else(|| (Rc::from(name.as_str()), Sample::Missing));
            Cell { tag, value }
        }));
    }

    fn sample<'a, P: Output>(
        &mut self,
        time: f64,
        values: impl Iterator<Item = &'a Value>,
        pending: &mut Pending,
    ) -> Result<(), String> {
        for (cell, value) in self.cells.iter_mut().zip(values) {
            if cell.value.replace(value) {
                pending.push::<P>(time, &self.part, cell)?;
            }
        }
        Ok(())
    }
}

/// External values override the corresponding PLC cells. The resulting
/// history keeps the controller's order, then any additional external keys.
#[derive(Default)]
struct Inputs {
    row: Row,
    direct: bool,
    rebind: bool,
    commands: usize,
    routes: Vec<usize>,
    masked: Vec<bool>,
    changed: Vec<bool>,
}

impl Inputs {
    fn bind<'a>(&mut self, keys: impl Iterator<Item = &'a String>, links: &'a crate::Tags) {
        self.rebind = false;
        let mut names: Vec<_> = keys.collect();
        self.commands = names.len();
        self.routes.clear();
        if !links.is_empty() {
            let index: HashMap<_, _> = names
                .iter()
                .enumerate()
                .map(|(i, &k)| (k.as_str(), i))
                .collect();
            self.masked.clear();
            self.masked.resize(self.commands, false);
            for key in links.keys() {
                let slot = if let Some(&i) = index.get(key.as_str()) {
                    self.masked[i] = true;
                    i
                } else {
                    names.push(key);
                    names.len() - 1
                };
                self.routes.push(slot);
            }
            self.changed.resize(names.len(), false);
        }
        self.row.bind(|| names.iter().copied());
    }

    fn sample<P: Output>(
        &mut self,
        world: &World,
        time: f64,
        pending: &mut Pending,
    ) -> Result<(), String> {
        let outputs = world.outputs();
        let links = world.bus.link_tags();
        // A controller may not have released yet. A machine can also be
        // offline. Once all outputs use the ordered bus, sample it directly.
        if let Some(plc) = &world.plc
            && (self.rebind || !self.direct || self.commands != outputs.len())
        {
            let published = || plc.output_values(outputs);
            self.direct = published()
                .map(|(_, value)| std::ptr::from_ref(value))
                .eq(outputs.values().map(std::ptr::from_ref));
            if !self.direct {
                let names = || published().map(|(key, _)| key);
                if self.rebind
                    || self.routes.len() != links.len()
                    || !names().map(String::as_str).eq(self
                        .row
                        .cells
                        .iter()
                        .take(self.commands)
                        .map(|c| &*c.tag))
                {
                    self.bind(names(), links);
                }
                return self.read::<P>(published().map(|(_, value)| value), links, time, pending);
            }
            self.rebind = true;
        }
        if self.rebind || self.commands != outputs.len() || self.routes.len() != links.len() {
            self.bind(outputs.keys(), links);
        }
        self.read::<P>(outputs.values(), links, time, pending)
    }

    fn read<'a, P: Output>(
        &mut self,
        values: impl Iterator<Item = &'a Value>,
        links: &'a crate::Tags,
        time: f64,
        pending: &mut Pending,
    ) -> Result<(), String> {
        if links.is_empty() || self.commands == 0 {
            return self
                .row
                .sample::<P>(time, values.chain(links.values()), pending);
        }
        for (i, value) in values.enumerate() {
            if !self.masked[i] {
                self.changed[i] = self.row.cells[i].value.replace(value);
            }
        }
        for (&i, value) in self.routes.iter().zip(links.values()) {
            self.changed[i] = self.row.cells[i].value.replace(value);
        }
        for (changed, cell) in self.changed.iter().zip(&self.row.cells) {
            if *changed {
                pending.push::<P>(time, &None, cell)?;
            }
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct History {
    pending: Pending,
    inputs: Inputs,
    parts: Vec<Row>,
    layout: Option<(u64, u32, bool)>,
}

impl History {
    /// Continue a history that already has the values of the last step.
    pub(super) fn resume<P: Output>(world: &World, scene: u32) -> Result<Self, String> {
        let mut history = Self::default();
        history.pending.muted = true;
        history.sample::<P>(world, scene, world.steps())?;
        history.pending.muted = false;
        Ok(history)
    }

    pub(super) fn command(&mut self, op: &str, msg: &Value) {
        if matches!(
            op,
            "runProgram" | "stopProgram" | "setDrivenTags" | "rebindProgram"
        ) {
            self.inputs.rebind = true;
        }
        if op == "setTags" {
            let inputs = &mut self.inputs;
            inputs.rebind |= !msg["tags"].as_object().is_some_and(|tags| {
                tags.keys()
                    .map(String::as_str)
                    .eq(inputs.routes.iter().map(|&i| &*inputs.row.cells[i].tag))
            });
        }
    }

    pub(super) fn sample<P: Output>(
        &mut self,
        world: &World,
        scene: u32,
        step: u64,
    ) -> Result<(), String> {
        let time = step as f64 / f64::from(world.hz());
        let layout = (world.bus.tag_revision, scene, world.is_guided());
        let bind = self.layout != Some(layout);
        if bind {
            self.layout = Some(layout);
            if !self
                .parts
                .iter()
                .map(|row| row.part.as_deref().unwrap())
                .eq(world.frames().map(|(id, _)| id))
            {
                let mut old: HashMap<_, _> = self
                    .parts
                    .drain(..)
                    .map(|row| (row.part.unwrap(), row.cells))
                    .collect();
                self.parts.extend(world.frames().map(|(id, _)| {
                    let (id, cells) = old
                        .remove_entry(id)
                        .unwrap_or_else(|| (Rc::from(id), Vec::new()));
                    Row {
                        part: Some(id),
                        cells,
                    }
                }));
            }
        }
        self.inputs.sample::<P>(world, time, &mut self.pending)?;
        for (row, (_, frame)) in self.parts.iter_mut().zip(world.frames()) {
            if bind || row.cells.len() != frame.tags.len() {
                row.bind(|| frame.tags.keys());
            }
            row.sample::<P>(time, frame.tags.values(), &mut self.pending)?;
        }
        Ok(())
    }

    pub(super) fn drain(&mut self) -> Option<Value> {
        self.pending.drain()
    }

    pub(super) fn flush<P: Output>(&mut self) -> Result<(), String> {
        self.pending.flush::<P>()
    }
}

impl<P: Output> Run<P> {
    pub(super) fn record_tags(&mut self, enabled: bool) -> Result<(), String> {
        if enabled && self.tags.is_none() {
            let mut tags = History::default();
            if self.world.steps() > 0 {
                tags.sample::<P>(&self.world, self.scene_revision, self.world.steps())?;
                tags.flush::<P>()?;
            }
            self.tags = Some(tags);
        } else if !enabled && let Some(mut tags) = self.tags.take() {
            tags.flush::<P>()?;
        }
        Ok(())
    }
}
