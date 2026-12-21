//! Deformable products share the contact graph and body identifiers of rigid cargo.
mod contact;
mod elastic;
mod pair;
mod shell;
mod surface;
use super::*;
use parry3d::bounding_volume::BoundingVolume;
use shell::Shell;
pub use surface::ParcelFrame;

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
    moves: Vec<(BodyKey, Pose, Pose)>,
    shells: Vec<Shell>,
    frame: ParcelFrame,
    contacts: Vec<contact::Contacts>,
    pairs: pair::Pairs,
    elastic: elastic::Elastic,
    impulses: Vec<(BodyKey, BodyKey, Vector)>,
    pub passes: usize,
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
    pub(crate) fn begin(&mut self) {
        self.impulses.clear();
    }
    pub(crate) fn approx_bytes(&self) -> usize {
        self.shells.len() * 12 * 1024
    }
    pub(crate) fn forces(&self, h: BodyKey) -> impl Iterator<Item = (BodyKey, Vector)> + '_ {
        self.impulses.iter().filter_map(move |&(a, b, imp)| {
            if a == h {
                Some((b, imp))
            } else if b == h {
                Some((a, -imp))
            } else {
                None
            }
        })
    }
}

impl Factory {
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
        self.parcels.shells.get_mut(i)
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

    pub(crate) fn solve_parcels(&mut self, dt: f32) {
        self.parcels.frame.invalidate();
        self.ready();
        let mut shells = std::mem::take(&mut self.parcels.shells);
        let mut contacts = std::mem::take(&mut self.parcels.contacts);
        let mut pairs = std::mem::take(&mut self.parcels.pairs);
        contacts.resize_with(shells.len(), Default::default);
        let steps = (dt * 360. - 0.00001).ceil().max(1.) as usize;
        let h = dt / steps as f32;
        for _ in 0..steps {
            for (s, contact) in shells.iter_mut().zip(&mut contacts) {
                if !self.world.bodies[s.body].enabled {
                    continue;
                }
                if !s.predict(h, self.world.gravity * s.gravity) {
                    self.quarantine(s);
                    continue;
                }
                contact.collect(self, s, h);
            }
            pairs.collect(self, &shells, &contacts, h);
            for i in 0..4 {
                self.parcels
                    .elastic
                    .solve(&mut shells, &self.world, h, i == 0);
                pairs.solve(&mut shells);
                for (s, c) in shells.iter_mut().zip(&mut contacts) {
                    if self.world.bodies[s.body].enabled {
                        c.solve(self, s, h);
                    }
                }
            }
            pairs.report(&mut self.parcels, &shells, h);
            for (s, c) in shells.iter_mut().zip(&contacts) {
                if !self.world.bodies[s.body].enabled {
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
            if !self.world.bodies[s.body].enabled {
                continue;
            }
            s.fit_rotation();

            {
                // The shell has advanced already. Publish its new pose and
                // refitted mesh to queries without integrating it a second time.
                self.world.bodies[s.body].place(s.pose, &mut self.world.motion);
                self.edits.push(Self::refit(&mut self.world, s));
            }
        }
        self.parcels.shells = shells;
        self.parcels.contacts = contacts;
    }
    pub(crate) fn has_parcels(&self) -> bool {
        !self.parcels.shells.is_empty()
    }

    // Only close dynamic products and moving tools require multiple collision
    // passes. An isolated parcel takes its short steps locally.
    pub(crate) fn parcel_passes(&mut self, dt: f32) -> usize {
        self.ready();
        let substeps = (dt * 360. - 0.00001).ceil() as usize;
        if substeps <= 1 {
            return 1;
        }
        let mut coupled = false;
        let moves = &mut self.parcels.moves;
        moves.clear();
        for (h, b) in self.world.bodies.moving() {
            if b.is_kinematic() && b.position() != b.next_position() {
                moves.push((h, *b.position(), *b.next_position()));
            }
        }
        for sb in &self.parcels.shells {
            let b = &self.world.bodies[sb.body];
            let Some(bounds) = self.bounds(b.key.0) else {
                continue;
            };
            let mut sweep = bounds.loosened(10. * dt + 0.01);
            let delta = sb.velocity * dt;
            sweep.mins += delta.min(Vector::ZERO);
            sweep.maxs += delta.max(Vector::ZERO);
            coupled = self.surfaces_in(Some(sb.body), &sweep).any(|(_, c)| {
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
            if coupled {
                break;
            }
        }
        if coupled { substeps } else { 1 }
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
