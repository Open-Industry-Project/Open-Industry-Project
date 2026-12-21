//! Filter the static elevations once and the small moving image independently.
use wgpu::{BindingResource as Resource, TextureFormat as Format};

pub(super) const FORMAT: Format = Format::Rgba8UnormSrgb;

pub(super) fn pipeline(
    device: &wgpu::Device,
    label: &'static str,
    source: &'static str,
    vertex: &str,
    fragment: &str,
    buffers: &[Option<wgpu::VertexBufferLayout<'_>>],
) -> wgpu::RenderPipeline {
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some(label),
        source: wgpu::ShaderSource::Wgsl(source.into()),
    });
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some(label),
        layout: None,
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: Some(vertex),
            compilation_options: Default::default(),
            buffers,
        },
        primitive: Default::default(),
        depth_stencil: (!buffers.is_empty()).then_some(wgpu::DepthStencilState {
            format: crate::DEPTH,
            depth_write_enabled: Some(true),
            depth_compare: Some(wgpu::CompareFunction::LessEqual),
            stencil: Default::default(),
            bias: Default::default(),
        }),
        multisample: wgpu::MultisampleState {
            count: if buffers.is_empty() {
                1
            } else {
                super::SAMPLES
            },
            ..Default::default()
        },
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: Some(fragment),
            compilation_options: Default::default(),
            targets: &[Some(FORMAT.into())],
        }),
        multiview_mask: None,
        cache: None,
    })
}

pub(super) struct Pyramid {
    pub view: wgpu::TextureView,
    first: wgpu::TextureView,
    steps: Vec<(wgpu::TextureView, wgpu::BindGroup)>,
    pub bytes: u64,
}

impl Pyramid {
    pub fn new(
        device: &wgpu::Device,
        pipeline: &wgpu::RenderPipeline,
        sampler: &wgpu::Sampler,
        width: u32,
        height: u32,
        levels: u32,
    ) -> Self {
        let levels = levels.min(width.max(height).ilog2() + 1);
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("Floor radiance"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: levels,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            texture_binding_view_dimension: None,
            format: FORMAT,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let level = |i| {
            texture.create_view(&wgpu::TextureViewDescriptor {
                base_mip_level: i,
                mip_level_count: Some(1),
                ..Default::default()
            })
        };
        let layout = pipeline.get_bind_group_layout(0);
        let steps = (1..levels)
            .map(|i| {
                let inputs = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("Radiance reduction"),
                    layout: &layout,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: Resource::TextureView(&level(i - 1)),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: Resource::Sampler(sampler),
                        },
                    ],
                });
                (level(i), inputs)
            })
            .collect();
        let bytes = (0..levels)
            .map(|i| u64::from((width >> i).max(1)) * u64::from((height >> i).max(1)) * 4)
            .sum();
        Self {
            view: texture.create_view(&Default::default()),
            first: level(0),
            steps,
            bytes,
        }
    }

    pub fn filter(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        pipeline: &wgpu::RenderPipeline,
    ) -> usize {
        for (view, inputs) in &self.steps {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("Filter reflections"),
                color_attachments: &[Some(target(view))],
                ..Default::default()
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, inputs, &[]);
            pass.draw(0..3, 0..1);
        }
        self.steps.len()
    }
}

fn target(view: &wgpu::TextureView) -> wgpu::RenderPassColorAttachment<'_> {
    wgpu::RenderPassColorAttachment {
        view,
        depth_slice: None,
        resolve_target: None,
        ops: wgpu::Operations {
            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
            store: wgpu::StoreOp::Store,
        },
    }
}

pub(super) struct Samples {
    color: wgpu::TextureView,
    depth: wgpu::TextureView,
    pub bytes: u64,
}

impl Samples {
    pub fn new(device: &wgpu::Device, target: &Pyramid) -> Self {
        let tex = target.first.texture();
        let w = tex.width();
        let h = tex.height();
        let view = |format| {
            crate::attachment(device, format, w, h, super::SAMPLES, false)
                .create_view(&Default::default())
        };
        Self {
            color: view(FORMAT),
            depth: view(crate::DEPTH),
            bytes: u64::from(w) * u64::from(h) * u64::from(super::SAMPLES) * 8,
        }
    }

    pub fn begin<'a>(
        &self,
        encoder: &'a mut wgpu::CommandEncoder,
        label: &str,
        out: &Pyramid,
        start: &mut crate::Stamp<'_>,
    ) -> wgpu::RenderPass<'a> {
        encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some(label),
            timestamp_writes: crate::start_pass(start),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &self.color,
                depth_slice: None,
                resolve_target: Some(&out.first),
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Discard,
                },
            })],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                view: &self.depth,
                depth_ops: Some(wgpu::Operations {
                    load: wgpu::LoadOp::Clear(1.),
                    store: wgpu::StoreOp::Discard,
                }),
                stencil_ops: None,
            }),
            ..Default::default()
        })
    }
}
