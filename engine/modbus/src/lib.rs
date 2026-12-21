//! Modbus TCP client and server. Hosts own sockets, timeouts and incomplete
//! frames. Decoding and process-image operations need no allocation.
#![cfg_attr(all(target_arch = "wasm32", not(feature = "embedded")), no_std)]

mod client;
#[cfg(test)]
mod tests;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;
mod wire;

pub use client::{MAX_READ_REGISTERS, MAX_WRITE_REGISTERS, ReplyError, Request, exception_name};
pub use wire::{Header, decode_frame, encode_frame};

pub const SPACE: usize = 1 << 16;
pub const MAX_PDU: usize = 253;
pub const MBAP: usize = 7;
pub const MAX_FRAME: usize = MBAP + MAX_PDU;

pub const ILLEGAL_FUNCTION: u8 = 1;
pub const ILLEGAL_DATA_ADDRESS: u8 = 2;
pub const ILLEGAL_DATA_VALUE: u8 = 3;

/// Four full address spaces. Bits use one byte each in the image and pack
/// least significant first on the wire. The Wasm host borrows these arrays.
#[repr(C)]
pub struct Image {
    pub coils: [u8; SPACE],
    pub discrete_inputs: [u8; SPACE],
    pub holding_registers: [u16; SPACE],
    pub input_registers: [u16; SPACE],
    revision: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Frame {
    pub consumed: usize,
    /// Zero for a frame bearing a different protocol id.
    pub written: usize,
}

impl Default for Image {
    fn default() -> Self {
        Self::new()
    }
}

impl Image {
    pub const fn new() -> Self {
        Self {
            coils: [0; SPACE],
            discrete_inputs: [0; SPACE],
            holding_registers: [0; SPACE],
            input_registers: [0; SPACE],
            revision: 0,
        }
    }

    /// The master may repeat every output on each scan. Rebuild the
    /// scene's output table only when a request changes the image.
    pub fn revision(&self) -> u32 {
        self.revision
    }

    /// Answer a single PDU, including a protocol exception on a bad request.
    /// Returns the number of bytes written.
    pub fn pdu(&mut self, request: &[u8], reply: &mut [u8; MAX_PDU]) -> usize {
        let fc = request.first().copied().unwrap_or(0);
        match self.execute(fc, request, reply) {
            Ok(len) => len,
            Err(code) => {
                reply[..2].copy_from_slice(&[fc | 0x80, code]);
                2
            }
        }
    }

    /// Decode the first TCP frame. Keep the caller's bytes on Ok(None) and
    /// close the connection on Err(invalid_length). Successful frames consume
    /// exactly their own bytes even if a later header is malformed.
    pub fn frame(
        &mut self,
        bytes: &[u8],
        reply: &mut [u8; MAX_FRAME],
    ) -> Result<Option<Frame>, u16> {
        let Some(header) = decode_frame(bytes)? else {
            return Ok(None);
        };
        let consumed = header.frame_len();
        let written = if header.modbus {
            let n = self.pdu(&bytes[MBAP..consumed], reply.last_chunk_mut().unwrap());
            wire::put_header(reply, header.transaction, header.unit, n)
        } else {
            0
        };
        Ok(Some(Frame { consumed, written }))
    }

    fn execute(&mut self, fc: u8, request: &[u8], reply: &mut [u8; MAX_PDU]) -> Result<usize, u8> {
        if !matches!(fc, 1..=6 | 15 | 16) {
            return Err(ILLEGAL_FUNCTION);
        }
        if request.len() < 5 {
            return Err(ILLEGAL_DATA_VALUE);
        }
        let start = word(&request[1..]) as usize;
        let value = word(&request[3..]);
        let count = if matches!(fc, 5 | 6) {
            1
        } else {
            value as usize
        };
        // Check the complete payload and destination before any write.
        let valid = match fc {
            1 | 2 => request.len() == 5 && count <= 2000,
            3 | 4 => request.len() == 5 && count <= MAX_READ_REGISTERS,
            5 => request.len() == 5 && matches!(value, 0 | 0xff00),
            6 => request.len() == 5,
            15 => count <= 1968 && payload_matches(request, count.div_ceil(8)),
            16 => count <= MAX_WRITE_REGISTERS && payload_matches(request, count * 2),
            _ => unreachable!(),
        };
        if !valid || count == 0 {
            return Err(ILLEGAL_DATA_VALUE);
        }
        let end = start + count;
        if end > SPACE {
            return Err(ILLEGAL_DATA_ADDRESS);
        }
        let changed = match fc {
            1 | 2 => {
                let src = if fc == 1 {
                    &self.coils
                } else {
                    &self.discrete_inputs
                };
                let len = count.div_ceil(8);
                reply[0] = fc;
                reply[1] = len as u8;
                for (at, chunk) in src[start..end].chunks(8).enumerate() {
                    let mut packed = 0;
                    for (bit, &v) in chunk.iter().enumerate() {
                        packed |= u8::from(v != 0) << bit;
                    }
                    reply[2 + at] = packed;
                }
                return Ok(2 + len);
            }
            3 | 4 => {
                let src = if fc == 3 {
                    &self.holding_registers
                } else {
                    &self.input_registers
                };
                reply[0] = fc;
                reply[1] = (count * 2) as u8;
                let (words, _) = reply[2..].as_chunks_mut::<2>();
                for (to, v) in words.iter_mut().zip(&src[start..end]) {
                    *to = v.to_be_bytes();
                }
                return Ok(2 + count * 2);
            }
            5 => set(&mut self.coils[start], u8::from(value != 0)),
            6 => set(&mut self.holding_registers[start], value),
            15 => {
                let mut changed = false;
                for (i, v) in self.coils[start..end].iter_mut().enumerate() {
                    changed |= set(v, (request[6 + i / 8] >> (i % 8)) & 1);
                }
                changed
            }
            16 => {
                let (words, _) = request[6..].as_chunks::<2>();
                let mut changed = false;
                for (v, &from) in self.holding_registers[start..end].iter_mut().zip(words) {
                    changed |= set(v, u16::from_be_bytes(from));
                }
                changed
            }
            _ => unreachable!(),
        };
        self.revision = self.revision.wrapping_add(u32::from(changed));
        reply[..5].copy_from_slice(&request[..5]);
        Ok(5)
    }
}

fn set<T: Eq>(slot: &mut T, value: T) -> bool {
    let changed = *slot != value;
    *slot = value;
    changed
}

fn word(bytes: &[u8]) -> u16 {
    u16::from_be_bytes([bytes[0], bytes[1]])
}

fn payload_matches(request: &[u8], n: usize) -> bool {
    request.len() == 6 + n && request[5] as usize == n
}
