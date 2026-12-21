//! TPKT (RFC 1006) over a byte stream, with COTP data fragmentation.
use super::Error;

pub fn connect(rack: u8, slot: u8) -> [u8; 22] {
    // TSAP 0x0100 here, basic connection type 3 at the requested rack and slot.
    let target = ((rack & 7) << 5) | (slot & 31);
    [
        3, 0, 0, 22, 17, 0xe0, 0, 0, 0, 1, 0, 0xc0, 1, 10, 0xc1, 2, 1, 0, 0xc2, 2, 3, target,
    ]
}

pub fn frame(pdu: &[u8], out: &mut Vec<u8>) -> Result<(), Error> {
    if pdu.len() > u16::MAX as usize - 7 {
        return Err(Error::Limit);
    }
    let [hi, lo] = ((pdu.len() + 7) as u16).to_be_bytes();
    out.clear();
    out.extend_from_slice(&[3, 0, hi, lo, 2, 0xf0, 0x80]);
    out.extend_from_slice(pdu);
    Ok(())
}

#[derive(Debug, Eq, PartialEq)]
pub enum Frame<'a> {
    Confirm,
    Refused,
    Pdu(&'a [u8]),
}

#[derive(Default)]
pub struct Stream {
    packet: Vec<u8>,
    fragments: Vec<u8>,
}

impl Stream {
    /// Stop using the connection on framing error. Frames preceding the
    /// error in the same chunk have already been delivered.
    pub fn push(&mut self, mut chunk: &[u8], mut emit: impl FnMut(Frame<'_>)) -> Result<(), Error> {
        while !chunk.is_empty() {
            let packet = &mut self.packet;
            if packet.len() < 4 {
                let n = chunk.len().min(4 - packet.len());
                packet.extend_from_slice(&chunk[..n]);
                chunk = &chunk[n..];
                if packet.len() < 4 {
                    break;
                }
            }
            if packet[0] != 3 {
                return Err(Error::Version(packet[0]));
            }
            let size = u16::from_be_bytes([packet[2], packet[3]]);
            if size < 6 {
                return Err(Error::ShortFrame(size));
            }
            let n = chunk.len().min(usize::from(size) - packet.len());
            packet.extend_from_slice(&chunk[..n]);
            chunk = &chunk[n..];
            if packet.len() < usize::from(size) {
                break;
            }
            let cotp = &packet[4..];
            match cotp[1] & 0xf0 {
                0xd0 => emit(Frame::Confirm),
                0x80 => emit(Frame::Refused),
                0xf0 => {
                    let head = 1 + usize::from(cotp[0]);
                    if head < 3 || head > cotp.len() {
                        return Err(Error::DataUnit);
                    }
                    let data = &cotp[head..];
                    let last = cotp[2] & 0x80 != 0;
                    if last && self.fragments.is_empty() {
                        emit(Frame::Pdu(data));
                    } else {
                        if self.fragments.len() + data.len() > u16::MAX as usize {
                            return Err(Error::Limit);
                        }
                        self.fragments.extend_from_slice(data);
                        if last {
                            emit(Frame::Pdu(&self.fragments));
                            self.fragments.clear();
                        }
                    }
                }
                _ => {}
            }
            packet.clear();
        }
        Ok(())
    }
}
