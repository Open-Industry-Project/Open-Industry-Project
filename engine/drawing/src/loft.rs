use crate::math::{cos, hypot};
use crate::mesh::{Error, MAX_VERTICES, Mesh};
use crate::primitives::dot;

type Point = [f64; 3];
type Pair = [f64; 2];

fn sub(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn scale(a: Point, s: f64) -> Point {
    [a[0] * s, a[1] * s, a[2] * s]
}

fn cross(a: Point, b: Point) -> Point {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

// Match three-argument Math.hypot, including the compensation for the first sum.
pub(crate) fn length([x, y, z]: Point) -> f64 {
    let m = x.abs().max(y.abs()).max(z.abs());
    if m == 0. || m.is_infinite() {
        return m;
    }
    let (x, y, z) = (x / m, y / m, z / m);
    let (a, b) = (x * x, y * y);
    let sum = a + b;
    let err = (sum - a) - b;
    (sum + (z * z - err)).sqrt() * m
}

fn normalize(v: Point) -> Point {
    let l = length(v);
    if l > 0. { v.map(|x| x / l) } else { v }
}

fn level(tangent: Point) -> Point {
    let mut width = cross(tangent, [0., 1., 0.]);
    if length(width) < 1e-6 {
        width = cross(tangent, [0., 0., 1.]);
    }
    normalize(width)
}

// Double reflection carries the section through vertical bends with minimal twist.
fn transport(width: Point, tangent: Point, next: Point, delta: Point) -> Point {
    let d = dot(delta, delta);
    if d < 1e-24 {
        return width;
    }
    let reflect = |v| sub(v, scale(delta, (2. / d) * dot(delta, v)));
    let mut w = reflect(width);
    let axis = sub(next, reflect(tangent));
    let norm = dot(axis, axis);
    if norm >= 1e-24 {
        w = sub(w, scale(axis, (2. / norm) * dot(axis, w)));
    }
    normalize(sub(w, scale(next, dot(w, next))))
}

/// An extrusion bridges holes with doubled edges. Skip the coincident points
/// on those edges. A simple sweep cap retains its original winding.
pub(crate) fn ear_clip(poly: &[Pair], holes: bool) -> Result<Vec<[usize; 3]>, Error> {
    let n = poly.len();
    if n > MAX_VERTICES {
        return Err(Error::Vertices(n));
    }
    let mut area = 0.;
    if !holes {
        for i in 0..n {
            let [x, y] = poly[i];
            let [u, v] = poly[(i + 1) % n];
            area += x * v - u * y;
        }
    }
    let turn = |i: usize, j: usize, k: usize| {
        let [x, y] = poly[i];
        let [a, b] = poly[j];
        let [c, d] = poly[k];
        let value = (a - x) * (d - y) - (b - y) * (c - x);
        if holes || area > 0. { value } else { -value }
    };
    let same = |a: usize, b: usize| {
        (poly[a][0] - poly[b][0]).abs() < 1e-12 && (poly[a][1] - poly[b][1]).abs() < 1e-12
    };
    let limit = if holes { 1e-18 } else { 0. };
    let mut active: Vec<_> = (0..n).collect();
    let mut tris = Vec::new();
    let mut work = crate::MAX_STEPS as usize;
    'clip: while active.len() > 3 {
        let len = active.len();
        work = work.checked_sub(len).ok_or(Error::Steps)?;
        'corner: for i in 0..len {
            let a = active[(i + len - 1) % len];
            let b = active[i];
            let c = active[(i + 1) % len];
            let angle = turn(a, b, c);
            if angle <= limit {
                if holes && angle.abs() <= limit && (same(a, c) || same(a, b) || same(b, c)) {
                    active.remove(i);
                    continue 'clip;
                }
                continue;
            }
            for &p in &active {
                work = work.checked_sub(1).ok_or(Error::Steps)?;
                if p == a || p == b || p == c || (holes && (same(p, a) || same(p, b) || same(p, c)))
                {
                    continue;
                }
                if turn(a, b, p) >= 0. && turn(b, c, p) >= 0. && turn(c, a, p) >= 0. {
                    continue 'corner;
                }
            }
            tris.push([a, b, c]);
            active.remove(i);
            continue 'clip;
        }
        // A point in the middle of an edge can hide every ear. The cap keeps its shape without it.
        let straight = (0..len).find(|&i| {
            let (a, c) = (active[(i + len - 1) % len], active[(i + 1) % len]);
            turn(a, active[i], c).abs() < 1e-12
        });
        let Some(i) = straight else { break };
        active.remove(i);
    }
    if let [a, b, c] = active[..]
        && (!holes || turn(a, b, c) > limit)
    {
        tris.push([a, b, c]);
    }
    Ok(tris)
}

