//! Connect parser records directly to the scalar checker and module writer.
//! The checker visits operators after their operands. The emitter visits
//! them first. Remember each type byte until the whole body checks.
use crate::{
    check,
    check::literals::integer_fits,
    emit, lexer,
    parser::{FLAGS, Kind, SHIFT, STMT},
    rules::Scalar,
    source::{duration, number},
    source_build::{Slot, word},
};
use std::collections::{HashMap, HashSet};

const BOOLEAN: u8 = 27;

#[path = "text_body.rs"]
mod text_body;

#[path = "calendar.rs"]
pub(crate) mod calendar;

#[path = "long_calendar.rs"]
pub(crate) mod long_calendar;

#[path = "numeric_source.rs"]
pub(crate) mod numeric;

// Standard function groups from standard.rs. MAX shares MIN's signature.
pub(crate) mod builtin {
    pub const MOVE: u8 = 1;
    pub const ABS: u8 = 2;
    pub const MIN: u8 = 3;
    pub const LIMIT: u8 = 4;
    pub const SEL: u8 = 5;
    pub const MAX: u8 = 6;
    pub const SQRT: u8 = 7;
    pub const MUX: u8 = 8;
    pub const TRUNC: u8 = 9;
    pub const SHL: u8 = 10;
    pub const SHR: u8 = 11;
    pub const ROL: u8 = 12;
    pub const ROR: u8 = 13;
    pub const FROM_BCD: u8 = 14;
    pub const TO_BCD: u8 = 15;
    pub const CONVERT: u8 = 16;
    pub const ROUND: u8 = 17;
    pub const POSITIVE: u8 = 18;
    pub const SUM: u8 = 21;
    pub const SUB: u8 = 22;
    pub const MUL: u8 = 23;
    pub const DIV: u8 = 24;
    pub const EQUAL: u8 = 25;
    pub const DIFFERENT: u8 = 26;
    pub const LESS: u8 = 27;
    pub const GREATER: u8 = 28;
    pub const AT_MOST: u8 = 29;
    pub const AT_LEAST: u8 = 30;
    pub const MATH: u8 = 31;
    pub const EXPT: u8 = 40;
    pub const VALID: u8 = 41;
    pub const VALID_BCD: u8 = 42;
    pub const PACK: u8 = 43;
    pub const UNPACK: u8 = 44;
    pub const WEEKDAY: u8 = 45;
    pub const FUNCTIONS: [&str; 10] = [
        "LN", "LOG", "EXP", "SIN", "COS", "TAN", "ASIN", "ACOS", "ATAN", "EXPT",
    ];
}

pub(crate) struct Context<'a> {
    pub scratch: &'a std::cell::Cell<u32>,
    pub slot: u32,
    pub origin: u32,
    pub source: &'a [u16],
    pub tokens: &'a [u32],
    pub tree: &'a [u32],
    pub scope: &'a HashMap<String, Slot>,
    pub globals: &'a HashMap<String, Slot>,
    pub calls: &'a HashMap<String, (u32, u32)>,
    pub global_calls: &'a HashMap<String, (u32, u32)>,
    pub global_ports: &'a HashMap<String, (Slot, u8)>,
    pub required: &'a HashMap<String, usize>,
    pub global_required: &'a HashMap<String, usize>,
    pub ports: &'a HashMap<String, (Slot, u8)>,
}

pub(crate) fn lower(
    checker: &mut check::Checker,
    starts: &[usize],
    ctx: Context<'_>,
) -> Option<Vec<u8>> {
    if starts.is_empty() {
        return Some(vec![1]);
    }
    let tree = ctx.tree;
    let mut body = Body {
        cursor: ctx.scratch.get(),
        temporaries: HashMap::new(),
        ctx,
        packet: vec![emit::SOURCE_BODY],
        code: Vec::new(),
        patches: Vec::new(),
        real_calls: HashMap::new(),
        positional: Default::default(),
        loops: Vec::new(),
    };
    let root = |start: usize| {
        let entry = *tree.get(start)?;
        if entry & FLAGS != STMT {
            return None;
        }
        let record = tree.get((entry & !FLAGS) as usize..)?;
        let record = record.get(..*record.get(3)? as usize)?;
        Some(record)
    };
    let mut count = 0;
    for &start in starts {
        let record = root(start)?;
        count += body.statement_count(record, record[1])?;
    }
    emit::uint(&mut body.packet, count);
    for &start in starts {
        let record = root(start)?;
        body.statement(record, record[1], 0)?;
    }
    let types = checker.check(&body.code);
    if types.len() != body.code.len() {
        if crate::diagnostics::capturing() {
            let src_text = String::from_utf16(body.ctx.source).unwrap_or_default();
            let got = body
                .code
                .windows(2)
                .find_map(|w| {
                    (w[1] == check::CONDITION)
                        .then(|| {
                            crate::rules::TYPES
                                .get(w[0] as usize)
                                .filter(|&&t| t != Scalar::Bool)
                        })
                        .flatten()
                })
                .or_else(|| {
                    body.code.iter().rev().find_map(|&op| {
                        crate::rules::TYPES
                            .get(op as usize)
                            .filter(|&&t| t != Scalar::Bool)
                    })
                })
                .map(|t| format!("{t:?}").to_ascii_uppercase())
                .unwrap_or_else(|| "incompatible type".into());
            let msg = if src_text.contains("LD_R") {
                format!("rung function result must be BOOL, got {got}")
            } else if src_text.contains("SFC_") {
                format!("SFC transition condition must be BOOL, got {got}")
            } else if src_text.contains("LD_")
                || body.ctx.scope.keys().any(|k| k.starts_with("OIP_FN_"))
            {
                format!("contact must be BOOL, got {got}")
            } else {
                format!("cannot assign {got}")
            };
            crate::diagnostics::record_span(0, 1, 1, 1, false, || msg);
        }
        return None;
    }
    body.patch(0, 0, &types)?;
    Some(body.packet)
}

