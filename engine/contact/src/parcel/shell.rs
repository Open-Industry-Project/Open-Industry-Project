//! Equal-mass shell particles in a translating frame. Keep small elastic
//! displacements independent of the distance to the facility origin.
use super::*;
use super::{
    elastic::Skin,
    film::{self, Film},
    hold::Hold,
    rest::Rest,
};
use parry3d::math::Matrix;
use std::sync::Arc;

#[derive(Clone)]
pub(crate) struct Shell {
    pub body: BodyKey,
    pub surface_start: usize,
    pub radius: f32,
    pub mass: f32,
    pub layer: u32,
    pub gravity: f32,
    kick: Vector,
    pub pose: Pose,
    pub velocity: Vector,
    /// Velocity at the end of the last step.
    pub start: Vector,
    pub spin: Vector,
    pub points: Vec<Vector>,
    pub prev: Vec<Vector>,
    pub velocities: Vec<Vector>,
    pub(super) skin: Arc<Skin>,
    pub(super) volume: f32,
    pub(super) film: Option<Film>,
    pub(super) hold: Option<Hold>,
    pub(super) rest: Rest,
    /// Far from every loose body and moving tool, so the shell takes the whole
    /// tick at once, after the passes that the others need.
    pub apart: bool,
    /// Whether the solver is moving this shell's group.
    pub turn: bool,
}

fn cross(p: Vector) -> Matrix {
    Matrix::from_cols(Vector::X.cross(p), Vector::Y.cross(p), Vector::Z.cross(p))
}

// Six times the rest volume of a closed mesh.
pub(super) fn volume(points: &[Vector], faces: &[[u32; 3]]) -> f32 {
    faces
        .iter()
        .map(|face| {
            let [a, b, c] = face.map(|i| points[i as usize]);
            a.dot((b - a).cross(c - a))
        })
        .sum()
}

impl Shell {
    pub fn faces(&self) -> &[[u32; 3]] {
        self.skin.faces()
    }

    pub fn new(body: BodyKey, spec: Parcel, previous: Option<&Shell>) -> Self {
        let skin = if let Some(s) = previous.filter(|s| s.skin.matches(&spec)) {
            Arc::clone(&s.skin)
        } else {
            Arc::new(Skin::new(
                spec.vertices,
                spec.triangles,
                previous.map(|s| &*s.skin),
            ))
        };
        let rest = &skin.rest;
        let points: Vec<_> = rest.iter().map(|&p| spec.pose.rotation * p).collect();
        let velocities = points
            .iter()
            .map(|&p| spec.velocity + spec.spin.cross(p))
            .collect();
        let volume = volume(&points, skin.faces());
        Self {
            body,
            surface_start: 0,
            layer: spec.layer,
            gravity: 1.,
            kick: Vector::ZERO,
            radius: spec.radius,
            mass: spec.mass,
            pose: spec.pose,
            velocity: spec.velocity,
            start: spec.velocity,
            spin: spec.spin,
            prev: points.clone(),
            points,
            velocities,
            skin,
            volume,
            film: None,
            hold: None,
            rest: Rest::default(),
            apart: false,
            turn: true,
        }
    }

    /// Inverse mass of a point over that of the mean point.
    pub fn light(&self, i: usize) -> f32 {
        let film = self.film.as_ref();
        film.and_then(|f| f.contents.light.get(i).copied())
            .unwrap_or(1.)
    }

    /// Gravity as the contents feel it over a step, in units of gravity. A
    /// landing lasts one step, so its pull is limited.
    pub fn slide(&mut self, before: Vector, gravity: Vector, dt: f32) {
        let Some(film) = &mut self.film else { return };
        let strength = gravity.length();
        if strength > 0. {
            let pull = (gravity - (self.velocity - before) / dt) / strength;
            film.slide(&self.points, pull.clamp_length_max(2.), dt);
        }
    }

    /// Whether the solver moves this shell now.
    pub fn live(&self, w: &Storage) -> bool {
        self.turn && !self.rest.asleep() && w.bodies[self.body].enabled
    }

    pub fn particle_mass(&self) -> f32 {
        self.mass / self.points.len() as f32
    }

    pub fn predict(&mut self, h: f32, gravity: Vector) -> bool {
        self.prev.copy_from_slice(&self.points);
        self.kick = gravity * (0.5 * h);
        // Film has no shape to return to. Its contents damp it lightly.
        let (damping, shape, rub) = if self.film.is_some() {
            (film::DAMPING, 0., film::RUB * h)
        } else {
            (135., 24000., 0.)
        };
        let mut decay = 1. / (1. + h * damping);
        self.fit_rotation();
        if rub > 0. {
            // One factor for all points leaves the momentum alone.
            let change = self.points.iter().zip(&self.velocities);
            let square = change
                .map(|(&p, &v)| (v - self.velocity - self.spin.cross(p)).length_squared())
                .sum::<f32>();
            let speed = (square / self.points.len() as f32).sqrt();
            decay *= 1. - rub / speed.max(rub);
        }
        for ((p, v), &rest) in self
            .points
            .iter_mut()
            .zip(&mut self.velocities)
            .zip(&self.skin.rest)
        {
            let frame = self.velocity + self.spin.cross(*p);
            *v = frame
                + (*v - frame) * decay
                + self.kick
                + (self.pose.rotation * rest - *p) * (shape * h);
            *p += *v * h;
            if !p.length_squared().is_finite() {
                return false;
            }
        }

        true
    }

