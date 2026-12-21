//! Exact IEC type identity and parameter compatibility. Names are interned
//! within one request. A malformed packet declines to the host checker.

const OK: u32 = 1;
const TYPE: u32 = 2;
const BOUNDS: u32 = 3;
const RANGE: u32 = 4;
const CAPACITY: u32 = 5;
const OUTPUT: u32 = 6;
const TEMPORARY: u32 = 7;

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    if let [3, graph @ ..] = input {
        return ancestors(graph).unwrap_or_default();
    }
    check(input).into_iter().collect()
}

fn check(input: &[u32]) -> Option<u32> {
    let status = match input {
        [0, pair @ ..] => {
            let (a, b) = split(pair)?;
            identity(a, b)?
        }
        [1, open, from_range, to_range, from_cap, to_cap, pair @ ..] => {
            let (a, b) = split(pair)?;
            if *open == 1 {
                let (Some(actual), Some(formal)) = (array(a), array(b)) else {
                    return Some(TYPE);
                };
                if actual.dims.len() != formal.dims.len()
                    || actual.capacity != formal.capacity
                    || !identity(actual.elem, formal.elem)?
                {
                    return Some(TYPE);
                }
                for &[lo, lo_hi, hi, hi_hi] in actual.dims {
                    if signed(lo, lo_hi) < i64::from(i32::MIN)
                        || signed(hi, hi_hi) > i64::from(i32::MAX)
                    {
                        return Some(BOUNDS);
                    }
                }
            } else if !identity(a, b)? {
                return Some(TYPE);
            }
            if from_range != to_range {
                return Some(RANGE);
            }
            if from_cap != to_cap {
                return Some(CAPACITY);
            }
            true
        }
        [2, pair @ ..] => {
            let (a, b) = split(pair)?;
            signature(a, b)?
        }
        [
            4,
            lasting,
            output,
            temporary,
            derived,
            from_cap,
            to_cap,
            pair @ ..,
        ] => {
            if *lasting != 0 {
                if *output != 0 {
                    return Some(OUTPUT);
                }
                if *temporary != 0 {
                    return Some(TEMPORARY);
                }
            }
            let (a, b) = split(pair)?;
            // Only the outer referent can be covariant. A REF_TO REF_TO
            // must preserve its inner type because the pointer is writable.
            let valid = match (a, b) {
                ([4, _], [4, _]) => *derived == 1,
                _ => identity(a, b)?,
            };
            if valid && from_cap != to_cap {
                return Some(CAPACITY);
            }
            valid
        }
        _ => return None,
    };
    Some(if status { OK } else { TYPE })
}

fn split(input: &[u32]) -> Option<(&[u32], &[u32])> {
    let (&size, rest) = input.split_first()?;
    rest.split_at_checked(size as usize)
}

fn signed(low: u32, high: u32) -> i64 {
    (i64::from(high) << 32) | i64::from(low)
}

struct Array<'a> {
    variable: u32,
    capacity: u32,
    dims: &'a [[u32; 4]],
    elem: &'a [u32],
}

fn array(input: &[u32]) -> Option<Array<'_>> {
    let [7, variable, capacity, rank, rest @ ..] = input else {
        return None;
    };
    let (dims, elem) = rest.split_at_checked((*rank as usize).checked_mul(4)?)?;
    Some(Array {
        variable: *variable,
        capacity: *capacity,
        dims: dims.as_chunks().0,
        elem,
    })
}

// Scalars, enumerations, structures, blocks, interfaces and named arrays
// have nominal identity. Anonymous arrays retain each inclusive bound.
fn identity(mut a: &[u32], mut b: &[u32]) -> Option<bool> {
    loop {
        match (a, b) {
            ([1..=5 | 8, _], [1..=5 | 8, _]) => return Some(a == b),
            ([6, cap_a, ta @ ..], [6, cap_b, tb @ ..]) if cap_a == cap_b => {
                a = ta;
                b = tb;
            }
            ([7, ..], [7, ..]) => {
                let left = array(a)?;
                let right = array(b)?;
                if left.variable != right.variable
                    || left.capacity != right.capacity
                    || left.dims != right.dims
                {
                    return Some(false);
                }
                a = left.elem;
                b = right.elem;
            }
            ([], _) | (_, []) => return None,
            _ => return Some(false),
        }
    }
}

// One ordered record for the return value and each non-local parameter.
fn signature(mut a: &[u32], mut b: &[u32]) -> Option<bool> {
    while !a.is_empty() && !b.is_empty() {
        let (left, ta) = a.split_at_checked(4)?;
        let (right, tb) = b.split_at_checked(4)?;
        if left != right {
            return Some(false);
        }
        let (first, next_a) = split(ta)?;
        let (second, next_b) = split(tb)?;
        if !(first.is_empty() && second.is_empty()) && !identity(first, second)? {
            return Some(false);
        }
        a = next_a;
        b = next_b;
    }
    Some(a.is_empty() && b.is_empty())
}

// The validated EXTENDS and IMPLEMENTS graph has only parents. Return the
// transitive ancestors once for every subsequent access or binding check.
fn ancestors(mut input: &[u32]) -> Option<Vec<u32>> {
    let mut edges = Vec::new();
    while !input.is_empty() {
        let (parents, tail) = split(input)?;
        edges.push(parents);
        input = tail;
    }
    let mut visits = vec![usize::MAX; edges.len()];
    let mut todo = Vec::new();
    let mut out = vec![1];
    for (i, parents) in edges.iter().enumerate() {
        let count = out.len();
        out.push(0);
        todo.extend_from_slice(parents);
        while let Some(next) = todo.pop() {
            let j = next as usize;
            if j == i || out.len() > 131_072 {
                return None;
            }
            if std::mem::replace(visits.get_mut(j)?, i) == i {
                continue;
            }
            out.push(next);
            todo.extend_from_slice(edges[j]);
        }
        out[count] = (out.len() - count - 1) as u32;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nominal_identity_references_and_inheritance() {
        assert_eq!(plan(&[0, 2, 3, 8, 3, 8]), [OK]);
        assert_eq!(plan(&[0, 2, 3, 8, 4, 8]), [TYPE]);
        assert_eq!(plan(&[0, 4, 6, 40, 1, 4, 6, 80, 1, 4]), [TYPE]);
        assert_eq!(plan(&[4, 1, 0, 1, 0, 0, 0, 2, 4, 2, 4, 3]), [TEMPORARY]);
        assert_eq!(plan(&[4, 1, 0, 0, 1, 0, 0, 2, 4, 2, 4, 3]), [OK]);
        assert_eq!(plan(&[3, 0, 1, 0, 1, 1]), [1, 0, 1, 0, 2, 1, 0]);
        assert!(plan(&[3, 1, 0]).is_empty());
    }

    #[test]
    fn open_arrays_are_checked_by_rank_and_element() {
        let mut packet = vec![1, 1, 0, 0, 0, 0, 10];
        packet.extend([7, 0, 0, 1, u32::MAX, u32::MAX, 15, 0, 3, 7]);
        packet.extend([7, 1, 0, 1, 0, 0, u32::MAX, u32::MAX, 3, 7]);
        assert_eq!(plan(&packet), [OK]);
        packet[14] = 1;
        assert_eq!(plan(&packet), [BOUNDS]);
        packet[16] = 3;
        assert_eq!(plan(&packet), [TYPE]);
        assert!(plan(&[0, u32::MAX]).is_empty());
    }
}
