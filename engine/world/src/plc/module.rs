//! A controller module as one member of a PLC group (docs/controller-module.md).
//! The scheduler, bus, watch and traces are the ones a compiled program uses.
//! They read a copy of the module's variables in the app's own layout, which is
//! brought up to date after each scan. Only `Runner` changes the module.
mod manifest;
mod values;

use super::watch::{ModuleCell, Watch};
use super::{ControllerImage, Plc, Ports, ScanError, fault::Fault};
use crate::bus::Bus;
use crate::clock::Instant;
use manifest::{Dim, Manifest, Var};
use oip_plc_compiler::{Compiler, Image, Scalar};
use oip_plc_host::module::{Binary, Calls, Compiled, Instance, Span, State, Stop};
use oip_runtime::plc::{Scheduler, TaskTimeline};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use values::Edit;

/// Gaps this short are copied with the variables around them.
const GAP: u64 = 64;
/// Compiled modules kept for the next Play, restart or replay.
const KEPT: usize = 4;
/// An event that never fires leaves its inputs' changes queued up to here.
const QUEUED: usize = 1 << 16;

/// Consecutive values copied together from the window to the app's layout.
struct Run {
    var: Var,
    from: u32,
    stride: u32,
    to: u32,
    room: u32,
    count: u32,
}

/// A module ready to start. Every controller, restart and rewind shares it.
pub(crate) struct Loaded {
    manifest: Manifest,
    /// None for a module that cannot start, with the reason in `refusal`.
    compiled: Option<Arc<Compiled>>,
    refusal: Option<String>,
    spans: Vec<Span>,
    window: usize,
    runs: Vec<Run>,
    listed: Vec<u32>,
    columns: Vec<u32>,
    image: Arc<Image>,
}

/// Why a module does not start.
enum Refusal {
    /// The program stops with this text, as it would in the script worker.
    Fault(String),
    /// The script worker's engine may run it.
    Unsupported(String),
}

impl From<Stop> for Refusal {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Unsupported(text) => Self::Unsupported(text),
            Stop::Refused(text) | Stop::Fault(text) | Stop::Host(text) => Self::Fault(text),
        }
    }
}

fn base64(text: &str) -> Option<Vec<u8>> {
    let text = text.as_bytes();
    if !text.len().is_multiple_of(4) {
        return None;
    }
    let body = text.strip_suffix(b"==").or_else(|| text.strip_suffix(b"="));
    let body = body.unwrap_or(text);
    let mut out = Vec::with_capacity(body.len() / 4 * 3 + 2);
    for group in body.chunks(4) {
        let mut word = 0u32;
        for &c in group {
            let digit = match c {
                b'A'..=b'Z' => c - b'A',
                b'a'..=b'z' => c - b'a' + 26,
                b'0'..=b'9' => c - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            };
            word = word << 6 | u32::from(digit);
        }
        word <<= 6 * (4 - group.len() as u32);
        out.extend_from_slice(&word.to_be_bytes()[1..group.len()]);
    }
    Some(out)
}

type Cached = (String, Instant, Arc<Loaded>);

/// Check and compile a run's module, in the form a project keeps it. A module
/// the interface refuses still loads, and stops with the reason when it starts.
/// An error is for a module that only the script worker's engine may run.
pub(crate) fn load(module: &Value) -> Result<Arc<Loaded>, String> {
    static CACHE: Mutex<Vec<Cached>> = Mutex::new(Vec::new());
    // A busy computer can make a good module start too slowly once.
    const RETRY: Duration = Duration::from_secs(20);
    let data = module["data"].as_str().unwrap_or_default();
    let mut key = Sha256::new();
    key.update(data);
    key.update(b"\n");
    key.update(module["manifest"].to_string());
    let key = format!("{:x}", key.finalize());
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(at) = cache.iter().position(|(k, ..)| *k == key) {
        let entry = cache.remove(at);
        if entry.2.refusal.is_none() || entry.1.elapsed() < RETRY {
            let found = Arc::clone(&entry.2);
            cache.push(entry);
            return Ok(found);
        }
    }
    let loaded = match check(data, &module["manifest"]) {
        Ok(loaded) => loaded,
        Err(Refusal::Unsupported(text)) => return Err(text),
        Err(Refusal::Fault(text)) => Loaded::refused(text)?,
    };
    let loaded = Arc::new(loaded);
    if cache.len() == KEPT {
        cache.remove(0);
    }
    cache.push((key, Instant::now(), Arc::clone(&loaded)));
    Ok(loaded)
}

