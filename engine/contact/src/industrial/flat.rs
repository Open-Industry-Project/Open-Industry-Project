//! Clip a rounded box's core face to a support plate. Each corner retains
//! its own gap. A rounded edge outside both flat faces needs a shape query.
use super::*;

pub(super) struct Face {
    pub normal: Vector,
    pub points: [Contact; 8],
    pub len: usize,
}

pub(super) fn pair(a: &Surface, b: &Surface) -> Option<Face> {
    let ca = a.shape().as_round_cuboid()?;
    let cb = b.shape().as_round_cuboid()?;
    let ha = ca.inner_shape.half_extents;
    let hb = cb.inner_shape.half_extents;
    let ra = ca.border_radius;
    let rb = cb.border_radius;
    if ha.length_squared() >= hb.length_squared() {
        plate(*a.position(), ha, ra, *b.position(), hb, rb)
    } else {
        let mut face = plate(*b.position(), hb, rb, *a.position(), ha, ra)?;
        face.normal = -face.normal;
        Some(face)
    }
}

fn plate(
    base: Pose,
    plate: Vector,
    rim: f32,
    product: Pose,
    half: Vector,
    round: f32,
) -> Option<Face> {
    let rel = base.inv_mul(&product);
    let center = rel.translation;
    let outside = center.abs() - plate;
    // A load may overhang farther sideways than its height above the bed.
    // Compare separation of the faces along each axis, including both extents.
    let axes = std::array::from_fn::<_, 3, _>(|j| rel.rotation * (Vector::AXES[j] * half[j]));
    let span = axes[0].abs() + axes[1].abs() + axes[2].abs();
    let i = (outside - span).max_position();
    let sign = center[i].signum();
    let normal = Vector::AXES[i] * sign;
    let inv = rel.rotation.inverse();
    let facing = inv * normal;
    let k = facing.abs().max_position();
    if facing[k].abs() < 0.999 {
        return None;
    }
    let gap = outside[i] - facing.abs().dot(half) - rim - round;
    if !(-0.003..=0.001).contains(&gap) {
        return None;
    }
    let mid = center - axes[k] * facing[k].signum();
    let u = axes[(k + 1) % 3];
    let v = axes[(k + 2) % 3];
    // The flat cores must overlap, so a rounded edge still rides up a small
    // step. Bearing then reaches the authored edges of both boxes. Bearing on
    // the cores alone tips a tall carton about 20% too early.
    for j in [(i + 1) % 3, (i + 2) % 3] {
        if mid[j].abs() - u[j].abs() - v[j].abs() >= plate[j] - 0.0001 {
            return None;
        }
    }
    let widen = |axis: Vector, j: usize| axis + rel.rotation * (Vector::AXES[j] * round);
    let (u, v) = (widen(u, (k + 1) % 3), widen(v, (k + 2) % 3));
    let edge = plate + Vector::splat(rim);
    let mut pts = [Vector::ZERO; 8];
    let mut tmp = [Vector::ZERO; 8];
    let mut len = 4;
    pts[..4].copy_from_slice(&[mid - u - v, mid + u - v, mid + u + v, mid - u + v]);
    for j in [(i + 1) % 3, (i + 2) % 3] {
        let extent = u[j].abs() + v[j].abs();
        if mid[j].abs() + extent <= edge[j] {
            continue;
        }
        let m = clip(&pts[..len], &mut tmp, j, edge[j], 1.)?;
        len = clip(&tmp[..m], &mut pts, j, edge[j], -1.)?;
        if len < 3 {
            return None;
        }
    }
    let mut points = [Contact::default(); 8];
    let mut nearest = f32::INFINITY;
    for (hit, &p) in points.iter_mut().zip(&pts[..len]) {
        let d = p[i] * sign - plate[i] - rim - round;
        nearest = nearest.min(d);
        *hit = Contact {
            position: base.transform_point(p - normal * (round + 0.5 * d)),
            gap: d,
        };
    }
    // A separating axis is only a lower bound on the distance. It must
    // be attained by a point on the shared footprint.
    if nearest > gap + 0.000001 {
        return None;
    }
    Some(Face {
        normal: base.rotation * normal,
        points,
        len,
    })
}

// A lip lower than this passes under the rounded edge of a load.
const LIP: f32 = 0.003;
// Depth of the part of a face that is measured against the lip.
const STRIP: f32 = 0.01;

struct Square {
    pose: Pose,
    axes: [Vector; 3],
    half: Vector,
    radius: f32,
}

impl Square {
    fn new((pose, shape): (Pose, &dyn Shape)) -> Option<Self> {
        let s = shape.as_round_cuboid()?;
        Some(Self {
            pose,
            axes: Vector::AXES.map(|x| pose.rotation * x),
            half: s.inner_shape.half_extents + Vector::splat(s.border_radius),
            radius: s.border_radius,
        })
    }
    fn reach(&self, n: Vector) -> f32 {
        (0..3)
            .map(|i| self.axes[i].dot(n).abs() * self.half[i])
            .sum()
    }
}

