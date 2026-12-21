//! Physical layouts of typed controller storage. Only sizes, alignments and
//! extents identify a shape. No name, declaration, address or value is cached.
use crate::rules::{Scalar, TYPES};
use std::{cell::RefCell, collections::HashMap};

const NO_CAPACITY: u32 = u32::MAX;
pub(crate) const REGION_ALIGN: u32 = 8;

fn scalar(ty: Scalar, capacity: u32) -> Option<[u32; 3]> {
    use Scalar::*;
    let bytes = match ty {
        Bool | Sint | Usint | Byte => 1,
        Int | Uint | Word => 2,
        Dint | Udint | Dword | Real => 4,
        Lint | Ulint | Lword | Lreal | Time | Date | Tod | Dt | Ltime | Ldate | Ltod | Ldt => 8,
        String | Wstring | Ustring | Char | Wchar | Uchar => {
            let n = match ty {
                Char | Wchar => 1,
                Uchar => 4,
                _ => capacity,
            };
            // A u16 length followed by UTF-16 code units.
            return (n <= u16::MAX as u32).then(|| [2 + 2 * n, 2, n]);
        }
    };
    Some([bytes, bytes, NO_CAPACITY])
}

fn align(offset: u32, width: u32) -> Option<u32> {
    if !matches!(width, 1 | 2 | 4 | 8) {
        return None;
    }
    offset.checked_next_multiple_of(width)
}

fn record(data: &[u32]) -> Option<Vec<u32>> {
    let (fields, tail) = data.as_chunks::<2>();
    if !tail.is_empty() {
        return None;
    }
    let mut result = vec![0, 1];
    let mut end = 0;
    for &[size, width] in fields {
        let offset = align(end, width)?;
        result.push(offset);
        end = offset.checked_add(size)?;
        result[1] = result[1].max(width);
    }
    result[0] = align(end, result[1])?;
    Some(result)
}

fn array(size: u32, width: u32, extents: &[u32]) -> Option<Vec<u32>> {
    if extents.is_empty() || extents.contains(&0) {
        return None;
    }
    let mut result = vec![0; 2 + extents.len()];
    let mut stride = align(size, width)?;
    for (i, &extent) in extents.iter().enumerate().rev() {
        result[i + 2] = stride;
        stride = stride.checked_mul(extent)?;
    }
    result[0] = stride;
    result[1] = width;
    Some(result)
}

// A class tag precedes the inherited fields. Aggregate in-outs use one
// address followed by private storage until the first binding. An open
// array instead owns one descriptor with its bounds supplied by the caller.
// The result maps each physical slot to (declaration index, storage kind).
fn fields(in_out: bool, classed: bool, declarations: &[u32]) -> Option<Vec<u32>> {
    let mut out = vec![0];
    if classed {
        out.extend([0, 1]);
    }
    for (i, &decl) in declarations.iter().enumerate() {
        let index = i as u32;
        let kind = decl & 7;
        if decl & 8 == 0 || matches!(kind, 5 | 6) {
            out.extend([index, 0]);
        } else if !in_out {
            return Some(vec![1]);
        } else {
            match kind {
                0 => out.extend([index, 0]),
                1 | 3 => out.extend([index, 2, index, 3]),
                2 => out.extend([index, 4]),
                4 => return Some(vec![2]),
                _ => return None,
            }
        }
    }
    Some(out)
}

fn shape(input: &[u32]) -> Option<Vec<u32>> {
    match *input {
        [2, ref fields @ ..] => record(fields),
        [3, size, width, ref extents @ ..] => array(size, width, extents),
        // An open array holds an address and (lower, upper, stride) per dimension.
        [4, rank] if rank != 0 => Some(vec![rank.checked_mul(12)?.checked_add(4)?, 4]),
        [8, in_out, classed, ref declarations @ ..] => {
            fields(in_out != 0, classed != 0, declarations)
        }
        _ => None,
    }
}

#[derive(Default)]
struct Shapes {
    entries: HashMap<Box<[u32]>, Box<[u32]>>,
    words: usize,
}

impl Shapes {
    fn get(&mut self, input: &[u32]) -> Option<Vec<u32>> {
        if let Some(plan) = self.entries.get(input) {
            return Some(plan.to_vec());
        }
        let plan = shape(input)?;
        let words = input.len() + plan.len();
        const MAX_WORDS: usize = 256 * 1024;
        if words <= MAX_WORDS {
            if self.entries.len() >= 4096 || self.words + words > MAX_WORDS {
                self.entries.clear();
                self.words = 0;
            }
            self.entries.insert(input.into(), plan.as_slice().into());
            self.words += words;
        }
        Some(plan)
    }
}

thread_local! {
    static SHAPES: RefCell<Shapes> = RefCell::new(Shapes::default());
}

