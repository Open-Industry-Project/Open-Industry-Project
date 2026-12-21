//! Emit text operations directly against the arena's u16 length and
//! UTF-16 payload. Loop counters stay above the expression scratch locals.
#[path = "byte_emit.rs"]
mod byte_emit;
#[path = "slice_emit.rs"]
mod slice;
#[path = "unicode_emit.rs"]
mod unicode;

use super::{F64, I32, I64, Packet, Part, TEXT_STORE, int, uint};

#[derive(Clone, Copy)]
struct Place {
    global: bool,
    offset: usize,
    cap: usize,
}

#[derive(Clone, Copy)]
enum Piece<'a> {
    Data(&'a [u8]),
    Slice(Place, usize, usize, bool),
}

fn place(input: &mut Packet) -> Option<Place> {
    let global = match input.byte()? {
        0 => false,
        1 => true,
        _ => return None,
    };
    let offset = input.uint()?;
    let cap = input.uint()?;
    (1..=65535).contains(&cap).then_some(Place {
        global,
        offset,
        cap,
    })
}

fn piece<'a>(input: &mut Packet<'a>) -> Option<Piece<'a>> {
    match input.byte()? {
        0 => {
            let data = input.bytes()?;
            if data.len() > 8192 || !data.len().is_multiple_of(2) {
                return None;
            }
            Some(Piece::Data(data))
        }
        n @ (1 | 2) => Some(Piece::Slice(
            place(input)?,
            input.uint()?,
            input.uint()?,
            n == 2,
        )),
        _ => None,
    }
}

struct Code<'a> {
    out: &'a mut Vec<u8>,
    wide: [u8; 2],
    floats: [u8; 2],
}

/// A PLC link has a checked source and destination but their declared
/// capacities may differ. Use the same scalar-width rules as ST stores.
pub(super) fn bind_text(part: &mut Part, src: u32, max: u32, dst: u32, cap: u32, utf8: bool) {
    part.locals.resize(5, I32);
    let source = Place {
        global: true,
        offset: src as usize,
        cap: max as usize,
    };
    let mut c = Code {
        out: &mut part.code,
        wide: [0; 2],
        floats: [0; 2],
    };
    let (len, used, cursor, code, left) = (3, 4, 5, 6, 7);
    c.len(source);
    c.set(len);
    c.get(len);
    c.constant(source.cap);
    c.out.extend([0x4b, 4, 0x40, 0, 11]);
    if utf8 {
        c.constant(0);
        c.set(used);
        c.constant(0);
        c.set(cursor);
        c.constant(cap as usize);
        c.set(left);
        c.out.extend([2, 0x40, 3, 0x40]);
        c.get(cursor);
        c.get(len);
        c.out.extend([0x4f, 0x0d, 1]);
        c.point(source, cursor, code);
        c.get(left);
        c.utf8_width(code);
        c.out.extend([0x6b, 0x22, left, 0x41, 0, 0x48, 0x0d, 1]);
        c.get(cursor);
        c.set(used);
        c.out.extend([0x0c, 0, 11, 11]);
    } else {
        c.get(len);
        c.constant(cap as usize);
        c.get(len);
        c.constant(cap as usize);
        c.out.extend([0x49, 0x1b]);
        c.set(used);
    }
    c.constant(dst as usize + 2);
    c.constant(src as usize + 2);
    c.get(used);
    c.out.extend([0x41, 1, 0x74, 0xfc, 10, 0, 0]);
    c.constant(dst as usize);
    c.get(used);
    c.out.extend([0x3b, 1, 0]);
}

