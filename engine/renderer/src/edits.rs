//! Incremental project uploads. Geometry stays resident across ordinary pose, material and layout edits.
use crate::{Renderer, Upload, Vertex, scene::MAX_BUFFER_BYTES};

#[derive(Default, Copy, Clone)]
pub(super) struct Size {
    vertices: usize,
    indices: usize,
}

impl Size {
    pub fn of(upload: &Upload<'_>) -> Self {
        Self {
            vertices: upload.vertices.len(),
            indices: upload.indices.len(),
        }
    }

    fn added(self, other: Self) -> Result<Self, String> {
        let vertices = self.vertices + other.vertices;
        let indices = self.indices + other.indices;
        if vertices > MAX_BUFFER_BYTES / size_of::<Vertex>()
            || indices > MAX_BUFFER_BYTES / size_of::<u32>()
        {
            return Err("Resident geometry exceeds the mesh buffer limit".into());
        }
        Ok(Self { vertices, indices })
    }
}

fn mesh_capacity(size: u64) -> u64 {
    // A 17 MB vertex buffer would reserve 32 MiB when doubled. Keep
    // geometric growth but reduce slack for large geometry uploads.
    let upper = size.next_power_of_two();
    if upper <= 4 << 20 {
        upper
    } else {
        size.next_multiple_of(upper / 8)
    }
}

#[test]
fn mesh_growth_keeps_headroom_within_the_buffer_limit() {
    assert_eq!(mesh_capacity(17 << 20), 20 << 20);
    assert_eq!(mesh_capacity(4 << 20), 4 << 20);
    assert_eq!(
        mesh_capacity(MAX_BUFFER_BYTES as u64 - 4),
        MAX_BUFFER_BYTES as u64
    );
}

fn append(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    buffer: &mut wgpu::Buffer,
    offset: usize,
    data: &[u8],
) {
    if data.is_empty() {
        return;
    }
    let size = (offset + data.len()) as u64;
    // A replacement scene below half capacity can drop an entire growth tier.
    if size > buffer.size() || (offset == 0 && size * 2 < buffer.size()) {
        let next = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Resident geometry"),
            size: mesh_capacity(size),
            usage: buffer.usage(),
            mapped_at_creation: false,
        });
        if offset > 0 {
            let mut encoder = device.create_command_encoder(&Default::default());
            encoder.copy_buffer_to_buffer(buffer, 0, &next, 0, offset as u64);
            queue.submit([encoder.finish()]);
        }
        *buffer = next;
    }
    queue.write_buffer(buffer, offset as u64, data);
}

impl Renderer {
    /// Only an append can refer to geometry already on this device.
    pub fn geometry_bytes(
        &mut self,
        bytes: &[u8],
        clear: bool,
        pages: &[u32],
    ) -> Result<(), String> {
        let prior = if clear { &[][..] } else { &self.scene.draws };
        self.geometry_pages(Upload::parse_edit(bytes, prior)?, clear, pages)
    }

    /// Add distinct indexed shapes or replace a project's geometry without reopening the device.
    /// Texture indices belong to the current atlas. The chunk carries no image payloads beyond 1x1.
    pub fn geometry(&mut self, chunk: Upload<'_>, clear: bool) -> Result<(), String> {
        self.geometry_pages(chunk, clear, &[])
    }

    /// A draw selects one texture array. Indices in the packet stay local to that array.
    pub fn geometry_pages(
        &mut self,
        mut chunk: Upload<'_>,
        clear: bool,
        pages: &[u32],
    ) -> Result<(), String> {
        self.scene.check_chunk(&chunk.scene, clear)?;
        self.assets.maps.check(&chunk.scene, pages)?;
        let base = if clear {
            Size::default()
        } else {
            self.geometry
        };
        let next = base.added(Size::of(&chunk))?;
        if clear {
            self.picking = Default::default();
        }
        if let Some(floor) = &mut self.assets.floor {
            floor.invalidate_image();
            floor.dirty |= clear
                || chunk
                    .scene
                    .draws
                    .iter()
                    .any(|d| chunk.scene.surfaces[d.first_instance as usize].building());
        }
        self.picking.add(&chunk);
        if base.vertices != 0 {
            for index in chunk.indices.to_mut() {
                *index += base.vertices as u32;
            }
        }
        append(
            &self.device,
            &self.queue,
            &mut self.assets.vertices,
            base.vertices * size_of::<Vertex>(),
            bytemuck::cast_slice(chunk.vertices.as_ref()),
        );
        append(
            &self.device,
            &self.queue,
            &mut self.assets.indices,
            base.indices * size_of::<u32>(),
            bytemuck::cast_slice(chunk.indices.as_ref()),
        );
        self.assets
            .maps
            .assign(chunk.scene.draws.len(), pages, clear);
        self.scene.append(chunk.scene, base.indices as u32, clear);
        self.picking.layout(&self.scene);
        self.geometry = next;
        self.assets.surface_passes.sync(
            &self.device,
            &self.scene,
            &self.assets.maps,
            &self.picking,
        );
        self.assets
            .shadow_passes
            .sync(&self.device, &self.scene, &self.assets.maps, &self.picking);
        if let Some(t) = &mut self.tools {
            t.invalidate();
            if clear {
                t.trim(&self.device, self.scene.instances.len());
            }
        }
        if let Some(depth) = &mut self.depth {
            depth.invalidate();
        }
        self.tables = self.assets.tables(&self.device, &self.scene, &self.picking);
        self.pending.replace_tables(clear);
        if clear {
            self.bodies = Default::default();
            self.links = Default::default();
        }
        self.shadow_dirty = self.scene.shadow.is_some();
        Ok(())
    }

