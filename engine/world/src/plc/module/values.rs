//! Values between the module's memory and the app. A module keeps a value as
//! its manifest says. A write converts as the script host's typed arrays do, so
//! a number too large wraps and a fraction is cut.
use super::manifest::{Form, Var};
use oip_plc_compiler::Scalar;
use serde_json::Value;

/// One change of the module's memory.
pub(super) enum Edit<'a> {
    Bytes(u32, &'a [u8]),
    Bit(u32, u8, bool),
}

/// The low 64 bits of the whole part, as a conversion to an integer keeps them.
fn wrap(n: f64) -> u64 {
    const RANGE: f64 = 18_446_744_073_709_551_616.;
    if !n.is_finite() {
        return 0;
    }
    let n = n.trunc() % RANGE;
    if n < 0. {
        (-n as u64).wrapping_neg()
    } else {
        n as u64
    }
}

/// A text as the script host reads it for a number.
fn number_of(text: &str) -> f64 {
    let s = text.trim();
    if s.is_empty() {
        return 0.;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = s.strip_prefix(prefix) {
            return if digits.bytes().all(|b| b.is_ascii_alphanumeric()) {
                u64::from_str_radix(digits, radix).map_or(f64::NAN, |n| n as f64)
            } else {
                f64::NAN
            };
        }
    }
    match s {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    if s.bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'+' | b'-' | b'.' | b'e' | b'E'))
    {
        s.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

/// Write `value` to `var`. A constant, or a value its type cannot take, is left.
pub(super) fn store(var: &Var, value: &Value, mut put: impl FnMut(Edit)) {
    if var.constant {
        return;
    }
    if var.scalar == Scalar::Bool {
        let on = match value {
            Value::String(s) => !s.is_empty() && s != "0",
            Value::Bool(b) => *b,
            v => v.as_f64().is_some_and(|n| n != 0. && !n.is_nan()),
        };
        match var.bit {
            None => put(Edit::Bytes(var.at, &[u8::from(on)])),
            Some(bit) => put(Edit::Bit(var.at, 1 << bit, on)),
        }
        return;
    }
    if var.is_text() {
        if let Value::String(s) = value {
            store_text(var, s, put);
        }
        return;
    }
    if var.is_wide()
        && let Value::String(s) = value
    {
        let (negative, digits) = match s.as_bytes().first() {
            Some(b'-') => (true, &s[1..]),
            Some(b'+') => (false, &s[1..]),
            _ => (false, s.as_str()),
        };
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return;
        }
        let n = digits.bytes().fold(0u64, |n, b| {
            n.wrapping_mul(10).wrapping_add(u64::from(b - b'0'))
        });
        let n = if negative { n.wrapping_neg() } else { n };
        put(Edit::Bytes(var.at, &n.to_le_bytes()));
        return;
    }
    let n = match value {
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) => number_of(s),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        _ => return,
    };
    store_number(var, n, put);
}

pub(super) fn store_number(var: &Var, n: f64, mut put: impl FnMut(Edit)) {
    if var.constant {
        return;
    }
    if var.scalar == Scalar::Bool {
        store(var, &Value::Bool(n != 0. && !n.is_nan()), put);
        return;
    }
    let bytes = match (var.time, var.scalar) {
        (Some(_), _) if !n.is_finite() => return,
        (Some((times, over)), _) => {
            let count = if times == 864e5 {
                (n / times).floor()
            } else {
                let x = n * over / times;
                let low = x.floor();
                if x - low >= 0.5 { low + 1. } else { low }
            };
            wrap(count).to_le_bytes()
        }
        (_, Scalar::Real) => u64::from((n as f32).to_bits()).to_le_bytes(),
        (_, Scalar::Lreal) => n.to_le_bytes(),
        _ if var.is_wide() && !n.is_finite() => return,
        _ => wrap(n).to_le_bytes(),
    };
    put(Edit::Bytes(var.at, &bytes[..var.size as usize]));
}

fn store_text(var: &Var, s: &str, mut put: impl FnMut(Edit)) {
    let first = s.encode_utf16().next().unwrap_or(0);
    match var.scalar {
        Scalar::Char => {
            if first < 256 {
                put(Edit::Bytes(var.at, &[first as u8]));
            }
            return;
        }
        Scalar::Wchar => return put(Edit::Bytes(var.at, &first.to_le_bytes())),
        _ => {}
    }
    let most = usize::from(var.length);
    let (mut bytes, n) = if var.scalar == Scalar::Ustring {
        let n = s.floor_char_boundary(most);
        (s.as_bytes()[..n].to_vec(), n)
    } else {
        let units: Vec<u16> = s.encode_utf16().take(most).collect();
        (
            units.iter().flat_map(|u| u.to_le_bytes()).collect(),
            units.len(),
        )
    };
    let to = var.at + if var.form == Form::Length { 2 } else { 0 };
    if var.form != Form::Length {
        bytes.extend([0, 0].iter().take(var.unit() as usize));
    }
    put(Edit::Bytes(to, &bytes));
    if var.form != Form::Zero {
        let at = var.at
            + if var.form == Form::After {
                var.after()
            } else {
                0
            };
        put(Edit::Bytes(at, &(n as u16).to_le_bytes()));
    }
}