/// Two boxes that meet beside their flat cores. The rounding would turn any
/// step up to its radius into a ramp, so a load would climb a ledge that
/// stops its square edge. Find the authored faces that meet first and give
/// their contact. `motion` is the velocity of A relative to B and `turn` the
/// distance a corner can move in the step by rotation alone.
pub(super) fn meet(
    a: (Pose, &dyn Shape),
    b: (Pose, &dyn Shape),
    motion: Vector,
    turn: f32,
    dt: f32,
) -> Option<Face> {
    let (a, b) = (Square::new(a)?, Square::new(b)?);
    let between = b.pose.translation - a.pose.translation;
    let mut normals = [Vector::ZERO; 6];
    let mut time = 0_f32;
    for (normal, &axis) in normals.iter_mut().zip(a.axes.iter().chain(&b.axes)) {
        let n = axis * between.dot(axis).signum();
        let gap = between.dot(n) - a.reach(n) - b.reach(n);
        let speed = motion.dot(n);
        if gap > 0. {
            time = time.max(if speed * dt > gap {
                gap / speed
            } else if gap <= 0.001 + turn {
                dt
            } else {
                return None;
            });
        }
        *normal = n;
    }
    // Of the faces that overlap by then, the pair that closed last.
    let mut best: Option<(f32, f32, Face)> = None;
    for (i, &normal) in normals.iter().enumerate() {
        let (base, other, out) = if i < 3 {
            (&a, &b, normal)
        } else {
            (&b, &a, -normal)
        };
        let shift = motion * time * if i < 3 { -1. } else { 1. };
        let Some((face, near, width)) = patch(base, other, i % 3, out, shift) else {
            continue;
        };
        let depth = motion.dot(normal) * time - near;
        if best.as_ref().is_none_or(|(d, ..)| depth < d - 1e-5) {
            best = Some((depth, width, Face { normal, ..face }));
        }
    }
    // A face that carries a load keeps its rounded edge, which takes the load
    // over the crest between two beds.
    best.and_then(|(_, width, face)| {
        (width > 0. && face.normal.y.abs() < std::f32::consts::FRAC_1_SQRT_2).then_some(face)
    })
}

// The face of `other` opposite face `i` of `base`, cut to that face as they
// will be when they touch. Gives the nearest gap now, and by how much the
// narrow side of the overlap exceeds a lip that a load passes over.
fn patch(
    base: &Square,
    other: &Square,
    i: usize,
    out: Vector,
    shift: Vector,
) -> Option<(Face, f32, f32)> {
    let facing = |k: usize| other.axes[k].dot(out).abs();
    let k = (0..3)
        .max_by(|&i, &j| facing(i).total_cmp(&facing(j)))
        .unwrap();
    let toward = -other.axes[k].dot(out).signum();
    let inv = base.pose.rotation.inverse();
    let axis = |j: usize| inv * (other.axes[j] * other.half[j]);
    let mid = inv * (other.pose.translation - base.pose.translation + shift) + axis(k) * toward;
    let (u, v) = (axis((k + 1) % 3), axis((k + 2) % 3));
    let mut pts = [Vector::ZERO; 8];
    let mut tmp = [Vector::ZERO; 8];
    pts[..4].copy_from_slice(&[mid - u - v, mid + u - v, mid + u + v, mid - u + v]);
    let mut len = 4;
    let mut width = f32::INFINITY;
    for j in [(i + 1) % 3, (i + 2) % 3] {
        let m = clip(&pts[..len], &mut tmp, j, base.half[j], 1.)?;
        len = clip(&tmp[..m], &mut pts, j, base.half[j], -1.)?;
        if len < 3 {
            return None;
        }
    }
    let (facing, shift) = (inv * out, inv * shift);
    // A far part of a turned face says nothing about the edge that touches.
    let first = pts[..len]
        .iter()
        .map(|p| p.dot(facing))
        .fold(f32::MAX, f32::min);
    let strip = clip(&pts[..len], &mut tmp, i, first + STRIP, facing[i].signum())?;
    for j in [(i + 1) % 3, (i + 2) % 3] {
        let (lo, hi) = tmp[..strip]
            .iter()
            .fold((f32::MAX, f32::MIN), |(lo, hi), p| {
                (lo.min(p[j]), hi.max(p[j]))
            });
        // A tilted rounded edge bears inside its square outline.
        let c = other
            .axes
            .iter()
            .map(|x| x.dot(base.axes[j]).abs())
            .fold(0., f32::max)
            .min(1.);
        let inset = (base.radius + other.radius) * (c + (1. - c * c).sqrt() - 1.);
        width = width.min(hi - lo - LIP - inset);
    }
    let mut points = [Contact::default(); 8];
    let mut near = f32::INFINITY;
    for (hit, &p) in points.iter_mut().zip(&pts[..len]) {
        let gap = (p - shift).dot(facing) - base.half[i];
        near = near.min(gap);
        *hit = Contact {
            position: base
                .pose
                .transform_point(p - facing * (0.5 * gap + shift.dot(facing))),
            gap,
        };
    }
    Some((
        Face {
            normal: out,
            points,
            len,
        },
        near,
        width,
    ))
}

