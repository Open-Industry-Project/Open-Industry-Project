//! Keep the input prefix and its verification points together. Each input
//! index addresses the same immutable command in the host's payload table.
use std::cell::RefCell;

const CHECK_BYTES: usize = 96;

#[derive(Clone, Default)]
pub struct Log {
    bytes: usize,
    steps: Vec<f64>,
    checks: Vec<[f64; 3]>,
    plan: Checkpoint,
}

/// Command indices for reconstructing the controller on a copied solver.
/// A new attachment replaces every edit and scan-period override before it.
#[derive(Clone, Copy, Default)]
struct Checkpoint {
    program: Option<usize>,
    edit: Option<usize>,
    period: Option<usize>,
    rebound: Option<usize>,
    changed_layout: Option<usize>,
}

impl Checkpoint {
    fn record(&mut self, index: usize, command: u32) {
        match command {
            0 => {} // Already in a controller, body or input image.
            1 | 2 => {
                self.program = (command == 1).then_some(index);
                self.edit = None;
                self.period = None;
                self.rebound = None;
            }
            3 => self.edit = Some(index),
            4 => self.period = Some(index),
            5 => self.rebound = self.program.map(|_| index),
            _ => {
                self.changed_layout.get_or_insert(index);
            }
        }
    }
}

/// How far a log had come, to drop everything after it.
#[derive(Clone, Copy)]
pub struct Mark {
    bytes: usize,
    inputs: usize,
    checks: usize,
    plan: Checkpoint,
}

impl Log {
    pub fn mark(&self) -> Mark {
        Mark {
            bytes: self.bytes,
            inputs: self.steps.len(),
            checks: self.checks.len(),
            plan: self.plan,
        }
    }

    pub fn checks_after(&self, mark: Mark) -> &[[f64; 3]] {
        &self.checks[mark.checks..]
    }

    pub fn rewind(&mut self, mark: Mark) {
        self.bytes = mark.bytes;
        self.steps.truncate(mark.inputs);
        self.checks.truncate(mark.checks);
        self.plan = mark.plan;
    }

    pub fn checks_fit(count: usize, limit: usize) -> bool {
        count <= limit / CHECK_BYTES
    }

    pub fn fits(&self, bytes: usize, limit: usize) -> bool {
        bytes <= limit.saturating_sub(self.bytes)
    }

    fn push(&mut self, step: f64, bytes: usize) {
        self.steps.push(step);
        self.bytes += bytes;
    }

    pub fn commit(&mut self, step: f64, bytes: usize, command: u32) {
        self.plan.record(self.steps.len(), command);
        self.push(step, bytes);
    }

    pub fn blocker(&self, fixed_layout: bool) -> i32 {
        self.plan
            .rebound
            .into_iter()
            .chain(self.plan.changed_layout.filter(|_| fixed_layout))
            .min()
            .map_or(-1, |i| i as i32)
    }

    pub fn program(&self, field: u32) -> i32 {
        match field {
            0 => self.plan.program,
            1 => self.plan.edit,
            _ => self.plan.period,
        }
        .map_or(-1, |i| i as i32)
    }

    pub fn steps(&self) -> Vec<f64> {
        self.steps.clone()
    }
    pub fn checks(&self) -> &[[f64; 3]] {
        &self.checks
    }

    pub fn check(&mut self, step: f64, plc: f64, world: f64, limit: usize) -> bool {
        if !self.fits(CHECK_BYTES, limit) {
            return false;
        }
        self.checks.push([step, plc, world]);
        self.bytes += CHECK_BYTES;
        true
    }
}

thread_local! {
    static LOG: RefCell<Log> = RefCell::new(Log::default());
}

// An input can fail before it is applied. Test its size before the command
// can change the world, but only append its timestamp after success.
#[unsafe(no_mangle)]
pub extern "C" fn input_fits(bytes: usize, limit: usize) -> bool {
    LOG.with_borrow(|log| log.fits(bytes, limit))
}

#[unsafe(no_mangle)]
pub extern "C" fn input_commit(step: f64, bytes: usize, command: u32) {
    LOG.with_borrow_mut(|log| log.commit(step, bytes, command))
}

#[unsafe(no_mangle)]
pub extern "C" fn input_blocker(fixed_layout: bool) -> i32 {
    LOG.with_borrow(|log| log.blocker(fixed_layout))
}

#[unsafe(no_mangle)]
pub extern "C" fn input_program(field: u32) -> i32 {
    LOG.with_borrow(|log| log.program(field))
}

#[unsafe(no_mangle)]
pub extern "C" fn input_steps() -> *const f64 {
    LOG.with_borrow(|log| log.steps.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn input_check(step: f64, plc: f64, world: f64, limit: usize) -> bool {
    LOG.with_borrow_mut(|log| log.check(step, plc, world, limit))
}

#[unsafe(no_mangle)]
pub extern "C" fn input_check_count() -> usize {
    LOG.with_borrow(|log| log.checks.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn input_checks() -> *const f64 {
    LOG.with_borrow(|log| log.checks.as_ptr().cast())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_attachment_contributes_to_a_copy() {
        for kind in [1, 3, 4, 5] {
            input_commit(0.0, 10, kind);
        }
        assert_eq!(input_blocker(true), 3);
        for kind in [2, 1, 4, 3, 0] {
            input_commit(42.0, 10, kind);
        }
        assert_eq!(input_blocker(true), -1);
        assert_eq!(
            [input_program(0), input_program(1), input_program(2)],
            [5, 7, 6]
        );
        input_commit(43.0, 10, 6);
        assert_eq!(input_blocker(true), 9);
        assert_eq!(input_blocker(false), -1);
    }

    #[test]
    fn a_rewound_log_has_its_earlier_size_and_controller() {
        let mut log = Log::default();
        log.commit(0., 100, 1);
        log.check(60., 1., 2., 1000);
        let mark = log.mark();
        log.commit(70., 300, 3);
        log.commit(80., 300, 1);
        log.check(120., 3., 4., 1000);
        assert_eq!(log.checks_after(mark), [[120., 3., 4.]]);
        log.rewind(mark);
        assert_eq!([log.program(0), log.program(1)], [0, -1]);
        assert_eq!((log.steps(), log.checks().len()), (vec![0.], 1));
        assert!(log.fits(1000 - 196, 1000) && !log.fits(1001 - 196, 1000));
    }

    #[test]
    fn writes_share_a_step_and_the_last_check_cannot_evict_them() {
        let mut log = Log::default();
        log.push(0., 200);
        log.push(0., 200);
        assert!(log.check(60., f64::NAN, 42., 500));
        assert!(!log.check(120., f64::NAN, 43., 500));
        assert_eq!(log.steps, [0., 0.]);
        assert_eq!(log.checks.len(), 1);
        assert!(log.fits(4, 500));
    }
}
