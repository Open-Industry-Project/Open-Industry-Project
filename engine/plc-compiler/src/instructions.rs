//! General body lowering. Source positions and host references are indices
//! into the current instance. No instance data is kept in generated code.
use super::{Part, int, temporaries::Stream, uint};
use crate::rules::{Scalar, TYPES};
use Scalar::*;

const INDEX: u8 = 0xd0;
const NUMBER: u8 = 0xd1;
const REAL: u8 = 0xd2;
const LONG: u8 = 0xd3;
const READ: u8 = 0xd4;
const WRITE: u8 = 0xd5;
const NARROW: u8 = 0xd6;
const CONVERT: u8 = 0xd7;
const COPY: u8 = 0xd8;
const RETURN: u8 = 0xd9;
const LOOP_GUARD: u8 = 0xda;
const CLEAR: u8 = 0xdb;
const OPEN: u8 = 0xdc;
const CLOSE: u8 = 0xdd;
const JUMP: u8 = 0xde;
const OPERATOR: u8 = 0xdf;
const FOR_TEST: u8 = 0xe0;
const STANDARD_BLOCK: u8 = 0xe1;
const REAL_FUNCTION: u8 = 0xe9;
const SELECT: u8 = 0xea;
const REAL_TO_INTEGER: u8 = 0xeb;
const CASE_LABELS: u8 = 0xe2;
const BRANCH: u8 = 0xe3;
const OTHERWISE: u8 = 0xe4;
const LOOP: u8 = 0xe5;
const LOOP_BODY: u8 = 0xe6;
const REPEAT_UNTIL: u8 = 0xe7;
const BACK_EDGE: u8 = 0xe8;

const FOR_INCREMENT: u8 = 0xee;
const FOR_START: u8 = 0xef;
const FOR_STEP: u8 = 0xf0;
const STRING_COPY: u8 = 0xf1;
const BEGIN_STATEMENT: u8 = 0xf2;
const END_STATEMENT: u8 = 0xf3;
const TEMPORARY: u8 = 0xf4;

// Comparisons and arithmetic use the stack representation after promotion.
fn operator(op: u8, kind: u8) -> Option<u8> {
    let long = matches!(kind, b'l' | b'L');
    let unsigned = u8::from(matches!(kind, b'u' | b'L'));
    let real = kind == b'f';
    match op {
        0..=5 if real => Some(0x61 + op),
        0..=5 => {
            let base = if long { 0x51 } else { 0x46 };
            Some(base + if op < 2 { op } else { (op - 1) * 2 + unsigned })
        }
        6..=8 if !real => Some((if long { 0x83 } else { 0x71 }) + op - 6),
        9..=12 if real => Some(0xa0 + op - 9),
        9..=11 => Some((if long { 0x7c } else { 0x6a }) + op - 9),
        _ => None,
    }
}

fn local(out: &mut Vec<u8>, idx: usize) {
    out.push(0x20);
    uint(out, idx);
}

fn constant(out: &mut Vec<u8>, n: i64) {
    out.push(0x41);
    int(out, n);
}

pub(super) fn loop_guard(out: &mut Vec<u8>, count: usize, limit: usize) {
    local(out, count);
    constant(out, 1);
    out.extend([0x6a, 0x22]);
    uint(out, count);
    constant(out, limit as i64);
    out.extend([0x4a, 4, 0x40]);
}

pub(super) fn for_test(out: &mut Vec<u8>, index: usize, end: usize, step: usize, unsigned: u8) {
    for cmp in [0x57, 0x59] {
        local(out, index);
        local(out, end);
        out.push(cmp + unsigned);
    }
    local(out, step);
    out.extend([0x42, 0, 0x55, 0x1b, 0x45, 0x0d, 1]);
}

fn increment(packet: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let (index, step, next) = (packet.local()?, packet.local()?, packet.local()?);
    let unsigned = if next == 0 { 0 } else { packet.byte()? };
    advance(out, index, step, next, unsigned)
}