// A convex quadrilateral cut by four half planes has at most eight vertices.
fn clip(
    points: &[Vector],
    out: &mut [Vector; 8],
    axis: usize,
    extent: f32,
    sign: f32,
) -> Option<usize> {
    let mut prev = *points.last()?;
    let mut last = sign * prev[axis] - extent;
    let mut n = 0;
    for &p in points {
        let d = sign * p[axis] - extent;
        if d * last < 0. {
            let mut cross = prev + (p - prev) * (last / (last - d));
            cross[axis] = sign * extent;
            *out.get_mut(n)? = cross;
            n += 1;
        }
        if d <= 0. {
            *out.get_mut(n)? = p;
            n += 1;
        }
        prev = p;
        last = d;
    }
    Some(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_footprint_reaches_the_authored_edges_and_rejects_a_glancing_corner() {
        let base = Vector::new(0.5, 0.05, 0.5);
        let product = Vector::new(0.45, 0.1, 0.45);
        let contact = |x, y, yaw| {
            plate(
                Pose::IDENTITY,
                base,
                0.01,
                Pose::from_parts(Vector::new(x, y, 0.), Rotation::from_rotation_y(yaw)),
                product,
                0.02,
            )
        };
        let rotated = contact(0., 0.18, std::f32::consts::FRAC_PI_4).unwrap();
        assert_eq!(rotated.len, 8);
        for p in rotated.points {
            assert!(p.position.x.abs() <= 0.510001 && p.position.z.abs() <= 0.510001);
            assert!(p.gap.abs() <= 1e-7);
        }
        let seam = contact(0.7, 0.18, 0.).unwrap();
        assert_eq!(seam.len, 4);
        for p in &seam.points[..seam.len] {
            // The carton's edge at 0.23 and the plate's at 0.51.
            assert!((p.position.x - 0.23).abs() < 1e-6 || (p.position.x - 0.51).abs() < 1e-6);
        }
        assert!(contact(0.951, 0.18, 0.).is_none());
        assert!(contact(0., 0.19, 0.).is_none());
        assert!(contact(0., 0.15, 0.).is_none());
    }

    #[test]
    fn rotated_plates_preserve_the_gaps_of_tilted_cartons() {
        let mut seed = 7291u32;
        let mut next = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as f32 * (1. / 16777216.)
        };
        let mut accepted = 0;
        for i in 0..4096 {
            let support = Vector::new(0.2 + next(), 0.04, 0.3 + next());
            let half = Vector::new(0.05 + next() * 0.22, 0.15, 0.06 + next() * 0.14);
            let (rim, round) = (0.005 + 0.01 * next(), 0.005 + 0.015 * next());
            let base = Pose::from_parts(
                Vector::new(next(), next(), next()),
                Rotation::from_scaled_axis(Vector::new(next(), next(), next()) * 3.),
            );
            let sign = if i % 2 == 0 { 1. } else { -1. };
            let n = Vector::Y * sign;
            let rot =
                Rotation::from_rotation_y(next() * 6.) * Rotation::from_rotation_x(next() * 0.03);
            let expected = next() * 0.003 - 0.0022;
            let lateral = Vector::new(round, 0., round);
            let height =
                support.y + rim + round + (rot.inverse() * n).abs().dot(half + lateral) + expected;
            let product = base
                * Pose::from_parts(
                    Vector::new(
                        (next() - 0.5) * support.x * 1.8,
                        height * sign,
                        (next() - 0.5) * support.z * 1.8,
                    ),
                    rot,
                );
            let Some(face) = plate(base, support, rim, product, half, round) else {
                continue;
            };
            accepted += 1;
            let normal = base.rotation * n;
            assert!(normal.dot(face.normal) > 0.99999);
            let sites = &face.points[..face.len];
            let deepest = sites.iter().map(|p| p.gap).fold(f32::INFINITY, f32::min);
            // A corner beyond the plate is clipped, so the footprint is higher.
            assert!(deepest > expected - 0.000003 && deepest < expected + round * 0.05);
            for hit in sites {
                let a = base.inverse_transform_point(hit.position - normal * (hit.gap * 0.5 + rim));
                let b = product
                    .inverse_transform_point(hit.position + normal * (hit.gap * 0.5 + round));
                assert!((a.abs() - support - Vector::splat(rim)).max_element() < 0.000003);
                assert!((b.abs() - half - lateral).max_element() < 0.000003);
                assert!((a.y * sign - support.y).abs() < 0.000003);
                assert!((b.y * sign + half.y).abs() < 0.000003);
            }
        }
        assert!(accepted > 2000);
    }
}
