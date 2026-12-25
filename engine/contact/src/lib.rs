//! Industrial contact world shared by the browser worker and native callers.
pub mod bridge;
mod cargo;
mod divide;
mod drive;
mod driven;
mod geometry;
mod industrial;
mod joint;
mod parcel;
mod placement;
mod query;
mod registry;
mod sensing;
mod storage;
mod transport;

use drive::Drives;
use parry3d::partitioning::{Bvh, BvhBuildStrategy};
use parry3d::query::Ray;
use parry3d::shape::{Shape, SharedShape};
use registry::{Bodies, BodyKey, SurfaceKey, Surfaces};
use storage::{Solid, Storage, Surface};

pub use driven::{DrivenContacts, Intrusion};
pub use geometry::Geometry;
pub use joint::{Joint, JointKind, Motor};
pub use parcel::{Bag, Parcel, ParcelFrame};
pub use parry3d::bounding_volume::Aabb;
pub use parry3d::math::{Pose, Rotation, Vector};
pub use query::Hit;

/// One simulation sample, borrowed until the next edit or step.
pub struct WorldFrame<'a> {
    pub bodies: oip_motion::Sample<'a>,
    pub parcels: &'a ParcelFrame,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Motion {
    Fixed,
    Dynamic,
    Kinematic,
    /// A held product retains its mass and may obstruct a powered row.
    Pinned,
}

pub struct Piece {
    pub local: Pose,
    pub shape: Geometry,
    /// One-based drive index within this body. Zero is a passive surface.
    pub facet: u32,
}

pub struct Body {
    pub kind: Motion,
    pub pose: Pose,
    pub layer: u32,
    pub friction: f32,
    pub restitution: f32,
    pub mass: f32,
    pub pieces: Vec<Piece>,
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub struct State {
    pub position: [f32; 3],
    pub rotation: [f32; 4],
    pub linear: [f32; 3],
    pub angular: [f32; 3],
    pub center: [f32; 3],
    pub mass: f32,
}

fn valid_pose(p: Pose) -> bool {
    p.translation.length_squared().is_finite() && p.rotation.is_normalized()
}

#[derive(Clone)]
pub struct Factory {
    world: Storage,
    fault: usize,

    industrial: industrial::Industrial,
    joints: joint::Joints,
    shapes: geometry::Library,
    drives: Drives,
    transport: transport::Transport,
    parcels: parcel::Parcels,
    divide: divide::Divide,
    raw: bool,
    edits: Vec<SurfaceKey>,
    tree: Bvh,
    floor: Option<(u32, Aabb)>,
    placed: Vec<u32>,
}

impl Factory {
    pub fn new(raw: bool) -> Self {
        Self::with_capacity(raw, 0)
    }

    /// Estimated body count for an imported scene. Live edits and sources
    /// can outgrow the initial allocation.
    pub fn with_capacity(raw: bool, capacity: usize) -> Self {
        let world = Storage::new(capacity);
        Self {
            world,
            fault: 0,

            industrial: Default::default(),
            joints: Default::default(),
            shapes: geometry::Library::default(),
            drives: Drives::default(),
            transport: transport::Transport::default(),
            parcels: parcel::Parcels::default(),
            divide: Default::default(),
            raw,
            edits: Vec::new(),
            tree: Bvh::new(),
            floor: None,
            placed: Vec::new(),
        }
    }

    pub fn fork(&self) -> Self {
        self.clone()
    }

    pub fn approx_bytes(&self) -> usize {
        self.world.bodies.slot_count() * 512
            + self.world.colliders.len() * 256
            + self.parcels.approx_bytes()
            + 16 * 1024
    }

    fn handle(&self, id: u32) -> Option<BodyKey> {
        self.world.bodies.get(BodyKey(id)).map(|b| b.key)
    }

