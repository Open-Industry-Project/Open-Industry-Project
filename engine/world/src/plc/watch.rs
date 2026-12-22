//! Keep the editor's process image separate from live PLC storage. A paused
//! write is visible in Watch before another scan updates the machine.
mod cells;
mod rebind;
mod trace;
pub(super) use trace::Traces;
#[cfg(test)]
mod tests;

use super::{Plc, Ports};
use crate::{Tags, World, bus::Bus};
use cells::Cells;
pub(in crate::plc) use cells::ModuleCell;
use oip_plc_compiler::{Compiler, Image};
use oip_plc_host::{Program, desktop::ControllerMemory};
use serde_json::{Value, json};
use std::borrow::Cow;

/// A column shares its scalar's write and hold rules. Nested paths carry
/// the remaining bounds after the first dimension in the column row.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(untagged)]
pub(crate) enum ArrayAccess {
    Scalar(ScalarAccess),
    Nested {
        access: ScalarAccess,
        bounds: Vec<(i32, i32)>,
    },
}

pub(crate) type ArrayColumn<'a> = (&'a str, i32, i32, ArrayAccess);

/// A single operator table carries both write and hold access. A pin can
/// hold a complete value but has no separately addressable bits.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ScalarAccess {
    Text,
    LongTime,
    WidePin,
    #[serde(untagged)]
    Bits(u32),
}

#[derive(Clone, Default)]
struct Tally {
    scans: u64,
    last: f64,
    peak: f64,
    total: f64,
}

#[derive(Clone)]
struct Task {
    name: String,
    kind: &'static str,
    period: Option<f64>,
    tally: Tally,
}

impl Task {
    fn snapshot(&self, period: f64) -> Value {
        let t = &self.tally;
        json!({"task":self.name,"kind":self.kind,"periodSec":self.period.unwrap_or(period),
            "scans":t.scans,"lastMs":t.last,"avgMs":t.total/t.scans.max(1) as f64,"maxMs":t.peak})
    }
}

struct Variant {
    memory: ControllerMemory,
    other: Program,
    active: bool,
}

pub(super) struct Watch {
    pub(super) source: Vec<u16>,
    slot: u32,
    variant: Option<Variant>,
    forces: Tags,
    cells: Cells,
    tasks: Vec<Task>,
    latched: Vec<u8>,
    texts: Vec<(usize, Value)>,
    values: Vec<f64>,
    previous_inputs: Option<Tags>,
}

pub(super) struct WatchSnapshot {
    pub(super) source: Vec<u16>,
    slot: u32,
    pub(super) forces: Tags,
    cells: Cells,
    tasks: Vec<Task>,
    latched: Vec<u8>,
    texts: Vec<(usize, Value)>,
    values: Vec<f64>,
    previous_inputs: Option<Tags>,
}

impl Watch {
    pub(super) fn snapshot(&self) -> WatchSnapshot {
        WatchSnapshot {
            source: self.source.clone(),
            slot: self.slot,
            forces: self.forces.clone(),
            cells: self.cells.clone(),
            tasks: self.tasks.clone(),
            latched: self.latched.clone(),
            texts: self.texts.clone(),
            values: self.values.clone(),
            previous_inputs: self.previous_inputs.clone(),
        }
    }

    pub(super) fn from_snapshot(snap: &WatchSnapshot) -> Self {
        Self {
            source: snap.source.clone(),
            slot: snap.slot,
            variant: None,
            forces: Tags::new(),
            cells: snap.cells.clone(),
            tasks: snap.tasks.clone(),
            latched: snap.latched.clone(),
            texts: snap.texts.clone(),
            values: snap.values.clone(),
            previous_inputs: snap.previous_inputs.clone(),
        }
    }

    pub(super) fn restore_fields_from(&mut self, snap: &WatchSnapshot) {
        self.source.clone_from(&snap.source);
        self.slot = snap.slot;
        self.cells.clone_from(&snap.cells);
        self.tasks.clone_from(&snap.tasks);
        self.latched.clone_from(&snap.latched);
        self.texts.clone_from(&snap.texts);
        self.values.clone_from(&snap.values);
        self.previous_inputs.clone_from(&snap.previous_inputs);
    }

