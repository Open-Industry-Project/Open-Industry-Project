//! Numeric operations on checked, evaluated arguments.
use super::*;
use crate::source_body::builtin::*;

pub(super) fn math(module: &mut Module<'static>, op: u8) -> Option<usize> {
    let name = FUNCTIONS.get(op.checked_sub(MATH)? as usize)?.as_bytes();
    if let Some(i) = module.imports.iter().position(|entry| entry.0 == name) {
        return Some(i);
    }
    let signature: &[u8] = if op == EXPT {
        &[0x60, 2, F64, F64, 1, F64]
    } else {
        &[0x60, 1, F64, 1, F64]
    };
    let ty = module
        .types
        .iter()
        .position(|&entry| entry == signature)
        .unwrap_or_else(|| {
            module.types.push(signature);
            module.types.len() - 1
        });
    module.imports.push((name, ty));
    Some(module.imports.len() - 1)
}

fn local(out: &mut Vec<u8>, op: u8, slot: usize) {
    out.push(op);
    uint(out, slot);
}

fn double(out: &mut Vec<u8>, value: f64) {
    out.push(0x44);
    out.extend(value.to_le_bytes());
}

// Taking an unsigned magnitude before reducing modulo 2^64 preserves
// small negative integers that would round away near 2^64.
fn real_to_long(part: &mut Part, round: bool) {
    let signed = part.scratch(F64, 0);
    let magnitude = part.scratch(F64, 1);
    let out = &mut part.code;
    out.push(if round { 0x9e } else { 0x9d });
    local(out, 0x22, signed);
    out.push(0x99);
    local(out, 0x22, magnitude);
    local(out, 0x20, magnitude);
    const MODULUS: f64 = 18_446_744_073_709_551_616.;
    double(out, MODULUS);
    out.extend([0xa3, 0x9c]);
    double(out, MODULUS);
    out.extend([0xa2, 0xa1, 0xfc, 7]);
    out.extend([0x42, 0x7f, 0x42, 1]);
    local(out, 0x20, signed);
    double(out, 0.);
    out.extend([0x63, 0x1b, 0x7e]);
}

// Conversion between packed digits and unsigned binary stays exact in
// i64. Even after output overflow, validate all remaining input digits.
fn packed_digits(part: &mut Part, op: u8) {
    let x = part.scratch(I64, 0);
    let factor = part.scratch(I64, 1);
    let result = part.scratch(I64, 2);
    let valid = part.scratch(I32, 0);
    let (from, to) = if op == PACK { (10, 16) } else { (16, 10) };
    let out = &mut part.code;
    local(out, 0x21, x);
    out.extend([0x42, 1]);
    local(out, 0x21, factor);
    out.extend([0x42, 0]);
    local(out, 0x21, result);
    out.extend([0x41, 1]);
    local(out, 0x21, valid);
    out.extend([0x03, 0x40]);
    if op != PACK {
        local(out, 0x20, valid);
        local(out, 0x20, x);
        out.extend([0x42, 15, 0x83, 0x42, 9, 0x58, 0x71]);
        local(out, 0x21, valid);
    }
    if op != VALID_BCD {
        local(out, 0x20, result);
        local(out, 0x20, factor);
        local(out, 0x20, x);
        out.extend([0x42, from, 0x82, 0x7e, 0x7c]);
        local(out, 0x21, result);
        local(out, 0x20, factor);
        out.extend([0x42, to, 0x7e]);
        local(out, 0x21, factor);
    }
    local(out, 0x20, x);
    out.extend([0x42, from, 0x80]);
    local(out, 0x22, x);
    out.extend([0x50, 0x45, 0x0d, 0, 0x0b]);
    if op == VALID_BCD {
        local(out, 0x20, valid);
    } else {
        local(out, 0x20, result);
        out.extend([0x42, 0]);
        local(out, 0x20, valid);
        out.push(0x1b);
    }
}

