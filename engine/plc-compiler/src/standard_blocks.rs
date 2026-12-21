//! Standard blocks operate directly on an instance record. scanWasmBlocks.ts
//! supplies arena offsets, temporary locals and optional input locals plus one.
use super::{F64, I32, I64, Part, int, temporaries::Stream, uint};

const LOAD8: u8 = 0x2d;
const STORE8: u8 = 0x3a;
const LOAD_F: u8 = 0x2b;
const STORE_F: u8 = 0x39;
const WHEN: [u8; 2] = [4, 0x40];
const ELSE: u8 = 5;
const END: u8 = 11;

struct Block<'a> {
    out: &'a mut Vec<u8>,
    instance: usize,
}

impl Block<'_> {
    fn get(&mut self, local: usize) {
        self.out.push(0x20);
        uint(self.out, local);
    }
    fn set(&mut self, local: usize) {
        self.out.push(0x21);
        uint(self.out, local);
    }
    fn long(&mut self, value: i64) {
        self.out.push(0x42);
        int(self.out, value);
    }
    fn real(&mut self, value: f64) {
        self.out.push(0x44);
        self.out.extend(value.to_le_bytes());
    }
    fn load(&mut self, op: u8, offset: usize) {
        self.get(self.instance);
        self.out.extend([op, 0]);
        uint(self.out, offset);
    }
    fn store(&mut self, op: u8, offset: usize, value: impl FnOnce(&mut Self)) {
        self.get(self.instance);
        value(self);
        self.out.extend([op, 0]);
        uint(self.out, offset);
    }
    fn set_bit(&mut self, field: usize, value: bool) {
        self.store(STORE8, field, |b| b.out.extend([0x41, u8::from(value)]));
    }
    fn truth(&mut self, input: usize) {
        self.get(input - 1);
        self.real(0.0);
        self.out.push(0x62);
    }
    fn keep(&mut self, field: usize, given: usize) {
        if given != 0 {
            self.store(STORE8, field, |b| b.truth(given));
        }
    }
    fn edge_input(&mut self, given: usize, prev: usize, local: usize) {
        if given == 0 {
            self.load(LOAD8, prev);
            self.out.extend([0x41, 0, 0x47]);
        } else {
            self.truth(given);
        }
        self.set(local);
    }
    fn rising(&mut self, local: usize, prev: usize) {
        self.get(local);
        self.load(LOAD8, prev);
        self.out.extend([0x45, 0x71]);
    }
    fn edge(&mut self, [prev, q, given, clk]: [usize; 4], falling: bool) {
        self.edge_input(given, prev, clk);
        self.store(STORE8, q, |b| {
            if falling {
                b.get(clk);
                b.out.push(0x45);
                b.load(LOAD8, prev);
                b.out.extend([0x41, 0, 0x47, 0x71]);
            } else {
                b.rising(clk, prev);
            }
        });
        self.store(STORE8, prev, |b| b.get(clk));
    }
    fn latch(&mut self, [first, last, q, a, b]: [usize; 5], reset_dominant: bool) {
        self.keep(first, a);
        self.keep(last, b);
        // Both inputs may be true on the same scan. Apply the dominant one last.
        for (field, value) in [(first, reset_dominant), (last, !reset_dominant)] {
            self.load(LOAD8, field);
            self.out.extend(WHEN);
            self.set_bit(q, value);
            self.out.push(END);
        }
    }

    fn counter(
        &mut self,
        kind: usize,
        width: usize,
        [cv, pv, count, preset, given]: [usize; 5],
        up: Option<Branch>,
        down: Option<Branch>,
    ) -> Option<()> {
        // The accumulator is always i64. Only ULINT needs unsigned comparisons.
        let (load, store, min, max) = match width {
            0 => (0x32, 0x3d, i16::MIN as i64, i16::MAX as i64),
            1 => (0x34, 0x3e, i32::MIN as i64, i32::MAX as i64),
            2 => (0x35, 0x3e, 0, u32::MAX as i64),
            3 => (0x29, 0x37, i64::MIN, i64::MAX),
            4 => (0x29, 0x37, 0, -1),
            _ => return None,
        };
        let unsigned = u8::from(width == 4);
        let branches = || up.iter().chain(&down);
        for side in branches() {
            self.edge_input(side.given, side.prev, side.local);
        }
        if given != 0 {
            self.store(store, preset, |b| {
                b.get(given - 1);
                b.out.extend([0xfc, 6]);
            });
        }
        self.load(load, preset);
        self.set(pv);
        // Keep both controls even if reset overrides load.
        for side in branches() {
            self.keep(side.control, side.input);
        }
        self.load(load, count);
        self.set(cv);
        for side in branches() {
            self.load(LOAD8, side.control);
            self.out.extend(WHEN);
            if side.up {
                self.long(0);
            } else {
                self.get(pv);
            }
            self.set(cv);
            self.out.push(ELSE);
        }
        for side in branches() {
            self.rising(side.local, side.prev);
            self.get(cv);
            // CTD stops at zero. CTUD may count down to the signed minimum.
            self.long(if side.up {
                max
            } else if kind == 5 {
                0
            } else {
                min
            });
            self.out
                .extend([(if side.up { 0x53 } else { 0x55 }) + unsigned, 0x71]);
            self.out.extend(WHEN);
            self.get(cv);
            self.long(1);
            self.out.push(if side.up { 0x7c } else { 0x7d });
            self.set(cv);
            self.out.push(END);
        }
        for _ in branches() {
            self.out.push(END);
        }
        self.store(store, count, |b| b.get(cv));
        for side in branches() {
            self.store(STORE8, side.prev, |b| b.get(side.local));
        }
        for side in branches() {
            self.store(STORE8, side.q, |b| {
                b.get(cv);
                if side.up {
                    b.get(pv);
                } else {
                    b.long(0);
                }
                b.out.push((if side.up { 0x59 } else { 0x57 }) + unsigned);
            });
        }
        Some(())
    }

    // Local 1 is the scan clock in nanoseconds. Timer fields use milliseconds.
    fn elapsed(&mut self, start: usize) {
        self.real(0.0);
        self.get(1);
        self.load(LOAD_F, start);
        self.out.extend([0xa1, 0xa5]);
        self.real(1e6);
        self.out.push(0xa3);
    }
    fn rtc(&mut self, p: &mut Stream) -> Option<()> {
        let (start, q, prev, pdt, preset, cdt) = (
            p.uint()?,
            p.uint()?,
            p.uint()?,
            p.uint()?,
            p.uint()?,
            p.uint()?,
        );
        let (input, date, convert) = (p.pin()?, p.pin()?, p.uint()?);
        if date != 0 {
            self.store(STORE_F, pdt, |b| b.get(date - 1));
        }
        self.sample_clock([start, q, prev, pdt, preset], input);
        self.out.push(0x10);
        uint(self.out, convert);
        self.out.extend([STORE_F, 0]);
        uint(self.out, cdt);
        Some(())
    }

    // Leave the address and sampled milliseconds on the stack. Each
    // emitter checks the date range before committing the CDT output.
    fn sample_clock(&mut self, [start, q, prev, pdt, preset]: [usize; 5], input: usize) {
        self.store(STORE8, q, |b| {
            if input == 0 {
                b.load(LOAD8, prev);
            } else {
                b.truth(input);
            }
        });
        self.load(LOAD8, q);
        self.out.extend(WHEN);
        self.load(LOAD8, prev);
        self.out.push(0x45);
        self.out.extend(WHEN);
        self.store(STORE_F, start, |b| b.get(1));
        self.store(STORE_F, preset, |b| b.load(LOAD_F, pdt));
        self.out.extend([END, END]);
        self.store(STORE8, prev, |b| b.load(LOAD8, q));
        self.get(self.instance);
        self.load(LOAD8, q);
        self.out.extend([4, F64]);
        self.load(LOAD_F, preset);
        self.elapsed(start);
        self.out.extend([0xa0, ELSE]);
        self.get(1);
        self.real(1e6);
        self.out.extend([0xa3, END]);
    }
    fn timer(&mut self, fields: [usize; 10], kind: usize, pulse: Option<[usize; 2]>) {
        let [
            start,
            elapsed,
            preset,
            q,
            running,
            input,
            given_in,
            given_pt,
            pt,
            et,
        ] = fields;
        if given_pt != 0 {
            self.store(STORE_F, preset, |b| b.get(given_pt - 1));
        }
        self.load(LOAD_F, preset);
        self.set(pt);

        let clear = |b: &mut Self| b.store(STORE_F, elapsed, |b| b.real(0.0));
        let begin = |b: &mut Self| {
            b.set_bit(running, true);
            b.store(STORE_F, start, |b| b.get(1));
            clear(b);
        };
        let test = |b: &mut Self, at_preset: bool| {
            b.get(et);
            b.get(pt);
            b.out.push(if at_preset { 0x66 } else { 0x63 });
        };
        let advance = |b: &mut Self| {
            b.get(pt);
            b.elapsed(start);
            b.out.push(0xa4);
            b.set(et);
            b.store(STORE_F, elapsed, |b| b.get(et));
            b.store(STORE8, q, |b| test(b, kind == 7));
        };
        if let Some([inn, rising]) = pulse {
            // A pulse starts only on a rising edge while idle.
            self.edge_input(given_in, input, inn);
            self.rising(inn, input);
            self.set(rising);
            self.store(STORE8, input, |b| b.get(inn));
            self.load(LOAD8, running);
            self.out.push(0x45);
            self.get(rising);
            self.out.push(0x71);
            self.out.extend(WHEN);
            begin(self);
            self.set_bit(q, true);
            self.out.push(ELSE);
            self.load(LOAD8, running);
            self.out.extend(WHEN);
            advance(self);
            test(self, true);
            self.out.extend(WHEN);
            self.set_bit(running, false);
            let clear_released = |b: &mut Self| {
                b.get(inn);
                b.out.push(0x45);
                b.out.extend(WHEN);
                clear(b);
                b.out.push(END);
            };
            clear_released(self);
            self.out.extend([END, ELSE]);
            self.set_bit(q, false);
            clear_released(self);
            self.out.extend([END, END]);
        } else {
            self.keep(input, given_in);
            self.load(LOAD8, input);
            self.out.extend(WHEN);
            if kind == 7 {
                self.load(LOAD8, running);
                self.out.extend(WHEN);
                advance(self);
                self.out.push(ELSE);
                begin(self);
                self.set_bit(q, false);
                self.out.extend([END, ELSE]);
                clear(self);
                self.set_bit(q, false);
                self.set_bit(running, false);
            } else {
                self.set_bit(q, true);
                clear(self);
                self.set_bit(running, false);
                self.out.push(ELSE);
                self.load(LOAD8, q);
                self.out.extend(WHEN);
                self.load(LOAD8, running);
                self.out.extend(WHEN);
                advance(self);
                self.out.push(ELSE);
                begin(self);
                self.out.extend([END, END]);
            }
            self.out.push(END);
        }
    }
}

