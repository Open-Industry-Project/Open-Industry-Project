//! Calendar values use UTC milliseconds in both hosts. Keep dates and
//! durations distinct while checking, then use the shared scalar writer.
use super::*;
use crate::rules::{Op, binary as result_type};
use Scalar::*;

pub(crate) const CHECK_TOD: u8 = 70;
pub(crate) const CHECK_DT: u8 = 71;
pub(crate) const DATE_PART: u8 = 72;
pub(crate) const TOD_PART: u8 = 73;
pub(crate) const CHECK_RTC: u8 = 74;
pub(crate) const DAY: f64 = 86_400_000.;
pub(crate) const LAST: f64 = 4_294_967_295_000.;

pub(crate) const TEXT_TYPES: [Scalar; 8] = [Time, Date, Tod, Dt, Ltime, Ldate, Ltod, Ldt];

/// Checked calendar builder used by constant folding and both scan hosts.
/// Short timestamps return f64 milliseconds as bits, long ones i64 nanoseconds.
pub fn compose_time(kind: u32, fields: [i32; 7]) -> Result<i64, std::string::String> {
    let [year, month, day, hour, minute, second, ms] = fields;
    let ty = match TEXT_TYPES.get(kind as usize) {
        Some(&ty) if !matches!(ty, Time | Ltime) => ty,
        _ => return Err("Invalid calendar type".into()),
    };
    let has_date = !matches!(ty, Tod | Ltod);
    let has_time = !matches!(ty, Date | Ldate);
    let name = || format!("{ty:?}").to_ascii_uppercase();
    if (has_date && fields[..3].iter().any(|&x| x < 0))
        || (has_time && fields[3..].iter().any(|&x| x < 0))
    {
        return Err(format!("{} needs non-negative calendar components", name()));
    }
    if has_time && ms > 999 {
        return Err(format!("millisecond {ms} is not 0 to 999"));
    }
    let mut total = 0;
    if has_date {
        let days = days_since_epoch(year as u32, month as u32, day as u32)
            .ok_or_else(|| format!("{year}-{month}-{day} is not a date"))?;
        total = days * DAY as i64;
    }
    if has_time {
        if hour > 23 {
            return Err(format!("hour {hour} is not 0 to 23"));
        }
        if minute > 59 {
            return Err(format!("minute {minute} is not 0 to 59"));
        }
        if second > 59 {
            return Err(format!("second {second} is not below 60"));
        }
        total += i64::from(((hour * 60 + minute) * 60 + second) * 1000 + ms);
    }
    if long_calendar::long(ty) {
        if total < 0 {
            return Err(format!("{} before 1970-01-01", name()));
        }
        total
            .checked_mul(1_000_000)
            .ok_or_else(|| format!("{} past 2262-04-11-23:47:16.854775807", name()))
    } else if total < 0 || total > LAST as i64 {
        let target = if ty == Date { "DATE" } else { "DATE_AND_TIME" };
        let bound = if total < 0 {
            "before 1970-01-01"
        } else {
            "past 2106-02-07-06:28:15"
        };
        Err(format!(
            "{target} {bound}, which a target's {} cannot hold",
            name()
        ))
    } else {
        Ok((total as f64).to_bits() as i64)
    }
}

// The string conversion accepts embedded components, including a bare "1s".
// Literal syntax is stricter. Match the editor's whitespace and sign rules.
fn whitespace(c: char) -> bool {
    c == '\u{feff}' || c != '\u{85}' && c.is_whitespace()
}

fn duration_ms(text: &str) -> f64 {
    let negative = text.starts_with('-')
        || text
            .split('#')
            .skip(1)
            .any(|s| s.trim_start_matches(whitespace).starts_with('-'));
    let mut total = 0.;
    let mut tail = text;
    while let Some(at) = tail.find(|c: char| c.is_ascii_digit()) {
        let number = &tail[at..];
        let mut end = number.bytes().take_while(u8::is_ascii_digit).count();
        if number.as_bytes().get(end) == Some(&b'.')
            && number
                .as_bytes()
                .get(end + 1)
                .is_some_and(u8::is_ascii_digit)
        {
            end += 1 + number[end + 1..]
                .bytes()
                .take_while(u8::is_ascii_digit)
                .count();
        }
        tail = number[end..].trim_start_matches(whitespace);
        let scale = if tail.starts_with("MS") {
            1.
        } else if tail.starts_with('S') {
            1000.
        } else if tail.starts_with('M') {
            60_000.
        } else if tail.starts_with('H') {
            3_600_000.
        } else if tail.starts_with('D') {
            DAY
        } else {
            // A second dot may begin another candidate, as in "1.2.3s".
            if tail.starts_with('.')
                && let Some(dot) = number[..end].find('.')
            {
                tail = &number[dot + 1..];
            }
            continue;
        };
        total += number[..end].parse::<f64>().unwrap_or(0.) * scale;
    }
    if negative { -total } else { total }
}

