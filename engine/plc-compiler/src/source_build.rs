//! Whole-unit compilation. Grammar, layout, scalar checks and Wasm emission
//! are shared with the individual passes used for editor queries.
mod array_ports;
mod ports;
use crate::standard_records;
use crate::{
    blocks,
    check::Checker,
    emit, incremental, layout, lexer, parser,
    rules::Scalar,
    source::{self, Ty, Var},
    source_body,
};
pub use array_ports::{BulkShape, array_index};
pub use connections::paths::{Port as ConfigPort, Shape as ConfigShape};
pub use ports::{ArrayPort, ArrayPorts, SharedArrayRoots, array_element};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub(crate) const ARENA_BYTES: u32 = 64 * 1024 * 1024;

#[derive(Clone, Copy, Default)]
struct Span {
    from: u32,
    to: u32,
    line: u32,
    column: u32,
}

impl Span {
    fn at(tokens: &[u32], index: usize) -> Option<Self> {
        let &[_, from, to, line, column] = tokens.as_chunks::<{ lexer::STRIDE }>().0.get(index)?;
        Some(Self {
            from,
            to,
            line,
            column,
        })
    }

    fn text(self, source: &[u16]) -> Option<String> {
        let text = source.get(self.from as usize..self.to as usize)?;
        String::from_utf16(text).ok()
    }
}

pub(crate) fn word(source: &[u16], tokens: &[u32], index: usize) -> Option<String> {
    let mut name = Span::at(tokens, index)?.text(source)?;
    name.make_ascii_uppercase();
    Some(name)
}

/// Offsets are relative to the enclosing record. A block index refers to
/// the same entry in the layout list and the program's function table.
#[derive(Clone)]
pub struct Field {
    defaults: Option<Box<[(usize, f64)]>>,
    pub indirect: bool,
    pub capacity: u16,
    pub text: Option<Arc<[u16]>>,
    pub name: String,
    pub offset: u32,
    pub scalar: Option<Scalar>,
    pub block: Option<usize>,
    pub standard: Option<usize>,
    pub section: u8,
    /// Inherit from the containing instance unless the section overrides it.
    pub retain: Option<bool>,
    pub init: Option<f64>,
    pub wide: Option<u64>,
    pub location: Option<String>,
    pub hidden: bool,
    /// Flattened block inputs and local variables are addressable by
    /// name, but do not appear in a listing of published values.
    pub private_member: bool,
    pub constant: bool,
    pub is_enum: bool,
    pub compiled_name: bool,
    /// Flattened block member direction: 0 = none, 1 = in, 2 = out, 3 = local.
    pub compiled_block_mode: u8,
    pub bulk: Option<(u32, u32)>,
    span: Span,
}

impl Field {
    pub fn pos(&self) -> (u32, u32, u32) {
        (self.span.from, self.span.line, self.span.column)
    }
}

#[derive(Default)]
pub struct Record {
    pub name: String,
    pub fields: Vec<Field>,
    pub module: Arc<[u8]>,
    pub size: u32,
    pub align: u32,
    span: Span,
    depth: usize,
    instances: u32,
}

pub struct Endpoint {
    pub path: String,
    pub offset: u32,
}

pub struct Connection {
    pub(crate) range: Option<(Scalar, i128, i128, String)>,
    pub alias: bool,
    pub name: String,
    pub output: bool,
    pub pin: u32,
    pub size: usize,
    pub endpoint: Option<Endpoint>,
    pub literal: Option<f64>,
    pub boolean: bool,
    pub bytes: [u8; 8],
    span: Span,
}

impl Connection {
    pub fn origin(&self) -> u32 {
        self.span.from
    }
    pub(crate) fn position(&self) -> u32 {
        self.span.from
    }
    pub fn pos(&self) -> (u32, u32, u32) {
        (self.span.from, self.span.line, self.span.column)
    }
    pub fn range(&self) -> Option<(Scalar, i128, i128, &str)> {
        self.range
            .as_ref()
            .map(|(ty, lo, hi, name)| (*ty, *lo, *hi, name.as_str()))
    }
    pub fn wire_offset(&self) -> Option<u32> {
        if self.output {
            Some(self.pin)
        } else {
            self.endpoint.as_ref().map(|e| e.offset)
        }
    }
}

pub struct Task {
    pub resource: Option<usize>,
    pub trigger: Option<Endpoint>,
    pub name: String,
    pub interval_ms: f64,
    pub priority: u32,
    span: Span,
}

pub struct Instance {
    pub blocks: Vec<ScheduledBlock>,
    pub resource: Option<usize>,
    pub connections: Vec<Connection>,
    pub name: String,
    pub retain: bool,
    pub program: usize,
    pub entry: usize,
    pub task: Option<usize>,
    pub base: u32,
    spans: [Span; 3],
}

pub struct ScheduledBlock {
    pub name: String,
    pub task: usize,
    pub entry: usize,
    spans: [Span; 2],
}

/// Instances share code. Each has its own region in the controller arena.
pub struct Schedule {
    pub paths: Vec<connections::paths::Port>,
    pub resource: String,
    pub resource_names: Vec<String>,
    resources: Vec<(Span, Span)>,
    pub tasks: Vec<Task>,
    pub instances: Vec<Instance>,
    name: Span,
}

#[path = "source_connections.rs"]
mod connections;
pub(crate) use connections::diagnose;

impl Schedule {
    fn resolve(source: &[u16], tokens: &[u32], c: &source::Config) -> Option<Self> {
        let name = Span::at(tokens, c.name)?;
        let resources = c
            .resources
            .iter()
            .map(|&(resource, on)| Some((Span::at(tokens, resource)?, Span::at(tokens, on)?)))
            .collect::<Option<Vec<_>>>()?;
        let mut tasks = Vec::new();
        let mut instances = Vec::new();
        for t in &c.tasks {
            let span = Span::at(tokens, t.name)?;
            tasks.push(Task {
                resource: t.resource,
                trigger: None,
                name: span.text(source)?,
                interval_ms: t.interval_ms,
                priority: t.priority,
                span,
            });
        }
        for p in &c.instances {
            let spans = [
                Span::at(tokens, p.name)?,
                match p.task_ref {
                    Some(t) => Span::at(tokens, t)?,
                    None => Span::default(),
                },
                match p.ty {
                    Some(ty) => Span::at(tokens, ty)?,
                    None => Span::default(),
                },
            ];
            instances.push(Instance {
                blocks: p
                    .blocks
                    .iter()
                    .map(|&(pin, task_name, task)| {
                        let spans = [Span::at(tokens, pin)?, Span::at(tokens, task_name)?];
                        Some(ScheduledBlock {
                            name: spans[0].text(source)?,
                            task,
                            entry: 0,
                            spans,
                        })
                    })
                    .collect::<Option<_>>()?,
                resource: p.resource,
                connections: Vec::new(),
                name: spans[0].text(source)?,
                retain: p.retain,
                program: p.program,
                entry: p.program,
                task: p.task,
                base: 0,
                spans,
            });
        }
        let resource_names = resources
            .iter()
            .map(|&(span, _)| span.text(source))
            .collect::<Option<Vec<_>>>()?;
        Some(Self {
            paths: vec![],
            resource: resource_names.first().cloned().unwrap_or_default(),
            resource_names,
            resources,
            tasks,
            instances,
            name,
        })
    }
}

pub struct Image {
    pub schedule: Option<Schedule>,
    scratch_start: u32,
    expansion: Option<crate::lower_source::Expansion>,
    pub base: u32,
    pub initial: Vec<u8>,
    pub main: Record,
    pub others: Vec<Record>,
    pub blocks: Vec<Record>,
    pub globals: Record,
    pub reused: u32,
    pub moved: u32,
}

pub struct FaultDetail {
    pub offset: u32,
    pub is_dimension: bool,
    pub range_name: Option<String>,
    pub interval: Option<String>,
    pub byte_kind: Option<String>,
    pub byte_cap: Option<String>,
}

