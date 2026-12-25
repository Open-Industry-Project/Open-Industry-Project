//! Adapter from the shared OIP registry to a transient rigid contact solve.
//! Only one integrator writes each body in the interval.
use super::*;
mod faces;
mod flat;
use oip_rigid::{Contact, Drive, Mass, Material, Patch, Reaction, Step, Velocity, rotation_delta};
use parry3d::{
    bounding_volume::BoundingVolume,
    query::{
        ContactManifold as Manifold, DefaultQueryDispatcher, NonlinearRigidMotion,
        PersistentQueryDispatcher, ShapeCastOptions, cast_shapes, cast_shapes_nonlinear,
    },
};

#[derive(Default, Clone)]
pub(super) struct Industrial {
    previous: Vec<Support>,
    sleeping: Sleeping,
    pub(super) changed: Vec<BodyKey>,
    pub(super) stats: oip_rigid::Work,
    work: Work,
}

type Key = [u32; 4];

#[derive(Clone, Copy)]
struct Support {
    key: Key,
    ids: [u32; 2],
    normal: Vector,
    center: Vector,
    force: Reaction,
    constraint: usize,
    speculative: bool,
}

// A sleeping group retains its actual contact reports. Index both ends so
// an edit to one support invalidates only the bodies that depended on it.
#[derive(Default, Clone)]
struct Sleeping {
    pairs: std::collections::BTreeMap<[u32; 2], Vec<Support>>,
    incident: Vec<Vec<[u32; 2]>>,
}

impl Sleeping {
    fn contacts(&self, id: u32) -> impl Iterator<Item = &Support> {
        self.incident
            .get(registry::slot(id))
            .into_iter()
            .flatten()
            .filter_map(|key| self.pairs.get(key))
            .flatten()
    }

    fn save(&mut self, contact: Support) {
        let ids = contact.ids;
        let group = self.pairs.entry(ids).or_default();
        if group.is_empty() {
            for id in ids {
                let i = registry::slot(id);
                if i >= self.incident.len() {
                    self.incident.resize_with(i + 1, Vec::new);
                }
                self.incident[i].push(ids);
            }
        }
        group.push(contact);
    }

    fn take(&mut self, id: u32, mut release: impl FnMut(u32, Vec<Support>)) {
        let i = registry::slot(id);
        if i >= self.incident.len() {
            return;
        }
        while let Some(pair) = self.incident[i].pop() {
            let other = if pair[0] == id { pair[1] } else { pair[0] };
            let neighbours = &mut self.incident[registry::slot(other)];
            if let Some(j) = neighbours.iter().position(|&p| p == pair) {
                neighbours.swap_remove(j);
            }
            if let Some(values) = self.pairs.remove(&pair) {
                release(other, values);
            }
        }
    }
}

impl Factory {
    pub(super) fn disturb_contacts(&mut self, id: u32) {
        if self.handle(id).is_none() {
            return;
        }
        let w = &mut self.world;
        self.industrial.sleeping.take(id, |other, _| {
            if let Some(b) = w.bodies.get_mut(BodyKey(other))
                && b.is_dynamic()
            {
                b.wake();
            }
        });
        self.industrial.previous.retain(|r| !r.ids.contains(&id));
    }
}

impl Industrial {
    pub(super) fn touching(&self, a: u32, b: u32) -> bool {
        self.previous
            .iter()
            .chain(self.sleeping.contacts(a))
            .any(|r| r.ids == [a, b] || r.ids == [b, a])
    }

    pub(super) fn impulses(&self, id: u32, out: &mut Vec<f32>) {
        for s in self.previous.iter().chain(self.sleeping.contacts(id)) {
            let (other, n) = if s.ids[0] == id {
                (s.ids[1], -s.normal)
            } else if s.ids[1] == id {
                (s.ids[0], s.normal)
            } else {
                continue;
            };
            let impulse = s.force.impulse.dot(s.normal);
            if impulse > 0. {
                out.extend([f32::from_bits(other), impulse]);
                out.extend(n.to_array());
            }
        }
    }
}

