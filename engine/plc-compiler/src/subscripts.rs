//! Index compatibility and partial access. The host still infers each
//! operand in source order so the first bad subscript has its own span.
use crate::rules::{Scalar, TYPES};
use Scalar::*;

fn width(t: Scalar) -> u32 {
    match t {
        Sint | Usint | Byte => 8,
        Int | Uint | Word => 16,
        Dint | Udint | Dword => 32,
        Lint | Ulint | Lword => 64,
        _ => 0,
    }
}

const fn index_mask() -> u32 {
    // Ordinary subscripts and LOWER_BOUND's dimension argument have
    // different rules in this engine. Preserve both for imported programs.
    ((1u32 << TYPES.len()) - 1) & !((1 << Bool as u32) | (1 << Real as u32) | (1 << Lreal as u32))
}

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    match *input {
        [0, rank, used] => vec![u32::from(rank == used), index_mask()],
        [1, scalar, index, part] => {
            let Some(&t) = TYPES.get(scalar as usize) else {
                return Vec::new();
            };
            let result = match part {
                1 => Bool,
                8 => Byte,
                16 => Word,
                32 => Dword,
                _ => return Vec::new(),
            };
            let bits = width(t);
            let status = if bits == 0 {
                2
            } else if part != 1 && (!t.bits() || bits <= part) {
                3
            } else if index >= bits / part {
                4
            } else {
                1
            };
            vec![status, bits / part, result as u32]
        }
        [2, scalar, rank, dimension] => {
            let Some(&t) = TYPES.get(scalar as usize) else {
                return Vec::new();
            };
            vec![if width(t) == 0 {
                2
            } else if !(1..=rank).contains(&dimension) {
                3
            } else {
                1
            }]
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dimensions_and_partial_access() {
        assert_eq!(plan(&[0, 2, 1])[0], 0);
        assert_eq!(plan(&[0, 2, 2])[1] & (1 << Real as u32), 0);
        assert_eq!(plan(&[1, Lword as u32, 1, 32]), [1, 2, Dword as u32]);
        assert_eq!(plan(&[1, Lword as u32, 2, 32])[0], 4);
        assert_eq!(plan(&[1, Int as u32, 0, 8])[0], 3);
        assert_eq!(plan(&[1, Bool as u32, 0, 1])[0], 2);
        assert_eq!(plan(&[2, Dint as u32, 2, 0]), [3]);
        assert_eq!(plan(&[2, Dint as u32, 2, 2]), [1]);
        assert!(plan(&[1, u32::MAX, 0, 0]).is_empty());
    }
}
