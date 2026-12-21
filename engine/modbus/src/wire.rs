use super::{MAX_FRAME, MAX_PDU, MBAP, word};

/// The protocol id distinguishes Modbus from an unrelated message. A
/// streaming receiver can skip a foreign frame using the same checked size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    pub transaction: u16,
    pub unit: u8,
    pub modbus: bool,
    pub pdu_len: usize,
}

impl Header {
    /// Validate a complete MBAP header before reading the indicated payload.
    pub fn decode(bytes: &[u8; MBAP]) -> Result<Self, u16> {
        let length = word(&bytes[4..]);
        if !(2..=MAX_PDU as u16 + 1).contains(&length) {
            return Err(length);
        }
        Ok(Self {
            transaction: word(bytes),
            unit: bytes[6],
            modbus: word(&bytes[2..]) == 0,
            pdu_len: length as usize - 1,
        })
    }

    pub fn frame_len(self) -> usize {
        MBAP + self.pdu_len
    }
}

/// Return a header only when the full body is present in this window.
pub fn decode_frame(bytes: &[u8]) -> Result<Option<Header>, u16> {
    let Some(prefix) = bytes.first_chunk() else {
        return Ok(None);
    };
    let header = Header::decode(prefix)?;
    Ok((bytes.len() >= header.frame_len()).then_some(header))
}

pub(crate) fn put_header(frame: &mut [u8; MAX_FRAME], tid: u16, unit: u8, len: usize) -> usize {
    frame[..2].copy_from_slice(&tid.to_be_bytes());
    frame[2..4].fill(0);
    frame[4..6].copy_from_slice(&((len + 1) as u16).to_be_bytes());
    frame[6] = unit;
    MBAP + len
}

/// Frame an already-encoded PDU. A transport may keep this packet until the
/// socket accepts it, independently of the next request.
pub fn encode_frame(tid: u16, unit: u8, pdu: &[u8], frame: &mut [u8; MAX_FRAME]) -> Option<usize> {
    if !(1..=MAX_PDU).contains(&pdu.len()) {
        return None;
    }
    frame[MBAP..MBAP + pdu.len()].copy_from_slice(pdu);
    Some(put_header(frame, tid, unit, pdu.len()))
}
