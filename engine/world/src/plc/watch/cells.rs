//! The compiler supplies instance paths and arena offsets. Watch snapshots and
//! operator writes use the same cells, including the pins of nested blocks.
use super::super::text::Slot;
use super::{ArrayAccess, ArrayColumn, ScalarAccess};
use crate::Tags;
use oip_plc_compiler::{Image, Record, Scalar, array_index, standard_pins};
use oip_runtime::plc_io;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Copy)]
struct Cell {
    addr: u32,
    scalar: Scalar,
    capacity: u16,
    constant: bool,
    pin: bool,
    edge: bool,
    visible: bool,
    wiring: Wiring,
}

// JSON numbers have already crossed the editor's double precision boundary.
// Use decimal digits for larger words and check the declared width before writing.
fn operator_integer(scalar: Scalar, value: &Value) -> Result<u64, String> {
    let exact = "Expected an exact integer. Use decimal digits outside the safe integer range";
    let n = match value {
        Value::Bool(b) if matches!(scalar, Scalar::Lint | Scalar::Ulint | Scalar::Lword) => {
            i128::from(*b)
        }
        Value::String(s) => s.trim().parse::<i128>().map_err(|_| exact)?,
        Value::Number(number) => {
            let v = number.as_f64().ok_or(exact)?;
            if v.fract() != 0. || v.abs() > 9_007_199_254_740_991. {
                return Err(exact.into());
            }
            v as i128
        }
        _ => return Err(exact.into()),
    };
    // Calendar values count nanoseconds since 1970 UTC. A duration
    // alone can be negative, and a date must identify midnight.
    const DAY: i128 = 86_400_000_000_000;
    let bits = match scalar {
        Scalar::Ulint | Scalar::Lword => u64::try_from(n).ok(),
        Scalar::Lint | Scalar::Ltime => i64::try_from(n).ok().map(|x| x as u64),
        Scalar::Ltod if (0..DAY).contains(&n) => Some(n as u64),
        Scalar::Ldate if n % DAY == 0 && (0..=i128::from(i64::MAX)).contains(&n) => Some(n as u64),
        Scalar::Ldt if (0..=i128::from(i64::MAX)).contains(&n) => Some(n as u64),
        _ => None,
    };
    bits.ok_or_else(|| format!("Integer outside the range of {scalar:?}"))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::plc) enum Wiring {
    Fixed,
    Local,
    Input,
    Output,
}

impl Wiring {
    fn of(field: &oip_plc_compiler::Field, depth: usize, column: bool) -> Self {
        if depth != 0 || field.constant || field.location.is_some() {
            return Self::Fixed;
        }
        let column = column || super::super::array_element(field);
        if !column && field.name.contains(['.', '[']) {
            return Self::Fixed;
        }
        match field.section {
            0 | 3 | 4 => Self::Local,
            1 | 5 if column => Self::Input,
            2 | 6 if column => Self::Output,
            _ => Self::Fixed,
        }
    }
}

impl Cell {
    fn text(self) -> Slot {
        Slot {
            offset: self.addr,
            scalar: self.scalar,
            capacity: self.capacity,
        }
    }

    fn size(self) -> u32 {
        use Scalar::*;
        match self.scalar {
            Bool | Sint | Usint | Byte => 1,
            Int | Uint | Word => 2,
            Real | Dint | Udint | Dword => 4,
            String | Wstring | Ustring | Char | Wchar | Uchar => 0,
            _ => 8,
        }
    }

    fn bit_width(self) -> u32 {
        use Scalar::*;
        match self.scalar {
            Sint | Usint | Byte | Int | Uint | Word | Dint | Udint | Dword | Lint | Ulint
            | Lword => self.size() * 8,
            _ => 0,
        }
    }

    fn access(self) -> Option<ScalarAccess> {
        if self.constant || self.edge {
            return None;
        }
        Some(match (self.size(), self.bit_width()) {
            (0, _) => ScalarAccess::Text,
            (_, 0) if super::super::kind(self.scalar).is_none() => ScalarAccess::LongTime,
            (_, 64) if self.pin => ScalarAccess::WidePin,
            (_, bits) => ScalarAccess::Bits(if self.pin { 0 } else { bits }),
        })
    }