#[derive(Default)]
struct Work {
    step: Step,
    handles: Vec<BodyKey>,
    indices: Vec<usize>,
    candidates: Vec<(SurfaceKey, SurfaceKey)>,
    swept: Vec<Aabb>,
    descent: Vec<f32>,
    /// Horizontal velocity a faster neighbour could pass on, or zero.
    push: Vec<Vector>,
    rescan: Vec<usize>,
    manifolds: Vec<Manifold<(), ()>>,
    faces: faces::Faces,
    supports: Vec<Support>,
    driven: Vec<bool>,
    constrained: Vec<bool>,
    /// A contact held the body up in the last step.
    carried: Vec<bool>,
    rest: Vec<bool>,
}

impl Clone for Work {
    fn clone(&self) -> Self {
        Self::default()
    }
}

fn body_row(b: &Solid, dt: f32, gravity: Vector) -> oip_rigid::Body {
    let center = b.center_of_mass();
    let (mass, velocity) = if b.is_dynamic() {
        let mass = Mass {
            center,
            inverse: b.mass().recip(),
            inertia_inverse: b.inverse_inertia(),
        };
        let linear = b.linear + gravity * (b.gravity_scale * dt);
        let angular = b.free_spin(dt);
        (mass, Velocity { linear, angular })
    } else if b.is_kinematic() && b.position() != b.next_position() {
        let pose = b.next_position();
        let delta = pose.rotation * b.rotation().inverse();
        // A quaternion sign change at ±180° must not sweep the link through a full turn.
        let shortest = if delta.w < 0. { -delta } else { delta };
        let linear = (pose.transform_point(b.props.local_com) - center) / dt;
        let angular = shortest.to_scaled_axis() / dt;
        (Mass::fixed(center), Velocity { linear, angular })
    } else {
        (Mass::fixed(center), Velocity::default())
    };
    oip_rigid::Body {
        mass,
        velocity,
        start: if b.is_dynamic() {
            Velocity {
                linear: b.linear,
                angular: b.angular,
            }
        } else {
            velocity
        },
        correction: Velocity::default(),
    }
}

fn key(h: SurfaceKey) -> u32 {
    h.0
}
fn index(h: BodyKey) -> usize {
    h.index()
}

impl Work {
    fn start(&mut self) {
        for h in self.handles.drain(..) {
            self.indices[index(h)] = usize::MAX;
        }
        self.step.begin();
        self.candidates.clear();
        self.descent.clear();
        self.push.clear();
        self.supports.clear();
        self.driven.clear();
        self.constrained.clear();
    }

    fn row(&mut self, h: BodyKey, w: &Storage, dt: f32) -> usize {
        let i = index(h);
        if i >= self.indices.len() {
            self.indices.resize(i + 1, usize::MAX);
        }
        if self.indices[i] != usize::MAX {
            return self.indices[i];
        }
        let b = &w.bodies[h];
        let id = self.handles.len();
        self.handles.push(h);
        let row = body_row(b, dt, w.gravity);
        self.descent.push(if b.is_dynamic() {
            (-row.velocity.linear.y).max(0.)
        } else {
            0.
        });
        self.push.push(Vector::ZERO);
        self.step.bodies.push(row);
        self.driven.push(false);
        self.constrained.push(false);
        self.indices[i] = id;
        id
    }

