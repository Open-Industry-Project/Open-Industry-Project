//! Measure driven links and held cargo after the physics step. These pairs
//! do not receive impulses, but passing through another machine is observable.
use super::*;
use parry3d::query::{DefaultQueryDispatcher, QueryDispatcher};

// Equal link shapes often repeat the same relative transform across a row.
// These identities are valid only during this immutable query of the world.
#[derive(Clone, Copy)]
struct Pair {
    shapes: [*const (); 2],
    position: [u32; 3],
    rotation: [u32; 4],
    depth: f32,
}

#[derive(Default)]
struct Depths {
    recent: [Option<Pair>; 16],
    next: usize,
}

impl Depths {
    fn check(&mut self, a: &Pose, left: &dyn Shape, b: &Pose, right: &dyn Shape) -> f32 {
        let local = a.inv_mul(b);
        let shapes = [
            std::ptr::from_ref(left).cast(),
            std::ptr::from_ref(right).cast(),
        ];
        let position = local.translation.to_array().map(f32::to_bits);
        let rotation = local.rotation.to_array().map(f32::to_bits);
        for entry in self.recent.iter().flatten() {
            if entry.shapes == shapes && entry.position == position && entry.rotation == rotation {
                return entry.depth;
            }
        }
        let depth = DefaultQueryDispatcher
            .contact(&local, left, right, 0.)
            .ok()
            .flatten()
            .map_or(0., |hit| -hit.dist);
        self.recent[self.next] = Some(Pair {
            shapes,
            position,
            rotation,
            depth,
        });
        self.next = (self.next + 1) % self.recent.len();
        depth
    }
}

// The high bit marks a conveying deck on a solid, or permission to cross
// decks on a link. The other bits name the machine. Zero denotes the floor.
const DECK: u32 = 1 << 31;
const DEPTH: f64 = 0.005;

#[derive(Clone, Copy, Default)]
struct Binding {
    key: u32,
    owner: u32,
    previous: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Intrusion {
    pub request: u32,
    pub solid: u32,
    pub depth: f32,
    pub position: [f32; 3],
}

#[derive(Clone, Default)]
pub struct DrivenContacts {
    bodies: Vec<Binding>,
    poses: Vec<Pose>,
    hits: Vec<Intrusion>,
}

impl DrivenContacts {
    fn entry(&mut self, key: BodyKey) -> &mut Binding {
        let i = key.index();
        if self.bodies.len() <= i {
            self.bodies.resize(i + 1, Binding::default());
        }
        let e = &mut self.bodies[i];
        if e.key != key.0 {
            // Reusing a slot must forget its old machine and pose.
            *e = Binding {
                key: key.0,
                owner: u32::MAX,
                previous: e.previous,
            };
        }
        e
    }

    /// Replace solid ownership and forget the previous pose of each mover.
    pub fn bind(&mut self, solids: &[[u32; 2]]) {
        self.bodies.clear();
        self.poses.clear();
        self.hits.clear();
        for &[id, owner] in solids {
            let key = BodyKey(id);
            if key.index() < Bodies::LIMIT {
                self.entry(key).owner = owner;
            }
        }
    }

    fn moved(&mut self, key: BodyKey, pose: Pose) -> bool {
        let seen = self.bodies.get(key.index()).is_some_and(|e| e.key == key.0);
        let previous = self.entry(key).previous;
        if previous == 0 {
            self.poses.push(pose);
            self.bodies[key.index()].previous = self.poses.len() as u32;
            return false;
        }
        std::mem::replace(&mut self.poses[previous as usize - 1], pose) != pose && seen
    }

    /// Each input is a body key and the machine driving it. Held products
    /// can move through their own gripper, but still test against the floor.
    pub fn check(&mut self, factory: &mut Factory, movers: &[[u32; 2]]) -> &[Intrusion] {
        self.hits.clear();
        factory.ready();
        let mut depths = Depths::default();
        for (i, &[id, driver]) in movers.iter().enumerate() {
            let Some(key) = factory.handle(id) else {
                continue;
            };
            let pose = factory.world.bodies[key].pose;
            if !self.moved(key, pose) {
                continue;
            }
            let start = self.hits.len();
            factory.neighbors(
                key,
                0.,
                false,
                |other| {
                    self.bodies.get(other.index()).is_some_and(|b| {
                        b.key == other.0
                            && b.owner != u32::MAX
                            && (b.owner & !DECK) != (driver & !DECK)
                            && (b.owner & driver & DECK) == 0
                    })
                },
                |other, at, shape, _, to, target| {
                    let depth = depths.check(at, shape, to, target);
                    if f64::from(depth) > DEPTH {
                        self.hits.push(Intrusion {
                            request: i as u32,
                            solid: other.0,
                            depth,
                            position: pose.translation.to_array(),
                        });
                    }
                },
            );
            let rows = &mut self.hits[start..];
            if rows.len() > 1 {
                rows.sort_unstable_by(|a, b| {
                    a.solid.cmp(&b.solid).then(b.depth.total_cmp(&a.depth))
                });
                let mut keep = 1;
                for j in 1..rows.len() {
                    if rows[j].solid != rows[keep - 1].solid {
                        rows[keep] = rows[j];
                        keep += 1;
                    }
                }
                self.hits.truncate(start + keep);
            }
        }
        &self.hits
    }

    pub fn hits(&self) -> &[Intrusion] {
        &self.hits
    }
}
