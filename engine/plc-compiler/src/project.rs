//! Register project definitions before scopes are resolved. A fatal conflict
//! stops registration. Program pin issues belong to the program body phase.
use crate::check::literals::integer_fits;
use crate::rules::{Scalar, TYPES};
use std::collections::HashMap;

const STRUCT: u32 = 1;
const RANGE: u32 = 2;
const ENUM: u32 = 3;
const ALIAS: u32 = 4;
const FB: u32 = 5;
const INTERFACE: u32 = 6;
const FUNCTION: u32 = 7;
const PROGRAM: u32 = 8;

fn integer(base: Scalar) -> bool {
    base.bits() || (base.number() && !matches!(base, Scalar::Real | Scalar::Lreal))
}

fn fits(words: &[u32], base: Scalar) -> bool {
    let [sign, lo, hi] = *words else { return false };
    let n = i128::from(lo) | (i128::from(hi) << 32);
    // Sign 2 denotes an integer whose magnitude exceeds u64.
    sign < 2 && integer_fits(if sign == 0 { n } else { -n }, base)
}

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    register(input).unwrap_or_default()
}

// One record per definition, in the checker's diagnostic order. Names are
// case-folded ids. Indices in diagnostics refer to the original declaration.
fn register(input: &[u32]) -> Option<Vec<u32>> {
    let (&configured, mut tail) = input.split_first()?;
    let mut names = HashMap::new();
    let mut members = HashMap::new();
    let mut fields = HashMap::new();
    let mut at = 0;
    let mut programs = 0;
    let mut result = vec![0, 0];
    while !tail.is_empty() {
        let &[kind, name, ref rest @ ..] = tail else {
            return None;
        };
        tail = rest;
        if let Some((previous, index)) = names.insert(name, (kind, at)) {
            // A subrange and an enumeration have separate lookup rules.
            if kind != ENUM || previous != RANGE {
                return Some(vec![1, at, index, u32::from(kind > ALIAS)]);
            }
        }
        match kind {
            STRUCT => {
                let (&n, data) = tail.split_first()?;
                let (keys, next) = data.split_at_checked(n as usize)?;
                tail = next;
                fields.clear();
                for (i, &key) in keys.iter().enumerate() {
                    if let Some(before) = fields.insert(key, i as u32) {
                        return Some(vec![2, at, i as u32, before]);
                    }
                }
            }
            RANGE => {
                let (&base, data) = tail.split_first()?;
                let t = *TYPES.get(base as usize)?;
                if !integer(t) {
                    return Some(vec![3, at]);
                }
                let (bounds, next) = data.split_at_checked(6)?;
                tail = next;
                if !fits(&bounds[..3], t) || !fits(&bounds[3..], t) {
                    return Some(vec![4, at]);
                }
            }
            ENUM => {
                let &[base, qualified, count, ref data @ ..] = tail else {
                    return None;
                };
                let (entries, next) = data.split_at_checked((count as usize).checked_mul(4)?)?;
                tail = next;
                let rows = entries.as_chunks::<4>().0;
                if base != u32::MAX {
                    if !integer(*TYPES.get(base as usize)?) {
                        return Some(vec![5, at]);
                    }
                    if let Some(i) = rows.iter().position(|row| !fits(&row[1..], Scalar::Int)) {
                        return Some(vec![6, at, i as u32]);
                    }
                }
                if qualified == 0 {
                    for (i, row) in rows.iter().enumerate() {
                        if let Some(before) = members.insert(row[0], at) {
                            return Some(vec![7, at, i as u32, before]);
                        }
                    }
                }
            }
            ALIAS | FB | INTERFACE | FUNCTION => {}
            PROGRAM => {
                let (&n, data) = tail.split_first()?;
                let (flags, next) = data.split_at_checked(n as usize)?;
                tail = next;
                // A configured in-out borrows its global's value and retention.
                for (i, &flags) in flags.iter().enumerate() {
                    if flags & 1 != 0 && (configured == 0 || flags != 1) {
                        result.extend([programs, i as u32, configured]);
                    }
                }
                programs += 1;
            }
            _ => return None,
        }
        at += 1;
    }
    if configured == 0 {
        // Anonymous body, single implicit instance, or missing configuration.
        result[1] = programs.min(2);
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn namespace_conflicts_keep_both_locations() {
        assert_eq!(plan(&[0, STRUCT, 1, 2, 5, 5]), [2, 0, 1, 0]);
        assert_eq!(plan(&[0, FB, 1, FUNCTION, 1]), [1, 1, 0, 1]);
        let mut rows = vec![
            0,
            ENUM,
            1,
            u32::MAX,
            0,
            1,
            9,
            0,
            1,
            0,
            ENUM,
            2,
            u32::MAX,
            0,
            1,
            9,
            0,
            3,
            0,
        ];
        assert_eq!(plan(&rows), [7, 1, 0, 0]);
        rows[4] = 1;
        assert_eq!(plan(&rows), [0, 0]);
        rows[12] = Scalar::Bool as u32;
        assert_eq!(plan(&rows), [5, 1]);
        assert!(plan(&[0, PROGRAM, 2, u32::MAX]).is_empty());
    }

    #[test]
    fn exact_bounds_and_program_storage() {
        let mut values = [
            0,
            RANGE,
            1,
            Scalar::Ulint as u32,
            0,
            0,
            0,
            0,
            u32::MAX,
            u32::MAX,
        ];
        assert_eq!(plan(&values), [0, 0]);
        values[3] = Scalar::Lint as u32;
        assert_eq!(plan(&values), [4, 0]);
        assert_eq!(plan(&[0, PROGRAM, 1, 1, 1]), [0, 1, 0, 0, 0]);
        assert_eq!(plan(&[1, PROGRAM, 1, 2, 1, 3]), [0, 0, 0, 1, 1]);
        assert_eq!(plan(&[0, PROGRAM, 1, 0, PROGRAM, 2, 0]), [0, 2]);
    }
}
