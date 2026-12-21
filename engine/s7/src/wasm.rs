//! One instance per poller or stream. Names stay in the host. Descriptors
//! cross once at binding, and only values and packets cross on each cycle.
use super::*;
use std::cell::RefCell;
use std::ptr::null_mut;

// area, DB, byte, bit (8 for none), point kind or byte length
type Row = [u32; 5];

fn kind(id: u32) -> Result<Kind, Error> {
    Ok(match id {
        0 => Kind::Bool,
        1 => Kind::Byte,
        2 => Kind::Int,
        3 => Kind::Dint,
        4 => Kind::Real,
        _ => return Err(Error::Invalid),
    })
}

fn item([area, db, byte, bit, length]: Row) -> Result<Item, Error> {
    let area = match area {
        0 => Area::I,
        1 => Area::Q,
        2 => Area::M,
        3 => Area::Db(db.try_into().map_err(|_| Error::Invalid)?),
        _ => return Err(Error::Invalid),
    };
    let bit = match bit {
        0..=7 => Some(bit as u8),
        8 => None,
        _ => return Err(Error::Invalid),
    };
    Ok(Item {
        area,
        bit,
        byte: byte.try_into().map_err(|_| Error::Invalid)?,
        length: length as usize,
    })
}

fn points(rows: &[Row]) -> Result<Vec<Point>, Error> {
    rows.iter()
        .map(|&row| {
            let it = item(row)?;
            Ok(Point {
                area: it.area,
                byte: it.byte,
                bit: it.bit,
                kind: kind(row[4])?,
            })
        })
        .collect()
}

fn rows_to_items(rows: &[Row]) -> Result<Vec<Item>, Error> {
    if rows.len() > MAX_ITEMS {
        return Err(Error::Limit);
    }
    rows.iter()
        .map(|&row| {
            let it = item(row)?;
            it.validate()?;
            Ok(it)
        })
        .collect()
}

fn describe(items: &[Item], rows: &mut Vec<Row>) {
    rows.clear();
    rows.extend(items.iter().map(|it| {
        let (area, db) = match it.area {
            Area::I => (0, 0),
            Area::Q => (1, 0),
            Area::M => (2, 0),
            Area::Db(db) => (3, u32::from(db)),
        };
        [
            area,
            db,
            it.byte.into(),
            it.bit.unwrap_or(8).into(),
            it.length as u32,
        ]
    }));
}

#[derive(Default)]
struct Host {
    stream: Stream,
    poller: Option<Poller>,
    input: Vec<u8>,
    output: Vec<u8>,
    rows: Vec<Row>,
    value: f64,
}

thread_local! {
    static HOST: RefCell<Host> = RefCell::default();
}

// Successful status results fit in 16 bits. Errors carry the reason, the
// index in the current job, and the CPU's return code or incorrect field.
fn status(err: Error) -> u32 {
    let (reason, index, value): (u32, usize, u16) = match err {
        Error::Invalid => (1, 0, 0),
        Error::Limit => (2, 0, 0),
        Error::Version(v) => (3, 0, v.into()),
        Error::ShortFrame(n) => (4, 0, n),
        Error::DataUnit => (5, 0, 0),
        Error::NotPdu => (6, 0, 0),
        Error::Type(t) => (7, 0, t.into()),
        Error::Refused(code) => (8, 0, code),
        Error::Reference => (9, 0, 0),
        Error::Function(f) => (10, 0, f.into()),
        Error::Setup => (11, 0, 0),
        Error::Count(n) => (12, 0, n.into()),
        Error::Truncated(i) => (13, i, 0),
        Error::Item(i, rc) => (14, i, rc.into()),
        Error::Length(i, n) => (15, i, n),
        Error::BadLengths => (16, 0, 0),
        Error::Sequence => (17, 0, 0),
    };
    (reason << 24) | ((index as u32) << 16) | u32::from(value)
}

