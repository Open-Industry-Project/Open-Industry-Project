use super::{Host, Phase, Runtime, advance};
use std::{cell::RefCell, convert::Infallible};

#[link(wasm_import_module = "env")]
unsafe extern "C" {
    fn phase(op: u32, a: f64, b: f64) -> u32;
    fn now() -> f64;
}

struct Worker;
impl Host for Worker {
    type Error = Infallible;
    fn now(&self) -> f64 {
        unsafe { now() }
    }
    fn call(&mut self, op: Phase, a: f64, b: f64) -> Result<u32, Infallible> {
        Ok(unsafe { phase(op as u32, a, b) })
    }
    fn solve(&mut self, world: u32, dt: f64) -> Result<u32, Infallible> {
        self.call(Phase::Solve, world as f64, dt)
    }
}

// One instance per live world. Synchronous headless steps need no timer or queue.
thread_local! {
    static RUN: RefCell<Option<Runtime>> = const { RefCell::new(None) };
}

#[unsafe(no_mangle)]
pub extern "C" fn init(hz: u32) {
    RUN.set(Some(Runtime::new(hz, Worker.now())));
}

#[unsafe(no_mangle)]
pub extern "C" fn command(code: u32, a: f64, b: f64, c: f64) {
    RUN.with_borrow_mut(|run| {
        run.as_mut()
            .unwrap()
            .command(code, a, b, c, &mut Worker)
            .unwrap()
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pump() {
    RUN.with_borrow_mut(|run| run.as_mut().unwrap().pump(&mut Worker).unwrap());
}

#[unsafe(no_mangle)]
pub extern "C" fn next_wake_ms(refresh_ms: f64, interval_ms: f64) -> f64 {
    RUN.with_borrow(|run| {
        run.as_ref()
            .unwrap()
            .next_wake_ms(refresh_ms.is_finite().then_some((refresh_ms, interval_ms)))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn refresh_backup_ms(frame: f64, interval: f64) -> f64 {
    RUN.with_borrow(|run| {
        run.as_ref()
            .unwrap()
            .refresh_backup_ms(frame, interval)
            .unwrap_or(f64::NAN)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn once(step: f64, dt: f64, resume: bool) -> u32 {
    advance(&mut Worker, step as u64, dt, resume).unwrap() as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn catch_up(scale: f64, hz: u32) -> u32 {
    super::catch_up(scale, hz)
}
