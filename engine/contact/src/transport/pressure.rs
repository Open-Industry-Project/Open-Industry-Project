//! Distributed traction for a carton straddling different surface commands.
//! Every patch contributes to one force and one moment on the same body.
use super::*;

#[derive(Clone, Copy, Default)]
struct Patch {
    arm: Vector,
    gradient: Vector,
    drive: Vector,
    friction: f32,
}

pub(super) struct Footprint {
    pub center: Vector,
    pub half: Vector,
    pub rotation: Rotation,
    pub velocity: Vector,
    pub yaw_rate: f32,
    pub impact: f32,
    pub gap: f32,
}

impl Factory {
    pub(super) fn mixed_traction(
        &self,
        h: BodyKey,
        surface: Deck,
        load: Footprint,
        dt: f32,
        clearance: f32,
    ) -> Option<Ride> {
        let Footprint {
            center: p,
            half,
            rotation,
            velocity: v0,
            yaw_rate: w0,
            gap,
            impact,
        } = load;
        let c = &self.world.colliders[self.world.bodies[h].colliders()[0]];
        let up = surface.up;
        let g = self.world.gravity;
        let normal = -g.dot(up);
        let g_t = g + up * normal;
        let base = p - up * (half.y + gap);
        let span = c.compute_aabb().loosened(
            clearance
                + gap.abs()
                + (w0.abs() * half.length() + v0.length()) * dt
                + dt * dt * g.length(),
        );
        let mut decks = [None; 32];
        let mut count = 0;

        for (key, d) in self.surfaces_in(Some(h), &span) {
            if !c.interacts(d) {
                continue;
            }
            let Some(s) = self.surface(d) else {
                let ob = d.compute_aabb();
                let b = &self.world.bodies[d.parent];
                if !b.is_moving()
                    && b.position() == b.next_position()
                    && (ob.center().dot(up) + ob.half_extents().dot(up.abs())
                        < surface.level - 0.0005
                        || !span.intersects(&ob))
                {
                    continue;
                }
                return None;
            };
            if up.dot(s.up) < 0.999999 || (s.level - surface.level).abs() > 0.0001 {
                return None;
            }
            *decks.get_mut(count)? = Some((key, d, s));
            count += 1;
        }
        let under = |pt| {
            decks[..count]
                .iter()
                .flatten()
                .find(|(_, d, _)| covers(d, pt, up))
        };
        let tangent = rotation * Vector::X;
        let lateral = rotation * Vector::Z;
        let inertia = (half.x * half.x + half.z * half.z) / 3.;
        // Sample the footprint once per tick. The solver substeps only the
        // force balance, never the spatial query or the rest of the world.
        const N: usize = 12;
        let mut patches = [Patch::default(); N * N];
        let mut used = 0;
        let mut moving = false;
        for i in 0..N {
            for j in 0..N {
                let x = (2. * i as f32 + 1.) / N as f32 - 1.;
                let z = (2. * j as f32 + 1.) / N as f32 - 1.;
                let arm = tangent * (half.x * x) + lateral * (half.z * z);
                let point = base + arm;
                let Some((_, _, s)) = under(point) else {
                    continue;
                };
                let drive = s.at(point);
                moving |= drive.length_squared() > 0.;
                patches[used] = Patch {
                    arm,
                    gradient: (tangent * (x / half.x) + lateral * (z / half.z)) * 3.,
                    drive,
                    friction: (s.grip * c.friction).sqrt(),
                };
                used += 1;
            }
        }
        if !moving || used < N * N / 2 {
            return None;
        }
        let mut v = v0;
        let mut w = w0;
        let mut pressure = Vector::ZERO;
        let mut distance = Vector::ZERO;
        let mut angle = 0.;
        let n = (dt * 600.).ceil().clamp(1., 32.) as usize;
        let tick = dt / n as f32;
        let bearing = normal + impact / dt;
        for _ in 0..n {
            let mut total = 0.;
            let mut force = Vector::ZERO;
            let mut torque = 0.;
            let mut grip = 0.;
            let mut stick = Vector::ZERO;
            let mut match_v = Vector::ZERO;
            for patch in &patches[..used] {
                let weight = (1. + pressure.dot(patch.gradient)).max(0.);
                let limit = weight * patch.friction;
                let slip = patch.drive - v - up.cross(patch.arm) * w;
                total += weight;
                if slip.length_squared() < (tick * patch.friction * bearing * 0.8).powi(2) {
                    grip += limit;
                    stick += patch.arm * limit;
                    match_v += patch.drive * limit;
                } else {
                    let drag = slip * (limit / slip.length().max(tick * patch.friction * bearing));
                    force += drag;
                    torque += patch.arm.cross(drag).dot(up);
                }
            }
            if total <= 0. {
                return None;
            }
            if grip > 0. {
                let balance = force + (g_t + (v - match_v / grip) / tick) * (total / bearing);
                let residual = torque - (stick / grip).cross(balance).dot(up)
                    + w * inertia * total / (bearing * tick);
                let required = (balance.length_squared() + residual * residual / inertia).sqrt();
                let share = if required > grip { grip / required } else { 1. };
                force -= balance * share;
                torque -= (torque + w * inertia * total / (bearing * tick)) * share;
            }
            force *= bearing / total;
            pressure = pressure.lerp(force * (-half.y / bearing), 0.5);
            let accel = g_t + force;
            let angular = torque * bearing / (total * inertia);
            distance += (v + accel * (tick * 0.5)) * tick;
            angle += (w + angular * (tick * 0.5)) * tick;
            v += accel * tick;
            w += angular * tick;
        }
        let q = p - up * gap + distance;
        let point = q - up * half.y;
        let local = rotation.inverse() * pressure;
        if local.x.abs() >= half.x || local.z.abs() >= half.z {
            return None;
        }
        under(base + pressure)?;
        under(point + pressure)?;
        let next = Pose::from_parts(q, Rotation::from_scaled_axis(up * angle) * rotation);
        if !span.contains(&c.shape().compute_aabb(&next)) {
            return None;
        }
        Some(Ride {
            free: 0.,
            adjacent: None,
            support: under(point)?.0,
            next,
            velocity: v,
            spin: up * w,
        })
    }
}
