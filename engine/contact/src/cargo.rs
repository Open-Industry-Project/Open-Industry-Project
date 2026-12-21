//! Logical products keep their identities when several pieces share a rigid body.
//! Dense rows preserve creation order. Slots survive row shifts until removal.

use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Default)]
pub(crate) struct Cargo {
    spawned: u32,
    rows: Vec<Product>,
    slots: Vec<u32>,
    free: Vec<u32>,
    units: BTreeMap<u32, Vec<u32>>,
}

#[derive(Clone)]
struct Product {
    id: u32,
    radius_sq: f64,
    anchor: u32,
    holder: u8,
}

impl Cargo {
    pub fn spawned(&self) -> u32 {
        self.spawned
    }

    // A transfer from a guided line only materializes the surviving products.
    pub fn skip_to(&mut self, spawned: u32) -> bool {
        if spawned < self.spawned {
            return false;
        }
        self.spawned = spawned;
        true
    }

    pub fn add(&mut self, hx: f64, hy: f64, hz: f64) -> u32 {
        let Some(id) = self.spawned.checked_add(1) else {
            return 0;
        };
        self.spawned = id;
        let slot = self.free.pop().unwrap_or(self.rows.len() as u32);
        self.slots.push(slot);
        self.rows.push(Product {
            id,
            anchor: 0,
            holder: 0,
            radius_sq: hx * hx + hy * hy + hz * hz,
        });
        id
    }

    // Removing an individual piece requires a split before destruction.
    // Disposal can instead release a shared body with its last surviving piece.
    pub fn remove(&mut self, row: usize, id: u32) -> u32 {
        let Some(p) = self.rows.get(row).filter(|p| p.id == id) else {
            return 0;
        };
        let mut result = 1;
        if let Some(members) = self.units.get_mut(&p.anchor) {
            members.retain(|&m| m != id);
            if members.is_empty() {
                self.units.remove(&p.anchor);
            } else {
                result = 2;
            }
        }
        self.free.push(self.slots.remove(row));
        self.rows.remove(row);
        result
    }

    fn get(&self, id: u32) -> Option<&Product> {
        self.rows.get(self.row(id) as usize)
    }

    fn assign(&mut self, id: u32, anchor: u32, holder: u8) {
        let row = self.row(id) as usize;
        self.rows[row].anchor = anchor;
        self.rows[row].holder = holder;
    }

    pub fn split(&mut self, anchor: u32) -> bool {
        let Some(members) = self.units.remove(&anchor) else {
            return false;
        };
        for id in members {
            self.assign(id, 0, 0);
        }
        true
    }

    /// Return the bodies to replace in first-occurrence order, followed by
    /// riders to detach in seat order. No mutation before the host builds the shape.
    pub fn plan(&self, ids: &[u32], assembly: bool, out: &mut Vec<f32>) -> i32 {
        let Some(&base) = ids.first() else { return -1 };
        let mut selected = BTreeSet::new();
        let mut roots = BTreeSet::new();
        out.clear();
        out.push(0.);
        for &id in ids {
            let Some(p) = self.get(id) else { return -1 };
            let root = if p.anchor == 0 { id } else { p.anchor };
            if !selected.insert(id) || (p.holder != 0 && !(assembly && root == base)) {
                return -1;
            }
            if roots.insert(root) {
                if assembly && root != id {
                    return -1;
                }
                out.push(f32::from_bits(root));
            }
        }
        if !assembly
            && roots.len() == 1
            && self
                .units
                .get(roots.first().unwrap())
                .is_some_and(|v| v.len() == ids.len())
        {
            return -2;
        }
        out[0] = f32::from_bits(roots.len() as u32);
        if assembly {
            for root in roots {
                if let Some(members) = self.units.get(&root) {
                    for id in members {
                        if !selected.contains(id) {
                            // A seated subassembly must travel intact.
                            if root != base {
                                return -1;
                            }
                            out.push(f32::from_bits(*id));
                        }
                    }
                }
            }
        }
        out.len() as i32
    }

    pub fn bind(&mut self, members: Vec<u32>) -> bool {
        let Some(&anchor) = members.first() else {
            return false;
        };
        let Some(base) = self.get(anchor) else {
            return false;
        };
        let holder = base.holder;
        let mut plan = Vec::new();
        if self.plan(&members, true, &mut plan) < 0 {
            return false;
        }
        for root in &plan[1..=plan[0].to_bits() as usize] {
            self.split(root.to_bits());
        }
        if members.len() > 1 {
            for &id in &members {
                self.assign(id, anchor, holder);
            }
            self.units.insert(anchor, members);
        } else {
            self.assign(anchor, 0, holder);
        }
        true
    }

    // A pin, a pilot or a gripper holds one physical body. Report all affected
    // logical pieces so the host can update its references to the owning rig.
    pub fn hold(&mut self, id: u32, holder: u8, out: &mut Vec<f32>) -> usize {
        out.clear();
        let Some(p) = self.get(id) else { return 0 };
        let anchor = p.anchor;
        if let Some(members) = self.units.get(&anchor) {
            out.extend(members.iter().copied().map(f32::from_bits));
        } else {
            out.push(f32::from_bits(id));
        }
        for entry in out.iter() {
            self.assign(entry.to_bits(), anchor, holder);
        }
        out.len()
    }

