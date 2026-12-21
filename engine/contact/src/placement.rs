use super::*;
use parry3d::bounding_volume::BoundingVolume;

impl Factory {
    // Spawn diagnostics still see the authored pose before the first step.
    // Resolve overlap with the ground vertically so a deep penetration
    // cannot push the product sideways or tip the stack.
    pub(super) fn settle_new_bodies(&mut self) {
        let Some((floor_id, floor)) = self.floor else {
            return;
        };
        for row in 0..self.placed.len() {
            let id = self.placed[row];
            let Some(h) = self.handle(id) else { continue };
            let b = &self.world.bodies[h];
            if !b.is_dynamic() || b.pose.translation.y < floor.center().y {
                continue;
            }
            let Some(aabb) = self.bounds(id) else {
                continue;
            };
            let depth = floor.maxs.y - aabb.mins.y;
            if depth > 0.005
                && aabb.mins.x >= floor.mins.x
                && aabb.mins.z >= floor.mins.z
                && aabb.maxs.x <= floor.maxs.x
                && aabb.maxs.z <= floor.maxs.z
            {
                let pos = b.pose.translation + Vector::Y * depth;
                if Self::upright_box(b, &self.world.colliders) {
                    self.separate_column(floor_id, h, aabb, depth);
                }
                let body = &mut self.world.bodies[h];
                body.translate(pos, &mut self.world.motion);
                self.edits.extend_from_slice(body.colliders());
            }
        }
    }

    fn upright_box(b: &Solid, colliders: &Surfaces) -> bool {
        b.is_dynamic()
            && b.colliders().len() == 1
            && colliders[b.colliders()[0]]
                .shape()
                .as_round_cuboid()
                .is_some()
            && (b.rotation().inverse() * Vector::Y).abs().max_element() > 0.99999
    }

    // A dispenser below floor level can insert a product directly under a
    // resting column. Retain vertical order while there is space to do so.
    // Any eccentric load, obstacle or moving body needs the ordinary solver.
    fn separate_column(&mut self, floor: u32, inserted: BodyKey, mut bounds: Aabb, mut lift: f32) {
        let mut column = Vec::new();
        let start = &self.world.bodies[inserted];
        let basis = &self.world.colliders[start.colliders()[0]];
        loop {
            let mut sweep = bounds;
            sweep.maxs.y += lift;
            let mut next = None;
            for (_, c) in self.surfaces_in(None, &sweep) {
                let h = c.parent;
                if h == inserted
                    || h.0 == floor
                    || !basis.interacts(c)
                    || column.iter().any(|&(k, _)| k == h)
                {
                    continue;
                }
                let other = c.compute_aabb();
                if !sweep.intersects(&other) || sweep.maxs.y - other.mins.y < 0.001 {
                    continue;
                }
                let b = &self.world.bodies[h];
                let d = b.pose.translation - start.pose.translation;
                if !Self::upright_box(b, &self.world.colliders)
                    || d.y <= 0.
                    || d.x * d.x + d.z * d.z > 0.000004
                    || b.linear.length_squared() > 0.0004
                    || b.angular.length_squared() > 0.0004
                {
                    return;
                }
                if next.is_none_or(|(_, y): (_, Aabb)| other.mins.y < y.mins.y) {
                    next = Some((h, other))
                }
            }
            let Some((h, other)) = next else { break };
            lift = sweep.maxs.y - other.mins.y;
            bounds = other;
            column.push((h, lift));
        }
        for (h, lift) in column {
            let b = &mut self.world.bodies[h];
            b.translate(
                b.pose.translation + Vector::Y * lift,
                &mut self.world.motion,
            );
            self.edits.extend_from_slice(b.colliders());
        }
    }
}
