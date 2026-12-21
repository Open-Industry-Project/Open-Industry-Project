//! Long durations and calendar values use signed integer nanoseconds.
use super::*;
use Scalar::{Ldate, Ldt, Ltime, Ltod};

pub(crate) const MS: i64 = 1_000_000;
pub(crate) const DAY: i64 = 86_400_000 * MS;
pub(crate) fn long(t: Scalar) -> bool {
    matches!(t, Ltime | Ldate | Ltod | Ldt)
}

pub(crate) fn literal(text: &str) -> Option<Result<(Scalar, i64), String>> {
    let (head, body) = text.split_once('#')?;
    let ty = match head {
        "LT" | "LTIME" => Ltime,
        "LD" | "LDATE" => Ldate,
        "LTOD" | "LTIME_OF_DAY" => Ltod,
        "LDT" | "LDATE_AND_TIME" => Ldt,
        _ => return None,
    };
    Some(parse(ty, body).map(|ns| (ty, ns)))
}

pub(super) fn parse(ty: Scalar, body: &str) -> Result<i64, String> {
    if ty == Ltime {
        duration_ns(body).map_err(str::to_owned)
    } else {
        calendar_ns(ty, body)
    }
}

const BAD_UNIT: &str = "expected a duration with units d, h, m, s, ms, us or ns";
const TOO_LONG: &str = "duration does not fit in LTIME";
const WHOLE: &str = "LTIME needs whole nanoseconds";

fn digits<'a>(text: &mut &'a str) -> Result<&'a str, &'static str> {
    let n = text
        .bytes()
        .take_while(|c| c.is_ascii_digit() || *c == b'_')
        .count();
    let raw = &text[..n];
    if n == 0 || raw.starts_with('_') || raw.ends_with('_') || raw.contains("__") {
        return Err(BAD_UNIT);
    }
    *text = &text[n..];
    Ok(raw)
}

// Count significant positions without making a copy for digit separators.
fn decimal(digits: &str, limit: u32) -> Option<(i128, u32)> {
    let mut value = 0;
    let mut width = 0;
    for digit in digits.bytes().filter(|b| *b != b'_') {
        if width == limit {
            return None;
        }
        value = value * 10 + i128::from(digit - b'0');
        width += 1;
    }
    Some((value, width))
}

fn duration_ns(text: &str) -> Result<i64, &'static str> {
    let mut body = text.strip_prefix(['-', '+']).unwrap_or(text);
    if body.is_empty() {
        return Err("a duration needs a value and a unit, such as LT#500us");
    }
    let mut total = 0i128;
    while !body.is_empty() {
        let whole = digits(&mut body)?;
        let fraction = if let Some(rest) = body.strip_prefix('.') {
            body = rest;
            digits(&mut body)?
        } else {
            ""
        };
        let n = body.bytes().take_while(u8::is_ascii_alphabetic).count();
        let ns: i128 = match &body[..n] {
            "D" => DAY.into(),
            "H" => 3_600_000_000_000,
            "M" => 60_000_000_000,
            "S" => 1_000_000_000,
            "MS" => MS.into(),
            "US" => 1_000,
            "NS" => 1,
            _ => return Err(BAD_UNIT),
        };
        // Split whole and fractional terms so multiplying a very large
        // component by a day cannot overflow the intermediate.
        let (whole, _) = decimal(whole.trim_start_matches(['0', '_']), 19).ok_or(TOO_LONG)?;
        let (fraction, places) = decimal(fraction.trim_end_matches(['0', '_']), 16).ok_or(WHOLE)?;
        total += whole * ns;
        if places != 0 {
            let divisor = 10i128.pow(places);
            let numerator = fraction * ns;
            if numerator % divisor != 0 {
                return Err(WHOLE);
            }
            total += numerator / divisor;
        }
        if total > 1i128 << 63 {
            return Err(TOO_LONG);
        }
        body = &body[n..];
        if let Some(rest) = body.strip_prefix('_') {
            if rest.is_empty() {
                return Err("a duration cannot end in \"_\"");
            }
            body = rest;
        }
    }
    i64::try_from(if text.starts_with('-') { -total } else { total }).map_err(|_| TOO_LONG)
}

