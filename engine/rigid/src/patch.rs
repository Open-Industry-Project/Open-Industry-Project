use crate::normal::{MAX_POINTS, Normal, Point, Polygon, safe_inverse};
use crate::{Mass, Mat3, Vec3, Velocity};

#[derive(Clone, Copy, Debug, Default)]
pub struct Contact {
    pub position: Vec3,
    /// Positive for separated surfaces, negative for overlap.
    pub gap: f32,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Drive {
    /// Surface velocity of A relative to B at the patch centre.
    pub velocity: Vec3,
    pub twist: f32,
    pub independent_twist: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Material {
    pub friction: f32,
    pub restitution: f32,
    /// Lever arm of rolling resistance in metres: coefficient times radius.
    pub rolling: f32,
}

/// Impulses on the second body at the patch centre, in world coordinates.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Reaction {
    pub impulse: Vec3,
    pub moment: Vec3,
    /// Rolling resistance. It carries no pressure, unlike the moment above.
    pub roll: Vec3,
}

#[derive(Clone, Copy)]
struct Arm {
    r: Vec3,
    mass: f32,
    inertia: Mat3,
}

fn outer(a: Vec3, b: Vec3) -> Mat3 {
    Mat3::from_cols(a * b.x, a * b.y, a * b.z)
}
impl Arm {
    fn new(m: Mass, point: Vec3) -> Self {
        Self {
            r: point - m.center,
            mass: m.inverse,
            inertia: m.inertia_inverse,
        }
    }

    fn apply(self, velocity: &mut Velocity, impulse: Vec3, couple: Vec3) {
        if self.mass > 0. {
            velocity.linear += impulse * self.mass;
            velocity.angular += self.inertia * (self.r.cross(impulse) + couple);
        }
    }

    fn torques(self, linear: Mat3, angular: Mat3) -> Mat3 {
        Mat3::from_cols(
            self.r.cross(linear.x_axis),
            self.r.cross(linear.y_axis),
            self.r.cross(linear.z_axis),
        ) + angular
    }

    fn response(self, linear: Mat3, angular: Mat3) -> Mat3 {
        if self.mass == 0. {
            return Mat3::ZERO;
        }
        let torques = self.torques(linear, angular);
        linear.transpose() * linear * self.mass + torques.transpose() * self.inertia * torques
    }
}

pub struct Patch {
    a: Arm,
    b: Arm,
    normal: Normal,
    tangent: Mat3,
    tangent_inv: Mat3,
    shift: Mat3,
    supported: Mat3,
    supported_inv: Mat3,
    n: Vec3,
    u: Vec3,
    v: Vec3,
    radius: f32,
    target: Vec3,
    friction: f32,
    independent_twist: bool,
    load: Vec3,
    /// Change over the last sweep, and the conjugate direction built from it.
    step: [Vec3; 3],
    dir: [Vec3; 3],
    rolling: f32,
    roll: Vec3,
    /// Lowest separation speed the gaps allow.
    closure: f32,
    drag: Vec3,
    correction: Vec3,
    /// Pressure while solving the average velocities.
    press: Vec3,
}

// Closing speed in m/s that counts as an impact. Resting contacts stay below it.
const STRUCK: f32 = 0.05;

impl Patch {
    /// Normal points from body A to body B. Contacts are from the same face.
    pub fn new(
        masses: [Mass; 2],
        velocities: [Velocity; 2],
        n: Vec3,
        contacts: &[Contact],
        material: Material,
        drive: Drive,
        dt: f32,
    ) -> Self {
        assert!((1..=MAX_POINTS).contains(&contacts.len()));
        let mut center = Vec3::ZERO;
        for p in contacts {
            center += p.position;
        }
        center /= contacts.len() as f32;
        let u = if n.x.abs() < 0.7 {
            n.cross(Vec3::X)
        } else {
            n.cross(Vec3::Y)
        }
        .normalize();
        let v = n.cross(u);
        let mut points = [Point::ZERO; MAX_POINTS];
        for (row, p) in points.iter_mut().zip(contacts) {
            let arm = (p.position - center).cross(n);
            let approach = (velocities[1].at(p.position - masses[1].center)
                - velocities[0].at(p.position - masses[0].center))
            .dot(n);
            let rebound = if approach < -0.5 && p.gap + approach * dt <= 0. {
                -approach * material.restitution
            } else {
                0.
            };
            *row = Point {
                axis: Vec3::new(1., arm.dot(u), arm.dot(v)),
                target: -p.gap.max(0.) / dt,
                rebound,
                recovery: ((-p.gap - 0.0001).max(0.) * 0.3 / dt).min(1.),
            };
        }
        let active = &mut points[..contacts.len()];
        let polygon = Polygon::new(active);
        let (offset, mut radius) = polygon.centroid(active);
        if drive.independent_twist {
            radius = polygon.corner_radius(active, offset);
        }
        for p in active {
            p.axis -= offset;
        }
        let delta = n.cross(u * offset.y + v * offset.z);
        center += delta;
        let velocity = drive.velocity + n.cross(delta) * drive.twist;
        let a = Arm::new(masses[0], center);
        let b = Arm::new(masses[1], center);
        if radius < 1e-5 {
            radius = 0.;
        }
        let min_speed = points[..contacts.len()]
            .iter()
            .fold(0.0_f32, |x, p| x.min(p.target));
        let (normal, tangent, tangent_inv, shift, supported, supported_inv) =
            Self::matrices([a, b], [n, u, v], radius, points, contacts.len(), polygon);
        Self {
            a,
            b,
            normal,
            tangent,
            tangent_inv,
            shift,
            supported,
            supported_inv,
            n,
            u,
            v,
            radius,
            target: Vec3::new(velocity.dot(u), velocity.dot(v), drive.twist * radius),
            friction: material.friction,
            independent_twist: drive.independent_twist,
            load: Vec3::ZERO,
            step: [Vec3::ZERO; 3],
            dir: [Vec3::ZERO; 3],
            rolling: material.rolling,
            roll: Vec3::ZERO,
            closure: min_speed,
            drag: Vec3::ZERO,
            correction: Vec3::ZERO,
            press: Vec3::ZERO,
        }
    }

