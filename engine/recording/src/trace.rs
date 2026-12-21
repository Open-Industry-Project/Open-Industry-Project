//! Changes to selected PLC values after each scan. Keep a bounded prefix
//! so an overflow never looks like a quiet interval between two changes.
use std::cell::RefCell;

const MAX_CHANGES: usize = 400;
// A continuous recording drains changes with each published frame. Even
// with escaped text the largest response must fit the PLC's 1 MiB wire.
const MAX_DELTA: usize = 4096;
// The PLC thread sends the result in a bounded reply, even for text variables.
const MAX_UNITS: usize = 65_536;

// Kind (missing, number, Boolean, text), value or text revision, UTF-16 units.
type Slot = [f64; 3];
// Time, scan, slot, kind, value.
type Change = [f64; 5];

#[derive(Default)]
pub struct Trace {
    input: Vec<Slot>,
    previous: Vec<Slot>,
    changes: Vec<Change>,
    units: usize,
    omitted: usize,
    scans: usize,
    limit: usize,
}

impl Trace {
    pub fn reserve(&mut self, count: usize, recording: bool) -> usize {
        if count > 64 {
            return 0;
        }
        self.prepare(count, recording);
        self.limit
    }

    pub fn initial(&mut self, input: &[f64]) -> bool {
        if input.len() != 3 * self.input.len() {
            return false;
        }
        self.input.as_flattened_mut().copy_from_slice(input);
        self.begin()
    }

    /// Keep the published prefix in the caller's column until it drains.
    pub fn sample(&mut self, t: f64, input: &[f64], out: &mut [f64]) -> i32 {
        if input.len() != 3 * self.input.len() || out.len() < 5 * self.limit {
            return -1;
        }
        let first = 5 * self.changes.len();
        self.input.as_flattened_mut().copy_from_slice(input);
        self.scan(t);
        let rows = self.changes.as_flattened();
        out[first..rows.len()].copy_from_slice(&rows[first..]);
        self.changes.len() as i32
    }

    pub fn omitted(&self) -> usize {
        self.omitted
    }

    fn prepare(&mut self, count: usize, recording: bool) {
        let limit = if recording { MAX_DELTA } else { MAX_CHANGES };
        *self = Self {
            input: vec![[0.; 3]; count],
            previous: vec![[0.; 3]; count],
            changes: Vec::with_capacity(limit),
            limit,
            ..Self::default()
        };
    }

    pub fn drain(&mut self) {
        self.changes.clear();
        self.units = 0;
        self.omitted = 0;
    }

    fn begin(&mut self) -> bool {
        self.previous.copy_from_slice(&self.input);
        self.units = self.input.iter().map(|s| s[2] as usize).sum();
        self.units <= MAX_UNITS
    }

    fn scan(&mut self, time: f64) {
        self.scans += 1;
        for (slot, (last, &next)) in self.previous.iter_mut().zip(&self.input).enumerate() {
            let [kind, value, units] = next;
            // Object.is semantics also distinguish negative zero and ignore NaN payloads.
            if kind == 0.
                || (last[0] == kind
                    && (last[1].to_bits() == value.to_bits()
                        || (last[1].is_nan() && value.is_nan())))
            {
                continue;
            }
            *last = next;
            if self.omitted > 0
                || self.changes.len() == self.limit
                || units as usize > MAX_UNITS - self.units
            {
                self.omitted += 1;
                continue;
            }
            self.units += units as usize;
            self.changes
                .push([time, self.scans as f64, slot as f64, kind, value]);
        }
    }
}

thread_local! {
    static TRACE: RefCell<Trace> = RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn trace_prepare(count: usize, recording: bool) -> *mut f64 {
    TRACE.with_borrow_mut(|trace| {
        trace.prepare(count, recording);
        trace.input.as_mut_ptr().cast()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn trace_drain() {
    TRACE.with_borrow_mut(Trace::drain);
}

#[unsafe(no_mangle)]
pub extern "C" fn trace_begin() -> bool {
    TRACE.with_borrow_mut(Trace::begin)
}

#[unsafe(no_mangle)]
pub extern "C" fn trace_scan(time: f64) -> usize {
    TRACE.with_borrow_mut(|trace| {
        trace.scan(time);
        trace.changes.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn trace_changes() -> *const f64 {
    TRACE.with_borrow(|trace| trace.changes.as_ptr().cast())
}

#[unsafe(no_mangle)]
pub extern "C" fn trace_omitted() -> usize {
    TRACE.with_borrow(|trace| trace.omitted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_pulses_and_slot_order_inside_a_tick() {
        let mut t = Trace::default();
        t.prepare(2, false);
        t.input.copy_from_slice(&[[2., 0., 1.], [1., 0., 1.]]);
        assert!(t.begin());
        t.input[0][1] = 1.;
        t.input[1][1] = -0.;
        t.scan(0.001);
        t.input[0][1] = 0.;
        t.scan(0.002);
        assert_eq!(t.changes.len(), 3);
        assert_eq!(t.changes[0], [0.001, 1., 0., 2., 1.]);
        assert_eq!(t.changes[1][2], 1.);
        assert_eq!(t.changes[2], [0.002, 2., 0., 2., 0.]);
    }

    #[test]
    fn reports_only_real_changes_after_overflow() {
        let mut t = Trace::default();
        t.prepare(1, false);
        t.input[0] = [3., 0., 60_000.];
        assert!(t.begin());
        t.input[0] = [3., 1., 6_000.];
        t.scan(1.);
        t.scan(2.);
        t.input[0] = [3., 3., 3.];
        t.scan(3.);
        assert!(t.changes.is_empty());
        assert_eq!(t.omitted, 2);
    }

    #[test]
    fn drains_keep_prior_values_and_scan_numbers() {
        let mut t = Trace::default();
        t.prepare(1, true);
        t.input[0] = [1., 0., 6.];
        assert!(t.begin());
        t.input[0][1] = 1.;
        t.scan(0.01);
        t.drain();
        t.scan(0.02);
        t.input[0][1] = 0.;
        t.scan(0.03);
        assert_eq!(t.changes, [[0.03, 3., 0., 1., 0.]]);
    }
}
