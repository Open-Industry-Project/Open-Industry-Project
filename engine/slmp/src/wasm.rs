//! One instance per poller. Binding fixes the sizes of every buffer so the host
//! can keep a view of the values while it waits for the next socket answer.
use super::*;
use std::cell::RefCell;

#[derive(Clone, Copy)]
enum Kind {
    Bit,
    Int,
    Dint,
    Real,
}

impl Kind {
    fn from_code(code: u32) -> Option<Self> {
        match code {
            0 => Some(Self::Bit),
            1 => Some(Self::Int),
            2 => Some(Self::Dint),
            3 => Some(Self::Real),
            _ => None,
        }
    }

    fn words(self) -> usize {
        if matches!(self, Self::Dint | Self::Real) {
            2
        } else {
            1
        }
    }

    fn encode(self, n: f64) -> u32 {
        // The native register block resolves halves toward positive infinity.
        let rounded = || {
            if n.fract() == -0.5 {
                n.ceil()
            } else {
                n.round()
            }
        };
        match self {
            Self::Bit => u32::from(n != 0.),
            Self::Int => rounded() as i16 as u16 as u32,
            Self::Dint => rounded() as i32 as u32,
            Self::Real => (n as f32).to_bits(),
        }
    }

    fn decode(self, low: u16, high: u16) -> f64 {
        let pair = u32::from(low) | (u32::from(high) << 16);
        match self {
            Self::Bit => f64::from(low != 0),
            Self::Int => low as i16 as f64,
            Self::Dint => pair as i32 as f64,
            Self::Real => {
                let f = f32::from_bits(pair);
                if f.is_finite() { f as f64 } else { 0. }
            }
        }
    }
}

#[derive(Default)]
struct Session {
    points: Vec<Point>,
    fields: Vec<(Kind, bool)>,
    plan: Plan,
    values: Vec<f64>,
    writes: Vec<u16>,
    supplied: Vec<bool>,
    reads: Vec<u16>,
    cursor: usize,
    batch: Option<Batch>,
}

struct Host {
    session: Session,
    input: [u8; MAX_RESPONSE],
    output: [u8; MAX_REQUEST],
    error: Error,
}

thread_local! {
    static HOST: RefCell<Host> = RefCell::new(Host {
        session: Session::default(),
        input: [0;MAX_RESPONSE],
        output: [0;MAX_REQUEST],
        error: Error::Device,
    });
}