impl Code<'_> {
    fn constant(&mut self, n: usize) {
        self.out.push(0x41);
        int(self.out, n as i32 as i64);
    }
    fn get(&mut self, x: u8) {
        self.out.extend([0x20, x]);
    }
    fn set(&mut self, x: u8) {
        self.out.extend([0x21, x]);
    }
    fn base(&mut self, p: Place) {
        if p.global {
            self.constant(p.offset);
        } else {
            self.get(0);
            self.constant(p.offset);
            self.out.push(0x6a);
        }
    }
    fn address(&mut self, p: Place, index: u8) {
        self.base(p);
        self.get(index);
        self.constant(1);
        self.out.extend([0x74, 0x6a]);
    }
    fn len(&mut self, p: Place) {
        self.base(p);
        self.out.extend([0x2f, 1, 0]);
    }
    fn unit(&mut self, p: Place, index: u8, offset: usize) {
        self.address(p, index);
        self.out.extend([0x2f, 1]);
        uint(self.out, 2 + offset * 2);
    }
    fn inc(&mut self, x: u8) {
        self.get(x);
        self.constant(1);
        self.out.push(0x6a);
        self.set(x);
    }

    fn long(&mut self, value: u64) {
        self.out.push(0x42);
        int(self.out, value as i64);
    }

    fn real(&mut self, value: f64) {
        self.out.push(0x44);
        self.out.extend(value.to_le_bytes());
    }

    fn literal(&mut self, dst: Place, cursor: u8, text: &[u8]) {
        for &byte in text {
            self.append(dst, cursor, None, byte);
        }
    }

    fn negate(&mut self, n: u8) {
        self.long(0);
        self.get(n);
        self.out.push(0x7d);
        self.set(n);
    }

    fn append(&mut self, dst: Place, cursor: u8, digit: Option<u8>, ch: u8) {
        self.get(cursor);
        self.constant(dst.cap);
        self.out.extend([0x49, 4, 0x40]);
        self.address(dst, cursor);
        self.constant(ch as usize);
        if let Some(digit) = digit {
            self.get(digit);
            self.out.push(0x6a);
        }
        self.out.extend([0x3b, 1, 2]);
        self.inc(cursor);
        self.out.push(11);
    }

    fn decimal(&mut self, dst: Place, signed: bool, [cursor, digit, started]: [u8; 3]) {
        // Keep the unsigned magnitude, including the magnitude of LINT_MIN.
        let [n, div] = self.wide;
        self.set(n);
        if signed {
            self.get(n);
            self.long(0);
            self.out.extend([0x53, 4, 0x40]);
            self.negate(n);
            self.append(dst, cursor, None, b'-');
            self.out.push(11);
        }
        self.constant(0);
        self.set(started);
        self.long(10_000_000_000_000_000_000);
        self.set(div);
        self.out.extend([3, 0x40]);
        self.get(n);
        self.get(div);
        self.out.push(0x80);
        self.long(10);
        self.out.extend([0x82, 0xa7, 0x22, digit]);
        self.get(started);
        self.out.push(0x72);
        self.get(div);
        self.long(1);
        self.out.extend([0x51, 0x72, 4, 0x40]);
        self.constant(1);
        self.set(started);
        self.append(dst, cursor, Some(digit), b'0');
        self.out.push(11);
        self.get(div);
        self.long(10);
        self.out.extend([0x80, 0x22, div, 0x50, 0x45, 0x0d, 0, 11]);
    }

    // Calendar output consists of fixed-width, zero-padded decimal fields.
    fn field(&mut self, dst: Place, cursor: u8, width: u32) {
        let value = self.wide[1];
        self.set(value);
        for power in (0..width).rev() {
            self.get(cursor);
            self.constant(dst.cap);
            self.out.extend([0x49, 4, 0x40]);
            self.address(dst, cursor);
            self.get(value);
            self.long(10u64.pow(power));
            self.out.push(0x80);
            self.long(10);
            self.out.extend([0x82, 0xa7]);
            self.constant(48);
            self.out.extend([0x6a, 0x3b, 1, 2]);
            self.inc(cursor);
            self.out.push(11);
        }
    }

    fn days(&mut self, count: usize, year: u8) {
        self.constant(count);
        if matches!(count, 365 | 28) {
            self.get(year);
            self.constant(3);
            self.out.extend([0x71, 0x45]);
            self.get(year);
            self.constant(100);
            self.out.push(0x6f);
            self.get(year);
            self.constant(400);
            self.out.extend([0x6f, 0x45, 0x72, 0x45, 0x45, 0x71, 0x6a]);
        }
    }

    fn calendar(&mut self, dst: Place, op: u8, [cursor, day, year]: [u8; 3]) {
        let [ms, temp] = self.floats;
        if op >= 17 {
            self.out.extend([0x22, self.wide[0]]);
            self.long(1_000_000_000);
            self.out.extend([0x81, 0xa7]);
            self.get(self.wide[0]);
            self.long(1_000_000_000);
            self.out.extend([0x7f, 0xb9]);
            self.real(1000.);
            self.out.push(0xa2);
            self.append(dst, cursor, None, b'L');
        }
        let op = if op >= 17 { op - 12 } else { op };
        self.set(ms);
        let prefix: &[u8] = match op {
            5 => b"D#",
            6 => b"DT#",
            _ => b"TOD#",
        };
        self.literal(dst, cursor, prefix);
        if op != 7 {
            // A link may supply dates outside the arithmetic range, even
            // before 1970. Round days down and keep a positive DT remainder.
            self.get(ms);
            self.real(86_400_000.);
            self.out.extend([0xa3, 0x9c, 0x22, temp, 0x99]);
            self.real(100_000_000.);
            self.out.extend([0x65, 4, 0x40]);
            // Shift whole 400-year cycles into the positive range. The
            // year loop below visits at most 399 years.
            self.get(temp);
            self.out.extend([0xfc, 2]);
            self.constant(700 * 146097);
            self.out.extend([0x6a, 0x22, day]);
            self.constant(146097);
            self.out.push(0x6e);
            self.constant(700);
            self.out.push(0x6b);
            self.constant(400);
            self.out.push(0x6c);
            self.constant(1970);
            self.out.push(0x6a);
            self.set(year);
            self.get(day);
            self.constant(146097);
            self.out.push(0x70);
            self.set(day);
            self.out.extend([2, 0x40, 3, 0x40]);
            self.get(day);
            self.days(365, year);
            self.out.extend([0x49, 0x0d, 1]);
            self.get(day);
            self.days(365, year);
            self.out.push(0x6b);
            self.set(day);
            self.inc(year);
            self.out.extend([0x0c, 0, 11, 11]);
            self.get(day);
            self.get(year);
            self.get(year);
            self.out.push(0xac);
            self.decimal(dst, true, [cursor, day, year]);
            self.set(year);
            self.set(day);
            self.append(dst, cursor, None, b'-');
            self.out.extend([2, 0x40]);
            for (month, count) in [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30]
                .into_iter()
                .enumerate()
            {
                self.get(day);
                self.days(count, year);
                self.out.extend([0x49, 4, 0x40]);
                self.constant(month + 1);
                self.set(year);
                self.out.extend([0x0c, 1, 11]);
                self.get(day);
                self.days(count, year);
                self.out.push(0x6b);
                self.set(day);
            }
            self.constant(12);
            self.set(year);
            self.out.push(11);
            self.get(year);
            self.out.push(0xad);
            self.field(dst, cursor, 2);
            self.append(dst, cursor, None, b'-');
            self.get(day);
            self.constant(1);
            self.out.extend([0x6a, 0xad]);
            self.field(dst, cursor, 2);
            self.out.push(5);
            self.literal(dst, cursor, b"NaN-NaN-NaN");
            self.out.push(11);
            if op == 6 {
                self.append(dst, cursor, None, b'-');
                self.get(ms);
                self.get(temp);
                self.real(86_400_000.);
                self.out.extend([0xa2, 0xa1]);
                self.set(ms);
            }
        }
        if op != 5 {
            self.clock(dst, [cursor, day, year]);
        }
    }

    fn clock(&mut self, dst: Place, [cursor, n, digit]: [u8; 3]) {
        let [ms, rem] = self.floats;
        self.get(ms);
        self.out.push(0x99);
        self.real(f64::INFINITY);
        self.out.extend([0x63, 4, 0x40]);
        for (div, modulus) in [(3_600_000., 0.), (60_000., 3_600_000.), (1000., 60_000.)] {
            if modulus != 0. {
                self.append(dst, cursor, None, b':');
            }
            self.get(ms);
            if modulus != 0. {
                // Match JS remainder (quotient truncated toward zero),
                // then floor each component independently for negative TOD.
                self.get(ms);
                self.real(modulus);
                self.out.extend([0xa3, 0x9d]);
                self.real(modulus);
                self.out.extend([0xa2, 0xa1, 0x22, rem]);
            }
            self.real(div);
            self.out.extend([0xa3, 0x9c, 0xfc, 6, 0x22, self.wide[0]]);
            self.long(100);
            self.out.extend([0x54, 4, 0x40]);
            self.get(self.wide[0]);
            self.field(dst, cursor, 2);
            self.out.push(5);
            self.get(self.wide[0]);
            self.decimal(dst, true, [cursor, n, digit]);
            self.out.push(11);
        }
        self.get(rem);
        self.get(rem);
        self.real(1000.);
        self.out.extend([0xa3, 0x9c]);
        self.real(1000.);
        self.out.extend([0xa2, 0xa1, 0x22, rem]);
        self.real(0.);
        self.out.extend([0x62, 4, 0x40]);
        self.append(dst, cursor, None, b'.');
        self.get(rem);
        self.real(1_000_000.);
        self.out.push(0xa2);
        self.real(0.5);
        self.out.extend([0xa0, 0xfc, 2]);
        self.set(n);
        // Print at least three fractional places and trim trailing zeroes.
        self.out.extend([2, 0x40]);
        for power in (0..9).rev() {
            if power < 6 {
                self.get(n);
                self.constant(10usize.pow(power + 1));
                self.out.extend([0x70, 0x45, 0x0d, 0]);
            }
            self.get(n);
            self.constant(10usize.pow(power));
            self.out.push(0x6e);
            self.constant(10);
            self.out.push(0x70);
            self.set(digit);
            self.append(dst, cursor, Some(digit), b'0');
        }
        self.out.extend([11, 11, 5]);
        self.get(ms);
        self.get(ms);
        self.out.extend([0x62, 4, 0x40]);
        self.literal(dst, cursor, b"NaN");
        self.out.push(5);
        self.get(ms);
        self.real(0.);
        self.out.extend([0x63, 4, 0x40]);
        self.append(dst, cursor, None, b'-');
        self.out.push(11);
        self.literal(dst, cursor, b"Infinity");
        self.out.push(11);
        self.literal(dst, cursor, b":NaN:NaN.N00");
        self.out.push(11);
    }

    // Both integers fit in a u64, but converting the numerator to a
    // double first can move the quotient by one ulp. Normalize the ratio
    // into [1,2) and round the binary significand once, ties to even.
    fn decimal_ratio(&mut self, [steps, bit, exponent]: [u8; 3]) {
        let [n, d] = self.wide;
        let [value, scale] = self.floats;
        self.get(scale);
        self.out.extend([0xfc, 7, 0x22, d, 0x79]);
        self.get(n);
        self.out.extend([0x79, 0x7d, 0xa7]);
        self.set(exponent);
        for x in [n, d] {
            self.get(x);
            self.get(x);
            self.out.extend([0x79, 0x86]);
            self.set(x);
        }
        self.get(n);
        self.get(d);
        self.out.extend([0x54, 4, 0x40]);
        self.get(n);
        self.out.extend([0x42, 1, 0x86]);
        self.set(n);
        self.get(exponent);
        self.out.extend([0x41, 1, 0x6b]);
        self.set(exponent);
        self.out.push(11);
        self.get(n);
        self.get(d);
        self.out.push(0x7d);
        self.set(n);
        self.real(1.);
        self.set(value);
        self.constant(52);
        self.set(steps);
        self.out.extend([3, 0x40]);
        // Compare n to d - n so doubling a large remainder never loses
        // the carry. The resulting remainder is again smaller than d.
        self.get(n);
        self.get(d);
        self.get(n);
        self.out.extend([0x7d, 0x5a]);
        self.set(bit);
        self.get(n);
        self.out.extend([0x42, 1, 0x86]);
        self.get(d);
        self.get(bit);
        self.out.extend([0xad, 0x7e, 0x7d]);
        self.set(n);
        self.get(value);
        self.get(value);
        self.out.push(0xa0);
        self.get(bit);
        self.out.extend([0xb8, 0xa0]);
        self.set(value);
        self.get(steps);
        self.out.extend([0x41, 1, 0x6b, 0x22, steps, 0x0d, 0, 11]);
        self.get(value);
        for cmp in [0x56, 0x51] {
            self.get(n);
            self.get(d);
            self.get(n);
            self.out.extend([0x7d, cmp]);
        }
        self.get(bit);
        self.out.extend([0x71, 0x72, 0xb8, 0xa0]);
        // The exponent is in [-64,63], so the scale is always normal.
        self.get(exponent);
        self.constant(1023 - 52);
        self.out.extend([0x6a, 0xad, 0x42, 52, 0x86, 0xbf, 0xa2]);
    }

    // Read a decimal suffix only after a point or exponent. A whole
    // integer stays in i64 so all 64 bits survive a scan.
    fn decimal_suffix(&mut self, src: Place, [cursor, unit, sign]: [u8; 3], as_number: bool) {
        let [n, power] = self.wide;
        let [value, scale] = self.floats;
        self.long(0);
        self.set(power);
        self.get(unit);
        self.constant(b'.' as usize);
        self.out.extend([0x46, 4, 0x40, 2, 0x40, 3, 0x40]);
        self.next_unit(src, cursor, unit);
        self.require_digit(unit);
        self.get(value);
        self.real(10.);
        self.out.push(0xa2);
        self.get(unit);
        self.constant(48);
        self.out.extend([0x6b, 0xb8, 0xa0]);
        self.set(value);
        self.get(n);
        self.long(10);
        self.out.push(0x7e);
        self.get(unit);
        self.constant(48);
        self.out.extend([0x6b, 0xad, 0x7c]);
        self.set(n);
        self.get(power);
        self.long(1);
        self.out.push(0x7d);
        self.set(power);
        self.out.extend([0x0c, 0, 11, 11, 11]);

        self.get(unit);
        self.constant(32);
        self.out.push(0x72);
        self.constant(b'e' as usize);
        self.out.extend([0x46, 4, 0x40]);
        // Preserve the significand while reading the exponent.
        self.get(n);
        self.long(0);
        self.set(n);
        self.constant(0);
        self.set(sign);
        self.out.extend([2, 0x40, 3, 0x40]);
        self.next_unit(src, cursor, unit);
        self.get(sign);
        self.out.extend([0x45, 4, 0x40]);
        self.constant(1);
        self.set(sign);
        self.get(unit);
        self.constant(b'+' as usize);
        self.out.extend([0x46, 0x0d, 1]);
        self.get(unit);
        self.constant(b'-' as usize);
        self.out.extend([0x46, 4, 0x40]);
        self.constant(2);
        self.set(sign);
        self.out.extend([0x0c, 2, 11, 11]);
        self.require_digit(unit);
        self.get(n);
        self.long(10);
        self.out.push(0x7e);
        self.get(unit);
        self.constant(48);
        self.out.extend([0x6b, 0xad, 0x7c, 0x22, n]);
        self.long(100_000);
        self.out.extend([0x56, 0x0d, 1, 0x0c, 0, 11, 11]);
        self.get(sign);
        self.constant(2);
        self.out.extend([0x46, 4, 0x40]);
        self.negate(n);
        self.out.push(11);
        self.get(power);
        self.get(n);
        self.out.push(0x7c);
        self.set(power);
        self.set(n);
        self.out.push(11);

        // Apply the combined decimal shift once. This preserves exact
        // half-way values for the ties-to-even rounding instruction.
        self.get(power);
        self.long(0);
        self.out.extend([0x53, 0x22, sign, 4, 0x40]);
        self.negate(power);
        self.out.push(11);
        self.real(1.);
        self.set(scale);
        self.out.extend([2, 0x40, 3, 0x40]);
        self.get(power);
        self.out.extend([0x50, 0x0d, 1]);
        self.get(scale);
        self.real(10.);
        self.out.extend([0xa2, 0x22, scale]);
        self.real(f64::INFINITY);
        self.out.extend([0x61, 0x0d, 1]);
        self.get(power);
        self.long(1);
        self.out.push(0x7d);
        self.set(power);
        self.out.extend([0x0c, 0, 11, 11]);
        self.get(sign);
        self.out.extend([4, F64]);
        self.get(value);
        self.real(9_007_199_254_740_992.);
        self.out.push(0x66);
        self.get(value);
        self.real(10_000_000_000_000_000_000.);
        self.out.extend([0x63, 0x71]);
        self.get(scale);
        self.real(10_000_000_000_000_000_000.);
        self.out.extend([0x65, 0x71, 4, F64]);
        self.decimal_ratio([cursor, unit, sign]);
        self.out.push(5);
        self.get(value);
        self.get(scale);
        self.out.extend([0xa3, 11, 5]);
        self.get(value);
        self.get(scale);
        self.out.extend([0xa2, 11]);
        if as_number {
            self.set(value);
            return;
        }
        self.out.extend([0x9e, 0x22, value]);
        // Keep the low bits after rounding, including numbers outside
        // the signed range. A non-finite result becomes zero.
        self.get(value);
        self.real(18_446_744_073_709_551_616.);
        self.out.extend([0xa3, 0x9c]);
        self.real(18_446_744_073_709_551_616.);
        self.out.extend([0xa2, 0xa1, 0xfc, 7]);
        self.set(n);
    }

    fn next_unit(&mut self, src: Place, cursor: u8, unit: u8) {
        self.end(src, cursor);
        self.out.extend([0x0d, 1]);
        self.unit(src, cursor, 0);
        self.set(unit);
        self.inc(cursor);
        self.get(unit);
        self.constant(b'_' as usize);
        self.out.extend([0x46, 0x0d, 0]);
    }

    fn require_digit(&mut self, unit: u8) {
        self.get(unit);
        self.constant(48);
        self.out.push(0x6b);
        self.constant(9);
        self.out.extend([0x4b, 0x0d, 1]);
    }

    fn read_number(&mut self, src: Place, [cursor, unit, sign]: [u8; 3], as_number: bool) {
        let [n, base] = self.wide;
        let value = self.floats[0];
        self.real(0.);
        self.set(value);
        self.long(0);
        self.set(n);
        self.long(10);
        self.set(base);
        self.constant(0);
        self.set(cursor);
        self.constant(0);
        self.set(sign);
        self.out.extend([2, 0x40, 3, 0x40]);
        self.next_unit(src, cursor, unit);
        self.get(sign);
        self.out.extend([0x45, 4, 0x40]);
        self.get(unit);
        self.constant(32);
        self.out.extend([0x4d, 0x0d, 1]);
        self.constant(1);
        self.set(sign);
        self.get(unit);
        self.constant(b'+' as usize);
        self.out.extend([0x46, 0x0d, 1]);
        self.get(unit);
        self.constant(b'-' as usize);
        self.out.extend([0x46, 4, 0x40]);
        self.constant(2);
        self.set(sign);
        self.out.extend([0x0c, 2, 11, 11]);
        self.get(base);
        self.long(10);
        self.out.push(0x51);
        self.get(unit);
        self.constant(b'.' as usize);
        self.out.push(0x46);
        self.get(unit);
        self.constant(32);
        self.out.push(0x72);
        self.constant(b'e' as usize);
        self.out.extend([0x46, 0x72, 0x71, 4, 0x40]);
        self.get(sign);
        self.decimal_suffix(src, [cursor, unit, sign], as_number);
        self.set(sign);
        self.out.extend([0x0c, 2, 11]);
        self.get(unit);
        self.constant(b'#' as usize);
        self.out.extend([0x46, 4, 0x40]);
        for radix in [2, 8, 16] {
            self.get(n);
            self.long(radix);
            self.out.extend([0x51, 4, 0x40]);
            self.long(radix);
            self.set(base);
            self.real(0.);
            self.set(value);
            self.long(0);
            self.set(n);
            self.out.extend([0x0c, 2, 11]);
        }
        self.out.extend([0x0c, 2, 11]);
        self.get(unit);
        self.constant(b'0' as usize);
        self.out.extend([0x6b, 0x22, unit]);
        self.constant(9);
        self.out.extend([0x4b, 4, 0x40]);
        self.get(unit);
        self.constant(32);
        self.out.push(0x72);
        self.constant((b'a' - b'0') as usize);
        self.out.extend([0x6b, 0x22, unit]);
        self.constant(5);
        self.out.extend([0x4b, 0x0d, 2]);
        self.get(unit);
        self.constant(10);
        self.out.push(0x6a);
        self.set(unit);
        self.out.push(11);
        self.get(unit);
        self.out.push(0xad);
        self.get(base);
        self.out.extend([0x5a, 0x0d, 1]);
        self.get(value);
        self.get(base);
        self.out.extend([0xba, 0xa2]);
        self.get(unit);
        self.out.extend([0xb8, 0xa0]);
        self.set(value);
        self.get(n);
        self.get(base);
        self.out.push(0x7e);
        self.get(unit);
        self.out.extend([0xad, 0x7c]);
        self.set(n);
        // Up to nineteen decimal digits fit exactly in n. For larger
        // magnitudes retain the floating approximation instead of wrapping.
        self.get(value);
        self.real(10_000_000_000_000_000_000.);
        self.out.extend([0x63, 4, 0x40]);
        self.get(n);
        self.out.push(0xba);
        self.set(value);
        self.out.push(11);
        self.out.extend([0x0c, 0, 11, 11]);
        self.get(sign);
        self.constant(2);
        self.out.extend([0x46, 4, 0x40]);
        if as_number {
            self.get(value);
            self.out.push(0x9a);
            self.set(value);
            self.out.push(11);
            self.get(value);
        } else {
            self.negate(n);
            self.out.push(11);
            self.get(n);
        }
    }

    fn true_name(&mut self, src: Place, [cursor, unit, count]: [u8; 3]) {
        // The numeric conversion of TRUE is zero. Accept the name in
        // addition to nonzero numbers, trimming surrounding whitespace.
        self.constant(0);
        self.set(cursor);
        self.constant(0);
        self.set(count);
        self.out.extend([2, 0x40, 3, 0x40]);
        self.get(cursor);
        self.len(src);
        self.out.extend([0x4f, 0x0d, 1]);
        self.unit(src, cursor, 0);
        self.set(unit);
        self.inc(cursor);
        self.get(unit);
        self.constant(32);
        self.out.extend([0x4d, 4, 0x40]);
        self.get(count);
        self.out.extend([0x45, 0x0d, 1]);
        self.get(count);
        self.constant(4);
        self.out.extend([0x46, 0x0d, 1, 11]);
        for (i, c) in b"true".iter().enumerate() {
            self.get(count);
            self.constant(i);
            self.out.push(0x46);
            self.get(unit);
            self.constant(32);
            self.out.push(0x72);
            self.constant(*c as usize);
            self.out.extend([0x46, 0x71, 4, 0x40]);
            self.inc(count);
            self.out.extend([0x0c, 1, 11]);
        }
        self.constant(0);
        self.set(count);
        self.out.extend([11, 11]);
        self.get(count);
        self.constant(4);
        self.out.extend([0x46, 0xb8, 0xa0]);
    }

    fn store(&mut self, input: &mut Packet, [used, start, take]: [u8; 3]) -> Option<()> {
        if matches!(input.0.first(), Some(22 | 24)) {
            let literal = input.byte()? == 24;
            let dst = place(input)?;
            let prefix = if literal { None } else { Some(place(input)?) };
            // Shift the old suffix before writing the prefix. memory.copy
            // preserves overlapping ranges and cannot change the length.
            let bytes = if let Some(slot) = prefix {
                self.len(slot);
                &[][..]
            } else {
                let data = input.bytes()?;
                if !data.len().is_multiple_of(2) || data.len() / 2 > dst.cap {
                    return None;
                }
                self.constant(data.len() / 2);
                data
            };
            self.set(start);
            self.get(start);
            self.constant(dst.cap);
            self.out.extend([0x4b, 4, 0x40]);
            self.constant(dst.cap);
            self.set(start);
            self.out.push(11);
            self.constant(dst.cap);
            self.get(start);
            self.out.push(0x6b);
            self.set(take);
            self.get(take);
            self.len(dst);
            self.out.extend([0x4b, 4, 0x40]);
            self.len(dst);
            self.set(take);
            self.out.push(11);
            self.constant(0);
            self.set(used);
            for (src, offset, length) in
                std::iter::once((dst, start, take)).chain(prefix.map(|p| (p, used, start)))
            {
                self.address(dst, offset);
                self.constant(2);
                self.out.push(0x6a);
                self.address(src, used);
                self.constant(2);
                self.out.push(0x6a);
                self.get(length);
                self.constant(1);
                self.out.extend([0x74, 0xfc, 10, 0, 0]);
            }
            for (i, &unit) in bytes.as_chunks::<2>().0.iter().enumerate() {
                self.base(dst);
                self.constant(u16::from_le_bytes(unit) as usize);
                self.out.extend([0x3b, 1]);
                uint(self.out, 2 + 2 * i);
            }
            self.base(dst);
            self.get(take);
            self.get(start);
            self.out.extend([0x6a, 0x3b, 1, 0]);
            return Some(());
        }
        if matches!(input.0.first(), Some(16..=19)) {
            let op = input.byte()?;
            let dst = place(input)?;
            self.constant(0);
            self.set(used);
            if op == 16 {
                self.literal(dst, used, b"LT#");
                let value = self.wide[0];
                self.set(value);
                self.get(value);
                self.out.extend([0x50, 4, 0x40]);
                self.literal(dst, used, b"0ns");
                self.out.push(5);
                self.get(value);
                self.long(0);
                self.out.extend([0x53, 4, 0x40]);
                self.negate(value);
                self.append(dst, used, None, b'-');
                self.out.push(11);
                for (scale, label) in [
                    (86_400_000_000_000, "d"),
                    (3_600_000_000_000, "h"),
                    (60_000_000_000, "m"),
                    (1_000_000_000, "s"),
                    (1_000_000, "ms"),
                    (1_000, "us"),
                    (1, "ns"),
                ] {
                    self.get(value);
                    self.long(scale);
                    self.out.extend([0x5a, 4, 0x40]);
                    self.get(value);
                    self.long(scale);
                    self.out.push(0x82);
                    self.get(value);
                    self.long(scale);
                    self.out.push(0x80);
                    self.decimal(dst, false, [used, start, take]);
                    self.set(value);
                    self.literal(dst, used, label.as_bytes());
                    self.out.push(11);
                }
                self.out.push(11);
            } else {
                // The calendar writer consumes the whole seconds and
                // leaves the fractional nanoseconds on the stack.
                self.calendar(dst, op, [used, start, take]);
                self.out.extend([0x22, start, 4, 0x40]);
                self.append(dst, used, None, b'.');
                self.out.extend([2, 0x40]);
                for power in (0..9).rev() {
                    self.get(start);
                    self.constant(10usize.pow(power + 1));
                    self.out.extend([0x70, 0x45, 0x0d, 0]);
                    self.get(start);
                    self.constant(10usize.pow(power));
                    self.out.push(0x6e);
                    self.constant(10);
                    self.out.push(0x70);
                    self.set(take);
                    self.append(dst, used, Some(take), b'0');
                }
                self.out.extend([11, 11]);
            }
            self.base(dst);
            self.get(used);
            self.out.extend([0x3b, 1, 0]);
            return Some(());
        }
        if matches!(input.0.first(), Some(8..=10)) {
            let op = input.byte()?;
            let dst = place(input)?;
            self.constant(0);
            self.set(used);
            if op == 10 {
                self.out.extend([4, 0x40]);
                self.literal(dst, used, b"TRUE");
                self.out.push(5);
                self.literal(dst, used, b"FALSE");
                self.out.push(11);
            } else {
                self.decimal(dst, op == 8, [used, start, take]);
            }
            self.base(dst);
            self.get(used);
            self.out.extend([0x3b, 1, 0]);
            return Some(());
        }
        if matches!(input.0.first(), Some(3..=7)) {
            let op = input.byte()?;
            let dst = place(input)?;
            self.constant(0);
            self.set(used);
            if op <= 4 || !input.0.is_empty() {
                self.base(Place {
                    global: input.byte()? == 1,
                    offset: input.uint()?,
                    cap: 0,
                });
                if op >= 5 {
                    self.out.extend([0x2b, 3, 0]);
                }
            }
            if op <= 4 {
                self.out.extend([0x29, 3, 0]);
                self.decimal(dst, op == 3, [used, start, take]);
            } else {
                self.calendar(dst, op, [used, start, take]);
            }
            self.base(dst);
            self.get(used);
            self.out.extend([0x3b, 1, 0]);
            return Some(());
        }
        let dst = place(input)?;
        self.constant(0);
        self.set(used);
        for _ in 0..input.uint()? {
            if input.0.first() == Some(&3) {
                use crate::rules::Scalar::*;
                input.byte()?;
                let ty = *crate::rules::TYPES.get(input.byte()? as usize)?;
                let (op, align, signed) = match ty {
                    Sint => (0x30, 0, true),
                    Usint | Byte => (0x31, 0, false),
                    Int => (0x32, 1, true),
                    Uint | Word => (0x33, 1, false),
                    Dint => (0x34, 2, true),
                    Udint | Dword => (0x35, 2, false),
                    Lint => (0x29, 3, true),
                    Ulint | Lword => (0x29, 3, false),
                    _ => return None,
                };
                self.base(Place {
                    global: input.byte()? == 1,
                    offset: input.uint()?,
                    cap: 0,
                });
                self.out.extend([op, align, 0]);
                self.decimal(dst, signed, [used, start, take]);
                continue;
            }
            match piece(input)? {
                Piece::Data(data) => self.copy_literal(dst, used, data),
                Piece::Slice(src, from, count, right) => {
                    if from > 65535 || count > 65535 {
                        return None;
                    }
                    // Compute the source interval before truncating at the
                    // destination. RIGHT may use a shorter destination.
                    self.len(src);
                    self.set(take);
                    self.constant(from);
                    self.set(start);
                    self.get(start);
                    self.get(take);
                    self.out.extend([0x4b, 4, 0x40]);
                    self.get(take);
                    self.set(start);
                    self.out.push(11);
                    self.get(take);
                    self.get(start);
                    self.out.push(0x6b);
                    self.set(take);
                    self.get(take);
                    self.constant(count);
                    self.out.extend([0x4b, 4, 0x40]);
                    self.constant(count);
                    self.set(take);
                    if right {
                        self.len(src);
                        self.get(take);
                        self.out.push(0x6b);
                        self.set(start);
                    }
                    self.out.push(11);
                    self.copy_span(dst, src, used, start, take);
                }
            }
        }
        self.base(dst);
        self.get(used);
        self.out.extend([0x3b, 1, 0]);
        Some(())
    }

    fn find(&mut self, src: Place, data: &[u8], index: u8, result: u8) {
        self.constant(0);
        self.set(index);
        self.constant(0);
        self.set(result);
        self.out.extend([2, 0x40, 3, 0x40]);
        self.get(index);
        self.constant(data.len() / 2);
        self.out.push(0x6a);
        self.len(src);
        self.out.extend([0x4b, 0x0d, 1, 2, 0x40]);
        for (i, &unit) in data.as_chunks::<2>().0.iter().enumerate() {
            self.unit(src, index, i);
            self.constant(u16::from_le_bytes(unit) as usize);
            self.out.extend([0x47, 0x0d, 0]);
        }
        self.get(index);
        self.constant(1);
        self.out.push(0x6a);
        self.set(result);
        self.out.extend([0x0c, 2, 11]);
        self.inc(index);
        self.out.extend([0x0c, 0, 11, 11]);
        self.get(result);
        self.out.push(0xc1);
    }

    fn end(&mut self, src: Place, cursor: u8) {
        self.get(cursor);
        self.len(src);
        self.out.push(0x4f);
    }

    fn digit(&mut self, src: Place, cursor: u8) {
        self.unit(src, cursor, 0);
        self.constant(48);
        self.out.push(0x6b);
    }

    fn read_clock(&mut self, src: Place, [cursor, part, total]: [u8; 3]) {
        // Invalid text exits the outer block with a zero result.
        let [result, fraction] = self.wide;
        self.long(0);
        self.set(result);
        self.long(0);
        self.set(fraction);
        self.constant(0);
        self.set(cursor);
        self.constant(0);
        self.set(total);
        self.out.extend([2, 0x40]);
        for prefix in [b"TOD#".as_slice(), b"TIME_OF_DAY#"] {
            self.out.extend([2, 0x40]);
            self.len(src);
            self.constant(prefix.len());
            self.out.extend([0x49, 0x0d, 0]);
            for (i, &ch) in prefix.iter().enumerate() {
                self.base(src);
                self.out.extend([0x2f, 1]);
                uint(self.out, 2 + 2 * i);
                self.constant(32);
                self.out.push(0x72);
                self.constant((ch | 32) as usize);
                self.out.extend([0x47, 0x0d, 0]);
            }
            self.constant(prefix.len());
            self.set(cursor);
            self.out.push(11);
        }
        for (factor, limit) in [(3_600_000, 24), (60_000, 60), (1000, 60)] {
            self.end(src, cursor);
            self.out.extend([0x0d, 0]);
            self.digit(src, cursor);
            self.out.extend([0x22, part]);
            self.constant(9);
            self.out.extend([0x4b, 0x0d, 0]);
            self.inc(cursor);
            self.out.extend([2, 0x40]);
            self.end(src, cursor);
            self.out.extend([0x0d, 0]);
            self.digit(src, cursor);
            self.constant(9);
            self.out.extend([0x4b, 0x0d, 0]);
            self.get(part);
            self.constant(10);
            self.out.push(0x6c);
            self.digit(src, cursor);
            self.out.push(0x6a);
            self.set(part);
            self.inc(cursor);
            self.out.push(11);
            self.get(part);
            self.constant(limit);
            self.out.extend([0x4f, 0x0d, 0]);
            self.get(part);
            self.constant(factor);
            self.out.push(0x6c);
            self.get(total);
            self.out.push(0x6a);
            self.set(total);
            if factor != 1000 {
                self.end(src, cursor);
                self.out.extend([0x0d, 0]);
                self.unit(src, cursor, 0);
                self.constant(58);
                self.out.extend([0x47, 0x0d, 0]);
                self.inc(cursor);
            }
        }
        self.out.extend([2, 0x40]);
        self.end(src, cursor);
        self.out.extend([0x0d, 0]);
        self.unit(src, cursor, 0);
        self.constant(46);
        self.out.extend([0x47, 0x0d, 1]);
        self.inc(cursor);
        // Keep a seventh digit to round seconds to microseconds.
        for factor in [1_000_000, 100_000, 10_000, 1000, 100, 10, 1] {
            self.end(src, cursor);
            self.out.extend([0x0d, u8::from(factor == 1_000_000)]);
            self.digit(src, cursor);
            self.out.extend([0x22, part]);
            self.constant(9);
            self.out.extend([0x4b, 0x0d, 1]);
            self.get(part);
            self.constant(factor);
            self.out.push(0x6c);
            self.out.push(0xad);
            self.get(fraction);
            self.out.push(0x7c);
            self.set(fraction);
            self.inc(cursor);
        }
        self.out.extend([3, 0x40]);
        self.end(src, cursor);
        self.out.extend([0x0d, 1]);
        self.digit(src, cursor);
        self.constant(9);
        self.out.extend([0x4b, 0x0d, 2]);
        self.inc(cursor);
        self.out.extend([0x0c, 0, 11, 11]);
        self.get(cursor);
        self.len(src);
        self.out.extend([0x47, 0x0d, 0]);
        self.get(total);
        self.out.push(0xad);
        self.long(1000);
        self.out.push(0x7e);
        self.get(fraction);
        self.long(5);
        self.out.push(0x7c);
        self.long(10);
        self.out.extend([0x80, 0x7c]);
        self.set(result);
        self.out.push(11);
        self.get(result);
        self.out.push(0xba);
        self.real(1000.);
        self.out.push(0xa3);
    }

    fn value(&mut self, input: &mut Packet, [index, diff, extra]: [u8; 3]) -> Option<()> {
        if input.0.first() == Some(&9) {
            input.byte()?;
            self.read_clock(place(input)?, [index, diff, extra]);
            return Some(());
        }
        let op = input.byte()?;
        if matches!(op, 8 | 10 | 11) {
            let src = place(input)?;
            self.read_number(src, [index, diff, extra], op != 8);
            if op == 11 {
                self.true_name(src, [index, diff, extra]);
            }
            return Some(());
        }
        if op == 0 {
            let (n, rest) = input.0.split_at_checked(4)?;
            self.constant(u32::from_le_bytes(n.try_into().ok()?) as usize);
            input.0 = rest;
            return Some(());
        }
        let left = piece(input)?;
        let right = piece(input)?;
        if op == 1 {
            if let (Piece::Slice(src, ..), Piece::Slice(needle, ..)) = (left, right) {
                self.find_slot(src, needle, [index, diff, extra]);
                return Some(());
            }
            let Piece::Data(b) = right else { return None };
            match left {
                Piece::Slice(src, ..) => self.find(src, b, index, diff),
                Piece::Data(a) => {
                    let pos = if b.is_empty() {
                        1
                    } else {
                        a.windows(b.len())
                            .step_by(2)
                            .position(|s| s == b)
                            .map_or(0, |n| n + 1)
                    };
                    self.constant(pos);
                }
            }
            return Some(());
        }
        let cmp = *([0x46, 0x47, 0x48, 0x4a, 0x4c, 0x4e].get(op.checked_sub(2)? as usize)?);
        self.constant(0);
        self.set(diff);
        self.constant(0);
        self.set(index);
        self.out.extend([2, 0x40]);
        let literal = match (left, right) {
            (Piece::Data(a), Piece::Data(b)) => Some((a.len().min(b.len())) / 2),
            (Piece::Data(a), _) | (_, Piece::Data(a)) => Some(a.len() / 2),
            _ => None,
        };
        if literal.is_none() {
            self.out.extend([3, 0x40]);
        }
        for i in 0..literal.unwrap_or(1) {
            for piece in [left, right] {
                if let Piece::Slice(src, ..) = piece {
                    self.get(index);
                    self.len(src);
                    self.out.extend([0x4f, 0x0d, u8::from(literal.is_none())]);
                }
            }
            for piece in [left, right] {
                match piece {
                    Piece::Slice(src, ..) => self.unit(src, index, 0),
                    Piece::Data(data) => {
                        self.constant(u16::from_le_bytes(data.as_chunks::<2>().0[i]) as usize)
                    }
                }
            }
            self.out
                .extend([0x6b, 0x22, diff, 0x0d, u8::from(literal.is_none())]);
            self.inc(index);
        }
        if literal.is_none() {
            self.out.extend([0x0c, 0, 11]);
        }
        self.out.push(11);
        self.get(diff);
        self.out.extend([0x45, 4, 0x40]);
        for piece in [left, right] {
            match piece {
                Piece::Data(data) => self.constant(data.len() / 2),
                Piece::Slice(src, ..) => self.len(src),
            }
        }
        self.out.push(0x6b);
        self.set(diff);
        self.out.push(11);
        self.get(diff);
        self.constant(0);
        self.out.push(cmp);
        Some(())
    }
}