    pub fn materials(&mut self, rows: &[u32], words: &[u32]) -> Result<(), String> {
        self.assets.maps.check_materials(&self.scene, rows, words)?;
        let changes = self.scene.materials(rows, words)?;
        if let Some(floor) = &mut self.assets.floor {
            floor.dirty |= changes.enclosure;
            if changes.equipment {
                floor.invalidate_image();
            }
        }
        self.tables.scrolling = self
            .tables
            .scrolling
            .checked_add_signed(changes.scrolling_delta)
            .expect("Scroll count must match the material table");
        self.assets.surface_passes.materials_dirty |= changes.texture_changed;
        if crate::DIRECT && changes.fragment_changed {
            // Edits are sorted. Check a batch once after all of its rows changed.
            let mut end = 0;
            for &row in rows {
                if row >= end {
                    let draw = self.picking.draw_for(row);
                    let d = &self.scene.draws[draw];
                    end = d.first_instance + d.instance_count;
                    self.tables.spans.paint(&self.scene, draw);
                }
            }
        }
        self.upload_materials(rows);
        Ok(())
    }

    /// Keep the shadow projection tight as a layout grows.
    pub fn sunlight(&mut self, vp: [f32; 16]) -> Result<(), String> {
        if self.scene.shadow.is_none() || !vp.iter().all(|v| v.is_finite()) {
            return Err("Invalid light projection".into());
        }
        if self.scene.shadow != Some(vp) {
            self.tables.shadows.invalidate();
        }
        self.scene.shadow = Some(vp);
        self.queue
            .write_buffer(&self.assets.camera, 32 * 4, bytemuck::cast_slice(&vp));
        self.queue
            .write_buffer(&self.assets.light, 0, bytemuck::cast_slice(&vp));
        self.shadow_dirty = true;
        Ok(())
    }

    /// Drop trailing arrays after compacting the draw table. A later load
    /// can still append a previously prepared page until the host opts in.
    pub fn release_texture_pages(&mut self) -> u32 {
        let keep = self.assets.maps.release_unused();
        self.scene.layers = self.assets.maps.layers();
        keep
    }

    /// Change one texture layer, adding storage geometrically when a new material arrives.
    pub fn texture_layer(
        &mut self,
        dimension: u32,
        layer: u32,
        pixels: &[u8],
    ) -> Result<(), String> {
        let page = (layer >> 8) as usize;
        let index = (layer & 255) as usize;
        let before = self.assets.maps.solid(page, index);
        let grew = self
            .assets
            .maps
            .set(&self.device, &self.queue, dimension, layer, pixels)?;
        if let Some(floor) = &mut self.assets.floor {
            floor.texture_changed(layer);
        }
        // The first upload can replace the entire one-layer placeholder.
        if (!grew || index == 0) && before != self.assets.maps.solid(page, index) {
            self.assets.surface_passes.materials_dirty = true;
        }
        if grew {
            self.scene.layers = self.assets.maps.layers();
            if page == 0 {
                self.scene.dimension = dimension;
            }
            self.record_draws();
        }
        Ok(())
    }

    /// Bytes reserved for shared mesh and instance data. Attachments and driver overhead are separate.
    pub fn buffer_bytes(&self) -> u64 {
        let tables = &self.tables;
        [
            &self.assets.vertices,
            &self.assets.indices,
            &self.assets.camera,
            &self.assets.light,
            &tables.visible,
            &tables.appearances,
            &tables.instances,
        ]
        .iter()
        .map(|b| b.size())
        .sum::<u64>()
            + self.assets.floor.as_ref().map_or(0, |f| f.buffer_bytes())
            + tables.reduced.buffer.as_ref().map_or(0, |b| b.size())
            + tables.bundle.uniform_bytes
            + tables.mirror.as_ref().map_or(0, |m| m.uniform_bytes)
            + self.pending.buffer_bytes()
            + self.tools.as_ref().map_or(0, |t| t.buffer_bytes())
            + tables.culling.as_ref().map_or(0, |c| {
                c.reflected.as_ref().map_or(0, |r| r.1.size())
                    + c.indirect.size()
                    + c.template.size()
                    + c.groups.size()
                    + c.sections.size()
                    + c.coarse.as_ref().map_or(0, |b| b.size())
                    + 4 * self.scene.instances.len() as u64
            })
    }
}