fn check(data: &str, manifest: &Value) -> Result<Loaded, Refusal> {
    let fault = |text: &str| Refusal::Fault(text.to_owned());
    let wasm = base64(data).ok_or_else(|| fault("the module's data is not base64"))?;
    let manifest = Manifest::read(manifest).map_err(Refusal::Fault)?;
    if manifest.module != format!("{:x}", Sha256::digest(&wasm)) {
        return Err(fault("the manifest is of another module"));
    }
    Loaded::new(manifest, Binary::read(&wasm)?)
}

impl Loaded {
    fn refused(text: String) -> Result<Self, String> {
        Ok(Self {
            manifest: Manifest::default(),
            compiled: None,
            refusal: Some(text),
            spans: Vec::new(),
            window: 0,
            runs: Vec::new(),
            listed: Vec::new(),
            columns: Vec::new(),
            image: Arc::new(empty(8)?),
        })
    }

    fn new(manifest: Manifest, binary: Binary) -> Result<Self, Refusal> {
        let memory = binary.memory_bytes;
        let compiled = Arc::new(Compiled::new(binary)?);
        manifest.check_memory(memory).map_err(Refusal::Fault)?;
        // Every value's bytes in the module, joined where they are close.
        let mut parts: Vec<(u64, u64)> = Vec::new();
        for v in &manifest.vars {
            parts.push((
                v.var.at.into(),
                u64::from(v.var.at) + u64::from(v.var.bytes()),
            ));
        }
        for a in &manifest.arrays {
            for (at, count, stride) in rows(&a.dims, a.var.at.into()) {
                let bytes = u64::from(a.var.bytes());
                if stride <= bytes + GAP {
                    parts.push((at, at + (count - 1) * stride + bytes));
                } else {
                    parts.extend((0..count).map(|k| (at + k * stride, at + k * stride + bytes)));
                }
            }
        }
        parts.sort_unstable();
        let mut spans: Vec<Span> = Vec::new();
        let mut window = 0;
        for (from, to) in parts {
            // Every address was checked against a memory of at most 64 MB.
            let (from, to) = (from as u32 & !7, to as u32);
            match spans.last_mut() {
                Some(s) if u64::from(from) <= u64::from(s.to) + GAP => {
                    let to = to.max(s.to);
                    window += to - s.to;
                    s.to = to;
                }
                _ => {
                    spans.push(Span { from, to, window });
                    window += to - from;
                }
            }
        }
        let mut out = Self {
            manifest,
            compiled: Some(compiled),
            refusal: None,
            spans,
            window: window as usize,
            runs: Vec::new(),
            listed: Vec::new(),
            columns: Vec::new(),
            image: Arc::new(empty(0).map_err(Refusal::Fault)?),
        };
        out.lay_out()?;
        Ok(out)
    }

    /// Place every value in the app's layout, as the script host's watch copy
    /// does, so both give an editor the same table.
    fn lay_out(&mut self) -> Result<(), Refusal> {
        let mut top = 0u32;
        let mut runs = Vec::new();
        let mut listed = Vec::with_capacity(self.manifest.vars.len());
        let mut columns = Vec::with_capacity(self.manifest.arrays.len());
        for v in &self.manifest.vars {
            let (room, align) = v.var.room();
            top = top.next_multiple_of(align);
            listed.push(top);
            let stride = v.var.bytes();
            self.run(&mut runs, v.var, v.var.at, top, 1, stride);
            top += room;
        }
        for a in &self.manifest.arrays {
            top = top.next_multiple_of(8);
            columns.push(top);
            let (room, _) = a.var.room();
            for (at, count, stride) in rows(&a.dims, a.var.at.into()) {
                self.run(
                    &mut runs,
                    a.var,
                    at as u32,
                    top,
                    count as u32,
                    stride as u32,
                );
                top += room * count as u32;
            }
        }
        self.runs = runs;
        self.listed = listed;
        self.columns = columns;
        let bytes = top.max(8).next_multiple_of(8) as usize;
        self.image = Arc::new(empty(bytes).map_err(Refusal::Fault)?);
        Ok(())
    }

    fn run(&self, runs: &mut Vec<Run>, var: Var, at: u32, to: u32, count: u32, stride: u32) {
        let from = self.place(at);
        let (room, _) = var.room();
        if let Some(last) = runs.last_mut()
            && var.bit.is_none()
            && last.var.bit.is_none()
            && (
                last.var.scalar,
                last.var.length,
                last.var.form,
                last.var.size,
            ) == (var.scalar, var.length, var.form, var.size)
            && last.var.time == var.time
            && last.stride == stride
            && last.from + last.count * stride == from
            && last.to + last.count * room == to
        {
            last.count += count;
            return;
        }
        runs.push(Run {
            var,
            from,
            stride,
            to,
            room,
            count,
        });
    }

