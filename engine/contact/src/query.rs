use super::*;
use parry3d::{
    bounding_volume::BoundingVolume,
    query::{ShapeCastOptions, contact},
    shape::Cuboid,
};

#[derive(Debug, Clone, Copy)]
pub struct Hit {
    pub id: u32,
    pub distance: f32,
    pub normal: Vector,
    pub point: Vector,
}

impl Factory {
    pub fn bounds(&self, id: u32) -> Option<Aabb> {
        let h = self.handle(id)?;
        let b = &self.world.bodies[h];
        let mut result = Aabb::new_invalid();
        for c in b.colliders() {
            let collider = &self.world.colliders[*c];
            let pose = b.position() * collider.local;
            // The editing, wake and layout bounds include the authored
            // corners. The contact skin only rounds the collision shape.
            for (local, shape) in geometry::parts(collider.shape()) {
                let at = pose * local;
                result.merge(&if shape.as_round_cuboid().is_some() {
                    shape.compute_local_aabb().transform_by(&at)
                } else {
                    shape.compute_aabb(&at)
                });
            }
        }
        Some(result)
    }

    pub fn touching(&self, first: u32, second: u32) -> bool {
        let (Some(a), Some(b)) = (self.handle(first), self.handle(second)) else {
            return false;
        };
        if !self.world.bodies[a].enabled || !self.world.bodies[b].enabled {
            return false;
        }

        if self.industrial.touching(first, second) {
            return true;
        }
        if self.parcels.forces(a).any(|(h, _)| h == b) {
            return true;
        }
        // Transport bodies use prescribed motion. Check the actual flat
        // bearing faces, including both decks while crossing a seam.
        if !self.riding(first) && !self.riding(second) {
            return false;
        }
        self.world.bodies[a].colliders().iter().any(|&ca| {
            self.world.bodies[b].colliders().iter().any(|&cb| {
                let (a, b) = (&self.world.colliders[ca], &self.world.colliders[cb]);
                a.enabled
                    && b.enabled
                    && a.interacts(b)
                    && contact(&a.pose, a.shape(), &b.pose, b.shape(), 0.0001)
                        .ok()
                        .flatten()
                        .is_some()
            })
        })
    }

