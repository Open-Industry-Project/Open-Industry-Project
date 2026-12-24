use super::*;
use parry3d::{
    query::{PointQueryWithLocation, contact},
    shape::Triangle,
};
use shell::Shell;

/// Spare room in a bounds test that runs before an exact one, so rounding never
/// drops a contact the exact test would find.
pub(super) const ROUNDING: f32 = 1e-4;

// A contact can land on one vertex or anywhere inside a face.
#[derive(Clone, Copy)]
pub(super) struct Site {
    pub vertices: [usize; 3],
    pub weights: Vector,
}
impl Site {
    pub fn vertex(i: usize) -> Self {
        Self {
            vertices: [i; 3],
            weights: Vector::X,
        }
    }
    pub fn triangle(face: [u32; 3], tri: &Triangle, point: Vector) -> Option<Self> {
        let (_, at) = tri.project_local_point_and_get_location(point, false);
        Some(Self {
            vertices: face.map(|i| i as usize),
            weights: Vector::from_array(at.barycentric_coordinates()?),
        })
    }
    #[inline]
    pub fn at(self, points: &[Vector]) -> Vector {
        let [a, b, c] = self.vertices;
        let w = self.weights;
        if w.x == 1. {
            return points[a];
        }
        points[a] * w.x + points[b] * w.y + points[c] * w.z
    }
    /// How far each vertex moves for a unit impulse at the site.
    pub fn light(self, s: &Shell) -> Vector {
        self.weights * Vector::from_array(self.vertices.map(|i| s.light(i)))
    }
    #[inline]
    pub fn apply(self, points: &mut [Vector], shift: Vector, w: Vector) {
        let [a, b, c] = self.vertices;
        points[a] += shift * w.x;
        if self.weights.x != 1. {
            points[b] += shift * w.y;
            points[c] += shift * w.z;
        }
    }
}

// A contact plane is local to a particle's previous position. The multiplier
// gives both the friction limit and the reaction on a moving load.
#[derive(Clone)]
struct Contact {
    site: Site,
    light: Vector,
    other: BodyKey,
    normal: Vector,
    gap: f32,
    travel: Vector,
    grip: f32,
    dynamic: Option<BodyKey>,
    point: Vector,
    correction: Vector,
}

#[derive(Default, Clone)]
pub(super) struct Contacts {
    rows: Vec<Contact>,
    touched: Vec<bool>,
    pub(super) candidates: Vec<SurfaceKey>,
    // The current solid's face directions, each with the solid's extent along it.
    planes: Vec<(Vector, f32)>,
}

fn separation(shape: &dyn Shape, p: Vector, range: f32) -> Option<(Vector, f32)> {
    if let Some(s) = shape.as_round_cuboid() {
        let d = p.abs() - s.inner_shape.half_extents;
        let limit = range + s.border_radius;
        if d.max_element() > limit {
            return None;
        }
        let outside = d.max(Vector::ZERO);
        let d2 = outside.length_squared();
        if d2 > limit * limit {
            return None;
        }
        if d2 > 1e-18 {
            let distance = d2.sqrt();
            return Some((outside * p.signum() / distance, distance - s.border_radius));
        }
        let axis = if d.x > d.y && d.x > d.z {
            0
        } else if d.y > d.z {
            1
        } else {
            2
        };
        let mut normal = Vector::ZERO;
        normal[axis] = p[axis].signum();
        return Some((normal, d[axis] - s.border_radius));
    }
    let hit = shape.project_local_point(p, false);
    let delta = p - hit.point;
    let d = delta.length();
    if d < 1e-9 || (!hit.is_inside && d > range) {
        return None;
    }
    let gap = if hit.is_inside { -d } else { d };
    Some((delta / gap, gap))
}

/// A triangle wholly over one side of a box comes nearest at a corner.
fn over_one_side(half: Vector, corners: [Vector; 3]) -> bool {
    (0..3).any(|axis| {
        let (u, v) = ((axis + 1) % 3, (axis + 2) % 3);
        let side = corners[0][axis].signum();
        corners
            .iter()
            .all(|p| p[axis] * side > 0. && p[u].abs() <= half[u] && p[v].abs() <= half[v])
    })
}

impl Contacts {
    /// A resting bag has no contacts of its own. It meets these bags.
    pub fn rest(&mut self, near: impl Iterator<Item = SurfaceKey>) {
        self.rows.clear();
        self.candidates.clear();
        self.candidates.extend(near);
    }

