//! Vertex/face contacts in both directions, using the last surface BVH
//! to shortlist triangles and the current predicted points to resolve them.
use super::contact::{Contacts, Site, project};
use super::*;
use parry3d::{query::PointQueryWithLocation, shape::Triangle};

// Film releases an old overlap at this distance per solver step. Pushing it
// out at once drives a thin bag into its neighbours until the pile collapses.
const RELEASE: f32 = 0.001;

#[derive(Clone)]
struct Row {
    a: usize,
    b: usize,
    particle: usize,
    surface: Site,
    light: Vector,
    normal: Vector,
    grip: f32,
    /// Overlap from earlier steps that this step leaves in place.
    overlap: f32,
    correction: Vector,
}

// The surface tree is refitted once per tick. A lookup takes in this much
// extra, so its faces serve the later short steps until the point leaves.
const SPARE: f32 = 0.004;

/// The faces near one particle of a pair.
#[derive(Clone, Copy)]
struct Near {
    centre: Vector,
    reach: f32,
    start: usize,
    end: usize,
}

#[derive(Default, Clone)]
pub(super) struct Pairs {
    rows: Vec<Row>,
    faces: Vec<u32>,
    near: Vec<Near>,
    /// The first entry in `near` for each pair of shells.
    slots: Vec<(usize, usize, usize)>,
    planes: Vec<Plane>,
    /// The first plane of each shell.
    first: Vec<usize>,
    /// The box around the points of each shell, from its own centre.
    bounds: Vec<Aabb>,
    /// Points inside the box of the other shell.
    close: Vec<(usize, Vector)>,
}

/// A corner of a face and its normal, scaled by twice the area.
#[derive(Clone, Copy)]
struct Plane {
    corner: Vector,
    normal: Vector,
    square: f32,
}

impl Pairs {
    /// Forget the faces found before the surface trees changed.
    pub fn begin(&mut self) {
        self.faces.clear();
        self.near.clear();
        self.slots.clear();
    }

    fn slot(&mut self, a: usize, b: usize, points: usize) -> usize {
        if let Some(s) = self.slots.iter().find(|s| s.0 == a && s.1 == b) {
            return s.2;
        }
        let first = self.near.len();
        let unknown = Near {
            centre: Vector::ZERO,
            reach: -1.,
            start: 0,
            end: 0,
        };
        self.near.resize(first + points, unknown);
        self.slots.push((a, b, first));
        first
    }

