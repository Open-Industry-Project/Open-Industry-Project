//! Deformable products share the contact graph and body identifiers of rigid cargo.
mod contact;
mod elastic;
mod film;
mod hold;
mod pair;
mod rest;
mod shell;
mod surface;
use super::*;
pub use film::Bag;
use parry3d::bounding_volume::BoundingVolume;
use shell::Shell;
pub use surface::ParcelFrame;

/// Constraint passes in each short step.
const PASSES: usize = 4;

pub struct Parcel {
    pub pose: Pose,
    pub velocity: Vector,
    pub spin: Vector,
    pub mass: f32,
    pub friction: f32,
    pub layer: u32,
    pub radius: f32,
    pub vertices: Vec<Vector>,
    pub triangles: Vec<[u32; 3]>,
}

#[derive(Clone, Default)]
pub(crate) struct Parcels {
    pub moves: Vec<(BodyKey, Pose, Pose)>,
    /// The surfaces of the moving tools, with their bounds at the end of the pass.
    tools: Vec<(SurfaceKey, Aabb)>,
    shells: Vec<Shell>,
    frame: ParcelFrame,
    contacts: Vec<contact::Contacts>,
    pairs: pair::Pairs,
    elastic: elastic::Elastic,
    films: film::Films,
    impulses: Vec<(BodyKey, BodyKey, Vector)>,
    pub passes: usize,
    /// Length of the last step.
    dt: f32,
}

impl Parcels {
    fn record(&mut self, a: BodyKey, b: BodyKey, impulse: Vector) {
        if let Some(row) = self
            .impulses
            .iter_mut()
            .rev()
            .find(|x| x.0 == a && x.1 == b)
        {
            row.2 += impulse
        } else {
            self.impulses.push((a, b, impulse))
        }
    }
    pub(crate) fn begin(&mut self, dt: f32) {
        let last = std::mem::replace(&mut self.dt, dt);
        for s in &mut self.shells {
            if s.film.is_some() && !s.rest.asleep() {
                let forces = forces(&self.impulses, s.body);
                s.rest.press(forces, last);
            }
        }
        self.impulses.clear();
        for hold in self.shells.iter_mut().filter_map(|s| s.hold.as_mut()) {
            hold.begin(dt);
        }
    }
    pub(crate) fn approx_bytes(&self) -> usize {
        self.shells.len() * 12 * 1024
    }
    pub(crate) fn forces(&self, h: BodyKey) -> impl Iterator<Item = (BodyKey, Vector)> + '_ {
        forces(&self.impulses, h)
    }
}

fn forces(
    impulses: &[(BodyKey, BodyKey, Vector)],
    h: BodyKey,
) -> impl Iterator<Item = (BodyKey, Vector)> + '_ {
    impulses.iter().filter_map(move |&(a, b, imp)| {
        if a == h {
            Some((b, imp))
        } else if b == h {
            Some((a, -imp))
        } else {
            None
        }
    })
}

impl Factory {
    pub fn insert_bag(&mut self, bag: Bag) -> Option<u32> {
        if !bag.valid() {
            return None;
        }
        let (spec, film) = bag.build(self.parcels.shells.last());
        let id = self.insert_parcel(spec)?;
        self.parcels.shells.last_mut()?.film = Some(film);
        Some(id)
    }

    pub fn insert_parcel(&mut self, spec: Parcel) -> Option<u32> {
        if !valid_pose(spec.pose)
            || !spec.velocity.length_squared().is_finite()
            || !spec.spin.length_squared().is_finite()
            || !(spec.mass > 0. && spec.mass.is_finite())
            || spec.layer >= 4
            || !(0.0..=1e6).contains(&spec.friction)
            || !(spec.radius > 0. && spec.radius.is_finite())
            || spec.vertices.is_empty()
            || spec
                .vertices
                .iter()
                .any(|p| !p.length_squared().is_finite())
            || spec.triangles.is_empty()
            || spec
                .triangles
                .iter()
                .flatten()
                .any(|&v| v as usize >= spec.vertices.len())
        {
            return None;
        }
        let mesh = SharedShape::trimesh(spec.vertices.clone(), spec.triangles.clone()).ok()?;
        let root = self.world.bodies.insert(Motion::Pinned, spec.pose)?;
        let id = root.0;
        self.world.bodies[root].parcel = Some(self.parcels.shells.len());
        let c = self.world.attach(Surface::new(
            root,
            Pose::IDENTITY,
            mesh,
            spec.layer,
            spec.friction,
            0.,
            0,
        ));
        self.edits.push(c);
        self.parcels.frame.add(id);
        self.parcels
            .shells
            .push(Shell::new(root, spec, self.parcels.shells.last()));
        Some(id)
    }

    pub(crate) fn parcel_index(&self, h: BodyKey) -> Option<usize> {
        self.world.bodies[h].parcel
    }
    pub(crate) fn parcel_mut(&mut self, h: BodyKey) -> Option<&mut Shell> {
        let i = self.parcel_index(h)?;
        self.parcels.frame.invalidate();
        let s = self.parcels.shells.get_mut(i)?;
        s.rest.wake();
        Some(s)
    }

