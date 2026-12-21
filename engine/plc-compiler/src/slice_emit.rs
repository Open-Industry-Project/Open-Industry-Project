//! Dynamic STRING and WSTRING ranges are measured in UTF-16 units.
use super::{Code, Packet, Piece, Place, piece, place};

impl Code<'_> {
    fn clamp_length(&mut self, n: u8, src: Place) {
        self.get(n);
        self.len(src);
        self.out.extend([0x4b, 4, 0x40]);
        self.len(src);
        self.set(n);
        self.out.push(11);
    }

    fn slice_index(
        &mut self,
        input: &mut Packet,
        n: u8,
        src: Place,
        one_based: bool,
    ) -> Option<()> {
        use crate::rules::Scalar::*;
        match input.byte()? {
            0 => self.constant(input.uint()?),
            1 => {
                let (load, align) = match crate::rules::TYPES.get(input.byte()? as usize)? {
                    Sint => (0x2c, 0),
                    Usint => (0x2d, 0),
                    Int => (0x2e, 1),
                    Uint => (0x2f, 1),
                    Dint => (0x28, 2),
                    _ => return None,
                };
                self.base(Place {
                    global: input.byte()? == 1,
                    offset: input.uint()?,
                    cap: 0,
                });
                self.out.extend([load, align, 0]);
            }
            _ => return None,
        }
        self.set(n);
        // Test before subtracting so DINT_MIN cannot wrap into a positive index.
        self.get(n);
        self.constant(0);
        self.out.extend([0x4a, 4, 0x7f]);
        self.get(n);
        if one_based {
            self.constant(1);
            self.out.push(0x6b);
        }
        self.out.push(5);
        self.constant(0);
        self.out.push(11);
        self.set(n);
        self.clamp_length(n, src);
        Some(())
    }

    pub(super) fn copy_literal(&mut self, dst: Place, used: u8, data: &[u8]) {
        self.out.extend([2, 0x40]);
        for &unit in data.as_chunks::<2>().0.iter().take(dst.cap) {
            self.get(used);
            self.constant(dst.cap);
            self.out.extend([0x4f, 0x0d, 0]);
            self.address(dst, used);
            self.constant(u16::from_le_bytes(unit) as usize);
            self.out.extend([0x3b, 1, 2]);
            self.inc(used);
        }
        self.out.push(11);
    }
    pub(super) fn copy_span(&mut self, dst: Place, src: Place, used: u8, from: u8, take: u8) {
        self.get(used);
        self.get(take);
        self.out.push(0x6a);
        self.constant(dst.cap);
        self.out.extend([0x4b, 4, 0x40]);
        self.constant(dst.cap);
        self.get(used);
        self.out.push(0x6b);
        self.set(take);
        self.out.push(11);
        for (slot, offset) in [(dst, used), (src, from)] {
            self.address(slot, offset);
            self.constant(2);
            self.out.push(0x6a);
        }
        self.get(take);
        self.constant(1);
        self.out.extend([0x74, 0xfc, 10, 0, 0]);
        self.get(used);
        self.get(take);
        self.out.push(0x6a);
        self.set(used);
    }

    pub(super) fn live_slice(
        &mut self,
        input: &mut Packet,
        [used, from, take]: [u8; 3],
        [start, end, _]: [u8; 3],
    ) -> Option<()> {
        let op = input.byte()?;
        if op > 5 {
            return None;
        }
        let dst = place(input)?;
        let src = place(input)?;
        self.slice_index(input, take, src, false)?;
        self.slice_index(input, start, src, op != 4)?;
        if op == 1 {
            self.len(src);
            self.get(take);
            self.out.push(0x6b);
            self.set(start);
        }
        self.get(start);
        self.get(take);
        self.out.push(0x6a);
        self.set(end);
        self.clamp_length(end, src);
        self.constant(0);
        self.set(used);
        if op <= 2 {
            self.get(end);
            self.get(start);
            self.out.push(0x6b);
            self.set(take);
            self.copy_span(dst, src, used, start, take);
        } else {
            self.constant(0);
            self.set(from);
            self.copy_span(dst, src, used, from, start);
            if op >= 4 {
                match piece(input)? {
                    Piece::Slice(other, ..) => {
                        self.len(other);
                        self.set(take);
                        self.copy_span(dst, other, used, from, take);
                    }
                    Piece::Data(text) => self.copy_literal(dst, used, text),
                }
            }
            self.len(src);
            self.get(end);
            self.out.push(0x6b);
            self.set(take);
            self.copy_span(dst, src, used, end, take);
        }
        self.base(dst);
        self.get(used);
        self.out.extend([0x3b, 1, 0]);
        Some(())
    }

    pub(super) fn find_slot(&mut self, src: Place, needle: Place, [i, j, result]: [u8; 3]) {
        self.constant(0);
        self.set(result);
        self.constant(0);
        self.set(i);
        self.out.extend([2, 0x40, 3, 0x40]);
        self.get(i);
        self.len(needle);
        self.out.push(0x6a);
        self.len(src);
        self.out.extend([0x4b, 0x0d, 1]);
        self.constant(0);
        self.set(j);
        self.out.extend([2, 0x40, 3, 0x40]);
        self.get(j);
        self.len(needle);
        self.out.extend([0x46, 4, 0x40]);
        self.get(i);
        self.constant(1);
        self.out.push(0x6a);
        self.set(result);
        self.out.extend([0x0c, 4, 11]);
        self.address(src, i);
        self.get(j);
        self.constant(1);
        self.out.extend([0x74, 0x6a, 0x2f, 1, 2]);
        self.unit(needle, j, 0);
        self.out.extend([0x47, 0x0d, 1]);
        self.inc(j);
        self.out.extend([0x0c, 0, 11, 11]);
        self.inc(i);
        self.out.extend([0x0c, 0, 11, 11]);
        self.get(result);
        self.out.push(0xc1);
    }
}
