//! The solver, swept queries, transport and pose readers use these same records.
use super::*;
use parry3d::mass_properties::MassProperties;
use parry3d::math::Matrix;
use smallvec::SmallVec;

#[derive(Clone)]
pub(super) struct Storage {
    pub bodies: Bodies,
    pub colliders: Surfaces,
    pub gravity: Vector,
    pub motion: oip_motion::Motion,
}

impl Storage {
    pub fn new(capacity: usize) -> Self {
        Self {
            bodies: Bodies::with_capacity(capacity),
            colliders: Surfaces::with_capacity(capacity),
            gravity: -Vector::Y * 9.81,
            motion: Default::default(),
        }
    }

    pub fn attach(&mut self, mut surface: Surface) -> SurfaceKey {
        let body = &mut self.bodies[surface.parent];
        surface.pose = body.pose * surface.local;
        let key = self.colliders.insert(surface);
        body.pieces.push(key);
        key
    }

    pub fn remove(&mut self, parent: BodyKey) {
        let body = self.bodies.remove(parent);
        if let Some(row) = body.row {
            self.motion.moved(row);
        }
        for key in body.pieces {
            self.colliders.remove(key)
        }
    }
}

#[derive(Clone)]
pub(super) struct Solid {
    pub key: BodyKey,
    pub kind: Motion,
    pub parked: bool,
    pub enabled: bool,
    pub pose: Pose,
    pub target: Pose,
    pub linear: Vector,
    pub angular: Vector,
    pub gravity_scale: f32,
    pub sleeping: bool,
    pub quiet: f32,
    pub parcel: Option<usize>,
    /// Waits while the other group of a divided tick moves.
    pub held: bool,
    row: Option<usize>,
    pub props: MassProperties,
    pieces: SmallVec<[SurfaceKey; 1]>,
}

impl Solid {
    pub fn new(key: BodyKey, kind: Motion, pose: Pose) -> Self {
        // Stationary machinery joins the motion list on its first command.
        let parked = kind == Motion::Kinematic;
        Self {
            key,
            kind: if parked { Motion::Fixed } else { kind },
            parked,
            enabled: true,
            pose,
            target: pose,
            linear: Vector::ZERO,
            angular: Vector::ZERO,
            gravity_scale: 1.,
            sleeping: false,
            quiet: 0.,
            parcel: None,
            held: false,
            row: None,
            props: MassProperties::default(),
            pieces: SmallVec::new(),
        }
    }
    pub fn position(&self) -> &Pose {
        &self.pose
    }
    pub fn rotation(&self) -> &Rotation {
        &self.pose.rotation
    }
    pub fn next_position(&self) -> &Pose {
        &self.target
    }
    pub fn is_dynamic(&self) -> bool {
        self.kind == Motion::Dynamic
    }
    pub fn tracked(&self) -> bool {
        self.row.is_some()
    }
    pub fn is_fixed(&self) -> bool {
        self.kind == Motion::Fixed
    }
    pub fn is_kinematic(&self) -> bool {
        matches!(self.kind, Motion::Kinematic | Motion::Pinned)
    }
    pub fn is_moving(&self) -> bool {
        self.linear != Vector::ZERO || self.angular != Vector::ZERO
    }
    pub fn colliders(&self) -> &[SurfaceKey] {
        &self.pieces
    }

    pub fn wake(&mut self) {
        self.sleeping = false;
        self.quiet = 0.;
    }
    pub fn sleep(&mut self) {
        self.sleeping = true;
        self.linear = Vector::ZERO;
        self.angular = Vector::ZERO;
    }

    pub fn place(&mut self, pose: Pose, motion: &mut oip_motion::Motion) {
        if let Some(row) = self.row {
            motion.moved(row);
        }
        self.pose = pose;
        self.target = pose;
    }

    pub fn translate(&mut self, pos: Vector, motion: &mut oip_motion::Motion) {
        self.place(Pose::from_parts(pos, self.pose.rotation), motion);
        self.wake();
    }

    pub fn center_of_mass(&self) -> Vector {
        self.pose.transform_point(self.props.local_com)
    }
    pub fn mass(&self) -> f32 {
        self.props.mass()
    }
    pub fn inverse_inertia(&self) -> Matrix {
        let i = self.props.world_inv_inertia(&self.pose.rotation);
        Matrix::from_cols(i * Vector::X, i * Vector::Y, i * Vector::Z)
    }
    pub fn velocity_at_point(&self, p: Vector) -> Vector {
        self.linear + self.angular.cross(p - self.center_of_mass())
    }

    pub fn impulse(&mut self, linear: Vector, angular: Vector) {
        if self.is_dynamic() {
            self.linear += self.props.inv_mass * linear;
            self.angular += self.inverse_inertia() * angular;
            self.wake();
        }
    }

