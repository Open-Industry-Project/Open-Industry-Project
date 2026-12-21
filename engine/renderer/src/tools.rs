//! The authoring pass uses the same camera and instance storage as the factory.
//! Only a change of selection uploads a row list. A moving selection needs no CPU outline work.
use crate::{Renderer, Usage, VIEW_DEPTH, Vertex};
use std::mem::size_of;
use std::ops::Range;

const MASK: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

struct Stream {
    data: wgpu::Buffer,
    count: u32,
}

impl Stream {
    fn new(device: &wgpu::Device, size: u64) -> Self {
        Self {
            data: device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Editor vertices"),
                size,
                usage: Usage::VERTEX | Usage::COPY_DST,
                mapped_at_creation: false,
            }),
            count: 0,
        }
    }

    fn put(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, bytes: &[u8], count: u32) {
        if bytes.len() as u64 > self.data.size() {
            *self = Self::new(device, bytes.len().next_power_of_two() as u64);
        }
        if !bytes.is_empty() {
            queue.write_buffer(&self.data, 0, bytes);
        }
        self.count = count;
    }
}

struct Mask {
    view: wgpu::TextureView,
    group: wgpu::BindGroup,
}

pub(crate) struct Tools {
    grid: wgpu::RenderPipeline,
    grid_view: wgpu::BindGroup,
    mark: wgpu::RenderPipeline,
    screen: wgpu::BindGroup,
    select: wgpu::RenderPipeline,
    edge: wgpu::RenderPipeline,
    mask: Option<Mask>,
    selected: Option<wgpu::BindGroup>,
    markers: Stream,
    rows: Stream,
    ranges: Vec<(Range<u32>, Range<u32>, u32)>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Layer {
    Mask,
    Overlay,
    Grid,
}

fn pipeline(
    r: &Renderer,
    shader: &wgpu::ShaderModule,
    vertex: &'static str,
    fragment: &'static str,
    buffers: &[Option<wgpu::VertexBufferLayout<'_>>],
    layer: Layer,
) -> wgpu::RenderPipeline {
    let mask = layer == Layer::Mask;
    let grid = layer == Layer::Grid;
    let in_scene = !mask;
    r.device
        .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(vertex),
            layout: None,
            vertex: wgpu::VertexState {
                module: shader,
                entry_point: Some(vertex),
                compilation_options: Default::default(),
                buffers,
            },
            primitive: Default::default(),
            depth_stencil: in_scene.then_some(wgpu::DepthStencilState {
                format: VIEW_DEPTH,
                depth_write_enabled: Some(false),
                depth_compare: grid.then_some(wgpu::CompareFunction::GreaterEqual),
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: wgpu::MultisampleState {
                count: if in_scene { r.scene.samples } else { 1 },
                ..Default::default()
            },
            fragment: Some(wgpu::FragmentState {
                module: shader,
                entry_point: Some(fragment),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: if mask { MASK } else { r.targets.format },
                    blend: (!mask).then_some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        })
}

fn bound<'a>(binding: u32, buffer: &'a wgpu::Buffer) -> wgpu::BindGroupEntry<'a> {
    wgpu::BindGroupEntry {
        binding,
        resource: buffer.as_entire_binding(),
    }
}

impl Tools {
    fn new(r: &Renderer) -> Self {
        let device = &r.device;
        let shader = &r.assets.surface_passes.shader;
        let mark = pipeline(
            r,
            shader,
            "mark",
            "paint",
            &[Some(wgpu::VertexBufferLayout {
                array_stride: 12,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: const { &wgpu::vertex_attr_array![0=>Float32x2,1=>Unorm8x4] },
            })],
            Layer::Overlay,
        );
        let grid = pipeline(r, shader, "ground", "ruler", &[], Layer::Grid);
        let grid_view = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Grid projection"),
            layout: &grid.get_bind_group_layout(0),
            entries: &[bound(0, &r.assets.camera)],
        });
        let screen = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Overlay colours"),
            layout: &mark.get_bind_group_layout(0),
            entries: &[bound(0, &r.assets.camera)],
        });
        let mut streams = vec![
            Some(wgpu::VertexBufferLayout {
                array_stride: size_of::<Vertex>() as u64,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: const { &wgpu::vertex_attr_array![0=>Float32x3] },
            }),
            Some(wgpu::VertexBufferLayout {
                array_stride: 8,
                step_mode: wgpu::VertexStepMode::Instance,
                attributes: const { &wgpu::vertex_attr_array![1=>Uint32,2=>Unorm8x4] },
            }),
        ];
        if crate::DIRECT {
            streams.push(Some(wgpu::VertexBufferLayout {
                array_stride: size_of::<crate::Instance>() as u64, step_mode: wgpu::VertexStepMode::Instance,
                attributes: const { &wgpu::vertex_attr_array![6=>Float32x4,7=>Float32x4,8=>Float32x4,9=>Float32x4,10=>Float32x4] },
            }));
        }
        let select = pipeline(r, shader, "selected", "write_mask", &streams, Layer::Mask);
        let edge = pipeline(r, shader, "screen", "edge", &[], Layer::Overlay);
        Self {
            mark,
            grid,
            grid_view,
            screen,
            select,
            edge,
            selected: None,
            mask: None,
            ranges: Vec::new(),
            markers: Stream::new(device, 4096),
            rows: Stream::new(device, 128),
        }
    }

    pub(crate) fn invalidate(&mut self) {
        self.selected = None;
        self.ranges.clear();
    }

    // A new project may need far fewer mask rows than the last selection.
    pub(crate) fn trim(&mut self, device: &wgpu::Device, instances: usize) {
        let ceiling = (instances as u64 * 8).max(128);
        if self.rows.data.size() > ceiling * 4 {
            self.rows = Stream::new(device, 128);
            self.ranges.shrink_to_fit();
        }
    }

    pub(crate) fn resize(&mut self) {
        self.mask = None;
    }

    pub(crate) fn draw_calls(&self) -> usize {
        self.ranges.len() + self.selected.is_some() as usize + (self.markers.count != 0) as usize
    }

    pub(crate) fn mask_allocated(&self) -> bool {
        self.mask.is_some()
    }

    pub(crate) fn buffer_bytes(&self) -> u64 {
        self.markers.data.size() + self.rows.data.size()
    }

    pub(crate) fn mask(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        device: &wgpu::Device,
        assets: &crate::Assets,
        instances: &wgpu::Buffer,
        size: wgpu::Extent3d,
    ) {
        let Some(selected) = self.selected.as_ref() else {
            return;
        };
        let mask = self.mask.get_or_insert_with(|| {
            let view = device
                .create_texture(&wgpu::TextureDescriptor {
                    label: Some("Selection mask"),
                    size,
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    texture_binding_view_dimension: None,
                    format: MASK,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: &[],
                })
                .create_view(&Default::default());
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Selection outline"),
                layout: &self.edge.get_bind_group_layout(0),
                entries: &[
                    bound(0, &assets.camera),
                    wgpu::BindGroupEntry {
                        binding: 11,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                ],
            });
            Mask { view, group }
        });
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("Selected geometry"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &mask.view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            })],
            ..Default::default()
        });
        pass.set_pipeline(&self.select);
        pass.set_bind_group(0, selected, &[]);
        pass.set_vertex_buffer(0, assets.vertices.slice(..));
        pass.set_vertex_buffer(1, self.rows.data.slice(..));
        pass.set_index_buffer(assets.indices.slice(..), wgpu::IndexFormat::Uint32);
        for (mesh, rows, first) in &self.ranges {
            if crate::DIRECT {
                pass.set_vertex_buffer(1, self.rows.data.slice((rows.start as u64) * 8..));
                pass.set_vertex_buffer(
                    2,
                    instances.slice((*first as u64) * size_of::<crate::Instance>() as u64..),
                );
                pass.draw_indexed(mesh.clone(), 0, 0..rows.len() as u32);
            } else {
                pass.draw_indexed(mesh.clone(), 0, rows.clone());
            }
        }
    }

    pub(crate) fn draw_grid(&self, pass: &mut wgpu::RenderPass<'_>) {
        pass.set_pipeline(&self.grid);
        pass.set_bind_group(0, &self.grid_view, &[]);
        pass.draw(0..6, 0..1);
    }
    pub(crate) fn paint(&self, pass: &mut wgpu::RenderPass<'_>) {
        if self.selected.is_some()
            && let Some(mask) = &self.mask
        {
            pass.set_pipeline(&self.edge);
            pass.set_bind_group(0, &mask.group, &[]);
            pass.draw(0..3, 0..1);
        }
        if self.markers.count != 0 {
            pass.set_pipeline(&self.mark);
            pass.set_bind_group(0, &self.screen, &[]);
            pass.set_vertex_buffer(0, self.markers.data.slice(..));
            pass.draw(0..self.markers.count, 0..1);
        }
    }
}

