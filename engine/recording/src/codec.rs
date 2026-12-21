//! Version 1 cargo poses. Each batch uses the caller's body order. Metadata
//! and the last transmitted pose stay together in the host's id table.
use std::cell::RefCell;

const UNIT: f64 = 1e-4;
const ROT_SCALE: f64 = 32767.0 * std::f64::consts::SQRT_2;

#[derive(Default, Clone, Copy)]
#[cfg_attr(not(target_arch = "wasm32"), derive(bytemuck::Pod, bytemuck::Zeroable))]
#[repr(C)]
struct Packed {
    position: [i32; 3],
    rotation: [i16; 4],
}

#[derive(Default, Clone, Copy)]
#[cfg_attr(not(target_arch = "wasm32"), derive(bytemuck::Pod, bytemuck::Zeroable))]
#[repr(C)]
pub struct Row {
    id: u32,
    packed: Packed,
    position: [f32; 3],
    quaternion: [f32; 4],
}
const _: () = assert!(size_of::<Row>() == 13 * 4);

// The original writer uses Math.round, which breaks ties toward positive infinity.
fn round(x: f64) -> i64 {
    let floor = x.floor();
    floor as i64 + i64::from(x - floor >= 0.5)
}

impl Row {
    fn pack(&self) -> Packed {
        let position = self.position.map(|v| round(f64::from(v) / UNIT) as i32);
        let q = self.quaternion.map(f64::from);
        let mut big = 0;
        let mut sum = 0.;
        for (i, v) in q.iter().enumerate() {
            if v.abs() > q[big].abs() {
                big = i;
            }
            sum += v * v;
        }
        let len = if sum == 0. { 1. } else { sum.sqrt() };
        let sign = if q[big] < 0. { -1. } else { 1. };
        let mut rotation = [big as i16; 4];
        let mut slot = 1;
        for (i, v) in q.iter().enumerate() {
            if i != big {
                rotation[slot] = round(sign * *v / len * ROT_SCALE) as i16;
                slot += 1;
            }
        }
        Packed { position, rotation }
    }
}

impl Packed {
    // Compare against the pose seen by the reader so small movements accumulate.
    fn near(&self, old: &Self) -> bool {
        self.rotation[0] == old.rotation[0]
            && (0..3).all(|i| self.position[i].abs_diff(old.position[i]) < 5)
            && (1..4).all(|i| self.rotation[i].abs_diff(old.rotation[i]) < 3)
    }

    fn write(&self, id: u32, base: [i32; 3], bytes: &mut Vec<u8>) {
        varint(bytes, u64::from(id));
        for (p, prev) in self.position.iter().zip(base) {
            // Crossing zero can need 33 bits after zigzag encoding.
            let d = i64::from(*p) - i64::from(prev);
            varint(bytes, ((d << 1) ^ (d >> 63)) as u64);
        }
        bytes.push(self.rotation[0] as u8);
        for v in &self.rotation[1..] {
            bytes.extend_from_slice(&v.to_le_bytes());
        }
    }
}

fn varint(bytes: &mut Vec<u8>, mut n: u64) {
    while n >= 128 {
        bytes.push(n as u8 | 128);
        n >>= 7;
    }
    bytes.push(n as u8);
}

#[derive(Debug, PartialEq)]
enum Invalid {
    Truncated = -1,
    Varint = -2,
    Rotation = -3,
}

fn integer(input: &mut &[u8]) -> Result<u64, Invalid> {
    let mut n = 0;
    for shift in [0, 7, 14, 21, 28] {
        let (&byte, rest) = input.split_first().ok_or(Invalid::Truncated)?;
        *input = rest;
        n |= u64::from(byte & 127) << shift;
        if byte < 128 {
            return Ok(n);
        }
    }
    Err(Invalid::Varint)
}

fn decode(rows: &mut [Row], bytes: &[u8]) -> Result<usize, Invalid> {
    let mut input = bytes;
    for row in rows {
        row.id = integer(&mut input)?
            .try_into()
            .map_err(|_| Invalid::Varint)?;
        for d in &mut row.packed.position {
            let n = integer(&mut input)?;
            if n > 2 * u64::from(u32::MAX) {
                return Err(Invalid::Varint);
            }
            // The host adds this to an Int32Array, including full-width deltas.
            *d = (n >> 1) as i32 ^ -((n & 1) as i32);
        }
        let (rot, rest) = input.split_first_chunk::<7>().ok_or(Invalid::Truncated)?;
        input = rest;
        let big = usize::from(rot[0]);
        if big > 3 {
            return Err(Invalid::Rotation);
        }
        let mut sum = 0.;
        let mut j = 1;
        for (i, component) in row.quaternion.iter_mut().enumerate() {
            if i != big {
                let v = f64::from(i16::from_le_bytes([rot[j], rot[j + 1]])) / ROT_SCALE;
                *component = v as f32;
                sum += v * v;
                j += 2;
            }
        }
        row.quaternion[big] = (1.0 - sum).max(0.).sqrt() as f32;
    }
    Ok(bytes.len() - input.len())
}

