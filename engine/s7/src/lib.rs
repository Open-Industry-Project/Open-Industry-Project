//! Socket-independent S7 client. Bind the addresses once, latch values in
//! point order and exchange one request and answer at a time.
mod poll;
mod protocol;
mod stream;
#[cfg(test)]
mod tests;
#[cfg(target_arch = "wasm32")]
mod wasm;

pub use poll::{Poller, read_runs};
pub use protocol::{
    MAX_ITEMS, MIN_PDU, REQUESTED_PDU, max_read_bytes, read_answer, request, setup, setup_answer,
    write_answer,
};
pub use stream::{Frame, Stream, connect, frame};

/// A table of points and a packed image are bounded independently of which
/// data blocks they reach. No bytes are reserved for absent blocks.
pub const MAX_POINTS: usize = 262_144;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    Invalid,
    Limit,
    Version(u8),
    ShortFrame(u16),
    DataUnit,
    NotPdu,
    Type(u8),
    Refused(u16),
    Reference,
    Function(u8),
    Setup,
    Count(u8),
    Truncated(usize),
    Item(usize, u8),
    Length(usize, u16),
    BadLengths,
    Sequence,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum Area {
    I,
    Q,
    M,
    Db(u16),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Operation {
    Write,
    Read,
}

/// Byte run, or a single bit on a write. All lengths are in bytes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Item {
    pub area: Area,
    pub byte: u16,
    pub bit: Option<u8>,
    pub length: usize,
}

impl Item {
    fn validate(self) -> Result<(), Error> {
        if self.area == Area::Db(0)
            || self.length == 0
            || self.length > 65536 - usize::from(self.byte)
            || self.bit.is_some_and(|b| b > 7 || self.length != 1)
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Bool,
    Byte,
    Int,
    Dint,
    Real,
}

impl Kind {
    pub fn width(self) -> usize {
        match self {
            Self::Bool | Self::Byte => 1,
            Self::Int => 2,
            Self::Dint | Self::Real => 4,
        }
    }

    /// Write a point in the CPU's byte order. Integer ties go toward
    /// positive infinity. Rust's float-to-integer casts saturate.
    pub fn encode(self, value: f64, bytes: &mut Vec<u8>) {
        let n = if value.is_finite() { value } else { 0.0 };
        let integer = || {
            let lo = n.floor();
            if n - lo >= 0.5 { lo + 1.0 } else { lo }
        };
        match self {
            Self::Bool => bytes.push((n != 0.0) as u8),
            Self::Byte => bytes.push(integer() as u8),
            Self::Int => bytes.extend_from_slice(&(integer() as i16).to_be_bytes()),
            Self::Dint => bytes.extend_from_slice(&(integer() as i32).to_be_bytes()),
            Self::Real => bytes.extend_from_slice(&(n as f32).to_be_bytes()),
        }
    }

    /// BOOL reads select a bit of the returned byte. A BOOL write carries
    /// only the selected bit, so it cannot overwrite its neighbours.
    pub fn decode(self, bytes: &[u8], bit: u8) -> Result<f64, Error> {
        if bytes.len() < self.width() || bit > 7 {
            return Err(Error::Invalid);
        }
        Ok(match self {
            Self::Bool => f64::from((bytes[0] >> bit) & 1),
            Self::Byte => f64::from(bytes[0]),
            Self::Int => f64::from(i16::from_be_bytes([bytes[0], bytes[1]])),
            Self::Dint => f64::from(i32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])),
            Self::Real => f64::from(f32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])),
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Point {
    pub area: Area,
    pub byte: u16,
    pub bit: Option<u8>,
    pub kind: Kind,
}

impl Point {
    fn item(self) -> Item {
        Item {
            area: self.area,
            byte: self.byte,
            bit: self.bit,
            length: self.kind.width(),
        }
    }

    fn validate(self) -> Result<(), Error> {
        if (self.kind == Kind::Bool) != self.bit.is_some() {
            return Err(Error::Invalid);
        }
        self.item().validate()
    }
}
