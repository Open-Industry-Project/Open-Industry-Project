//! Low speed, face-to-face contacts on a level belt. Compressing a row is a
//! one-dimensional inelastic contact problem only while every face is aligned,
//! every base has continuous support and nothing else can touch the row.
use super::*;
use oip_guided::Traction;

#[derive(Clone, Copy)]
pub(super) struct Carton {
    id: u32,
    plan: usize,
    neighbours: [u32; 2],
    axis: Vector,
    half: f32,
    travel: f32,
    mass: f32,
    speed: f32,
    traction: Traction,
    normal: f64,
    support: SurfaceKey,
    center: Vector,
    rotation: Rotation,
}

#[derive(Clone, Copy)]
struct Block {
    start: usize,
    mass: f64,
    displacement: f64,
    speed: f64,
    momentum: f64,
    initial: f64,
    traction: Traction,
}

#[derive(Clone, Default)]
pub(super) struct Queue {
    cartons: Vec<Carton>,
    index: Vec<usize>,
    row: Vec<usize>,
    blocks: Vec<Block>,
}

impl Queue {
    pub(super) fn push(&mut self, carton: Carton) {
        let index = registry::slot(carton.id);
        if self.index.len() <= index {
            self.index.resize(index + 1, usize::MAX);
        }
        self.index[index] = self.cartons.len();
        self.cartons.push(carton);
    }

    // A missing or unpaired neighbour leaves the whole row to rigid contact.
    fn collect(&mut self, first: usize) -> bool {
        self.row.clear();
        let mut i = first;
        let start = self.cartons[first];
        loop {
            let a = self.cartons[i];
            self.row.push(i);
            let next = a.neighbours[1];
            if next == 0 {
                return true;
            }
            let Some(&j) = self.index.get(registry::slot(next)) else {
                return false;
            };
            let Some(b) = self.cartons.get(j) else {
                return false;
            };
            let delta = b.center - a.center;
            let along = delta.dot(start.axis);
            if b.id != next
                || b.neighbours[0] != a.id
                || (start.axis - b.axis).length_squared() > 1e-8
                || (delta - start.axis * along).length_squared() > 1e-8
                || along < a.half + b.half - 0.001
                || (a.speed - b.speed).abs() > 0.8
                || self.row.len() >= self.cartons.len()
            {
                return false;
            }
            i = j;
        }
    }

    // Subtract the widths so the non-penetration constraints become monotone
    // positions. Pool adjacent violations with mass weights, conserving momentum.
    fn solve(&mut self, dt: f32, plans: &mut [(u32, BodyKey, Option<Ride>)]) {
        self.blocks.clear();
        let start = self.cartons[self.row[0]];
        let mut offset = -(start.half as f64);
        for (i, &index) in self.row.iter().enumerate() {
            let a = self.cartons[index];
            offset += a.half as f64;
            let distance = (a.center - start.center).dot(start.axis);
            let traction = a.traction.with_load(a.mass as f64 * a.normal);
            let speed = a.speed as f64;
            let free = speed + traction.impulse(speed, 1. / a.mass as f64, 0., 1.);
            let initial = distance as f64 - offset;
            let mut block = Block {
                start: i,
                mass: a.mass as f64,
                displacement: initial + traction.travel(speed, free, dt as f64),
                speed: free,
                momentum: speed * a.mass as f64,
                initial,
                traction,
            };
            offset += a.half as f64;
            while let Some(left) = self.blocks.last() {
                if left.displacement < block.displacement {
                    break;
                }
                block.start = left.start;
                block.mass += left.mass;
                let fraction = left.mass / block.mass;
                let Some(traction) = block.traction.combine(left.traction) else {
                    return;
                };
                block.traction = traction;
                block.momentum += left.momentum;
                block.initial += fraction * (left.initial - block.initial);
                let speed = block.momentum / block.mass;
                block.speed = speed + traction.impulse(speed, 1. / block.mass, 0., 1.);
                let travel = traction.travel(speed, block.speed, dt as f64);
                block.displacement =
                    (block.initial + travel).clamp(block.displacement, left.displacement);
                self.blocks.pop();
            }
            self.blocks.push(block);
        }

        offset = -(start.half as f64);
        let mut j = 0;
        for (i, &index) in self.row.iter().enumerate() {
            if self.blocks.get(j + 1).is_some_and(|b| b.start == i) {
                j += 1
            }
            let block = self.blocks[j];
            let a = self.cartons[index];
            offset += a.half as f64;
            let p = start.center + start.axis * ((block.displacement + offset) as f32);
            offset += a.half as f64;
            // Small overlaps can add up across a long queue. The whole
            // row must stay inside its checked corridor.
            if (p - a.center).length_squared() > a.travel * a.travel {
                for &prior in &self.row[..i] {
                    plans[self.cartons[prior].plan].2 = None;
                }
                return;
            }
            plans[a.plan].2 = Some(Ride {
                free: 0.,
                adjacent: None,
                next: Pose::from_parts(p, a.rotation),
                support: a.support,
                velocity: start.axis * block.speed as f32,
                spin: Vector::ZERO,
            });
        }
    }