    pub fn slots(&self) -> &[u32] {
        &self.slots
    }

    /// Product ids, optional unit anchors, then linear or linear and angular
    /// velocity in row order. Use the same body state as single-product reads
    /// so transported products and deformable parcels report their actual speed.
    pub fn velocities(
        &self,
        factory: &crate::Factory,
        count: usize,
        full: bool,
        out: &mut Vec<f32>,
    ) -> bool {
        let keys = factory.world.motion.ids();
        if self.rows.len() != count || keys.len() != count {
            return false;
        }
        out.clear();
        out.reserve(count * if full { 8 } else { 4 });
        out.extend(self.rows.iter().map(|p| f32::from_bits(p.id)));
        if full {
            out.extend(self.rows.iter().map(|p| f32::from_bits(p.anchor)));
        }
        for &key in keys {
            let Some(body) = factory.state(key) else {
                return false;
            };
            out.extend(body.linear);
            if full {
                out.extend(body.angular);
            }
        }
        true
    }

    pub fn row(&self, id: u32) -> i32 {
        self.rows
            .binary_search_by_key(&id, |p| p.id)
            .map_or(-1, |i| i as i32)
    }

    pub fn radius(&self) -> f64 {
        self.rows
            .iter()
            .fold(0_f64, |r, p| r.max(p.radius_sq))
            .sqrt()
    }

    pub fn clear(&self, poses: &[[f32; 7]], rows: &[u32], lo: [f64; 3], hi: [f64; 3]) -> bool {
        if poses.len() != self.rows.len() {
            return false;
        }
        rows.iter().all(|&row| {
            let i = row as usize;
            let p = poses[i];
            let distance = |axis: usize| {
                let x = p[axis] as f64;
                (lo[axis] - x).max(x - hi[axis]).max(0.)
            };
            let (dx, dy, dz) = (distance(0), distance(1), distance(2));
            dx * dx + dy * dy + dz * dz > self.rows[i].radius_sq + 1e-6
        })
    }
}

/// Return descending indices so the host can release holds and delete rows
/// without changing the indices of later removals in the same batch.
pub(crate) fn fallen(poses: &[[f32; 7]], changed: Option<&[u32]>, limit: f64, out: &mut Vec<f32>) {
    out.clear();
    for i in (0..changed.map_or(poses.len(), <[u32]>::len)).rev() {
        let row = changed.map_or(i as u32, |rows| rows[i]);
        if (poses[row as usize][1] as f64) < limit {
            out.push(f32::from_bits(row));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holes_and_forks_keep_ids_monotone_and_slots_stable() {
        let mut c = Cargo::default();
        assert!(c.skip_to(4));
        assert_eq!(c.add(3., 4., 0.), 5);
        assert!(c.skip_to(9));
        assert_eq!(c.add(1., 0., 0.), 10);
        assert!(!c.skip_to(8));
        let original = c.clone();
        assert_eq!(c.remove(0, 10), 0);
        assert_eq!(c.remove(0, 5), 1);
        assert_eq!(c.add(1., 0., 0.), 11);
        assert_eq!(c.slots(), &[1, 0]);
        assert_eq!((c.row(5), c.row(10), c.row(11)), (-1, 0, 1));
        assert_eq!(c.radius(), 1.);
        assert_eq!(original.slots(), &[0, 1]);
        assert_eq!(original.radius(), 5.);
        assert_eq!(original.spawned(), 10);
    }

    #[test]
    fn holds_follow_rebuilt_assemblies_and_disposal_releases_one_body() {
        let mut c = Cargo::default();
        for _ in 0..5 {
            c.add(1., 1., 1.);
        }
        let mut rows = vec![];
        assert!(c.bind(vec![2, 1]));
        assert!(c.bind(vec![3, 5]));
        assert_eq!(c.plan(&[1, 2], false, &mut rows), -2);
        assert_eq!(c.plan(&[1, 1], false, &mut rows), -1);
        assert_eq!(c.hold(1, 2, &mut rows), 2);
        assert_eq!(c.plan(&[2, 4], false, &mut rows), -1);
        assert!(!c.bind(vec![2, 1, 3]));
        assert!(c.bind(vec![2, 3, 5]));
        assert_eq!(c.get(1).unwrap().holder, 0);
        assert_eq!(c.get(5).unwrap().holder, 2);
        let mut fork = c.clone();
        assert_eq!(fork.hold(5, 0, &mut rows), 3);
        assert!(fork.split(2));
        assert_eq!(fork.get(5).unwrap().anchor, 0);
        assert_eq!(c.remove(1, 2), 2);
        assert_eq!(c.remove(3, 5), 2);
        assert_eq!(c.remove(1, 3), 1);
        assert!(c.units.is_empty());
    }

    #[test]
    fn cull_uses_the_exact_change_set_and_keeps_threshold_rows() {
        let mut poses = [[0.; 7]; 4];
        for (p, y) in poses.iter_mut().zip([-6., -5., -7., -10.]) {
            p[1] = y;
        }
        let mut out = Vec::new();
        fallen(&poses, Some(&[0, 1, 3]), -5., &mut out);
        assert_eq!(out.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), [3, 0]);
        fallen(&poses, None, -5., &mut out);
        assert_eq!(
            out.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            [3, 2, 0]
        );
    }
}
