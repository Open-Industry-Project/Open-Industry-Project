//! Postfix declaration expressions. Operands have already been bound to
//! preceding global or local constants. A wider intermediate asks the host
//! for exact BigInt evaluation, even if the final result would fit.
use crate::rules::{Scalar, TYPES};

const SAFE: i128 = (1 << 53) - 1;

fn value(words: &[u32]) -> Option<i128> {
    let &[sign, lo, hi] = words else { return None };
    let magnitude = (i128::from(hi) << 32) | i128::from(lo);
    match sign {
        0 => Some(magnitude),
        1 => Some(-magnitude),
        _ => None,
    }
}

fn write(out: &mut Vec<u32>, n: i128) {
    let bits = n.unsigned_abs();
    out.extend([u32::from(n < 0), bits as u32, (bits >> 32) as u32]);
}

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    fold(input).unwrap_or_default()
}

fn fold(input: &[u32]) -> Option<Vec<u32>> {
    let (&mode, mut code) = input.split_first()?;
    let range = if mode == 3 {
        let (bounds, tail) = code.split_at_checked(6)?;
        code = tail;
        Some((value(&bounds[..3])?, value(&bounds[3..])?))
    } else {
        None
    };
    let mut stack = Vec::<i128>::new();
    let mut node = 0;
    while let Some((&op, tail)) = code.split_first() {
        code = tail;
        let result = match op {
            0 => {
                let (literal, rest) = code.split_at_checked(4)?;
                code = rest;
                let t = *TYPES.get(literal[0] as usize)?;
                if !t.bits() && (!t.number() || matches!(t, Scalar::Real | Scalar::Lreal)) {
                    return Some(vec![3, node]);
                }
                value(&literal[1..])?
            }
            1 | 2 => return Some(vec![op + 1, node]),
            3 => stack.pop()?,
            4 => stack.pop()?.checked_neg()?,
            5..=9 => {
                let b = stack.pop()?;
                let a = stack.pop()?;
                if (op == 8 || op == 9) && b == 0 {
                    return Some(vec![4, node]);
                }
                match op {
                    5 => a.checked_add(b)?,
                    6 => a.checked_sub(b)?,
                    7 => a.checked_mul(b)?,
                    8 => a.checked_div(b)?,
                    _ => a.checked_rem(b)?,
                }
            }
            10 => {
                if !(-SAFE..=SAFE).contains(stack.last()?) {
                    return Some(vec![5, node.checked_sub(1)?]);
                }
                continue;
            }
            _ => return None,
        };
        stack.push(result);
        node += 1;
    }
    let n = stack.pop()?;
    let mut out = vec![1];
    match mode {
        0 if !(-(1i128 << 63)..(1i128 << 64)).contains(&n) => return Some(vec![8]),
        0 => (),
        1 => {
            let lo = stack.pop()?;
            if !(-SAFE..=SAFE).contains(&lo) || !(-SAFE..=SAFE).contains(&n) {
                return None;
            }
            if lo > n {
                out[0] = 9;
            }
            write(&mut out, lo);
        }
        2 if !(-SAFE..=SAFE).contains(&n) => return Some(vec![5, node - 1]),
        2 if n <= 0 => return Some(vec![6]),
        2 => (),
        3 => {
            let (lo, hi) = range?;
            return Some(vec![if (lo..=hi).contains(&n) { 1 } else { 7 }]);
        }
        _ => return None,
    }
    write(&mut out, n);
    stack.is_empty().then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_signed_math_and_errors() {
        let mut words = vec![0, 0, 2, 1, 11, 0, 0, 2, 0, 3, 0, 8];
        assert_eq!(plan(&words), [1, 1, 3, 0]);
        words[11] = 9;
        assert_eq!(plan(&words), [1, 1, 2, 0]);
        words[9] = 0;
        assert_eq!(plan(&words), [4, 2]);
        assert_eq!(plan(&[1, 0, 2, 0, 0, 1 << 21, 10]), [5, 0]);
        assert_eq!(plan(&[2, 0, 2, 1, 1, 0]), [6]);
        assert_eq!(plan(&[3, 1, 1, 0, 0, 3, 0, 0, 2, 0, 4, 0]), [7]);
        let max = [0, 8, 0, u32::MAX, u32::MAX];
        let overflow = [vec![0], max.to_vec(), max.to_vec(), vec![7]].concat();
        assert!(plan(&overflow).is_empty());
    }
}