    pub(super) fn set_instance(&mut self, prefix: Option<&str>) {
        self.cells.instance = prefix.map(str::to_owned);
    }

    pub(super) fn new(
        image: &Image,
        source: Vec<u16>,
        aliases: &Value,
        input_count: usize,
    ) -> Result<Self, String> {
        let mut tasks = Vec::new();
        if let Some(schedule) = &image.schedule {
            for task in &schedule.tasks {
                tasks.push(Task {
                    name: task.name.clone(),
                    kind: if task.interval_ms == 0.0 {
                        "event"
                    } else {
                        "periodic"
                    },
                    period: Some(task.interval_ms / 1000.),
                    tally: Tally::default(),
                });
            }
            if schedule.instances.iter().any(|i| i.task.is_none()) {
                tasks.push(Task {
                    name: String::new(),
                    kind: "step",
                    period: Some(0.),
                    tally: Tally::default(),
                });
            }
        }
        if tasks.is_empty() {
            tasks.push(Task {
                name: String::new(),
                kind: "periodic",
                period: None,
                tally: Tally::default(),
            });
        }
        let slot = image.blocks.len()
            + if image.task_module().is_some() {
                1 + image.others.len()
            } else {
                0
            };
        Ok(Self {
            source,
            slot: slot as u32,
            variant: None,
            forces: Tags::new(),
            cells: Cells::new(image, aliases)?,
            tasks,
            latched: vec![0; input_count],
            texts: Vec::new(),
            values: vec![0.; input_count],
            previous_inputs: None,
        })
    }

    pub(super) fn of_module(
        cells: impl Iterator<Item = ModuleCell>,
        columns: impl Iterator<Item = (ModuleCell, Vec<(i32, i32, u32)>)>,
        tasks: impl Iterator<Item = (String, &'static str, f64)>,
        aliases: &Value,
    ) -> Self {
        Self {
            source: Vec::new(),
            slot: 0,
            variant: None,
            forces: Tags::new(),
            cells: Cells::of_module(cells, columns, aliases),
            tasks: tasks
                .map(|(name, kind, period)| Task {
                    name,
                    kind,
                    period: Some(period),
                    tally: Tally::default(),
                })
                .collect(),
            latched: Vec::new(),
            texts: Vec::new(),
            values: Vec::new(),
            previous_inputs: None,
        }
    }

    pub(super) fn slot(&self, name: &str) -> Option<super::text::Slot> {
        Some(self.cells.port(name, None)?.0)
    }

    pub(super) fn resize(&mut self, inputs: usize) {
        self.latched = vec![0; inputs];
        self.values = vec![0.; inputs];
    }

    pub(super) fn forget_scans(&mut self) {
        for task in &mut self.tasks {
            task.tally = Tally::default();
        }
        self.previous_inputs = None;
    }

    pub(super) fn replace_code(
        &mut self,
        image: &Image,
        source: Vec<u16>,
        aliases: &Value,
        program: &mut Program,
        warm: bool,
    ) -> Result<(), String> {
        // Build held code on the candidate first. A refused edit must leave
        // the active watch, force module and scan counters intact.
        let mut next = Self::new(image, source, aliases, self.latched.len())?;
        next.cells.instance.clone_from(&self.cells.instance);
        next.inherit_forces(program, self)?;
        if !warm {
            next.tasks = std::mem::take(&mut self.tasks);
            next.latched = std::mem::take(&mut self.latched);
            next.texts = std::mem::take(&mut self.texts);
            next.values = std::mem::take(&mut self.values);
            next.previous_inputs = self.previous_inputs.take();
        }
        *self = next;
        Ok(())
    }

    /// Bind the same port names in the current layout.
    pub(super) fn ports(&self, names: Vec<String>, aliases: &Value) -> Result<Ports, String> {
        Ports::resolve(names, |name| {
            Some(self.cells.port(name, aliases[name].as_str())?.0)
        })
    }

    pub(super) fn timed(&mut self, index: usize, ms: f64) {
        let t = &mut self.tasks[index].tally;
        t.scans += 1;
        t.total += ms;
        t.peak = t.peak.max(ms);
        t.last = ms;
    }
    pub(super) fn latch(&mut self, kinds: &mut Vec<u8>, ports: &mut Ports, bus: &Bus) {
        self.previous_inputs = None;
        // The next sample fills every slot. Keep the last completed image
        // available to the watch even if the next step has no PLC release.
        std::mem::swap(&mut self.latched, kinds);
        std::mem::swap(&mut self.values, &mut ports.values);
        self.texts
            .resize_with(ports.readers.len(), || (0, Value::String(String::new())));
        for ((index, dst), &(i, pin)) in self.texts.iter_mut().zip(&ports.readers) {
            *index = i;
            if self.latched[i] == 3
                && let (Value::String(dst), Some(Value::String(s))) =
                    (dst, bus.text(pin).as_deref())
            {
                dst.clone_from(s);
            }
        }
    }

    fn samples<'a>(
        &'a self,
        ports: &'a Ports,
    ) -> impl Iterator<Item = (&'a String, Cow<'a, Value>)> {
        // Text slots are in input order. Skip unsampled slots without
        // copying the retained strings into every monitor frame.
        let mut texts = self.texts.iter();
        let current = ports
            .names
            .iter()
            .take(if self.previous_inputs.is_some() {
                0
            } else {
                ports.names.len()
            })
            .enumerate()
            .filter_map(move |(i, name)| {
                let x = self.values[i];
                let value = match self.latched[i] {
                    1 => Cow::Owned(Value::Bool(x != 0.)),
                    2 => Cow::Owned(Value::from(x)),
                    3 => Cow::Borrowed(&texts.find(|(index, _)| *index == i)?.1),
                    _ => return None,
                };
                Some((name, value))
            });
        self.previous_inputs
            .iter()
            .flatten()
            .map(|(name, value)| (name, Cow::Borrowed(value)))
            .chain(current)
    }

