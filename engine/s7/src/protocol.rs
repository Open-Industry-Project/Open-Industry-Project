//! S7 setup communication and single- or multi-item byte reads and writes.
use super::{Area, Error, Item, Operation};
use std::ops::Range;

pub const MAX_ITEMS: usize = 20;
pub const REQUESTED_PDU: usize = 960;
pub const MIN_PDU: usize = 240;

const JOB: usize = 10;
const ACK: usize = 12;
const ADDRESS: usize = 12;
const DATA_HEADER: usize = 4;
const SETUP: u8 = 0xf0;
const READ: u8 = 4;
const WRITE: u8 = 5;

pub fn max_read_bytes(pdu: usize) -> usize {
    pdu.saturating_sub(ACK + 2 + DATA_HEADER)
}

fn header(out: &mut Vec<u8>, reference: u16, params: u16, data: u16) {
    out.clear();
    out.extend_from_slice(&[0x32, 1, 0, 0]);
    out.extend_from_slice(&reference.to_be_bytes());
    out.extend_from_slice(&params.to_be_bytes());
    out.extend_from_slice(&data.to_be_bytes());
}

pub fn setup(reference: u16, pdu: u16, out: &mut Vec<u8>) {
    header(out, reference, 8, 0);
    out.extend_from_slice(&[SETUP, 0, 0, 1, 0, 1]);
    out.extend_from_slice(&pdu.to_be_bytes());
}

#[derive(Default, Clone, Copy)]
struct Sizes {
    count: usize,
    data: usize,
    padding: usize,
}

impl Sizes {
    fn plus(self, item: Item) -> Self {
        // The last item never needs a fill byte.
        Self {
            count: self.count + 1,
            data: self.data + self.padding + DATA_HEADER + item.length,
            padding: item.length & 1,
        }
    }

    fn fits(self, op: Operation, pdu: usize) -> bool {
        let request = JOB + 2 + self.count * ADDRESS;
        let reply = ACK + 2;
        self.count <= MAX_ITEMS
            && match op {
                Operation::Write => request + self.data <= pdu && reply + self.count <= pdu,
                Operation::Read => request <= pdu && reply + self.data <= pdu,
            }
    }
}

pub(crate) struct Batch {
    pub items: Range<usize>,
    pub bytes: Range<usize>,
}

pub(crate) fn batch(op: Operation, items: &[Item], pdu: usize, batches: &mut Vec<Batch>) {
    batches.clear();
    let mut start = 0;
    let mut offset = 0;
    while start < items.len() {
        let mut size = Sizes::default();
        let mut end = offset;
        for item in &items[start..] {
            let next = size.plus(*item);
            if !next.fits(op, pdu) {
                break;
            }
            size = next;
            end += item.length;
        }
        // The plan has already split long runs into single-answer spans.
        assert!(size.count > 0);
        batches.push(Batch {
            items: start..start + size.count,
            bytes: offset..end,
        });
        start += size.count;
        offset = end;
    }
}

/// The payload is packed in item order with no padding. A read has no payload.
pub fn request(
    op: Operation,
    reference: u16,
    items: &[Item],
    payload: &[u8],
    out: &mut Vec<u8>,
) -> Result<(), Error> {
    if items.len() > MAX_ITEMS || items.is_empty() {
        return Err(Error::Invalid);
    }
    let write = op == Operation::Write;
    let mut size = Sizes::default();
    let mut length = 0;
    for &item in items {
        item.validate()?;
        if item.length > u16::MAX as usize / 8 || (!write && item.bit.is_some()) {
            return Err(Error::Invalid);
        }
        size = size.plus(item);
        length += item.length;
    }
    if !size.fits(op, u16::MAX as usize) || payload.len() != if write { length } else { 0 } {
        return Err(Error::Invalid);
    }
    let data = if write { size.data } else { 0 };
    header(
        out,
        reference,
        (2 + ADDRESS * items.len()) as u16,
        data as u16,
    );
    out.extend_from_slice(&[if write { WRITE } else { READ }, items.len() as u8]);
    for item in items {
        let (area, db) = match item.area {
            Area::I => (0x81, 0u16),
            Area::Q => (0x82, 0),
            Area::M => (0x83, 0),
            Area::Db(n) => (0x84, n),
        };
        let address = u32::from(item.byte) * 8 + u32::from(item.bit.unwrap_or(0));
        out.extend_from_slice(&[0x12, 0x0a, 0x10, if item.bit.is_some() { 1 } else { 2 }]);
        out.extend_from_slice(&(item.length as u16).to_be_bytes());
        out.extend_from_slice(&db.to_be_bytes());
        out.push(area);
        out.extend_from_slice(&address.to_be_bytes()[1..]);
    }
    if write {
        let mut at = 0;
        for (i, item) in items.iter().enumerate() {
            let bit = item.bit.is_some();
            let bits = if bit { 1u16 } else { (item.length * 8) as u16 };
            out.extend_from_slice(&[0, if bit { 3 } else { 4 }]);
            out.extend_from_slice(&bits.to_be_bytes());
            out.extend_from_slice(&payload[at..at + item.length]);
            at += item.length;
            if i + 1 < items.len() && item.length % 2 == 1 {
                out.push(0);
            }
        }
    }
    Ok(())
}