type PinOrder<'a> = HashMap<&'a str, Vec<(u32, &'a str)>>;

struct Body<'a> {
    cursor: u32,
    temporaries: HashMap<u32, Slot>,
    ctx: Context<'a>,
    packet: Vec<u8>,
    code: Vec<u32>,
    patches: Vec<(usize, usize)>,
    // Result widths of nested literal calls stay open until the outer
    // expression is checked. SQRT(SQRT(2.0)) can need two LREAL results.
    real_calls: HashMap<usize, Vec<usize>>,
    positional: [std::cell::OnceCell<PinOrder<'a>>; 2],
    loops: Vec<Option<String>>,
}

fn list(record: &[u32], id: u32) -> Option<&[u32]> {
    let (&len, words) = record.get(id as usize..)?.split_first()?;
    words.get(..len as usize)
}

fn node(record: &[u32], id: u32) -> Option<(u32, usize)> {
    let header = *record.get(id as usize)?;
    let token = record[2] + (header & ((1 << SHIFT) - 1));
    Some((header >> SHIFT, token as usize))
}

fn integer(ty: Scalar) -> bool {
    ty.bits() || ty.number() && !matches!(ty, Scalar::Real | Scalar::Lreal)
}

// A 64-bit literal must never pass through f64. Untyped small literals
// retain their normal contextual type through the checker.
fn whole64(text: &str) -> Option<(Scalar, u64)> {
    use Scalar::*;
    let n = crate::source::whole(text)?;
    if n <= u32::MAX as u64 {
        return None;
    }
    Some((if n <= i64::MAX as u64 { Lint } else { Ulint }, n))
}

// (scalar tree tag, type checker operator class)
fn binary(op: &str) -> Option<(u8, u32)> {
    let (tag, class) = match op {
        "AND" | "&" => (10, 1),
        "OR" => (11, 1),
        "XOR" => (12, 1),
        "=" => (13, 0),
        "<>" => (14, 0),
        "<" => (15, 0),
        ">" => (16, 0),
        "<=" => (17, 0),
        ">=" => (18, 0),
        "+" => (19, 2),
        "-" => (20, 3),
        "*" => (21, 4),
        "/" => (emit::DIV_AT, 5),
        "MOD" => (emit::REM_AT, 6),
        _ => return None,
    };
    Some((tag, check::OP + class))
}

impl Body<'_> {
    fn finish_real(packet: &mut [u8], at: usize, ty: u8) -> Option<()> {
        packet[at] = ty;
        if ty == Scalar::Real as u8 && packet[at - 1] == emit::INTEGER {
            let bytes = &mut packet[at + 1..at + 9];
            let rounded = f64::from_le_bytes(bytes[..].try_into().ok()?) as f32;
            if !rounded.is_finite() {
                return None;
            }
            bytes.copy_from_slice(&f64::from(rounded).to_le_bytes());
        }
        Some(())
    }

    fn patch(&mut self, first: usize, start: usize, types: &[u8]) -> Option<()> {
        for (op, at) in self.patches.drain(first..) {
            let ty = types[op - start];
            self.packet[at] = ty;
            if let Some(children) = self.real_calls.remove(&at) {
                for child in children {
                    Self::finish_real(&mut self.packet, child, ty)?;
                }
            }
            // A bare positional literal keeps its precision until the
            // function chooses the result width.
            if types.len() > 1 {
                Self::finish_real(&mut self.packet, at, ty)?;
            }
        }
        Some(())
    }

    fn formal(&self, op: u8, base: u32, args: &[[u32; 2]]) -> Option<Vec<[u32; 2]>> {
        use builtin::*;
        let (mode, pins): (u32, &[&str]) = match op {
            LIMIT => (0, &["MN", "IN", "MX"]),
            SEL => (0, &["G", "IN0", "IN1"]),
            SHL..=ROR => (0, &["IN", "N"]),
            SUB | DIV | DIFFERENT | EXPT => (0, &["IN1", "IN2"]),
            MUX => (2, &["K", "IN0", "IN1"]),
            SUM | MUL | MAX | MIN | EQUAL | LESS..=AT_LEAST => (1, &["IN1", "IN2"]),
            _ => (0, &["IN"]),
        };
        let pin = |name: &str| -> Option<u32> {
            if mode != 0
                && let Some(number) = name.strip_prefix("IN")
            {
                let i = number.parse::<u32>().ok()?;
                return (i < 255 && number == i.to_string()).then(|| i + 1);
            }
            pins.iter()
                .position(|&p| p == name)
                .map(|n| (1 << 31) | n as u32)
        };
        let mut packet = vec![0, mode, pins.len() as u32];
        for name in pins {
            packet.push(pin(name)?);
        }
        for &[at, _] in args {
            if at >> 31 != 0 {
                return None;
            }
            packet.push(pin(&self.word((base + at) as usize)?)?);
        }
        let order = crate::standard::plan(&packet);
        if order.is_empty() {
            return None;
        }
        Some(
            order
                .into_iter()
                .map(|i| if i == 0 { [0, 0] } else { args[i as usize - 1] })
                .collect(),
        )
    }

    fn builtin(
        &mut self,
        name: &str,
        record: &[u32],
        i: usize,
        depth: usize,
    ) -> Option<(u32, bool)> {
        use builtin::*;
        let mut from = 0;
        let mut to = 0;
        let unary = numeric::unary(name);
        let op = match name {
            "MOVE" => MOVE,
            "ABS" => ABS,
            "MIN" => MIN,
            "MAX" => MAX,
            "LIMIT" => LIMIT,
            "SEL" => SEL,
            "SQRT" => SQRT,
            "MUX" => MUX,
            "TRUNC" => TRUNC,
            "SHL" => SHL,
            "SHR" => SHR,
            "ROL" => ROL,
            "ROR" => ROR,
            "BCD_TO_INT" => FROM_BCD,
            "INT_TO_BCD" => TO_BCD,
            "ADD" => SUM,
            "SUB" => SUB,
            "MUL" => MUL,
            "DIV" => DIV,
            "**" => EXPT,
            "EQ" => EQUAL,
            "NE" => DIFFERENT,
            "LT" => LESS,
            "GT" => GREATER,
            "LE" => AT_MOST,
            "GE" => AT_LEAST,
            name if FUNCTIONS.contains(&name) => {
                MATH + FUNCTIONS.iter().position(|&f| f == name)? as u8
            }
            _ if unary.is_some() => {
                let (op, src, dst, _) = unary?;
                from = src.map_or(u32::MAX, |t| t as u32);
                to = dst as u32;
                op
            }
            _ => {
                let Some((src, dst)) = name.split_once("_TO_") else {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("unknown function '{name}'")
                    });
                    return None;
                };
                let Some(a) = crate::source::scalar(src) else {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("unknown function '{name}'")
                    });
                    return None;
                };
                let Some(b) = crate::source::scalar(dst) else {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("unknown function '{name}'")
                    });
                    return None;
                };
                if !(a.number()
                    || a.bits()
                    || matches!(
                        a,
                        Scalar::Bool
                            | Scalar::Time
                            | Scalar::String
                            | Scalar::Wstring
                            | Scalar::Ustring
                    ))
                    || !(b.number() || b.bits() || matches!(b, Scalar::Bool | Scalar::Time))
                {
                    return None;
                }
                from = a as u32;
                to = b as u32;
                if matches!(a, Scalar::Real | Scalar::Lreal) {
                    ROUND
                } else {
                    CONVERT
                }
            }
        };
        let infix;
        let ordered;
        let args = if name == "**" {
            infix = [[0, record[i + 1]], [0, record[i + 2]]];
            &infix[..]
        } else {
            let raw = list(record, record[i + 1])?.as_chunks::<2>().0;
            if record[i + 2] != 0 {
                ordered = self.formal(op, record[2], raw)?;
                &ordered[..]
            } else {
                raw
            }
        };
        let arity = u8::try_from(args.len()).ok()?;
        let group = match op {
            MAX => MIN,
            MUX => 6,
            SHL..=ROR => 10,
            FROM_BCD => 11,
            TO_BCD => 12,
            CONVERT | ROUND => 28,
            EQUAL..=AT_LEAST => 25,
            EXPT => 8,
            MATH..=EXPT => 7,
            _ => op,
        };
        let mut signature = if let Some((_, _, _, rule)) = unary {
            vec![2, 29, from, to, rule]
        } else {
            vec![2, group as u32, from, to, 0]
        };
        let width = self.packet.len() + 1;
        let mut nested = Vec::new();
        self.packet.extend([emit::CALL_BUILTIN, 0, op, arity]);
        if op == DIV {
            self.position(node(record, i as u32)?.1)?;
        }
        let mut literal = matches!(op, MOVE|ABS|MIN|MAX|LIMIT|SEL|MUX|SQRT|MATH..=EXPT|SUM..=DIV);
        let mut omitted = Vec::new();
        for (index, &[_, arg]) in args.iter().enumerate() {
            if arg == 0 {
                if unary.is_some() {
                    return None;
                }
                signature.push(u32::MAX);
                omitted.push((index, self.packet.len()));
                continue;
            }
            if op == WEEKDAY {
                self.packet.extend(calendar::argument(
                    self,
                    Scalar::Date,
                    record,
                    arg,
                    depth + 1,
                )?);
                signature.push(Scalar::Date as u32);
                continue;
            }
            // A named input can set the width of an untyped constant.
            // In particular, preserve unsigned constants above i32::MAX.
            if let Some((_, Some(ty), _, _)) = unary
                && ty != Scalar::Date
                && let Some((kind, at)) = node(record, arg)
                && kind == Kind::Atom as u32
                && self.kind(at)? == lexer::NUM
                && let Some((_, payload)) =
                    numeric::typed(&format!("{ty:?}#{}", self.word(at)?).to_ascii_uppercase())
            {
                self.packet.extend([
                    if matches!(ty, Scalar::Ulint | Scalar::Lword) {
                        emit::EXACT
                    } else {
                        emit::INTEGER
                    },
                    ty as u8,
                ]);
                self.packet.extend(payload);
                signature.push(ty as u32);
                continue;
            }
            let start = self.code.len();
            let first = self.patches.len();
            let begin = self.packet.len();
            let untyped = self.expression(record, arg, depth + 1)?;
            let types = check::value(&self.code[start..])?;
            signature.push(*types.last()? as u32);
            if unary.is_some()
                && op == CONVERT
                && matches!(
                    crate::rules::TYPES[*types.last()? as usize],
                    Scalar::Real | Scalar::Lreal
                )
            {
                self.packet[width + 1] = ROUND;
            }
            if (!matches!(op, SEL | MUX) || index != 0) && (op != EXPT || index == 0) {
                literal &= untyped;
            }
            // A surrounding LREAL call can widen an entire literal subtree.
            if self.code[start..] == [check::REAL_LITERAL, check::NEG]
                && self.packet[begin + 2] == emit::INTEGER
            {
                let n = f64::from_le_bytes(self.packet[begin + 4..].try_into().ok()?);
                self.patches.truncate(first);
                self.packet.truncate(begin);
                self.packet.extend([emit::INTEGER, Scalar::Real as u8]);
                self.packet.extend((-n).to_le_bytes());
                self.code.truncate(start);
                continue;
            }
            if unary.is_none()
                && untyped
                && types.len() > 1
                && types.last() == Some(&(Scalar::Real as u8))
            {
                // Preserve the unrounded literals until the surrounding
                // call chooses its precision. Keep integer subtrees intact.
                for (op, at) in self.patches.drain(first..) {
                    let ty = types[op - start];
                    self.packet[at] = ty;
                    if ty == Scalar::Real as u8 {
                        nested.push(at);
                        if let Some(children) = self.real_calls.remove(&at) {
                            nested.extend(children);
                        }
                    }
                }
                self.code.truncate(start);
                continue;
            }
            if untyped && types == [Scalar::Real as u8] && self.packet[begin] == emit::CALL_BUILTIN
            {
                nested.push(begin + 1);
                if let Some(children) = self.real_calls.remove(&(begin + 1)) {
                    nested.extend(children);
                }
            }
            if let &[literal, check::NEG] = &self.code[start..]
                && literal & check::LITERAL != 0
            {
                self.patches.truncate(first);
                self.packet.truncate(begin);
                self.packet.extend([emit::INTEGER, types[1]]);
                self.packet
                    .extend(f64::from(-((literal & !check::LITERAL) as i32)).to_le_bytes());
            } else {
                self.patch(first, start, &types)?;
            }
            self.code.truncate(start);
        }
        if !omitted.is_empty() {
            signature[0] = 1;
            let types = crate::standard::plan(&signature);
            for (index, at) in omitted.into_iter().rev() {
                let ty = u8::try_from(*types.get(index)?).ok()?;
                for pos in nested.iter_mut().filter(|p| **p >= at) {
                    *pos += if ty == Scalar::Bool as u8 { 3 } else { 10 };
                }
                if ty == Scalar::Bool as u8 {
                    self.packet.splice(at..at, [BOOLEAN, ty, 0]);
                } else {
                    let mut zero = [0; 10];
                    zero[0] = match crate::rules::TYPES[ty as usize] {
                        Scalar::Lint | Scalar::Ulint | Scalar::Lword => emit::EXACT,
                        _ => emit::INTEGER,
                    };
                    zero[1] = ty;
                    self.packet.splice(at..at, zero);
                }
            }
            signature[0] = 2;
            signature[5..].copy_from_slice(&types);
        }
        let result = *crate::standard::plan(&signature).first()?;
        // Literal-only real calls can be widened by an outer LREAL context.
        if result == Scalar::Real as u32 && literal {
            if !nested.is_empty() {
                self.real_calls.insert(width, nested);
            }
            return Some((check::REAL_LITERAL, true));
        }
        let width = if result == Scalar::Lreal as u32 && !matches!(op, CONVERT | ROUND) {
            Scalar::Lreal
        } else {
            Scalar::Real
        };
        for child in nested {
            Self::finish_real(&mut self.packet, child, width as u8)?;
        }
        Some((result, literal))
    }

    // A call expands into a statement for each input or output transfer.
    // Edge inputs stay in the call so the block still sees its previous bit.
    fn call_name(&self, record: &[u32], i: usize) -> Option<String> {
        if record[i + 3] == 0 && node(record, i as u32)?.0 == Kind::Call as u32 {
            self.word(node(record, i as u32)?.1)
        } else {
            self.local(record, record[i + 3])
        }
    }

    fn statement_count(&self, record: &[u32], id: u32) -> Option<usize> {
        let kind = node(record, id)?.0;
        if kind != Kind::Block as u32 && kind != Kind::Call as u32 {
            return Some(1);
        }
        let i = id as usize;
        let args = list(record, record[i + 1])?.as_chunks::<2>().0;
        if args.is_empty() {
            return Some(1);
        }
        let target = self.call_name(record, i)?;
        if target.starts_with("OIP_FN_RANGE_")
            || target == "OIP_FN_ARRAY_BOUND"
            || target.starts_with("OIP_FN_ARRAY_BOUND_AT_")
            || target == "OIP_FN_ARRAY_DIMENSION"
            || self.assertion(&target)
            || self.synchronization(record, i).is_some()
        {
            return Some(1);
        }
        let Some((_, index)) = self.block(&target) else {
            let raw = self
                .ctx
                .tokens
                .as_chunks::<{ lexer::STRIDE }>()
                .0
                .get(node(record, record[i + 3]).map_or(0, |(_, at)| at))
                .map(|&[_, s, e, _, _]| {
                    String::from_utf16_lossy(&self.ctx.source[s as usize..e as usize])
                })
                .unwrap_or_else(|| target.clone());
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                format!("call to undeclared instance '{raw}'")
            });
            return None;
        };
        let standard = (u32::MAX - index) as usize;
        if standard == crate::standard_records::AXIS {
            return Some(1);
        }
        let edges = crate::standard_records::edges(standard);
        let mut count = 1 + args.len() + self.required(&target);
        if !edges.is_empty() {
            for (n, &[arg, _]) in args.iter().enumerate() {
                if arg >> 31 == 0
                    && edges.contains(&self.pin(record, i, standard, n, arg)?.as_str())
                {
                    count -= 1;
                }
            }
        }
        Some(count)
    }

    fn synchronization(&self, r: &[u32], i: usize) -> Option<(u8, u32)> {
        let (kind, at) = node(r, i as u32)?;
        let args = list(r, r[i + 1])?.as_chunks::<2>().0;
        let target = r[i + 3];
        let (instance, method, required) =
            if target != 0 && node(r, target)?.0 == Kind::Member as u32 {
                if !args.is_empty() {
                    return None;
                }
                (
                    self.local(r, r[target as usize + 1])?,
                    self.word(node(r, target)?.1)?,
                    None,
                )
            } else {
                let name = self.word(at)?;
                if kind == Kind::Block as u32 && self.block(&name).is_some() {
                    return None;
                }
                let (family, op) = name.split_once('_')?;
                let &[[arg, value]] = args else { return None };
                if arg >> 31 != 0 || (r[i + 2] != 0 && self.word((r[2] + arg) as usize)? != "IN") {
                    return None;
                }
                (
                    self.local(r, value)?,
                    op.to_owned(),
                    Some(crate::standard_records::kind(family)?),
                )
            };
        let (offset, index) = self.block(&instance)?;
        let block = (u32::MAX - index) as usize;
        if required.is_some_and(|ty| ty != block) {
            return None;
        }
        let op = match (block, method.as_str()) {
            (crate::standard_records::MUTEX, "LOCK") => 0,
            (crate::standard_records::MUTEX, "TRYLOCK") => 1,
            (crate::standard_records::MUTEX, "UNLOCK") => 2,
            (22, "ACQUIRE") => 3,
            (22, "TRY_ACQUIRE") => 4,
            (22, "RELEASE") => 5,
            _ => return None,
        };
        Some((op, offset))
    }

    fn sync_packet(&mut self, op: u8, offset: u32, at: usize, value: bool) -> Option<()> {
        if value && !matches!(op, 1 | 4) {
            return None;
        }
        self.packet.push(emit::SYNC);
        if value {
            self.packet.push(Scalar::Bool as u8);
        }
        self.packet.push(op);
        emit::uint(&mut self.packet, offset as usize);
        self.position(at)
    }

    fn kind(&self, at: usize) -> Option<u32> {
        self.ctx.tokens.get(at * lexer::STRIDE).copied()
    }

    fn word(&self, at: usize) -> Option<String> {
        word(self.ctx.source, self.ctx.tokens, at)
    }

    fn block(&self, name: &str) -> Option<(u32, u32)> {
        if self.ctx.scope.contains_key(name) {
            return None;
        }
        self.ctx
            .calls
            .get(name)
            .or_else(|| self.ctx.global_calls.get(name))
            .copied()
    }

    // How many VAR_IN_OUT pins a call to this instance has to bind.
    fn required(&self, name: &str) -> usize {
        let pins = if self.ctx.calls.contains_key(name) {
            self.ctx.required
        } else {
            self.ctx.global_required
        };
        pins.get(name).copied().unwrap_or(0)
    }

    // A record operand references the allocated region by name. Verify the
    // field's byte range and stride before emitting a load or a store.
    fn column_slot(&self, name: &str) -> Option<(Slot, u32)> {
        let column = crate::aggregate_source::column(name);
        let mut base = self.slot(column.as_ref().map_or(name, |f| f.root))?;
        if base.base > 1 || base.capacity != 0 {
            return None;
        }
        if let Some(field) = column {
            let width = *crate::layout::plan(&[1, field.scalar as u32, 0]).first()?;
            if base.ty != Scalar::Byte
                || base.bulk_bytes == 0
                || field.offset.checked_add(width)? > field.stride
                || !field.offset.is_multiple_of(width)
                || !field.stride.is_multiple_of(width)
            {
                return None;
            }
            base.ty = field.scalar;
            base.offset = base.offset.checked_add(field.offset)?;
            return Some((base, field.stride));
        }
        let stride = if base.bulk_bytes == 0 {
            0
        } else {
            *crate::layout::plan(&[1, base.ty as u32, 0]).first()?
        };
        Some((base, stride))
    }

    fn slot(&self, name: &str) -> Option<Slot> {
        if let Some((root, index)) = crate::aggregate_source::literal_cell(name) {
            let (base, stride) = self.column_slot(root)?;
            let delta = stride.checked_mul(index)?;
            if stride == 0 || delta.checked_add(stride)? > base.bulk_bytes {
                return None;
            }
            return Some(Slot {
                offset: base.offset.checked_add(delta)?,
                bulk_bytes: 0,
                ..base
            });
        }
        if let Some(&slot) = self.ctx.scope.get(name) {
            return Some(slot);
        }
        if self.ctx.calls.contains_key(name) {
            return None;
        }
        self.ctx.globals.get(name).copied()
    }

    fn address(&mut self, op: u8, slot: Slot) {
        self.packet.extend([op, slot.ty as u8, slot.base]);
        emit::uint(&mut self.packet, slot.offset as usize);
    }

    fn bind_slot(&mut self, slot: Slot, place: Slot) {
        self.packet.push(emit::BIND_ADDRESS);
        emit::uint(&mut self.packet, slot.offset as usize);
        self.packet.push(place.base);
        emit::uint(&mut self.packet, place.offset as usize);
    }

    fn clear_slot(&mut self, slot: Slot) {
        self.packet.push(emit::CLEAR_ADDRESS);
        emit::uint(&mut self.packet, slot.offset as usize);
    }

    fn instance_offset(&mut self, slot: Slot) {
        let global = if slot.base == 1 {
            emit::GLOBAL_INSTANCE
        } else {
            0
        };
        emit::uint(&mut self.packet, (global | slot.offset) as usize);
    }

    // Only direct, equal-width slices are eligible. A source or destination
    // with an initializer can still consist of individual scalar fields.
    fn copy_region(&self, name: &str, count: u32) -> Option<(Slot, u32)> {
        let base = self.slot(name)?;
        if count == 0 || base.base > 1 || base.capacity != 0 {
            return None;
        }
        let width = *crate::layout::plan(&[1, base.ty as u32, 0]).first()?;
        let size = width.checked_mul(count)?;
        if base.bulk_bytes != 0 {
            (size == base.bulk_bytes).then_some((base, size))
        } else {
            let head = name.strip_prefix("OIP_DATA_")?.parse::<u32>().ok()?;
            let last = head.checked_add(count - 1)?;
            let end = self.slot(&format!("OIP_DATA_{last}"))?;
            (end.base == base.base
                && end.ty == base.ty
                && end.capacity == 0
                && end.offset.checked_sub(base.offset)? == size - width)
                .then_some((base, size))
        }
    }

    // Structured lowering checks the subscript and saves its zero-based value in a
    // private LINT. Bind the stride to the actual layout, including record padding.
    fn indexed_slot(&self, record: &[u32], id: u32, marker: &str) -> Option<(Slot, Slot, u32)> {
        let mut args = marker.strip_prefix("OIP_FN_INDEX_")?.splitn(3, '_');
        let count = args.next()?.parse::<u32>().ok()?;
        let leaves = args.next()?.parse::<u32>().ok()?;
        let index_name = args.next()?;
        let first = self.local(record, record[id as usize + 1])?;
        let (base, width) = self.column_slot(&first)?;
        let stride = if base.bulk_bytes != 0 {
            if leaves != 1 || width.checked_mul(count)? != base.bulk_bytes {
                return None;
            }
            width
        } else {
            let head = first.strip_prefix("OIP_DATA_")?.parse::<u32>().ok()?;
            let steps = count.checked_sub(1)?;
            let last = head.checked_add(steps.checked_mul(leaves)?)?;
            let end = self.slot(&format!("OIP_DATA_{last}"))?;
            if end.base != base.base || end.ty != base.ty || end.capacity != 0 {
                return None;
            }
            let bytes = end.offset.checked_sub(base.offset)?;
            let stride = bytes.checked_div(steps)?;
            if stride == 0 || stride * steps != bytes {
                return None;
            }
            stride
        };
        let index = self.slot(index_name)?;
        if index.ty != Scalar::Lint || !index_name.starts_with("OIP_PAD_VALUE_") || index.base > 1 {
            return None;
        }
        Some((base, index, stride))
    }

    fn indexed_fields(&mut self, (base, index, stride): (Slot, Slot, u32)) {
        self.packet.push(emit::INDEXED);
        self.instance_offset(base);
        self.instance_offset(index);
        emit::uint(&mut self.packet, stride as usize);
    }

    fn indexed_address(&mut self, op: u8, record: &[u32], id: u32, marker: &str) -> Option<Scalar> {
        let address = self.indexed_slot(record, id, marker)?;
        self.packet.extend([op, address.0.ty as u8]);
        self.indexed_fields(address);
        Some(address.0.ty)
    }

    fn local(&self, record: &[u32], id: u32) -> Option<String> {
        let (kind, at) = node(record, id)?;
        if kind != Kind::Atom as u32 || self.kind(at)? != lexer::IDENT {
            return None;
        }
        self.word(at)
    }

    fn read_slot(&self, record: &[u32], id: u32) -> Option<Slot> {
        if let Some(&slot) = self.temporaries.get(&id) {
            return Some(slot);
        }
        let (kind, at) = node(record, id)?;
        if kind == Kind::Member as u32 {
            if let Some(slot) = self.partial(record, id) {
                return Some(slot);
            }
            let mut key = self.local(record, record[id as usize + 1])?;
            let (offset, _) = self.block(&key)?;
            key.push('.');
            key.push_str(&self.word(at)?);
            if offset & emit::GLOBAL_INSTANCE != 0 {
                self.ctx.globals.get(&key).copied()
            } else {
                self.ctx.scope.get(&key).copied()
            }
        } else {
            self.slot(&self.local(record, id)?)
        }
    }

    // Partial accesses use the low byte first, like Wasm linear memory.
    fn partial(&self, record: &[u32], id: u32) -> Option<Slot> {
        let (kind, at) = node(record, id)?;
        if kind != Kind::Member as u32 {
            return None;
        }
        let member = self.word(at)?;
        let (unit, index) = member.strip_prefix("OIP_FN_SLICE_")?.split_at_checked(1)?;
        let bits = match unit {
            "B" => 8,
            "W" => 16,
            "D" => 32,
            _ => return None,
        };
        let index = index.parse::<u32>().ok()?;
        let name = self.local(record, record[id as usize + 1])?;
        let mut slot = self.slot(&name)?;
        if self.loops.iter().flatten().any(|v| v == &name) {
            return None;
        }
        let plan = crate::subscripts::plan(&[1, slot.ty as u32, index, bits]);
        if plan.first() != Some(&1) {
            return None;
        }
        slot.ty = *crate::rules::TYPES.get(plan[2] as usize)?;
        let displacement = index.checked_mul(bits / 8)?;
        if slot.base == emit::INDIRECT {
            slot.base = slot.base.checked_add(u8::try_from(displacement).ok()?)?;
            if slot.base > emit::INDIRECT_LAST {
                return None;
            }
        } else {
            slot.offset = slot.offset.checked_add(displacement)?;
        }
        Some(slot)
    }

    fn bit(&self, record: &[u32], id: u32) -> Option<(Slot, u64)> {
        let (kind, at) = node(record, id)?;
        if kind != Kind::Member as u32 {
            return None;
        }
        let bit = self
            .word(at)?
            .strip_prefix("OIP_FN_BIT_")?
            .parse::<u32>()
            .ok()?;
        let target = self.read_slot(record, record[id as usize + 1])?;
        if crate::subscripts::plan(&[1, target.ty as u32, bit, 1]).first() != Some(&1) {
            return None;
        }
        Some((target, 1u64 << bit))
    }

    fn mask(&mut self, ty: Scalar, value: u64) {
        if matches!(ty, Scalar::Lint | Scalar::Ulint | Scalar::Lword) {
            self.packet.extend([emit::EXACT, ty as u8]);
            self.packet.extend(value.to_le_bytes());
        } else {
            self.packet.extend([emit::INTEGER, ty as u8]);
            self.packet.extend(f64::from(value as u32).to_le_bytes());
        }
    }

    // Carry literal provenance through calls, including integer results.
    // In SQRT(ABS(x)), the load deciding precision is inside ABS.
    // A specialized function is a block whose result is read immediately.
    // Type-check the transfers separately so a call can interrupt an expression.
    fn evaluate(&mut self, r: &[u32], i: usize, depth: usize) -> Option<bool> {
        let [[_, call], [_, result]] = list(r, r[i + 1])?.as_chunks::<2>().0 else {
            return None;
        };
        let j = *call as usize;
        if node(r, *call)?.0 != Kind::Call as u32
            || !self.call_name(r, j)?.starts_with("OIP_FN_CALL")
            || node(r, *result)?.0 != Kind::Member as u32
            || self.local(r, r[*result as usize + 1])? != self.call_name(r, j)?
        {
            return None;
        }
        let slot = self.read_slot(r, *result)?;
        self.packet.extend([emit::EVAL, slot.ty as u8]);
        let count = self.statement_count(r, *call)?;
        emit::uint(&mut self.packet, count);
        let code = std::mem::take(&mut self.code);
        let patches = std::mem::take(&mut self.patches);
        let real = std::mem::take(&mut self.real_calls);
        self.call(r, j, depth + 1)?;
        let types = check::Checker::default().check(&self.code);
        if types.len() != self.code.len() {
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                "cannot assign incompatible type".into()
            });
            return None;
        }
        self.patch(0, 0, &types)?;
        self.code = code;
        self.patches = patches;
        self.real_calls = real;
        self.address(emit::LOAD, slot);
        self.code.push(slot.ty as u32);
        Some(false)
    }

    fn expression(&mut self, record: &[u32], id: u32, depth: usize) -> Option<bool> {
        if depth > 64 {
            return None;
        }
        if let Some(&slot) = self.temporaries.get(&id)
            && slot.capacity == 0
        {
            self.address(emit::LOAD, slot);
            self.code.push(slot.ty as u32);
            return Some(false);
        }
        let (kind, at) = node(record, id)?;
        let text = self.word(at)?;
        let i = id as usize;
        if kind == Kind::Call as u32 && text == "OIP_FN_EVAL" {
            return self.evaluate(record, i, depth);
        }
        if kind == Kind::Call as u32
            && let Some(("STRING" | "WSTRING" | "USTRING", to)) = text.split_once("_TO_")
            && let Some(ty) = crate::source::scalar(to).or_else(|| calendar::type_name(to))
            && calendar::TEXT_TYPES.contains(&ty)
            && self.text_calendar(ty, record, id).is_some()
        {
            self.code.push(ty as u32);
            return Some(false);
        }
        if (kind == Kind::Call as u32 || kind == Kind::Binary as u32)
            && (text.starts_with("LTIME_TO_")
                || matches!(
                    text.as_str(),
                    "=" | "<>" | "<" | ">" | "<=" | ">=" | "EQ" | "NE" | "LT" | "GT" | "LE" | "GE"
                ))
            && let Some(v) = long_calendar::expression(self, record, id, depth)
        {
            self.packet.extend(v.packet);
            self.code.push(v.ty as u32);
            return Some(false);
        }
        if (kind == Kind::Call as u32 || kind == Kind::Binary as u32)
            && (text.starts_with("STRING_TO_")
                || text.starts_with("WSTRING_TO_")
                || text.starts_with("USTRING_TO_")
                || text.starts_with("CHAR_TO_")
                || text.starts_with("WCHAR_TO_")
                || text.starts_with("UCHAR_TO_")
                || matches!(
                    text.as_str(),
                    "LEN"
                        | "LEN_MAX"
                        | "LEN_CODE_UNIT"
                        | "CHAR_TO_BYTE"
                        | "WCHAR_TO_WORD"
                        | "UCHAR_TO_DWORD"
                        | "FIND"
                        | "="
                        | "<>"
                        | ">"
                        | "<"
                        | ">="
                        | "<="
                        | "EQ"
                        | "NE"
                        | "GT"
                        | "LT"
                        | "GE"
                        | "LE"
                ))
            && (self.text_value(record, id, kind, &text).is_some()
                || self.nested_text(record, id, depth, None).is_some())
        {
            return Some(false);
        }
        let mut literal = false;
        let patch = self.packet.len() + 1;
        let instruction = if (kind == Kind::Method as u32 || kind == Kind::Call as u32)
            && let Some((op, offset)) = self.synchronization(record, i)
        {
            self.sync_packet(op, offset, at, true)?;
            Scalar::Bool as u32
        } else if kind == Kind::Atom as u32 {
            match self.kind(at)? {
                lexer::IDENT => {
                    let slot = self.slot(&text)?;
                    self.address(emit::LOAD, slot);
                    slot.ty as u32
                }
                lexer::KW if matches!(text.as_str(), "TRUE" | "FALSE") => {
                    self.packet
                        .extend([BOOLEAN, Scalar::Bool as u8, u8::from(text == "TRUE")]);
                    Scalar::Bool as u32
                }
                lexer::NUM => {
                    if let Some((ty, bytes)) = numeric::typed(&text) {
                        let tag = if matches!(ty, Scalar::Lint | Scalar::Ulint | Scalar::Lword) {
                            emit::EXACT
                        } else {
                            emit::INTEGER
                        };
                        self.packet.extend([tag, ty as u8]);
                        self.packet.extend(bytes);
                        self.code.push(ty as u32);
                        return Some(false);
                    }
                    if let Some((ty, n)) = whole64(&text) {
                        self.packet.extend([emit::EXACT, ty as u8]);
                        self.packet.extend(n.to_le_bytes());
                        self.code.push(ty as u32);
                        return Some(true);
                    }
                    if let Some(ms) = duration(&text) {
                        self.packet.extend([emit::INTEGER, Scalar::Time as u8]);
                        self.packet.extend(ms.to_le_bytes());
                        self.code.push(Scalar::Time as u32);
                        return Some(false);
                    }
                    let (n, real) = number(&text)?;
                    literal = true;
                    self.packet.extend([emit::INTEGER, 0]);
                    self.packet.extend(n.to_le_bytes());
                    if real {
                        check::REAL_LITERAL
                    } else if (0.0..f64::from(check::LITERAL)).contains(&n) {
                        check::LITERAL | n as u32
                    } else if (f64::from(check::LITERAL)..=f64::from(u32::MAX)).contains(&n) {
                        Scalar::Udint as u32
                    } else {
                        return None;
                    }
                }
                lexer::QUALIFIED => {
                    if crate::diagnostics::capturing()
                        && let Some(&[_, start, end, ..]) =
                            self.ctx.tokens.as_chunks::<{ lexer::STRIDE }>().0.get(at)
                        && let Ok(raw) =
                            String::from_utf16(&self.ctx.source[start as usize..end as usize])
                        && let Some((ty, _)) = raw.split_once('#')
                    {
                        crate::diagnostics::record_tok(self.ctx.tokens, at, false, || {
                            format!("'{ty}' is not an enumeration, so '{raw}' names nothing")
                        });
                    }
                    return None;
                }
                _ => return None,
            }
        } else if kind == Kind::Member as u32 && text.starts_with("OIP_FN_INDEX_") {
            self.indexed_address(emit::LOAD, record, id, &text)? as u32
        } else if kind == Kind::Member as u32 && text.starts_with("OIP_FN_BIT_") {
            let (slot, mask) = self.bit(record, id)?;
            self.packet
                .extend([14, Scalar::Bool as u8, 10, slot.ty as u8]); // (word AND mask) <> 0
            self.address(emit::LOAD, slot);
            self.mask(slot.ty, mask);
            self.mask(slot.ty, 0);
            self.code.push(Scalar::Bool as u32);
            return Some(false);
        } else if kind == Kind::Member as u32 {
            let slot = self.read_slot(record, id)?;
            self.address(emit::LOAD, slot);
            slot.ty as u32
        } else if kind == Kind::Call as u32 || kind == Kind::Binary as u32 && text == "**" {
            let (op, untyped) = self.builtin(&text, record, i, depth)?;
            literal = untyped;
            op
        } else if kind == Kind::Unary as u32 {
            // Its unsigned magnitude does not fit the 31-bit literal token.
            // Negating that UDINT before widening would turn a negative array
            // bound into a positive LINT in comparisons and subtractions.
            if text == "-"
                && let Some((atom, pos)) = node(record, record[i + 1])
                && atom == Kind::Atom as u32
                && self.kind(pos)? == lexer::NUM
                && crate::source::whole(&self.word(pos)?)
                    == Some(u64::from(i32::MIN.unsigned_abs()))
            {
                self.packet.extend([emit::INTEGER, Scalar::Dint as u8]);
                self.packet.extend(f64::from(i32::MIN).to_le_bytes());
                self.code.push(Scalar::Dint as u32);
                return Some(true);
            }
            let (tag, op) = match text.as_str() {
                "NOT" => (emit::NOT, check::NOT),
                "-" => (emit::NEG, check::NEG),
                _ => return None,
            };
            self.packet.extend([tag, 0]);
            literal = self.expression(record, record[i + 1], depth + 1)?;
            op
        } else if kind == Kind::Binary as u32 {
            let (tag, op) = binary(&text)?;
            self.packet.extend([tag, 0]);
            if matches!(tag, emit::DIV_AT | emit::REM_AT) {
                self.position(at)?;
            }
            literal = self.expression(record, record[i + 1], depth + 1)?;
            literal &= self.expression(record, record[i + 2], depth + 1)?;
            op
        } else {
            return None;
        };
        self.patches.push((self.code.len(), patch));
        self.code.push(instruction);
        Some(literal)
    }

    fn store(&mut self, target: Slot, record: &[u32], value: u32, depth: usize) -> Option<()> {
        if target.ty == Scalar::Byte
            && let Some((kind, at)) = node(record, value)
            && kind == Kind::Call as u32
        {
            let name = self.word(at)?;
            if name.starts_with("OIP_FN_BYTE_") {
                return self.encode_bytes(record, value, at, &name, target);
            }
        }
        if target.capacity != 0 {
            let checkpoint = (self.packet.len(), self.code.len(), self.patches.len());
            if self.text_store(target, record, value, depth).is_some() {
                return Some(());
            }
            self.packet.truncate(checkpoint.0);
            self.code.truncate(checkpoint.1);
            self.patches.truncate(checkpoint.2);
            self.real_calls.retain(|at, _| *at < checkpoint.0);
            return self.nested_text(record, value, depth, Some(target));
        }
        self.address(emit::STORE, target);
        self.argument(target.ty, record, value, depth)
    }

    fn argument(&mut self, ty: Scalar, record: &[u32], value: u32, depth: usize) -> Option<()> {
        if long_calendar::long(ty)
            || matches!(ty, Scalar::Date | Scalar::Dt | Scalar::Tod | Scalar::Time)
        {
            if self.text_calendar(ty, record, value).is_some() {
                return Some(());
            }
            if let Some((kind, at)) = node(record, value)
                && kind == Kind::Call as u32
                && self
                    .word(at)?
                    .split_once("_TO_")
                    .is_some_and(|(_, to)| crate::source::scalar(to) == Some(ty))
                && self.nested_text(record, value, depth, None).is_some()
            {
                self.code.pop();
                return Some(());
            }
            if let Some(v) = long_calendar::expression(self, record, value, depth)
                && v.ty == ty
            {
                self.packet.extend(v.packet);
                return Some(());
            }
            if long_calendar::long(ty) {
                return None;
            }
        }
        if matches!(
            ty,
            Scalar::Time | Scalar::Date | Scalar::Tod | Scalar::Dt | Scalar::Dint | Scalar::Bool
        ) && let Some(packet) = calendar::argument(self, ty, record, value, depth)
        {
            self.packet.extend(packet);
            return Some(());
        }
        let (kind, at) = node(record, value)?;
        // The compact literal instruction has 31 payload bits. A whole
        // value stored directly into a 32-bit unsigned slot already has
        // its destination type, so it needs no contextual inference.
        if matches!(ty, Scalar::Dword | Scalar::Udint)
            && kind == Kind::Atom as u32
            && self.kind(at)? == lexer::NUM
            && let Some(n) = crate::source::whole(&self.word(at)?)
            && n >= u64::from(check::LITERAL)
        {
            let n = u32::try_from(n).ok()?;
            self.packet.extend([emit::INTEGER, ty as u8]);
            self.packet.extend(f64::from(n).to_le_bytes());
            return Some(());
        }
        if matches!(ty, Scalar::Lint | Scalar::Ulint | Scalar::Lword) {
            let negative = kind == Kind::Unary as u32 && self.word(at)? == "-";
            let (atom, pos) = if negative {
                node(record, record[value as usize + 1])?
            } else {
                (kind, at)
            };
            if atom == Kind::Atom as u32
                && self.kind(pos)? == lexer::NUM
                && let Some(n) = crate::source::whole(&self.word(pos)?)
            {
                let signed = if negative {
                    -i128::from(n)
                } else {
                    i128::from(n)
                };
                if !integer_fits(signed, ty) {
                    return None;
                }
                self.packet.extend([emit::EXACT, ty as u8]);
                self.packet.extend((signed as u64).to_le_bytes());
                return Some(());
            }
        }
        if kind == Kind::Unary as u32 && self.word(at)? == "-" && integer(ty) {
            let (atom, pos) = node(record, record[value as usize + 1])?;
            if atom == Kind::Atom as u32
                && self.kind(pos)? == lexer::NUM
                && let Some((n, false)) = number(&self.word(pos)?)
            {
                if !integer_fits(-(n as i128), ty) {
                    return None;
                }
                self.packet.extend([emit::INTEGER, ty as u8]);
                self.packet.extend((-n).to_le_bytes());
                return Some(());
            }
        }
        if ty == Scalar::Bool && kind == Kind::Atom as u32 && self.kind(at)? == lexer::NUM {
            let (n, false) = number(&self.word(at)?)? else {
                return None;
            };
            if !matches!(n, 0.0 | 1.0) {
                return None;
            }
            self.packet.extend([BOOLEAN, Scalar::Bool as u8, n as u8]);
            self.code.push(check::LITERAL | n as u32);
        } else {
            self.expression(record, value, depth + 1)?;
        }
        self.code.push(check::STORE + ty as u32);
        Some(())
    }

    fn assertion(&self, target: &str) -> bool {
        target == "ASSERT" && self.block(target).is_none() && self.slot(target).is_none()
    }

    fn pin(&self, record: &[u32], i: usize, kind: usize, n: usize, arg: u32) -> Option<String> {
        if record[i + 2] == 0 {
            return Some(crate::standard_records::positional(kind, n)?.into());
        }
        let name = self.word((record[2] + (arg & 0x7fff_ffff)) as usize)?;
        if let Some(input) = crate::standard_records::input_alias(kind, &name) {
            return Some(input.into());
        }
        Some(name)
    }

    fn call(&mut self, record: &[u32], i: usize, depth: usize) -> Option<()> {
        if let Some((op, offset)) = self.synchronization(record, i) {
            return self.sync_packet(op, offset, node(record, i as u32)?.1, false);
        }
        let target = self.call_name(record, i)?;
        let args = list(record, record[i + 1])?.as_chunks::<2>().0;
        if self.assertion(&target) {
            let &[[arg, value]] = args else { return None };
            if arg >> 31 != 0
                || (record[i + 2] != 0 && self.word((record[2] + arg) as usize)? != "IN")
            {
                return None;
            }
            self.packet.extend([emit::IF, 1]);
            self.expression(record, value, depth + 1)?;
            self.code.push(check::CONDITION);
            self.packet.extend([0, 1, emit::SOURCE_FAULT, 15]);
            return self.position(node(record, record[i + 3])?.1);
        }
        let fault = match target.as_str() {
            "OIP_FN_NULL_REF" => 11,
            "OIP_FN_NULL_INTERFACE" => 12,
            "OIP_FN_ARRAY_BOUND" | "OIP_FN_ARRAY_DIMENSION" => 13,
            name if name.starts_with("OIP_FN_ARRAY_BOUND_AT_") => 13,
            "OIP_FN_METHOD_DEPTH" => 16,
            name if name.starts_with("OIP_FN_UNBOUND_ARRAY_AT_") => 43,
            name if name.starts_with("OIP_FN_RANGE_") => 14,
            _ => 0,
        };
        if fault > 0 {
            if matches!(fault, 13 | 14)
                && let [arg, _, _] = args
            {
                let slot = self.read_slot(record, arg[1])?;
                if matches!(slot.ty, Scalar::Lint | Scalar::Ulint) {
                    let key = self.local(record, arg[1])?;
                    let n = key.strip_prefix("OIP_PAD_RANGE_")?.parse::<usize>().ok()?;
                    let pos = self.slot(&format!("OIP_PAD_DELTA_{n}"))?;
                    if slot.base > 1
                        || pos.base != slot.base
                        || pos.offset != slot.offset.checked_add(8)?
                        || pos.ty != Scalar::Dint
                    {
                        return None;
                    }
                    self.packet.extend([
                        emit::SOURCE_FAULT,
                        if fault == 13 {
                            if slot.ty == Scalar::Ulint { 41 } else { 40 }
                        } else if slot.ty == Scalar::Lint {
                            36
                        } else {
                            37
                        },
                    ]);
                    self.position(node(record, record[i + 3])?.1)?;
                    let global = if slot.base == 1 {
                        emit::GLOBAL_INSTANCE
                    } else {
                        0
                    };
                    emit::uint(&mut self.packet, (global | slot.offset) as usize);
                    return Some(());
                }
            }
            self.packet.extend([emit::SOURCE_FAULT, fault]);
            self.position(node(record, record[i + 3])?.1)?;
            if matches!(fault, 13 | 14) {
                // The remaining two operands identify the limits in source diagnostics.
                let [arg, _, _] = args else { return None };
                let slot = self.read_slot(record, arg[1])?;
                if slot.ty != Scalar::Int {
                    return None;
                }
                self.address(emit::LOAD, slot);
            } else if !args.is_empty() {
                return None;
            }
            return Some(());
        }
        let Some((offset, index)) = self.block(&target) else {
            let raw = self
                .ctx
                .tokens
                .as_chunks::<{ lexer::STRIDE }>()
                .0
                .get(node(record, record[i + 3]).map_or(0, |(_, at)| at))
                .map(|&[_, s, e, _, _]| {
                    String::from_utf16_lossy(&self.ctx.source[s as usize..e as usize])
                })
                .unwrap_or_else(|| target.clone());
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                format!("call to undeclared instance '{raw}'")
            });
            return None;
        };
        let global = offset & emit::GLOBAL_INSTANCE != 0;
        let mut bound = HashSet::new();
        let mut outputs = Vec::new();
        let mut refs = HashSet::new();
        let standard = u32::MAX - index;
        if standard as usize == crate::standard_records::AXIS {
            use crate::standard_records::AXIS_INPUTS;
            let mut values = [None; AXIS_INPUTS.len()];
            if record[i + 2] == 0 {
                return None;
            }
            for &[pin, value] in args {
                if pin >> 31 != 0 {
                    return None;
                }
                let name = self.word((record[2] + pin) as usize)?;
                let n = AXIS_INPUTS.iter().position(|p| p.0 == name)?;
                if values[n].replace(value).is_some() {
                    return None;
                }
            }
            self.packet.push(emit::AXIS_CALL);
            emit::uint(&mut self.packet, offset as usize);
            for ((_, ty), value) in AXIS_INPUTS.into_iter().zip(values) {
                if let Some(arg) = value {
                    self.argument(ty, record, arg, depth)?;
                } else if ty == Scalar::Bool {
                    self.packet.extend([BOOLEAN, ty as u8, 0]);
                } else {
                    self.packet.extend([emit::INTEGER, ty as u8]);
                    self.packet.extend(0f64.to_le_bytes());
                }
            }
            return Some(());
        }
        let edges = crate::standard_records::edges(standard as usize);
        let mut given = [None; 2];
        let named = record[i + 2] != 0 && standard < crate::standard_records::COUNT;
        let names = if named {
            args.iter()
                .map(|&[arg, _]| self.word((record[2] + (arg & 0x7fff_ffff)) as usize))
                .collect::<Option<Vec<_>>>()?
        } else {
            Vec::new()
        };
        let ports = if global {
            self.ctx.global_ports
        } else {
            self.ctx.ports
        };
        for (n, &[arg, value]) in args.iter().enumerate() {
            let name = if record[i + 2] == 0 && standard >= crate::standard_records::COUNT {
                // The arena assigns increasing offsets in declaration order.
                // Build this index only for POUs with positional user calls.
                let order = self.positional[usize::from(global)].get_or_init(|| {
                    let mut index = PinOrder::new();
                    for (path, (slot, dir)) in ports {
                        if matches!(*dir, 1 | crate::source::INOUT)
                            && let Some((name, pin)) = path.split_once('.')
                        {
                            index.entry(name).or_default().push((slot.offset, pin));
                        }
                    }
                    for pins in index.values_mut() {
                        pins.sort_unstable();
                    }
                    index
                });
                order.get(target.as_str())?.get(n)?.1.to_owned()
            } else {
                self.pin(record, i, standard as usize, n, arg)?
            };
            let &(mut slot, direction) = ports.get(&format!("{target}.{name}"))?;
            if global && slot.base == emit::INDIRECT {
                // The pin that holds the address is in the global instance.
                slot.offset |= emit::GLOBAL_INSTANCE;
            }
            let inline = edges.iter().position(|&pin| pin == name);
            let spelling = names.get(n).unwrap_or(&name);
            if !bound.insert(spelling.clone()) {
                return None;
            }
            // A counter prefers RESET. Latches prefer the short pin names.
            // Evaluate the losing alias as well, in case its expression faults.
            if named && direction == 1 && arg >> 31 == 0 && inline.is_none() {
                let preferred = match (
                    crate::standard_records::base(standard as usize),
                    spelling.as_str(),
                ) {
                    (4 | 6, "R") => Some("RESET"),
                    (2 | 3, _) if spelling != &name => Some(name.as_str()),
                    _ => None,
                };
                if preferred.is_some_and(|pin| names.iter().any(|s| s == pin)) {
                    self.packet.extend([emit::IF, 1]);
                    self.expression(record, value, depth + 1)?;
                    self.code.push(check::CONDITION);
                    self.packet.extend([0, 0]);
                    continue;
                }
            }
            match (arg >> 31, direction) {
                // Scalar expressions have no side effects and cannot read
                // instance inputs. No argument observes an earlier store.
                (0, 1) => {
                    if let Some(n) = inline {
                        given[n] = Some(value);
                    } else if self.store(slot, record, value, depth).is_none() {
                        let pin_at = (record[2] + (arg & 0x7fff_ffff)) as usize;
                        crate::diagnostics::record_tok(self.ctx.tokens, pin_at, false, || {
                            let want = format!("{:?}", slot.ty).to_ascii_uppercase();
                            let got = if slot.ty == Scalar::String {
                                "WSTRING"
                            } else {
                                "incompatible value"
                            };
                            format!("cannot assign {got} to input of type {want}")
                        });
                        return None;
                    }
                }
                (0, crate::source::INOUT) => {
                    if slot.base == emit::INDIRECT
                        && let Some((kind, at)) = node(record, value)
                        && kind == Kind::Member as u32
                        && let Some(marker) = self.word(at)
                        && marker.starts_with("OIP_FN_INDEX_")
                    {
                        let address = self.indexed_slot(record, value, &marker)?;
                        if address.0.ty != slot.ty
                            || slot.capacity != 0
                            || !refs.insert((emit::INDEXED, slot.offset))
                        {
                            return None;
                        }
                        self.packet.push(emit::BIND_ADDRESS);
                        emit::uint(&mut self.packet, slot.offset as usize);
                        self.indexed_fields(address);
                        outputs.push((slot, address.0));
                        continue;
                    }
                    let pin_at = (record[2] + (arg & 0x7fff_ffff)) as usize;
                    let pin_name = self
                        .ctx
                        .tokens
                        .as_chunks::<{ lexer::STRIDE }>()
                        .0
                        .get(pin_at)
                        .map(|&[_, s, e, _, _]| {
                            String::from_utf16_lossy(&self.ctx.source[s as usize..e as usize])
                        })
                        .unwrap_or_default();
                    let Some(name) = self.local(record, value) else {
                        crate::diagnostics::record_tok(self.ctx.tokens, pin_at, false, || {
                            format!("VAR_IN_OUT '{pin_name}' needs a variable, not an expression")
                        });
                        return None;
                    };
                    let place = self.slot(&name)?;
                    if self.loops.iter().flatten().any(|v| v == &name)
                        || place.ty != slot.ty
                        || place.capacity != slot.capacity
                        || !refs.insert((place.base, place.offset))
                    {
                        crate::diagnostics::record_tok(self.ctx.tokens, pin_at, false, || {
                            let show_cap = slot.ty == place.ty && slot.capacity != place.capacity;
                            let fmt_ty = |t: Scalar, cap: u16| {
                                let base = format!("{t:?}").to_ascii_uppercase();
                                if cap != 0
                                    && (show_cap || cap != 80)
                                    && !crate::source::character(t)
                                {
                                    format!("{base}[{cap}]")
                                } else {
                                    base
                                }
                            };
                            format!(
                                "VAR_IN_OUT '{pin_name}' needs exactly {}, got {}",
                                fmt_ty(slot.ty, slot.capacity),
                                fmt_ty(place.ty, place.capacity)
                            )
                        });
                        return None;
                    }
                    if slot.base == emit::INDIRECT {
                        self.bind_slot(slot, place);
                    } else {
                        self.store(slot, record, value, depth)?;
                    }
                    outputs.push((slot, place));
                }
                (1, 2) => {
                    let Some(place) = self.local(record, value) else {
                        if let Some((k, at)) = node(record, value)
                            && k == Kind::Member as u32
                        {
                            let member = self
                                .ctx
                                .tokens
                                .as_chunks::<{ lexer::STRIDE }>()
                                .0
                                .get(at)
                                .map(|&[_, s, e, _, _]| {
                                    String::from_utf16_lossy(
                                        &self.ctx.source[s as usize..e as usize],
                                    )
                                })
                                .unwrap_or_default();
                            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                                format!("cannot bind output into function-block output '{member}'")
                            });
                        }
                        return None;
                    };
                    if self.loops.iter().flatten().any(|v| v == &place) {
                        return None;
                    }
                    let Some(dest) = self.slot(&place) else {
                        if self.block(&place).is_some() {
                            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                                "cannot bind output into a function-block instance".into()
                            });
                        }
                        return None;
                    };
                    outputs.push((slot, dest));
                }
                _ => return None,
            }
        }
        if refs.len() != self.required(&target) {
            return None;
        }
        if standard < crate::standard_records::COUNT {
            self.packet.push(emit::CALL_STANDARD);
            emit::uint(&mut self.packet, offset as usize);
            emit::uint(&mut self.packet, standard as usize);
            self.packet
                .push(u8::from(given[0].is_some()) | u8::from(given[1].is_some()) << 1);
            for value in given.into_iter().flatten() {
                self.argument(Scalar::Bool, record, value, depth)?;
            }
            if standard as usize == crate::standard_records::RTC {
                self.position(node(record, record[i + 3])?.1)?;
            }
        } else {
            self.packet.push(emit::CALL_BLOCK);
            emit::uint(&mut self.packet, offset as usize);
            emit::uint(&mut self.packet, index as usize);
        }
        for (output, place) in outputs {
            if output.base == emit::INDIRECT {
                self.clear_slot(output);
                continue;
            }
            if output.capacity != 0 || place.capacity != 0 {
                self.copy_text(place, output)?;
                continue;
            }
            self.address(emit::STORE, place);
            self.address(emit::LOAD, output);
            if matches!(output.ty, Scalar::Time | Scalar::Dt)
                || matches!(place.ty, Scalar::Time | Scalar::Dt)
            {
                if output.ty != place.ty {
                    return None;
                }
            } else {
                self.code
                    .extend([output.ty as u32, check::STORE + place.ty as u32]);
            }
        }
        Some(())
    }

    fn case_bound(&self, at: &mut usize) -> Option<i128> {
        let sign = self.word(*at)?;
        if matches!(sign.as_str(), "-" | "+") {
            *at += 1;
        }
        if self.kind(*at)? != lexer::NUM {
            return None;
        }
        let value = numeric::case_label(&self.word(*at)?, sign == "-")?;
        *at += 1;
        Some(value)
    }

    fn case_compare(&mut self, slot: Slot, op: u8, value: i128) {
        self.packet.extend([op, Scalar::Bool as u8]);
        self.address(emit::LOAD, slot);
        if matches!(slot.ty, Scalar::Lint | Scalar::Ulint | Scalar::Lword) {
            self.packet.extend([emit::EXACT, slot.ty as u8]);
            self.packet.extend((value as u64).to_le_bytes());
        } else {
            self.packet.extend([emit::INTEGER, slot.ty as u8]);
            self.packet.extend((value as f64).to_le_bytes());
        }
    }

    // Source expressions are pure. Compare against the original value
    // until the first matching arm runs, even when that arm overwrites it.
    fn case_test(&mut self, record: &[u32], id: u32, selector: &[u8]) -> Option<()> {
        let labels = list(record, id)?;
        if !(1..=32).contains(&labels.len()) {
            return None;
        }
        let boolean = Scalar::Bool as u8;
        let compare = |out: &mut Vec<u8>, op: u8, n: i128| {
            out.extend([op, boolean]);
            out.extend(selector);
            let ty = if n > i128::from(i64::MAX) {
                Scalar::Ulint
            } else {
                Scalar::Lint
            };
            out.extend([emit::EXACT, ty as u8]);
            out.extend((n as u64).to_le_bytes());
        };
        for (i, &label) in labels.iter().enumerate() {
            let mut at = (record[2] + label) as usize;
            let lo = self.case_bound(&mut at)?;
            if i + 1 < labels.len() {
                self.packet.extend([11, boolean]); // OR
            }
            if self.word(at)? == ".." {
                at += 1;
                let hi = self.case_bound(&mut at)?;
                if lo > hi {
                    crate::diagnostics::record_tok(
                        self.ctx.tokens,
                        at.saturating_sub(1),
                        false,
                        || "CASE range must be ascending".into(),
                    );
                    return None;
                }
                self.packet.extend([10, boolean]); // AND
                compare(&mut self.packet, 18, lo);
                compare(&mut self.packet, 17, hi);
            } else {
                compare(&mut self.packet, 13, lo);
            }
        }
        Some(())
    }

    fn statements(&mut self, record: &[u32], id: u32, depth: usize) -> Option<()> {
        let items = list(record, id)?;
        let mut count = 0;
        for &item in items {
            count += self.statement_count(record, item)?;
        }
        emit::uint(&mut self.packet, count);
        for &item in items {
            self.statement(record, item, depth + 1)?;
        }
        Some(())
    }

    fn bound(&mut self, record: &[u32], id: u32, depth: usize) -> Option<()> {
        if id == 0 {
            self.packet.extend([emit::INTEGER, Scalar::Int as u8]);
            self.packet.extend(1f64.to_le_bytes());
            return Some(());
        }
        let (kind, at) = node(record, id)?;
        if kind == Kind::Unary as u32 && self.word(at)? == "-" {
            return self.argument(Scalar::Dint, record, id, depth);
        }
        let start = self.code.len();
        let first = self.patches.len();
        self.expression(record, id, depth + 1)?;
        let types = check::value(&self.code[start..])?;
        if !integer(*crate::rules::TYPES.get(*types.last()? as usize)?) {
            return None;
        }
        self.patch(first, start, &types)?;
        self.code.truncate(start);
        Some(())
    }

    fn position(&mut self, at: usize) -> Option<()> {
        let position = self.ctx.tokens.get(at * lexer::STRIDE + 1)?;
        emit::uint(&mut self.packet, self.ctx.slot as usize);
        emit::uint(
            &mut self.packet,
            position.checked_sub(self.ctx.origin)? as usize,
        );
        Some(())
    }

    fn statement(&mut self, record: &[u32], id: u32, depth: usize) -> Option<()> {
        if depth > 64 {
            return None;
        }
        let (kind, at) = node(record, id)?;
        let i = id as usize;
        if kind == Kind::Assign as u32 {
            let (target, at) = node(record, record[i + 1])?;
            if target == Kind::Member as u32 {
                let marker = self.word(at)?;
                if let Some(site) = marker.strip_prefix("OIP_FN_COPY_AT_") {
                    let (_, n) = site.split_once("__")?;
                    let count = n.parse().ok()?;
                    let left = self.local(record, record[record[i + 1] as usize + 1])?;
                    let right = self.local(record, record[i + 2])?;
                    let (dst, size) = self.copy_region(&left, count)?;
                    let (src, bytes) = self.copy_region(&right, count)?;
                    if dst.ty != src.ty
                        || size != bytes
                        || (dst.bulk_bytes == 0 && src.bulk_bytes == 0)
                    {
                        return None;
                    }
                    self.packet.push(emit::BULK_COPY);
                    self.instance_offset(dst);
                    self.instance_offset(src);
                    emit::uint(&mut self.packet, size as usize);
                    self.position(at)?;
                    return Some(());
                }
                if marker.starts_with("OIP_FN_INDEX_") {
                    let ty = self.indexed_address(emit::STORE, record, record[i + 1], &marker)?;
                    return self.argument(ty, record, record[i + 2], depth);
                }
            }
            if let Some(slot) = self.partial(record, record[i + 1]) {
                return self.store(slot, record, record[i + 2], depth);
            }
            if let Some((slot, mask)) = self.bit(record, record[i + 1]) {
                let base = record[record[i + 1] as usize + 1];
                if let Some(name) = self.local(record, base)
                    && self.loops.iter().flatten().any(|v| v == &name)
                {
                    return None;
                }
                self.packet.extend([emit::IF, 1]);
                self.expression(record, record[i + 2], depth + 1)?;
                self.code.push(check::CONDITION);
                for (op, bits) in [(11, mask), (10, !mask)] {
                    self.packet.push(1);
                    self.address(emit::STORE, slot);
                    self.packet.extend([op, slot.ty as u8]);
                    self.address(emit::LOAD, slot);
                    self.mask(slot.ty, bits);
                }
                return Some(());
            }
            let target = self.local(record, record[i + 1])?;
            if self.loops.iter().flatten().any(|v| v == &target) {
                return None;
            }
            let slot = self.slot(&target)?;
            if target.starts_with(crate::function_source::SELECTED_PIN) {
                let (kind, at) = node(record, record[i + 2])?;
                if slot.base != emit::INDIRECT || kind != Kind::Atom as u32 {
                    return None;
                }
                let source = self.word(at)?;
                if source == "0" {
                    self.clear_slot(slot);
                } else {
                    let place = self.slot(&source)?;
                    if !source.starts_with("OIP_DATA_")
                        || place.ty != slot.ty
                        || place.capacity != 0
                    {
                        return None;
                    }
                    self.bind_slot(slot, place);
                }
            } else if slot.ty == Scalar::Lint
                && (target.starts_with("OIP_PAD_RANGE_") || target.starts_with("OIP_FN_SAVED"))
            {
                // Widen the index after evaluating at the source width.
                self.address(emit::STORE, slot);
                self.packet.extend([emit::INDEX_VALUE, Scalar::Lint as u8]);
                let start = self.code.len();
                let first = self.patches.len();
                self.expression(record, record[i + 2], depth + 1)?;
                let types = check::value(&self.code[start..])?;
                let ty = *crate::rules::TYPES.get(*types.last()? as usize)?;
                if !integer(ty) || matches!(ty, Scalar::Ulint | Scalar::Lword) {
                    return None;
                }
                self.patch(first, start, &types)?;
                self.code.truncate(start);
            } else {
                self.store(slot, record, record[i + 2], depth)?;
            }
        } else if kind == Kind::Block as u32 {
            return self.call(record, i, depth);
        } else if kind == Kind::Jump as u32 {
            self.packet.push(match self.word(at)?.as_str() {
                "RETURN" => emit::RETURN,
                "EXIT" if !self.loops.is_empty() => emit::EXIT,
                "CONTINUE" if !self.loops.is_empty() => emit::CONTINUE,
                _ => return None,
            });
        } else if kind == Kind::For as u32 {
            self.packet.push(emit::FOR);
            self.position(at)?;
            let name = self.word(at + 1)?;
            let counter = self.slot(&name).filter(|s| integer(s.ty))?;
            self.packet.extend([counter.ty as u8, counter.base]);
            emit::uint(&mut self.packet, counter.offset as usize);
            for index in [2, 3, 1] {
                self.bound(record, record[i + index], depth)?;
            }
            self.loops.push(Some(name));
            self.statements(record, record[i + 4], depth)?;
            self.loops.pop();
        } else if kind == Kind::While as u32 || kind == Kind::Repeat as u32 {
            let before = kind == Kind::While as u32;
            self.packet
                .push(if before { emit::WHILE } else { emit::REPEAT });
            self.position(at)?;
            self.loops.push(None);
            if !before {
                self.statements(record, record[i + 2], depth)?;
            }
            self.expression(record, record[i + 1], depth + 1)?;
            self.code.push(check::CONDITION);
            if before {
                self.statements(record, record[i + 2], depth)?;
            }
            self.loops.pop();
        } else if kind == Kind::If as u32 || kind == Kind::Case as u32 {
            let selector = if kind == Kind::Case as u32 {
                let start = self.code.len();
                let first = self.patches.len();
                let from = self.packet.len();
                self.expression(record, record[i + 2], depth + 1)?;
                let types = check::value(&self.code[start..])?;
                if !integer(crate::rules::TYPES[*types.last()? as usize])
                    || (self.packet.len() - from).checked_mul(list(record, record[i + 1])?.len())?
                        > 65536
                {
                    return None;
                }
                self.patch(first, start, &types)?;
                self.code.truncate(start);
                Some(self.packet.split_off(from))
            } else {
                None
            };
            let arms = list(record, record[i + 1])?.as_chunks::<4>().0;
            let has_else = arms.last()?[0] == 0;
            self.packet.push(emit::IF);
            emit::uint(&mut self.packet, arms.len() - usize::from(has_else));
            for &[condition, statements, _, _] in arms {
                if condition != 0 {
                    if let Some(value) = &selector {
                        self.case_test(record, condition, value)?;
                    } else {
                        self.expression(record, condition, depth + 1)?;
                        self.code.push(check::CONDITION);
                    }
                }
                self.statements(record, statements, depth)?;
            }
            if !has_else {
                self.packet.push(0);
            }
        } else {
            return None;
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parser;
    use Scalar::*;

    fn packet(text: &str) -> Option<Vec<u8>> {
        let source: Vec<_> = text.encode_utf16().collect();
        let mut tokens = Vec::new();
        let mut tree = Vec::new();
        lexer::lex(&source, &mut tokens);
        parser::parse(&source, &tokens, &mut tree, None);
        let slot = |ty, offset| Slot {
            capacity: 0,
            bulk_bytes: 0,
            ty,
            offset,
            base: 0,
        };
        let global = Slot {
            capacity: 0,
            bulk_bytes: 0,
            ty: Dint,
            offset: 36,
            base: 1,
        };
        let ctx = Context {
            scratch: &std::cell::Cell::new(256),
            slot: 65535,
            origin: 0,
            source: &source,
            tokens: &tokens,
            tree: &tree,
            scope: &HashMap::from([
                ("N".into(), slot(Dint, 4)),
                ("B".into(), slot(Bool, 8)),
                ("R".into(), slot(Real, 12)),
                ("HALF".into(), slot(Int, 116)),
                ("LAYERIDX".into(), slot(Int, 118)),
                ("F.Q".into(), slot(Dint, 24)),
                ("PT".into(), slot(Time, 32)),
                ("TON1.Q".into(), slot(Bool, 64)),
                ("TON1.ET".into(), slot(Time, 72)),
            ]),
            globals: &HashMap::from([
                ("N".into(), global),
                ("G".into(), global),
                ("F".into(), global),
            ]),
            global_calls: &HashMap::new(),
            global_ports: &HashMap::new(),
            calls: &HashMap::from([
                ("F".into(), (16, 3)),
                ("TON1".into(), (48, u32::MAX - 7)),
                ("EDGE".into(), (96, u32::MAX)),
                ("PULSE".into(), (104, u32::MAX - 9)),
            ]),
            required: &HashMap::new(),
            global_required: &HashMap::new(),
            ports: &HashMap::from([
                ("F.A".into(), (slot(Dint, 16), 1)),
                ("F.EN".into(), (slot(Bool, 20), 1)),
                ("F.Q".into(), (slot(Dint, 24), 2)),
                ("TON1.IN".into(), (slot(Bool, 48), 1)),
                ("TON1.PT".into(), (slot(Time, 56), 1)),
                ("TON1.Q".into(), (slot(Bool, 64), 2)),
                ("TON1.ET".into(), (slot(Time, 72), 2)),
                ("EDGE.CLK".into(), (slot(Bool, 96), 1)),
                ("PULSE.IN".into(), (slot(Bool, 104), 1)),
                ("PULSE.PT".into(), (slot(Time, 112), 1)),
            ]),
        };
        lower(&mut check::Checker::default(), &[0], ctx)
    }

    #[test]
    fn local_shadow_and_global_address() {
        let code = packet("n := G;").unwrap();
        assert_eq!(
            code,
            [
                emit::SOURCE_BODY,
                1,
                emit::STORE,
                Dint as u8,
                0,
                4,
                emit::LOAD,
                Dint as u8,
                1,
                36
            ]
        );
        assert!(packet("n := f;").is_none());
        let code = packet("r := 0.1;").unwrap();
        assert_eq!(&code[code.len() - 8..], &f64::from(0.1_f32).to_le_bytes());
    }

    #[test]
    fn loops_and_literal_divisors() {
        for text in [
            "half := layerIdx / 2;",
            "FOR n := 1 TO 5 DO g := g + n; END_FOR;",
            "FOR n := g TO -3 BY -1 DO IF n = 4 THEN EXIT; ELSE CONTINUE; END_IF; END_FOR;",
            "WHILE b DO REPEAT IF n = 4 THEN CONTINUE; END_IF; UNTIL b END_REPEAT; EXIT; END_WHILE;",
            "FOR n := 3 TO 8 BY g DO f(a := n); END_FOR;",
        ] {
            let mut module = Vec::new();
            emit::emit(&packet(text).expect(text), &mut module);
            assert!(module.starts_with(b"\0asm"), "{text}");
        }
        for text in [
            "FOR n := 1 TO 2 DO n := n + 1; END_FOR;",
            "FOR n := 1 TO 2 DO f(q => N); END_FOR;",
            "FOR b := 1 TO 2 DO EXIT; END_FOR;",
            "FOR n := 1 TO missing DO EXIT; END_FOR;",
        ] {
            assert!(packet(text).is_none(), "{text}");
        }
    }

    #[test]
    fn nested_branches_and_named_block_arguments() {
        for text in [
            "IF n < 16#A THEN n := n + 2; ELSIF NOT b THEN RETURN; ELSE b := 1; END_IF;",
            "IF b THEN IF g >= n THEN f(); END_IF; END_IF;",
            "IF b THEN f(A := g + F.q, En := b, q => n); END_IF;",
            "F(en := TRUE, Q => g, a := n + 1);",
        ] {
            let mut module = Vec::new();
            emit::emit(&packet(text).unwrap(), &mut module);
            assert!(module.starts_with(b"\0asm"), "{text}");
        }
    }

    #[test]
    fn case_labels_signed_stores_and_timed_calls() {
        for text in [
            "CASE n OF 0: n := 1; 1, 2: n := -1; ELSE n := -2147483648; END_CASE;",
            "IF b THEN CASE n OF 0: IF TON1.Q THEN n := 1; END_IF; 1: RETURN; END_CASE; END_IF;",
            "ton1(IN := b AND (n = 20) AND NOT b, PT := T#600ms, ET => pt);",
            "ton1(IN := n = 2, PT := PT, Q => b);",
            "PT := TON1.ET;",
            "IF b THEN edge(CLK := b); pulse(IN := NOT b, PT := TIME#1.5s); END_IF;",
        ] {
            let mut module = Vec::new();
            emit::emit(&packet(text).unwrap(), &mut module);
            assert!(module.starts_with(b"\0asm"), "{text}");
        }
    }

    #[test]
    fn positional_functions_resolve_argument_expressions_before_the_result() {
        for text in [
            "n := abs(n) + 2;",
            "n := ABS(-5);",
            "n := MIN(ABS(n - 1), MAX(1, g, n));",
            "n := LIMIT(0, n, 100);",
            "n := SEL(n < 0, n, ABS(n));",
            "b := SEL(b, NOT b, MOVE(b));",
            "r := SQRT(ABS(r));",
            "r := SEL(b, MAX(0.1, r), MIN(r, 2.0));",
        ] {
            let mut module = Vec::new();
            emit::emit(&packet(text).unwrap(), &mut module);
            assert!(module.starts_with(b"\0asm"), "{text}");
        }
        for text in [
            "n := ABS(b);",
            "n := ABS();",
            "n := MAX(n);",
            "n := MIN(b, n);",
            "n := LIMIT(n, n);",
            "n := SEL(1, n, n);",
            "b := SEL(b, FALSE, n);",
            "n := MOVE(n, n);",
            "r := SQRT(b);",
        ] {
            assert!(packet(text).is_none(), "{text}");
        }
    }

    #[test]
    fn declines_invalid_places_calls_and_types() {
        for text in [
            "f(a := b);",
            "f(A := n, a := n + 1);",
            "f(Q := 2);",
            "f(A => n);",
            "f(unknown := n);",
            "f(Q => F.Q);",
            "f(Q => 0);",
            "n := F.A;",
            "F.Q := n;",
            "n := unknown;",
            "b := 2;",
            "b := 1.0;",
            "r := 1.0E39;",
            "r := 1E+;",
            "n := 2#102;",
            "n := 16#;",
            "n := 4294967296;",
            "n := 2147483647 + 1;",
            "n := n + TRUE;",
            "CASE b OF 0: n := 1; END_CASE;",
            "CASE n OF missing: n := 1; END_CASE;",
            "n := -2147483649;",
            "pt := 500;",
            "ton1(IN := b, PT := T#600us);",
            "ton1(IN := b, PT := n);",
            "ton1(ET => n);",
            "ton1(Q => pt);",
            "edge(CLK := 2);",
            "EXIT;",
            "CONTINUE;",
        ] {
            assert!(packet(text).is_none(), "{text}");
        }
    }

    #[test]
    fn literal_zero_divisors_emit_runtime_faults() {
        for text in ["n := n / 0;", "n := n MOD 0;"] {
            let mut module = Vec::new();
            emit::emit(&packet(text).unwrap(), &mut module);
            assert!(!module.is_empty(), "{text}");
        }
    }
}