    /// Where an address of a variable is in the window.
    fn place(&self, at: u32) -> u32 {
        let i = self.spans.partition_point(|s| s.from <= at) - 1;
        let s = self.spans[i];
        debug_assert!(at < s.to);
        s.window + (at - s.from)
    }

    fn show(&self, window: &[u8], arena: &mut [u8]) {
        for r in &self.runs {
            let (from, to) = (r.from as usize, r.to as usize);
            let plain = r.var.time.is_none()
                && !r.var.is_text()
                && !matches!(r.var.scalar, Scalar::Bool | Scalar::Real | Scalar::Lreal);
            if plain && r.stride == r.room {
                let bytes = (r.count * r.room) as usize;
                arena[to..to + bytes].copy_from_slice(&window[from..from + bytes]);
                continue;
            }
            for k in 0..r.count as usize {
                values::show(
                    &r.var,
                    &window[from + k * r.stride as usize..],
                    &mut arena[to + k * r.room as usize..],
                );
            }
        }
    }

    /// The prefix a bare name stands for, in a module of one program instance.
    fn prefix(&self) -> Option<String> {
        let mut names = self.manifest.instances();
        let name = names.next()?;
        names.next().is_none().then(|| format!("{name}."))
    }

    fn find(&self, name: &str, qualified: bool) -> Option<Var> {
        self.manifest.find(name).or_else(|| {
            let prefix = self.prefix().filter(|_| !qualified)?;
            self.manifest.find(&format!("{prefix}{name}"))
        })
    }

    /// Whether the module's own variable, and not one in a block or a record.
    fn is_own(&self, name: &str) -> bool {
        match name.split_once('.') {
            None => true,
            Some((head, rest)) => {
                !rest.contains('.') && self.manifest.instances().any(|p| p == head)
            }
        }
    }

    /// The ports a run carries when no editor worked them out.
    pub(crate) fn ports(&self, qualify: bool, wired: &Value) -> Value {
        let mut inputs = Vec::new();
        let mut outputs = Vec::new();
        let mut bindable = Vec::new();
        for v in self.manifest.vars.iter().filter(|v| v.var.is_free()) {
            if let Some(address) = &v.address {
                if address.starts_with("%I") {
                    inputs.push(address.clone());
                }
                if address.starts_with("%Q") {
                    outputs.push(address.clone());
                }
            }
            match v.var.dir {
                Some(false) => inputs.push(v.name.clone()),
                Some(true) => outputs.push(v.name.clone()),
                None if v.address.is_none() && self.is_own(&v.name) => {
                    bindable.push(v.name.clone());
                }
                None => {}
            }
        }
        let mut aliases = Map::new();
        let prefix = self.prefix().filter(|_| !qualify);
        if let Some(prefix) = &prefix {
            let upper = prefix.to_uppercase();
            let own = |n: &str| n.to_uppercase().starts_with(&upper);
            let names = || inputs.iter().chain(&outputs).chain(&bindable);
            let taken: HashSet<String> = names()
                .chain(self.manifest.vars.iter().map(|v| &v.name))
                .filter(|n| !own(n))
                .map(|n| n.to_uppercase())
                .collect();
            for name in names().filter(|n| own(n)) {
                let bare = &name[prefix.len()..];
                if !bare.is_empty()
                    && !taken.contains(&bare.to_uppercase())
                    && !aliases.contains_key(bare)
                {
                    aliases.insert(bare.to_owned(), name.clone().into());
                }
            }
        }
        let bare: HashMap<String, String> = aliases
            .iter()
            .filter_map(|(short, full)| Some((full.as_str()?.to_owned(), short.clone())))
            .collect();
        let extend = |names: Vec<String>| -> Vec<String> {
            let mut out = Vec::with_capacity(names.len());
            for name in names {
                let alias = bare.get(&name).cloned();
                out.push(name);
                out.extend(alias);
            }
            out
        };
        let (mut inputs, mut outputs) = (extend(inputs), extend(outputs));
        let mut allowed: HashSet<String> = extend(bindable).into_iter().collect();
        for name in inputs.iter().chain(&outputs) {
            allowed.remove(name);
        }
        for (key, target) in [("inputs", &mut inputs), ("outputs", &mut outputs)] {
            for name in wired[key].as_array().into_iter().flatten() {
                if let Some(name) = name.as_str()
                    && allowed.remove(name)
                {
                    target.push(name.to_owned());
                }
            }
        }
        let mut ports = json!({"inputs": inputs, "outputs": outputs, "aliases": aliases});
        if let Some(prefix) = prefix {
            ports["watchInstance"] = prefix.into();
        }
        ports
    }

