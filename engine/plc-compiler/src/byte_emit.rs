//! Convert directly between a verified BYTE span and the text arena.
//! Validate the entire source before touching the destination.
use super::super::{INDIRECT, loop_emit};
use super::*;

#[derive(Clone, Copy)]
struct Array {
    base: u8,
    offset: usize,
    len: usize,
    enc: u8,
    slot: u16,
    delta: usize,
}
impl Array {
    fn address(self, c: &mut Code, index: u8) {
        let p = Place {
            global: self.base == 1,
            offset: self.offset,
            cap: self.len,
        };
        c.base(p);
        c.get(index);
        if self.base == INDIRECT {
            c.constant(2);
            c.out.extend([0x74, 0x6a, 0x28, 2, 0]);
        } else {
            c.out.push(0x6a);
        }
    }
    fn fault(self, c: &mut Code, reason: usize) {
        loop_emit::fault(c.out, 38, self.slot, self.delta | (reason << 24));
    }
    fn reject_if(self, c: &mut Code, reason: usize) {
        c.out.extend([4, 0x40]);
        self.fault(c, reason);
        c.out.push(11);
    }
    fn check_size(self, c: &mut Code, n: u8) {
        c.get(n);
        c.constant(self.len);
        c.out.extend([0x4b, 4, 0x40]);
        c.constant(0);
        c.constant(((0x5750 + 39) << 16) | self.slot as usize);
        c.out.extend([0x36, 2, 0, 0x41, 0]);
        c.get(n);
        c.constant(16);
        c.out.push(0x74);
        c.constant(self.delta);
        c.out.extend([0x72, 0x36, 2, 4, 0, 11]);
    }
    fn padding(self, c: &mut Code, n: u8) {
        c.out.extend([2, 0x40, 3, 0x40]);
        c.get(n);
        c.constant(self.len);
        c.out.extend([0x4f, 0x0d, 1]);
        self.address(c, n);
        c.out.extend([0x41, 0, 0x3a, 0, 0]);
        c.inc(n);
        c.out.extend([0x0c, 0, 11, 11]);
    }
    fn encode(
        self,
        c: &mut Code,
        input: &mut Packet,
        [i, n, unit, width, code, ..]: [u8; 8],
    ) -> Option<()> {
        if self.delta > 65535 {
            return None;
        }
        if input.byte()? == 0 {
            let err = input.byte()?;
            let bytes = input.bytes()?;
            if err != 0 {
                self.fault(c, err as usize);
            } else if bytes.len() > self.len {
                if bytes.len() > 65535 {
                    return None;
                }
                loop_emit::fault(c.out, 39, self.slot, self.delta | (bytes.len() << 16));
            } else {
                c.constant(0);
                c.set(n);
                for &byte in bytes {
                    self.address(c, n);
                    c.constant(byte as usize);
                    c.out.extend([0x3a, 0, 0]);
                    c.inc(n);
                }
                self.padding(c, n);
            }
            return Some(());
        }
        let p = place(input)?;
        if self.enc == 1 && p.cap > 32767 {
            return None;
        }
        for write in [false, true] {
            c.constant(0);
            c.set(n);
            c.constant(0);
            c.set(i);
            c.constant(0);
            c.set(width);
            c.out.extend([2, 0x40, 3, 0x40]);
            c.get(i);
            c.len(p);
            c.out.extend([0x4f, 0x0d, 1]);
            if self.enc == 2 {
                c.point(p, i, code);
                c.utf8_width(code);
                c.set(width);
                c.get(code);
                c.out.push(0x45);
                self.reject_if(c, 4);
                if write {
                    for w in 1..=4 {
                        c.get(width);
                        c.constant(w);
                        c.out.extend([0x46, 4, 0x40]);
                        for j in 0..w {
                            self.address(c, n);
                            c.get(code);
                            c.constant(6 * (w - 1 - j));
                            c.out.push(0x76);
                            if j > 0 {
                                c.constant(63);
                                c.out.push(0x71);
                            }
                            c.constant(if j == 0 {
                                [0, 0, 192, 224, 240][w]
                            } else {
                                128
                            });
                            c.out.push(0x72);
                            c.out.extend([0x3a, 0, 0]);
                            c.inc(n);
                        }
                        c.out.push(11);
                    }
                } else {
                    c.get(n);
                    c.get(width);
                    c.out.push(0x6a);
                    c.set(n);
                }
            } else {
                c.unit(p, i, 0);
                c.set(unit);
                c.inc(i);
                c.get(unit);
                c.out.push(0x45);
                self.reject_if(c, 2 + self.enc as usize);
                if self.enc == 0 {
                    c.get(unit);
                    c.constant(255);
                    c.out.push(0x4b);
                    self.reject_if(c, 5);
                } else if !write {
                    self.surrogate(c, unit, width, 6);
                }
                for shift in 0..=self.enc {
                    if write {
                        self.address(c, n);
                        c.get(unit);
                        if shift != 0 {
                            c.constant(8);
                            c.out.push(0x76);
                        }
                        c.out.extend([0x3a, 0, 0]);
                    }
                    c.inc(n);
                }
            }
            c.out.extend([0x0c, 0, 11, 11]);
            if !write {
                if self.enc == 1 {
                    c.get(width);
                    self.reject_if(c, 6);
                }
                self.check_size(c, n);
            }
        }
        self.padding(c, n);
        Some(())
    }
    fn surrogate(self, c: &mut Code, unit: u8, waiting: u8, error: usize) {
        // A low surrogate must immediately follow a high surrogate.
        c.get(unit);
        c.constant(0xdc00);
        c.out.push(0x6b);
        c.constant(1024);
        c.out.push(0x49);
        c.get(waiting);
        c.out.push(0x47);
        self.reject_if(c, error);
        c.get(unit);
        c.constant(0xd800);
        c.out.push(0x6b);
        c.constant(1024);
        c.out.push(0x49);
        c.set(waiting);
    }

