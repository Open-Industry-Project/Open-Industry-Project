//! Scheduling, trace windows and telemetry use wall time. The world counts fixed steps.
#[cfg(not(target_arch = "wasm32"))]
pub use std::time::Instant;

#[cfg(target_arch = "wasm32")]
#[derive(Clone, Copy, PartialEq, PartialOrd)]
pub struct Instant(f64);

#[cfg(target_arch = "wasm32")]
impl Instant {
    pub fn now() -> Self {
        #[link(wasm_import_module = "world")]
        unsafe extern "C" {
            fn now() -> f64;
        }
        Self(unsafe { now() })
    }

    pub fn elapsed(self) -> std::time::Duration {
        Self::now().duration_since(self)
    }

    pub fn duration_since(self, earlier: Self) -> std::time::Duration {
        std::time::Duration::from_secs_f64((self.0 - earlier.0).max(0.) * 0.001)
    }

    pub fn saturating_duration_since(self, earlier: Self) -> std::time::Duration {
        self.duration_since(earlier)
    }
}

#[cfg(target_arch = "wasm32")]
impl std::ops::Add<std::time::Duration> for Instant {
    type Output = Self;

    fn add(self, delta: std::time::Duration) -> Self {
        Self(self.0 + delta.as_secs_f64() * 1000.)
    }
}