    fn gather(&mut self, f: &mut Factory, dt: f32) {
        let w = &f.world;
        let tree = &mut f.tree;
        // Query both endpoints of motion. A crossing between two moving
        // objects need not overlap either object's initial bounds.
        for (h, b) in f.world.bodies.moving() {
            if !b.enabled || b.held || b.parcel.is_some() {
                continue;
            }
            if b.is_dynamic() && !b.sleeping
                || b.is_kinematic() && (b.is_moving() || b.next_position() != b.position())
            {
                let row = self.row(h, w, dt);
                let v = self.step.bodies[row].velocity;
                for &ch in b.colliders() {
                    let c = &w.colliders[ch];
                    let j = key(ch) as usize;
                    if self.swept.len() <= j {
                        self.swept.resize(j + 1, Aabb::new_invalid());
                    }
                    let a = c.compute_aabb();
                    let shift = v.linear * dt;
                    // Include both the unconstrained ballistic path and
                    // the end velocity used by a touching constraint.
                    let drift = if b.is_dynamic() {
                        (b.linear + v.linear) * (0.5 * dt)
                    } else {
                        shift
                    };
                    let reach = (a.half_extents().length()
                        + (b.center_of_mass() - a.center()).length())
                        * (dt * v.angular.length()).min(2.);
                    let bounds = Aabb::new(
                        a.mins + shift.min(drift).min(Vector::ZERO),
                        a.maxs + shift.max(drift).max(Vector::ZERO),
                    )
                    .loosened(reach + 0.001);
                    self.swept[j] = bounds;
                    tree.insert_with_change_detection(bounds, key(ch), 0.005);
                }
            }
        }
        let mut cursor = 0;
        loop {
            let row = if cursor < self.handles.len() {
                cursor += 1;
                cursor - 1
            } else if let Some(row) = self.rescan.pop() {
                row
            } else {
                break;
            };
            let h = self.handles[row];
            let b = &w.bodies[h];
            let down = self.descent[row];
            let push = self.push[row];
            let lead = if push == Vector::ZERO {
                self.step.bodies[row].velocity.linear.with_y(0.)
            } else {
                push
            };
            for &ca in b.colliders() {
                let a = &w.colliders[ca];
                if !a.enabled {
                    continue;
                }
                let mut bounds = if b.sleeping {
                    a.compute_aabb().loosened(0.001)
                } else {
                    self.swept[key(ca) as usize]
                };
                if down > 0. && (b.sleeping || down > -self.step.bodies[row].velocity.linear.y) {
                    bounds.mins.y = bounds
                        .mins
                        .y
                        .min(a.compute_aabb().mins.y - dt * down - 0.001);
                }
                if push != Vector::ZERO {
                    let shift = push * dt;
                    bounds.mins += shift.min(Vector::ZERO);
                    bounds.maxs += shift.max(Vector::ZERO);
                }
                for leaf in tree.intersect_aabb(&bounds) {
                    let Some((other, cb)) = w.colliders.leaf(leaf) else {
                        continue;
                    };
                    let k = other.parent;
                    if k == h || !other.enabled || !a.interacts(other) {
                        continue;
                    }
                    if f.joints.suppressed(h, k) {
                        continue;
                    }
                    let target = &w.bodies[k];
                    if !target.enabled
                        || target.held
                        || target.parcel.is_some()
                        || !b.is_dynamic() && !target.is_dynamic()
                    {
                        continue;
                    }
                    if target.is_dynamic() && target.sleeping {
                        if !bounds.intersects(&other.compute_aabb()) {
                            continue;
                        }
                        self.row(k, w, dt);
                    }
                    // A load hit from above may reach a support beyond its own
                    // sweep. Pass on only the travel left after closing the gap.
                    if down > 0. && target.is_dynamic() {
                        let j = self.indices[index(k)];
                        if down > self.descent[j] {
                            let bottom = a.compute_aabb().mins.y;
                            let below = other.compute_aabb();
                            let incoming = down - (bottom - below.maxs.y).max(0.) / dt;
                            if bottom > below.center().y && incoming > self.descent[j] {
                                self.descent[j] = incoming;
                                if j < cursor {
                                    self.rescan.push(j);
                                }
                            }
                        }
                    }
                    // A pusher or a fast load can close several gaps of a row in
                    // one step. Let each load ahead look as far as the one
                    // behind it could drive it.
                    if target.is_dynamic() && lead != Vector::ZERO {
                        let j = self.row(k, w, dt);
                        let known = if self.push[j] == Vector::ZERO {
                            self.step.bodies[j].velocity.linear.with_y(0.)
                        } else {
                            self.push[j]
                        };
                        let ahead = target.center_of_mass() - b.center_of_mass();
                        if ahead.dot(lead) > 0. && (lead - known).dot(lead) > 0.05 * lead.length() {
                            self.push[j] = lead;
                            if j < cursor {
                                self.rescan.push(j);
                            }
                        }
                    }
                    self.candidates
                        .push(if key(ca) < leaf { (ca, cb) } else { (cb, ca) });
                }
            }
        }
        self.candidates
            .sort_unstable_by_key(|&(a, b)| (key(a), key(b)));
        self.candidates.dedup();
    }