    fn utf8(self, c: &mut Code, unit: u8, waiting: u8, code: u8, min: u8) {
        c.get(waiting);
        c.out.extend([4, 0x40]);
        c.get(unit);
        c.constant(128);
        c.out.push(0x6b);
        c.constant(64);
        c.out.push(0x4f);
        self.reject_if(c, 8);
        c.get(code);
        c.constant(6);
        c.out.push(0x74);
        c.get(unit);
        c.constant(63);
        c.out.extend([0x71, 0x72]);
        c.set(code);
        c.get(waiting);
        c.constant(1);
        c.out.push(0x6b);
        c.set(waiting);
        c.out.push(5);
        c.get(unit);
        c.constant(245);
        c.out.push(0x4f);
        self.reject_if(c, 8);
        c.get(unit);
        c.constant(128);
        c.out.push(0x6b);
        c.constant(66);
        c.out.push(0x49);
        self.reject_if(c, 8);
        for (n, (limit, mask, low)) in [
            (128, 127, 0),
            (224, 31, 128),
            (240, 15, 2048),
            (245, 7, 65536),
        ]
        .into_iter()
        .enumerate()
        {
            c.get(unit);
            c.constant(limit);
            c.out.extend([0x49, 4, 0x40]);
            c.get(unit);
            c.constant(mask);
            c.out.push(0x71);
            c.set(code);
            c.constant(n);
            c.set(waiting);
            c.constant(low);
            c.set(min);
            c.out.push(5);
        }
        c.out.extend([11; 5]);
        // The partial code point is carried into the next iteration.
        c.get(waiting);
        c.out.extend([0x0d, 0]);
        c.get(code);
        c.get(min);
        c.out.push(0x49);
        self.reject_if(c, 8);
        c.get(code);
        c.constant(0x110000);
        c.out.push(0x4f);
        self.reject_if(c, 8);
        c.get(code);
        c.constant(0xd800);
        c.out.push(0x6b);
        c.constant(2048);
        c.out.push(0x49);
        self.reject_if(c, 8);
    }
    fn decode(self, c: &mut Code, dst: Option<Place>, bytes: bool, locals: [u8; 8]) {
        let [i, n, unit, waiting, code, min, end, zero] = locals;
        // Trim trailing zero code units. A zero inside the remaining text
        // is an error even when the receiving string would truncate it.
        c.constant(self.len);
        c.set(end);
        c.out.extend([2, 0x40, 3, 0x40]);
        c.get(end);
        c.out.extend([0x45, 0x0d, 1]);
        c.get(end);
        c.constant(if self.enc == 1 { 2 } else { 1 });
        c.out.push(0x6b);
        c.set(i);
        self.address(c, i);
        c.out.extend([0x2d, 0, 0]);
        if self.enc == 1 {
            c.inc(i);
            self.address(c, i);
            c.out.extend([0x2d, 0, 0, 0x72]);
            c.get(i);
            c.constant(1);
            c.out.push(0x6b);
            c.set(i);
        }
        c.out.extend([0x0d, 1]);
        c.get(i);
        c.set(end);
        c.out.extend([0x0c, 0, 11, 11]);
        for write in [false, true] {
            if write && dst.is_none() {
                break;
            }
            for var in [i, n, waiting, zero] {
                c.constant(0);
                c.set(var);
            }
            c.out.extend([2, 0x40, 3, 0x40]);
            c.get(i);
            c.get(end);
            c.out.extend([0x4f, 0x0d, 1]);
            self.address(c, i);
            c.out.extend([0x2d, 0, 0]);
            c.inc(i);
            if self.enc == 1 {
                self.address(c, i);
                c.out.extend([0x2d, 0, 0]);
                c.inc(i);
                c.constant(8);
                c.out.extend([0x74, 0x72]);
            }
            c.set(unit);
            if self.enc == 2 {
                self.utf8(c, unit, waiting, code, min);
            } else {
                if self.enc == 1 {
                    self.surrogate(c, unit, waiting, 9);
                }
                c.get(unit);
                c.set(code);
            }
            c.get(zero);
            c.get(code);
            c.out.extend([0x45, 0x72]);
            c.set(zero);
            if let Some(p) = dst.filter(|_| write) {
                if self.enc == 2 {
                    c.get(i);
                    c.constant(p.cap);
                    c.out.extend([0x4d, 4, 0x40]);
                    c.append_point(p, n, code);
                } else {
                    c.get(n);
                    c.constant(p.cap);
                    c.out.extend([0x49, 4, 0x40]);
                    c.address(p, n);
                    c.get(code);
                    c.out.extend([0x3b, 1, 2]);
                    c.inc(n);
                }
                c.out.push(11);
            } else {
                c.inc(n);
            }
            c.out.extend([0x0c, 0, 11, 11]);
            c.get(waiting);
            self.reject_if(c, if self.enc == 2 { 8 } else { 9 });
            c.get(zero);
            self.reject_if(c, 10);
        }
        if let Some(p) = dst {
            c.base(p);
            c.get(n);
            c.out.extend([0x3b, 1, 0]);
        } else {
            c.get(if self.enc == 2 && bytes { end } else { n });
        }
    }
}
pub(super) fn emit(tag: u8, part: &mut Part, input: &mut Packet) -> Option<()> {
    let op = input.byte()?;
    let enc = input.byte()?;
    let slot = u16::try_from(input.uint()?).ok()?;
    let delta = input.uint()?;
    let base = input.byte()?;
    let offset = input.uint()?;
    let len = usize::from(input.byte()?);
    if !matches!(base, 0 | 1 | INDIRECT) || enc > 2 || len == 0 || delta > 0xffffff {
        return None;
    }
    let a = Array {
        base,
        offset,
        len,
        enc,
        slot,
        delta,
    };
    let locals = std::array::from_fn(|j| part.scratch(I32, j) as u8);
    let c = &mut Code {
        wide: [0; 2],
        floats: [0; 2],
        out: &mut part.code,
    };
    if enc == 1 && !len.is_multiple_of(2) {
        a.fault(c, 1);
        return Some(());
    }
    if op == 20 {
        if tag != TEXT_STORE {
            return None;
        }
        a.encode(c, input, locals)?;
    } else {
        let p = if tag == TEXT_STORE {
            Some(place(input)?)
        } else {
            None
        };
        let bytes = p.is_none() && input.byte()? == 1;
        a.decode(c, p, bytes, locals);
    }
    input.0.is_empty().then_some(())
}
