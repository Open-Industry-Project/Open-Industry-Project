//! SDK plate extrusion. Keep walls in input order and join holes only for the two caps.
use crate::loft::ear_clip;
use crate::math::{hypot, max, min};
use crate::mesh::{Error, MAX_VERTICES, Mesh};
use crate::primitives::{dot, newell, polygon};

type Point = [f64; 2];

fn edges(ring: &[Point]) -> impl Iterator<Item = (Point, Point)> + '_ {
    ring.iter()
        .copied()
        .zip(ring.iter().copied().cycle().skip(1))
}

fn area(ring: &[Point]) -> f64 {
    edges(ring).fold(0., |sum, (a, b)| sum + (a[0] * b[1] - b[0] * a[1])) / 2.
}

fn cross(a: Point, b: Point, c: Point) -> f64 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

fn crosses(ring: &[Point], a: Point, b: Point) -> bool {
    let opposite = |u: f64, v: f64| (u > 1e-15 && v < -1e-15) || (u < -1e-15 && v > 1e-15);
    edges(ring).any(|(c, d)| {
        opposite(cross(c, d, a), cross(c, d, b)) && opposite(cross(a, b, c), cross(a, b, d))
    })
}

// Visit rightmost holes first. A slit runs to the nearest visible vertex,
// repeating both endpoints so ear clipping sees a single polygon.
fn join_holes(poly: &mut Vec<Point>, holes: &[Vec<Point>]) -> Result<(), Error> {
    let mut pending = Vec::with_capacity(holes.len());
    let mut pending_edges = 0;
    for ring in holes {
        let mut j = 0;
        for i in 1..ring.len() {
            if ring[i][0] > ring[j][0] {
                j = i;
            }
        }
        pending.push((ring, j, ring[j]));
        pending_edges += ring.len();
    }
    pending.sort_by(|a, b| {
        b.2[0]
            .partial_cmp(&a.2[0])
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut work = crate::MAX_STEPS as usize;
    for (i, &(ring, j, h)) in pending.iter().enumerate() {
        work = work.checked_sub(poly.len()).ok_or(Error::Steps)?;
        let mut distance = f64::INFINITY;
        let mut bridge = None;
        let prev = ring[(j + ring.len() - 1) % ring.len()];
        let next = ring[(j + 1) % ring.len()];
        let clockwise = cross(prev, h, next) < 0.;
        for (k, &p) in poly.iter().enumerate() {
            let d = hypot(p[0] - h[0], p[1] - h[1]);
            if d >= distance {
                continue;
            }
            // A diagonal can leave through an opposite corner without crossing
            // any edge strictly. Reject rays into this clockwise hole first.
            // An earlier slit leaves two copies of its corner. Take the one whose inside faces this hole.
            let a = poly[(k + poly.len() - 1) % poly.len()];
            let b = poly[(k + 1) % poly.len()];
            let (u, v) = (cross(a, p, h) > -1e-15, cross(p, b, h) > -1e-15);
            let inside = if cross(a, p, b) > 0. { u && v } else { u || v };
            let along = cross(prev, h, p) < 1e-15 && cross(h, next, p) < 1e-15;
            // A hole that touches the corner needs no slit.
            if d > 1e-12 && (!inside || clockwise && along) {
                continue;
            }
            // A candidate can intersect any edge, including an unbridged hole.
            work = work
                .checked_sub(poly.len() + pending_edges)
                .ok_or(Error::Steps)?;
            if crosses(poly, h, p)
                || crosses(ring, h, p)
                || pending[i + 1..]
                    .iter()
                    .any(|(other, _, _)| crosses(other, h, p))
            {
                continue;
            }
            distance = d;
            bridge = Some(k);
        }
        pending_edges -= ring.len();
        if let Some(k) = bridge {
            let n = poly.len() + ring.len() + 2;
            if n > MAX_VERTICES {
                return Err(Error::Vertices(n));
            }
            let slit = ring
                .iter()
                .copied()
                .cycle()
                .skip(j)
                .take(ring.len() + 1)
                .chain([poly[k]]);
            poly.splice(k + 1..k + 1, slit);
        }
    }
    Ok(())
}

fn intersection(p: Point, d: Point, q: Point, e: Point) -> Point {
    let den = d[0] * e[1] - d[1] * e[0];
    if den.abs() < 1e-15 {
        return p;
    }
    let s = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / den;
    [p[0] + s * d[0], p[1] + s * d[1]]
}

fn inset(outline: &[Point], square: &[bool], bevel: f64) -> (Vec<Point>, Vec<Point>) {
    let dirs: Vec<Point> = edges(outline)
        .map(|(a, b)| {
            let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
            let len = hypot(dx, dy);
            if len == 0. {
                [dx, dy]
            } else {
                [dx / len, dy / len]
            }
        })
        .collect();
    // Shift each line left, toward the interior of the counterclockwise boundary.
    let offset = |i: usize| {
        let w = if square[i] { 0. } else { bevel };
        [
            outline[i][0] - dirs[i][1] * w,
            outline[i][1] + dirs[i][0] * w,
        ]
    };
    let n = outline.len();
    let points = (0..n)
        .map(|i| {
            let prev = (i + n - 1) % n;
            intersection(offset(prev), dirs[prev], offset(i), dirs[i])
        })
        .collect();
    (dirs, points)
}

fn read_list<'a>(data: &mut &'a [f64], width: usize) -> Result<&'a [f64], Error> {
    let (&size, rest) = data.split_first().ok_or(Error::Invalid)?;
    let n = size as usize;
    if n as f64 != size || n > rest.len() / width {
        return Err(Error::Invalid);
    }
    let (list, tail) = rest.split_at(n * width);
    *data = tail;
    Ok(list)
}

