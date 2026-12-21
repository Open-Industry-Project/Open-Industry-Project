//! The ordered pose sample shared by contact queries, publication and drawing.
//! IDs identify bodies. Rows only identify poses within the current layout.
use std::sync::Arc;

pub type Position = [f32; 3];
pub type Rotation = [f32; 4];
pub type Packed = [f32; 7];

#[derive(Clone, Copy)]
pub struct Columns<'a> {
    pub positions: &'a [Position],
    pub rotations: &'a [Rotation],
}

// Each order has its own sample sequence. A fork can reach the same
// sequence number with different poses, so it starts a distinct stream.
#[derive(Default)]
struct Order {
    ids: Arc<Vec<u32>>,
    revision: u64,
    rotated: u64,
}

impl Clone for Order {
    fn clone(&self) -> Self {
        Self {
            ids: Arc::new(self.ids.as_ref().clone()),
            revision: self.revision,
            rotated: self.rotated,
        }
    }
}

impl Order {
    fn track(&mut self, ids: impl Iterator<Item = u32>) {
        if let Some(rows) = Arc::get_mut(&mut self.ids) {
            rows.clear();
            rows.extend(ids);
        } else {
            self.ids = Arc::new(ids.collect());
        }
        self.revision = 0;
        self.rotated = 0;
    }
}

/// A reader retains the order and a number, never the payload.
pub struct Cursor {
    ids: Arc<Vec<u32>>,
    revision: Option<u64>,
}

impl Cursor {
    /// The destination changed independently. Keep checking its bound identities.
    pub fn invalidate(&mut self) {
        self.revision = None;
    }
}

/// The same packed rows serve all readers until the next world mutation.
#[derive(Clone, Copy)]
pub struct Sample<'a> {
    order: &'a Order,
    poses: &'a [Packed],
    changed: &'a [u32],
}

#[derive(Debug, PartialEq, Eq)]
pub struct Update<'a> {
    /// None means visit the complete sample. An empty slice means no changes.
    pub rows: Option<&'a [u32]>,
    pub rotated: bool,
}

impl<'a> Sample<'a> {
    pub fn poses(self) -> &'a [Packed] {
        self.poses
    }

    pub fn ids(self) -> &'a [u32] {
        &self.order.ids
    }

    pub fn cursor(self) -> Cursor {
        Cursor {
            ids: Arc::clone(&self.order.ids),
            revision: Some(self.order.revision),
        }
    }

    /// A discontinuity can require all rows while every orientation is still valid.
    pub fn since(self, previous: Option<&Cursor>) -> Result<Update<'a>, &'static str> {
        if let Some(p) = previous {
            if let Some(last) = p.revision
                && Arc::ptr_eq(&p.ids, &self.order.ids)
            {
                let rows = if last == self.order.revision {
                    Some(&[][..])
                } else if last + 1 == self.order.revision && !self.changed.is_empty() {
                    Some(self.changed)
                } else {
                    None
                };
                return Ok(Update {
                    rows,
                    rotated: last < self.order.rotated,
                });
            }
            if p.ids != self.order.ids {
                return Err("Motion order changed");
            }
        }
        Ok(Update {
            rows: None,
            rotated: true,
        })
    }
}

/// A prescribed sample for one loose product, already in world coordinates.
#[derive(Clone, Copy, Default)]
#[repr(C)]
pub struct Supplied {
    pub row: u32,
    pub position: Position,
    pub rotation: Rotation,
}

// Both indices are one-based. Ordinary loads allocate neither table.
#[derive(Default, Clone, Copy)]
struct Member {
    previous: u32,
    local: u32,
}

#[derive(Default, Clone)]
pub struct Motion {
    members: Vec<Member>,
    locals: Vec<crate::rig::Pose>,
    prescribed: Vec<usize>,
    order: Order,
    packed: Vec<Packed>,
    changes: Vec<u32>,
    positions: Vec<Position>,
    rotations: Vec<Rotation>,
    pending: u32,
    column_rows: Vec<u32>,
    full_columns: bool,
    dirty: Vec<u64>,
    dirty_count: usize,
}

const POSITION: u32 = 1;
const ROTATION: u32 = 2;
// Only translations in the factory floor plane. A flow reader can reuse height and tilt.
const HORIZONTAL: u32 = 4;

