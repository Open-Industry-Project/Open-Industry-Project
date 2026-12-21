//! Keep the pipelines across changes in cargo capacity. Re-record only
//! commands that refer to the resized instance and visibility buffers.
use crate::{COMMAND_BYTES, DEPTH, VIEW_DEPTH, Vertex, scene::Scene};
use std::mem::size_of;

pub(crate) struct Geometry<'a> {
    pub primary: &'a Pipelines,
    pub reduced: &'a crate::floor::Reduced,
    pub device: &'a wgpu::Device,
    pub scene: &'a Scene,
    pub vertices: &'a wgpu::Buffer,
    pub indices: &'a wgpu::Buffer,
    pub visible: &'a wgpu::Buffer,
    pub spans: &'a crate::direct::Spans,
    pub culling: Option<&'a crate::Culling>,
    pub instances: &'a wgpu::Buffer,
    pub appearances: &'a wgpu::Buffer,
}

pub(crate) struct Bundle {
    pub commands: wgpu::RenderBundle,
    pub transparent: Option<wgpu::RenderBundle>,
    pub draw_count: usize,
    pub uniform_bytes: u64,
    reusable: Option<Bindings>,
}

pub(crate) struct Pipelines {
    format: Option<wgpu::TextureFormat>,
    kinds: Vec<Pass>,
    reflections: bool,
    pub(crate) materials_dirty: bool,
    pub(super) shader: wgpu::ShaderModule,
    passes: Vec<Stage>,
}

struct Stage {
    pass: Pass,
    pipeline: wgpu::RenderPipeline,
    repeated: std::sync::OnceLock<wgpu::RenderPipeline>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Pass {
    Skip,
    Shadow,
    MirrorFront,
    Mirror,
    DepthFront,
    DepthOpaque,
    DepthMask,
    Flat,
    Front,
    Opaque,
    Mask,
    Floor,
    Blend,
    Indicator,
}

impl Pass {
    fn mirror(self) -> bool {
        matches!(self, Self::Mirror | Self::MirrorFront)
    }

    fn depth(self) -> bool {
        matches!(self, Self::DepthFront | Self::DepthOpaque | Self::DepthMask)
    }
}
impl Pipelines {
    fn pass(scene: &Scene, maps: &crate::maps::Maps, index: usize, vertex_alpha: bool) -> Pass {
        let d = &scene.draws[index];
        let start = d.first_instance as usize;
        let surfaces = &scene.surfaces[start..start + d.instance_count as usize];
        let flags = surfaces[0].flags;
        if flags & 512 != 0 {
            return Pass::Indicator;
        }
        if flags & 128 != 0 {
            return Pass::Blend;
        }
        let front = surfaces.iter().all(|s| s.flags & (32 | 64) == 32);
        if front
            && surfaces
                .iter()
                .all(|s| s.flags & 7 == 4 && s.albedo == 0 && s.light_map == 0)
        {
            return Pass::Flat;
        }

        // Only tinted meshes with actual vertex transparency need a cutout test for paint.
        // Opaque draws can use early depth writes, including on MSAA targets.
        let page = maps.page_for(index);
        if !surfaces.iter().all(|s| {
            let layer = s.albedo as usize & 255;
            (s.flags & (32 | 64)) == if front { 32 } else { 0 }
                && (!vertex_alpha || s.flags & 1 == 0)
                && ((layer == 0 && s.flags & (1 << 27) == 0) || maps.solid(page, layer))
        }) {
            Pass::Mask
        } else if front {
            Pass::Front
        } else {
            Pass::Opaque
        }
    }