pub(super) fn advance(
    out: &mut Vec<u8>,
    index: usize,
    step: usize,
    next: usize,
    unsigned: u8,
) -> Option<()> {
    local(out, index);
    local(out, step);
    out.extend([0x7c, 0x21]);
    uint(out, if next == 0 { index } else { next });
    if next == 0 {
        return Some(());
    }
    // A wide counter must exit before writing a wrapped value.
    match unsigned {
        0 => {
            for operand in [index, step] {
                local(out, operand);
                local(out, next);
                out.push(0x85);
            }
            out.extend([0x83, 0x42, 0, 0x53]);
        }
        1 => {
            for cmp in [0x54, 0x56] {
                local(out, next);
                local(out, index);
                out.push(cmp);
            }
            local(out, step);
            out.extend([0x42, 0, 0x55, 0x1b]);
        }
        _ => return None,
    }
    out.extend([0x0d, 1]);
    local(out, next);
    out.push(0x21);
    uint(out, index);
    Some(())
}

fn copy_string(packet: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let (src, dst, n, cap) = (
        packet.local()?,
        packet.local()?,
        packet.local()?,
        packet.uint()?,
    );
    // Copy the length first, capped at the receiving STRING's capacity.
    local(out, src);
    out.extend([0x2f, 1, 0, 0x22]);
    uint(out, n);
    constant(out, cap as i64);
    local(out, n);
    constant(out, cap as i64);
    out.extend([0x49, 0x1b, 0x21]);
    uint(out, n);
    local(out, dst);
    local(out, n);
    out.extend([0x3b, 1, 0]);
    local(out, n);
    out.extend([4, 0x40]);
    for ptr in [dst, src] {
        local(out, ptr);
        out.extend([0x41, 2, 0x6a]);
    }
    local(out, n);
    out.extend([0x41, 1, 0x74, 0xfc, 10, 0, 0, 0x0b]);
    Some(())
}

fn memory(packet: &mut Stream, write: bool, out: &mut Vec<u8>) -> Option<()> {
    let t = TYPES.get(packet.byte()? as usize)?;
    let (load, store, align) = match t {
        Bool | Usint | Byte => (0x2d, 0x3a, 0),
        Sint => (0x2c, 0x3a, 0),
        Int => (0x2e, 0x3b, 1),
        Uint | Word => (0x2f, 0x3b, 1),
        Dint | Udint | Dword => (0x28, 0x36, 2),
        Lint | Ulint | Lword | Ltime | Ldate | Ltod | Ldt => (0x29, 0x37, 3),
        Real => (0x2a, 0x38, 2),
        Lreal | Time | Date | Tod | Dt => (0x2b, 0x39, 3),
        _ => return None,
    };
    let dynamic = packet.byte()?;
    let mut offset = packet.uint()?;
    if dynamic == 0 {
        constant(out, offset as i32 as i64);
        offset = 0;
    } else if dynamic != 1 {
        return None;
    }
    if write {
        local(out, packet.local()?);
        if *t == Real {
            out.push(0xb6);
        }
    }
    out.extend([if write { store } else { load }, align]);
    uint(out, offset);
    if !write && *t == Real {
        out.push(0xbb);
    }
    Some(())
}

fn narrow(packet: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let t = TYPES.get(packet.byte()? as usize)?;
    let long = packet.byte()? != 0;
    let mask: i64 = match t {
        Sint => {
            out.push(if long { 0xc2 } else { 0xc0 });
            return Some(());
        }
        Int => {
            out.push(if long { 0xc3 } else { 0xc1 });
            return Some(());
        }
        Dint => {
            if long {
                out.push(0xc4);
            }
            return Some(());
        }
        Usint | Byte => 255,
        Uint | Word => 65535,
        Udint | Dword if long => 0xffffffff,
        Udint | Dword => return Some(()),
        _ => return None,
    };
    out.push(if long { 0x42 } else { 0x41 });
    int(out, mask);
    out.push(if long { 0x83 } else { 0x71 });
    Some(())
}

// Stack kinds are b, i, u, f, l and L in scanWasmBase.ts.
fn convert(packet: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let source = packet.byte()?;
    match (source, packet.byte()?) {
        (b'l', b'f') => out.push(0xb9),
        (b'L', b'f') => out.push(0xba),
        (b'u', b'f') => out.push(0xb8),
        (b'b' | b'i', b'f') => out.push(0xb7),
        (b'f', b'l') => out.extend([0xfc, 6]),
        (b'u', b'l') => out.push(0xad),
        (b'b' | b'i', b'l') => out.push(0xac),
        (b'f', b'i') => out.extend([0xfc, 6, 0xa7]),
        (b'l' | b'L', b'i') => out.push(0xa7),
        _ => return None,
    }
    Some(())
}

