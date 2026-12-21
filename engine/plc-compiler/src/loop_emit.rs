//! Direct bodies need no error imports. A trap leaves its position in the
//! reserved arena prefix for the controller to decode on the error path.
use super::*;

// Same bound as runtime.ts. Count completed passes, including CONTINUE.
const MAX_LOOP_ITERATIONS: usize = 1_000_000;
// Byte array conversion needs eight i32 locals. Time formatting writes
// four i64 words. Neither may overwrite a live loop counter or bound.
const BODY_I32: usize = 8;
const BODY_I64: usize = 4;

pub(super) struct Frame {
    tag: u8,
    level: usize,
    slot: u16,
    delta: usize,
    count: usize,
    counter: Option<(usize, usize, usize, u8)>,
    tested: bool,
}

fn local(out: &mut Vec<u8>, op: u8, n: usize) {
    out.push(op);
    uint(out, n);
}

pub(super) fn fault(out: &mut Vec<u8>, kind: u8, slot: u16, delta: usize) {
    // compiledBodies.ts resolves the slot and relative UTF-16 offset
    // using this revision's declarations. Program slots count down from 0xffff.
    let marker = ((0x5750 + i64::from(kind)) << 16) | i64::from(slot);
    for (offset, value) in [(0, marker), (4, delta as i32 as i64)] {
        out.extend([0x41, 0, 0x41]);
        int(out, value);
        out.extend([0x36, 2, offset]);
    }
    out.push(0x00);
}

// The fault detail word counts bytes until a trap replaces the entire guard.
// One counter covers every copy reached by this program, including block calls.
pub(super) fn charge_copy(part: &mut Part, bytes: usize, slot: u16, delta: usize) -> Option<()> {
    const LIMIT: usize = crate::source_build::ARENA_BYTES as usize;
    if !(1..=LIMIT).contains(&bytes) {
        return None;
    }
    let total = part.scratch(I32, 0);
    let out = &mut part.code;
    out.extend([0x41, 0, 0x41, 0, 0x28, 2, 4, 0x41]);
    int(out, bytes as i64);
    out.push(0x6a);
    local(out, 0x22, total);
    out.extend([0x36, 2, 4]);
    local(out, 0x20, total);
    out.push(0x41);
    int(out, LIMIT as i64);
    out.extend([0x4b, 0x04, 0x40]);
    fault(out, 45, slot, delta);
    out.push(0x0b);
    Some(())
}

pub(super) fn emit(
    tag: u8,
    packet: &mut Packet,
    part: &mut Part,
    loops: &mut Vec<Frame>,
    level: usize,
    hold: Option<[u32; 3]>,
) -> Option<()> {
    match tag {
        FOR_STEP => {
            // The step must fault before evaluation of FROM, which can
            // itself fault. Leave the saved bound and step on the stack.
            let step = part.scratch(I64, 0);
            local(&mut part.code, 0x22, step);
            part.code.extend([0x50, 4, 0x40]);
            fault(
                &mut part.code,
                0,
                u16::try_from(packet.uint()?).ok()?,
                packet.uint()?,
            );
            part.code.push(0x0b);
            local(&mut part.code, 0x20, step);
        }
        FOR | WHILE | REPEAT => {
            // Reserve expression and standard block temporaries before the
            // per-level locals. The former use one-byte indices.
            if loops.is_empty() {
                part.scratch(I32, BODY_I32 - 1);
                part.scratch(I64, BODY_I64 - 1);
                part.scratch(F64, 2);
            }
            let mut frame = Frame {
                tag,
                level,
                slot: u16::try_from(packet.uint()?).ok()?,
                delta: packet.uint()?,
                count: part.scratch(I32, BODY_I32 + loops.len()),
                counter: None,
                tested: tag == FOR,
            };
            part.code.extend([0x41, 0]);
            local(&mut part.code, 0x21, frame.count);
            if tag == FOR {
                // TO, BY, FROM are evaluated once. Keep a wide induction
                // variable even when its published value wraps at INT_MAX.
                let ty = *packet.0.first()?;
                let first = BODY_I64 + 4 * loops.len();
                let i = part.scratch(I64, first);
                let step = part.scratch(I64, first + 1);
                let end = part.scratch(I64, first + 2);
                let next = if ty >= LINT {
                    part.scratch(I64, first + 3)
                } else {
                    0
                };
                let unsigned = u8::from(ty == ULINT);
                frame.counter = Some((i, step, next, unsigned));
                for n in [i, step, end] {
                    local(&mut part.code, 0x21, n);
                }
                part.code.extend([2, 0x40, 3, 0x40]);
                // A zero-trip loop still stores its initial counter.
                local(&mut part.code, 0x20, i);
                if next == 0 {
                    part.code.push(0xa7);
                }
                part.place(packet, true)?;
                super::reapply(&mut part.code, hold);
                instructions::for_test(&mut part.code, i, end, step, unsigned);
            } else {
                part.code.extend([2, 0x40, 3, 0x40]);
            }
            if tag != WHILE {
                part.code.extend([2, 0x40]);
            }
            loops.push(frame);
        }
        LOOP_TEST => {
            let frame = loops.last_mut()?;
            if frame.level != level || frame.tested {
                return None;
            }
            frame.tested = true;
            if frame.tag == WHILE {
                part.code.extend([0x45, 0x0d, 1, 2, 0x40]);
            } else {
                // A CONTINUE in a REPEAT must still evaluate UNTIL.
                part.code.push(0x0b);
            }
        }
        EXIT | CONTINUE => {
            let frame = loops.last()?;
            let nested = level.checked_sub(frame.level)?;
            part.code.push(0x0c);
            uint(&mut part.code, nested + if tag == EXIT { 2 } else { 0 });
        }
        LOOP_END => {
            let frame = loops.pop()?;
            if frame.level != level || !frame.tested {
                return None;
            }
            if frame.tag == REPEAT {
                part.code.extend([0x0d, 1]);
            } else {
                part.code.push(0x0b);
            }
            instructions::loop_guard(&mut part.code, frame.count, MAX_LOOP_ITERATIONS);
            fault(&mut part.code, frame.tag - FOR + 1, frame.slot, frame.delta);
            part.code.push(0x0b);
            if let Some((i, step, next, unsigned)) = frame.counter {
                instructions::advance(&mut part.code, i, step, next, unsigned)?;
            }
            part.code.extend([0x0c, 0, 0x0b, 0x0b]);
        }
        _ => return None,
    }
    Some(())
}