/// A number or a BOOL, from the bytes at its address.
pub(super) fn number(var: &Var, bytes: &[u8]) -> f64 {
    use Scalar::*;
    let two = || [bytes[0], bytes[1]];
    let four = || [bytes[0], bytes[1], bytes[2], bytes[3]];
    match (var.scalar, var.bit) {
        (Bool, Some(bit)) => f64::from(bytes[0] >> bit & 1),
        (Bool, None) => f64::from(u8::from(bytes[0] != 0)),
        (Sint, _) => f64::from(bytes[0] as i8),
        (Usint | Byte, _) => f64::from(bytes[0]),
        (Int, _) => f64::from(i16::from_le_bytes(two())),
        (Uint | Word, _) => f64::from(u16::from_le_bytes(two())),
        (Dint, _) => f64::from(i32::from_le_bytes(four())),
        (Udint | Dword, _) => f64::from(u32::from_le_bytes(four())),
        (Real, _) => f64::from(f32::from_le_bytes(four())),
        (Lreal, _) => f64::from_le_bytes(bytes[..8].try_into().unwrap()),
        _ => 0.,
    }
}

/// Copy a value into the app's own layout. `from` starts at its address.
pub(super) fn show(var: &Var, from: &[u8], to: &mut [u8]) {
    if let Some((times, over)) = var.time {
        let count = if var.size == 4 {
            f64::from(i32::from_le_bytes(from[..4].try_into().unwrap()))
        } else {
            i64::from_le_bytes(from[..8].try_into().unwrap()) as f64
        };
        to[..8].copy_from_slice(&(count * times / over).to_le_bytes());
    } else if var.is_text() {
        show_text(var, from, to);
    } else {
        match var.scalar {
            Scalar::Bool => to[0] = number(var, from) as u8,
            // Two engines may give an invalid result different payloads.
            Scalar::Real => {
                let n = f32::from_le_bytes(from[..4].try_into().unwrap());
                let n = if n.is_nan() { f32::NAN } else { n };
                to[..4].copy_from_slice(&n.to_le_bytes());
            }
            Scalar::Lreal => {
                let n = f64::from_le_bytes(from[..8].try_into().unwrap());
                let n = if n.is_nan() { f64::NAN } else { n };
                to[..8].copy_from_slice(&n.to_le_bytes());
            }
            _ => to[..var.size as usize].copy_from_slice(&from[..var.size as usize]),
        }
    }
}

fn show_text(var: &Var, from: &[u8], to: &mut [u8]) {
    let last = usize::from(u16::from_le_bytes([to[0], to[1]]));
    let word = |at: usize| u16::from_le_bytes([from[at], from[at + 1]]);
    let mut n = 0u16;
    let mut unit = |u: u16| {
        if n < var.units() {
            n += 1;
            let at = usize::from(n) * 2;
            to[at..at + 2].copy_from_slice(&u.to_le_bytes());
        }
    };
    match var.scalar {
        Scalar::Char | Scalar::Wchar => {
            let c = if var.scalar == Scalar::Char {
                from[0].into()
            } else {
                word(0)
            };
            if c != 0 {
                unit(c);
            }
        }
        _ => {
            let most = usize::from(var.length);
            let wide = var.scalar == Scalar::Wstring;
            let start = if var.form == Form::Length { 2 } else { 0 };
            // A length past what the variable holds is cut to it.
            let count = match var.form {
                Form::Zero if wide => (0..most).find(|&k| word(2 * k) == 0).unwrap_or(most),
                Form::Zero => from[..most].iter().position(|&b| b == 0).unwrap_or(most),
                Form::After => most.min(word(var.after() as usize).into()),
                _ => most.min(word(0).into()),
            };
            if wide {
                (0..count).for_each(|k| unit(word(start + 2 * k)));
            } else {
                String::from_utf8_lossy(&from[start..start + count])
                    .encode_utf16()
                    .for_each(unit);
            }
        }
    }
    to[..2].copy_from_slice(&n.to_le_bytes());
    // A longer text before this one leaves nothing for a checksum to see.
    let n = usize::from(n);
    if last > n {
        to[2 + 2 * n..2 + 2 * last].fill(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_wrap_and_truncate_as_typed_arrays_do() {
        assert_eq!(wrap(2.7), 2);
        assert_eq!(wrap(-2.7) as i64, -2);
        assert_eq!(wrap(65537.) as u16, 1);
        assert_eq!(wrap(-1.8e19), 446_744_073_709_551_616);
        assert_eq!(wrap(f64::NAN), 0);
        assert_eq!(number_of(" 12 "), 12.);
        assert_eq!(number_of("0x1F"), 31.);
        assert_eq!(number_of(""), 0.);
        for bad in ["left", "nan", "inf", "1 2", "."] {
            assert!(number_of(bad).is_nan(), "{bad}");
        }
    }
}