struct Branch {
    up: bool,
    prev: usize,
    given: usize,
    local: usize,
    control: usize,
    input: usize,
    q: usize,
}

impl Branch {
    fn source(up: bool, [prev, control, q]: [u32; 3], given: usize, local: usize) -> Self {
        Self {
            up,
            prev: prev as usize,
            given,
            local,
            control: control as usize,
            input: 0,
            q: q as usize,
        }
    }

    fn read(p: &mut Stream, up: bool) -> Option<Self> {
        Some(Self {
            up,
            prev: p.uint()?,
            given: p.pin()?,
            local: p.local()?,
            control: p.uint()?,
            input: p.pin()?,
            q: p.uint()?,
        })
    }
}

pub(super) fn lower(p: &mut Stream, out: &mut Vec<u8>) -> Option<()> {
    let kind = p.uint()?;
    let mut block = Block {
        out,
        instance: p.local()?,
    };
    match kind {
        0 | 1 => block.edge([p.uint()?, p.uint()?, p.pin()?, p.local()?], kind == 1),
        2 | 3 => block.latch(
            [p.uint()?, p.uint()?, p.uint()?, p.pin()?, p.pin()?],
            kind == 3,
        ),
        4..=6 => {
            let width = p.uint()?;
            let fields = [p.local()?, p.local()?, p.uint()?, p.uint()?, p.pin()?];
            let up = if kind != 5 {
                Some(Branch::read(p, true)?)
            } else {
                None
            };
            let down = if kind != 4 {
                Some(Branch::read(p, false)?)
            } else {
                None
            };
            block.counter(kind, width, fields, up, down)?;
        }
        7..=9 => {
            let fields = [
                p.uint()?,
                p.uint()?,
                p.uint()?,
                p.uint()?,
                p.uint()?,
                p.uint()?,
                p.pin()?,
                p.pin()?,
                p.local()?,
                p.local()?,
            ];
            let pulse = if kind == 9 {
                Some([p.local()?, p.local()?])
            } else {
                None
            };
            block.timer(fields, kind, pulse);
        }
        10 => block.rtc(p)?,
        _ => return None,
    }
    Some(())
}