/// Parse a calendar string from the scan ABI. The result contains the bits
/// of either a millisecond double or a signed count of nanoseconds.
pub fn parse_time_text(kind: u8, text: &str) -> i64 {
    let Some(&ty) = TEXT_TYPES.get(kind as usize) else {
        return 0;
    };
    // Runtime imports uppercase during UTF-16 decoding. A source literal
    // can still contain lowercase text inside its quotes.
    let mut raw = text.trim_matches(whitespace);
    let upper;
    if raw.bytes().any(|c| c.is_ascii_lowercase()) {
        upper = raw.to_ascii_uppercase();
        raw = &upper;
    }
    if ty == Time {
        return duration_ms(raw).to_bits() as i64;
    }
    let long = long_calendar::long(ty);
    let body = match raw.split_once('#') {
        Some((head, s))
            if type_name(head).is_some_and(|t| long_calendar::long(t) == long)
                || (!long && head == "D")
                || long && matches!(head, "LT" | "LD" | "LTIME") =>
        {
            s
        }
        _ => raw,
    };
    if long {
        long_calendar::parse(ty, body).unwrap_or(0)
    } else {
        literal_body(ty, body).map_or(0, |ms| ms.to_bits() as i64)
    }
}

pub(crate) fn type_name(name: &str) -> Option<Scalar> {
    Some(match name {
        "DATE" => Date,
        "TOD" | "TIME_OF_DAY" => Tod,
        "DT" | "DATE_AND_TIME" => Dt,
        "LDATE" => Ldate,
        "LTOD" | "LTIME_OF_DAY" => Ltod,
        "LDT" | "LDATE_AND_TIME" => Ldt,
        _ => return None,
    })
}

