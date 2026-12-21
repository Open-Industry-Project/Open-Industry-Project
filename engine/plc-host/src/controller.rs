//! Standalone PLC controller host over an in-memory `oip_plc_compiler::Image`.
//! Owns watch plans, port resolution, VAR_ACCESS/VAR_CONFIG paths, forces,
//! task timelines, warm/cold restarts, online staging and exact fault decoding.
use crate::text::TextSlot;
use crate::web::direct;
use oip_plc_compiler::{
    BulkShape, Compiler, ConfigPort, ConfigShape, Field, Image, Record, Scalar, array_index,
    canonical_address,
    query::json::{JsonOut, JsonVal, parse_json},
    standard_records,
    surface::scalar_name,
};
use oip_runtime::plc::TaskTimeline;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const WATCH_ARRAY_MAX: usize = 512;
const GUARD_BYTES: u32 = 8;
const MAX_SAFE_INT: i128 = 9_007_199_254_740_991;
const NS_PER_DAY: i128 = 86_400_000_000_000;

pub fn watch_kind(s: Scalar) -> u8 {
    use Scalar::*;
    match s {
        Bool => 0,
        Sint => 1,
        Usint | Byte => 2,
        Int => 3,
        Uint | Word => 4,
        Dint => 5,
        Udint | Dword => 6,
        Real => 7,
        Lreal | Time | Date | Tod | Dt => 8,
        String | Wstring | Ustring | Char | Wchar | Uchar => 9,
        Lint | Ltime | Ldate | Ltod | Ldt => 10,
        Ulint | Lword => 11,
    }
}

fn scalar_size(s: Scalar, cap: u16) -> u32 {
    use Scalar::*;
    match s {
        Bool | Sint | Usint | Byte => 1,
        Int | Uint | Word => 2,
        Dint | Udint | Dword | Real => 4,
        String | Wstring | Ustring | Char | Wchar | Uchar => 2 + 2 * u32::from(cap),
        _ => 8,
    }
}

fn is_string(s: Scalar) -> bool {
    matches!(
        s,
        Scalar::String
            | Scalar::Wstring
            | Scalar::Ustring
            | Scalar::Char
            | Scalar::Wchar
            | Scalar::Uchar
    )
}

fn is_64(s: Scalar) -> bool {
    matches!(
        s,
        Scalar::Lint
            | Scalar::Ulint
            | Scalar::Lword
            | Scalar::Ltime
            | Scalar::Ldate
            | Scalar::Ltod
            | Scalar::Ldt
    )
}

fn is_long_time(s: Scalar) -> bool {
    matches!(s, Scalar::Ltime | Scalar::Ldate | Scalar::Ltod | Scalar::Ldt)
}

fn is_int(s: Scalar) -> bool {
    matches!(
        s,
        Scalar::Sint
            | Scalar::Int
            | Scalar::Dint
            | Scalar::Usint
            | Scalar::Uint
            | Scalar::Udint
            | Scalar::Byte
            | Scalar::Word
            | Scalar::Dword
            | Scalar::Lint
            | Scalar::Ulint
            | Scalar::Lword
    )
}

fn round_even(x: f64) -> f64 {
    let f = x.floor();
    let d = x - f;
    if d < 0.5 {
        f
    } else if d > 0.5 {
        f + 1.0
    } else if f % 2.0 == 0.0 {
        f
    } else {
        f + 1.0
    }
}

fn wrap_f64_to_bits(s: Scalar, x: f64) -> u64 {
    use Scalar::*;
    match s {
        Bool => u64::from(x != 0.0),
        Sint => (round_even(x) as i64 as i8 as u8) as u64,
        Usint | Byte => (round_even(x) as i64 as u8) as u64,
        Int => (round_even(x) as i64 as i16 as u16) as u64,
        Uint | Word => (round_even(x) as i64 as u16) as u64,
        Dint => (round_even(x) as i64 as i32 as u32) as u64,
        Udint | Dword => (round_even(x) as i64 as u32) as u64,
        Real => u64::from((x as f32).to_bits()),
        Lreal | Time | Date | Tod | Dt => x.to_bits(),
        _ => 0,
    }
}

fn parse_exact_integer(val: &JsonVal) -> Option<i128> {
    match val {
        JsonVal::Num(n) => {
            if n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE_INT as f64 {
                Some(*n as i128)
            } else {
                None
            }
        }
        JsonVal::Str(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            let digits = trimmed
                .strip_prefix('+')
                .or_else(|| trimmed.strip_prefix('-'))
                .unwrap_or(trimmed);
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            trimmed.parse::<i128>().ok()
        }
        JsonVal::Bool(_) => None,
        _ => None,
    }
}

fn check_long_time(s: Scalar, ns: i128) -> Option<i64> {
    match s {
        Scalar::Ltime => i64::try_from(ns).ok(),
        Scalar::Ltod => (0..NS_PER_DAY).contains(&ns).then_some(ns as i64),
        Scalar::Ldate => {
            (ns % NS_PER_DAY == 0 && (0..=i128::from(i64::MAX)).contains(&ns)).then_some(ns as i64)
        }
        Scalar::Ldt => (0..=i128::from(i64::MAX)).contains(&ns).then_some(ns as i64),
        _ => None,
    }
}

fn coerce_hold_value(
    scalar: Scalar,
    is_enum: bool,
    bit: Option<u32>,
    val: &JsonVal,
) -> Option<(bool, f64, u64)> {
    // Returns (is_wide_i64, as_f64_for_pin_or_num, raw_bits)
    if bit.is_some() {
        let b = match val {
            JsonVal::Bool(b) => *b,
            JsonVal::Num(n) => *n != 0.0,
            JsonVal::Str(s) => !s.is_empty(),
            _ => return None,
        };
        return Some((false, f64::from(u8::from(b)), u64::from(b)));
    }
    if is_string(scalar) {
        return None;
    }
    if scalar == Scalar::Bool {
        let b = match val {
            JsonVal::Bool(b) => *b,
            JsonVal::Num(n) => *n != 0.0,
            JsonVal::Str(s) => !s.is_empty(),
            _ => return None,
        };
        return Some((false, f64::from(u8::from(b)), u64::from(b)));
    }
    if is_long_time(scalar) {
        let n = parse_exact_integer(val)?;
        let ns = check_long_time(scalar, n)?;
        return Some((true, ns as f64, ns as u64));
    }
    if is_64(scalar) {
        let n = match val {
            JsonVal::Bool(b) => i128::from(*b),
            JsonVal::Num(n) => {
                if !n.is_finite() {
                    0
                } else {
                    round_even(*n) as i128
                }
            }
            JsonVal::Str(_) => {
                let exact = parse_exact_integer(val)?;
                match scalar {
                    Scalar::Lint => i64::try_from(exact).ok()?.into(),
                    Scalar::Ulint | Scalar::Lword => u64::try_from(exact).ok()?.into(),
                    _ => return None,
                }
            }
            _ => return None,
        };
        let bits = match scalar {
            Scalar::Ulint | Scalar::Lword => n as u64,
            _ => (n as i64) as u64,
        };
        return Some((true, bits as f64, bits));
    }
    if matches!(val, JsonVal::Str(_)) {
        return None;
    }
    let num = match val {
        JsonVal::Bool(b) => f64::from(u8::from(*b)),
        JsonVal::Num(n) => *n,
        _ => return None,
    };
    let eff = if is_enum { Scalar::Int } else { scalar };
    let coerced = match eff {
        Scalar::Sint => (round_even(num) as i64 as i8) as f64,
        Scalar::Usint | Scalar::Byte => (round_even(num) as i64 as u8) as f64,
        Scalar::Int => (round_even(num) as i64 as i16) as f64,
        Scalar::Uint | Scalar::Word => (round_even(num) as i64 as u16) as f64,
        Scalar::Dint => (round_even(num) as i64 as i32) as f64,
        Scalar::Udint | Scalar::Dword => (round_even(num) as i64 as u32) as f64,
        Scalar::Real => (num as f32) as f64,
        _ => num,
    };
    let bits = wrap_f64_to_bits(eff, coerced);
    Some((false, coerced, bits))
}

fn line_col(source: &[u16], offset: usize) -> (u32, u32) {
    let end = offset.min(source.len());
    let mut line = 1u32;
    let mut start = 0usize;
    for (i, &u) in source[..end].iter().enumerate() {
        if u == 10 {
            line += 1;
            start = i + 1;
        }
    }
    (line, (end - start + 1) as u32)
}

#[derive(Clone)]
struct RangeInfo {
    name: String,
    lo: i128,
    hi: i128,
    pos: (u32, u32, u32),
    exact_at: Option<String>,
}

#[derive(Clone)]
struct ResolvedCell {
    addr: u32,
    scalar: Scalar,
    capacity: u16,
    is_enum: bool,
    constant: bool,
    hidden: bool,
    inside: bool,
    pin: bool,
    edge: bool,
    bit: Option<u32>,
    location: Option<String>,
    range: Option<RangeInfo>,
    is_config: bool,
}

// Compiler-private storage omitted from watch tables and direct lookups.
// SFC state and anonymous direct addresses (%IX0.0) are hidden from bindable/varInfo
// but remain visible in watch tables.
fn is_private_slot(f: &Field) -> bool {
    f.hidden
        && (f.indirect
            || f.compiled_name
            || f.block.is_some()
            || f.name.starts_with("OIP_PAD_")
            || f.name.starts_with("OIP_FN_")
            || f.name.starts_with("OIP_RESULT_")
            || f.name.starts_with("OIP_DATA_"))
}

#[derive(Clone)]
enum WatchShape {
    Scalar {
        kind: u8,
        whole: bool,
        given: Option<&'static str>,
    },
    Struct {
        fields: Vec<(String, u32, WatchShape)>,
        read_only: bool,
    },
    Array {
        dims: Vec<(i32, i32, u32)>,
        elem: Box<WatchShape>,
    },
}

impl WatchShape {
    fn write_json(&self, out: &mut JsonOut) {
        match self {
            WatchShape::Scalar { kind, whole, given } => {
                out.raw("{\"kind\":");
                out.u32(u32::from(*kind));
                if *whole {
                    out.raw(",\"whole\":true");
                }
                if let Some(g) = given {
                    out.raw(",\"given\":");
                    out.str(g);
                }
                out.ch('}');
            }
            WatchShape::Struct { fields, read_only } => {
                out.raw("{\"fields\":[");
                for (i, (name, off, shape)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.ch(',');
                    }
                    out.raw("{\"name\":");
                    out.str(name);
                    out.raw(",\"off\":");
                    out.u32(*off);
                    out.raw(",\"shape\":");
                    shape.write_json(out);
                    out.ch('}');
                }
                out.ch(']');
                if *read_only {
                    out.raw(",\"readOnly\":true");
                }
                out.ch('}');
            }
            WatchShape::Array { dims, elem } => {
                out.raw("{\"dims\":[");
                for (i, &(lo, hi, stride)) in dims.iter().enumerate() {
                    if i > 0 {
                        out.ch(',');
                    }
                    out.raw("{\"lo\":");
                    out.i64(i64::from(lo));
                    out.raw(",\"hi\":");
                    out.i64(i64::from(hi));
                    out.raw(",\"stride\":");
                    out.u32(stride);
                    out.ch('}');
                }
                out.raw("],\"elem\":");
                elem.write_json(out);
                out.ch('}');
            }
        }
    }
}

#[derive(Clone)]
struct WatchRange {
    key: String,
    addr: u32,
    shape: WatchShape,
}

impl WatchRange {
    fn write_json(&self, out: &mut JsonOut) {
        out.raw("{\"key\":");
        out.str(&self.key);
        out.raw(",\"addr\":");
        out.u32(self.addr);
        out.raw(",\"shape\":");
        self.shape.write_json(out);
        out.ch('}');
    }
}

fn bulk_to_watch_shape(shape: &BulkShape) -> WatchShape {
    match shape {
        BulkShape::Scalar { scalar, .. } => WatchShape::Scalar {
            kind: watch_kind(*scalar),
            whole: false,
            given: None,
        },
        BulkShape::Record { fields, .. } => WatchShape::Struct {
            fields: fields
                .iter()
                .map(|(n, off, s)| (n.clone(), *off, bulk_to_watch_shape(s)))
                .collect(),
            read_only: false,
        },
        BulkShape::Array { dims, elem, .. } => WatchShape::Array {
            dims: dims.clone(),
            elem: Box::new(bulk_to_watch_shape(elem)),
        },
    }
}

fn standard_watch_shape(kind: usize) -> Option<WatchShape> {
    let pins = standard_records::pins(kind)?;
    let offsets = standard_records::offsets(kind)?;
    let edges = standard_records::edges(kind);
    let mut fields = Vec::new();
    for (&(name, scalar, dir), off) in pins.iter().zip(offsets) {
        if dir == 0 {
            continue;
        }
        let shape = if dir == 1 {
            WatchShape::Scalar {
                kind: watch_kind(scalar),
                whole: true,
                given: Some(if edges.contains(&name) {
                    "edge"
                } else {
                    "kept"
                }),
            }
        } else {
            WatchShape::Scalar {
                kind: watch_kind(scalar),
                whole: false,
                given: None,
            }
        };
        fields.push((name.to_owned(), off, shape));
    }
    (!fields.is_empty()).then_some(WatchShape::Struct {
        fields,
        read_only: true,
    })
}

struct FlatLeaf<'a> {
    idx: usize,
    field: &'a Field,
    suffix: &'a str,
}

fn group_leaves<'a>(
    leaves: &[FlatLeaf<'a>],
    is_dot: bool,
) -> Option<Vec<(&'a str, Vec<FlatLeaf<'a>>)>> {
    let mut order: Vec<(&'a str, Vec<FlatLeaf<'a>>)> = Vec::new();
    let mut map: HashMap<&'a str, usize> = HashMap::new();
    for leaf in leaves {
        let seg = if is_dot {
            let rest = leaf.suffix.strip_prefix('.')?;
            let end = rest.find(['.', '[']).unwrap_or(rest.len());
            if end == 0 {
                return None;
            }
            &leaf.suffix[..1 + end]
        } else {
            let close = leaf.suffix.find(']')?;
            if !leaf.suffix.starts_with('[') {
                return None;
            }
            &leaf.suffix[..=close]
        };
        let next = FlatLeaf {
            idx: leaf.idx,
            field: leaf.field,
            suffix: &leaf.suffix[seg.len()..],
        };
        if let Some(&pos) = map.get(seg) {
            order[pos].1.push(next);
        } else {
            map.insert(seg, order.len());
            order.push((seg, vec![next]));
        }
    }
    Some(order)
}

fn parse_bracket_nums(seg: &str) -> Option<Vec<i32>> {
    seg.strip_prefix('[')?
        .strip_suffix(']')?
        .split(',')
        .map(|s| s.parse::<i32>().ok())
        .collect()
}

fn field_watch_shape(image: &Image, field: &Field) -> Option<WatchShape> {
    if let Some((_, bulk)) = image.bulk_shape(field) {
        return Some(bulk_to_watch_shape(&bulk));
    }
    if let Some(s) = field.scalar {
        return Some(WatchShape::Scalar {
            kind: watch_kind(s),
            whole: false,
            given: None,
        });
    }
    if let Some(kind) = field.standard {
        return standard_watch_shape(kind);
    }
    if let Some(idx) = field.block {
        return user_fb_watch_shape(image, idx);
    }
    None
}

