//! Text conversion imports for compiled PLC bodies. The scan module
//! performs destination bounds checks and writes its own string header.
use std::cell::RefCell;

#[cfg(target_arch = "wasm32")]
mod wasm;

pub use oip_plc_compiler::compose_time;

// Return one 32-byte chunk, in the order expected by the four Wasm i64 results.
#[derive(Default)]
struct Chunk {
    words: [i64; 4],
    skip: usize,
    used: usize,
}

impl Chunk {
    fn new(chunk: u32) -> Self {
        Self {
            skip: chunk.min(4) as usize * 32,
            ..Self::default()
        }
    }

    fn append(&mut self, text: &str) {
        let skip = self.skip.min(text.len());
        self.skip -= skip;
        for &byte in text.as_bytes()[skip..].iter().take(32 - self.used) {
            self.words[self.used / 8] |= i64::from(byte) << ((self.used % 8) * 8);
            self.used += 1;
        }
    }
}

// At most 17 significant digits, a sign, point and exponent or six
// leading zeros. Pack ASCII so the host has no arena access.
pub fn format_real(value: f64) -> [i64; 4] {
    let mut buf = ryu_js::Buffer::new();
    let text = if value.is_nan() {
        "nan"
    } else if value == f64::INFINITY {
        "inf"
    } else if value == f64::NEG_INFINITY {
        "-inf"
    } else if value == 0. {
        "0"
    } else {
        buf.format_finite(value)
    };
    let mut out = Chunk::default();
    out.append(text);
    out.words
}

// Number(rest.toFixed(6)) rounds the exact binary value. Multiplying
// by 1e6 in f64 first can move it across a half-way boundary.
fn fractional_ms(ms: f64) -> f64 {
    if ms < 0.0000005 {
        return 0.;
    }
    if ms >= (1u64 << 52) as f64 {
        return ms;
    }
    let bits = ms.to_bits();
    let n = u128::from((bits & ((1 << 52) - 1)) | (1 << 52)) * 1_000_000;
    let shift = 1075 - (bits >> 52);
    let rounded = (n + (1u128 << (shift - 1))) >> shift;
    // For a millisecond remainder below 1000 the numerator is exact.
    if rounded <= 1 << 53 {
        return rounded as f64 / 1_000_000.;
    }
    // At extreme durations subtracting whole days can lose precision.
    use std::io::Write;
    let mut buf = [0u8; 32];
    let mut dst = &mut buf[..];
    write!(
        &mut dst,
        "{}.{:06}",
        rounded / 1_000_000,
        rounded % 1_000_000
    )
    .unwrap();
    let len = 32 - dst.len();
    std::str::from_utf8(&buf[..len]).unwrap().parse().unwrap()
}

pub fn format_time(value: f64, chunk: u32) -> [i64; 4] {
    let mut out = Chunk::new(chunk);
    if !value.is_finite() {
        out.append("T#0ms");
        return out.words;
    }
    let mut buf = ryu_js::Buffer::new();
    out.append(if value < 0. { "T#-" } else { "T#" });
    let mut rest = value.abs();
    for (size, suffix) in [
        (86_400_000., "d"),
        (3_600_000., "h"),
        (60_000., "m"),
        (1000., "s"),
    ] {
        let n = (rest / size).floor();
        if n > 0. {
            out.append(buf.format_finite(n));
            out.append(suffix);
            rest -= n * size;
        }
    }
    if rest > 0. || value.abs() < 1000. {
        out.append(buf.format_finite(fractional_ms(rest)));
        out.append("ms");
    }
    out.words
}

pub fn parse_time(bytes: &[u8], kind: u32, address: u32, capacity: u32) -> Option<i64> {
    let header = bytes.get(address as usize..)?;
    let len = u16::from_le_bytes(header.get(..2)?.try_into().ok()?);
    if u32::from(len) > capacity || capacity > 65535 {
        return None;
    }
    let data = header.get(2..2 + usize::from(len) * 2)?;
    let words = data
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes);
    let kind = kind.try_into().ok()?;
    thread_local! {
        static TEXT: RefCell<String> = const { RefCell::new(String::new()) };
    }
    TEXT.with_borrow_mut(|text| {
        text.clear();
        text.extend(char::decode_utf16(words).map(|c| {
            c.unwrap_or(char::REPLACEMENT_CHARACTER)
                .to_ascii_uppercase()
        }));
        Some(oip_plc_compiler::parse_time_text(kind, text))
    })
}

#[cfg(test)]
mod tests;