    fn inputs(&self, ports: &Ports) -> Tags {
        self.samples(ports)
            .map(|(name, value)| (name.clone(), value.into_owned()))
            .collect()
    }

    pub(super) fn apply(&self, program: &mut Program) -> Result<(), String> {
        if let Some(v) = &self.variant
            && v.active
        {
            v.memory
                .apply(program.arena_mut())
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub(super) fn inherit_forces(
        &mut self,
        program: &mut Program,
        from: &Self,
    ) -> Result<(), String> {
        if !from.forces.is_empty() {
            self.hold(program, &from.forces)?;
        }
        Ok(())
    }

    pub(super) fn hold(&mut self, program: &mut Program, forces: &Tags) -> Result<(), String> {
        let words = self.prepare_hold(program, forces)?;
        self.install_hold(program, forces, &words)
    }

    pub(super) fn prepare_hold(
        &mut self,
        program: &Program,
        forces: &Tags,
    ) -> Result<Vec<u32>, String> {
        let words = self.cells.holds(forces)?;
        if self.variant.is_none() && !words.is_empty() {
            // Keep the ordinary program's stores free of instrumentation.
            // The first hold compiles the instrumented variant once.
            let slot = self.slot;
            let image = Compiler::default()
                .compile_held(&self.source, [slot, slot + 1, slot + 2])
                .ok_or("Cannot compile the PLC's held bodies")?;
            let mut other = Plc::instantiate(&image)?;
            if other.arena().len() != program.arena().len() {
                return Err("Inconsistent held PLC layout".into());
            }
            let memory = ControllerMemory::new(other.arena());
            other
                .bind_forces(&memory, slot)
                .map_err(|e| e.to_string())?;
            other.share_motion(program);
            self.variant = Some(Variant {
                memory,
                other,
                active: false,
            });
        }
        Ok(words)
    }

    pub(super) fn install_hold(
        &mut self,
        program: &mut Program,
        forces: &Tags,
        words: &[u32],
    ) -> Result<(), String> {
        let active = !words.is_empty();
        if let Some(v) = &mut self.variant {
            v.memory.hold(words).map_err(|e| e.to_string())?;
            if active != v.active {
                v.other.arena_mut().copy_from_slice(program.arena());
                std::mem::swap(program, &mut v.other);
                v.active = active;
            }
        }
        self.apply(program)?;
        self.forces.clone_from(forces);
        Ok(())
    }
}

impl Plc {
    pub(super) fn command(&mut self, msg: &Value) -> Result<(), String> {
        match msg["type"].as_str() {
            Some("resetScanTimes") => {
                for task in &mut self.watch.tasks {
                    task.tally = Tally::default();
                }
            }
            Some("setScanPeriod") => self
                .scheduler
                .set_period(msg["periodSec"].as_f64().ok_or("Missing PLC interval")?)?,
            Some("forceTag" | "writePlcVars" | "setForces") if self.module.is_some() => {
                let missing = "Missing PLC variable";
                match msg["type"].as_str() {
                    Some("forceTag") => {
                        self.write_module(msg["name"].as_str().ok_or(missing)?, &msg["value"]);
                    }
                    Some("setForces") => {
                        self.hold_module(msg["forces"].as_object().ok_or("Missing PLC forces")?);
                    }
                    _ => {
                        for (name, value) in msg["values"].as_object().ok_or("Missing PLC writes")? {
                            self.write_module(name, value);
                        }
                    }
                }
            }
            Some("forceTag") => self
                .watch
                .cells
                .prepare(
                    msg["name"].as_str().ok_or("Missing PLC variable")?,
                    &msg["value"],
                )?
                .apply(self.program.arena_mut()),
            Some("writePlcVars") => {
                let values = msg["values"].as_object().ok_or("Missing PLC writes")?;
                let mut writes = Vec::with_capacity(values.len());
                for (name, value) in values {
                    writes.push(self.watch.cells.prepare(name, value)?);
                }
                for write in writes {
                    write.apply(self.program.arena_mut());
                }
            }
            Some("setForces") => self.watch.hold(
                &mut self.program,
                msg["forces"].as_object().ok_or("Missing PLC forces")?,
            )?,
            _ => return Err("Unsupported PLC command".into()),
        }
        Ok(())
    }

    pub(super) fn writable(&self) -> Vec<String> {
        self.watch.cells.writable()
    }

    pub(super) fn writable_values(&self) -> Vec<String> {
        self.watch.cells.writable_values()
    }

    pub(super) fn writable_scalars(&self) -> impl Iterator<Item = (&str, ScalarAccess)> {
        self.watch.cells.writable_scalars()
    }

    pub(super) fn writable_arrays(&self) -> impl Iterator<Item = ArrayColumn<'_>> {
        self.watch.cells.writable_arrays()
    }

    pub(super) fn input_values(&self) -> impl Iterator<Item = (&String, Cow<'_, Value>)> {
        self.watch.samples(&self.inputs)
    }

    pub(super) fn has_previous_inputs(&self) -> bool {
        self.watch.previous_inputs.is_some()
    }

    pub(super) fn frame(&self, outputs: &Tags, watch: bool) -> Value {
        let mut state = self.status(watch);
        state["inputs"] = Value::Object(self.watch.inputs(&self.inputs));
        state["outputs"] = Value::Object(if self.scans() == 0 {
            Tags::new()
        } else {
            outputs.clone()
        });
        state
    }

    pub(super) fn status(&self, watch: bool) -> Value {
        let mut state = json!({
            "scansRun":self.scans(),
            "overruns":self.scheduler.overruns(),
            "scanTimes":self.watch.tasks.iter().map(|t| t.snapshot(self.scheduler.period())).collect::<Vec<_>>()
        });
        if watch {
            state["watch"] = Value::Object(self.watch.cells.values(self.program.arena()));
        }
        state
    }
}

#[derive(Clone, Copy)]
pub(crate) struct BoundWatch(usize, cells::Probe);

pub(super) fn keep_prefix(tags: &mut Tags, count: usize) {
    if count < tags.len() {
        let mut index = 0;
        tags.retain(|_, _| {
            index += 1;
            index <= count
        });
    }
}

impl super::Group {
    pub(super) fn write_values(&mut self, values: &Tags) -> Result<(), String> {
        let mut writes = Vec::with_capacity(values.len());
        let mut modules = Vec::new();
        for (name, value) in values {
            let owner = self.owner(name);
            if self.members[owner].module.is_some() {
                modules.push((owner, name, value));
                continue;
            }
            let cells = &self.members[owner].watch.cells;
            writes.push((owner, cells.prepare(name, value)?));
        }
        for (owner, write) in writes {
            write.apply(self.members[owner].program.arena_mut());
        }
        for (owner, name, value) in modules {
            self.members[owner].write_module(name, value);
        }
        Ok(())
    }

