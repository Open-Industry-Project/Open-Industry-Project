use super::{MAX_FRAME, MAX_PDU, SPACE, wire, word};

pub const MAX_WRITE_REGISTERS: usize = 123;
pub const MAX_READ_REGISTERS: usize = 125;

#[derive(Debug, PartialEq, Eq)]
pub enum ReplyError {
    Refused(u8),
    Function(Option<u8>),
    Acknowledgement,
    ByteCount(u8),
}

pub fn exception_name(code: u8) -> &'static str {
    match code {
        1 => "illegal function",
        2 => "illegal data address",
        3 => "illegal data value",
        4 => "server device failure",
        6 => "server device busy",
        10 => "gateway path unavailable",
        11 => "gateway target failed to respond",
        _ => "unknown",
    }
}

enum Block<'a> {
    Read(&'a mut [u16]),
    Write(&'a [u16]),
}

/// A bounded request over the caller's block. A read updates its destination
/// only after its function, byte count and entire payload have been checked.
pub struct Request<'a> {
    address: u16,
    block: Block<'a>,
}

impl<'a> Request<'a> {
    pub fn write(address: usize, words: &'a [u16]) -> Option<Self> {
        Self::new(
            address,
            words.len(),
            MAX_WRITE_REGISTERS,
            Block::Write(words),
        )
    }

    pub fn read(address: usize, words: &'a mut [u16]) -> Option<Self> {
        Self::new(address, words.len(), MAX_READ_REGISTERS, Block::Read(words))
    }

    fn new(address: usize, count: usize, limit: usize, block: Block<'a>) -> Option<Self> {
        if !(1..=limit).contains(&count) || address > SPACE - count {
            return None;
        }
        Some(Self {
            address: address as u16,
            block,
        })
    }

    pub fn address(&self) -> usize {
        self.address as usize
    }

    pub fn count(&self) -> usize {
        match &self.block {
            Block::Write(words) => words.len(),
            Block::Read(words) => words.len(),
        }
    }

    pub fn function(&self) -> u8 {
        match self.block {
            Block::Write(_) => 16,
            Block::Read(_) => 4,
        }
    }

    pub fn pdu(&self, out: &mut [u8; MAX_PDU]) -> usize {
        out[0] = self.function();
        out[1..3].copy_from_slice(&self.address.to_be_bytes());
        out[3..5].copy_from_slice(&(self.count() as u16).to_be_bytes());
        let Block::Write(words) = &self.block else {
            return 5;
        };
        out[5] = (words.len() * 2) as u8;
        let (dest, _) = out[6..].as_chunks_mut::<2>();
        for (to, word) in dest.iter_mut().zip(words.iter()) {
            *to = word.to_be_bytes();
        }
        6 + words.len() * 2
    }

    pub fn frame(&self, tid: u16, unit: u8, out: &mut [u8; MAX_FRAME]) -> usize {
        let n = self.pdu(out.last_chunk_mut().unwrap());
        wire::put_header(out, tid, unit, n)
    }

    pub fn answer(&mut self, reply: &[u8]) -> Result<(), ReplyError> {
        let fc = self.function();
        if reply.first() == Some(&(fc | 0x80)) {
            return Err(ReplyError::Refused(reply.get(1).copied().unwrap_or(0)));
        }
        if reply.first() != Some(&fc) {
            return Err(ReplyError::Function(reply.first().copied()));
        }
        match &mut self.block {
            Block::Write(words) => {
                if reply.len() != 5
                    || word(&reply[1..]) != self.address
                    || word(&reply[3..]) as usize != words.len()
                {
                    return Err(ReplyError::Acknowledgement);
                }
            }
            Block::Read(words) => {
                let n = reply.get(1).copied().unwrap_or(0);
                if n as usize != words.len() * 2 || reply.len() != 2 + n as usize {
                    return Err(ReplyError::ByteCount(n));
                }
                let (data, _) = reply[2..].as_chunks::<2>();
                for (to, &from) in words.iter_mut().zip(data) {
                    *to = u16::from_be_bytes(from);
                }
            }
        }
        Ok(())
    }
}
