//! A ramp may feed hundreds of surfaces. Only signal edges and settling
//! change the dispatch mask. Feedback stays in the original attachment order.
use super::{RUN, Schedule};
use std::cell::RefCell;

#[derive(Default)]
pub(super) struct Drives {
    ramps: Vec<Ramp>,
    links: Vec<Option<Link>>,
    pending: Vec<usize>,
}

#[derive(Default)]
struct Ramp {
    members: Vec<usize>,
    active: bool,
    moving: bool,
}

#[derive(Clone, Copy)]
struct Link {
    ramp: usize,
    index: usize,
    encoder: bool,
}

impl Schedule {
    /// Four words per affected attachment. The reverse index keeps a single
    /// rewiring proportional to the number of edited members.
    pub fn drive_bind(&mut self, words: &[u32]) {
        let drives = &mut self.drives;
        drives.links.resize(self.instructions.len(), None);
        for record in words.as_chunks::<4>().0 {
            let at = record[0] as usize;
            let row = record[1] as usize;
            if at >= drives.links.len() {
                continue;
            }
            if let Some(old) = drives.links[at] {
                let members = &mut drives.ramps[old.ramp].members;
                members.swap_remove(old.index);
                if let Some(&moved) = members.get(old.index) {
                    drives.links[moved].as_mut().unwrap().index = old.index;
                }
            }
            if drives.ramps.len() <= row {
                drives.ramps.resize_with(row + 1, Ramp::default);
            }
            let ramp = &mut drives.ramps[row];
            ramp.active = record[2] != 0;
            ramp.moving = record[3] & 1 != 0;
            drives.links[at] = Some(Link {
                ramp: row,
                index: ramp.members.len(),
                encoder: record[3] & 2 != 0,
            });
            ramp.members.push(at);
            drives.pending.push(at);
        }
    }

    /// Each sample is a ramp index and two bits (moving, active).
    pub fn drive_samples(&mut self, words: &[u32]) {
        for pair in words.as_chunks::<2>().0 {
            let row = pair[0] as usize;
            let Some(ramp) = self.drives.ramps.get_mut(row) else {
                continue;
            };
            let wake = !ramp.active;
            let active = pair[1] & 2 != 0;
            ramp.active = active;
            ramp.moving = pair[1] & 1 != 0;
            if !active {
                self.drives.pending.extend_from_slice(&ramp.members);
            }
            if wake {
                for i in 0..ramp.members.len() {
                    let at = self.drives.ramps[row].members[i];
                    self.select(at, true, false);
                }
            }
        }
    }

    /// The final speed is published before a stopped drive sleeps. A mixed
    /// device retains its own wake policy, even when its ramp has settled.
    pub fn drive_finish(&mut self) {
        while let Some(at) = self.drives.pending.pop() {
            if self.instructions[at] <= 0 {
                continue;
            }
            let link = self.drives.links[at].unwrap();
            let ramp = &self.drives.ramps[link.ramp];
            if !ramp.active {
                let counting = link.encoder && ramp.moving;
                self.select(at, counting, counting);
            }
        }
    }
}

thread_local! {
    static BUFFER: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_drive_buffer(len: usize) -> *mut u32 {
    BUFFER.with_borrow_mut(|v| {
        v.resize(len, 0);
        v.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_drive_update(bind: bool, len: usize) {
    BUFFER.with_borrow(|v| {
        if let Some(words) = v.get(..len) {
            RUN.with_borrow_mut(|s| {
                if bind {
                    s.drive_bind(words)
                } else {
                    s.drive_samples(words)
                }
            });
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_drive_finish() {
    RUN.with_borrow_mut(Schedule::drive_finish);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_ramp_spans_multiple_batches_and_rewires_while_moving() {
        let mut s = Schedule::default();
        let p = s.bind(401);
        p.fill(1);
        p[400] = -1;
        for at in 0..401 {
            s.drive_bind(&[at, 0, 0, (at == 20) as u32 * 2]);
        }
        s.drive_finish();
        assert_eq!(s.next(0), 400);
        s.drive_samples(&[0, 3]);
        assert_eq!(s.batch(0, &mut [0; 512]), 512);
        assert_eq!(s.batch(256, &mut [0; 512]), 290);
        s.drive_finish();
        s.drive_bind(&[38, 1, 0, 0]);
        s.drive_samples(&[0, 1]);
        assert_eq!(s.next(0), 0);
        s.drive_finish();
        assert_eq!(s.next(0), 20);
        assert!(s.counting(20));
        assert_eq!(s.next(21), 400);
        s.drive_samples(&[1, 1]);
        assert_eq!(s.next(21), 38);
        s.drive_finish();
        s.drive_samples(&[0, 0]);
        assert!(!s.counting(20));
        assert_eq!(s.next(39), 39);
        s.drive_finish();
        assert_eq!(s.next(0), 400);
        s.bind(1);
        s.drive_samples(&[0, 0]);
        s.drive_finish();
        assert_eq!(s.next(0), 0);
    }
}