fn checked(input: &[u32]) -> Option<Vec<u32>> {
    match *input {
        [0, default] => {
            let mut table = Vec::with_capacity(3 * TYPES.len());
            for ty in TYPES {
                table.extend(scalar(ty, default)?);
            }
            Some(table)
        }
        [1, id, capacity] => Some(scalar(*TYPES.get(id as usize)?, capacity)?.to_vec()),
        [2..=4 | 8, ..] => SHAPES.with_borrow_mut(|cache| cache.get(input)),
        [5, next, bytes] => {
            let base = align(next, REGION_ALIGN)?;
            Some(vec![base, base.checked_add(bytes)?])
        }
        [6, depth, ref sizes @ ..] => {
            let frame = align(sizes.iter().copied().max().unwrap_or(0), REGION_ALIGN)?;
            Some(vec![frame, frame.checked_mul(depth)?])
        }
        // The compiler benchmark also exercises the uncached path.
        [7, ref data @ ..] => shape(data),
        _ => None,
    }
}

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    checked(input).unwrap_or_default()
}

/// Checks that every field in a record is aligned, fits within `size`,
/// does not exceed `record_align`, and never overlaps another field.
pub(crate) fn verify_record(size: u32, record_align: u32, fields: &[(u32, u32, u32)]) -> bool {
    if !matches!(record_align, 1 | 2 | 4 | 8) || !size.is_multiple_of(record_align) {
        return false;
    }
    let mut prev_end = 0u32;
    for &(offset, field_size, field_align) in fields {
        if !matches!(field_align, 1 | 2 | 4 | 8) || field_align > record_align {
            return false;
        }
        if offset % field_align != 0 || offset < prev_end {
            return false;
        }
        let Some(end) = offset.checked_add(field_size) else {
            return false;
        };
        if end > size {
            return false;
        }
        prev_end = end;
    }
    true
}

/// Checks that arena regions stay past the guard prefix, respect region
/// alignment, fit within `total`, and never overlap each other.
pub(crate) fn verify_regions(guard: u32, regions: &[(u32, u32)], total: u32) -> bool {
    let mut prev_end = guard;
    for &(base, size) in regions {
        if base < prev_end || base % REGION_ALIGN != 0 {
            return false;
        }
        let Some(end) = base.checked_add(size) else {
            return false;
        };
        if end > total {
            return false;
        }
        prev_end = end;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alignments_tail_padding_and_nested_strides() {
        assert_eq!(plan(&[2]), [0, 1]);
        assert_eq!(plan(&[2, 1, 1, 8, 8, 2, 2]), [24, 8, 0, 8, 16]);
        assert_eq!(plan(&[3, 24, 8, 2, 4]), [192, 8, 96, 24]);
        assert_eq!(plan(&[4, 3]), [40, 4]);
        assert_eq!(plan(&[5, 11, 13]), [16, 29]);
        assert_eq!(plan(&[6, 32, 9, 2, 7]), [16, 512]);
    }

    #[test]
    fn physical_fields_keep_declared_order_and_insert_private_storage() {
        assert_eq!(
            plan(&[8, 1, 1, 8, 9, 10, 11, 13]),
            [0, 0, 1, 0, 0, 1, 2, 1, 3, 2, 4, 3, 2, 3, 3, 4, 0]
        );
        assert_eq!(plan(&[8, 0, 0, 8]), [1]);
        assert_eq!(plan(&[8, 1, 0, 12]), [2]);
    }

    #[test]
    fn exact_physical_keys_and_independent_results() {
        let mut cache = Shapes::default();
        let packet = [2, 1, 1, 4, 4];
        let mut first = cache.get(&packet).unwrap();
        first[0] = 0;
        assert_eq!(cache.get(&packet).unwrap(), [8, 4, 0, 4]);
        assert_eq!(cache.entries.len(), 1);
        assert_eq!(cache.get(&[2, 1, 1, 4, 2]).unwrap(), [6, 2, 0, 2]);
        assert_eq!(cache.entries.len(), 2);
    }

    #[test]
    fn rejects_bad_alignment_and_overflow_without_partial_offsets() {
        for input in [
            &[2, 1][..],
            &[2, 1, 3],
            &[2, u32::MAX, 8],
            &[3, 4, 4, 0],
            &[3, 8, 8, 65536, 65536],
            &[4, u32::MAX],
            &[5, u32::MAX, 4],
            &[6, u32::MAX, 16],
        ] {
            assert!(plan(input).is_empty());
        }
    }

    #[test]
    fn verify_record_and_regions_catch_overlap_and_misalignment() {
        assert!(verify_record(24, 8, &[(0, 1, 1), (8, 8, 8), (16, 2, 2)]));
        // Overlapping fields
        assert!(!verify_record(16, 8, &[(0, 8, 8), (4, 4, 4)]));
        // Misaligned field offset
        assert!(!verify_record(16, 4, &[(2, 4, 4)]));
        // Field exceeds record size
        assert!(!verify_record(8, 4, &[(4, 8, 4)]));
        // Unaligned record tail
        assert!(!verify_record(10, 4, &[(0, 4, 4)]));

        assert!(verify_regions(8, &[(8, 12), (24, 16)], 40));
        // Encroaches on guard prefix
        assert!(!verify_regions(8, &[(0, 8)], 16));
        // Misaligned region base
        assert!(!verify_regions(8, &[(12, 4)], 16));
        // Overlapping regions
        assert!(!verify_regions(8, &[(8, 16), (16, 8)], 32));
        // Region past arena end
        assert!(!verify_regions(8, &[(8, 24)], 24));
    }
}