    fn awake(&self, body: &Solid) -> bool {
        if !body.enabled {
            return false;
        }
        if body.parcel.is_some() {
            return true;
        }
        if body.is_fixed() {
            return false;
        }
        if !body.sleeping && (body.is_dynamic() || body.is_moving()) {
            return true;
        }
        // A queue held against a powered surface is still under traction.
        self.transport.get(body.key.0).is_some_and(|ride| {
            !body.sleeping
                || ride.velocity != Vector::ZERO
                || ride.spin != Vector::ZERO
                || self
                    .world
                    .colliders
                    .get(ride.support)
                    .is_none_or(|deck| self.drives.powered(deck))
        })
    }

    pub fn active(&self, id: u32) -> bool {
        self.handle(id)
            .is_some_and(|h| self.awake(&self.world.bodies[h]))
    }

    pub fn active_count(&self) -> usize {
        self.world
            .bodies
            .moving()
            .filter(|(_, b)| self.awake(b))
            .count()
    }

    pub fn state(&self, id: u32) -> Option<State> {
        let h = self.handle(id)?;
        let body = &self.world.bodies[h];
        if body.parcel.is_some() {
            return self.parcel_state(h);
        }
        let ride = self.transport.get(id);
        Some(State {
            position: body.pose.translation.to_array(),
            rotation: body.rotation().to_array(),
            linear: ride.map_or(body.linear, |r| r.velocity).to_array(),
            angular: ride.map_or(body.angular, |r| r.spin).to_array(),
            center: body.center_of_mass().to_array(),
            mass: body.mass(),
        })
    }

    pub fn insert(&mut self, spec: Body) -> Option<u32> {
        if spec.pieces.is_empty()
            || spec.pieces.iter().any(|p| !valid_pose(p.local))
            || spec.layer >= 4
            || !valid_pose(spec.pose)
            || !(0.0..=1e6).contains(&spec.friction)
            || !(0.0..=1.).contains(&spec.restitution)
            || !spec.mass.is_finite()
            || spec.mass < 0.
        {
            return None;
        }
        let mobile = matches!(spec.kind, Motion::Dynamic | Motion::Pinned);
        let solids = |density| {
            let mut total = parry3d::mass_properties::MassProperties::default();
            for p in &spec.pieces {
                total += p.shape.mass_properties(density)?.transform_by(&p.local);
            }
            Some(total)
        };
        let density = if mobile {
            let volume = solids(1.)?.mass();
            if volume <= 0. || !volume.is_finite() || spec.mass <= 0. {
                return None;
            }
            spec.mass / volume
        } else {
            1.
        };
        let props = solids(density)?;
        // A passive load has one material. Group its parts so the solver
        // can combine redundant contacts between stacked runners and boards.
        let multiple = spec.pieces.len() > 1;
        let pieces = if mobile && multiple && geometry::flat_top(&spec.pieces) {
            vec![(Pose::IDENTITY, self.shapes.compound(spec.pieces)?, 0)]
        } else {
            spec.pieces
                .into_iter()
                .map(|p| Some((p.local, self.shapes.intern(p.shape)?, p.facet)))
                .collect::<Option<Vec<_>>>()?
        };
        if !props.inv_mass.is_finite()
            || !props.inv_principal_inertia.is_finite()
            || !props.principal_inertia_local_frame.is_finite()
            || !props.local_com.is_finite()
            || (mobile && props.inv_mass <= 0.)
        {
            return None;
        }
        let h = self.world.bodies.insert(spec.kind, spec.pose)?;
        let id = h.0;
        for (local, shape, facet) in pieces {
            self.world.attach(Surface::new(
                h,
                local,
                shape,
                spec.layer,
                spec.friction,
                spec.restitution,
                facet,
            ));
        }
        self.world.bodies[h].props = props;
        self.transport.disturb();
        self.edits
            .extend_from_slice(self.world.bodies[h].colliders());
        if mobile {
            self.placed.push(id)
        }

        if !self.tree.is_empty() && !self.world.bodies[h].is_dynamic() {
            self.industrial.changed.push(h);
        }
        Some(id)
    }