    /// The declared ports a link may join, and their types.
    pub(crate) fn endpoints(&self) -> impl Iterator<Item = (String, u8, Scalar)> + '_ {
        self.manifest.vars.iter().filter_map(|v| {
            let out = v
                .var
                .dir
                .filter(|_| v.var.is_free() && v.address.is_none())?;
            Some((v.name.clone(), if out { 2 } else { 1 }, v.var.scalar))
        })
    }
}

/// Each row of an array: where it starts, its length and its elements' distance.
fn rows(dims: &[Dim], base: u64) -> impl Iterator<Item = (u64, u64, u64)> + '_ {
    let (last, outer) = dims.split_last().unwrap();
    let count: u64 = outer.iter().map(Dim::count).product();
    (0..count).map(move |mut n| {
        let mut at = base;
        for d in outer.iter().rev() {
            at += n % d.count() * d.stride;
            n /= d.count();
        }
        (at, last.count(), last.stride)
    })
}

/// The memory a watch, a trace and the outputs read, held as a program's is.
fn empty(bytes: usize) -> Result<Image, String> {
    let source: Vec<_> = "PROGRAM Module END_PROGRAM".encode_utf16().collect();
    let mut image = Compiler::default()
        .compile(&source)
        .ok_or("Cannot make a module's watch memory")?;
    // Every byte is the module's to fill, so none may keep the program's own start value.
    image.initial = vec![0; bytes];
    Ok(image)
}

struct Held {
    var: Var,
    value: Value,
    /// The module holds it itself, through the scan.
    told: bool,
}

/// One running module.
pub(super) struct Runner {
    loaded: Arc<Loaded>,
    // A copy of its state is taken from a shared world.
    instance: Option<RefCell<Instance>>,
    fault: Option<String>,
    /// Nothing has run on it since its start, which gives the same state again.
    fresh: bool,
    /// The module's variables as its memory has them, with `calls` applied.
    window: Vec<u8>,
    /// Changes the module's memory does not have yet.
    calls: Calls,
    clocks: Vec<f64>,
    now: f64,
    held: Vec<Held>,
    told: Vec<Var>,
    untold: bool,
    inputs: Vec<Option<Var>>,
    links: Vec<(Var, Var)>,
    parameters: Vec<(Var, Value)>,
    triggers: Vec<Option<Var>>,
    qualified: bool,
}

/// A copy of a running module that is complete, so a run can go on from it.
pub(super) struct Copied {
    /// None for a module as it started. Starting it again gives that state.
    state: Option<State>,
    window: Vec<u8>,
    calls: Calls,
    clocks: Vec<f64>,
    now: f64,
    held: Vec<(Var, Value, bool)>,
    told: Vec<Var>,
    untold: bool,
}

impl Copied {
    pub fn bytes(&self) -> usize {
        self.state.as_ref().map_or(0, State::bytes) + self.window.len()
    }
}

impl Runner {
    fn new(loaded: Arc<Loaded>, config: &Value) -> Result<Self, String> {
        let qualified = !config["watchInstance"].is_string();
        let triggers = loaded
            .manifest
            .tasks
            .iter()
            .map(|t| t.trigger.as_ref().and_then(|n| loaded.manifest.find(n)))
            .collect();
        let endpoints: HashMap<_, _> = loaded
            .endpoints()
            .map(|(name, way, scalar)| (name, (way, scalar)))
            .collect();
        let endpoint = |name: &Value, way: u8| {
            let name = name.as_str().ok_or("Missing PLC link endpoint")?;
            match endpoints.get(name) {
                Some(&(w, scalar)) if w == way => Ok((loaded.manifest.find(name).unwrap(), scalar)),
                _ => Err(format!("Invalid machine binding {name}")),
            }
        };
        let refused = loaded.refusal.is_some();
        let mut links = Vec::new();
        for link in config["links"]
            .as_array()
            .filter(|_| !refused)
            .into_iter()
            .flatten()
        {
            let (from, a) = endpoint(&link["from"], 2)?;
            let (to, b) = endpoint(&link["to"], 1)?;
            if a != b {
                return Err("Invalid PLC link type".into());
            }
            links.push((from, to));
        }
        let mut parameters = Vec::new();
        for (name, value) in config["parameters"]
            .as_object()
            .filter(|_| !refused)
            .into_iter()
            .flatten()
        {
            let (var, scalar) = endpoint(&name.clone().into(), 1)?;
            if value.is_boolean() != (scalar == Scalar::Bool) || value.is_string() {
                return Err(format!("Invalid machine parameter {name}"));
            }
            parameters.push((var, value.clone()));
        }
        let mut runner = Self {
            window: vec![0; loaded.window],
            clocks: vec![0.; loaded.manifest.tasks.len().max(1)],
            loaded,
            instance: None,
            fault: None,
            fresh: true,
            calls: Calls::default(),
            now: 0.,
            held: Vec::new(),
            told: Vec::new(),
            untold: false,
            inputs: Vec::new(),
            links,
            parameters,
            triggers,
            qualified,
        };
        runner.start();
        Ok(runner)
    }

