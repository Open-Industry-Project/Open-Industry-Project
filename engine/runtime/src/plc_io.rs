//! Local PLC process images. Each bound row is (byte offset, WATCH_KIND, slot).
//! The caller keeps the arena and all columns alive for one synchronous transfer.

// Scalar codes match src/core/watchTable.ts. Text and wide integers stay with
// their port handlers, which preserve capacity and precision.
const BOOL: u32 = 0;
const I8: u32 = 1;
const U8: u32 = 2;
const I16: u32 = 3;
const U16: u32 = 4;
const I32: u32 = 5;
const U32: u32 = 6;
const F32: u32 = 7;
const F64: u32 = 8;

const INVALID: &str = "Invalid PLC process image";

/// Smallest contiguous span covering every modified slot. Keeping the two
/// bounds avoids a second buffer proportional to the number of ports.
#[derive(Clone, Copy)]
pub struct Changes {
    first: usize,
    end: usize,
}

impl Default for Changes {
    fn default() -> Self {
        Self {
            first: usize::MAX,
            end: 0,
        }
    }
}

impl Changes {
    #[inline]
    pub fn include(&mut self, slot: usize) {
        self.first = self.first.min(slot);
        self.end = self.end.max(slot + 1);
    }

    pub fn range(self) -> std::ops::Range<usize> {
        self.first.min(self.end)..self.end
    }
}

fn rows(plan: &[u32]) -> Result<&[[u32; 3]], &'static str> {
    let (rows, tail) = plan.as_chunks::<3>();
    if tail.is_empty() {
        Ok(rows)
    } else {
        Err(INVALID)
    }
}

// The typed engine rounds fractional inputs to even, then wraps to the
// declared width. A saturating float-to-int cast alone loses the low bits.
fn integer(x: f64) -> u32 {
    let n = x.round_ties_even();
    if n.abs() < (1_u64 << 63) as f64 {
        n as i64 as u32
    } else {
        (n % 4294967296.) as i64 as u32
    }
}

// A run may cover scalar declarations, one array, or a slice of either.
// Gaps and repeated destinations preserve binding order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Run {
    offset: u32,
    kind: u32,
    first: u32,
    count: u32,
}

impl Run {
    fn single([offset, kind, first]: [u32; 3]) -> Self {
        Self {
            offset,
            kind,
            first,
            count: 1,
        }
    }