    fn read(self, arena: &[u8]) -> Value {
        if let Some(kind) = super::super::kind(self.scalar) {
            let mut v = [0.];
            if plc_io::outputs(arena, &[self.addr, kind, 0], &mut v).is_err() {
                return Value::Null;
            }
            return if kind == 0 {
                (v[0] != 0.).into()
            } else {
                v[0].into()
            };
        }
        let data = &arena[self.addr as usize..];
        if self.size() == 0 {
            return self.text().read(arena).into();
        }
        let bits = u64::from_le_bytes(data[..8].try_into().unwrap());
        let n = if matches!(self.scalar, Scalar::Ulint | Scalar::Lword) {
            bits as i128
        } else {
            bits as i64 as i128
        };
        if n.abs() > (1i128 << 53) - 1 {
            n.to_string().into()
        } else {
            Value::from(n as i64)
        }
    }

    fn bits(self, value: &Value, bit: Option<u32>, hold: bool) -> Result<(u32, u64), String> {
        if self.constant || (!hold && self.edge) {
            return Err("PLC cell is read-only".into());
        }
        let number = || match value {
            Value::Bool(b) => Ok(f64::from(u8::from(*b))),
            other => other.as_f64().ok_or("Expected a number or boolean"),
        };
        if let Some(bit) = bit {
            return Ok((64 + bit, u64::from(number()? != 0.)));
        }
        let Some(kind) = super::super::kind(self.scalar) else {
            if self.size() == 0 {
                return Err("A string cannot be held".into());
            }
            let bits = operator_integer(self.scalar, value)?;
            return Ok((if hold && self.pin { 17 } else { 8 }, bits));
        };
        let n = number()?;
        if hold && self.pin {
            return Ok((16, n.to_bits()));
        }
        let mut bytes = [0u8; 8];
        plc_io::inputs(&mut bytes, &[0, kind, 0], &[2], &[n])?;
        Ok((self.size(), u64::from_le_bytes(bytes)))
    }
}

/// Resolve the complete command before changing its first cell. Bit writes
/// still see earlier writes to the same word in the order supplied.
pub(super) enum Write<'a> {
    Text(Slot, &'a str),
    Bit(usize, u8, bool),
    Scalar(usize, usize, u64),
}