    fn contacts(&mut self, f: &mut Factory, dt: f32, previous: &[Support]) {
        let w = &f.world;
        self.carried.clear();
        self.carried.resize(self.handles.len(), false);
        for s in previous {
            let up = s.force.impulse.y;
            let i = self.indices.get(registry::slot(s.ids[usize::from(up > 0.)]));
            if up != 0.
                && let Some(carried) = i.and_then(|&i| self.carried.get_mut(i))
            {
                *carried = true;
            }
        }
        for i in 0..self.candidates.len() {
            let (ca, cb) = self.candidates[i];
            let a = &w.colliders[ca];
            let b = &w.colliders[cb];
            let (ha, hb) = (a.parent, b.parent);
            let (ba, bb) = (&w.bodies[ha], &w.bodies[hb]);
            let rows = [self.row(ha, w, dt), self.row(hb, w, dt)];
            let [ra, rb] = rows.map(|r| self.step.bodies[r]);
            let ids = [ha.0, hb.0];
            // A fixed support seats under gravity. Use the equilibrium deflection
            // of the configured support spring (11 micrometres at 1 g).
            let seat = if ba.is_fixed() || bb.is_fixed() {
                let hz = 150.;
                w.gravity / (std::f32::consts::TAU * hz).powi(2)
            } else {
                Vector::ZERO
            };
            self.faces.begin();
            self.manifolds.clear();
            // The lower body can stop during the step. Also sweep the upper
            // body's possible descent against a stationary support.
            let relative = ra.velocity.linear - rb.velocity.linear;
            let [da, db] = rows.map(|r| self.descent[r]);
            let adjustment = |n: Vector| {
                if ba.is_kinematic() || bb.is_kinematic() {
                    0.
                } else if n.y > 0. && db > 0. {
                    (db - relative.y).max(0.)
                } else if n.y < 0. && da > 0. {
                    (-da - relative.y).min(0.)
                } else {
                    0.
                }
            };
            let [pa, pb] = rows.map(|r| self.push[r]);
            let pushed = pa != Vector::ZERO || pb != Vector::ZERO;
            // Closing speed if a push arrives at one body before the other.
            let driven = |n: Vector| {
                let mut speed = 0_f32;
                if pa != Vector::ZERO {
                    speed = speed.max((pa - rb.velocity.linear).dot(n));
                }
                if pb != Vector::ZERO {
                    speed = speed.max((ra.velocity.linear - pb).dot(n));
                }
                speed
            };
            let closing = |n: Vector, p: Vector| {
                (ra.velocity.at(p - ra.mass.center) - rb.velocity.at(p - rb.mass.center)).dot(n)
            };
            let add = |faces: &mut faces::Faces, n: Vector, pieces, mut point: Contact| {
                let speed = closing(n, point.position);
                if point.gap <= 0.001 + dt * speed.max(0.)
                    || point.gap <= dt * (speed + adjustment(n) * n.y)
                    || pushed && point.gap <= dt * driven(n)
                {
                    point.gap += seat.dot(n).abs();
                    faces.add(n, pieces, point);
                }
            };
            let ledge = !(ba.is_dynamic() && bb.is_dynamic());
            if let Some(face) = flat::pair(a, b) {
                for &point in &face.points[..face.len] {
                    add(&mut self.faces, face.normal, [0, 0], point);
                }
            } else {
                let mut sweep = relative;
                sweep.y = sweep.y.abs().max(da).max(db);
                // Square edges meet before their rounded shapes do. Two edges
                // of radius r have up to (sqrt(2) - 1) 2r between them then.
                // Between two loose loads the rounded edges decide.
                let corner = f32::from(ledge) * 0.83 * geometry::BOX_RADIUS;
                let margin = 0.001
                    + corner
                    + dt * (sweep.length()
                        + (pa - ra.velocity.linear).length() * f32::from(pa != Vector::ZERO)
                        + (pb - rb.velocity.linear).length() * f32::from(pb != Vector::ZERO)
                        + ra.velocity.angular.length() * a.compute_aabb().half_extents().length()
                        + rb.velocity.angular.length() * b.compute_aabb().half_extents().length());
                let pos = a.position().inv_mul(b.position());
                DefaultQueryDispatcher
                    .contact_manifolds(
                        &pos,
                        a.shape(),
                        b.shape(),
                        margin,
                        &mut self.manifolds,
                        &mut None,
                    )
                    .expect("rigid collision geometry");
            }
            for m in &self.manifolds {
                if m.points.is_empty() {
                    continue;
                }
                let at = m
                    .subshape_pos1()
                    .map_or(*a.position(), |p| a.position() * p);
                let to = m
                    .subshape_pos2()
                    .map_or(*b.position(), |p| b.position() * p);
                let n = at.rotation * m.local_n1;
                if !n.is_normalized() {
                    continue;
                }

                // A slanted plane between two boxes comes from their rounded
                // edges. The start velocity leaves out the fall that a
                // support will stop.
                let square = |pose: Pose| (pose.rotation.inverse() * n).abs().max_element() > 0.999;
                if ledge && !square(at) && !square(to) {
                    let turn = dt
                        * (ra.velocity.angular.length() * a.compute_aabb().half_extents().length()
                            + rb.velocity.angular.length()
                                * b.compute_aabb().half_extents().length());
                    let sa = geometry::piece(a.shape(), m.subshape1);
                    let sb = geometry::piece(b.shape(), m.subshape2);
                    let mut face =
                        flat::meet((at, sa), (to, sb), ra.start.linear - rb.start.linear, turn, dt);
                    if face.is_none() && pushed {
                        let ahead = |p: Vector, r: oip_rigid::Body| {
                            if p == Vector::ZERO { r.start.linear } else { p }
                        };
                        face = flat::meet((at, sa), (to, sb), ahead(pa, ra) - ahead(pb, rb), turn, dt);
                    }
                    if let Some(face) = face {
                        for &point in &face.points[..face.len] {
                            add(&mut self.faces, face.normal, [m.subshape1, m.subshape2], point);
                        }
                        continue;
                    }
                }

                // A separating plane at a rounded corner rotates during a
                // glancing pass. Confirm a distant prediction by casting
                // the two shapes and use the plane at first impact. Without
                // this a carton on a curved chute stops against the end of
                // each plate that it is about to pass.
                if m.points.iter().all(|p| p.dist > 0.001)
                    && a.shape().as_compound().is_none()
                    && b.shape().as_compound().is_none()
                {
                    // The fall that a support stops would sweep a load into
                    // the edge of the next plate.
                    let [va, vb] = [(rows[0], ra), (rows[1], rb)].map(|(row, r)| {
                        if self.carried.get(row) == Some(&true) {
                            r.start.linear
                        } else {
                            r.velocity.linear
                        }
                    });
                    // Follow the turn too. A straight path from the middle of
                    // a load that follows a curved wall cuts through the wall
                    // and hits the hidden end of its next plate.
                    let turning = ra.velocity.angular.length_squared()
                        + rb.velocity.angular.length_squared()
                        >= 1e-5;
                    let cast = |velocity| {
                        if !turning {
                            return cast_shapes(
                                &at,
                                velocity,
                                a.shape(),
                                &to,
                                vb,
                                b.shape(),
                                ShapeCastOptions::with_max_time_of_impact(dt),
                            );
                        }
                        let motion = |b: &Solid, r: oip_rigid::Body, pose: Pose, linear| {
                            let center = pose.inverse_transform_point(b.center_of_mass());
                            NonlinearRigidMotion::new(pose, center, linear, r.velocity.angular)
                        };
                        let from = motion(ba, ra, at, velocity);
                        let onto = motion(bb, rb, to, vb);
                        cast_shapes_nonlinear(&from, a.shape(), &onto, b.shape(), 0., dt, false).map(
                            |hit| {
                                hit.map(|mut hit| {
                                    let turned = from.position_at_time(hit.time_of_impact).rotation;
                                    hit.normal1 = at.rotation.inverse() * (turned * hit.normal1);
                                    hit
                                })
                            },
                        )
                    };
                    let mut velocity = va;
                    let mut hit = cast(velocity);
                    if matches!(hit, Ok(None)) && adjustment(n) != 0. {
                        velocity.y += adjustment(n);
                        hit = cast(velocity);
                    }
                    if matches!(hit, Ok(None)) && driven(n) > 0. {
                        velocity = vb + n * driven(n);
                        hit = cast(velocity);
                    }
                    match hit {
                        Ok(None) => continue,
                        Ok(Some(hit)) if hit.time_of_impact > 0. => {
                            let impact = at.rotation * hit.normal1;
                            if impact.is_normalized() && impact.dot(n) < 0.9995 {
                                // How far apart the two points that meet are now.
                                let [p1, p2] =
                                    [at.transform_point(hit.witness1), to.transform_point(hit.witness2)];
                                let gap = (p2 - p1).dot(impact);
                                if gap > 0. {
                                    self.faces.add(
                                        impact,
                                        [m.subshape1, m.subshape2],
                                        Contact {
                                            position: (p1 + p2) * 0.5,
                                            gap,
                                        },
                                    );
                                    continue;
                                }
                            }
                        }
                        _ => {}
                    }
                }
                for point in &m.points {
                    let p = (at.transform_point(point.local_p1)
                        + to.transform_point(point.local_p2))
                        * 0.5;
                    add(
                        &mut self.faces,
                        n,
                        [m.subshape1, m.subshape2],
                        Contact {
                            position: p,
                            gap: point.dist,
                        },
                    );
                }
            }
            'faces: for face in self.faces.reduce() {
                let mut n = face.normal;
                if drive::across_rail(a, b, n) || drive::across_rail(b, a, n) {
                    continue;
                }
                let sites = &face.sites[..face.count];
                let center = sites.iter().map(|p| p.position).sum::<Vector>() / sites.len() as f32;
                let mut mu = a.friction * b.friction;
                let mut drive = Drive::default();
                for (deck, product, hd, body, slot, sign) in
                    [(a, b, ca, ba, 1, 1.), (b, a, cb, bb, 0, -1.)]
                {
                    if let Some(t) = f.drives.facet(deck) {
                        let up = *body.rotation() * drive::vector(t, 7);
                        let Some((normal, support)) = f.drives.deck_face(
                            &w.bodies,
                            deck.parent,
                            t,
                            product,
                            n * sign,
                            || sites.iter().all(|p| p.gap >= -0.003),
                        ) else {
                            continue 'faces;
                        };
                        let flat = (product.rotation().inverse() * up).abs().max_element() > 0.9999;
                        n = if !f.drives.raw_edges && support > 0.999 && flat && up.is_normalized()
                        {
                            up * sign
                        } else {
                            normal * sign
                        };
                        if support <= 0.42261827 {
                            continue;
                        }
                        let mut velocity = drive::vector(t, 1);
                        if t[0] == 2. {
                            let rate = t[4] as f32;
                            velocity +=
                                Vector::new(center.z - t[6] as f32, 0., t[5] as f32 - center.x)
                                    * rate;
                            drive.twist = rate * n.y * sign;
                        }
                        drive.velocity = velocity * sign;
                        drive.independent_twist = f.drives.simplified;
                        if t[13] > 0. {
                            mu = t[13] as f32 * product.friction;
                        }
                        if !f.drives.separate_decks
                            && n.dot(up) * sign > 0.999
                            && up.y > 0.2
                            && product.shape().as_round_cuboid().is_some()
                        {
                            f.drives.supports.push((ids[slot], hd));
                        }
                        if f.drives.powered(deck) {
                            self.driven[rows[slot]] = true;
                        }
                    }
                }
                let rolling = |s: &Surface, body: &Solid| {
                    if body.is_dynamic() {
                        s.rolling_arm(n)
                    } else {
                        0.
                    }
                };
                let mat = Material {
                    friction: mu.sqrt(),
                    restitution: a.restitution.max(b.restitution),
                    rolling: rolling(a, ba).max(rolling(b, bb)),
                };
                let patch = Patch::new(
                    [ra.mass, rb.mass],
                    [ra.velocity, rb.velocity],
                    n,
                    sites,
                    mat,
                    drive,
                    dt,
                );
                let patch = if mat.restitution > 0. {
                    let gained = |b: &Solid| {
                        if b.is_dynamic() {
                            w.gravity * (b.gravity_scale * dt)
                        } else {
                            Vector::ZERO
                        }
                    };
                    patch.falling(gained(bb) - gained(ba), mat.restitution)
                } else {
                    patch
                };
                let center = patch.center(ra.mass);
                let key = [key(ca), key(cb), face.pieces[0], face.pieces[1]];
                let warm = previous
                    .binary_search_by_key(&key, |s| s.key)
                    .ok()
                    .map(|ix| &previous[ix])
                    .filter(|r| {
                        r.ids == ids
                            && r.normal.dot(n) > 0.999
                            && r.center.distance_squared(center) < 0.0009
                    })
                    .map(|r| r.force)
                    .unwrap_or_default();
                let constraint = self.step.push(rows, patch, warm);
                let speculative = (adjustment(n) != 0. || driven(n) > 0.)
                    && sites
                        .iter()
                        .all(|p| p.gap > 0.001 + dt * closing(n, p.position).max(0.));
                self.supports.push(Support {
                    key,
                    ids,
                    normal: n,
                    center,
                    force: Reaction::default(),
                    constraint,
                    speculative,
                });
            }
        }
    }

    fn finish(&mut self, f: &mut Factory, dt: f32) {
        let w = &mut f.world;
        let tree = &mut f.tree;
        // An unloaded prediction must not report a touch or change the
        // midpoint integration of bodies that are still in free fall.
        self.supports.retain_mut(|s| {
            s.force = self.step.reaction(s.constraint);
            if s.speculative && s.force.impulse == Vector::ZERO {
                return false;
            }
            if s.force.impulse != Vector::ZERO {
                for id in s.ids {
                    self.constrained[self.indices[registry::slot(id)]] = true;
                }
            }
            true
        });
        self.rest.clear();
        self.rest.resize(self.handles.len(), !f.raw);
        for (i, &h) in self.handles.iter().enumerate() {
            let b = &mut w.bodies[h];
            if !b.is_dynamic() {
                continue;
            }
            let row = self.step.bodies[i];
            let quiet = row.velocity.linear.length_squared() < 0.0001
                && row.velocity.angular.length_squared() < 0.0004
                && row.correction.linear.length_squared() < 0.0001
                && !self.driven[i];
            b.quiet = if quiet { b.quiet + dt } else { 0. };
            if b.quiet < 0.5 {
                self.rest[self.step.island(i)] = false;
            }
        }
        for (i, &h) in self.handles.iter().enumerate() {
            let b = &mut w.bodies[h];
            if b.is_fixed() {
                continue;
            }
            let row = self.step.bodies[i];
            let v = row.velocity;
            let next = if b.is_dynamic() {
                let linear = v.linear;
                let angular = v.angular / (1. + dt * 0.05);
                // In free flight, constant acceleration integrates exactly
                // at the average speed. A constraint solves for a pose change
                // over the whole interval and must use its solved speed.
                let drift = if self.constrained[i] {
                    linear
                } else {
                    (b.linear + linear) * 0.5
                };
                let center = row.mass.center + dt * (drift + row.correction.linear);
                let rotation = (rotation_delta(angular + row.correction.angular, dt)
                    * b.rotation())
                .normalize();
                let pose = Pose::from_parts(center - rotation * b.props.local_com, rotation);
                if self.rest[self.step.island(i)] {
                    b.sleep();
                } else {
                    if b.sleeping {
                        b.wake();
                    }
                    b.linear = linear;
                    b.angular = angular;
                }
                pose
            } else {
                b.linear = v.linear;
                b.angular = v.angular;
                b.target
            };
            if !valid_pose(next) || !v.linear.is_finite() || !v.angular.is_finite() {
                b.sleep();
                b.target = b.pose;
                f.fault |= 8;
                continue;
            }
            if next == *b.position() {
                continue;
            }
            b.place(next, &mut w.motion);
            for &handle in b.colliders() {
                let collider = &mut w.colliders[handle];
                collider.pose = next * collider.local;
                tree.insert_with_change_detection(collider.compute_aabb(), key(handle), 0.005);
            }
        }
        self.supports.sort_unstable_by_key(|s| s.key);
    }
}

