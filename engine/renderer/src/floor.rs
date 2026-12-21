//! One view-independent elevation for each wall and a plan of the roof.
//! Reuse the scene's meshes, material pages and transforms, including pieces
//! currently hidden by the camera cutaway. Only the cache needs extra pixels.
mod pyramid;
mod reduced;
#[cfg(test)]
mod tests;
use crate::{
    Instance, Renderer, Vertex,
    scene::{FLOOR, Surface},
};
use pyramid::{Pyramid, Samples};
pub(crate) use reduced::Reduced;
use wgpu::{BindGroupEntry as Entry, BindingResource as Resource};

pub(super) const SAMPLES: u32 = 4;
const WIDTH: u32 = 832;
const HEIGHT: u32 = 768;

// The slab transform and extents come from the picking mesh. The four
// elevation strips and the roof plan use the same building coordinates.
#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct Room {
    origin: [f32; 4],
    basis: [f32; 4],
    lamp: [f32; 2],
    wall_filter: [f32; 2],
    sky: [f32; 4],
}

impl Room {
    fn visible(self, vp: &[f32; 16], eye: [f32; 4]) -> bool {
        let [x, y, z, _] = self.origin;
        if eye[1] <= y {
            return false;
        }
        // Test the four corners against the six clip planes. The concrete
        // extends a quarter metre beyond each wall.
        let [c, s, a, b] = self.basis;
        let mut outside = 63;
        for u in [a + 0.25, -a - 0.25] {
            for v in [b + 0.25, -b - 0.25] {
                let wx = x + u * c - v * s;
                let wz = z + u * s + v * c;
                let p = |i: usize| vp[i] * wx + vp[4 + i] * y + vp[8 + i] * wz + vp[12 + i];
                let [x, y, z, w] = [p(0), p(1), p(2), p(3)];
                outside &= (x < -w) as u8
                    | ((x > w) as u8) << 1
                    | ((y < -w) as u8) << 2
                    | ((y > w) as u8) << 3
                    | ((z < 0.) as u8) << 4
                    | ((z > w) as u8) << 5;
                if outside == 0 {
                    return true;
                }
            }
        }
        false
    }
}

#[derive(Default)]
pub(super) struct Plan {
    pub height: f32,
    pub mode: f32,
    pub capture: bool,
    pub rebind: bool,
    pub mirror: bool,
}

struct Image {
    color: Pyramid,
    samples: Samples,
}
pub(super) struct Floor {
    pub passes: crate::bundles::Pipelines,
    pub compute: Option<wgpu::ComputePipeline>,
    image: Option<Image>,

    project: wgpu::RenderPipeline,
    reduce: wgpu::RenderPipeline,
    tent: wgpu::RenderPipeline,
    sampler: wgpu::Sampler,
    room: wgpu::Buffer,
    warehouse: Pyramid,
    layers: std::collections::HashSet<u32>,
    pub dirty: bool,
    frame: Option<Room>,
    capture: bool,
    last_view: Option<[f32; 16]>,
}