    fn slots(self) -> Result<std::ops::Range<usize>, &'static str> {
        let first = self.first as usize;
        Ok(first..first.checked_add(self.count as usize).ok_or(INVALID)?)
    }

    fn store<const N: usize>(
        self,
        arena: &mut [u8],
        kinds: &[u8],
        values: &[f64],
        encode: impl Fn(f64) -> [u8; N],
    ) -> Result<(), &'static str> {
        let bytes = arena.get_mut(self.offset as usize..).ok_or(INVALID)?;
        let cells = bytes
            .as_chunks_mut::<N>()
            .0
            .get_mut(..values.len())
            .ok_or(INVALID)?;
        for ((dst, &kind), &x) in cells.iter_mut().zip(kinds).zip(values) {
            if kind != 0 {
                *dst = encode(x);
            }
        }
        Ok(())
    }

    #[inline]
    fn write(self, arena: &mut [u8], kinds: &[u8], values: &[f64]) -> Result<(), &'static str> {
        let slots = self.slots()?;
        let kinds = kinds.get(slots.clone()).ok_or(INVALID)?;
        let values = values.get(slots).ok_or(INVALID)?;
        match self.kind {
            BOOL => self.store(arena, kinds, values, |x| [u8::from(x != 0.)]),
            I8 | U8 => self.store(arena, kinds, values, |x| [integer(x) as u8]),
            I16 | U16 => self.store(arena, kinds, values, |x| (integer(x) as u16).to_le_bytes()),
            I32 | U32 => self.store(arena, kinds, values, |x| integer(x).to_le_bytes()),
            F32 => self.store(arena, kinds, values, |x| (x as f32).to_le_bytes()),
            F64 => self.store(arena, kinds, values, f64::to_le_bytes),
            _ => Err(INVALID),
        }
    }

    fn load<const N: usize>(
        self,
        arena: &[u8],
        previous: &mut [f64],
        changed: &mut Changes,
        decode: impl Fn([u8; N]) -> f64,
    ) -> Result<(), &'static str> {
        let bytes = arena.get(self.offset as usize..).ok_or(INVALID)?;
        let cells = bytes
            .as_chunks::<N>()
            .0
            .get(..previous.len())
            .ok_or(INVALID)?;
        // A dense transfer only needs two bounds. Decode the intervening
        // cells without testing each one again for a new minimum and maximum.
        let mut different =
            cells
                .iter()
                .zip(previous.iter())
                .enumerate()
                .filter_map(|(i, (&cell, &old))| {
                    let x = decode(cell);
                    // Match Object.is, including signed zero and NaNs.
                    (old.to_bits() != x.to_bits() && !(x.is_nan() && old.is_nan())).then_some(i)
                });
        if let Some(first) = different.next() {
            let last = different.next_back().unwrap_or(first);
            changed.include(self.first as usize + first);
            changed.include(self.first as usize + last);
            for (&cell, dst) in cells[first..=last].iter().zip(&mut previous[first..=last]) {
                *dst = decode(cell);
            }
        }
        Ok(())
    }

    #[inline]
    fn read(
        self,
        arena: &[u8],
        previous: &mut [f64],
        changed: &mut Changes,
    ) -> Result<(), &'static str> {
        let dst = previous.get_mut(self.slots()?).ok_or(INVALID)?;
        match self.kind {
            BOOL => self.load(arena, dst, changed, |b: [u8; 1]| {
                f64::from(u8::from(b[0] != 0))
            }),
            I8 => self.load(arena, dst, changed, |b| f64::from(i8::from_le_bytes(b))),
            U8 => self.load(arena, dst, changed, |b| f64::from(u8::from_le_bytes(b))),
            I16 => self.load(arena, dst, changed, |b| f64::from(i16::from_le_bytes(b))),
            U16 => self.load(arena, dst, changed, |b| f64::from(u16::from_le_bytes(b))),
            I32 => self.load(arena, dst, changed, |b| f64::from(i32::from_le_bytes(b))),
            U32 => self.load(arena, dst, changed, |b| f64::from(u32::from_le_bytes(b))),
            F32 => self.load(arena, dst, changed, |b| f64::from(f32::from_le_bytes(b))),
            F64 => self.load(arena, dst, changed, f64::from_le_bytes),
            _ => Err(INVALID),
        }
    }
}

/// Numeric ports in an immutable PLC layout. Resolve their byte width and
/// adjacent slots at binding so a large array needs a single transfer.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Plan(Vec<Run>);

impl Plan {
    pub fn bind(&mut self, offset: u32, kind: u32, slot: usize) -> Result<(), &'static str> {
        let width = match kind {
            BOOL | I8 | U8 => 1,
            I16 | U16 => 2,
            I32 | U32 | F32 => 4,
            F64 => 8,
            _ => return Err(INVALID),
        };
        let index = u32::try_from(slot).map_err(|_| INVALID)?;
        offset.checked_add(width).ok_or(INVALID)?;
        if let Some(run) = self.0.last_mut()
            && run.kind == kind
            && run.first.checked_add(run.count) == Some(index)
            && u64::from(run.offset) + u64::from(run.count) * u64::from(width) == u64::from(offset)
        {
            run.count = run.count.checked_add(1).ok_or(INVALID)?;
        } else {
            self.0.push(Run::single([offset, kind, index]));
        }
        Ok(())
    }

    /// Only numeric bus pins are bound here. Text cells have separate typed slots.
    pub fn inputs(
        &self,
        arena: &mut [u8],
        kinds: &[u8],
        values: &[f64],
    ) -> Result<(), &'static str> {
        if kinds.len() != values.len() {
            return Err(INVALID);
        }
        for &run in &self.0 {
            run.write(arena, kinds, values)?;
        }
        Ok(())
    }

    pub fn outputs(
        &self,
        arena: &[u8],
        previous: &mut [f64],
    ) -> Result<std::ops::Range<usize>, &'static str> {
        let mut changed = Changes::default();
        for &run in &self.0 {
            run.read(arena, previous, &mut changed)?;
        }
        Ok(changed.range())
    }
}

