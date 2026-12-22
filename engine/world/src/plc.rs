//! A local controller owns its scan memory across physics steps. The
//! compiler supplies the offsets and task order for this particular image.
use crate::Tags;
use crate::bus::{Bus, OPEN, Signal};
use crate::clock::Instant;
use oip_plc_compiler::{Compiler, Field, Image, Record, Scalar};
pub(crate) use oip_plc_compiler::{SharedArrayRoots, array_element};
use oip_plc_host::{Modules, Program, desktop::ControllerMemory};
use oip_runtime::{
    plc::{Scheduler, TaskTimeline},
    plc_io,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

mod carry;
mod device;
mod fault;
mod group;
mod module;
mod text;
mod watch;
mod wiring;
pub(crate) use device::bind_device;
pub(crate) use group::{Group, GroupSnapshot, IoFrames};
pub(crate) use module::load as load_module;
pub(crate) use watch::BoundWatch;

#[derive(Debug)]
pub(super) enum ScanError {
    Fault(fault::Fault),
    Host(String),
}

impl ScanError {
    pub(super) fn into_string(self) -> String {
        match self {
            Self::Fault(msg) => format!("PLC scan failed: {msg}"),
            Self::Host(msg) => msg,
        }
    }
}

// Machines publish together after the group has scanned. The main program
// can publish directly to the world's command image.
enum Publication<'a> {
    Commands(&'a mut Tags),
    Machine(&'a mut Vec<Value>),
}

#[derive(Clone)]
struct Ports {
    names: Vec<String>,
    pins: Vec<usize>,
    contiguous: Option<usize>,
    rows: plc_io::Plan,
    formats: Vec<u32>,
    texts: Vec<(usize, text::Slot)>,
    // Input index and text slot for string declarations and scanner labels.
    readers: Vec<(usize, usize)>,
    published: Vec<(usize, text::Slot)>,
    values: Vec<f64>,
    batches: u64,
}

const TEXT: u32 = 9;

impl Ports {
    fn bind_numeric_span(&mut self) {
        self.contiguous = self.pins.first().copied().filter(|&start| {
            self.texts.is_empty()
                && start != OPEN
                && self.pins.iter().copied().eq(start..start + self.pins.len())
        });
    }

    fn sample(&mut self, kinds: &mut [u8], bus: &Bus) -> Result<(), ScanError> {
        if let Some(start) = self.contiguous {
            let samples = &bus.samples[start..start + self.pins.len()];
            for ((kind, value), sample) in kinds.iter_mut().zip(&mut self.values).zip(samples) {
                *kind = sample.kind;
                *value = sample.value;
            }
        } else {
            for (i, &pin) in self.pins.iter().enumerate() {
                if self.formats[i] != TEXT {
                    let sample = bus.samples[pin];
                    kinds[i] = sample.kind;
                    self.values[i] = sample.value;
                }
            }
        }
        for &(i, pin) in &self.readers {
            let sample = match bus.text(pin).as_deref() {
                None => Signal::default(),
                // Keep the raw label for Watch. BOOL reads nonempty strings as true.
                Some(Value::String(s)) => Signal {
                    kind: 3,
                    value: f64::from(self.formats[i] == 0 && !s.is_empty()),
                },
                Some(v) if v.is_boolean() || v.is_number() => Signal::read(v),
                Some(_) => {
                    return Err(ScanError::Host(format!(
                        "Invalid PLC input {}",
                        self.names[i]
                    )));
                }
            };
            kinds[i] = sample.kind;
            self.values[i] = sample.value;
        }
        Ok(())
    }

    fn offline(&self, i: usize) -> (u8, Value) {
        match self.formats[i] {
            0 => (1, Value::Bool(false)),
            TEXT => (3, Value::String(String::new())),
            _ => (2, Value::from(0.0)),
        }
    }
}

pub(crate) fn port_kind(field: &Field) -> Option<u32> {
    io_kind(field.scalar?)
}

fn io_kind(scalar: Scalar) -> Option<u32> {
    use Scalar::*;
    match scalar {
        String | Wstring | Ustring | Char | Wchar | Uchar => Some(TEXT),
        scalar => kind(scalar),
    }
}

fn kind(scalar: Scalar) -> Option<u32> {
    use Scalar::*;
    Some(match scalar {
        Bool => 0,
        Sint => 1,
        Usint | Byte => 2,
        Int => 3,
        Uint | Word => 4,
        Dint => 5,
        Udint | Dword => 6,
        Real => 7,
        Lreal | Date | Time | Tod | Dt => 8,
        _ => return None,
    })
}

struct Layout<'a> {
    fields: HashMap<String, (u32, &'a Field)>,
    inputs: Vec<String>,
    outputs: Vec<String>,
}

impl<'a> Layout<'a> {
    fn new(image: &'a Image) -> Result<Self, String> {
        let mut fields = HashMap::new();
        let mut inputs = Vec::new();
        let mut outputs = Vec::new();
        let mut add = |name: String, base: u32, f: &'a Field| {
            if f.hidden && f.location.is_none() {
                return;
            }
            let port = (base + f.offset, f);
            if let Some(address) = &f.location {
                fields.entry(address.to_ascii_uppercase()).or_insert(port);
            }
            fields.insert(name.to_ascii_uppercase(), port);
            match f.section {
                1 => inputs.push(name),
                2 => outputs.push(name),
                _ => {}
            }
        };
        // The first eight bytes are the compiler's fault guard.
        for f in &image.globals.fields {
            add(f.name.clone(), 8, f);
        }
        if let Some(schedule) = &image.schedule {
            let programs: Vec<_> = std::iter::once(&image.main).chain(&image.others).collect();
            for instance in &schedule.instances {
                let record = programs
                    .get(instance.program)
                    .ok_or("Invalid PLC program index")?;
                for f in &record.fields {
                    let name = if record.name.is_empty() {
                        f.name.clone()
                    } else {
                        format!("{}.{}", instance.name, f.name)
                    };
                    add(name, instance.base, f);
                }
            }
        } else {
            for f in &image.main.fields {
                add(f.name.clone(), image.base, f);
            }
        }
        Ok(Self {
            fields,
            inputs,
            outputs,
        })
    }

    fn bind(&self, ports: &Value, aliases: &Value, defaults: &[String]) -> Result<Ports, String> {
        let names = if ports.is_null() {
            defaults.to_vec()
        } else {
            serde_json::from_value::<Vec<String>>(ports.clone())
                .map_err(|_| "Invalid PLC port names")?
        };
        Ports::resolve(names, |name| {
            let target = aliases[name].as_str().unwrap_or(name);
            let &(offset, field) = self.fields.get(&target.to_ascii_uppercase())?;
            Some(text::Slot {
                offset,
                scalar: field.scalar?,
                capacity: field.capacity,
            })
        })
    }
}

impl Ports {
    /// The same ports at new arena offsets. Their pins and last samples stay.
    fn move_to(&mut self, at: Self) {
        debug_assert_eq!(self.names, at.names);
        self.rows = at.rows;
        // Both lists of text ports are in port order. The published copy is in pin order.
        for (_, slot) in &mut self.published {
            if let Some(i) = self
                .texts
                .iter()
                .position(|(_, old)| old.offset == slot.offset)
            {
                *slot = at.texts[i].1;
            }
        }
        self.texts = at.texts;
    }

    fn resolve(
        names: Vec<String>,
        slot: impl Fn(&str) -> Option<text::Slot>,
    ) -> Result<Self, String> {
        let mut rows = plc_io::Plan::default();
        let mut formats = Vec::with_capacity(names.len());
        let mut texts = Vec::new();
        let mut seen = HashSet::with_capacity(names.len());
        for (index, name) in names.iter().enumerate() {
            // An alias can resolve to a real field while its empty bus name means disconnected.
            if name.is_empty() {
                return Err("PLC port names cannot be empty".into());
            }
            // Packed updates need one key per column in the initial frame.
            // Distinct aliases may still resolve to the same memory offset.
            if !seen.insert(name.as_str()) {
                return Err(format!("Duplicate PLC port {name}"));
            }
            let slot = slot(name).ok_or_else(|| format!("Missing PLC port {name}"))?;
            let kind = io_kind(slot.scalar)
                .ok_or_else(|| format!("Unsupported native PLC port {name}"))?;
            formats.push(kind);
            if kind == TEXT {
                texts.push((index, slot));
            } else {
                rows.bind(slot.offset, kind, index)?;
            }
        }
        Ok(Ports {
            values: vec![0.; names.len()],
            pins: Vec::new(),
            contiguous: None,
            readers: Vec::new(),
            published: Vec::new(),
            names,
            rows,
            texts,
            formats,
            batches: 0,
        })
    }
}

pub struct Plc {
    config: Value,
    image: Arc<Image>,
    layout_key: Vec<u8>,
    program: Program,
    base: u32,
    scheduler: Scheduler,
    timeline: TaskTimeline,
    triggers: Vec<Option<usize>>,
    dt: f64,
    inputs: Ports,
    input_kinds: Vec<u8>,
    outputs: Ports,
    refresh_outputs: bool,
    bindings: Option<oip_plc_compiler::PortBindings>,
    bodies: u64,
    watch: watch::Watch,
    /// The program is a controller module. `program` then holds only a copy of
    /// its variables, for the watch, the traces and the outputs.
    module: Option<Box<module::Runner>>,
}

fn push_str(out: &mut Vec<u8>, s: &str) {
    out.extend((s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

fn push_record(out: &mut Vec<u8>, image: &Image, r: &Record) {
    push_str(out, &r.name);
    out.extend(r.size.to_le_bytes());
    out.extend(r.align.to_le_bytes());
    out.extend((r.fields.len() as u32).to_le_bytes());
    for f in &r.fields {
        push_str(out, &f.name);
        out.extend(f.offset.to_le_bytes());
        out.push(f.section);
        out.push(
            u8::from(f.hidden)
                | (u8::from(f.constant) << 1)
                | (u8::from(f.bulk.is_some()) << 4)
                | (match f.retain {
                    None => 0,
                    Some(false) => 1,
                    Some(true) => 2,
                } << 2),
        );
        out.extend(f.capacity.to_le_bytes());
        out.extend(f.scalar.map_or(u32::MAX, |s| s as u32).to_le_bytes());
        out.extend(f.block.map_or(u32::MAX, |b| b as u32).to_le_bytes());
        out.extend(f.standard.map_or(u32::MAX, |k| k as u32).to_le_bytes());
        push_str(out, f.location.as_deref().unwrap_or(""));
        if f.bulk.is_some() {
            push_str(out, image.compact_declaration(f).unwrap_or(""));
        }
    }
}

fn layout_key(image: &Image) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend(image.base.to_le_bytes());
    out.extend((image.initial.len() as u32).to_le_bytes());
    // Preserve exact initializer bits without copying large zeroed arrays.
    for (i, chunk) in image.initial.chunks(64).enumerate() {
        if chunk.iter().any(|&b| b != 0) {
            out.extend((i as u32).to_le_bytes());
            out.extend(chunk);
        }
    }
    out.extend(u32::MAX.to_le_bytes());
    push_record(&mut out, image, &image.globals);
    out.extend((image.blocks.len() as u32).to_le_bytes());
    for b in &image.blocks {
        push_record(&mut out, image, b);
    }
    push_record(&mut out, image, &image.main);
    out.extend((image.others.len() as u32).to_le_bytes());
    for o in &image.others {
        push_record(&mut out, image, o);
    }
    if let Some(schedule) = &image.schedule {
        out.push(1);
        push_str(&mut out, &schedule.resource);
        out.extend((schedule.tasks.len() as u32).to_le_bytes());
        for t in &schedule.tasks {
            push_str(&mut out, &t.name);
            out.extend(t.resource.map_or(u32::MAX, |i| i as u32).to_le_bytes());
            out.extend(t.interval_ms.to_le_bytes());
            out.extend(t.priority.to_le_bytes());
            match &t.trigger {
                None => out.push(0),
                Some(pin) => {
                    out.push(1);
                    push_str(&mut out, &pin.path);
                    out.extend(pin.offset.to_le_bytes());
                }
            }
        }
        out.extend((schedule.instances.len() as u32).to_le_bytes());
        for inst in &schedule.instances {
            push_str(&mut out, &inst.name);
            out.extend(inst.resource.map_or(u32::MAX, |i| i as u32).to_le_bytes());
            out.extend((inst.program as u32).to_le_bytes());
            out.extend(inst.task.map_or(u32::MAX, |i| i as u32).to_le_bytes());
            out.extend(inst.base.to_le_bytes());
            out.push(u8::from(inst.retain));
            out.extend((inst.blocks.len() as u32).to_le_bytes());
            for block in &inst.blocks {
                push_str(&mut out, &block.name);
                out.extend((block.task as u32).to_le_bytes());
            }
            out.extend((inst.connections.len() as u32).to_le_bytes());
            for pin in &inst.connections {
                push_str(&mut out, &pin.name);
                out.extend(pin.pin.to_le_bytes());
                out.extend((pin.size as u32).to_le_bytes());
                out.extend([pin.output as u8, pin.alias as u8, pin.boolean as u8]);
                out.extend(pin.bytes);
                if let Some(endpoint) = &pin.endpoint {
                    out.push(1);
                    push_str(&mut out, &endpoint.path);
                    out.extend(endpoint.offset.to_le_bytes());
                } else {
                    out.push(0);
                    out.extend(pin.literal.unwrap_or_default().to_le_bytes());
                }
            }
        }
    } else {
        out.push(0);
    }
    // A narrower bound could invalidate a retained value or an active force.
    for key in image.subrange_keys() {
        push_str(&mut out, key);
    }
    out
}

fn scalar_bytes(scalar: Scalar, capacity: u16) -> u32 {
    use Scalar::*;
    match scalar {
        Bool | Sint | Usint | Byte => 1,
        Int | Uint | Word => 2,
        Real | Dint | Udint | Dword => 4,
        String | Wstring | Ustring | Char | Wchar | Uchar => 2 + u32::from(capacity) * 2,
        _ => 8,
    }
}

fn collect_retained(
    image: &Image,
    record: &Record,
    base: u32,
    inherit: bool,
    out: &mut Vec<(u32, u32)>,
) {
    for (i, f) in record.fields.iter().enumerate() {
        let retain = f.retain.unwrap_or(inherit);
        let at = base + f.offset;
        if let Some((size, _)) = f.bulk {
            if retain {
                out.push((at, at + size));
            }
        } else if let Some(s) = f.scalar {
            if retain {
                out.push((at, at + scalar_bytes(s, f.capacity)));
            }
        } else if let Some(b) = f.block {
            if let Some(sub) = image.blocks.get(b) {
                collect_retained(image, sub, at, retain, out);
            }
        } else if retain {
            let end = record
                .fields
                .get(i + 1)
                .map_or(base + record.size, |next| base + next.offset);
            if end > at {
                out.push((at, end));
            }
        }
    }
}

fn retained_ranges(image: &Image) -> Vec<u32> {
    let mut raw = Vec::new();
    collect_retained(image, &image.globals, 8, false, &mut raw);
    if let Some(schedule) = &image.schedule {
        let programs: Vec<_> = std::iter::once(&image.main).chain(&image.others).collect();
        for inst in &schedule.instances {
            if let Some(rec) = programs.get(inst.program) {
                collect_retained(image, rec, inst.base, inst.retain, &mut raw);
            }
        }
    } else {
        collect_retained(image, &image.main, image.base, false, &mut raw);
    }
    raw.sort_unstable();
    let limit = image.initial.len() as u32;
    let mut merged: Vec<(u32, u32)> = Vec::new();
    for (from, to) in raw {
        let from = from.min(limit);
        let to = to.min(limit);
        if to <= from {
            continue;
        }
        if let Some(last) = merged.last_mut()
            && from <= last.1
        {
            last.1 = last.1.max(to);
        } else {
            merged.push((from, to));
        }
    }
    merged.into_iter().flat_map(|(a, b)| [a, b]).collect()
}

struct PreparedEdit<'a> {
    source: &'a str,
    units: Vec<u16>,
    image: Image,
    /// Copies by name when added variables move the existing ones.
    moved: Option<Vec<carry::Span>>,
}

pub(super) fn compile_controller<'a>(
    text: &str,
    device: &Value,
    ports: &'a Value,
    network: impl Iterator<Item = &'a str>,
) -> Result<(Vec<u16>, Image), String> {
    let source: Vec<_> = text.trim_start_matches('\u{feff}').encode_utf16().collect();
    let mut image = Compiler::default().compile(&source).ok_or_else(|| {
        oip_plc_compiler::diagnose(&source)
            .first()
            .map(|d| format!("{}:{}: {}", d.line, d.column, d.message))
            .unwrap_or_else(|| "Native PLC compilation failed".to_owned())
    })?;
    // A cell may be connected only to another task or a machine setting.
    // Resolve these alongside scene tags before the device names are applied.
    let tags = ["inputs", "outputs"]
        .into_iter()
        .flat_map(|dir| ports[dir].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .map(|name| ports["aliases"][name].as_str().unwrap_or(name));
    let links = ports["links"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|link| [link["from"].as_str(), link["to"].as_str()])
        .flatten();
    let settings = ports["parameters"]
        .as_object()
        .into_iter()
        .flat_map(|values| values.keys().map(String::as_str));
    let implicit = ["inputs", "outputs"].map(|dir| ports[dir].is_null());
    image.bind_array_ports(tags.chain(links).chain(settings).chain(network), implicit)?;
    bind_device(&mut image, device)?;
    Ok((source, image))
}

pub(crate) struct ControllerImage {
    source: Vec<u16>,
    image: Arc<Image>,
    module: Option<Arc<module::Loaded>>,
}

impl ControllerImage {
    fn compile(config: &Value) -> Result<Self, String> {
        if config["module"].is_object() {
            return Self::of_module(&config["module"]);
        }
        let text = config["source"].as_str().ok_or("Missing PLC source")?;
        let (source, image) =
            compile_controller(text, &config["device"], config, std::iter::empty())?;
        Ok(Self {
            source,
            image: Arc::new(image),
            module: None,
        })
    }
}

pub(super) struct PlcSnapshot {
    image: Arc<Image>,
    arena: Vec<u8>,
    motion: Option<Vec<u8>>,
    config: Value,
    layout_key: Vec<u8>,
    base: u32,
    scheduler: Scheduler,
    timeline: TaskTimeline,
    triggers: Vec<Option<usize>>,
    dt: f64,
    inputs: Ports,
    input_kinds: Vec<u8>,
    outputs: Ports,
    refresh_outputs: bool,
    bindings: Option<oip_plc_compiler::PortBindings>,
    bodies: u64,
    watch: watch::WatchSnapshot,
    module: Option<module::ModuleSnapshot>,
}

impl PlcSnapshot {
    pub(super) fn approx_bytes(&self) -> usize {
        let module = self.module.as_ref().map_or(0, module::ModuleSnapshot::bytes);
        self.arena.len() + self.motion.as_ref().map_or(0, Vec::len) + module + 4096
    }

    pub(super) fn restore(&self) -> Result<Plc, String> {
        let mut program = Plc::instantiate(&self.image)?;
        if program.arena().len() != self.arena.len() {
            return Err("Restored PLC memory size mismatch".into());
        }
        program.arena_mut().copy_from_slice(&self.arena);
        let mut watch = watch::Watch::from_snapshot(&self.watch);
        if !self.watch.forces.is_empty() {
            watch.hold(&mut program, &self.watch.forces)?;
            program.arena_mut().copy_from_slice(&self.arena);
        }
        if let Some(motion) = &self.motion {
            program.restore_motion(motion).map_err(|e| e.to_string())?;
        }
        Ok(Plc {
            config: self.config.clone(),
            image: Arc::clone(&self.image),
            layout_key: self.layout_key.clone(),
            program,
            base: self.base,
            scheduler: self.scheduler.clone(),
            timeline: self.timeline.clone(),
            triggers: self.triggers.clone(),
            dt: self.dt,
            inputs: self.inputs.clone(),
            input_kinds: self.input_kinds.clone(),
            outputs: self.outputs.clone(),
            refresh_outputs: self.refresh_outputs,
            bindings: self.bindings.clone(),
            bodies: self.bodies,
            watch,
            module: match &self.module {
                Some(m) => Some(Box::new(m.restore()?)),
                None => None,
            },
        })
    }

    pub(super) fn restore_into(&self, target: &mut Plc) -> Result<(), String> {
        if !Arc::ptr_eq(&target.image, &self.image) || target.program.arena().len() != self.arena.len() {
            *target = self.restore()?;
            return Ok(());
        }
        target.watch.restore_fields_from(&self.watch);
        target.watch.hold(&mut target.program, &self.watch.forces)?;
        target.program.arena_mut().copy_from_slice(&self.arena);
        if let Some(motion) = &self.motion {
            target
                .program
                .restore_motion(motion)
                .map_err(|e| e.to_string())?;
        } else if target.program.uses_motion() {
            target.program.reset_motion();
        }
        target.config.clone_from(&self.config);
        target.layout_key.clone_from(&self.layout_key);
        target.base = self.base;
        target.scheduler.clone_from(&self.scheduler);
        target.timeline.clone_from(&self.timeline);
        target.triggers.clone_from(&self.triggers);
        target.dt = self.dt;
        target.inputs.clone_from(&self.inputs);
        target.input_kinds.clone_from(&self.input_kinds);
        target.outputs.clone_from(&self.outputs);
        target.refresh_outputs = self.refresh_outputs;
        target.bindings.clone_from(&self.bindings);
        target.bodies = self.bodies;
        match &self.module {
            Some(m) => m.restore_into(&mut target.module)?,
            None => target.module = None,
        }
        Ok(())
    }
}

impl Plc {
    pub(super) fn snapshot(&self) -> Option<PlcSnapshot> {
        let module = match &self.module {
            Some(m) => Some(m.snapshot()?),
            None => None,
        };
        Some(PlcSnapshot {
            image: Arc::clone(&self.image),
            arena: self.program.arena().to_vec(),
            motion: self
                .program
                .uses_motion()
                .then(|| self.program.capture_motion()),
            config: self.config.clone(),
            layout_key: self.layout_key.clone(),
            base: self.base,
            scheduler: self.scheduler.clone(),
            timeline: self.timeline.clone(),
            triggers: self.triggers.clone(),
            dt: self.dt,
            inputs: self.inputs.clone(),
            input_kinds: self.input_kinds.clone(),
            outputs: self.outputs.clone(),
            refresh_outputs: self.refresh_outputs,
            bindings: self.bindings.clone(),
            bodies: self.bodies,
            watch: self.watch.snapshot(),
            module,
        })
    }

    pub fn new(config: &Value) -> Result<Self, String> {
        Self::from_image(config, &ControllerImage::compile(config)?)
    }

    fn from_image(config: &Value, compiled: &ControllerImage) -> Result<Self, String> {
        match &compiled.module {
            Some(module) => Self::bind_module(config, Arc::clone(module)),
            None => Self::bind(config, compiled.source.clone(), Arc::clone(&compiled.image)),
        }
    }

    fn bind(config: &Value, source: Vec<u16>, image: Arc<Image>) -> Result<Self, String> {
        let layout = Layout::new(&image)?;
        let bindings = layout.wiring(config)?;
        let aliases = &config["aliases"];
        let inputs = layout.bind(&config["inputs"], aliases, &layout.inputs)?;
        let outputs = layout.bind(&config["outputs"], aliases, &layout.outputs)?;
        let hz = config["hz"].as_f64().unwrap_or(60.);
        if !hz.is_finite() || hz <= 0. {
            return Err("Invalid PLC physics frequency".into());
        }
        let mut scheduler = Scheduler::new(config["periodSec"].as_f64().unwrap_or(0.01), 64)?;
        let mut rows = Vec::new();
        let mut triggers = Vec::new();
        let mut kinds = Vec::new();
        if let Some(schedule) = &image.schedule {
            for task in &schedule.tasks {
                let event = task.interval_ms == 0.0;
                rows.extend([
                    f64::from(u8::from(event)),
                    task.interval_ms / 1000.,
                    f64::from(task.priority),
                    f64::from(u8::from(task.trigger.is_some())),
                ]);
                triggers.push(task.trigger.as_ref().map(|pin| pin.offset as usize));
                kinds.push(if task.trigger.is_none() {
                    0
                } else if event {
                    1
                } else {
                    2
                });
            }
            if schedule.instances.iter().any(|i| i.task.is_none()) {
                rows.extend([2., 0., f64::INFINITY, 0.]);
                kinds.push(0);
            }
        }
        scheduler.configure(&rows)?;
        let timeline = TaskTimeline::new(&kinds)?;
        let mut watch = watch::Watch::new(&image, source, aliases, inputs.names.len())?;
        let layout_key = layout_key(&image);
        let program = Self::instantiate(&image)?;
        if let Some(size) = config.get("watchSize")
            && size.as_u64() != Some(program.arena().len() as u64)
        {
            return Err("Different PLC watch arena size".into());
        }
        watch.set_instance(config["watchInstance"].as_str());
        Ok(Self {
            config: config.clone(),
            base: image.base,
            image,
            layout_key,
            program,
            scheduler,
            timeline,
            triggers,
            dt: 1. / hz,
            input_kinds: vec![0; inputs.names.len()],
            inputs,
            outputs,
            refresh_outputs: false,
            bindings,
            bodies: 0,
            watch,
            module: None,
        })
    }

    fn prepare_edit<'a>(&self, source: &'a str) -> Option<PreparedEdit<'a>> {
        if self.program.uses_motion() || self.module.is_some() {
            return None;
        }
        let (units, image) = compile_controller(
            source,
            &self.config["device"],
            &self.config,
            std::iter::empty(),
        )
        .ok()?;
        let moved = if layout_key(&image) == self.layout_key {
            None
        } else {
            Some(carry::plan(
                &self.image,
                &self.watch.source,
                &image,
                &units,
            )?)
        };
        Some(PreparedEdit {
            source,
            units,
            image,
            moved,
        })
    }

    /// Returns whether the edit moved existing variables, or None when it is
    /// declined. `editor` holds the ports an editor compiled for this program,
    /// or null when it sent none.
    fn commit_edit(
        &mut self,
        edit: PreparedEdit,
        warm: bool,
        editor: Option<&Value>,
    ) -> Result<Option<bool>, String> {
        let PreparedEdit {
            source,
            units,
            image,
            moved,
        } = edit;
        let layout = Layout::new(&image)?;
        let bindings = layout.wiring(&self.config)?;
        let aliases = &self.config["aliases"];
        // prepare_edit checked the type and dimensions of every cell, and its
        // offset unless the edit moves it.
        // Live wiring can select a different subset from the attachment config.
        let mut next_program = Self::instantiate(&image)?;
        if next_program.uses_motion() {
            return Ok(None);
        }
        let mut arena_watch = self.config.get("watchSize").is_some();
        if let Some(spans) = &moved {
            // An editor lists the variables, and decodes a large arena itself.
            // With the old layout it would show the values of other variables.
            let size = Value::from(next_program.arena().len());
            if let Some(ports) = editor {
                let published = ports.get("watchSize");
                if ports.is_null()
                    || published.is_some_and(|s| *s != size)
                    || published.is_none() && self.config.get("watchSize").is_some()
                {
                    return Ok(None);
                }
                arena_watch = published.is_some();
            }
            let live = self.program.arena();
            let arena = next_program.arena_mut();
            for s in spans {
                arena[s.to as usize..(s.to + s.len) as usize]
                    .copy_from_slice(&live[s.from as usize..(s.from + s.len) as usize]);
            }
        } else {
            if next_program.arena().len() != self.program.arena().len() {
                return Ok(None);
            }
            next_program
                .arena_mut()
                .copy_from_slice(self.program.arena());
        }
        let reset = if warm {
            let retained = retained_ranges(&image);
            let mut initial = vec![0u8; next_program.arena().len()];
            initial[..image.initial.len()].copy_from_slice(&image.initial);
            ControllerMemory::new(&initial)
                .restart(next_program.arena_mut(), &retained)
                .map_err(|e| e.to_string())?;
            let period = self.scheduler.period();
            let mut scheduler = Scheduler::new(period, 64)?;
            let mut rows = Vec::new();
            let mut kinds = Vec::new();
            if let Some(schedule) = &image.schedule {
                for task in &schedule.tasks {
                    let event = task.interval_ms == 0.0;
                    rows.extend([
                        f64::from(u8::from(event)),
                        task.interval_ms / 1000.,
                        f64::from(task.priority),
                        f64::from(u8::from(task.trigger.is_some())),
                    ]);
                    kinds.push(if task.trigger.is_none() {
                        0
                    } else if event {
                        1
                    } else {
                        2
                    });
                }
                if schedule.instances.iter().any(|i| i.task.is_none()) {
                    rows.extend([2., 0., f64::INFINITY, 0.]);
                    kinds.push(0);
                }
            }
            scheduler.configure(&rows)?;
            Some((scheduler, TaskTimeline::new(&kinds)?))
        } else {
            None
        };
        self.watch
            .replace_code(&image, units, aliases, &mut next_program, warm)?;
        if let Some((scheduler, timeline)) = reset {
            self.scheduler = scheduler;
            self.timeline = timeline;
            self.outputs.values.fill(0.);
            self.inputs.batches = 0;
            self.outputs.batches = 0;
            self.bodies = 0;
        }
        if moved.is_some() {
            for ports in [&mut self.inputs, &mut self.outputs] {
                ports.move_to(self.watch.ports(ports.names.clone(), aliases)?);
            }
            self.triggers = image
                .schedule
                .iter()
                .flat_map(|s| &s.tasks)
                .map(|t| t.trigger.as_ref().map(|pin| pin.offset as usize))
                .collect();
            self.layout_key = layout_key(&image);
            self.base = image.base;
            if arena_watch {
                self.config["watchSize"] = next_program.arena().len().into();
            }
        }
        self.program = next_program;
        self.image = Arc::new(image);
        self.bindings = bindings;
        self.config["source"] = source.into();
        Ok(Some(moved.is_some()))
    }

    pub(super) fn restart(&mut self) -> Result<(), String> {
        if self.module.is_some() {
            return self.restart_module();
        }
        let mut config = self.config.clone();
        config["periodSec"] = self.scheduler.period().into();
        let mut fresh = Self::new(&config)?;
        fresh
            .watch
            .inherit_forces(&mut fresh.program, &self.watch)?;
        std::mem::swap(&mut fresh.inputs, &mut self.inputs);
        std::mem::swap(&mut fresh.outputs, &mut self.outputs);
        for ports in [&mut fresh.inputs, &mut fresh.outputs] {
            ports.values.fill(0.);
            ports.batches = 0;
        }
        fresh.reset_input_buffers(fresh.inputs.names.len());
        *self = fresh;
        Ok(())
    }

    fn offline_outputs(&self) -> Vec<Value> {
        (0..self.outputs.names.len())
            .map(|i| self.outputs.offline(i).1)
            .collect()
    }

    #[cfg(test)]
    pub(super) fn input_offline_value(&self, name: &str) -> Option<(u8, Value)> {
        let i = self.inputs.names.iter().position(|n| n == name)?;
        Some(self.inputs.offline(i))
    }

    fn instantiate(image: &Image) -> Result<Program, String> {
        let dispatch = image.task_module();
        let modules = Modules {
            main: dispatch.as_deref().unwrap_or(&image.main.module),
            blocks: image
                .blocks
                .iter()
                .chain(
                    dispatch
                        .iter()
                        .flat_map(|_| std::iter::once(&image.main).chain(&image.others)),
                )
                .enumerate()
                .map(|(slot, block)| (slot as u32, block.module.as_ref()))
                .collect(),
            memory_bytes: image.initial.len().max(1).next_multiple_of(65_536),
            #[cfg(target_arch = "wasm32")]
            image_bytes: image.initial.len(),
            base: image.base as i32,
            frame: 0,
        };
        let mut program = Program::live(modules).map_err(|e| e.to_string())?;
        program.arena_mut()[..image.initial.len()].copy_from_slice(&image.initial);
        Ok(program)
    }

    pub fn driven(&self) -> Vec<String> {
        self.outputs.names.clone()
    }

    fn bind_bus(&mut self, bus: &mut Bus, labels: &HashSet<&str>) {
        self.inputs.pins.clear();
        self.inputs.pins.reserve(self.inputs.names.len());
        self.inputs.readers.clear();
        for (i, (name, &fmt)) in self
            .inputs
            .names
            .iter()
            .zip(&self.inputs.formats)
            .enumerate()
        {
            let pin = if fmt == TEXT {
                let pin = bus.text_input(name);
                self.inputs.readers.push((i, pin));
                pin
            } else {
                let pin = bus.sensor(name);
                if !labels.is_empty() && labels.contains(name.as_str()) {
                    self.inputs.readers.push((i, bus.numeric_label(name)));
                }
                pin
            };
            self.inputs.pins.push(pin);
        }
        self.inputs.bind_numeric_span();
        // A forward pass over the command image visits text in destination order.
        self.outputs.published.clear();
        for &(i, slot) in &self.outputs.texts {
            self.outputs
                .published
                .push((bus.drive(&self.outputs.names[i]), slot));
        }
        self.outputs.published.sort_unstable_by_key(|&(dst, _)| dst);
        self.outputs.pins = self
            .outputs
            .names
            .iter()
            .zip(&self.outputs.formats)
            .map(|(name, &fmt)| {
                let pin = bus.drive(name);
                if fmt == TEXT {
                    if pin != OPEN {
                        bus.outputs[pin].kind = 0;
                    }
                    OPEN
                } else {
                    pin
                }
            })
            .collect();
        self.outputs.bind_numeric_span();
        if let Some(module) = &mut self.module {
            module.bind(&self.inputs, &self.config["aliases"]);
        }
    }

    /// Latch one parts step. Several PLC releases may see those same inputs.
    #[cfg(test)]
    pub fn scan(&mut self, inputs: &Tags, outputs: &mut Tags) -> Result<(), String> {
        let mut bus = test_bus(outputs, self.driven());
        self.bind_bus(&mut bus, &HashSet::new());
        bus.latch(inputs);
        self.sample_checked(Publication::Commands(outputs), &mut bus, |_, _| {})
            .map_err(ScanError::into_string)?;
        bus.commit(outputs);
        outputs.retain(|_, v| !v.is_null());
        Ok(())
    }

    fn sample_checked(
        &mut self,
        publication: Publication<'_>,
        bus: &mut Bus,
        mut observe: impl FnMut(f64, &[u8]),
    ) -> Result<bool, ScanError> {
        let mut sampled = false;
        let first = self.refresh_outputs || self.scheduler.scans_run() == 0.;
        // The scheduler drops excess releases and counts sustained overruns.
        // Publish every completed batch, even when this step hit the cap.
        let (count, _) = self.scheduler.advance(
            self.dt,
            |task, delta, release, behind| -> Result<bool, ScanError> {
                // All releases at this boundary see the same completed parts image.
                if !sampled {
                    self.inputs.sample(&mut self.input_kinds, bus)?;
                    sampled = true;
                }
                // The scheduler uses -1 for a single program. Scan code numbers
                // tasks from zero and stores owner = index + 1 in a locked mutex.
                let task = task.max(0);
                let i = task as usize;
                if let Some(module) = &mut self.module {
                    module.sample(&self.inputs, &self.input_kinds, bus);
                    self.inputs.batches += 1;
                    module.advance(i, delta);
                    let high = module.high(i);
                    if self.timeline.release(i, delta, release, high).is_none() {
                        module.settle()?;
                        module.show(self.program.arena_mut());
                        return Ok(false);
                    }
                    let start = Instant::now();
                    module.scan(i)?;
                    self.bodies += 1;
                    module.show(self.program.arena_mut());
                    self.watch.timed(i, start.elapsed().as_secs_f64() * 1000.);
                    observe(behind.max(0.), self.program.arena());
                    return Ok(true);
                }
                self.inputs
                    .rows
                    .inputs(
                        self.program.arena_mut(),
                        &self.input_kinds,
                        &self.inputs.values,
                    )
                    .map_err(|e| ScanError::Host(e.to_owned()))?;
                for &(index, slot) in &self.inputs.texts {
                    if let Some(value) = bus.text(self.inputs.pins[index]) {
                        slot.store(self.program.arena_mut(), &value);
                    }
                }
                self.inputs.batches += 1;
                if let Some(bindings) = &self.bindings {
                    let row = bindings
                        .apply(self.program.arena_mut())
                        .map_err(|e| ScanError::Host(e.to_owned()))?;
                    if row != 0 {
                        return Err(ScanError::Host(format!("Invalid PLC binding at row {row}")));
                    }
                }
                self.watch
                    .apply(&mut self.program)
                    .map_err(ScanError::Host)?;
                let high = self
                    .triggers
                    .get(i)
                    .copied()
                    .flatten()
                    .is_some_and(|n| self.program.arena()[n] != 0);
                let Some(now) = self.timeline.release(i, delta, release, high) else {
                    return Ok(false);
                };
                let start = Instant::now();
                if let Err(e) = self.program.release_resident(self.base, now, task) {
                    let text = e.to_string();
                    if let Some(fault) =
                        fault::take_fault(self.program.arena_mut(), &self.watch.source, &text)
                    {
                        return Err(ScanError::Fault(fault));
                    }
                    return Err(ScanError::Host(format!("PLC scan failed: {text}")));
                }
                self.bodies += 1;
                self.watch
                    .apply(&mut self.program)
                    .map_err(ScanError::Host)?;
                self.watch.timed(i, start.elapsed().as_secs_f64() * 1000.);
                observe(behind.max(0.), self.program.arena());
                Ok(true)
            },
        )?;
        if count == 0 {
            return Ok(false);
        }
        self.refresh_outputs = false;
        self.watch
            .latch(&mut self.input_kinds, &mut self.inputs, bus);
        let mut numeric = self
            .outputs
            .rows
            .outputs(self.program.arena(), &mut self.outputs.values)
            .map_err(|e| ScanError::Host(e.to_owned()))?;
        self.outputs.batches += 1;
        // A new or restarted controller publishes defaults too, even if
        // they equal the initial zeroes in its transfer buffer.
        if first {
            numeric = 0..self.outputs.values.len();
        }
        let outputs = match publication {
            Publication::Commands(outputs) => outputs,
            Publication::Machine(outputs) => {
                let initialize = outputs.is_empty();
                if initialize {
                    *outputs = self.offline_outputs();
                    numeric = 0..outputs.len();
                }
                let mut changed = initialize || first || !numeric.is_empty();
                for &(index, slot) in &self.outputs.texts {
                    changed |= slot.publish(self.program.arena(), &mut outputs[index]);
                }
                for i in numeric {
                    if self.outputs.formats[i] != TEXT {
                        outputs[i] =
                            Signal::number(self.outputs.values[i], self.outputs.formats[i] == 0)
                                .json();
                    }
                }
                return Ok(changed);
            }
        };
        let mut changed = first || outputs.is_empty() || !numeric.is_empty();
        if !self.outputs.published.is_empty() {
            let mut values = outputs.values_mut();
            let mut at = 0;
            for &(index, slot) in &self.outputs.published {
                let dst = index
                    .checked_sub(at)
                    .and_then(|skip| values.nth(skip))
                    .ok_or_else(|| ScanError::Host("Invalid text output binding".into()))?;
                changed |= slot.publish(self.program.arena(), dst);
                at = index + 1;
            }
        }
        if let Some(start) = self.outputs.contiguous {
            bus.stage_bank(
                start + numeric.start,
                &self.outputs.values[numeric.clone()],
                &self.outputs.formats[numeric],
            );
        } else {
            for i in numeric {
                let pin = self.outputs.pins[i];
                if pin != OPEN {
                    bus.stage(
                        pin,
                        Signal::number(self.outputs.values[i], self.outputs.formats[i] == 0),
                    );
                }
            }
        }
        Ok(changed)
    }

    #[cfg(test)]
    pub fn hash(&self) -> i32 {
        oip_recording::state::digest(0x811c9dc5, self.program.arena()) as i32
    }

    pub fn scans(&self) -> u64 {
        self.scheduler.scans_run() as u64
    }
}

