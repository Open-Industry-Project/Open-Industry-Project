//! A bag that has settled rests. It keeps its place and costs no solver time
//! until something near it changes. Short steps that start afresh leave the
//! film trembling, and a trembling bag creeps where friction should hold it.
use super::{contact::Contacts, *};

/// A bag settles once it keeps its place for this many seconds.
const WINDOW: f32 = 0.5;
/// The bag as a whole and any one of its points may move this far meanwhile.
const DRIFT: f32 = 0.001;
const TREMBLE: f32 = 0.006;
/// A neighbour closer than this counts as touching.
const NEAR: f32 = 0.005;
/// A resting bag wakes once a bag beside it has moved this far.
const NUDGE: f32 = 0.004;

#[derive(Clone)]
struct Neighbour {
    surface: SurfaceKey,
    pose: Pose,
    friction: f32,
    parcel: bool,
}

#[derive(Clone, Default)]
pub(super) struct Rest {
    time: f32,
    centre: Vector,
    points: Vec<Vector>,
    /// Impulses on each neighbour in the second half of the window. The first
    /// half can include the end of a landing.
    loads: Vec<(BodyKey, Vector)>,
    pressed: f32,
    asleep: Option<Vec<Neighbour>>,
}

impl Rest {
    pub fn asleep(&self) -> bool {
        self.asleep.is_some()
    }

    pub fn wake(&mut self) {
        self.asleep = None;
        self.open();
    }

    fn open(&mut self) {
        self.time = 0.;
        self.points.clear();
        self.loads.clear();
        self.pressed = 0.;
    }

    /// Add the forces of the last step to the ones this window has seen.
    pub fn press(&mut self, forces: impl Iterator<Item = (BodyKey, Vector)>, dt: f32) {
        for (other, impulse) in forces {
            if let Some(load) = self.loads.iter_mut().find(|l| l.0 == other) {
                load.1 += impulse;
            } else {
                self.loads.push((other, impulse));
            }
        }
        self.pressed += dt;
    }

    /// Whether the bag has kept its place for a whole window.
    fn settled(&mut self, points: &[Vector], centre: Vector, dt: f32) -> bool {
        let shift = centre - self.centre;
        let still = self.points.len() == points.len()
            && shift.length_squared() < DRIFT * DRIFT
            && points
                .iter()
                .zip(&self.points)
                .all(|(&p, &q)| (p + shift).distance_squared(q) < TREMBLE * TREMBLE);
        if !still {
            self.open();
            self.points.extend_from_slice(points);
            self.centre = centre;
        }
        self.time += dt;
        if self.time < WINDOW / 2. {
            self.loads.clear();
            self.pressed = 0.;
        }
        self.time >= WINDOW
    }
}

impl Factory {
    /// The still surfaces near a bag. There is no answer while anything that
    /// can move by itself is near.
    fn still_near(&self, s: &Shell, dt: f32) -> Option<Vec<Neighbour>> {
        let b = &self.world.bodies[s.body];
        let own = &self.world.colliders[b.colliders()[0]];
        let bounds = own.compute_aabb();
        let sweep = bounds.loosened(10. * dt + 0.01);
        let mut near = Vec::new();
        for (key, other) in self.surfaces_in(Some(s.body), &sweep) {
            if !own.interacts(other) {
                continue;
            }
            let body = &self.world.bodies[other.parent];
            let reach = NEAR + body.linear.length() * dt;
            if !other
                .compute_aabb()
                .intersects(&bounds.loosened(if body.parcel.is_some() { NEAR } else { reach }))
            {
                continue;
            }
            if body.is_dynamic()
                || body.is_kinematic() && body.position() != body.next_position()
                || self.drives.powered(other)
            {
                return None;
            }
            near.push(Neighbour {
                surface: key,
                pose: *other.position(),
                friction: other.friction,
                parcel: body.parcel.is_some(),
            });
        }
        (!self.tool_near(&bounds)).then_some(near)
    }