fn calendar_ns(ty: Scalar, text: &str) -> Result<i64, String> {
    let kind = match ty {
        Ldate => "LDATE",
        Ltod => "LTOD",
        _ => "LDT",
    };
    let (main, sub) = if let Some((whole, f)) = text.split_once('.') {
        if ty == Ldate {
            return Err("LDATE needs a date without a fraction".into());
        }
        if !(1..=9).contains(&f.len()) || !f.bytes().all(|c| c.is_ascii_digit()) {
            return Err(format!("{kind} needs one to nine fractional second digits"));
        }
        (
            whole,
            f.parse::<i64>().unwrap() * 10i64.pow(9 - f.len() as u32),
        )
    } else {
        (text, 0)
    };
    let bad = match ty {
        Ldate => "expected a date such as D#2024-02-28",
        Ltod => "expected a time of day such as TOD#23:59:59.5",
        _ => "expected a date and time such as DT#2024-02-28-12:00:00",
    };
    let (date, time) = match ty {
        Ldate => (Some(main), None),
        Ltod => (None, Some(main)),
        _ => {
            let (d, t) = main.rsplit_once('-').ok_or(bad)?;
            (Some(d), Some(t))
        }
    };
    let mut ns = i128::from(sub);
    if let Some(d) = date {
        let mut fields = d.split('-');
        let year = calendar::component(fields.next().ok_or(bad)?, 4).ok_or(bad)?;
        let month = calendar::component(fields.next().ok_or(bad)?, 2).ok_or(bad)?;
        let day = calendar::component(fields.next().ok_or(bad)?, 2).ok_or(bad)?;
        if fields.next().is_some() {
            return Err(bad.into());
        }
        let days = calendar::days_since_epoch(year, month, day)
            .ok_or_else(|| format!("{d} is not a date"))?;
        if days < 0 {
            return Err(format!("{kind} before 1970-01-01"));
        }
        ns += i128::from(days) * i128::from(DAY);
    }
    if let Some(t) = time {
        let mut fields = t.split(':');
        let h = calendar::component(fields.next().ok_or(bad)?, 2).ok_or(bad)?;
        let m = calendar::component(fields.next().ok_or(bad)?, 2).ok_or(bad)?;
        let raw = fields.next().ok_or(bad)?;
        let s = calendar::component(raw, 2).ok_or(bad)?;
        if fields.next().is_some() {
            return Err(bad.into());
        }
        if h >= 24 {
            return Err(format!("hour {h} is not 0 to 23"));
        }
        if m >= 60 {
            return Err(format!("minute {m} is not 0 to 59"));
        }
        if s >= 60 {
            return Err(format!("second {raw} is not below 60"));
        }
        ns += i128::from(h * 3600 + m * 60 + s) * 1_000_000_000;
    }
    i64::try_from(ns).map_err(|_| format!("{kind} past 2262-04-11-23:47:16.854775807"))
}

use Scalar::{Bool, Date, Dt, Int, Lint, Lreal, Time, Tod, Ulint};
pub(crate) const TO_NS: u8 = 0;
pub(crate) const TO_MS: u8 = 1;
pub(crate) const DAY_PART: u8 = 2;
pub(crate) const CLOCK_PART: u8 = 3;
pub(crate) const SUM: u8 = 4;
pub(crate) const DIFF: u8 = 5;
pub(crate) const SCALE: u8 = 6;