    pub fn collect(&mut self, f: &Factory, shells: &[Shell], contacts: &[Contacts], h: f32) {
        self.rows.clear();
        if shells.len() < 2 {
            return;
        }
        self.bounds.clear();
        self.bounds.extend(shells.iter().map(|s| {
            let mut b = Aabb::new_invalid();
            for &p in &s.points {
                b.mins = b.mins.min(p);
                b.maxs = b.maxs.max(p);
            }
            b
        }));
        self.planes.clear();
        self.first.clear();
        self.first.resize(shells.len(), usize::MAX);
        for (i, s) in shells.iter().enumerate() {
            let body = &f.world.bodies[s.body];
            if !body.enabled || !s.turn {
                continue;
            }
            let co = &f.world.colliders[body.colliders()[0]];
            for &candidate in &contacts[i].candidates {
                let other = &f.world.colliders[candidate];
                let Some(j) = f.parcel_index(other.parent) else {
                    continue;
                };
                if i == j || !other.enabled || !co.interacts(other) {
                    continue;
                }
                let t = &shells[j];
                if !t.turn || s.rest.asleep() && t.rest.asleep() {
                    continue;
                }
                let Some(mesh) = other.shape().as_trimesh() else {
                    continue;
                };
                let offset = s.pose.translation - t.pose.translation;
                let grip = (co.friction * other.friction).sqrt();
                let band = s.radius + t.radius + 0.003 + (s.velocity - t.velocity).length() * h;
                // Few points of a bag are near any one neighbour in a heap.
                let around = self.bounds[j].loosened(band);
                let own = self.bounds[i];
                if (own.mins + offset).cmpgt(around.maxs).any()
                    || (own.maxs + offset).cmplt(around.mins).any()
                {
                    continue;
                }
                self.close.clear();
                self.close.extend(
                    s.points
                        .iter()
                        .map(|&p| p + offset)
                        .enumerate()
                        .filter(|(_, p)| p.cmpge(around.mins).all() && p.cmple(around.maxs).all()),
                );
                if self.close.is_empty() {
                    continue;
                }
                let rotation = t.pose.rotation.inverse();
                let movement = t
                    .points
                    .iter()
                    .zip(mesh.vertices())
                    .map(|(&p, &v)| p.distance_squared(t.pose.rotation * v))
                    .fold(0., f32::max)
                    .sqrt();
                let margin = band + movement;
                let slot = self.slot(i, j, s.points.len());
                if self.first[j] == usize::MAX {
                    self.first[j] = self.planes.len();
                    self.planes.extend(t.faces().iter().map(|face| {
                        let [a, b, c] = face.map(|k| t.points[k as usize]);
                        let normal = (b - a).cross(c - a);
                        Plane {
                            corner: a,
                            normal,
                            square: normal.length_squared(),
                        }
                    }));
                }
                let planes = &self.planes[self.first[j]..][..t.faces().len()];
                // Film meets nothing through its own far side.
                let depth = if t.film.is_some() {
                    1.01 * (s.radius + t.radius)
                } else {
                    f32::INFINITY
                };
                for &(particle, point) in &self.close {
                    let centre = rotation * point;
                    let near = &mut self.near[slot + particle];
                    let moved = (centre - near.centre).abs().max_element();
                    if moved + margin > near.reach {
                        let reach = margin + SPARE;
                        let query = Aabb::from_half_extents(centre, Vector::splat(reach));
                        let start = self.faces.len();
                        self.faces.extend(mesh.bvh().intersect_aabb(&query));
                        *near = Near {
                            centre,
                            reach,
                            start,
                            end: self.faces.len(),
                        };
                    }
                    let mut best = band * band;
                    let mut closest = None;
                    for &index in &self.faces[near.start..near.end] {
                        // The plane is never farther than the triangle. The
                        // allowance for rounding leaves close calls to the
                        // exact distance.
                        let plane = planes[index as usize];
                        let height = (point - plane.corner).dot(plane.normal);
                        let square = height * height;
                        if square > 1.01 * best * plane.square
                            || height < 0. && square > depth * depth * plane.square
                        {
                            continue;
                        }
                        let face = t.faces()[index as usize];
                        let [a, b, c] = face.map(|k| t.points[k as usize]);
                        let tri = Triangle::new(a, b, c);
                        let Some(n) = tri.normal() else { continue };
                        // Two sheets meet with their outsides facing. A point
                        // that slipped through a thin bag would otherwise be
                        // pushed out of its far side, and the bags would knot.
                        if s.film.as_ref().is_some_and(|f| f.faces_along(particle, n)) {
                            continue;
                        }
                        let (hit, at) = tri.project_local_point_and_get_location(point, false);
                        let d = point - hit.point;
                        let d2 = d.length_squared();
                        if d2 >= best {
                            continue;
                        }
                        let Some(weights) = at.barycentric_coordinates() else {
                            continue;
                        };
                        if t.film.is_some() && d.dot(n) < -s.radius - t.radius {
                            continue;
                        }
                        let normal = if d.dot(n) > 0. && d2 > 1e-12 {
                            d / d2.sqrt()
                        } else {
                            n
                        };
                        let surface = Site {
                            vertices: face.map(|i| i as usize),
                            weights: Vector::from_array(weights),
                        };
                        let overlap = if s.film.is_some() || t.film.is_some() {
                            let start = s.prev[particle] + offset - surface.at(&t.prev);
                            (start.dot(normal) - s.radius - t.radius + RELEASE).min(0.)
                        } else {
                            0.
                        };
                        closest = Some(Row {
                            overlap,
                            a: i,
                            b: j,
                            particle,
                            surface,
                            light: surface.light(t),
                            normal,
                            grip,
                            correction: Vector::ZERO,
                        });
                        best = d2;
                    }
                    if let Some(row) = closest {
                        self.rows.push(row)
                    }
                }
            }
        }
    }

    pub fn solve(&mut self, shells: &mut [Shell]) {
        for r in &mut self.rows {
            let Ok([s, t]) = shells.get_disjoint_mut([r.a, r.b]) else {
                continue;
            };
            let a = s.points[r.particle];
            let b = r.surface.at(&t.points);
            // A resting bag stays put, whatever leans on it.
            let [wa, wb] = [&*s, &*t].map(|s| {
                if s.rest.asleep() {
                    0.
                } else {
                    1. / s.particle_mass()
                }
            });
            let wa = wa * s.light(r.particle);
            let weight = wa + wb * r.surface.weights.dot(r.light);
            let gap = (s.pose.translation - t.pose.translation + a - b).dot(r.normal)
                - s.radius
                - t.radius
                - r.overlap;
            let slip = (a - s.prev[r.particle]) - (b - r.surface.at(&t.prev));
            let delta = project(&mut r.correction, r.normal, weight, gap, slip, r.grip);
            s.points[r.particle] += delta * wa;
            r.surface.apply(&mut t.points, -delta * wb, r.light);
        }
    }

    pub fn report(&self, out: &mut Parcels, shells: &[Shell], h: f32) {
        for c in &self.rows {
            let impulse = c.correction.dot(c.normal) / h;
            if impulse > 0. {
                out.record(shells[c.a].body, shells[c.b].body, c.normal * impulse)
            }
        }
    }
}