    fn pipeline(
        device: &wgpu::Device,
        shader: &wgpu::ShaderModule,
        samples: u32,
        format: Option<wgpu::TextureFormat>,
        pass: Pass,
        repeated: bool,
    ) -> wgpu::RenderPipeline {
        let mut streams = vec![
            Some(wgpu::VertexBufferLayout {
                array_stride: size_of::<Vertex>() as u64,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: const {
                    &wgpu::vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Float32x2,4=>Unorm8x4]
                },
            }),
            Some(wgpu::VertexBufferLayout {
                array_stride: 4,
                step_mode: wgpu::VertexStepMode::Instance,
                attributes: const { &wgpu::vertex_attr_array![5=>Uint32] },
            }),
        ];
        if crate::DIRECT {
            streams.push(Some(wgpu::VertexBufferLayout {
                array_stride: size_of::<crate::Instance>() as u64, step_mode: wgpu::VertexStepMode::Instance,
                attributes: const { &wgpu::vertex_attr_array![6=>Float32x4,7=>Float32x4,8=>Float32x4,9=>Float32x4,10=>Float32x4] },
            }));
            streams.push(Some(wgpu::VertexBufferLayout {
                array_stride: size_of::<crate::scene::Surface>() as u64,
                step_mode: wgpu::VertexStepMode::Instance,
                attributes: const { &wgpu::vertex_attr_array![11=>Uint32x4] },
            }));
        }
        let blend = matches!(pass, Pass::Blend | Pass::Indicator);
        let flat = pass == Pass::Flat;
        let mirror = pass.mirror();
        let depth = pass.depth();
        let reverse_z = format.is_some() && !mirror;
        let color = [format.map(|format| wgpu::ColorTargetState {
            format,
            blend: blend.then_some(wgpu::BlendState::ALPHA_BLENDING),
            write_mask: wgpu::ColorWrites::ALL,
        })];
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(if format.is_none() {
                "Shadow casters"
            } else if mirror {
                "Reflected equipment"
            } else if depth {
                "Depth camera"
            } else if blend {
                "Translucent"
            } else {
                "Opaque"
            }),
            layout: None,
            vertex: wgpu::VertexState {
                module: shader,
                entry_point: Some(if mirror {
                    if repeated {
                        "repeated_reflection"
                    } else {
                        "mirror_vertex"
                    }
                } else if matches!(pass, Pass::DepthFront | Pass::DepthOpaque) {
                    "depth_vertex"
                } else if pass == Pass::DepthMask {
                    "depth_mask_vertex"
                } else if flat {
                    "plain_vertex"
                } else if repeated {
                    "repeated_vertex"
                } else if format.is_some() {
                    "vertex"
                } else {
                    "caster"
                }),
                compilation_options: Default::default(),
                buffers: &streams,
            },
            primitive: wgpu::PrimitiveState {
                front_face: if mirror {
                    wgpu::FrontFace::Cw
                } else {
                    wgpu::FrontFace::Ccw
                },
                cull_mode: matches!(
                    pass,
                    Pass::Flat | Pass::Front | Pass::MirrorFront | Pass::DepthFront
                )
                .then_some(wgpu::Face::Back),
                ..Default::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format: if reverse_z { VIEW_DEPTH } else { DEPTH },
                depth_write_enabled: Some(!blend),
                depth_compare: if pass == Pass::Indicator {
                    None
                } else if reverse_z {
                    Some(wgpu::CompareFunction::GreaterEqual)
                } else {
                    Some(wgpu::CompareFunction::LessEqual)
                },
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: wgpu::MultisampleState {
                count: if format.is_some() { samples } else { 1 },
                ..Default::default()
            },
            fragment: format.map(|_| wgpu::FragmentState {
                module: shader,
                entry_point: Some(if pass == Pass::MirrorFront {
                    if repeated {
                        "repeated_mirror_front"
                    } else {
                        "mirror_front"
                    }
                } else if mirror {
                    if repeated {
                        "repeated_mirror"
                    } else {
                        "mirror_shade"
                    }
                } else if matches!(pass, Pass::DepthFront | Pass::DepthOpaque) {
                    "depth_solid"
                } else if pass == Pass::DepthMask {
                    "depth_mask"
                } else if pass == Pass::Floor {
                    "polished"
                } else if flat {
                    "plain_shade"
                } else if repeated {
                    if pass == Pass::Mask {
                        "repeated_mask"
                    } else {
                        "repeated_solid"
                    }
                } else if matches!(pass, Pass::Front | Pass::Opaque) {
                    "solid"
                } else if pass == Pass::Blend {
                    "translucent"
                } else {
                    "shade"
                }),
                compilation_options: Default::default(),
                targets: &color,
            }),
            multiview_mask: None,
            cache: None,
        })
    }

    pub fn mirror(
        device: &wgpu::Device,
        shader: &wgpu::ShaderModule,
        format: wgpu::TextureFormat,
    ) -> Self {
        Self {
            format: Some(format),
            reflections: false,
            kinds: Vec::new(),
            materials_dirty: false,
            shader: shader.clone(),
            passes: [Pass::MirrorFront, Pass::Mirror]
                .into_iter()
                .map(|pass| Stage {
                    pass,
                    pipeline: Self::pipeline(
                        device,
                        shader,
                        crate::floor::SAMPLES,
                        Some(format),
                        pass,
                        false,
                    ),
                    repeated: Default::default(),
                })
                .collect(),
        }
    }

    pub fn depth(device: &wgpu::Device, shader: &wgpu::ShaderModule) -> Self {
        let format = wgpu::TextureFormat::Rgba8Unorm;
        Self {
            format: Some(format),
            reflections: false,
            kinds: Vec::new(),
            materials_dirty: false,
            shader: shader.clone(),
            passes: [Pass::DepthFront, Pass::DepthOpaque, Pass::DepthMask]
                .into_iter()
                .map(|pass| Stage {
                    pass,
                    pipeline: Self::pipeline(device, shader, 1, Some(format), pass, false),
                    repeated: Default::default(),
                })
                .collect(),
        }
    }

    pub fn new(
        device: &wgpu::Device,
        shader: &wgpu::ShaderModule,
        scene: &Scene,
        maps: &crate::maps::Maps,
        index: &crate::picking::Index,
        format: Option<wgpu::TextureFormat>,
        reflections: bool,
    ) -> Self {
        let mut pipelines = Self {
            format,
            reflections,
            shader: shader.clone(),
            kinds: Vec::new(),
            materials_dirty: false,
            passes: Vec::new(),
        };
        pipelines.sync(device, scene, maps, index);
        pipelines
    }

    pub fn sync(
        &mut self,
        device: &wgpu::Device,
        scene: &Scene,
        maps: &crate::maps::Maps,
        picking: &crate::picking::Index,
    ) -> bool {
        self.materials_dirty = false;
        let format = self.format;
        let kinds: Vec<_> = scene
            .draws
            .iter()
            .enumerate()
            .map(|(index, d)| {
                let start = d.first_instance as usize;
                if scene.surfaces[start].flags & crate::scene::QUERY_ONLY != 0 {
                    Pass::Skip
                } else if format.is_none() {
                    let surfaces = &scene.surfaces[start..start + d.instance_count as usize];
                    if surfaces.iter().any(|s| s.flags & 8 != 0) {
                        Pass::Shadow
                    } else {
                        Pass::Skip
                    }
                } else if self.reflections && scene.surfaces[start].flags & crate::scene::FLOOR != 0
                {
                    Pass::Floor
                } else {
                    Self::pass(scene, maps, index, picking.vertex_alpha(index))
                }
            })
            .collect();
        if self.kinds == kinds {
            return false;
        }
        self.kinds = kinds;
        for pass in [
            Pass::Shadow,
            Pass::Flat,
            Pass::Front,
            Pass::Opaque,
            Pass::Mask,
            Pass::Floor,
            Pass::Blend,
            Pass::Indicator,
        ] {
            if self.kinds.contains(&pass) && !self.passes.iter().any(|p| p.pass == pass) {
                let pipeline =
                    Self::pipeline(device, &self.shader, scene.samples, format, pass, false);
                self.passes.push(Stage {
                    pass,
                    pipeline,
                    repeated: Default::default(),
                });
            }
        }
        // A later addition may be the first opaque mesh in a scene of glass.
        self.passes.sort_by_key(|s| s.pass as u8);
        true
    }
}