pub(super) struct Value {
    pub ty: Scalar,
    pub packet: Vec<u8>,
}
impl Value {
    fn exact(ty: Scalar, n: i64) -> Self {
        let mut packet = vec![emit::EXACT, ty as u8];
        packet.extend(n.to_le_bytes());
        Self { ty, packet }
    }
    fn number(ty: Scalar, n: f64) -> Self {
        let mut packet = vec![emit::INTEGER, ty as u8];
        packet.extend(n.to_le_bytes());
        Self { ty, packet }
    }
    fn constant(&self) -> Option<f64> {
        if self.packet.first() != Some(&emit::INTEGER) {
            return None;
        }
        Some(f64::from_le_bytes(self.packet[2..].try_into().ok()?))
    }
    fn combine(ty: Scalar, mut packet: Vec<u8>, args: impl IntoIterator<Item = Self>) -> Self {
        for arg in args {
            packet.extend(arg.packet);
        }
        Self { ty, packet }
    }
    fn builtin(ty: Scalar, op: u8, args: Vec<Self>) -> Option<Self> {
        let n = u8::try_from(args.len()).ok()?;
        Some(Self::combine(
            ty,
            vec![emit::CALL_BUILTIN, ty as u8, op, n],
            args,
        ))
    }
}
struct Site<'a> {
    slot: u32,
    delta: u32,
    name: &'a str,
}
impl Site<'_> {
    fn position(&self, packet: &mut Vec<u8>) {
        emit::uint(packet, self.slot as usize);
        emit::uint(packet, self.delta as usize);
    }
    fn operation(&self, ty: Scalar, op: u8, args: impl IntoIterator<Item = Value>) -> Value {
        let mut packet = vec![emit::LONG_TIME, ty as u8, op];
        self.position(&mut packet);
        Value::combine(ty, packet, args)
    }
    fn convert(&self, mut arg: Value, to: Scalar) -> Option<Value> {
        let from = arg.ty;
        if !long(from) && !long(to) {
            return None;
        }
        if from == to {
            return Some(arg);
        }
        let numeric = |t: Scalar| t.number() || t.bits() || t == Bool;
        if from == Ltime && numeric(to) || to == Ltime && numeric(from) {
            // LTIME already occupies signed nanoseconds in the arena.
            // Numeric conversions preserve that unit, unlike TIME.
            let round = self.name.starts_with("REAL_TO_")
                || self.name.starts_with("LREAL_TO_")
                || self.name.starts_with("TO_") && from.real();
            return Value::builtin(
                to,
                if round {
                    builtin::ROUND
                } else {
                    builtin::CONVERT
                },
                vec![arg],
            );
        }
        if !matches!(
            (from, to),
            (Ltime, Time)
                | (Time, Ltime)
                | (Ldate, Date)
                | (Date, Ldate)
                | (Ltod, Tod)
                | (Tod, Ltod)
                | (Dt | Ldt, Ldt | Dt | Date | Ldate | Tod | Ltod)
        ) {
            return None;
        }
        if !long(from) {
            arg = self.operation(if from == Dt { Ldt } else { to }, TO_NS, [arg]);
        }
        if matches!(from, Dt | Ldt) {
            arg = match to {
                Date | Ldate => self.operation(Ldate, DAY_PART, [arg]),
                Tod | Ltod => self.operation(Ltod, CLOCK_PART, [arg]),
                _ => arg,
            }
        }
        Some(if long(to) {
            arg
        } else {
            self.operation(to, TO_MS, [arg])
        })
    }
    fn arithmetic(&self, mut args: Vec<Value>) -> Option<Value> {
        let name = self.name;
        if args.len() < 2 || args.len() > 255 {
            return None;
        }
        let (a, b) = (args[0].ty, args[1].ty);
        let sub = match (name, a, b) {
            ("+" | "ADD", _, _)
            | ("ADD_LTIME", Ltime, Ltime)
            | ("ADD_LDT_LTIME", Ldt, Ltime)
            | ("ADD_LTOD_LTIME", Ltod, Ltime) => false,
            ("-" | "SUB", _, _)
            | ("SUB_LTIME", Ltime, Ltime)
            | ("SUB_LDT_LTIME", Ldt, Ltime)
            | ("SUB_LTOD_LTIME", Ltod, Ltime)
            | ("SUB_LDATE_LDATE", Ldate, Ldate)
            | ("SUB_LDT_LDT", Ldt, Ldt)
            | ("SUB_LTOD_LTOD", Ltod, Ltod) => true,
            _ => return self.scale(args),
        };
        if name != "ADD" && args.len() != 2 {
            return None;
        }
        let mut acc = args.remove(0);
        if !long(acc.ty) {
            return None;
        }
        let op = if sub {
            crate::rules::Op::Sub
        } else {
            crate::rules::Op::Add
        };
        for arg in args {
            let ty = crate::rules::binary(op, acc.ty, arg.ty)?;
            acc = if ty == Ltime {
                Value::combine(ty, vec![if sub { 20 } else { 19 }, ty as u8], [acc, arg])
            } else {
                self.operation(ty, if sub { DIFF } else { SUM }, [acc, arg])
            };
        }
        Some(acc)
    }
    fn scale(&self, mut values: Vec<Value>) -> Option<Value> {
        let div = match self.name {
            "MUL" | "*" | "MUL_LTIME" => false,
            "DIV" | "/" | "DIV_LTIME" => true,
            _ => return None,
        };
        if self.name != "MUL" && values.len() != 2 {
            return None;
        }
        let index = values.iter().position(|v| v.ty == Ltime)?;
        if index != 0 && (div || self.name == "MUL_LTIME") {
            return None;
        }
        let value = values.remove(index);
        if values.len() == 1 && values[0].ty.number() && !values[0].ty.real() {
            if div && values[0].ty == Ulint {
                return None;
            }
            let mut packet = vec![if div { emit::DIV_AT } else { 21 }, Ltime as u8];
            if div {
                self.position(&mut packet);
            }
            return Some(Value::combine(Ltime, packet, [value, values.pop()?]));
        }
        let (mut numerator, mut denominator) = (1i64, 1i64);
        for factor in values {
            if !factor.ty.number() {
                return None;
            }
            let decimal = factor.constant()?.to_string();
            let (whole, frac) = decimal.split_once('.').unwrap_or((&decimal, ""));
            let p = format!("{whole}{frac}").parse::<i64>().ok()?;
            let q = 10i64.checked_pow(frac.len().try_into().ok()?)?;
            numerator = numerator.checked_mul(if div { q } else { p })?;
            denominator = denominator.checked_mul(if div { p } else { q })?;
        }
        if denominator == 0 {
            let mut packet = vec![emit::DIV_AT, Ltime as u8];
            self.position(&mut packet);
            return Some(Value::combine(
                Ltime,
                packet,
                [value, Value::exact(Lint, 0)],
            ));
        }
        if denominator < 0 {
            numerator = numerator.checked_neg()?;
            denominator = denominator.checked_neg()?;
        }
        let (mut p, mut q) = (numerator.checked_abs()?, denominator);
        while q != 0 {
            (p, q) = (q, p % q);
        }
        numerator /= p;
        denominator /= p;
        (denominator - 1).checked_mul(numerator.checked_abs()?)?;
        let mut packet = vec![emit::LONG_TIME, Ltime as u8, SCALE];
        self.position(&mut packet);
        packet.extend(numerator.to_le_bytes());
        packet.extend(denominator.to_le_bytes());
        Some(Value::combine(Ltime, packet, [value]))
    }
}