#[derive(Default)]
struct Batch {
    rows: Vec<Row>,
    bytes: Vec<u8>,
}

impl Batch {
    fn encode(&mut self, snapshot: bool) -> usize {
        encode(&mut self.rows, &mut self.bytes, snapshot)
    }
}

fn encode(rows: &mut [Row], bytes: &mut Vec<u8>, snapshot: bool) -> usize {
    bytes.clear();
    let mut written = 0;
    for i in 0..rows.len() {
        let mut row = rows[i];
        let mut base = [0; 3];
        if !snapshot {
            let pose = row.pack();
            if pose.near(&row.packed) {
                continue;
            }
            base = row.packed.position;
            row.packed = pose;
            rows[written] = row;
        }
        row.packed.write(row.id, base, bytes);
        written += 1;
    }
    written
}

#[cfg(not(target_arch = "wasm32"))]
pub fn encode_rows(words: &mut [u32], meta: &mut [u32], snapshot: bool) -> Vec<u8> {
    let mut bytes = Vec::new();
    if let (Ok(rows), Some(count)) = (bytemuck::try_cast_slice_mut(words), meta.first_mut()) {
        *count = encode(rows, &mut bytes, snapshot) as u32;
    }
    bytes
}

#[cfg(not(target_arch = "wasm32"))]
pub fn decode_rows(words: &mut [u32], bytes: &[u8]) -> i32 {
    let Ok(rows) = bytemuck::try_cast_slice_mut(words) else {
        return -1;
    };
    match decode(rows, bytes) {
        Ok(n) => n as i32,
        Err(e) => e as i32,
    }
}

// Reuse one batch per worker. The host copies results before another codec call.
thread_local! {
    static BATCH: RefCell<Batch> = RefCell::new(Batch::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn codec_rows(count: usize) -> *mut Row {
    BATCH.with_borrow_mut(|batch| {
        batch.rows.resize(count, Row::default());
        batch.rows.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn codec_input(len: usize) -> *mut u8 {
    BATCH.with_borrow_mut(|batch| {
        batch.bytes.resize(len, 0);
        batch.bytes.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn codec_encode(snapshot: bool) -> usize {
    BATCH.with_borrow_mut(|batch| batch.encode(snapshot))
}

#[unsafe(no_mangle)]
pub extern "C" fn codec_output() -> *const u8 {
    BATCH.with_borrow(|b| b.bytes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn codec_size() -> usize {
    BATCH.with_borrow(|b| b.bytes.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn codec_decode() -> isize {
    BATCH.with_borrow_mut(|b| match decode(&mut b.rows, &b.bytes) {
        Ok(n) => n as isize,
        Err(error) => error as isize,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_only_accumulated_changes_and_snapshots_the_transmitted_value() {
        let mut batch = Batch::default();
        batch.rows.push(Row {
            id: u32::MAX,
            position: [0.0004, 0., 0.],
            quaternion: [-1., 0., 0., 0.],
            ..Row::default()
        });
        assert_eq!(batch.encode(false), 0);
        batch.rows[0].position[0] = 0.0005;
        assert_eq!(batch.encode(false), 1);
        let mut row = [Row::default()];
        assert_eq!(decode(&mut row, &batch.bytes), Ok(batch.bytes.len()));
        assert_eq!(row[0].id, u32::MAX);
        assert_eq!(row[0].packed.position, [5, 0, 0]);
        assert_eq!(row[0].quaternion, [1., 0., 0., 0.]);
        batch.rows[0].position[0] = 0.0006;
        assert_eq!(batch.encode(false), 0);
        assert_eq!(batch.encode(true), 1);
        assert!(decode(&mut row, &batch.bytes).is_ok());
        assert_eq!(row[0].packed.position, [5, 0, 0]);
    }

    #[test]
    fn rejects_short_packets_invalid_indices_and_oversized_integers() {
        let mut row = [Row::default()];
        let mut bytes = [0; 11];
        assert_eq!(decode(&mut row, &bytes[..10]), Err(Invalid::Truncated));
        bytes[4] = 4;
        assert_eq!(decode(&mut row, &bytes), Err(Invalid::Rotation));
        assert_eq!(decode(&mut row, &[255; 11]), Err(Invalid::Varint));
    }
}