    /// A new instance on new memory, its clock at zero. A module that does not
    /// start keeps its fault for the first scan, or for `start_fault`.
    fn start(&mut self) {
        self.instance = None;
        self.fault = None;
        self.fresh = true;
        self.calls.clear();
        self.clocks.fill(0.);
        self.now = 0.;
        self.told.clear();
        self.untold = self.held.iter().any(|h| h.told);
        self.window.fill(0);
        let loaded = &self.loaded;
        let Some(compiled) = &loaded.compiled else {
            self.fault.clone_from(&loaded.refusal);
            return;
        };
        match Instance::start(compiled, loaded.spans.clone(), &mut self.window) {
            Ok(instance) => self.instance = Some(instance.into()),
            Err(
                Stop::Host(text)
                | Stop::Refused(text)
                | Stop::Unsupported(text)
                | Stop::Fault(text),
            ) => {
                self.fault = Some(text);
            }
        }
    }

    fn write(&mut self, var: &Var, value: &Value, always: bool) {
        let Self {
            loaded,
            window,
            calls,
            ..
        } = self;
        values::store(var, value, |edit| {
            queue(loaded, window, calls, edit, always)
        });
    }

    fn write_number(&mut self, var: &Var, n: f64) {
        let Self {
            loaded,
            window,
            calls,
            ..
        } = self;
        values::store_number(var, n, |edit| queue(loaded, window, calls, edit, false));
    }

    fn number(&self, var: &Var) -> f64 {
        values::number(var, &self.window[self.loaded.place(var.at) as usize..])
    }

    pub fn show(&self, arena: &mut [u8]) {
        self.loaded.show(&self.window, arena);
    }

    /// Resolve the ports' variables again after the wiring changed.
    pub fn bind(&mut self, ports: &Ports, aliases: &Value) {
        self.inputs = ports
            .names
            .iter()
            .map(|name| {
                let find = |name: &str| {
                    let name = aliases[name].as_str().unwrap_or(name);
                    self.loaded.find(name, self.qualified)
                };
                // A named local controller's parts see "Cell::Count".
                find(name).or_else(|| find(name.split_once("::")?.1))
            })
            .collect();
    }

    /// Store the parts' values, the links, the settings and the forces, in the
    /// order a compiled program takes them.
    pub fn sample(&mut self, ports: &Ports, kinds: &[u8], bus: &Bus) {
        for (i, &kind) in kinds.iter().enumerate() {
            let Some(var) = self.inputs[i] else { continue };
            match kind {
                0 => {}
                1 | 2 => self.write_number(&var, ports.values[i]),
                _ => {
                    let pin = ports.readers.iter().find(|r| r.0 == i).map(|r| r.1);
                    if let Some(text) = pin.and_then(|pin| bus.text(pin)) {
                        self.write(&var, &text, false);
                    }
                }
            }
        }
        for (from, to) in self.links.clone() {
            self.write_number(&to, self.number(&from));
        }
        for i in 0..self.parameters.len() {
            let (var, value) = self.parameters[i].clone();
            self.write(&var, &value, false);
        }
        self.apply_held();
    }

    fn apply_held(&mut self) {
        let held = std::mem::take(&mut self.held);
        for h in &held {
            self.write(&h.var, &h.value, false);
        }
        self.held = held;
    }

    pub fn high(&self, task: usize) -> bool {
        self.triggers
            .get(task)
            .and_then(Option::as_ref)
            .is_some_and(|v| self.number(v) != 0.)
    }

    /// One clock for every task. It goes on when an event does not fire.
    pub fn advance(&mut self, task: usize, dt: f64) {
        self.clocks[task] = TaskTimeline::advance_ns(self.clocks[task], dt);
        self.now = self.now.max(self.clocks[task]);
    }

    /// Give the module what an event that did not fire left queued.
    pub fn settle(&mut self) -> Result<(), ScanError> {
        if self.calls.len() < QUEUED {
            return Ok(());
        }
        if let Some(instance) = &mut self.instance {
            self.fresh = false;
            instance
                .get_mut()
                .write(&self.calls)
                .map_err(|e| failed(&mut self.fault, e))?;
        }
        self.calls.clear();
        Ok(())
    }

