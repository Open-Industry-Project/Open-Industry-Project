//! A tool carries the film it touches. The rest of the bag hangs from it.
use super::{Factory, Pose, Shell, Vector, valid_pose};

/// Cups follow an uneven surface by about this much.
const REACH: f32 = 0.01;
/// Fewer points than this cannot stop the bag from turning.
const LEAST: usize = 4;

#[derive(Clone)]
pub(super) struct Hold {
    /// The bag's pose, were it rigid from the moment of the grip.
    pose: Pose,
    goal: Pose,
    /// Time left in this tick to reach the goal.
    left: f32,
    /// Held points in the frame of `pose`.
    points: Vec<(usize, Vector)>,
}

impl Hold {
    /// Take the points on the tool's side of the bag that its box covers.
    fn new(s: &Shell, tool: Pose, half: Vector, offset: Vector) -> Self {
        let up = s.pose.rotation * Vector::Y;
        let side = if up.dot(tool.translation - s.pose.translation) < 0. {
            -1.
        } else {
            1.
        };
        let mut near: Vec<_> = (0..s.points.len())
            .filter(|&i| s.skin.rest[i].y * side >= 0.)
            .map(|i| {
                let p = tool.inverse_transform_point(s.pose.translation + s.points[i]) - offset;
                ((p.abs() - half).max(Vector::ZERO).length(), i)
            })
            .collect();
        near.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        let limit = near[0].0 + REACH;
        let count = near.partition_point(|n| n.0 <= limit).max(LEAST);
        let inv = s.pose.rotation.inverse();
        Self {
            pose: s.pose,
            goal: s.pose,
            left: 0.,
            points: near[..count]
                .iter()
                .map(|&(_, i)| (i, inv * s.points[i]))
                .collect(),
        }
    }

    pub fn begin(&mut self, dt: f32) {
        self.left = dt;
    }

    pub fn advance(&mut self, h: f32) {
        if self.left <= h * 1.001 {
            self.pose = self.goal;
        } else {
            let t = h / self.left;
            self.pose = Pose::from_parts(
                self.pose.translation.lerp(self.goal.translation, t),
                self.pose.rotation.slerp(self.goal.rotation, t),
            );
        }
        self.left -= h;
    }

    /// Put the held points where the tool has them.
    pub fn place(&self, points: &mut [Vector], origin: Vector) {
        let shift = self.pose.translation - origin;
        for &(i, p) in &self.points {
            points[i] = self.pose.rotation * p + shift;
        }
    }
}

impl Factory {
    /// Grip a bag with a tool whose box has this half size and offset. Later
    /// poses of the body move the grip. A change to dynamic motion ends it.
    pub fn hold_bag(&mut self, id: u32, tool: Pose, half: Vector, offset: Vector) -> bool {
        if !valid_pose(tool) || !half.is_finite() || !offset.is_finite() {
            return false;
        }
        let Some(s) = self.handle(id).and_then(|h| self.parcel_mut(h)) else {
            return false;
        };
        if s.film.is_none() {
            return false;
        }
        s.hold = Some(Hold::new(s, tool, half, offset));
        true
    }

    /// Set where a held bag goes by the end of the next tick.
    pub(crate) fn aim_bag(&mut self, id: u32, pose: Pose) -> bool {
        let hold = self
            .handle(id)
            .and_then(|h| self.parcel_mut(h))
            .and_then(|s| s.hold.as_mut());
        hold.map(|h| h.goal = pose).is_some()
    }

    /// A soft body moves by itself unless a tool holds it.
    pub(crate) fn set_parcel_motion(&mut self, id: u32, dynamic: bool) -> bool {
        let Some(s) = self.handle(id).and_then(|h| self.parcel_mut(h)) else {
            return false;
        };
        if dynamic {
            s.hold = None;
        }
        dynamic || s.hold.is_some()
    }
}
