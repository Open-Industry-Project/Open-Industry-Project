//! The compiled motion library owns block logic and the axis output record.
//! Only the sampled plans live outside the guest arena.
#[cfg(test)]
mod tests;

use oip_axis::{Channels, Input, Limits};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use wasmtime::{Caller, Error, Linker, Memory, Result, ensure};

static OFFSETS: LazyLock<[usize; 11]> =
    LazyLock::new(|| oip_plc_compiler::axis_kernel_offsets().map(|o| o as usize));

type Shared = Arc<Mutex<Channels>>;
#[derive(Default, Clone)]
pub(super) struct Motion(Arc<Mutex<Shared>>);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Motion {
    pub fn share(&self, source: &Self) {
        let channels = lock(&source.0).clone();
        *lock(&self.0) = channels;
    }

    pub fn reset(&self) {
        *lock(&lock(&self.0)) = Channels::default();
    }

    pub fn capture(&self) -> Vec<u8> {
        lock(&lock(&self.0)).capture()
    }

    pub fn restore(&self, data: &[u8]) -> Result<()> {
        lock(&lock(&self.0)).restore(data).map_err(Error::msg)
    }

    fn call(
        &self,
        arena: &mut [u8],
        base: u32,
        now: f64,
        input: Input,
        limits: Limits,
    ) -> Result<()> {
        let [_, _, _, _, _, state, x, v, err, power, home] = *OFFSETS;
        let start = base as usize;
        ensure!(
            start >= 8
                && start.is_multiple_of(8)
                && start.checked_add(home).is_some_and(|end| end < arena.len()),
            "Invalid PLC axis address"
        );
        let out = lock(&lock(&self.0))
            .call(base, now, input, limits)
            .map_err(Error::msg)?;
        let p = &mut arena[start..];
        for (&offset, id) in OFFSETS.iter().zip(out.ids) {
            p[offset..offset + 4].copy_from_slice(&id.to_le_bytes());
        }
        p[state..state + 2].copy_from_slice(&out.state.to_le_bytes());
        p[x..x + 8].copy_from_slice(&out.x.to_le_bytes());
        p[v..v + 8].copy_from_slice(&out.v.to_le_bytes());
        p[err..err + 2].copy_from_slice(&out.error.to_le_bytes());
        p[power] = u8::from(out.powered);
        p[home] = u8::from(out.homed);
        Ok(())
    }
}

pub(super) fn bind(linker: &mut Linker<()>, memory: Memory) -> Result<Motion> {
    let motion = Motion::default();
    let channels = motion.clone();
    linker.func_wrap(
        "e",
        "blk_AXIS_KERNEL",
        move |mut caller: Caller<'_, ()>,
              base: u32,
              cmd: i32,
              position: f64,
              velocity: f64,
              acc: f64,
              dec: f64,
              buffer: i32,
              on: i32,
              high: f64,
              low: f64,
              limit_dec: f64,
              now: f64| {
            channels.call(
                memory.data_mut(&mut caller),
                base,
                now,
                Input {
                    cmd,
                    position,
                    velocity,
                    acc,
                    dec,
                    buffered: buffer != 0,
                },
                Limits::new(on != 0, high, low, limit_dec),
            )
        },
    )?;
    Ok(motion)
}
