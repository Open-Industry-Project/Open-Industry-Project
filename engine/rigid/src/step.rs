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
    pub projected: usize,
    pub rejected: usize,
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
        self.projected += w.projected;
        self.rejected += w.rejected;
    }
}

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
            let mut support = if joints.is_empty() {
                Support::find(contacts, &self.constraints, bodies)
            } else {
                None
            };
            if let Some(base) = support {
                for &id in contacts {
                    for i in self.constraints[id].rows {
                        self.free[i] = bodies[i].velocity;
                    }
                }
                base.project(contacts, &mut self.constraints, bodies, base.axis);
                work.projected += 1;
            }
            loop {
                for &id in contacts {
                    let c = &mut self.constraints[id];
                    if c.warm.impulse != Vec3::ZERO {
                        let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
                        c.patch.warm(&mut a.velocity, &mut b.velocity, c.warm);
                    }
                }

                if let Some(base) = support {
                    base.balance(contacts, &mut self.constraints, bodies, self.free[base.row]);
                }
                let mut previous = f32::INFINITY;
                let mut budget = limit;
                for pass in 0..limit * 4 {
                    let mut error = 0_f32;
                    for &id in contacts {
                        if support.is_some_and(|base| id == base.constraint) {
                            continue;
                        }
                        let c = &mut self.constraints[id];
                        let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
                        let scale = a.mass.inverse + b.mass.inverse;
                        let err = c.patch.solve(&mut a.velocity, &mut b.velocity);
                        error = error.max(err * scale * scale);
                    }
                    if let Some(base) = support {
                        error = error.max(base.balance(
                            contacts,
                            &mut self.constraints,
                            bodies,
                            self.free[base.row],
                        ));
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
                    if support.is_none()
                        && pass % 3 == 1
                        && pass + 2 < limit
                        && contacts.len() >= 2
                        && joints.is_empty()
                        && transfer_load(contacts, &mut self.constraints, bodies, &mut self.change)
                    {
                        work.improved += 1;
                    }
                    if pass + 1 == budget {
                        let mut peak = 0_f32;
                        let mut sum = 0.;
                        for &id in contacts {
                            let c = &self.constraints[id];
                            let [a, b] = c.rows.map(|i| bodies[i].velocity);
                            let speed = c.patch.closing(a, b);
                            peak = peak.max(speed);
                            sum += speed * speed;
                        }
                        // A small mean can conceal one closing edge in a long
                        // queue. Use the peak for safety and the mean square
                        // trend to avoid repeating a stalled solve forever.
                        let mean = sum / (contacts.len().max(1) as f32);
                        if peak < 0.0005 || mean >= previous * 0.99 || budget >= limit * 4 {
                            work.limited += 1;
                            break;
                        }
                        previous = mean;
                        budget += limit;
                    }
                }
                let Some(base) = support else { break };
                if self.constraints[base.constraint].patch.loaded_face() {
                    break;
                }
                // The required pressure left the patch. Retry this group
                // with all degrees of freedom so it can tip or lift away.
                base.project(contacts, &mut self.constraints, bodies, Vec3::ZERO);
                for &id in contacts {
                    let c = &mut self.constraints[id];
                    c.patch.reset();
                    for row in c.rows {
                        bodies[row].velocity = self.free[row];
                    }
                }
                work.rejected += 1;
                support = None;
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
        }
        work
    }
}

// Successive local solves can make nearly equal corrections when a heavy
// stack bears on a light support. Test the last pressure change over the
// whole island. With other impulses fixed the work is quadratic in scale.
fn transfer_load(
    contacts: &[usize],
    constraints: &mut [Constraint],
    bodies: &mut [Body],
    change: &mut [Velocity],
) -> bool {
    for &id in contacts {
        for row in constraints[id].rows {
            change[row] = Velocity::default();
        }
    }
    let mut descent = 0.;
    for &id in contacts {
        let c = &constraints[id];
        let [a, b] = change.get_disjoint_mut(c.rows).unwrap();
        c.patch.propose(a, b);
        let [a, b] = c.rows.map(|i| bodies[i].velocity);
        descent += c.patch.gap_work() - c.patch.work(a, b);
    }
    if descent <= 0. {
        return false;
    }
    let mut curvature = 0.;
    for &id in contacts {
        let c = &constraints[id];
        let [a, b] = c.rows.map(|i| change[i]);
        curvature += c.patch.work(a, b);
    }
    if curvature <= 0. {
        return false;
    }
    let scale = (descent / curvature).min(512.);
    if !scale.is_finite() || scale < 0.25 {
        return false;
    }
    for &id in contacts {
        let c = &mut constraints[id];
        let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
        c.patch.advance(&mut a.velocity, &mut b.velocity, scale);
    }
    true
}

#[derive(Clone, Copy, Debug)]
struct Support {
    constraint: usize,
    row: usize,
    axis: Vec3,
}

impl Support {
    fn find(contacts: &[usize], constraints: &[Constraint], bodies: &[Body]) -> Option<Self> {
        if contacts.len() < 2 {
            return None;
        }
        let mut base = None;
        let mut ratio = 2.;
        for &id in contacts {
            let [a, b] = constraints[id].rows.map(|i| bodies[i].mass.inverse);
            if a > 0. && b > 0. {
                if a > ratio * b {
                    ratio = a / b;
                    base = Some(constraints[id].rows[0]);
                }
                if b > ratio * a {
                    ratio = b / a;
                    base = Some(constraints[id].rows[1]);
                }
            }
        }
        let row = base?;
        let mut found = None;
        for &constraint in contacts {
            let c = &constraints[constraint];
            let Some(side) = c.rows.iter().position(|&i| i == row) else {
                continue;
            };
            if bodies[c.rows[1 - side]].mass.inverse == 0. {
                let axis = c.patch.support_axis(side)?;
                if found.is_some() {
                    return None;
                }
                found = Some(Self {
                    constraint,
                    row,
                    axis,
                });
            }
        }
        found
    }
    fn project(
        self,
        contacts: &[usize],
        constraints: &mut [Constraint],
        bodies: &[Body],
        axis: Vec3,
    ) {
        for &id in contacts {
            if id == self.constraint {
                continue;
            }
            let c = &mut constraints[id];
            if let Some(side) = c.rows.iter().position(|&i| i == self.row) {
                c.patch.supported_mass(side, bodies[self.row].mass, axis);
            }
        }
    }

    // Rebuild the unconstrained velocity from all transmitted impulses.
    // Recompute the base reaction from the complete load on each pass.
    fn balance(
        self,
        contacts: &[usize],
        constraints: &mut [Constraint],
        bodies: &mut [Body],
        free: Velocity,
    ) -> f32 {
        let mut total = Reaction::default();
        for &id in contacts {
            let c = &constraints[id];
            if let Some(side) = c.rows.iter().position(|&i| i == self.row) {
                let r = c.patch.resultant(side);
                total.impulse += r.impulse;
                total.moment += r.moment;
            }
        }
        let body = &mut bodies[self.row];
        let before = body.velocity;
        body.velocity.linear = free.linear + body.mass.inverse * total.impulse;
        body.velocity.angular = free.angular + body.mass.inertia_inverse * total.moment;
        let c = &mut constraints[self.constraint];
        let [a, b] = bodies.get_disjoint_mut(c.rows).unwrap();
        c.patch.solve(&mut a.velocity, &mut b.velocity);
        let v = bodies[self.row].velocity;
        v.linear.distance_squared(before.linear) + v.angular.distance_squared(before.angular)
    }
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