pub(crate) fn triangulate(mesh: &mut Mesh, data: &[f64]) -> Result<(), Error> {
    let (poly, rest) = data.as_chunks::<2>();
    if !rest.is_empty() {
        return Err(Error::Invalid);
    }
    let triangles = ear_clip(poly, false)?;
    let base = mesh.count() as u32;
    for &[x, y] in poly {
        mesh.vertex([x, y, 0.], 0., 0.)?;
    }
    for tri in triangles {
        mesh.indices.extend(tri.map(|i| base + i as u32));
    }
    Ok(())
}

fn cap(
    mesh: &mut Mesh,
    base: usize,
    profile: &[Pair],
    corners: &[[usize; 2]],
    outward: Point,
) -> Result<(), Error> {
    let triangles = ear_clip(profile, false)?;
    let positions = mesh.positions.as_chunks::<3>().0;
    let point = |j: usize| positions[base + corners[j][1]];
    // Sum all triangles so one thin ear cannot reverse a cap.
    let mut facing = 0.;
    for &[a, b, c] in &triangles {
        let p = point(a);
        facing += dot(cross(sub(point(b), p), sub(point(c), p)), outward);
    }
    if facing.abs() < 1e-18 {
        return Ok(());
    }
    let start = mesh.count() as u32;
    for (j, &[u, w]) in profile.iter().enumerate() {
        let p = mesh.positions.as_chunks::<3>().0[base + corners[j][1]];
        mesh.vertex(p, w, u)?;
    }
    for [a, b, c] in triangles {
        let tri = if facing < 0. { [a, c, b] } else { [a, b, c] };
        mesh.indices.extend(tri.map(|i| start + i as u32));
    }
    Ok(())
}

// One shared section, one per station, or two end sections blended by distance.
fn section<'a>(
    profiles: &'a [Pair],
    size: usize,
    arc: &[f64],
    i: usize,
    scratch: &'a mut Vec<Pair>,
) -> &'a [Pair] {
    if profiles.len() == size {
        return profiles;
    }
    if profiles.len() == size * arc.len() {
        return &profiles[i * size..(i + 1) * size];
    }
    let total = arc[arc.len() - 1];
    let t = arc[i] / if total > 0. { total } else { 1. };
    let (start, end) = profiles.split_at(size);
    scratch.clear();
    for (&[x, y], &[u, v]) in start.iter().zip(end) {
        scratch.push([x + (u - x) * t, y + (v - y) * t]);
    }
    scratch
}