// The host returns a zero-padded ASCII representation. The body owns
// truncation and all writes, using the same arena layout as other text.
pub(super) fn format_number(
    module: &mut super::Module<'static>,
    part: &mut Part,
    input: &mut Packet,
    time: bool,
) -> Option<()> {
    let mut target = Packet(input.bytes()?);
    let dst = place(&mut target)?;
    if !target.0.is_empty() {
        return None;
    }
    let name = if time { b"formatTime" } else { b"formatReal" };
    let index = module
        .imports
        .iter()
        .position(|entry| entry.0 == name)
        .unwrap_or_else(|| {
            let ty = module.types.len();
            module.types.push(if time {
                &[0x60, 2, F64, I32, 4, I64, I64, I64, I64]
            } else {
                &[0x60, 1, F64, 4, I64, I64, I64, I64]
            });
            module.imports.push((name, ty));
            module.imports.len() - 1
        });
    let words: [u8; 4] = std::array::from_fn(|i| part.scratch(I64, i) as u8);
    let source = time.then(|| part.scratch(F64, 0) as u8);
    let used = part.scratch(I32, 0) as u8;
    let unit = part.scratch(I32, 1) as u8;
    let mut c = Code {
        out: &mut part.code,
        wide: [0; 2],
        floats: [0; 2],
    };
    if let Some(local) = source {
        c.set(local);
    }
    c.constant(0);
    c.set(used);
    if source.is_none() {
        c.out.push(0x10);
        uint(c.out, index);
        for n in words.iter().rev() {
            c.set(*n);
        }
    }
    c.out.extend([2, 0x40]);
    // Extreme durations can have five components in exponent form.
    // Request the next 32 bytes only when the preceding chunk was full.
    for i in 0..if time { 16 } else { 4 } {
        let word = words[i % 4];
        if i * 8 >= dst.cap {
            break;
        }
        if i % 4 == 0
            && let Some(local) = source
        {
            c.get(local);
            c.constant(i / 4);
            c.out.push(0x10);
            uint(c.out, index);
            for n in words.iter().rev() {
                c.set(*n);
            }
        }
        c.out.extend([3, 0x40]);
        c.get(word);
        c.out.push(0xa7);
        c.constant(255);
        c.out.push(0x71);
        c.set(unit);
        c.get(unit);
        c.out.extend([0x45, 0x0d, 1]);
        c.address(dst, used);
        c.get(unit);
        c.out.extend([0x3b, 1, 2]);
        c.inc(used);
        c.get(word);
        c.long(8);
        c.out.push(0x88);
        c.set(word);
        c.get(used);
        c.constant(((i + 1) * 8).min(dst.cap));
        c.out.extend([0x49, 0x0d, 0, 11]);
    }
    c.out.push(11);
    c.base(dst);
    c.get(used);
    c.out.extend([0x3b, 1, 0]);
    Some(())
}