    fn watch_arenas(&self) -> Option<Vec<&[u8]>> {
        self.members
            .iter()
            .all(|p| p.config.get("watchSize").is_some())
            .then(|| self.members.iter().map(|p| p.program.arena()).collect())
    }

    pub(crate) fn bind_watch(&self, name: &str) -> Option<BoundWatch> {
        if let Some((i, tag)) = self.local_watch(name) {
            return self.members[i]
                .watch
                .cells
                .probe(tag)
                .map(|probe| BoundWatch(i, probe));
        }
        std::iter::once(self.owner(name))
            .chain(0..self.members.len())
            .find_map(|i| {
                self.members[i]
                    .watch
                    .cells
                    .probe(name)
                    .map(|probe| BoundWatch(i, probe))
            })
    }

    pub(crate) fn listed_names(&self) -> impl Iterator<Item = &str> {
        self.members
            .iter()
            .flat_map(|m| m.watch.cells.listed_names())
    }

    /// The full trace includes local-controller qualifiers and aliases visible to parts.
    pub(crate) fn trial_names(&self, mut visit: impl FnMut(&str)) {
        for (index, member) in self.members.iter().enumerate() {
            let mut emit = |name: &str| {
                if let Some(scope) = self.trial_scope(index) {
                    visit(&format!("{scope}::{name}"));
                } else {
                    visit(name);
                }
            };
            let cells = &member.watch.cells;
            for name in cells.trial_names() {
                emit(name);
                if let Some(prefix) = &cells.instance
                    && name
                        .get(..prefix.len())
                        .is_some_and(|p| p.eq_ignore_ascii_case(prefix))
                {
                    emit(&name[prefix.len()..]);
                }
            }
            if cells.instance.is_none()
                && let Some(aliases) = member.config["aliases"].as_object()
            {
                for key in aliases.keys() {
                    emit(key);
                }
            }
        }
    }

