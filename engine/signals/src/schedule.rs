//! Selection is by attachment row. Deadlines use stable clock slots since edits
//! can move a waiting script to a different row without resetting its clock.
use std::cell::RefCell;
pub mod commands;
mod drives;
mod world;

#[derive(Default)]
pub struct Schedule {
    drives: drives::Drives,
    published: Vec<usize>,
    instructions: Vec<i32>,
    active: Vec<u32>,
    counting: Vec<u32>,
    clocks: Vec<Option<Clock>>,
    free: Vec<usize>,
    due: Vec<u32>,
}

struct Clock {
    seconds: f64,
    period: f64,
    deadline: f64,
}

impl Schedule {
    pub fn resize(&mut self, count: usize) {
        let words = count.div_ceil(32);
        if words > self.active.len() {
            self.active.resize(words, 0);
            self.counting.resize(words, 0);
            self.reset();
        }
    }

    pub fn reset(&mut self) {
        self.active.fill(!0);
        self.counting.fill(0);
    }

    pub fn select(&mut self, row: usize, active: bool, counting: bool) {
        let word = row / 32;
        let mask = 1 << (row % 32);
        if word >= self.active.len() {
            return;
        }
        self.active[word] = (self.active[word] & !mask) | if active { mask } else { 0 };
        self.counting[word] = (self.counting[word] & !mask) | if counting { mask } else { 0 };
    }

    pub fn next(&self, start: usize) -> usize {
        let mut mask = !0 << (start % 32);
        for i in start / 32..self.active.len() {
            let word = self.active[i] & mask;
            if word != 0 {
                return i * 32 + word.trailing_zeros() as usize;
            }
            mask = !0;
        }
        self.active.len() * 32
    }

    pub fn bind(&mut self, count: usize) -> &mut [i32] {
        self.published.clear();
        self.drives = drives::Drives::default();
        self.resize(count);
        self.instructions.resize(count, 0);
        self.reset();
        &mut self.instructions
    }

    pub fn counting(&self, row: usize) -> bool {
        self.counting
            .get(row / 32)
            .is_some_and(|v| v & (1 << (row % 32)) != 0)
    }

    /// Each row names a drive, device or SDK call. Counting replaces the
    /// instruction for this tick only, preserving the encoder's position.
    pub fn batch(&self, start: usize, output: &mut [i32]) -> usize {
        let mut written = 0;
        for (i, &active) in self.active.iter().enumerate().skip(start / 32) {
            let mut word = if i == start / 32 {
                active & (!0 << (start % 32))
            } else {
                active
            };
            while word != 0 {
                let row = i * 32 + word.trailing_zeros() as usize;
                if row >= self.instructions.len() || written + 2 > output.len() {
                    return written;
                }
                output[written] = row as i32;
                output[written + 1] = if self.counting(row) {
                    i32::MIN
                } else {
                    self.instructions[row]
                };
                written += 2;
                word &= word - 1;
            }
        }
        written
    }

    fn add(&mut self, clock: Clock) -> usize {
        if let Some(i) = self.free.pop() {
            self.clocks[i] = Some(clock);
            i
        } else {
            self.clocks.push(Some(clock));
            self.clocks.len() - 1
        }
    }

    pub fn clock_create(&mut self, seconds: f64, period: f64, deadline: f64) -> usize {
        self.add(Clock {
            seconds,
            period,
            deadline,
        })
    }

    pub fn clock_remove(&mut self, slot: usize) {
        if self.clocks.get_mut(slot).and_then(Option::take).is_some() {
            self.free.push(slot);
        }
    }

    pub fn clock_time(&self, slot: usize) -> Option<f64> {
        Some(self.clocks.get(slot)?.as_ref()?.seconds)
    }

    pub fn clock_deadline(&mut self, slot: usize, deadline: f64) {
        if let Some(Some(clock)) = self.clocks.get_mut(slot) {
            clock.deadline = deadline;
        }
    }

    pub fn advance(&mut self, dt: f64) -> &[u32] {
        self.due.clear();
        for (i, entry) in self.clocks.iter_mut().enumerate() {
            let Some(clock) = entry else { continue };
            // Compare before wrapping the period. Repeated additions preserve
            // the release tick of a script accumulating dt by hand.
            let time = clock.seconds + dt;
            if time >= clock.deadline {
                self.due.push(i as u32);
            }
            clock.seconds = wrap(time, clock.period);
        }
        &self.due
    }
}

fn wrap(seconds: f64, period: f64) -> f64 {
    if period == 0. {
        seconds
    } else {
        seconds % period
    }
}

