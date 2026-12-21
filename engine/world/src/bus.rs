//! A stable process image between part evaluation and the next PLC release.
//! Names enter when wiring changes. The scan sees only numeric offsets.
use crate::{Behavior, Tags, World};
use oip_signals::Subscriptions;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashMap;

/// Resolve located variables when a scene binds. A controller prefix is
/// part of the key, so two controllers may use the same address.
pub(crate) fn address(raw: &str) -> Option<String> {
    let (owner, local) = raw
        .split_once("::")
        .map_or((None, raw), |(owner, local)| (Some(owner), local.trim()));
    if !local.starts_with('%') {
        return None;
    }
    let address = oip_plc_compiler::canonical_address(local)?;
    Some(match owner {
        Some(owner) => format!("{owner}::{address}"),
        None => address,
    })
}

/// PLC paths, array indices and external controller symbols are opaque
/// here. These names also cross the JS snapshot boundary.
pub(crate) fn tag(value: &Value) -> Option<Value> {
    let name = value.as_str()?;
    if matches!(
        name,
        "constructor"
            | "__proto__"
            | "toString"
            | "valueOf"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "toLocaleString"
            | "propertyIsEnumerable"
            | "__defineGetter__"
            | "__defineSetter__"
            | "__lookupGetter__"
            | "__lookupSetter__"
    ) {
        return None;
    }
    Some(address(name).map_or_else(|| value.clone(), Value::from))
}

pub(crate) const OPEN: usize = usize::MAX;
#[derive(Clone, Copy)]
pub(crate) enum Physical {
    Open,
    Scalar(usize),
    Text(usize),
}

// The sampled text stays in its buffer when a reader goes silent. Only
// the publication bit changes, so the next reading can reuse its capacity.
#[derive(Clone, Default)]
struct TextInput {
    scalar: usize,
    numeric: bool,
    value: Value,
    live: bool,
    overlay: Option<Value>,
    network: bool,
}

impl TextInput {
    fn sample(&mut self, value: &Value) {
        if let (Value::String(to), Value::String(from)) = (&mut self.value, value) {
            to.clone_from(from);
        } else {
            self.value = value.clone();
        }
        self.live = true;
    }

    fn receive(&mut self, units: &[u16]) {
        if !self.value.is_string() {
            self.value = Value::String(String::new());
        }
        if let Value::String(to) = &mut self.value {
            to.clear();
            to.extend(
                char::decode_utf16(units.iter().copied())
                    .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)),
            );
        }
        self.live = true;
        self.network = true;
    }
}

/// The PLC can release a field to manual control without removing its
/// address. Keep that ownership bit separate from its current value.
#[derive(Clone, Copy)]
pub(crate) struct Input {
    pin: usize,
    driven: bool,
}

impl Default for Input {
    fn default() -> Self {
        Self {
            pin: OPEN,
            driven: false,
        }
    }
}

impl Input {
    pub fn bind(bus: &mut Bus, driven: &Tags, name: &str) -> Self {
        if name.is_empty() {
            return Self::default();
        }
        let pin = *bus.drives.entry(name.to_owned()).or_insert_with(|| {
            bus.outputs.push(Signal::default());
            bus.external.push(None);
            bus.outputs.len() - 1
        });
        Self {
            pin,
            driven: driven.contains_key(name),
        }
    }

    pub fn bound(self) -> bool {
        self.pin != OPEN
    }

    pub fn present(self, bus: &Bus) -> bool {
        self.bound() && (bus.external[self.pin].is_some() || bus.outputs[self.pin].kind != 0)
    }

    pub fn driven(self) -> bool {
        self.driven
    }

    pub fn value(self, bus: &Bus) -> f64 {
        self.or(bus, 0.)
    }

    pub fn or(self, bus: &Bus, fallback: f64) -> f64 {
        if self.pin == OPEN {
            fallback
        } else {
            bus.command(self.pin)
        }
    }

