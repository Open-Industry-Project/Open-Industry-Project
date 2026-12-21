//! Each step and each intervening PLC scan are samples on the same clock.
use crate::{EPS, Value};

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    At,
    Always,
    Eventually,
    Lasts,
    Every,
}

#[derive(Clone)]
struct Check {
    mode: Mode,
    op: u32,
    left: usize,
    right: usize,
    tags: u32,
    upper: f64,
    tolerance: f64,
    from: f64,
    to: f64,
    min: f64,
    max: f64,
    state: State,
}

#[derive(Clone, Default)]
struct State {
    seen: u32,
    compared: bool,
    outcome: u32,
    time: f64,
    start: f64,
    holding: bool,
    judged: bool,
    rise: Option<f64>,
    count: u32,
    shortest: f64,
    longest: f64,
}

// The host formats diagnostic text using these verdicts.
const PASS: u32 = 1;
const NO_SOURCE: u32 = 2;
const NO_OPERAND: u32 = 3;
const TOO_EARLY: u32 = 4;
const ABSENT: u32 = 5;
const ABSENT_RHS: u32 = 6;
const VIOLATION: u32 = 7;
const EMPTY: u32 = 8;
const OPEN: u32 = 9;
const OVER: u32 = 10;
const VACUOUS: u32 = 11;

impl Check {
    fn holds(&self, a: &Value, b: &Value) -> bool {
        match self.op {
            0 | 1 => {
                let equal = a == b
                    || ((matches!(a, Value::Text(_)) || matches!(b, Value::Text(_)))
                        && a.difference(b) == Some(0.0));
                equal == (self.op == 0)
            }
            2 => a.difference(b).is_some_and(|d| d >= 0.0),
            3 => a.difference(b).is_some_and(|d| d <= 0.0),
            4 => a.difference(b).is_some_and(|d| d.abs() <= self.tolerance),
            _ => {
                a.difference(b).is_some_and(|d| d >= 0.0)
                    && a.difference(&Value::Number(self.upper))
                        .is_some_and(|d| d <= 0.0)
            }
        }
    }

    // A decision that quotes live values asks the host to keep that sample.
    fn sample(&mut self, t: f64, first: f64, slots: &[Value]) -> bool {
        let (a, b) = (&slots[self.left], &slots[self.right]);
        let left = *a != Value::Missing;
        let right = *b != Value::Missing;
        self.state.seen |= u32::from(left) | (u32::from(right) << 1);
        if self.state.outcome != 0 {
            return false;
        }
        let inside = t + EPS >= self.from && t <= self.to + EPS;
        let both = left && right;
        let holds = both && self.holds(a, b);
        let s = &mut self.state;
        s.compared |= inside && both;
        match self.mode {
            Mode::At if t + EPS >= self.from => {
                s.time = self.from;
                s.outcome = if !left {
                    ABSENT
                } else if !right {
                    ABSENT_RHS
                } else if holds {
                    PASS
                } else {
                    VIOLATION
                };
                return true;
            }
            Mode::Always if inside && both && !holds => {
                s.time = t;
                s.outcome = VIOLATION;
                return true;
            }
            Mode::Eventually if inside && holds => {
                s.time = t;
                s.outcome = if t <= first + EPS && self.from <= EPS {
                    VACUOUS
                } else {
                    PASS
                };
                return true;
            }
            Mode::Lasts => {
                if holds && !s.holding {
                    s.rise = Some(t);
                    s.judged = inside;
                } else if !holds && s.holding && s.judged {
                    s.end(t, self.min, self.max);
                }
                s.holding = holds;
            }
            Mode::Every => {
                // A cycle belongs to the window in which it ends.
                if holds && !s.holding {
                    if inside && s.rise.is_some() {
                        s.end(t, self.min, self.max);
                    }
                    s.rise = Some(t);
                }
                s.holding = holds;
            }
            _ => {}
        }
        false
    }

    fn verdict(&self, last: f64, duration: f64) -> State {
        let mut s = self.state.clone();
        if s.seen & 1 == 0 {
            s.outcome = NO_SOURCE;
        } else if s.seen & 2 == 0 {
            s.outcome = NO_OPERAND;
        } else if s.outcome == 0 {
            s.time = self.to.min(duration);
            s.outcome = match self.mode {
                Mode::At => TOO_EARLY,
                Mode::Always if s.compared => PASS,
                Mode::Lasts | Mode::Every => {
                    if self.mode == Mode::Lasts && s.holding && s.judged {
                        let since = s.rise.unwrap();
                        let elapsed = last - since;
                        if self.max.is_finite() || elapsed + EPS < self.min {
                            s.time = last;
                            s.start = since;
                            s.outcome = if elapsed > self.max + EPS { OVER } else { OPEN };
                            return s;
                        }
                        s.end(last, self.min, self.max);
                    }
                    s.start = s.rise.unwrap_or(f64::NAN);
                    if s.count == 0 { EMPTY } else { PASS }
                }
                _ => EMPTY,
            };
        }
        s
    }
}