// Nonnegative results are sizes, end codes or success. A negative result carries a diagnostic.
fn checked(f: impl FnOnce(&mut Host) -> Result<usize, Error>) -> i32 {
    HOST.with_borrow_mut(|h| match f(h) {
        Ok(result) => result as i32,
        Err(e) => {
            h.error = e;
            -1
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn reserve(count: usize) {
    HOST.with_borrow_mut(|h| {
        h.session.points.reserve_exact(count);
        h.session.fields.reserve_exact(count);
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn add(device: u8, number: u32, code: u32, write: bool) -> i32 {
    checked(|h| {
        let kind = Kind::from_code(code).ok_or(Error::Device)?;
        h.session.points.push(Point {
            device,
            number,
            bits: matches!(kind, Kind::Bit),
            words: kind.words(),
            write,
        });
        h.session.fields.push((kind, write));
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bind() -> i32 {
    checked(|h| {
        let s = &mut h.session;
        s.plan = Plan::bind(&s.points)?;
        s.points = Vec::new();
        s.writes.resize(s.plan.write_words, 0);
        s.supplied.resize(s.plan.write_words, false);
        s.reads.resize(s.plan.read_words, 0);
        // A missing write is distinct from reporting an explicit zero.
        s.values = s
            .fields
            .iter()
            .map(|&(_, write)| if write { f64::NAN } else { 0. })
            .collect();
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn values() -> *mut f64 {
    HOST.with_borrow_mut(|h| h.session.values.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn begin() {
    HOST.with_borrow_mut(|h| {
        let s = &mut h.session;
        s.cursor = 0;
        s.batch = None;
        let mut at = 0;
        for (&(kind, write), &n) in s.fields.iter().zip(&s.values) {
            if !write {
                continue;
            }
            let width = kind.words();
            let supplied = !n.is_nan();
            s.supplied[at..at + width].fill(supplied);
            if supplied {
                let pair = kind.encode(n);
                s.writes[at] = pair as u16;
                if width == 2 {
                    s.writes[at + 1] = (pair >> 16) as u16;
                }
            }
            at += width;
        }
    })
}

/// Positive sizes are writes, negative sizes reads, zero completes the cycle.
#[unsafe(no_mangle)]
pub extern "C" fn next() -> i32 {
    HOST.with_borrow_mut(|h| {
        let s = &mut h.session;
        s.batch = s.plan.next(&mut s.cursor, &s.supplied);
        let Some(batch) = &s.batch else {
            return 0;
        };
        let n = s.plan.request(batch, &s.writes, &mut h.output) as i32;
        if batch.write { n } else { -n }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn accept(len: usize) -> i32 {
    checked(|h| {
        let s = &mut h.session;
        let batch = s.batch.as_ref().ok_or(Error::Header)?;
        s.plan.accept(
            batch,
            h.input.get(..len).ok_or(Error::Length)?,
            &mut s.reads,
        )?;
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn publish() {
    HOST.with_borrow_mut(|h| {
        let s = &mut h.session;
        let mut at = 0;
        for (&(kind, write), value) in s.fields.iter().zip(&mut s.values) {
            if write {
                continue;
            }
            let width = kind.words();
            let high = if width == 2 { s.reads[at + 1] } else { 0 };
            *value = kind.decode(s.reads[at], high);
            at += width;
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn number() -> u32 {
    HOST.with_borrow(|h| h.session.batch.as_ref().unwrap().item.number)
}

#[unsafe(no_mangle)]
pub extern "C" fn device() -> u8 {
    HOST.with_borrow(|h| h.session.batch.as_ref().unwrap().item.device)
}

#[unsafe(no_mangle)]
pub extern "C" fn points() -> usize {
    HOST.with_borrow(|h| h.session.batch.as_ref().unwrap().item.points)
}

#[unsafe(no_mangle)]
pub extern "C" fn input() -> *mut u8 {
    HOST.with_borrow_mut(|h| h.input.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    HOST.with_borrow(|h| h.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn capacity() -> usize {
    MAX_RESPONSE
}

#[unsafe(no_mangle)]
pub extern "C" fn output_capacity() -> usize {
    MAX_REQUEST
}

#[unsafe(no_mangle)]
pub extern "C" fn request_head() -> usize {
    REQUEST
}

#[unsafe(no_mangle)]
pub extern "C" fn response_head() -> usize {
    RESPONSE
}

#[unsafe(no_mangle)]
pub extern "C" fn error_code() -> u16 {
    HOST.with_borrow(|h| {
        if let Error::Refused(code) = h.error {
            code
        } else {
            0
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn message() -> *const u8 {
    HOST.with_borrow(|h| h.error.message().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn message_len() -> usize {
    HOST.with_borrow(|h| h.error.message().len())
}

// Standalone frame helpers share the planner's validation and packing.
#[unsafe(no_mangle)]
pub extern "C" fn raw(
    device: u8,
    number: u32,
    bits: bool,
    points: usize,
    write: bool,
    len: usize,
) -> i32 {
    checked(|h| {
        let payload = if write {
            Some(h.input.get(..len).ok_or(Error::Length)?)
        } else {
            None
        };
        Item {
            device,
            number,
            bits,
            points,
        }
        .request(payload, &mut h.output)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn frame_size(len: usize) -> i32 {
    checked(|h| response_size(&h.input[..len.min(HEADER)]))
}

#[unsafe(no_mangle)]
pub extern "C" fn parse(len: usize) -> i32 {
    checked(|h| Ok(response(h.input.get(..len).ok_or(Error::Length)?)?.0 as usize))
}

#[unsafe(no_mangle)]
pub extern "C" fn encode(code: u32, n: f64) -> u32 {
    Kind::from_code(code).unwrap().encode(n)
}

#[unsafe(no_mangle)]
pub extern "C" fn decode(code: u32, low: u16, high: u16) -> f64 {
    Kind::from_code(code).unwrap().decode(low, high)
}

#[unsafe(no_mangle)]
pub extern "C" fn pack(len: usize) -> i32 {
    checked(|h| {
        let values = h.input.get(..len).ok_or(Error::Length)?;
        for (i, &value) in values.iter().enumerate() {
            put_bit(&mut h.output, i, value != 0);
        }
        Ok(len.div_ceil(2))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn unpack(len: usize, points: usize) -> i32 {
    checked(|h| {
        let bytes = h.input.get(..len).ok_or(Error::Length)?;
        let out = h.output.get_mut(..points).ok_or(Error::Count)?;
        Item {
            device: 0x90,
            bits: true,
            number: 0,
            points,
        }
        .check(bytes)?;
        for (i, value) in out.iter_mut().enumerate() {
            *value = u8::from(bit(bytes, i));
        }
        Ok(points)
    })
}
