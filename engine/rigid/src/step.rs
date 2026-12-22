use crate::joint::{Connection, Joint};
use crate::{Mass, Patch, Quat, Reaction, Vec3, Velocity};

pub fn rotation_delta(angular: Vec3, dt: f32) -> Quat {
    let v = angular * dt;
    if v.length_squared() < 1e-4 {
        Quat::from_xyzw(0.5 * v.x, 0.5 * v.y, 0.5 * v.z, 1.).normalize()
    } else {
        Quat::from_scaled_axis(v)
    }
}

#[derive(Clone, Copy)]
pub struct Body {
    pub mass: Mass,
    pub velocity: Velocity,
    /// Velocity before gravity and contacts act on it.
    pub start: Velocity,
    pub correction: Velocity,
}

struct Constraint {
    rows: [usize; 2],
    patch: Patch,
    warm: Reaction,
}

/// Temporary work for one step. Only reactions survive in the host's pair cache.

// One range per connected dynamic group. Decks and kinematic tools impose
// velocities but never transmit an impulse between unrelated lines.
#[derive(Clone, Copy, Default)]
struct Group {
    start: usize,
    joints: usize,
    end: usize,
}

impl Group {
    fn contacts(self, order: &[usize]) -> &[usize] {
        &order[self.start..self.joints]
    }
    fn joints(self, order: &[usize]) -> &[usize] {
        &order[self.joints..self.end]
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Work {
    pub groups: usize,
    pub contacts: usize,
    pub passes: usize,
    pub solved: usize,
    pub limited: usize,
    pub improved: usize,
    pub extra: usize,
}

impl std::ops::AddAssign for Work {
    fn add_assign(&mut self, w: Self) {
        self.groups += w.groups;
        self.contacts += w.contacts;
        self.passes += w.passes;
        self.solved += w.solved;
        self.limited += w.limited;
        self.improved += w.improved;
        self.extra += w.extra;
    }
}

/// Squared speed in m2/s2. A group past its first sweeps can stop here.
const SETTLED: f32 = 2.5e-7;

#[derive(Default)]
pub struct Step {
    pub bodies: Vec<Body>,
    constraints: Vec<Constraint>,
    joints: Vec<Joint>,
    roots: Vec<usize>,
    groups: Vec<Group>,
    order: Vec<usize>,
    change: Vec<Velocity>,
    free: Vec<Velocity>,
    footprints: Vec<Footprint>,
}

impl Step {
    pub fn begin(&mut self) {
        self.bodies.clear();
        self.constraints.clear();
        self.joints.clear();
    }
    pub fn connect(&mut self, rows: [usize; 2], connection: Connection, dt: f32) {
        let masses = rows.map(|i| self.bodies[i].mass);
        self.joints.push(Joint::new(rows, masses, connection, dt));
    }

    pub fn push(&mut self, rows: [usize; 2], patch: Patch, warm: Reaction) -> usize {
        let id = self.constraints.len();
        self.constraints.push(Constraint { rows, patch, warm });
        id
    }
    pub fn reaction(&self, index: usize) -> Reaction {
        self.constraints[index].patch.reaction()
    }

    /// Fixed supports do not connect their riders. A sleeping decision applies
    /// to the whole dynamic group or the last moving neighbour wakes it again.
    pub fn island(&self, row: usize) -> usize {
        self.roots[row]
    }

    pub fn unconstrained(&self, row: usize) -> bool {
        let g = self.groups[self.island(row)];
        g.start == g.end
    }

    fn partition(&mut self) {
        fn root(roots: &[usize], mut i: usize) -> usize {
            while roots[i] != i {
                i = roots[i];
            }
            i
        }
        self.roots.clear();
        self.roots.extend(0..self.bodies.len());
        for [i, j] in self
            .constraints
            .iter()
            .map(|c| c.rows)
            .chain(self.joints.iter().map(|j| j.rows))
        {
            if self.bodies[i].mass.inverse > 0. && self.bodies[j].mass.inverse > 0. {
                let a = root(&self.roots, i);
                let b = root(&self.roots, j);
                self.roots[a.max(b)] = a.min(b);
            }
        }
        for i in 0..self.roots.len() {
            self.roots[i] = self.roots[self.roots[i]];
        }
        self.groups.clear();
        self.groups.resize(self.roots.len(), Group::default());
        self.order
            .resize(self.constraints.len() + self.joints.len(), 0);
        let group = |[a, b]: [usize; 2]| {
            self.roots[if self.bodies[a].mass.inverse > 0. {
                a
            } else {
                b
            }]
        };
        for c in &self.constraints {
            self.groups[group(c.rows)].joints += 1;
        }
        for j in &self.joints {
            self.groups[group(j.rows)].end += 1;
        }
        let mut offset = 0;
        for g in &mut self.groups {
            let size = g.joints + g.end;
            g.start = offset;
            g.end = offset + g.joints;
            g.joints = offset;
            offset += size;
        }
        for (i, c) in self.constraints.iter().enumerate() {
            let g = &mut self.groups[group(c.rows)];
            self.order[g.joints] = i;
            g.joints += 1;
        }
        for (i, j) in self.joints.iter().enumerate() {
            let g = &mut self.groups[group(j.rows)];
            self.order[g.end] = i;
            g.end += 1;
        }
    }

    pub fn solve(&mut self, limit: usize) -> Work {
        self.partition();
        self.free.resize(self.bodies.len(), Velocity::default());
        self.change.resize(self.bodies.len(), Velocity::default());
        self.footprints.clear();
        self.footprints
            .resize(self.bodies.len(), Footprint::default());
        let mut work = Work::default();
        let bodies = &mut self.bodies;
        for &g in &self.groups {
            if g.start == g.end {
                continue;
            }
            let contacts = g.contacts(&self.order);
            let joints = g.joints(&self.order);
            work.groups += 1;
            work.contacts += contacts.len();

            if joints.is_empty() {
                share_warm_start(
                    contacts,
                    &mut self.constraints,
                    bodies,
                    &mut self.footprints,
                );
            }
            for &id in contacts {
                let c = &mut self.constraints[id];
                if c.warm.impulse != Vec3::ZERO {
                    let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
                    c.patch.warm(&mut a.velocity, &mut b.velocity, c.warm);
                }
            }

            // Local sweeps move a load one body at a time. A conjugate
            // direction over the whole group carries it down a stack.
            // A load on supports that tilt differently can wedge between
            // them under friction, and a long step would find that wedge.
            // One moving body has no stack to carry.
            let moving = |i: usize| bodies[i].mass.inverse > 0.;
            let mut rows = contacts
                .iter()
                .flat_map(|&id| self.constraints[id].rows)
                .filter(|&i| moving(i));
            let conjugate = joints.is_empty()
                && rows.next().is_some_and(|first| rows.any(|i| i != first))
                && !contacts.iter().any(|&id| {
                    let rows = self.constraints[id].rows;
                    rows.iter().any(|&i| self.footprints[i].uneven)
                });
            // A 3 t load on a 20 kg pallet needs more than 48 sweeps.
            let most = if conjugate { limit * 16 } else { limit * 4 };
            let mut curvature = 0_f32;
            let mut previous = f32::INFINITY;
            for pass in 0..most {
                let mut error = 0_f32;
                for &id in contacts {
                    let c = &mut self.constraints[id];
                    let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
                    let scale = a.mass.inverse + b.mass.inverse;
                    let err = c.patch.solve(&mut a.velocity, &mut b.velocity);
                    error = error.max(err * scale * scale);
                }
                for &id in joints {
                    let joint = &mut self.joints[id];
                    let [a, b] = bodies.get_disjoint_mut(joint.rows).unwrap();
                    error = error.max(joint.solve(&mut a.velocity, &mut b.velocity));
                }
                work.passes += 1;
                work.solved += g.end - g.start;
                if pass >= limit {
                    work.extra += 1;
                }
                if error < 1e-10 {
                    break;
                }
                // The change in a sweep also shows excess pressure on
                // surfaces that are parting. Closing speed alone does not,
                // and the excess would throw a resting stack upwards.
                if pass + 1 >= limit && error < SETTLED || pass + 1 == most {
                    work.limited += 1;
                    break;
                }
                // A load jammed between a floor and a wall couples friction to
                // pressure, which the quadratic model leaves out. Follow a
                // direction only while the residual falls. Local sweeps
                // alone then remove what the last one added. A jammed row can
                // keep the residual falling in turns while its loads speed up,
                // so the second half of the budget has no directions.
                let falling = error < previous;
                previous = error;
                if !falling {
                    curvature = 0.;
                } else if conjugate && pass < most / 2 {
                    curvature = line_search(
                        contacts,
                        &mut self.constraints,
                        bodies,
                        &mut self.change,
                        curvature,
                    );
                    work.improved += usize::from(curvature > 0.);
                }
            }
            // An impact closes its gap in this step's pose and leaves at the
            // rebound speed. Moving at that speed now would skip the approach.
            let mut bounced = false;
            for &id in contacts {
                bounced |= self.constraints[id].patch.rebound();
            }
            if bounced {
                for &id in contacts {
                    for i in self.constraints[id].rows {
                        self.free[i] = bodies[i].velocity;
                    }
                }
                for &id in joints {
                    for i in self.joints[id].rows {
                        self.free[i] = bodies[i].velocity;
                    }
                }
                for _ in 0..limit {
                    let mut error = 0_f32;
                    for &id in contacts {
                        let c = &mut self.constraints[id];
                        let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
                        let scale = a.mass.inverse + b.mass.inverse;
                        let err = c.patch.solve(&mut a.velocity, &mut b.velocity);
                        error = error.max(err * scale * scale);
                    }
                    for &id in joints {
                        let joint = &mut self.joints[id];
                        let [a, b] = bodies.get_disjoint_mut(joint.rows).unwrap();
                        error = error.max(joint.solve(&mut a.velocity, &mut b.velocity));
                    }
                    work.passes += 1;
                    if error < 1e-10 {
                        break;
                    }
                }
            }
            for _ in 0..4 {
                let mut error = 0_f32;
                for &id in contacts {
                    let c = &mut self.constraints[id];
                    let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
                    let scale = a.mass.inverse + b.mass.inverse;
                    error = error
                        .max(c.patch.recover(&mut a.correction, &mut b.correction) * scale * scale);
                }
                if error < 1e-10 {
                    break;
                }
            }
            if !bounced && joints.is_empty() {
                drift(
                    contacts,
                    &mut self.constraints,
                    bodies,
                    &mut self.change,
                    limit,
                );
            }
            if bounced {
                let rows = contacts.iter().flat_map(|&id| self.constraints[id].rows);
                for i in rows.chain(joints.iter().flat_map(|&id| self.joints[id].rows)) {
                    let (body, before) = (&mut bodies[i], self.free[i]);
                    body.correction.linear += before.linear - body.velocity.linear;
                    body.correction.angular += before.angular - body.velocity.angular;
                    // A body can appear in several contacts.
                    self.free[i] = body.velocity;
                }
            }
        }
        work
    }
}

// Remaining change in m^2/s^2. It moves a load 3 um in a 60 Hz step.
const DRIFT_SETTLED: f32 = 3e-8;

// Move a slipping load by its average velocity over the step. Using the speed
// at the end stops a sliding carton half a step short. Loads gripped to it
// must share that motion, or they would creep across it while it brakes.
fn drift(
    contacts: &[usize],
    constraints: &mut [Constraint],
    bodies: &mut [Body],
    mean: &mut [Velocity],
    limit: usize,
) {
    // An impact changes speed at one instant, so the average does not apply.
    let mut slipping = false;
    for &id in contacts {
        let c = &constraints[id];
        slipping |= c.patch.slipping();
        let [a, b] = c.rows.map(|i| bodies[i].start);
        if c.patch.struck(a, b) {
            return;
        }
    }
    if !slipping {
        return;
    }
    for &id in contacts {
        for i in constraints[id].rows {
            mean[i] = bodies[i].velocity;
        }
    }
    // The host already averages the fall of a body that carries no load.
    for &id in contacts {
        let c = &mut constraints[id];
        c.patch.settle();
        if c.patch.loaded() {
            for i in c.rows {
                let b = &bodies[i];
                if b.mass.inverse > 0. {
                    mean[i].linear = (b.start.linear + b.velocity.linear) * 0.5;
                    mean[i].angular = (b.start.angular + b.velocity.angular) * 0.5;
                }
            }
        }
    }
    let mut settled = false;
    let mut previous = 0_f32;
    for pass in 0..limit {
        let mut error = 0_f32;
        for &id in contacts {
            let c = &mut constraints[id];
            let scale = c.rows.map(|i| bodies[i].mass.inverse).iter().sum::<f32>();
            let [a, b] = mean.get_disjoint_mut(c.rows).unwrap();
            error = error.max(c.patch.drift(a, b) * scale * scale);
        }
        settled = error < DRIFT_SETTLED;
        if settled {
            break;
        }
        // Stop early when this rate of progress cannot settle in time.
        let rate = error / previous;
        if pass > 1 && (pass + 1..limit).fold(error, |e, _| e * rate) > DRIFT_SETTLED {
            break;
        }
        previous = error;
    }
    // Keep the end speeds of a group too large to settle here.
    if !settled {
        return;
    }
    for &id in contacts {
        for i in constraints[id].rows {
            let b = &mut bodies[i];
            b.correction.linear += mean[i].linear - b.velocity.linear;
            b.correction.angular += mean[i].angular - b.velocity.angular;
            // A body can appear in several contacts.
            mean[i] = b.velocity;
        }
    }
}

// Make the last sweep's change conjugate to the previous direction, then
// take the length that minimizes the work of the whole group. Contact limits
// make the problem nonsmooth, so a direction that no longer helps is dropped.
// Returns the curvature of the new direction, or zero to start again.
fn line_search(
    contacts: &[usize],
    constraints: &mut [Constraint],
    bodies: &mut [Body],
    change: &mut [Velocity],
    previous: f32,
) -> f32 {
    let share = if previous > 0. {
        let overlap = contacts.iter().map(|&id| {
            let c = &constraints[id];
            c.patch.overlap(c.rows.map(|i| change[i]))
        });
        (-overlap.sum::<f32>() / previous).max(0.)
    } else {
        0.
    };
    for &id in contacts {
        for row in constraints[id].rows {
            change[row] = Velocity::default();
        }
    }
    for &id in contacts {
        let c = &mut constraints[id];
        let [a, b] = change.get_disjoint_mut(c.rows).unwrap();
        c.patch.direct(a, b, share);
    }
    let [mut descent, mut curvature] = [0.; 2];
    for &id in contacts {
        let c = &constraints[id];
        let [d, w] = c.patch.search(
            c.rows.map(|i| bodies[i].velocity),
            c.rows.map(|i| change[i]),
        );
        descent += d;
        curvature += w;
    }
    let scale = descent / curvature;
    if !(scale > 0. && scale.is_finite()) {
        return 0.;
    }
    for &id in contacts {
        let c = &mut constraints[id];
        let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
        c.patch
            .advance(&mut a.velocity, &mut b.velocity, scale.min(512.));
    }
    curvature
}

#[derive(Clone, Copy, Default)]
struct Footprint {
    axis: Vec3,
    area: f32,
    pressure: f32,
    count: usize,
    uneven: bool,
}

// A single carton may straddle several independently driven surfaces while
// another carton pushes it. Use each rider's overlap, independent of other
// loads in its contact island. Warm starting is only a pressure estimate.
// The solver still checks every support, including tipping at the edges.
fn share_warm_start(
    contacts: &[usize],
    constraints: &mut [Constraint],
    bodies: &[Body],
    footprints: &mut [Footprint],
) {
    if contacts.len() < 2 {
        return;
    }
    let rider = |c: &Constraint| {
        let [a, b] = c.rows.map(|i| bodies[i].mass.inverse);
        if (a > 0.) == (b > 0.) {
            return None;
        }
        let side = usize::from(b > 0.);
        let axis = c.patch.axis(side);
        (axis.y > 0.2).then_some((c.rows[side], axis))
    };
    let mut multiple = false;
    for &id in contacts {
        let c = &constraints[id];
        let Some((row, axis)) = rider(c) else {
            continue;
        };
        let f = &mut footprints[row];
        if f.count > 0 {
            f.uneven |= axis.distance_squared(f.axis) > 1e-8;
            multiple = true;
        }
        f.count += 1;
        f.axis = axis;
        f.area += c.patch.area();
        f.pressure += c.warm.impulse.dot(axis).abs();
    }
    if !multiple {
        return;
    }
    for &id in contacts {
        let c = &mut constraints[id];
        let Some((row, _)) = rider(c) else { continue };
        let f = &footprints[row];
        if f.count < 2 || f.uneven || f.area <= 0. || f.pressure <= 0. {
            continue;
        }
        let n = c.patch.axis(1);
        let pressure = f.pressure * c.patch.area() / f.area;
        c.warm.impulse += n * (pressure - c.warm.impulse.dot(n));
        c.warm.moment = Vec3::ZERO;
    }
}