    pub(super) fn surfaces_in<'a>(
        &'a self,
        exclude: Option<BodyKey>,
        bounds: &'a Aabb,
    ) -> impl Iterator<Item = (SurfaceKey, &'a Surface)> {
        self.tree.intersect_aabb(bounds).filter_map(move |leaf| {
            let (s, key) = self.world.colliders.leaf(leaf)?;
            (s.enabled && Some(s.parent) != exclude).then_some((key, s))
        })
    }

    pub fn ray(
        &mut self,
        origin: Vector,
        direction: Vector,
        length: f32,
        exclude: &[u32],
    ) -> Option<Hit> {
        self.ready();
        let ray = Ray::new(origin, direction);
        let test = |leaf, limit| {
            let (s, _) = self.world.colliders.leaf(leaf)?;
            if !s.enabled || exclude.contains(&s.parent.0) {
                return None;
            }
            s.shape()
                .cast_ray_and_get_normal(&s.pose, &ray, limit, true)
        };
        let (leaf, _) = self.tree.cast_ray(&ray, length, |leaf, limit| {
            test(leaf, limit).map(|hit| hit.time_of_impact)
        })?;
        let (s, _) = self.world.colliders.leaf(leaf)?;
        let result = test(leaf, length)?;
        Some(Hit {
            id: s.parent.0,
            distance: result.time_of_impact,
            normal: result.normal,
            point: origin + direction * result.time_of_impact,
        })
    }

    pub fn cast(
        &mut self,
        pose: Pose,
        shape: &Geometry,
        velocity: Vector,
        max_time: f32,
        exclude: u32,
    ) -> Option<Hit> {
        self.ready();
        let probe = shape.shape()?;
        let mut end = pose;
        end.translation += velocity * max_time;
        let bounds = probe.compute_swept_aabb(&pose, &end);
        let mut limit = max_time;
        let mut best: Option<Hit> = None;
        for (_, s) in self.surfaces_in(self.handle(exclude), &bounds) {
            if let Ok(Some(hit)) = parry3d::query::cast_shapes(
                &s.pose,
                Vector::ZERO,
                s.shape(),
                &pose,
                velocity,
                probe.as_ref(),
                ShapeCastOptions::with_max_time_of_impact(limit),
            ) {
                if hit.time_of_impact == limit && best.is_some_and(|b| b.id <= s.parent.0) {
                    continue;
                }
                limit = hit.time_of_impact;
                best = Some(Hit {
                    id: s.parent.0,
                    distance: limit,
                    normal: s.pose.rotation * hit.normal1,
                    point: s.pose.transform_point(hit.witness1),
                });
            }
        }
        best
    }

    pub fn overlaps(&mut self, aabb: Aabb, out: &mut Vec<u32>) {
        self.ready();
        out.clear();
        for (_, c) in self.surfaces_in(None, &aabb) {
            let h = c.parent;
            if geometry::parts(c.shape()).any(|(local, part)| {
                part.compute_aabb(&(*c.position() * local))
                    .intersects(&aabb)
            }) {
                out.push(h.0);
            }
        }
        out.sort_unstable();
        out.dedup();
    }

    /// Geometric proximity includes held and static pairs ignored by the solver.
    pub fn contacts(&mut self, id: u32, gap: f32, out: &mut Vec<Hit>) {
        self.proximity(id, gap, false, None, out)
    }

    /// A narrow overlap between two flat bearing faces can sit outside
    /// their rounded edges. Keep these reports separate from impulses.
    /// A stall query omits its own support and all tracked cargo before
    /// testing individual shapes. Other solids still use both face tests.
    pub fn cargo_contacts(&mut self, id: u32, gap: f32, support: Option<u32>, out: &mut Vec<Hit>) {
        self.proximity(id, gap, true, support, out)
    }

    fn proximity(
        &mut self,
        id: u32,
        gap: f32,
        authored: bool,
        support: Option<u32>,
        out: &mut Vec<Hit>,
    ) {
        self.ready();
        out.clear();
        let Some(h) = self.handle(id) else { return };

        self.neighbors(
            h,
            gap,
            authored,
            |other| {
                support.is_none_or(|deck| other.0 != deck && !self.world.bodies[other].tracked())
            },
            |other, at, shape, face, to, target| {
                let hit = contact(at, shape, to, target, gap)
                    .ok()
                    .flatten()
                    .or_else(|| contact(at, face?, to, &square(target)?, gap).ok().flatten());
                if let Some(hit) = hit {
                    out.push(Hit {
                        id: other.0,
                        distance: hit.dist,
                        normal: hit.normal1,
                        point: hit.point1,
                    });
                }
            },
        );
        out.sort_unstable_by(|a, b| a.id.cmp(&b.id).then(a.distance.total_cmp(&b.distance)));
        out.dedup_by_key(|hit| hit.id);
    }

    /// Filter entire bodies before testing their individual pieces.
    pub(super) fn neighbors(
        &self,
        h: BodyKey,
        gap: f32,
        authored: bool,
        include: impl Fn(BodyKey) -> bool,
        mut visit: impl FnMut(BodyKey, &Pose, &dyn Shape, Option<&Cuboid>, &Pose, &dyn Shape),
    ) {
        for shape in self.world.bodies[h].colliders() {
            let a = &self.world.colliders[*shape];
            for (local, shape) in geometry::parts(a.shape()) {
                let at = *a.position() * local;
                let face = if authored { square(shape) } else { None };
                // A rotated square corner can extend past the other body's
                // indexed AABB by at most (sqrt(3) - 1) times its radius.
                let span = match &face {
                    Some(c) => c.compute_aabb(&at).loosened(gap + geometry::BOX_RADIUS),
                    None => shape.compute_aabb(&at).loosened(gap),
                };
                for (_, b) in self.surfaces_in(Some(h), &span) {
                    let other = b.parent;
                    if !include(other) {
                        continue;
                    }
                    for (local, target) in geometry::parts(b.shape()) {
                        let to = *b.position() * local;
                        if b.shape().as_compound().is_some()
                            && !span.intersects(&target.compute_aabb(&to))
                        {
                            continue;
                        }
                        visit(other, &at, shape, face.as_ref(), &to, target);
                    }
                }
            }
        }
    }
}

fn square(shape: &dyn Shape) -> Option<Cuboid> {
    let b = shape.as_round_cuboid()?;
    Some(Cuboid::new(
        b.inner_shape.half_extents + Vector::splat(b.border_radius),
    ))
}