    fn matrices(
        [a, b]: [Arm; 2],
        [n, u, v]: [Vec3; 3],
        radius: f32,
        points: [Point; MAX_POINTS],
        count: usize,
        polygon: Polygon,
    ) -> (Normal, Mat3, Mat3, Mat3, Mat3, Mat3) {
        let response = |l, r| a.response(l, r) + b.response(l, r);
        let normal = Normal::new(
            response(
                Mat3::from_cols(n, Vec3::ZERO, Vec3::ZERO),
                Mat3::from_cols(Vec3::ZERO, u, v),
            ),
            points,
            count,
            polygon,
        );
        let mut tangent = response(
            Mat3::from_cols(u, v, Vec3::ZERO),
            Mat3::from_cols(Vec3::ZERO, Vec3::ZERO, n * radius),
        );
        // A single point has no twist arm. The unused row is independent.
        if radius == 0. {
            tangent.z_axis.z = 1.;
        }
        let tangent_inv = safe_inverse(tangent);
        // Eliminate the supported normal directions from the friction solve.
        // This accounts for the pressure shift as a sliding body comes to rest.
        let coupling = |body: Arm| {
            let a = body.torques(
                Mat3::from_cols(n, Vec3::ZERO, Vec3::ZERO),
                Mat3::from_cols(Vec3::ZERO, u, v),
            );
            let b = body.torques(
                Mat3::from_cols(u, v, Vec3::ZERO),
                Mat3::from_cols(Vec3::ZERO, Vec3::ZERO, n * radius),
            );
            a.transpose() * body.inertia * b
        };
        let cross = coupling(a) + coupling(b);
        let shift = -normal.inverse * cross;
        let supported = tangent + cross.transpose() * shift;
        let supported_inv = safe_inverse(supported);
        (
            normal,
            tangent,
            tangent_inv,
            shift,
            supported,
            supported_inv,
        )
    }

    pub(crate) fn axis(&self, side: usize) -> Vec3 {
        if side == 0 { -self.n } else { self.n }
    }

    pub(crate) fn area(&self) -> f32 {
        self.normal.area()
    }

    fn in_plane(&self, x: f32, y: f32) -> Vec3 {
        self.u * x + self.v * y
    }

    fn apply(&self, a: &mut Velocity, b: &mut Velocity, force: Vec3, couple: Vec3) {
        self.a.apply(a, -force, -couple);
        self.b.apply(b, force, couple);
    }

    pub fn center(&self, first: Mass) -> Vec3 {
        first.center + self.a.r
    }
    pub fn reaction(&self) -> Reaction {
        Reaction {
            impulse: self.n * self.load.x + self.in_plane(self.drag.x, self.drag.y),
            moment: self.in_plane(self.load.y, self.load.z) + self.n * (self.drag.z * self.radius),
            roll: self.in_plane(self.roll.y, self.roll.z),
        }
    }