    pub(crate) fn read_watch(&self, watch: &BoundWatch) -> Value {
        watch.1.read(self.members[watch.0].program.arena())
    }

    pub(crate) fn read_watch_into(&self, watch: &BoundWatch, dst: &mut Value) {
        watch
            .1
            .read_into(self.members[watch.0].program.arena(), dst);
    }
}

impl World {
    pub fn has_plc(&self) -> bool {
        self.plc.is_some()
    }

    /// Case-folded names accepting numeric and boolean writes or holds.
    pub fn writable(&self) -> Vec<String> {
        self.plc.as_ref().map(|p| p.writable()).unwrap_or_default()
    }

    /// Case-folded names accepting writes (including STRING and 64-bit integer cells).
    pub fn writable_values(&self) -> Vec<String> {
        self.plc
            .as_ref()
            .map(|p| p.writable_values())
            .unwrap_or_default()
    }

    pub(crate) fn writable_scalars(&self) -> Vec<(&str, ScalarAccess)> {
        self.plc
            .as_ref()
            .map(|p| p.writable_scalars())
            .unwrap_or_default()
    }

    pub(crate) fn watch_instance(&self) -> Option<&str> {
        self.plc.as_ref()?.watch_instance()
    }

    /// Compact writable arrays by name, inclusive bounds and permitted access.
    pub(crate) fn writable_arrays(&self) -> Vec<ArrayColumn<'_>> {
        self.plc
            .as_ref()
            .map(|p| p.writable_arrays())
            .unwrap_or_default()
    }

    /// Detach the active PLC without altering existing driven tags or last outputs.
    pub fn stop_program(&mut self) {
        self.plc = None;
        self.monitors.rebind_plc(None);
    }

    /// Attach a replacement PLC group mid-run (or during replay).
    pub fn attach_program(&mut self, msg: &Value, ports: Option<&Value>) -> Result<bool, String> {
        self.attach_program_scene(msg, ports, &Value::Null, &[], &mut None)
    }

