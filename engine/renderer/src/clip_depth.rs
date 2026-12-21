use crate::{Renderer, VIEW_DEPTH, attachment, texture};

// Some WebGL implementations round the [-w, w] clip coordinate before
// converting it back to window depth. A small positive value then ties
// the far plane even on a float depth buffer. Use the actual depth test.
pub(super) async fn preserved(device: &wgpu::Device, queue: &wgpu::Queue) -> bool {
    let format = wgpu::TextureFormat::Rgba8Unorm;
    let target = texture(device, format, 1, 1);
    let z = attachment(device, VIEW_DEPTH, 1, 1, 1, false);
    let name = Some("Clip depth precision");
    // All three depths round to -1 after a float conversion to GL clip space.
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: name,
        source: wgpu::ShaderSource::Wgsl(
            r#"
            @vertex
            fn v(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
                let p = vec2f(f32((i<<1u)&2u), f32(i&2u));
                return vec4f(2.*p-1., (f32(i)+1.) * 0x1p-28, 1.);
            }
            @fragment
            fn f() -> @location(0) vec4f { return vec4f(1.); }
        "#
            .into(),
        ),
    });
    let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: name,
        layout: None,
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: None,
            compilation_options: Default::default(),
            buffers: &[],
        },
        primitive: Default::default(),
        depth_stencil: Some(wgpu::DepthStencilState {
            format: VIEW_DEPTH,
            depth_write_enabled: Some(true),
            depth_compare: Some(wgpu::CompareFunction::Greater),
            stencil: Default::default(),
            bias: Default::default(),
        }),
        multisample: Default::default(),
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: None,
            compilation_options: Default::default(),
            targets: &[Some(format.into())],
        }),
        multiview_mask: None,
        cache: None,
    });
    let mut encoder = device.create_command_encoder(&Default::default());
    {
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: name,
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &target.create_view(&Default::default()),
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                view: &z.create_view(&Default::default()),
                depth_ops: Some(wgpu::Operations {
                    load: wgpu::LoadOp::Clear(0.),
                    store: wgpu::StoreOp::Discard,
                }),
                stencil_ops: None,
            }),
            ..Default::default()
        });
        pass.set_pipeline(&pipeline);
        pass.draw(0..3, 0..1);
    }
    queue.submit([encoder.finish()]);
    Renderer::read_pixels(device, queue, &target)
        .await
        .is_ok_and(|pixel| pixel[0] > 0)
}
