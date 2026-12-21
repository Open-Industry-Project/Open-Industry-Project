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
    let mut pts = [Vector::ZERO; 8];
    let mut tmp = [Vector::ZERO; 8];
    let mut len = 4;
    pts[..4].copy_from_slice(&[mid - u - v, mid + u - v, mid + u + v, mid - u + v]);
    for j in [(i + 1) % 3, (i + 2) % 3] {
        let extent = u[j].abs() + v[j].abs();
        if mid[j].abs() + extent <= plate[j] {
            continue;
        }
        if mid[j].abs() - extent >= plate[j] - 0.0001 {
            return None;
        }
        let m = clip(&pts[..len], &mut tmp, j, plate[j], 1.)?;
        len = clip(&tmp[..m], &mut pts, j, plate[j], -1.)?;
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
    fn partial_footprint_respects_the_inner_edges_and_rejects_a_glancing_corner() {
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
            assert!(p.position.x.abs() <= 0.5 && p.position.z.abs() <= 0.5);
            assert!(p.gap.abs() <= 1e-7);
        }
        let seam = contact(0.7, 0.18, 0.).unwrap();
        assert_eq!(seam.len, 4);
        for p in &seam.points[..seam.len] {
            assert!((p.position.x - 0.25).abs() < 1e-6 || p.position.x == 0.5);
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
            let height = support.y + rim + round + (rot.inverse() * n).abs().dot(half) + expected;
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
            assert!((deepest - expected).abs() < 0.000003);
            for hit in sites {
                let a = base.inverse_transform_point(hit.position - normal * (hit.gap * 0.5 + rim));
                let b = product
                    .inverse_transform_point(hit.position + normal * (hit.gap * 0.5 + round));
                assert!((a.abs() - support).max_element() < 0.000003);
                assert!((b.abs() - half).max_element() < 0.000003);
                assert!((a.y * sign - support.y).abs() < 0.000003);
                assert!((b.y * sign + half.y).abs() < 0.000003);
            }
        }
        assert!(accepted > 2000);
    }
}
