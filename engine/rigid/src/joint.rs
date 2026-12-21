use crate::{Mass, Mat3, Quat, Vec3, Velocity, normal::safe_inverse};

#[derive(Clone, Copy, Debug)]
pub enum Mount {
    Fixed,
    Ball,
    Slide,
    Hinge,
}

#[derive(Clone, Copy, Default)]
pub struct Actuator {
    pub position: f32,
    pub velocity: f32,
    pub stiffness: f32,
    pub damping: f32,
    pub effort: f32,
}

pub struct Connection {
    pub kind: Mount,
    /// Attachment frames in world coordinates. X is the free axis.
    pub frames: [(Vec3, Quat); 2],
    pub limits: Option<[f32; 2]>,
    pub motor: Actuator,
}

impl Connection {
    /// Signed travel in metres, or hinge angle in radians around the parent X axis.
    pub fn position(&self) -> Option<f32> {
        let [(origin, base), (point, tool)] = self.frames;
        match self.kind {
            Mount::Slide => Some((point - origin).dot(base * Vec3::X)),
            Mount::Hinge => {
                let relative = base.inverse() * tool;
                let signed = if relative.w < 0. { -relative } else { relative };
                let twist = Quat::from_xyzw(signed.x, 0., 0., signed.w);
                Some(if twist.length_squared() > 1e-12 {
                    twist.normalize().to_scaled_axis().x
                } else {
                    0.
                })
            }
            _ => None,
        }
    }
}

struct Free {
    axis: Vec3,
    rotary: bool,
    response: f32,
    feed: f32,
    resistance: f32,
    max_impulse: f32,
    bounds: [f32; 2],
    impulse: f32,
}

struct Anchor {
    inverse: f32,
    moment: Mat3,
    inertia: Mat3,
}

impl Anchor {
    fn new(m: Mass, point: Vec3) -> Self {
        let r = point - m.center;
        let moment = Mat3::from_cols(r.cross(Vec3::X), r.cross(Vec3::Y), r.cross(Vec3::Z));
        Self {
            inverse: m.inverse,
            moment,
            inertia: m.inertia_inverse,
        }
    }
    fn response(&self) -> Mat3 {
        Mat3::IDENTITY * self.inverse + self.moment.transpose() * self.inertia * self.moment
    }
    fn speed(&self, v: Velocity) -> Vec3 {
        v.linear + self.moment.transpose() * v.angular
    }
    fn apply(&self, v: &mut Velocity, force: Vec3, torque: Vec3) {
        v.linear += force * self.inverse;
        v.angular += self.inertia * (self.moment * force + torque);
    }
}

pub(crate) struct Joint {
    pub rows: [usize; 2],
    a: Anchor,
    b: Anchor,
    linear: Mat3,
    angular: Mat3,
    target: Velocity,
    free: Option<Free>,
}

fn restricted(response: Mat3, free: Vec3) -> Mat3 {
    let open = Mat3::from_cols(free * free.x, free * free.y, free * free.z);
    let lock = Mat3::IDENTITY - open;
    lock * safe_inverse(lock * response * lock + open) * lock
}

impl Joint {
    pub fn new(rows: [usize; 2], mass: [Mass; 2], link: Connection, dt: f32) -> Self {
        let [(mut origin, base), (point, tool)] = link.frames;
        let axis = base * Vec3::X;
        let slide = matches!(link.kind, Mount::Slide);
        let hinge = matches!(link.kind, Mount::Hinge);
        let coordinate = link.position();
        if slide {
            origin += axis * coordinate.unwrap();
        }
        let a = Anchor::new(mass[0], origin);
        let b = Anchor::new(mass[1], point);
        let trans = a.response() + b.response();
        let rot = a.inertia + b.inertia;
        let linear = restricted(trans, if slide { axis } else { Vec3::ZERO });
        let angular = if matches!(link.kind, Mount::Ball) {
            Mat3::ZERO
        } else {
            restricted(rot, if hinge { axis } else { Vec3::ZERO })
        };
        let rotation = if hinge {
            Quat::from_rotation_arc(axis, tool * Vec3::X)
        } else {
            tool * base.inverse()
        };
        let shortest = if rotation.w < 0. { -rotation } else { rotation };
        let target = Velocity {
            linear: (origin - point) * (0.3 / dt),
            angular: shortest.to_scaled_axis() * (-0.3 / dt),
        };
        let free = coordinate.map(|x| {
            let m = link.motor;
            let bounds = link
                .limits
                .map_or([f32::NEG_INFINITY, f32::INFINITY], |bounds| {
                    bounds.map(|end| (end - x) / dt)
                });
            Free {
                axis,
                rotary: hinge,
                response: axis.dot(if hinge { rot } else { trans } * axis),
                feed: dt * (m.stiffness * (m.position - x) + m.damping * m.velocity),
                resistance: dt * (m.damping + dt * m.stiffness),
                max_impulse: dt * m.effort,
                bounds,
                impulse: 0.,
            }
        });
        Self {
            rows,
            a,
            b,
            linear,
            angular,
            target,
            free,
        }
    }

    pub fn solve(&mut self, va: &mut Velocity, vb: &mut Velocity) -> f32 {
        let linear = self.linear * (self.target.linear - self.b.speed(*vb) + self.a.speed(*va));
        self.a.apply(va, -linear, Vec3::ZERO);
        self.b.apply(vb, linear, Vec3::ZERO);
        let angular = self.angular * (self.target.angular - vb.angular + va.angular);
        self.a.apply(va, Vec3::ZERO, -angular);
        self.b.apply(vb, Vec3::ZERO, angular);
        let mut error = linear.length_squared() + angular.length_squared();
        if let Some(f) = &mut self.free
            && f.response > 0.
        {
            let speed = if f.rotary {
                vb.angular - va.angular
            } else {
                self.b.speed(*vb) - self.a.speed(*va)
            };
            let unloaded = f.axis.dot(speed) - f.impulse * f.response;
            // Implicit spring and damper, with a physical effort limit. A hard
            // travel stop can resist more than the actuator can deliver.
            let motor = ((f.feed - f.resistance * unloaded) / (1. + f.resistance * f.response))
                .clamp(-f.max_impulse, f.max_impulse);
            let [lo, hi] = f.bounds.map(|v| (v - unloaded) / f.response);
            let impulse = motor.clamp(lo, hi);
            let delta = f.axis * (impulse - f.impulse);
            f.impulse = impulse;
            let (force, couple) = if f.rotary {
                (Vec3::ZERO, delta)
            } else {
                (delta, Vec3::ZERO)
            };
            self.a.apply(va, -force, -couple);
            self.b.apply(vb, force, couple);
            error += delta.length_squared();
        }
        error
    }
}
