//! Physical constraints use local frames. The positive X direction of each
//! frame is the free axis for hinges and slides.
use super::*;
use std::collections::BTreeMap;

pub use oip_rigid::Mount as JointKind;
use oip_rigid::{Actuator, Connection};

#[derive(Clone, Copy)]
pub struct Joint {
    pub kind: JointKind,
    pub parent: u32,
    pub child: u32,
    pub frames: [Pose; 2],
    pub limits: Option<[f32; 2]>,
    pub collide: bool,
}

#[derive(Clone, Copy)]
pub struct Motor {
    pub target: f32,
    pub speed: f32,
    pub stiffness: f32,
    pub damping: f32,
    pub effort: f32,
}

#[derive(Clone, Copy)]
pub(super) struct Link {
    spec: Joint,
    motor: Actuator,
    ends: [BodyKey; 2],
}

impl Link {
    pub fn ends(&self) -> [BodyKey; 2] {
        self.ends
    }

    fn world(&self, bodies: &Bodies) -> Connection {
        let pose = |i: usize| {
            let p = bodies[self.ends[i]].pose * self.spec.frames[i];
            (p.translation, p.rotation)
        };
        Connection {
            kind: self.spec.kind,
            frames: [pose(0), pose(1)],
            limits: self.spec.limits,
            motor: self.motor,
        }
    }
}

#[derive(Default, Clone)]
pub(super) struct Joints {
    last: u32,
    pub links: BTreeMap<u32, Link>,
}

impl Joints {
    pub fn attached(&self, h: BodyKey) -> bool {
        self.links.values().any(|j| j.ends.contains(&h))
    }
    pub fn suppressed(&self, a: BodyKey, b: BodyKey) -> bool {
        self.links
            .values()
            .any(|j| !j.spec.collide && (j.ends == [a, b] || j.ends == [b, a]))
    }
}

impl Factory {
    fn wake_link(&mut self, ends: [BodyKey; 2]) {
        for h in ends {
            self.unseat(h.0);
            self.disturb_contacts(h.0);
            self.world.bodies[h].wake();
        }
        self.transport.disturb();
    }

    pub fn connect(&mut self, spec: Joint) -> Option<u32> {
        let parent = self.handle(spec.parent)?;
        let child = self.handle(spec.child)?;
        if parent == child
            || self.parcel_index(parent).is_some()
            || self.parcel_index(child).is_some()
            || spec
                .frames
                .iter()
                .any(|p| !p.is_finite() || (p.rotation.length_squared() - 1.).abs() > 1e-4)
            || spec.limits.is_some_and(|[lo, hi]| {
                !matches!(spec.kind, JointKind::Hinge | JointKind::Slide)
                    || !lo.is_finite()
                    || !hi.is_finite()
                    || lo > hi
            })
        {
            return None;
        }
        let id = self.joints.last.checked_add(1)?;
        let ends = [parent, child];
        self.wake_link(ends);
        self.joints.last = id;
        self.joints.links.insert(
            id,
            Link {
                spec,
                ends,
                motor: Actuator::default(),
            },
        );
        Some(id)
    }

    pub fn disconnect(&mut self, id: u32) -> bool {
        let Some(link) = self.joints.links.remove(&id) else {
            return false;
        };
        self.wake_link(link.ends);
        true
    }

    pub fn drive_joint(&mut self, id: u32, motor: Option<Motor>) -> bool {
        let Some(link) = self.joints.links.get_mut(&id) else {
            return false;
        };
        if !matches!(link.spec.kind, JointKind::Hinge | JointKind::Slide) {
            return false;
        }
        link.motor = if let Some(m) = motor {
            if !m.target.is_finite()
                || !m.speed.is_finite()
                || [m.stiffness, m.damping, m.effort]
                    .iter()
                    .any(|&x| !x.is_finite() || x < 0.)
            {
                return false;
            }
            Actuator {
                position: m.target,
                velocity: m.speed,
                stiffness: m.stiffness,
                damping: m.damping,
                effort: m.effort,
            }
        } else {
            Actuator::default()
        };
        let ends = link.ends;
        for h in ends {
            self.world.bodies[h].wake();
        }
        true
    }

    pub fn joint_position(&self, id: u32) -> Option<f32> {
        self.joints
            .links
            .get(&id)?
            .world(&self.world.bodies)
            .position()
    }

    pub(super) fn disconnect_body(&mut self, h: BodyKey) {
        while let Some((&id, _)) = self.joints.links.iter().find(|(_, j)| j.ends.contains(&h)) {
            self.disconnect(id);
        }
    }

    pub(super) fn connections(&self) -> impl Iterator<Item = ([BodyKey; 2], Connection)> + '_ {
        let bodies = &self.world.bodies;
        self.joints
            .links
            .values()
            .filter(|j| j.ends.iter().all(|&h| bodies[h].enabled && !bodies[h].held))
            .map(|j| (j.ends, j.world(bodies)))
    }
}