    pub fn scan(&mut self, task: usize) -> Result<(), ScanError> {
        if let Some(text) = &self.fault {
            return Err(ScanError::Fault(Fault::plain(text.clone())));
        }
        if self.untold {
            self.untold = false;
            for v in std::mem::take(&mut self.told) {
                self.calls.force(v.index, v.element, v.word_bit, false);
            }
            let held = std::mem::take(&mut self.held);
            for h in held.iter().filter(|h| h.told) {
                // The call before may have changed what this variable holds.
                self.write(&h.var, &h.value, true);
                let v = &h.var;
                self.calls.force(v.index, v.element, v.word_bit, true);
                self.told.push(h.var);
            }
            self.held = held;
        }
        let instance = self
            .instance
            .as_mut()
            .ok_or_else(|| ScanError::Host("The module is not running".into()))?
            .get_mut();
        self.fresh = false;
        let result = instance.scan(task as u32, self.now as u64, &self.calls, &mut self.window);
        self.calls.clear();
        result.map_err(|e| {
            // Its memory may be half changed, so nothing runs on it again.
            self.instance = None;
            failed(&mut self.fault, e)
        })?;
        self.apply_held();
        Ok(())
    }

    /// Hold these values until the next table. A name the module does not have
    /// is left out, as the script host leaves it.
    fn hold(&mut self, forces: &crate::Tags) {
        let holds = self
            .loaded
            .compiled
            .as_ref()
            .is_some_and(|c| c.binary().holds);
        let mut held: Vec<Held> = Vec::new();
        for (name, value) in forces {
            if let Some(var) = self.loaded.find(name, self.qualified)
                && !var.constant
            {
                held.push(Held {
                    told: holds && var.hold,
                    value: value.clone(),
                    var,
                });
            }
        }
        // The module's own holds are written last, as its host applies them.
        held.sort_by_key(|h| h.told);
        self.held = held;
        self.untold = !self.told.is_empty() || self.held.iter().any(|h| h.told);
        self.apply_held();
    }

    fn copy(&self) -> Option<Copied> {
        if self.fault.is_some() {
            return None;
        }
        Some(Copied {
            state: match &self.instance {
                Some(_) if self.fresh => None,
                instance => Some(instance.as_ref()?.borrow_mut().capture()?),
            },
            window: self.window.clone(),
            calls: self.calls.clone(),
            clocks: self.clocks.clone(),
            now: self.now,
            held: self
                .held
                .iter()
                .map(|h| (h.var, h.value.clone(), h.told))
                .collect(),
            told: self.told.clone(),
            untold: self.untold,
        })
    }

    fn paste(&mut self, copy: &Copied) -> Result<(), String> {
        let text = |e: Stop| match e {
            Stop::Host(s) | Stop::Refused(s) | Stop::Fault(s) | Stop::Unsupported(s) => s,
        };
        let loaded = &self.loaded;
        match (&mut self.instance, &copy.state) {
            (_, None) => {
                self.start();
                if let Some(text) = &self.fault {
                    return Err(text.clone());
                }
            }
            (Some(instance), Some(state)) => instance
                .get_mut()
                .restore(state, &mut self.window)
                .map_err(text)?,
            (slot, Some(state)) => {
                *slot = Some(
                    Instance::resume(
                        loaded.compiled.as_ref().ok_or("Missing module")?,
                        loaded.spans.clone(),
                        state,
                        &mut self.window,
                    )
                    .map_err(text)?
                    .into(),
                );
            }
        }
        self.fault = None;
        self.fresh = copy.state.is_none();
        // Changes still queued are in this window and not in the memory.
        self.window.clone_from(&copy.window);
        self.calls.clone_from(&copy.calls);
        self.clocks.clone_from(&copy.clocks);
        self.now = copy.now;
        self.held = copy
            .held
            .iter()
            .map(|(var, value, told)| Held {
                var: *var,
                value: value.clone(),
                told: *told,
            })
            .collect();
        self.told.clone_from(&copy.told);
        self.untold = copy.untold;
        Ok(())
    }
}

fn failed(fault: &mut Option<String>, stop: Stop) -> ScanError {
    match stop {
        Stop::Host(text) => ScanError::Host(text),
        Stop::Fault(text) | Stop::Refused(text) | Stop::Unsupported(text) => {
            *fault = Some(text.clone());
            ScanError::Fault(Fault::plain(text))
        }
    }
}