/// The header gives station, corner and section counts, caps and frame mode.
/// Path triples precede the section pairs.
pub(crate) fn loft(mesh: &mut Mesh, data: &[f64]) -> Result<(), Error> {
    let Some((header, data)) = data.split_first_chunk::<5>() else {
        return Err(Error::Invalid);
    };
    let counts = header.map(|x| x as usize);
    let [n, m, sections, caps, carried] = counts;
    if counts.map(|x| x as f64) != *header
        || n < 2
        || m < 3
        || caps > 1
        || carried > 1
        || !(sections == 1 || sections == 2 || sections == n)
    {
        return Err(Error::Invalid);
    }
    let minimum = n.saturating_add(2 * caps).saturating_mul(m);
    if minimum > MAX_VERTICES {
        return Err(Error::Vertices(minimum));
    }
    if data.len() != 3 * n + 2 * m * sections {
        return Err(Error::Invalid);
    }
    let (xyz, pairs) = data.split_at(3 * n);
    let path = xyz.as_chunks::<3>().0;
    let profiles = pairs.as_chunks::<2>().0;
    let mut arc = vec![0.; n];
    for i in 1..n {
        arc[i] = arc[i - 1] + length(sub(path[i], path[i - 1]));
    }
    let mut scratch = Vec::new();
    let mut corners = vec![[0usize; 2]; m];
    let limit = cos(40. * std::f64::consts::PI / 180.);
    // A hard corner at any station needs distinct incoming and outgoing vertices.
    for i in 0..if sections == 1 { 1 } else { n } {
        let points = section(profiles, m, &arc, i, &mut scratch);
        for j in 0..m {
            if corners[j][1] != 0 {
                continue;
            }
            let [x, y] = points[(j + m - 1) % m];
            let [u, v] = points[j];
            let [w, z] = points[(j + 1) % m];
            let (a, b, c, d) = (u - x, v - y, w - u, z - v);
            let (ab, cd) = (hypot(a, b), hypot(c, d));
            if ab >= 1e-12 && cd >= 1e-12 && (a * c + b * d) / (ab * cd) < limit {
                corners[j][1] = 1;
            }
        }
    }
    let mut ring = 0;
    for pair in &mut corners {
        pair[0] = ring;
        pair[1] += ring;
        ring = pair[1] + 1;
    }
    let base = mesh.count();
    let count = ring * n + 2 * m * caps;
    if base + count > MAX_VERTICES {
        return Err(Error::Vertices(base + count));
    }
    mesh.positions.reserve(3 * count);
    mesh.uvs.reserve(2 * count);
    mesh.indices.reserve(6 * (n - 1) * m);
    let tangent = |i: usize| normalize(sub(path[(i + 1).min(n - 1)], path[i.saturating_sub(1)]));
    let mut prev = [0.; 3];
    let mut width = [0.; 3];
    for i in 0..n {
        let t = tangent(i);
        width = if carried == 1 && i > 0 {
            transport(width, prev, t, sub(path[i], path[i - 1]))
        } else {
            level(t)
        };
        prev = t;
        let up = cross(width, t);
        let points = section(profiles, m, &arc, i, &mut scratch);
        // Both texture coordinates are distances in metres, including climbs.
        let mut perimeter = 0.;
        for (j, &[u, w]) in points.iter().enumerate() {
            let p = [0, 1, 2].map(|k| path[i][k] + up[k] * u + width[k] * w);
            let [a, b] = corners[j];
            mesh.vertex(p, arc[i], perimeter)?;
            if a != b {
                mesh.vertex(p, arc[i], perimeter)?;
            }
            let [x, y] = points[(j + 1) % m];
            perimeter += hypot(x - u, y - w);
        }
        if i > 0 {
            let a = base + (i - 1) * ring;
            let b = a + ring;
            for j in 0..m {
                let p = corners[j][1];
                let q = corners[(j + 1) % m][0];
                mesh.indices
                    .extend([a + p, a + q, b + q, a + p, b + q, b + p].map(|k| k as u32));
            }
        }
    }
    if caps == 1 {
        for i in [0, n - 1] {
            let outward = if i == 0 { scale(tangent(0), -1.) } else { prev };
            let profile = section(profiles, m, &arc, i, &mut scratch);
            cap(mesh, base + i * ring, profile, &corners, outward)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interpolates_by_distance_and_skips_a_collapsed_end_cap() {
        let mut mesh = Mesh::default();
        let data = [
            3., 4., 2., 1., 0., 0., 0., 0., 1., 0., 0., 4., 0., 0., // stations
            -1., -1., 1., -1., 1., 1., -1., 1., // square
            0., 0., 0., 0., 0., 0., 0., 0., // cone tip
        ];
        loft(&mut mesh, &data).unwrap();
        assert_eq!(mesh.count(), 3 * 8 + 4);
        assert_eq!(mesh.indices.len(), 2 * 4 * 6 + 6);
        assert_eq!(&mesh.positions[24..27], &[1., -0.75, -0.75]);
        assert_eq!(&mesh.uvs[20..22], &[1., 1.5]);
        assert_eq!(&mesh.indices[..6], &[1, 2, 10, 1, 10, 9]);
        assert_eq!(&mesh.indices[48..], &[27, 25, 24, 25, 27, 26]);
    }

    #[test]
    fn transport_keeps_width_continuous_through_a_vertical_turn() {
        let mut data = [
            4., 3., 1., 0., 1., 0., 0., 0., 1., 0., 0., 1., 1., 0., 1., 2., 0., 0., 1., 0., -1.,
            1., 0.,
        ];
        let mut m = Mesh::default();
        loft(&mut m, &data).unwrap();
        assert_eq!(&m.positions[54..57], &[1., 2., 1.]);
        data[4] = 0.;
        let mut m = Mesh::default();
        loft(&mut m, &data).unwrap();
        assert_eq!(&m.positions[54..57], &[2., 2., 0.]);
    }

    #[test]
    fn rejects_invalid_counts_and_oversized_meshes_before_allocating() {
        let mut m = Mesh::default();
        assert_eq!(loft(&mut m, &[2., 4., 1., 0., 0.]), Err(Error::Invalid));
        assert_eq!(loft(&mut m, &[4., 4., 3., 0., 0.]), Err(Error::Invalid));
        let mut request = vec![25_001., 4., 1., 0., 0.];
        request.resize(5 + 3 * 25_001, 0.);
        request.extend([0., 0., 1., 0., 1., 1., 0., 1.]);
        assert_eq!(loft(&mut m, &request), Err(Error::Vertices(200_008)));
        assert!(m.positions.is_empty());
    }

    #[test]
    fn simple_caps_keep_their_winding_and_hole_bridges_drop_slivers() {
        let poly = [[0., 0.], [0., 2.], [1., 1.], [2., 2.], [2., 0.]];
        let tris = ear_clip(&poly, false).unwrap();
        assert_eq!(tris, [[0, 1, 2], [4, 0, 2], [2, 3, 4]]);
        let collapsed = [[0., 0.], [1., 0.], [0., 0.]];
        assert!(ear_clip(&collapsed, true).unwrap().is_empty());
    }
}
