//! Offscreen cameras share the live factory's meshes, poses, materials, shadow map and pipelines.
use crate::{Renderer, Targets, texture};
use std::mem::swap;

pub(crate) struct Feed {
    target: wgpu::Texture,
    attachments: Targets,
}

impl Feed {
    pub fn texture_bytes(&self, samples: u32) -> u64 {
        let pixels = self.target.width() as u64 * self.target.height() as u64;
        4 * pixels + self.attachments.texture_bytes(samples)
    }
}

impl Renderer {
    pub fn pixels(
        &self,
        target: &wgpu::Texture,
    ) -> impl Future<Output = Result<Vec<u8>, String>> + use<> {
        Self::read_pixels(&self.device, &self.queue, target)
    }

    pub(crate) fn read_pixels(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        target: &wgpu::Texture,
    ) -> impl Future<Output = Result<Vec<u8>, String>> + use<> {
        let width = target.width() * 4;
        let padded = width.next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        let bytes = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Captured pixels"),
            size: padded as u64 * target.height() as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            target.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &bytes,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: None,
                },
            },
            target.size(),
        );
        queue.submit([encoder.finish()]);
        let device = device.clone();
        let bgra = matches!(
            target.format(),
            wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb
        );
        async move {
            let mut raw = Self::read_buffer(&device, &bytes).await?;
            if padded != width {
                let w = width as usize;
                let stride = padded as usize;
                for y in 1..raw.len() / stride {
                    raw.copy_within(y * stride..y * stride + w, y * w);
                }
                raw.truncate(raw.len() / stride * w);
            }
            if bgra {
                for px in raw.as_chunks_mut::<4>().0 {
                    px.swap(0, 2);
                }
            }
            Ok(raw)
        }
    }

    // A thumbnail draws only its own rows. Reuse the main draw bundles and let
    // the next camera pass repopulate the visible list with its normal cull.
    pub(super) fn prepare_preview(&self, rows: &[u32]) {
        let Some(culling) = &self.tables.culling else {
            let mut included = vec![0u32; self.scene.instances.len()];
            for &row in rows {
                included[row as usize] = 1;
            }
            self.queue
                .write_buffer(&self.tables.visible, 0, bytemuck::cast_slice(&included));
            return;
        };
        let mut commands = Vec::with_capacity(self.scene.draws.len());
        let mut i = 0;
        for d in &self.scene.draws {
            let start = i;
            while i < rows.len() && rows[i] < d.first_instance + d.instance_count {
                i += 1;
            }
            if i > start {
                self.queue.write_buffer(
                    &self.tables.visible,
                    d.first_instance as u64 * 4,
                    bytemuck::cast_slice(&rows[start..i]),
                );
            }
            commands.push([d.index_count, (i - start) as u32, d.first_index, 0, 0]);
        }
        self.queue
            .write_buffer(&culling.indirect, 0, bytemuck::cast_slice(&commands));
    }

    pub fn capture(
        &mut self,
        vp: [f32; 16],
        width: u32,
        height: u32,
    ) -> Result<impl Future<Output = Result<Vec<u8>, String>> + use<>, String> {
        self.preview(vp, width, height, &[])
    }

    pub fn preview(
        &mut self,
        vp: [f32; 16],
        width: u32,
        height: u32,
        rows: &[u32],
    ) -> Result<impl Future<Output = Result<Vec<u8>, String>> + use<>, String> {
        if rows
            .last()
            .is_some_and(|&i| i as usize >= self.scene.instances.len())
            || rows.windows(2).any(|pair| pair[0] >= pair[1])
        {
            return Err("Expected sorted, distinct preview rows in this scene".into());
        }
        let max = self.device.limits().max_texture_dimension_2d.min(4096);
        if width == 0
            || height == 0
            || width > max
            || height > max
            || !vp.iter().all(|v| v.is_finite())
        {
            return Err("Invalid camera or capture size".into());
        }
        let format = self.targets.format;
        let mut feed = self
            .feed
            .take()
            .filter(|f| f.target.width() == width && f.target.height() == height)
            .unwrap_or_else(|| Feed {
                target: texture(&self.device, format, width, height),
                attachments: Targets::new(
                    &self.device,
                    format,
                    width,
                    height,
                    self.scene.samples,
                    None,
                ),
            });
        let tools = self.tools.take();
        let grid = std::mem::take(&mut self.grid);
        let camera = self.scene.camera;
        swap(&mut self.targets, &mut feed.attachments);
        self.render(
            &feed.target.create_view(&Default::default()),
            vp,
            true,
            Some(rows),
            None,
        );
        swap(&mut self.targets, &mut feed.attachments);
        self.scene.camera = camera;
        self.grid = grid;
        self.tools = tools;
        let out = self.pixels(&feed.target);
        self.feed = Some(feed);
        Ok(out)
    }
}