pub(super) fn parse_time(
    module: &mut super::Module<'static>,
    part: &mut Part,
    input: &mut Packet,
) -> Option<()> {
    let mut source = Packet(input.bytes()?);
    let kind = source.byte()?;
    let src = place(&mut source)?;
    if !source.0.is_empty() || kind > 7 {
        return None;
    }
    let name = b"parseTime";
    let index = module
        .imports
        .iter()
        .position(|entry| entry.0 == name)
        .unwrap_or_else(|| {
            let ty = module.types.len();
            module.types.push(&[0x60, 3, I32, I32, I32, 1, I64]);
            module.imports.push((name, ty));
            module.imports.len() - 1
        });
    let mut c = Code {
        out: &mut part.code,
        wide: [0; 2],
        floats: [0; 2],
    };
    c.constant(kind as usize);
    c.base(src);
    c.constant(src.cap);
    c.out.push(0x10);
    uint(c.out, index);
    if kind < 4 {
        c.out.push(0xbf);
    }
    Some(())
}

pub(super) fn emit(tag: u8, part: &mut Part, input: &mut Packet) -> Option<()> {
    let mut packet = Packet(input.bytes()?);
    if matches!(packet.0.first(), Some(20 | 21)) {
        return byte_emit::emit(tag, part, &mut packet);
    }
    let locals = [
        part.scratch(I32, 0) as u8,
        part.scratch(I32, 1) as u8,
        part.scratch(I32, 2) as u8,
    ];
    let extra = if matches!(packet.0.first(), Some(12..=15 | 23)) {
        [
            part.scratch(I32, 3) as u8,
            part.scratch(I32, 4) as u8,
            part.scratch(I32, 5) as u8,
        ]
    } else {
        [0; 3]
    };
    let mut code = Code {
        wide: [part.scratch(I64, 0) as u8, part.scratch(I64, 1) as u8],
        floats: [part.scratch(F64, 0) as u8, part.scratch(F64, 1) as u8],
        out: &mut part.code,
    };
    if tag == TEXT_STORE {
        match packet.0.first() {
            Some(23) => {
                packet.byte()?;
                code.live_slice(&mut packet, locals, extra)?;
            }
            Some(12) => {
                packet.byte()?;
                code.unicode_store(&mut packet, locals, extra)?;
            }
            Some(13) => {
                packet.byte()?;
                code.character_store(&mut packet, locals)?;
            }
            _ => code.store(&mut packet, locals)?,
        }
    } else if matches!(packet.0.first(), Some(12..=15)) {
        code.unicode_value(packet.byte()?, &mut packet, locals, extra[0])?;
    } else {
        code.value(&mut packet, locals)?;
    }
    packet.0.is_empty().then_some(())
}
