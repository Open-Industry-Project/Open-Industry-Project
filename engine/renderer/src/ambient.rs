//! Short-range contact shading for the four-sample perspective view.
//! Keep colour multisampled until glass, the grid and tools have drawn.
use crate::{Stamp, Targets, VIEW_DEPTH};
use wgpu::{BindingResource as Resource, TextureFormat as Format};

const MAP: Format = Format::Rg16Float;

pub(super) struct Passes {
    estimate: wgpu::RenderPipeline,
    composite: wgpu::RenderPipeline,
    camera: wgpu::Buffer,
}

pub(super) struct Image {
    map: wgpu::TextureView,
    estimate: wgpu::BindGroup,
    composite: wgpu::BindGroup,
}

impl Image {
    pub fn bytes(&self) -> u64 {
        let map = self.map.texture();
        u64::from(map.width()) * u64::from(map.height()) * 4
    }
}

impl Passes {
    pub fn new(device: &wgpu::Device, format: Format, camera: &wgpu::Buffer) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Ambient occlusion"),
            source: wgpu::ShaderSource::Wgsl(include_str!("ambient.wgsl").into()),
        });
        let pipeline = |entry, composite: bool| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: None,
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("screen"),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
                primitive: Default::default(),
                depth_stencil: composite.then_some(wgpu::DepthStencilState {
                    format: VIEW_DEPTH,
                    depth_write_enabled: Some(false),
                    depth_compare: None,
                    stencil: Default::default(),
                    bias: Default::default(),
                }),
                multisample: wgpu::MultisampleState {
                    count: if composite { 4 } else { 1 },
                    ..Default::default()
                },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some(entry),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: if composite { format } else { MAP },
                        blend: composite.then_some(wgpu::BlendState::ALPHA_BLENDING),
                        write_mask: wgpu::ColorWrites::COLOR,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        Self {
            estimate: pipeline("estimate", false),
            composite: pipeline("composite", true),
            camera: camera.clone(),
        }
    }

    pub fn image(&self, device: &wgpu::Device, depth: &wgpu::TextureView) -> Image {
        let size = depth.texture().size();
        let map = device
            .create_texture(&wgpu::TextureDescriptor {
                label: Some("Occlusion and view depth"),
                size: wgpu::Extent3d {
                    width: size.width.div_ceil(2),
                    height: size.height.div_ceil(2),
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                texture_binding_view_dimension: None,
                format: MAP,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
            .create_view(&Default::default());
        let entries = [
            wgpu::BindGroupEntry {
                binding: 0,
                resource: self.camera.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: Resource::TextureView(depth),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: Resource::TextureView(&map),
            },
        ];
        let bind = |pipeline: &wgpu::RenderPipeline, count| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Ambient inputs"),
                layout: &pipeline.get_bind_group_layout(0),
                entries: &entries[..count],
            })
        };
        Image {
            estimate: bind(&self.estimate, 2),
            composite: bind(&self.composite, 3),
            map,
        }
    }

    pub fn compose<'a>(
        &self,
        encoder: &'a mut wgpu::CommandEncoder,
        image: &Image,
        targets: &Targets,
        view: &wgpu::TextureView,
        stamps: Stamp<'_>,
    ) -> wgpu::RenderPass<'a> {
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("Contact shading"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &image.map,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations::default(),
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.estimate);
            pass.set_bind_group(0, &image.estimate, &[]);
            pass.draw(0..3, 0..1);
        }
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("Contacts, transparency and tools"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: targets.color.as_ref().unwrap(),
                depth_slice: None,
                resolve_target: Some(view),
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Load,
                    store: wgpu::StoreOp::Discard,
                },
            })],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                view: &targets.depth,
                depth_ops: None,
                stencil_ops: None,
            }),
            timestamp_writes: stamps.map(|(query_set, i)| wgpu::RenderPassTimestampWrites {
                query_set,
                beginning_of_pass_write_index: None,
                end_of_pass_write_index: Some(i + 1),
            }),
            ..Default::default()
        });
        pass.set_pipeline(&self.composite);
        pass.set_bind_group(0, &image.composite, &[]);
        pass.draw(0..3, 0..1);
        pass
    }
}