    pub fn normal_impulse(&self) -> f32 {
        self.load.x
    }

    // A tangential impulse through the pressure centre carries a moment
    // about the patch origin. Only the remaining twist consumes traction.
    fn offset(&self, load: Vec3) -> Vec3 {
        if self.independent_twist || self.radius == 0. || load.x <= 0. {
            return Vec3::ZERO;
        }
        -Vec3::new(load.y, load.z, 0.) / (self.radius * load.x)
    }
    fn intrinsic(&self, load: Vec3, drag: Vec3) -> Vec3 {
        drag.with_z(drag.z - self.offset(load).dot(drag))
    }

    pub fn warm(&mut self, a: &mut Velocity, b: &mut Velocity, old: Reaction) {
        let pressure = self.n.dot(old.impulse);
        if pressure <= 0. {
            return;
        }
        self.load = Vec3::new(pressure, self.u.dot(old.moment), self.v.dot(old.moment));
        let twist = if self.radius > 0. {
            self.n.dot(old.moment) / self.radius
        } else {
            0.
        };
        let roll = Vec3::new(0., self.u.dot(old.roll), self.v.dot(old.roll));
        let old = Vec3::new(self.u.dot(old.impulse), self.v.dot(old.impulse), twist);
        let local = self
            .intrinsic(self.load, old)
            .clamp_length_max(pressure * self.friction);
        self.drag = local.with_z(local.z + self.offset(self.load).dot(local));
        self.roll = roll.clamp_length_max(self.rolling * pressure);
        let r = self.reaction();
        self.apply(a, b, r.impulse, r.moment + r.roll)
    }

    fn normal_speed(&self, a: Velocity, b: Velocity) -> Vec3 {
        let relative = b.at(self.b.r) - a.at(self.a.r);
        let spin = b.angular - a.angular;
        Vec3::new(relative.dot(self.n), spin.dot(self.u), spin.dot(self.v))
    }

    fn apply_normal(&self, a: &mut Velocity, b: &mut Velocity, delta: Vec3) {
        self.apply(a, b, self.n * delta.x, self.in_plane(delta.y, delta.z))
    }

    /// Tangential impulse and yaw share one Coulomb budget. At high slip,
    /// oppose slip directly so anisotropic inertia cannot steer a sliding box.
    fn friction_impulse(&self, a: Velocity, b: Velocity, tangent: Mat3, inverse: Mat3) -> Vec3 {
        let limit = self.load.x * self.friction;
        if limit <= 0. {
            return Vec3::ZERO;
        }
        let rel = b.at(self.b.r) - a.at(self.a.r);
        let velocity = Vec3::new(
            rel.dot(self.u),
            rel.dot(self.v),
            self.radius * (b.angular - a.angular).dot(self.n),
        );
        let drive = self.target - velocity + tangent * self.drag;
        let stick = inverse * drive;
        // The central friction reference limits sliding and yaw separately.
        if self.independent_twist {
            let mut linear = stick.with_z(0.).clamp_length_max(limit);
            let coupling = tangent.x_axis.z * linear.x + tangent.y_axis.z * linear.y;
            if tangent.z_axis.z > 0. {
                linear.z = ((drive.z - coupling) / tangent.z_axis.z).clamp(-limit, limit);
            }
            return linear;
        }
        if inverse.x_axis.x > 0.
            && self.intrinsic(self.load, stick).length_squared() <= limit * limit
        {
            return stick;
        }
        // Shift both the velocity and the quadratic work to the centre of
        // pressure. Transform the selected impulse back to the patch origin.
        let r = self.offset(self.load);
        let t = tangent.z_axis;
        let local = if r.length_squared() > 1e-12 {
            let mass = tangent + outer(t, r) + outer(r, t + r * t.z);
            Self::slide(drive + r * drive.z, mass, limit)
        } else {
            Self::slide(drive, tangent, limit)
        };
        local.with_z(local.z + r.dot(local))
    }