    pub fn collect(&mut self, f: &Factory, s: &Shell, h: f32) {
        self.rows.clear();
        let origin = s.pose.translation;
        let b = &f.world.bodies[s.body];
        let parcel = &f.world.colliders[b.colliders()[0]];
        let range = s.radius + 0.006;
        let mut bounds = Aabb::new_invalid();
        for (&a, &b) in s.prev.iter().zip(&s.points) {
            bounds.mins = bounds.mins.min(a.min(b));
            bounds.maxs = bounds.maxs.max(a.max(b));
        }
        bounds.mins += origin;
        bounds.maxs += origin;
        let sweep = bounds.loosened(10. * h + range);
        self.candidates.clear();
        for (c, other) in f.surfaces_in(Some(s.body), &sweep) {
            if other.compute_aabb().intersects(&sweep) {
                self.candidates.push(c);
            }
        }
        // The tree holds a tool where it starts. Add those that end the pass here.
        let near = bounds.loosened(range);
        for (c, end) in &f.parcels.tools {
            if end.intersects(&near) && !self.candidates.contains(c) {
                self.candidates.push(*c);
            }
        }
        self.candidates.sort_unstable();
        for &c in &self.candidates {
            let co = &f.world.colliders[c];
            let other = co.parent;
            let rb = &f.world.bodies[other];
            if !rb.enabled
                || !co.enabled
                || rb.parcel.is_some()
                || !storage::collides(s.layer, co.layer)
            {
                continue;
            }
            for (local, shape) in geometry::parts(co.shape()) {
                let position = *co.position() * local;
                let dynamic = rb.is_dynamic();
                let moving = rb.is_kinematic() && rb.position() != rb.next_position();
                let end = if moving {
                    *rb.next_position() * co.local * local
                } else {
                    position
                };
                let slack = if dynamic {
                    (rb.linear.length()
                        + rb.angular.length() * shape.compute_local_aabb().half_extents().length())
                        * h
                } else {
                    0.
                };
                let band = range + slack;
                if !shape.compute_aabb(&end).intersects(&bounds.loosened(band)) {
                    continue;
                }
                let rel = origin - end.translation;
                let inv = end.rotation.inverse();
                let facet = f.drives.facet(co);
                let mut add = |site: Site, normal: Vector, gap: f32| {
                    let p = site.at(&s.points);
                    let point = origin + p - normal * gap;
                    let mut travel = if moving {
                        point - position.transform_point(inv * (point - end.translation))
                    } else {
                        Vector::ZERO
                    };
                    let mut friction = co.friction;
                    if let Some(t) = facet
                        && normal.dot(*rb.rotation() * drive::vector(t, 7)) > 0.42
                    {
                        let mut v = drive::vector(t, 1);
                        if t[0] == 2. {
                            v += Vector::Y.cross(point - Vector::new(t[5] as f32, 0., t[6] as f32))
                                * t[4] as f32;
                        }
                        if t[13] > 0. {
                            friction = t[13] as f32
                        }
                        travel += (v - normal * v.dot(normal)) * h;
                    }
                    if dynamic {
                        travel += f.world.gravity * rb.gravity_scale * (0.625 * h * h)
                    }
                    self.rows.push(Contact {
                        site,
                        light: site.light(s),
                        other,
                        normal,
                        gap: gap - s.radius - (p - site.at(&s.prev)).dot(normal),
                        travel,
                        grip: (parcel.friction * friction).sqrt(),
                        dynamic: dynamic.then_some(other),
                        point,
                        correction: Vector::ZERO,
                    });
                };
                // The exact distance to a convex solid is slow, and most points
                // are clear of its box.
                let solid = shape.compute_local_aabb();
                let reach = solid.loosened(band + ROUNDING);
                // A slanted plate fills little of its box. Whatever lies beyond
                // one of its faces is clear of it too.
                self.planes.clear();
                if let Some(hull) = shape.as_convex_polyhedron() {
                    self.planes.extend(hull.faces().iter().map(|face| {
                        let along = hull.points().iter().map(|&p| face.normal.dot(p));
                        (face.normal, along.fold(f32::MIN, f32::max))
                    }));
                    let (mid, half) = (bounds.center() - end.translation, bounds.half_extents());
                    if self.planes.iter().any(|&(n, top)| {
                        let n = end.rotation * n;
                        n.dot(mid) - n.abs().dot(half) > top + band + ROUNDING
                    }) {
                        continue;
                    }
                }
                let mut close = false;
                self.touched.clear();
                self.touched.resize(s.points.len(), false);
                for (i, &p) in s.points.iter().enumerate() {
                    let local = inv * (p + rel);
                    if local.cmplt(reach.mins).any()
                        || local.cmpgt(reach.maxs).any()
                        || self
                            .planes
                            .iter()
                            .any(|&(n, top)| n.dot(local) > top + band + ROUNDING)
                    {
                        continue;
                    }
                    let Some((n, gap)) = separation(shape, local, band) else {
                        continue;
                    };
                    add(Site::vertex(i), end.rotation * n, gap);
                    close |= gap <= s.radius;
                    self.touched[i] = gap <= s.radius + 0.001;
                }
                // A narrow jaw or probe may fit entirely between the particles.
                // Query intersecting triangles before it can enter the shell.
                // Film also sags between its points onto a roller or an edge.
                if (!close || s.film.is_some())
                    && shape
                        .compute_aabb(&end)
                        .intersects(&bounds.loosened(s.radius))
                {
                    let local_pose = Pose::from_parts(-rel, end.rotation);
                    let local_bounds = shape.compute_aabb(&local_pose).loosened(s.radius);
                    let reach = solid.loosened(s.radius + ROUNDING);
                    for &face in s.faces() {
                        let [a, b, c] = face.map(|v| s.points[v as usize]);
                        if a.min(b).min(c).cmpgt(local_bounds.maxs).any()
                            || a.max(b).max(c).cmplt(local_bounds.mins).any()
                        {
                            continue;
                        }
                        let corners = [a, b, c].map(|p| inv * (p + rel));
                        let [u, v, w] = corners;
                        if u.min(v).min(w).cmpgt(reach.maxs).any()
                            || u.max(v).max(w).cmplt(reach.mins).any()
                        {
                            continue;
                        }
                        if close
                            && (face.iter().all(|&v| self.touched[v as usize])
                                || shape.as_round_cuboid().is_some_and(|cuboid| {
                                    over_one_side(cuboid.inner_shape.half_extents, corners)
                                }))
                        {
                            continue;
                        }
                        if self.planes.iter().any(|&(n, top)| {
                            let limit = top + s.radius + ROUNDING;
                            corners.iter().all(|&p| n.dot(p) > limit)
                        }) {
                            continue;
                        }
                        let tri = Triangle::new(a, b, c);
                        if let Ok(Some(hit)) =
                            contact(&Pose::IDENTITY, &tri, &local_pose, shape, s.radius)
                            && hit.normal2.dot(tri.scaled_normal()) < 0.
                            && let Some(site) = Site::triangle(face, &tri, hit.point1)
                        {
                            add(site, hit.normal2, hit.dist);
                        }
                    }
                }
            }
        }
    }
    pub fn report(&self, f: &mut Factory, s: &Shell, h: f32) {
        for c in &self.rows {
            let impulse = c.correction.dot(c.normal) * s.particle_mass() / h;
            if impulse > 0. {
                f.parcels.record(s.body, c.other, c.normal * impulse);
            }
        }
    }