pub(super) fn component(s: &str, n: usize) -> Option<u32> {
    if s.len() > n || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

pub(crate) fn days_since_epoch(year: u32, month: u32, day: u32) -> Option<i64> {
    if !(100..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let months = [
        31,
        28 + u32::from(leap),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=months[month as usize - 1]).contains(&day) {
        return None;
    }
    let years = |y: i64| 365 * y + y / 4 - y / 100 + y / 400;
    Some(
        years(i64::from(year) - 1) - years(1969)
            + i64::from(months[..month as usize - 1].iter().sum::<u32>() + day - 1),
    )
}

pub(crate) fn literal(text: &str) -> Option<(Scalar, f64)> {
    let (name, rest) = text.split_once('#')?;
    let ty = if name == "D" { Date } else { type_name(name)? };
    Some((ty, literal_body(ty, rest)?))
}

fn literal_body(ty: Scalar, rest: &str) -> Option<f64> {
    if !matches!(ty, Date | Dt | Tod) {
        return None;
    }
    let mut ms = 0.;
    let mut parts = rest.split('-');
    if ty != Tod {
        let year = component(parts.next()?, 4)?;
        let month = component(parts.next()?, 2)?;
        let day = component(parts.next()?, 2)?;
        let days = u32::try_from(days_since_epoch(year, month, day)?).ok()?;
        ms = f64::from(days) * DAY;
    }
    if ty != Date {
        let mut hms = parts.next()?.split(':');
        let h = component(hms.next()?, 2)?;
        let m = component(hms.next()?, 2)?;
        let s = hms.next()?;
        let seconds = s.split_once('.').map_or(s, |(whole, _)| whole);
        if hms.next().is_some() || h > 23 || m > 59 || component(seconds, 2)? >= 60 {
            return None;
        }
        if let Some((_, fraction)) = s.split_once('.')
            && (fraction.is_empty() || !fraction.bytes().all(|b| b.is_ascii_digit()))
        {
            return None;
        }
        let sec = s.parse::<f64>().ok()?;
        if sec >= 60. {
            return None;
        }
        ms += f64::from(h * 3600000 + m * 60000) + (sec * 1e6).round() / 1000.;
    }
    (parts.next().is_none() && ms <= LAST && (ty != Tod || ms < DAY)).then_some(ms)
}

struct Value {
    ty: Scalar,
    bytes: Vec<u8>,
}
fn constant(ty: Scalar, n: f64) -> Value {
    let mut bytes = vec![emit::INTEGER, ty as u8];
    bytes.extend(n.to_le_bytes());
    Value { ty, bytes }
}

fn expression(b: &Body<'_>, record: &[u32], id: u32, depth: usize) -> Option<Value> {
    if depth > 64 {
        return None;
    }
    let (kind, at) = node(record, id)?;
    let i = id as usize;
    if kind == Kind::Atom as u32 || kind == Kind::Member as u32 {
        if b.kind(at)? == lexer::NUM {
            let t = b.word(at)?;
            if let Some((ty, n)) = literal(&t) {
                return Some(constant(ty, n));
            }
            if let Some(ms) = duration(&t) {
                return Some(constant(Time, ms));
            }
            let (n, real) = number(&t)?;
            return (!real && (0.0..=32767.0).contains(&n)).then(|| constant(Int, n));
        }
        let slot = b.read_slot(record, id)?;
        let mut bytes = vec![emit::LOAD, slot.ty as u8, slot.base];
        emit::uint(&mut bytes, slot.offset as usize);
        return Some(Value { ty: slot.ty, bytes });
    }
    let name = b.word(at)?;
    let mut args = if kind == Kind::Binary as u32 {
        vec![record[i + 1], record[i + 2]]
    } else if kind == Kind::Call as u32 && record[i + 2] == 0 {
        let args = list(record, record[i + 1])?.as_chunks::<2>().0;
        if args.len() > 255 {
            return None;
        }
        args.iter().map(|pair| pair[1]).collect()
    } else {
        return None;
    };
    let values = args
        .drain(..)
        .map(|x| expression(b, record, x, depth + 1))
        .collect::<Option<Vec<_>>>()?;
    let types = values.iter().map(|v| v.ty).collect::<Vec<_>>();
    let first = *types.first()?;
    if values.len() == 1
        && (first.number() || first.bits())
        && let Some((from, to)) = name.split_once("_TO_")
        && let Some(dst @ (Date | Dt | Tod)) = type_name(to)
    {
        let src = crate::source::scalar(from).or_else(|| type_name(from))?;
        if crate::standard::plan(&[2, 28, src as u32, dst as u32, 0, first as u32]).is_empty() {
            return None;
        }
        // An explicitly named conversion can receive numeric milliseconds.
        // Widen them before extracting the date or the clock component.
        let mut bytes = Vec::new();
        if src == Dt && matches!(dst, Date | Tod) {
            bytes.extend([
                emit::CALL_BUILTIN,
                dst as u8,
                if dst == Date { DATE_PART } else { TOD_PART },
                1,
            ]);
        } else if !matches!(src, Scalar::String | Scalar::Wstring | Scalar::Ustring) {
            return None;
        }
        bytes.extend([emit::CALL_BUILTIN, dst as u8, builtin::CONVERT, 1]);
        bytes.extend(&values[0].bytes);
        return Some(Value { ty: dst, bytes });
    }
    let call = |ty: Scalar, op: u8| {
        (
            ty,
            vec![emit::CALL_BUILTIN, ty as u8, op, values.len() as u8],
        )
    };
    let (ty, mut bytes) = match (name.as_str(), types.as_slice()) {
        ("DT_TO_DATE" | "DATE_AND_TIME_TO_DATE", [Dt]) => call(Date, DATE_PART),
        ("DT_TO_TOD" | "DATE_AND_TIME_TO_TIME_OF_DAY", [Dt]) => call(Tod, TOD_PART),
        ("DINT_TO_TIME", [Dint]) => call(Time, builtin::CONVERT),
        ("REAL_TO_TIME", [Real]) | ("LREAL_TO_TIME", [Lreal]) => call(Time, builtin::ROUND),
        ("TIME_TO_DINT", [Time]) => call(Dint, builtin::CONVERT),
        ("MIN" | "MAX" | "LIMIT", _)
            if matches!(first, Date | Tod | Dt | Time)
                && types.iter().all(|t| *t == first)
                && values.len() >= 2
                && (name != "LIMIT" || values.len() == 3) =>
        {
            call(
                first,
                match name.as_str() {
                    "LIMIT" => builtin::LIMIT,
                    "MIN" => builtin::MIN,
                    _ => builtin::MAX,
                },
            )
        }
        ("CONCAT_DATE_TOD", [Date, Tod]) => (Dt, vec![19, Dt as u8]),
        (op, &[a, c])
            if matches!(a, Time | Date | Tod | Dt) || matches!(c, Time | Date | Tod | Dt) =>
        {
            let (symbol, operation) = match (op, a, c) {
                ("+" | "ADD", _, _)
                | ("ADD_TIME", Time, Time)
                | ("ADD_TOD_TIME", Tod, Time)
                | ("ADD_DT_TIME", Dt, Time) => ("+", Op::Add),
                ("-" | "SUB", _, _)
                | ("SUB_TIME", Time, Time)
                | ("SUB_TOD_TIME", Tod, Time)
                | ("SUB_DT_TIME", Dt, Time)
                | ("SUB_DATE_DATE", Date, Date)
                | ("SUB_TOD_TOD", Tod, Tod)
                | ("SUB_DT_DT", Dt, Dt) => ("-", Op::Sub),
                ("MUL_TIME" | "MULTIME" | "*", Time, _) => ("*", Op::Mul),
                ("DIV_TIME" | "DIVTIME" | "/", Time, _) => ("/", Op::Div),
                ("=" | "<>" | "<" | ">" | "<=" | ">=", _, _) => (op, Op::Compare),
                _ => return None,
            };
            let ty = result_type(operation, a, c)?;
            if operation == Op::Div {
                let mut bytes = vec![emit::DIV_AT, ty as u8];
                emit::uint(&mut bytes, b.ctx.slot as usize);
                emit::uint(
                    &mut bytes,
                    b.ctx
                        .tokens
                        .get(at * lexer::STRIDE + 1)?
                        .checked_sub(b.ctx.origin)? as usize,
                );
                (ty, bytes)
            } else {
                (ty, vec![binary(symbol)?.0, ty as u8])
            }
        }
        _ => return None,
    };
    if matches!(ty, Tod | Dt) && !matches!(bytes.get(2), Some(&TOD_PART)) {
        let mut guard = vec![
            emit::CALL_BUILTIN,
            ty as u8,
            if ty == Tod { CHECK_TOD } else { CHECK_DT },
            1,
        ];
        emit::uint(&mut guard, b.ctx.slot as usize);
        emit::uint(
            &mut guard,
            b.ctx
                .tokens
                .get(at * lexer::STRIDE + 1)?
                .checked_sub(b.ctx.origin)? as usize,
        );
        guard.append(&mut bytes);
        bytes = guard;
    }
    for value in values {
        bytes.extend(value.bytes);
    }
    Some(Value { ty, bytes })
}

pub(super) fn argument(
    b: &Body<'_>,
    want: Scalar,
    record: &[u32],
    id: u32,
    depth: usize,
) -> Option<Vec<u8>> {
    let (kind, at) = node(record, id)?;
    if want == Dint && (kind != Kind::Call as u32 || b.word(at)? != "TIME_TO_DINT") {
        return None;
    }
    if want == Bool && kind != Kind::Binary as u32 {
        return None;
    }
    let value = expression(b, record, id, depth)?;
    (value.ty == want).then_some(value.bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calendar_range_and_leap_days() {
        assert_eq!(literal("D#1970-01-01"), Some((Date, 0.)));
        assert_eq!(literal("TIME_OF_DAY#1:02:03.004"), Some((Tod, 3_723_004.)));
        assert_eq!(literal("DT#2106-02-07-06:28:15"), Some((Dt, LAST)));
        assert!(literal("DATE#2000-02-29").is_some());
        for s in [
            "D#2100-02-29",
            "D#2023-04-31",
            "TOD#24:00:00",
            "DT#2106-02-07-06:28:16",
            "D#1969-12-31",
        ] {
            assert!(literal(s).is_none());
        }
    }
}