    fn slide(drive: Vec3, tangent: Mat3, limit: f32) -> Vec3 {
        let magnitude = drive.length();
        if magnitude == 0. {
            return Vec3::ZERO;
        }
        let unit = drive / magnitude;
        let along = unit.dot(tangent * unit);
        if magnitude >= 2. * limit * along {
            return unit * limit;
        }

        // Minimize work on the Coulomb ball. A very small patch can
        // require a large unconstrained twist impulse. Scaling the entire
        // vector to that twist would erase almost all sliding friction.
        let mut shift = (magnitude / limit - along).max(0.);
        let mut axis = unit;
        let mut best = limit.min(magnitude / along);
        let mut gain = best * (2. * magnitude - best * along);
        for _ in 0..5 {
            let response = safe_inverse(tangent + Mat3::IDENTITY * shift);
            let candidate = response * drive;
            let norm = candidate.length();
            if norm <= 0. || !norm.is_finite() {
                break;
            }
            let dir = candidate / norm;
            let slip = drive.dot(dir);
            let cost = dir.dot(tangent * dir);
            if cost <= 0. {
                break;
            }
            let step = (slip / cost).clamp(0., limit);
            let g = step * (2. * slip - step * cost);
            if g > gain {
                gain = g;
                axis = dir;
                best = step;
            }
            let ratio = norm / limit;
            if ratio <= 1.0005 {
                break;
            }
            // Newton step on the reciprocal length. The derivative
            // stays positive for a positive definite response.
            let slope = dir.dot(response * dir);
            if slope <= 0. {
                break;
            }
            shift += (ratio - 1.) / slope;
        }
        axis * best
    }

    /// One projected sweep. Return a squared impulse change for convergence.
    pub fn solve(&mut self, a: &mut Velocity, b: &mut Velocity) -> f32 {
        let before = [self.load, self.drag, self.roll];
        let speed = self.normal_speed(*a, *b);
        let next = self.normal.solve(speed, self.load, false);
        let delta = next - self.load;
        self.load = next;
        self.apply_normal(a, b, delta);

        let mut change = delta;
        let drag = if self.normal.face && self.friction > 0. && self.supported_inv.x_axis.x > 0. {
            let candidate = self.friction_impulse(*a, *b, self.supported, self.supported_inv);
            let shift = self.shift * (candidate - self.drag);
            let load = next + shift;
            let required = if self.independent_twist {
                candidate
                    .with_z(0.)
                    .length_squared()
                    .max(candidate.z * candidate.z)
            } else {
                self.intrinsic(load, candidate).length_squared()
            };
            if required <= (self.friction * load.x).powi(2) * 1.000001 && self.normal.contains(load)
            {
                self.load = load;
                change += shift;
                self.apply_normal(a, b, shift);
                candidate
            } else {
                self.friction_impulse(*a, *b, self.tangent, self.tangent_inv)
            }
        } else {
            self.friction_impulse(*a, *b, self.tangent, self.tangent_inv)
        };
        let slip = drag - self.drag;
        self.drag = drag;
        self.apply(
            a,
            b,
            self.in_plane(slip.x, slip.y),
            self.n * (slip.z * self.radius),
        );
        if self.rolling > 0. {
            // Opposes relative rotation about the contact, up to a moment set
            // by the load. A drum comes to rest and holds on a slight slope.
            let spin = self.normal_speed(*a, *b);
            let next = (self.roll + self.normal.arrest(spin))
                .clamp_length_max(self.rolling * self.load.x.max(0.));
            let delta = next - self.roll;
            self.roll = next;
            self.apply(a, b, Vec3::ZERO, self.in_plane(delta.y, delta.z));
        }
        self.step = [
            self.load - before[0],
            self.drag - before[1],
            self.roll - before[2],
        ];
        change.length_squared() + slip.length_squared() + self.step[2].length_squared()
    }

    /// Extend the search direction with the latest change. `a` and `b`
    /// collect the velocity change of one full step along it.
    pub(crate) fn direct(&mut self, a: &mut Velocity, b: &mut Velocity, share: f32) {
        for (d, step) in self.dir.iter_mut().zip(self.step) {
            *d = *d * share + step;
        }
        self.push(a, b, 1.);
    }

    /// Residual and curvature along the direction, given the velocities now
    /// and the change that `direct` collected.
    pub(crate) fn search(&self, now: [Velocity; 2], change: [Velocity; 2]) -> [f32; 2] {
        let [load, drag, _] = self.dir;
        let goal = self.closure * load.x + self.target.dot(drag);
        [goal - self.work(self.dir, now), self.work(self.dir, change)]
    }

    /// Work of the latest change against the previous direction's velocities.
    pub(crate) fn overlap(&self, change: [Velocity; 2]) -> f32 {
        self.work(self.step, change)
    }

    fn work(&self, [load, drag, roll]: [Vec3; 3], [a, b]: [Velocity; 2]) -> f32 {
        self.normal_speed(a, b).dot(load + roll) + self.slip(a, b).dot(drag)
    }

