//! Subtract closed meshes with an iterative binary space partition. A convex
//! solid can produce a tree as deep as its face count.
use crate::{
    loft::length,
    mesh::{Error, MAX_INDICES, MAX_VERTICES, Mesh, count},
    primitives::dot,
};
use std::collections::HashMap;

type Point = [f64; 3];
const PLANE_EPS: f64 = 1e-5;
const WELD_QUANTUM: f64 = 1e-6;
const MAX_FRAGMENTS: usize = 400_000;

fn sub(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn cross([x, y, z]: Point, [a, b, c]: Point) -> Point {
    [y * c - z * b, z * a - x * c, x * b - y * a]
}

// Round ties toward positive infinity, including negative coordinates.
// Use the bits of the rounded value so large coordinates never saturate.
fn key(p: Point) -> [u64; 3] {
    p.map(|x| {
        let q = x / WELD_QUANTUM;
        let lo = q.floor();
        let n = if q - lo >= 0.5 { lo + 1. } else { lo };
        if n == 0. { 0 } else { n.to_bits() }
    })
}

struct Solid<'a> {
    points: &'a [Point],
    uvs: &'a [[f64; 2]],
    triangles: &'a [[f64; 3]],
}

impl<'a> Solid<'a> {
    fn read(data: &mut &'a [f64]) -> Result<Self, Error> {
        let [n, m, rest @ ..] = *data else {
            return Err(Error::Invalid);
        };
        let (n, m) = (count(*n)?, count(*m)?);
        if n > MAX_VERTICES {
            return Err(Error::Vertices(n));
        }
        if m > MAX_INDICES {
            return Err(Error::Indices);
        }
        if rest.len() < 5 * n + m || !m.is_multiple_of(3) {
            return Err(Error::Invalid);
        }
        let (coords, rest) = rest.split_at(5 * n);
        let (indices, rest) = rest.split_at(m);
        if !coords.iter().all(|v| v.is_finite()) {
            return Err(Error::MeshCoordinate);
        }
        if indices
            .iter()
            .any(|&i| i != (i as usize) as f64 || i as usize >= n)
        {
            return Err(Error::Index);
        }
        *data = rest;
        Ok(Self {
            points: coords[..3 * n].as_chunks::<3>().0,
            uvs: coords[3 * n..].as_chunks::<2>().0,
            triangles: indices.as_chunks::<3>().0,
        })
    }

    fn faces(&self) -> impl Iterator<Item = [usize; 3]> {
        self.triangles.iter().map(|tri| tri.map(|i| i as usize))
    }

    fn validate(&self, operand: usize, cutters: usize) -> Result<(), Error> {
        let mut volume = 0.;
        let mut ids = HashMap::new();
        let mut edges = HashMap::<_, i32>::new();
        for tri in self.faces() {
            let [a, b, c] = tri.map(|i| self.points[i]);
            volume += dot(a, cross(b, c));
            // UV seams and hard edges duplicate vertices. Check closure by position.
            let [a, b, c] = tri.map(|i| *ids.entry(key(self.points[i])).or_insert(i));
            for (u, v) in [(a, b), (b, c), (c, a)] {
                if u < v {
                    *edges.entry((u, v)).or_default() += 1;
                }
                if u > v {
                    *edges.entry((v, u)).or_default() -= 1;
                }
            }
        }
        let mut loose = Vec::new();
        for ((a, b), n) in edges {
            let times = n.unsigned_abs() as usize;
            if loose.len() + times > 20_000 {
                return Err(Error::CsgOpen(operand, cutters));
            }
            let (p, q) = (self.points[a], self.points[b]);
            loose.extend(std::iter::repeat_n(
                if n > 0 { (p, q) } else { (q, p) },
                times,
            ));
        }
        if !closed(&loose) {
            return Err(Error::CsgOpen(operand, cutters));
        }
        if volume > 1e-15 {
            Ok(())
        } else {
            Err(Error::CsgVolume(operand, cutters))
        }
    }