    /// Whether a moving tool passes through these bounds in this tick.
    fn tool_near(&self, bounds: &Aabb) -> bool {
        self.parcels.moves.iter().any(|(h, from, to)| {
            self.world.bodies[*h].colliders().iter().any(|c| {
                let c = &self.world.colliders[*c];
                c.shape()
                    .compute_swept_aabb(&(*from * c.local), &(*to * c.local))
                    .intersects(&bounds.loosened(NEAR))
            })
        })
    }

    fn disturbed(&self, shells: &[Shell], s: &Shell, dt: f32) -> bool {
        let Some(known) = &s.rest.asleep else {
            return false;
        };
        let kept = known.iter().all(|n| {
            self.world.colliders.get(n.surface).is_some_and(|c| {
                let same = if n.parcel {
                    c.pose.translation.distance_squared(n.pose.translation) < NUDGE * NUDGE
                } else {
                    c.pose == n.pose
                };
                c.enabled && c.friction == n.friction && same
            })
        });
        if !kept {
            return true;
        }
        let Some(near) = self.still_near(s, dt) else {
            return true;
        };
        if near
            .iter()
            .any(|n| !known.iter().any(|k| k.surface == n.surface))
        {
            return true;
        }
        // A bag on its way here arrives within this tick.
        let bounds = self.world.colliders[self.world.bodies[s.body].colliders()[0]].compute_aabb();
        shells.iter().any(|t| {
            if t.body == s.body || t.rest.asleep() || !self.world.bodies[t.body].enabled {
                return false;
            }
            let key = self.world.bodies[t.body].colliders()[0];
            let mut sweep = self.world.colliders[key].compute_aabb();
            let shift = t.velocity * dt;
            sweep.mins += shift.min(Vector::ZERO);
            sweep.maxs += shift.max(Vector::ZERO);
            sweep.intersects(&bounds) && !known.iter().any(|k| k.surface == key)
        })
    }

    pub(super) fn wake_bags(&mut self, shells: &mut [Shell], contacts: &mut [Contacts], dt: f32) {
        for i in 0..shells.len() {
            if !shells[i].rest.asleep() || !shells[i].turn {
                continue;
            }
            if !self.world.bodies[shells[i].body].enabled || self.disturbed(shells, &shells[i], dt)
            {
                shells[i].rest.wake();
                continue;
            }
            // Bags that still move find this one through its surface.
            let near = shells[i].rest.asleep.iter().flatten();
            contacts[i].rest(near.filter(|n| n.parcel).map(|n| n.surface));
        }
        // A resting bag still weighs on what carries it.
        for s in shells.iter().filter(|s| s.turn && s.rest.asleep()) {
            for &(other, impulse) in &s.rest.loads {
                let Some(body) = self.world.bodies.get(other) else {
                    continue;
                };
                let once = body
                    .parcel
                    .is_none_or(|k| shells[k].rest.asleep() && s.body < other);
                if once {
                    self.parcels
                        .record(s.body, other, impulse * (dt / s.rest.pressed));
                }
            }
        }
    }

    pub(super) fn settle_bags(&mut self, shells: &mut [Shell], dt: f32) {
        for s in shells {
            if s.film.is_none() || !s.turn || s.rest.asleep() {
                continue;
            }
            if s.hold.is_some() || !self.world.bodies[s.body].enabled {
                s.rest.wake();
                continue;
            }
            if !s.rest.settled(&s.points, s.pose.translation, dt) || s.rest.pressed == 0. {
                continue;
            }
            let Some(near) = self.still_near(s, dt).filter(|n| !n.is_empty()) else {
                s.rest.time = 0.;
                continue;
            };
            s.rest.asleep = Some(near);
            s.prev.copy_from_slice(&s.points);
            s.velocities.fill(Vector::ZERO);
            s.velocity = Vector::ZERO;
            s.spin = Vector::ZERO;
        }
    }
}
