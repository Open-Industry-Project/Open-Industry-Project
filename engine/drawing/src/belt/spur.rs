//! Each spur strip runs between two splayed faces. Its fabric shares two
//! templates with the other strips. The metal sides belong to the gap filler.
use super::{Belt, Error, Mesh, PI, Pair, Part, cos, sin, strip};
use crate::math::{max, min};

const WRAP: usize = 16;
const RING: usize = 2 * (WRAP + 1);
const INSET: f64 = 0.005;

fn prism(back: Pair, front: Pair, z: f64, top: f64, bottom: f64) -> Result<Mesh, Error> {
    let corners = |y| {
        [
            [back[0], y, -z],
            [back[1], y, z],
            [front[1], y, z],
            [front[0], y, -z],
        ]
    };
    let [a, b, c, d] = corners(top);
    let [e, f, g, h] = corners(bottom);
    let mut mesh = Mesh::default();
    // Separate vertices at each edge keep the metal faces flat.
    for face in [
        [a, b, c, d],
        [e, h, g, f],
        [a, d, h, e],
        [b, f, g, c],
        [a, e, f, b],
        [d, c, g, h],
    ] {
        let i = mesh.count() as u32;
        for p in face {
            mesh.vertex(p, p[0], p[2])?;
        }
        mesh.face(&[i, i + 1, i + 2, i + 3])?;
    }
    Ok(mesh)
}

fn plate(mesh: &mut Mesh, z: f64, back: f64, front: f64, height: f64) -> Result<(), Error> {
    let a = mesh.vertex([back, 0., z], 0., 0.)?;
    let b = mesh.vertex([front, 0., z], front - back, 0.)?;
    let c = mesh.vertex([front, -height, z], front - back, height)?;
    let d = mesh.vertex([back, -height, z], 0., height)?;
    if z < 0. {
        mesh.face(&[a, b, c, d])
    } else {
        mesh.face(&[a, d, c, b])
    }
}

fn cap(
    mesh: &mut Mesh,
    arc: &[Pair; WRAP + 1],
    [tail, head]: Pair,
    r: f64,
    z: f64,
    right: bool,
) -> Result<(), Error> {
    let center = mesh.vertex([(tail + head) / 2., -r, z], 0.5, 0.5)?;
    // Clockwise from the underside of the tail, including both tangents.
    for &[x, y] in arc.iter().rev() {
        mesh.vertex([tail - x, y, z], tail - x, y)?;
    }
    for &[x, y] in arc {
        mesh.vertex([head + x, y, z], head + x, y)?;
    }
    let end = mesh.count() as u32;
    for a in center + 1..end {
        let b = if a + 1 == end { center + 1 } else { a + 1 };
        if right {
            mesh.face(&[center, b, a])?;
        } else {
            mesh.face(&[center, a, b])?;
        }
    }
    Ok(())
}