impl Motion {
    pub fn track(&mut self, ids: impl Iterator<Item = u32>) {
        self.order.track(ids);
        self.members.clear();
        self.locals.clear();
        self.prescribed.clear();
        self.changes.clear();
        self.packed.clear();
        self.packed.resize(self.order.ids.len(), [0.; 7]);
        self.pending = POSITION | ROTATION;
        self.column_rows.clear();
        self.full_columns = true;
        self.dirty.clear();
        self.dirty.resize(self.order.ids.len().div_ceil(64), 0);
        self.dirty_count = self.order.ids.len();
    }

    pub fn ids(&self) -> &[u32] {
        &self.order.ids
    }

    /// Link rows in reverse insertion order. A single move marks every
    /// product on the same body, including non-adjacent pieces of a pallet.
    pub fn link(&mut self, row: usize, previous: usize) {
        assert!(previous < row && self.order.ids[previous] == self.order.ids[row]);
        self.members.resize(self.order.ids.len(), Member::default());
        self.members[row].previous = (previous + 1) as u32;
    }

    /// Bind local poses immediately after track, before the first sample.
    pub fn attachments(&mut self, rows: impl Iterator<Item = usize>) -> &mut [crate::rig::Pose] {
        assert!(self.changes.is_empty() && self.locals.is_empty());
        self.members.resize(self.order.ids.len(), Member::default());
        for row in rows {
            assert_eq!(self.members[row].local, 0);
            self.locals.push(crate::rig::Pose {
                p: [0.; 3],
                q: [0., 0., 0., 1.],
            });
            self.members[row].local = self.locals.len() as u32;
        }
        &mut self.locals
    }

    /// Multiple moves between reads still yield at most one change per row.
    pub fn moved(&mut self, mut row: usize) {
        loop {
            let word = &mut self.dirty[row / 64];
            let bit = 1u64 << (row % 64);
            if *word & bit != 0 {
                break;
            }
            *word |= bit;
            self.dirty_count += 1;
            let Some(member) = self.members.get(row) else {
                break;
            };
            if member.previous == 0 {
                break;
            }
            row = member.previous as usize - 1;
        }
    }

    pub fn sample_moved(
        &mut self,
        read: impl FnMut(u32) -> Option<(Position, Rotation)>,
    ) -> Option<usize> {
        self.sample_with(&[], read)
    }

    /// A prescribed pose wins over its kinematic proxy, including while the
    /// proxy sleeps. Require one ascending list of loose product rows.
    pub fn sample_with(
        &mut self,
        supplied: &[Supplied],
        read: impl FnMut(u32) -> Option<(Position, Rotation)>,
    ) -> Option<usize> {
        let mut last = None;
        for input in supplied {
            let i = input.row as usize;
            if i >= self.order.ids.len()
                || last.is_some_and(|j| i <= j)
                || self.members.get(i).is_some_and(|m| m.local != 0)
            {
                return None;
            }
            last = Some(i);
        }
        if !self.prescribed.is_empty() || !supplied.is_empty() {
            // A missing external sample hands the row back to its physical body.
            for i in 0..self.prescribed.len() {
                self.moved(self.prescribed[i]);
            }
            self.prescribed.clear();
            for input in supplied {
                self.moved(input.row as usize);
                self.prescribed.push(input.row as usize);
            }
        }
        if self.dirty_count * 4 >= self.order.ids.len() {
            return self.sample_all(supplied, read);
        }
        let mut dirty = std::mem::take(&mut self.dirty);
        let rows = dirty.iter().enumerate().flat_map(|(i, &mask)| {
            let mut left = mask;
            std::iter::from_fn(move || {
                if left == 0 {
                    return None;
                }
                let row = 64 * i + left.trailing_zeros() as usize;
                left &= left - 1;
                Some(row)
            })
        });
        let count = self.update::<false>(rows, read, supplied);
        if count.is_some() {
            dirty.fill(0);
            self.dirty_count = 0;
        }
        self.dirty = dirty;
        count
    }

    /// Changes are in row order. A retired body requires a new layout.
    pub fn sample(
        &mut self,
        read: impl FnMut(u32) -> Option<(Position, Rotation)>,
    ) -> Option<usize> {
        self.prescribed.clear();
        self.sample_all(&[], read)
    }

    fn sample_all(
        &mut self,
        supplied: &[Supplied],
        read: impl FnMut(u32) -> Option<(Position, Rotation)>,
    ) -> Option<usize> {
        let rows = 0..self.order.ids.len();
        // Choose once per batch so a line of loose cases reads only its body poses.
        let count = if self.locals.is_empty() && supplied.is_empty() {
            self.update::<true>(rows, read, &[])?
        } else {
            self.update::<false>(rows, read, supplied)?
        };
        self.dirty.fill(0);
        self.dirty_count = 0;
        Some(count)
    }