    pub(super) fn finish(&mut self, dt: f32, plans: &mut [(u32, BodyKey, Option<Ride>)]) {
        for i in 0..self.cartons.len() {
            if self.cartons[i].neighbours[0] == 0 && self.collect(i) {
                self.solve(dt, plans);
            }
        }
        for carton in self.cartons.drain(..) {
            self.index[registry::slot(carton.id)] = usize::MAX;
        }
    }
}

impl Factory {
    pub(super) fn queue_carton(
        &self,
        plan: usize,
        h: BodyKey,
        deck: SurfaceKey,
        dt: f32,
        clearance: f32,
    ) -> Option<Carton> {
        let b = &self.world.bodies[h];
        let id = b.key.0;
        let ride = self.transport.get(id);
        if (!b.is_dynamic() && ride.is_none())
            || b.colliders().len() != 1
            || b.gravity_scale != 1.
            || !b.enabled
            || b.mass() <= 0.
            || self.drives.simplified
        {
            return None;
        }
        let c = &self.world.colliders[b.colliders()[0]];
        let shape = c.shape().as_round_cuboid()?;
        let half = shape.inner_shape.half_extents + Vector::splat(shape.border_radius);
        let p = b.pose.translation;
        let v = ride.map_or(b.linear, |r| r.velocity);
        let w = ride.map_or(b.angular, |r| r.spin);
        let s = self.surface(self.world.colliders.get(deck)?)?;
        let gap = p.y - half.y - s.level;
        if c.restitution != 0.
            || (c.pose.translation - p).length_squared() > 1e-10
            || w.length_squared() > 1e-6
            || (c.rotation() * Vector::Y - Vector::Y).length_squared() > 1e-8
            || v.y > 0.01
            || v.y < -0.45
            || gap < -0.001
            || gap > 0.0003 + (9.81 * dt - v.y) * dt
            || s.spin != 0.
            || (s.up - Vector::Y).length_squared() > 1e-8
        {
            return None;
        }
        let forward = c.rotation() * Vector::X;
        let side = c.rotation() * Vector::Z;
        let direction = if s.velocity == Vector::ZERO {
            v
        } else {
            s.velocity
        };
        let (mut axis, half, width) = if direction.dot(forward).abs() >= direction.dot(side).abs() {
            (forward, half.x, half.z)
        } else {
            (side, half.z, half.x)
        };
        if (if axis.x.abs() >= axis.z.abs() {
            axis.x
        } else {
            axis.z
        }) < 0.
        {
            axis = -axis
        }
        let lateral = Vector::Y.cross(axis);
        let speed = v.dot(axis);
        if v.dot(lateral).abs() > 0.0001 {
            return None;
        }
        let pad = clearance.max(0.012) + dt * (speed.abs() + dt * 9.81);
        let span = c.compute_aabb().loosened(pad);
        let mut neighbours = [0; 2];
        let mut support = None;
        let mut covered = 0.;
        let mut patches = [(0., 0., 0.); 2];
        let mut left = f32::INFINITY;
        let mut right = f32::NEG_INFINITY;
        let mut moving = false;
        let mut n = 0;
        let mut fraction = 0.;
        for (key, obstacle) in self.surfaces_in(Some(h), &span) {
            if !c.interacts(obstacle) {
                continue;
            }
            let ob = obstacle.compute_aabb();
            let body = &self.world.bodies[obstacle.parent];
            if !ob.intersects(&span) {
                continue;
            }
            let Some(surface) = self.surface(obstacle) else {
                if body.is_fixed() && ob.maxs.y < s.level - 0.0005 {
                    continue;
                }
                if !body.is_dynamic() && !self.riding(body.key.0) {
                    return None;
                }
                let d = (body.pose.translation - p).dot(axis);
                let neighbour = &mut neighbours[(d > 0.) as usize];
                if *neighbour != 0 {
                    return None;
                }
                *neighbour = body.key.0;
                continue;
            };

            // Only full-width, coplanar rectangular patches admit a linear
            // traction integral. Reject gaps, overlaps and side transfers.
            let shape = obstacle.shape().as_round_cuboid()?;
            let dir = obstacle.rotation().inverse() * axis;
            if (surface.level - s.level).abs() > 0.0001
                || surface.spin != 0.
                || (surface.up - Vector::Y).length_squared() > 1e-8
                || surface.velocity.cross(axis).length_squared() > 1e-8
                || dir.abs().max_element() < 0.999999
            {
                return None;
            }
            let extents = shape.inner_shape.half_extents + Vector::splat(shape.border_radius);
            let center = obstacle.pose.translation - p;
            let length = extents.dot(dir.abs());
            if center.dot(lateral).abs() + width
                > radius(extents, obstacle.rotation(), lateral) + 0.0001
            {
                return None;
            }
            let lo = center.dot(axis) - length;
            let hi = center.dot(axis) + length;
            if lo < right - 0.0001 && hi > left + 0.0001 {
                return None;
            }
            left = left.min(lo);
            right = right.max(hi);
            let overlap = hi.min(half) - lo.max(-half);
            if overlap <= 0. {
                continue;
            }
            if n == 0 || center.dot(axis) > patches[0].2 {
                fraction = (overlap / (half * 2.)) as f64;
            }
            n += 1;
            if lo <= 0. && hi >= 0. {
                support = Some(key)
            }
            let grip = (surface.grip * c.friction).sqrt();
            let target = surface.velocity.dot(axis);
            moving |= target != 0.;
            covered += overlap;
            *patches.get_mut(n - 1)? = (target as f64, grip as f64, center.dot(axis));
        }
        if n > 2
            || (!moving && neighbours == [0, 0])
            || (covered - half * 2.).abs() > 0.0001
            || left > -half - pad
            || right < half + pad
        {
            return None;
        }
        let height = (p.y - gap - s.level) as f64;
        let traction = if n == 1 {
            Traction::single(patches[0].0, patches[0].1)
        } else {
            if patches[0].2 > patches[1].2 {
                patches.swap(0, 1)
            }
            let [(a, mu, _), (b, other, _)] = patches;
            Traction::across(a, mu, b, other, fraction, height / half as f64)
        };
        let normal = (9.81 * dt + (-v.y).max(0.)) as f64;
        let change = traction.impulse(speed as f64, normal, 0., 1.) as f32;
        if change.abs() * (p.y - gap - s.level) >= half * (9.81 * dt + (-v.y).max(0.)) {
            return None;
        }
        Some(Carton {
            id,
            plan,
            neighbours,
            axis,
            half,
            travel: pad - clearance,
            mass: b.mass(),
            speed,
            normal,
            traction,
            support: support?,
            center: p - Vector::Y * gap,
            rotation: *b.rotation(),
        })
    }
}

impl Carton {
    pub(super) fn alone(&self, dt: f32) -> Option<Ride> {
        if self.neighbours != [0, 0] {
            return None;
        }
        let change = self
            .traction
            .impulse(self.speed as f64, self.normal, 0., 1.);
        let speed = self.speed as f64 + change;
        let travel = self.traction.travel(self.speed as f64, speed, dt as f64) as f32;
        let velocity = self.axis * speed as f32;
        if travel.abs() > self.travel {
            return None;
        }
        Some(Ride {
            free: 0.,
            adjacent: None,
            support: self.support,
            next: Pose::from_parts(self.center + self.axis * travel, self.rotation),
            velocity,
            spin: Vector::ZERO,
        })
    }
}