pub(super) fn operation(part: &mut Part, packet: &mut Packet) -> Option<()> {
    let op = packet.byte()?;
    let ty = packet.byte()?;
    match op {
        EQUAL..=AT_LEAST if ty == BOOL => {
            // Arguments execute once in source order. Compare adjacent
            // pairs from the top of the stack, preserving signedness.
            let count = packet.byte()? as usize;
            let (signs, rest) = packet.0.split_at_checked(count)?;
            packet.0 = rest;
            let a = part.scratch(I64, 0);
            let b = part.scratch(I64, 1);
            let ok = part.scratch(I32, 0);
            local(&mut part.code, 0x21, b);
            part.code.extend([0x41, 1]);
            local(&mut part.code, 0x21, ok);
            for pair in signs.windows(2).rev() {
                local(&mut part.code, 0x22, a);
                local(&mut part.code, 0x20, b);
                wide(
                    LONG_CMP,
                    &mut Packet(&[EQ + (op - EQUAL), pair[0] | (pair[1] << 1)]),
                    part,
                )?;
                local(&mut part.code, 0x20, ok);
                part.code.push(0x71);
                local(&mut part.code, 0x21, ok);
                local(&mut part.code, 0x20, a);
                local(&mut part.code, 0x21, b);
            }
            local(&mut part.code, 0x20, ok);
        }
        ABS if ty == LINT => {
            let x = part.scratch(I64, 0);
            let out = &mut part.code;
            local(out, 0x22, x);
            out.extend([0x42, 0x7f, 0x7e]);
            local(out, 0x20, x);
            local(out, 0x20, x);
            out.extend([0x42, 0, 0x53, 0x1b]);
        }
        MIN | MAX | SEL if ty >= LINT => {
            let a = part.scratch(I64, 0);
            let b = part.scratch(I64, 1);
            let gate = part.scratch(I32, 0);
            let out = &mut part.code;
            local(out, 0x21, b);
            local(out, 0x21, a);
            if op == SEL {
                local(out, 0x21, gate);
                local(out, 0x20, b);
                local(out, 0x20, a);
                local(out, 0x20, gate);
            } else {
                for x in [a, b, a, b] {
                    local(out, 0x20, x);
                }
                out.push((if op == MIN { 0x53 } else { 0x55 }) + u8::from(ty == ULINT));
            }
            out.push(0x1b);
        }
        MUX if ty >= LINT => {
            let n = packet.byte()?;
            if !(1..=63).contains(&n) {
                return None;
            }
            let key = part.scratch(I64, 0);
            // FOR loops keep their bounds in the higher i64 locals. Reuse
            // the ordinary MUX temporaries with bitcasts to retain every bit.
            let choices = (0..n)
                .map(|i| part.scratch(F64, 3 + usize::from(i)))
                .collect::<Vec<_>>();
            let out = &mut part.code;
            for &x in choices.iter().rev() {
                out.push(0xbf);
                local(out, 0x21, x);
            }
            local(out, 0x21, key);
            out.extend([0x42, 0]);
            for (i, x) in choices.into_iter().enumerate() {
                local(out, 0x20, x);
                out.push(0xbd);
                local(out, 0x20, key);
                out.extend([0x42, i as u8, 0x52, 0x1b]);
            }
        }
        VALID if ty == BOOL => {
            part.code.push(0x99);
            double(&mut part.code, f64::INFINITY);
            part.code.push(0x63);
        }
        WEEKDAY if ty == SINT => {
            part.code.push(0x9d);
            double(&mut part.code, crate::source_body::calendar::DAY);
            // UTC day zero was a Thursday. Normalize negative remainders.
            part.code.extend([
                0xa3, 0x9c, 0xfc, 6, 0x42, 7, 0x81, 0x42, 11, 0x7c, 0x42, 7, 0x81, 0xa7,
            ]);
        }
        PACK | UNPACK | VALID_BCD => {
            packed_digits(part, op);
            if op != VALID_BCD && ty < LINT {
                part.code.push(0xa7);
                part.narrow(ty)?;
            }
        }
        CONVERT | ROUND | TRUNC if ty >= LINT => real_to_long(part, op == ROUND),
        _ => return None,
    }
    Some(())
}

pub(super) const UNSIGNED_COUNT: u8 = 0x80;

fn shift(part: &mut Part, op: u8, ty: u8) -> Option<()> {
    let unsigned = op & UNSIGNED_COUNT != 0;
    let op = op & !UNSIGNED_COUNT;
    let width = match ty {
        USINT => 8,
        UINT => 16,
        UDINT => 32,
        _ => return None,
    };
    let by = part.scratch(I32, 0);
    let x = part.scratch(I32, 1);
    let out = &mut part.code;
    if matches!(op, ROL | ROR) {
        // Modulo a power of two also handles negative rotation counts.
        if width == 32 {
            out.push(if op == ROL { 0x77 } else { 0x78 });
            return Some(());
        }
        out.extend([0x41, width - 1, 0x71]);
        local(out, 0x21, by);
        local(out, 0x22, x);
        local(out, 0x20, by);
        out.push(if op == ROL { 0x74 } else { 0x76 });
        local(out, 0x20, x);
        out.extend([0x41, width]);
        local(out, 0x20, by);
        out.extend([0x6b, if op == ROL { 0x76 } else { 0x74 }, 0x72]);
    } else {
        // Wasm masks the shift count. IEC shifts past the width give zero.
        local(out, 0x21, by);
        local(out, 0x21, x);
        if !unsigned {
            local(out, 0x20, x);
        }
        local(out, 0x20, x);
        local(out, 0x20, by);
        out.extend([if op == SHL { 0x74 } else { 0x76 }, 0x41, 0]);
        local(out, 0x20, by);
        out.extend([0x41, width, if unsigned { 0x49 } else { 0x48 }, 0x1b]);
        // Negative signed counts preserve x. A UDINT with its high bit
        // set is a large positive count and must produce zero instead.
        if !unsigned {
            local(out, 0x20, by);
            out.extend([0x41, 0, 0x4c, 0x1b]);
        }
    }
    part.narrow(ty)
}