// Isolated PLC tests supply only the changed inputs. Bind an image in
// command order and leave unreleased outputs absent from the test table.
#[cfg(test)]
fn test_bus(outputs: &mut Tags, driven: Vec<String>) -> Bus {
    for name in driven {
        outputs.entry(name).or_insert(Value::Null);
    }
    let mut bus = Bus::default();
    bus.bind(outputs, outputs);
    bus
}

impl crate::World {
    /// Completed input batches, output batches and body releases since attach.
    pub fn plc_batches(&self) -> (u64, u64, u64) {
        self.plc.as_ref().map(Group::batches).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SOURCE: &str = "PROGRAM Counter
        VAR_INPUT Push : BOOL; END_VAR
        VAR_OUTPUT Pulses : DINT; Running : BOOL; END_VAR
        IF Push THEN Pulses := Pulses + 1; END_IF;
        Running := Push;
        END_PROGRAM";

    #[test]
    fn implicit_task_owns_nested_mutex_locks_until_the_last_unlock() {
        let source = "VAR gate : MUTEX; END_VAR
            VAR_OUTPUT Holder, Nested, Released : UDINT; END_VAR
            gate.LOCK(); gate.LOCK();
            Nested := gate.LOCK_COUNT;
            gate.UNLOCK(); Holder := gate.OWNER;
            gate.UNLOCK(); Released := gate.OWNER;";
        let mut plc = Plc::new(&json!({"source":source,"hz":100,"periodSec":0.01})).unwrap();
        let mut out = Tags::new();
        for _ in 0..2 {
            plc.scan(&Tags::new(), &mut out).unwrap();
            assert_eq!(out["Holder"].as_f64(), Some(1.));
            assert_eq!(out["Nested"].as_f64(), Some(2.));
            assert_eq!(out["Released"].as_f64(), Some(0.));
        }
    }

    #[test]
    fn latch_each_step_and_run_every_release() {
        let mut plc = Plc::new(&json!({"source": SOURCE, "hz":60, "periodSec":0.01})).unwrap();
        let mut outputs: Tags = plc
            .driven()
            .into_iter()
            .map(|k| (k, Value::Bool(false)))
            .collect();
        assert_eq!(plc.scans(), 0);
        plc.scan(&Tags::new(), &mut outputs).unwrap();
        assert_eq!(outputs["Pulses"].as_f64(), Some(0.));
        let mut inputs = Tags::new();
        inputs.insert("Push".into(), true.into());
        for _ in 1..6 {
            plc.scan(&inputs, &mut outputs).unwrap();
        }
        assert_eq!(plc.scans(), 10);
        assert_eq!(
            (plc.inputs.batches, plc.outputs.batches, plc.bodies),
            (10, 6, 10)
        );
        assert_eq!(outputs["Pulses"].as_f64(), Some(9.));
        assert_eq!(outputs["Running"], true);
    }

    #[test]
    fn empty_port_aliases_are_rejected_before_binding_the_bus() {
        for (direction, target) in [("inputs", "Push"), ("outputs", "Running")] {
            let mut config = json!({"source": SOURCE, "aliases": {"": target}});
            config[direction] = json!([""]);
            assert!(Plc::new(&config).is_err(), "{direction}");
        }
    }

    #[test]
    fn port_names_must_be_unique_even_when_aliases_share_a_cell() {
        let config = json!({
            "source": SOURCE, "hz": 100, "inputs": ["Push", "Button"], "outputs": ["Running", "Motor"],
            "aliases": {"Button": "Push", "Motor": "Running"}
        });
        let mut plc = Plc::new(&config).unwrap();
        let inputs = Tags::from_iter([("Button".into(), true.into())]);
        let mut outputs = Tags::new();
        plc.scan(&inputs, &mut outputs).unwrap();
        assert_eq!(outputs["Running"], true);
        assert_eq!(outputs["Motor"], true);

        for (direction, alias) in [("inputs", "Button"), ("outputs", "Motor")] {
            let mut duplicate = config.clone();
            duplicate[direction] = json!([alias, alias]);
            assert!(Plc::new(&duplicate).is_err(), "{direction}");
        }
    }

    #[test]
    fn command_banks_follow_binding_offsets_and_reordered_pins() {
        let mut plc = Plc::new(&json!({"source": SOURCE, "hz": 100, "periodSec": 0.01})).unwrap();
        let mut out = Tags::from_iter([("Unrelated".into(), 14.into())]);
        let high = Tags::from_iter([("Push".into(), true.into())]);
        plc.scan(&high, &mut out).unwrap();
        assert_eq!(plc.outputs.contiguous, Some(1));
        assert_eq!(out["Unrelated"], 14);
        assert_eq!(out["Running"], true);
        assert_eq!(out["Pulses"].as_f64(), Some(1.));

        let mut reversed = Tags::from_iter(out.into_iter().rev());
        let low = Tags::from_iter([("Push".into(), false.into())]);
        plc.scan(&low, &mut reversed).unwrap();
        assert_eq!(plc.outputs.contiguous, None);
        assert_eq!(reversed["Running"], false);
        assert_eq!(reversed["Pulses"].as_f64(), Some(1.));
        assert_eq!(reversed["Unrelated"], 14);
    }

    #[test]
    fn idle_steps_leave_both_numeric_buffers_alone_until_a_release() {
        let mut plc = Plc::new(&json!({"source":SOURCE, "hz":100, "periodSec":0.03})).unwrap();
        let mut out = Tags::new();
        let high = Tags::from_iter([("Push".into(), true.into())]);
        let low = Tags::from_iter([("Push".into(), false.into())]);
        for _ in 0..2 {
            plc.scan(&high, &mut out).unwrap();
            assert_eq!(plc.scans(), 0);
            assert_eq!(plc.input_kinds, [0]);
        }
        plc.scan(&high, &mut out).unwrap();
        assert_eq!(plc.scans(), 1);
        assert_eq!(plc.inputs.contiguous, Some(0));
        assert_eq!(plc.outputs.contiguous, Some(0));
        for _ in 0..2 {
            plc.scan(&low, &mut out).unwrap();
            assert_eq!(plc.frame(&out, false)["inputs"]["Push"], true);
            assert_eq!(plc.input_kinds, [0]);
            assert_eq!(out["Running"], true);
        }
        plc.scan(&low, &mut out).unwrap();
        assert_eq!(plc.scans(), 2);
        assert_eq!(plc.frame(&out, false)["inputs"]["Push"], false);
        assert_eq!(out["Running"], false);
    }

    #[test]
    fn capped_steps_publish_completed_releases_and_report_only_sustained_overruns() {
        let mut plc = Plc::new(&json!({"source": SOURCE, "hz": 10, "periodSec": 0.001})).unwrap();
        let mut outputs = Tags::new();
        let inputs = Tags::from_iter([("Push".into(), true.into())]);
        for (step, overruns) in [0., 0., 1.].into_iter().enumerate() {
            plc.scan(&inputs, &mut outputs).unwrap();
            assert_eq!(plc.scans(), (step as u64 + 1) * 64);
            assert_eq!(outputs["Pulses"].as_f64(), Some(plc.scans() as f64));
            assert_eq!(plc.frame(&outputs, false)["overruns"], json!(overruns));
        }
        plc.command(&json!({"type":"setScanPeriod","periodSec":0.1}))
            .unwrap();
        plc.scan(&inputs, &mut outputs).unwrap();
        assert_eq!(plc.scans(), 193);
        assert_eq!(outputs["Pulses"].as_f64(), Some(193.));
        assert_eq!(plc.scheduler.overruns(), 1.);
    }

    #[test]
    fn local_controllers_latch_and_trace_independently() {
        let config = |name: Value, instance: &str, ms: u32| {
            json!({
                "controller":name, "instances":[instance], "source":format!(
                    "{SOURCE}
                CONFIGURATION Line RESOURCE Res0 ON PLC
                TASK MainTask(INTERVAL := T#{ms}ms, PRIORITY := 10);
                PROGRAM {instance} WITH MainTask : Counter;
                END_RESOURCE END_CONFIGURATION"
                ), "hz":100, "inputs":["Push"], "outputs":["Pulses"],
                "aliases":{"Push":format!("{instance}.Push"),"Pulses":format!("{instance}.Pulses")}
            })
        };
        let first = config(Value::Null, "Main", 10);
        let second = config("Cell".into(), "Aux", 20);
        let mut group = Group::new(&json!({"hz":100,"members":[first,second]})).unwrap();
        assert_eq!(group.driven(), ["Pulses", "Cell::Pulses"]);
        let mut bus = Bus::default();
        group.bind_bus(&mut bus, &HashSet::new());
        assert_eq!(bus.input_is_text("Cell::Push"), Some(false));
        let mut inputs = Tags::new();
        inputs.insert("Push".into(), true.into());
        inputs.insert("Cell::Push".into(), false.into());
        let mut outputs = Tags::new();
        assert!(group.start_trace(
            vec!["Main.Pulses".into(), "Aux.Pulses".into(), "missing".into()],
            0.,
            false
        ));
        assert!(group.start_trace(vec!["Aux.Running".into()], 0., true));
        group
            .command(
                &json!({"type":"writePlcVars","values":{"aux.Pulses":15}}),
                &mut outputs,
            )
            .unwrap();
        group.scan(1, &inputs, &mut outputs).unwrap();
        assert_eq!(outputs["Pulses"].as_f64(), Some(1.));
        assert!(!outputs.contains_key("Cell::Pulses"));
        let initial = group.drain_scans(false).unwrap();
        assert_eq!(initial["initial"]["Aux.Running"], false);
        assert_eq!(initial["changes"], json!([]));
        group.scan(2, &inputs, &mut outputs).unwrap();
        assert_eq!(outputs["Cell::Pulses"].as_f64(), Some(15.));
        let trace = group.finish_trace().unwrap();
        assert_eq!(trace["missing"], json!(["missing"]));
        assert_eq!(trace["scans"], 3);
        assert_eq!(trace["changes"][2]["tag"], "Aux.Pulses");
        assert_eq!(trace["changes"][2]["value"].as_f64(), Some(15.));
        assert_eq!(trace["changes"][2]["scan"], 3);
        let snapshot = group.frame(&outputs, true);
        assert_eq!(snapshot["watch"]["Main.Pulses"].as_f64(), Some(2.));
        assert_eq!(snapshot["watch"]["Aux.Pulses"].as_f64(), Some(15.));
        assert_eq!(snapshot["inputs"]["Cell::Push"], false);
        assert_eq!(snapshot["scanTimes"][1]["task"], "Cell::MainTask");
        assert_eq!(snapshot["scansRun"], 2);
        inputs.insert("Cell::Push".into(), true.into());
        group
            .command(
                &json!({"type":"setForces","forces":{"Aux.Pulses":21}}),
                &mut outputs,
            )
            .unwrap();
        group.scan(3, &inputs, &mut outputs).unwrap();
        group.scan(4, &inputs, &mut outputs).unwrap();
        assert_eq!(outputs["Pulses"].as_f64(), Some(4.));
        assert_eq!(outputs["Cell::Pulses"].as_f64(), Some(21.));
        let delta = group.drain_scans(true).unwrap();
        assert!(delta.get("initial").is_none());
        assert_eq!(delta["changes"][0]["value"], true);
        assert_eq!(delta["changes"][0]["scan"], 6);
        assert!(group.drain_scans(false).is_none());
        assert!(Group::new(&json!({"hz":100,"members":[first,first]})).is_err());
    }

    #[test]
    fn configured_task_uses_link_aliases_and_waits_for_first_deadline() {
        let source = format!(
            "{SOURCE}
            CONFIGURATION Line RESOURCE Res0 ON PLC
            TASK MainTask(INTERVAL := T#25ms, PRIORITY := 10);
            PROGRAM Main WITH MainTask : Counter;
            END_RESOURCE END_CONFIGURATION"
        );
        let mut plc = Plc::new(&json!({
            "source": source, "hz":60, "inputs":["Push"], "outputs":["Main.Pulses","Pulses"],
            "aliases":{"Push":"Main.Push","Pulses":"Main.Pulses"}
        }))
        .unwrap();
        let mut inputs = Tags::new();
        inputs.insert("Push".into(), true.into());
        let mut outputs = Tags::new();
        let initial = plc.hash();
        plc.scan(&inputs, &mut outputs).unwrap();
        assert_eq!(plc.hash(), initial);
        assert!(outputs.is_empty());
        plc.scan(&inputs, &mut outputs).unwrap();
        assert_ne!(plc.hash(), initial);
        assert_eq!(outputs["Main.Pulses"], outputs["Pulses"]);
        assert_eq!(outputs["Pulses"].as_f64(), Some(1.));
    }

    #[test]
    fn distributed_machine_network_handles_delays_controls_and_fault_containment() {
        let station = |name: &str, ms: u32| {
            format!(
                "PROGRAM Station
                VAR_INPUT Eye, Trip, Permit : BOOL; Received : DINT; END_VAR
                VAR_OUTPUT Ready : BOOL; Count : DINT; END_VAR
                VAR Divisor : DINT; END_VAR
                Ready := Eye;
                Count := Count + 1;
                IF Trip THEN Count := Count / Divisor; END_IF;
                END_PROGRAM
                CONFIGURATION C RESOURCE R ON PLC
                TASK T(INTERVAL := T#{ms}ms, PRIORITY := 1);
                PROGRAM {name} WITH T : Station;
                END_RESOURCE END_CONFIGURATION"
            )
        };
        let member = |name: &str, ms: u32| {
            json!({
                "controller": format!("$machine/{name}"),
                "machinePlc": name,
                "instances": [name],
                "source": station(name, ms),
                "hz": 100,
                "inputs": [format!("{name}.Eye"), format!("{name}.Trip"), format!("{name}.Permit"), format!("{name}.Received")],
                "outputs": [format!("{name}.Ready"), format!("{name}.Count")],
                "aliases": {}
            })
        };
        let project = json!({
            "controller": null,
            "instances": null,
            "source": SOURCE,
            "hz": 100,
            "periodSec": 0.01,
            "inputs": ["Push"],
            "outputs": ["Pulses", "Running"],
            "aliases": {}
        });
        let cfg = json!({
            "hz": 100,
            "members": [project, member("A", 10), member("B", 10)],
            "network": [
                {"from": "A.Ready", "to": "B.Permit", "delayMs": 15},
                {"from": "A.Count", "to": "B.Received", "delayMs": 15},
                {"from": "B.Ready", "to": "A.Permit", "delayMs": 0}
            ]
        });
        let mut group = Group::new(&cfg).unwrap();
        let mut inputs = Tags::new();
        inputs.insert("A.Eye".into(), true.into());
        inputs.insert("B.Eye".into(), true.into());
        let mut outputs = Tags::new();

        // Delayed channel (15 ms at 10 ms/step): B receives A.Count=1 on step 4.
        let mut received = Vec::new();
        for step in 1..=4 {
            group.scan(step, &inputs, &mut outputs).unwrap();
            let frame = group.frame(&outputs, true);
            received.push(frame["watch"]["B.Received"].as_f64().unwrap());
        }
        assert_eq!(received, [0., 0., 0., 1.]);
        assert_eq!(outputs["A.Ready"], true);
        assert_eq!(outputs["B.Ready"], true);

        // Disconnect clears both directions and drops in-flight values while keeping local I/O.
        group
            .command(
                &json!({"type":"controlMachinePlc","name":"A","action":"disconnect"}),
                &mut outputs,
            )
            .unwrap();
        group.scan(5, &inputs, &mut outputs).unwrap();
        let frame = group.frame(&outputs, true);
        assert_eq!(frame["watch"]["B.Received"].as_f64(), Some(0.));
        assert_eq!(frame["watch"]["A.Permit"], false);
        assert_eq!(outputs["A.Ready"], true);
        assert_eq!(frame["machinePlcs"][1]["connected"], false);

        // Stop immediately drops field outputs and changes state hash.
        let before = group.hash();
        group
            .command(
                &json!({"type":"controlMachinePlc","name":"A","action":"stop"}),
                &mut outputs,
            )
            .unwrap();
        assert_ne!(group.hash(), before);
        assert_eq!(outputs["A.Ready"], false);
        assert_eq!(outputs["A.Count"].as_f64(), Some(0.));
        assert_eq!(outputs["B.Ready"], true);

        // Reconnect + start resumes from retained memory and resyncs outputs.
        group
            .command(
                &json!({"type":"controlMachinePlc","name":"A","action":"connect"}),
                &mut outputs,
            )
            .unwrap();
        group
            .command(
                &json!({"type":"controlMachinePlc","name":"A","action":"start"}),
                &mut outputs,
            )
            .unwrap();
        group.scan(6, &inputs, &mut outputs).unwrap();
        assert_eq!(outputs["A.Ready"], true);
        assert_eq!(outputs["A.Count"].as_f64(), Some(6.));

        // Fault isolation: division by zero faults only A, clears guard bytes, keeps B running.
        inputs.insert("A.Trip".into(), true.into());
        group.scan(7, &inputs, &mut outputs).unwrap();
        assert_eq!(outputs["A.Ready"], false);
        assert_eq!(outputs["A.Count"].as_f64(), Some(0.));
        assert_eq!(outputs["B.Count"].as_f64(), Some(7.));
        let frame = group.frame(&outputs, true);
        assert_eq!(frame["machinePlcs"][1]["state"], "faulted");
        let fault = frame["machinePlcs"][1]["fault"].as_str().unwrap();
        assert!(
            fault.contains("division by zero"),
            "unexpected fault: {fault}"
        );
        assert!(fault.contains("(line "), "missing line info: {fault}");

        // Start does not clear a fault; restart with held force clears fault and preserves force.
        inputs.insert("A.Trip".into(), false.into());
        group
            .command(
                &json!({"type":"controlMachinePlc","name":"A","action":"start"}),
                &mut outputs,
            )
            .unwrap();
        group.scan(8, &inputs, &mut outputs).unwrap();
        assert_eq!(
            group.frame(&outputs, false)["machinePlcs"][1]["state"],
            "faulted"
        );
        group
            .command(
                &json!({"type":"setForces","forces":{"A.Ready":false}}),
                &mut outputs,
            )
            .unwrap();
        // Rejected values on a later machine must not release A's hold,
        // write its first cell or leave an invalid force for B's restart.
        assert!(
            group
                .command(
                    &json!({"type":"setForces","forces":{"B.Missing":true}}),
                    &mut outputs,
                )
                .is_err()
        );
        let count = group.bind_watch("B.Count").unwrap();
        let prior = group.read_watch(&count);
        assert!(
            group
                .command(
                    &json!({"type":"writePlcVars","values":{"B.Count":95,"B.Missing":17}}),
                    &mut outputs,
                )
                .is_err()
        );
        assert_eq!(group.read_watch(&count), prior);
        group
            .command(
                &json!({"type":"controlMachinePlc","name":"B","action":"restart"}),
                &mut outputs,
            )
            .unwrap();
        group
            .command(
                &json!({"type":"controlMachinePlc","name":"A","action":"restart"}),
                &mut outputs,
            )
            .unwrap();
        group.scan(9, &inputs, &mut outputs).unwrap();
        let frame = group.frame(&outputs, true);
        assert_eq!(frame["machinePlcs"][1]["state"], "running");
        assert_eq!(frame["watch"]["A.Count"].as_f64(), Some(1.));
        assert_eq!(frame["watch"]["A.Ready"], false);
    }

    #[test]
    fn network_only_project_slot_forwards_peer_links_without_scanning_project() {
        let station = |name: &str| {
            format!(
                "PROGRAM S
                VAR_INPUT InPin : BOOL; END_VAR
                VAR_OUTPUT OutPin : BOOL; END_VAR
                OutPin := TRUE;
                END_PROGRAM
                CONFIGURATION C RESOURCE R ON PLC
                TASK T(INTERVAL := T#10ms, PRIORITY := 1);
                PROGRAM {name} WITH T : S;
                END_RESOURCE END_CONFIGURATION"
            )
        };
        let cfg = json!({
            "hz": 100,
            "members": [
                {"controller": null, "instances": [], "networkOnly": true, "source": "", "hz": 100, "inputs": [], "outputs": [], "aliases": {}},
                {"controller": "$machine/A", "machinePlc": "A", "instances": ["A"], "source": station("A"), "hz": 100, "inputs": ["A.InPin"], "outputs": ["A.OutPin"], "aliases": {}},
                {"controller": "$machine/B", "machinePlc": "B", "instances": ["B"], "source": station("B"), "hz": 100, "inputs": ["B.InPin"], "outputs": ["B.OutPin"], "aliases": {}}
            ],
            "network": [{"from": "A.OutPin", "to": "B.InPin"}]
        });
        let mut group = Group::new(&cfg).unwrap();
        let mut outputs = Tags::new();
        group.scan(1, &Tags::new(), &mut outputs).unwrap();
        group.scan(2, &Tags::new(), &mut outputs).unwrap();
        let frame = group.frame(&outputs, true);
        assert_eq!(frame["watch"]["B.InPin"], true);
        assert_eq!(frame["machinePlcs"].as_array().unwrap().len(), 2);
        assert_eq!(frame["scansRun"], 2);

        // A pre-bound process image may have a sleeping logic writer
        // on the same input. It must restore its value after network use.
        let mut bus = test_bus(&mut outputs, group.driven());
        group.bind_bus(&mut bus, &HashSet::new());
        let sensor = bus.sensor("B.InPin");
        let row = bus.logic_row();
        bus.writer(sensor, row);
        assert_eq!(bus.poll(row), (true, false));
        group.scan_bus(3, &mut outputs, &mut bus).unwrap();
        assert_eq!(bus.poll(row), (false, true));
    }

    #[test]
    fn online_apply_rejects_changes_to_startup_values_and_configuration_wiring() {
        let source = "PROGRAM Counter
            VAR_INPUT Inc : INT; END_VAR
            VAR_OUTPUT Total : INT := 7; END_VAR
            Total := Total + Inc;
            END_PROGRAM
            CONFIGURATION Line RESOURCE West ON PLC
            TASK Cycle(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM Main WITH Cycle : Counter (Inc := 2);
            END_RESOURCE END_CONFIGURATION";
        let mut group = Group::new(&json!({"source":source,"hz":100,"periodSec":0.01})).unwrap();
        let mut out = Tags::new();
        group.scan(1, &Tags::new(), &mut out).unwrap();
        assert_eq!(out["Main.Total"].as_f64(), Some(9.));
        for change in [
            source.replace(":= 7", ":= 8"),
            source.replace(":= 2", ":= 4"),
        ] {
            assert!(!group.apply_program(&change, false).unwrap());
            assert!(!group.apply_program(&change, true).unwrap());
        }
        group.scan(2, &Tags::new(), &mut out).unwrap();
        assert_eq!(out["Main.Total"].as_f64(), Some(11.));
    }

    #[test]
    fn online_and_warm_apply_program_preserve_live_or_retained_state_and_forces() {
        let base = "PROGRAM Line
            VAR_INPUT Go : BOOL; END_VAR
            VAR_OUTPUT Out : DINT; Held : BOOL; END_VAR
            VAR RETAIN Saved : DINT; END_VAR
            VAR Volatile : DINT; END_VAR
            IF Go THEN Saved := Saved + 1; Volatile := Volatile + 1; END_IF;
            Out := Saved + Volatile;
            Held := Go;
            END_PROGRAM";
        let edited = "PROGRAM Line
            VAR_INPUT Go : BOOL; END_VAR
            VAR_OUTPUT Out : DINT; Held : BOOL; END_VAR
            VAR RETAIN Saved : DINT; END_VAR
            VAR Volatile : DINT; END_VAR
            IF Go THEN Saved := Saved + 10; Volatile := Volatile + 10; END_IF;
            Out := Saved + Volatile;
            Held := Go;
            END_PROGRAM";
        let incompatible = "PROGRAM Line
            VAR_INPUT Go : BOOL; END_VAR
            VAR_OUTPUT Out : DINT; Held : BOOL; Extra : DINT; END_VAR
            Out := 1;
            END_PROGRAM";
        let mut group = Group::new(&json!({
            "source": base, "hz": 100, "periodSec": 0.01
        }))
        .unwrap();
        let mut inputs = Tags::new();
        inputs.insert("Go".into(), true.into());
        let mut outputs = Tags::new();
        group
            .command(
                &json!({"type":"setForces","forces":{"Held":false}}),
                &mut outputs,
            )
            .unwrap();
        group.scan(1, &inputs, &mut outputs).unwrap();
        group.scan(2, &inputs, &mut outputs).unwrap();
        assert_eq!(outputs["Out"].as_f64(), Some(4.));
        assert_eq!(outputs["Held"], false);

        // Incompatible declaration edit is refused without disturbing live state.
        assert!(!group.apply_program(incompatible, false).unwrap());
        assert_eq!(
            group.frame(&outputs, true)["watch"]["Saved"].as_f64(),
            Some(2.)
        );

        // Online body edit retains live memory, clocks, and active forces.
        assert!(group.apply_program(edited, false).unwrap());
        group.scan(3, &inputs, &mut outputs).unwrap();
        let frame = group.frame(&outputs, true);
        assert_eq!(frame["watch"]["Saved"].as_f64(), Some(12.));
        assert_eq!(frame["watch"]["Volatile"].as_f64(), Some(12.));
        assert_eq!(outputs["Out"].as_f64(), Some(24.));
        assert_eq!(outputs["Held"], false);

        // Warm apply keeps RETAIN fields, resets non-RETAIN fields, and keeps forces.
        assert!(group.apply_program(base, true).unwrap());
        let after_warm = group.frame(&outputs, true);
        assert_eq!(after_warm["watch"]["Saved"].as_f64(), Some(12.));
        assert_eq!(after_warm["watch"]["Volatile"].as_f64(), Some(0.));
        group.scan(4, &inputs, &mut outputs).unwrap();
        assert_eq!(outputs["Out"].as_f64(), Some(14.));
        assert_eq!(outputs["Held"], false);
    }
}
