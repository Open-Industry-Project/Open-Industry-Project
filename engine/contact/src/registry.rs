//! The low bits of a body ID address its storage, transport row and contact
//! cache. Reuse changes the generation. A wrapped slot is retired.
use super::*;
use std::ops::{Index, IndexMut};

const BITS: u32 = 18;
const MASK: u32 = (1 << BITS) - 1;
pub(crate) fn slot(id: u32) -> usize {
    (id & MASK).wrapping_sub(1) as usize
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(super) struct BodyKey(pub u32);

impl BodyKey {
    pub fn index(self) -> usize {
        slot(self.0)
    }
}

#[derive(Clone, Default)]
pub(super) struct Bodies {
    slots: Vec<Option<Solid>>,
    vacant: Vec<BodyKey>,
    mobile: Vec<u64>,
}

impl Bodies {
    pub const LIMIT: usize = MASK as usize;
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            slots: Vec::with_capacity(capacity.min(Self::LIMIT)),
            mobile: Vec::with_capacity(capacity.min(Self::LIMIT).div_ceil(64)),
            ..Default::default()
        }
    }

    pub fn slot_count(&self) -> usize {
        self.slots.len()
    }

    pub fn moving(&self) -> impl Iterator<Item = (BodyKey, &Solid)> {
        self.mobile.iter().enumerate().flat_map(move |(i, &bits)| {
            let mut left = bits;
            std::iter::from_fn(move || {
                if left == 0 {
                    return None;
                }
                let index = i * 64 + left.trailing_zeros() as usize;
                left &= left - 1;
                let body = self.slots[index].as_ref().expect("mobile body");
                Some((body.key, body))
            })
        })
    }

    fn mark(&mut self, key: BodyKey, enabled: bool) {
        let i = key.index();
        let mask = 1_u64 << (i % 64);
        if enabled {
            if self.mobile.len() <= i / 64 {
                self.mobile.resize(i / 64 + 1, 0);
            }
            self.mobile[i / 64] |= mask;
        } else if let Some(bits) = self.mobile.get_mut(i / 64) {
            *bits &= !mask;
        }
    }

    pub fn insert(&mut self, kind: Motion, pose: Pose) -> Option<BodyKey> {
        let key = if let Some(key) = self.vacant.pop() {
            key
        } else {
            if self.slots.len() == Self::LIMIT {
                return None;
            }
            self.slots.push(None);
            BodyKey(self.slots.len() as u32)
        };
        let body = Solid::new(key, kind, pose);
        self.mark(key, !body.is_fixed());
        self.slots[key.index()] = Some(body);
        Some(key)
    }

    pub fn get(&self, key: BodyKey) -> Option<&Solid> {
        self.slots
            .get(key.index())?
            .as_ref()
            .filter(|b| b.key == key)
    }

    pub fn get_mut(&mut self, key: BodyKey) -> Option<&mut Solid> {
        self.slots
            .get_mut(key.index())?
            .as_mut()
            .filter(|b| b.key == key)
    }

    pub fn set_motion(&mut self, key: BodyKey, kind: Motion) {
        let b = &mut self[key];
        b.parked = false;
        b.kind = kind;
        b.wake();
        self.mark(key, kind != Motion::Fixed);
    }

    pub fn pinned(&self, id: u32) -> bool {
        self.get(BodyKey(id))
            .is_some_and(|s| s.kind == Motion::Pinned)
    }

    pub fn remove(&mut self, key: BodyKey) -> Solid {
        let solid = self.slots[key.index()].take().unwrap();
        debug_assert_eq!(solid.key, key);
        self.mark(key, false);
        if let Some(id) = key.0.checked_add(1 << BITS) {
            self.vacant.push(BodyKey(id));
        }
        solid
    }

    #[cfg(test)]
    pub fn iter(&self) -> impl Iterator<Item = (BodyKey, &Solid)> {
        self.slots.iter().flatten().map(|b| (b.key, b))
    }
}

impl Index<BodyKey> for Bodies {
    type Output = Solid;
    fn index(&self, key: BodyKey) -> &Solid {
        self.get(key).expect("live body")
    }
}

impl IndexMut<BodyKey> for Bodies {
    fn index_mut(&mut self, key: BodyKey) -> &mut Solid {
        self.get_mut(key).expect("live body")
    }
}

// Shape counts can exceed the number of bodies. A surface has its own
// reusable tree leaf, and a generation checked by cached ride supports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(super) struct SurfaceKey(pub u32, u32);

impl SurfaceKey {
    pub const fn invalid() -> Self {
        Self(u32::MAX, u32::MAX)
    }
}

#[derive(Default, Clone)]
pub(super) struct Surfaces {
    slots: Vec<Option<Surface>>,
    vacant: Vec<SurfaceKey>,
}

impl Surfaces {
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            slots: Vec::with_capacity(capacity),
            vacant: Vec::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.slots.len() - self.vacant.len()
    }

    pub fn iter(&self) -> impl Iterator<Item = (SurfaceKey, &Surface)> {
        self.slots.iter().flatten().map(|s| (s.key, s))
    }

    pub fn get(&self, key: SurfaceKey) -> Option<&Surface> {
        self.slots
            .get(key.0 as usize)?
            .as_ref()
            .filter(|s| s.key == key)
    }

    pub fn get_mut(&mut self, key: SurfaceKey) -> Option<&mut Surface> {
        self.slots
            .get_mut(key.0 as usize)?
            .as_mut()
            .filter(|s| s.key == key)
    }

    pub fn leaf(&self, index: u32) -> Option<(&Surface, SurfaceKey)> {
        let s = self.slots.get(index as usize)?.as_ref()?;
        Some((s, s.key))
    }

    pub fn insert(&mut self, mut s: Surface) -> SurfaceKey {
        let key = self.vacant.pop().unwrap_or_else(|| {
            let k = SurfaceKey(self.slots.len() as u32, 0);
            self.slots.push(None);
            k
        });
        s.key = key;
        self.slots[key.0 as usize] = Some(s);
        key
    }

    pub fn remove(&mut self, key: SurfaceKey) {
        let s = self.slots[key.0 as usize].take().unwrap();
        debug_assert_eq!(s.key, key);
        if let Some(next) = key.1.checked_add(1) {
            self.vacant.push(SurfaceKey(key.0, next))
        }
    }
}

impl Index<SurfaceKey> for Surfaces {
    type Output = Surface;
    fn index(&self, key: SurfaceKey) -> &Surface {
        self.get(key).expect("live surface")
    }
}
impl IndexMut<SurfaceKey> for Surfaces {
    fn index_mut(&mut self, key: SurfaceKey) -> &mut Surface {
        self.get_mut(key).expect("live surface")
    }
}