// Ordinary inputs are already in the instance. An edge input stays on
// the stack until the block has read the previous scan's value.
// An edge input shares storage with the previous sample. Override its
// incoming value in a local so the block still observes the old sample.
fn held_inputs(
    part: &mut Part,
    kind: usize,
    instance: usize,
    fields: &[u32],
    pins: &mut [usize; 2],
    [_, input, wide]: [u32; 3],
) -> Option<()> {
    use crate::Scalar::*;
    let edges = crate::standard_records::edges(kind);
    for (&(name, ty, dir), &offset) in crate::standard_records::pins(kind)?.iter().zip(fields) {
        if dir != 1 {
            continue;
        }
        let edge = edges.iter().position(|&n| n == name);
        let (load, store, to_f, from_f) = match ty {
            Bool => (LOAD8, STORE8, 0xb8, 0xab),
            Int => (0x2e, 0x3b, 0xb7, 0xaa),
            Dint => (0x28, 0x36, 0xb7, 0xaa),
            Udint => (0x28, 0x36, 0xb8, 0xab),
            Lint | Ulint => (0x29, 0x37, 0, 0),
            Time | Dt => (LOAD_F, STORE_F, 0, 0),
            _ => return None,
        };
        let local = edge.map(|i| part.scratch(F64, i));
        let mut b = Block {
            out: &mut part.code,
            instance,
        };
        if edge.is_none() {
            b.get(instance);
        }
        b.get(instance);
        b.out.push(0x41);
        int(b.out, i64::from(offset));
        b.out.push(0x6a);
        if let Some(i) = edge
            && pins[i] != 0
        {
            b.get(pins[i] - 1);
        } else {
            b.load(load, offset as usize);
            if to_f != 0 {
                b.out.push(to_f);
            }
        }
        let exact = matches!(ty, Lint | Ulint);
        b.out.push(0x41);
        int(b.out, i64::from(if exact { wide } else { input }));
        b.out.extend([0x11, if exact { 4 } else { 3 }, 0]);
        if let (Some(i), Some(v)) = (edge, local) {
            b.set(v);
            pins[i] = v + 1;
        } else {
            if from_f != 0 {
                b.out.push(from_f);
            }
            b.out.extend([store, 0]);
            uint(b.out, offset as usize);
        }
    }
    Some(())
}