    pub fn remove(&mut self, id: u32) -> bool {
        self.disturb_contacts(id);
        self.transport.disturb();
        self.unseat(id);
        let Some(h) = self.handle(id) else {
            return false;
        };
        self.edits
            .extend_from_slice(self.world.bodies[h].colliders());
        self.disconnect_body(h);
        self.remove_parcel(h);
        self.world.remove(h);
        self.drives.unlink(h);
        if self.floor.is_some_and(|(ground, _)| ground == id) {
            self.floor = None;
        }
        true
    }

    /// A deck start wakes the cargo in its footprint, including loads that
    /// settled through the rigid solver while the surface was stationary.
    pub fn wake(&mut self, id: u32) -> bool {
        let Some(h) = self.handle(id) else {
            return false;
        };
        self.transport.disturb();
        let b = &mut self.world.bodies[h];
        if b.sleeping && b.is_dynamic() {
            self.transport.woken.push(id);
        }
        b.wake();
        true
    }

    pub fn can_set_mass(&self, id: u32) -> bool {
        self.handle(id).is_some_and(|h| {
            let body = &self.world.bodies[h];
            body.enabled && body.parcel.is_none() && (body.is_dynamic() || self.riding(id))
        })
    }

    /// Uniform density change. Incoming material shares the body's velocity.
    pub fn set_mass(&mut self, id: u32, kg: f32) -> bool {
        if !(0.01..=2000.).contains(&kg) || !self.can_set_mass(id) {
            return false;
        }
        let h = self.handle(id).unwrap();
        let mut props = self.world.bodies[h].props;
        if props.inv_mass == kg.recip() {
            return true;
        }
        props.inv_principal_inertia *= props.mass() / kg;
        if !props.inv_principal_inertia.is_finite() {
            return false;
        }
        props.inv_mass = kg.recip();
        self.disturb_contacts(id);
        self.unseat(id);
        self.world.bodies[h].props = props;
        self.wake(id)
    }

    pub fn set_motion(&mut self, id: u32, motion: Motion) -> bool {
        self.disturb_contacts(id);
        self.transport.disturb();
        let Some(h) = self.handle(id) else {
            return false;
        };
        if self.world.bodies[h].parcel.is_some() {
            return self.set_parcel_motion(id, motion == Motion::Dynamic);
        }
        self.unseat(id);
        self.world.bodies.set_motion(h, motion);

        self.industrial.changed.push(h);
        true
    }

    pub fn set_layer(&mut self, id: u32, layer: u32) {
        if layer >= 4 {
            return;
        }
        self.disturb_contacts(id);
        self.transport.disturb();
        let Some(h) = self.handle(id) else { return };
        if let Some(s) = self.parcel_mut(h) {
            s.layer = layer
        }

        self.industrial.changed.push(h);
        for c in self.world.bodies[h].colliders() {
            self.world.colliders[*c].layer = layer;
        }
    }

    fn set_enabled(&mut self, id: u32, enabled: bool) {
        let Some(h) = self.handle(id) else { return };
        if self.world.bodies[h].enabled == enabled {
            return;
        }

        self.disturb_contacts(id);
        let b = &mut self.world.bodies[h];
        b.enabled = enabled;
        for &c in b.colliders() {
            self.world.colliders[c].enabled = enabled;
        }
        self.edits.extend_from_slice(b.colliders());
        if enabled {
            b.wake();
            self.industrial.changed.push(h);
        }
    }

    pub fn set_pose(&mut self, id: u32, pose: Pose) {
        if !valid_pose(pose) || self.aim_bag(id, pose) {
            return;
        }
        self.disturb_contacts(id);
        self.transport.disturb();
        self.unseat(id);
        if let Some(h) = self.handle(id) {
            if let Some(s) = self.parcel_mut(h) {
                s.move_to(pose);
            }
            self.world.bodies[h].place(pose, &mut self.world.motion);
            self.world.bodies[h].wake();

            self.industrial.changed.push(h);
            self.edits
                .extend_from_slice(self.world.bodies[h].colliders());
        }
    }