impl Write<'_> {
    pub(super) fn apply(self, arena: &mut [u8]) {
        match self {
            Self::Text(slot, value) => {
                slot.write(arena, value);
            }
            Self::Bit(at, mask, on) => {
                arena[at] = (arena[at] & !mask) | if on { mask } else { 0 };
            }
            Self::Scalar(at, size, bits) => {
                arena[at..at + size].copy_from_slice(&bits.to_le_bytes()[..size]);
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Probe(Cell, Option<u32>);

impl Probe {
    pub(super) fn text(&self) -> Option<Slot> {
        (self.0.size() == 0).then(|| self.0.text())
    }

    pub(super) fn read_into(&self, arena: &[u8], dst: &mut Value) {
        if let Some(text) = self.text() {
            text.publish(arena, dst);
        } else {
            *dst = self.read(arena);
        }
    }

    pub(super) fn read(&self, arena: &[u8]) -> Value {
        if let Some(bit) = self.1 {
            let byte = arena[(self.0.addr + bit / 8) as usize];
            Value::Bool(byte & (1 << (bit % 8)) != 0)
        } else {
            self.0.read(arena)
        }
    }
}

/// A controller module's variable, where the app's copy of it is.
pub(in crate::plc) struct ModuleCell {
    pub name: String,
    pub address: Option<String>,
    pub addr: u32,
    pub scalar: Scalar,
    pub capacity: u16,
    pub constant: bool,
    /// Wiring may give it a direction.
    pub local: bool,
}

impl ModuleCell {
    fn cell(&self, listed: bool) -> Cell {
        Cell {
            addr: self.addr,
            scalar: self.scalar,
            capacity: self.capacity,
            constant: self.constant,
            pin: false,
            edge: false,
            visible: listed,
            wiring: if self.local {
                Wiring::Local
            } else {
                Wiring::Fixed
            },
        }
    }
}

// A watch accepts IEC spelling. A part binds only the declared spelling.
// Point back to the listed name so rebinding needs no second scalar index.
#[derive(Clone, Copy)]
enum Entry {
    Listed(usize),
    Indirect(Cell),
}

#[derive(Clone)]
struct Column {
    name: String,
    cell: Cell,
    dimensions: Vec<(i32, i32, u32)>,
    port: bool,
}

#[derive(Clone, Default)]
pub(super) struct Cells {
    listed: Vec<(String, Cell)>,
    lookup: HashMap<String, Entry>,
    arrays: HashMap<String, Column>,
    ranges: HashMap<u32, (i128, i128, Box<str>)>,
    shared: super::super::SharedArrayRoots,
    pub(super) instance: Option<String>,
}

impl Cells {
    fn add(&mut self, name: String, cell: Cell) {
        self.lookup
            .insert(name.to_ascii_uppercase(), Entry::Listed(self.listed.len()));
        self.listed.push((name, cell));
    }

    fn entry(&self, entry: Entry) -> Cell {
        match entry {
            Entry::Listed(index) => self.listed[index].1,
            Entry::Indirect(cell) => cell,
        }
    }

    fn record(
        &mut self,
        image: &Image,
        ranges: &HashMap<String, (i128, i128, &str)>,
        record: &Record,
        base: u32,
        prefix: &str,
        depth: usize,
    ) -> Result<(), String> {
        for field in &record.fields {
            if field.bulk.is_some() {
                // Private arrays may be absent from the wired ports. Keep
                // one descriptor so assertions can bind any in-range index.
                let end = field.name.rfind("::").map_or(0, |at| at + 2);
                let scope = &field.name[..end];
                if let Some((root, leaves)) = image.compact_leaves(field) {
                    for col in leaves {
                        let mut name = format!("{prefix}{scope}{root}{}", col.suffix);
                        let port = col.is_port();
                        let cell = Cell {
                            addr: base
                                .checked_add(field.offset)
                                .and_then(|a| a.checked_add(col.offset))
                                .ok_or("Invalid compact PLC field offset")?,
                            scalar: col.scalar,
                            capacity: col.capacity,
                            constant: field.constant,
                            pin: false,
                            edge: false,
                            visible: false,
                            wiring: if port {
                                Wiring::of(field, depth, true)
                            } else {
                                Wiring::Fixed
                            },
                        };
                        if col.dimensions.is_empty() {
                            self.lookup
                                .insert(name.to_ascii_uppercase(), Entry::Indirect(cell));
                            continue;
                        }
                        // A simple scalar array is indexed directly by its root name.
                        if col.dimensions.len() == 1 && name.ends_with("[]") {
                            name.truncate(name.len() - 2);
                        }
                        self.arrays.insert(
                            name.to_ascii_uppercase(),
                            Column {
                                name,
                                cell,
                                dimensions: col.dimensions,
                                port,
                            },
                        );
                    }
                }
                continue;
            }
            // Ladder and chart state belongs in traces. The compiler
            // owns it, so neither writes nor forces may change it.
            let trace =
                field.hidden && (field.name.starts_with("LD_") || field.name.starts_with("SFC_"));
            if field.hidden && field.location.is_none() && !trace {
                continue;
            }
            let name = format!("{prefix}{}", field.name);
            let addr = base + field.offset;
            if let Some(scalar) = field.scalar {
                if !ranges.is_empty() {
                    let field = field.name.rsplit("::").next().unwrap();
                    let mut path = if record.name.is_empty() {
                        field.to_owned()
                    } else {
                        format!("{}.{field}", record.name)
                    };
                    path.make_ascii_uppercase();
                    if let Some(&(lo, hi, ty)) = ranges.get(&path) {
                        self.ranges.insert(addr, (lo, hi, ty.into()));
                    }
                }
                let cell = Cell {
                    addr,
                    scalar,
                    capacity: field.capacity,
                    constant: field.constant || trace,
                    pin: false,
                    edge: false,
                    wiring: if trace {
                        Wiring::Fixed
                    } else {
                        Wiring::of(field, depth, false)
                    },
                    // A block exposes only its direct scalar outputs in a full trace.
                    visible: (trace || !field.hidden)
                        && !field.private_member
                        && (depth == 0
                            || (depth == 1
                                && field.section == 2
                                && !field.name.contains(['.', '[']))),
                };
                if let Some(address) = &field.location {
                    self.lookup
                        .insert(address.to_ascii_uppercase(), Entry::Indirect(cell));
                }
                if trace || !field.hidden {
                    self.add(name, cell);
                }
            } else if let Some(block) = field.block {
                let block = image.blocks.get(block).ok_or("Unknown PLC block")?;
                self.record(image, ranges, block, addr, &format!("{name}."), depth + 1)?;
            } else if let Some(kind) = field.standard {
                for p in standard_pins(kind).ok_or("Unknown PLC standard block")? {
                    self.add(
                        format!("{name}.{}", p.name),
                        Cell {
                            addr: addr + p.offset,
                            scalar: p.scalar,
                            capacity: 0,
                            constant: field.constant || trace,
                            pin: p.input,
                            edge: p.edge,
                            wiring: Wiring::Fixed,
                            visible: depth == 0 && !p.input && !field.name.contains(['.', '[']),
                        },
                    );
                }
            }
        }
        Ok(())
    }

    pub(super) fn new(image: &Image, aliases: &Value) -> Result<Self, String> {
        let mut cells = Self {
            shared: super::super::SharedArrayRoots::new(image),
            ..Self::default()
        };
        let ranges = image.declared_ranges().ok_or("Invalid PLC subrange")?;
        cells.record(image, &ranges, &image.globals, 8, "", 0)?;
        if let Some(schedule) = &image.schedule {
            for instance in &schedule.instances {
                let record = if instance.program == 0 {
                    &image.main
                } else {
                    &image.others[instance.program - 1]
                };
                let prefix = if record.name.is_empty() {
                    String::new()
                } else {
                    format!("{}.", instance.name)
                };
                cells.record(image, &ranges, record, instance.base, &prefix, 0)?;
            }
        } else {
            cells.record(image, &ranges, &image.main, image.base, "", 0)?;
        }
        cells.alias(aliases);
        Ok(cells)
    }

    fn alias(&mut self, aliases: &Value) {
        if let Some(aliases) = aliases.as_object() {
            for (alias, target) in aliases {
                let key = alias.to_ascii_uppercase();
                if let Some(name) = target.as_str()
                    && self.cell(&key).is_none()
                    && let Some(c) = self.find(&name.to_ascii_uppercase())
                {
                    self.lookup.insert(key, Entry::Indirect(c));
                }
            }
        }
    }

    pub(super) fn of_module(
        rows: impl Iterator<Item = ModuleCell>,
        columns: impl Iterator<Item = (ModuleCell, Vec<(i32, i32, u32)>)>,
        aliases: &Value,
    ) -> Self {
        let mut cells = Self::default();
        for row in rows {
            let cell = row.cell(true);
            if let Some(address) = &row.address {
                cells
                    .lookup
                    .insert(address.to_ascii_uppercase(), Entry::Indirect(cell));
            }
            cells.add(row.name, cell);
        }
        for (row, dimensions) in columns {
            let mut key = row.name.to_ascii_uppercase();
            if dimensions.len() > 1 {
                key.push_str(&format!("[{}]", ",".repeat(dimensions.len() - 1)));
            }
            cells.arrays.insert(
                key,
                Column {
                    cell: row.cell(false),
                    name: row.name,
                    dimensions,
                    port: false,
                },
            );
        }
        cells.alias(aliases);
        cells
    }

    pub(super) fn listed_names(&self) -> impl Iterator<Item = &str> {
        self.listed.iter().map(|(name, _)| name.as_str())
    }

    /// Match the tag table's 512-element listing limit. Larger arrays
    /// still answer explicit names. Count elements in declaration order
    /// once, including each dimension of a flattened record.
    pub(super) fn trial_names(&self) -> impl Iterator<Item = &str> {
        const MAX: usize = 512;
        let mut sizes = HashMap::new();
        for (name, cell) in &self.listed {
            if !cell.visible {
                continue;
            }
            for (at, _) in name.match_indices('[') {
                let Some((index, _)) = name[at..].split_once(']') else {
                    continue;
                };
                let (last, count) = sizes.entry(&name[..at]).or_insert(("", 0usize));
                if index != *last {
                    *last = index;
                    *count += 1;
                }
            }
        }
        self.listed.iter().filter_map(move |(name, cell)| {
            (cell.visible
                && name.match_indices('[').all(|(at, _)| {
                    sizes
                        .get(&name[..at])
                        .is_none_or(|(_, count)| *count <= MAX)
                }))
            .then_some(name.as_str())
        })
    }

    pub(super) fn values(&self, arena: &[u8]) -> Tags {
        self.listed
            .iter()
            .map(|(name, cell)| (name.clone(), cell.read(arena)))
            .collect()
    }

    fn scalar_access(&self) -> impl Iterator<Item = (&str, ScalarAccess)> {
        self.lookup
            .iter()
            .filter_map(|(name, &entry)| Some((name.as_str(), self.entry(entry).access()?)))
    }

    // Bound ports stay individually addressable in the watch. The operator
    // needs one range, even if the part wires every element of that range.
    fn covered_by_column(&self, name: &str, access: ScalarAccess) -> bool {
        if self.arrays.is_empty() || !name.contains('[') {
            return false;
        }
        let column = self.column(name, false).or_else(|| {
            let mut full = format!("{}{name}", self.instance.as_deref()?);
            full.make_ascii_uppercase();
            self.column(&full, false)
        });
        // An expanded global or an explicit alias may mask the instance cell.
        column.is_some_and(|cell| {
            cell.access() == Some(access) && cell.addr == self.entry(self.lookup[name]).addr
        })
    }

    pub(super) fn writable_scalars(&self) -> impl Iterator<Item = (&str, ScalarAccess)> {
        // Resolve nested bare aliases here. A global, even a constant, wins
        // over an instance variable of the same name.
        let scalars = self
            .scalar_access()
            .filter(|&(name, access)| !self.covered_by_column(name, access));
        scalars.flat_map(|(name, access)| {
            let bare = self.instance.as_deref().and_then(|prefix| {
                let (head, bare) = name.split_at_checked(prefix.len())?;
                (head.eq_ignore_ascii_case(prefix) && self.cell(bare).is_none())
                    .then_some((bare, access))
            });
            std::iter::once((name, access)).chain(bare)
        })
    }

    pub(super) fn writable(&self) -> Vec<String> {
        let mut names: Vec<_> = self
            .scalar_access()
            .filter(|(_, access)| matches!(access, ScalarAccess::Bits(bits) if *bits < 64))
            .map(|(key, _)| key.to_owned())
            .collect();
        names.sort_unstable();
        names
    }

    pub(super) fn writable_values(&self) -> Vec<String> {
        let mut names: Vec<_> = self
            .scalar_access()
            .map(|(key, _)| key.to_owned())
            .collect();
        names.sort_unstable();
        names
    }

    pub(super) fn writable_arrays(&self) -> impl Iterator<Item = ArrayColumn<'_>> {
        self.arrays.iter().filter_map(|(name, column)| {
            let access = column.cell.access()?;
            let (&(lo, hi, _), rest) = column.dimensions.split_first()?;
            let access = if rest.is_empty() {
                ArrayAccess::Scalar(access)
            } else {
                ArrayAccess::Nested {
                    access,
                    bounds: rest.iter().map(|&(lo, hi, _)| (lo, hi)).collect(),
                }
            };
            Some((name.as_str(), lo, hi, access))
        })
    }

    fn cell(&self, key: &str) -> Option<Cell> {
        self.lookup
            .get(key)
            .map(|&entry| self.entry(entry))
            .or_else(|| self.column(key, false))
    }

    fn column(&self, key: &str, binding: bool) -> Option<Cell> {
        let (base, path) = key.split_once('[')?;
        if let Some(index) = path.strip_suffix(']')
            && !index.contains([',', '['])
        {
            return self.indexed(base, binding, &[array_index(index)?]);
        }
        // Preserve bracket groups so that A[x,y] and A[x][y] stay distinct.
        let mut name = base.to_owned();
        let mut indices = Vec::new();
        for group in path.split('[') {
            let (subscripts, tail) = group.split_once(']')?;
            name.push('[');
            for (i, part) in subscripts.split(',').enumerate() {
                if i > 0 {
                    name.push(',');
                }
                indices.push(array_index(part)?);
            }
            name.push(']');
            name.push_str(tail);
        }
        self.indexed(&name, binding, &indices)
    }

    fn indexed(&self, name: &str, binding: bool, indices: &[i32]) -> Option<Cell> {
        let column = if binding {
            let column = self.arrays.get(&name.to_ascii_uppercase())?;
            if !column.port || column.name != name {
                return None;
            }
            column
        } else {
            self.arrays.get(name)?
        };
        if indices.len() != column.dimensions.len() {
            return None;
        }
        let mut cell = column.cell;
        for (&index, &(lo, hi, stride)) in indices.iter().zip(&column.dimensions) {
            if !(lo..=hi).contains(&index) {
                return None;
            }
            cell.addr = cell
                .addr
                .checked_add(index.abs_diff(lo).checked_mul(stride)?)?;
        }
        Some(cell)
    }

    fn declared(&self, name: &str) -> Option<Cell> {
        // The column owns the direction even if a previous binding added a
        // scalar watch entry. Unwired elements have no such entry.
        if let Some(cell) = self.column(name, true) {
            return Some(cell);
        }
        match *self.lookup.get(&name.to_ascii_uppercase())? {
            Entry::Listed(index) => {
                let (spelling, cell) = &self.listed[index];
                (spelling == name).then_some(*cell)
            }
            // A fixed address can be retained but wiring cannot add one.
            Entry::Indirect(cell) => (cell.wiring == Wiring::Fixed).then_some(cell),
        }
    }

    pub(super) fn port(&self, name: &str, alias: Option<&str>) -> Option<(Slot, Wiring)> {
        let cell = self.declared(name).or_else(|| {
            // Watch can resolve a bare element outside a global's bounds.
            // A scene must use the qualified instance name in that case.
            if self.shared.shadows(name)
                || matches!(
                    self.lookup.get(&name.to_ascii_uppercase()),
                    Some(Entry::Listed(_))
                )
            {
                return None;
            }
            if let Some(target) = alias {
                return self.declared(target);
            }
            self.declared(&format!("{}{name}", self.instance.as_ref()?))
        })?;
        super::super::io_kind(cell.scalar)?;
        Some((cell.text(), cell.wiring))
    }

    fn find(&self, key: &str) -> Option<Cell> {
        self.cell(key).or_else(|| {
            let mut name = format!("{}{key}", self.instance.as_ref()?);
            name.make_ascii_uppercase();
            self.cell(&name)
        })
    }

    fn resolve(&self, name: &str) -> Result<(Cell, Option<u32>), String> {
        let key = name.to_ascii_uppercase();
        if let Some(cell) = self.find(&key) {
            return Ok((cell, None));
        }
        if let Some((parent, bit)) = key.rsplit_once('.')
            && let Ok(bit) = bit.parse::<u32>()
            && let Some(cell) = self.find(parent)
            && !cell.pin
            && bit < cell.bit_width()
        {
            return Ok((cell, Some(bit)));
        }
        Err(format!("Unknown PLC variable {name}"))
    }

    pub(super) fn probe(&self, name: &str) -> Option<Probe> {
        self.resolve(name).ok().map(|(cell, bit)| Probe(cell, bit))
    }

    // Check the actual stored integer after conversion to the cell width.
    // All instance, address and device aliases share that cell's bounds.
    fn checked_bits(
        &self,
        cell: Cell,
        value: &Value,
        bit: Option<u32>,
        hold: bool,
    ) -> Result<(u32, u64), String> {
        let (format, bits) = cell.bits(value, bit, hold)?;
        if bit.is_none()
            && let Some((lo, hi, ty)) = self.ranges.get(&cell.addr)
        {
            let n = match cell.scalar {
                Scalar::Sint => i128::from(bits as i8),
                Scalar::Int => i128::from(bits as i16),
                Scalar::Dint => i128::from(bits as i32),
                Scalar::Lint => i128::from(bits as i64),
                _ => i128::from(bits),
            };
            if !(*lo..=*hi).contains(&n) {
                return Err(format!("{n} is outside {ty} ({lo}..{hi})"));
            }
        }
        Ok((format, bits))
    }

    pub(super) fn prepare<'a>(&self, name: &str, value: &'a Value) -> Result<Write<'a>, String> {
        let (cell, bit) = self.resolve(name)?;
        if cell.size() == 0 {
            if cell.constant {
                return Err(format!("{name}: PLC cell is read-only"));
            }
            let text = value
                .as_str()
                .ok_or_else(|| format!("{name}: Expected text"))?;
            return Ok(Write::Text(cell.text(), text));
        }
        let (size, bits) = self
            .checked_bits(cell, value, bit, false)
            .map_err(|e| format!("{name}: {e}"))?;
        Ok(match bit {
            Some(bit) => Write::Bit((cell.addr + bit / 8) as usize, 1 << (bit % 8), bits != 0),
            None => Write::Scalar(cell.addr as usize, size as usize, bits),
        })
    }

    pub(super) fn holds(&self, forces: &Tags) -> Result<Vec<u32>, String> {
        let mut rows = Vec::with_capacity(forces.len() * 4);
        for (name, v) in forces {
            let (cell, bit) = self.resolve(name)?;
            let (format, bits) = self
                .checked_bits(cell, v, bit, true)
                .map_err(|e| format!("{name}: {e}"))?;
            rows.extend([cell.addr, format, bits as u32, (bits >> 32) as u32]);
        }
        Ok(rows)
    }
}