    pub fn finish(&mut self, h: f32) -> bool {
        let inv_len = 1. / self.points.len() as f32;
        let shift = self.points.iter().copied().sum::<Vector>() * inv_len;
        let mut inertia = Matrix::ZERO;
        let mut angular = Vector::ZERO;
        let mut linear = Vector::ZERO;
        if self.film.as_ref().is_some_and(|f| !f.contents.even()) {
            return self.finish_uneven(h, shift);
        }
        for ((p, v), &old) in self
            .points
            .iter_mut()
            .zip(&mut self.velocities)
            .zip(&self.prev)
        {
            *v = (*p - old) / h + self.kick;
            *p -= shift;
            linear += *v;
            angular += p.cross(*v);
            let r = Matrix::from_cols(
                Vector::X.cross(*p),
                Vector::Y.cross(*p),
                Vector::Z.cross(*p),
            );
            inertia += r.transpose() * r;
        }
        self.pose.translation += shift;
        self.velocity = linear * inv_len;
        if inertia.determinant() > 1e-12 {
            self.spin = inertia.inverse() * angular;
        }
        self.velocity.is_finite()
            && self.spin.is_finite()
            && inertia.is_finite()
            && valid_pose(self.pose)
    }

    /// The motion of a bag whose weight has shifted. The pose stays at the
    /// middle of the film, and the velocity is that of this middle.
    fn finish_uneven(&mut self, h: f32, shift: Vector) -> bool {
        let mut total = 0.;
        let (mut centre, mut linear) = (Vector::ZERO, Vector::ZERO);
        for i in 0..self.points.len() {
            let mass = 1. / self.light(i);
            self.velocities[i] = (self.points[i] - self.prev[i]) / h + self.kick;
            self.points[i] -= shift;
            total += mass;
            centre += self.points[i] * mass;
            linear += self.velocities[i] * mass;
        }
        centre /= total;
        linear /= total;
        self.pose.translation += shift;
        let mut inertia = Matrix::ZERO;
        let mut angular = Vector::ZERO;
        for (i, (&p, &v)) in self.points.iter().zip(&self.velocities).enumerate() {
            let mass = 1. / self.light(i);
            let arm = p - centre;
            let r = cross(arm);
            inertia += r.transpose() * r * mass;
            angular += arm.cross(v) * mass;
        }
        if inertia.determinant() > 1e-12 {
            self.spin = inertia.inverse() * angular;
        }
        self.velocity = linear - self.spin.cross(centre);
        self.velocity.is_finite()
            && self.spin.is_finite()
            && inertia.is_finite()
            && valid_pose(self.pose)
    }

    pub fn fit_rotation(&mut self) {
        // The moving rest frame follows the orientation of the filling.
        let mut cov = Matrix::ZERO;
        for (&r, &p) in self.skin.rest.iter().zip(&self.points) {
            cov.x_axis += p * r.x;
            cov.y_axis += p * r.y;
            cov.z_axis += p * r.z;
        }
        let mut q = self.pose.rotation;
        for _ in 0..6 {
            let x = q * Vector::X;
            let y = q * Vector::Y;
            let z = q * Vector::Z;
            let cross = x.cross(cov.x_axis) + y.cross(cov.y_axis) + z.cross(cov.z_axis);
            let trace = x.dot(cov.x_axis) + y.dot(cov.y_axis) + z.dot(cov.z_axis);
            let delta = cross / (trace.abs() + 1e-8);
            if delta.length_squared() < 1e-14 {
                break;
            }
            q = (Rotation::from_scaled_axis(delta) * q).normalize();
        }
        self.pose.rotation = q;
    }
}
impl Shell {
    pub fn change_velocity(&mut self, linear: Vector, spin: Vector) {
        let dv = linear - self.velocity;
        let dw = spin - self.spin;
        for (vel, &p) in self.velocities.iter_mut().zip(&self.points) {
            *vel += dv + dw.cross(p);
        }
        self.velocity = linear;
        self.spin = spin;
    }

    pub fn torque(&mut self, impulse: Vector) {
        let mut inertia = Matrix::ZERO;
        for &p in &self.points {
            let r = Matrix::from_cols(Vector::X.cross(p), Vector::Y.cross(p), Vector::Z.cross(p));
            inertia += r.transpose() * r;
        }
        if inertia.determinant() > 1e-12 {
            self.change_velocity(
                self.velocity,
                self.spin + inertia.inverse() * impulse / self.particle_mass(),
            );
        }
    }

    pub fn move_to(&mut self, pose: Pose) {
        let q = pose.rotation * self.pose.rotation.inverse();
        for (point, velocity) in self.points.iter_mut().zip(&mut self.velocities) {
            let delta = *velocity - self.velocity - self.spin.cross(*point);
            *point = q * *point;
            *velocity = self.velocity + self.spin.cross(*point) + q * delta;
        }
        self.pose = pose;
    }
}
