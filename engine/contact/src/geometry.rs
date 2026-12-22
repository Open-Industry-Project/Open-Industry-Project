use super::*;
use parry3d::bounding_volume::BoundingVolume;
use parry3d::mass_properties::MassProperties;
use std::collections::BTreeMap;
use std::sync::Arc;

pub(crate) const BOX_RADIUS: f32 = 0.02;

/// Half dimensions. Cylinder and capsule axes point along local Y.
#[derive(Clone, Debug)]
pub enum Geometry {
    Box([f32; 3]),
    Cylinder { radius: f32, half_height: f32 },
    Capsule { radius: f32, half_segment: f32 },
    Hull(Vec<[f32; 3]>),
    Ball(f32),
}

// Only immutable geometry is shared. Every occurrence has its own material,
// transform, collision groups and surface command.
#[derive(PartialEq, Eq, PartialOrd, Ord, Clone)]
enum Key {
    Primitive(u8, [u32; 3]),
    Hull(Vec<[u32; 3]>),
    Compound(Vec<([u32; 3], [u32; 4], Key)>),
}

#[derive(Default, Clone)]
pub(crate) struct Library {
    shapes: BTreeMap<Key, SharedShape>,
    insertions: usize,
}

impl Geometry {
    fn key(&self) -> Key {
        match *self {
            Self::Box(half) => Key::Primitive(0, half.map(f32::to_bits)),
            Self::Cylinder {
                radius,
                half_height,
            } => Key::Primitive(1, [radius.to_bits(), half_height.to_bits(), 0]),
            Self::Capsule {
                radius,
                half_segment,
            } => Key::Primitive(2, [radius.to_bits(), half_segment.to_bits(), 0]),
            Self::Hull(ref pts) => Key::Hull(pts.iter().map(|v| v.map(f32::to_bits)).collect()),
            Self::Ball(r) => Key::Primitive(4, [r.to_bits(), 0, 0]),
        }
    }
    /// Of the authored solid. Parry reports the inset core of a rounded
    /// shape, which understates the inertia of a 400 mm carton by 19%.
    pub(crate) fn mass_properties(&self, density: f32) -> Option<MassProperties> {
        Some(match *self {
            Self::Box(half) => MassProperties::from_cuboid(density, Vector::from_array(half)),
            Self::Cylinder {
                radius,
                half_height,
            } => MassProperties::from_cylinder(density, half_height, radius),
            _ => self.shape()?.mass_properties(density),
        })
    }
    pub(crate) fn shape(&self) -> Option<SharedShape> {
        match *self {
            Self::Box(half) => {
                let h = Vector::from_array(half);
                if !h.length_squared().is_finite() || h.min_element() <= 0. {
                    return None;
                }
                let r = BOX_RADIUS.min(0.4 * h.min_element());
                Some(SharedShape::round_cuboid(h.x - r, h.y - r, h.z - r, r))
            }
            Self::Cylinder {
                radius: x,
                half_height: y,
            } if (x * x + y * y).is_finite() && x.min(y) > 0. => {
                let r = 0.02_f32.min(0.1 * x.min(y));
                Some(SharedShape::round_cylinder(y - r, x - r, r))
            }
            Self::Capsule {
                radius: x,
                half_segment: y,
            } if (x * x + y * y).is_finite() && x > 0. && y >= 0. => {
                Some(SharedShape::capsule_y(y, x))
            }
            Self::Hull(ref pts)
                if pts.len() >= 4
                    && pts
                        .iter()
                        .all(|&p| Vector::from_array(p).length_squared().is_finite()) =>
            {
                SharedShape::convex_hull(
                    &pts.iter()
                        .copied()
                        .map(Vector::from_array)
                        .collect::<Vec<_>>(),
                )
            }
            Self::Ball(r) if r > 0. && (r * r).is_finite() => Some(SharedShape::ball(r)),
            _ => None,
        }
    }
}

// A single plate across the top gives a stack a common bearing plane.
// Open containers need independent constraints on the walls and locating rim.
pub(crate) fn flat_top(pieces: &[Piece]) -> bool {
    let mut bounds = Aabb::new_invalid();
    for p in pieces {
        let Geometry::Box(half) = p.shape else {
            return false;
        };
        if p.facet != 0 || p.local.rotation != Rotation::IDENTITY {
            return false;
        }
        bounds.merge(&Aabb::from_half_extents(
            p.local.translation,
            Vector::from_array(half),
        ));
    }
    let tolerance = 4. * f32::EPSILON * bounds.half_extents().max_element();
    pieces.iter().any(|p| {
        let Geometry::Box(half) = p.shape else {
            return false;
        };
        let h = Vector::from_array(half);
        let min = p.local.translation - h;
        let max = p.local.translation + h;
        (bounds.maxs - max).max_element() <= tolerance
            && min.x - bounds.mins.x <= tolerance
            && min.z - bounds.mins.z <= tolerance
    })
}

// The rigid solver combines parallel contacts. Queries and parcel contacts
// still use each authored surface, including the openings between pieces.
pub(crate) fn parts(shape: &dyn Shape) -> impl Iterator<Item = (Pose, &dyn Shape)> {
    let pieces = shape.as_compound().map(|c| c.shapes()).unwrap_or_default();
    pieces
        .is_empty()
        .then_some((Pose::IDENTITY, shape))
        .into_iter()
        .chain(pieces.iter().map(|(pose, child)| (*pose, child.as_ref())))
}

/// The convex piece that a manifold names.
pub(crate) fn piece(shape: &dyn Shape, index: u32) -> &dyn Shape {
    match shape.as_compound() {
        Some(c) => &*c.shapes()[index as usize].1,
        None => shape,
    }
}

impl Library {
    pub fn compound(&mut self, pieces: Vec<Piece>) -> Option<SharedShape> {
        let key = Key::Compound(
            pieces
                .iter()
                .map(|p| {
                    (
                        p.local.translation.to_array().map(f32::to_bits),
                        p.local.rotation.to_array().map(f32::to_bits),
                        p.shape.key(),
                    )
                })
                .collect(),
        );
        if let Some(shape) = self.shapes.get(&key) {
            return Some(shape.clone());
        }
        let children = pieces
            .into_iter()
            .map(|p| Some((p.local, self.intern(p.shape)?)))
            .collect::<Option<Vec<_>>>()?;
        Some(self.save(key, SharedShape::compound(children)))
    }

    pub fn intern(&mut self, geometry: Geometry) -> Option<SharedShape> {
        let key = geometry.key();
        if let Some(shape) = self.shapes.get(&key) {
            return Some(shape.clone());
        }
        Some(self.save(key, geometry.shape()?))
    }

    fn save(&mut self, key: Key, shape: SharedShape) -> SharedShape {
        if self.insertions >= 1024 {
            self.shapes.retain(|_, s| Arc::strong_count(&s.0) > 1);
            self.insertions = 0;
        }
        self.insertions += 1;
        self.shapes.insert(key, shape.clone());
        shape
    }
}