    fn update<const DIRECT: bool>(
        &mut self,
        rows: impl Iterator<Item = usize>,
        mut read: impl FnMut(u32) -> Option<(Position, Rotation)>,
        mut supplied: &[Supplied],
    ) -> Option<usize> {
        let mut mask = 0;
        let mut vertical = false;
        self.changes.clear();
        for i in rows {
            let id = self.order.ids[i];
            let old = &mut self.packed[i];
            let Some((position, rotation)) = read(id) else {
                // A partial sample is never publishable. Refresh all columns on retry.
                self.changes.clear();
                self.dirty_count = self.order.ids.len();
                self.full_columns = true;
                self.pending = POSITION | ROTATION;
                self.order.revision += 1;
                self.order.rotated = self.order.revision;
                return None;
            };
            let (position, rotation) = if DIRECT {
                (position, rotation)
            } else if let [input, rest @ ..] = supplied
                && input.row as usize == i
            {
                supplied = rest;
                (input.position, input.rotation)
            } else if let Some(m) = self.members.get(i)
                && m.local != 0
            {
                self.locals[m.local as usize - 1].on_body(position, rotation)
            } else {
                (position, rotation)
            };
            let previous = old.map(f32::to_bits);
            let moved = position.map(f32::to_bits) != previous[..3];
            let rotated = rotation.map(f32::to_bits) != previous[3..];
            if moved || rotated {
                self.changes.push(i as u32);
                vertical |= position[1].to_bits() != previous[1];
                mask |= moved as u32 | ((rotated as u32) << 1);
                old[..3].copy_from_slice(&position);
                old[3..].copy_from_slice(&rotation);
            }
        }
        // The trailing word keeps the changed rows and the column mask in one transfer.
        if !self.full_columns && mask != 0 {
            if (self.column_rows.len() + self.changes.len()) * 2 >= self.order.ids.len() {
                self.full_columns = true;
            } else {
                self.column_rows.extend_from_slice(&self.changes);
            }
        }
        if mask != 0 {
            self.order.revision += 1;
            if mask & ROTATION != 0 {
                self.order.rotated = self.order.revision;
            }
        }
        self.pending |= mask;
        if mask == POSITION && !vertical {
            mask |= HORIZONTAL;
        }
        self.changes.push(mask);
        Some(self.changes.len() - 1)
    }

