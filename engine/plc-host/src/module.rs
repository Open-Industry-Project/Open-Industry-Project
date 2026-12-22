//! Controller modules compiled outside the app (docs/controller-module.md).
//! The world converts the variables. This crate checks the binary, answers its
//! imports, runs its scans within their time limits and copies its state.
mod binary;
#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(not(target_arch = "wasm32"))]
mod wasi;
#[cfg(target_arch = "wasm32")]
mod web;

pub use binary::{Binary, MAX_FILE_BYTES};
#[cfg(not(target_arch = "wasm32"))]
pub use native::{Compiled, Instance, State};
#[cfg(target_arch = "wasm32")]
pub use web::{Compiled, Instance, State};

/// Why a module cannot run, or no longer does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    /// The module breaks the interface or its limits.
    Refused(String),
    /// This engine lacks an instruction that the script worker's engine may have.
    Unsupported(String),
    /// The module's own fault, a trap or a call that did not return.
    Fault(String),
    /// The host itself failed.
    Host(String),
}

/// Module memory copied out after a scan, packed in address order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub from: u32,
    pub to: u32,
    /// Where its first byte is in the packed copy.
    pub window: u32,
}

/// What to do before a scan, in order. The module's own code runs for a force,
/// and may change memory a later write puts back.
#[derive(Debug, Default, Clone)]
pub struct Calls {
    words: Vec<u32>,
}

const WRITE: u32 = 0;
const BIT: u32 = 1;
const FORCE: u32 = 2;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) enum Call<'a> {
    Write { at: u32, bytes: &'a [u8] },
    Bit { at: u32, mask: u8, on: bool },
    Force([i32; 4]),
}

impl Calls {
    pub fn clear(&mut self) {
        self.words.clear();
    }

    /// Its size, in words.
    pub fn len(&self) -> usize {
        self.words.len()
    }

    pub fn is_empty(&self) -> bool {
        self.words.is_empty()
    }

    pub fn write(&mut self, at: u32, bytes: &[u8]) {
        self.words.extend([WRITE, at, bytes.len() as u32]);
        for chunk in bytes.chunks(4) {
            let mut word = [0; 4];
            word[..chunk.len()].copy_from_slice(chunk);
            self.words.push(u32::from_le_bytes(word));
        }
    }

    pub fn bit(&mut self, at: u32, mask: u8, on: bool) {
        self.words.extend([BIT, at, u32::from(mask), u32::from(on)]);
    }

    pub fn force(&mut self, variable: u32, element: u32, bit: i32, on: bool) {
        self.words
            .extend([FORCE, variable, element, bit as u32, u32::from(on)]);
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn words(&self) -> &[u32] {
        &self.words
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn iter(&self) -> impl Iterator<Item = Call<'_>> {
        let mut rest = self.words.as_slice();
        std::iter::from_fn(move || {
            let (&kind, tail) = rest.split_first()?;
            Some(match kind {
                WRITE => {
                    let (at, len) = (tail[0], tail[1] as usize);
                    let (data, next) = tail[2..].split_at(len.div_ceil(4));
                    rest = next;
                    Call::Write {
                        at,
                        bytes: &bytes_of(data)[..len],
                    }
                }
                BIT => {
                    rest = &tail[3..];
                    Call::Bit {
                        at: tail[0],
                        mask: tail[1] as u8,
                        on: tail[2] != 0,
                    }
                }
                _ => {
                    rest = &tail[4..];
                    Call::Force([
                        tail[0] as i32,
                        tail[1] as i32,
                        tail[2] as i32,
                        tail[3] as i32,
                    ])
                }
            })
        })
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn bytes_of(words: &[u32]) -> &[u8] {
    // The words were stored little-endian. Every supported target is.
    unsafe { std::slice::from_raw_parts(words.as_ptr().cast(), words.len() * 4) }
}

pub const SCAN_LIMIT_MS: u32 = 2_000;
pub const START_LIMIT_MS: u32 = 8_000;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn scan_timeout() -> Stop {
    Stop::Fault("the controller did not answer within 2 s, so its program was stopped".into())
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn start_timeout() -> Stop {
    Stop::Fault("the program did not start within 8 s, so it was stopped".into())
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn wrong_version(version: i32) -> Stop {
    Stop::Refused(format!(
        "the module is for interface version {version}; this app runs version 1"
    ))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn not_exported(name: &str) -> Stop {
    Stop::Refused(format!("the module does not export {name}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calls_keep_their_order_and_exact_bytes() {
        let mut calls = Calls::default();
        calls.write(9, &[1, 2, 3, 4, 5]);
        calls.force(3, 7, -1, false);
        calls.bit(12, 4, true);
        calls.write(1, &[]);
        let mut seen = Vec::new();
        for call in calls.iter() {
            seen.push(match call {
                Call::Write { at, bytes } => format!("w{at}:{bytes:?}"),
                Call::Bit { at, mask, on } => format!("b{at}:{mask}:{on}"),
                Call::Force(args) => format!("f{args:?}"),
            });
        }
        assert_eq!(
            seen,
            [
                "w9:[1, 2, 3, 4, 5]",
                "f[3, 7, -1, 0]",
                "b12:4:true",
                "w1:[]"
            ]
        );
    }
}