/// Apply each slot that has a writer, in binding order. A text source needs
/// the port's string conversion. Decline that scan before writing any inputs.
pub fn inputs(
    arena: &mut [u8],
    plan: &[u32],
    kinds: &[u8],
    values: &[f64],
) -> Result<bool, &'static str> {
    if kinds.len() != values.len() {
        return Err(INVALID);
    }
    let rows = rows(plan)?;
    for &[_, _, slot] in rows {
        match kinds.get(slot as usize) {
            Some(0..=2) => {}
            Some(3) => return Ok(false),
            _ => return Err(INVALID),
        }
    }
    for &row in rows {
        if kinds[row[2] as usize] != 0 {
            Run::single(row).write(arena, kinds, values)?;
        }
    }
    Ok(true)
}

/// Update the numeric output image for a borrowed process image.
pub fn outputs(arena: &[u8], plan: &[u32], previous: &mut [f64]) -> Result<bool, &'static str> {
    let mut changed = Changes::default();
    for &row in rows(plan)? {
        Run::single(row).read(arena, previous, &mut changed)?;
    }
    Ok(!changed.range().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adjacent_numeric_cells_form_one_checked_transfer_per_type() {
        let mut plan = Plan::default();
        let mut rows = Vec::new();
        let mut values = Vec::new();
        let mut kinds = Vec::new();
        let mut offset = 1;
        for (kind, width) in [
            (BOOL, 1),
            (I8, 1),
            (U8, 1),
            (I16, 2),
            (U16, 2),
            (I32, 4),
            (U32, 4),
            (F32, 4),
            (F64, 8),
        ] {
            for i in 0..1025 {
                let slot = values.len();
                plan.bind(offset, kind, slot).unwrap();
                rows.extend([offset, kind, slot as u32]);
                values.push(match i {
                    1 => -0.,
                    2 => f64::NAN,
                    3 => f64::INFINITY,
                    _ => (i - 513) as f64 * 127.5,
                });
                kinds.push(if i % 19 == 0 { 0 } else { 2 });
                offset += width;
            }
        }
        assert_eq!(plan.0.len(), 9);
        let mut expected = vec![29; offset as usize];
        let mut actual = expected.clone();
        assert!(inputs(&mut expected, &rows, &kinds, &values).unwrap());
        plan.inputs(&mut actual, &kinds, &values).unwrap();
        assert_eq!(actual, expected);
        let mut a = vec![0.; values.len()];
        let mut b = a.clone();
        assert!(outputs(&expected, &rows, &mut a).unwrap());
        assert!(!plan.outputs(&actual, &mut b).unwrap().is_empty());
        assert_eq!(
            a.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            b.iter().map(|x| x.to_bits()).collect::<Vec<_>>()
        );
        assert!(plan.outputs(&actual, &mut b).unwrap().is_empty());
        assert!(plan.inputs(&mut actual[1..], &kinds, &values).is_err());
        assert!(plan.inputs(&mut actual, &kinds, &values[1..]).is_err());
        assert!(plan.outputs(&actual[1..], &mut b).is_err());
        assert!(plan.outputs(&actual, &mut b[1..]).is_err());
        assert!(plan.bind(u32::MAX - 1, F32, 0).is_err());
        assert!(plan.bind(0, 9, 0).is_err());
    }

    #[test]
    fn repeated_offsets_and_interleaved_text_keep_their_binding_order() {
        let mut plan = Plan::default();
        for (slot, byte) in [(0, 3), (1, 3), (3, 4), (4, 5), (5, 1)] {
            plan.bind(byte, U8, slot).unwrap();
        }
        assert_eq!(plan.0.len(), 4);
        let mut bytes = [9; 6];
        let kinds = [1, 2, 3, 2, 0, 2];
        plan.inputs(&mut bytes, &kinds, &[1., 2., 3., 4., 5., 6.])
            .unwrap();
        assert_eq!(bytes, [9, 6, 9, 2, 4, 9]);
        let mut out = [42.; 6];
        assert_eq!(plan.outputs(&bytes, &mut out).unwrap(), 0..6);
        assert_eq!(out, [2., 2., 42., 4., 9., 6.]);
    }

    #[test]
    fn output_changes_follow_binding_slots_across_sparse_and_reversed_runs() {
        let mut plan = Plan::default();
        for i in 0..10_000 {
            plan.bind(i, BOOL, i as usize).unwrap();
        }
        plan.bind(10_000, I16, 10_003).unwrap();
        plan.bind(10_002, BOOL, 10_001).unwrap();
        let mut image = vec![0; 10_003];
        let mut values = vec![0.; 10_004];
        assert_eq!(plan.outputs(&image, &mut values).unwrap(), 0..0);
        image[135..9_503].fill(1);
        assert_eq!(plan.outputs(&image, &mut values).unwrap(), 135..9_503);
        assert!(values[135..9_503].iter().all(|&v| v == 1.));
        assert_eq!(values[134], 0.);
        assert_eq!(values[9_503], 0.);
        image.fill(0);
        assert_eq!(plan.outputs(&image, &mut values).unwrap(), 135..9_503);
        image[9_999] = 1;
        assert_eq!(plan.outputs(&image, &mut values).unwrap(), 9_999..10_000);
        image[10_000] = 42;
        image[10_002] = 1;
        assert_eq!(plan.outputs(&image, &mut values).unwrap(), 10_001..10_004);
        assert_eq!(values[10_003], 42.);
        image[0] = 1;
        image[10_001] = 1;
        assert_eq!(plan.outputs(&image, &mut values).unwrap(), 0..10_004);
        assert_eq!(plan.outputs(&image, &mut values).unwrap(), 0..0);
    }

    #[test]
    fn typed_rounding_wrapping_and_sign_extension() {
        let mut arena = [0; 32];
        let plan = [
            [0, BOOL, 0],
            [1, I8, 1],
            [2, U8, 2],
            [4, I16, 3],
            [6, U16, 4],
            [8, I32, 5],
            [12, U32, 6],
            [16, F32, 7],
            [24, F64, 8],
        ];
        let v = [-2., 254.5, -3.5, -5.5, 65537., 2147483648., -1., 1.1, -0.];
        assert!(inputs(&mut arena, plan.as_flattened(), &[2; 9], &v).unwrap());
        let mut out = [0.; 9];
        assert!(outputs(&arena, plan.as_flattened(), &mut out).unwrap());
        assert_eq!(
            out,
            [
                1.,
                -2.,
                252.,
                -6.,
                1.,
                -2147483648.,
                4294967295.,
                1.1_f32 as f64,
                -0.
            ]
        );
        assert!(out[8].is_sign_negative());
        assert!(!outputs(&arena, plan.as_flattened(), &mut out).unwrap());
        assert_eq!(integer((1_u64 << 63) as f64 + 2048.), 2048);
        assert_eq!(integer(f64::NAN), 0);
    }

    #[test]
    fn last_writer_wins_missing_holds_and_text_declines_whole_image() {
        let mut arena = [7; 2];
        let plan = [0, U8, 0, 0, U8, 1, 1, U8, 2];
        let values = [3., 4., 5.];
        assert!(!inputs(&mut arena, &plan, &[2, 2, 3], &values).unwrap());
        assert_eq!(arena, [7, 7]);
        assert!(inputs(&mut arena, &plan, &[2, 2, 0], &values).unwrap());
        assert_eq!(arena, [4, 7]);
    }

    #[test]
    fn signed_zero_nan_and_bad_layouts() {
        let mut out = [-0.];
        let plan = [0, F64, 0];
        assert!(outputs(&[0; 8], &plan, &mut out).unwrap());
        assert!(outputs(&f64::NAN.to_le_bytes(), &plan, &mut out).unwrap());
        assert!(!outputs(&(-f64::NAN).to_le_bytes(), &plan, &mut out).unwrap());
        assert!(outputs(&[0; 7], &plan, &mut out).is_err());
        assert!(outputs(&[0; 8], &plan[..2], &mut out).is_err());
        assert!(inputs(&mut [0; 7], &plan, &[2], &[1.]).is_err());
        assert!(inputs(&mut [0; 8], &plan, &[], &[]).is_err());
    }
}