thread_local! {
    static RUN: RefCell<Schedule> = RefCell::new(Schedule::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_resize(count: usize) {
    RUN.with_borrow_mut(|s| s.resize(count));
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_reset() {
    RUN.with_borrow_mut(Schedule::reset);
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_select(row: usize, active: bool, counting: bool) {
    RUN.with_borrow_mut(|s| s.select(row, active, counting));
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_counting(row: usize) -> bool {
    RUN.with_borrow(|s| s.counting(row))
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_next(start: usize) -> usize {
    RUN.with_borrow(|s| s.next(start))
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_bind(count: usize) -> *mut i32 {
    RUN.with_borrow_mut(|s| s.bind(count).as_mut_ptr())
}

thread_local! {
    static WORK: RefCell<[i32; 512]> = const { RefCell::new([0; 512]) };
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_batch(start: usize) -> usize {
    RUN.with_borrow(|s| WORK.with_borrow_mut(|out| s.batch(start, &mut out[..])))
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_work() -> *const i32 {
    WORK.with_borrow(|out| out.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn clock_create(seconds: f64, period: f64, deadline: f64) -> usize {
    RUN.with_borrow_mut(|s| s.clock_create(seconds, period, deadline))
}

#[unsafe(no_mangle)]
pub extern "C" fn clock_remove(slot: usize) {
    RUN.with_borrow_mut(|s| s.clock_remove(slot));
}

#[unsafe(no_mangle)]
pub extern "C" fn clock_time(slot: usize) -> f64 {
    RUN.with_borrow(|s| s.clock_time(slot).unwrap_or(f64::NAN))
}

#[unsafe(no_mangle)]
pub extern "C" fn clock_deadline(slot: usize, deadline: f64) {
    RUN.with_borrow_mut(|s| s.clock_deadline(slot, deadline));
}

#[unsafe(no_mangle)]
pub extern "C" fn clock_unbound(seconds: f64, dt: f64, period: f64) -> f64 {
    wrap(seconds + dt, period)
}

#[unsafe(no_mangle)]
pub extern "C" fn clock_advance(dt: f64) -> usize {
    RUN.with_borrow_mut(|s| s.advance(dt).len())
}

#[unsafe(no_mangle)]
pub extern "C" fn clock_due() -> *const u32 {
    RUN.with_borrow(|s| s.due.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_rows_keep_attachment_order() {
        let mut s = Schedule::default();
        s.resize(94);
        for row in 0..96 {
            s.select(row, false, false);
        }
        for row in [92, 32, 31] {
            s.select(row, true, row == 32);
        }
        assert_eq!(s.next(5), 31);
        assert_eq!(s.next(32), 32);
        assert_eq!(s.next(33), 92);
        assert_eq!(s.next(93), 96);
        assert_eq!(s.counting, [0, 1, 0]);
    }

    #[test]
    fn dispatch_skips_idle_rows_and_rechecks_the_suffix_after_wakes() {
        let mut s = Schedule::default();
        let code = s.bind(70);
        code[0] = 4;
        code[31] = -6;
        code[63] = 8;
        for i in 1..70 {
            s.select(i, i == 32 || i == 63, i == 32);
        }
        let mut work = [0; 4];
        assert_eq!(s.batch(0, &mut work), 4);
        assert_eq!(work, [0, 4, 32, i32::MIN]);
        s.select(31, true, false);
        assert_eq!(s.batch(1, &mut work), 4);
        assert_eq!(work, [31, -6, 32, i32::MIN]);
        assert_eq!(s.batch(33, &mut work), 2);
        assert_eq!(&work[..2], &[63, 8]);
        s.bind(1)[0] = 0;
        assert_eq!(s.batch(0, &mut work), 2);
        assert_eq!(&work[..2], &[0, 0]);
        assert_eq!(s.batch(1, &mut work), 0);
    }

    #[test]
    fn releases_at_wrap_and_reuses_clock_slots() {
        let mut s = Schedule::default();
        let i = s.add(Clock {
            seconds: 0.75,
            period: 1.,
            deadline: 1.,
        });
        s.advance(0.25);
        assert_eq!(s.due, [i as u32]);
        assert_eq!(s.clocks[i].as_ref().unwrap().seconds, 0.);
        s.clocks[i] = None;
        s.free.push(i);
        s.advance(0.25);
        assert!(s.due.is_empty());
        assert_eq!(
            s.add(Clock {
                seconds: 0.,
                period: 0.,
                deadline: 2.
            }),
            i
        );
    }
}
