//! Local flat support for products on a powered surface. The body stays in
//! the same spatial index so probes and nearby machinery see its motion.
use super::*;
use std::num::NonZeroU32;

mod pressure;
mod queue;
mod strip;
mod sweep;
fn covers(d: &Surface, point: Vector, up: Vector) -> bool {
    let pos = d.position().inverse_transform_point(point - up * 0.0001);
    let shape = d.shape();
    if shape.as_round_cuboid().is_some() {
        shape
            .compute_local_aabb()
            .loosened(0.0002)
            .contains_local_point(pos)
    } else {
        shape.contains_local_point(pos)
    }
}
use parry3d::bounding_volume::BoundingVolume;

#[derive(Default, Clone)]
pub(crate) struct Transport {
    // Indexed by the OIP body slot. Plans are applied only after gathering
    // every swept neighbourhood against the same start-of-tick state.
    rides: Vec<Option<Ride>>,
    pub woken: Vec<u32>,
    candidates: Vec<(u32, SurfaceKey)>,
    plans: Vec<(u32, BodyKey, Option<Ride>)>,
    queue: queue::Queue,
    strips: strip::Strips,
    pub commanded: Vec<BodyKey>,
    blocked: Vec<Option<SurfaceKey>>,
    pub count: usize,
    pub transitions: usize,
    // Both a stationary queue and clear travel depend on neighbouring drives.
    pub(super) settled_dt: Option<f32>,
    translation: Option<Translation>,
}

// Valid only while supported loads are the only bodies in motion.
#[derive(Clone, Copy)]
struct Translation {
    max_travel: f32,
    only_riders: bool,
    // Known only after translating every moving body without a contact pass.
    speed_squared: Option<f32>,
}

#[derive(Clone, Copy)]
pub(crate) struct Ride {
    pub support: SurfaceKey,
    next: Pose,
    pub velocity: Vector,
    pub spin: Vector,
    // Distance to the edge of the last verified swept region.
    free: f32,
    // One neighbouring drive can share this clearance. A second bounds it.
    adjacent: Option<NonZeroU32>,
}

#[derive(Clone, Copy)]
struct Cruise {
    travel: f32,
    unchanged: bool,
}

impl Transport {
    pub(crate) fn disturb(&mut self) {
        self.settled_dt = None;
        self.translation = None;
    }

    fn index(id: u32) -> usize {
        registry::slot(id)
    }
    pub fn get(&self, id: u32) -> Option<Ride> {
        self.rides.get(Self::index(id)).copied().flatten()
    }
    fn set(&mut self, id: u32, ride: Option<Ride>) {
        self.disturb();
        let i = Self::index(id);
        if self.rides.len() <= i {
            if ride.is_none() {
                return;
            }
            self.rides.resize(i + 1, None);
        }
        self.count -= self.rides[i].is_some() as usize;
        self.count += ride.is_some() as usize;
        self.transitions += (self.rides[i].is_some() != ride.is_some()) as usize;
        self.rides[i] = ride;
    }
}

#[derive(Clone, Copy)]
struct Deck {
    up: Vector,
    level: f32,
    velocity: Vector,
    center: Vector,
    spin: f32,
    grip: f32,
}

impl Deck {
    fn at(self, point: Vector) -> Vector {
        self.velocity + Vector::Y.cross(point - self.center) * self.spin
    }
    fn compatible(self, other: Self, point: Vector) -> bool {
        self.up.dot(other.up) > 0.999999
            && (self.level - other.level).abs() < 0.0001
            && (self.grip - other.grip).abs() < 0.00001
            && (self.spin - other.spin).abs() < 0.00001
            && (self.at(point) - other.at(point)).length_squared() < 1e-8
    }
}

fn radius(half: Vector, rotation: Rotation, normal: Vector) -> f32 {
    half.dot((rotation.inverse() * normal).abs())
}

impl Factory {
    pub fn riding(&self, id: u32) -> bool {
        self.handle(id).is_some() && self.transport.get(id).is_some()
    }
    pub fn transported(&self) -> usize {
        self.transport.count
    }

