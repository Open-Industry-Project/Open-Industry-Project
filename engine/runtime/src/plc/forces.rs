//! Emit the three functions called by an instrumented controller. Browser and
//! desktop take the same rows of address, format and two words of value bits.
//! A bit force modifies one byte, preserving every other bit of the word.

fn leb(out: &mut Vec<u8>, mut value: i64) {
    loop {
        let byte = value as u8 & 0x7f;
        value >>= 7;
        if (value == 0 && byte & 64 == 0) || (value == -1 && byte & 64 != 0) {
            out.push(byte);
            break;
        }
        out.push(byte | 128);
    }
}

fn sized(out: &mut Vec<u8>, bytes: &[u8]) {
    let mut n = bytes.len();
    while n >= 128 {
        out.push(n as u8 | 128);
        n >>= 7;
    }
    out.push(n as u8);
    out.extend(bytes);
}

pub fn emit(rows: &[[u32; 4]], out: &mut Vec<u8>) {
    let mut apply = vec![0];
    let mut input = vec![0];
    let mut wide = vec![0];
    for &[at, kind, lo, hi] in rows {
        let value = ((hi as i64) << 32) | lo as i64;
        if kind == 16 || kind == 17 {
            // A block input is read at the call. Storing it in the arena
            // would overwrite the edge remembered from the previous scan.
            let code = if kind == 16 { &mut input } else { &mut wide };
            code.extend([0x20, 0, 0x41]);
            leb(code, at as i32 as i64);
            code.extend([0x46, 0x04, 0x40]);
            if kind == 16 {
                code.push(0x44);
                code.extend(value.to_le_bytes());
            } else {
                code.push(0x42);
                leb(code, value);
            }
            code.extend([0x0f, 0x0b]);
            continue;
        }
        apply.push(0x41);
        if let 64..=127 = kind {
            let byte = at.checked_add((kind - 64) / 8).unwrap();
            let bit = 1_i64 << (kind & 7);
            leb(&mut apply, byte as i32 as i64);
            apply.push(0x41);
            leb(&mut apply, byte as i32 as i64);
            apply.extend([0x2d, 0, 0, 0x41]);
            leb(&mut apply, if value == 0 { !bit } else { bit });
            apply.extend([if value == 0 { 0x71 } else { 0x72 }, 0x3a, 0, 0]);
        } else {
            leb(&mut apply, at as i32 as i64);
            // Values already have their destination precision. Store the
            // bits directly for both integer and floating point variables.
            if kind == 8 {
                apply.push(0x42);
                leb(&mut apply, value);
                apply.extend([0x37, 3, 0]);
            } else {
                apply.push(0x41);
                leb(&mut apply, lo as i32 as i64);
                let (op, alignment) = match kind {
                    1 => (0x3a, 0),
                    2 => (0x3b, 1),
                    4 => (0x36, 2),
                    _ => unreachable!(),
                };
                apply.extend([op, alignment, 0]);
            }
        }
    }
    apply.push(0x0b);
    input.extend([0x20, 1, 0x0b]);
    wide.extend([0x20, 1, 0x0b]);

    out.clear();
    out.extend(b"\0asm\x01\0\0\0");
    let mut section = |id, body: &[u8]| {
        out.push(id);
        sized(out, body);
    };
    // () -> (), (address, f64) -> f64, (address, i64) -> i64
    section(
        1,
        &[
            3, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7c, 1, 0x7c, 0x60, 2, 0x7f, 0x7e, 1, 0x7e,
        ],
    );
    section(2, b"\x01\x01e\x03mem\x02\0\x01");
    section(3, &[3, 0, 1, 2]);
    section(7, b"\x03\x05apply\0\0\x05input\0\x01\x07input64\0\x02");
    let mut bodies = vec![3];
    for body in [&apply, &input, &wide] {
        sized(&mut bodies, body);
    }
    section(10, &bodies);
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use std::cell::RefCell;

    thread_local! {
        static ROWS: RefCell<Vec<[u32; 4]>> = const { RefCell::new(Vec::new()) };
        static MODULE: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn force_rows(count: usize) -> *mut [u32; 4] {
        ROWS.with_borrow_mut(|rows| {
            rows.resize(count, [0; 4]);
            rows.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn force_emit() -> *const u8 {
        MODULE.with_borrow_mut(|module| {
            ROWS.with_borrow(|rows| super::emit(rows, module));
            module.as_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn force_length() -> usize {
        MODULE.with_borrow(Vec::len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bit_63_writes_only_the_high_byte() {
        let mut code = vec![];
        emit(&[[30, 127, 1, 0]], &mut code);
        assert!(
            code.windows(7)
                .any(|w| w == [0x41, 37, 0x41, 37, 0x2d, 0, 0])
        );
    }
}
