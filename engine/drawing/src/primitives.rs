use crate::math::{cos, hypot, max, min, sin};
use crate::mesh::{Error, MAX_VERTICES, Mesh};
use std::f64::consts::TAU;

type Point = [f64; 3];

fn bounds(size: Point, center: Point) -> [[f64; 2]; 3] {
    [0, 1, 2].map(|k| [center[k] - size[k] / 2., center[k] + size[k] / 2.])
}

pub(crate) fn add_box(mesh: &mut Mesh, size: Point, center: Point) -> Result<(), Error> {
    if mesh.count() + 24 > MAX_VERTICES {
        return Err(Error::Vertices(mesh.count() + 24));
    }
    mesh.positions.reserve(72);
    mesh.uvs.reserve(48);
    mesh.indices.reserve(36);
    let [x, y, z] = bounds(size, center);
    // Bits 0, 1 and 2 select the high X, Y and Z corners. Each face has its own UVs.
    for face in [
        [5, 1, 3, 7],
        [0, 4, 6, 2],
        [6, 7, 3, 2],
        [0, 1, 5, 4],
        [4, 5, 7, 6],
        [1, 0, 2, 3],
    ] {
        let base = mesh.count() as u32;
        let uv = [[0., 0.], [1., 0.], [1., 1.], [0., 1.]];
        for (i, [u, v]) in face.into_iter().zip(uv) {
            mesh.vertex([x[i & 1], y[(i >> 1) & 1], z[i >> 2]], u, v)?;
        }
        mesh.indices
            .extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
    }
    Ok(())
}

pub(crate) fn newell(points: &[Point]) -> Point {
    let mut n = [0.; 3];
    for i in 0..points.len() {
        let a = points[i];
        let b = points[(i + 1) % points.len()];
        n[0] += (a[1] - b[1]) * (a[2] + b[2]);
        n[1] += (a[2] - b[2]) * (a[0] + b[0]);
        n[2] += (a[0] - b[0]) * (a[1] + b[1]);
    }
    n
}

pub(crate) fn dot(a: Point, b: Point) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

// Flat faces own their vertices. Reverse the triangle fan when the walk faces inward.
pub(crate) fn polygon(
    mesh: &mut Mesh,
    points: &[Point],
    outward: Point,
    uv: Option<[usize; 2]>,
) -> Result<(), Error> {
    let n = newell(points);
    if dot(n, n) < 1e-24 {
        return Ok(());
    }
    let base = mesh.count() as u32;
    for &p in points {
        let [u, v] = uv.map_or([0., 0.], |[a, b]| [p[a], p[b]]);
        mesh.vertex(p, u, v)?;
    }
    let last = base + points.len() as u32 - 1;
    let reverse = dot(n, outward) < 0.;
    for i in 1..points.len() as u32 - 1 {
        let triangle = if reverse {
            [last, last - i, last - i - 1]
        } else {
            [base, base + i, base + i + 1]
        };
        mesh.indices.extend_from_slice(&triangle);
    }
    Ok(())
}

