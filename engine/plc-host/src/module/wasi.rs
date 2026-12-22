//! The answers of src/plc/moduleWasi.ts, for the native host. Nothing here
//! reaches a file, the network or the real clock.
use super::Stop;

const SUCCESS: i32 = 0;
const EBADF: i32 = 8;
pub(super) const ENOSYS: i32 = 52;
const EPOCH_NS: u64 = 946_684_800_000_000_000;
/// Go's runtime refuses a monotonic clock that reads zero.
const MONOTONIC_NS: u64 = 1_000_000_000;
const KEPT: usize = 4096;
const SEED: i32 = 0x6f6970;
const OUTSIDE: &str = "Offset is outside the bounds of the DataView";

pub(super) struct Wasi {
    pub(super) seed: i32,
    written: String,
    units: usize,
}

type Answer = Result<i32, &'static str>;

fn slot(memory: &mut [u8], at: i64, len: usize) -> Result<&mut [u8], &'static str> {
    usize::try_from(at)
        .ok()
        .and_then(|at| memory.get_mut(at..at.checked_add(len)?))
        .ok_or(OUTSIDE)
}

fn put32(memory: &mut [u8], at: i64, v: u32) -> Result<(), &'static str> {
    slot(memory, at, 4)?.copy_from_slice(&v.to_le_bytes());
    Ok(())
}

fn put64(memory: &mut [u8], at: i64, v: u64) -> Result<(), &'static str> {
    slot(memory, at, 8)?.copy_from_slice(&v.to_le_bytes());
    Ok(())
}

fn get32(memory: &mut [u8], at: i64) -> Result<u32, &'static str> {
    Ok(u32::from_le_bytes(slot(memory, at, 4)?.try_into().unwrap()))
}

impl Wasi {
    pub fn new() -> Self {
        Self {
            seed: SEED,
            written: String::new(),
            units: 0,
        }
    }

    pub fn mark(&mut self) {
        self.written.clear();
        self.units = 0;
    }

    /// The first line written since the mark, for the text of a fault.
    pub fn said(&self) -> String {
        let line = self
            .written
            .split('\n')
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or_default();
        let units: Vec<u16> = line.encode_utf16().take(200).collect();
        String::from_utf16_lossy(&units)
    }

    pub fn clock_time_get(&self, memory: &mut [u8], now: u64, id: i32, out: i32) -> Answer {
        let start = if id == 0 { EPOCH_NS } else { MONOTONIC_NS };
        put64(memory, out.into(), start.wrapping_add(now))?;
        Ok(SUCCESS)
    }

    pub fn clock_res_get(memory: &mut [u8], out: i32) -> Answer {
        put64(memory, out.into(), 1)?;
        Ok(SUCCESS)
    }

    /// mulberry32, from the same seed on every start.
    pub fn random_get(&mut self, memory: &mut [u8], buf: i32, len: i32) -> Answer {
        for k in 0..i64::from(len) {
            self.seed = self.seed.wrapping_add(0x6d2b79f5);
            let seed = self.seed;
            let shift = |x: i32, n: u32| ((x as u32) >> n) as i32;
            let mut t = (seed ^ shift(seed, 15)).wrapping_mul(1 | seed);
            t = t.wrapping_add((t ^ shift(t, 7)).wrapping_mul(61 | t)) ^ t;
            slot(memory, i64::from(buf) + k, 1)?[0] = (((t ^ shift(t, 14)) as u32) >> 24) as u8;
        }
        Ok(SUCCESS)
    }

    pub fn fd_write(&mut self, memory: &mut [u8], fd: i32, iovs: i32, n: i32, out: i32) -> Answer {
        if fd != 1 && fd != 2 {
            return Ok(EBADF);
        }
        let mut total = 0u32;
        for k in 0..i64::from(n) {
            let at = get32(memory, i64::from(iovs) + 8 * k)?;
            let len = get32(memory, i64::from(iovs) + 8 * k + 4)?;
            if self.units < KEPT {
                let text = slot(memory, at.into(), (len as usize).min(KEPT))?;
                let text = String::from_utf8_lossy(text);
                // A decoder drops a byte order mark that starts a text.
                let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
                self.units += text.encode_utf16().count();
                self.written.push_str(text);
            }
            total = total.wrapping_add(len);
        }
        put32(memory, out.into(), total)?;
        Ok(SUCCESS)
    }

    pub fn poll_oneoff(memory: &mut [u8], subs: i32, events: i32, n: i32, out: i32) -> Answer {
        for k in 0..i64::from(n) {
            let from = i64::from(subs) + 48 * k;
            let to = i64::from(events) + 32 * k;
            let tag = slot(memory, from + 8, 1)?[0];
            let user = u64::from_le_bytes(slot(memory, from, 8)?.try_into().unwrap());
            put64(memory, to, user)?;
            let error = if tag == 0 { SUCCESS } else { EBADF };
            slot(memory, to + 8, 2)?.copy_from_slice(&(error as u16).to_le_bytes());
            slot(memory, to + 10, 1)?[0] = tag;
        }
        put32(memory, out.into(), n as u32)?;
        Ok(SUCCESS)
    }

    pub fn sizes(memory: &mut [u8], count: i32, size: i32) -> Answer {
        put32(memory, count.into(), 0)?;
        put32(memory, size.into(), 0)?;
        Ok(SUCCESS)
    }

    pub fn no_folder() -> i32 {
        EBADF
    }

    pub fn exit(code: i32) -> Stop {
        Stop::Fault(format!("the program ended with exit code {code}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_numbers_match_the_script_host() {
        // Read from src/plc/moduleWasi.ts after a reset.
        let expected = [244, 211, 252, 32, 48, 171, 241, 48];
        let mut memory = [0; 16];
        let mut wasi = Wasi::new();
        assert_eq!(wasi.random_get(&mut memory, 4, 8), Ok(0));
        assert_eq!(memory[4..12], expected);
        assert_eq!(wasi.random_get(&mut memory, 12, 8), Err(OUTSIDE));
    }

    #[test]
    fn a_fault_keeps_the_first_line_written() {
        let mut memory = vec![0; 128];
        memory[64..79].copy_from_slice(b"\n  bad news \nxx");
        put32(&mut memory, 8, 64).unwrap();
        put32(&mut memory, 12, 15).unwrap();
        let mut wasi = Wasi::new();
        assert_eq!(wasi.fd_write(&mut memory, 1, 8, 1, 0), Ok(0));
        assert_eq!(memory[0], 15);
        assert_eq!(wasi.said(), "bad news");
        assert_eq!(wasi.fd_write(&mut memory, 3, 8, 1, 0), Ok(8));
        wasi.mark();
        assert_eq!(wasi.said(), "");
    }
}
