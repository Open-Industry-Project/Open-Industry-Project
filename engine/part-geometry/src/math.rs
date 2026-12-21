#[cfg(not(target_arch = "wasm32"))]
pub use libm::{atan2, cos, sin, tan};

// Reuse the motion module's libm code in the browser.
#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "motion")]
unsafe extern "C" {
    pub safe fn sin(x: f64) -> f64;
    pub safe fn cos(x: f64) -> f64;
    pub safe fn tan(x: f64) -> f64;
    pub safe fn atan2(y: f64, x: f64) -> f64;
}

#[inline]
pub fn hypot(x: f64, y: f64) -> f64 {
    let ax = x.abs();
    let ay = y.abs();
    let (hi, lo) = if ax >= ay { (ax, ay) } else { (ay, ax) };
    if hi == 0.0 {
        return 0.0;
    }
    if !hi.is_finite() {
        return if x.is_infinite() || y.is_infinite() {
            f64::INFINITY
        } else {
            f64::NAN
        };
    }
    let r = lo / hi;
    hi * (1.0 + r * r).sqrt()
}

#[inline]
pub fn js_sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        0.0
    }
}
