//! Rigid contacts in SI units. The host owns geometry, body IDs and the clock.
mod joint;
pub use joint::{Actuator, Connection, Mount};
mod normal;
pub use normal::MAX_POINTS;
mod patch;
mod step;
pub use step::{Body, Step, Work, rotation_delta};

pub use glam::{Mat3, Quat, Vec3};
pub use patch::{Contact, Drive, Material, Patch, Reaction};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Velocity {
    pub linear: Vec3,
    pub angular: Vec3,
}

impl Velocity {
    pub fn at(self, arm: Vec3) -> Vec3 {
        self.linear + self.angular.cross(arm)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Mass {
    pub center: Vec3,
    pub inverse: f32,
    pub inertia_inverse: Mat3,
}

impl Mass {
    /// Infinite inertia. The velocity row can still prescribe motion.
    pub fn fixed(center: Vec3) -> Self {
        Self {
            center,
            inverse: 0.,
            inertia_inverse: Mat3::ZERO,
        }
    }
}

#[cfg(test)]
mod tests;
