//! Premultiplied BGRA UI overlay and 3D viewport sub-rect compositor for macOS (Metal)
//! and Linux (Vulkan). Composites the 3D scene texture into its viewport rectangle, then
//! blends CEF's full-window editor UI and select popups on top in a single render pass.
use crate::chromium::overlay_unix::{self, FrameSnapshot};

const SHADER: &str = r#"
struct Out {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
}

struct RectUniform {
    rect: vec4<f32>,
}

@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> u: RectUniform;

@vertex
fn vs(@builtin(vertex_index) idx: u32) -> Out {
    let corners = array<vec2<f32>, 6>(
        vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
        vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0),
    );
    let c = corners[idx];
    let p = u.rect.xy + c * u.rect.zw;
    var out: Out;
    out.pos = vec4<f32>(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
    out.uv = c;
    return out;
}

@fragment
fn fs(in: Out) -> @location(0) vec4<f32> {
    return textureSample(tex, samp, in.uv);
}
"#;

struct PlaneTex {
    size: (u32, u32),
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    bind: wgpu::BindGroup,
    uniform: wgpu::Buffer,
}

pub(crate) struct OverlayPass {
    format: wgpu::TextureFormat,
    opaque_pipeline: wgpu::RenderPipeline,
    alpha_pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    scene: Option<PlaneTex>,
    view: Option<PlaneTex>,
    popup: Option<PlaneTex>,
    version: u64,
}

