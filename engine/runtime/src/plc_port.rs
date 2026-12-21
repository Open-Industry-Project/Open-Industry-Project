//! Numeric interface shared by Node and Wasm. The host retains the original
//! exception until the scheduler releases its borrow.
use crate::plc::Scheduler;

impl Scheduler {
    pub fn dispatch<E>(
        &mut self,
        seconds: f64,
        mut tick: impl FnMut(i32, f64, u32, f64) -> Result<i32, E>,
    ) -> Result<f64, E> {
        let result = self.advance(seconds, |index, dt, release, behind| {
            match tick(index, dt, release, behind).map_err(Some)? {
                value if value < 0 => Err(None),
                value => Ok(value != 0),
            }
        });
        match result {
            Ok((count, false)) => Ok(f64::from(count)),
            Ok((count, true)) => Ok(-1. - f64::from(count)),
            Err(None) => Ok(f64::NAN),
            Err(Some(error)) => Err(error),
        }
    }
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm {
    use super::Scheduler;
    use crate::plc::TaskTimeline;
    use std::{cell::RefCell, convert::Infallible};

    #[link(wasm_import_module = "env")]
    unsafe extern "C" {
        fn plc_tick(index: i32, dt: f64, release: u32, behind: f64) -> i32;
    }

    thread_local! {
        static CLOCK: RefCell<Option<Scheduler>> = const { RefCell::new(None) };
        static TIMELINE: RefCell<Option<TaskTimeline>> = const { RefCell::new(None) };
        static ROWS: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    }

    fn with_clock<T>(f: impl FnOnce(&mut Scheduler) -> T) -> T {
        CLOCK.with_borrow_mut(|clock| f(clock.as_mut().unwrap()))
    }

    fn timeline<T>(f: impl FnOnce(&mut TaskTimeline) -> T) -> T {
        TIMELINE.with_borrow_mut(|state| f(state.as_mut().unwrap()))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn task_init() -> bool {
        let kinds = ROWS.with_borrow(|rows| rows.iter().map(|&r| r as u8).collect::<Vec<_>>());
        let Ok(tasks) = TaskTimeline::new(&kinds) else {
            return false;
        };
        TIMELINE.set(Some(tasks));
        true
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn task_release(index: usize, dt: f64, release: u32, high: bool) -> f64 {
        timeline(|tasks| tasks.release(index, dt, release, high).unwrap_or(f64::NAN))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn task_ran(index: usize) -> bool {
        timeline(|tasks| tasks.ran(index))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn task_checkpoint() -> usize {
        timeline(|tasks| {
            ROWS.with_borrow_mut(|rows| {
                rows.clear();
                rows.extend_from_slice(tasks.checkpoint());
                rows.len()
            })
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn task_restore() -> bool {
        timeline(|tasks| ROWS.with_borrow(|rows| tasks.restore(rows).is_ok()))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn task_reset() {
        timeline(TaskTimeline::reset);
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_init(period: f64, max: u32) -> bool {
        let Ok(clock) = Scheduler::new(period, max) else {
            return false;
        };
        CLOCK.set(Some(clock));
        true
    }

    // Layout and checkpoint changes are infrequent. A normal step only
    // crosses the boundary to execute a due task.
    #[unsafe(no_mangle)]
    pub extern "C" fn plc_rows(len: usize) -> *mut f64 {
        ROWS.with_borrow_mut(|rows| {
            rows.resize(len, 0.);
            rows.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_configure() -> bool {
        ROWS.with_borrow(|rows| with_clock(|clock| clock.configure(rows).is_ok()))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_restore() -> bool {
        ROWS.with_borrow(|rows| with_clock(|clock| clock.restore(rows).is_ok()))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_timing() -> usize {
        let state = with_clock(|clock| clock.timing());
        let count = state.len();
        ROWS.set(state);
        count
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_set_period(period: f64) -> bool {
        with_clock(|clock| clock.set_period(period).is_ok())
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_scans_run() -> f64 {
        with_clock(|clock| clock.scans_run())
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_overruns() -> f64 {
        with_clock(|clock| clock.overruns())
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_reset() {
        with_clock(Scheduler::reset)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn plc_advance(seconds: f64) -> f64 {
        with_clock(|clock| {
            clock
                .dispatch::<Infallible>(seconds, |index, dt, release, behind| {
                    Ok(unsafe { plc_tick(index, dt, release, behind) })
                })
                .unwrap()
        })
    }
}