    pub fn enabled(self, bus: &Bus) -> bool {
        !self.driven || self.value(bus) != 0.
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Signal {
    pub kind: u8,
    pub value: f64,
}

impl Signal {
    pub fn flag(value: bool) -> Self {
        Self::number(f64::from(value), true)
    }

    pub fn number(value: f64, boolean: bool) -> Self {
        Self {
            kind: if boolean { 1 } else { 2 },
            value,
        }
    }

    pub(crate) fn read(value: &Value) -> Self {
        match value {
            Value::Bool(b) => Self::number(f64::from(*b), true),
            Value::Number(n) => Self::number(n.as_f64().unwrap_or_default(), false),
            _ => Self::default(),
        }
    }

    pub fn json(self) -> Value {
        if self.kind == 1 {
            Value::Bool(self.value != 0.)
        } else {
            Value::from(self.value)
        }
    }
}

#[derive(Clone, Default)]
struct Wake {
    run: bool,
    refresh: bool,
    // A second writer can overwrite a sleeping row's last sample.
    republish: bool,
}

#[derive(Clone, Default)]
pub(crate) struct Bus {
    // Trial readers keep frame row indices until a publication changes
    // membership or a new controller/solver binds the process image.
    pub tag_revision: u64,
    readers: Subscriptions,
    wake: Vec<Wake>,
    writers: Vec<usize>,
    transient: Vec<usize>,
    sensors: HashMap<String, usize>,
    controller_inputs: usize,
    text_names: HashMap<String, usize>,
    texts: Vec<TextInput>,
    drives: HashMap<String, usize>,
    pub samples: Vec<Signal>,
    pub outputs: Vec<Signal>,
    staged: oip_runtime::plc_io::Changes,
    external: Vec<Option<f64>>,
    links: Tags,
    routes: Vec<usize>,
    overrides: indexmap::IndexMap<usize, Signal>,
}

impl Bus {
    pub fn remove_tag(&mut self, tags: &mut crate::frame::Fields, name: &str) -> bool {
        if tags.swap_remove(name).is_none() {
            return false;
        }
        // A swap can invalidate an index even when another field restores the length.
        self.tag_revision = self.tag_revision.wrapping_add(1);
        true
    }

    pub fn sensor(&mut self, name: &str) -> usize {
        if name.is_empty() {
            return OPEN;
        }
        *self.sensors.entry(name.to_owned()).or_insert_with(|| {
            self.samples.push(Signal::default());
            self.writers.push(OPEN);
            self.samples.len() - 1
        })
    }

    pub fn logic_row(&mut self) -> usize {
        let row = self.wake.len();
        self.wake.push(Wake {
            run: true,
            ..Wake::default()
        });
        row
    }

    pub fn watch(&mut self, pin: usize, row: usize) {
        if pin != OPEN {
            self.readers.watch(pin, row);
        }
    }

    pub fn writer(&mut self, pin: usize, row: usize) {
        if self.writers[pin] != OPEN {
            self.shared(pin);
            self.wake[row].republish = true;
        }
        self.writers[pin] = row;
    }

    fn shared(&mut self, pin: usize) {
        if let Some(w) = self.wake.get_mut(self.writers[pin]) {
            w.republish = true;
        }
    }

    pub fn poll(&mut self, row: usize) -> (bool, bool) {
        let wake = &mut self.wake[row];
        let publish = std::mem::take(&mut wake.refresh) || wake.republish;
        (std::mem::take(&mut wake.run), publish)
    }

    fn notify(&mut self, pin: usize) {
        for row in self.readers.readers(pin) {
            self.wake[row].run = true;
        }
    }

    pub(super) fn finish(&mut self) {
        self.transient.extend(
            self.writers
                .iter()
                .enumerate()
                .filter_map(|(i, &writer)| (writer == OPEN).then_some(i)),
        );
    }

    /// A logic output is retained until the writer runs again. A physical
    /// sensor can stop writing when taken over by an external controller.
    pub fn begin_step(&mut self) {
        for text in &mut self.texts {
            text.live = false;
            text.network = false;
        }
        if self.wake.is_empty() {
            self.samples.fill(Signal::default());
        } else {
            for &slot in &self.transient {
                self.samples[slot] = Signal::default();
            }
        }
    }

    pub fn drive(&self, name: &str) -> usize {
        self.drives.get(name).copied().unwrap_or(OPEN)
    }

    pub fn text_input(&mut self, name: &str) -> usize {
        // A part can supply a number or a Boolean to a PLC text input.
        // Keep its retained sensor cell and convert only at the PLC boundary.
        let scalar = self.sensor(name);
        *self.text_names.entry(name.to_owned()).or_insert_with(|| {
            self.texts.push(TextInput {
                scalar,
                ..TextInput::default()
            });
            self.texts.len() - 1
        })
    }

    pub fn numeric_label(&mut self, name: &str) -> usize {
        let pin = self.text_input(name);
        self.texts[pin].numeric = true;
        pin
    }

    pub fn text(&self, pin: usize) -> Option<Cow<'_, Value>> {
        let row = &self.texts[pin];
        if row.network {
            return Some(Cow::Borrowed(&row.value));
        }
        if let Some(value) = &row.overlay {
            return Some(Cow::Borrowed(value));
        }
        if let Some(sample) = self.samples.get(row.scalar)
            && sample.kind != 0
        {
            return Some(Cow::Owned(sample.json()));
        }
        row.live.then_some(Cow::Borrowed(&row.value))
    }

    pub fn receive(&mut self, pin: usize, units: &[u16]) {
        self.texts[pin].receive(units);
    }

    pub(crate) fn sensor_names(&self) -> impl Iterator<Item = &str> {
        self.sensors.keys().map(String::as_str)
    }

    pub fn physical(&self, name: &str) -> Physical {
        if let Some(&i) = self.text_names.get(name) {
            Physical::Text(i)
        } else if let Some(&i) = self.sensors.get(name) {
            Physical::Scalar(i)
        } else {
            Physical::Open
        }
    }

    pub fn complete_controller_inputs(&mut self) {
        self.controller_inputs = self.samples.len();
    }

    pub fn input_is_text(&self, name: &str) -> Option<bool> {
        match self.physical(name) {
            Physical::Text(i) => Some(!self.texts[i].numeric),
            Physical::Scalar(i) if i < self.controller_inputs => Some(false),
            _ => None,
        }
    }

    pub fn publish(&mut self, pin: usize, sample: Signal) {
        if pin != OPEN {
            self.shared(pin);
            self.samples[pin] = sample;
        }
    }

    fn restore_sample(&mut self, pin: usize, value: &Value) {
        // A later sensor can mask the logic writer's own frame during rebind.
        // Refresh it once even if the sensor stops publishing on the next tick.
        if self.samples[pin].kind != 0
            && let Some(writer) = self.wake.get_mut(self.writers[pin])
        {
            writer.refresh = true;
        }
        self.samples[pin] = Signal::read(value);
    }

    /// Store strings directly. A numeric writer shares its slot with every
    /// other writer of this name, including while restoring a completed step.
    fn collect_text(&mut self, pin: Physical, value: &Value) -> Option<usize> {
        match pin {
            Physical::Open => None,
            Physical::Text(i) if value.is_string() => {
                self.texts[i].sample(value);
                // Withdraw an earlier numeric sample and mark this slot shared.
                // A later logic writer must republish even when asleep.
                self.publish(self.texts[i].scalar, Signal::default());
                None
            }
            Physical::Text(i) => Some(self.texts[i].scalar),
            // A rebind can leave a shared writer without any PLC reader.
            Physical::Scalar(i) if i >= self.controller_inputs && value.is_string() => {
                self.publish(i, Signal::default());
                None
            }
            Physical::Scalar(i) => Some(i),
        }
    }

    pub fn collect(&mut self, pin: Physical, name: &str, value: &Value) -> Result<(), String> {
        if let Some(i) = self.collect_text(pin, value) {
            let sample = Signal::read(value);
            if sample.kind == 0 {
                return Err(format!("Invalid PLC input {name}"));
            }
            self.publish(i, sample);
        }
        Ok(())
    }

    pub fn command(&self, index: usize) -> f64 {
        if index == OPEN {
            f64::NAN
        } else {
            self.external[index].unwrap_or(self.outputs[index].value)
        }
    }

    pub(super) fn bind(&mut self, commands: &Tags, driven: &Tags) {
        // Keep the first slots in command order so the public frame can be
        // refreshed with a linear pass, including after a mid-run attach.
        for (name, value) in commands {
            self.drives.insert(name.clone(), self.outputs.len());
            self.outputs.push(Signal::read(value));
        }
        for name in driven.keys() {
            if !self.drives.contains_key(name) {
                self.drives.insert(name.clone(), self.outputs.len());
                self.outputs.push(Signal::default());
            }
        }
        self.external.resize(self.outputs.len(), None);
    }

    pub fn has_links(&self) -> bool {
        !self.links.is_empty()
    }

    pub(super) fn link_tags(&self) -> &Tags {
        &self.links
    }

    fn overlay(&mut self, pin: usize, value: Option<f64>) {
        if pin == OPEN {
            return;
        }
        let before = self.command(pin);
        self.external[pin] = value;
        if before.to_bits() != self.command(pin).to_bits() {
            self.notify(pin);
        }
    }

    /// A controller sends its full process image. Rebind only when its
    /// column order changes. A removed column reveals the latest PLC value.
    pub fn links(&mut self, links: Tags) {
        let previous = std::mem::take(&mut self.links);
        if !previous.keys().eq(links.keys()) {
            for (index, name) in previous.keys().enumerate() {
                if !links.contains_key(name) {
                    self.overlay(self.routes[index], None);
                }
            }
            self.routes.clear();
            self.routes.extend(
                links
                    .keys()
                    .map(|name| self.drives.get(name).copied().unwrap_or(OPEN)),
            );
        }
        for (index, value) in links.values().enumerate() {
            self.overlay(self.routes[index], Some(Signal::read(value).value));
        }
        self.links = links;
    }

    /// A removed command can still have a reader or an external writer.
    /// Keep the slot and release only the PLC's value.
    pub fn release(&mut self, pins: std::ops::Range<usize>) {
        for pin in pins {
            let old = std::mem::take(&mut self.outputs[pin]);
            if self.external[pin].is_none() && old.value.to_bits() != 0 {
                self.notify(pin);
            }
        }
    }

    pub fn set_override(&mut self, name: &str, value: &Value) {
        match self.physical(name) {
            Physical::Scalar(i) => {
                self.overrides.insert(i, Signal::read(value));
            }
            Physical::Text(i) if self.texts[i].numeric => {
                self.overrides
                    .insert(self.texts[i].scalar, Signal::read(value));
            }
            Physical::Text(i) => self.texts[i].overlay = Some(value.clone()),
            Physical::Open => {}
        }
    }

    pub fn overrides(&mut self, inputs: &Tags) {
        self.overrides.clear();
        for text in &mut self.texts {
            text.overlay = None;
        }
        for (name, value) in inputs {
            self.set_override(name, value);
        }
    }

    fn swap_overrides(&mut self) {
        for (&pin, value) in &mut self.overrides {
            std::mem::swap(&mut self.samples[pin], value);
        }
    }

    /// Only the PLC samples held inputs. Restore the retained part image even
    /// on a fault so one held pin never makes a sleeping array republish.
    pub fn with_overrides<T>(&mut self, scan: impl FnOnce(&mut Self) -> T) -> T {
        if self.overrides.is_empty() {
            return scan(self);
        }
        self.swap_overrides();
        let result = scan(self);
        self.swap_overrides();
        result
    }

    #[cfg(test)]
    pub fn latch(&mut self, physical: &Tags) {
        for (name, value) in physical {
            self.collect(self.physical(name), name, value).unwrap();
        }
    }

    #[inline]
    pub fn stage(&mut self, pin: usize, sample: Signal) {
        self.outputs[pin] = sample;
        self.staged.include(pin);
    }

    pub fn stage_bank(&mut self, start: usize, values: &[f64], formats: &[u32]) {
        if values.is_empty() {
            return;
        }
        let end = start + values.len();
        self.staged.include(start);
        self.staged.include(end - 1);
        for ((dst, &value), &format) in self.outputs[start..end].iter_mut().zip(values).zip(formats)
        {
            *dst = Signal::number(value, format == 0);
        }
    }

    pub fn commit(&mut self, commands: &mut Tags) {
        // A high-index toggle can leave the rest of a wide bank unchanged.
        // Merge member writes before notifying any readers.
        let span = std::mem::take(&mut self.staged).range();
        if span.is_empty() {
            return;
        }
        for (i, value) in commands
            .values_mut()
            .enumerate()
            .take(span.end)
            .skip(span.start)
        {
            let sample = self.outputs[i];
            if sample.kind != 0 {
                let last = Signal::read(value);
                if sample.value.to_bits() != last.value.to_bits() {
                    if self.external[i].is_none() {
                        self.notify(i);
                    }
                } else if sample.kind == last.kind {
                    continue;
                }
                *value = sample.json();
            }
        }
    }

    pub fn reload(&mut self, commands: &Tags) {
        for (i, value) in commands.values().enumerate() {
            let next = Signal::read(value);
            if next.value.to_bits() != self.outputs[i].value.to_bits() && self.external[i].is_none()
            {
                self.notify(i);
            }
            self.outputs[i] = next;
        }
    }
}

impl World {
    pub(crate) fn bind_bus(&mut self) {
        let mut bus = Bus {
            tag_revision: self.bus.tag_revision.wrapping_add(1),
            ..Bus::default()
        };
        bus.bind(&self.commands, &self.driven);
        if let Some(plc) = &mut self.plc {
            let labels = self
                .parts
                .iter()
                .filter_map(|part| match &part.behavior {
                    Behavior::Device(device) => device.scanner_label(),
                    _ => None,
                })
                .collect();
            plc.bind_bus(&mut bus, &labels);
        }
        self.cargo.bind_feeds(&mut bus, &self.driven, &self.parts);
        for part in &mut self.parts {
            if let Behavior::Feed(slot) = &mut part.behavior {
                *slot = self.cargo.feed_row(&part.id).unwrap_or(OPEN);
            }
            if let Some(drive) = &mut part.drive {
                drive.bind_bus(&mut bus, &self.driven);
            }
            if matches!(part.behavior, Behavior::Controller)
                && let Some(rig) = &mut part.rig
            {
                rig.bind_bus(&mut bus, &self.driven);
            }
            if let Behavior::Device(device) = &mut part.behavior {
                device.bind_bus(&mut bus, &self.driven, &part.frame);
            }
            // A control can rebind after the parts phase and before
            // the pending scan. Keep that completed image available.
            for (name, value) in &part.frame.tags {
                if let Some(pin) = bus.collect_text(bus.physical(name), value) {
                    bus.restore_sample(pin, value);
                }
            }
        }
        if let Some(line) = &mut self.guided {
            line.bind_bus(&mut bus, &self.driven, &self.parts);
        }
        bus.finish();
        bus.overrides(&self.inputs);
        bus.links(std::mem::take(&mut self.bus.links));
        self.bus = bus;
    }
}