pub(super) fn bed(
    b: &Belt,
    length: f64,
    tf: f64,
    tb: f64,
    strips: usize,
) -> Result<Vec<Part>, Error> {
    if strips == 0 || length <= 0. || ![length, tf, tb].iter().all(|x| x.is_finite()) {
        return Err(Error::Dimensions);
    }
    b.charge(strips)?;
    b.charge(WRAP + 3)?;
    let r = b.h / 2.;
    let width = 2. * b.hw;
    let pitch = width / strips as f64;
    let front = |z: f64| length / 2. + tf * z;
    let back = |z: f64| -length / 2. + tb * z;
    let mut band = Part::new(1, Mesh::default());
    let mut wrap = Part::new(1, Mesh::default());
    strip(&mut band.mesh, [0.; 3], 1., 0.)?;
    strip(&mut band.mesh, [1., 0., 0.], 1., 1.)?;
    for i in 0..=WRAP {
        let a = i as f64 * PI / WRAP as f64;
        let t = PI / 2. - a;
        strip(&mut wrap.mesh, [cos(t) * r, sin(t) * r - r, 0.], 1., r * a)?;
    }
    let arc = std::array::from_fn(|i| {
        let a = PI * i as f64 / WRAP as f64;
        [sin(a) * r, -r + cos(a) * r]
    });
    let z = max(b.hw - 0.002, 0.005);
    let slope = max(tf.abs(), tb.abs());
    let top = -max(0.001, (0.05 / (1. + slope * slope).sqrt()) / cos(PI / 3.));
    // The fill reaches the strip tips unless it would overlap a merged rail.
    let shift = if b.cuts.iter().any(|row| row[0] > 0.) {
        0.
    } else {
        b.hw / strips as f64 * tf.abs()
    };
    let mut fill = prism(
        [back(-z) + r, back(z) + r],
        [front(-z) + shift, front(z) + shift],
        z,
        top,
        -0.005 - b.h,
    )?;
    let reverse = Some([0., 0., 1., 0.]);
    let u = PI * r;
    for i in 0..strips {
        let center = -b.hw + pitch * (i as f64 + 0.5);
        let (start, end) = (back(center), front(center));
        let left = center - pitch / 2. + INSET;
        let right = center + pitch / 2. - INSET;
        if end - start < 2. * r + 0.01 || right - left < 1e-4 {
            continue;
        }
        let tail = start + r;
        let head = max(end - r, tail);
        let run = head - tail;
        let mid = (left + right) / 2.;
        let hz = (right - left) / 2.;
        let unit = if b.metric { 1. } else { width };
        let dv = (right - left) / unit;
        let v = (left + b.hw) / unit;

        // Fabric U starts under the tail and follows the whole loop.
        wrap.band([tail, -b.h, mid], reverse, [1., 1., hz], [1., 0., dv, v])?;
        band.band([tail, 0., mid], None, [run, 1., hz], [run, u, dv, v])?;
        wrap.band([head, 0., mid], None, [1., 1., hz], [1., u + run, dv, v])?;
        band.band(
            [head, -b.h, mid],
            reverse,
            [run, 1., hz],
            [run, 2. * u + run, dv, v],
        )?;

        b.charge(RING + 1)?;
        for (outer, positive, side) in [(i == 0, false, left), (i + 1 == strips, true, right)] {
            if outer {
                // Clip at the rail itself so a splayed plate cannot protrude.
                let edge = b.hw + INSET;
                let z = if positive { edge } else { -edge };
                plate(&mut fill, z, max(start, back(z)), min(end, front(z)), b.h)?;
            } else {
                b.charge(2 * (RING + 1))?;
                cap(&mut fill, &arc, [tail, head], r, side, positive)?;
            }
        }
    }
    Ok(vec![band, wrap, Part::new(10, fill)])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn belt() -> Belt<'static> {
        Belt::read(
            &[
                2., 0.2, 0.15, 0.75, 0., 3., 1., 0., 2., 0., 0., 0., 0., 0., 0., 0.,
            ],
            18,
        )
        .unwrap()
    }

    #[test]
    fn front_merge_retracts_only_the_fill_under_the_steps() {
        let mut b = belt();
        let free = bed(&b, 3., 1., 0., 2).unwrap();
        b.cuts = &[[1., 0., 1.]];
        let merged = bed(&b, 3., 1., 0., 2).unwrap();
        let a = &free[2].mesh.positions;
        let m = &merged[2].mesh.positions;
        assert_eq!(m[6], 1.5 + (b.hw - 0.002));
        assert_eq!(a[6], m[6] + 0.5);
        // The plate on the left rail ends at its own splay face.
        assert_eq!(m[25 * 3], 1.5 - (b.hw + INSET));
        assert_eq!(a[24 * 3..], m[24 * 3..]);
    }

    #[test]
    fn strips_that_cannot_fit_both_noses_still_use_the_work_budget() {
        let b = belt();
        let parts = bed(&b, 0.1, 0., 0., 2).unwrap();
        assert_eq!((parts[0].instances, parts[1].instances), (0, 0));
        assert_eq!(parts[2].mesh.count(), 24);
        assert!(matches!(
            bed(&b, 0.1, 0., 0., usize::MAX),
            Err(Error::Steps)
        ));
    }
}
