//! Preserve exact integer limits and calendar units when reporting errors.
use crate::{check::literals::integer_fits, rules::Scalar, source, source_body::calendar};
use Scalar::{Date, Dt, Time, Tod};

pub(super) fn literal(spelling: &str) -> Option<(u32, String)> {
    let key = spelling.to_ascii_uppercase();
    let raw = key.replace('_', "");
    let Some((prefix, value)) = key.split_once('#') else {
        let n = raw.parse::<i128>().ok()?;
        return (n>u64::MAX as i128).then(||(1,format!("{n} does not fit in any integer type (outside the 64-bit integer range): the widest (LINT, ULINT, LWORD) hold 64 bits")));
    };
    if let Some(t) = source::scalar(prefix)
        && (t.bits() || prefix.ends_with("INT"))
    {
        let n = value.replace('_', "").parse::<i128>().ok()?;
        return (!integer_fits(n, t)).then(|| (1, format!("{n} does not fit in {prefix}")));
    }
    if matches!(prefix, "T" | "TIME") && source::duration(&key).is_none() {
        let orig_value = spelling.split_once('#').map_or("", |(_, v)| v);
        return Some((0, diagnose_duration(spelling, orig_value)));
    }
    let t = if prefix == "D" {
        Date
    } else {
        calendar::type_name(prefix)?
    };
    if !matches!(t, Date | Tod | Dt) || calendar::literal(&key).is_some() {
        return None;
    }
    let reason = if t == Dt && !value.contains(':') {
        "expected a date and time such as DT#2024-02-28-12:00:00".into()
    } else if t == Date {
        let mut fields = value.split('-');
        let mut part = || fields.next()?.parse::<u32>().ok();
        let days = calendar::days_since_epoch(part()?, part()?, part()?);
        match days {
            None => format!("{value} is not a date"),
            Some(days) if days < 0 => {
                "DATE before 1970-01-01, which a target's DATE cannot hold".into()
            }
            _ => return None,
        }
    } else {
        let time = value.rsplit('-').next()?;
        let fields = time.split(':');
        let (n, (name, max)) = fields
            .zip([("hour", 23), ("minute", 59), ("second", 59)])
            .find_map(|(raw, limit)| {
                let n = raw.parse::<u32>().ok()?;
                (n > limit.1).then_some((n, limit))
            })?;
        format!("{name} {n} is not 0 to {max}")
    };
    Some((0, format!("{spelling}: {reason}")))
}

pub(super) fn conversion(name: &str) -> Option<String> {
    let (left, right) = name.split_once("_TO_")?;
    let ty = |name: &str| source::scalar(name).or_else(|| calendar::type_name(name));
    let (a, b) = (ty(left)?, ty(right)?);
    if a == b || super::text_type(a) || super::text_type(b) || matches!((a, b), (Dt, Date | Tod)) {
        return None;
    }
    let regular = |ty| matches!(ty, Date | Dt | Tod);
    if !regular(a) && !regular(b)
        || crate::source_body::long_calendar::long(a)
        || crate::source_body::long_calendar::long(b)
    {
        return None;
    }
    if a == Time || b == Time {
        return Some(format!(
            "{name} does not exist: a duration and a point in time are different things (tod - TOD#00:00:00 is a TOD's TIME since midnight)"
        ));
    }
    if regular(a) && regular(b) {
        if b == Dt {
            return Some(format!(
                "{name} does not exist: join a DATE and a TOD with CONCAT_DATE_TOD"
            ));
        }
        return Some(format!(
            "{name} does not exist: a {right} is taken from a DT (DT_TO_{right})"
        ));
    }
    let (cal, units, advice) = match if regular(a) { a } else { b } {
        Date => (
            "DATE",
            "MATIEC in seconds since 1970, STruC++ in days",
            "keep it a DATE and compare it with a DATE literal: d >= D#2024-03-01",
        ),
        Tod => (
            "TOD",
            "MATIEC in seconds since midnight, STruC++ in milliseconds",
            "keep it a TOD and compare it with a TOD literal: t >= TOD#06:00:00",
        ),
        Dt => (
            "DT",
            "MATIEC in seconds since 1970, STruC++ in milliseconds",
            "keep it a DT, and for an interval subtract two and compare the TIME with a TIME literal: now - started >= T#5m",
        ),
        _ => return None,
    };
    Some(format!(
        "{name} is not portable: the reference compilers count a {cal} in different units ({units}); {advice}"
    ))
}

fn diagnose_duration(spelling: &str, value: &str) -> String {
    let (sign_str, mut rest) = if let Some(r) = value.strip_prefix('-') {
        ("-", r)
    } else if let Some(r) = value.strip_prefix('+') {
        ("", r)
    } else {
        ("", value)
    };
    if rest.is_empty() {
        return format!("{spelling}: a duration needs a value and a unit, such as T#500ms");
    }
    if rest.ends_with('_') {
        return format!("{spelling}: a duration cannot end in \"_\"");
    }
    let mut total_ms = 0.0_f64;
    let mut sub_ms = false;
    while !rest.is_empty() {
        let num_end = rest
            .find(|c: char| c.is_ascii_alphabetic())
            .unwrap_or(rest.len());
        let (digits, units) = rest.split_at(num_end);
        if digits.is_empty() {
            return format!("{spelling}: a duration needs a value and a unit, such as T#500ms");
        }
        if units.is_empty() {
            return format!("{spelling}: {digits} needs a unit (d, h, m, s, or ms)");
        }
        let unit_end = units
            .bytes()
            .take_while(u8::is_ascii_alphabetic)
            .count();
        let (unit, tail) = units.split_at(unit_end);
        let Ok(val) = digits.replace('_', "").parse::<f64>() else {
            return format!("{spelling}: invalid duration literal");
        };
        match unit.to_ascii_uppercase().as_str() {
            "D" => total_ms += val * 86_400_000.0,
            "H" => total_ms += val * 3_600_000.0,
            "M" => total_ms += val * 60_000.0,
            "S" => total_ms += val * 1000.0,
            "MS" => total_ms += val,
            "US" => {
                total_ms += val / 1000.0;
                sub_ms = true;
            }
            "NS" => {
                total_ms += val / 1_000_000.0;
                sub_ms = true;
            }
            _ => {
                return format!(
                    "{spelling}: {unit} is not a duration unit (expected d, h, m, s, or ms)"
                );
            }
        }
        rest = tail.strip_prefix('_').unwrap_or(tail);
    }
    if sub_ms {
        return format!(
            "{spelling}: microseconds (us) and nanoseconds (ns) are LTIME units, which TIME here does not take: write T#{sign_str}{total_ms}ms instead"
        );
    }
    format!("{spelling}: invalid duration literal")
}