fn compiled_shape_fields(image: &Image, record: &Record) -> Vec<(String, u32, WatchShape)> {
    let mut order: Vec<(String, Vec<FlatLeaf<'_>>)> = Vec::new();
    let mut map: HashMap<String, usize> = HashMap::new();
    for (idx, field) in record.fields.iter().enumerate() {
        if is_private_slot(field) || field.constant || field.bulk.is_some() || !field.compiled_name
        {
            continue;
        }
        let Some(at) = field.name.find(['.', '[']) else {
            continue;
        };
        if at == 0 {
            continue;
        }
        let root = &field.name[..at];
        let leaf = FlatLeaf {
            idx,
            field,
            suffix: &field.name[at..],
        };
        if let Some(&pos) = map.get(root) {
            order[pos].1.push(leaf);
        } else {
            map.insert(root.to_owned(), order.len());
            order.push((root.to_owned(), vec![leaf]));
        }
    }
    fn describe(image: &Image, leaves: &[FlatLeaf<'_>]) -> Option<WatchShape> {
        let first = leaves.first()?;
        let addr = first.field.offset;
        if first.suffix.is_empty() {
            let mut shape = field_watch_shape(image, first.field)?;
            if let WatchShape::Scalar { given, .. } = &mut shape
                && (first.field.section == 1 || first.field.compiled_block_mode == 1)
            {
                *given = Some("kept");
            }
            return Some(shape);
        }
        if first.suffix.starts_with('.') {
            let mut fields = Vec::new();
            for (part, items) in group_leaves(leaves, true)? {
                if let Some(shape) = describe(image, &items) {
                    fields.push((part[1..].to_owned(), items[0].field.offset - addr, shape));
                }
            }
            return (!fields.is_empty()).then_some(WatchShape::Struct {
                fields,
                read_only: false,
            });
        }
        let elements = group_leaves(leaves, false)?;
        let lo = parse_bracket_nums(elements.first()?.0)?;
        let hi = parse_bracket_nums(elements.last()?.0)?;
        let elem = describe(image, &elements[0].1)?;
        let mut stride = if elements.len() == 1 {
            0
        } else {
            elements[1].1[0].field.offset - addr
        };
        let mut dims: Vec<(i32, i32, u32)> =
            lo.into_iter().zip(hi).map(|(l, h)| (l, h, 0)).collect();
        for d in dims.iter_mut().rev() {
            d.2 = stride;
            stride = stride.saturating_mul((i64::from(d.1) - i64::from(d.0) + 1) as u32);
        }
        Some(WatchShape::Array {
            dims,
            elem: Box::new(elem),
        })
    }
    let mut out = Vec::new();
    for (name, leaves) in order {
        if let Some(shape) = describe(image, &leaves) {
            out.push((name, leaves[0].field.offset, shape));
        }
    }
    out
}

fn user_fb_watch_shape(image: &Image, block_idx: usize) -> Option<WatchShape> {
    let record = image.blocks.get(block_idx)?;
    let mut fields = Vec::new();
    for f in &record.fields {
        if is_private_slot(f) || f.constant {
            continue;
        }
        if f.compiled_name && f.bulk.is_none() && f.name.contains(['.', '[']) {
            continue;
        }
        let name = if let Some((root, _)) = image.bulk_shape(f) {
            root.to_owned()
        } else {
            f.name.clone()
        };
        if let Some(mut shape) = field_watch_shape(image, f) {
            if let WatchShape::Scalar { given, .. } = &mut shape
                && f.section == 1
            {
                *given = Some("kept");
            }
            fields.push((name, f.offset, shape));
        }
    }
    fields.extend(compiled_shape_fields(image, record));
    (!fields.is_empty()).then_some(WatchShape::Struct {
        fields,
        read_only: true,
    })
}

struct CompiledProjection {
    ranges: Vec<WatchRange>,
    omitted: Vec<bool>,
    members: Vec<bool>,
    outputs: Vec<bool>,
}

fn project_record(image: &Image, record: &Record, base: u32, prefix: &str) -> CompiledProjection {
    let n = record.fields.len();
    let mut ranges = Vec::new();
    let mut omitted = vec![false; n];
    let mut members = vec![false; n];
    let mut outputs = vec![false; n];
    let mut order: Vec<(String, Vec<FlatLeaf<'_>>)> = Vec::new();
    let mut map: HashMap<String, usize> = HashMap::new();
    for (idx, field) in record.fields.iter().enumerate() {
        if is_private_slot(field) {
            continue;
        }
        if image.bulk_shape(field).is_some() {
            continue;
        }
        if !field.compiled_name {
            continue;
        }
        let Some(at) = field.name.find(['.', '[']) else {
            continue;
        };
        if at == 0 {
            continue;
        }
        let name = &field.name[..at];
        if field.compiled_block_mode != 0 {
            members[idx] = true;
            if field.compiled_block_mode == 2 {
                outputs[idx] = true;
            }
        }
        let leaf = FlatLeaf {
            idx,
            field,
            suffix: &field.name[at..],
        };
        if let Some(&pos) = map.get(name) {
            order[pos].1.push(leaf);
        } else {
            map.insert(name.to_owned(), order.len());
            order.push((name.to_owned(), vec![leaf]));
        }
    }
    fn describe(
        image: &Image,
        leaves: &[FlatLeaf<'_>],
        key: &str,
        packed: bool,
        base: u32,
        prefix: &str,
        members: &[bool],
        omitted: &mut [bool],
        ranges: &mut Vec<WatchRange>,
    ) -> Option<WatchShape> {
        let first = leaves.first()?;
        let addr = first.field.offset;
        if first.suffix.is_empty() {
            let mut shape = field_watch_shape(image, first.field)?;
            if let WatchShape::Scalar { given, .. } = &mut shape
                && first.field.compiled_block_mode == 1
            {
                *given = Some("kept");
            }
            return Some(shape);
        }
        if first.suffix.starts_with('.') {
            let mut fields = Vec::new();
            for (part, items) in group_leaves(leaves, true)? {
                let next_key = format!("{key}{part}");
                if let Some(shape) = describe(
                    image, &items, &next_key, packed, base, prefix, members, omitted, ranges,
                ) {
                    fields.push((part[1..].to_owned(), items[0].field.offset - addr, shape));
                }
            }
            return Some(WatchShape::Struct {
                fields,
                read_only: members[first.idx],
            });
        }
        let elements = group_leaves(leaves, false)?;
        if !packed && elements.len() <= WATCH_ARRAY_MAX {
            for (part, items) in elements {
                if !items[0].suffix.is_empty() {
                    let next_key = format!("{key}{part}");
                    describe(
                        image, &items, &next_key, false, base, prefix, members, omitted, ranges,
                    );
                }
            }
            return None;
        }
        let lo = parse_bracket_nums(elements.first()?.0)?;
        let hi = parse_bracket_nums(elements.last()?.0)?;
        let first_key = format!("{key}{}", elements[0].0);
        let elem = describe(
            image,
            &elements[0].1,
            &first_key,
            true,
            base,
            prefix,
            members,
            omitted,
            ranges,
        )?;
        let mut stride = if elements.len() == 1 {
            0
        } else {
            elements[1].1[0].field.offset - addr
        };
        let mut dims: Vec<(i32, i32, u32)> =
            lo.into_iter().zip(hi).map(|(l, h)| (l, h, 0)).collect();
        for d in dims.iter_mut().rev() {
            d.2 = stride;
            stride = stride.saturating_mul((i64::from(d.1) - i64::from(d.0) + 1) as u32);
        }
        let shape = WatchShape::Array {
            dims,
            elem: Box::new(elem),
        };
        if !packed {
            ranges.push(WatchRange {
                key: format!("{prefix}{key}"),
                addr: base + addr,
                shape: shape.clone(),
            });
            for leaf in leaves {
                omitted[leaf.idx] = true;
            }
        }
        Some(shape)
    }
    for (key, leaves) in order {
        let first = leaves[0].field;
        let instance = leaves.iter().all(|l| members[l.idx]);
        let has_block = leaves
            .iter()
            .any(|l| l.field.standard.is_some() || l.field.block.is_some());
        let pack = instance || (has_block && leaves[0].suffix.starts_with('.'));
        if let Some(shape) = describe(
            image,
            &leaves,
            &key,
            pack,
            base,
            prefix,
            &members,
            &mut omitted,
            &mut ranges,
        ) && pack
        {
            ranges.push(WatchRange {
                key: format!("{prefix}{key}"),
                addr: base + first.offset,
                shape,
            });
        }
    }
    CompiledProjection {
        ranges,
        omitted,
        members,
        outputs,
    }
}

fn walk_bulk_leaves(
    shape: &BulkShape,
    key: &str,
    addr: u32,
    max_array: usize,
    out: &mut Vec<(String, u32, u8, Scalar, bool)>,
    ranges: Option<&mut Vec<WatchRange>>,
) {
    match shape {
        BulkShape::Scalar { scalar, .. } => {
            out.push((key.to_owned(), addr, watch_kind(*scalar), *scalar, false));
        }
        BulkShape::Record { fields, .. } => {
            if let Some(ranges) = ranges {
                for (name, off, sub) in fields {
                    walk_bulk_leaves(
                        sub,
                        &format!("{key}.{name}"),
                        addr + *off,
                        max_array,
                        out,
                        Some(ranges),
                    );
                }
            } else {
                for (name, off, sub) in fields {
                    walk_bulk_leaves(sub, &format!("{key}.{name}"), addr + *off, max_array, out, None);
                }
            }
        }
        BulkShape::Array { dims, elem, .. } => {
            let count: usize = dims.iter().fold(1usize, |acc, &(lo, hi, _)| {
                acc.saturating_mul((i64::from(hi) - i64::from(lo) + 1) as usize)
            });
            if count > max_array {
                if let Some(ranges) = ranges {
                    ranges.push(WatchRange {
                        key: key.to_owned(),
                        addr,
                        shape: bulk_to_watch_shape(shape),
                    });
                }
                return;
            }
            let mut at: Vec<i32> = dims.iter().map(|d| d.0).collect();
            let mut ranges = ranges;
            loop {
                let mut cur = addr;
                let mut idx_str = String::new();
                for (k, &v) in at.iter().enumerate() {
                    if k > 0 {
                        idx_str.push(',');
                    }
                    use std::fmt::Write;
                    let _ = write!(idx_str, "{v}");
                    cur += v.abs_diff(dims[k].0) * dims[k].2;
                }
                let next_key = format!("{key}[{idx_str}]");
                if let Some(r) = ranges.as_deref_mut() {
                    walk_bulk_leaves(elem, &next_key, cur, max_array, out, Some(r));
                } else {
                    walk_bulk_leaves(elem, &next_key, cur, max_array, out, None);
                }
                let mut k = at.len();
                while k > 0 {
                    k -= 1;
                    if at[k] < dims[k].1 {
                        at[k] += 1;
                        break;
                    }
                    at[k] = dims[k].0;
                    if k == 0 {
                        return;
                    }
                }
            }
        }
    }
}

struct ConfigBinding {
    target_path: String,
    scalar: Scalar,
    capacity: u16,
    constant: bool,
    location: Option<String>,
    range: Option<RangeInfo>,
}

struct LargeAccess {
    alias: String,
    target: String,
    prefix: String,
    shape: ConfigShape,
    write: bool,
    range: Option<RangeInfo>,
}

#[derive(Default)]
struct ConfigPaths {
    by_key: HashMap<String, ConfigBinding>,
    aliases: Vec<(String, ConfigBinding)>,
    alias_ranges: Vec<(String, String)>,
    large: HashMap<String, LargeAccess>,
    located_paths: HashSet<String>,
    inputs: Vec<String>,
    outputs: Vec<String>,
}

fn visit_config_shape(
    shape: &ConfigShape,
    suffix: &str,
    max: usize,
    leaf: &mut impl FnMut(&str, Scalar, u16),
    range: &mut impl FnMut(&str, &ConfigShape),
) {
    match shape {
        ConfigShape::Scalar(s, cap) => leaf(suffix, *s, *cap),
        ConfigShape::Record(_, fields) => {
            for (name, sub) in fields {
                visit_config_shape(sub, &format!("{suffix}.{name}"), max, leaf, range);
            }
        }
        ConfigShape::Array(dims, elem) => {
            let count: usize = dims.iter().fold(1usize, |acc, &(lo, hi)| {
                acc.saturating_mul((i64::from(hi) - i64::from(lo) + 1) as usize)
            });
            if count > max {
                range(suffix, shape);
                return;
            }
            let mut at: Vec<i32> = dims.iter().map(|d| d.0).collect();
            loop {
                let mut idx_str = String::new();
                for (k, &v) in at.iter().enumerate() {
                    if k > 0 {
                        idx_str.push(',');
                    }
                    use std::fmt::Write;
                    let _ = write!(idx_str, "{v}");
                }
                visit_config_shape(elem, &format!("{suffix}[{idx_str}]"), max, leaf, range);
                let mut k = at.len();
                while k > 0 {
                    k -= 1;
                    if at[k] < dims[k].1 {
                        at[k] += 1;
                        break;
                    }
                    at[k] = dims[k].0;
                    if k == 0 {
                        return;
                    }
                }
            }
        }
    }
}

fn range_leaf_config(mut shape: &ConfigShape, mut rest: &str) -> Option<(String, Scalar, u16)> {
    let mut suffix = String::new();
    while !rest.is_empty() {
        match shape {
            ConfigShape::Array(dims, elem) => {
                let tail = rest.strip_prefix('[')?;
                let (inside, after) = tail.split_once(']')?;
                let parts: Vec<i32> = inside
                    .split(',')
                    .map(|p| array_index(p))
                    .collect::<Option<_>>()?;
                if parts.len() != dims.len() {
                    return None;
                }
                suffix.push('[');
                for (k, (&n, &(lo, hi))) in parts.iter().zip(dims).enumerate() {
                    if !(lo..=hi).contains(&n) {
                        return None;
                    }
                    if k > 0 {
                        suffix.push(',');
                    }
                    use std::fmt::Write;
                    let _ = write!(suffix, "{n}");
                }
                suffix.push(']');
                shape = elem;
                rest = after;
            }
            ConfigShape::Record(_, fields) => {
                let tail = rest.strip_prefix('.')?;
                let end = tail
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .unwrap_or(tail.len());
                if end == 0 {
                    return None;
                }
                let want = &tail[..end];
                let (name, sub) = fields.iter().find(|(f, _)| f.eq_ignore_ascii_case(want))?;
                suffix.push('.');
                suffix.push_str(name);
                shape = sub;
                rest = &tail[end..];
            }
            ConfigShape::Scalar(..) => return None,
        }
    }
    match shape {
        ConfigShape::Scalar(s, cap) => Some((suffix, *s, *cap)),
        _ => None,
    }
}

fn build_config_paths(ports: &[ConfigPort]) -> ConfigPaths {
    let mut cfg = ConfigPaths::default();
    let make_range = |p: &ConfigPort, path: &str| {
        p.range.as_ref().map(|(name, lo, hi)| RangeInfo {
            name: name.clone(),
            lo: *lo,
            hi: *hi,
            pos: p.pos_info(),
            exact_at: Some(path.to_owned()),
        })
    };
    for p in ports {
        if !p.alias.is_empty() || p.location.is_empty() {
            continue;
        }
        let ConfigShape::Scalar(scalar, cap) = p.shape else {
            continue;
        };
        let binding = ConfigBinding {
            target_path: p.path.clone(),
            scalar,
            capacity: cap,
            constant: false,
            location: Some(p.location.clone()),
            range: make_range(p, &p.path),
        };
        cfg.by_key.insert(
            p.location.to_ascii_uppercase(),
            ConfigBinding {
                target_path: binding.target_path.clone(),
                scalar,
                capacity: cap,
                constant: false,
                location: binding.location.clone(),
                range: binding.range.clone(),
            },
        );
        cfg.by_key.insert(p.path.to_ascii_uppercase(), binding);
        cfg.located_paths.insert(p.path.clone());
        if p.location.as_bytes().get(2) == Some(&b'L') {
            continue;
        }
        if p.location.starts_with("%I") {
            cfg.inputs.push(p.location.clone());
        } else if p.location.starts_with("%Q") {
            cfg.outputs.push(p.location.clone());
        }
    }
    for p in ports {
        if p.alias.is_empty() {
            continue;
        }
        let loc_opt = if p.location.is_empty() {
            None
        } else {
            Some(p.location.clone())
        };
        match &p.shape {
            ConfigShape::Scalar(scalar, cap) => {
                let lookup_key = if p.path.starts_with('%') {
                    canonical_address(&p.path).unwrap_or_else(|| p.path.to_ascii_uppercase())
                } else {
                    p.path.to_ascii_uppercase()
                };
                let prior = cfg.by_key.get(&lookup_key);
                let target_path = prior
                    .map(|b| b.target_path.clone())
                    .unwrap_or_else(|| p.path.clone());
                let prior_loc = prior.and_then(|b| b.location.clone());
                let address = loc_opt
                    .or(prior_loc)
                    .or_else(|| p.path.starts_with('%').then(|| p.path.clone()));
                let b = ConfigBinding {
                    target_path,
                    scalar: *scalar,
                    capacity: *cap,
                    constant: !p.write,
                    location: address,
                    range: make_range(p, &p.path),
                };
                cfg.by_key.insert(
                    p.alias.to_ascii_uppercase(),
                    ConfigBinding {
                        target_path: b.target_path.clone(),
                        scalar: b.scalar,
                        capacity: b.capacity,
                        constant: b.constant,
                        location: b.location.clone(),
                        range: b.range.clone(),
                    },
                );
                cfg.aliases.push((p.alias.clone(), b));
            }
            _ => {
                let mut leaves = Vec::new();
                let mut ranges = Vec::new();
                visit_config_shape(
                    &p.shape,
                    "",
                    WATCH_ARRAY_MAX,
                    &mut |suffix, scalar, cap| leaves.push((suffix.to_owned(), scalar, cap)),
                    &mut |prefix, sub| ranges.push((prefix.to_owned(), sub.clone())),
                );
                for (suffix, scalar, cap) in leaves {
                    let raw_target = format!("{}{suffix}", p.path);
                    let name = format!("{}{suffix}", p.alias);
                    let prior = cfg.by_key.get(&raw_target.to_ascii_uppercase());
                    let target_path = prior
                        .map(|b| b.target_path.clone())
                        .unwrap_or_else(|| raw_target.clone());
                    let location = prior
                        .and_then(|b| b.location.clone())
                        .or_else(|| raw_target.starts_with('%').then(|| raw_target.clone()));
                    let b = ConfigBinding {
                        target_path,
                        scalar,
                        capacity: cap,
                        constant: !p.write,
                        location,
                        range: make_range(p, &raw_target),
                    };
                    cfg.by_key.insert(
                        name.to_ascii_uppercase(),
                        ConfigBinding {
                            target_path: b.target_path.clone(),
                            scalar: b.scalar,
                            capacity: b.capacity,
                            constant: b.constant,
                            location: b.location.clone(),
                            range: b.range.clone(),
                        },
                    );
                    cfg.aliases.push((name, b));
                }
                for (prefix, sub) in ranges {
                    let alias_key = format!("{}{prefix}", p.alias);
                    let target_key = format!("{}{prefix}", p.path);
                    cfg.alias_ranges.push((alias_key.clone(), target_key));
                    cfg.large.insert(
                        alias_key.to_ascii_uppercase(),
                        LargeAccess {
                            alias: p.alias.clone(),
                            target: p.path.clone(),
                            prefix,
                            shape: sub,
                            write: p.write,
                            range: make_range(p, &p.path),
                        },
                    );
                }
            }
        }
    }
    cfg
}

impl ConfigPaths {
    fn lookup(&self, name: &str) -> Option<ConfigBinding> {
        let normalized = if name.contains(',') {
            let mut s = String::with_capacity(name.len());
            let mut chars = name.chars().peekable();
            while let Some(c) = chars.next() {
                if c == ',' {
                    while s.ends_with(|ch: char| ch.is_ascii_whitespace()) {
                        s.pop();
                    }
                    s.push(',');
                    while chars.peek().is_some_and(|ch| ch.is_ascii_whitespace()) {
                        chars.next();
                    }
                } else {
                    s.push(c);
                }
            }
            s
        } else {
            name.to_owned()
        };
        let key = normalized.to_ascii_uppercase();
        if let Some(b) = self.by_key.get(&key) {
            return Some(ConfigBinding {
                target_path: b.target_path.clone(),
                scalar: b.scalar,
                capacity: b.capacity,
                constant: b.constant,
                location: b.location.clone(),
                range: b.range.clone(),
            });
        }
        if name.starts_with('%')
            && let Some(canon) = canonical_address(name)
            && let Some(b) = self.by_key.get(&canon)
        {
            return Some(ConfigBinding {
                target_path: b.target_path.clone(),
                scalar: b.scalar,
                capacity: b.capacity,
                constant: b.constant,
                location: b.location.clone(),
                range: b.range.clone(),
            });
        }
        if !self.large.is_empty() {
            let mut start = 0;
            while let Some(rel) = key[start..].find('[') {
                let idx = start + rel;
                if let Some(large) = self.large.get(&key[..idx])
                    && let Some((suffix, scalar, cap)) = range_leaf_config(&large.shape, &key[idx..])
                {
                    let raw_target = format!("{}{}{suffix}", large.target, large.prefix);
                    let prior = self.by_key.get(&raw_target.to_ascii_uppercase());
                    let target_path = prior
                        .map(|b| b.target_path.clone())
                        .unwrap_or_else(|| raw_target.clone());
                    let location = prior
                        .and_then(|b| b.location.clone())
                        .or_else(|| raw_target.starts_with('%').then(|| raw_target.clone()));
                    let range = large.range.as_ref().map(|r| RangeInfo {
                        name: r.name.clone(),
                        lo: r.lo,
                        hi: r.hi,
                        pos: r.pos,
                        exact_at: Some(raw_target),
                    });
                    return Some(ConfigBinding {
                        target_path,
                        scalar,
                        capacity: cap,
                        constant: !large.write,
                        location,
                        range,
                    });
                }
                start = idx + 1;
            }
        }
        None
    }
}

struct PouIndex {
    base: u32,
    record_kind: RecordRef,
    by_key: HashMap<String, usize>,
    bulk_by_root: HashMap<String, usize>,
    declares_roots: HashSet<String>,
}

#[derive(Clone, Copy)]
enum RecordRef {
    Globals,
    Main,
    Other(usize),
}

impl RecordRef {
    fn get<'a>(self, image: &'a Image) -> &'a Record {
        match self {
            RecordRef::Globals => &image.globals,
            RecordRef::Main => &image.main,
            RecordRef::Other(i) => &image.others[i],
        }
    }
}

fn build_pou_index(image: &Image, record_kind: RecordRef, base: u32) -> PouIndex {
    let record = record_kind.get(image);
    let mut by_key = HashMap::with_capacity(record.fields.len());
    let mut bulk_by_root = HashMap::new();
    let mut declares_roots = HashSet::new();
    for (idx, f) in record.fields.iter().enumerate() {
        if let Some((root, _)) = image.bulk_shape(f) {
            let k = root.to_ascii_uppercase();
            bulk_by_root.insert(k.clone(), idx);
            declares_roots.insert(k);
        } else {
            let k = f.name.to_ascii_uppercase();
            by_key.insert(k.clone(), idx);
            if !is_private_slot(f) && f.compiled_name && let Some(at) = f.name.find(['.', '[']) && at > 0 {
                declares_roots.insert(f.name[..at].to_ascii_uppercase());
            } else if !is_private_slot(f) {
                declares_roots.insert(k);
            }
        }
    }
    PouIndex {
        base,
        record_kind,
        by_key,
        bulk_by_root,
        declares_roots,
    }
}

fn split_head(name: &str) -> (&str, &str) {
    let bytes = name.as_bytes();
    if bytes.is_empty() || !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return ("", name);
    }
    let mut i = 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    (&name[..i], &name[i..])
}

fn tokenize_path_steps(rest: &str) -> Option<Vec<&str>> {
    let mut steps = Vec::new();
    let mut i = 0;
    let b = rest.as_bytes();
    while i < b.len() {
        if b[i] == b'.' {
            let start = i;
            i += 1;
            if i >= b.len() {
                return None;
            }
            if b[i].is_ascii_digit() {
                while i < b.len() && b[i].is_ascii_digit() {
                    i += 1;
                }
            } else if b[i].is_ascii_alphabetic() || b[i] == b'_' {
                while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                    i += 1;
                }
            } else {
                return None;
            }
            steps.push(&rest[start..i]);
        } else if b[i] == b'[' {
            let close = rest[i..].find(']')?;
            steps.push(&rest[i..=i + close]);
            i += close + 1;
        } else {
            return None;
        }
    }
    Some(steps)
}