    pub(crate) fn attach_program_scene(
        &mut self,
        msg: &Value,
        ports: Option<&Value>,
        scene: &Value,
        catalog: &[u8],
        edits: &mut Option<crate::SceneEdits>,
    ) -> Result<bool, String> {
        let Some(runs) = msg["runs"].as_array() else {
            return Ok(false);
        };
        let Some(binding) = crate::scene::controller_for_runs(runs, ports, self.hz)? else {
            return Ok(false);
        };
        self.attach_bound_program(&binding.config, scene, catalog, edits)
    }

    pub(crate) fn attach_bound_program(
        &mut self,
        config: &Value,
        scene: &Value,
        catalog: &[u8],
        edits: &mut Option<crate::SceneEdits>,
    ) -> Result<bool, String> {
        super::Group::check_frequency(config, self.hz)?;
        let plc = super::Group::new(config)?;
        let names = plc.driven();
        if !self.prepare_drives(&names, scene, catalog, edits)? {
            return Ok(false);
        }
        self.plc = Some(plc);
        self.replace_outputs(names);
        self.bind_bus();
        self.scanned_through = 0;
        self.monitors.rebind_plc(self.plc.as_ref());
        Ok(true)
    }

    /// New pins follow PLC order. Retain the old image until the first
    /// publication, with old-only outputs at the end so no live pin moves.
    pub(crate) fn replace_outputs(&mut self, names: Vec<String>) {
        keep_prefix(&mut self.driven, self.requested_drives);
        let mut previous = std::mem::replace(&mut self.commands, Tags::with_capacity(names.len()));
        if let Some(plc) = &mut self.plc {
            plc.retired_from = Some(names.len());
        }
        for name in names {
            self.driven.entry(name.clone()).or_insert(Value::Bool(true));
            let value = previous.remove(&name).unwrap_or(Value::Bool(false));
            self.commands.insert(name, value);
        }
        self.commands.extend(previous);
    }

    pub fn plc_command(&mut self, message: &Value) -> Result<(), String> {
        if message["type"] != "resetScanTimes" {
            self.settle_scans()?;
        }
        let plc = self.plc.as_mut().ok_or("No attached PLC")?;
        if plc.command(message, &mut self.commands)? {
            plc.release_retired(&mut self.commands, &mut self.bus);
            self.bus.reload(&self.commands);
        }
        Ok(())
    }

    pub fn plc_frame(&self, watch: bool) -> Option<Value> {
        self.plc.as_ref().map(|p| p.frame(&self.commands, watch))
    }

    /// Read an individual cell at the current checkpoint, including compact
    /// arrays. Sampling the image does not advance a pending scan.
    pub fn plc_watch(&self, name: &str) -> Option<Value> {
        let group = self.plc.as_ref()?;
        let probe = group.bind_watch(name)?;
        Some(group.read_watch(&probe))
    }

    /// In attachment order, to match the editor's checked watch layouts.
    /// Each borrow ends before a scan can change the active program.
    pub fn watch_arenas(&self) -> Option<Vec<&[u8]>> {
        self.plc.as_ref()?.watch_arenas()
    }

    /// Apply compatible PLC source online (or warm-restarting non-RETAIN cells).
    /// Finishes any scans due at the current step before moving live state.
    pub fn apply_program(&mut self, source: &str, warm: bool) -> Result<bool, String> {
        self.try_apply_program(source, warm, None)
            .map(|moved| moved.is_some())
            .map_err(super::ScanError::into_string)
    }

    /// Whether an accepted edit moved existing variables, or None when it is
    /// declined. `editor` holds the ports an editor compiled for `source`, or
    /// null when it sent none.
    pub(crate) fn try_apply_program(
        &mut self,
        source: &str,
        warm: bool,
        editor: Option<&Value>,
    ) -> Result<Option<bool>, super::ScanError> {
        let Some(edit) = self.plc.as_ref().and_then(|plc| plc.prepare_edit(source)) else {
            return Ok(None);
        };
        self.try_scans()?;
        let plc = self.plc.as_mut().expect("attached PLC");
        let moved = plc
            .commit_edit(edit, warm, editor)
            .map_err(super::ScanError::Host)?;
        if moved == Some(true) {
            // Breakpoints hold arena offsets.
            self.monitors.rebind_plc(self.plc.as_ref());
        }
        Ok(moved)
    }
}