fn word(bytes: &[u8], at: usize) -> u16 {
    u16::from_be_bytes([bytes[at], bytes[at + 1]])
}

fn ack(response: &[u8], reference: u16, function: u8) -> Result<&[u8], Error> {
    if response.len() < ACK || response[0] != 0x32 {
        return Err(Error::NotPdu);
    }
    if response[1] != 3 {
        return Err(Error::Type(response[1]));
    }
    let code = word(response, 10);
    if code != 0 {
        return Err(Error::Refused(code));
    }
    if word(response, 4) != reference {
        return Err(Error::Reference);
    }
    if response.get(ACK) != Some(&function) {
        return Err(Error::Function(response.get(ACK).copied().unwrap_or(0)));
    }
    let params = usize::from(word(response, 6));
    let data = usize::from(word(response, 8));
    if function == SETUP && response.len() < ACK + 8 {
        return Err(Error::Setup);
    }
    if params != if function == SETUP { 8 } else { 2 } || ACK + params + data != response.len() {
        return Err(Error::BadLengths);
    }
    Ok(&response[ACK..])
}

pub fn setup_answer(response: &[u8], reference: u16) -> Result<usize, Error> {
    let params = ack(response, reference, SETUP)?;
    Ok(usize::from(word(params, 6)).clamp(MIN_PDU, REQUESTED_PDU))
}

fn item_data(response: &[u8], reference: u16, function: u8, count: usize) -> Result<&[u8], Error> {
    let body = ack(response, reference, function)?;
    if count > MAX_ITEMS || count == 0 {
        return Err(Error::Invalid);
    }
    if usize::from(body[1]) != count {
        return Err(Error::Count(body[1]));
    }
    Ok(&body[2..])
}

/// Unpack a read response into scratch storage. Its bytes are usable only
/// after the entire call succeeds.
pub fn read_answer(
    response: &[u8],
    reference: u16,
    items: &[Item],
    image: &mut [u8],
) -> Result<(), Error> {
    let mut data = item_data(response, reference, READ, items.len())?;
    let mut offset = 0;
    for (i, item) in items.iter().enumerate() {
        if data.len() < DATA_HEADER {
            return Err(Error::Truncated(i));
        }
        if data[0] != 0xff {
            return Err(Error::Item(i, data[0]));
        }
        let declared = word(data, 2);
        let length = match data[1] {
            3..=5 => declared.div_ceil(8),
            _ => declared,
        };
        if usize::from(length) != item.length {
            return Err(Error::Length(i, length));
        }
        let end = DATA_HEADER + item.length;
        let padding = if i + 1 < items.len() {
            item.length & 1
        } else {
            0
        };
        if data.len() < end + padding {
            return Err(Error::Truncated(i));
        }
        let row = image
            .get_mut(offset..offset + item.length)
            .ok_or(Error::Invalid)?;
        row.copy_from_slice(&data[DATA_HEADER..end]);
        data = &data[end + padding..];
        offset += item.length;
    }
    if !data.is_empty() && !(data.len() == 1 && items.last().is_some_and(|it| it.length % 2 == 1)) {
        return Err(Error::BadLengths);
    }
    Ok(())
}

pub fn write_answer(response: &[u8], reference: u16, count: usize) -> Result<(), Error> {
    let data = item_data(response, reference, WRITE, count)?;
    for i in 0..count {
        let rc = *data.get(i).ok_or(Error::Truncated(i))?;
        if rc != 0xff {
            return Err(Error::Item(i, rc));
        }
    }
    if data.len() != count {
        return Err(Error::BadLengths);
    }
    Ok(())
}