fn descend_bulk<'a>(
    mut shape: &'a BulkShape,
    mut addr: u32,
    steps: &[&str],
) -> Option<(u32, Scalar, u16, Option<u32>)> {
    let mut bit = None;
    for &step in steps {
        if bit.is_some() {
            return None;
        }
        if let Some(digits) = step.strip_prefix('.')
            && digits.bytes().all(|c| c.is_ascii_digit())
        {
            let BulkShape::Scalar { scalar, .. } = *shape else {
                return None;
            };
            if !is_int(scalar) {
                return None;
            }
            let b = digits.parse::<u32>().ok()?;
            if b >= scalar_size(scalar, 0) * 8 {
                return None;
            }
            bit = Some(b);
            continue;
        }
        if let Some(inside) = step.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            let BulkShape::Array { dims, elem, .. } = shape else {
                return None;
            };
            let parts: Vec<i32> = inside.split(',').map(array_index).collect::<Option<_>>()?;
            if parts.len() != dims.len() {
                return None;
            }
            for (&idx, &(lo, hi, stride)) in parts.iter().zip(dims) {
                if !(lo..=hi).contains(&idx) {
                    return None;
                }
                addr = addr.checked_add(idx.abs_diff(lo).checked_mul(stride)?)?;
            }
            shape = elem;
        } else if let Some(field_name) = step.strip_prefix('.') {
            let BulkShape::Record { fields, .. } = shape else {
                return None;
            };
            let (_, off, sub) = fields
                .iter()
                .find(|(n, _, _)| n.eq_ignore_ascii_case(field_name))?;
            addr = addr.checked_add(*off)?;
            shape = sub;
        } else {
            return None;
        }
    }
    let BulkShape::Scalar {
        scalar, capacity, ..
    } = *shape
    else {
        return None;
    };
    Some((addr, scalar, capacity, bit))
}