pub(crate) fn bevel_box(
    mesh: &mut Mesh,
    size: Point,
    center: Point,
    bevel: f64,
    square: u32,
) -> Result<(), Error> {
    let limits = bounds(size, center);
    let b = max(0., size.into_iter().fold(bevel, |r, s| min(r, s / 2.)));
    let beveled = |axis: usize, side: usize| square & (1 << (2 * axis + side)) == 0;
    let corner = |axis: usize, sides: [usize; 3]| {
        [0, 1, 2].map(|k| {
            let e = limits[k][sides[k]];
            if k == axis || !beveled(axis, sides[axis]) || !beveled(k, sides[k]) {
                e
            } else if sides[k] == 0 {
                e + b
            } else {
                e - b
            }
        })
    };
    let mut face = |points: &[Point], uv| {
        let mut out = [0.; 3];
        for p in points {
            for k in 0..3 {
                out[k] += (p[k] - center[k]) / points.len() as f64;
            }
        }
        polygon(mesh, points, out, uv)
    };
    for a in 0..3 {
        let c = (a + 1) % 3;
        let d = (a + 2) % 3;
        for sa in 0..2 {
            let sides = |sc, sd| {
                let mut s = [0; 3];
                s[a] = sa;
                s[c] = sc;
                s[d] = sd;
                s
            };
            let mut points = [[0.; 3]; 8];
            let mut n = 0;
            for [sc, sd] in [[0, 0], [1, 0], [1, 1], [0, 1]] {
                let s = sides(sc, sd);
                // The bevel between two neighbours cuts a notch in a square face.
                if !beveled(a, sa) && beveled(c, sc) && beveled(d, sd) && b > 0. {
                    let [first, second] = if sc == sd { [c, d] } else { [d, c] };
                    points[n] = corner(first, s);
                    n += 1;
                    points[n] = corner(second, s);
                } else {
                    points[n] = corner(a, s);
                }
                n += 1;
            }
            face(&points[..n], Some([c, d]))?;
            for sc in 0..2 {
                let lo = sides(sc, 0);
                let hi = sides(sc, 1);
                face(
                    &[corner(a, lo), corner(a, hi), corner(c, hi), corner(c, lo)],
                    None,
                )?;
            }
        }
    }
    for i in 0..8 {
        let s = [i & 1, (i >> 1) & 1, i >> 2];
        if (0..3).all(|k| beveled(k, s[k])) {
            face(&[corner(0, s), corner(1, s), corner(2, s)], None)?;
        }
    }
    Ok(())
}

fn axial(axis: usize, h: f64, u: f64, v: f64) -> Point {
    match axis {
        0 => [h, u, v],
        1 => [u, h, v],
        _ => [u, v, h],
    }
}