    pub(crate) fn remove_parcel(&mut self, h: BodyKey) {
        let Some(i) = self.parcel_index(h) else {
            return;
        };
        self.parcels.frame.remove(h.0);
        self.parcels.shells.swap_remove(i);
        if let Some(moved) = self.parcels.shells.get(i) {
            let rb = &mut self.world.bodies[moved.body];
            rb.parcel = Some(i);
        }
    }
    pub(super) fn parcel_state(&self, h: BodyKey) -> Option<State> {
        let s = &self.parcels.shells[self.parcel_index(h)?];
        Some(State {
            position: s.pose.translation.to_array(),
            rotation: s.pose.rotation.to_array(),
            linear: s.velocity.to_array(),
            angular: s.spin.to_array(),
            center: s.pose.translation.to_array(),
            mass: s.mass,
        })
    }
    pub fn parcel_vertices(&self, id: u32, local: bool, out: &mut [f32]) -> bool {
        let Some(i) = self.handle(id).and_then(|h| self.parcel_index(h)) else {
            return false;
        };
        let s = &self.parcels.shells[i];
        if out.len() != 3 * s.points.len() {
            return false;
        }
        let inv = s.pose.rotation.inverse();
        for (&p, dest) in s.points.iter().zip(out.as_chunks_mut::<3>().0) {
            let v = if local {
                inv * p
            } else {
                s.pose.translation + p
            };
            dest.copy_from_slice(&v.to_array());
        }
        true
    }
    pub fn set_parcel_vertices(&mut self, id: u32, vertices: &[f32]) -> bool {
        let Some(i) = self.handle(id).and_then(|h| self.parcel_index(h)) else {
            return false;
        };
        let s = &mut self.parcels.shells[i];
        if vertices.len() != 3 * s.points.len() || vertices.iter().any(|v| !v.is_finite()) {
            return false;
        }
        s.rest.wake();
        for (p, src) in s.points.iter_mut().zip(vertices.as_chunks::<3>().0) {
            *p = Vector::from_slice(src) - s.pose.translation;
        }
        self.parcels.frame.invalidate();
        self.edits.push(Self::refit(&mut self.world, s));
        true
    }

    fn refit(w: &mut Storage, s: &Shell) -> SurfaceKey {
        let c = w.bodies[s.body].colliders()[0];
        let inv = s.pose.rotation.inverse();
        let mesh = w.colliders[c].geometry.make_mut().as_trimesh_mut().unwrap();
        mesh.update_vertices(|verts| {
            for (v, &p) in verts.iter_mut().zip(&s.points) {
                *v = inv * p
            }
        });
        c
    }

    // A bad particle must never enter the shared contact or sensor tree.
    fn quarantine(&mut self, s: &mut Shell) {
        self.fault |= 1 << 5;
        self.set_enabled(s.body.0, false);
        s.pose = self.world.bodies[s.body].pose;
        s.points.copy_from_slice(&s.prev);
        s.velocities.fill(Vector::ZERO);
        s.spin = Vector::ZERO;
        s.velocity = Vector::ZERO;
    }

    /// Move the products for one collision pass. The shells that need no
    /// passes wait for the last one and take the whole tick there.
    pub(crate) fn solve_parcels(&mut self, dt: f32, last: bool) {
        self.parcels.frame.invalidate();
        if last && self.parcels.shells.iter().any(|s| s.apart) {
            self.solve_group(self.parcels.dt, true);
        }
        self.solve_group(dt, false);
    }

    // Every shell looks through the tools on every short step, and a line can
    // have hundreds. Their targets hold for the whole pass, so bound them once.
    fn bound_tools(&mut self) {
        let mut tools = std::mem::take(&mut self.parcels.tools);
        tools.clear();
        for &(h, _, _) in &self.parcels.moves {
            let b = &self.world.bodies[h];
            for &c in b.colliders() {
                let co = &self.world.colliders[c];
                let end = *b.next_position() * co.local;
                tools.push((c, co.shape().compute_aabb(&end).loosened(contact::ROUNDING)));
            }
        }
        self.parcels.tools = tools;
    }

