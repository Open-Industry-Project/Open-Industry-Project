//! Closed groups of identical cartons on straight coplanar drives can exchange
//! longitudinal impulses, pitch and stack in a vertical plane. Keep their
//! colliders in the world. A side impact or unequal load needs 3D contacts.
use super::*;
use oip_guided::local::{Product, Strip, Support};

#[derive(Default)]
pub(super) struct Strips {
    solver: Strip,
    visited: Vec<u32>,
    pending: Vec<BodyKey>,
    group: Vec<Member>,
    decks: Vec<Deck>,
    joins: Vec<[f64; 3]>,
    blades: Vec<SurfaceKey>,
    stops: Vec<[f64; 6]>,
    claimed: Vec<bool>,
    plans: Vec<(u32, BodyKey, Option<Ride>)>,
}

// All fields are scratch. The persistent state is on the body and its ride.
impl Clone for Strips {
    fn clone(&self) -> Self {
        Self::default()
    }
}

struct Deck {
    key: SurfaceKey,
    left: f32,
    right: f32,
    speed: f32,
    grip: f32,
    thickness: f32,
}

struct Lane {
    origin: Vector,
    axis: Vector,
    lateral: Vector,
    level: f32,
    half_width: f32,
    friction: f32,
}

impl Lane {
    // A blade must cover the entire carton and remain perpendicular to
    // travel. Its rounded top crossing the bottom edge needs 3D contact.
    fn blade(&self, body: &Solid, c: &Surface, dt: f32) -> Option<[f64; 6]> {
        let shape = c.shape().as_round_cuboid()?;
        let half = shape.inner_shape.half_extents + Vector::splat(shape.border_radius);
        let local = c.pose.translation - self.origin;
        let normal = c.rotation().inverse() * self.axis;
        let delta = body.next_position().translation - body.pose.translation;
        let base = local.y - half.y;
        let top = local.y + half.y;
        if !body.enabled
            || body.parcel.is_some()
            || c.facet != 0
            || c.drive != 0
            || c.rail
            || c.restitution != 0.
            || body.colliders().len() != 1
            || body.next_position().rotation != *body.rotation()
            || delta.x != 0.
            || delta.z != 0.
            || (c.rotation() * Vector::Y - Vector::Y).length_squared() > 1e-10
            || normal.abs().max_element() < 0.9999999
            || local.dot(self.lateral).abs() + self.half_width
                > radius(shape.inner_shape.half_extents, c.rotation(), self.lateral)
            || base + delta.y.max(0.) > self.level
            || top + delta.y.min(0.) < self.level + geometry::BOX_RADIUS + shape.border_radius
        {
            return None;
        }
        Some([
            local.dot(self.axis) as f64,
            local.y as f64,
            half.dot(normal.abs()) as f64,
            half.y as f64,
            (c.friction * self.friction).sqrt() as f64,
            (delta.y / dt) as f64,
        ])
    }
}

struct Member {
    id: u32,
    body: BodyKey,
    yaw: Rotation,
    p: Product,
}

fn mark(flags: &mut Vec<bool>, id: u32) {
    let i = registry::slot(id);
    if flags.len() <= i {
        flags.resize(i + 1, false)
    }
    flags[i] = true;
}

impl Strips {
    pub(super) fn begin(&mut self) {
        self.visited.clear();
        self.claimed.clear();
    }

    pub(super) fn claimed(&self, id: u32) -> bool {
        self.claimed.get(registry::slot(id)) == Some(&true)
    }

    pub(super) fn finish(&mut self, plans: &mut Vec<(u32, BodyKey, Option<Ride>)>) {
        if self.plans.is_empty() {
            return;
        }
        plans.retain(|(id, _, _)| !self.claimed(*id));
        plans.append(&mut self.plans);
    }