fn type_name(name: &str) -> Option<Scalar> {
    crate::source::scalar(name).or_else(|| calendar::type_name(name))
}

fn components(
    b: &Body<'_>,
    record: &[u32],
    args: &[[u32; 2]],
    named: bool,
    ty: Scalar,
    site: &Site<'_>,
) -> Option<Value> {
    let pins: &[&str] = match ty {
        Date | Ldate => &["YEAR", "MONTH", "DAY"],
        Tod | Ltod => &["HOUR", "MINUTE", "SECOND", "MILLISECOND"],
        Dt | Ldt => &[
            "YEAR",
            "MONTH",
            "DAY",
            "HOUR",
            "MINUTE",
            "SECOND",
            "MILLISECOND",
        ],
        _ => return None,
    };
    if args.len() != pins.len() && !named {
        return None;
    }
    use Scalar::{Dint, Sint, Uint, Usint};
    let mut nums: [Option<Value>; 7] = std::array::from_fn(|_| None);
    let mut fields = [0; 7];
    let mut dynamic = false;
    let offset = if matches!(ty, Tod | Ltod) { 3 } else { 0 };
    for (i, &[pin, arg]) in args.iter().enumerate() {
        let j = offset
            + if named {
                let n = b.word(record[2].checked_add(pin)? as usize)?;
                pins.iter().position(|&p| p == n)?
            } else {
                i
            };
        let (k, at) = node(record, arg)?;
        let value = if k == Kind::Unary as u32 && b.word(at)? == "-" {
            let (child, token) = node(record, record[arg as usize + 1])?;
            if child != Kind::Atom as u32 || b.kind(token)? != lexer::NUM {
                return None;
            }
            let raw = crate::source::whole(&b.word(token)?)?;
            let n = i32::try_from(-i128::from(raw)).ok()?;
            fields[j] = n;
            Value::number(Dint, n.into())
        } else if k == Kind::Atom as u32 && b.kind(at)? == lexer::NUM {
            let text = b.word(at)?;
            let n = if let Some((t, data)) = numeric::typed(&text) {
                if !t.number() || t.real() {
                    return None;
                }
                if matches!(t, Lint | Ulint) {
                    i32::try_from(u64::from_le_bytes(data)).ok()?
                } else {
                    let f = f64::from_le_bytes(data);
                    if !(0.0..=i32::MAX as f64).contains(&f) {
                        return None;
                    }
                    f as i32
                }
            } else {
                i32::try_from(crate::source::whole(&text)?).ok()?
            };
            fields[j] = n;
            Value::number(Dint, n.into())
        } else {
            let slot = b.read_slot(record, arg)?;
            if !matches!(slot.ty, Sint | Usint | Int | Uint | Dint) {
                return None;
            }
            dynamic = true;
            let mut packet = vec![emit::LOAD, slot.ty as u8, slot.base];
            emit::uint(&mut packet, slot.offset as usize);
            Value {
                ty: slot.ty,
                packet,
            }
        };
        if nums[j].replace(value).is_some() {
            return None;
        }
    }
    let kind = calendar::TEXT_TYPES.iter().position(|&t| t == ty)? as u8;
    // An impossible date faults only when execution reaches the call.
    if !dynamic && let Ok(bits) = calendar::compose_time(u32::from(kind), fields) {
        return if long(ty) {
            Some(Value::exact(ty, bits))
        } else {
            Some(Value::number(ty, f64::from_bits(bits as u64)))
        };
    }
    // The import has a fixed signature. Date-only and clock-only
    // builders supply zero for the unused fields.
    let mut packet = vec![emit::COMPOSE_TIME, ty as u8, kind];
    site.position(&mut packet);
    Some(Value::combine(
        ty,
        packet,
        nums.into_iter()
            .map(|v| v.unwrap_or_else(|| Value::number(Int, 0.))),
    ))
}
fn literal_value(text: &str) -> Option<Value> {
    if let Some(v) = literal(text) {
        let (ty, ns) = v.ok()?;
        return Some(Value::exact(ty, ns));
    }
    if let Some(ms) = duration(text) {
        return Some(Value::number(Time, ms));
    }
    if let Some((t, n)) = calendar::literal(text) {
        return Some(Value::number(t, n));
    }
    if let Some((t, data)) = numeric::typed(text) {
        if !t.number() {
            return None;
        }
        return Some(if matches!(t, Lint | Ulint) {
            Value::exact(t, i64::from_le_bytes(data))
        } else {
            Value::number(t, f64::from_le_bytes(data))
        });
    }
    let (n, real) = number(text)?;
    if !real && n > 32767. {
        return None;
    }
    Some(Value::number(if real { Lreal } else { Int }, n))
}