fn bcd(part: &mut Part, encode: bool, ty: u8) -> Option<()> {
    let x = part.scratch(I32, 0);
    let out = &mut part.code;
    local(out, 0x21, x);
    out.extend([0x41, 0]);
    for k in 0..if encode { 4 } else { 8 } {
        local(out, 0x20, x);
        out.push(0x41);
        if encode {
            int(out, 10i64.pow(k));
            out.extend([0x6e, 0x41, 10, 0x70, 0x41, 4 * k as u8, 0x74]);
        } else {
            int(out, 4 * i64::from(k));
            out.extend([0x76, 0x41, 15, 0x71, 0x41]);
            int(out, 10i64.pow(k));
            out.push(0x6c);
        }
        out.push(0x6a);
    }
    part.narrow(ty)
}

pub(super) fn builtin(part: &mut Part, op: u8, ty: u8) -> Option<()> {
    match op {
        POSITIVE => {
            let v = part.scratch(I32, 0);
            local(&mut part.code, 0x22, v);
            part.code.extend([0x41, 0]);
            local(&mut part.code, 0x20, v);
            part.code.extend([0x41, 0, 0x4a, 0x1b]);
            Some(())
        }
        op if matches!(op & !UNSIGNED_COUNT, SHL | SHR | ROL | ROR) => shift(part, op, ty),
        TO_BCD | FROM_BCD => bcd(part, op == TO_BCD, ty),
        _ => None,
    }
}

pub(super) fn wide(tag: u8, packet: &mut Packet, part: &mut Part) -> Option<()> {
    let op = packet.byte()?;
    match tag {
        LONG_OP => match op {
            AND..=XOR => part.code.push(0x83 + (op - AND)),
            ADD..=21 => part.code.push(0x7c + (op - ADD)),
            NOT => part.code.extend([0x42, 0x7f, 0x85]),
            NEG => part.code.extend([0x42, 0x7f, 0x7e]),
            _ => return None,
        },
        LOW_BITS => {
            if op == BOOL {
                part.code.extend([0x50, 0x45]);
            } else {
                part.code.push(0xa7);
                part.narrow(op)?;
            }
        }
        LONG_CMP => {
            let flags = packet.byte()?;
            let unsigned = flags != 0;
            let opcode = *[0x51, 0x52, 0x53, 0x55, 0x57, 0x59].get(op.checked_sub(EQ)? as usize)?
                + u8::from(unsigned && op > EQ + 1);
            if matches!(flags, 1 | 2) {
                // A negative signed operand is below every unsigned value.
                // Otherwise both operands compare exactly as unsigned.
                let x = part.scratch(I64, 0);
                let y = part.scratch(I64, 1);
                let out = &mut part.code;
                local(out, 0x21, y);
                local(out, 0x21, x);
                local(out, 0x20, if flags == 1 { y } else { x });
                let less = flags == 2;
                let negative = match op - EQ {
                    0 => false,
                    1 => true,
                    2 | 4 => less,
                    _ => !less,
                };
                out.extend([0x42, 0, 0x53, 4, I32, 0x41, u8::from(negative), 5]);
                local(out, 0x20, x);
                local(out, 0x20, y);
                out.extend([opcode, 0x0b]);
            } else {
                part.code.push(opcode);
            }
        }
        LONG_SHIFT => {
            let by = part.scratch(I64, 0);
            let value = part.scratch(I64, 1);
            let unsigned = packet.byte()? == 1;
            let out = &mut part.code;
            match op {
                ROL | ROR => out.push(if op == ROL { 0x89 } else { 0x8a }),
                SHL | SHR => {
                    local(out, 0x21, by);
                    local(out, 0x21, value);
                    local(out, 0x20, value);
                    local(out, 0x20, value);
                    local(out, 0x20, by);
                    out.extend([if op == SHL { 0x86 } else { 0x88 }, 0x42, 0]);
                    local(out, 0x20, by);
                    out.extend([0x42, 0xc0, 0, 0x54, 0x1b]);
                    local(out, 0x20, by);
                    out.extend([0x42, 0, if unsigned { 0x58 } else { 0x57 }, 0x1b]);
                }
                _ => return None,
            }
        }
        _ => return None,
    }
    Some(())
}