impl Factory {
    // An inserted or teleported fixture has no sweep. Wake the loads it
    // now overlaps even if a sensor already synchronized the query tree.
    fn wake_overlaps(&mut self) {
        let tree = &self.tree;
        let w = &mut self.world;
        for h in self.industrial.changed.drain(..) {
            let Some(body) = w.bodies.get_mut(h) else {
                continue;
            };
            if !body.enabled {
                continue;
            }
            if body.is_dynamic() {
                body.wake();
                continue;
            }
            for j in 0..w.bodies[h].colliders().len() {
                let ch = w.bodies[h].colliders()[j];
                let c = &w.colliders[ch];
                let bounds = c.compute_aabb().loosened(0.001);
                for leaf in tree.intersect_aabb(&bounds) {
                    let Some((other, _)) = w.colliders.leaf(leaf) else {
                        continue;
                    };
                    let k = other.parent;
                    let b = &w.bodies[k];
                    if b.is_dynamic()
                        && b.sleeping
                        && b.enabled
                        && c.interacts(other)
                        && bounds.intersects(&other.compute_aabb())
                    {
                        w.bodies[k].wake();
                    }
                }
            }
        }
    }
    pub(super) fn industrial_step(&mut self, dt: f32) {
        self.ready();
        self.wake_overlaps();
        let mut solver = std::mem::take(&mut self.industrial);
        // The group that waits keeps the contacts of its own last step.
        let mut waiting = Vec::new();
        if self.divide.active {
            solver.previous.retain(|s| {
                let held = s.ids.iter().any(|&id| self.is_held(id));
                if held {
                    waiting.push(*s);
                }
                !held
            });
        }
        solver.work.start();
        solver.work.gather(self, dt);
        // Recover warm reactions when one member of a sleeping island was
        // swept by a moving body. A stationary tool can support other groups.
        let active = solver.previous.len();
        for &h in &solver.work.handles {
            let b = &self.world.bodies[h];
            if b.is_dynamic() || b.is_kinematic() && b.position() != b.next_position() {
                solver
                    .sleeping
                    .take(h.0, |_, mut contacts| solver.previous.append(&mut contacts));
            }
        }
        if active != solver.previous.len() {
            solver.previous.sort_unstable_by_key(|s| s.key);
        }
        solver.work.contacts(self, dt, &solver.previous);
        for (pair, link) in self.connections() {
            let rows = pair.map(|h| solver.work.row(h, &self.world, dt));
            for r in rows {
                solver.work.constrained[r] = true;
                if link.motor.effort > 0. {
                    solver.work.driven[r] = true;
                }
            }
            solver.work.step.connect(rows, link, dt);
        }
        solver.stats += solver.work.step.solve(12);
        solver.work.finish(self, dt);
        solver.work.supports.retain(|s| {
            if s.ids.iter().all(|&id| {
                let b = &self.world.bodies[self.handle(id).unwrap()];
                !b.is_dynamic() || b.sleeping
            }) {
                solver.sleeping.save(*s);
                false
            } else {
                true
            }
        });
        std::mem::swap(&mut solver.work.supports, &mut solver.previous);
        if !waiting.is_empty() {
            solver.previous.append(&mut waiting);
            solver.previous.sort_unstable_by_key(|s| s.key);
        }
        self.industrial = solver;
    }
}