    // An ID is nonzero and unique within the tick. Mark on enqueue so
    // collecting a long row never searches the members already gathered.
    fn enqueue(&mut self, h: BodyKey, root: u32) -> Option<()> {
        let i = h.index();
        if self.visited.len() <= i {
            self.visited.resize(i + 1, 0);
        }
        let group = &mut self.visited[i];
        if *group == 0 {
            *group = root;
            self.pending.push(h);
        }
        (*group == root).then_some(())
    }
    pub(super) fn gather(
        &mut self,
        f: &Factory,
        h: BodyKey,
        support: SurfaceKey,
        dt: f32,
        clearance: f32,
    ) -> Option<()> {
        let root = h.0;
        if f.drives.simplified
            || self
                .visited
                .get(registry::slot(root))
                .is_some_and(|&g| g != 0)
        {
            return None;
        }
        let deck = f.world.colliders.get(support)?;
        let base = f.surface(deck)?;
        if (base.up - Vector::Y).length_squared() > 1e-10 || base.spin != 0. {
            return None;
        }
        let facet = f.drives.facet(deck)?;
        let flow = f.world.bodies[deck.parent]
            .rotation()
            .mul_vec3(drive::vector(facet, 10));
        let axis = Vector::new(flow.x, 0., flow.z).try_normalize()?;
        let lateral = axis.cross(Vector::Y);
        let source = &f.world.bodies[h];
        if source.colliders().len() != 1 {
            return None;
        }
        // Use a deck centre as the longitudinal origin. A carton centred
        // over a seam must have equal coverage on both drives.
        let line = source.pose.translation.with_y(0.);
        let origin = line + axis * (deck.pose.translation - line).dot(axis);
        let material = &f.world.colliders[source.colliders()[0]];
        let shape = material.shape().as_round_cuboid()?;
        let size = shape.inner_shape.half_extents + Vector::splat(shape.border_radius);
        let (hx, hz) = if (material.rotation().inverse() * axis).x.abs() > 0.7 {
            (size.x, size.z)
        } else {
            (size.z, size.x)
        };
        let hy = size.y;
        let mass = source.mass();
        if mass <= 0. || hy.max(hx).max(hz) > 10. {
            return None;
        }
        let lane = Lane {
            origin,
            axis,
            lateral,
            level: base.level,
            half_width: hz,
            friction: material.friction,
        };
        self.blades.clear();
        self.stops.clear();
        self.pending.clear();
        self.decks.clear();
        self.group.clear();
        self.enqueue(h, root)?;
        // Include both bodies' reach. A follower can see the leader in
        // its predicted path before the reverse query finds the pair.
        let pad = (2. * clearance).max(0.02) + dt * dt * 9.81;
        let mut lo = f32::INFINITY;
        let mut hi = f32::NEG_INFINITY;
        while let Some(body) = self.pending.pop() {
            let id = body.0;
            let mut swept = f
                .transport
                .blocked
                .get(registry::slot(id))
                .copied()
                .flatten();
            if swept == Some(SurfaceKey::invalid()) || f.joints.attached(body) {
                return None;
            }
            let b = &f.world.bodies[body];
            let pinned = f.world.bodies.pinned(id);
            let ride = f.transport.get(id);
            if !b.enabled
                || b.held
                || b.colliders().len() != 1
                || (!b.is_dynamic() && !pinned && ride.is_none())
                || b.gravity_scale != 1.
                || b.parcel.is_some()
                || (mass - b.mass()).abs() > mass * 1e-6
            {
                return None;
            }
            let c = &f.world.colliders[b.colliders()[0]];
            let shape = c.shape().as_round_cuboid()?;
            let extent = shape.inner_shape.half_extents + Vector::splat(shape.border_radius);
            let xyz = b.pose.translation - origin;
            let v = ride.map_or(b.linear, |r| r.velocity);
            let w = ride.map_or(b.angular, |r| r.spin);
            let up = c.rotation() * Vector::Y;
            let tilt = Rotation::from_rotation_arc(Vector::Y, up);
            let flat = tilt.inverse() * c.rotation();
            let local = flat.inverse() * axis;
            if c.restitution != 0.
                || c.friction != material.friction
                || (c.pose.translation - b.pose.translation).length_squared() > 1e-10
                || xyz.dot(lateral).abs() > 0.0001
                || up.dot(lateral).abs() > 0.0001
                || up.y < 0.95
                || local.abs().max_element() < 0.9999999
                || (radius(extent, flat, axis) - hx).abs() > 0.0001
                || (extent.y - hy).abs() > 0.0001
                || (radius(extent, flat, lateral) - hz).abs() > 0.0001
                || v.dot(lateral).abs() > 0.001
                || w.cross(lateral).length_squared() > 1e-6
                || v.length_squared() > 16.
                || w.length_squared() > 16.
                || xyz.y < base.level + hy - 0.01
            {
                return None;
            }
            let along = (b.pose.translation.as_dvec3() - origin.as_dvec3()).dot(axis.as_dvec3());
            let x = along as f32;
            let pitch = tilt.xyz().dot(lateral);
            let rested = (xyz.y - base.level - hy).abs() < 0.00003
                && v.y.abs() < 0.001
                && pitch.abs() < 0.00005
                && w.length_squared() < 1e-6;
            let p = Product {
                x: along,
                y: if rested {
                    base.level as f64 + hy as f64
                } else {
                    xyz.y as f64
                },
                speed: v.dot(axis) as f64,
                rise: if rested { 0. } else { v.y as f64 },
                qw: if rested { 1. } else { tilt.w as f64 },
                qz: if rested { 0. } else { pitch as f64 },
                spin: if rested { 0. } else { w.dot(lateral) as f64 },
                pinned,
            };
            self.group.push(Member {
                id,
                body,
                p,
                yaw: tilt.inverse() * *b.rotation(),
            });
            let reach = hx + hy * up.dot(axis).abs();
            lo = lo.min(x - reach);
            hi = hi.max(x + reach);
            let span = c.compute_aabb().loosened(pad);
            for (key, ob) in f.surfaces_in(Some(body), &span) {
                if !c.interacts(ob) {
                    continue;
                }
                let bounds = ob.compute_aabb();
                if !span.intersects(&bounds) {
                    continue;
                }
                let other = ob.parent;
                let Some(s) = f.surface(ob) else {
                    if f.world.bodies[other].is_fixed() && bounds.maxs.y < base.level - 0.0005 {
                        continue;
                    }
                    let other_body = &f.world.bodies[other];
                    let other_id = other.0;
                    if !other_body.is_dynamic()
                        && !f.riding(other_id)
                        && !f.world.bodies.pinned(other_id)
                    {
                        if !self.blades.contains(&key) {
                            self.stops.push(lane.blade(other_body, ob, dt)?);
                            self.blades.push(key);
                        }
                        if swept == Some(key) {
                            swept = None;
                        }
                    } else {
                        self.enqueue(other, root)?;
                    }
                    continue;
                };
                if self.decks.iter().any(|d| d.key == key) {
                    continue;
                }
                let shape = ob.shape().as_round_cuboid()?;
                let extent = shape.inner_shape.half_extents + Vector::splat(shape.border_radius);
                let pos = ob.pose.translation - origin;
                let half = radius(extent, ob.rotation(), axis);
                if (s.level - base.level).abs() > 0.0001
                    || (s.up - Vector::Y).length_squared() > 1e-10
                    || s.spin != 0.
                    || s.velocity.cross(axis).length_squared() > 1e-8
                    || (ob.rotation().inverse() * axis).abs().max_element() < 0.9999999
                    || pos.dot(lateral).abs() + hz > radius(extent, ob.rotation(), lateral) + 0.0001
                {
                    return None;
                }
                self.decks.push(Deck {
                    key,
                    left: pos.dot(axis) - half,
                    right: pos.dot(axis) + half,
                    speed: s.velocity.dot(axis),
                    grip: (s.grip * material.friction).sqrt(),
                    thickness: extent.y * 2.,
                });
            }
            // The tool's swept bound can reach us before its current bounds do.
            if swept.is_some() {
                return None;
            }
        }
        if (self.group.len() < 2 && self.stops.is_empty()) || self.decks.is_empty() {
            return None;
        }
        self.decks
            .sort_unstable_by(|a, b| a.left.total_cmp(&b.left));
        self.joins.clear();
        let first = &self.decks[0];
        let mut end = first.right;
        for d in &self.decks[1..] {
            if (d.left - end).abs() > 0.0001 || d.right - d.left < hx * 2. {
                return None;
            }
            self.joins
                .push([d.left as f64, d.grip as f64, d.speed as f64]);
            end = d.right;
        }
        // A thin, low blade and a fast carton need a swept contact.
        // The planar solver only samples at 120 Hz.
        if !self.stops.is_empty()
            && self.group.iter().any(|m| {
                let corner = (hx + hy) as f64 * m.p.spin.abs();
                (m.p.speed.abs() + corner) * (dt as f64).min(1. / 120.) >= hx as f64
            })
        {
            return None;
        }
        if lo < first.left || hi > end {
            return None;
        }
        let deck = Support {
            start: first.left as f64,
            end: end as f64,
            thickness: first.thickness as f64,
            top: base.level as f64,
            speed: first.speed as f64,
            grip: first.grip as f64,
            half: [hx as f64, hy as f64],
            friction: material.friction as f64,
        };
        self.group
            .sort_unstable_by(|a, b| b.p.x.total_cmp(&a.p.x).then(a.id.cmp(&b.id)));
        self.solver.clear();
        // The body table stores f32 poses. In a flush row preserve the
        // centre of a load straddling a join. Rounding that position from
        // the front of the row introduces a small force every tick.
        let width = 2. * hx as f64;
        let mut row = self.group.as_slice();
        while let Some(first) = row.first() {
            let mut count = 1;
            let mut front = first.p.x;
            let mut nearest = hx as f64;
            if !first.p.pinned {
                while count < row.len()
                    && !row[count].p.pinned
                    && (row[count].p.x + count as f64 * width - front).abs() < 0.00002
                {
                    count += 1;
                }
                if count > 1 {
                    for (i, item) in row[..count].iter().enumerate() {
                        let j = self.joins.partition_point(|d| d[0] < item.p.x - hx as f64);
                        if let Some(join) = self.joins.get(j) {
                            let gap = (join[0] - item.p.x).abs();
                            if gap < nearest {
                                nearest = gap;
                                front = item.p.x + i as f64 * width;
                            }
                        }
                    }
                }
            }
            for (i, item) in row[..count].iter().enumerate() {
                let mut p = item.p;
                p.x = front - width * i as f64;
                self.solver.push(p);
            }
            row = &row[count..];
        }
        let hz = (1. / dt as f64).round();
        let step = if (dt as f64 * hz - 1.).abs() < 1e-6 {
            1. / hz
        } else {
            dt as f64
        };
        self.stops.sort_unstable_by(|a, b| a[0].total_cmp(&b[0]));
        if !self.solver.solve(deck, &self.joins, &self.stops, step) {
            return None;
        }
        for (m, p) in self.group.iter().zip(self.solver.products()) {
            if p.pinned {
                continue;
            }
            let reach = hx + hy * (2. * p.qz * p.qw).abs() as f32;
            if !(p.x.is_finite() && p.y.is_finite() && p.qw > 0.99)
                || p.x as f32 - reach < first.left
                || p.x as f32 + reach > end
            {
                return None;
            }
            // Initial overlaps can require a much larger displacement than
            // the predicted velocity. Recheck the swept volume before
            // accepting a correction outside the original neighbourhood.
            // A blade in that neighbourhood can still be crossed by recovery.
            let turn = (p.qz - m.p.qz).abs() + (p.qw - m.p.qw).abs();
            let shift = (p.x - m.p.x).abs().max((p.y - m.p.y).abs()) as f32;
            let margin = shift + 2. * (hx + hy) * turn as f32 + clearance;
            if margin > pad {
                let c = &f.world.colliders[f.world.bodies[m.body].colliders()[0]];
                let swept = c.compute_aabb().loosened(margin);
                for (key, obstacle) in f.surfaces_in(None, &swept) {
                    let other = obstacle.parent;
                    if self.visited.get(other.index()) == Some(&root)
                        || !c.interacts(obstacle)
                        || self.decks.iter().any(|d| d.key == key)
                    {
                        continue;
                    }
                    let bounds = obstacle.compute_aabb();
                    if bounds.intersects(&swept)
                        && !(f.world.bodies[other].is_fixed()
                            && bounds.maxs.y < base.level - 0.0005)
                    {
                        return None;
                    }
                }
            }
        }
        for (m, p) in self.group.iter().zip(self.solver.products()) {
            if p.pinned {
                continue;
            }
            let r = lateral * p.qz as f32;
            let tilt = Rotation::from_xyzw(r.x, r.y, r.z, p.qw as f32).normalize();
            let delta = axis * (p.x - m.p.x) as f32;
            let position = (f.world.bodies[m.body].pose.translation + delta).with_y(p.y as f32);
            let next = Pose::from_parts(position, tilt * m.yaw);
            let support = self.decks[self.decks.partition_point(|d| d.right < p.x as f32)].key;
            let ride = Ride {
                free: 0.,
                adjacent: None,
                support,
                next,
                velocity: axis * p.speed as f32 + Vector::Y * p.rise as f32,
                spin: lateral * p.spin as f32,
            };
            mark(&mut self.claimed, m.id);
            self.plans.push((m.id, m.body, Some(ride)));
        }
        Some(())
    }
}