fn call(f: impl FnOnce(&mut Host) -> Result<u32, Error>) -> u32 {
    HOST.with_borrow_mut(|h| f(h).unwrap_or_else(status))
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_input(size: usize) -> *mut u8 {
    if size > u16::MAX as usize {
        return null_mut();
    }
    HOST.with_borrow_mut(|h| {
        h.input.resize(size, 0);
        h.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_rows(count: usize) -> *mut Row {
    if count > MAX_POINTS {
        return null_mut();
    }
    HOST.with_borrow_mut(|h| {
        h.rows.resize(count, [0; 5]);
        h.rows.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_row_count() -> usize {
    HOST.with_borrow(|h| h.rows.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_output() -> *const u8 {
    HOST.with_borrow(|h| h.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_size() -> usize {
    HOST.with_borrow(|h| h.output.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_max_items() -> usize {
    MAX_ITEMS
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_min_pdu() -> usize {
    MIN_PDU
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_requested_pdu() -> usize {
    REQUESTED_PDU
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_max_read_bytes(pdu: usize) -> usize {
    max_read_bytes(pdu)
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_connect(rack: u8, slot: u8) {
    HOST.with_borrow_mut(|h| {
        h.output.clear();
        h.output.extend_from_slice(&connect(rack, slot));
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_frame() -> u32 {
    call(|h| frame(&h.input, &mut h.output).map(|_| 0))
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_push() -> u32 {
    call(|h| {
        h.output.clear();
        h.stream.push(&h.input, |frame| match frame {
            Frame::Confirm => h.output.push(0),
            Frame::Refused => h.output.push(1),
            Frame::Pdu(bytes) => {
                h.output.push(2);
                h.output
                    .extend_from_slice(&(bytes.len() as u16).to_le_bytes());
                h.output.extend_from_slice(bytes);
            }
        })?;
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_setup(reference: u16, pdu: u16) {
    HOST.with_borrow_mut(|h| setup(reference, pdu, &mut h.output))
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_setup_answer(reference: u16) -> u32 {
    call(|h| setup_answer(&h.input, reference).map(|v| v as u32))
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_request_items(write: bool, reference: u16) -> u32 {
    call(|h| {
        let items = rows_to_items(&h.rows)?;
        let op = if write {
            Operation::Write
        } else {
            Operation::Read
        };
        let payload = if write { &h.input[..] } else { &[] };
        request(op, reference, &items, payload, &mut h.output)?;
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_answer_items(write: bool, reference: u16) -> u32 {
    call(|h| {
        if write {
            write_answer(&h.input, reference, h.rows.len())?;
        } else {
            let items = rows_to_items(&h.rows)?;
            let n = items.iter().map(|it| it.length).sum::<usize>();
            if n > u16::MAX as usize {
                return Err(Error::Limit);
            }
            h.output.resize(n, 0);
            read_answer(&h.input, reference, &items, &mut h.output)?;
        }
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_runs(pdu: usize) -> u32 {
    call(|h| {
        let runs = read_runs(&points(&h.rows)?, pdu)?;
        describe(&runs, &mut h.rows);
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_encode(id: u32, value: f64) -> u32 {
    call(|h| {
        h.output.clear();
        kind(id)?.encode(value, &mut h.output);
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_decode(id: u32, bit: u8) -> u32 {
    call(|h| {
        h.value = kind(id)?.decode(&h.input, bit)?;
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_value() -> f64 {
    HOST.with_borrow(|h| h.value)
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_bind(inputs: usize) -> u32 {
    call(|h| {
        if inputs > h.rows.len() {
            return Err(Error::Invalid);
        }
        let rows = std::mem::take(&mut h.rows);
        h.poller = Some(Poller::new(
            points(&rows[..inputs])?,
            points(&rows[inputs..])?,
        )?);
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_inputs() -> *mut f64 {
    HOST.with_borrow_mut(|h| {
        h.poller
            .as_mut()
            .map_or(null_mut(), |p| p.inputs().as_mut_ptr())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_outputs() -> *const f64 {
    HOST.with_borrow(|h| {
        h.poller
            .as_ref()
            .map_or(std::ptr::null(), |p| p.outputs().as_ptr())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_reference() -> u32 {
    call(|h| {
        Ok(h.poller
            .as_mut()
            .ok_or(Error::Sequence)?
            .next_reference()
            .into())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_write_items() -> u32 {
    call(|h| {
        let mut items = Vec::new();
        h.poller
            .as_ref()
            .ok_or(Error::Sequence)?
            .write_items(&mut items, &mut h.output);
        describe(&items, &mut h.rows);
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_begin(pdu: usize) -> u32 {
    call(|h| {
        h.poller.as_mut().ok_or(Error::Sequence)?.begin(pdu)?;
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_request() -> u32 {
    call(|h| {
        let poller = h.poller.as_mut().ok_or(Error::Sequence)?;
        Ok(match poller.request(&mut h.output)? {
            None => 0,
            Some(Operation::Write) => 1,
            Some(Operation::Read) => 2,
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn s7_accept() -> u32 {
    call(|h| {
        let poller = h.poller.as_mut().ok_or(Error::Sequence)?;
        if let Err(e) = poller.accept(&h.input) {
            describe(poller.current_items(), &mut h.rows);
            return Err(e);
        }
        Ok(0)
    })
}