    // Integrate Euler's free-body equation in principal coordinates.
    // Project the momentum back onto its constant-length sphere.
    pub fn free_spin(&self, dt: f32) -> Vector {
        if self.angular == Vector::ZERO {
            return Vector::ZERO;
        }
        let frame = self.pose.rotation * self.props.principal_inertia_local_frame;
        let w = frame.inverse() * self.angular;
        let l = self.props.principal_inertia() * w;
        let next = l + l.cross(w) * dt;
        let norm = next.length_squared();
        if norm == 0. {
            return self.angular;
        }
        let corrected = next * (l.length_squared() / norm).sqrt();
        frame * (corrected * self.props.inv_principal_inertia)
    }
}

#[derive(Clone)]
pub(super) struct Surface {
    pub key: SurfaceKey,
    pub parent: BodyKey,
    pub local: Pose,
    pub pose: Pose,
    pub geometry: SharedShape,
    pub layer: u32,
    pub friction: f32,
    pub restitution: f32,
    pub facet: u32,
    pub drive: u32,
    pub rail: bool,
    pub enabled: bool,
}

impl Surface {
    pub fn new(
        parent: BodyKey,
        local: Pose,
        geometry: SharedShape,
        layer: u32,
        friction: f32,
        restitution: f32,
        facet: u32,
    ) -> Self {
        Self {
            key: SurfaceKey::invalid(),
            parent,
            local,
            pose: local,
            geometry,
            layer,
            friction,
            restitution,
            facet,
            drive: 0,
            rail: false,
            enabled: true,
        }
    }
    pub fn position(&self) -> &Pose {
        &self.pose
    }
    pub fn rotation(&self) -> Rotation {
        self.pose.rotation
    }
    pub fn shape(&self) -> &dyn Shape {
        self.geometry.as_ref()
    }
    /// Rolling resistance of a drum, can or ball on its round side, as the
    /// distance its support reaction moves ahead of the axis. The coefficient
    /// is our choice for packaged goods on a belt or a floor.
    pub fn rolling_arm(&self, normal: Vector) -> f32 {
        const COEFFICIENT: f32 = 0.015;
        let shape = self.shape();
        let radius = if let Some(s) = shape.as_round_cylinder() {
            if (self.rotation() * Vector::Y).dot(normal).abs() > 0.3 {
                return 0.;
            }
            s.inner_shape.radius + s.border_radius
        } else if let Some(s) = shape.as_ball() {
            s.radius
        } else if let Some(s) = shape.as_capsule() {
            s.radius
        } else {
            return 0.;
        };
        COEFFICIENT * radius
    }
    pub fn compute_aabb(&self) -> Aabb {
        self.geometry.compute_aabb(&self.pose)
    }
    pub fn interacts(&self, other: &Self) -> bool {
        collides(self.layer, other.layer)
    }
}

// Fixed equipment, moving cargo, assembly bases and held pieces.
pub(super) fn collides(a: u32, b: u32) -> bool {
    a < 4 && b < 4 && [0b1110, 0b1111, 0b0111, 0b0011][a as usize] & (1 << b) != 0
}

impl Factory {
    /// Bind a product layout once. Each integration or edit marks its own row.
    pub fn track(&mut self, ids: impl Iterator<Item = u32>) {
        let w = &mut self.world;
        for &id in w.motion.ids() {
            if let Some(b) = w.bodies.get_mut(BodyKey(id)) {
                b.row = None;
            }
        }
        w.motion.track(ids);
        for row in 0..w.motion.ids().len() {
            let id = w.motion.ids()[row];
            if let Some(b) = w.bodies.get_mut(BodyKey(id))
                && let Some(previous) = b.row.replace(row)
            {
                w.motion.link(row, previous);
            }
        }
    }

    /// Bind the local poses of joined products in the ordered motion sample.
    pub fn attachments(
        &mut self,
        rows: impl Iterator<Item = usize>,
    ) -> &mut [oip_motion::rig::Pose] {
        self.world.motion.attachments(rows)
    }

    /// A retired body invalidates the sample until the caller rebinds the layout.
    pub fn sample(&mut self) -> Option<usize> {
        self.sample_with(&[])
    }

    pub fn sample_with(&mut self, supplied: &[oip_motion::Supplied]) -> Option<usize> {
        let w = &mut self.world;
        let read = |id| {
            let pose = w.bodies.get(BodyKey(id))?.pose;
            Some((pose.translation.to_array(), pose.rotation.to_array()))
        };
        w.motion.sample_with(supplied, read)
    }

    pub fn columns(&mut self) -> oip_motion::Columns<'_> {
        self.world.motion.columns()
    }
    pub fn changes(&self) -> &[u32] {
        self.world.motion.changes()
    }
    pub fn packed(&self) -> &[oip_motion::Packed] {
        self.world.motion.packed()
    }
}
