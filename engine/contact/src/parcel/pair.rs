//! Vertex/face contacts in both directions, using the last surface BVH
//! to shortlist triangles and the current predicted points to resolve them.
use super::contact::{Contacts, Site, project};
use super::*;
use parry3d::{query::PointQueryWithLocation, shape::Triangle};

#[derive(Clone)]
struct Row {
    a: usize,
    b: usize,
    particle: usize,
    surface: Site,
    normal: Vector,
    grip: f32,
    correction: Vector,
}

#[derive(Default, Clone)]
pub(super) struct Pairs(Vec<Row>);

impl Pairs {
    pub fn collect(&mut self, f: &Factory, shells: &[Shell], contacts: &[Contacts], h: f32) {
        self.0.clear();
        if shells.len() < 2 {
            return;
        }
        for (i, s) in shells.iter().enumerate() {
            let body = &f.world.bodies[s.body];
            if !body.enabled {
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
                let Some(mesh) = other.shape().as_trimesh() else {
                    continue;
                };
                let offset = s.pose.translation - t.pose.translation;
                let rotation = t.pose.rotation.inverse();
                let grip = (co.friction * other.friction).sqrt();
                let band = s.radius + t.radius + 0.003 + (s.velocity - t.velocity).length() * h;
                let movement = t
                    .points
                    .iter()
                    .zip(mesh.vertices())
                    .map(|(&p, &v)| p.distance_squared(t.pose.rotation * v))
                    .fold(0., f32::max)
                    .sqrt();
                let margin = Vector::splat(band + movement);
                for (particle, &p) in s.points.iter().enumerate() {
                    let point = p + offset;
                    let query = Aabb::from_half_extents(rotation * point, margin);
                    let mut best = band * band;
                    let mut closest = None;
                    for index in mesh.bvh().intersect_aabb(&query) {
                        let face = t.faces()[index as usize];
                        let [a, b, c] = face.map(|k| t.points[k as usize]);
                        let tri = Triangle::new(a, b, c);
                        let (hit, at) = tri.project_local_point_and_get_location(point, false);
                        let d = point - hit.point;
                        let d2 = d.length_squared();
                        if d2 >= best {
                            continue;
                        }
                        let Some(weights) = at.barycentric_coordinates() else {
                            continue;
                        };
                        let Some(n) = tri.normal() else { continue };
                        let normal = if d.dot(n) > 0. && d2 > 1e-12 {
                            d / d2.sqrt()
                        } else {
                            n
                        };
                        let surface = Site {
                            vertices: face.map(|i| i as usize),
                            weights: Vector::from_array(weights),
                        };
                        closest = Some(Row {
                            a: i,
                            b: j,
                            particle,
                            surface,
                            normal,
                            grip,
                            correction: Vector::ZERO,
                        });
                        best = d2;
                    }
                    if let Some(row) = closest {
                        self.0.push(row)
                    }
                }
            }
        }
    }

    pub fn solve(&mut self, shells: &mut [Shell]) {
        for r in &mut self.0 {
            let Ok([s, t]) = shells.get_disjoint_mut([r.a, r.b]) else {
                continue;
            };
            let a = s.points[r.particle];
            let b = r.surface.at(&t.points);
            let wa = 1. / s.particle_mass();
            let wb = 1. / t.particle_mass();
            let weight = wa + wb * r.surface.weights.length_squared();
            let gap = (s.pose.translation - t.pose.translation + a - b).dot(r.normal)
                - s.radius
                - t.radius;
            let slip = (a - s.prev[r.particle]) - (b - r.surface.at(&t.prev));
            let delta = project(&mut r.correction, r.normal, weight, gap, slip, r.grip);
            s.points[r.particle] += delta * wa;
            r.surface.apply(&mut t.points, -delta * wb);
        }
    }

    pub fn report(&self, out: &mut Parcels, shells: &[Shell], h: f32) {
        for c in &self.0 {
            let impulse = c.correction.dot(c.normal) / h;
            if impulse > 0. {
                out.record(shells[c.a].body, shells[c.b].body, c.normal * impulse)
            }
        }
    }
}
