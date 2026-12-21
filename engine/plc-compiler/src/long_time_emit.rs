//! Emit arithmetic over nanosecond durations and UTC instants.
use super::*;
use crate::rules::{Scalar, TYPES};
use crate::source_body::long_calendar::*;

pub(super) fn compose(
    module: &mut Module<'_>,
    part: &mut Part,
    input: &mut Packet<'_>,
) -> Option<()> {
    let kind = input.byte()?;
    let slot = u16::try_from(input.uint()?).ok()?;
    let delta = u32::try_from(input.uint()?).ok()?;
    if !matches!(kind,1..=3|5..=7) {
        return None;
    }
    let name = b"composeTime";
    let index = module
        .imports
        .iter()
        .position(|entry| entry.0 == name)
        .unwrap_or_else(|| {
            let ty = module.types.len();
            module
                .types
                .push(&[0x60, 8, I32, I32, I32, I32, I32, I32, I32, I32, 1, I64]);
            module.imports.push((name, ty));
            module.imports.len() - 1
        });
    // The host validates all fields together. Retain the call position
    // if it rejects them, clearing the guard on a normal return.
    let marker = ((0x5750 + 42) << 16) | i64::from(slot) | (i64::from(delta) << 32);
    part.code.extend([0x41, 0]);
    constant(&mut part.code, marker);
    part.code.extend([0x37, 3, 0, 0x41, kind, 0x10]);
    uint(&mut part.code, index);
    part.code.extend([0x41, 0, 0x42, 0, 0x37, 3, 0]);
    if kind < 4 {
        part.code.push(0xbf);
    }
    Some(())
}

fn constant(out: &mut Vec<u8>, n: i64) {
    out.push(0x42);
    int(out, n);
}
fn number(out: &mut Vec<u8>, n: f64) {
    out.push(0x44);
    out.extend(n.to_le_bytes());
}
fn local(out: &mut Vec<u8>, op: u8, n: usize) {
    out.push(op);
    uint(out, n);
}
pub(super) fn operation(part: &mut Part, input: &mut Packet<'_>) -> Option<()> {
    let t = *TYPES.get(input.byte()? as usize)?;
    let op = input.byte()?;
    let slot = u16::try_from(input.uint()?).ok()?;
    let at = input.uint()?;
    let x = part.scratch(I64, 0);
    let y = part.scratch(I64, 1);
    let ms = part.scratch(F64, 0);
    let out = &mut part.code;
    let get = |out: &mut Vec<u8>, n| local(out, 0x20, n);
    let tee = |out: &mut Vec<u8>, n| local(out, 0x22, n);
    let guard = |out: &mut Vec<u8>, fault| {
        out.extend([4, 0x40]);
        loop_emit::fault(out, fault, slot, at);
        out.push(11);
    };
    match op {
        DAY_PART | CLOCK_PART => {
            if op == DAY_PART {
                tee(out, x);
                get(out, x);
            }
            constant(out, DAY);
            out.push(0x81);
            if op == DAY_PART {
                out.push(0x7d);
            }
        }
        TO_NS => {
            // Convert the integral milliseconds first to avoid losing the
            // least significant nanoseconds of large dates.
            tee(out, ms);
            out.push(0x99);
            number(out, 9_223_372_036_855.);
            out.extend([0x63, 0x45]);
            guard(out, 34);
            get(out, ms);
            out.extend([0x9d, 0xb0]);
            tee(out, x);
            constant(out, MS);
            out.push(0x7e);
            get(out, ms);
            get(out, x);
            out.extend([0xb9, 0xa1]);
            number(out, 1_000_000.);
            out.push(0xa2);
            number(out, 0.5);
            out.extend([0xa0, 0x9c, 0xb0, 0x7c]);
            tee(out, y);
            get(out, x);
            out.extend([0x85, 0x42, 0, 0x53]);
            get(out, x);
            out.extend([0x50, 0x45, 0x71]);
            guard(out, 34);
            get(out, y);
            if t != Scalar::Ltime {
                out.extend([0x42, 0, 0x53]);
                guard(out, 32);
                get(out, y);
            }
        }
        TO_MS => {
            tee(out, x);
            if matches!(t, Scalar::Date | Scalar::Dt) {
                constant(out, 4_294_967_295_000_000_000);
                out.push(0x55);
                guard(out, 10);
                get(out, x);
            }
            constant(out, MS);
            out.extend([0x7f, 0xb9]);
            get(out, x);
            constant(out, MS);
            out.extend([0x81, 0xb9]);
            number(out, 1_000_000.);
            out.extend([0xa3, 0xa0]);
        }
        SUM | DIFF => {
            tee(out, y);
            out.push(if op == SUM { 0x7c } else { 0x7d });
            tee(out, x);
            // The first argument is nonnegative. On a negative result
            // the duration sign distinguishes underflow from overflow.
            out.extend([0x42, 0, 0x53, 4, 0x40]);
            get(out, y);
            out.extend([0x42, 0, if op == SUM { 0x53 } else { 0x55 }]);
            let first = if t == Scalar::Ltod { 30 } else { 32 };
            guard(out, first);
            loop_emit::fault(out, first + 1, slot, at);
            out.push(11);
            if t == Scalar::Ltod {
                get(out, x);
                constant(out, DAY);
                out.push(0x59);
                guard(out, 31);
            }
            get(out, x);
        }
        SCALE => {
            let (raw, tail) = input.0.split_at_checked(16)?;
            input.0 = tail;
            let p = i64::from_le_bytes(raw[..8].try_into().ok()?);
            let q = i64::from_le_bytes(raw[8..].try_into().ok()?);
            if q <= 0 {
                return None;
            }
            // x*p/q = (x/q)*p + (x%q)*p/q. The checker proves that
            // the remainder product fits, so only the final result wraps.
            tee(out, x);
            constant(out, q);
            out.push(0x7f);
            constant(out, p);
            out.push(0x7e);
            get(out, x);
            constant(out, q);
            out.push(0x81);
            constant(out, p);
            out.push(0x7e);
            constant(out, q);
            out.extend([0x7f, 0x7c]);
        }
        _ => return None,
    }
    Some(())
}
