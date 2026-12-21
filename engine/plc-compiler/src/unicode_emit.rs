//! USTRING counts Unicode scalars for positions and UTF-8 bytes for
//! capacity. The shared arena stores UTF-16 for all six text types.
use super::*;

impl Code<'_> {
    // Decode one scalar, advancing the cursor by one or two code units.
    pub(super) fn point(&mut self, src: Place, cursor: u8, code: u8) {
        self.unit(src, cursor, 0);
        self.set(code);
        self.inc(cursor);
        self.get(code);
        self.constant(0xd800);
        self.out.push(0x6b);
        self.constant(1024);
        self.out.extend([0x49, 4, 0x40]);
        self.get(cursor);
        self.len(src);
        self.out.extend([0x4f, 4, 0x40, 0, 11]);
        self.get(code);
        self.constant(0xd800);
        self.out.push(0x6b);
        self.constant(10);
        self.out.push(0x74);
        self.unit(src, cursor, 0);
        self.out.push(0x6a);
        self.constant(0x10000 - 0xdc00);
        self.out.push(0x6a);
        self.set(code);
        self.inc(cursor);
        self.out.push(11);
    }

    pub(super) fn utf8_width(&mut self, code: u8) {
        self.constant(1);
        for threshold in [128, 2048, 65536] {
            self.get(code);
            self.constant(threshold);
            self.out.extend([0x4f, 0x6a]);
        }
    }

    pub(super) fn append_point(&mut self, dst: Place, used: u8, code: u8) {
        self.get(code);
        self.constant(65536);
        self.out.extend([0x4f, 4, 0x40]);
        self.address(dst, used);
        self.get(code);
        self.constant(10);
        self.out.push(0x76);
        self.constant(0xd800 - 64);
        self.out.extend([0x6a, 0x3b, 1, 2]);
        self.inc(used);
        self.get(code);
        self.constant(1023);
        self.out.push(0x71);
        self.constant(0xdc00);
        self.out.push(0x6a);
        self.set(code);
        self.out.push(11);
        self.address(dst, used);
        self.get(code);
        self.out.extend([0x3b, 1, 2]);
        self.inc(used);
    }

    fn measure(
        &mut self,
        src: Place,
        [cursor, code, count]: [u8; 3],
        bytes: bool,
        limit: Option<u8>,
    ) {
        self.constant(0);
        self.set(cursor);
        self.constant(0);
        self.set(count);
        self.out.extend([2, 0x40, 3, 0x40]);
        self.get(cursor);
        if let Some(end) = limit {
            self.get(end);
        } else {
            self.len(src);
        }
        self.out.extend([0x4f, 0x0d, 1]);
        self.point(src, cursor, code);
        if bytes {
            self.get(count);
            self.utf8_width(code);
            self.out.push(0x6a);
            self.set(count);
        } else {
            self.inc(count);
        }
        self.out.extend([0x0c, 0, 11, 11]);
    }

    pub(super) fn unicode_store(
        &mut self,
        input: &mut Packet,
        [used, cursor, code]: [u8; 3],
        [bytes, skip, take]: [u8; 3],
    ) -> Option<()> {
        let dst = place(input)?;
        self.constant(0);
        self.set(used);
        self.constant(0);
        self.set(bytes);
        // Once a scalar does not fit, discard the entire remaining suffix,
        // including any later CONCAT pieces that would fit separately.
        self.out.extend([2, 0x40]);
        for _ in 0..input.uint()? {
            match piece(input)? {
                Piece::Data(data) => {
                    let units = data
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .copied()
                        .map(u16::from_le_bytes);
                    for c in char::decode_utf16(units).take(dst.cap) {
                        let c = c.ok()?;
                        self.get(bytes);
                        self.constant(c.len_utf8());
                        self.out.extend([0x6a, 0x22, bytes]);
                        self.constant(dst.cap);
                        self.out.extend([0x4b, 0x0d, 0]);
                        for &unit in c.encode_utf16(&mut [0; 2]).iter() {
                            self.address(dst, used);
                            self.constant(unit as usize);
                            self.out.extend([0x3b, 1, 2]);
                            self.inc(used);
                        }
                    }
                }
                Piece::Slice(src, from, count, right) => {
                    if from > 65535 || count > 65535 {
                        return None;
                    }
                    if right {
                        self.measure(src, [cursor, code, skip], false, None);
                        self.get(skip);
                        self.constant(count);
                        self.out.extend([0x4b, 4, 0x7f]);
                        self.get(skip);
                        self.constant(count);
                        self.out.extend([0x6b, 5]);
                        self.constant(0);
                        self.out.push(11);
                    } else {
                        self.constant(from);
                    }
                    self.set(skip);
                    self.constant(count);
                    self.set(take);
                    self.constant(0);
                    self.set(cursor);
                    self.out.extend([2, 0x40, 3, 0x40]);
                    self.get(take);
                    self.out.extend([0x45, 0x0d, 1]);
                    self.get(cursor);
                    self.len(src);
                    self.out.extend([0x4f, 0x0d, 1]);
                    self.point(src, cursor, code);
                    self.get(skip);
                    self.out.extend([4, 0x40]);
                    self.get(skip);
                    self.constant(1);
                    self.out.extend([0x6b, 0x21, skip, 0x0c, 1, 11]);
                    self.get(bytes);
                    self.utf8_width(code);
                    self.out.extend([0x6a, 0x22, bytes]);
                    self.constant(dst.cap);
                    self.out.extend([0x4b, 0x0d, 2]);
                    self.append_point(dst, used, code);
                    self.get(take);
                    self.constant(1);
                    self.out.extend([0x6b, 0x21, take, 0x0c, 0, 11, 11]);
                }
            }
        }
        self.out.push(11);
        self.base(dst);
        self.get(used);
        self.out.extend([0x3b, 1, 0]);
        Some(())
    }

    pub(super) fn character_store(
        &mut self,
        input: &mut Packet,
        [used, code, low]: [u8; 3],
    ) -> Option<()> {
        let dst = place(input)?;
        let src = place(input)?;
        let limit = match input.byte()? {
            1 => 255,
            2 => 65535,
            4 if dst.cap >= 2 => 0x10ffff,
            _ => return None,
        };
        if matches!(src.cap, 8 | 9) {
            self.constant(0);
            self.set(code);
            self.len(src);
            self.out.extend([4, 0x40]);
            self.constant(0);
            self.set(used);
            self.unit(src, used, 0);
            self.set(code);
            if src.cap == 9 {
                // A STRING that was clipped between surrogates can
                // contain an unmatched first code unit.
                self.get(code);
                self.constant(0xd800);
                self.out.push(0x6b);
                self.constant(1024);
                self.out.push(0x49);
                self.len(src);
                self.constant(1);
                self.out.extend([0x4b, 0x71, 4, 0x40]);
                self.unit(src, used, 1);
                self.constant(0xdc00);
                self.out.push(0x6b);
                self.set(low);
                self.get(low);
                self.constant(1024);
                self.out.extend([0x49, 4, 0x40]);
                self.get(code);
                self.constant(0xd800 - 64);
                self.out.push(0x6b);
                self.constant(10);
                self.out.push(0x74);
                self.get(low);
                self.out.push(0x6a);
                self.set(code);
                self.out.extend([11, 11]);
            }
            self.get(code);
            self.constant(0xd800);
            self.out.push(0x6b);
            self.constant(2048);
            self.out.extend([0x49, 4, 0x40]);
            self.constant(63);
            self.set(code);
            self.out.push(11);
            self.out.push(11);
        } else {
            self.base(src);
            self.out.extend(match src.cap {
                1 => [0x2d, 0, 0],
                2 => [0x2f, 1, 0],
                4 => [0x28, 2, 0],
                5 => [0x2c, 0, 0],
                6 => [0x2e, 1, 0],
                _ => return None,
            });
            self.set(code);
        }
        if (2..=6).contains(&src.cap) {
            self.get(code);
            self.constant(0xd800);
            self.out.push(0x6b);
            self.constant(2048);
            self.out.push(0x49);
            self.get(code);
            self.constant(0x10ffff);
            self.out.extend([0x4b, 0x72, 4, 0x40]);
            super::super::loop_emit::fault(
                self.out,
                17,
                u16::try_from(input.uint()?).ok()?,
                input.uint()?,
            );
            self.out.push(11);
        }
        if limit < 0x10ffff {
            self.get(code);
            self.constant(limit);
            self.out.extend([0x4b, 4, 0x40]);
            self.constant(63);
            self.set(code);
            self.out.push(11);
        }
        self.constant(0);
        self.set(used);
        self.append_point(dst, used, code);
        self.base(dst);
        self.get(used);
        self.out.extend([0x3b, 1, 0]);
        Some(())
    }

    pub(super) fn unicode_value(
        &mut self,
        op: u8,
        input: &mut Packet,
        [cursor, code, count]: [u8; 3],
        end: u8,
    ) -> Option<()> {
        let src = place(input)?;
        if op == 15 {
            self.constant(0);
            self.set(cursor);
            self.point(src, cursor, code);
            self.get(code);
        } else if op == 14 {
            let Piece::Data(data) = piece(input)? else {
                return None;
            };
            self.find(src, data, cursor, end);
            self.out.extend([4, 0x7f]);
            self.get(cursor);
            self.set(end);
            self.measure(src, [cursor, code, count], false, Some(end));
            self.get(count);
            self.constant(1);
            self.out.extend([0x6a, 0xc1, 5]);
            self.constant(0);
            self.out.push(11);
        } else {
            self.measure(src, [cursor, code, count], op == 13, None);
            self.get(count);
            if op == 12 || src.cap <= 32767 {
                self.out.push(0xc1);
            }
        }
        Some(())
    }
}
