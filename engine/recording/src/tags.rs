//! Exact I/O history. The baseline stores the last value of each writer
//! before the retained changes. Frame samples can skip entire pulses.
use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
};

#[derive(Default, Clone, Copy)]
#[cfg_attr(not(target_arch = "wasm32"), derive(bytemuck::Pod, bytemuck::Zeroable))]
#[repr(C)]
pub struct Change {
    time: f64,
    value: f64,
    tag: u32,
    // Zero denotes a controller. The two low bits hold the value type.
    writer: u32,
    scan: u32,
    units: u32,
}
const _: () = assert!(size_of::<Change>() == 32);

impl Change {
    fn part(self) -> u32 {
        self.writer >> 2
    }

    fn matches(self, tag: u32, part: u32) -> bool {
        self.tag == tag && (part == 0 || self.part() == 0 || self.part() == part)
    }
}

#[derive(Clone, Copy)]
struct Entry {
    // A controller and a part can write the same tag on the same step.
    order: u64,
    change: Change,
}

#[derive(Default)]
struct Values {
    index: HashMap<(u32, u32), usize>,
    rows: Vec<Entry>,
}

impl Values {
    // Preserve first-seen order in exported clips. A trim may encounter
    // older entries after updates made while recording was off.
    fn set(&mut self, entry: Entry) -> Option<Change> {
        let key = (entry.change.tag, entry.change.part());
        let idx = *self.index.entry(key).or_insert(self.rows.len());
        if idx == self.rows.len() {
            self.rows.push(entry);
            None
        } else if self.rows[idx].order > entry.order {
            Some(entry.change)
        } else {
            Some(std::mem::replace(&mut self.rows[idx], entry).change)
        }
    }
}

#[derive(Default)]
pub struct History {
    order: u64,
    changes: VecDeque<Entry>,
    base: Values,
    exact_from: f64,
    units: usize,
    // A batch crosses the host boundary once in each direction.
    batch: Vec<Change>,
    released: Vec<f64>,
}

