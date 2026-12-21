//! Repeated rollers and fasteners contain bevels below the width of
//! a blurred sample. Collapse only their reflection indices. The vertex
//! buffer, model matrices, material coordinates and pick mesh stay shared.
use crate::{Instance, Scene, picking::Index};
use std::ops::Range;
use wgpu::util::DeviceExt;

#[derive(Default)]
pub(crate) struct Reduced {
    pub buffer: Option<wgpu::Buffer>,
    pub ranges: Vec<Option<Range<u32>>>,
}

impl Reduced {
    pub fn new(device: &wgpu::Device, scene: &Scene, index: &Index) -> Self {
        let mut out = Vec::new();
        let ranges = scene
            .draws
            .iter()
            .enumerate()
            .map(|(i, d)| {
                let first = d.first_instance as usize;
                let surface = scene.surfaces[first];
                if d.instance_count < 64
                    || d.index_count < 3 * 24
                    || d.instance_count.saturating_mul(d.index_count) < 3 * 65_536
                    || !surface.equipment()
                {
                    return None;
                }
                let (lo, hi) = index.limits(i);
                let rows = &scene.instances[first..first + d.instance_count as usize];
                let bins = resolution(rows, lo, hi)?;
                let (vertices, triangles) = index.mesh(d);
                let start = out.len();
                if let Some(shaft) = index.shaft(i, d) {
                    out.extend_from_slice(shaft.as_flattened());
                } else {
                    collapse(&mut out, vertices, triangles, lo, hi, bins);
                }
                if out.len() == start || (out.len() - start) * 2 > d.index_count as usize {
                    out.truncate(start);
                    return None;
                }
                Some(start as u32..out.len() as u32)
            })
            .collect();
        let buffer = (!out.is_empty()).then(|| {
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Reflected mesh indices"),
                usage: wgpu::BufferUsages::INDEX,
                contents: bytemuck::cast_slice(&out),
            })
        });
        Self { buffer, ranges }
    }
}

// Only simplify narrow fittings. Share one index range across the batch,
// sized for its largest visible instance even when the first slot is empty.
fn resolution(rows: &[Instance], lo: [f32; 3], hi: [f32; 3]) -> Option<[usize; 3]> {
    let mut scales = [0_f32; 3];
    for item in rows {
        if item.color[3] == 0. {
            continue;
        }
        for (k, s) in scales.iter_mut().enumerate() {
            let axis = &item.model[4 * k..4 * k + 3];
            *s = s.max(axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2]);
        }
    }
    let size: [f32; 3] = std::array::from_fn(|k| (hi[k] - lo[k]) * scales[k].sqrt());
    if size == [0.; 3] || size.iter().filter(|v| **v > 0.24).count() >= 2 {
        return None;
    }
    Some(size.map(|v| (v / 0.03).round().clamp(1., 64.) as usize))
}

fn collapse(
    out: &mut Vec<u32>,
    positions: &[[f32; 3]],
    triangles: &[[u32; 3]],
    lo: [f32; 3],
    hi: [f32; 3],
    bins: [usize; 3],
) {
    let mut cells = vec![(u32::MAX, f32::INFINITY); (bins[0] + 1) * (bins[1] + 1) * (bins[2] + 1)];
    let scales: [f32; 3] = std::array::from_fn(|k| bins[k] as f32 / (hi[k] - lo[k]).max(1e-9));
    let cell = |i: u32| {
        let p = positions[i as usize];
        let mut id = 0;
        let mut dist = 0.;
        for k in 0..3 {
            let t = (p[k] - lo[k]) * scales[k];
            let j = t.round().clamp(0., bins[k] as f32);
            dist += (t - j) * (t - j);
            id = id * (bins[k] + 1) + j as usize;
        }
        (id, dist)
    };
    for &i in triangles.iter().flatten() {
        let (id, dist) = cell(i);
        if dist < cells[id].1 {
            cells[id] = (i, dist);
        }
    }
    let mut used = std::collections::HashSet::new();
    for t in triangles {
        let mut t = t.map(|i| cells[cell(i).0].0);
        if t[0] == t[1] || t[0] == t[2] || t[1] == t[2] || t.contains(&u32::MAX) {
            continue;
        }
        if t[0] > t[1] && t[1] < t[2] {
            t.rotate_left(1);
        } else if t[0] > t[2] {
            t.rotate_right(1);
        }
        if used.insert(t) {
            out.extend(t);
        }
    }
}

// A fitted mesh can start with coincident vertices and separate them
// when it flexes. Its original vertices survive the index reduction.
impl crate::Renderer {
    pub(crate) fn restore_reflection_meshes(&mut self, draws: &[u32]) {
        let ranges = &mut self.tables.reduced.ranges;
        if ranges.is_empty() {
            return;
        }
        let mut changed = false;
        for &id in draws {
            let i = id as usize;
            if ranges[i].take().is_none() {
                continue;
            }
            changed = true;
            if let Some((_, template)) = self
                .tables
                .culling
                .as_ref()
                .and_then(|c| c.reflected.as_ref())
            {
                let d = &self.scene.draws[i];
                let command = [d.index_count, 0, d.first_index, 0, 0];
                self.queue.write_buffer(
                    template,
                    i as u64 * crate::COMMAND_BYTES,
                    bytemuck::bytes_of(&command),
                );
            }
        }
        if changed {
            self.record_draws();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identical_mesh_uses_the_largest_live_scale_in_either_order() {
        let row = |width: f32, alpha| {
            let mut model = [0.; 16];
            model[0] = width;
            model[5] = 0.04;
            model[10] = 1.5;
            Instance {
                model,
                color: [1., 1., 1., alpha],
            }
        };
        let empty = row(1., 0.);
        let a = row(0.02, 1.);
        let b = row(0.18, 1.);
        let bins = |rows: &[Instance]| resolution(rows, [0.; 3], [1.; 3]);
        assert_eq!(bins(&[empty]), None);
        assert_eq!(bins(&[empty, a, b]), bins(&[b, a]));
        assert!(bins(&[a, b]).unwrap()[0] > bins(&[a]).unwrap()[0]);
        assert_eq!(bins(&[a, row(1., 1.)]), None);
    }

    #[test]
    fn reduction_keeps_winding_without_degenerate_or_duplicate_triangles() {
        let points = [[0., 0., 0.], [0.01, 0., 0.], [1., 0., 0.], [0., 1., 0.]];
        let faces = [[0, 1, 2], [1, 2, 3], [2, 3, 0], [3, 2, 1]];
        let mut reduced = Vec::new();
        collapse(
            &mut reduced,
            &points,
            &faces,
            [0.; 3],
            [1., 1., 0.],
            [2, 2, 1],
        );
        assert_eq!(reduced, [0, 2, 3, 0, 3, 2]);
    }
}