fn parse_signed_arg(s: &str) -> Option<String> {
    let mut trimmed = s.trim();
    if let Some(inner) = trimmed.strip_prefix('(') {
        trimmed = inner.trim().strip_suffix(')').unwrap_or(inner).trim();
    }
    let clean: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    if clean.is_empty() {
        return None;
    }
    let rest = clean.strip_prefix('-').unwrap_or(&clean);
    (!rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())).then_some(clean)
}

impl Image {
    pub fn scratch_start(&self) -> u32 {
        self.scratch_start
    }

    pub fn is_lowered(&self) -> bool {
        self.expansion.is_some()
    }

    pub fn has_mixed_ladder(&self) -> bool {
        self.expansion
            .as_ref()
            .is_some_and(|e| e.edges.contains(&0xFFFF))
    }

    pub fn expansion_edges(&self) -> Option<&[u16]> {
        self.expansion
            .as_ref()
            .filter(|e| !e.edges.is_empty())
            .map(|e| e.edges.as_slice())
    }

    pub fn has_motion(&self) -> bool {
        let is_motion_name = |name: &str| {
            name.len() >= 3 && name[..3].eq_ignore_ascii_case("MC_")
                || name.eq_ignore_ascii_case("AXIS_REF")
                || name.eq_ignore_ascii_case("AXIS_KERNEL")
        };
        if self.blocks.iter().any(|b| is_motion_name(&b.name)) {
            return true;
        }
        let has_axis = |r: &Record| {
            r.fields
                .iter()
                .any(|f| f.standard == Some(standard_records::AXIS))
        };
        if has_axis(&self.globals)
            || has_axis(&self.main)
            || self.blocks.iter().any(has_axis)
            || self.others.iter().any(has_axis)
        {
            return true;
        }
        self.expansion.as_ref().is_some_and(|e| {
            e.names.iter().any(|entry| {
                entry.split_once(":!").is_some_and(|(_, member)| {
                    member
                        .split(':')
                        .next()
                        .is_some_and(is_motion_name)
                })
            })
        })
    }

    pub fn original_offset(&self, offset: u32) -> u32 {
        self.expansion
            .as_ref()
            .map_or(offset, |e| e.original_offset(offset))
    }