fn case_labels(packet: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let kind = packet.byte()?;
    let selector = packet.local()?;
    let count = packet.uint()?;
    if count == 0 {
        constant(out, 0);
    }
    for i in 0..count {
        let bounds = packet.byte()?;
        if bounds > 2 {
            return None;
        }
        if bounds == 0 {
            constant(out, 0);
        }
        for j in 0..bounds {
            local(out, selector);
            let value = packet.long()?;
            match kind {
                b'l' | b'L' => {
                    out.push(0x42);
                    int(out, value);
                }
                b'f' => {
                    out.push(0x44);
                    out.extend((value as f64).to_le_bytes());
                }
                b'i' | b'u' | b'b' => constant(out, value as i32 as i64),
                _ => return None,
            }
            // Equality for a single value. A range includes both endpoints.
            out.push(operator(if bounds == 1 { 0 } else { 5 - j }, kind)?);
        }
        if bounds == 2 {
            out.push(0x71);
        }
        if i != 0 {
            out.push(0x72);
        }
    }
    Some(())
}

pub(super) fn lower(input: &[u8]) -> Option<Vec<Part>> {
    let mut packet = Stream::new(input);
    let mut parts = Vec::new();
    let mut labels = Vec::new();
    let mut out = Vec::with_capacity(input.len().min(super::PART_LIMIT));
    while !packet.is_empty() {
        match packet.byte()? {
            BEGIN_STATEMENT => packet.enter(&mut parts, &mut out),
            END_STATEMENT => packet.leave()?,
            TEMPORARY => packet.allocate()?,
            op @ 0x20..=0x22 => {
                if packet.byte()? != INDEX {
                    return None;
                }
                out.push(op);
                uint(&mut out, packet.local()?);
            }
            OPEN => labels.push(packet.byte()?),
            CLOSE => {
                labels.pop()?;
                out.push(0x0b);
            }
            JUMP => {
                let dest = packet.byte()?;
                let depth = labels.iter().rev().position(|&label| label == dest)?;
                out.push(0x0c);
                uint(&mut out, depth);
            }
            OPERATOR => out.push(operator(packet.byte()?, packet.byte()?)?),
            STANDARD_BLOCK => super::standard_blocks::lower(&mut packet, &mut out)?,
            REAL_FUNCTION => super::standard_math::real(&mut packet, &mut out)?,
            SELECT => super::standard_math::select(&mut packet, &mut out)?,
            REAL_TO_INTEGER => super::standard_math::integer(&mut packet, &mut out)?,
            CASE_LABELS => case_labels(&mut packet, &mut out)?,
            BRANCH => {
                labels.push(3);
                out.extend([4, 0x40]);
            }
            OTHERWISE if labels.last() == Some(&3) => out.push(5),
            LOOP => {
                constant(&mut out, 0);
                out.push(0x21);
                uint(&mut out, packet.local()?);
                labels.extend([1, 0]);
                out.extend([2, 0x40, 3, 0x40]);
            }
            LOOP_BODY => {
                if packet.byte()? == 1 {
                    out.extend([0x45, 0x0d, 1]);
                }
                labels.push(2);
                out.extend([2, 0x40]);
            }
            REPEAT_UNTIL => out.extend([0x0d, 1]),
            FOR_INCREMENT => increment(&mut packet, &mut out)?,
            FOR_START => {
                out.push(0x21);
                uint(&mut out, packet.local()?);
                labels.extend([1, 0]);
                out.extend([2, 0x40, 3, 0x40]);
            }
            FOR_STEP => {
                out.push(0x22);
                uint(&mut out, packet.local()?);
                labels.push(0);
                out.extend([0x50, 4, 0x40]);
            }
            STRING_COPY => copy_string(&mut packet, &mut out)?,
            BACK_EDGE => {
                if labels.pop()? != 0 || labels.pop()? != 1 {
                    return None;
                }
                out.extend([0x0c, 0, 0x0b, 0x0b]);
            }
            FOR_TEST => {
                let (index, end, step) = (packet.local()?, packet.local()?, packet.local()?);
                let unsigned = packet.byte()?;
                if unsigned > 1 {
                    return None;
                }
                for_test(&mut out, index, end, step, unsigned);
            }
            INDEX => uint(&mut out, packet.uint()?),
            NUMBER => int(&mut out, packet.number()? as i64),
            REAL => out.extend(packet.number()?.to_le_bytes()),
            LONG => int(&mut out, packet.long()?),
            READ => memory(&mut packet, false, &mut out)?,
            WRITE => memory(&mut packet, true, &mut out)?,
            NARROW => narrow(&mut packet, &mut out)?,
            CONVERT => convert(&mut packet, &mut out)?,
            COPY => {
                local(&mut out, packet.local()?);
                constant(&mut out, packet.uint()? as i64);
                out.extend([0xfc, 10, 0, 0]);
            }
            RETURN => {
                if packet.byte()? != 0 {
                    constant(&mut out, 1);
                }
                out.push(0x0f);
            }
            LOOP_GUARD => {
                let count = packet.local()?;
                loop_guard(&mut out, count, packet.uint()?);
            }
            CLEAR => {
                let addr = packet.local()?;
                for _ in 0..packet.uint()? {
                    local(&mut out, addr);
                    let offset = packet.uint()?;
                    if offset != 0 {
                        constant(&mut out, offset as i64);
                        out.push(0x6a);
                    }
                    constant(&mut out, 0);
                    constant(&mut out, packet.uint()? as i64);
                    out.extend([0xfc, 11, 0]);
                }
            }
            // Simple stack operations share their identifiers with Wasm.
            op @ (0..=0xc4 | 0xfc) => out.push(op),
            _ => return None,
        }
    }
    parts.push(packet.finish(out)?);
    labels.is_empty().then_some(parts)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_reuse_and_outer_statement_splits() {
        let mut code = vec![BEGIN_STATEMENT, TEMPORARY, 0x7f];
        code.extend(vec![1; 6001]);
        for _ in 0..2 {
            code.extend([
                BEGIN_STATEMENT,
                TEMPORARY,
                0x7f,
                0x20,
                INDEX,
                4,
                END_STATEMENT,
            ]);
        }
        code.extend([
            0x20,
            INDEX,
            3,
            END_STATEMENT,
            BEGIN_STATEMENT,
            TEMPORARY,
            0x7c,
            0x20,
            INDEX,
            3,
            END_STATEMENT,
        ]);
        let parts = lower(&code).unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].locals, [0x7f, 0x7f]);
        assert_eq!(&parts[0].code[6001..], &[0x20, 4, 0x20, 4, 0x20, 3]);
        assert_eq!(parts[1].locals, [0x7c]);
        assert_eq!(parts[1].code, [0x20, 3]);
        for p in [
            &[BEGIN_STATEMENT][..],
            &[END_STATEMENT],
            &[TEMPORARY, 0],
            &[0x20, INDEX, 3],
        ] {
            assert!(lower(p).is_none());
        }
    }
    #[test]
    fn offsets_widths_and_control() {
        assert_eq!(
            lower(&[READ, Real as u8, 1, 128, 1]).unwrap()[0].code,
            [0x2a, 2, 128, 1, 0xbb]
        );
        assert_eq!(
            lower(&[TEMPORARY, 0x7f, TEMPORARY, 0x7f, WRITE, Int as u8, 0, 64, 4]).unwrap()[0].code,
            [0x41, 0xc0, 0, 0x20, 4, 0x3b, 1, 0]
        );
        assert_eq!(
            lower(&[
                TEMPORARY, 0x7f, TEMPORARY, 0x7f, LOOP_GUARD, 4, 21, RETURN, 1
            ])
            .unwrap()[0]
                .code,
            [
                0x20, 4, 0x41, 1, 0x6a, 0x22, 4, 0x41, 21, 0x4a, 4, 0x40, 0x41, 1, 0xf
            ]
        );
        for p in [
            &[READ, 5, 0][..],
            &[WRITE, 0, 0, 0],
            &[LONG, 0],
            &[CONVERT, b'i'],
            &[0xff],
        ] {
            assert!(lower(p).is_none());
        }
    }
}