impl Renderer {
    pub fn set_grid(&mut self, interval: f32, size: f32) {
        self.grid = if interval.is_finite() && size.is_finite() && interval > 0. && size > 0. {
            if self.tools.is_none() {
                self.tools = Some(Tools::new(self));
            }
            [interval, size]
        } else {
            [0.; 2]
        };
    }

    /// Each marker vertex has two normalized device coordinates and one packed RGBA8 word.
    pub fn overlay(&mut self, vertices: &[u32]) -> Result<(), String> {
        if !vertices.len().is_multiple_of(9) || vertices.len() > 4 * 1024 * 1024 {
            return Err("Invalid editor triangle stream".into());
        }
        // The first editor frame can have no markers. Prepare the pipelines before interaction.
        if self.tools.is_none() {
            self.tools = Some(Tools::new(self));
        }
        if let Some(t) = &mut self.tools {
            t.markers.put(
                &self.device,
                &self.queue,
                bytemuck::cast_slice(vertices),
                (vertices.len() / 3) as u32,
            );
        }
        Ok(())
    }

    /// Sorted (instance row, RGBA8) pairs. Reject stale or duplicate rows before touching the old selection.
    pub fn highlight(&mut self, pairs: &[u32]) -> Result<(), String> {
        if !pairs.len().is_multiple_of(2)
            || pairs
                .as_chunks::<2>()
                .0
                .iter()
                .any(|p| p[0] as usize >= self.scene.instances.len())
            || pairs.windows(3).step_by(2).any(|p| p[0] >= p[2])
        {
            return Err("Invalid selection rows".into());
        }
        if self.tools.is_none() && !pairs.is_empty() {
            self.tools = Some(Tools::new(self));
        }
        let Some(t) = &mut self.tools else {
            return Ok(());
        };
        t.invalidate();
        if pairs.is_empty() {
            return Ok(());
        }
        t.rows.put(
            &self.device,
            &self.queue,
            bytemuck::cast_slice(pairs),
            (pairs.len() / 2) as u32,
        );
        let mut i = 0;
        while i < pairs.len() {
            let draw = &self.scene.draws[self
                .scene
                .draws
                .partition_point(|d| d.first_instance <= pairs[i])
                - 1];
            let start = i;
            while i < pairs.len()
                && pairs[i] < draw.first_instance + draw.instance_count
                && (!crate::DIRECT || i == start || pairs[i] == pairs[i - 2] + 1)
            {
                i += 2;
            }
            t.ranges.push((
                draw.first_index..draw.first_index + draw.index_count,
                (start / 2) as u32..(i / 2) as u32,
                pairs[start],
            ));
        }
        let inputs = [
            bound(0, &self.assets.camera),
            bound(1, &self.tables.instances),
        ];
        t.selected = Some(self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Selected instances"),
            layout: &t.select.get_bind_group_layout(0),
            entries: if crate::DIRECT { &inputs[..1] } else { &inputs },
        }));
        Ok(())
    }
}