    /// Detailed fault origin and helper metadata for standalone host error messages.
    pub fn fault_detail(&self, body: u32, delta: u32, kind: u32) -> Option<FaultDetail> {
        let record = if let Some(block) = self.blocks.get(body as usize) {
            block
        } else if body == 65535 {
            &self.main
        } else {
            self.others.get(65534u32.checked_sub(body)? as usize)?
        };
        let at = record.span.from.checked_add(delta)?;
        let Some(expanded) = &self.expansion else {
            return Some(FaultDetail {
                offset: at,
                is_dimension: false,
                range_name: None,
                interval: None,
                byte_kind: None,
                byte_cap: None,
            });
        };
        let start = at as usize;
        let text = expanded.text.get(start..)?;
        let site = String::from_utf16_lossy(&text[..text.len().min(200)]);
        let upper = site.to_ascii_uppercase();
        let range_kind = matches!(kind, 14 | 36 | 37 | 40 | 41 | 43 | 45);
        let mut checked = false;
        let mut offset = expanded.original_offset(at);
        if range_kind {
            for prefix in [
                "OIP_FN_RANGE_AT_",
                "OIP_FN_ARRAY_BOUND_AT_",
                "OIP_FN_UNBOUND_ARRAY_AT_",
                "OIP_FN_COPY_AT_",
            ] {
                if let Some(rest) = upper.strip_prefix(prefix) {
                    let digits: String = rest
                        .chars()
                        .take_while(|c| c.is_ascii_digit())
                        .collect();
                    let after = &rest[digits.len()..];
                    if !digits.is_empty()
                        && (after.is_empty()
                            || after.starts_with("__")
                            || !after.as_bytes()[0].is_ascii_alphanumeric()
                                && after.as_bytes()[0] != b'_')
                        && let Ok(orig) = digits.parse::<u32>()
                    {
                        offset = orig;
                        checked = true;
                    }
                    break;
                }
            }
        }
        let mut byte_kind = None;
        let mut byte_cap = None;
        if kind == 39 && upper.starts_with("OIP_FN_BYTE_") {
            let rest = &site["OIP_FN_BYTE_".len()..];
            for k in ["USTRING_", "WSTRING_", "STRING_"] {
                if rest.len() > k.len() && rest[..k.len()].eq_ignore_ascii_case(k) {
                    let cap: String = rest[k.len()..]
                        .chars()
                        .take_while(|c| c.is_ascii_digit())
                        .collect();
                    if !cap.is_empty() {
                        byte_kind = Some(rest[..k.len() - 1].to_owned());
                        byte_cap = Some(cap);
                    }
                    break;
                }
            }
        }
        let mut is_dimension = false;
        let mut range_name = None;
        let mut interval = None;
        if matches!(kind, 13 | 14 | 36 | 37 | 40 | 41) && upper.starts_with("OIP_FN_") {
            let mut matched = false;
            if upper.starts_with("OIP_FN_ARRAY_DIMENSION") {
                is_dimension = true;
                matched = true;
            } else if upper.starts_with("OIP_FN_ARRAY_BOUND") {
                matched = true;
            } else if upper.starts_with("OIP_FN_RANGE_") {
                let raw_name: String = site["OIP_FN_RANGE_".len()..]
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                if !raw_name.is_empty() {
                    let clean = if checked && raw_name.to_ascii_uppercase().starts_with("AT_") {
                        let tail = &raw_name[3..];
                        let d = tail.bytes().take_while(|b| b.is_ascii_digit()).count();
                        if d > 0 && tail[d..].starts_with("__") {
                            tail[d + 2..].to_owned()
                        } else {
                            raw_name
                        }
                    } else {
                        raw_name
                    };
                    range_name = Some(clean);
                    matched = true;
                }
            }
            if matched
                && let Some((_, after_open)) = site.split_once('(')
            {
                let mut depth = 1usize;
                let mut end = None;
                for (idx, ch) in after_open.char_indices() {
                    match ch {
                        '(' => depth += 1,
                        ')' => {
                            depth -= 1;
                            if depth == 0 {
                                end = Some(idx);
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(end) = end {
                    let parts: Vec<&str> = after_open[..end].split(',').collect();
                    if parts.len() >= 3
                        && let (Some(lo), Some(hi)) =
                            (parse_signed_arg(parts[1]), parse_signed_arg(parts[2]))
                    {
                        interval = Some(format!("{lo}..{hi}"));
                    }
                }
            }
        }
        Some(FaultDetail {
            offset,
            is_dimension,
            range_name,
            interval,
            byte_kind,
            byte_cap,
        })
    }

    /// Locate a runtime fault in the original UTF-16 document. A generated
    /// subscript check also identifies its array's declared bounds.
    pub fn fault_site(&self, body: u32, delta: u32) -> Option<(u32, Option<(i32, i32)>)> {
        let record = if let Some(block) = self.blocks.get(body as usize) {
            block
        } else if body == 65535 {
            &self.main
        } else {
            self.others.get(65534u32.checked_sub(body)? as usize)?
        };
        let at = record.span.from.checked_add(delta)?;
        let Some(expanded) = &self.expansion else {
            return Some((at, None));
        };
        let start = at as usize;
        let text = expanded.text.get(start..)?;
        let site = String::from_utf16_lossy(&text[..text.len().min(160)]);
        for prefix in [
            "OIP_FN_ARRAY_BOUND_AT_",
            "OIP_FN_UNBOUND_ARRAY_AT_",
            "OIP_FN_RANGE_AT_",
            "OIP_FN_COPY_AT_",
        ] {
            let Some(rest) = site.strip_prefix(prefix) else {
                continue;
            };
            let origin = rest
                .split(|c: char| !c.is_ascii_digit())
                .next()?
                .parse()
                .ok()?;
            let bounds = (prefix == "OIP_FN_ARRAY_BOUND_AT_")
                .then(|| {
                    let mut args = rest.split_once('(')?.1.split(',');
                    let lo = args.nth(1)?.replace(' ', "").parse().ok()?;
                    let hi = args
                        .next()?
                        .split_once(')')?
                        .0
                        .replace(' ', "")
                        .parse()
                        .ok()?;
                    Some((lo, hi))
                })
                .flatten();
            return Some((origin, bounds));
        }
        Some((expanded.original_offset(at), None))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Slot {
    pub capacity: u16,
    pub ty: Scalar,
    pub base: u8,
    pub offset: u32,
    /// Verified compact region size. Ordinary scalar slots use zero.
    pub bulk_bytes: u32,
}

#[derive(Default, PartialEq, Eq)]
struct Bindings {
    slot: u32,
    reset_copy_budget: bool,
    scope: HashMap<String, Slot>,
    required: HashMap<String, usize>,
    ports: HashMap<String, (Slot, u8)>,
    calls: HashMap<String, (u32, u32)>,
}

struct Cached {
    bindings: Bindings,
    start: u32,
    module: Arc<[u8]>,
    scratch: std::ops::Range<u32>,
}

mod revision;

#[derive(Default)]
pub(crate) struct Session {
    pub(crate) hold: Option<[u32; 3]>,
    // Editor queries and downloads may read different revisions.
    document: incremental::Document,
    grammar: parser::Cache,
    parsed_document: bool,
    index: blocks::Index,
    previous: HashMap<u32, Cached>,
    revision: Option<revision::Revision>,
    ranges: Vec<revision::Body>,
    globals: Bindings,
}

fn declarations(
    source: &[u16],
    tokens: &[u32],
    names: &HashMap<String, usize>,
    defaults: &mut source::Defaults<'_>,
    name: Option<usize>,
    vars: &[Var],
) -> Option<Record> {
    let span = match name {
        Some(i) => Span::at(tokens, i)?,
        None => Span::default(),
    };
    let mut used = HashSet::new();
    let mut fields = Vec::with_capacity(vars.len());
    for var in vars {
        let span = Span::at(tokens, var.name)?;
        let name = span.text(source)?;
        if !used.insert(name.to_ascii_uppercase()) {
            return None;
        }
        if matches!(var.section, source::EXTERNAL | source::PROGRAM_ALIAS) {
            continue;
        }
        let (scalar, block, standard) = match var.ty {
            Ty::Scalar(s) => (Some(s), None, None),
            Ty::Block(index)
                if matches!(var.section, source::LOCAL | source::GLOBAL | source::TAG) =>
            {
                let ty = word(source, tokens, index)?;
                if let Some(index) = names.get(&ty) {
                    (None, Some(*index), None)
                } else {
                    (None, None, Some(standard_records::kind(&ty)?))
                }
            }
            Ty::Block(_) => return None,
        };
        fields.push(Field {
            defaults: match var.members {
                Some(at) => Some(defaults.read(at, block?)?),
                None => None,
            },
            indirect: false,
            capacity: var.capacity,
            constant: false,
            text: var.text.clone(),
            name,
            scalar,
            block,
            standard,
            section: var.section,
            retain: var.retain,
            init: var.init,
            wide: var.wide,
            location: None,
            hidden: false,
            private_member: false,
            is_enum: false,
            compiled_name: false,
            compiled_block_mode: 0,
            offset: 0,
            bulk: None,
            span,
        });
    }
    Some(Record {
        name: span.text(source)?,
        span,
        fields,
        ..Record::default()
    })
}

impl Record {
    fn place(&mut self, blocks: &[Record], scalars: &[u32]) -> Option<()> {
        let mut shape = vec![2];
        self.instances = 1;
        for field in &self.fields {
            if let Some((size, align)) = field.bulk {
                shape.extend([size, align]);
            } else if field.indirect {
                shape.extend([4, 4]);
            } else if field.capacity != 0 {
                shape.extend(&layout::plan(&[1, field.scalar? as u32, field.capacity as u32])[..2]);
            } else if let Some(t) = field.scalar {
                let at = t as usize * 3;
                shape.extend(&scalars[at..at + 2]);
            } else if let Some(kind) = field.standard {
                shape.extend(&standard_records::shape(kind)?[..2]);
            } else {
                let block = &blocks[field.block?];
                self.depth = self.depth.max(block.depth + 1);
                self.instances = self.instances.checked_add(block.instances)?;
                shape.extend([block.size, block.align]);
            }
        }
        // Empty blocks can have a very large instance count in a small arena.
        if self.depth > 64 || self.instances > 1_000_000 {
            return None;
        }
        let offsets = layout::plan(&shape);
        let [size, align, fields @ ..] = offsets.as_slice() else {
            return None;
        };
        let specs: Vec<(u32, u32, u32)> = fields
            .iter()
            .zip(shape[1..].as_chunks::<2>().0)
            .map(|(&off, &[size, align])| (off, size, align))
            .collect();
        if !layout::verify_record(*size, *align, &specs) {
            return None;
        }
        self.size = *size;
        self.align = *align;
        for (field, &off) in self.fields.iter_mut().zip(fields) {
            field.offset = off;
        }
        Some(())
    }

    fn bindings(&self, blocks: &[Record], global: bool, budget: &mut usize) -> Option<Bindings> {
        let mut result = Bindings::default();
        for field in &self.fields {
            let name = field.name.to_ascii_uppercase();
            if let Some(ty) = field.scalar {
                result.scope.insert(
                    name,
                    Slot {
                        capacity: field.capacity,
                        bulk_bytes: field.bulk.map_or(0, |(size, _)| size),
                        ty,
                        base: if field.indirect {
                            emit::INDIRECT
                        } else {
                            u8::from(global)
                        },
                        offset: field.offset.checked_add(if global { GUARD } else { 0 })?,
                    },
                );
                continue;
            }
            if let Some(kind) = field.standard {
                let index = u32::MAX - kind as u32;
                let address = field.offset.checked_add(if global { GUARD } else { 0 })?;
                let offset = if global {
                    address | emit::GLOBAL_INSTANCE
                } else {
                    address
                };
                result.calls.insert(name.clone(), (offset, index));
                let offsets = standard_records::offsets(kind)?;
                for (&(pin, ty, direction), offset) in
                    standard_records::pins(kind)?.iter().zip(offsets)
                {
                    if direction == 0 {
                        continue;
                    }
                    let slot = Slot {
                        capacity: 0,
                        bulk_bytes: 0,
                        ty,
                        base: u8::from(global),
                        offset: address.checked_add(offset)?,
                    };
                    let key = format!("{name}.{pin}");
                    if direction == 2 {
                        result.scope.insert(key.clone(), slot);
                    }
                    result.ports.insert(key, (slot, direction));
                }
                continue;
            }
            let i = field.block?;
            let address = field.offset.checked_add(if global { GUARD } else { 0 })?;
            let base = if global {
                address | emit::GLOBAL_INSTANCE
            } else {
                address
            };
            result.calls.insert(name.clone(), (base, i as u32));
            // A declaration can instantiate a large definition many times.
            // Charge private fields for traversal and pins for both maps.
            *budget = budget.checked_sub(blocks[i].fields.len())?;
            for pin in &blocks[i].fields {
                if pin.section == source::INOUT {
                    if global {
                        return None;
                    }
                    *result.required.entry(name.clone()).or_default() += 1;
                } else if !matches!(pin.section, 1 | 2) {
                    continue;
                }
                let slot = Slot {
                    capacity: pin.capacity,
                    bulk_bytes: 0,
                    ty: pin.scalar?,
                    base: if pin.indirect {
                        emit::INDIRECT
                    } else {
                        u8::from(global)
                    },
                    offset: address.checked_add(pin.offset)?,
                };
                *budget = budget.checked_sub(96 + 2 * (name.len() + pin.name.len()))?;
                let key = format!("{name}.{}", pin.name.to_ascii_uppercase());
                if pin.section == 2 {
                    result.scope.insert(key.clone(), slot);
                }
                result.ports.insert(key, (slot, pin.section));
            }
        }
        Some(result)
    }

    fn initialize(&self, memory: &mut [u8], blocks: &[Record]) -> Option<()> {
        for f in &self.fields {
            let dest = memory.get_mut(f.offset as usize..)?;
            if let Some(i) = f.block {
                blocks[i].initialize(dest, blocks)?;
                if let Some(defaults) = &f.defaults {
                    for &(index, value) in defaults.iter() {
                        let member = blocks[i].fields.get(index)?;
                        Self::write_value(
                            dest.get_mut(member.offset as usize..)?,
                            member.scalar?,
                            value,
                        )?;
                    }
                }
            } else if let Some(text) = &f.text {
                let mut cells = dest.as_chunks_mut::<2>().0.iter_mut();
                cells
                    .next()?
                    .copy_from_slice(&(text.len() as u16).to_le_bytes());
                for &unit in text.iter() {
                    cells.next()?.copy_from_slice(&unit.to_le_bytes());
                }
            } else if let Some(bits) = f.wide {
                dest.get_mut(..8)?.copy_from_slice(&bits.to_le_bytes());
            } else if let Some(value) = f.init {
                Self::write_value(dest, f.scalar?, value)?;
            }
        }
        Some(())
    }
    fn write_value(dest: &mut [u8], ty: Scalar, value: f64) -> Option<()> {
        use Scalar::*;
        let bytes = match ty {
            Bool | Sint | Usint | Byte => {
                *dest.first_mut()? = value as i64 as u8;
                return Some(());
            }
            Int | Uint | Word => (value as i64 as u16).to_le_bytes().to_vec(),
            Dint | Udint | Dword => (value as i64 as u32).to_le_bytes().to_vec(),
            Real => (value as f32).to_le_bytes().to_vec(),
            Lreal | Time | Date | Tod | Dt => value.to_le_bytes().to_vec(),
            _ => return None,
        };
        dest.get_mut(..bytes.len())?.copy_from_slice(&bytes);
        Some(())
    }
}

// Lay out leaf records first. No declaration order restriction or recursion
// on an untrusted graph. A cycle leaves at least one unresolved record.
fn place_blocks(blocks: &mut [Record], scalars: &[u32]) -> Option<()> {
    let mut owners = vec![vec![]; blocks.len()];
    let mut pending = vec![0usize; blocks.len()];
    let mut ready = Vec::new();
    for (i, b) in blocks.iter().enumerate() {
        for index in b.fields.iter().filter_map(|f| f.block) {
            owners[index].push(i);
            pending[i] += 1;
        }
        if pending[i] == 0 {
            ready.push(i);
        }
    }
    let mut done = 0;
    while let Some(i) = ready.pop() {
        let mut record = std::mem::take(&mut blocks[i]);
        record.place(blocks, scalars)?;
        blocks[i] = record;
        done += 1;
        for &owner in &owners[i] {
            pending[owner] -= 1;
            if pending[owner] == 0 {
                ready.push(owner);
            }
        }
    }
    (done == blocks.len()).then_some(())
}

const GUARD: u32 = 8;
impl Session {
    pub(crate) fn compile(&mut self, checker: &mut Checker, source: &[u16]) -> Option<Image> {
        self.revision = None;
        self.ranges.clear();
        self.compile_unit(checker, source, false, false)
    }

    fn compile_unit(
        &mut self,
        checker: &mut Checker,
        source: &[u16],
        lowered: bool,
        prepared: bool,
    ) -> Option<Image> {
        if source.len() > incremental::MAX_DOCUMENT {
            return None;
        }
        let (tokens, reuse) = self.document.read_at(source, None);
        // A lowering pass can replace the lexed revision and restart or
        // decline before parsing it. Only reuse token ranges if the
        // cached syntax tree was built from that same previous revision.
        let reuse = reuse.map(|range| {
            if std::mem::take(&mut self.parsed_document) {
                range
            } else {
                (0, 0)
            }
        });
        // The editor reads pragma text from the trailer after EOF. These
        // annotations have no execution semantics or parser token indices.
        let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
        if rows.last()?[0] == lexer::PRAGMA {
            // Lowering passes may lex the source again. Preserve UTF-16
            // positions and line breaks through those passes.
            let mut plain = source.to_vec();
            for row in rows.iter().rev().take_while(|row| row[0] == lexer::PRAGMA) {
                for unit in plain.get_mut(row[1] as usize..row[2] as usize)? {
                    if !matches!(*unit, 10 | 13) {
                        *unit = 32;
                    }
                }
            }
            return self.compile_unit(checker, &plain, lowered, prepared);
        }
        if rows.last()?[0] != lexer::EOF {
            return None;
        }
        if !prepared && connections::paths::needed(source, tokens) {
            let meta = connections::paths::prepare(source, tokens)?;
            let mut image = self.compile_unit(checker, &meta.text, false, true)?;
            meta.bind(&mut image)?;
            if image.expansion.is_none() {
                image.expansion = Some(crate::lower_source::Expansion::plain(meta.text));
            }
            return Some(image);
        }
        if !lowered && let Some(expansion) = crate::lower_source::lower(source, tokens)? {
            let mut image = self.compile_unit(checker, &expansion.text, true, true)?;
            image.project_names(&expansion)?;
            image.expansion = Some(expansion);
            return Some(image);
        }
        let mut tree = Vec::new();
        parser::parse(
            source,
            tokens,
            &mut tree,
            reuse.map(|(p, s)| (&mut self.grammar, p, s)),
        );
        if reuse.is_some() {
            self.parsed_document = true;
        }
        let unit = source::parse(source, tokens, &tree)?;
        if unit.blocks.len() + unit.others.len() > 65535 {
            return None;
        }
        let mut schedule = match &unit.config {
            Some(c) => Some(Schedule::resolve(source, tokens, c)?),
            None => None,
        };
        let mut names = HashMap::new();
        for (i, b) in unit.blocks.iter().enumerate() {
            if names.insert(word(source, tokens, b.name?)?, i).is_some() {
                return None;
            }
        }
        let programs = || std::iter::once(&unit.main).chain(&unit.others);
        for pou in programs() {
            if let Some(at) = pou.name
                && names.contains_key(&word(source, tokens, at)?)
            {
                return None;
            }
        }
        let mut defaults = source::Defaults::new(source, tokens, &tree, &unit.blocks);
        let mut blocks = unit
            .blocks
            .iter()
            .map(|b| declarations(source, tokens, &names, &mut defaults, b.name, &b.vars))
            .collect::<Option<Vec<_>>>()?;
        let mut globals = declarations(source, tokens, &names, &mut defaults, None, &unit.globals)?;
        // Numeric function arguments and flattened aggregate members are
        // references. Every alias must see a write or force inside the call.
        if lowered {
            for block in &mut blocks {
                let function = block.name.to_ascii_uppercase().starts_with("OIP_FN_TYPE");
                for field in &mut block.fields {
                    field.indirect = field.section == source::INOUT
                        && field.capacity == 0
                        && (function || field.name.starts_with("OIP_DATA_"));
                }
            }
        }
        let mut records = programs()
            .map(|b| declarations(source, tokens, &names, &mut defaults, b.name, &b.vars))
            .collect::<Option<Vec<_>>>()?;
        if lowered {
            for field in blocks
                .iter_mut()
                .chain(std::iter::once(&mut globals))
                .chain(records.iter_mut())
                .flat_map(|r| &mut r.fields)
            {
                if field.name.starts_with(crate::function_source::SELECTED_PIN) {
                    if field.section != 0 || field.capacity != 0 || field.scalar.is_none() {
                        return None;
                    }
                    field.indirect = true;
                } else if let Some(rest) = field.name.strip_prefix("OIP_BULK_") {
                    let mut parts = rest.split('_');
                    let _id = parts.next()?;
                    let size = parts.next()?.parse::<u32>().ok()?;
                    let align = parts.next()?.parse::<u32>().ok()?;
                    field.bulk = Some((size, align));
                }
            }
        }
        let scalars = layout::plan(&[0, 80]);
        place_blocks(&mut blocks, &scalars)?;
        globals.place(&blocks, &scalars)?;
        for record in &mut records {
            record.place(&blocks, &scalars)?;
        }
        let mut budget = 32 * 1024 * 1024;
        let global_slots = globals.bindings(&blocks, true, &mut budget)?;
        for pou in unit.blocks.iter().chain(programs()) {
            for external in pou.vars.iter().filter(|v| v.section == source::EXTERNAL) {
                let name = word(source, tokens, external.name)?;
                match external.ty {
                    Ty::Scalar(ty) => {
                        let global = global_slots.scope.get(&name)?;
                        if global.ty != ty || global.capacity != external.capacity {
                            return None;
                        }
                    }
                    Ty::Block(index) => {
                        let ty = word(source, tokens, index)?;
                        let expected = if let Some(&i) = names.get(&ty) {
                            i as u32
                        } else {
                            u32::MAX - standard_records::kind(&ty)? as u32
                        };
                        let &(_, actual) = global_slots.calls.get(&name)?;
                        if actual != expected {
                            return None;
                        }
                    }
                }
            }
        }
        let mut end = GUARD.checked_add(globals.size)?;
        let mut instance_budget = 1_000_000u32;
        let mut allocate = |record: &Record| -> Option<u32> {
            instance_budget = instance_budget.checked_sub(record.instances)?;
            let region = layout::plan(&[5, end, record.size]);
            let &[base, next] = region.as_slice() else {
                return None;
            };
            end = next;
            Some(base)
        };
        let base = if let Some(config) = &mut schedule {
            for instance in &mut config.instances {
                instance.base = allocate(records.get(instance.program)?)?;
            }
            config.connect(source, tokens, unit.config.as_ref()?, &globals, &records)?;
            config.instances.first()?.base
        } else {
            allocate(&records[0])?
        };
        if end > ARENA_BYTES {
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                "controller storage exceeds the 64 MiB arena budget".into()
            });
            return None;
        }

        let mut index = Vec::new();
        self.index.append(source, tokens, &mut index);
        if index.pop()? as usize != blocks.len() {
            return None;
        }
        let mut next = HashMap::new();
        let mut reused = 0;
        let mut moved = 0;
        let shared = self.globals == global_slots;
        // Only programs can initiate global user block calls. A block could
        // otherwise reach itself through one of its global instances.
        let standard_calls = global_slots
            .calls
            .iter()
            .filter(|(_, (_, index))| *index >= blocks.len() as u32)
            .map(|(name, &call)| (name.clone(), call))
            .collect::<HashMap<_, _>>();
        let block_count = blocks.len() as u32;
        // Nested string expressions use short-lived buffers at the end
        // of the arena. Each module owns its buffers across nested calls.
        // The last declared record can end on a byte boundary. The private
        // region must still begin at the same alignment as other regions.
        let scratch_base = end.checked_next_multiple_of(layout::REGION_ALIGN)?;
        let scratch = std::cell::Cell::new(scratch_base);
        let mut generate = |starts: &[usize],
                            bindings: &Bindings,
                            origin: u32,
                            source: &[u16],
                            tokens: &[u32],
                            tree: &[u32]|
         -> Option<Arc<[u8]>> {
            bindings.generate(
                checker,
                starts,
                origin,
                (source, tokens, tree),
                (
                    &global_slots,
                    if bindings.slot < block_count {
                        &standard_calls
                    } else {
                        &global_slots.calls
                    },
                ),
                (self.hold, &scratch),
            )
        };
        for (i, &[first, last, id]) in index.as_chunks::<3>().0.iter().enumerate() {
            let b = &unit.blocks[i];
            if b.name? != first as usize + 1 {
                return None;
            }
            let start = blocks[i].span.from;
            if !lowered
                && !prepared
                && schedule.is_none()
                && source.len() >= incremental::MIN_DOCUMENT
            {
                self.ranges
                    .push(revision::Body::new(tokens, first, last, id, b)?);
            }
            let mut bindings = blocks[i].bindings(&blocks, false, &mut budget)?;
            bindings.slot = i as u32;
            let before = scratch.get();
            // A syntax hit alone is insufficient. Changing an earlier field
            // or reordering blocks can change an address or a table slot.
            let module = if let Some(hit) = self.previous.get(&id).filter(|c| {
                shared
                    && c.bindings == bindings
                    && (c.scratch.is_empty() || c.scratch.start == before)
            }) {
                if !hit.scratch.is_empty() {
                    scratch.set(hit.scratch.end);
                }
                reused += 1;
                moved += u32::from(hit.start != start);
                hit.module.clone()
            } else {
                generate(&b.body, &bindings, start, source, tokens, &tree)?
            };
            blocks[i].module = module.clone();
            next.insert(
                id,
                Cached {
                    bindings,
                    start,
                    module,
                    scratch: before..scratch.get(),
                },
            );
        }
        let first_extra = records.len();
        let mut extra = Vec::new();
        // A block can copy compact globals through VAR_EXTERNAL. Each program
        // entry, including scheduled calls, owns its nested blocks' budget.
        let global_arrays = globals.fields.iter().any(|f| f.bulk.is_some());
        for (idx, (record, pou)) in records.iter_mut().zip(programs()).enumerate() {
            let mut bindings = record.bindings(&blocks, false, &mut budget)?;
            bindings.slot = u32::from(u16::MAX) - idx as u32;
            bindings.reset_copy_budget =
                global_arrays || record.fields.iter().any(|f| f.bulk.is_some());
            let pins = pou
                .vars
                .iter()
                .filter(|v| v.section == source::PROGRAM_ALIAS)
                .map(|v| word(source, tokens, v.name))
                .collect::<Option<Vec<_>>>()?;
            if pins.is_empty() {
                record.module = generate(
                    &pou.body,
                    &bindings,
                    record.span.from,
                    source,
                    tokens,
                    &tree,
                )?;
            } else {
                let mut entries = HashMap::new();
                for inst in schedule
                    .as_mut()?
                    .instances
                    .iter_mut()
                    .filter(|p| p.program == idx)
                {
                    let mut key = vec![];
                    for name in &pins {
                        let wire = inst
                            .connections
                            .iter()
                            .find(|c| c.alias && c.name.eq_ignore_ascii_case(name))?;
                        let bound = *global_slots
                            .scope
                            .get(&wire.endpoint.as_ref()?.path.to_ascii_uppercase())?;
                        bindings.scope.insert(name.clone(), bound);
                        key.push(bound.offset);
                    }
                    // Reuse the same body for each distinct set of absolute addresses.
                    if let Some(&entry) = entries.get(&key) {
                        inst.entry = entry;
                        continue;
                    }
                    let module = generate(
                        &pou.body,
                        &bindings,
                        record.span.from,
                        source,
                        tokens,
                        &tree,
                    )?;
                    budget = budget.checked_sub(module.len())?;
                    if entries.is_empty() {
                        record.module = module;
                    } else {
                        inst.entry = first_extra + extra.len();
                        if inst.entry + blocks.len() > 65535 {
                            return None;
                        }
                        extra.push(Record {
                            module,
                            ..Record::default()
                        });
                    }
                    entries.insert(key, inst.entry);
                }
                if entries.is_empty() {
                    return None;
                }
            }
            // A scheduled call runs on its program's base, including its ordinary
            // inputs and retained block state. Share one entry for each call.
            let mut scheduled = HashMap::new();
            for inst in schedule
                .iter_mut()
                .flat_map(|s| &mut s.instances)
                .filter(|p| p.program == idx)
            {
                for block in &mut inst.blocks {
                    let key = block.name.to_ascii_uppercase();
                    let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
                    let start = rows.partition_point(|r| r[1] < record.span.from);
                    for tok in start..rows.len().saturating_sub(1) {
                        let w = word(source, tokens, tok);
                        if w.as_deref() == Some("END_PROGRAM") {
                            break;
                        }
                        if w.as_deref() == Some(key.as_str())
                            && word(source, tokens, tok + 1).as_deref() == Some("(")
                        {
                            crate::diagnostics::record_span(
                                block.spans[0].from,
                                block.spans[0].to,
                                block.spans[0].line,
                                block.spans[0].column,
                                true,
                                || format!("program already calls '{}'", block.name),
                            );
                            return None;
                        }
                    }
                    block.name = record.fields[connections::field(record, &key)?]
                        .name
                        .clone();
                    if let Some(&entry) = scheduled.get(&key) {
                        block.entry = entry;
                        continue;
                    }
                    let call = format!("{}();", block.name)
                        .encode_utf16()
                        .collect::<Vec<_>>();
                    let mut args = Vec::new();
                    lexer::lex(&call, &mut args);
                    let mut body = Vec::new();
                    parser::parse(&call, &args, &mut body, None);
                    let entry = first_extra + extra.len();
                    if entry + blocks.len() > 65535 {
                        return None;
                    }
                    let Some(module) = generate(&[0], &bindings, 0, &call, &args, &body) else {
                        crate::diagnostics::record_span(
                            block.spans[0].from,
                            block.spans[0].to,
                            block.spans[0].line,
                            block.spans[0].column,
                            true,
                            || format!("'{}' needs VAR_IN_OUT binding", block.name),
                        );
                        return None;
                    };
                    extra.push(Record {
                        module,
                        ..Record::default()
                    });
                    block.entry = entry;
                    scheduled.insert(key, entry);
                }
            }
        }
        records.extend(extra);
        let total = if scratch.get() == scratch_base {
            end
        } else {
            scratch.get()
        };
        let mut regions =
            Vec::with_capacity(2 + schedule.as_ref().map_or(1, |c| c.instances.len()));
        regions.push((GUARD, globals.size));
        if let Some(config) = &schedule {
            for instance in &config.instances {
                regions.push((instance.base, records[instance.program].size));
            }
        } else {
            regions.push((base, records[0].size));
        }
        if total > scratch_base {
            regions.push((scratch_base, total - scratch_base));
        }
        if !layout::verify_regions(GUARD, &regions, total) {
            return None;
        }
        let mut initial = vec![0; total as usize];
        globals.initialize(&mut initial[GUARD as usize..], &blocks)?;
        if let Some(config) = &schedule {
            for instance in &config.instances {
                records[instance.program]
                    .initialize(&mut initial[instance.base as usize..], &blocks)?;
            }
        } else {
            records[0].initialize(&mut initial[base as usize..], &blocks)?;
        }
        let main = records.remove(0);
        self.previous = next;
        self.globals = global_slots;
        Some(Image {
            schedule,
            scratch_start: end,
            expansion: None,
            base,
            initial,
            globals,
            main,
            others: records,
            blocks,
            reused,
            moved,
        })
    }
}

// The worker reads original names by UTF-16 span. Module bytes and numeric
// words are copied once into a transport buffer, independent of the session.
impl Bindings {
    fn generate(
        &self,
        checker: &mut Checker,
        starts: &[usize],
        origin: u32,
        (source, tokens, tree): (&[u16], &[u32], &[u32]),
        (globals, global_calls): (&Self, &HashMap<String, (u32, u32)>),
        (hold, scratch): (Option<[u32; 3]>, &std::cell::Cell<u32>),
    ) -> Option<Arc<[u8]>> {
        let packet = source_body::lower(
            checker,
            starts,
            source_body::Context {
                scratch,
                slot: self.slot,
                origin,
                source,
                tokens,
                tree,
                scope: &self.scope,
                globals: &globals.scope,
                global_calls,
                global_ports: &globals.ports,
                calls: &self.calls,
                required: &self.required,
                ports: &self.ports,
            },
        )?;
        let mut module = Vec::new();
        emit::emit_with_hold(&packet, &mut module, hold, self.reset_copy_budget);
        (!module.is_empty()).then(|| module.into())
    }
}

impl Image {
    fn project_names(&mut self, expansion: &crate::lower_source::Expansion) -> Option<()> {
        let mut located = HashMap::new();
        for name in &expansion.names {
            if let Some(entry) = name.strip_prefix('@') {
                let (at, address) = entry.split_once(':')?;
                located.insert(at.parse::<u32>().ok()?, address);
            }
        }
        if let Some(config) = &mut self.schedule {
            config.bind_ranges(expansion, &self.globals, &self.main, &self.others)?;
            // Connections and the watch table must resolve the same path
            // after lowering aggregate members and implicit I/O locations.
            let io: HashMap<_, _> = self
                .globals
                .fields
                .iter()
                .filter_map(|f| {
                    let addr = located.get(&f.span.from)?.strip_prefix('!')?;
                    Some((f.name.to_ascii_uppercase(), addr))
                })
                .collect();
            let project = |path: &mut String| -> Option<()> {
                let (owner, field) = path
                    .split_once('.')
                    .map_or(("", path.as_str()), |(owner, f)| (owner, f));
                if let Some(addr) = io.get(&field.to_ascii_uppercase()) {
                    *path = (*addr).into();
                } else if let Some(id) = field
                    .strip_prefix("OIP_DATA_")
                    .or_else(|| field.strip_prefix("OIP_ENUM_"))
                {
                    let name = expansion
                        .names
                        .get(id.parse::<usize>().ok()?)?
                        .split(':')
                        .next()?;
                    *path = if owner.is_empty() {
                        name.into()
                    } else {
                        format!("{owner}.{name}")
                    };
                }
                Some(())
            };
            for trigger in config.tasks.iter_mut().filter_map(|t| t.trigger.as_mut()) {
                project(&mut trigger.path)?;
            }
            for wire in config.instances.iter_mut().flat_map(|i| &mut i.connections) {
                project(&mut wire.name)?;
                if let Some(end) = &mut wire.endpoint {
                    project(&mut end.path)?;
                }
            }
        }
        for record in std::iter::once(&mut self.globals)
            .chain(&mut self.blocks)
            .chain(std::iter::once(&mut self.main))
            .chain(&mut self.others)
        {
            let owner = record.name.to_ascii_uppercase();
            for field in &mut record.fields {
                if field.indirect {
                    field.scalar = Some(Scalar::Udint);
                }
                if expansion.functions
                    && let Some(edge) = field.name.strip_prefix("OIP_FN_INPUT_")
                {
                    let (name, suffix) = edge.rsplit_once('_')?;
                    field.name = format!(
                        "{name}#{}",
                        match suffix {
                            "EDGE" => "edge",
                            "BEFORE" => "was",
                            _ => return None,
                        }
                    );
                }
                let name = &field.name;
                field.hidden = field.indirect
                    || (field.section == source::INOUT && name.starts_with("OIP_DATA_"))
                    || (field.section != source::GLOBAL
                        && expansion.generated(&owner, name, field.span.from))
                    || (expansion.functions
                        && (name.starts_with("OIP_FN_") || name.starts_with("OIP_RESULT_")))
                    || (!expansion.names.is_empty()
                        && (name.starts_with("OIP_PAD_") || name.starts_with("OIP_RESULT_")));
                if let Some(address) = located.get(&field.span.from) {
                    if let Some(direct) = address.strip_prefix('!') {
                        field.name = direct.into();
                        field.hidden = true;
                    }
                    field.location = Some(address.trim_start_matches('!').into());
                } else if !expansion.names.is_empty()
                    && let Some((is_enum, index)) = name
                        .strip_prefix("OIP_DATA_")
                        .map(|s| (false, s))
                        .or_else(|| name.strip_prefix("OIP_ENUM_").map(|s| (true, s)))
                {
                    let item = expansion.names.get(index.parse::<usize>().ok()?)?;
                    field.name = item.split(':').next()?.into();
                    field.is_enum = is_enum;
                    field.compiled_name = true;
                    field.compiled_block_mode = match item.split_once(":!") {
                        Some((_, member)) if member.ends_with(":in") => 1,
                        Some((_, member)) if member.ends_with(":out") => 2,
                        Some((_, member)) if member.ends_with(":local") => 3,
                        _ => 0,
                    };
                    field.private_member = matches!(field.compiled_block_mode, 1 | 3);
                    field.hidden |= field.name.starts_with("OIP_RESULT_");
                } else if field.bulk.is_some() {
                    field.compiled_name = true;
                }
                if expansion.constants
                    && let Some(original) = field.name.strip_prefix("OIP_CONST_")
                {
                    field.name = original.to_owned();
                    field.constant = true;
                }
            }
        }
        Some(())
    }

    pub(crate) fn encode(&self) -> Vec<u8> {
        fn string(bytes: &mut Vec<u8>, s: &str) {
            bytes.extend((s.encode_utf16().count() as u32).to_le_bytes());
            for u in s.encode_utf16() {
                bytes.extend(u.to_le_bytes());
            }
        }
        let mut bytes = b"STC5".to_vec();
        let ports = self.array_ports();
        let word = |bytes: &mut Vec<u8>, n: u32| bytes.extend(n.to_le_bytes());
        let span = |bytes: &mut Vec<u8>, s: Span| {
            for n in [s.from, s.to, s.line, s.column] {
                word(bytes, n);
            }
        };
        let scratch = (self.scratch_start as usize) < self.initial.len();
        let dispatch = self.task_module();
        for n in [
            self.blocks.len() as u32,
            self.base,
            self.initial.len() as u32,
            self.reused,
            self.moved,
            self.others.len() as u32,
            u32::from(self.expansion.is_some())
                | (u32::from(scratch) << 1)
                | (u32::from(dispatch.is_some()) << 2)
                | (u32::from(!ports.columns.is_empty()) << 3)
                | (u32::from(ports.compact) << 4),
        ] {
            word(&mut bytes, n);
        }
        if scratch {
            word(&mut bytes, self.scratch_start);
        }
        if let Some(expansion) = &self.expansion {
            expansion.encode(&mut bytes);
        }
        if !ports.columns.is_empty() {
            word(&mut bytes, ports.columns.len() as u32);
            for port in &ports.columns {
                string(&mut bytes, &port.name);
                string(&mut bytes, port.alias.as_deref().unwrap_or_default());
                string(&mut bytes, &port.suffix);
                word(&mut bytes, port.scalar as u32);
                word(&mut bytes, port.lo as u32);
                word(&mut bytes, port.hi as u32);
                word(&mut bytes, u32::from(port.direction));
            }
        }
        let slots = layout::plan(&[0, 80]);
        word(&mut bytes, (slots.len() / 3) as u32);
        for &[size, _, _] in slots.as_chunks::<3>().0 {
            word(&mut bytes, size);
        }
        for r in std::iter::once(&self.globals)
            .chain(&self.blocks)
            .chain(std::iter::once(&self.main))
            .chain(&self.others)
        {
            span(&mut bytes, r.span);
            for n in [r.size, r.align, r.fields.len() as u32] {
                word(&mut bytes, n);
            }
            for field in &r.fields {
                span(&mut bytes, field.span);
                word(&mut bytes, field.offset);
                let ty = if let Some(t) = field.scalar {
                    t as u32
                } else if let Some(kind) = field.standard {
                    128 + kind as u32
                } else {
                    256 + field.block.unwrap() as u32
                };
                word(&mut bytes, ty);
                // An in-out uses an input slot. A temporary has local storage
                // but keeps its section for lifetime and retention checks.
                let section = match field.section {
                    source::INOUT => 1,
                    source::TEMP => source::LOCAL,
                    section => section,
                };
                word(
                    &mut bytes,
                    u32::from(section)
                        | (u32::from(field.wide.is_some()) << 8)
                        | (u32::from(field.hidden) << 9)
                        | (u32::from(field.retain == Some(true)) << 10)
                        | (u32::from(field.retain == Some(false)) << 11)
                        | (u32::from(field.defaults.is_some()) << 12)
                        | (u32::from(field.section == source::TEMP) << 13),
                );
                let bits = field
                    .wide
                    .unwrap_or_else(|| field.init.unwrap_or(f64::NAN).to_bits());
                bytes.extend(bits.to_le_bytes());
                if let Some(defaults) = &field.defaults {
                    word(&mut bytes, defaults.len() as u32);
                    for &(slot, value) in defaults.iter() {
                        word(&mut bytes, slot as u32);
                        bytes.extend(value.to_le_bytes());
                    }
                }
                if field.capacity != 0 {
                    word(&mut bytes, field.capacity as u32);
                    word(
                        &mut bytes,
                        field.text.as_ref().map_or(u32::MAX, |s| s.len() as u32),
                    );
                    if let Some(text) = &field.text {
                        for unit in text.iter() {
                            bytes.extend(unit.to_le_bytes());
                        }
                    }
                }
            }
            word(&mut bytes, r.module.len() as u32);
            bytes.extend_from_slice(&r.module);
        }
        if let Some(config) = &self.schedule {
            span(&mut bytes, config.name);
            word(&mut bytes, config.resources.len() as u32);
            for &(id, on) in &config.resources {
                span(&mut bytes, id);
                span(&mut bytes, on);
            }
            word(&mut bytes, config.tasks.len() as u32);
            word(&mut bytes, config.instances.len() as u32);
            if let Some(module) = &dispatch {
                word(&mut bytes, module.len() as u32);
                bytes.extend_from_slice(module);
            }
            for t in &config.tasks {
                span(&mut bytes, t.span);
                bytes.extend(t.interval_ms.to_le_bytes());
                word(&mut bytes, t.priority);
                word(&mut bytes, t.resource.map_or(u32::MAX, |n| n as u32));
                string(&mut bytes, t.trigger.as_ref().map_or("", |s| &s.path));
                if dispatch.is_some() {
                    word(&mut bytes, t.trigger.as_ref().map_or(0, |s| s.offset));
                }
            }
            for instance in &config.instances {
                for s in instance.spans {
                    span(&mut bytes, s);
                }
                word(
                    &mut bytes,
                    instance.program as u32
                        | (u32::from(instance.retain) << 31)
                        | (u32::from(instance.entry != instance.program) << 30),
                );
                if instance.entry != instance.program {
                    word(&mut bytes, instance.entry as u32);
                }
                word(&mut bytes, instance.task.map_or(u32::MAX, |i| i as u32));
                word(&mut bytes, instance.base);
                word(&mut bytes, instance.resource.map_or(u32::MAX, |n| n as u32));
                if !instance.blocks.is_empty() {
                    word(&mut bytes, 0x8000_0000 | instance.blocks.len() as u32);
                }
                for block in &instance.blocks {
                    span(&mut bytes, block.spans[0]);
                    span(&mut bytes, block.spans[1]);
                    string(&mut bytes, &block.name);
                    word(&mut bytes, block.task as u32);
                    word(&mut bytes, block.entry as u32);
                }
                word(&mut bytes, instance.connections.len() as u32);
                for wire in &instance.connections {
                    span(&mut bytes, wire.span);
                    string(&mut bytes, &wire.name);
                    let check = wire
                        .range
                        .as_ref()
                        .zip(wire.endpoint.as_ref())
                        .filter(|_| !wire.alias);
                    word(
                        &mut bytes,
                        u32::from(wire.output)
                            | (u32::from(wire.alias) << 1)
                            | (u32::from(check.is_some()) << 2),
                    );
                    string(&mut bytes, wire.endpoint.as_ref().map_or("", |s| &s.path));
                    if let Some(((ty, lo, hi, name), endpoint)) = check {
                        word(
                            &mut bytes,
                            if wire.output {
                                wire.pin
                            } else {
                                endpoint.offset
                            },
                        );
                        word(&mut bytes, *ty as u32);
                        string(&mut bytes, name);
                        string(&mut bytes, &lo.to_string());
                        string(&mut bytes, &hi.to_string());
                    }
                    if let Some(value) = wire.literal {
                        word(&mut bytes, u32::from(wire.boolean));
                        bytes.extend(value.to_le_bytes());
                    }
                }
            }
            if !config.paths.is_empty() {
                word(&mut bytes, config.paths.len() as u32);
                for path in &config.paths {
                    path.encode(&mut bytes);
                }
            }
        }
        bytes
    }
}

#[cfg(test)]
mod tests {
    use crate::Compiler;

    #[test]
    fn rewriting_bit_access_does_not_reuse_an_unrelated_tree() {
        let mut compiler = Compiler::default();
        let padding = " ".repeat(crate::incremental::MIN_DOCUMENT);
        for body in [
            "VAR x,y:INT; END_VAR x:=2; y:=x;",
            "VAR x:DWORD; y:BOOL; END_VAR x:=DWORD#1; y:=x.0;",
            "VAR n:UDINT:=4294967295; v:WORD; b:BOOL; END_VAR v:=SHR(WORD#1,n); b:=v.1;",
        ] {
            let source = text(&format!("{padding}{body}"));
            let cold = Compiler::default().compile(&source).unwrap();
            let edited = compiler.compile(&source).unwrap();
            assert_eq!(edited.main.module, cold.main.module);
            assert_eq!(edited.main.size, cold.main.size);
        }
    }

    #[test]
    fn standard_block_shared_across_programs() {
        let src = "VAR_GLOBAL gap:TON; END_VAR
            FUNCTION_BLOCK Watch VAR_OUTPUT open:BOOL; END_VAR open := gap.Q; END_FUNCTION_BLOCK
            VAR_INPUT go:BOOL; END_VAR VAR_OUTPUT q,fromFb:BOOL; END_VAR VAR w:Watch; END_VAR
            gap(IN:=go,PT:=T#0.2s); w(); q:=gap.Q; fromFb:=w.open;";
        let mut compiler = Compiler::default();
        let image = compiler.compile(&text(src)).unwrap();
        assert_eq!(image.globals.fields[0].standard, Some(7));
        assert!(
            compiler
                .compile(&text(
                    &src.replace("VAR w:Watch;", "VAR w:Watch; gap:BOOL;")
                ))
                .is_none()
        );
        assert!(
            compiler
                .compile(&text(&src.replace("open:BOOL;", "open:BOOL; gap:INT;")))
                .is_none()
        );
    }

    #[test]
    fn configured_ladder_allows_typed_temporary_locals() {
        let source = "PROGRAM Line
            VAR_INPUT Start, Stop : BOOL; END_VAR
            VAR a, b, Edge : BOOL; END_VAR
            VAR_TEMP Scratch : DINT; END_VAR
            LADDER |Start| |P Edge| (a); |/Stop| (b); END_LADDER
            END_PROGRAM
            VAR_OUTPUT Motor : BOOL; END_VAR
            CONFIGURATION Config0 RESOURCE Res0 ON PLC
            TASK Scan(INTERVAL:=T#10ms,PRIORITY:=0);
            PROGRAM Runner WITH Scan : Line;
            END_RESOURCE END_CONFIGURATION";
        let mut compiler = Compiler::default();
        let image = compiler.compile(&text(source)).unwrap();
        let scratch = image
            .main
            .fields
            .iter()
            .find(|f| f.name == "Scratch")
            .unwrap();
        assert_eq!(scratch.section, crate::source::TEMP);
        assert_eq!(scratch.scalar, Some(crate::Scalar::Dint));
        for invalid in [
            "RETAIN Scratch : DINT",
            "Start : DINT",
            "Scratch : NotAType",
        ] {
            assert!(
                compiler
                    .compile(&text(&source.replace("Scratch : DINT", invalid)))
                    .is_none()
            );
        }
    }

    #[test]
    fn configured_top_level_body_shares_a_timer() {
        let mut compiler = Compiler::default();
        let src="PROGRAM Watch VAR_EXTERNAL count:INT; END_VAR VAR_OUTPUT seen:INT; END_VAR seen:=count; END_PROGRAM
            VAR count:INT; pulse:TON; END_VAR pulse(IN:=TRUE,PT:=T#1s); count:=count+1;
            CONFIGURATION Cell RESOURCE Res0 ON PLC
            TASK Fast(INTERVAL:=T#10ms,PRIORITY:=0); TASK Slow(INTERVAL:=T#20ms,PRIORITY:=1);
            PROGRAM Main WITH Fast; PROGRAM Watcher WITH Slow : Watch;
            END_RESOURCE END_CONFIGURATION";
        let image = compiler.compile(&text(src)).unwrap();
        assert_eq!(image.globals.fields[1].standard, Some(7));
        assert_eq!(image.others[0].name, "");
        let config = image.schedule.unwrap();
        assert_eq!(config.instances[0].program, 1);
        assert_eq!(config.instances[1].program, 0);
        assert!(
            compiler
                .compile(&text(&src.replace("PROGRAM Main WITH Fast;", "")))
                .is_none()
        );
    }

    #[test]
    fn inout_array_and_timer_array_in_same_block() {
        let src = "FUNCTION_BLOCK Debounce
            VAR_IN_OUT raw : ARRAY [1..2] OF BOOL; END_VAR
            VAR_OUTPUT held : BOOL; END_VAR
            VAR t : ARRAY [1..2] OF TON; i : INT; END_VAR
            held := FALSE;
            FOR i := 1 TO 2 DO
              t[i](IN := raw[i], PT := T#0.1s);
              held := held OR t[i].Q;
            END_FOR;
            END_FUNCTION_BLOCK
            VAR_INPUT a : BOOL; END_VAR
            VAR_OUTPUT steady : BOOL; END_VAR
            VAR db : Debounce; eyes : ARRAY [1..2] OF BOOL; END_VAR
            eyes[2] := a;
            db(raw := eyes, held => steady);";
        let image = Compiler::default().compile(&text(src)).unwrap();
        assert_eq!(
            image.blocks[0]
                .fields
                .iter()
                .filter(|f| f.section == crate::source::INOUT)
                .count(),
            2
        );
    }

    fn text(source: &str) -> Vec<u16> {
        source.encode_utf16().collect()
    }

    #[test]
    fn pragmas_preserve_the_declaration_and_positions() {
        let mut c = Compiler::default();
        let src = "VAR {a\n🌐} n : INT := 2; END_VAR { trailing }";
        let im = c.compile(&text(src)).unwrap();
        assert_eq!(im.initial[im.base as usize], 2);
        assert_eq!(im.main.fields[0].name, "n");
        assert!(c.compile(&text("VAR {unclosed n : INT; END_VAR")).is_none());
    }

    #[test]
    fn configured_programs_can_call_open_array_functions() {
        let source = include_str!("../../../examples/plc/parcel-check.st");
        let mut c = Compiler::default();
        let im = c.compile(&text(source)).unwrap();
        assert_eq!(im.schedule.unwrap().instances.len(), 2);
        assert!(
            c.compile(&text(
                &source.replace("CPU.Sorter.threshold", "CPU.CountHeavy.weights")
            ))
            .is_none()
        );
    }

    #[test]
    fn links_nested_instances_to_their_own_startup_bytes() {
        let mut compiler = Compiler::default();
        let src = "VAR_GLOBAL enable:BOOL:=TRUE; END_VAR
            FUNCTION_BLOCK Parent VAR child:Counter; END_VAR child(); END_FUNCTION_BLOCK
            FUNCTION_BLOCK Counter VAR_OUTPUT n:DINT:=27; END_VAR IF enable THEN n:=n+1; END_IF; END_FUNCTION_BLOCK
            VAR a,b:Parent; END_VAR a(); b();";
        let first = compiler.compile(&text(src)).unwrap();
        assert_eq!(first.initial[8], 1);
        assert_eq!(first.base, 16);
        assert_eq!(&first.initial[16..], &[27, 0, 0, 0, 27, 0, 0, 0]);
        assert!(first.main.module.starts_with(b"\0asm"));
        let moved = compiler
            .compile(&text(&format!("(* shifted *){src}")))
            .unwrap();
        assert_eq!((moved.reused, moved.moved), (2, 2));
        let edited = compiler.compile(&text(&src.replace("+1", "+20"))).unwrap();
        assert_eq!(edited.reused, 1);
        let moved_global = compiler
            .compile(&text(
                &src.replace("enable:BOOL", "padding:DINT; enable:BOOL")
                    .replace("+1", "+20"),
            ))
            .unwrap();
        assert_eq!(moved_global.reused, 0);
        assert_ne!(edited.blocks[1].module, moved_global.blocks[1].module);
    }

    #[test]
    fn invalid_units_never_publish_a_partial_program() {
        let mut c = Compiler::default();
        for src in [
            "VAR a,b:DINT; A:BOOL; END_VAR",
            "VAR c:Unknown; END_VAR",
            "FUNCTION_BLOCK Counter VAR c:Counter; END_VAR END_FUNCTION_BLOCK",
            "FUNCTION_BLOCK A END_FUNCTION_BLOCK FUNCTION_BLOCK a END_FUNCTION_BLOCK",
            "VAR first:BOOL; END_VAR first := TRUE; missing := 1;",
            "VAR x:INT; END_VAR x:=1; x:=x/TRUE;",
            "VAR x:SINT:=257; END_VAR x:=x+2;",
            "VAR x:BOOL; END_VAR x:=TRUE; (*",
        ] {
            assert!(c.build(&text(src)).is_empty(), "{src}");
        }
    }
}
