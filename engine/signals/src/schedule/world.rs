//! Independent devices publish through the same ordered bitset as scripts.
//! A row keeps its last output and a place in the motion queue. Neither a
//! repeated input nor the last stationary sample needs a host callback.
use super::{RUN, Schedule};
use crate::devices::fixed_command;
use std::cell::RefCell;

// Mirrored by WorldCommands. Queue slots are independent of command rows.
// The first three words are also a device result (slot, flags, value).
const WIDTH: usize = 12;
const QUEUE: usize = 0;
const FLAGS: usize = 1;
const VALUE: usize = 2;
const OWNER: usize = 3;
const KIND: usize = 4;
const INDEX: usize = 5;
const STROKE: usize = 6;
const NC: usize = 7;
const QUEUED: usize = 8;
const POSITION: usize = 9;
const ON: usize = 10;
const MOVING: usize = 11;

impl Schedule {
    /// Desktop can borrow the live motion columns. Wasm stages only queued
    /// samples because the motion and signal modules have separate memories.
    pub fn world_bound(
        &mut self,
        data: &mut [f64],
        count: usize,
        signals: &[f64],
        (positions, on, moving): (&[f64], &[u8], &[u8]),
        dirty: &mut [u8],
    ) -> Option<usize> {
        self.world_tick(data, count, |row, d| {
            let index = d[INDEX] as i32;
            let i = index as usize;
            let sample = if d[STROKE].is_nan() {
                (1., signals.get(i).copied().unwrap_or(0.) != 0., false)
            } else {
                (*positions.get(i)?, *on.get(i)? != 0, *moving.get(i)? != 0)
            };
            *dirty.get_mut(row)? = 0;
            Some(sample)
        })
    }

    fn world_tick(
        &mut self,
        data: &mut [f64],
        count: usize,
        mut sample: impl FnMut(usize, &[f64; WIDTH]) -> Option<(f64, bool, bool)>,
    ) -> Option<usize> {
        let rows = data.as_chunks_mut::<WIDTH>().0;
        let mut keep = 0;
        for i in 0..count {
            let row = rows.get(i)?[QUEUE] as usize;
            let d = rows.get_mut(row)?;
            d[QUEUED] = 0.;
            if d[OWNER] == 0. {
                continue;
            }
            let at = (d[OWNER] as usize).checked_sub(1)?;
            if at >= self.instructions.len() {
                return None;
            }
            let (position, on, moving) = sample(row, d)?;
            let (value, flags) =
                fixed_command(d[KIND] as u8, d[STROKE], d[NC] != 0., position, on)?;
            if d[FLAGS] != flags as f64 || d[VALUE].to_bits() != value.to_bits() {
                d[FLAGS] = flags as f64;
                d[VALUE] = value;
                if !self.published.last().is_some_and(|&last| last == at) {
                    self.select(at, true, false);
                    self.published.push(at);
                }
            }
            if moving {
                d[QUEUED] = 1.;
                rows[keep][QUEUE] = row as f64;
                keep += 1;
            }
        }
        Some(keep)
    }

    pub fn world_finish(&mut self) {
        while let Some(at) = self.published.pop() {
            self.select(at, false, false);
        }
    }
}

thread_local! {
    static DATA: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_world_buffer(len: usize) -> *mut f64 {
    DATA.with_borrow_mut(|data| {
        data.resize(len, 0.);
        data.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_world_tick(count: usize) -> i32 {
    RUN.with_borrow_mut(|s| {
        DATA.with_borrow_mut(|data| {
            s.world_tick(data, count, |_, d| {
                Some((d[POSITION], d[ON] != 0., d[MOVING] != 0.))
            })
            .map_or(-1, |n| n as i32)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_world_finish() {
    RUN.with_borrow_mut(Schedule::world_finish);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_merge_with_scripts_and_only_moving_rows_return() {
        let mut s = Schedule::default();
        s.bind(3).copy_from_slice(&[-1, 0, -2]);
        let mut data = [0.; WIDTH * 2];
        data[OWNER] = 3.;
        data[KIND] = 4.;
        data[STROKE] = 2.;
        data[WIDTH + OWNER] = 1.;
        data[WIDTH + KIND] = 3.;
        data[WIDTH + STROKE] = f64::NAN;
        data[WIDTH + QUEUE] = 1.;
        let mut work = [0; 6];
        let mut dirty = [1; 2];
        assert_eq!(
            s.world_bound(&mut data, 2, &[1.], (&[0.5], &[1], &[1]), &mut dirty),
            Some(1)
        );
        assert_eq!(dirty, [0, 0]);
        assert_eq!(data[VALUE], 1.);
        assert_eq!(s.batch(0, &mut work), 6);
        assert_eq!(work, [0, -1, 1, 0, 2, -2]);
        s.world_finish();
        assert_eq!(
            s.world_bound(&mut data, 1, &[], (&[0.5], &[1], &[0]), &mut dirty),
            Some(0)
        );
        assert_eq!(s.batch(0, &mut work), 2);
        assert_eq!(work[..2], [1, 0]);
        assert_eq!(
            s.world_bound(&mut data, 1, &[], (&[0.75], &[1], &[0]), &mut dirty),
            Some(0)
        );
        assert_eq!(s.next(2), 2);
        assert_eq!(data[VALUE], 1.5);
    }
}