pub(super) fn expression(b: &Body<'_>, record: &[u32], id: u32, depth: usize) -> Option<Value> {
    if depth > 64 {
        return None;
    }
    let (kind, at) = node(record, id)?;
    let i = id as usize;
    let name = b.word(at)?;
    if kind == Kind::Atom as u32 || kind == Kind::Member as u32 {
        if b.kind(at)? == lexer::NUM {
            return literal_value(&name);
        }
        if matches!(name.as_str(), "TRUE" | "FALSE") && kind == Kind::Atom as u32 {
            return Some(Value {
                ty: Bool,
                packet: vec![BOOLEAN, Bool as u8, u8::from(name == "TRUE")],
            });
        }
        let slot = b.read_slot(record, id)?;
        if slot.capacity != 0 {
            return None;
        }
        let mut packet = vec![emit::LOAD, slot.ty as u8, slot.base];
        emit::uint(&mut packet, slot.offset as usize);
        return Some(Value {
            ty: slot.ty,
            packet,
        });
    }
    let site = Site {
        slot: b.ctx.slot,
        delta: b
            .ctx
            .tokens
            .get(at * lexer::STRIDE + 1)?
            .checked_sub(b.ctx.origin)?,
        name: &name,
    };
    let child = |arg| expression(b, record, arg, depth + 1);
    if kind == Kind::Unary as u32 {
        let arg = child(record[i + 1])?;
        if arg.ty != Ltime {
            return None;
        }
        return match name.as_str() {
            "-" => Some(Value::combine(Ltime, vec![emit::NEG, Ltime as u8], [arg])),
            "+" => Some(arg),
            _ => None,
        };
    }
    let pair;
    let ordered;
    let mut defaults = None;
    let args = if kind == Kind::Binary as u32 {
        pair = [[0, record[i + 1]], [0, record[i + 2]]];
        &pair[..]
    } else if kind == Kind::Call as u32 {
        let args = list(record, record[i + 1])?.as_chunks::<2>().0;
        if let Some(ty) = name.strip_prefix("CONCAT_").and_then(calendar::type_name) {
            return components(b, record, args, record[i + 2] != 0, ty, &site);
        }
        if record[i + 2] != 0
            && let Some(pins) = match name.as_str() {
                "ADD_LTIME" | "SUB_LTIME" => Some([Ltime, Ltime]),
                "ADD_LTOD_LTIME" | "SUB_LTOD_LTIME" => Some([Ltod, Ltime]),
                "ADD_LDT_LTIME" | "SUB_LDT_LTIME" => Some([Ldt, Ltime]),
                "CONCAT_DATE_TOD" => Some([Date, Tod]),
                "CONCAT_LDATE_LTOD" => Some([Ldate, Ltod]),
                "CONCAT_DATE_LTOD" => Some([Date, Ltod]),
                "CONCAT_LDATE_TOD" => Some([Ldate, Tod]),
                _ => None,
            }
        {
            defaults = Some(pins);
            ordered = b.formal(builtin::SUB, record[2], args)?;
            &ordered
        } else {
            if record[i + 2] != 0
                && (args.len() != 1 || b.word((record[2] + args[0][0]) as usize)? != "IN")
            {
                return None;
            }
            args
        }
    } else {
        return None;
    };
    if args.is_empty() || args.len() > 255 || defaults.is_none() && args.iter().any(|a| a[1] == 0) {
        return None;
    }
    if let [[_, id]] = args
        && let Some((from, to)) = name
            .split_once("_TO_")
            .or_else(|| name.strip_prefix("TO_").map(|s| ("", s)))
    {
        let ty = type_name(to)?;
        let (k, at) = node(record, *id)?;
        if long(ty) && k == Kind::Atom as u32 && b.kind(at)? == lexer::STR {
            let (src, units) = crate::source::quoted(b.ctx.source, b.ctx.tokens, at)?;
            if !matches!(src, Scalar::String | Scalar::Wstring)
                || (!from.is_empty() && type_name(from)? != src)
            {
                return None;
            }
            let text = String::from_utf16(&units).ok()?.to_ascii_uppercase();
            let raw = text.trim();
            let body = if literal(raw).is_some() {
                raw.split_once('#')?.1
            } else {
                raw
            };
            return Some(Value::exact(ty, parse(ty, body).unwrap_or(0)));
        }
        let arg = child(*id)?;
        if !from.is_empty()
            && type_name(from)? != arg.ty
            && (ty != Ltime
                || crate::standard::plan(&[
                    2,
                    28,
                    type_name(from)? as u32,
                    ty as u32,
                    0,
                    arg.ty as u32,
                ])
                .is_empty())
        {
            return None;
        }
        return site.convert(arg, ty);
    }
    let mut values = args
        .iter()
        .enumerate()
        .map(|(i, a)| {
            if a[1] != 0 {
                return child(a[1]);
            }
            let t = *defaults?.get(i)?;
            Some(if long(t) {
                Value::exact(t, 0)
            } else {
                Value::number(t, 0.)
            })
        })
        .collect::<Option<Vec<_>>>()?;
    let t = values[0].ty;
    match (name.as_str(), values.len()) {
        ("CONCAT_DATE_TOD", 2) if t == Date && values[1].ty == Tod => {
            let mut packet = vec![emit::CALL_BUILTIN, Dt as u8, calendar::CHECK_DT, 1];
            site.position(&mut packet);
            packet.extend([19, Dt as u8]);
            Some(Value::combine(Dt, packet, values))
        }
        ("CONCAT_LDATE_LTOD" | "CONCAT_DATE_LTOD" | "CONCAT_LDATE_TOD", 2) => {
            let rhs = values.pop()?;
            let lhs = values.pop()?;
            let expected = match name.as_str() {
                "CONCAT_LDATE_LTOD" => (Ldate, Ltod),
                "CONCAT_DATE_LTOD" => (Date, Ltod),
                _ => (Ldate, Tod),
            };
            if (lhs.ty, rhs.ty) != expected {
                return None;
            }
            Some(site.operation(
                Ldt,
                SUM,
                [site.convert(lhs, Ldate)?, site.convert(rhs, Ltod)?],
            ))
        }
        ("SEL", 3) if t == Bool && long(values[1].ty) && values[1].ty == values[2].ty => {
            Value::builtin(values[1].ty, builtin::SEL, values)
        }
        ("MIN" | "MAX", 2..) if long(t) && values.iter().all(|v| v.ty == t) => Value::builtin(
            t,
            if name == "MIN" {
                builtin::MIN
            } else {
                builtin::MAX
            },
            values,
        ),
        ("=" | "<>" | "<" | ">" | "<=" | ">=" | "EQ" | "NE" | "LT" | "GT" | "LE" | "GE", 2)
            if (long(t) || matches!(t, Date | Dt | Tod)) && values[1].ty == t =>
        {
            let tag = match name.as_str() {
                "EQ" => 13,
                "NE" => 14,
                "LT" => 15,
                "GT" => 16,
                "LE" => 17,
                "GE" => 18,
                _ => binary(&name)?.0,
            };
            Some(Value::combine(Bool, vec![tag, Bool as u8], values))
        }
        _ => site.arithmetic(values),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn direct(s: &str) -> bool {
        crate::Compiler::default()
            .compile(&s.encode_utf16().collect::<Vec<_>>())
            .is_some()
    }
    #[test]
    fn checked_live_calendar_builders_use_all_component_widths() {
        assert!(direct(
            "VAR y:DINT; m:USINT; d:UINT; h:SINT; i:INT; x:DT; z:LDATE; t:LTOD; END_VAR
            x:=CONCAT_DT(y,m,d,h,i,0,1);
            z:=CONCAT_LDATE(DAY:=d,YEAR:=y,MONTH:=m);
            t:=CONCAT_LTOD(h,i,0,1);"
        ));
        assert!(!direct(
            "VAR y:REAL; x:DATE; END_VAR x:=CONCAT_DATE(y,2,29);"
        ));
        let build = super::calendar::compose_time;
        assert_eq!(build(7, [1970, 1, 1, 0, 0, 0, 1]), Ok(1_000_000));
        assert!(build(3, [2024, 2, 29, 23, 59, 59, 999]).is_ok());
        for parts in [
            [2023, 2, 29, 0, 0, 0, 0],
            [2024, 3, 1, 24, 0, 0, 0],
            [2024, 3, 1, 0, -1, 0, 0],
            [2106, 2, 7, 6, 28, 15, 1],
        ] {
            assert!(build(3, parts).is_err());
        }
        assert!(build(7, [2262, 4, 11, 23, 47, 16, 855]).is_err());
    }

    #[test]
    fn calendar_edges_and_fractional_components_are_integral_nanoseconds() {
        for (text, ty, value) in [
            ("LT#-9223372036854775808NS", Ltime, i64::MIN),
            ("LT#1D_1H2M3S4MS5US6NS", Ltime, 90_123_004_005_006),
            ("LT#0.000000001S", Ltime, 1),
            ("LT#00_0_1.2_50_0S", Ltime, 1_250_000_000),
            ("LT#9_223_372_036_854_775_807NS", Ltime, i64::MAX),
            ("LT#0_000.0_0NS", Ltime, 0),
            ("LTOD#23:59:59.999999999", Ltod, DAY - 1),
            ("LDATE#2024-02-29", Ldate, 1_709_164_800_000_000_000),
            ("LDT#2262-04-11-23:47:16.854775807", Ldt, i64::MAX),
        ] {
            assert_eq!(literal(text).unwrap(), Ok((ty, value)));
        }
        for text in [
            "LT#0.0001US",
            "LT#1MS_",
            "LT#1__0NS",
            "LT#1.0__0S",
            "LT#9_223_372_036_854_775_808NS",
            "LT#1S2",
            "LT#1.2NS",
            "LT#9223372036854775808NS",
            "LTOD#24:00:00",
            "LDT#2262-04-11-23:47:16.854775808",
            "LD#2100-02-29",
            "LD#1969-12-31",
        ] {
            assert!(literal(text).unwrap().is_err(), "{text}");
        }
    }
    #[test]
    fn typed_calls_and_mixed_duration_rejection() {
        assert!(direct(
            "VAR a: LTIME := LT#9007199254740993ns; b: LTIME; t: LDT; d:LDATE; x:STRING; END_VAR
        b:=MUL_LTIME(a,0.5); t:=CONCAT_LDT(2024,2,29,1,2,3,4)+b;
        d:=LDT_TO_LDATE(t); x:=LDT_TO_STRING(t);"
        ));
        for expr in [
            "T#1s",
            "LT#1ns+T#1s",
            "LT#1ns*TRUE",
            "ADD(LT#1ns,T#1s)",
            "LINT#2",
            "LT#0.1ns",
        ] {
            assert!(
                !direct(&format!("VAR n:LTIME; END_VAR n:={expr};")),
                "{expr}"
            );
        }
    }
    #[test]
    fn calendar_diagnostics_mark_units_and_invalid_operators() {
        for (ty, expr, at, why) in [
            (
                "LTIME",
                "LT#1s + T#1s",
                6,
                "+ on LTIME needs both operands to be LTIME (got TIME)",
            ),
            (
                "LTIME",
                "LT#0.5ns",
                0,
                "LT#0.5ns: LTIME needs whole nanoseconds",
            ),
            (
                "TOD",
                "CONCAT_TOD(1, 2, 3.5, 4)",
                0,
                "'CONCAT_TOD' SECOND needs an integer, got REAL",
            ),
            (
                "TIME",
                "LTIME_TO_TIME(T#1ms)",
                0,
                "LTIME_TO_TIME needs LTIME, got TIME",
            ),
        ] {
            let s = format!("VAR x : {ty}; END_VAR\nx := {expr};");
            let ds = crate::diagnostics::diagnose(&s.encode_utf16().collect::<Vec<_>>());
            assert_eq!(ds.len(), 1, "{expr}");
            assert_eq!((ds[0].column, ds[0].message.as_str()), (6 + at, why));
        }
    }
}