    fn surface(&self, deck: &Surface) -> Option<Deck> {
        let f = self.drives.facet(deck)?;
        let body = &self.world.bodies[deck.parent];
        if body.is_dynamic()
            || body.is_kinematic() && (body.is_moving() || body.position() != body.next_position())
        {
            return None;
        }
        let up = body.rotation().mul_vec3(drive::vector(f, 7));
        if up.y < 0.2 || (up.length_squared() - 1.).abs() > 0.0001 {
            return None;
        }
        let bound = deck.shape().compute_local_aabb();
        let pos = deck.position().transform_point(bound.center());
        let level = up.dot(pos) + radius(bound.half_extents(), deck.rotation(), up);
        Some(Deck {
            up,
            level,
            velocity: drive::vector(f, 1),
            center: Vector::new(f[5] as f32, 0., f[6] as f32),
            spin: if f[0] == 2. { f[4] as f32 } else { 0. },
            grip: if f[13] > 0. {
                f[13] as f32
            } else {
                deck.friction
            },
        })
    }

    pub(crate) fn unseat(&mut self, id: u32) {
        let Some(ride) = self.transport.get(id) else {
            return;
        };
        let Some(h) = self.handle(id) else { return };
        self.transport.set(id, None);
        let b = &mut self.world.bodies[h];
        b.kind = Motion::Dynamic;
        b.wake();
        b.linear = ride.velocity;
        b.angular = ride.spin;
    }

    fn same_drives(&self, ride: &Ride) -> bool {
        let same = |row: NonZeroU32| self.drives.writes.get(row.get() as usize - 1) == Some(&0);
        self.world
            .colliders
            .get(ride.support)
            .and_then(drive::Drives::row)
            .is_some_and(same)
            && ride.adjacent.is_none_or(same)
    }