    pub fn solve(&mut self, f: &mut Factory, s: &mut Shell, h: f32) {
        let particle_mass = s.particle_mass();
        for c in &mut self.rows {
            let moved = c.site.at(&s.points) - c.site.at(&s.prev);
            let n = c.normal;
            let mut gap = c.gap + n.dot(moved);
            let mut slip = moved - c.travel;
            let mut weight = c.site.weights.dot(c.light);
            if let Some(other) = c.dynamic {
                let rb = &f.world.bodies[other];
                let travel = rb.velocity_at_point(c.point) * h;
                gap -= n.dot(travel + c.travel);
                slip -= travel;

                let arm = (c.point - rb.center_of_mass()).cross(n);
                weight += particle_mass
                    * (rb.props.inv_mass * n.length_squared()
                        + arm.dot(rb.inverse_inertia() * arm));
            }
            let delta = project(&mut c.correction, n, weight, gap, slip, c.grip);
            c.site.apply(&mut s.points, delta, c.light);
            if let Some(other) = c.dynamic
                && delta != Vector::ZERO
            {
                let body = &mut f.world.bodies[other];
                let impulse = delta * (-particle_mass / h);
                body.impulse(impulse, (c.point - body.center_of_mass()).cross(impulse));
            }
        }
    }
}

#[inline]
pub(super) fn project(
    correction: &mut Vector,
    n: Vector,
    weight: f32,
    gap: f32,
    slip: Vector,
    grip: f32,
) -> Vector {
    let normal = (correction.dot(n) - gap / weight).max(0.);
    let tangent = *correction - slip / weight;
    let tangent = tangent - n * n.dot(tangent);
    let limit = grip * normal;
    let friction = if tangent.length_squared() > limit * limit {
        tangent.normalize() * limit
    } else {
        tangent
    };
    let next = n * normal + friction;
    let delta = next - *correction;
    *correction = next;
    delta
}
