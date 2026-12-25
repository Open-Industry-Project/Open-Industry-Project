//! Splits a tick near soft bags between two groups. Loads in steady transport
//! and machinery out of reach of any loose load take one whole step. The bags,
//! the loose loads and whatever they can reach take the short steps.
use super::*;
use parry3d::bounding_volume::BoundingVolume;

/// Clearance between two loads that cannot meet within the tick, in metres.
const GAP: f32 = 0.03;

#[derive(Clone, Default)]
pub(super) struct Divide {
    /// Bounds of the bags that need the short steps. `divide` adds the loads.
    pub near: Vec<Aabb>,
    /// One group waits while the other moves.
    pub active: bool,
    /// The distant group is taking its whole step. The bags wait.
    pub distant: bool,
    held: Vec<BodyKey>,
}

struct Load {
    body: BodyKey,
    span: Aabb,
    near: bool,
}

impl Factory {
    /// Step the distant group once by `dt` and hold it for the short steps.
    pub(super) fn step_distant(&mut self, dt: f32) {
        let mut near = std::mem::take(&mut self.divide.near);
        let loads = self.loads_near(&mut near, dt);
        let moves = std::mem::take(&mut self.parcels.moves);
        let (tools, distant): (Vec<_>, Vec<_>) = moves.into_iter().partition(|(h, from, to)| {
            self.world.bodies[*h].colliders().iter().any(|&c| {
                let c = &self.world.colliders[c];
                let span = c
                    .shape()
                    .compute_swept_aabb(&(*from * c.local), &(*to * c.local))
                    .loosened(0.01);
                near.iter().any(|n| n.intersects(&span))
            })
        });
        near.clear();
        self.divide.near = near;
        if distant.is_empty() && loads.iter().all(|l| l.near) {
            self.parcels.moves = tools;
            return;
        }

        self.hold(loads.iter().filter(|l| l.near).map(|l| l.body));
        self.divide.active = true;
        self.divide.distant = true;
        // Both groups read which drives changed. A step clears the list.
        let writes = self.drives.writes.clone();
        self.step_contacts(dt, true);
        self.drives.writes = writes;
        self.divide.distant = false;
        self.release();

        self.hold(
            (loads.iter().filter(|l| !l.near).map(|l| l.body)).chain(distant.iter().map(|m| m.0)),
        );
        // A tool can serve both groups. Return it to its start so that the
        // near group meets it at each short step.
        for &(h, from, _) in &tools {
            let w = &mut self.world;
            w.bodies[h].place(from, &mut w.motion);
            for &c in w.bodies[h].colliders() {
                let s = &mut w.colliders[c];
                s.pose = from * s.local;
                self.tree
                    .insert_with_change_detection(s.compute_aabb(), c.0, 0.005);
            }
        }
        self.parcels.moves = tools;
    }

    pub(super) fn end_divide(&mut self) {
        self.release();
        self.divide.active = false;
    }

    /// Mark the loads that need the short steps, and add their bounds to `near`.
    fn loads_near(&self, near: &mut Vec<Aabb>, dt: f32) -> Vec<Load> {
        let mut loads = Vec::new();
        for (body, b) in self.world.bodies.moving() {
            let ride = self.transport.get(body.0);
            if !b.enabled || b.parcel.is_some() || !(b.is_dynamic() || ride.is_some()) {
                continue;
            }
            let mut span = Aabb::new_invalid();
            for &c in b.colliders() {
                span.merge(&self.world.colliders[c].compute_aabb());
            }
            let travel = ride.map_or(b.linear, |r| r.velocity) * dt;
            let turn = b.angular.length() * dt * span.half_extents().length();
            span.mins += travel.min(Vector::ZERO);
            span.maxs += travel.max(Vector::ZERO);
            let span = span.loosened(GAP + turn);
            // A carton sliding down a curved chute loses half its speed when
            // it takes the whole tick in one step.
            let loose = b.is_dynamic() && !b.sleeping;
            if loose {
                near.push(span);
            }
            loads.push(Load {
                body,
                span,
                near: loose,
            });
        }
        let mut next = 0;
        loop {
            while next < near.len() {
                let reach = near[next];
                next += 1;
                for l in &mut loads {
                    if !l.near && l.span.intersects(&reach) {
                        l.near = true;
                        near.push(l.span);
                    }
                }
            }
            // A joint carries force across any gap.
            for ends in self.joints.links.values().map(|j| j.ends()) {
                let at = ends.map(|e| loads.iter().position(|l| l.body == e));
                if let [Some(a), Some(b)] = at
                    && loads[a].near != loads[b].near
                {
                    let other = if loads[a].near { b } else { a };
                    let l = &mut loads[other];
                    l.near = true;
                    near.push(l.span);
                }
            }
            if next == near.len() {
                return loads;
            }
        }
    }

    fn hold(&mut self, bodies: impl Iterator<Item = BodyKey>) {
        for h in bodies {
            self.world.bodies[h].held = true;
            self.divide.held.push(h);
        }
    }

    fn release(&mut self) {
        for h in self.divide.held.drain(..) {
            self.world.bodies[h].held = false;
        }
    }

    pub(super) fn is_held(&self, id: u32) -> bool {
        self.world.bodies.get(BodyKey(id)).is_some_and(|b| b.held)
    }
}