// Axis, from, to, bevel, then length-prefixed square edges, outline and holes.
// Axis 3 returns the triangulation alone in the XY plane.
pub(crate) fn extrude(mesh: &mut Mesh, data: &[f64]) -> Result<(), Error> {
    let &[axis, from, to, bevel, ref rest @ ..] = data else {
        return Err(Error::Invalid);
    };
    if !matches!(axis, 0. | 1. | 2. | 3.) {
        return Err(Error::Invalid);
    }
    // Holes are sorted by a coordinate.
    if data.iter().any(|n| !n.is_finite()) {
        return Err(Error::Coordinate);
    }
    let mut data = rest;
    let square = read_list(&mut data, 1)?;
    let outline = read_list(&mut data, 2)?.as_chunks::<2>().0;
    let n = outline.len();
    if n > MAX_VERTICES {
        return Err(Error::Vertices(n));
    }
    let mut outline = outline.to_vec();
    let mut total = n;
    let mut holes = Vec::new();
    while !data.is_empty() {
        let ring = read_list(&mut data, 2)?.as_chunks::<2>().0;
        if ring.is_empty() {
            return Err(Error::Invalid);
        }
        total += ring.len();
        if total > MAX_VERTICES {
            return Err(Error::Vertices(total));
        }
        let mut hole = ring.to_vec();
        if axis != 3. && area(&hole) > 0. {
            hole.reverse();
        }
        holes.push(hole);
    }
    if axis == 3. {
        join_holes(&mut outline, &holes)?;
        for &[u, v] in &outline {
            mesh.vertex([u, v, 0.], u, v)?;
        }
        for tri in ear_clip(&outline, true)? {
            mesh.face(&tri.map(|i| i as u32))?;
        }
        return Ok(());
    }
    let flip = area(&outline) < 0.;
    if flip {
        outline.reverse();
    }
    let mut straight = vec![false; n];
    for &edge in square {
        let index = if flip {
            ((n as f64 - 2. - edge) % n as f64 + n as f64) % n as f64
        } else {
            edge
        };
        let i = index as usize;
        if i < n && i as f64 == index {
            straight[i] = true;
        }
    }
    let (low, high) = (min(from, to), max(from, to));
    let b = max(0., min(bevel, (high - low) / 2.));
    let (dirs, mut cap) = inset(&outline, &straight, b);
    let put = |[u, v]: Point, h: f64| match axis as usize {
        0 => [h, u, v],
        1 => [u, h, v],
        _ => [u, v, h],
    };
    let wall = |mesh: &mut Mesh, a: Point, c: Point, lo, hi| {
        let points = [put(a, lo), put(c, lo), put(c, hi), put(a, hi)];
        polygon(mesh, &points, put([c[1] - a[1], -(c[0] - a[0])], 0.), None)
    };
    for (i, (a, c)) in edges(&outline).enumerate() {
        wall(mesh, a, c, low + b, high - b)?;
        if b > 0. {
            let j = (i + 1) % n;
            for (rim, face, sign) in [(high - b, high, 1.), (low + b, low, -1.)] {
                let q = [
                    put(a, rim),
                    put(c, rim),
                    put(cap[j], face),
                    put(cap[i], face),
                ];
                polygon(mesh, &q, put([dirs[i][1], -dirs[i][0]], sign), None)?;
            }
        }
    }
    for hole in &holes {
        for (a, c) in edges(hole) {
            wall(mesh, a, c, low, high)?;
        }
    }
    join_holes(&mut cap, &holes)?;
    let tris = ear_clip(&cap, true)?;
    for (h, sign) in [(high, 1.), (low, -1.)] {
        let base = mesh.count() as u32;
        for &p in &cap {
            mesh.vertex(put(p, h), p[0], p[1])?;
        }
        for &tri in &tris {
            let normal = newell(&tri.map(|i| put(cap[i], h)));
            if dot(normal, normal) < 1e-24 {
                continue;
            }
            let mut ids = tri.map(|i| base + i as u32);
            if normal[axis as usize] * sign < 0. {
                ids.swap(1, 2);
            }
            mesh.face(&ids)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn square_edges_follow_the_original_outline_when_winding_and_height_are_reversed() {
        let mut a = Mesh::default();
        let mut b = Mesh::default();
        extrude(
            &mut a,
            &[1., 0., 2., 0.25, 1., 0., 4., 0., 0., 2., 0., 2., 2., 0., 2.],
        )
        .unwrap();
        extrude(
            &mut b,
            &[1., 2., 0., 0.25, 1., 2., 4., 0., 2., 2., 2., 2., 0., 0., 0.],
        )
        .unwrap();
        assert_eq!(a.positions, b.positions);
        assert_eq!(a.uvs, b.uvs);
        assert_eq!(a.indices, b.indices);
        assert_eq!(a.trim(0), 0);
    }

    #[test]
    fn a_bridge_repeats_two_vertices_on_each_cap_without_adding_a_wall() {
        let mut mesh = Mesh::default();
        extrude(
            &mut mesh,
            &[
                2., 0., 1., 0., 0., 4., 0., 0., 4., 0., 4., 4., 0., 4., 4., 1., 1., 2., 1., 2., 2.,
                1., 2.,
            ],
        )
        .unwrap();
        assert_eq!(mesh.count(), 8 * 4 + 2 * 10);
        assert_eq!(mesh.indices.len(), 8 * 6 + 2 * 8 * 3);
        assert_eq!(mesh.trim(0), 0);
    }

    #[test]
    fn two_holes_that_share_a_corner_leave_both_caps_whole() {
        let mut mesh = Mesh::default();
        extrude(
            &mut mesh,
            &[
                2., 0., 1., 0., 0., 4., 0., 0., 8., 0., 8., 8., 0., 8., 4., 1., 1., 2., 1., 2., 2.,
                1., 2., 4., 1., 3., 2., 3., 2., 4., 1., 4.,
            ],
        )
        .unwrap();
        assert_eq!(mesh.indices.len(), (12 * 2 + 2 * 14) * 3);
    }

    #[test]
    fn rejects_truncated_rings_and_invalid_counts() {
        for packet in [
            &[2., 0., 1., 0., 0., 2., 0., 0.][..],
            &[2., 0., 1., 0., 0., 1.5, 0., 0.],
            &[2., 0., 1., 0., 0., 0., 0.],
        ] {
            assert_eq!(extrude(&mut Mesh::default(), packet), Err(Error::Invalid));
        }
    }
}