fn queue(loaded: &Loaded, window: &mut [u8], calls: &mut Calls, edit: Edit, always: bool) {
    match edit {
        Edit::Bytes(at, bytes) => {
            let place = loaded.place(at) as usize;
            let old = &mut window[place..place + bytes.len()];
            if always || *old != *bytes {
                old.copy_from_slice(bytes);
                calls.write(at, bytes);
            }
        }
        Edit::Bit(at, mask, on) => {
            let old = &mut window[loaded.place(at) as usize];
            let new = (*old & !mask) | if on { mask } else { 0 };
            if always || *old != new {
                *old = new;
                calls.bit(at, mask, on);
            }
        }
    }
}

/// What a snapshot of the group keeps of a module.
pub(super) struct ModuleSnapshot {
    copy: Copied,
    loaded: Arc<Loaded>,
    inputs: Vec<Option<Var>>,
    links: Vec<(Var, Var)>,
    parameters: Vec<(Var, Value)>,
    qualified: bool,
}

impl ModuleSnapshot {
    pub fn bytes(&self) -> usize {
        self.copy.bytes()
    }

    pub fn restore(&self) -> Result<Runner, String> {
        let loaded = &self.loaded;
        let mut runner = Runner {
            window: vec![0; loaded.window],
            clocks: Vec::new(),
            instance: None,
            fault: None,
            fresh: true,
            calls: Calls::default(),
            now: 0.,
            held: Vec::new(),
            told: Vec::new(),
            untold: false,
            inputs: self.inputs.clone(),
            links: self.links.clone(),
            parameters: self.parameters.clone(),
            triggers: loaded
                .manifest
                .tasks
                .iter()
                .map(|t| t.trigger.as_ref().and_then(|n| loaded.manifest.find(n)))
                .collect(),
            qualified: self.qualified,
            loaded: Arc::clone(loaded),
        };
        runner.paste(&self.copy)?;
        Ok(runner)
    }

    pub fn restore_into(&self, target: &mut Option<Box<Runner>>) -> Result<(), String> {
        match target {
            Some(runner) if Arc::ptr_eq(&runner.loaded, &self.loaded) => {
                runner.paste(&self.copy)?;
                runner.inputs.clone_from(&self.inputs);
                runner.links.clone_from(&self.links);
                runner.parameters.clone_from(&self.parameters);
                runner.qualified = self.qualified;
            }
            slot => *slot = Some(Box::new(self.restore()?)),
        }
        Ok(())
    }
}

impl Runner {
    /// None when a copy cannot be shown to be complete.
    pub fn snapshot(&self) -> Option<ModuleSnapshot> {
        Some(ModuleSnapshot {
            copy: self.copy()?,
            loaded: Arc::clone(&self.loaded),
            inputs: self.inputs.clone(),
            links: self.links.clone(),
            parameters: self.parameters.clone(),
            qualified: self.qualified,
        })
    }
}

impl ControllerImage {
    pub(super) fn of_module(module: &Value) -> Result<Self, String> {
        let loaded = load(module)?;
        Ok(Self {
            source: Vec::new(),
            image: Arc::clone(&loaded.image),
            module: Some(loaded),
        })
    }
}

fn clock_rows(manifest: &Manifest) -> (Vec<f64>, Vec<u8>) {
    let mut rows = Vec::new();
    let mut kinds = Vec::new();
    for t in &manifest.tasks {
        let kind = match t.kind {
            "event" => 1.,
            "step" => 2.,
            _ => 0.,
        };
        let event = f64::from(u8::from(t.trigger.is_some()));
        rows.extend([kind, t.period, t.priority, event]);
        kinds.push(u8::from(t.trigger.is_some()));
    }
    (rows, kinds)
}