    fn plan_ride(
        &self,
        id: u32,
        h: BodyKey,
        support: SurfaceKey,
        dt: f32,
        clearance: f32,
        cruise: Option<Cruise>,
    ) -> Option<Ride> {
        let b = &self.world.bodies[h];
        let ride = self.transport.get(id);
        if !b.enabled
            || (!b.is_dynamic() && ride.is_none())
            || ride.is_none() && b.sleeping
            || b.colliders().len() != 1
            || b.gravity_scale != 1.
        {
            return None;
        }
        if let Some(cruise) = cruise
            && let Some(mut r) = ride
            && r.free > 0.
            && r.support == support
            && r.next == *b.position()
            && (cruise.unchanged || self.same_drives(&r))
        {
            // Contract the empty region by the largest possible approach of
            // another load and our actual displacement, including rounding.
            r.next.translation += r.velocity * dt;
            r.free -= cruise.travel
                + (r.next.translation - b.pose.translation)
                    .abs()
                    .element_sum();
            if r.free > clearance + self.world.gravity.abs().max_element() * dt * dt {
                return Some(r);
            }
        }
        let deck = self.world.colliders.get(support)?;
        let s = self.surface(deck)?;
        let c = &self.world.colliders[b.colliders()[0]];
        let shape = c.shape().as_round_cuboid()?;
        let half = shape.inner_shape.half_extents + Vector::splat(shape.border_radius);
        if (c.pose.translation - b.pose.translation).length_squared() > 1e-9 {
            return None;
        }
        let up = s.up;
        let p = b.pose.translation;
        let vertical = c.rotation() * Vector::Y;
        let gap = up.dot(p) - s.level - half.y;

        let vel = ride.map_or(b.linear, |r| r.velocity);
        let ang = ride.map_or(b.angular, |r| r.spin);
        let incoming = vel.dot(up);
        let placement = ride.is_none()
            && vel == Vector::ZERO
            && p.dot(up) > s.level
            && self.placed.contains(&id)
            && up.dot(p) - s.level < radius(half, c.rotation(), up) - 0.005;
        if !placement
            && (vertical.dot(up) < 0.9998
                || gap < -0.004
                || gap > 0.0003 + (-incoming + dt * 9.81) * dt)
        {
            return None;
        }
        if incoming > 0.14 || ang.cross(up).length_squared() > 0.04 {
            return None;
        }
        let g = self.world.gravity;
        let normal = -g.dot(up);
        let g_t = g + up * normal;
        let v0 = vel - up * vel.dot(up);
        let delta = s.at(p) - v0 - g_t * dt;
        let w0 = ang.dot(up);
        // A box set down exactly at rest on a stopped level deck needs no
        // settling impulse. Even a small drift can clear a tangent beam.
        let resting = up == Vector::Y
            && vertical == up
            && vel == Vector::ZERO
            && ang == Vector::ZERO
            && gap.abs() <= f32::EPSILON * p.y.abs().max(1.);
        // Catch a free fall at the plane before a large impact. A load
        // already within contact tolerance must settle under the solver
        // so it can sleep until the deck-start wake.
        let landing = ride.is_none() && gap > 0.0003 && incoming < -normal * dt;
        let static_contact = s.velocity == Vector::ZERO
            && s.spin == 0.
            && g_t.length_squared() < 1e-8
            && w0.abs() < 0.025
            && !placement
            && !landing;
        // A level load at belt speed needs no friction impulse. Keep the
        // live support and sweep checks below, including seam crossings.
        let coasting = delta == Vector::ZERO
            && w0 == 0.
            && s.spin == 0.
            && up == Vector::Y
            && vertical == up
            && g_t == Vector::ZERO;
        let (q, attitude, end_velocity, spin, pressure) = if coasting {
            (
                p - up * gap + v0 * dt,
                *b.rotation(),
                v0,
                Vector::ZERO,
                Vector::ZERO,
            )
        } else {
            let mu = (s.grip * c.friction).sqrt();
            // Tangential and torsional traction share the same Coulomb disk.
            let gyration = (half.x * half.x + half.z * half.z) / 3.;
            let lever = if self.drives.simplified {
                (3. * gyration).sqrt()
            } else {
                if s.spin != 0. {
                    gyration.sqrt()
                } else {
                    0.92 * gyration.sqrt()
                }
            };
            let twist = (s.spin - w0) * (gyration / lever);
            let budget = mu * (normal * dt + (-incoming).max(0.));
            let motor = s.spin != 0.;
            let demand = if motor || self.drives.simplified {
                delta.length()
            } else {
                (delta.length_squared() + twist * twist).sqrt()
            };
            let twist_fraction = if twist.abs() > budget {
                budget / twist.abs()
            } else {
                1.
            };
            let budget = if motor {
                (budget * budget - (twist * twist_fraction).powi(2))
                    .max(0.)
                    .sqrt()
            } else {
                budget
            };
            let fraction = if demand > budget { budget / demand } else { 1. };
            let v1 = v0 + g_t * dt + delta * fraction;
            let w = w0
                + (s.spin - w0)
                    * if motor || self.drives.simplified {
                        twist_fraction
                    } else {
                        fraction
                    };
            let spin = up * w;
            // Steady friction gives a slipping load its average speed over
            // the step. A gripped load moves with the deck.
            let slipping = fraction < 1.;
            let turning = if motor || self.drives.simplified {
                twist_fraction < 1.
            } else {
                slipping
            };
            let mean = if turning { (w0 + w) * 0.5 } else { w };
            let turn = Rotation::from_scaled_axis(up * (mean * dt));
            let attitude = turn * Rotation::from_rotation_arc(vertical, up) * *b.rotation();
            let travel = if slipping { (v0 + v1) * 0.5 } else { v1 };
            let mut q = p - up * gap + travel * dt;
            let mut end_velocity = v1;
            if s.spin != 0. && fraction == 1. {
                let circular = s.center + turn * (p - s.center) + s.velocity * dt;
                if (s.at(circular) - v0 - g_t * dt).length() > budget {
                    return None;
                }
                q = circular - up * gap;
                end_velocity = s.at(q);
            }
            let traction = (end_velocity - v0) / dt - g_t;
            let pressure = -traction * (half.y / (normal + (-incoming).max(0.) / dt));
            let local = c.rotation().inverse() * pressure;
            if local.x.abs() >= half.x || local.z.abs() >= half.z {
                return None;
            }
            (q, attitude, end_velocity, spin, pressure)
        };
        let next = Pose::from_parts(q, attitude);
        let mut swept = c.compute_aabb();
        swept.merge(&c.shape().compute_aabb(&next));
        let mut at = None;
        let mut start = false;
        let mut end = false;
        let p0 = p + pressure - up * (half.y + gap);
        let p1 = q + pressure - up * half.y;
        let margin = Vector::splat(clearance);
        let mut free = 0.;
        let mut neighbour = None;
        if coasting
            && cruise.is_some()
            && !static_contact
            && q.y == p.y
            && vel == s.velocity
            && ang == Vector::ZERO
            && self.world.bodies[deck.parent].is_fixed()
            && deck.rotation() * Vector::Y == up
            && deck.shape().as_round_cuboid().is_some()
        {
            let edge = deck.shape().compute_local_aabb().half_extents()
                - deck.position().inverse_transform_point(q).abs();
            // Look ahead up to 15 cm. Truncate at a deck edge or any
            // nearby collision box, even if it misses this tick's motion.
            free = edge.x.min(edge.z).clamp(0., 0.15);
        }

        for (other, obstacle) in self.surfaces_in(
            Some(h),
            &swept.loosened(free.max(clearance + g.abs().max_element() * dt * dt)),
        ) {
            if !c.interacts(obstacle) {
                continue;
            }
            if other == support {
                start |= covers(deck, p0, up);
                let on_face = covers(deck, p1, up);
                end |= on_face;
                let centered = if pressure == Vector::ZERO {
                    on_face
                } else {
                    covers(deck, q - up * half.y, up)
                };
                if centered {
                    at = Some(other);
                }
                continue;
            }
            let ob = obstacle.compute_aabb();
            let body = &self.world.bodies[obstacle.parent];
            let mut adjacent = None;
            if free > 0. {
                let mut distance = (ob.mins - swept.maxs)
                    .max(swept.mins - ob.maxs)
                    .max_element();
                if distance < free
                    && neighbour.is_none()
                    && body.is_fixed()
                    && let Some(other) = self.surface(obstacle)
                    && other.spin == 0.
                    && other.up == Vector::Y
                    && s.compatible(other, p)
                {
                    // A coplanar deck with the same drive can support the leading
                    // edge. Recheck before the centre can change support ID.
                    let edge = (ob.mins - q).max(q - ob.maxs);
                    distance = edge.x.max(edge.z) - 0.0002;
                    neighbour = drive::Drives::row(obstacle);
                    adjacent = Some(other);
                }
                free = free.min(distance.max(0.));
            }
            let moving =
                !body.is_fixed() && (body.is_moving() || body.next_position() != body.position());
            // A newly placed body can close the gap under gravity on
            // its first tick, before it has a nonzero velocity.
            let grow = if body.is_dynamic() {
                margin + (self.world.gravity * (body.gravity_scale * dt * dt)).abs()
            } else if moving {
                margin
            } else {
                Vector::splat(0.001)
            };
            if !swept.mins.cmple(ob.maxs + grow).all() || !swept.maxs.cmpge(ob.mins - grow).all() {
                continue;
            }
            let Some(adj) = adjacent.or_else(|| self.surface(obstacle)) else {
                if !moving
                    && ob.center().dot(up) + ob.half_extents().dot(up.abs()) < s.level - 0.0005
                {
                    continue;
                }
                return None;
            };
            if !s.compatible(adj, p) {
                if self.drives.simplified {
                    return None;
                }
                if let Some(single) = self.queue_carton(0, h, support, dt, clearance) {
                    return single.alone(dt);
                }
                return self.mixed_traction(
                    h,
                    s,
                    pressure::Footprint {
                        center: p,
                        half,
                        rotation: Rotation::from_rotation_arc(vertical, up) * *b.rotation(),
                        velocity: v0,
                        yaw_rate: w0,
                        gap,
                        impact: (-incoming).max(0.),
                    },
                    dt,
                    clearance,
                );
            }
            let inside = |pt: Vector| covers(obstacle, pt, up);
            start |= inside(p0);
            end |= inside(p1);
            if inside(q - up * half.y) {
                at = Some(other)
            }
        }
        if (static_contact && !resting) || !start || !end {
            return None;
        }
        Some(Ride {
            support: at?,
            adjacent: neighbour,
            next,
            velocity: end_velocity,
            spin,
            free: if at == Some(support) {
                // Leave room for rounding of both translated bounds.
                (free - 8. * f32::EPSILON * q.abs().max_element().max(1.)).max(0.)
            } else {
                0.
            },
        })
    }