impl State {
    fn end(&mut self, end: f64, min: f64, max: f64) {
        let since = self.rise.unwrap();
        let length = end - since;
        self.shortest = if self.count == 0 {
            length
        } else {
            self.shortest.min(length)
        };
        self.longest = self.longest.max(length);
        self.count += 1;
        if length + EPS < min || length > max + EPS {
            self.outcome = VIOLATION;
            self.start = since;
            self.time = end;
        }
    }

    fn pack(&self) -> [f64; 11] {
        [
            self.outcome as f64,
            self.time,
            self.start,
            self.count as f64,
            self.shortest,
            self.longest,
            self.seen as f64,
            self.compared as u8 as f64,
            self.holding as u8 as f64,
            self.judged as u8 as f64,
            self.rise.unwrap_or(f64::NAN),
        ]
    }

    fn unpack(v: &[f64]) -> Self {
        Self {
            outcome: v[0] as u32,
            time: v[1],
            start: v[2],
            count: v[3] as u32,
            shortest: v[4],
            longest: v[5],
            seen: v[6] as u32,
            compared: v[7] != 0.0,
            holding: v[8] != 0.0,
            judged: v[9] != 0.0,
            rise: (!v[10].is_nan()).then_some(v[10]),
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Tests {
    checks: Vec<Check>,
    first: Option<f64>,
    last: f64,
    evidence: Vec<usize>,
    #[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
    data: Vec<f64>,
}

observer_methods! {
    fn check(
        &mut self, mode: u32, op: u32, left: usize, right: usize, tags: u32, upper: f64,
        tolerance: f64, from: f64, to: f64, min: f64, max: f64,
    ) {
        let mode = match mode {
            0 => Mode::At,
            1 => Mode::Always,
            2 => Mode::Eventually,
            3 => Mode::Lasts,
            _ => Mode::Every,
        };
        self.tests.checks.push(Check {
            mode, op, left, right, tags, upper, tolerance, from, to, min, max,
            state: State::default(),
        });
    }

    fn needs_names(&mut self) -> bool {
        self.tests.checks.iter().any(|c| c.tags & !c.state.seen != 0)
    }

    fn sample(&mut self, t: f64) -> usize {
        let tests = &mut self.tests;
        let first = *tests.first.get_or_insert(t);
        tests.last = t;
        tests.evidence.clear();
        for (i, c) in tests.checks.iter_mut().enumerate() {
            if c.sample(t, first, &self.slots) {
                tests.evidence.push(i);
            }
        }
        tests.evidence.len()
    }

    fn evidence(&mut self, i: usize) -> usize {
        self.tests.evidence[i]
    }
}

// A trial copies only the observer state. Its future scheduled actions can differ.
impl crate::Observer {
    pub fn read_results(&self, duration: f64, out: &mut [f64]) {
        let tests = &self.tests;
        out[0] = tests.first.unwrap_or(f64::NAN);
        out[1] = tests.last;
        for (c, row) in tests.checks.iter().zip(out[2..].as_chunks_mut::<11>().0) {
            *row = if duration.is_nan() {
                c.state.pack()
            } else {
                c.verdict(tests.last, duration).pack()
            };
        }
    }

    pub fn restore_rows(&mut self, data: &[f64]) {
        let t = &mut self.tests;
        t.first = (!data[0].is_nan()).then_some(data[0]);
        t.last = data[1];
        for (c, row) in t.checks.iter_mut().zip(data[2..].as_chunks::<11>().0) {
            c.state = State::unpack(row);
        }
    }
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[unsafe(no_mangle)]
pub extern "C" fn results(duration: f64) -> *mut f64 {
    crate::OBSERVER.with_borrow_mut(|o| {
        let mut data = std::mem::take(&mut o.tests.data);
        data.resize(2 + 11 * o.tests.checks.len(), 0.);
        o.read_results(duration, &mut data);
        o.tests.data = data;
        o.tests.data.as_mut_ptr()
    })
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[unsafe(no_mangle)]
pub extern "C" fn restore_checks() {
    crate::OBSERVER.with_borrow_mut(|o| {
        let data = std::mem::take(&mut o.tests.data);
        o.restore_rows(&data);
        o.tests.data = data;
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_difference_at_u64_max() {
        let text = |s: &str| Value::Text(s.encode_utf16().collect::<Vec<_>>().into());
        let v = text("18446744073709551615");
        assert_eq!(v.difference(&text("18446744073709551614")), Some(1.0));
        assert_eq!(v.difference(&Value::Bool(true)), None);
    }

    #[test]
    fn trial_preserves_open_span_and_first_violation() {
        let mut c = Check {
            mode: Mode::Lasts,
            op: 0,
            left: 0,
            right: 1,
            tags: 1,
            upper: 0.0,
            tolerance: 0.0,
            from: 1.0,
            to: 3.0,
            min: 0.1,
            max: 0.5,
            state: State::default(),
        };
        let on = [Value::Bool(true), Value::Bool(true)];
        c.sample(1.5, 1.5, &on);
        assert_eq!(c.verdict(1.75, 3.0).outcome, OPEN);
        c.state = State::unpack(&c.state.pack());
        c.sample(2.5, 1.5, &[Value::Missing, Value::Bool(true)]);
        let result = c.verdict(3.0, 3.0);
        assert_eq!(result.outcome, VIOLATION);
        assert_eq!((result.start, result.time), (1.5, 2.5));
    }
}
