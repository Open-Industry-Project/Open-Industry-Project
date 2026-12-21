//! Contextual numeric literals. The host sends postfix operators and either
//! a compact integer or two words containing an f64 or exact u64.
use super::{LITERAL, NEG, NOT, OP, POS, REAL_LITERAL};
use crate::rules::Scalar::{self, *};

const NUMBER: u32 = 48;
const REAL: u32 = 49;
const BIG: u32 = 50;

pub(crate) fn integer_fits(value: i128, target: Scalar) -> bool {
    match target {
        Sint => i8::try_from(value).is_ok(),
        Int => i16::try_from(value).is_ok(),
        Dint => i32::try_from(value).is_ok(),
        Lint => i64::try_from(value).is_ok(),
        Usint | Byte => u8::try_from(value).is_ok(),
        Uint | Word => u16::try_from(value).is_ok(),
        Udint | Dword => u32::try_from(value).is_ok(),
        Ulint | Lword => u64::try_from(value).is_ok(),
        Real | Lreal => true,
        _ => false,
    }
}

// Narrow targets use binary64 folding. For 64-bit targets preserve whole
// numbers exactly. A product beyond i128 needs the arbitrary precision path.
#[derive(Clone, Copy)]
struct Value {
    number: f64,
    exact: Option<i128>,
}

impl Value {
    fn fits(self, target: Scalar) -> Option<bool> {
        if matches!(target, Lint | Ulint | Lword) {
            self.exact.map(|n| integer_fits(n, target))
        } else if self.number.is_nan() {
            None
        } else {
            Some(self.number.fract() == 0.0 && integer_fits(self.number as i128, target))
        }
    }
}

/// A width-dependent operation (NOT, division, comparison) prevents a fold.
/// Then each leaf must fit separately. A negated minimum can still fit when
/// its positive magnitude would exceed the target.
pub(crate) fn fits(mut code: &[u32], target: Scalar) -> Option<bool> {
    if matches!(target, Real | Lreal) {
        return Some(true);
    }
    if let [word] = code
        && word & LITERAL != 0
    {
        return Some(integer_fits(i128::from(word & !LITERAL), target));
    }
    let wide = matches!(target, Lint | Ulint | Lword);
    let mut stack: Vec<Value> = Vec::new();
    let mut leaves_fit = true;
    while let Some((&word, tail)) = code.split_first() {
        code = tail;
        if word == REAL_LITERAL {
            // A batch has only the literal's type. Recover its value from
            // the syntax tree when an integer context needs to inspect it.
            return None;
        }
        if word & LITERAL != 0 || matches!(word, NUMBER | REAL | BIG) {
            let value = if word & LITERAL != 0 {
                let n = word & !LITERAL;
                Value {
                    number: f64::from(n),
                    exact: Some(i128::from(n)),
                }
            } else {
                let &[low, high, ref rest @ ..] = code else {
                    return None;
                };
                code = rest;
                let bits = u64::from(low) | (u64::from(high) << 32);
                if word == BIG {
                    if !wide {
                        return Some(false);
                    }
                    Value {
                        number: bits as f64,
                        exact: Some(i128::from(bits)),
                    }
                } else {
                    let n = f64::from_bits(bits);
                    let exact = (word == NUMBER && n.fract() == 0.0).then_some(n as i128);
                    Value { number: n, exact }
                }
            };
            leaves_fit &= value.fits(target).unwrap_or(false);
            stack.push(value);
        } else if matches!(word, POS | NEG | NOT) {
            let top = stack.last_mut()?;
            if word == NEG {
                top.number = -top.number;
                if let Some(n) = top.exact {
                    top.exact = Some(n.checked_neg()?);
                }
            } else if word == NOT {
                *top = Value {
                    number: f64::NAN,
                    exact: None,
                };
            }
        } else {
            let op = word.checked_sub(OP)?;
            let b = stack.pop()?;
            let a = stack.last_mut()?;
            a.number = match op {
                2 => a.number + b.number,
                3 => a.number - b.number,
                4 => a.number * b.number,
                0 | 1 | 5 | 6 => f64::NAN,
                _ => return None,
            };
            a.exact = match (a.exact, b.exact, op) {
                (Some(x), Some(y), 2) => Some(x.checked_add(y)?),
                (Some(x), Some(y), 3) => Some(x.checked_sub(y)?),
                (Some(x), Some(y), 4) => Some(x.checked_mul(y)?),
                _ => None,
            };
        }
    }
    let [result] = stack.as_slice() else {
        return None;
    };
    Some(result.fits(target).unwrap_or(leaves_fit))
}

pub(super) fn character(target: Scalar, point: u32, units: u32) -> bool {
    let Some(c) = char::from_u32(point) else {
        return false;
    };
    c.len_utf16() as u32 == units
        && match target {
            Char => point <= 255,
            Wchar => point <= 65535,
            Uchar => true,
            _ => false,
        }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn width_and_fold() {
        let magnitude = [BIG, 0, 1 << 31];
        assert_eq!(fits(&magnitude, Lint), Some(false));
        assert_eq!(fits(&[BIG, 0, 1 << 31, NEG], Lint), Some(true));
        assert_eq!(
            fits(&[BIG, u32::MAX, u32::MAX, LITERAL | 1, OP + 2], Ulint),
            Some(false)
        );
        assert_eq!(fits(&[LITERAL | 128, NEG], Sint), Some(true));
        assert_eq!(fits(&[LITERAL | 256, NOT], Byte), Some(false));
        assert_eq!(
            fits(&[LITERAL | 128, LITERAL | 1, OP + 3], Sint),
            Some(true)
        );
        assert_eq!(fits(&[LITERAL | 1, LITERAL | 1, OP + 5], Sint), Some(true));
        assert_eq!(fits(&[BIG, 0], Ulint), None);
    }
}