impl Floor {
    pub fn new(device: &wgpu::Device, shader: &wgpu::ShaderModule) -> Self {
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        let room = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Warehouse frame"),
            size: size_of::<Room>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let project = pyramid::pipeline(
            device,
            "Warehouse projections",
            concat!(
                include_str!("lighting.wgsl"),
                include_str!("floor/room.wgsl"),
                include_str!("floor/probe.wgsl")
            ),
            "project",
            "paint",
            &[
                Some(wgpu::VertexBufferLayout {
                    array_stride: size_of::<Vertex>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &wgpu::vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Float32x2],
                }),
                Some(wgpu::VertexBufferLayout {
                    array_stride: size_of::<Instance>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &wgpu::vertex_attr_array![4=>Float32x4,5=>Float32x4,6=>Float32x4,7=>Float32x4,8=>Float32x4],
                }),
                Some(wgpu::VertexBufferLayout {
                    array_stride: size_of::<Surface>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &wgpu::vertex_attr_array![9=>Uint32x4],
                }),
            ],
        );
        let reduce = pyramid::pipeline(
            device,
            "Floor reflection filter",
            include_str!("floor/reduce.wgsl"),
            "triangle",
            "reduce",
            &[],
        );
        // Draw bundles need valid bindings even before a slab is visible.
        let warehouse = Pyramid::new(device, &reduce, &sampler, 1, 1, 1);
        let tent = pyramid::pipeline(
            device,
            "Floor footprint",
            include_str!("floor/reduce.wgsl"),
            "triangle",
            "tent",
            &[],
        );
        let compute = (!crate::DIRECT).then(|| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Cull reflected equipment"),
                layout: None,
                module: shader,
                entry_point: Some("reflect_rows"),
                compilation_options: Default::default(),
                cache: None,
            })
        });
        Self {
            passes: crate::bundles::Pipelines::mirror(device, shader, pyramid::FORMAT),
            compute,
            image: None,
            tent,
            project,
            reduce,
            room,
            sampler,
            warehouse,
            dirty: true,
            frame: None,
            capture: false,
            last_view: None,
            layers: Default::default(),
        }
    }

    fn prepare(&mut self, device: &wgpu::Device, size: wgpu::Extent3d, equipment: bool) -> bool {
        let first = self.warehouse.view.texture().width() == 1;
        if first {
            self.warehouse = Pyramid::new(device, &self.reduce, &self.sampler, WIDTH, HEIGHT, 6);
        }
        if !equipment {
            return first;
        }
        // Round to full texels at the last mip. A minor resize can
        // keep the same targets, views and recorded draw commands.
        let scale = |n: u32| (n * 2).div_ceil(5).next_multiple_of(16);
        let (w, h) = (scale(size.width), scale(size.height));
        if self.image.as_ref().is_some_and(|image| {
            let t = image.color.view.texture();
            t.width() == w && t.height() == h
        }) {
            return first;
        }
        let color = Pyramid::new(device, &self.tent, &self.sampler, w, h, 5);
        let samples = Samples::new(device, &color);
        self.image = Some(Image { color, samples });
        self.invalidate_image();
        true
    }
    pub fn warehouse_entries(&self) -> [Entry<'_>; 3] {
        [
            Entry {
                binding: 15,
                resource: self.room.as_entire_binding(),
            },
            Entry {
                binding: 16,
                resource: Resource::TextureView(&self.warehouse.view),
            },
            Entry {
                binding: 17,
                resource: Resource::Sampler(&self.sampler),
            },
        ]
    }
    pub fn entries(&self) -> [Entry<'_>; 4] {
        let [room, warehouse, sampler] = self.warehouse_entries();
        [
            room,
            warehouse,
            sampler,
            Entry {
                binding: 18,
                resource: Resource::TextureView(
                    self.image
                        .as_ref()
                        .map_or(&self.warehouse.view, |i| &i.color.view),
                ),
            },
        ]
    }
    pub fn invalidate_image(&mut self) {
        self.last_view = None;
    }
    pub fn geometry_changed(&mut self, surface: Surface) {
        self.dirty |= surface.building();
        self.invalidate_image();
    }
    pub fn texture_changed(&mut self, layer: u32) {
        self.invalidate_image();
        self.dirty |= self.layers.contains(&layer);
    }
    // Completing one mip exposes all its layers, including earlier chunks.
    pub fn page_refined(&mut self) {
        self.invalidate_image();
        self.dirty |= self.layers.iter().any(|&i| i < 256);
    }
    pub fn texture_bytes(&self) -> u64 {
        self.warehouse.bytes
            + self
                .image
                .as_ref()
                .map_or(0, |i| i.color.bytes + i.samples.bytes)
    }
    pub fn buffer_bytes(&self) -> u64 {
        self.room.size()
    }
}