pub(super) fn source(
    part: &mut Part,
    offset: usize,
    kind: usize,
    given: u8,
    hold: Option<[u32; 3]>,
    packet: &mut super::Packet<'_>,
) -> Option<()> {
    let fields = crate::standard_records::offsets(kind)?;
    let width = crate::standard_records::width(kind);
    let original = kind;
    let kind = crate::standard_records::base(kind);
    let instance = part.scratch(I32, 0);
    if given >> crate::standard_records::edges(kind).len() != 0 {
        return None;
    }
    // A CTUD may give either edge or both. The last supplied value
    // is on top of the stack and needs to be saved first.
    let mut pins = [0; 2];
    for (i, pin) in pins.iter_mut().enumerate().rev() {
        if given & (1 << i) != 0 {
            let local = part.scratch(F64, i);
            part.code.extend([0xb8, 0x21]);
            uint(&mut part.code, local);
            *pin = local + 1;
        }
    }
    part.instance_address(offset);
    part.code.push(0x21);
    uint(&mut part.code, instance);
    if let Some(slots) = hold {
        held_inputs(part, original, instance, &fields, &mut pins, slots)?;
    }
    let [pin, second] = pins;
    fn block(part: &mut Part, instance: usize) -> Block<'_> {
        Block {
            out: &mut part.code,
            instance,
        }
    }
    match (kind, fields.as_slice()) {
        (crate::standard_records::RTC, &[q, cdt, prev, pdt, preset, start]) => {
            block(part, instance)
                .sample_clock([start, q, prev, pdt, preset].map(|x| x as usize), pin);
            super::scalar_lower::calendar_value(part, packet)?;
            part.code.extend([STORE_F, 0]);
            uint(&mut part.code, cdt as usize);
        }
        (0 | 1, &[q, prev]) => {
            let clk = part.scratch(I32, 1);
            block(part, instance).edge([prev as usize, q as usize, pin, clk], kind == 1);
        }
        // A semaphore is a set-dominant latch. CLAIM takes priority over RELEASE.
        (2 | 3 | 22, &[q, set, reset]) => {
            let (first, last) = if kind != 3 {
                (reset, set)
            } else {
                (set, reset)
            };
            block(part, instance)
                .latch([first as usize, last as usize, q as usize, 0, 0], kind == 3);
        }
        (4..=6, _) => {
            let cv = part.scratch(I64, 0);
            let pv = part.scratch(I64, 1);
            let clk = part.scratch(I32, 1);
            let (count, preset, up, down) = match (kind, fields.as_slice()) {
                (4, &[count, q, prev, reset, preset]) => (
                    count,
                    preset,
                    Some(Branch::source(true, [prev, reset, q], pin, clk)),
                    None,
                ),
                (5, &[count, q, prev, load, preset]) => (
                    count,
                    preset,
                    None,
                    Some(Branch::source(false, [prev, load, q], pin, clk)),
                ),
                (6, &[count, qu, qd, prev_u, prev_d, reset, load, preset]) => (
                    count,
                    preset,
                    Some(Branch::source(true, [prev_u, reset, qu], pin, clk)),
                    Some(Branch::source(
                        false,
                        [prev_d, load, qd],
                        second,
                        part.scratch(I32, 2),
                    )),
                ),
                _ => return None,
            };
            block(part, instance).counter(
                kind,
                width,
                [cv, pv, count as usize, preset as usize, 0],
                up,
                down,
            )?;
        }
        (7 | 8, &[q, elapsed, running, start, input, preset])
        | (9, &[q, elapsed, input, running, start, preset]) => {
            let pt = part.scratch(F64, usize::from(pin != 0));
            let et = part.scratch(F64, usize::from(pin != 0) + 1);
            let pulse = if kind == 9 {
                Some([part.scratch(I32, 1), part.scratch(I32, 2)])
            } else {
                None
            };
            block(part, instance).timer(
                [
                    start as usize,
                    elapsed as usize,
                    preset as usize,
                    q as usize,
                    running as usize,
                    input as usize,
                    pin,
                    0,
                    pt,
                    et,
                ],
                kind,
                pulse,
            );
        }
        _ => return None,
    }
    Some(())
}