pub(crate) fn lathe(
    mesh: &mut Mesh,
    profile: &[[f64; 2]],
    axis: usize,
    segments: usize,
    smooth: bool,
    start: f64,
    center: Point,
) -> Result<(), Error> {
    let n = segments.max(3);
    if axis > 2 {
        return Err(Error::Invalid);
    }
    if profile.len() < 2 {
        return Ok(());
    }
    if n > MAX_VERTICES {
        return Err(Error::Vertices(n));
    }
    // Plan the output while measuring the profile. A flat cap needs one ring,
    // a smooth band two, and a flat band three or four vertices per facet.
    let (mut total, mut vertices, mut indices) = (0., 0, 0);
    for p in profile.windows(2) {
        let (r0, r1) = (p[0][0], p[1][0]);
        let dh = p[1][1] - p[0][1];
        let length = hypot(r1 - r0, dh);
        total += length;
        if length < 1e-12 || (r0 <= 0. && r1 <= 0.) {
            continue;
        }
        let tip = r0 <= 0. || r1 <= 0.;
        vertices += if tip && dh.abs() < 1e-12 {
            1
        } else if smooth {
            2
        } else if tip {
            3
        } else {
            4
        };
        indices += if tip { 3 } else { 6 };
    }
    if vertices == 0 {
        return Ok(());
    }
    if vertices <= (MAX_VERTICES - mesh.count()) / n {
        mesh.positions.reserve(3 * vertices * n);
        mesh.uvs.reserve(2 * vertices * n);
        mesh.indices.reserve(indices * n);
    }
    // Every band shares the ring angles. Smooth bands need just the first
    // facet's midpoint to determine winding.
    let mids = if smooth { 1 } else { n };
    let angles: Vec<_> = (0..n + mids)
        .map(|k| {
            let phase = if k < n {
                k as f64
            } else {
                (k - n) as f64 + 0.5
            };
            let angle = start + phase * TAU / n as f64;
            [cos(angle), sin(angle)]
        })
        .collect();
    let (ring, midpoints) = angles.split_at(n);
    let place = |[r, h]: [f64; 2], k: usize| {
        let [u, v] = ring[if k == n { 0 } else { k }];
        let [x, y, z] = axial(axis, h, r * u, r * v);
        [center[0] + x, center[1] + y, center[2] + z]
    };
    let mut run = 0.;
    let mut remaining = crate::MAX_STEPS as usize;
    let mut cap = Vec::new();
    for p in profile.windows(2) {
        let [[r0, h0], [r1, h1]] = [p[0], p[1]];
        let (dr, dh) = (r1 - r0, h1 - h0);
        let length = hypot(dr, dh);
        let v0 = if total > 0. { run / total } else { 0. };
        run += length;
        let v1 = if total > 0. { run / total } else { 0. };
        if length < 1e-12 || (r0 <= 0. && r1 <= 0.) {
            continue;
        }
        // Collapsed flat faces consume work even when they emit no vertices.
        remaining = remaining.checked_sub(n).ok_or(Error::Steps)?;
        let (nr, nh) = (dh / length, -dr / length);
        if (r0 <= 0. || r1 <= 0.) && dh.abs() < 1e-12 {
            let end = if r0 > 0. { p[0] } else { p[1] };
            cap.clear();
            cap.extend((0..n).map(|k| place(end, k)));
            polygon(mesh, &cap, axial(axis, nh, 0., 0.), None)?;
            continue;
        }
        let facet = |k: usize| {
            let a = place(p[0], k);
            let b = place(p[0], k + 1);
            let c = place(p[1], k + 1);
            let d = place(p[1], k);
            let (points, count) = if r0 <= 0. {
                ([a, c, d, d], 3)
            } else {
                ([a, b, c, d], if r1 <= 0. { 3 } else { 4 })
            };
            let [u, v] = midpoints[k];
            (points, count, axial(axis, nh, nr * u, nr * v))
        };
        if smooth {
            if 2 * n > MAX_VERTICES - mesh.count() {
                return Err(Error::Vertices(MAX_VERTICES + 1));
            }
            let base = mesh.count() as u32;
            for k in 0..n {
                let u = k as f64 / n as f64;
                mesh.positions.extend(place(p[0], k));
                mesh.positions.extend(place(p[1], k));
                mesh.uvs.extend([u, v0, u, v1]);
            }
            let (points, count, outward) = facet(0);
            let forward = dot(newell(&points[..count]), outward) >= 0.;
            let mut triangle = |a, b, c| {
                let ids = if forward { [a, b, c] } else { [a, c, b] };
                mesh.indices.extend_from_slice(&ids);
            };
            for k in 0..n {
                let a = base + 2 * k as u32;
                let b = if k + 1 == n { base } else { a + 2 };
                if r0 > 0. {
                    triangle(a, b, b + 1);
                }
                if r1 > 0. {
                    triangle(a, b + 1, a + 1);
                }
            }
        } else {
            for k in 0..n {
                let (points, count, outward) = facet(k);
                polygon(mesh, &points[..count], outward, None)?;
            }
        }
    }
    Ok(())
}

pub(crate) fn cylinder(
    mesh: &mut Mesh,
    radius: f64,
    height: f64,
    center: Point,
    axis: usize,
    segments: usize,
) -> Result<(), Error> {
    let h = height / 2.;
    let profile = [[0., -h], [radius, -h], [radius, h], [0., h]];
    lathe(mesh, &profile, axis, segments, true, 0., center)
}

fn normalize(q: [f64; 4]) -> [f64; 4] {
    // Match the compensated sum in four-argument Math.hypot.
    let scale = q.into_iter().map(f64::abs).fold(0., max);
    if scale == 0. {
        return q;
    }
    let mut sum = 0.;
    let mut error = 0.;
    for x in q {
        let v = x / scale;
        let term = v * v - error;
        let next = sum + term;
        error = (next - sum) - term;
        sum = next;
    }
    let length = scale * sum.sqrt();
    q.map(|x| x / length)
}