    fn polygons(&self, base: usize) -> Vec<Polygon> {
        // Shared input indices identify a smooth surface. Keep split vertices
        // on that surface when welding the result, even across many cuts.
        let mut parent: Vec<_> = (0..self.points.len()).collect();
        for [a, b, c] in self.faces() {
            for (u, v) in [(a, b), (b, c)] {
                let u = root(&mut parent, u);
                let v = root(&mut parent, v);
                parent[u.max(v)] = u.min(v);
            }
        }
        let mut out = Vec::with_capacity(self.triangles.len());
        for tri in self.faces() {
            let [a, b, c] = tri.map(|i| self.points[i]);
            let n = cross(sub(b, a), sub(c, a));
            let len = length(n);
            if len < 1e-14 {
                continue;
            }
            let n = n.map(|v| v / len);
            out.push(Polygon {
                vertices: tri
                    .map(|i| Vertex {
                        p: self.points[i],
                        uv: self.uvs[i],
                    })
                    .into(),
                plane: Plane { n, w: dot(n, a) },
                surface: base + root(&mut parent, tri[0]),
            });
        }
        out
    }
}

fn root(parent: &mut [usize], mut i: usize) -> usize {
    while parent[i] != i {
        parent[i] = parent[parent[i]];
        i = parent[i];
    }
    i
}

// A previous cut can leave a T-junction. Project collinear edges onto each
// unmatched edge and verify that opposite directions cancel along its length.
fn closed(loose: &[(Point, Point)]) -> bool {
    let mut events = Vec::new();
    for &(a, b) in loose {
        let d = sub(b, a);
        let len2 = dot(d, d);
        if len2 < 1e-24 {
            continue;
        }
        let project = |p| {
            let s = sub(p, a);
            let t = dot(s, d) / len2;
            let off = sub(s, d.map(|x| x * t));
            (dot(off, off) < 1e-7 * 1e-7).then_some(t)
        };
        events.clear();
        for &(c, e) in loose {
            let Some(u) = project(c) else { continue };
            let Some(v) = project(e) else { continue };
            if (v - u).abs() < 1e-12 {
                continue;
            }
            events.push((u, 1));
            events.push((v, -1));
        }
        events.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
        let mut cover = 0;
        let mut prev = 0_f64;
        for &(t, delta) in &events {
            if cover != 0 && t.min(1.) - prev.max(0.) > 1e-9 {
                return false;
            }
            cover += delta;
            prev = t;
        }
    }
    true
}

#[derive(Clone, Copy)]
struct Vertex {
    p: Point,
    uv: [f64; 2],
}

#[derive(Clone, Copy, PartialEq)]
struct Plane {
    n: Point,
    w: f64,
}

struct Polygon {
    vertices: Vec<Vertex>,
    plane: Plane,
    surface: usize,
}

const FRONT: u8 = 1;
const BACK: u8 = 2;
const SPANNING: u8 = FRONT | BACK;

impl Plane {
    fn flip(&mut self) {
        self.n = self.n.map(|x| -x);
        self.w = -self.w;
    }

    fn side(&self, v: Vertex) -> u8 {
        let t = dot(self.n, v.p) - self.w;
        if t < -PLANE_EPS {
            BACK
        } else if t > PLANE_EPS {
            FRONT
        } else {
            0
        }
    }

    fn intersect(&self, a: Vertex, b: Vertex) -> Vertex {
        let t = (self.w - dot(self.n, a.p)) / dot(self.n, sub(b.p, a.p));
        let lerp = |x: f64, y: f64| x + (y - x) * t;
        Vertex {
            p: std::array::from_fn(|i| lerp(a.p[i], b.p[i])),
            uv: std::array::from_fn(|i| lerp(a.uv[i], b.uv[i])),
        }
    }