pub(super) fn emit(tag: u8, packet: &mut Packet, part: &mut Part) -> Option<()> {
    let ty = packet.byte()?;
    match tag {
        DIV_AT | REM_AT | DIV_CALL => {
            let slot = u16::try_from(packet.uint()?).ok()?;
            let delta = packet.uint()?;
            let divisor = part.scratch(I64, 0);
            local(&mut part.code, 0x22, divisor);
            part.code.extend([0x50, 4, 0x40]);
            loop_emit::fault(&mut part.code, 4 + tag - DIV_AT, slot, delta);
            part.code.push(0x0b);
            if ty == LINT && tag != REM_AT {
                // Negating MIN wraps as required. i64.div_s would trap.
                let dividend = part.scratch(I64, 1);
                local(&mut part.code, 0x21, dividend);
                local(&mut part.code, 0x20, divisor);
                part.code.extend([0x42, 0x7f, 0x51, 4, I64, 0x42, 0]);
                local(&mut part.code, 0x20, dividend);
                part.code.extend([0x7d, 5]);
                local(&mut part.code, 0x20, dividend);
                local(&mut part.code, 0x20, divisor);
                part.code.extend([0x7f, 0x0b]);
            } else {
                local(&mut part.code, 0x20, divisor);
                part.code
                    .push((if tag == REM_AT { 0x81 } else { 0x7f }) + u8::from(ty == ULINT));
                if ty < LINT {
                    part.code.push(0xa7);
                }
            }
        }
        CONVERT_VALUE => {
            let mode = packet.byte()?;
            if ty == BOOL {
                if mode == 0 {
                    part.code.extend([0x45, 0x45]);
                } else {
                    part.code.push(0x44);
                    part.code.extend(0f64.to_le_bytes());
                    part.code.push(0x62);
                }
            } else if mode == 3 && ty == LREAL {
                // REAL_TO_TIME rounds ties to even in milliseconds. Keep
                // the range of TIME and canonicalize a rounded negative zero.
                part.code.push(0x9e);
                double(&mut part.code, 0.);
                part.code.push(0xa0);
            } else if mode != 0 && ty < REAL {
                let v = part.scratch(F64, 0);
                standard_math::from_real(&mut part.code, v, mode == 2);
            }
        }
        MULTIPLEX => {
            // All values have already executed in source order, even when
            // the index is outside the list. Missing choices read as zero.
            let n = packet.byte()? as usize;
            let index = part.scratch(I32, 0);
            let locals: Vec<_> = (0..n).map(|i| part.scratch(F64, 3 + i)).collect();
            for &v in locals.iter().rev() {
                local(&mut part.code, 0x21, v);
            }
            local(&mut part.code, 0x21, index);
            part.code.push(0x44);
            part.code.extend(0f64.to_le_bytes());
            for (i, &v) in locals.iter().enumerate() {
                local(&mut part.code, 0x20, v);
                local(&mut part.code, 0x20, index);
                part.code.push(0x41);
                int(&mut part.code, i as i64);
                part.code.extend([0x47, 0x1b]);
            }
            if ty < REAL {
                part.code.extend([0xfc, 6, 0xa7]);
            }
        }
        COMPARE_CHAIN => {
            let cmp = packet.byte()?;
            let n = packet.byte()?;
            let previous = part.scratch(F64, 0);
            let ok = part.scratch(I32, 0);
            local(&mut part.code, 0x21, previous);
            part.code.extend([0x41, 1]);
            local(&mut part.code, 0x21, ok);
            let left = part.scratch(F64, 1);
            for _ in 1..n {
                local(&mut part.code, 0x22, left);
                local(&mut part.code, 0x20, previous);
                part.code
                    .push(*[0x61, 0x62, 0x63, 0x64, 0x65, 0x66].get(cmp as usize)?);
                local(&mut part.code, 0x20, ok);
                part.code.push(0x71);
                local(&mut part.code, 0x21, ok);
                local(&mut part.code, 0x20, left);
                local(&mut part.code, 0x21, previous);
            }
            local(&mut part.code, 0x20, ok);
        }
        _ => return None,
    }
    part.narrow(ty)
}