struct Bindings {
    pages: Vec<Vec<wgpu::BindGroup>>,
    repeated: Vec<Option<wgpu::BindGroup>>,
    uniform_bytes: u64,
}

impl Geometry<'_> {
    fn includes(&self, pass: Pass, i: usize, pipelines: &Pipelines) -> bool {
        if pass.depth() {
            return match pass {
                Pass::DepthFront => matches!(self.primary.kinds[i], Pass::Flat | Pass::Front),
                Pass::DepthOpaque => matches!(self.primary.kinds[i], Pass::Opaque | Pass::Floor),
                Pass::DepthMask => self.primary.kinds[i] == Pass::Mask,
                _ => false,
            };
        }
        if !pass.mirror() {
            return pipelines.kinds[i] == pass;
        }
        let d = &self.scene.draws[i];
        let front = matches!(self.primary.kinds[i], Pass::Front | Pass::Flat);
        self.scene.surfaces[d.first_instance as usize].equipment()
            && front == (pass == Pass::MirrorFront)
    }
    fn bindings(
        &self,
        pipelines: &Pipelines,
        entries: &[wgpu::BindGroupEntry<'_>],
        maps: Option<&crate::maps::Maps>,
        floor: Option<&crate::floor::Floor>,
    ) -> Bindings {
        use wgpu::util::DeviceExt;

        let mut groups = Bindings {
            pages: Vec::with_capacity(pipelines.passes.len()),
            repeated: Vec::new(),
            uniform_bytes: 0,
        };
        if crate::DIRECT && maps.is_some() {
            groups.repeated.resize(self.scene.draws.len(), None);
        }
        for stage in &pipelines.passes {
            let flat = matches!(stage.pass, Pass::Flat | Pass::DepthFront | Pass::DepthOpaque);
            let depth_mask = stage.pass == Pass::DepthMask;
            let maps = maps.filter(|_| !flat);
            let bind =
                |layout: &wgpu::BindGroupLayout, page: usize, finish: Option<&wgpu::Buffer>| {
                    let mut inputs = if flat {
                        entries[..2].to_vec()
                    } else if depth_mask {
                        entries
                            .iter()
                            .filter(|b| matches!(b.binding, 0 | 1 | 6 | 7 | 8))
                            .cloned()
                            .collect()
                    } else {
                        entries.to_vec()
                    };
                    if crate::DIRECT {
                        inputs.retain(|b| !matches!(b.binding, 1 | 6));
                    }
                    if let Some(maps) = maps {
                        let atlas = inputs.iter_mut().find(|b| b.binding == 7).unwrap();
                        atlas.resource = wgpu::BindingResource::TextureView(maps.view(page));
                    }
                    if stage.pass == Pass::Floor {
                        inputs.extend(floor.unwrap().entries());
                    } else if stage.pass.mirror() {
                        inputs.extend(floor.unwrap().warehouse_entries());
                    }
                    if let Some(buffer) = finish {
                        inputs.push(wgpu::BindGroupEntry {
                            binding: 14,
                            resource: buffer.as_entire_binding(),
                        });
                    }
                    self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("Surface inputs"),
                        layout,
                        entries: &inputs,
                    })
                };
            let layout = stage.pipeline.get_bind_group_layout(0);
            groups.pages.push(
                (0..maps.map_or(1, |p| p.bound_pages()))
                    .map(|page| bind(&layout, page, None))
                    .collect(),
            );
            if !crate::DIRECT
                || !matches!(
                    stage.pass,
                    Pass::Front | Pass::Opaque | Pass::Mask | Pass::Mirror | Pass::MirrorFront
                )
            {
                continue;
            }
            let mut finishes = std::collections::HashMap::new();
            for (i, material) in self.spans.material.iter().enumerate() {
                let Some(words) = material else { continue };
                if !self.includes(stage.pass, i, pipelines) {
                    continue;
                }
                let variant = stage.repeated.get_or_init(|| {
                    Pipelines::pipeline(
                        self.device,
                        &pipelines.shader,
                        if stage.pass.mirror() {
                            crate::floor::SAMPLES
                        } else {
                            self.scene.samples
                        },
                        pipelines.format,
                        stage.pass,
                        true,
                    )
                });
                let page = maps.unwrap().page_for(i);
                let group = finishes.entry((page, *words)).or_insert_with(|| {
                    let finish =
                        self.device
                            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                                label: Some("Shared surface"),
                                contents: bytemuck::bytes_of(words),
                                usage: wgpu::BufferUsages::UNIFORM,
                            });
                    groups.uniform_bytes += finish.size();
                    bind(&variant.get_bind_group_layout(0), page, Some(&finish))
                });
                groups.repeated[i] = Some(group.clone());
            }
        }
        groups
    }

    fn submit<'a>(
        &'a self,
        bundle: &mut wgpu::RenderBundleEncoder<'a>,
        culling: &'a crate::Culling,
        count: u32,
        first: u32,
        command: u32,
    ) {
        let start = first as u64 * 4;
        let end = start + count as u64 * 4;
        bundle.set_vertex_buffer(1, self.visible.slice(start..end));
        bundle.draw_indexed_indirect(&culling.indirect, command as u64 * COMMAND_BYTES);
    }

    pub fn shadows(
        &self,
        pipelines: &Pipelines,
        entries: &[wgpu::BindGroupEntry<'_>],
        side: u32,
    ) -> crate::shadows::Shadows {
        let split = crate::shadows::eligible(self.scene, side);
        let record = |large| {
            let groups = self.bindings(pipelines, entries, None, None);
            self.encode(pipelines, groups, None, false, large)
        };
        crate::shadows::Shadows::new(
            record(split.then_some(false)),
            split.then(|| record(Some(true))),
        )
    }

    pub fn record(
        &self,
        pipelines: &Pipelines,
        entries: &[wgpu::BindGroupEntry<'_>],
        maps: Option<&crate::maps::Maps>,
        floor: Option<&crate::floor::Floor>,
        split_transparent: bool,
    ) -> Bundle {
        let groups = self.bindings(pipelines, entries, maps, floor);
        self.encode(pipelines, groups, maps, split_transparent, None)
    }

    pub fn recut(&self, bundle: &mut Bundle, maps: &crate::maps::Maps) {
        let groups = bundle.reusable.take().unwrap();
        *bundle = self.encode(
            self.primary,
            groups,
            Some(maps),
            bundle.transparent.is_some(),
            None,
        )
    }

    fn encode(
        &self,
        pipelines: &Pipelines,
        groups: Bindings,
        maps: Option<&crate::maps::Maps>,
        split_transparent: bool,
        large_casters: Option<bool>,
    ) -> Bundle {
        let mut draw_count = 0;
        let format = pipelines.format;
        let mirror = pipelines.passes.first().is_some_and(|p| p.pass.mirror());
        let depth = pipelines.passes.first().is_some_and(|p| p.pass.depth());
        let camera = crate::DIRECT && format.is_some() && !mirror && !depth && self.spans.clustered();
        let view = if camera {
            crate::direct::View::Camera
        } else if format.is_none() {
            crate::direct::View::Light
        } else {
            crate::direct::View::Full
        };
        let begin = |depth_read_only| {
            self.device
                .create_render_bundle_encoder(&wgpu::RenderBundleEncoderDescriptor {
                    label: Some("Factory draws"),
                    color_formats: if format.is_some() {
                        std::slice::from_ref(&format)
                    } else {
                        &[]
                    },
                    depth_stencil: Some(wgpu::RenderBundleDepthStencil {
                        format: if format.is_some() && !mirror {
                            VIEW_DEPTH
                        } else {
                            DEPTH
                        },
                        depth_read_only,
                        stencil_read_only: true,
                    }),
                    sample_count: if mirror {
                        crate::floor::SAMPLES
                    } else if depth {
                        1
                    } else if format.is_some() {
                        self.scene.samples
                    } else {
                        1
                    },
                    multiview: None,
                })
        };
        let mut bundle = begin(false);
        let mut opaque = None;
        for (stage, inputs) in pipelines.passes.iter().zip(&groups.pages) {
            // The contact pass reads opaque depth. Glass and indicators composite afterwards.
            if split_transparent
                && opaque.is_none()
                && matches!(stage.pass, Pass::Blend | Pass::Indicator)
            {
                opaque = Some(bundle.finish(&Default::default()));
                bundle = begin(true);
            }
            let mut shared = None;
            let mut simplified = false;
            let mut page = usize::MAX;
            bundle.set_pipeline(&stage.pipeline);
            bundle.set_index_buffer(self.indices.slice(..), wgpu::IndexFormat::Uint32);
            bundle.set_vertex_buffer(0, self.vertices.slice(..));
            for (i, d) in self.scene.draws.iter().enumerate() {
                if !self.includes(stage.pass, i, pipelines)
                    || large_casters.is_some_and(|large| crate::shadows::large(d) != large)
                {
                    continue;
                }
                let mut indices = d.first_index..d.first_index + d.index_count;
                if mirror {
                    let range = &self.reduced.ranges[i];
                    if simplified != range.is_some() {
                        simplified = range.is_some();
                        let buf = if simplified {
                            self.reduced.buffer.as_ref().unwrap()
                        } else {
                            self.indices
                        };
                        bundle.set_index_buffer(buf.slice(..), wgpu::IndexFormat::Uint32);
                    }
                    if let Some(r) = range {
                        indices = r.clone();
                    }
                }
                if let Some(Some(group)) = groups.repeated.get(i) {
                    if shared.is_none() {
                        bundle.set_pipeline(stage.repeated.get().unwrap());
                    }
                    if shared != Some(group) {
                        bundle.set_bind_group(0, group, &[]);
                        shared = Some(group);
                    }
                } else {
                    let next = if inputs.len() > 1 {
                        maps.unwrap().page_for(i)
                    } else {
                        0
                    };
                    if shared.take().is_some() {
                        bundle.set_pipeline(&stage.pipeline);
                        page = usize::MAX;
                    }
                    if next != page {
                        page = next;
                        bundle.set_bind_group(0, &inputs[page], &[]);
                    }
                }
                if let Some(culling) = self.culling {
                    let ends = &culling.ends[i];
                    let n = d.instance_count;
                    let split = !mirror && ends.split();
                    if split {
                        self.submit(&mut bundle, culling, n, ends.visible, ends.command);
                    }
                    self.submit(&mut bundle, culling, n, d.first_instance, i as u32);
                    draw_count += 1;
                    if split {
                        self.submit(&mut bundle, culling, n, ends.visible + n, ends.command + 1);
                        draw_count += 2;
                    }
                    let ranges = ends.reduced_ranges();
                    if !mirror && format.is_some() && !ranges.is_empty() {
                        let indices = culling.coarse.as_ref().unwrap();
                        bundle.set_index_buffer(indices.slice(..), wgpu::IndexFormat::Uint32);
                        for j in ranges {
                            self.submit(
                                &mut bundle,
                                culling,
                                n,
                                ends.visible + n * j,
                                ends.command + j,
                            );
                            draw_count += 1;
                        }
                        bundle.set_index_buffer(self.indices.slice(..), wgpu::IndexFormat::Uint32);
                    }
                    continue;
                }
                for rows in self.spans.ranges(i, view) {
                    if rows.is_empty() {
                        continue;
                    }
                    draw_count += 1;
                    let offset = rows.start as u64;
                    bundle
                        .set_vertex_buffer(1, self.visible.slice(offset * 4..rows.end as u64 * 4));
                    bundle.set_vertex_buffer(
                        2,
                        self.instances
                            .slice(offset * size_of::<crate::Instance>() as u64..),
                    );
                    bundle.set_vertex_buffer(
                        3,
                        self.appearances
                            .slice(offset * size_of::<crate::scene::Surface>() as u64..),
                    );
                    bundle.draw_indexed(indices.clone(), 0, 0..rows.len() as u32);
                }
            }
        }
        let last = bundle.finish(&Default::default());
        let (commands, transparent) = match opaque {
            Some(first) => (first, Some(last)),
            None => (last, None),
        };
        Bundle {
            commands,
            transparent,
            draw_count,
            uniform_bytes: groups.uniform_bytes,
            reusable: camera.then_some(groups),
        }
    }
}
