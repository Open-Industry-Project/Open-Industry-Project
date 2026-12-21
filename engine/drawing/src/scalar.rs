//! Arithmetic with the same bits on every host. The compiler folds constants with
//! the functions that run at placement, so a folded drawing cannot differ.
use crate::Op;

// Choose the signed zero and pass a NaN through, as IEEE minimum and maximum do.
pub(crate) fn min(x: f64, y: f64) -> f64 {
    if x < y || (x == y && x.is_sign_negative()) || x.is_nan() {
        x
    } else {
        y
    }
}

pub(crate) fn max(x: f64, y: f64) -> f64 {
    if x > y || (x == y && x.is_sign_positive()) || x.is_nan() {
        x
    } else {
        y
    }
}

// Scale before squaring to match the rounding of two-argument Math.hypot.
pub(crate) fn hypot(x: f64, y: f64) -> f64 {
    let (x, y) = (x.abs(), y.abs());
    if x.is_infinite() || y.is_infinite() {
        return f64::INFINITY;
    }
    let scale = max(x, y);
    if scale == 0.0 {
        return 0.0;
    }
    let ratio = min(x, y) / scale;
    scale * (1.0 + ratio * ratio).sqrt()
}

/// A register never holds a nonfinite number.
pub fn stored(value: f64) -> f64 {
    if value.is_finite() { value } else { 0. }
}

/// Evaluate an instruction that only needs its operands. Trigonometry comes from
/// the host, and the rest reads the placement, so those return nothing.
pub fn exact(op: Op, x: f64, y: f64, z: f64) -> Option<f64> {
    Some(match op {
        Op::Copy => x,
        Op::Not => f64::from(x == 0.),
        Op::Add => x + y,
        Op::Sub => x - y,
        Op::Mul => x * y,
        Op::Div => x / y,
        Op::Lt => f64::from(x < y),
        Op::Le => f64::from(x <= y),
        Op::Gt => f64::from(x > y),
        Op::Ge => f64::from(x >= y),
        Op::Eq => f64::from(x == y),
        Op::Ne => f64::from(x != y),
        Op::And => f64::from(x != 0. && y != 0.),
        Op::Or => f64::from(x != 0. || y != 0.),
        Op::Select => {
            if x != 0. {
                y
            } else {
                z
            }
        }
        Op::Abs => x.abs(),
        Op::Min => min(x, y),
        Op::Max => max(x, y),
        Op::Clamp => {
            if x < y {
                y
            } else if x > z {
                z
            } else {
                x
            }
        }
        Op::Approach => {
            let step = z.abs();
            if y - x > step {
                x + step
            } else if y - x < -step {
                x - step
            } else {
                y
            }
        }
        Op::Sqrt => x.sqrt(),
        Op::Neg => -x,
        Op::Floor => x.floor(),
        Op::Ceil => x.ceil(),
        Op::Hypot => hypot(x, y),
        Op::Mod => x % y,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distance_matches_scaled_js_rounding() {
        for (x, y, expected) in [
            (0.075, 0.003, 0.07505997601918082),
            (1e-305, 1e-305, 1.4142135623730952e-305),
            (1e307, 1e307, 1.414213562373095e307),
        ] {
            assert_eq!(hypot(x, -y), expected);
            assert_eq!(hypot(-y, x), expected);
        }
        assert_eq!(hypot(-0.0, -0.0).to_bits(), 0);
        assert_eq!(hypot(f64::NAN, f64::NEG_INFINITY), f64::INFINITY);
        assert!(hypot(f64::NAN, 0.0).is_nan());
    }

    #[test]
    fn extrema_choose_the_signed_zero_independently_of_order() {
        for (x, y) in [(0.0, -0.0), (-0.0, 0.0)] {
            assert_eq!(min(x, y).to_bits(), (-0.0_f64).to_bits());
            assert_eq!(max(x, y).to_bits(), 0);
        }
        assert_eq!(min(2.0, -3.0), -3.0);
        assert_eq!(max(2.0, -3.0), 2.0);
        assert!(min(f64::NAN, 1.0).is_nan() && max(1.0, f64::NAN).is_nan());
    }
}
