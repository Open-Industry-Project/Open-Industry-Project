//! Machine kinematics and cargo motion use the same world coordinates.
//! The small browser module only exports deterministic math and rig poses.
#![cfg_attr(all(target_arch = "wasm32", not(feature = "embedded")), no_std)]

pub mod rig;
#[cfg(any(not(target_arch = "wasm32"), feature = "embedded"))]
mod sample;
#[cfg(any(not(target_arch = "wasm32"), feature = "embedded"))]
pub use sample::*;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

macro_rules! export_unary {
    ($($name:ident => $f:path),* $(,)?) => {
        $(
            #[cfg_attr(
                all(target_arch = "wasm32", not(feature = "embedded")),
                unsafe(no_mangle)
            )]
            pub extern "C" fn $name(x: f64) -> f64 {
                $f(x)
            }
        )*
    };
}

export_unary!(
    sin => libm::sin,
    cos => libm::cos,
    tan => libm::tan,
    asin => libm::asin,
    acos => libm::acos,
    atan => libm::atan,
    exp => libm::exp,
    expm1 => libm::expm1,
    log => libm::log,
    log10 => libm::log10,
    log1p => libm::log1p,
    log2 => libm::log2,
    cbrt => libm::cbrt,
    sinh => libm::sinh,
    cosh => libm::cosh,
    tanh => libm::tanh,
    asinh => libm::asinh,
    acosh => libm::acosh,
    atanh => libm::atanh,
);

#[cfg_attr(
    all(target_arch = "wasm32", not(feature = "embedded")),
    unsafe(no_mangle)
)]
pub extern "C" fn atan2(y: f64, x: f64) -> f64 {
    libm::atan2(y, x)
}

#[cfg_attr(
    all(target_arch = "wasm32", not(feature = "embedded")),
    unsafe(no_mangle)
)]
pub extern "C" fn pow(x: f64, y: f64) -> f64 {
    // Match ECMAScript Math.pow where C99/libm pow returns 1 for indeterminate exponents.
    if y.is_nan() || (x.abs() == 1. && y.is_infinite()) {
        f64::NAN
    } else {
        libm::pow(x, y)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_and_wasm_share_the_wheel_trajectory() {
        let mut angle = 0.;
        for _ in 0..20_000 {
            angle = atan2(sin(angle + 0.2), cos(angle + 0.2));
        }
        assert_eq!(angle.to_bits(), 0xc0031cc15b48637c);
        assert_eq!(sin(1e300).to_bits(), 0xbfea2c16b010e385);
        assert_eq!(atan2(-0., -1.), -core::f64::consts::PI);
    }

    #[test]
    fn portable_pow_matches_ecmascript_special_cases() {
        assert!(pow(1., f64::NAN).is_nan());
        assert!(pow(1., f64::INFINITY).is_nan());
        assert!(pow(-1., f64::NEG_INFINITY).is_nan());
        assert_eq!(pow(2., 0.5).to_bits(), libm::pow(2., 0.5).to_bits());
        assert_eq!(log(5.7).to_bits(), libm::log(5.7).to_bits());
    }
}
