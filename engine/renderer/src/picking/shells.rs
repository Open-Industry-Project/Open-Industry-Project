//! Solver vertices are world positions. A shell keeps its topology and tint between samples.
use super::{Bounds, Index, Vec3, sections::DrawBounds};
use crate::{Renderer, Vertex, scene::Draw};
use std::mem::size_of;

#[derive(Default)]
pub(super) struct Batch {
    vertices: Vec<Vertex>,
    bounds: Vec<Bounds>,
    draws: Vec<DrawBounds>,
}

// Accumulate area weighted normals at the same precision as an authored mesh.
fn expand(
    vertices: &mut Vec<Vertex>,
    points: &[Vec3],
    triangles: &[[u32; 3]],
    first: usize,
) -> Result<(Bounds, [f32; 4]), String> {
    let start = vertices.len();
    let mut lo = points[0];
    let mut hi = lo;
    for &p in points {
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
        vertices.push(Vertex {
            position: p,
            normal: [0.; 3],
            uv: [0.; 2],
            light_uv: [0.; 2],
            tint: u32::MAX,
        });
    }
    let vertices = &mut vertices[start..];
    for tri in triangles {
        let [a, b, c] = tri.map(|id| id as usize - first);
        let edge = |end: usize| -> [f64; 3] {
            std::array::from_fn(|k| points[end][k] as f64 - points[a][k] as f64)
        };
        let [x, y, z] = edge(b);
        let [u, v, w] = edge(c);
        let n = [y * w - z * v, z * u - x * w, x * v - y * u];
        for j in [a, b, c] {
            let dst = &mut vertices[j].normal;
            for k in 0..3 {
                dst[k] = (dst[k] as f64 + n[k]) as f32;
            }
        }
    }
    let center: [f64; 3] = std::array::from_fn(|k| (lo[k] as f64 + hi[k] as f64) * 0.5);
    let mut radius = 0_f64;
    for vertex in vertices {
        let mut distance = 0.;
        let mut length = 0.;
        for (k, mid) in center.iter().enumerate() {
            let delta = vertex.position[k] as f64 - mid;
            distance += delta * delta;
            let n = vertex.normal[k] as f64;
            length += n * n;
        }
        radius = radius.max(distance);
        if !length.is_finite() {
            return Err("Invalid shell normal".into());
        }
        if length > 0. {
            let inv = length.sqrt().recip();
            vertex.normal = vertex.normal.map(|x| (x as f64 * inv) as f32);
        }
    }
    let [x, y, z] = center.map(|v| v as f32);
    let r = radius.sqrt() as f32;
    if !r.is_finite() {
        return Err("Invalid shell radius".into());
    }
    Ok((Bounds { low: lo, high: hi }, [x, y, z, r]))
}

impl Index {
    // Validate every range before mutating pick or GPU state.
    fn prepare_shells(
        &mut self,
        groups: &[Draw],
        draws: &[u32],
        points: &[Vec3],
    ) -> Result<(), String> {
        if !points.iter().flatten().all(|x| x.is_finite()) {
            return Err("Non-finite shell".into());
        }
        let batch = &mut self.shells;
        batch.vertices.clear();
        batch.bounds.clear();
        batch.draws.clear();
        batch.vertices.reserve(points.len());
        let mut rest = points;
        for &id in draws {
            let i = id as usize;
            let range = self
                .exclusive
                .get(i)
                .and_then(Option::as_ref)
                .ok_or("Invalid shell draw")?;
            let (row, tail) = rest
                .split_at_checked(range.len())
                .ok_or("Short shell batch")?;
            rest = tail;
            let d = &groups[i];
            let start = (d.first_index / 3) as usize;
            let triangles = &self.triangles[start..start + (d.index_count / 3) as usize];
            let (bounds, sphere) = expand(&mut batch.vertices, row, triangles, range.start)?;
            batch.bounds.push(bounds);
            batch
                .draws
                .push(DrawBounds::new(d.first_instance, sphere, bounds));
        }
        if !rest.is_empty() {
            return Err("Excess shell positions".into());
        }
        Ok(())
    }
}

impl Renderer {
    /// One batch of untextured parcel shells, ordered by draw.
    pub fn shells(&mut self, draws: &[u32], points: &[Vec3]) -> Result<(), String> {
        let index = &mut self.picking;
        let groups = &mut self.scene.draws;
        index.prepare_shells(groups, draws, points)?;
        let mut offset = 0;
        for (j, &id) in draws.iter().enumerate() {
            let i = id as usize;
            let range = index.exclusive[i].as_ref().unwrap().clone();
            let end = offset + range.len();
            index.positions[range].copy_from_slice(&points[offset..end]);
            let bounds = index.shells.bounds[j];
            groups[i].sphere = index.shells.draws[j].sphere;
            if crate::shadows::large(&groups[i]) {
                self.tables.shadows.invalidate();
            }
            if let Some(floor) = &mut self.assets.floor {
                floor.geometry_changed(self.scene.surfaces[groups[i].first_instance as usize]);
            }
            self.assets.surface_passes.materials_dirty |=
                index.deformed(i, &groups[i], bounds, false);
            if let Some(culling) = &mut self.tables.culling {
                culling.deform(&self.queue, i);
            } else {
                self.tables.spans.invalidate(i);
            }
            offset = end;
        }
        offset = 0;
        let mut pending = index.shells.draws.as_slice();
        for run in draws.chunk_by(|a, b| {
            *b == *a + 1
                && index.exclusive[*a as usize].as_ref().unwrap().end
                    == index.exclusive[*b as usize].as_ref().unwrap().start
        }) {
            let begin = run[0] as usize;
            let first = index.exclusive[begin].as_ref().unwrap().start;
            let from = offset;
            let last = begin + run.len() - 1;
            offset += index.exclusive[last].as_ref().unwrap().end - first;
            if let Some(culling) = &self.tables.culling {
                let (rows, rest) = pending.split_at(run.len());
                culling.write_bounds(&self.queue, begin, rows);
                pending = rest;
            }
            self.queue.write_buffer(
                &self.assets.vertices,
                (first * size_of::<Vertex>()) as u64,
                bytemuck::cast_slice(&index.shells.vertices[from..offset]),
            );
        }
        self.restore_reflection_meshes(draws);
        if self.scene.shadow.is_some() && !draws.is_empty() {
            self.shadow_dirty = true;
        }
        Ok(())
    }
}

#[test]
fn shell_normals_use_the_original_topology_with_a_vertex_offset() {
    let mut v = Vec::new();
    let tri = [[4, 5, 6], [4, 6, 7]];
    let points = [[1., 2., 3.], [3., 2., 3.], [3., 4., 3.], [1., 4., 3.]];
    let (bounds, sphere) = expand(&mut v, &points, &tri, 4).unwrap();
    assert_eq!(bounds.low, points[0]);
    assert_eq!(bounds.high, points[2]);
    assert!(
        v.iter()
            .all(|row| row.normal == [0., 0., 1.] && row.tint == u32::MAX)
    );
    assert_eq!(sphere, [2., 3., 3., 2_f32.sqrt()]);
    expand(&mut v, &[[2.; 3]; 4], &tri, 4).unwrap();
    assert!(v[4..].iter().all(|row| row.normal == [0.; 3]));
}
