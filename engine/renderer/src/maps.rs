//! Keep the complete mip pyramid on the GPU. The browser can supply finer
//! levels after the first draw and release the corresponding CPU bytes.
struct Page {
    storage: wgpu::Texture,
    pub view: wgpu::TextureView,
    first: u32,
    pending: u32,
    solid: [bool; 256],
}

// Linear filtering can combine any neighbouring texels and mip levels.
fn solid(data: &[u8]) -> bool {
    data.as_chunks::<4>().0.iter().all(|pixel| pixel[3] == 255)
}

fn capacity(required: u32) -> u32 {
    // A spare 512px layer costs 1.33 MiB. Grow through intermediate sizes.
    let step = (required.next_power_of_two() / 4).max(1);
    required.next_multiple_of(step)
}

#[test]
fn packets_and_growth_keep_webgl_on_the_2d_array_target() {
    assert_eq!(capacity(12), 12);
    for n in 1..=256 {
        for layers in [n, capacity(n)] {
            let desc = material_maps(256, layers);
            assert!((n..=256).contains(&layers));
            assert_eq!(desc.size.depth_or_array_layers, layers);
            assert_eq!(
                desc.texture_binding_view_dimension,
                Some(wgpu::TextureViewDimension::D2Array)
            );
        }
    }
}

fn view(storage: &wgpu::Texture, first: u32) -> wgpu::TextureView {
    storage.create_view(&wgpu::TextureViewDescriptor {
        dimension: Some(wgpu::TextureViewDimension::D2Array),
        base_mip_level: first,
        ..Default::default()
    })
}

fn upload(queue: &wgpu::Queue, storage: &wgpu::Texture, level: u32, layer: u32, data: &[u8]) {
    let size = storage.width() >> level;
    queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: storage,
            mip_level: level,
            origin: wgpu::Origin3d {
                x: 0,
                y: 0,
                z: layer,
            },
            aspect: wgpu::TextureAspect::All,
        },
        data,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(size * 4),
            rows_per_image: Some(size),
        },
        wgpu::Extent3d {
            width: size,
            height: size,
            depth_or_array_layers: data.len() as u32 / (4 * size * size),
        },
    );
}

fn material_maps(size: u32, layers: u32) -> wgpu::TextureDescriptor<'static> {
    wgpu::TextureDescriptor {
        label: Some("Material maps"),
        size: wgpu::Extent3d {
            width: size,
            height: size,
            depth_or_array_layers: layers,
        },
        mip_level_count: size.ilog2() + 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        // WebGL needs the array target even when the page has just one layer.
        texture_binding_view_dimension: Some(wgpu::TextureViewDimension::D2Array),
        format: wgpu::TextureFormat::Rgba8UnormSrgb,
        usage: wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    }
}

impl Page {
    fn layers(&self) -> u32 {
        self.storage.depth_or_array_layers()
    }

    pub fn set(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        size: u32,
        layer: u32,
        pixels: &[u8],
    ) -> Result<bool, String> {
        if !size.is_power_of_two()
            || size > 1024
            || layer >= 256
            || pixels.len() != ((4 * size * size - 1) / 3 * 4) as usize
            || (size != self.storage.width() && (layer != 0 || self.layers() != 1))
            || self.first != 0
        {
            return Err("Invalid texture layer or mip chain".into());
        }
        let grow = self.storage.width() != size || layer >= self.layers();
        if grow {
            let layers = capacity(layer + 1);
            if pixels.len() * layers as usize > crate::scene::MAX_BUFFER_BYTES {
                return Err("Texture array exceeds 128 MiB".into());
            }
            let next = device.create_texture(&material_maps(size, layers));
            if layer != 0 {
                let mut encoder = device.create_command_encoder(&Default::default());
                for mip_level in 0..next.mip_level_count() {
                    let dim = size >> mip_level;
                    encoder.copy_texture_to_texture(
                        wgpu::TexelCopyTextureInfo {
                            mip_level,
                            ..self.storage.as_image_copy()
                        },
                        wgpu::TexelCopyTextureInfo {
                            mip_level,
                            ..next.as_image_copy()
                        },
                        wgpu::Extent3d {
                            width: dim,
                            height: dim,
                            depth_or_array_layers: self.layers(),
                        },
                    );
                }
                queue.submit([encoder.finish()]);
            }
            self.storage = next;
            self.view = view(&self.storage, 0);
        }
        let mut start = 0;
        for level in 0..self.storage.mip_level_count() {
            let end = start + ((size >> level).pow(2) * 4) as usize;
            upload(queue, &self.storage, level, layer, &pixels[start..end]);
            start = end;
        }
        self.solid[layer as usize] = solid(pixels);
        Ok(grow)
    }

    pub fn new(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        packet: &crate::scene::Upload<'_>,
    ) -> Self {
        let size = packet.resolution;
        let layers = packet.scene.layers;
        let storage = device.create_texture(&material_maps(size, layers));
        let first = size.ilog2() - packet.scene.dimension.ilog2();
        let mut solid_layers = [false; 256];
        let mut data = packet.texels;
        for layer in 0..layers {
            let mut opaque = true;
            for level in first..storage.mip_level_count() {
                let bytes = ((size >> level).pow(2) * 4) as usize;
                opaque &= solid(&data[..bytes]);
                upload(queue, &storage, level, layer, &data[..bytes]);
                data = &data[bytes..];
            }
            solid_layers[layer as usize] = opaque;
        }
        let view = view(&storage, first);
        Self {
            storage,
            view,
            first,
            pending: 0,
            solid: solid_layers,
        }
    }