    pub fn move_link(&mut self, id: u32, next: Pose) {
        if !valid_pose(next) {
            return;
        }
        if let Some(h) = self.handle(id) {
            let body = &self.world.bodies[h];
            if body.parked && body.pose != next {
                self.world.bodies.set_motion(h, Motion::Kinematic);
            }
            let body = &mut self.world.bodies[h];
            if body.is_kinematic() {
                if *body.position() != next {
                    self.transport.commanded.push(h);
                }
                body.target = next;
            }
        }
    }

    pub fn set_floor(&mut self, id: u32) {
        self.floor = self.bounds(id).map(|aabb| (id, aabb));
    }

    pub fn step(&mut self, dt: f32) {
        self.fault = 0;
        if !(dt > 0. && dt <= 1.) {
            self.fault = 8;
            return;
        }

        self.industrial.stats = Default::default();
        self.parcels.begin(dt);
        let n = if !self.has_parcels() {
            1
        } else {
            self.parcel_passes(dt)
        };
        self.parcels.passes = n;
        if n == 1 {
            self.step_contacts(dt, true);
            return;
        }
        self.step_distant(dt);
        for i in 1..=n {
            self.move_tools(i, n);
            self.step_contacts(dt / n as f32, i == n);
        }
        self.end_divide();
    }
    fn active_bodies(&self) -> impl Iterator<Item = (BodyKey, &Solid)> {
        self.world.bodies.moving().filter(|(_, b)| {
            b.enabled
                && !b.held
                && (b.is_dynamic()
                    || b.is_kinematic() && (b.is_moving() || b.next_position() != b.position()))
                && !b.sleeping
        })
    }

    fn step_contacts(&mut self, dt: f32, last: bool) {
        self.settle_new_bodies();
        // Broad and narrow phases read the current velocity before the solver
        // derives a kinematic velocity from its target. Include the first sweep.
        for &h in &self.transport.commanded {
            let Some(b) = self.world.bodies.get_mut(h) else {
                continue;
            };
            if !b.is_kinematic() {
                continue;
            }
            let delta = b.next_position().translation - b.pose.translation;
            b.linear = delta / dt;
        }
        let integrated = self.plan_transport(dt);
        self.drives.writes.fill(0);
        if self.has_parcels() && !self.divide.distant {
            self.solve_parcels(dt, last);
        }
        self.placed.clear();
        if !integrated {
            self.industrial_step(dt);
        }
        self.transport.commanded.clear();
        self.edits.clear();
    }

    // Sensors and contact discovery share the edited tree.
    fn ready(&mut self) {
        if self.edits.is_empty() {
            return;
        }
        // The edit list already identifies the colliders whose parent moved.
        let w = &mut self.world;
        for &handle in &self.edits {
            let Some(c) = w.colliders.get_mut(handle) else {
                continue;
            };
            c.pose = w.bodies[c.parent].pose * c.local;
        }
        // The bulk loader indexes its one- and two-leaf trees by 0 and 1.
        // After deletion the surviving collider keys can be sparse.
        if self.edits.len() * 4 > self.world.colliders.len()
            && self
                .world
                .colliders
                .iter()
                .filter(|(_, c)| c.enabled)
                .nth(2)
                .is_some()
        {
            self.tree = Bvh::from_iter(
                BvhBuildStrategy::Binned,
                self.world
                    .colliders
                    .iter()
                    .filter(|(_, c)| c.enabled)
                    .map(|(h, c)| (h.0 as usize, c.compute_aabb())),
            );
            self.edits.clear();
        } else {
            let tree = &mut self.tree;
            for h in self.edits.drain(..) {
                let index = h.0;
                tree.remove(index);
                if let Some((c, _)) = self.world.colliders.leaf(index)
                    && c.enabled
                {
                    tree.insert(c.compute_aabb(), index);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