pub(crate) fn transform(
    positions: &mut [f64],
    scale: Point,
    rotation: Option<[f64; 4]>,
    translation: Point,
) {
    let [qx, qy, qz, qw] = rotation.map_or([0., 0., 0., 1.], normalize);
    for p in positions.as_chunks_mut::<3>().0 {
        let x = p[0] * scale[0];
        let y = p[1] * scale[1];
        let z = p[2] * scale[2];
        let cx = qy * z - qz * y;
        let cy = qz * x - qx * z;
        let cz = qx * y - qy * x;
        p[0] = x + 2. * (qw * cx + qy * cz - qz * cy) + translation[0];
        p[1] = y + 2. * (qw * cy + qz * cx - qx * cz) + translation[1];
        p[2] = z + 2. * (qw * cz + qx * cy - qy * cx) + translation[2];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flat_faces_keep_separate_uvs_and_append_to_an_existing_mesh() {
        let mut m = Mesh::default();
        let size = [2., 4., 6.];
        let center = [1., 2., 3.];
        add_box(&mut m, size, center).unwrap();
        assert_eq!(m.count(), 24);
        assert_eq!(&m.positions[..6], &[2., 0., 6., 2., 0., 0.]);
        assert_eq!(&m.uvs[..8], &[0., 0., 1., 0., 1., 1., 0., 1.]);
        assert_eq!(&m.indices[30..], &[20, 21, 22, 20, 22, 23]);

        // The square X- face has eight corners where the adjoining bevels meet it.
        bevel_box(&mut m, size, center, 0.25, 1).unwrap();
        assert_eq!(m.count(), 24 + 72);
        assert_eq!(&m.uvs[48..54], &[0., 0.25, 0.25, 0., 3.75, 0.]);
        assert_eq!(&m.indices[36..42], &[31, 30, 29, 31, 29, 28]);
    }

    #[test]
    fn cylinders_wind_caps_and_smooth_walls_outward_on_all_axes() {
        for axis in 0..3 {
            let mut m = Mesh::default();
            let center = [3., -1., 2.];
            cylinder(&mut m, 1., 2., center, axis, 4).unwrap();
            assert_eq!(m.count(), 16);
            assert_eq!(m.positions[axis], center[axis] - 1.);
            assert_eq!(&m.uvs[8..12], &[0., 0.25, 0., 0.75]);
            assert_eq!(m.indices.len(), 36);
            if axis == 1 {
                assert_eq!(&m.indices[..9], &[0, 1, 2, 0, 2, 3, 4, 7, 6]);
                assert_eq!(&m.indices[30..], &[15, 14, 13, 15, 13, 12]);
            } else {
                assert_eq!(&m.indices[..9], &[3, 2, 1, 3, 1, 0, 4, 6, 7]);
                assert_eq!(&m.indices[30..], &[12, 13, 14, 12, 14, 15]);
            }
        }
    }

    #[test]
    fn cone_tips_use_one_triangle_per_facet() {
        let mut m = Mesh::default();
        let profile = [[0., -0.], [1., 1.]];
        lathe(&mut m, &profile, 1, 1, false, 0., [0.; 3]).unwrap();
        assert_eq!(m.count(), 9);
        assert_eq!(m.indices, [2, 1, 0, 5, 4, 3, 8, 7, 6]);
        let mut m = Mesh::default();
        lathe(&mut m, &profile, 1, 3, true, 0., [-0.; 3]).unwrap();
        assert_eq!(m.count(), 6);
        assert_eq!(m.positions[1].to_bits(), (-0_f64).to_bits());
        assert_eq!(m.indices, [0, 1, 3, 2, 3, 5, 4, 5, 1]);
    }

    #[test]
    fn skips_collapsed_caps_and_bounds_ring_allocations() {
        let mut m = Mesh::default();
        let profile = [[0., 0.], [0., 1.], [1e-9, 1.], [1e-9, 1.]];
        lathe(&mut m, &profile, 0, 8, false, 0., [0.; 3]).unwrap();
        assert_eq!(m.count(), 0);
        let n = MAX_VERTICES + 1;
        let result = lathe(&mut m, &profile, 0, n, false, 0., [0.; 3]);
        assert_eq!(result, Err(Error::Vertices(n)));
    }

    #[test]
    fn transforms_scale_then_rotate_then_translate() {
        let mut p = [1.2, -2.4, 3.6];
        let q = [0.4, 0.3, 0.2, 0.1];
        transform(&mut p, [1., 2., 3.], Some(q), [9., 8., 7.]);
        assert_eq!(p, [13.879999999999999, 12.16, -2.9999999999999964]);
        let mut p = [1., 2., 3.];
        transform(&mut p, [1.; 3], Some([0.; 4]), [0.; 3]);
        assert_eq!(p, [1., 2., 3.]);
    }
}
