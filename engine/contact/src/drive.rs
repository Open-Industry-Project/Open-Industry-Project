use super::*;

// The host binds drives to these slots when building a layout. Entries hold
// kind, world velocity, yaw rate, pivot XZ, local up and flow, and grip.
pub type Facet = [f64; 16];
#[derive(Default, Clone)]
pub(crate) struct Drives {
    table: Vec<Facet>,
    // One byte per slot. A step reads the writes since its last plan,
    // including writes to a neighbouring deck under the same carton.
    pub(super) writes: Vec<u8>,
    pub simplified: bool,
    pub raw_edges: bool,
    pub separate_decks: bool,
    pub supports: Vec<(u32, SurfaceKey)>,
    pub neighbours: Vec<Vec<BodyKey>>,
}

impl Drives {
    pub(super) fn unlink(&mut self, key: BodyKey) {
        if key.index() < self.neighbours.len() {
            for other in std::mem::take(&mut self.neighbours[key.index()]) {
                self.neighbours[other.index()].retain(|&h| h != key);
            }
        }
    }
}

impl Factory {
    pub(crate) fn drive_table(&mut self, count: usize) -> &mut [Facet] {
        self.drives.table.resize(count, [0.; 16]);
        self.drives.writes.resize(count, 1);
        &mut self.drives.table
    }

    pub fn reserve_drives(&mut self, count: usize) -> &mut [Facet] {
        self.drive_table(count);
        self.drives.writes.fill(1);
        &mut self.drives.table
    }

    pub fn drive_mut(&mut self, slot: usize) -> &mut Facet {
        self.drives.writes[slot] = 1;
        &mut self.drives.table[slot]
    }

    pub fn register_deck(&mut self, id: u32, base: u32, count: u32) {
        self.transport.disturb();
        if self.raw {
            return;
        }
        let Some(h) = self.handle(id) else { return };
        let cols = self.world.bodies[h].colliders();
        for c in cols {
            let collider = &mut self.world.colliders[*c];
            if count == 0 {
                collider.rail = true;
                continue;
            }
            let relative = if cols.len() == 1 && count == 1 {
                1
            } else {
                collider.facet
            };
            if relative == 0 || relative > count {
                continue;
            }
            collider.drive = base + relative;
        }
    }

    pub fn link(&mut self, a: u32, b: u32) {
        let (Some(a), Some(b)) = (self.handle(a), self.handle(b)) else {
            return;
        };
        let neighbours = &mut self.drives.neighbours;
        for (first, second) in [(a, b), (b, a)] {
            let i = first.index();
            if neighbours.len() <= i {
                neighbours.resize_with(i + 1, Vec::new);
            }
            neighbours[i].push(second);
        }
    }
}

pub(crate) fn vector(t: &Facet, field: usize) -> Vector {
    Vector::new(t[field] as f32, t[field + 1] as f32, t[field + 2] as f32)
}

impl Drives {
    pub(super) fn row(deck: &Surface) -> Option<std::num::NonZeroU32> {
        std::num::NonZeroU32::new(deck.drive)
    }

    pub(super) fn facet(&self, deck: &Surface) -> Option<&Facet> {
        self.table.get(Self::row(deck)?.get() as usize - 1)
    }

    pub(super) fn powered(&self, deck: &Surface) -> bool {
        self.facet(deck)
            .is_some_and(|f| vector(f, 1) != Vector::ZERO || f[0] == 2. && f[4] != 0.)
    }
}

impl Drives {
    pub(super) fn deck_face(
        &self,
        others: &Bodies,
        parent: BodyKey,
        t: &Facet,
        product: &Surface,
        mut normal: Vector,
        shallow: impl FnOnce() -> bool,
    ) -> Option<(Vector, f32)> {
        let body = &others[parent];
        let up = *body.rotation() * vector(t, 7);
        let flow = *body.rotation() * vector(t, 10);
        let mut support = if up.length_squared() < 0.5 {
            1.
        } else {
            normal.dot(up)
        };
        let along = normal.dot(flow);
        let internal = along.abs() > 0.02
            && support < 0.9995
            && self
                .neighbours
                .get(parent.index())
                .is_some_and(|others_at_seam| {
                    others_at_seam.iter().any(|h| {
                        others.get(*h).is_some_and(|r| {
                            (r.pose.translation - body.pose.translation).dot(flow) * along > 0.
                        })
                    })
                });
        if internal && along.abs() > 0.4 {
            return None;
        }
        // Ignore glancing guesses over flush top edges. A real side rail or
        // an exposed end still blocks the product.
        if !self.raw_edges && support > 0. && support < 0.9995 && along.abs() > 0.02 {
            let inv = product.rotation().inverse();
            let flat = (inv * up).abs().max_element() >= 0.9994;
            let face = (inv * normal).abs().max_element() >= 0.9994;
            // At an incline joint the rounded end of the next belt can
            // present a normal steeper than either running surface.
            if internal && support > 0.95 && !face && !flat {
                normal = up;
                support = 1.;
            } else if (flat || !face && support < 0.98)
                && shallow()
                && (support > 0.35 || flat && support > 0.02)
            {
                return None;
            }
        }
        Some((normal, support))
    }
}

pub(super) fn across_rail(rail: &Surface, load: &Surface, normal: Vector) -> bool {
    if !rail.rail {
        return false;
    }
    let inv = rail.position().inverse();
    let frame = rail.shape().compute_local_aabb();
    let shape = load.shape().compute_aabb(&(inv * load.position()));
    shape.mins.y >= frame.maxs.y - 0.003 && (inv.rotation * normal).y.abs() < 0.9995
}