// The hangers extend to the deck. Weight triangles by their footprint
// so the light plane follows the broad face even on a tall fixture.
fn fixture_height(m: &[f32; 16], positions: &[[f32; 3]], triangles: &[[u32; 3]]) -> f32 {
    let mut height = 0.;
    let mut area = 0.;
    for t in triangles {
        let [a, b, c] = t.map(|i| {
            let [x, y, z] = positions[i as usize];
            std::array::from_fn::<_, 3, _>(|k| x * m[k] + y * m[k + 4] + z * m[k + 8])
        });
        let weight = ((b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2])).abs();
        area += weight;
        height += (a[1] + b[1] + c[1]) * weight;
    }
    m[13] + height / (3. * area.max(1e-9))
}

impl Renderer {
    pub(super) fn reflect_equipment(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        start: &mut crate::Stamp<'_>,
    ) -> usize {
        let f = self.assets.floor.as_ref().unwrap();
        let bundle = self.tables.mirror.as_ref().unwrap();
        if let Some(c) = &self.tables.culling {
            let (inputs, template) = c.reflected.as_ref().unwrap();
            encoder.copy_buffer_to_buffer(template, 0, &c.indirect, 0, template.size());
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("Reflected rows"),
                timestamp_writes: start.take().map(|(q, i)| wgpu::ComputePassTimestampWrites {
                    query_set: q,
                    beginning_of_pass_write_index: Some(i),
                    end_of_pass_write_index: None,
                }),
            });
            pass.set_pipeline(f.compute.as_ref().unwrap());
            pass.set_bind_group(0, inputs, &[]);
            pass.dispatch_workgroups((self.scene.instances.len() as u32).div_ceil(64), 1, 1);
        }
        let image = f.image.as_ref().unwrap();
        let mut pass = image
            .samples
            .begin(encoder, "Reflected equipment", &image.color, start);
        pass.execute_bundles(std::iter::once(&bundle.commands));
        drop(pass);
        bundle.draw_count + image.color.filter(encoder, &f.tent)
    }

    fn ceiling(&self, ground: f32) -> [f32; 2] {
        let mut lamp = [0.; 2];
        for d in &self.scene.draws {
            let first = d.first_instance as usize;
            if !self.scene.surfaces[first].shell() {
                continue;
            }
            for j in first..first + d.instance_count as usize {
                let flags = self.scene.surfaces[j].flags;
                if flags >> 10 & 7 != 5 || self.scene.instances[j].color[3] == 0. {
                    continue;
                }
                lamp[1] = 1.;
                if flags & 4 == 0 {
                    continue;
                }
                let (positions, triangles) = self.picking.mesh(d);
                lamp[0] =
                    fixture_height(&self.scene.instances[j].model, positions, triangles) - ground;
                return lamp;
            }
        }
        lamp
    }

    fn room(&self) -> Option<Room> {
        for (i, d) in self.scene.draws.iter().enumerate() {
            let start = d.first_instance as usize;
            if self.scene.surfaces[start].flags & FLOOR == 0 {
                continue;
            }
            for j in start..start + d.instance_count as usize {
                let floor = &self.scene.instances[j];
                if floor.color[3] <= 0. {
                    continue;
                }
                let m = &floor.model;
                let (lo, hi) = self.picking.limits(i);
                // The floor extends 25 cm under the wall panels.
                let x = (hi[0] - lo[0]) * 0.5 - 0.25;
                let z = (hi[2] - lo[2]) * 0.5 - 0.25;
                if x <= 0. || z <= 0. {
                    continue;
                }
                // Keep the filter in metres as a longer wall spreads over
                // the same texels. Target twelve texels per metre using
                // the geometric mean of both axes.
                let height = self.scene.surfaces[j].light;
                let density =
                    WIDTH as f32 * (HEIGHT / 8) as f32 / (12_f32.powi(2) * height.max(0.01));
                let [sr, sg, sb] = self.environment.sky;
                return Some(Room {
                    origin: [m[12], m[13], m[14], height],
                    wall_filter: [x, z].map(|half| (density / (2. * half)).sqrt().min(1.)),
                    basis: [m[0], m[2], x, z],
                    lamp: self.ceiling(m[13]),
                    sky: [sr, sg, sb, 0.],
                });
            }
        }
        None
    }

    pub(super) fn invalidate_mirror(&mut self) {
        if let Some(floor) = &mut self.assets.floor {
            floor.invalidate_image();
        }
    }
    pub(super) fn plan_floor(&mut self, vp: [f32; 16], eye: [f32; 4]) -> Plan {
        let Some(f) = &self.assets.floor else {
            return Plan::default();
        };
        if f.dirty {
            let room = self.room();
            let f = self.assets.floor.as_mut().unwrap();
            f.dirty = false;
            f.capture = true;
            f.frame = room;
            f.invalidate_image();
        }
        let f = self.assets.floor.as_mut().unwrap();
        let Some(room) = f.frame.filter(|r| r.visible(&vp, eye)) else {
            return Plan::default();
        };
        let equipment = self.tables.equipment != 0;
        let rebind = f.prepare(&self.device, self.targets.size, equipment);
        let mirror = equipment && (self.shadow_dirty || f.last_view != Some(vp));
        if mirror {
            f.last_view = Some(vp);
        }
        Plan {
            height: room.origin[1],
            mode: if equipment { 2. } else { 1. },
            capture: std::mem::take(&mut f.capture),
            rebind,
            mirror,
        }
    }
    pub(super) fn cache_warehouse(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        start: &mut crate::Stamp<'_>,
    ) {
        let a = &mut self.assets;
        let f = a.floor.as_mut().unwrap();
        f.layers.clear();
        self.queue
            .write_buffer(&f.room, 0, bytemuck::bytes_of(&f.frame.unwrap()));
        // The static capture never needs to retain multisampled attachments.
        let samples = Samples::new(&self.device, &f.warehouse);
        let layout = f.project.get_bind_group_layout(0);
        let mut pass = samples.begin(encoder, "Warehouse elevations", &f.warehouse, start);
        pass.set_pipeline(&f.project);
        pass.set_vertex_buffer(0, a.vertices.slice(..));
        pass.set_index_buffer(a.indices.slice(..), wgpu::IndexFormat::Uint32);
        let mut last_page = usize::MAX;
        for (i, d) in self.scene.draws.iter().enumerate() {
            let first = d.first_instance as usize;
            if !self.scene.surfaces[first].shell() {
                continue;
            }
            let page = a.maps.page_for(i);
            let mut live = false;
            for j in first..first + d.instance_count as usize {
                if self.scene.instances[j].color[3] == 0. {
                    continue;
                }
                live = true;
                let mat = self.scene.surfaces[j];
                for layer in [mat.albedo, mat.light_map] {
                    if layer != 0 {
                        f.layers.insert((page as u32) << 8 | layer);
                    }
                }
            }
            if !live {
                continue;
            }
            if page != last_page {
                let inputs = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("Warehouse inputs"),
                    layout: &layout,
                    entries: &[
                        Entry {
                            binding: 0,
                            resource: f.room.as_entire_binding(),
                        },
                        Entry {
                            binding: 1,
                            resource: Resource::TextureView(a.maps.view(page)),
                        },
                        Entry {
                            binding: 2,
                            resource: Resource::Sampler(&a.sampler),
                        },
                    ],
                });
                pass.set_bind_group(0, &inputs, &[]);
                last_page = page;
            }
            pass.set_vertex_buffer(
                1,
                self.tables
                    .instances
                    .slice((first * size_of::<Instance>()) as u64..),
            );
            pass.set_vertex_buffer(
                2,
                self.tables
                    .appearances
                    .slice((first * size_of::<Surface>()) as u64..),
            );
            pass.draw_indexed(
                d.first_index..d.first_index + d.index_count,
                0,
                0..d.instance_count,
            );
            self.frame_draws += 1;
        }
        drop(pass);
        self.frame_draws += f.warehouse.filter(encoder, &f.reduce);
    }
}