    // Build keeps coplanar polygons on the node. Clip sends them toward
    // the side their winding faces. Both preserve the input order.
    fn split(
        self,
        input: Vec<Polygon>,
        mut coplanar: Option<&mut Vec<Polygon>>,
        remaining: &mut usize,
    ) -> Result<[Vec<Polygon>; 2], Error> {
        let mut front = Vec::new();
        let mut back = Vec::new();
        for poly in input {
            let side = if poly.plane == self {
                0
            } else {
                poly.vertices.iter().fold(0, |kind, &v| kind | self.side(v))
            };
            match side {
                0 => {
                    if let Some(list) = &mut coplanar {
                        list.push(poly);
                    } else if dot(self.n, poly.plane.n) > 0. {
                        front.push(poly);
                    } else {
                        back.push(poly);
                    }
                }
                FRONT => front.push(poly),
                BACK => back.push(poly),
                _ => {
                    *remaining = remaining.checked_sub(1).ok_or(Error::CsgFragments)?;
                    let mut f = Vec::new();
                    let mut b = Vec::new();
                    for (i, &v) in poly.vertices.iter().enumerate() {
                        let next = poly.vertices[(i + 1) % poly.vertices.len()];
                        let t = self.side(v);
                        if t != BACK {
                            f.push(v);
                        }
                        if t != FRONT {
                            b.push(v);
                        }
                        if (t | self.side(next)) == SPANNING {
                            let mid = self.intersect(v, next);
                            f.push(mid);
                            b.push(mid);
                        }
                    }
                    if f.len() >= 3 {
                        front.push(Polygon {
                            vertices: f,
                            ..poly
                        });
                    }
                    if b.len() >= 3 {
                        back.push(Polygon {
                            vertices: b,
                            ..poly
                        });
                    }
                }
            }
        }
        Ok([front, back])
    }
}

struct Node {
    plane: Plane,
    polygons: Vec<Polygon>,
    children: [Option<usize>; 2],
}

#[derive(Default)]
struct Tree(Vec<Node>);

impl Tree {
    fn node(&mut self, plane: Plane) -> usize {
        let i = self.0.len();
        self.0.push(Node {
            plane,
            polygons: Vec::new(),
            children: [None; 2],
        });
        i
    }

    fn build(&mut self, polys: Vec<Polygon>, remaining: &mut usize) -> Result<(), Error> {
        if polys.is_empty() {
            return Ok(());
        }
        if self.0.is_empty() {
            self.node(polys[0].plane);
        }
        let mut work = vec![(0, polys)];
        while let Some((i, polys)) = work.pop() {
            let node = &mut self.0[i];
            let lists = node
                .plane
                .split(polys, Some(&mut node.polygons), remaining)?;
            for (side, list) in lists.into_iter().enumerate() {
                if list.is_empty() {
                    continue;
                }
                let child = self.0[i].children[side].unwrap_or_else(|| self.node(list[0].plane));
                self.0[i].children[side] = Some(child);
                work.push((child, list));
            }
        }
        Ok(())
    }

    fn invert(&mut self) {
        for node in &mut self.0 {
            node.plane.flip();
            node.children.swap(0, 1);
            for p in &mut node.polygons {
                p.vertices.reverse();
                p.plane.flip();
            }
        }
    }

    fn clip_to(&mut self, other: &Self, remaining: &mut usize) -> Result<(), Error> {
        if other.0.is_empty() {
            return Ok(());
        }
        let mut work = Vec::new();
        for node in &mut self.0 {
            if node.polygons.is_empty() {
                continue;
            }
            work.push((0, std::mem::take(&mut node.polygons)));
            while let Some((i, polys)) = work.pop() {
                let plane = &other.0[i];
                let lists = plane.plane.split(polys, None, remaining)?;
                for (side, list) in lists.into_iter().enumerate() {
                    if list.is_empty() {
                        continue;
                    }
                    if let Some(child) = plane.children[side] {
                        work.push((child, list));
                    }
                    // A missing back child means these polygons are inside the other solid.
                    else if side == 0 {
                        node.polygons.extend(list);
                    }
                }
            }
        }
        Ok(())
    }

    fn polygons(mut self) -> Vec<Polygon> {
        let mut out = Vec::new();
        if self.0.is_empty() {
            return out;
        }
        let mut stack = vec![0];
        while let Some(i) = stack.pop() {
            let node = &mut self.0[i];
            out.append(&mut node.polygons);
            // Front first after each inversion. This also fixes the next cut's split order.
            stack.extend(node.children.into_iter().rev().flatten());
        }
        out
    }
}

fn cut(
    solid: Vec<Polygon>,
    cutter: Vec<Polygon>,
    remaining: &mut usize,
) -> Result<Vec<Polygon>, Error> {
    let mut a = Tree::default();
    let mut b = Tree::default();
    a.build(solid, remaining)?;
    b.build(cutter, remaining)?;
    a.invert();
    a.clip_to(&b, remaining)?;
    b.clip_to(&a, remaining)?;
    b.invert();
    b.clip_to(&a, remaining)?;
    b.invert();
    a.build(b.polygons(), remaining)?;
    a.invert();
    Ok(a.polygons())
}