    pub fn snapshot(&self) -> Option<Sample<'_>> {
        if self.dirty_count != 0 {
            return None;
        }
        let (_, changed) = self.changes.split_last()?;
        Some(Sample {
            order: &self.order,
            poses: &self.packed,
            changed,
        })
    }

    pub fn packed(&self) -> &[Packed] {
        &self.packed
    }
    pub fn changes(&self) -> &[u32] {
        &self.changes
    }

    /// A headless run doing only spatial queries never materializes split columns.
    /// Skipped samples can change rows outside the last change list.
    pub fn columns(&mut self) -> Columns<'_> {
        if self.pending != 0 {
            let rows = &self.packed;
            let n = rows.len();
            self.positions.resize(n, [0.; 3]);
            self.rotations.resize(n, [0.; 4]);
            if self.full_columns {
                if self.pending & POSITION != 0 {
                    for (p, row) in self.positions.iter_mut().zip(rows) {
                        p.copy_from_slice(&row[..3]);
                    }
                }
                if self.pending & ROTATION != 0 {
                    for (q, row) in self.rotations.iter_mut().zip(rows) {
                        q.copy_from_slice(&row[3..]);
                    }
                }
            } else {
                for &i in &self.column_rows {
                    let i = i as usize;
                    self.positions[i].copy_from_slice(&rows[i][..3]);
                    self.rotations[i].copy_from_slice(&rows[i][3..]);
                }
            }
            self.pending = 0;
            self.column_rows.clear();
            self.full_columns = false;
        }
        Columns {
            positions: &self.positions,
            rotations: &self.rotations,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn horizontal_requires_every_updated_row_to_keep_its_height_and_orientation() {
        let mut m = Motion::default();
        m.track(0..64);
        let mut now = [([0.; 3], [0., 0., 0., 1.]); 64];
        m.sample(|i| Some(now[i as usize])).unwrap();
        for row in [0, 5, 63] {
            m.moved(row);
            now[row].0[0] = 1.;
        }
        m.sample_moved(|i| Some(now[i as usize])).unwrap();
        assert_eq!(m.changes(), &[0, 5, 63, POSITION | HORIZONTAL]);
        now[0].0[1] = 1.;
        now[63].0[0] = 2.;
        m.sample(|i| Some(now[i as usize])).unwrap();
        assert_eq!(m.changes(), &[0, 63, POSITION]);
        now[0].1 = [0., 1., 0., 0.];
        now[63].0[0] = 3.;
        m.sample(|i| Some(now[i as usize])).unwrap();
        assert_eq!(m.changes(), &[0, 63, POSITION | ROTATION]);
    }

    #[test]
    fn columns_follow_sparse_skipped_and_reordered_samples() {
        let mut m = Motion::default();
        m.track(10..21);
        let mut now = [([0.; 3], [0., 0., 0., 1.]); 11];
        assert_eq!(m.sample(|id| Some(now[id as usize - 10])), Some(11));
        assert_eq!(m.changes().last(), Some(&2));
        assert!(m.rotations.is_empty());
        assert_eq!(m.columns().rotations[4], now[4].1);
        now[2].0[1] = -0.;
        m.sample(|id| Some(now[id as usize - 10])).unwrap();
        assert_eq!(m.changes(), &[2, 1]);
        assert!(m.columns().positions[2][1].is_sign_negative());
        now[3].0[2] = 17.;
        m.sample(|id| Some(now[id as usize - 10])).unwrap();
        assert_eq!(m.changes(), &[3, POSITION | HORIZONTAL]);
        now[4].1 = [0., 1., 0., 0.];
        m.sample(|id| Some(now[id as usize - 10])).unwrap();
        assert_eq!(m.changes(), &[4, 2]);
        let c = m.columns();
        assert_eq!(c.rotations[4], now[4].1);
        assert_eq!(c.positions[3], now[3].0);
        m.track([14, 13].into_iter());
        m.sample(|id| Some(now[id as usize - 10])).unwrap();
        assert_eq!(m.columns().rotations, &[now[4].1, now[3].1]);
        assert_eq!(m.sample(|_| None), None);
        m.track(std::iter::empty());
        assert!(m.columns().positions.is_empty());
    }

    #[test]
    fn each_view_tracks_its_own_gaps_forks_and_rebindings() {
        let mut m = Motion::default();
        m.track(0..10);
        assert!(m.snapshot().is_none());
        let mut state = [([0.; 3], [0., 0., 0., 1.]); 10];
        m.sample(|id| Some(state[id as usize])).unwrap();
        let start = m.snapshot().unwrap();
        assert_eq!(
            start.since(None),
            Ok(Update {
                rows: None,
                rotated: true
            })
        );
        let slow = start.cursor();
        for i in 0..2 {
            state[i].0[0] = 10.;
            m.moved(i);
            assert!(m.snapshot().is_none());
            m.sample_moved(|j| Some(state[j as usize])).unwrap();
            let sample = m.snapshot().unwrap();
            let rows = if i == 0 { Some([0].as_slice()) } else { None };
            assert_eq!(
                sample.since(Some(&slow)),
                Ok(Update {
                    rows,
                    rotated: false
                })
            );
            let fast = sample.cursor();
            assert_eq!(
                sample.since(Some(&fast)),
                Ok(Update {
                    rows: Some(&[]),
                    rotated: false
                })
            );
        }
        let branch = m.clone();
        let fork = branch.snapshot().unwrap().cursor();
        assert_eq!(
            m.snapshot().unwrap().since(Some(&fork)),
            Ok(Update {
                rows: None,
                rotated: true
            })
        );
        state[3].1 = [1., 0., 0., 0.];
        m.sample(|id| Some(state[id as usize])).unwrap();
        m.sample(|id| Some(state[id as usize])).unwrap();
        assert_eq!(
            m.snapshot().unwrap().since(Some(&slow)),
            Ok(Update {
                rows: None,
                rotated: true
            })
        );
        let last = m.snapshot().unwrap().cursor();
        state[0].0[0] = 15.;
        assert!(
            m.sample(|i| (i != 4).then_some(state[i as usize]))
                .is_none()
        );
        assert!(m.snapshot().is_none());
        m.sample_moved(|id| Some(state[id as usize])).unwrap();
        assert_eq!(m.columns().positions[0][0], 15.);
        assert_eq!(
            m.snapshot().unwrap().since(Some(&last)),
            Ok(Update {
                rows: None,
                rotated: true
            })
        );
        m.track((0..10).rev());
        m.sample(|id| Some(state[id as usize])).unwrap();
        assert!(m.snapshot().unwrap().since(Some(&slow)).is_err());
    }
}
