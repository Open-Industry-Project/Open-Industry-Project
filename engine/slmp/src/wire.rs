//! SLMP 3E binary frames (SH-080956), using QnA device codes (SH-080008).
//! Requests go to the CPU's own station with a four-second monitoring timer.

pub const MAX_WORDS: usize = 960;
pub const MAX_BITS: usize = 1024;
pub const HEADER: usize = 9;
pub const REQUEST: usize = HEADER + 12;
pub const RESPONSE: usize = HEADER + 2;
pub const MAX_REQUEST: usize = REQUEST + 2 * MAX_WORDS;
pub const MAX_RESPONSE: usize = RESPONSE + 2 * MAX_WORDS;
pub const READ: u16 = 0x0401;
pub const WRITE: u16 = 0x1401;
const ROUTE: [u8; 5] = [0, 0xff, 0xff, 3, 0];

// The order of the editor's device list. Addresses within each device are sorted once.
pub(crate) const DEVICES: &[(u8, bool)] = &[
    (0x9c, true),
    (0x9d, true),
    (0x90, true),
    (0xa8, false),
    (0x91, true),
    (0xa9, false),
    (0x92, true),
    (0x93, true),
    (0x94, true),
    (0xa0, true),
    (0xa1, true),
    (0xb5, false),
    (0xa2, true),
    (0xa3, true),
    (0x98, true),
    (0xc1, true),
    (0xc0, true),
    (0xc7, true),
    (0xc6, true),
    (0xc2, false),
    (0xc8, false),
    (0xc4, true),
    (0xc3, true),
    (0xc5, false),
    (0xb4, false),
    (0xaf, false),
    (0xb0, false),
    (0xcc, false),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Device,
    Address,
    Count,
    Overlap,
    Header,
    Truncated,
    NoEndCode,
    Length,
    Bits,
    Refused(u16),
}

impl Error {
    pub fn message(self) -> &'static str {
        match self {
            Self::Device => "unknown SLMP device or mismatched bit and word types",
            Self::Address => "SLMP device numbers must fit in 24 bits",
            Self::Count => "an SLMP batch must contain 1 to 960 words or 1 to 1024 bits",
            Self::Overlap => "two SLMP points overlap on the same device",
            Self::Header => "the CPU's answer is not a 3E response for this station",
            Self::Truncated => "the CPU's answer ends early",
            Self::NoEndCode => "the CPU's answer carries no end code",
            Self::Length => "the SLMP frame has the wrong byte count",
            Self::Bits => "an SLMP bit must be encoded as a zero or one nibble",
            Self::Refused(0xc050) => "the CPU does not accept this command or its contents",
            Self::Refused(0xc051) => {
                "the request reads or writes more points than the CPU allows in one request"
            }
            Self::Refused(0xc056) => "the device number is past what this CPU reaches",
            Self::Refused(0xc058) => "the request's length does not match its contents",
            Self::Refused(0xc059) => "the write data is not what the request describes",
            Self::Refused(0xc05b) => {
                "the device cannot be written here or the CPU is in a state that refuses it"
            }
            Self::Refused(_) => "an error this client does not know",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Item {
    pub device: u8,
    pub bits: bool,
    pub number: u32,
    pub points: usize,
}

pub(crate) fn limit(bits: bool) -> usize {
    if bits { MAX_BITS } else { MAX_WORDS }
}

impl Item {
    pub(crate) fn validate(self) -> Result<u8, Error> {
        if self.points == 0 || self.points > limit(self.bits) {
            return Err(Error::Count);
        }
        if self.number > 0x1000000 - self.points as u32 {
            return Err(Error::Address);
        }
        DEVICES
            .iter()
            .position(|&d| d == (self.device, self.bits))
            .map(|rank| rank as u8)
            .ok_or(Error::Device)
    }

    pub(crate) fn bytes(self) -> usize {
        if self.bits {
            self.points.div_ceil(2)
        } else {
            self.points * 2
        }
    }

    pub(crate) fn header(self, write: bool, dst: &mut [u8; MAX_REQUEST]) -> usize {
        let size = REQUEST + if write { self.bytes() } else { 0 };
        dst[..2].copy_from_slice(&[0x50, 0]);
        dst[2..7].copy_from_slice(&ROUTE);
        dst[7..9].copy_from_slice(&((size - HEADER) as u16).to_le_bytes());
        dst[9..11].copy_from_slice(&[16, 0]);
        dst[11..13].copy_from_slice(&if write { WRITE } else { READ }.to_le_bytes());
        dst[13..15].copy_from_slice(&[u8::from(self.bits), 0]);
        dst[15..18].copy_from_slice(&self.number.to_le_bytes()[..3]);
        dst[18] = self.device;
        dst[19..21].copy_from_slice(&(self.points as u16).to_le_bytes());
        size
    }

    /// Direct requests use the same limits and layout as planned batches.
    pub fn request(
        self,
        payload: Option<&[u8]>,
        dst: &mut [u8; MAX_REQUEST],
    ) -> Result<usize, Error> {
        self.validate()?;
        let size = self.header(payload.is_some(), dst);
        if let Some(data) = payload {
            self.check(data)?;
            dst[REQUEST..size].copy_from_slice(data);
        }
        Ok(size)
    }

    pub(crate) fn check(self, data: &[u8]) -> Result<(), Error> {
        if data.len() != self.bytes() {
            return Err(Error::Length);
        }
        if self.bits && data.iter().any(|byte| byte & !0x11 != 0) {
            return Err(Error::Bits);
        }
        Ok(())
    }
}

// Even points occupy the high nibble. Clear the spare low nibble on odd runs.
pub(crate) fn put_bit(data: &mut [u8], at: usize, on: bool) {
    if at.is_multiple_of(2) {
        data[at / 2] = u8::from(on) << 4;
    } else {
        data[at / 2] |= u8::from(on);
    }
}

pub(crate) fn bit(data: &[u8], at: usize) -> bool {
    data[at / 2] & if at.is_multiple_of(2) { 0x10 } else { 1 } != 0
}

/// The stream needs at least a header and end code before it has one answer.
pub fn response_size(frame: &[u8]) -> Result<usize, Error> {
    if frame.len() >= 2 && frame[..2] != [0xd0, 0] {
        return Err(Error::Header);
    }
    if frame.len() < HEADER {
        return Ok(RESPONSE);
    }
    if frame[2..7] != ROUTE {
        return Err(Error::Header);
    }
    let size = HEADER + u16::from_le_bytes([frame[7], frame[8]]) as usize;
    if size < RESPONSE {
        return Err(Error::NoEndCode);
    }
    if size > MAX_RESPONSE {
        return Err(Error::Length);
    }
    Ok(size)
}

pub fn response(frame: &[u8]) -> Result<(u16, &[u8]), Error> {
    let size = response_size(frame)?;
    if frame.len() < size {
        return Err(Error::Truncated);
    }
    if frame.len() != size {
        return Err(Error::Length);
    }
    Ok((
        u16::from_le_bytes([frame[9], frame[10]]),
        &frame[RESPONSE..],
    ))
}