fn weld(mesh: &mut Mesh, polygons: Vec<Polygon>) -> Result<(), Error> {
    use std::collections::hash_map::Entry;
    let mut ids = HashMap::new();
    for polygon in polygons {
        let mut first = 0;
        let mut prev = 0;
        for (i, v) in polygon.vertices.into_iter().enumerate() {
            let id = match ids.entry((polygon.surface, key(v.p))) {
                Entry::Occupied(id) => *id.get(),
                Entry::Vacant(slot) => *slot.insert(mesh.vertex(v.p, v.uv[0], v.uv[1])?),
            };
            if i == 0 {
                first = id;
            }
            // A fragment is convex. Skip triangles that the weld collapsed.
            if i >= 2 && first != prev && prev != id && first != id {
                mesh.face(&[first, prev, id])?;
            }
            prev = id;
        }
    }
    Ok(())
}

pub(crate) fn subtract(mesh: &mut Mesh, mut data: &[f64]) -> Result<(), Error> {
    let (&n, rest) = data.split_first().ok_or(Error::Invalid)?;
    let n = count(n)?;
    data = rest;
    let solid = Solid::read(&mut data)?;
    solid.validate(0, n)?;
    let mut cutters = Vec::new();
    for i in 0..n {
        let piece = Solid::read(&mut data)?;
        piece.validate(i + 1, n)?;
        cutters.push(piece);
    }
    if !data.is_empty() {
        return Err(Error::Invalid);
    }
    let mut remaining = MAX_FRAGMENTS;
    let mut base = solid.points.len();
    let mut polygons = solid.polygons(0);
    for cutter in cutters {
        if polygons.is_empty() {
            break;
        }
        polygons = cut(polygons, cutter.polygons(base), &mut remaining)?;
        base += cutter.points.len();
    }
    weld(mesh, polygons)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn welding_rounds_half_steps_toward_positive_infinity() {
        assert_eq!(key([-0.5e-6, 0.5e-6, -0.]), key([0., 1e-6, 0.]));
        assert_ne!(key([-0.51e-6, 0., 0.]), key([0.; 3]));
    }

    #[test]
    fn a_split_edge_needs_complete_opposing_coverage() {
        let a = [0., 0., 0.];
        let b = [2., 0., 0.];
        let m = [1., 0., 0.];
        assert!(closed(&[(a, b), (b, m), (m, a)]));
        assert!(!closed(&[(a, b), (b, m)]));
        assert!(!closed(&[(a, b), (b, m), (a, m)]));
    }

    #[test]
    fn a_split_interpolates_uvs_and_consumes_one_fragment() {
        let solid = Solid {
            points: &[[-1., 0., 0.], [1., 0., 0.], [1., 1., 0.]],
            uvs: &[[0., 0.], [1., 0.], [1., 1.]],
            triangles: &[[0., 1., 2.]],
        };
        let plane = Plane {
            n: [1., 0., 0.],
            w: 0.,
        };
        let mut remaining = 1;
        let [front, back] = plane
            .split(solid.polygons(0), None, &mut remaining)
            .unwrap();
        assert_eq!(front[0].vertices.len(), 4);
        assert_eq!(back[0].vertices.len(), 3);
        assert_eq!(front[0].vertices[0].uv, [0.5, 0.]);
        assert_eq!(back[0].vertices[2].uv, [0.5, 0.5]);
        assert_eq!(remaining, 0);
        assert!(matches!(
            plane.split(solid.polygons(0), None, &mut remaining),
            Err(Error::CsgFragments)
        ));
    }

    #[test]
    fn rejects_truncated_and_out_of_range_operands() {
        let run = |data: &[f64]| subtract(&mut Mesh::default(), data);
        assert_eq!(run(&[0., 1., 3.]), Err(Error::Invalid));
        assert_eq!(
            run(&[0., 1., 3., 0., 0., 0., 0., 0., 0., 1., 0.]),
            Err(Error::Index)
        );
        let n = MAX_VERTICES + 1;
        assert_eq!(run(&[0., n as f64, 0.]), Err(Error::Vertices(n)));
    }
}