    fn solve_group(&mut self, dt: f32, apart: bool) {
        self.ready();
        let mut shells = std::mem::take(&mut self.parcels.shells);
        let mut contacts = std::mem::take(&mut self.parcels.contacts);
        let mut pairs = std::mem::take(&mut self.parcels.pairs);
        for s in &mut shells {
            s.turn = s.apart == apart;
        }
        contacts.resize_with(shells.len(), Default::default);
        self.wake_bags(&mut shells, &mut contacts, dt);
        pairs.begin();
        self.bound_tools();
        let steps = (dt * 360. - 0.00001).ceil().max(1.) as usize;
        let h = dt / steps as f32;
        for _ in 0..steps {
            for (s, contact) in shells.iter_mut().zip(&mut contacts) {
                if !s.live(&self.world) {
                    continue;
                }
                if !s.predict(h, self.world.gravity * s.gravity) {
                    self.quarantine(s);
                    continue;
                }
                if let Some(hold) = &mut s.hold {
                    hold.advance(h);
                    hold.place(&mut s.points, s.pose.translation);
                }
                contact.collect(self, s, h);
            }
            pairs.collect(self, &shells, &contacts, h);
            for i in 0..PASSES {
                self.parcels
                    .elastic
                    .solve(&mut shells, &self.world, h, i == 0);
                self.parcels.films.solve(&mut shells, &self.world, h, i);
                pairs.solve(&mut shells);
                for (s, c) in shells.iter_mut().zip(&mut contacts) {
                    if s.live(&self.world) {
                        c.solve(self, s, h);
                        if let Some(hold) = &s.hold {
                            hold.place(&mut s.points, s.pose.translation);
                        }
                    }
                }
            }
            pairs.report(&mut self.parcels, &shells, h);
            for (s, c) in shells.iter_mut().zip(&contacts) {
                if !s.live(&self.world) {
                    continue;
                }
                c.report(self, s, h);
                if !s.finish(h) {
                    self.quarantine(s);
                }
            }
        }
        self.parcels.pairs = pairs;
        for s in &mut shells {
            if !s.live(&self.world) {
                continue;
            }
            s.fit_rotation();
            s.slide(s.start, self.world.gravity * s.gravity, dt);
            s.start = s.velocity;

            {
                // The shell has advanced already. Publish its new pose and
                // refitted mesh to queries without integrating it a second time.
                self.world.bodies[s.body].place(s.pose, &mut self.world.motion);
                self.edits.push(Self::refit(&mut self.world, s));
            }
        }
        self.ready();
        self.settle_bags(&mut shells, dt);
        self.parcels.shells = shells;
        self.parcels.contacts = contacts;
    }
    pub(crate) fn has_parcels(&self) -> bool {
        !self.parcels.shells.is_empty()
    }

    // Only close dynamic products and moving tools require multiple collision
    // passes. Shells that touch neither of them, nor a shell that does, take
    // their short steps locally.
    pub(crate) fn parcel_passes(&mut self, dt: f32) -> usize {
        self.ready();
        let substeps = (dt * 360. - 0.00001).ceil() as usize;
        if substeps <= 1 {
            return 1;
        }
        let mut sweeps = Vec::with_capacity(self.parcels.shells.len());
        // The shells that need the passes, and those they can reach.
        let mut coupled = Vec::new();
        let moves = &mut self.parcels.moves;
        moves.clear();
        for (h, b) in self.world.bodies.moving() {
            if b.is_kinematic() && b.position() != b.next_position() {
                moves.push((h, *b.position(), *b.next_position()));
            }
        }
        for (i, sb) in self.parcels.shells.iter().enumerate() {
            let b = &self.world.bodies[sb.body];
            let Some(bounds) = self.bounds(b.key.0) else {
                sweeps.push(Aabb::new_invalid());
                continue;
            };
            let mut sweep = bounds.loosened(10. * dt + 0.01);
            let delta = sb.velocity * dt;
            sweep.mins += delta.min(Vector::ZERO);
            sweep.maxs += delta.max(Vector::ZERO);
            sweeps.push(sweep);
            let near = self.surfaces_in(Some(sb.body), &sweep).any(|(_, c)| {
                let h = c.parent;
                let b = &self.world.bodies[h];
                (b.is_dynamic() || b.is_kinematic() && b.position() != b.next_position())
                    && c.compute_aabb().intersects(&sweep)
            }) || self.parcels.moves.iter().any(|(h, from, to)| {
                self.world.bodies[*h].colliders().iter().any(|c| {
                    let c = &self.world.colliders[*c];
                    let local = c.local;
                    c.shape()
                        .compute_swept_aabb(&(*from * local), &(*to * local))
                        .intersects(&sweep)
                })
            });
            if near {
                coupled.push(i);
            }
        }
        let passes = if coupled.is_empty() { 1 } else { substeps };
        for s in &mut self.parcels.shells {
            s.apart = passes > 1;
        }
        for &i in &coupled {
            self.parcels.shells[i].apart = false;
        }
        while let Some(i) = coupled.pop() {
            for (j, s) in self.parcels.shells.iter_mut().enumerate() {
                if s.apart && sweeps[j].intersects(&sweeps[i]) {
                    s.apart = false;
                    coupled.push(j);
                }
            }
        }
        self.divide.near.clear();
        if passes > 1 {
            let near = self.parcels.shells.iter().zip(&sweeps);
            self.divide
                .near
                .extend(near.filter(|(s, _)| !s.apart).map(|(_, b)| *b));
        }
        passes
    }

    pub(crate) fn move_tools(&mut self, i: usize, n: usize) {
        for &(h, start, end) in &self.parcels.moves {
            let next = if i == n {
                end
            } else {
                let t = i as f32 / n as f32;
                Pose::from_parts(
                    start.translation.lerp(end.translation, t),
                    start.rotation.slerp(end.rotation, t),
                )
            };
            self.transport.commanded.push(h);
            self.world.bodies[h].target = next;
        }
    }
}