    /// The next sweep projects the result back onto the contact limits.
    pub(crate) fn advance(&mut self, a: &mut Velocity, b: &mut Velocity, scale: f32) {
        self.load += self.dir[0] * scale;
        self.drag += self.dir[1] * scale;
        self.roll += self.dir[2] * scale;
        self.push(a, b, scale);
    }

    fn push(&self, a: &mut Velocity, b: &mut Velocity, scale: f32) {
        let [load, drag, roll] = self.dir.map(|d| d * scale);
        let impulse = self.n * load.x + self.in_plane(drag.x, drag.y);
        let moment =
            self.in_plane(load.y + roll.y, load.z + roll.z) + self.n * (drag.z * self.radius);
        self.apply(a, b, impulse, moment);
    }

    /// Remove the speed that gravity adds after the instant of impact.
    /// `gained` is the change of B's velocity relative to A over the step.
    /// Without this the height of a bounce depends on the tick rate.
    pub fn falling(mut self, gained: Vec3, restitution: f32) -> Self {
        let gain = -gained.dot(self.n);
        for p in &mut self.normal.points[..self.normal.count] {
            if p.rebound > 0. {
                let start = p.rebound / restitution - gain;
                let square = start * start.abs() - 2. * gain * p.target;
                p.rebound = restitution * square.max(0.).sqrt();
            }
        }
        self
    }

    /// Switch a loaded impact from closing its gap to its rebound speed.
    pub(crate) fn rebound(&mut self) -> bool {
        let mut any = false;
        if self.load.x > 0. {
            for p in &mut self.normal.points[..self.normal.count] {
                if p.rebound > 0. {
                    p.target = p.rebound;
                    any = true;
                }
            }
        }
        any
    }

    pub(crate) fn loaded(&self) -> bool {
        self.load.x > 0.
    }

    /// Friction at its limit lets the surfaces slip.
    pub(crate) fn slipping(&self) -> bool {
        let limit = self.friction * self.load.x;
        self.loaded()
            && self.intrinsic(self.load, self.drag).length_squared() >= limit * limit * 0.999
    }

    /// The surfaces were closing on each other when the step began.
    pub(crate) fn struck(&self, a: Velocity, b: Velocity) -> bool {
        let speed = self.normal_speed(a, b);
        let points = &self.normal.points[..self.normal.count];
        self.loaded() && points.iter().any(|p| speed.dot(p.axis) < -STRUCK)
    }

    /// One sweep of the average velocities that move the bodies this step.
    /// A gripped contact holds the speed of its surface. The solved speeds can
    /// keep a small error there, which would add up to a creep at rest. A
    /// slipping contact only stays closed.
    pub(crate) fn drift(&mut self, a: &mut Velocity, b: &mut Velocity) -> f32 {
        let speed = self.normal_speed(*a, *b);
        let next = self.normal.solve(speed, self.press, false);
        let delta = next - self.press;
        self.press = next;
        self.apply_normal(a, b, delta);
        let mut change = delta.length_squared();
        if self.loaded() {
            let slip = self.target - self.slip(*a, *b);
            let hold = if !self.slipping() {
                self.tangent_inv * slip
            } else if self.independent_twist
                && self.radius > 0.
                && self.drag.z.abs() < self.friction * self.load.x * 0.999
            {
                // The central friction reference can hold yaw while sliding.
                Vec3::Z * (slip.z / self.tangent.z_axis.z)
            } else {
                Vec3::ZERO
            };
            self.apply(
                a,
                b,
                self.in_plane(hold.x, hold.y),
                self.n * (hold.z * self.radius),
            );
            change += hold.length_squared();
        }
        change
    }

    pub(crate) fn settle(&mut self) {
        self.press = self.load;
    }

    fn slip(&self, a: Velocity, b: Velocity) -> Vec3 {
        let rel = b.at(self.b.r) - a.at(self.a.r);
        let twist = self.radius * (b.angular - a.angular).dot(self.n);
        Vec3::new(rel.dot(self.u), rel.dot(self.v), twist)
    }

    /// Only for the pose integration. Never add recovery to physical velocity.
    pub fn recover(&mut self, a: &mut Velocity, b: &mut Velocity) -> f32 {
        if !self.normal.recover {
            return 0.;
        }
        let speed = self.normal_speed(*a, *b);
        let next = self.normal.solve(speed, self.correction, true);
        let delta = next - self.correction;
        self.correction = next;
        self.apply_normal(a, b, delta);
        delta.length_squared()
    }
}
