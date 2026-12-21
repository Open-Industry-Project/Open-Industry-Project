pub(super) use crate::scalar::{hypot, max, min};
pub(super) use libm::tan;

#[cfg(not(target_arch = "wasm32"))]
pub(super) use libm::{atan2, cos, sin};

// Reuse the motion module's libm code in the browser.
#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "motion")]
unsafe extern "C" {
    pub(super) safe fn sin(x: f64) -> f64;
    pub(super) safe fn cos(x: f64) -> f64;
    pub(super) safe fn atan2(y: f64, x: f64) -> f64;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tangent_matches_roller_skew_in_radians() {
        for (degrees, expected) in [(15.0, 0.2679491924311227), (20.0, 0.36397023426620234)] {
            let radians = degrees * core::f64::consts::PI / 180.0;
            assert_eq!(tan(radians), expected);
            assert_eq!(tan(-radians), -expected);
        }
        assert_eq!(tan(-0.0).to_bits(), (-0.0_f64).to_bits());
    }
}