fn push_str_key(out: &mut Vec<u8>, s: &str) {
    out.extend((s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

fn push_record_key(out: &mut Vec<u8>, image: &Image, r: &Record) {
    push_str_key(out, &r.name);
    out.extend(r.size.to_le_bytes());
    out.extend(r.align.to_le_bytes());
    out.extend((r.fields.len() as u32).to_le_bytes());
    for f in &r.fields {
        push_str_key(out, &f.name);
        out.extend(f.offset.to_le_bytes());
        out.push(f.section);
        out.push(
            u8::from(f.hidden)
                | (u8::from(f.constant) << 1)
                | (u8::from(f.bulk.is_some()) << 4)
                | (u8::from(f.is_enum) << 5)
                | (match f.retain {
                    None => 0,
                    Some(false) => 1,
                    Some(true) => 2,
                } << 2),
        );
        out.push(f.compiled_block_mode);
        out.extend(f.capacity.to_le_bytes());
        out.extend(f.scalar.map_or(u32::MAX, |s| s as u32).to_le_bytes());
        out.extend(f.block.map_or(u32::MAX, |b| b as u32).to_le_bytes());
        out.extend(f.standard.map_or(u32::MAX, |k| k as u32).to_le_bytes());
        push_str_key(out, f.location.as_deref().unwrap_or(""));
        if f.bulk.is_some() {
            push_str_key(out, image.compact_declaration(f).unwrap_or(""));
        }
    }
}

fn push_config_shape_key(out: &mut Vec<u8>, shape: &ConfigShape) {
    match shape {
        ConfigShape::Scalar(s, cap) => {
            out.push(0);
            out.extend((*s as u32).to_le_bytes());
            out.extend(cap.to_le_bytes());
        }
        ConfigShape::Array(dims, elem) => {
            out.push(1);
            out.extend((dims.len() as u32).to_le_bytes());
            for &(lo, hi) in dims {
                out.extend(lo.to_le_bytes());
                out.extend(hi.to_le_bytes());
            }
            push_config_shape_key(out, elem);
        }
        ConfigShape::Record(name, fields) => {
            out.push(2);
            push_str_key(out, name);
            out.extend((fields.len() as u32).to_le_bytes());
            for (fname, sub) in fields {
                push_str_key(out, fname);
                push_config_shape_key(out, sub);
            }
        }
    }
}

fn state_layout_signature(image: &Image) -> String {
    let mut out = Vec::new();
    out.extend(image.base.to_le_bytes());
    out.extend(image.scratch_start().to_le_bytes());
    out.extend((image.initial.len() as u32).to_le_bytes());
    for (i, chunk) in image.initial.chunks(64).enumerate() {
        if chunk.iter().any(|&b| b != 0) {
            out.extend((i as u32).to_le_bytes());
            out.extend(chunk);
        }
    }
    out.extend(u32::MAX.to_le_bytes());
    push_record_key(&mut out, image, &image.globals);
    out.extend((image.blocks.len() as u32).to_le_bytes());
    for b in &image.blocks {
        push_record_key(&mut out, image, b);
    }
    push_record_key(&mut out, image, &image.main);
    out.extend((image.others.len() as u32).to_le_bytes());
    for o in &image.others {
        push_record_key(&mut out, image, o);
    }
    if let Some(schedule) = &image.schedule {
        out.push(1);
        push_str_key(&mut out, &schedule.resource);
        out.extend((schedule.resource_names.len() as u32).to_le_bytes());
        for rn in &schedule.resource_names {
            push_str_key(&mut out, rn);
        }
        out.extend((schedule.tasks.len() as u32).to_le_bytes());
        for t in &schedule.tasks {
            push_str_key(&mut out, &t.name);
            out.extend(t.resource.map_or(u32::MAX, |i| i as u32).to_le_bytes());
            out.extend(t.interval_ms.to_le_bytes());
            out.extend(t.priority.to_le_bytes());
            match &t.trigger {
                None => out.push(0),
                Some(pin) => {
                    out.push(1);
                    push_str_key(&mut out, &pin.path);
                    out.extend(pin.offset.to_le_bytes());
                }
            }
        }
        out.extend((schedule.instances.len() as u32).to_le_bytes());
        for inst in &schedule.instances {
            push_str_key(&mut out, &inst.name);
            out.extend(inst.resource.map_or(u32::MAX, |i| i as u32).to_le_bytes());
            out.extend((inst.program as u32).to_le_bytes());
            out.extend(inst.task.map_or(u32::MAX, |i| i as u32).to_le_bytes());
            out.extend(inst.base.to_le_bytes());
            out.push(u8::from(inst.retain));
            out.extend((inst.blocks.len() as u32).to_le_bytes());
            for block in &inst.blocks {
                push_str_key(&mut out, &block.name);
                out.extend((block.task as u32).to_le_bytes());
            }
            out.extend((inst.connections.len() as u32).to_le_bytes());
            for pin in &inst.connections {
                push_str_key(&mut out, &pin.name);
                out.extend(pin.pin.to_le_bytes());
                out.extend((pin.size as u32).to_le_bytes());
                out.extend([pin.output as u8, pin.alias as u8, pin.boolean as u8]);
                out.extend(pin.bytes);
                if let Some(endpoint) = &pin.endpoint {
                    out.push(1);
                    push_str_key(&mut out, &endpoint.path);
                    out.extend(endpoint.offset.to_le_bytes());
                } else {
                    out.push(0);
                    out.extend(pin.literal.unwrap_or_default().to_le_bytes());
                }
            }
        }
        out.extend((schedule.paths.len() as u32).to_le_bytes());
        for p in &schedule.paths {
            push_str_key(&mut out, &p.path);
            push_str_key(&mut out, &p.alias);
            push_str_key(&mut out, &p.location);
            out.push(u8::from(p.write));
            push_config_shape_key(&mut out, &p.shape);
            push_str_key(&mut out, p.value.as_deref().unwrap_or(""));
            if let Some((rn, lo, hi)) = &p.range {
                out.push(1);
                push_str_key(&mut out, rn);
                out.extend(lo.to_le_bytes());
                out.extend(hi.to_le_bytes());
            } else {
                out.push(0);
            }
        }
    } else {
        out.push(0);
    }
    for key in image.subrange_keys() {
        push_str_key(&mut out, key);
    }
    if let Some(edges) = image.expansion_edges() {
        out.extend((edges.len() as u32).to_le_bytes());
        for &u in edges {
            out.extend(u.to_le_bytes());
        }
    } else {
        out.extend(0u32.to_le_bytes());
    }
    // 128-bit FNV-1a-like double hash (two independent 64-bit hashes + length) for compact signature.
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x100000001b3;
    for &b in &out {
        h1 ^= u64::from(b);
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 = h2.wrapping_mul(0x9e3779b97f4a7c15).wrapping_add(u64::from(b) ^ 0x55);
    }
    format!("{:016x}{:016x}:{:x}", h1, h2, out.len())
}

fn collect_retained(
    image: &Image,
    record: &Record,
    base: u32,
    inherit: bool,
    out: &mut Vec<(u32, u32)>,
) {
    for f in &record.fields {
        // Section 8 = INOUT, section 10 = TEMP; skip hidden and constant.
        if f.hidden || f.constant || f.section == 8 || f.section == 10 {
            continue;
        }
        let retain = f.retain.unwrap_or(inherit);
        let at = base + f.offset;
        if let Some((size, _)) = f.bulk {
            if retain && size > 0 {
                out.push((at, at + size));
            }
        } else if let Some(s) = f.scalar {
            if retain {
                let sz = scalar_size(s, f.capacity);
                if sz > 0 {
                    out.push((at, at + sz));
                }
            }
        } else if let Some(b) = f.block {
            if let Some(sub) = image.blocks.get(b) {
                collect_retained(image, sub, at, retain, out);
            }
        } else if let Some(kind) = f.standard
            && retain
            && standard_records::is_retained_block(kind)
            && let Some(sz) = standard_records::byte_size(kind)
            && sz > 0
        {
            out.push((at, at + sz));
        }
    }
}

fn retained_ranges(image: &Image) -> Vec<(u32, u32)> {
    let mut raw = Vec::new();
    collect_retained(image, &image.globals, GUARD_BYTES, false, &mut raw);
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
    merged
}

struct InstanceMeta {
    name: String,
    pou: PouIndex,
    aliases: HashMap<String, String>,
    untyped: bool,
}

pub struct HostedController {
    pub ctrl_id: u32,
    pub arena_bytes: usize,
    source: Vec<u16>,
    image: Arc<Image>,
    has_dispatch: bool,
    force_slot: u32,
    uses_motion: bool,
    held_installed: bool,
    had_forces: bool,
    holding: bool,
    timeline: TaskTimeline,
    task_count: usize,
    pass_order: Vec<usize>,
    triggers: Vec<Option<u32>>,
    globals_pou: Option<PouIndex>,
    main_pou: Option<PouIndex>,
    instances: Vec<InstanceMeta>,
    instances_by_key: HashMap<String, usize>,
    located: HashMap<String, (usize, usize, u32)>, // canonical addr -> (pou_tag: 0=globals,1=main,2+i=inst, field_idx, base)
    ranges: HashMap<String, (i128, i128, String)>,
    config: ConfigPaths,
    layout_sig: Option<String>,
    stage_token: u32,
    staged: Option<(u32, Vec<u16>, Arc<Image>)>,
}

impl Drop for HostedController {
    fn drop(&mut self) {
        direct::dispose_ctrl(self.ctrl_id);
    }
}

fn tagged_field(f: &Field) -> bool {
    !(f.compiled_name && f.name.contains(['.', '[']))
        && f.bulk.is_none()
        && f.scalar.is_some_and(|s| !is_64(s) || f.is_enum)
}

fn wireable_field(f: &Field) -> bool {
    let sec = if (4..=6).contains(&f.section) {
        f.section - 4
    } else {
        f.section
    };
    (sec == 0 || sec == 3) && !f.constant && f.location.is_none() && !f.hidden && tagged_field(f)
}

fn unwirable_field(f: &Field) -> bool {
    !f.compiled_name
        && f.bulk.is_none()
        && f.section <= 6
        && !f.constant
        && !f.hidden
        && f.scalar.is_some_and(is_64)
}

impl HostedController {
    pub fn new(
        id: u32,
        image: Arc<Image>,
        source: Vec<u16>,
        reused: u32,
        checked: u32,
        moved: u32,
    ) -> Result<(Self, Vec<u8>), String> {
        let dispatch = image.task_module();
        let has_dispatch = dispatch.is_some();
        let arena_bytes = image.initial.len().max(1).next_multiple_of(65_536);
        let extra_entries = if has_dispatch {
            1 + image.others.len()
        } else {
            0
        };
        let block_slots = image.blocks.len() + extra_entries;
        let force_slot = block_slots as u32;
        let ctrl_id =
            direct::create_ctrl(arena_bytes, (block_slots + 4).max(16), image.initial.len());
        if ctrl_id == 0 {
            return Err("Cannot allocate PLC memory".into());
        }
        let mut uses_motion = false;
        let mut slot_i = 0i32;
        for blk in &image.blocks {
            match direct::install_plain(ctrl_id, slot_i, &blk.module) {
                0 => {}
                1 => uses_motion = true,
                _ => {
                    direct::dispose_ctrl(ctrl_id);
                    return Err("Cannot instantiate PLC module".into());
                }
            }
            slot_i += 1;
        }
        if let Some(disp) = &dispatch {
            for rec in std::iter::once(&image.main).chain(&image.others) {
                match direct::install_plain(ctrl_id, slot_i, &rec.module) {
                    0 => {}
                    1 => uses_motion = true,
                    _ => {
                        direct::dispose_ctrl(ctrl_id);
                        return Err("Cannot instantiate PLC entry".into());
                    }
                }
                slot_i += 1;
            }
            match direct::install_plain(ctrl_id, -1, disp) {
                0 => {}
                1 => uses_motion = true,
                _ => {
                    direct::dispose_ctrl(ctrl_id);
                    return Err("Cannot instantiate PLC dispatcher".into());
                }
            }
        } else {
            match direct::install_plain(ctrl_id, -1, &image.main.module) {
                0 => {}
                1 => uses_motion = true,
                _ => {
                    direct::dispose_ctrl(ctrl_id);
                    return Err("Cannot instantiate PLC main module".into());
                }
            }
        }
        direct::write_arena(ctrl_id, 0, &image.initial);

        let globals_pou = (!image.globals.fields.is_empty())
            .then(|| build_pou_index(&image, RecordRef::Globals, GUARD_BYTES));
        let mut main_pou = None;
        let mut instances = Vec::new();
        let mut instances_by_key = HashMap::new();
        let mut located = HashMap::new();
        let mut located_in = Vec::new();
        let mut located_out = Vec::new();
        let mut seen_loc = HashSet::new();
        let mut register_located = |pou_tag: usize, base: u32, record: &Record| {
            for (idx, f) in record.fields.iter().enumerate() {
                if let Some(addr) = &f.location
                    && f.scalar.is_some()
                {
                    let key = addr.to_ascii_uppercase();
                    located.insert(key.clone(), (pou_tag, idx, base));
                    if seen_loc.insert(key)
                        && !addr.starts_with("%M")
                        && addr.as_bytes().get(2) != Some(&b'L')
                    {
                        if addr.starts_with("%Q") {
                            located_out.push(addr.clone());
                        } else {
                            located_in.push(addr.clone());
                        }
                    }
                }
            }
        };
        register_located(0, GUARD_BYTES, &image.globals);

        let mut triggers = Vec::new();
        let mut timeline_kinds = Vec::new();
        let mut task_entries: Vec<(String, &'static str, f64, Option<u32>, Option<String>, Vec<String>, Vec<String>)> = Vec::new();
        let mut pass_order = Vec::new();
        let config;

        if let Some(schedule) = &image.schedule {
            config = build_config_paths(&schedule.paths);
            for (i, inst) in schedule.instances.iter().enumerate() {
                let rec_ref = if inst.program == 0 {
                    RecordRef::Main
                } else {
                    RecordRef::Other(inst.program - 1)
                };
                let rec = rec_ref.get(&image);
                let untyped = rec.name.is_empty();
                let pou = build_pou_index(&image, rec_ref, inst.base);
                let mut aliases = HashMap::new();
                for conn in &inst.connections {
                    if conn.alias
                        && let Some(end) = &conn.endpoint
                    {
                        aliases.insert(conn.name.to_ascii_uppercase(), end.path.clone());
                    }
                }
                register_located(2 + i, inst.base, rec);
                instances_by_key.insert(inst.name.to_ascii_uppercase(), instances.len());
                instances.push(InstanceMeta {
                    name: inst.name.clone(),
                    pou,
                    aliases,
                    untyped,
                });
            }
            let multi_res = schedule.resource_names.len() > 1;
            for (ti, t) in schedule.tasks.iter().enumerate() {
                let name = if multi_res {
                    let res = t
                        .resource
                        .and_then(|r| schedule.resource_names.get(r))
                        .map(String::as_str)
                        .unwrap_or("");
                    format!("{res}.{}", t.name)
                } else {
                    t.name.clone()
                };
                let periodic = t.interval_ms > 0.0;
                let kind = if periodic { "periodic" } else { "event" };
                let programs: Vec<String> = schedule
                    .instances
                    .iter()
                    .filter(|p| p.task == Some(ti))
                    .map(|p| p.name.clone())
                    .collect();
                let mut blocks = Vec::new();
                for p in &schedule.instances {
                    for b in &p.blocks {
                        if b.task == ti {
                            blocks.push(format!("{}.{}", p.name, b.name));
                        }
                    }
                }
                triggers.push(t.trigger.as_ref().map(|e| e.offset));
                timeline_kinds.push(if t.trigger.is_none() {
                    0
                } else if periodic {
                    2
                } else {
                    1
                });
                task_entries.push((
                    name,
                    kind,
                    t.interval_ms / 1000.0,
                    Some(t.priority),
                    t.trigger.as_ref().map(|e| e.path.clone()),
                    programs,
                    blocks,
                ));
            }
            let untasked: Vec<String> = schedule
                .instances
                .iter()
                .filter(|p| p.task.is_none())
                .map(|p| p.name.clone())
                .collect();
            if !untasked.is_empty() {
                triggers.push(None);
                timeline_kinds.push(0);
                task_entries.push((
                    String::new(),
                    "step",
                    0.0,
                    None,
                    None,
                    untasked,
                    Vec::new(),
                ));
            }
            pass_order = (0..task_entries.len()).collect();
            pass_order.sort_by(|&a, &b| {
                let stage = |k: &str| match k {
                    "periodic" => 0u8,
                    "event" => 1,
                    _ => 2,
                };
                stage(task_entries[a].1)
                    .cmp(&stage(task_entries[b].1))
                    .then_with(|| {
                        let pa = task_entries[a].3.map_or(f64::INFINITY, f64::from);
                        let pb = task_entries[b].3.map_or(f64::INFINITY, f64::from);
                        pa.total_cmp(&pb)
                    })
                    .then_with(|| a.cmp(&b))
            });
        } else {
            config = ConfigPaths::default();
            main_pou = Some(build_pou_index(&image, RecordRef::Main, image.base));
            register_located(1, image.base, &image.main);
        }

        let timeline = TaskTimeline::new(&timeline_kinds).map_err(|e| e.to_owned())?;
        let task_count = task_entries.len();

        let ranges = image
            .declared_ranges()
            .unwrap_or_default()
            .into_iter()
            .map(|(k, (lo, hi, name))| (k, (lo, hi, name.to_owned())))
            .collect();

        // Build inputs, outputs, bindable, unwirable, arrayPorts, compactStorage for the header.
        let mut inputs = Vec::new();
        let mut outputs = Vec::new();
        let mut bindable = Vec::new();
        let mut unwirable: Vec<(String, &'static str)> = Vec::new();
        if image.schedule.is_some() {
            let unlocated = |n: &str| !config.located_paths.contains(n);
            // Controller tags: section 4=VAR, 5=VAR_INPUT, 6=VAR_OUTPUT
            for f in &image.globals.fields {
                if f.section == 5 && tagged_field(f) && unlocated(&f.name) {
                    inputs.push(f.name.clone());
                } else if f.section == 6 && tagged_field(f) && unlocated(&f.name) {
                    outputs.push(f.name.clone());
                }
            }
            for inst in &instances {
                if inst.untyped {
                    continue;
                }
                let rec = inst.pou.record_kind.get(&image);
                for f in &rec.fields {
                    if f.section == 1 && tagged_field(f) {
                        let full = format!("{}.{}", inst.name, f.name);
                        if unlocated(&full) {
                            inputs.push(full);
                        }
                    } else if f.section == 2 && tagged_field(f) {
                        let full = format!("{}.{}", inst.name, f.name);
                        if unlocated(&full) {
                            outputs.push(full);
                        }
                    }
                }
            }
            inputs.extend(located_in);
            inputs.extend(config.inputs.iter().cloned());
            outputs.extend(located_out);
            outputs.extend(config.outputs.iter().cloned());

            // Bindable: controller tags (section 4), then VAR_GLOBAL (section 3), then instances
            for f in &image.globals.fields {
                if (4..=6).contains(&f.section) && wireable_field(f) && unlocated(&f.name) {
                    bindable.push(f.name.clone());
                }
            }
            for f in &image.globals.fields {
                if f.section <= 3 && wireable_field(f) && unlocated(&f.name) {
                    bindable.push(f.name.clone());
                }
            }
            for inst in &instances {
                if inst.untyped {
                    continue;
                }
                let rec = inst.pou.record_kind.get(&image);
                for f in &rec.fields {
                    if wireable_field(f) {
                        let full = format!("{}.{}", inst.name, f.name);
                        if unlocated(&full) {
                            bindable.push(full);
                        }
                    }
                }
            }
            // Unwirable
            for f in &image.globals.fields {
                if (4..=6).contains(&f.section) && unwirable_field(f) {
                    unwirable.push((f.name.clone(), scalar_name(f.scalar.unwrap())));
                }
            }
            for f in &image.globals.fields {
                if f.section <= 3 && unwirable_field(f) {
                    unwirable.push((f.name.clone(), scalar_name(f.scalar.unwrap())));
                }
            }
            for inst in &instances {
                if inst.untyped {
                    continue;
                }
                let rec = inst.pou.record_kind.get(&image);
                for f in &rec.fields {
                    if unwirable_field(f) {
                        unwirable.push((
                            format!("{}.{}", inst.name, f.name),
                            scalar_name(f.scalar.unwrap()),
                        ));
                    }
                }
            }
        } else {
            for f in &image.main.fields {
                if f.section == 1 && tagged_field(f) {
                    inputs.push(f.name.clone());
                } else if f.section == 2 && tagged_field(f) {
                    outputs.push(f.name.clone());
                }
            }
            inputs.extend(located_in);
            outputs.extend(located_out);
            let mut seen = HashSet::new();
            for f in image.main.fields.iter().chain(&image.globals.fields) {
                if wireable_field(f) && seen.insert(f.name.clone()) {
                    bindable.push(f.name.clone());
                }
            }
            let mut seen_u = HashMap::new();
            for f in image.globals.fields.iter().chain(&image.main.fields) {
                if unwirable_field(f) {
                    seen_u.insert(f.name.clone(), scalar_name(f.scalar.unwrap()));
                }
            }
            for f in image.globals.fields.iter().chain(&image.main.fields) {
                if let Some(t) = seen_u.remove(&f.name) {
                    unwirable.push((f.name.clone(), t));
                }
            }
        }

        let array_ports = image.array_ports();
        let has_motion = uses_motion || image.has_motion();
        let layout_sig = if has_motion || image.has_mixed_ladder() {
            None
        } else {
            Some(state_layout_signature(&image))
        };

        // Serialize compile header JSON.
        let mut out = JsonOut::with_capacity(512);
        out.raw("{\"id\":");
        out.u32(id);
        out.raw(",\"ctrlId\":");
        out.u32(ctrl_id);
        out.raw(",\"arenaBytes\":");
        out.usize(arena_bytes);
        out.raw(",\"imageLen\":");
        out.usize(image.initial.len());
        out.raw(",\"reused\":");
        out.u32(reused);
        out.raw(",\"checked\":");
        out.u32(checked);
        out.raw(",\"moved\":");
        out.u32(moved);
        out.raw(",\"hasConfig\":");
        out.bool(image.schedule.is_some());
        out.raw(",\"tasks\":[");
        for (i, (name, kind, period_sec, priority, trigger, programs, blocks)) in
            task_entries.iter().enumerate()
        {
            if i > 0 {
                out.ch(',');
            }
            out.raw("{\"name\":");
            out.str(name);
            out.raw(",\"kind\":");
            out.str(kind);
            out.raw(",\"periodSec\":");
            out.f64(*period_sec);
            out.raw(",\"priority\":");
            match priority {
                Some(p) => out.u32(*p),
                None => out.null(),
            }
            out.raw(",\"programs\":");
            out.str_list(programs);
            if let Some(tr) = trigger {
                out.raw(",\"trigger\":");
                out.str(tr);
            }
            if !blocks.is_empty() {
                out.raw(",\"blocks\":");
                out.str_list(blocks);
            }
            out.ch('}');
        }
        out.raw("],\"inputs\":");
        out.str_list(&inputs);
        out.raw(",\"outputs\":");
        out.str_list(&outputs);
        out.raw(",\"bindable\":");
        out.str_list(&bindable);
        if !unwirable.is_empty() {
            out.raw(",\"unwirable\":{");
            for (i, (k, v)) in unwirable.iter().enumerate() {
                if i > 0 {
                    out.ch(',');
                }
                out.key(k);
                out.str(v);
            }
            out.ch('}');
        }
        if !array_ports.columns.is_empty() {
            out.raw(",\"arrayPorts\":[");
            for (i, p) in array_ports.columns.iter().enumerate() {
                if i > 0 {
                    out.ch(',');
                }
                out.raw("{\"name\":");
                out.str(&p.name);
                out.raw(",\"lo\":");
                out.i64(i64::from(p.lo));
                out.raw(",\"hi\":");
                out.i64(i64::from(p.hi));
                out.raw(",\"type\":");
                out.str(scalar_name(p.scalar));
                if let Some(alias) = &p.alias {
                    out.raw(",\"alias\":");
                    out.str(alias);
                }
                if !p.suffix.is_empty() {
                    out.raw(",\"suffix\":");
                    out.str(&p.suffix);
                }
                match p.direction {
                    1 => out.raw(",\"dir\":\"in\""),
                    2 => out.raw(",\"dir\":\"out\""),
                    _ => {}
                }
                out.ch('}');
            }
            out.ch(']');
        }
        if array_ports.compact {
            out.raw(",\"compactStorage\":true");
        }
        out.ch('}');

        let ctrl = Self {
            ctrl_id,
            arena_bytes,
            source,
            image,
            has_dispatch,
            force_slot,
            uses_motion,
            held_installed: false,
            had_forces: false,
            holding: false,
            timeline,
            task_count,
            pass_order,
            triggers,
            globals_pou,
            main_pou,
            instances,
            instances_by_key,
            located,
            ranges,
            config,
            layout_sig,
            stage_token: 0,
            staged: None,
        };
        Ok((ctrl, out.into_bytes()))
    }

    fn pou_by_tag(&self, tag: usize) -> Option<&PouIndex> {
        match tag {
            0 => self.globals_pou.as_ref(),
            1 => self.main_pou.as_ref(),
            n => self.instances.get(n - 2).map(|i| &i.pou),
        }
    }

    fn field_range(&self, record: &Record, field: &Field) -> Option<RangeInfo> {
        if self.ranges.is_empty() {
            return None;
        }
        let key1 = if record.name.is_empty() {
            field.name.to_ascii_uppercase()
        } else {
            format!("{}.{}", record.name, field.name).to_ascii_uppercase()
        };
        let hit = self
            .ranges
            .get(&key1)
            .or_else(|| self.ranges.get(&field.name.to_ascii_uppercase()))?;
        let (raw_off, _, _) = field.pos();
        let off = self.image.original_offset(raw_off);
        let (line, col) = line_col(&self.source, off as usize);
        Some(RangeInfo {
            name: hit.2.clone(),
            lo: hit.0,
            hi: hit.1,
            pos: (off, line, col),
            exact_at: None,
        })
    }

    fn resolve_in_pou(
        &self,
        pou: &PouIndex,
        name: &str,
        allow_inside: bool,
        allow_bit: bool,
        read_constant: bool,
    ) -> Option<ResolvedCell> {
        let record = pou.record_kind.get(&self.image);
        let key = name.to_ascii_uppercase();
        if let Some(&idx) = pou.by_key.get(&key) {
            let f = &record.fields[idx];
            if !is_private_slot(f) && let Some(scalar) = f.scalar {
                let inside = f.compiled_block_mode != 0;
                if inside && !allow_inside {
                    return None;
                }
                if !read_constant && f.constant {
                    // For port/varInfo, read_constant is true so constants are still readable/inspectable.
                    return None;
                }
                return Some(ResolvedCell {
                    addr: pou.base + f.offset,
                    scalar,
                    capacity: f.capacity,
                    is_enum: f.is_enum,
                    constant: f.constant,
                    hidden: f.hidden,
                    inside,
                    pin: false,
                    edge: false,
                    bit: None,
                    location: f.location.clone(),
                    range: self.field_range(record, f),
                    is_config: false,
                });
            }
        }
        let (head, rest) = split_head(name);
        if head.is_empty() || rest.is_empty() {
            return None;
        }
        let steps = tokenize_path_steps(rest)?;
        let head_key = head.to_ascii_uppercase();
        // Check compact bulk field root.
        if let Some(&idx) = pou.bulk_by_root.get(&head_key) {
            let f = &record.fields[idx];
            if is_private_slot(f) || (!read_constant && f.constant) {
                return None;
            }
            let (_, shape) = self.image.bulk_shape(f)?;
            let (addr, scalar, capacity, bit) = descend_bulk(&shape, pou.base + f.offset, &steps)?;
            if bit.is_some() && !allow_bit {
                return None;
            }
            return Some(ResolvedCell {
                addr,
                scalar,
                capacity,
                is_enum: false,
                constant: f.constant,
                hidden: f.hidden,
                inside: false,
                pin: false,
                edge: false,
                bit,
                location: None,
                range: None,
                is_config: false,
            });
        }
        // Check trailing `.digits` bit selector on a direct flattened field (e.g. `w.3`, `a[1].3`, `s.b.3`).
        if allow_bit
            && let Some(last) = steps.last()
            && let Some(digits) = last.strip_prefix('.')
            && digits.bytes().all(|c| c.is_ascii_digit())
        {
            let parent = &name[..name.len() - last.len()];
            let pkey = parent.to_ascii_uppercase();
            if let Some(&idx) = pou.by_key.get(&pkey) {
                let f = &record.fields[idx];
                if !is_private_slot(f)
                    && (!f.constant || read_constant)
                    && let Some(scalar) = f.scalar
                    && !f.is_enum
                    && is_int(scalar)
                {
                    let inside = f.compiled_block_mode != 0;
                    if inside && !allow_inside {
                        return None;
                    }
                    let b = digits.parse::<u32>().ok()?;
                    if b < scalar_size(scalar, 0) * 8 {
                        return Some(ResolvedCell {
                            addr: pou.base + f.offset,
                            scalar,
                            capacity: 0,
                            is_enum: false,
                            constant: f.constant,
                            hidden: f.hidden,
                            inside,
                            pin: false,
                            edge: false,
                            bit: Some(b),
                            location: f.location.clone(),
                            range: None,
                            is_config: false,
                        });
                    }
                }
            }
        }
        // Check block / flattened-block prefix (only when allow_inside is true).
        if !allow_inside {
            return None;
        }
        let mut root_field: Option<&Field> = None;
        let mut rem_steps: &[&str] = &steps;
        if let Some(&idx) = pou.by_key.get(&head_key) {
            root_field = Some(&record.fields[idx]);
        } else {
            for cut in (1..steps.len()).rev() {
                let prefix_len: usize = steps[..cut].iter().map(|s| s.len()).sum();
                let pkey = name[..head.len() + prefix_len].to_ascii_uppercase();
                if let Some(&idx) = pou.by_key.get(&pkey) {
                    root_field = Some(&record.fields[idx]);
                    rem_steps = &steps[cut..];
                    break;
                }
            }
        }
        let root = root_field?;
        if is_private_slot(root) || (!read_constant && root.constant) {
            return None;
        }
        let mut addr = pou.base + root.offset;
        let mut cur_standard = root.standard;
        let mut cur_block = root.block;
        let mut cur_scalar: Option<(Scalar, u16, bool, bool, bool, bool, Option<RangeInfo>)> = None;
        let mut bit: Option<u32> = None;
        let mut s_idx = 0;
        while s_idx < rem_steps.len() {
            let step = rem_steps[s_idx];
            if bit.is_some() {
                return None;
            }
            if let Some(digits) = step.strip_prefix('.')
                && digits.bytes().all(|c| c.is_ascii_digit())
            {
                if !allow_bit {
                    return None;
                }
                let &(scalar, _, is_enum, _, pin, _, _) = cur_scalar.as_ref()?;
                if pin || is_enum || !is_int(scalar) {
                    return None;
                }
                let b = digits.parse::<u32>().ok()?;
                if b >= scalar_size(scalar, 0) * 8 {
                    return None;
                }
                bit = Some(b);
                s_idx += 1;
                continue;
            }
            if cur_scalar.is_some() {
                return None;
            }
            if let Some(kind) = cur_standard {
                let member = step.strip_prefix('.')?;
                let pins = standard_records::pins(kind)?;
                let offsets = standard_records::offsets(kind)?;
                let edges = standard_records::edges(kind);
                let (&(pname, scalar, dir), off) = pins
                    .iter()
                    .zip(offsets)
                    .find(|&(&(n, _, d), _)| d != 0 && n.eq_ignore_ascii_case(member))?;
                addr += off;
                cur_standard = None;
                cur_scalar = Some((
                    scalar,
                    0,
                    false,
                    root.constant,
                    dir == 1,
                    dir == 1 && edges.contains(&pname),
                    None,
                ));
                s_idx += 1;
            } else if let Some(b_idx) = cur_block {
                let brec = self.image.blocks.get(b_idx)?;
                let member = step.strip_prefix('.')?;
                let mut found: Option<(&Field, usize)> = brec
                    .fields
                    .iter()
                    .find(|f| !is_private_slot(f) && f.name.eq_ignore_ascii_case(member))
                    .map(|f| (f, s_idx + 1));
                if found.is_none() {
                    // Check bulk field inside FB (e.g. `x.long[599]`)
                    for f in &brec.fields {
                        if !is_private_slot(f)
                            && let Some((bname, bshape)) = self.image.bulk_shape(f)
                            && bname.eq_ignore_ascii_case(member)
                        {
                            if !read_constant && f.constant {
                                return None;
                            }
                            let (baddr, bscalar, bcap, bbit) =
                                descend_bulk(&bshape, addr + f.offset, &rem_steps[s_idx + 1..])?;
                            if bbit.is_some() && !allow_bit {
                                return None;
                            }
                            return Some(ResolvedCell {
                                addr: baddr,
                                scalar: bscalar,
                                capacity: bcap,
                                is_enum: false,
                                constant: f.constant || root.constant,
                                hidden: f.hidden || root.hidden,
                                inside: true,
                                pin: false,
                                edge: false,
                                bit: bbit,
                                location: None,
                                range: None,
                                is_config: false,
                            });
                        }
                    }
                    // Check flattened sub-path inside FB (e.g. `list[2]`, leaving trailing `.bit`).
                    let has_bit = rem_steps.len() > s_idx + 1
                        && rem_steps
                            .last()
                            .and_then(|s| s.strip_prefix('.'))
                            .is_some_and(|d| !d.is_empty() && d.bytes().all(|c| c.is_ascii_digit()));
                    let end = if has_bit {
                        rem_steps.len() - 1
                    } else {
                        rem_steps.len()
                    };
                    if end > s_idx + 1 {
                        let joined: String = rem_steps[s_idx..end].concat();
                        if let Some(sub) = joined.strip_prefix('.')
                            && let Some(f) = brec
                                .fields
                                .iter()
                                .find(|f| !is_private_slot(f) && f.name.eq_ignore_ascii_case(sub))
                        {
                            found = Some((f, end));
                        }
                    }
                }
                let (field, next_idx) = found?;
                if !read_constant && field.constant {
                    return None;
                }
                addr += field.offset;
                cur_block = field.block;
                cur_standard = field.standard;
                if let Some(scalar) = field.scalar {
                    cur_scalar = Some((
                        scalar,
                        field.capacity,
                        field.is_enum,
                        field.constant || root.constant,
                        false,
                        false,
                        self.field_range(brec, field),
                    ));
                }
                s_idx = next_idx;
            } else {
                return None;
            }
        }
        let (scalar, capacity, is_enum, constant, pin, edge, range) = cur_scalar?;
        if pin && bit.is_some() {
            return None;
        }
        Some(ResolvedCell {
            addr,
            scalar,
            capacity,
            is_enum,
            constant,
            hidden: root.hidden,
            inside: true,
            pin,
            edge,
            bit,
            location: None,
            range,
            is_config: false,
        })
    }

    fn resolve_owner_path(
        &self,
        name: &str,
        allow_inside: bool,
        allow_bit: bool,
        read_constant: bool,
    ) -> Option<ResolvedCell> {
        if name.starts_with('%') {
            let key = canonical_address(name).unwrap_or_else(|| name.to_ascii_uppercase());
            if let Some(&(pou_tag, field_idx, base)) = self.located.get(&key) {
                let pou = self.pou_by_tag(pou_tag)?;
                let rec = pou.record_kind.get(&self.image);
                let f = &rec.fields[field_idx];
                if !read_constant && f.constant {
                    return None;
                }
                return Some(ResolvedCell {
                    addr: base + f.offset,
                    scalar: f.scalar?,
                    capacity: f.capacity,
                    is_enum: f.is_enum,
                    constant: f.constant,
                    hidden: false,
                    inside: false,
                    pin: false,
                    edge: false,
                    bit: None,
                    location: f.location.clone(),
                    range: self.field_range(rec, f),
                    is_config: false,
                });
            }
        }
        if self.image.schedule.is_some() {
            if let Some((inst_name, rest)) = name.split_once('.')
                && let Some(&idx) = self.instances_by_key.get(&inst_name.to_ascii_uppercase())
            {
                let inst = &self.instances[idx];
                if !inst.aliases.is_empty()
                    && let Some(gpou) = &self.globals_pou
                {
                    let end = rest.find(['.', '[']).unwrap_or(rest.len());
                    if let Some(target) = inst.aliases.get(&rest[..end].to_ascii_uppercase()) {
                        let redirected = format!("{target}{}", &rest[end..]);
                        return self.resolve_in_pou(
                            gpou,
                            &redirected,
                            allow_inside,
                            allow_bit,
                            read_constant,
                        );
                    }
                }
                return self.resolve_in_pou(&inst.pou, rest, allow_inside, allow_bit, read_constant);
            }
            if let Some(gpou) = &self.globals_pou {
                return self.resolve_in_pou(gpou, name, allow_inside, allow_bit, read_constant);
            }
            None
        } else {
            if let Some(mpou) = &self.main_pou
                && let Some(hit) =
                    self.resolve_in_pou(mpou, name, allow_inside, allow_bit, read_constant)
            {
                return Some(hit);
            }
            if let Some(gpou) = &self.globals_pou {
                return self.resolve_in_pou(gpou, name, allow_inside, allow_bit, read_constant);
            }
            None
        }
    }

    fn resolve_any(
        &self,
        name: &str,
        allow_inside: bool,
        allow_bit: bool,
        read_constant: bool,
    ) -> Option<ResolvedCell> {
        if let Some(cfg) = self.config.lookup(name) {
            if !read_constant && cfg.constant {
                return None;
            }
            let target = self.resolve_owner_path(&cfg.target_path, true, false, true)?;
            return Some(ResolvedCell {
                addr: target.addr,
                scalar: cfg.scalar,
                capacity: if cfg.capacity > 0 {
                    cfg.capacity
                } else {
                    target.capacity
                },
                is_enum: target.is_enum,
                constant: cfg.constant,
                hidden: false,
                inside: false,
                pin: false,
                edge: false,
                bit: None,
                location: cfg.location.or(target.location),
                range: cfg.range.or(target.range),
                is_config: true,
            });
        }
        // Check bit selector on a VAR_ACCESS / VAR_CONFIG alias (e.g. `Gain.0`).
        if allow_bit
            && let Some((parent, digits)) = name.rsplit_once('.')
            && !digits.is_empty()
            && digits.bytes().all(|c| c.is_ascii_digit())
            && let Some(cfg) = self.config.lookup(parent)
        {
            if !read_constant && cfg.constant {
                return None;
            }
            let target = self.resolve_owner_path(&cfg.target_path, true, false, true)?;
            if !target.is_enum && is_int(cfg.scalar) {
                let b = digits.parse::<u32>().ok()?;
                if b < scalar_size(cfg.scalar, 0) * 8 {
                    return Some(ResolvedCell {
                        addr: target.addr,
                        scalar: cfg.scalar,
                        capacity: 0,
                        is_enum: false,
                        constant: cfg.constant,
                        hidden: false,
                        inside: false,
                        pin: false,
                        edge: false,
                        bit: Some(b),
                        location: cfg.location.or(target.location),
                        range: None,
                        is_config: true,
                    });
                }
            }
        }
        self.resolve_owner_path(name, allow_inside, allow_bit, read_constant)
    }

    fn collect_pou_entries(
        &self,
        pou: &PouIndex,
        prefix: &str,
        max_array: usize,
        blocks: bool,
        leaves_out: &mut Vec<(String, u32, u8, Scalar, bool)>,
        ranges_out: Option<&mut Vec<WatchRange>>,
    ) {
        let record = pou.record_kind.get(&self.image);
        let proj = project_record(&self.image, record, pou.base, prefix);
        if blocks {
            for (idx, f) in record.fields.iter().enumerate() {
                if is_private_slot(f) {
                    continue;
                }
                if proj.outputs[idx]
                    && let Some(s) = f.scalar
                {
                    leaves_out.push((
                        format!("{prefix}{}", f.name),
                        pou.base + f.offset,
                        watch_kind(s),
                        s,
                        f.is_enum,
                    ));
                }
                if f.compiled_name {
                    continue;
                }
                if let Some(kind) = f.standard
                    && let Some(pins) = standard_records::pins(kind)
                    && let Some(offsets) = standard_records::offsets(kind)
                {
                    for (&(pname, scalar, dir), off) in pins.iter().zip(offsets) {
                        if dir == 2 {
                            leaves_out.push((
                                format!("{prefix}{}.{pname}", f.name),
                                pou.base + f.offset + off,
                                watch_kind(scalar),
                                scalar,
                                false,
                            ));
                        }
                    }
                } else if let Some(b_idx) = f.block
                    && let Some(brec) = self.image.blocks.get(b_idx)
                {
                    for m in &brec.fields {
                        if m.hidden
                            || m.section != 2
                            || (m.compiled_name && m.name.contains(['.', '[']))
                        {
                            continue;
                        }
                        if let Some(s) = m.scalar {
                            leaves_out.push((
                                format!("{prefix}{}.{}", f.name, m.name),
                                pou.base + f.offset + m.offset,
                                watch_kind(s),
                                s,
                                m.is_enum,
                            ));
                        }
                    }
                }
            }
            return;
        }
        let mut ranges_out = ranges_out;
        if let Some(r) = ranges_out.as_deref_mut() {
            r.extend(proj.ranges);
        }
        for (idx, f) in record.fields.iter().enumerate() {
            if is_private_slot(f)
                || proj.members[idx]
                || (max_array == WATCH_ARRAY_MAX && proj.omitted[idx])
            {
                continue;
            }
            if let Some((root, bshape)) = self.image.bulk_shape(f) {
                let key = format!("{prefix}{root}");
                if let Some(r) = ranges_out.as_deref_mut() {
                    walk_bulk_leaves(&bshape, &key, pou.base + f.offset, max_array, leaves_out, Some(r));
                } else {
                    walk_bulk_leaves(&bshape, &key, pou.base + f.offset, max_array, leaves_out, None);
                }
            } else if let Some(s) = f.scalar {
                leaves_out.push((
                    format!("{prefix}{}", f.name),
                    pou.base + f.offset,
                    watch_kind(s),
                    s,
                    f.is_enum,
                ));
            } else if let Some(kind) = f.standard {
                if let Some(r) = ranges_out.as_deref_mut()
                    && let Some(shape) = standard_watch_shape(kind)
                {
                    r.push(WatchRange {
                        key: format!("{prefix}{}", f.name),
                        addr: pou.base + f.offset,
                        shape,
                    });
                }
            } else if let Some(b_idx) = f.block {
                if let Some(r) = ranges_out.as_deref_mut()
                    && let Some(shape) = user_fb_watch_shape(&self.image, b_idx)
                {
                    r.push(WatchRange {
                        key: format!("{prefix}{}", f.name),
                        addr: pou.base + f.offset,
                        shape,
                    });
                }
            }
        }
    }

    fn build_plan(&self, max_array: usize, include_ranges: bool) -> (Vec<(String, u32, u8, Scalar, bool)>, Vec<WatchRange>) {
        // Order: globals, instances/main (scalars), then globals, instances/main (blocks), then VAR_ACCESS aliases.
        // Duplicate keys keep their first position and take the last address (pou.ts planWatch).
        let mut keys_list: Vec<(String, u32, u8, Scalar, bool)> = Vec::new();
        let mut key_pos: HashMap<String, usize> = HashMap::new();
        let mut push_entries = |entries: Vec<(String, u32, u8, Scalar, bool)>| {
            for item in entries {
                if let Some(&pos) = key_pos.get(&item.0) {
                    keys_list[pos] = item;
                } else {
                    key_pos.insert(item.0.clone(), keys_list.len());
                    keys_list.push(item);
                }
            }
        };
        let mut range_order: Vec<Option<WatchRange>> = Vec::new();
        let mut range_by_upper: HashMap<String, usize> = HashMap::new();
        let mut earlier: Vec<(&PouIndex, String)> = Vec::new();
        let variable_of = |key: &str, prefix: &str| -> String {
            let tail = &key[prefix.len()..];
            let end = tail.find(['.', '[']).unwrap_or(tail.len());
            tail[..end].to_ascii_uppercase()
        };

        let mut steps: Vec<(&PouIndex, String, bool)> = Vec::new();
        if self.image.schedule.is_some() {
            if let Some(g) = &self.globals_pou {
                steps.push((g, String::new(), false));
            }
            for inst in &self.instances {
                if !inst.untyped {
                    steps.push((&inst.pou, format!("{}.", inst.name), false));
                }
            }
            if let Some(g) = &self.globals_pou {
                steps.push((g, String::new(), true));
            }
            for inst in &self.instances {
                if !inst.untyped {
                    steps.push((&inst.pou, format!("{}.", inst.name), true));
                }
            }
        } else {
            if let Some(g) = &self.globals_pou {
                steps.push((g, String::new(), false));
            }
            if let Some(m) = &self.main_pou {
                steps.push((m, String::new(), false));
            }
            if let Some(g) = &self.globals_pou {
                steps.push((g, String::new(), true));
            }
            if let Some(m) = &self.main_pou {
                steps.push((m, String::new(), true));
            }
        }

        for (pou, prefix, blocks) in steps {
            let mut entries = Vec::new();
            let mut found_ranges = Vec::new();
            self.collect_pou_entries(
                pou,
                &prefix,
                max_array,
                blocks,
                &mut entries,
                (include_ranges && !blocks).then_some(&mut found_ranges),
            );
            push_entries(entries);
            if include_ranges && !blocks {
                let mut replaced = HashSet::new();
                if earlier.iter().any(|(_, p)| p == &prefix) {
                    for slot in &mut range_order {
                        if let Some(r) = slot
                            && r.key.starts_with(&prefix)
                        {
                            let var = variable_of(&r.key, &prefix);
                            if pou.declares_roots.contains(&var) {
                                range_by_upper.remove(&r.key.to_ascii_uppercase());
                                replaced.insert(var);
                                *slot = None;
                            }
                        }
                    }
                }
                for r in found_ranges {
                    let var = variable_of(&r.key, &prefix);
                    let shadowed_by_earlier = !replaced.contains(&var)
                        && earlier
                            .iter()
                            .any(|(ep, epref)| epref == &prefix && ep.declares_roots.contains(&var));
                    if !shadowed_by_earlier {
                        let ukey = r.key.to_ascii_uppercase();
                        if let Some(&idx) = range_by_upper.get(&ukey) {
                            range_order[idx] = Some(r);
                        } else {
                            range_by_upper.insert(ukey, range_order.len());
                            range_order.push(Some(r));
                        }
                    }
                }
                earlier.push((pou, prefix));
            }
        }

        // VAR_ACCESS aliases
        for (alias, binding) in &self.config.aliases {
            if let Some(target) = self.resolve_owner_path(&binding.target_path, true, false, true) {
                push_entries(vec![(
                    alias.clone(),
                    target.addr,
                    watch_kind(binding.scalar),
                    binding.scalar,
                    target.is_enum,
                )]);
            }
        }
        if max_array == usize::MAX {
            for large in self.config.large.values() {
                let mut extra = Vec::new();
                visit_config_shape(
                    &large.shape,
                    &large.prefix,
                    usize::MAX,
                    &mut |suffix, scalar, _| {
                        let full_alias = format!("{}{suffix}", large.alias);
                        let full_target = format!("{}{suffix}", large.target);
                        if let Some(target) = self.resolve_owner_path(&full_target, true, false, true)
                        {
                            extra.push((
                                full_alias,
                                target.addr,
                                watch_kind(scalar),
                                scalar,
                                target.is_enum,
                            ));
                        }
                    },
                    &mut |_, _| {},
                );
                push_entries(extra);
            }
        } else if include_ranges {
            for (alias, target) in &self.config.alias_ranges {
                if let Some(&idx) = range_by_upper.get(&target.to_ascii_uppercase())
                    && let Some(r) = range_order[idx].clone()
                {
                    let mut aliased = r;
                    aliased.key = alias.clone();
                    let ukey = alias.to_ascii_uppercase();
                    if let Some(&old) = range_by_upper.get(&ukey) {
                        range_order[old] = Some(aliased);
                    } else {
                        range_by_upper.insert(ukey, range_order.len());
                        range_order.push(Some(aliased));
                    }
                }
            }
        }

        let ranges = range_order.into_iter().flatten().collect();
        (keys_list, ranges)
    }

    fn encode_binary_plan(
        entries: &[(String, u32, u8, Scalar, bool)],
        ranges: &[WatchRange],
    ) -> Vec<u8> {
        let n = entries.len();
        let mut keys_bytes = Vec::with_capacity(n * 12);
        for (i, (k, _, _, _, _)) in entries.iter().enumerate() {
            if i > 0 {
                keys_bytes.push(0);
            }
            keys_bytes.extend_from_slice(k.as_bytes());
        }
        let mut ranges_json = Vec::new();
        if !ranges.is_empty() {
            let mut j = JsonOut::with_capacity(ranges.len() * 64);
            j.ch('[');
            for (i, r) in ranges.iter().enumerate() {
                if i > 0 {
                    j.ch(',');
                }
                r.write_json(&mut j);
            }
            j.ch(']');
            ranges_json = j.into_bytes();
        }
        let mut buf = Vec::with_capacity(8 + n * 5 + keys_bytes.len() + ranges_json.len());
        buf.extend((n as u32).to_le_bytes());
        for (_, addr, _, _, _) in entries {
            buf.extend(addr.to_le_bytes());
        }
        for (_, _, kind, _, _) in entries {
            buf.push(*kind);
        }
        buf.extend((keys_bytes.len() as u32).to_le_bytes());
        buf.extend_from_slice(&keys_bytes);
        buf.extend_from_slice(&ranges_json);
        buf
    }

    pub fn watch_plan_bytes(&self) -> Vec<u8> {
        let (entries, ranges) = self.build_plan(WATCH_ARRAY_MAX, true);
        Self::encode_binary_plan(&entries, &ranges)
    }

    pub fn memory_plan_bytes(&self) -> Vec<u8> {
        let (entries, _) = self.build_plan(usize::MAX, false);
        Self::encode_binary_plan(&entries, &[])
    }

    fn collect_deep_record(
        &self,
        record: &Record,
        base: u32,
        prefix: &str,
        out: &mut Vec<(String, u32, u8, Scalar, bool)>,
    ) {
        for f in &record.fields {
            if is_private_slot(f) {
                continue;
            }
            let addr = base + f.offset;
            if let Some((root, bshape)) = self.image.bulk_shape(f) {
                walk_bulk_leaves(&bshape, &format!("{prefix}{root}"), addr, usize::MAX, out, None);
            } else if let Some(s) = f.scalar {
                out.push((
                    format!("{prefix}{}", f.name),
                    addr,
                    watch_kind(s),
                    s,
                    f.is_enum,
                ));
            } else if let Some(kind) = f.standard {
                if let Some(pins) = standard_records::pins(kind)
                    && let Some(offsets) = standard_records::offsets(kind)
                {
                    for (&(pname, scalar, dir), off) in pins.iter().zip(offsets) {
                        if dir == 2 {
                            out.push((
                                format!("{prefix}{}.{pname}", f.name),
                                addr + off,
                                watch_kind(scalar),
                                scalar,
                                false,
                            ));
                        }
                    }
                }
            } else if let Some(b_idx) = f.block
                && let Some(brec) = self.image.blocks.get(b_idx)
            {
                self.collect_deep_record(brec, addr, &format!("{prefix}{}.", f.name), out);
            }
        }
    }

    pub fn deep_plan_bytes(&self) -> Vec<u8> {
        let mut entries = Vec::new();
        let mut key_pos: HashMap<String, usize> = HashMap::new();
        let mut push = |list: Vec<(String, u32, u8, Scalar, bool)>| {
            for item in list {
                if let Some(&pos) = key_pos.get(&item.0) {
                    entries[pos] = item;
                } else {
                    key_pos.insert(item.0.clone(), entries.len());
                    entries.push(item);
                }
            }
        };
        let mut tmp = Vec::new();
        self.collect_deep_record(&self.image.globals, GUARD_BYTES, "", &mut tmp);
        push(std::mem::take(&mut tmp));
        if self.image.schedule.is_some() {
            for inst in &self.instances {
                if !inst.untyped {
                    let rec = inst.pou.record_kind.get(&self.image);
                    self.collect_deep_record(rec, inst.pou.base, &format!("{}.", inst.name), &mut tmp);
                    push(std::mem::take(&mut tmp));
                }
            }
        } else {
            self.collect_deep_record(&self.image.main, self.image.base, "", &mut tmp);
            push(tmp);
        }
        Self::encode_binary_plan(&entries, &[])
    }

    pub fn memory_types_bytes(&self, include_deep: bool) -> Vec<u8> {
        let (entries, _) = self.build_plan(usize::MAX, false);
        let mut out = JsonOut::with_capacity(entries.len() * 16 + 2);
        let mut seen = HashSet::with_capacity(entries.len());
        out.ch('{');
        let mut first = true;
        for (k, _, _, scalar, is_enum) in &entries {
            if !first {
                out.ch(',');
            }
            first = false;
            out.key(k);
            out.str(if *is_enum { "ENUM" } else { scalar_name(*scalar) });
            if include_deep {
                seen.insert(k.clone());
            }
        }
        if include_deep {
            let mut deep = Vec::new();
            self.collect_deep_record(&self.image.globals, GUARD_BYTES, "", &mut deep);
            if self.image.schedule.is_some() {
                for inst in &self.instances {
                    if !inst.untyped {
                        let rec = inst.pou.record_kind.get(&self.image);
                        self.collect_deep_record(
                            rec,
                            inst.pou.base,
                            &format!("{}.", inst.name),
                            &mut deep,
                        );
                    }
                }
            } else {
                self.collect_deep_record(&self.image.main, self.image.base, "", &mut deep);
            }
            for (k, _, _, scalar, is_enum) in deep {
                if seen.insert(k.clone()) {
                    if !first {
                        out.ch(',');
                    }
                    first = false;
                    out.key(&k);
                    out.str(if is_enum { "ENUM" } else { scalar_name(scalar) });
                }
            }
        }
        out.ch('}');
        out.into_bytes()
    }

    fn write_scalar_json(arena: &[u8], addr: u32, scalar: Scalar, cap: u16, out: &mut JsonOut) {
        let at = addr as usize;
        if is_string(scalar) {
            let slot = TextSlot {
                offset: addr,
                scalar,
                capacity: cap,
            };
            out.str(&slot.read(arena));
            return;
        }
        match scalar {
            Scalar::Bool => out.bool(arena.get(at).copied().unwrap_or(0) != 0),
            Scalar::Sint => out.i64(i64::from(arena.get(at).copied().unwrap_or(0) as i8)),
            Scalar::Usint | Scalar::Byte => out.u32(u32::from(arena.get(at).copied().unwrap_or(0))),
            Scalar::Int => {
                let v = arena
                    .get(at..at + 2)
                    .map_or(0, |b| i16::from_le_bytes([b[0], b[1]]));
                out.i64(i64::from(v));
            }
            Scalar::Uint | Scalar::Word => {
                let v = arena
                    .get(at..at + 2)
                    .map_or(0, |b| u16::from_le_bytes([b[0], b[1]]));
                out.u32(u32::from(v));
            }
            Scalar::Dint => {
                let v = arena
                    .get(at..at + 4)
                    .map_or(0, |b| i32::from_le_bytes(b.try_into().unwrap()));
                out.i64(i64::from(v));
            }
            Scalar::Udint | Scalar::Dword => {
                let v = arena
                    .get(at..at + 4)
                    .map_or(0, |b| u32::from_le_bytes(b.try_into().unwrap()));
                out.u32(v);
            }
            Scalar::Real => {
                let v = arena
                    .get(at..at + 4)
                    .map_or(0.0, |b| f32::from_le_bytes(b.try_into().unwrap()));
                let mut buf = ryu_js::Buffer::new();
                if v.is_finite() {
                    out.raw(buf.format_finite(f64::from(v)));
                } else {
                    out.null();
                }
            }
            Scalar::Lreal | Scalar::Time | Scalar::Date | Scalar::Tod | Scalar::Dt => {
                let v = arena
                    .get(at..at + 8)
                    .map_or(0.0, |b| f64::from_le_bytes(b.try_into().unwrap()));
                let mut buf = ryu_js::Buffer::new();
                if v.is_finite() {
                    out.raw(buf.format_finite(v));
                } else {
                    out.null();
                }
            }
            Scalar::Ulint | Scalar::Lword => {
                let v = arena
                    .get(at..at + 8)
                    .map_or(0, |b| u64::from_le_bytes(b.try_into().unwrap()));
                if i128::from(v) <= MAX_SAFE_INT {
                    out.i64(v as i64);
                } else {
                    out.str(&v.to_string());
                }
            }
            _ => {
                let v = arena
                    .get(at..at + 8)
                    .map_or(0, |b| i64::from_le_bytes(b.try_into().unwrap()));
                if i128::from(v).abs() <= MAX_SAFE_INT {
                    out.i64(v);
                } else {
                    out.str(&v.to_string());
                }
            }
        }
    }

    fn collect_block_states(
        &self,
        arena: &[u8],
        record: &Record,
        base: u32,
        prefix: &str,
        out: &mut JsonOut,
        first: &mut bool,
    ) {
        for f in &record.fields {
            if is_private_slot(f) {
                continue;
            }
            let addr = base + f.offset;
            if let Some(kind) = f.standard {
                let Some(bname) = standard_records::name(kind) else {
                    continue;
                };
                let Some(pins) = standard_records::pins(kind) else {
                    continue;
                };
                let Some(offsets) = standard_records::offsets(kind) else {
                    continue;
                };
                if !*first {
                    out.ch(',');
                }
                *first = false;
                out.key(&format!("{prefix}{}", f.name));
                out.raw("{\"block\":");
                out.str(bname);
                out.raw(",\"kept\":{");
                let mut kf = true;
                for (&(pname, scalar, dir), &off) in pins.iter().zip(&offsets) {
                    if dir != 1 {
                        continue;
                    }
                    if !kf {
                        out.ch(',');
                    }
                    kf = false;
                    out.key(pname);
                    Self::write_scalar_json(arena, addr + off, scalar, 0, out);
                }
                out.raw("},\"state\":{");
                let mut sf = true;
                for (i, (&(_, scalar, dir), &off)) in pins.iter().zip(&offsets).enumerate() {
                    if dir != 0 {
                        continue;
                    }
                    let sname = standard_records::state_field_name(kind, i);
                    if sname.is_empty() {
                        continue;
                    }
                    if !sf {
                        out.ch(',');
                    }
                    sf = false;
                    out.key(sname);
                    Self::write_scalar_json(arena, addr + off, scalar, 0, out);
                }
                out.raw("}}");
            } else if let Some(b_idx) = f.block
                && let Some(brec) = self.image.blocks.get(b_idx)
            {
                self.collect_block_states(
                    arena,
                    brec,
                    addr,
                    &format!("{prefix}{}.", f.name),
                    out,
                    first,
                );
            }
        }
    }

    pub fn block_state_bytes(&self) -> Vec<u8> {
        let mut arena = vec![0u8; self.image.initial.len()];
        direct::read_arena(self.ctrl_id, 0, &mut arena);
        let mut out = JsonOut::with_capacity(256);
        out.ch('{');
        let mut first = true;
        self.collect_block_states(&arena, &self.image.globals, GUARD_BYTES, "", &mut out, &mut first);
        if self.image.schedule.is_some() {
            for inst in &self.instances {
                if !inst.untyped {
                    let rec = inst.pou.record_kind.get(&self.image);
                    self.collect_block_states(
                        &arena,
                        rec,
                        inst.pou.base,
                        &format!("{}.", inst.name),
                        &mut out,
                        &mut first,
                    );
                }
            }
        } else {
            self.collect_block_states(&arena, &self.image.main, self.image.base, "", &mut out, &mut first);
        }
        out.ch('}');
        out.into_bytes()
    }

    fn write_range_json(r: &RangeInfo, out: &mut JsonOut) {
        out.raw("{\"name\":");
        out.str(&r.name);
        out.raw(",\"lo\":");
        if r.lo.abs() <= MAX_SAFE_INT {
            out.i64(r.lo as i64);
        } else {
            out.str(&r.lo.to_string());
        }
        out.raw(",\"hi\":");
        if r.hi.abs() <= MAX_SAFE_INT {
            out.i64(r.hi as i64);
        } else {
            out.str(&r.hi.to_string());
        }
        out.raw(",\"pos\":{\"offset\":");
        out.u32(r.pos.0);
        out.raw(",\"line\":");
        out.u32(r.pos.1);
        out.raw(",\"col\":");
        out.u32(r.pos.2);
        out.ch('}');
        if let Some(exact) = &r.exact_at {
            out.raw(",\"exactAt\":");
            out.str(exact);
        }
        out.ch('}');
    }

    pub fn port_descriptor_bytes(&self, name: &str) -> Vec<u8> {
        let Some(cell) = self.resolve_any(name, false, true, true) else {
            return Vec::new();
        };
        let mut out = JsonOut::with_capacity(128);
        out.raw("{\"addr\":");
        out.u32(cell.addr);
        out.raw(",\"scalar\":");
        out.str(scalar_name(cell.scalar));
        out.raw(",\"kind\":");
        out.u32(u32::from(watch_kind(cell.scalar)));
        out.raw(",\"cap\":");
        out.u32(u32::from(cell.capacity));
        out.raw(",\"size\":");
        out.u32(scalar_size(cell.scalar, cell.capacity));
        out.raw(",\"isEnum\":");
        out.bool(cell.is_enum);
        out.raw(",\"writes\":");
        out.bool(!cell.constant);
        out.raw(",\"isConfig\":");
        out.bool(cell.is_config);
        if let Some(bit) = cell.bit {
            out.raw(",\"bit\":");
            out.u32(bit);
        }
        if let Some(loc) = &cell.location {
            out.raw(",\"location\":");
            out.str(loc);
        }
        if let Some(r) = &cell.range {
            out.raw(",\"range\":");
            Self::write_range_json(r, &mut out);
        }
        out.ch('}');
        out.into_bytes()
    }

    pub fn var_info_bytes(&self, name: &str) -> Vec<u8> {
        let Some(cell) = self.resolve_any(name, false, false, true) else {
            return Vec::new();
        };
        if cell.hidden {
            return Vec::new();
        }
        let mut out = JsonOut::with_capacity(96);
        out.raw("{\"type\":");
        out.str(if cell.is_enum {
            "ENUM"
        } else {
            scalar_name(cell.scalar)
        });
        out.raw(",\"constant\":");
        out.bool(cell.constant);
        if let Some(loc) = &cell.location {
            out.raw(",\"location\":");
            out.str(loc);
        }
        if let Some(r) = &cell.range {
            out.raw(",\"range\":");
            Self::write_range_json(r, &mut out);
        }
        out.ch('}');
        out.into_bytes()
    }

    pub fn held_pin_info_bytes(&self, name: &str) -> Vec<u8> {
        let Some(cell) = self.resolve_any(name, true, false, false) else {
            return Vec::new();
        };
        if !cell.inside || cell.is_enum {
            return Vec::new();
        }
        let mut out = JsonOut::with_capacity(96);
        out.raw("{\"type\":");
        out.str(scalar_name(cell.scalar));
        out.raw(",\"constant\":false");
        if let Some(r) = &cell.range {
            out.raw(",\"range\":");
            Self::write_range_json(r, &mut out);
        }
        out.ch('}');
        out.into_bytes()
    }

    pub fn shared_watch_keys_bytes(&self) -> Vec<u8> {
        let mut keys = Vec::new();
        let mut seen = HashSet::new();
        if let Some(gpou) = &self.globals_pou {
            let mut entries = Vec::new();
            self.collect_pou_entries(gpou, "", WATCH_ARRAY_MAX, false, &mut entries, None);
            self.collect_pou_entries(gpou, "", WATCH_ARRAY_MAX, true, &mut entries, None);
            for (k, _, _, _, _) in entries {
                if seen.insert(k.clone()) {
                    keys.push(k);
                }
            }
        }
        for (alias, _) in &self.config.aliases {
            if seen.insert(alias.clone()) {
                keys.push(alias.clone());
            }
        }
        let mut out = JsonOut::with_capacity(keys.len() * 12 + 2);
        out.str_list(&keys);
        out.into_bytes()
    }

    pub fn instance_declares(&self, name: &str) -> bool {
        let Some((inst_name, rest)) = name.split_once('.') else {
            return false;
        };
        let Some(&idx) = self.instances_by_key.get(&inst_name.to_ascii_uppercase()) else {
            return false;
        };
        let inst = &self.instances[idx];
        let end = rest.find(['.', '[']).unwrap_or(rest.len());
        let head = &rest[..end];
        if !inst.aliases.is_empty()
            && let Some(gpou) = &self.globals_pou
            && let Some(target) = inst.aliases.get(&head.to_ascii_uppercase())
        {
            let tend = target.find(['.', '[']).unwrap_or(target.len());
            return gpou
                .declares_roots
                .contains(&target[..tend].to_ascii_uppercase());
        }
        inst.pou.declares_roots.contains(&head.to_ascii_uppercase())
    }

    pub fn poke(&self, input: &[u8]) -> Vec<u8> {
        let Some(val) = parse_json(input) else {
            return vec![0];
        };
        let Some(name) = val.get_str("name") else {
            return vec![0];
        };
        let Some(v) = val.get("value") else {
            return vec![0];
        };
        let allow_block_text = val.get_bool("text").unwrap_or(false);
        let Some(cell) = self.resolve_any(name, true, true, false) else {
            return vec![0];
        };
        if !cell.inside || cell.edge || cell.constant {
            return vec![0];
        }
        if is_string(cell.scalar) {
            if !allow_block_text {
                return vec![0];
            }
            let Some(text) = v.as_str() else {
                return vec![0];
            };
            let len = scalar_size(cell.scalar, cell.capacity) as usize;
            let mut buf = vec![0u8; len];
            let slot = TextSlot {
                offset: 0,
                scalar: cell.scalar,
                capacity: cell.capacity,
            };
            slot.write(&mut buf, text);
            direct::write_arena(self.ctrl_id, cell.addr, &buf);
            return vec![1];
        }
        let Some((_, _, bits)) = coerce_hold_value(cell.scalar, cell.is_enum, cell.bit, v) else {
            return vec![0];
        };
        if let Some(bit) = cell.bit {
            let byte_off = cell.addr + bit / 8;
            let mut b = [0u8; 1];
            direct::read_arena(self.ctrl_id, byte_off, &mut b);
            let mask = 1u8 << (bit & 7);
            if bits != 0 {
                b[0] |= mask;
            } else {
                b[0] &= !mask;
            }
            direct::write_arena(self.ctrl_id, byte_off, &b);
            return vec![1];
        }
        let size = scalar_size(cell.scalar, 0) as usize;
        let bytes = bits.to_le_bytes();
        direct::write_arena(self.ctrl_id, cell.addr, &bytes[..size]);
        vec![1]
    }

    pub fn hold(&mut self, compiler: &Compiler, input: &[u8]) -> Result<Vec<u8>, String> {
        let Some(val) = parse_json(input) else {
            return Err("Invalid forces payload".into());
        };
        let Some(entries) = val.as_obj() else {
            return Err("Invalid forces object".into());
        };
        let mut rows: Vec<[u32; 4]> = Vec::new();
        let mut accepted: Vec<String> = Vec::new();
        for (name, v) in entries {
            let Some(cell) = self.resolve_any(name, true, true, false) else {
                continue;
            };
            if cell.constant {
                continue;
            }
            let Some((wide, num_val, raw_bits)) =
                coerce_hold_value(cell.scalar, cell.is_enum, cell.bit, v)
            else {
                continue;
            };
            if let Some(bit) = cell.bit {
                if cell.pin || !(cell.scalar == Scalar::Bool || is_int(cell.scalar)) {
                    continue;
                }
                rows.push([cell.addr, 64 + bit, u32::from(raw_bits != 0), 0]);
                accepted.push(name.clone());
                continue;
            }
            let format = if cell.pin {
                if wide { 17 } else { 16 }
            } else {
                scalar_size(cell.scalar, 0)
            };
            let bits = if cell.pin && !wide {
                num_val.to_bits()
            } else {
                raw_bits
            };
            rows.push([cell.addr, format, bits as u32, (bits >> 32) as u32]);
            accepted.push(name.clone());
        }
        let active = !rows.is_empty();
        if active && !self.held_installed {
            let slot = self.force_slot;
            let held_img = compiler
                .compile_held(&self.source, [slot, slot + 1, slot + 2])
                .ok_or("Missing PLC force bodies")?;
            let dispatch = held_img.task_module();
            let mut slot_i = 0i32;
            for blk in &held_img.blocks {
                if direct::install_held_body(self.ctrl_id, slot_i, &blk.module) < 0 {
                    return Err("Cannot install PLC held block".into());
                }
                slot_i += 1;
            }
            if let Some(disp) = &dispatch {
                for rec in std::iter::once(&held_img.main).chain(&held_img.others) {
                    if direct::install_held_body(self.ctrl_id, slot_i, &rec.module) < 0 {
                        return Err("Cannot install PLC held entry".into());
                    }
                    slot_i += 1;
                }
                if direct::install_held_body(self.ctrl_id, -1, disp) < 0 {
                    return Err("Cannot install PLC held dispatcher".into());
                }
            } else if direct::install_held_body(self.ctrl_id, -1, &held_img.main.module) < 0 {
                return Err("Cannot install PLC held main".into());
            }
            self.held_installed = true;
        }
        if active || self.had_forces {
            let mut bytes = Vec::new();
            oip_runtime::plc::forces::emit(&rows, &mut bytes);
            if !direct::install_force_module(self.ctrl_id, self.force_slot, &bytes) {
                return Err("Cannot install PLC force bindings".into());
            }
            self.had_forces = active;
        }
        self.holding = active;
        direct::set_held(self.ctrl_id, active);
        let mut out = JsonOut::with_capacity(accepted.len() * 12 + 2);
        out.str_list(&accepted);
        Ok(out.into_bytes())
    }

    pub fn apply_held(&self) {
        if self.had_forces {
            direct::apply_held_forces(self.ctrl_id);
        }
    }

    pub fn restart(&mut self, warm: bool) {
        // Clear forces first.
        if self.holding || self.had_forces {
            let mut bytes = Vec::new();
            oip_runtime::plc::forces::emit(&[], &mut bytes);
            let _ = direct::install_force_module(self.ctrl_id, self.force_slot, &bytes);
            self.had_forces = false;
            self.holding = false;
            direct::set_held(self.ctrl_id, false);
        }
        self.timeline.reset();
        direct::clear_motion(self.ctrl_id);
        if warm {
            let ranges = retained_ranges(&self.image);
            if !ranges.is_empty() {
                let mut current = vec![0u8; self.image.initial.len()];
                direct::read_arena(self.ctrl_id, 0, &mut current);
                let mut next = self.image.initial.clone();
                for (from, to) in ranges {
                    let (a, b) = (from as usize, to as usize);
                    next[a..b].copy_from_slice(&current[a..b]);
                }
                direct::write_arena(self.ctrl_id, 0, &next);
                return;
            }
        }
        direct::write_arena(self.ctrl_id, 0, &self.image.initial);
    }

    pub fn state_layout_bytes(&self) -> Vec<u8> {
        if direct::is_motion_active(self.ctrl_id) {
            return Vec::new();
        }
        self.layout_sig
            .as_deref()
            .map(|s| s.as_bytes().to_vec())
            .unwrap_or_default()
    }

    pub fn clocks_bytes(&self) -> Vec<u8> {
        let cp = self.timeline.checkpoint();
        let mut out = Vec::with_capacity(cp.len() * 8);
        for &v in cp {
            out.extend(v.to_le_bytes());
        }
        out
    }

    pub fn restore_clocks(&mut self, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() % 8 != 0 {
            return Err("Invalid PLC task checkpoint".into());
        }
        let values: Vec<f64> = bytes
            .chunks_exact(8)
            .map(|c| f64::from_le_bytes(c.try_into().unwrap()))
            .collect();
        self.timeline.restore(&values).map_err(|e| e.to_owned())
    }

    pub fn capture_motion(&self) -> Vec<u8> {
        match direct::capture_motion_bytes(self.ctrl_id) {
            Some(bytes) => {
                let mut out = Vec::with_capacity(1 + bytes.len());
                out.push(1);
                out.extend_from_slice(&bytes);
                out
            }
            None => vec![0],
        }
    }

    pub fn restore_motion(&self, bytes: &[u8]) -> bool {
        direct::restore_motion_bytes(self.ctrl_id, bytes)
    }

    pub fn stage(&mut self, compiler: &mut Compiler, source: &[u16]) -> u32 {
        if self.holding
            || self.uses_motion
            || direct::is_motion_active(self.ctrl_id)
            || self.image.schedule.is_some()
            || self.image.is_lowered()
            || self.image.blocks.is_empty()
            || self.globals_pou.is_some()
        {
            return 0;
        }
        let Some(cur_sig) = &self.layout_sig else {
            return 0;
        };
        let Some(next_image) = compiler.compile(source) else {
            return 0;
        };
        if next_image.schedule.is_some()
            || next_image.is_lowered()
            || next_image.has_motion()
            || next_image.has_mixed_ladder()
            || next_image.blocks.len() != self.image.blocks.len()
        {
            return 0;
        }
        if &state_layout_signature(&next_image) != cur_sig {
            return 0;
        }
        self.stage_token = self.stage_token.wrapping_add(1).max(1);
        let token = self.stage_token;
        self.staged = Some((token, source.to_vec(), Arc::new(next_image)));
        token
    }

    pub fn commit_stage(&mut self, token: u32) -> bool {
        if self.holding || token == 0 || self.stage_token != token {
            return false;
        }
        let Some((tok, next_source, next_image)) = self.staged.take() else {
            return false;
        };
        if tok != token {
            return false;
        }
        for (i, blk) in next_image.blocks.iter().enumerate() {
            if blk.module != self.image.blocks[i].module
                && direct::install_plain(self.ctrl_id, i as i32, &blk.module) < 0
            {
                return false;
            }
        }
        if direct::install_plain(self.ctrl_id, -1, &next_image.main.module) < 0 {
            return false;
        }
        self.image = next_image;
        self.source = next_source;
        self.held_installed = false;
        true
    }

    pub fn task_ran(&self, index: usize) -> bool {
        self.timeline.ran(index)
    }

    fn run_task(&mut self, index: usize, dt: f64, release: u32) -> Result<(), Vec<u8>> {
        let high = if self.has_dispatch
            && release != 1
            && let Some(Some(off)) = self.triggers.get(index)
        {
            let mut b = [0u8; 1];
            direct::read_arena(self.ctrl_id, *off, &mut b);
            b[0] != 0
        } else {
            false
        };
        let Some(now) = self.timeline.release(index, dt, release, high) else {
            return Ok(());
        };
        let base = if self.has_dispatch { 0 } else { self.image.base };
        if !direct::release_in_place(self.ctrl_id, base, now, index as i32) {
            return Err(self.decode_fault());
        }
        Ok(())
    }

    pub fn scan(&mut self, dt: f64) -> Result<(), Vec<u8>> {
        if self.image.schedule.is_some() {
            let count = self.pass_order.len();
            for i in 0..count {
                let ti = self.pass_order[i];
                self.run_task(ti, dt, 0)?;
            }
            Ok(())
        } else {
            let now = self.timeline.release(0, dt, 0, false).unwrap_or(0.0);
            if !direct::release_in_place(self.ctrl_id, self.image.base, now, 0) {
                return Err(self.decode_fault());
            }
            Ok(())
        }
    }

    pub fn scan_task(&mut self, index: usize, dt: f64, release: u32) -> Result<(), Vec<u8>> {
        if self.image.schedule.is_none() {
            return Err(Self::error_json(
                "Error",
                0,
                "a program with no CONFIGURATION has no tasks; scan() runs it",
                None,
                None,
            ));
        }
        if index >= self.task_count {
            return Err(Self::error_json(
                "Error",
                0,
                &format!("no task {index}: this controller has {}", self.task_count),
                None,
                None,
            ));
        }
        self.run_task(index, dt, release)
    }

    fn error_json(
        cls: &str,
        code: u32,
        msg: &str,
        pos: Option<(u32, u32, u32)>,
        length: Option<u32>,
    ) -> Vec<u8> {
        let mut out = JsonOut::with_capacity(msg.len() + 64);
        out.raw("{\"cls\":");
        out.str(cls);
        if code != 0 {
            out.raw(",\"code\":");
            out.u32(code);
        }
        out.raw(",\"message\":");
        out.str(msg);
        if let Some((offset, line, col)) = pos {
            out.raw(",\"pos\":{\"offset\":");
            out.u32(offset);
            out.raw(",\"line\":");
            out.u32(line);
            out.raw(",\"col\":");
            out.u32(col);
            out.ch('}');
        }
        if let Some(len) = length {
            out.raw(",\"length\":");
            out.u32(len);
        }
        out.ch('}');
        out.into_bytes()
    }

    fn decode_fault(&self) -> Vec<u8> {
        let trap_msg = direct::read_trap(self.ctrl_id);
        let mut guard = [0u8; 8];
        direct::read_arena(self.ctrl_id, 0, &mut guard);
        let tag = u32::from_le_bytes(guard[..4].try_into().unwrap());
        let clear = [0u8; 8];
        if tag == 0 {
            direct::write_arena(self.ctrl_id, 0, &clear);
            return Self::error_json("Error", 0, &trap_msg, None, None);
        }
        let Some(kind) = (tag >> 16).checked_sub(0x5750) else {
            return Self::error_json("Error", 0, &trap_msg, None, None);
        };
        if !matches!(kind, 0..=23 | 30..=45) {
            return Self::error_json("Error", 0, &trap_msg, None, None);
        }
        let detail = u32::from_le_bytes(guard[4..8].try_into().unwrap());
        let is_wide_range = matches!(kind, 36 | 37 | 40 | 41);
        let mut wide_val: Option<u64> = None;
        let delta = if is_wide_range {
            if (detail as usize) + 12 > self.arena_bytes {
                return Self::error_json("Error", 0, &trap_msg, None, None);
            }
            let mut wbuf = [0u8; 12];
            direct::read_arena(self.ctrl_id, detail, &mut wbuf);
            wide_val = Some(u64::from_le_bytes(wbuf[..8].try_into().unwrap()));
            u32::from_le_bytes(wbuf[8..12].try_into().unwrap())
        } else if matches!(kind, 13 | 14 | 39) {
            detail & 65535
        } else if kind == 38 {
            detail & 0xffffff
        } else {
            detail
        };
        direct::write_arena(self.ctrl_id, 0, &clear);

        // Kind 44: configuration wire subrange check.
        if kind == 44
            && let Some(sched) = &self.image.schedule
        {
            for inst in &sched.instances {
                for conn in &inst.connections {
                    if conn.origin() == detail
                        && let Some((ty, lo, hi, rname)) = conn.range()
                        && let Some(off) = conn.wire_offset()
                    {
                        let mut vbuf = [0u8; 8];
                        let sz = if ty == Scalar::Int { 2 } else { 8 };
                        direct::read_arena(self.ctrl_id, off, &mut vbuf[..sz]);
                        let val_str = match ty {
                            Scalar::Int => i16::from_le_bytes([vbuf[0], vbuf[1]]).to_string(),
                            Scalar::Lint => i64::from_le_bytes(vbuf).to_string(),
                            Scalar::Ulint => u64::from_le_bytes(vbuf).to_string(),
                            _ => "0".into(),
                        };
                        let (raw_off, _, _) = conn.pos();
                        let mapped = self.image.original_offset(raw_off);
                        let (line, col) = line_col(&self.source, mapped as usize);
                        return Self::error_json(
                            "StError",
                            0,
                            &format!("{val_str} is outside {rname} ({lo}..{hi})"),
                            Some((mapped, line, col)),
                            None,
                        );
                    }
                }
            }
            return Self::error_json("Error", 0, &trap_msg, None, None);
        }

        let body = tag & 0xffff;
        let Some(fd) = self.image.fault_detail(body, delta, kind) else {
            return Self::error_json("Error", 0, &trap_msg, None, None);
        };
        let offset = fd.offset.min(self.source.len() as u32);
        let (line, col) = line_col(&self.source, offset as usize);
        let pos = Some((offset, line, col));

        // FAULT codes matching src/plc/faults.ts:
        // WATCHDOG = 1, ASSERTION = 2, SUBSCRIPT = 3, SYNC = 4
        match kind {
            0 => Self::error_json("StFault", 1, "FOR loop step is zero: it would never end", pos, None),
            1 => Self::error_json("StFault", 1, "FOR loop exceeded its iteration limit", pos, None),
            2 => Self::error_json("StFault", 1, "WHILE loop exceeded its iteration limit", pos, None),
            3 => Self::error_json("StFault", 1, "REPEAT loop exceeded its iteration limit", pos, None),
            4 => Self::error_json("StError", 0, "division by zero", pos, Some(1)),
            5 => Self::error_json("StError", 0, "MOD by zero", pos, Some(1)),
            6 => Self::error_json("StError", 0, "division by zero", pos, Some(3)),
            7 => Self::error_json(
                "StError",
                0,
                "TIME_OF_DAY before midnight: a TOD holds 00:00:00 up to 24:00:00",
                pos,
                None,
            ),
            8 => Self::error_json(
                "StError",
                0,
                "TIME_OF_DAY past midnight: a TOD holds 00:00:00 up to 24:00:00",
                pos,
                None,
            ),
            9 => Self::error_json(
                "StError",
                0,
                "DATE_AND_TIME before 1970-01-01, which a target's DT cannot hold",
                pos,
                None,
            ),
            10 => Self::error_json(
                "StError",
                0,
                "DATE_AND_TIME past 2106-02-07-06:28:15, which a target's DT cannot hold",
                pos,
                None,
            ),
            11 => Self::error_json(
                "StError",
                0,
                "a REF_TO that is NULL was dereferenced (give it a reference with REF() first)",
                pos,
                None,
            ),
            12 => Self::error_json(
                "StError",
                0,
                "a method was called through an interface that refers to no instance (assign it one first)",
                pos,
                None,
            ),
            15 => Self::error_json(
                "StFault",
                2,
                "ASSERT failed. The condition evaluated to FALSE.",
                pos,
                None,
            ),
            16 => Self::error_json(
                "StError",
                0,
                "method calls nested deeper than 64: a method that calls itself without end?",
                pos,
                None,
            ),
            17 => Self::error_json("StError", 0, "invalid character code", pos, None),
            18 => Self::error_json(
                "Error",
                0,
                "DATE_AND_TIME before 1970-01-01, which a target's DT cannot hold",
                pos,
                None,
            ),
            19 => Self::error_json(
                "Error",
                0,
                "DATE_AND_TIME past 2106-02-07-06:28:15, which a target's DT cannot hold",
                pos,
                None,
            ),
            20 => Self::error_json("StFault", 4, "Only the owning task can unlock a mutex.", pos, None),
            21 => Self::error_json(
                "StFault",
                4,
                "Another task owns this mutex. Use TRYLOCK to test for contention.",
                pos,
                None,
            ),
            22 => Self::error_json("StFault", 4, "Mutex lock count overflow.", pos, None),
            23 => Self::error_json(
                "StFault",
                4,
                "This semaphore is busy. Use TRY_ACQUIRE to test for contention.",
                pos,
                None,
            ),
            30 => Self::error_json("StError", 0, "LTOD before midnight", pos, None),
            31 => Self::error_json("StError", 0, "LTOD past midnight", pos, None),
            32 => Self::error_json("StError", 0, "LDT before 1970-01-01", pos, None),
            33 => Self::error_json("StError", 0, "LDT past 2262-04-11-23:47:16.854775807", pos, None),
            34 => Self::error_json("Error", 0, "duration does not fit in LTIME", pos, None),
            35 => Self::error_json("Error", 0, "LTIME needs a finite scale factor", pos, None),
            38 => {
                let msg = match detail >> 24 {
                    1 => "WSTRING needs an even number of bytes for UTF-16LE",
                    2 => "STRING cannot encode a NUL character in a zero-padded byte array",
                    3 => "WSTRING cannot encode a NUL character in a zero-padded byte array",
                    4 => "USTRING cannot encode a NUL character in a zero-padded byte array",
                    5 => "STRING contains a character outside Latin-1",
                    6 => "WSTRING contains an unpaired surrogate",
                    7 => "USTRING contains an unpaired surrogate",
                    8 => "invalid UTF-8 in byte array",
                    9 => "invalid UTF-16LE in byte array",
                    10 => "byte array has data following a NUL character",
                    _ => "invalid byte encoding",
                };
                Self::error_json("StError", 0, msg, pos, None)
            }
            39 => {
                let bk = fd.byte_kind.as_deref().unwrap_or("STRING");
                let cap = fd.byte_cap.as_deref().unwrap_or("fewer");
                let msg = format!("{bk} needs {} bytes, but the array holds {cap}", detail >> 16);
                Self::error_json("StError", 0, &msg, pos, None)
            }
            42 => Self::error_json("StError", 0, &trap_msg, pos, None),
            43 => Self::error_json("StFault", 3, "ARRAY[*] has no bound argument", pos, None),
            45 => Self::error_json(
                "StFault",
                1,
                "whole-array copies exceeded 64 MiB in one program invocation",
                pos,
                None,
            ),
            13 | 40 | 41 => {
                let label = if fd.is_dimension { "dimension" } else { "index" };
                let num_str = match (kind, wide_val) {
                    (40, Some(w)) => {
                        let mut b = ryu_js::Buffer::new();
                        b.format_finite(w as i64 as f64).to_owned()
                    }
                    (41, Some(w)) => {
                        let mut b = ryu_js::Buffer::new();
                        b.format_finite(w as f64).to_owned()
                    }
                    _ => ((detail as i32) >> 16).to_string(),
                };
                let suffix = fd
                    .interval
                    .as_deref()
                    .map_or(String::new(), |iv| format!(" [{iv}]"));
                Self::error_json(
                    "StFault",
                    3,
                    &format!("array {label} {num_str} out of bounds{suffix}"),
                    pos,
                    None,
                )
            }
            14 | 36 | 37 => {
                let val_str = match (kind, wide_val) {
                    (36, Some(w)) => (w as i64).to_string(),
                    (37, Some(w)) => w.to_string(),
                    _ => ((detail as i32) >> 16).to_string(),
                };
                let rname = fd.range_name.as_deref().unwrap_or("the declared range");
                let suffix = fd
                    .interval
                    .as_deref()
                    .map_or(String::new(), |iv| format!(" ({iv})"));
                Self::error_json(
                    "StError",
                    0,
                    &format!("{val_str} is outside {rname}{suffix}"),
                    pos,
                    None,
                )
            }
            _ => Self::error_json("Error", 0, &trap_msg, None, None),
        }
    }
}
