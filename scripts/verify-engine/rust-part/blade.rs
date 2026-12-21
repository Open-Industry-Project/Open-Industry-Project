//! One independently compiled part. The host keeps progress and the command per placement.
#![no_std]

const TRAVEL_SECONDS: f64 = 0.15;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[unsafe(no_mangle)]
pub extern "C" fn version() -> u32 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn command(latched: bool, pressed: bool, driven: bool, high: bool) -> bool {
    if driven { high } else { latched ^ pressed }
}

#[unsafe(no_mangle)]
pub extern "C" fn advance(progress: f64, active: bool, dt: f64) -> f64 {
    let target = if active { 1.0 } else { 0.0 };
    if progress.is_nan() {
        return target;
    }
    let step = dt / TRAVEL_SECONDS;
    let remaining = target - progress;
    if remaining > step {
        progress + step
    } else if remaining < -step {
        progress - step
    } else {
        target
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn height(progress: f64, raise: f64, pressure: f64) -> f64 {
    progress * (raise - (pressure - 0.12))
}