impl Plc {
    pub(super) fn bind_module(config: &Value, loaded: Arc<Loaded>) -> Result<Self, String> {
        let hz = config["hz"].as_f64().unwrap_or(60.);
        if !hz.is_finite() || hz <= 0. {
            return Err("Invalid PLC physics frequency".into());
        }
        let manifest = &loaded.manifest;
        let mut scheduler = Scheduler::new(config["periodSec"].as_f64().unwrap_or(0.01), 64)?;
        let (rows, kinds) = clock_rows(manifest);
        scheduler.configure(&rows)?;
        let cell = |name: &str, address: &Option<String>, var: &Var, addr: u32| ModuleCell {
            name: name.to_owned(),
            address: address.clone(),
            addr,
            scalar: var.scalar,
            capacity: if var.is_text() { var.units() } else { 0 },
            constant: var.constant,
            // Wiring can give a direction only to a variable that has none.
            local: var.is_free() && var.dir.is_none() && address.is_none() && loaded.is_own(name),
        };
        let cells = manifest
            .vars
            .iter()
            .zip(&loaded.listed)
            .map(|(v, &addr)| cell(&v.name, &v.address, &v.var, addr));
        let columns = manifest
            .arrays
            .iter()
            .zip(&loaded.columns)
            .filter_map(|(a, &addr)| {
                let mut stride = a.var.room().0;
                let mut dims = Vec::with_capacity(a.dims.len());
                for d in a.dims.iter().rev() {
                    dims.push((i32::try_from(d.lo).ok()?, i32::try_from(d.hi).ok()?, stride));
                    stride *= d.count() as u32;
                }
                dims.reverse();
                Some((cell(&a.name, &None, &a.var, addr), dims))
            });
        let tasks = manifest
            .tasks
            .iter()
            .map(|t| (t.name.clone(), t.kind, t.period));
        let aliases = &config["aliases"];
        let mut watch = Watch::of_module(cells, columns, tasks, aliases);
        watch.set_instance(config["watchInstance"].as_str());
        let bind = |key: &str| {
            // A refused module has no variables to wire.
            let names = match loaded.refusal {
                Some(_) => Vec::new(),
                None => serde_json::from_value::<Vec<String>>(config[key].clone())
                    .map_err(|_| "Invalid PLC port names")?,
            };
            Ports::resolve(names, |name| {
                watch.slot(aliases[name].as_str().unwrap_or(name))
            })
        };
        let (inputs, outputs) = (bind("inputs")?, bind("outputs")?);
        let mut program = Self::instantiate(&loaded.image)?;
        if let Some(size) = config.get("watchSize")
            && size.as_u64() != Some(program.arena().len() as u64)
        {
            return Err("Different PLC watch arena size".into());
        }
        let mut runner = Runner::new(Arc::clone(&loaded), config)?;
        runner.bind(&inputs, aliases);
        runner.show(program.arena_mut());
        watch.resize(inputs.names.len());
        let mut config = config.clone();
        // The world keeps the checked module. A second copy of its bytes would
        // go into every snapshot.
        config["module"] = Value::Bool(true);
        Ok(Self {
            config,
            base: loaded.image.base,
            image: Arc::clone(&loaded.image),
            layout_key: Vec::new(),
            program,
            scheduler,
            timeline: TaskTimeline::new(&kinds)?,
            triggers: Vec::new(),
            dt: 1. / hz,
            input_kinds: vec![0; inputs.names.len()],
            inputs,
            outputs,
            refresh_outputs: false,
            bindings: None,
            bodies: 0,
            watch,
            module: Some(Box::new(runner)),
        })
    }

    /// Start a module over. It keeps its ports and its forces, as a compiled
    /// program does.
    pub(super) fn restart_module(&mut self) -> Result<(), String> {
        let Some(runner) = &mut self.module else {
            return Ok(());
        };
        runner.start();
        runner.apply_held();
        let (rows, kinds) = clock_rows(&runner.loaded.manifest);
        let mut scheduler = Scheduler::new(self.scheduler.period(), 64)?;
        scheduler.configure(&rows)?;
        self.scheduler = scheduler;
        self.timeline = TaskTimeline::new(&kinds)?;
        self.program.arena_mut().fill(0);
        runner.show(self.program.arena_mut());
        for ports in [&mut self.inputs, &mut self.outputs] {
            ports.values.fill(0.);
            ports.batches = 0;
        }
        self.bodies = 0;
        self.refresh_outputs = false;
        self.watch.forget_scans();
        self.reset_input_buffers(self.inputs.names.len());
        Ok(())
    }

    /// Write once, as an operator does. Returns false for a compiled program.
    pub(super) fn write_module(&mut self, name: &str, value: &Value) -> bool {
        let Some(runner) = &mut self.module else {
            return false;
        };
        if let Some(var) = runner.loaded.find(name, runner.qualified) {
            runner.write(&var, value, false);
            runner.show(self.program.arena_mut());
        }
        true
    }

    pub(super) fn hold_module(&mut self, forces: &crate::Tags) -> bool {
        let Some(runner) = &mut self.module else {
            return false;
        };
        runner.hold(forces);
        runner.show(self.program.arena_mut());
        true
    }

    /// The fault of a module that did not start.
    pub(super) fn start_fault(&self) -> Option<Fault> {
        let runner = self.module.as_ref()?;
        runner.fault.clone().map(Fault::plain)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_reads_each_padding_and_refuses_other_text() {
        for (text, bytes) in [("", ""), ("TQ==", "M"), ("TWE=", "Ma"), ("TWFu", "Man")] {
            assert_eq!(base64(text).as_deref(), Some(bytes.as_bytes()));
        }
        for bad in ["TQ", "T Q=", "TQ=a", "T==="] {
            assert_eq!(base64(bad), None, "{bad}");
        }
    }
}