    // Collect a landing before the first solver impulse. Different
    // tessellations of the same plane must produce the same pickup speed.
    fn landing(&self, b: &Solid, dt: f32) -> Option<SurfaceKey> {
        if b.colliders().len() != 1 || !b.is_dynamic() || b.sleeping {
            return None;
        }
        let c = &self.world.colliders[b.colliders()[0]];
        c.shape().as_round_cuboid()?;
        let mut span = c.compute_aabb();
        let step = (b.linear + self.world.gravity * dt) * dt;
        span.mins += step.min(Vector::ZERO);
        span.maxs += step.max(Vector::ZERO);
        for (h, d) in self.surfaces_in(None, &span.loosened(0.0003)) {
            if let Some(s) = self.surface(d) {
                let center = b.pose.translation;
                let height = center.dot(s.up) - s.level;
                if height > 0. && covers(d, center - s.up * height, s.up) {
                    return Some(h);
                }
            }
        }
        None
    }

    fn translate_riders(&mut self, dt: f32) -> f32 {
        let mut max_squared = 0_f32;
        let w = &mut self.world;
        for &(_, h, _) in &self.transport.plans {
            let b = &mut w.bodies[h];
            if b.position() == b.next_position() {
                b.linear = Vector::ZERO;
                b.angular = Vector::ZERO;
                continue;
            }
            let delta = b.next_position().transform_point(b.props.local_com) - b.center_of_mass();

            b.linear = delta / dt;
            b.angular = Vector::ZERO;
            if !b.sleeping {
                max_squared = max_squared.max(b.linear.length_squared());
            }
            b.place(b.target, &mut w.motion);
            let id = b.colliders()[0];
            let c = &mut w.colliders[id];
            c.pose = b.pose * c.local;
            // Reserve a short stretch along the belt. A turn or a reversal
            // leaves these bounds early and refreshes them on that same step.
            let mut span = c.compute_aabb();
            if self
                .tree
                .leaf_node(id.0)
                .is_some_and(|n| n.contains_aabb(&span))
            {
                continue;
            }
            let ahead = (delta * 8.).clamp(Vector::splat(-0.15), Vector::splat(0.15));
            span.mins += ahead.min(Vector::ZERO);
            span.maxs += ahead.max(Vector::ZERO);
            self.tree.insert_with_change_detection(span, id.0, 0.005);
        }
        max_squared
    }
    // Returns true if all motion was integrated here.
    pub(crate) fn plan_transport(&mut self, dt: f32) -> bool {
        if self.drives.separate_decks || self.raw {
            return false;
        }
        if self.drives.writes.is_empty() && self.transport.count == 0 {
            return false;
        }
        // Evaluate active factories locally. When the last queue settles
        // there is no new sweep until motion, edits or drive commands change.
        let quiet = self.transport.count > 0
            && self.edits.is_empty()
            && self.placed.is_empty()
            && self.transport.woken.is_empty()
            && self.transport.commanded.is_empty()
            && !self.has_parcels()
            && self.drives.supports.is_empty();
        let unchanged = quiet && !self.drives.writes.contains(&1);
        let previous = self.transport.translation;
        let speed_squared = previous.filter(|_| quiet).and_then(|t| t.speed_squared);
        #[cfg(test)]
        if let Some(speed) = speed_squared {
            assert!(self.transport.blocked.is_empty());
            assert_eq!(
                self.active_bodies()
                    .map(|(_, b)| {
                        assert!(self.riding(b.key.0));
                        b.linear.length_squared()
                    })
                    .fold(0_f32, f32::max),
                speed
            );
        }
        let still = quiet
            && speed_squared.map_or_else(|| self.active_bodies().next().is_none(), |s| s == 0.);
        if still && self.transport.settled_dt == Some(dt) && unchanged {
            return self.transport.translation.is_some_and(|t| t.only_riders);
        }
        self.transport.disturb();
        self.ready();
        let mut new = std::mem::take(&mut self.transport.candidates);
        for &id in self.placed.iter().chain(&self.transport.woken) {
            if let Some(h) = self.handle(id)
                && let Some(s) = self.landing(&self.world.bodies[h], dt)
            {
                new.push((id, s))
            }
        }
        if speed_squared.is_none() {
            for (_, b) in self.active_bodies() {
                if b.linear.y < -0.03
                    && let Some(s) = self.landing(b, dt)
                {
                    new.push((b.key.0, s))
                }
            }
        }
        self.transport.woken.clear();
        new.append(&mut self.drives.supports);
        self.transport.candidates = new;
        if self.transport.candidates.is_empty() {
            return false;
        }
        let (clearance, riders_only) = match speed_squared {
            Some(speed) => (speed.sqrt() * dt + 0.002, true),
            None => self.ride_clearance(dt),
        };
        // Reuse clear space only if the prior and current ticks contain
        // no unscheduled motion. Mixed scenes still plan each local ride.
        let mut bounded = quiet && riders_only && self.joints.links.is_empty();
        let cruise = previous.filter(|_| bounded).map(|t| Cruise {
            travel: t.max_travel,
            unchanged,
        });
        let mut transport = std::mem::take(&mut self.transport.candidates);
        transport.sort_unstable_by_key(|(id, _)| *id);
        transport.dedup_by_key(|(id, _)| *id);
        let mut waiting = Vec::new();
        if self.divide.active {
            transport.retain(|&(id, support)| {
                let held = self.is_held(id);
                if held {
                    waiting.push((id, support));
                }
                !held
            });
        }
        let mut queue = std::mem::take(&mut self.transport.queue);
        let mut strips = std::mem::take(&mut self.transport.strips);
        strips.begin();
        for &(id, support) in &transport {
            if strips.claimed(id) {
                continue;
            }

            let Some(h) = self.handle(id) else { continue };
            if let Some(Some(key)) = self.transport.blocked.get(registry::slot(id)) {
                if *key != SurfaceKey::invalid()
                    && strips.gather(self, h, support, dt, clearance).is_some()
                {
                    continue;
                }
                if self.riding(id) {
                    self.transport.plans.push((id, h, None))
                }
                continue;
            }
            if self.joints.attached(h) {
                continue;
            }
            let next = self.plan_ride(id, h, support, dt, clearance, cruise);
            if next.is_none() && strips.gather(self, h, support, dt, clearance).is_some() {
                continue;
            }
            let mut pending = false;
            if next.is_none()
                && let Some(carton) =
                    self.queue_carton(self.transport.plans.len(), h, support, dt, clearance)
            {
                queue.push(carton);
                pending = true;
            }
            if next.is_some() || pending || self.riding(id) {
                self.transport.plans.push((id, h, next))
            }
        }
        queue.finish(dt, &mut self.transport.plans);
        self.transport.queue = queue;
        strips.finish(&mut self.transport.plans);
        self.transport.strips = strips;
        transport.clear();
        let mut settled = still;
        let mut max_travel = 0_f32;
        for i in 0..self.transport.plans.len() {
            let (id, h, ride) = self.transport.plans[i];
            if let Some(r) = ride {
                // A stationary load has no velocity row. It retains its
                // support and identity until an impulse or the next plan.
                let b = &self.world.bodies[h];
                if bounded {
                    bounded = b.is_kinematic() && r.next.rotation == *b.rotation();
                    max_travel = max_travel.max(
                        (r.next.translation - b.pose.translation)
                            .abs()
                            .element_sum(),
                    );
                }
                let parked = r.velocity == Vector::ZERO
                    && r.spin == Vector::ZERO
                    && *b.position() == r.next
                    && self.transport.get(id).is_some();
                if parked {
                    if !b.sleeping {
                        self.world.bodies[h].sleep();
                        settled = false;
                    }
                } else {
                    settled = false;
                    let b = &mut self.world.bodies[h];
                    if b.is_dynamic() {
                        b.kind = Motion::Kinematic;
                        b.wake();
                    }
                    b.target = r.next;
                }
                self.transport.set(id, Some(r));
                transport.push((id, r.support))
            } else {
                settled = false;
                bounded = false;
                self.unseat(id)
            }
        }
        let mut integrated = false;
        if bounded && transport.len() == self.transport.count {
            // Even one sleeping dynamic body may need to wake on contact.
            let only_riders = previous.map(|t| t.only_riders).unwrap_or_else(|| {
                self.world
                    .bodies
                    .moving()
                    .all(|(_, b)| self.transport.get(b.key.0).is_some())
            });
            integrated = only_riders && previous.is_some();
            self.transport.translation = Some(Translation {
                max_travel,
                only_riders,
                speed_squared: integrated.then(|| self.translate_riders(dt)),
            });
        }
        if settled && transport.len() == self.transport.count {
            self.transport.settled_dt = Some(dt);
        }
        self.transport.plans.clear();
        transport.append(&mut waiting);
        self.transport.candidates = transport;
        integrated
    }
}