impl OverlayPass {
    pub fn new(device: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ui-overlay-shader"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ui-overlay-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::VERTEX,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ui-overlay-pl"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        let make_pipeline = |label, blend| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs"),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fs"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format,
                        blend: Some(blend),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };
        let opaque_pipeline = make_pipeline("scene-blit-pipeline", wgpu::BlendState::REPLACE);
        let alpha_pipeline = make_pipeline("ui-overlay-pipeline", wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING);
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ui-overlay-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        Self {
            format,
            opaque_pipeline,
            alpha_pipeline,
            layout,
            sampler,
            scene: None,
            view: None,
            popup: None,
            version: 0,
        }
    }

    pub fn dirty(&self, hwnd: isize) -> bool {
        let current = overlay_unix::version(hwnd);
        current != 0 && current != self.version
    }

    pub fn has_scene(&self) -> bool {
        self.scene.is_some()
    }

    fn ensure_plane<'a>(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        sampler: &wgpu::Sampler,
        slot: &'a mut Option<PlaneTex>,
        size: (u32, u32),
        format: wgpu::TextureFormat,
        usage: wgpu::TextureUsages,
        label: &str,
    ) -> &'a PlaneTex {
        if slot.as_ref().is_none_or(|p| p.size != size) {
            let texture = device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width: size.0.max(1),
                    height: size.1.max(1),
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage,
                view_formats: &[],
                texture_binding_view_dimension: None,
            });
            let view = texture.create_view(&Default::default());
            let uniform = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ui-overlay-rect"),
                size: 16,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let bind = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ui-overlay-bg"),
                layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(sampler) },
                    wgpu::BindGroupEntry { binding: 2, resource: uniform.as_entire_binding() },
                ],
            });
            *slot = Some(PlaneTex { size, texture, view, bind, uniform });
        }
        slot.as_ref().unwrap()
    }

    /// Ensure an offscreen 3D render target of size `size` exists and return its view.
    pub fn scene_target(
        &mut self,
        device: &wgpu::Device,
        size: (u32, u32),
        format: wgpu::TextureFormat,
    ) -> &wgpu::TextureView {
        let plane = Self::ensure_plane(
            device,
            &self.layout,
            &self.sampler,
            &mut self.scene,
            size,
            format,
            wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            "viewport-scene-tex",
        );
        &plane.view
    }

    fn upload(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        layout: &wgpu::BindGroupLayout,
        sampler: &wgpu::Sampler,
        slot: &mut Option<PlaneTex>,
        size: (u32, u32),
        bgra: &[u8],
        rect: [f32; 4],
    ) {
        let plane = Self::ensure_plane(
            device,
            layout,
            sampler,
            slot,
            size,
            wgpu::TextureFormat::Bgra8Unorm,
            wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            "ui-overlay-tex",
        );
        queue.write_texture(
            plane.texture.as_image_copy(),
            bgra,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(size.0 * 4),
                rows_per_image: Some(size.1),
            },
            wgpu::Extent3d {
                width: size.0,
                height: size.1,
                depth_or_array_layers: 1,
            },
        );
        queue.write_buffer(&plane.uniform, 0, bytemuck::cast_slice(&rect));
    }

    pub fn sync(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, hwnd: isize, surface_size: [u32; 2]) {
        if !self.dirty(hwnd) {
            return;
        }
        let Some(FrameSnapshot { version, view_size, view_bgra, popup }) = overlay_unix::read_frame(hwnd) else {
            return;
        };
        Self::upload(
            device,
            queue,
            &self.layout,
            &self.sampler,
            &mut self.view,
            view_size,
            &view_bgra,
            [0.0, 0.0, 1.0, 1.0],
        );
        if let Some(((px, py), psize, pbgra)) = popup {
            let sw = surface_size[0].max(1) as f32;
            let sh = surface_size[1].max(1) as f32;
            let rect = [px as f32 / sw, py as f32 / sh, psize.0 as f32 / sw, psize.1 as f32 / sh];
            Self::upload(
                device,
                queue,
                &self.layout,
                &self.sampler,
                &mut self.popup,
                psize,
                &pbgra,
                rect,
            );
        } else {
            self.popup = None;
        }
        self.version = version;
    }

    /// Composite the optional 3D scene sub-rect and the CEF UI + popup onto `target` in one pass.
    pub fn composite(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        target: &wgpu::TextureView,
        scene_rect: Option<[f32; 4]>,
    ) {
        if let (Some(scene), Some(rect)) = (&self.scene, scene_rect) {
            queue.write_buffer(&scene.uniform, 0, bytemuck::cast_slice(&rect));
        }
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ui-composite-enc"),
        });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ui-composite-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color { r: 0.063, g: 0.067, b: 0.075, a: 1.0 }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if let (Some(scene), Some(_)) = (&self.scene, scene_rect) {
                pass.set_pipeline(&self.opaque_pipeline);
                pass.set_bind_group(0, &scene.bind, &[]);
                pass.draw(0..6, 0..1);
            }
            pass.set_pipeline(&self.alpha_pipeline);
            if let Some(view) = &self.view {
                pass.set_bind_group(0, &view.bind, &[]);
                pass.draw(0..6, 0..1);
            }
            if let Some(popup) = &self.popup {
                pass.set_bind_group(0, &popup.bind, &[]);
                pass.draw(0..6, 0..1);
            }
        }
        queue.submit(Some(encoder.finish()));
    }

    /// Composite the optional 3D scene and CEF UI into an offscreen texture and read back BGRA8 pixels.
    pub fn readback(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        size: [u32; 2],
        scene_rect: Option<[f32; 4]>,
    ) -> Option<(u32, u32, Vec<u8>)> {
        let (w, h) = (size[0], size[1]);
        if w == 0 || h == 0 {
            return None;
        }
        let target = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("ui-capture-target"),
            size: wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: self.format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let view = target.create_view(&Default::default());
        self.composite(device, queue, &view, scene_rect);

        let unpadded = w * 4;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded = unpadded.div_ceil(align) * align;
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ui-capture-readback"),
            size: u64::from(padded) * u64::from(h),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ui-capture-copy"),
        });
        encoder.copy_texture_to_buffer(
            target.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: Some(h),
                },
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        queue.submit(Some(encoder.finish()));

        let slice = buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv().ok()?.ok()?;

        let mapped = slice.get_mapped_range().ok()?;
        let swap_rb = matches!(
            self.format,
            wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Rgba8UnormSrgb
        );
        let mut bgra = Vec::with_capacity((w * h * 4) as usize);
        for row in 0..h as usize {
            let line = &mapped[row * padded as usize..row * padded as usize + unpadded as usize];
            if swap_rb {
                for px in line.chunks_exact(4) {
                    bgra.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
                }
            } else {
                bgra.extend_from_slice(line);
            }
        }
        drop(mapped);
        buffer.unmap();
        Some((w, h, bgra))
    }
}
