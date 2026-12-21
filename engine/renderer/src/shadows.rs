//! Keep repeated machinery in a separate depth map while cargo moves.
//! Two consecutive shadow updates must agree on the stationary geometry.
//! Orbiting a stopped line never needs a second target.
use crate::{
    DEPTH, Stamp,
    bundles::Bundle,
    picking::Index,
    scene::{Draw, Scene},
    start_pass,
};

pub(super) struct Shadows {
    live: Bundle,
    fixed: Option<Layer>,
}

struct Layer {
    geometry: Bundle,
    depth: Option<wgpu::TextureView>,
    state: State,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Moved,
    Still,
    Ready,
}

// Copying the 2048 map saved only 0.3 ms on a line with 2.85M roller
// triangles. Cap the extra depth storage at 16 MiB even on high settings.
const MIN_INDICES: u32 = 3 * 4_000_000;
pub(super) fn large(d: &Draw) -> bool {
    d.instance_count >= 1024 && d.instance_count.saturating_mul(d.index_count) >= MIN_INDICES
}
pub(super) fn supported(side: u32) -> bool {
    !crate::DIRECT && side <= 2048
}
pub(super) fn eligible(scene: &Scene, side: u32) -> bool {
    supported(side)
        && scene.shadow.is_some()
        && scene.draws.iter().filter(|d| large(d)).any(|d| {
            // Reserved cargo rows contribute no depth. Count active casters only
            // when recording the table, never on the frame path.
            let start = d.first_instance as usize;
            let end = start + d.instance_count as usize;
            (start..end)
                .filter(|&i| scene.surfaces[i].flags & 8 != 0 && scene.instances[i].color[3] > 0.)
                .count()
                >= MIN_INDICES.div_ceil(d.index_count) as usize
        })
}

impl Shadows {
    pub fn new(live: Bundle, fixed: Option<Bundle>) -> Self {
        Self {
            live,
            fixed: fixed.map(|geometry| Layer {
                geometry,
                depth: None,
                state: State::Moved,
            }),
        }
    }
    pub fn texture_bytes(&self) -> u64 {
        let Some(view) = self.fixed.as_ref().and_then(|l| l.depth.as_ref()) else {
            return 0;
        };
        let side = u64::from(view.texture().width());
        side * side * 4
    }
    pub fn invalidate(&mut self) {
        if let Some(layer) = &mut self.fixed {
            layer.state = State::Moved;
        }
    }
    pub fn moved(&mut self, scene: &Scene, index: &Index, rows: &[u32]) {
        if let Some(layer) = &mut self.fixed
            && layer.state != State::Moved
            && rows
                .iter()
                .any(|&row| large(&scene.draws[index.draw_for(row)]))
        {
            layer.state = State::Moved;
        }
    }
    pub fn render(
        &mut self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        view: &wgpu::TextureView,
        start: &mut Stamp<'_>,
    ) -> usize {
        let mut draws = self.live.draw_count;
        let mut load = wgpu::LoadOp::Clear(1.);
        let mut extra = None;
        if let Some(layer) = &mut self.fixed {
            if layer.state == State::Moved {
                // A drag can change the same geometry on every update.
                layer.state = State::Still;
                extra = Some(&layer.geometry.commands);
                draws += layer.geometry.draw_count;
            } else {
                let target = view.texture();
                let depth = layer.depth.get_or_insert_with(|| {
                    crate::target_texture(
                        device,
                        DEPTH,
                        target.width(),
                        target.height(),
                        1,
                        wgpu::TextureUsages::COPY_SRC,
                    )
                    .create_view(&Default::default())
                });
                if layer.state == State::Still {
                    pass(
                        encoder,
                        "Stationary shadows",
                        depth,
                        wgpu::LoadOp::Clear(1.),
                        start,
                    )
                    .execute_bundles(std::iter::once(&layer.geometry.commands));
                    draws += layer.geometry.draw_count;
                    layer.state = State::Ready;
                }
                encoder.copy_texture_to_texture(
                    depth.texture().as_image_copy(),
                    target.as_image_copy(),
                    target.size(),
                );
                load = wgpu::LoadOp::Load;
            }
        }
        pass(encoder, "Shadow map", view, load, start).execute_bundles(
            extra
                .into_iter()
                .chain(std::iter::once(&self.live.commands)),
        );
        draws
    }
}

fn pass<'a>(
    encoder: &'a mut wgpu::CommandEncoder,
    label: &str,
    view: &wgpu::TextureView,
    load: wgpu::LoadOp<f32>,
    start: &mut Stamp<'_>,
) -> wgpu::RenderPass<'a> {
    encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some(label),
        timestamp_writes: start_pass(start),
        color_attachments: &[],
        depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
            view,
            depth_ops: Some(wgpu::Operations {
                load,
                store: wgpu::StoreOp::Store,
            }),
            stencil_ops: None,
        }),
        ..Default::default()
    })
}
