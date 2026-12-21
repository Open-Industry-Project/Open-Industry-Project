//! Ray queries use the draw pass's instance rows and one local hierarchy per mesh.
pub(crate) mod sections;
mod shells;

use crate::{Renderer, Scene, Upload, Vertex};

type Vec3 = [f32; 3];

fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
pub(super) fn dot(a: Vec3, b: Vec3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
pub(super) fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn column(m: &[f32; 16], i: usize) -> Vec3 {
    [m[i * 4], m[i * 4 + 1], m[i * 4 + 2]]
}

#[derive(Clone, Copy)]
struct Ray {
    origin: Vec3,
    direction: Vec3,
}
impl Ray {
    fn local(self, m: &[f32; 16]) -> Option<(Self, [Vec3; 3])> {
        let (x, y, z) = (column(m, 0), column(m, 1), column(m, 2));
        let axes = [cross(y, z), cross(z, x), cross(x, y)];
        let det = dot(x, axes[0]);
        if det == 0. || !det.is_finite() {
            return None;
        }
        let transform = |v| axes.map(|a| dot(a, v) / det);
        // Preserve the length of the transformed direction so t stays in world metres.
        let ray = Self {
            origin: transform(sub(self.origin, column(m, 3))),
            direction: transform(self.direction),
        };
        Some((ray, axes))
    }

    fn overlaps(self, lo: Vec3, hi: Vec3, mut far: f32) -> bool {
        let mut near = 0_f32;
        for i in 0..3 {
            let d = self.direction[i];
            let o = self.origin[i];
            if d == 0. {
                if o < lo[i] || o > hi[i] {
                    return false;
                }
            } else {
                let a = (lo[i] - o) / d;
                let b = (hi[i] - o) / d;
                near = near.max(a.min(b));
                far = far.min(a.max(b));
                if near > far {
                    return false;
                }
            }
        }
        true
    }

    fn triangle(self, [a, b, c]: [Vec3; 3], flags: u32, hit: &mut Hit) {
        let ab = sub(b, a);
        let ac = sub(c, a);
        let r = cross(self.direction, ac);
        let det = dot(ab, r);
        if det == 0. || (det < 0. && flags & 32 != 0) || (det > 0. && flags & 64 != 0) {
            return;
        }
        let ao = sub(self.origin, a);
        let u = dot(ao, r) / det;
        if !(0.0..=1.0).contains(&u) {
            return;
        }
        let s = cross(ao, ab);
        let v = dot(self.direction, s) / det;
        if v < 0. || u + v > 1. {
            return;
        }
        let t = dot(ac, s) / det;
        if t >= 0. && t < hit.distance {
            hit.distance = t;
            hit.normal = cross(ab, ac);
        }
    }
}

#[derive(Debug)]
pub struct Hit {
    pub row: u32,
    pub distance: f32,
    pub normal: Vec3,
}

#[derive(Clone, Copy)]
struct Bounds {
    low: Vec3,
    high: Vec3,
}

impl Bounds {
    const EMPTY: Self = Self {
        low: [f32::INFINITY; 3],
        high: [f32::NEG_INFINITY; 3],
    };

    fn include(&mut self, other: Self) {
        for k in 0..3 {
            self.low[k] = self.low[k].min(other.low[k]);
            self.high[k] = self.high[k].max(other.high[k]);
        }
    }

    fn of(positions: &[Vec3], triangles: &[[u32; 3]]) -> Self {
        let mut bounds = Self::EMPTY;
        for &index in triangles.iter().flatten() {
            let v = positions[index as usize];
            bounds.include(Self { low: v, high: v });
        }
        bounds
    }

    // The centre in the recorded draw need not be the midpoint of the mesh.
    fn half_size(self, sphere: [f32; 4]) -> Vec3 {
        std::array::from_fn(|k| (self.high[k] - sphere[k]).max(sphere[k] - self.low[k]))
    }

    fn transformed(self, model: &[f32; 16]) -> Self {
        let mut next = Self {
            low: column(model, 3),
            high: column(model, 3),
        };
        for i in 0..3 {
            for k in 0..3 {
                let a = model[4 * i + k] * self.low[i];
                let b = model[4 * i + k] * self.high[i];
                next.low[k] += a.min(b);
                next.high[k] += a.max(b);
            }
        }
        next
    }

    fn hit(self, ray: Ray, far: f32) -> bool {
        self.high[0] >= self.low[0] && ray.overlaps(self.low, self.high, far)
    }
}

// Preserve the original contiguous triangles in each mesh. Splitting clusters of nearby
// indices cuts construction work and does not require a second copy of the index buffer.
const CLUSTER: usize = 12;
#[derive(Clone, Copy)]
struct Node {
    bounds: Bounds,
    skip: usize,
    start: usize,
    length: usize,
}

struct Tree {
    dirty: bool,
    vertex_alpha: bool,
    bounds: Bounds,
    nodes: Vec<Node>,
}

impl Tree {
    fn new(positions: &[Vec3], indices: &[[u32; 3]], vertex_alpha: bool) -> Self {
        if indices.len() <= 32 {
            return Self {
                dirty: false,
                vertex_alpha,
                bounds: Bounds::of(positions, indices),
                nodes: Vec::new(),
            };
        }
        let mut leaves: Vec<_> = indices
            .chunks(CLUSTER)
            .enumerate()
            .map(|(i, chunk)| Node {
                bounds: Bounds::of(positions, chunk),
                skip: 0,
                start: i * CLUSTER,
                length: chunk.len(),
            })
            .collect();
        let mut nodes = Vec::with_capacity(leaves.len() * 2);
        Self::split(&mut nodes, &mut leaves);
        Self {
            dirty: false,
            vertex_alpha,
            bounds: nodes[0].bounds,
            nodes,
        }
    }

    fn split(nodes: &mut Vec<Node>, leaves: &mut [Node]) {
        let index = nodes.len();
        if leaves.len() == 1 {
            nodes.push(Node {
                skip: index + 1,
                ..leaves[0]
            });
            return;
        }
        let mut bounds = Bounds::EMPTY;
        for leaf in leaves.iter() {
            bounds.include(leaf.bounds);
        }
        nodes.push(Node {
            bounds,
            skip: 0,
            start: 0,
            length: 0,
        });
        let span = sub(bounds.high, bounds.low);
        let axis = if span[0] > span[1] { 0 } else { 1 };
        let axis = if span[axis] > span[2] { axis } else { 2 };
        let mid = leaves.len() / 2;
        let center = |leaf: &Node| leaf.bounds.low[axis] + leaf.bounds.high[axis];
        leaves.select_nth_unstable_by(mid, |a, b| center(a).total_cmp(&center(b)));
        let (a, b) = leaves.split_at_mut(mid);
        Self::split(nodes, a);
        Self::split(nodes, b);
        nodes[index].skip = nodes.len();
    }

    // Mesh edits preserve triangle indices. Refit the same binary tree in
    // reverse order so both child bounds are ready at each parent.
    fn refit(&mut self, positions: &[Vec3], indices: &[[u32; 3]]) {
        self.dirty = false;
        if self.nodes.is_empty() {
            self.bounds = Bounds::of(positions, indices);
            return;
        }
        for i in (0..self.nodes.len()).rev() {
            let node = self.nodes[i];
            self.nodes[i].bounds = if node.length > 0 {
                Bounds::of(positions, &indices[node.start..node.start + node.length])
            } else {
                let left = self.nodes[i + 1];
                let mut combined = left.bounds;
                combined.include(self.nodes[left.skip].bounds);
                combined
            };
        }
        self.bounds = self.nodes[0].bounds;
    }

    fn cast(
        &mut self,
        positions: &[Vec3],
        triangles: &[[u32; 3]],
        ray: Ray,
        flags: u32,
        hit: &mut Hit,
    ) {
        if self.dirty {
            self.refit(positions, triangles);
        }
        if self.nodes.is_empty() {
            for ids in triangles {
                ray.triangle(ids.map(|k| positions[k as usize]), flags, hit);
            }
            return;
        }
        let mut i = 0;
        while i < self.nodes.len() {
            let node = &self.nodes[i];
            if !node.bounds.hit(ray, hit.distance) {
                i = node.skip;
                continue;
            }
            for ids in &triangles[node.start..node.start + node.length] {
                ray.triangle(ids.map(|k| positions[k as usize]), flags, hit);
            }
            i += 1;
        }
    }
}

// Draw rows next to one another usually belong to neighboring machines. Moving cargo only
// dirties the pages it occupies. Refit once before a query, even across many simulation steps.
const PAGE: usize = 32;

pub(super) struct Projection {
    sides: [[f32; 4]; 4],
}

impl Projection {
    pub fn new(vp: &[f32; 16]) -> Self {
        let [left, right, bottom, top, ..] = crate::scene::planes(vp);
        Self {
            sides: [left, right, bottom, top].map(|p| p.map(|v| v as f32)),
        }
    }

    // Only pages crossing a side plane need individual edge tests.
    fn coverage(&self, b: &Bounds) -> Coverage {
        if b.high[0] < b.low[0] {
            return Coverage::Outside;
        }
        let [x, y, z] = [0, 1, 2].map(|i| b.high[i] + b.low[i]);
        let [w, h, d] = sub(b.high, b.low);
        let mut result = Coverage::Inside;
        for &[a, b, c, t] in &self.sides {
            // Use twice the centre and half-extents. Enlarge the support
            // slightly to include clipped edges after shader rounding.
            let u = a * x;
            let v = b * y;
            let f = c * z;
            let middle = u + v + f + t + t;
            let span = a.abs() * w + b.abs() * h + c.abs() * d;
            let tolerance = 1e-5 * (u.abs() + v.abs() + f.abs() + 2. * t.abs() + span + 2.);
            if middle + span < -tolerance {
                return Coverage::Outside;
            }
            if middle < span {
                result = Coverage::Partial;
            }
        }
        result
    }
}

#[derive(PartialEq, Eq)]
enum Coverage {
    Outside,
    Partial,
    Inside,
}

#[derive(Default)]
struct Pages {
    draw: Vec<usize>,
    rows: Vec<Bounds>,
    pages: Vec<Bounds>,
    dirty: Vec<bool>,
    changed: Vec<usize>,
}

impl Pages {
    fn layout(&mut self, scene: &Scene) {
        self.draw.clear();
        for (i, d) in scene.draws.iter().enumerate() {
            self.draw
                .extend(std::iter::repeat_n(i, d.instance_count as usize));
        }
        self.rows.resize(self.draw.len(), Bounds::EMPTY);
        let count = self.draw.len().div_ceil(PAGE);
        self.pages.resize(count, Bounds::EMPTY);
        self.dirty.resize(count, true);
        self.dirty.fill(true);
        self.changed.clear();
        self.changed.extend(0..count);
    }

    fn mark(&mut self, row: usize) {
        let page = row / PAGE;
        if !self.dirty[page] {
            self.dirty[page] = true;
            self.changed.push(page);
        }
    }

    fn refit(&mut self, scene: &Scene, trees: &Trees, limit: usize) {
        // Drain from the end so a short idle slice never shifts the remaining list.
        let first = self.changed.len().saturating_sub(limit);
        for page in self.changed.drain(first..) {
            let start = page * PAGE;
            let mut bounds = Bounds::EMPTY;
            for i in start..(start + PAGE).min(self.rows.len()) {
                let item = &scene.instances[i];
                self.rows[i] = if item.color[3] > 0. {
                    trees[self.draw[i]].bounds.transformed(&item.model)
                } else {
                    Bounds::EMPTY
                };
                bounds.include(self.rows[i]);
            }
            self.dirty[page] = false;
            self.pages[page] = bounds;
        }
    }
}

// Draws can share a triangle range across passes and later uploads.
// Only exclusive ranges can change vertices.
#[derive(Default)]
struct Trees {
    meshes: Vec<Tree>,
    by_draw: Vec<usize>,
}

impl std::ops::Index<usize> for Trees {
    type Output = Tree;
    fn index(&self, i: usize) -> &Tree {
        &self.meshes[self.by_draw[i]]
    }
}

impl std::ops::IndexMut<usize> for Trees {
    fn index_mut(&mut self, i: usize) -> &mut Tree {
        &mut self.meshes[self.by_draw[i]]
    }
}

#[derive(Default)]
pub(super) struct Index {
    positions: Vec<Vec3>,
    triangles: Vec<[u32; 3]>,
    trees: Trees,
    exclusive: Vec<Option<std::ops::Range<usize>>>,
    pages: Pages,
    shells: shells::Batch,
}

impl Index {
    pub fn add(&mut self, upload: &Upload<'_>) {
        let offset = self.positions.len() as u32;
        self.positions
            .extend(upload.vertices.iter().map(|v| v.position));
        let base = self.triangles.len();
        self.triangles.extend(
            upload
                .indices
                .as_chunks::<3>()
                .0
                .iter()
                .map(|i| [i[0] + offset, i[1] + offset, i[2] + offset]),
        );
        // An upload may draw one vertex range in several passes. Only disjoint ranges can be edited.
        let mut spans = Vec::with_capacity(upload.scene.draws.len());
        let mut seen = std::collections::HashMap::new();
        for d in &upload.scene.draws {
            let draw = self.trees.by_draw.len();
            if let Some(i) = d.resident() {
                self.exclusive[i] = None;
                self.trees.by_draw.push(self.trees.by_draw[i]);
                continue;
            }
            let key = (d.first_index, d.index_count);
            if let Some(&(lo, hi, mesh)) = seen.get(&key) {
                spans.push((lo, hi, draw));
                self.trees.by_draw.push(mesh);
                continue;
            }
            let start = base + (d.first_index / 3) as usize;
            let tris = &self.triangles[start..start + (d.index_count / 3) as usize];
            let (mut lo, mut hi) = (u32::MAX, 0);
            let mut vertex_alpha = false;
            for &index in tris.iter().flatten() {
                lo = lo.min(index);
                hi = hi.max(index);
                vertex_alpha |= upload.vertices[(index - offset) as usize].tint >> 24 != 255;
            }
            let (lo, hi) = (lo as usize, hi as usize + 1);
            spans.push((lo, hi, draw));
            let mesh = self.trees.meshes.len();
            seen.insert(key, (lo, hi, mesh));
            self.trees.by_draw.push(mesh);
            self.trees
                .meshes
                .push(Tree::new(&self.positions, tris, vertex_alpha));
        }
        self.exclusive.resize(self.trees.by_draw.len(), None);
        spans.sort_unstable();
        let mut end = 0;
        for (i, &(lo, hi, draw)) in spans.iter().enumerate() {
            if lo >= end && spans.get(i + 1).is_none_or(|next| hi <= next.0) {
                self.exclusive[draw] = Some(lo..hi);
            }
            end = end.max(hi);
        }
    }

    pub fn layout(&mut self, scene: &Scene) {
        self.pages.layout(scene);
    }

    // The shell pass already found the extents. Refit triangle clusters only
    // when a ray reaches this mesh, once for all queued changes.
    fn deformed(
        &mut self,
        draw: usize,
        d: &crate::scene::Draw,
        bounds: Bounds,
        vertex_alpha: bool,
    ) -> bool {
        let tree = &mut self.trees[draw];
        tree.bounds = bounds;
        tree.dirty = !tree.nodes.is_empty();
        let first = d.first_instance as usize;
        let last = first + d.instance_count as usize - 1;
        for page in first / PAGE..=last / PAGE {
            self.pages.mark(page * PAGE);
        }
        std::mem::replace(&mut tree.vertex_alpha, vertex_alpha) != vertex_alpha
    }

    pub(super) fn vertex_alpha(&self, draw: usize) -> bool {
        self.trees[draw].vertex_alpha
    }

    pub(super) fn mesh(&self, d: &crate::scene::Draw) -> (&[Vec3], &[[u32; 3]]) {
        let first = d.first_index as usize / 3;
        (
            &self.positions,
            &self.triangles[first..first + d.index_count as usize / 3],
        )
    }

    pub(super) fn half_size(&self, draw: usize, sphere: [f32; 4]) -> Vec3 {
        self.trees[draw].bounds.half_size(sphere)
    }

    pub(super) fn limits(&self, draw: usize) -> (Vec3, Vec3) {
        let b = self.trees[draw].bounds;
        (b.low, b.high)
    }

    pub(super) fn project(
        &mut self,
        scene: &Scene,
        clip: &Projection,
        rows: std::ops::Range<u32>,
        gap: u32,
        out: &mut Vec<std::ops::Range<u32>>,
    ) {
        if rows.is_empty() {
            return;
        }
        self.pages.refit(scene, &self.trees, usize::MAX);
        let first = rows.start as usize / PAGE;
        let last = (rows.end as usize).div_ceil(PAGE);
        for page in first..last {
            let start = (page * PAGE) as u32;
            let mut next = rows.start.max(start)..rows.end.min(start + PAGE as u32);
            match clip.coverage(&self.pages.pages[page]) {
                Coverage::Outside => continue,
                Coverage::Inside => {}
                Coverage::Partial => {
                    // The box may span a gap between lines of equipment.
                    let visible =
                        |&i: &u32| clip.coverage(&self.pages.rows[i as usize]) != Coverage::Outside;
                    let Some(first) = next.find(visible) else {
                        continue;
                    };
                    next = first..next.rfind(visible).unwrap_or(first) + 1;
                }
            }
            if let Some(prev) = out.last_mut()
                && next.start - prev.end <= gap
            {
                prev.end = next.end;
            } else {
                out.push(next);
            }
        }
    }

    pub fn draw_for(&self, row: u32) -> usize {
        self.pages.draw[row as usize]
    }

    pub fn moved(&mut self, rows: &[u32]) {
        for &row in rows {
            self.pages.mark(row as usize);
        }
    }

    pub fn cast(&mut self, scene: &Scene, origin: Vec3, direction: Vec3, far: f32) -> Vec<Hit> {
        let mut hits = Vec::new();
        let len = dot(direction, direction).sqrt();
        if far.is_nan()
            || far < 0.
            || !len.is_finite()
            || len == 0.
            || !origin.iter().all(|x| x.is_finite())
        {
            return hits;
        }
        let ray = Ray {
            origin,
            direction: direction.map(|x| x / len),
        };
        // Triangle tests prefer the first hit at a tie. Include an exact endpoint.
        let limit = far.next_up();
        let pages = &mut self.pages;
        pages.refit(scene, &self.trees, usize::MAX);
        for (page, bounds) in pages.pages.iter().enumerate() {
            if !bounds.hit(ray, limit) {
                continue;
            }
            let start = page * PAGE;
            for row in start..(start + PAGE).min(pages.rows.len()) {
                if !pages.rows[row].hit(ray, limit) {
                    continue;
                }
                let m = &scene.instances[row].model;
                let Some((local, axes)) = ray.local(m) else {
                    continue;
                };
                let i = pages.draw[row];
                let d = &scene.draws[i];
                let flags = scene.surfaces[row].flags;
                let first = (d.first_index / 3) as usize;
                let triangles = &self.triangles[first..first + (d.index_count / 3) as usize];
                let mut hit = Hit {
                    row: row as u32,
                    distance: limit,
                    normal: [0.; 3],
                };
                self.trees[i].cast(&self.positions, triangles, local, flags, &mut hit);
                if hit.distance < limit {
                    let n = hit.normal;
                    let world = std::array::from_fn(|j| {
                        axes[0][j] * n[0] + axes[1][j] * n[1] + axes[2][j] * n[2]
                    });
                    let scale = dot(world, world)
                        .sqrt()
                        .copysign(-dot(world, ray.direction));
                    hit.normal = world.map(|v| v / scale);
                    hits.push(hit);
                }
            }
        }
        hits.sort_by(|a, b| a.distance.total_cmp(&b.distance));
        hits
    }
}
impl Renderer {
    pub fn pick_bounds_pending(&self) -> bool {
        !self.picking.pages.changed.is_empty()
    }

    /// Refit at most 4096 rows between jobs. A query completes any remaining pages.
    pub fn prepare_pick_bounds(&mut self) {
        self.picking
            .pages
            .refit(&self.scene, &self.picking.trees, 4096 / PAGE)
    }

    /// The nearest triangle of each visible instance, ordered by world-space distance.
    pub fn ray(&mut self, origin: Vec3, direction: Vec3) -> Vec<Hit> {
        self.ray_to(origin, direction, f32::INFINITY)
    }

    /// Limit the page, instance and triangle tests to a distance in world metres.
    pub fn ray_to(&mut self, origin: Vec3, direction: Vec3, far: f32) -> Vec<Hit> {
        self.picking.cast(&self.scene, origin, direction, far)
    }

    /// Update the vertices, cull bounds and pick data for one exclusive, fixed-topology draw.
    pub fn deform(&mut self, draw: u32, values: &[f32], sphere: [f32; 4]) -> Result<(), String> {
        let d = self
            .scene
            .draws
            .get(draw as usize)
            .ok_or("Invalid dynamic mesh")?;
        if !sphere.iter().all(|x| x.is_finite()) || sphere[3] < 0. {
            return Err("Invalid dynamic bounds".into());
        }
        let vertices: &[Vertex] =
            bytemuck::try_cast_slice(values).map_err(|_| "Invalid vertex record")?;
        let range = self.picking.exclusive[draw as usize]
            .as_ref()
            .ok_or("Shared dynamic vertices")?;
        let (first, end) = (range.start, range.end);
        if vertices.len() != end - first
            || vertices.iter().any(|v| {
                !v.position
                    .iter()
                    .chain(&v.normal)
                    .chain(&v.uv)
                    .chain(&v.light_uv)
                    .all(|x| x.is_finite())
            })
        {
            return Err("Invalid deformation or changed topology".into());
        }
        let mut bounds = Bounds::EMPTY;
        let mut vertex_alpha = false;
        for (p, v) in self.picking.positions[first..end].iter_mut().zip(vertices) {
            *p = v.position;
            vertex_alpha |= v.tint >> 24 != 255;
            bounds.include(Bounds { low: *p, high: *p });
        }
        if let Some(floor) = &mut self.assets.floor {
            floor.geometry_changed(self.scene.surfaces[d.first_instance as usize]);
        }
        self.assets.surface_passes.materials_dirty |=
            self.picking
                .deformed(draw as usize, d, bounds, vertex_alpha);
        let first_instance = d.first_instance;
        self.scene.draws[draw as usize].sphere = sphere;
        self.restore_reflection_meshes(&[draw]);
        if crate::shadows::large(&self.scene.draws[draw as usize]) {
            self.tables.shadows.invalidate();
        }
        if crate::DIRECT {
            self.tables.spans.invalidate(draw as usize);
        }
        if let Some(culling) = &mut self.tables.culling {
            culling.deform(&self.queue, draw as usize);
            let row = sections::DrawBounds::new(first_instance, sphere, bounds);
            culling.write_bounds(&self.queue, draw as usize, &[row]);
        }
        self.queue.write_buffer(
            &self.assets.vertices,
            (first * size_of::<Vertex>()) as u64,
            bytemuck::cast_slice(vertices),
        );
        if self.scene.shadow.is_some() {
            self.shadow_dirty = true;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn triangle_rows(count: u32) -> (Index, Scene) {
        let bytes = crate::tests::packet();
        let mut upload = Upload::parse(&bytes).unwrap();
        for (v, p) in
            upload
                .vertices
                .to_mut()
                .iter_mut()
                .zip([[1., -1., 0.], [3., -1., 0.], [2., 1., 0.]])
        {
            v.position = p;
        }
        upload.scene.grow(&[0, count - 1]).unwrap();
        let mut index = Index::default();
        index.add(&upload);
        let mut scene = upload.scene;
        let first = scene.instances[0];
        for (i, row) in scene.instances.iter_mut().enumerate() {
            *row = first;
            row.model[14] = -(i as f32);
        }
        index.layout(&scene);
        (index, scene)
    }

    #[test]
    fn picking_finishes_an_idle_refit_and_includes_edits_to_already_prepared_pages() {
        let (mut index, mut scene) = triangle_rows(101);
        index.pages.refit(&scene, &index.trees, 2);
        assert_eq!(index.pages.changed, [0, 1]);
        scene.instances[100].model[14] = 0.25;
        scene.instances[0].color[3] = 0.;
        index.moved(&[0, 100, 100]);
        assert_eq!(index.pages.changed, [0, 1, 3]);
        let hits = index.cast(&scene, [2., 0., 1.], [0., 0., -1.], 1.);
        assert_eq!(hits.len(), 1);
        assert_eq!((hits[0].row, hits[0].distance), (100, 0.75));
        assert!(index.pages.changed.is_empty());
        assert!(index.pages.dirty.iter().all(|&p| !p));
    }

    #[test]
    fn reach_includes_the_endpoint_and_refits_only_moved_pages() {
        let (mut index, mut scene) = triangle_rows(101);
        let ray = |i: &mut Index, s: &Scene, far| i.cast(s, [2., 0., 1.], [0., 0., -2.], far);
        for (max, expected) in [
            (f32::INFINITY, 101),
            (101., 101),
            (33., 33),
            (32.99, 32),
            (1., 1),
            (0., 0),
            (-1., 0),
            (f32::NAN, 0),
        ] {
            let hits = ray(&mut index, &scene, max);
            assert_eq!(hits.len(), expected);
            for (i, hit) in hits.iter().enumerate() {
                assert_eq!(hit.row as usize, i);
                assert_eq!(hit.distance, i as f32 + 1.);
                assert_eq!(hit.normal, [0., 0., 1.]);
            }
        }
        assert!(index.pages.changed.is_empty());
        scene.instances[0].color[3] = 0.;
        scene.instances[33].model[14] = 0.5;
        scene.instances[34].model[14] = 0.5;
        scene.instances[35].model[0] = 0.;
        index.moved(&[0, 33, 34, 35, 33]);
        assert_eq!(index.pages.changed, [0, 1]);
        let hits = ray(&mut index, &scene, 1.);
        assert_eq!(hits.iter().map(|h| h.row).collect::<Vec<_>>(), [33, 34]);
        assert_eq!(ray(&mut index, &scene, f32::INFINITY).len(), 99);
        scene.draws.clear();
        scene.instances.clear();
        scene.surfaces.clear();
        index.layout(&scene);
        assert!(ray(&mut index, &scene, f32::INFINITY).is_empty());
    }

    #[test]
    fn instance_index_matches_world_triangles_under_scale_rotation_and_shear() {
        let (mut index, mut scene) = triangle_rows(167);
        let mut state = 47_u32;
        let mut rnd = || {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            state as f32 / u32::MAX as f32
        };
        for part in &mut scene.instances {
            let (s, c) = (rnd() * 6.).sin_cos();
            let x = 0.1 + rnd();
            part.model = [
                c * x,
                0.,
                s * x,
                0.,
                rnd() * 0.4,
                0.2 + rnd(),
                0.,
                0.,
                -s,
                0.,
                c,
                0.,
                rnd() * 6. - 3.,
                rnd() * 3. - 1.5,
                rnd() * 6. - 3.,
                1.,
            ];
        }
        let mut total = 0;
        for i in 0..500 {
            let origin = [rnd() * 6. - 3., rnd() * 4. - 2., 6.];
            let d = [rnd() * 0.5 - 0.25, rnd() * 0.25 - 0.125, -1.];
            let ray = Ray {
                origin,
                direction: d.map(|x| x / dot(d, d).sqrt()),
            };
            let far = if i % 2 == 0 {
                f32::INFINITY
            } else {
                rnd() * 10.
            };
            let actual = index.cast(&scene, origin, d, far);
            let mut expected = Vec::new();
            for (row, item) in scene.instances.iter().enumerate() {
                let m = &item.model;
                let points = index.triangles[0].map(|k| {
                    let [x, y, z] = index.positions[k as usize];
                    std::array::from_fn(|j| x * m[j] + y * m[j + 4] + z * m[j + 8] + m[j + 12])
                });
                let mut hit = Hit {
                    row: row as u32,
                    distance: f32::INFINITY,
                    normal: [0.; 3],
                };
                ray.triangle(points, 0, &mut hit);
                if hit.distance.is_finite() && hit.distance <= far {
                    let n = hit.normal;
                    hit.normal = n.map(|x| x / dot(n, n).sqrt().copysign(-dot(n, ray.direction)));
                    expected.push(hit);
                }
            }
            expected.sort_by(|a, b| a.distance.total_cmp(&b.distance));
            assert_eq!(actual.len(), expected.len(), "ray {i}");
            total += actual.len();
            for (a, b) in actual.iter().zip(expected) {
                assert_eq!(a.row, b.row);
                assert!((a.distance - b.distance).abs() < 1e-4);
                assert!(dot(a.normal, b.normal) > 0.9999);
            }
        }
        assert!(total > 500);
    }

    #[test]
    fn multiple_passes_keep_shared_vertices_immutable() {
        let bytes = crate::tests::packet();
        let mut upload = Upload::parse(&bytes).unwrap().tiled(2).unwrap();
        upload.scene.draws[0].instance_count = 1;
        upload.scene.draws.push(crate::scene::Draw {
            first_instance: 1,
            ..upload.scene.draws[0]
        });
        let mut index = Index::default();
        index.add(&upload);
        assert_eq!(index.exclusive, [None, None]);
        assert_eq!(index.trees.meshes.len(), 1);
        assert_eq!(index.trees.by_draw, [0, 0]);
    }

    #[test]
    fn tree_matches_brute_force_on_parallel_and_oblique_rays() {
        let mut positions = vec![];
        let mut indices = vec![];
        for y in 0..12 {
            for x in 0..23 {
                let base = positions.len() as u32;
                for [a, b] in [[0., 0.], [1., 0.], [0., 1.]] {
                    positions.push([x as f32 + a, y as f32 + b, x as f32 * 0.01]);
                }
                indices.push([base, base + 1, base + 2])
            }
        }
        let mut tree = Tree::new(&positions, &indices, false);
        let storage = tree.nodes.as_ptr();
        for i in 0..800 {
            if i == 400 {
                for p in &mut positions {
                    p[0] = 22. - p[0];
                    p[2] -= 0.8;
                }
                tree.dirty = true;
            }
            let i = i % 400;
            let ray = Ray {
                origin: [(i % 23) as f32 + 0.2, (i / 23) as f32 + 0.1, 1.],
                direction: [(i % 4) as f32 * 0.37, 0., -1.],
            };
            let empty = || Hit {
                row: 0,
                distance: f32::INFINITY,
                normal: [0.; 3],
            };
            let mut brute = empty();
            let mut fast = empty();
            for t in &indices {
                ray.triangle(t.map(|j| positions[j as usize]), 0, &mut brute)
            }
            tree.cast(&positions, &indices, ray, 0, &mut fast);
            assert!(!tree.dirty);
            assert_eq!(storage, tree.nodes.as_ptr());
            if i == 0 {
                assert_eq!(tree.bounds.low, Bounds::of(&positions, &indices).low);
            }
            assert_eq!(brute.distance, fast.distance);
        }
    }
}