impl History {
    pub fn count(&self) -> usize {
        self.changes.len()
    }
    pub fn units(&self) -> usize {
        self.units
    }
    pub fn exact_from(&self) -> f64 {
        self.exact_from
    }
    pub fn resume(&mut self, time: f64) {
        self.exact_from = self.exact_from.max(time);
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn record(&mut self, recording: bool, limit: usize, units: usize, data: &[f64]) -> usize {
        let Ok(changes) = bytemuck::try_cast_slice(data) else {
            return 0;
        };
        self.batch.clear();
        self.batch.extend_from_slice(changes);
        self.accept(recording, limit, units);
        self.released.len()
    }

    pub fn released(&self) -> Vec<f64> {
        self.released.clone()
    }

    pub fn trim_before(&mut self, time: f64) -> usize {
        self.trim(time);
        self.released.len()
    }

    pub fn read_value(&mut self, tag: u32, time: f64, part: u32) -> usize {
        let found = self.value(tag, time, part);
        self.batch.clear();
        self.batch.extend(found);
        self.batch.len()
    }

    pub fn read_snapshot(&mut self, time: f64, part: u32) -> usize {
        self.snapshot(time, part);
        self.batch.len()
    }

    pub fn read_range(&mut self, tag: u32, part: u32, from: f64, to: f64) -> usize {
        self.range(tag, part, from, to);
        self.batch.len()
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn rows(&self) -> Vec<f64> {
        bytemuck::cast_slice(&self.batch).to_vec()
    }

    fn baseline(&mut self, entry: Entry) {
        if let Some(old) = self.base.set(entry)
            && old.writer & 3 == 2
        {
            self.released.push(old.value);
        }
    }

    fn fold(&mut self, count: usize) {
        for _ in 0..count {
            let entry = self.changes.pop_front().unwrap();
            self.units -= entry.change.units as usize;
            self.exact_from = self.exact_from.max(entry.change.time);
            self.baseline(entry);
        }
    }

    fn accept(&mut self, recording: bool, limit: usize, unit_limit: usize) {
        self.released.clear();
        if unit_limit > 0 {
            // Independent controllers run in controller order. Index their
            // changes by release time and keep coincident scans in execution order.
            self.batch.sort_by(|a, b| a.time.total_cmp(&b.time));
        }
        for i in 0..self.batch.len() {
            self.order += 1;
            let entry = Entry {
                order: self.order,
                change: self.batch[i],
            };
            if recording {
                self.units += entry.change.units as usize;
                self.changes.push_back(entry);
            } else {
                self.baseline(entry);
            }
        }
        if self.changes.len() > limit {
            self.fold(self.changes.len() - limit * 3 / 4);
        }
        if unit_limit > 0 && self.units > unit_limit {
            while self.units > unit_limit * 3 / 4 {
                self.fold(1);
            }
        }
    }

    fn trim(&mut self, time: f64) {
        self.released.clear();
        self.fold(self.changes.partition_point(|e| e.change.time < time));
        self.exact_from = self.exact_from.max(time);
    }

    /// Drop every change at or after `time`. A run that was taken back
    /// records them again.
    pub fn forget(&mut self, time: f64) -> usize {
        self.released.clear();
        let mut dropped = Vec::new();
        while self.changes.back().is_some_and(|e| e.change.time >= time) {
            let entry = self.changes.pop_back().unwrap();
            self.units -= entry.change.units as usize;
            dropped.push(entry.change);
        }
        // Rows past the time were stored while recording was off. Their
        // earlier values are not known.
        if self.base.rows.iter().any(|e| e.change.time >= time) {
            let rows = std::mem::take(&mut self.base).rows;
            for entry in rows {
                if entry.change.time < time {
                    self.base.set(entry);
                } else {
                    dropped.push(entry.change);
                }
            }
        }
        self.exact_from = self.exact_from.min(time);
        self.released
            .extend(dropped.iter().filter(|c| c.writer & 3 == 2).map(|c| c.value));
        self.released.len()
    }

    fn through(&self, time: f64) -> usize {
        self.changes.partition_point(|e| e.change.time <= time)
    }

    fn value(&self, tag: u32, time: f64, part: u32) -> Option<Change> {
        let recent = self
            .changes
            .range(..self.through(time))
            .rev()
            .find(|e| e.change.matches(tag, part));
        let base = self
            .base
            .rows
            .iter()
            .filter(|e| e.change.time <= time && e.change.matches(tag, part));
        base.chain(recent).max_by_key(|e| e.order).map(|e| e.change)
    }

    fn snapshot(&mut self, time: f64, part: u32) {
        let mut values = Values::default();
        for &entry in self
            .base
            .rows
            .iter()
            .chain(self.changes.range(..self.through(time)))
        {
            let c = entry.change;
            if c.time <= time && (part == 0 || c.part() == part) {
                values.set(entry);
            }
        }
        self.batch.clear();
        self.batch.extend(values.rows.into_iter().map(|e| e.change));
    }

    fn range(&mut self, tag: u32, part: u32, from: f64, to: f64) {
        // Clips include the value at the start in their baseline. A signal
        // query includes both endpoints.
        let first = if tag == 0 {
            self.through(from)
        } else {
            self.changes.partition_point(|e| e.change.time < from)
        };
        let end = self.through(to);
        self.batch.clear();
        self.batch.extend(
            self.changes
                .range(first.min(end)..end)
                .map(|e| e.change)
                .filter(|c| tag == 0 || c.matches(tag, part)),
        );
    }
}

thread_local! {
    static TAGS: RefCell<History> = RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_prepare(n: usize) -> *mut Change {
    TAGS.with_borrow_mut(|h| {
        h.batch.resize(n, Change::default());
        h.batch.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_accept(recording: bool, limit: usize, unit_limit: usize) -> usize {
    TAGS.with_borrow_mut(|h| {
        h.accept(recording, limit, unit_limit);
        h.released.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_units() -> usize {
    TAGS.with_borrow(|h| h.units)
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_released() -> *const f64 {
    TAGS.with_borrow(|h| h.released.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_trim(time: f64) -> usize {
    TAGS.with_borrow_mut(|h| h.trim_before(time))
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_forget(time: f64) -> usize {
    TAGS.with_borrow_mut(|h| h.forget(time))
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_resume(time: f64) {
    TAGS.with_borrow_mut(|h| h.resume(time));
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_exact_from() -> f64 {
    TAGS.with_borrow(|h| h.exact_from)
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_count() -> usize {
    TAGS.with_borrow(|h| h.changes.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_value(tag: u32, time: f64, part: u32) -> usize {
    TAGS.with_borrow_mut(|h| h.read_value(tag, time, part))
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_snapshot(time: f64, part: u32) -> usize {
    TAGS.with_borrow_mut(|h| h.read_snapshot(time, part))
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_range(tag: u32, part: u32, from: f64, to: f64) -> usize {
    TAGS.with_borrow_mut(|h| h.read_range(tag, part, from, to))
}

#[unsafe(no_mangle)]
pub extern "C" fn tags_data() -> *const Change {
    TAGS.with_borrow(|h| h.batch.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trim_keeps_the_last_writer_and_releases_replaced_strings() {
        let mut h = History::default();
        for (part, value) in [(1, 1.), (0, 2.), (1, 3.)] {
            h.batch.push(Change {
                time: 5.,
                value,
                tag: 1,
                writer: part << 2 | 2,
                ..Change::default()
            });
        }
        h.accept(true, 10, 0);
        h.trim(6.);
        assert_eq!(h.released, [1.]);
        assert_eq!(h.value(1, 6., 1).unwrap().value, 3.);
        assert_eq!(h.value(1, 6., 2).unwrap().value, 2.);
        h.snapshot(6., 0);
        assert_eq!(h.batch.len(), 2);
        h.range(1, 1, 0., 6.);
        assert!(h.batch.is_empty());
    }

    #[test]
    fn forgetting_restores_the_earlier_value_and_releases_later_strings() {
        let mut h = History::default();
        for (time, value) in [(1., 1.), (2., 2.), (3., 3.)] {
            h.batch.push(Change {
                time,
                value,
                tag: 1,
                writer: 2,
                units: 4,
                ..Change::default()
            });
        }
        h.accept(true, 10, 0);
        assert_eq!(h.forget(2.), 2);
        assert_eq!(h.released, [3., 2.]);
        assert_eq!((h.count(), h.units()), (1, 4));
        assert_eq!(h.value(1, 9., 0).unwrap().value, 1.);
    }

    #[test]
    fn orders_simultaneous_controllers_and_preserves_the_trimmed_baseline() {
        let mut h = History::default();
        for (scan, time) in [(1, 0.01), (2, 0.005), (3, 0.01)] {
            h.batch.push(Change {
                time,
                scan,
                tag: 1,
                units: 9,
                ..Change::default()
            })
        }
        h.accept(true, 100, 25);
        assert_eq!(h.units, 18);
        assert_eq!(h.exact_from, 0.005);
        assert_eq!(h.value(1, 0.005, 0).unwrap().scan, 2);
        assert_eq!(h.value(1, 0.01, 0).unwrap().scan, 3);
    }
}