    pub fn refine(
        &mut self,
        queue: &wgpu::Queue,
        size: u32,
        layer: u32,
        data: &[u8],
    ) -> Result<bool, String> {
        if self.first == 0
            || self.storage.width() >> (self.first - 1) != size
            || layer != self.pending
        {
            return Err("Unexpected texture level or layer".into());
        }
        let stride = (size * size * 4) as usize;
        let count = data.len() / stride;
        let layers = self.layers();
        if count == 0 || !data.len().is_multiple_of(stride) || count > (layers - layer) as usize {
            return Err("Invalid texture slice".into());
        }
        for (i, pixels) in data.chunks_exact(stride).enumerate() {
            self.solid[layer as usize + i] &= solid(pixels);
        }
        upload(queue, &self.storage, self.first - 1, layer, data);
        self.pending += count as u32;
        if self.pending < layers {
            return Ok(false);
        }
        self.first -= 1;
        self.pending = 0;
        self.view = view(&self.storage, self.first);
        Ok(true)
    }
}

/// Keep eight-bit material channels and one texture binding per draw on both
/// backends. Only the bundle changes bindings when a scene needs another page.
pub(crate) struct Maps {
    pages: Vec<Page>,
    draws: Vec<u32>,
}

impl Maps {
    pub fn new(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        packet: &crate::scene::Upload<'_>,
    ) -> Self {
        Self {
            pages: vec![Page::new(device, queue, packet)],
            draws: vec![0; packet.scene.draws.len()],
        }
    }

    pub fn view(&self, page: usize) -> &wgpu::TextureView {
        &self.pages[page].view
    }

    pub fn layers(&self) -> u32 {
        self.pages.iter().map(Page::layers).max().unwrap()
    }

    pub fn bytes(&self) -> u64 {
        self.pages
            .iter()
            .map(|p| {
                let texels = (4 * (p.storage.width() as u64).pow(2) - 1) / 3;
                u64::from(p.layers()) * texels * 4
            })
            .sum()
    }

    pub fn solid(&self, page: usize, layer: usize) -> bool {
        self.pages.get(page).is_some_and(|p| p.solid[layer])
    }

    pub fn page_for(&self, draw: usize) -> usize {
        self.draws[draw] as usize
    }

    pub fn bound_pages(&self) -> usize {
        if self.pages.len() == 1 {
            1
        } else {
            self.draws.iter().copied().max().unwrap_or_default() as usize + 1
        }
    }

    pub fn release_unused(&mut self) -> u32 {
        let count = self.bound_pages();
        self.pages.truncate(count);
        count as u32
    }
    pub fn check(&self, chunk: &crate::scene::Scene, pages: &[u32]) -> Result<(), String> {
        if !pages.is_empty() && pages.len() != chunk.draws.len() {
            return Err("Expected one texture page per draw".into());
        }
        if pages.is_empty() && self.pages.len() == 1 {
            return Ok(());
        }
        for (i, draw) in chunk.draws.iter().enumerate() {
            let page = pages.get(i).copied().unwrap_or_default() as usize;
            let layers = self.pages.get(page).ok_or("Missing texture page")?.layers();
            let start = draw.first_instance as usize;
            let end = start + draw.instance_count as usize;
            if chunk.surfaces[start..end].iter().any(|s| !s.valid(layers)) {
                return Err("Material refers to an absent texture layer".into());
            }
        }
        Ok(())
    }

    pub fn check_materials(
        &self,
        scene: &crate::scene::Scene,
        rows: &[u32],
        words: &[u32],
    ) -> Result<(), String> {
        if self.pages.len() == 1 {
            return Ok(());
        }
        for (&row, value) in rows.iter().zip(words.as_chunks::<4>().0) {
            let i = scene
                .draws
                .partition_point(|d| d.first_instance + d.instance_count <= row);
            let page = *self.draws.get(i).ok_or("Invalid material row")? as usize;
            let surface: &crate::scene::Surface = bytemuck::from_bytes(bytemuck::cast_slice(value));
            if !surface.valid(self.pages[page].layers()) {
                return Err("Invalid material for texture page".into());
            }
        }
        Ok(())
    }

    pub fn assign(&mut self, draws: usize, pages: &[u32], clear: bool) {
        if clear {
            self.draws.clear();
        }
        if pages.is_empty() {
            self.draws.resize(self.draws.len() + draws, 0);
        } else {
            self.draws.extend_from_slice(pages);
        }
    }

    pub fn refine(
        &mut self,
        queue: &wgpu::Queue,
        size: u32,
        layer: u32,
        data: &[u8],
    ) -> Result<bool, String> {
        self.pages[0].refine(queue, size, layer, data)
    }

    pub fn set(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        size: u32,
        layer: u32,
        pixels: &[u8],
    ) -> Result<bool, String> {
        let page = (layer >> 8) as usize;
        let index = layer & 255;
        if let Some(current) = self.pages.get_mut(page) {
            return current.set(device, queue, size, index, pixels);
        }
        if page != self.pages.len()
            || index != 0
            || !size.is_power_of_two()
            || size > 1024
            || self.pages[0].first != 0
            || pixels.len() != ((4 * size * size - 1) / 3 * 4) as usize
        {
            return Err("Expected the first layer of the next texture page".into());
        }
        let storage = device.create_texture(&material_maps(size, 1));
        let mut next = Page {
            view: view(&storage, 0),
            storage,
            first: 0,
            pending: 0,
            solid: [false; 256],
        };
        next.set(device, queue, size, index, pixels)?;
        self.pages.push(next);
        Ok(true)
    }
}
