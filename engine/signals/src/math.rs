//! Numeric operations shared by device controllers and OIP Script.

// A project may provide inverted bounds. Preserve the SDK's comparison order.
pub(crate) fn limit(value: f64, lo: f64, hi: f64) -> f64 {
    if value < lo {
        lo
    } else if value > hi {
        hi
    } else {
        value
    }
}

pub(crate) fn approach(at: f64, target: f64, step: f64) -> f64 {
    if !step.is_finite() {
        return at;
    }
    let delta = target - at;
    if delta > step.abs() {
        at + step.abs()
    } else if delta < -step.abs() {
        at - step.abs()
    } else {
        target
    }
}
