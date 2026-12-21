use crate::scene::{Draw, FLOOR, Instance, PHYSICAL, SHELL, Surface, Upload, Vertex};
use bytemuck::Zeroable;
use std::borrow::Cow;

const IDENTITY: [f32; 16] = [
    1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
];
// Eye at (0,1,4), looking down -Z. The floor starts at scanline 95.
const CAMERA: [f32; 16] = [
    1.25, 0., 0., 0., 0., 1.875, 0., 0., 0., 0., 0., -1., 0., -1.875, 0.05, 4.,
];

fn hall(data: &[u8], samples: u32) -> Upload<'_> {
    let mut upload = Upload::parse(data).unwrap();
    let scene = &mut upload.scene;
    scene.samples = samples;
    scene.camera = CAMERA;
    scene.draws.clear();
    scene.instances.clear();
    scene.surfaces.clear();
    let mut vertices = vec![];
    let mut indices = vec![];
    let mut plane = |points: [[f32; 3]; 4], normal, color, flags| {
        let first = vertices.len() as u32;
        scene.draws.push(Draw {
            first_index: indices.len() as u32,
            index_count: 6,
            first_instance: scene.instances.len() as u32,
            instance_count: 1,
            sphere: [0., 0., 0., 10.],
        });
        scene.instances.push(Instance {
            model: IDENTITY,
            color,
        });
        scene.surfaces.push(Surface {
            flags,
            light: 6.,
            ..Surface::zeroed()
        });
        vertices.extend(points.map(|position| Vertex {
            position,
            normal,
            ..Vertex::zeroed()
        }));
        indices.extend([0, 1, 2, 0, 2, 3].map(|i| first + i));
    };
    plane(
        [
            [-6.25, 0., 6.25],
            [6.25, 0., 6.25],
            [6.25, 0., -6.25],
            [-6.25, 0., -6.25],
        ],
        [0., 1., 0.],
        [0.23, 0.23, 0.23, 1.],
        FLOOR | PHYSICAL | (65 << 18),
    );
    plane(
        [[-6., 0., -6.], [6., 0., -6.], [6., 6., -6.], [-6., 6., -6.]],
        [0., 0., 1.],
        [0., 0., 1., 1.],
        SHELL | (1 << 10) | 4,
    );
    plane(
        [
            [-1.2, 0.2, 0.],
            [-0.3, 0.2, 0.],
            [-0.3, 1., 0.],
            [-1.2, 1., 0.],
        ],
        [0., 0., 1.],
        [1., 0., 0., 1.],
        4,
    );
    upload.vertices = Cow::Owned(vertices);
    upload.indices = Cow::Owned(indices);
    upload
}

#[test]
#[cfg(all(not(target_arch = "wasm32"), not(feature = "webgl")))]
#[ignore = "needs a GPU adapter"]
fn ambient_contacts_keep_the_floor_clear_away_from_the_panel() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let data = crate::tests::packet();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let mut frames = Vec::new();
        let mut memory = Vec::new();
        for enabled in [false, true] {
            let mut upload = hall(&data, 4);
            // Rest the panel on the floor, with a clear view of the wall above it.
            upload.scene.instances[2].model[13] = -0.2;
            upload.scene.surfaces[2].flags = 0;
            // An indicator overlaps the right half of the contact. It must
            // remain at full brightness and must not enter the depth map.
            let mut cue = upload.scene.instances[2];
            cue.model[12] = 0.45;
            cue.model[13] -= 0.1;
            cue.color = [0.8, 0.5, 0.1, 1.];
            upload.scene.instances.push(cue);
            upload.scene.draws.push(Draw {
                first_instance: 3,
                ..upload.scene.draws[2]
            });
            upload.scene.surfaces.push(Surface {
                flags: 512 | 4,
                ..Surface::zeroed()
            });
            let mut r = crate::Renderer::configured(
                device.clone(),
                queue.clone(),
                format,
                upload,
                240,
                160,
                crate::Settings {
                    ambient_occlusion: enabled,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            for (w, h) in [(240, 160), (481, 321)] {
                r.resize(w, h);
                let target = crate::texture(&device, format, w, h);
                let view = target.create_view(&Default::default());
                r.draw(&view, CAMERA, true);
                let pixels = r.pixels(&target).await.unwrap();
                r.draw(&view, CAMERA, true);
                assert!(r.pixels(&target).await.unwrap() == pixels);
                if w == 481 {
                    frames.push(pixels);
                    memory.push(r.texture_bytes());
                }
            }
        }
        assert_eq!(memory[1] - memory[0], 241 * 161 * 4);
        let change = |x: usize, y: usize| {
            let i = (y * 481 + x) * 4;
            i32::from(frames[0][i]) - i32::from(frames[1][i])
        };
        let contact = (228..240)
            .flat_map(|y| (158..180).map(move |x| change(x, y)))
            .filter(|delta| *delta > 4)
            .count();
        assert!(
            contact > 12,
            "{contact} shaded pixels at the foot of the panel"
        );
        for y in 228..240 {
            assert_eq!(change(200, y), 0, "Indicator at {y}");
        }
        for y in 194..282 {
            assert!(change(320, y).abs() <= 1, "Isolated floor at {y}");
        }
    });
}

#[test]
fn lamp_plane_is_on_the_fixture_and_ignores_the_support() {
    let points = [
        [-1., 0., 0.],
        [1., 0., 0.],
        [0., 0., 1.],
        [1., 4., 0.],
        [1., 4., 1.],
    ];
    let mut m = IDENTITY;
    m[13] = 9.;
    assert_eq!(
        super::fixture_height(&m, &points, &[[0, 1, 2], [0, 1, 3], [1, 3, 4]]),
        9.
    );
}

#[test]
fn warehouse_changes_ignore_cutaways_and_keep_belts_distinct() {
    let data = crate::tests::packet();
    let mut scene = hall(&data, 1).scene;
    let mut wall = scene.instances[1];
    wall.color[3] = -1.;
    assert!(
        !scene
            .update(&[1], bytemuck::cast_slice(&[wall]))
            .unwrap()
            .enclosure
    );
    wall.color[2] = 0.5;
    assert!(
        scene
            .update(&[1], bytemuck::cast_slice(&[wall]))
            .unwrap()
            .enclosure
    );
    wall.color[3] = 0.;
    assert!(
        scene
            .update(&[1], bytemuck::cast_slice(&[wall]))
            .unwrap()
            .enclosure
    );
    let mut row = scene.instances[2];
    row.color[3] = 0.;
    let edits = scene
        .update(&[2, 2], bytemuck::cast_slice(&[row, row]))
        .unwrap();
    assert_eq!(edits.equipment_delta, -1);
    assert!(edits.equipment && !edits.enclosure);
    let surface = |flags| Surface {
        flags,
        ..Surface::zeroed()
    };
    assert!(!surface(SHELL | (6 << 10)).valid(2));
    assert!(!surface(SHELL).valid(2));
    assert!(surface(SHELL | (5 << 10)).valid(2));
    assert!(surface(SHELL | PHYSICAL | 256).equipment());
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn reflected_pixels_follow_the_visible_floor_and_live_geometry() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let data = crate::tests::packet();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let target = crate::texture(&device, format, 240, 160);
        let view = target.create_view(&Default::default());
        let pixel = |pixels: &[u8], x: usize, y: usize| {
            let i = (y * 240 + x) * 4;
            [pixels[i], pixels[i + 1], pixels[i + 2]]
        };
        for samples in [1, 4] {
            let upload = hall(&data, samples);
            let mut r = crate::Renderer::configured(
                device.clone(),
                queue.clone(),
                format,
                upload,
                240,
                160,
                crate::Settings {
                    shadow_size: 64,
                    reflections: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            r.draw(&view, CAMERA, true);
            let original = r.pixels(&target).await.unwrap();
            let draws = r.frame_draws;
            // Pixel centres 92.5 and 147.5 straddle the optical axis at 120.
            let red = pixel(&original, 92, 138);
            let blue = pixel(&original, 147, 138);
            assert!(
                red[0] > red[2] + 12 && blue[2] > blue[0] + 12,
                "{red:?} {blue:?}"
            );
            r.draw(&view, CAMERA, true);
            let still = r.frame_draws;
            assert!(still < draws);
            assert!(r.pixels(&target).await.unwrap() == original);

            let mut wall = r.scene.instances[1];
            wall.color[3] = -1.;
            r.update(&[1], bytemuck::cast_slice(&[wall])).unwrap();
            r.draw(&view, CAMERA, true);
            let cutaway = r.pixels(&target).await.unwrap();
            assert_ne!(pixel(&original, 148, 70), pixel(&cutaway, 148, 70));
            assert_eq!(blue, pixel(&cutaway, 147, 138));
            assert!(r.frame_draws <= still);

            let mut item = r.scene.instances[2];
            item.model[12] = 1.5;
            r.update(&[2], bytemuck::cast_slice(&[item])).unwrap();
            r.draw(&view, CAMERA, true);
            let moved = r.pixels(&target).await.unwrap();
            // Screen-space dithering depends on pixel coordinates, so mirrored
            // samples at different columns can differ by at most 1 LSB.
            let close = |a: [u8; 3], b: [u8; 3]| {
                a.into_iter().zip(b).all(|(x, y)| x.abs_diff(y) <= 1)
            };
            assert!(close(blue, pixel(&moved, 92, 138)), "{blue:?} {:?}", pixel(&moved, 92, 138));
            assert!(close(red, pixel(&moved, 147, 138)), "{red:?} {:?}", pixel(&moved, 147, 138));

            item.color[3] = 0.;
            r.update(&[2], bytemuck::cast_slice(&[item])).unwrap();
            r.draw(&view, CAMERA, true);
            let empty = r.pixels(&target).await.unwrap();
            assert_eq!(blue, pixel(&empty, 147, 138));
            assert!(r.frame_draws <= still);

            wall.color[3] = 0.;
            r.update(&[1], bytemuck::cast_slice(&[wall])).unwrap();
            r.draw(&view, CAMERA, true);
            let concrete = pixel(&r.pixels(&target).await.unwrap(), 147, 138);
            assert!(concrete[2] + 12 < blue[2], "{concrete:?} {blue:?}");

            let mut slab = r.scene.instances[0];
            slab.color[3] = 0.;
            item.color[3] = 1.;
            r.update(&[0, 2], bytemuck::cast_slice(&[slab, item]))
                .unwrap();
            r.draw(&view, CAMERA, true);
            assert_eq!(pixel(&r.pixels(&target).await.unwrap(), 147, 138), [0; 3]);
            assert!(r.frame_draws <= still);
        }
    })
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn translucent_wall_glass_blends_sky_and_survives_cutaway() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let data = crate::tests::packet();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let target = crate::texture(&device, format, 240, 160);
        let view = target.create_view(&Default::default());
        let mut upload = hall(&data, 1);
        upload.scene.instances[1].color = [0.1, 0.1, 0.1, 0.4];
        upload.scene.surfaces[1].flags = SHELL | (1 << 10) | 128 | 4;
        upload.scene.instances[2].color[3] = 0.;
        let mut r = crate::Renderer::configured(
            device,
            queue,
            format,
            upload,
            240,
            160,
            crate::Settings {
                shadow_size: 64,
                reflections: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let at = (138 * 240 + 147) * 4;
        r.set_environment(1., 0x2080ff);
        r.draw(&view, CAMERA, true);
        let blue = r.pixels(&target).await.unwrap();
        assert!(blue[at + 2] > blue[at] + 10, "{:?}", &blue[at..at + 3]);

        // Brightness alone does not recapture the static shell; sky color does.
        r.set_environment(1.2, 0x2080ff);
        assert!(!r.assets.floor.as_ref().unwrap().dirty);
        r.set_environment(1., 0xff3020);
        assert!(r.assets.floor.as_ref().unwrap().dirty);
        r.draw(&view, CAMERA, true);
        let red = r.pixels(&target).await.unwrap();
        assert!(red[at] > red[at + 2] + 10, "{:?}", &red[at..at + 3]);

        // Cutaway negates opacity; abs() keeps the glass blend intact.
        let mut wall = r.scene.instances[1];
        wall.color[3] = -0.4;
        r.update(&[1], bytemuck::cast_slice(&[wall])).unwrap();
        r.draw(&view, CAMERA, true);
        let cutaway = r.pixels(&target).await.unwrap();
        assert_eq!(&cutaway[at..at + 3], &red[at..at + 3]);
    })
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn reflected_wall_uses_the_complete_mip_only_after_the_last_slice() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let target = crate::texture(&device, format, 240, 160);
        let view = target.create_view(&Default::default());
        let data = crate::tests::packet();
        let mut upload = hall(&data, 1);
        upload.scene.instances[1].color = [1.; 4];
        upload.scene.surfaces[1].albedo = 1;
        upload.scene.layers = 6;
        let mut small = [255; 24];
        small[4..8].copy_from_slice(&[0, 0, 255, 255]);
        upload.texels = &small;
        let mut r = crate::Renderer::configured(
            device,
            queue,
            format,
            upload.with_resolution(2).unwrap(),
            240,
            160,
            crate::Settings {
                shadow_size: 64,
                reflections: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let at = (138 * 240 + 148) * 4;
        r.draw(&view, CAMERA, true);
        let original = r.pixels(&target).await.unwrap();
        assert!(original[at + 2] > original[at] + 12);

        let mut next = [255; 32];
        next[16..].copy_from_slice(&[255, 0, 0, 255].repeat(4));
        assert!(!r.refine(2, 0, &next).unwrap());
        r.draw(&view, CAMERA, true);
        assert!(r.pixels(&target).await.unwrap() == original);

        // The wall references layer 1. The last upload contains only 2 to 5.
        assert!(r.refine(2, 2, &[255; 64]).unwrap());
        r.draw(&view, CAMERA, true);
        let changed = r.pixels(&target).await.unwrap();
        assert!(changed[at] > changed[at + 2] + 12);
        r.texture_layer(2, 5, &[255; 20]).unwrap();
        assert!(!r.assets.floor.as_ref().unwrap().dirty);
        r.texture_layer(2, 1, &[0, 255, 0, 255].repeat(5)).unwrap();
        r.draw(&view, CAMERA, true);
        let painted = r.pixels(&target).await.unwrap();
        assert!(painted[at + 1] > painted[at] + 12);
    });
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn opaque_vertex_colours_and_cutouts_agree_in_both_views() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let data = crate::tests::packet();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let target = crate::texture(&device, format, 240, 160);
        let view = target.create_view(&Default::default());
        let mut upload = hall(&data, 4);
        upload.scene.surfaces[2].flags |= 1 | 32;
        let face = &mut upload.vertices.to_mut()[8..];
        for v in face.iter_mut() {
            v.tint = u32::MAX;
        }
        let mut face = face.to_vec();
        let mut r = crate::Renderer::configured(
            device,
            queue,
            format,
            upload,
            240,
            160,
            crate::Settings {
                shadow_size: 64,
                reflections: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let check = |pixels: &[u8], left: bool, right: bool| {
            for y in [95, 140] {
                for (x, red) in [(81, left), (102, right)] {
                    let i = (y * 240 + x) * 4;
                    let contrast = i32::from(pixels[i]) - i32::from(pixels[i + 2]);
                    assert!(
                        if red { contrast > 8 } else { contrast < -8 },
                        "{x} {y} {contrast}"
                    );
                }
            }
        };
        r.draw(&view, CAMERA, true);
        let opaque = r.pixels(&target).await.unwrap();
        check(&opaque, true, true);
        let mut row = r.scene.instances[2];
        row.color[3] = 0.25;
        r.update(&[2], bytemuck::cast_slice(&[row])).unwrap();
        r.draw(&view, CAMERA, true);
        check(&r.pixels(&target).await.unwrap(), false, false);
        row.color[3] = 1.;
        r.update(&[2], bytemuck::cast_slice(&[row])).unwrap();

        // Change only the vertex alpha. The cached draw must follow the cutout.
        let sphere = r.scene.draws[2].sphere;
        for alpha in [0x00ff_ffff, u32::MAX] {
            face[0].tint = alpha;
            face[3].tint = alpha;
            r.deform(2, bytemuck::cast_slice(&face), sphere).unwrap();
            r.draw(&view, CAMERA, true);
            let pixels = r.pixels(&target).await.unwrap();
            check(&pixels, alpha == u32::MAX, true);
            if alpha == u32::MAX {
                assert!(pixels == opaque);
            }
        }
    });
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn floor_allocates_only_visible_targets_and_reuses_the_size_bucket() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let data = crate::tests::packet();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let mut upload = hall(&data, 4);
        let item = upload.scene.instances[2];
        upload.scene.instances[2].color[3] = 0.;
        let mut r = crate::Renderer::configured(
            device,
            queue,
            format,
            upload,
            240,
            160,
            crate::Settings {
                shadow_size: 64,
                reflections: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let bytes = |r: &crate::Renderer| r.assets.floor.as_ref().unwrap().texture_bytes();
        let image = |r: &crate::Renderer| {
            r.assets
                .floor
                .as_ref()
                .unwrap()
                .image
                .as_ref()
                .unwrap()
                .color
                .view
                .clone()
        };
        let target = crate::texture(&r.device, format, 240, 160);
        let view = target.create_view(&Default::default());
        let mut away = CAMERA;
        away[12] = 90.;
        r.draw(&view, away, true);
        assert_eq!(bytes(&r), 4);

        r.draw(&view, CAMERA, true);
        let warehouse = bytes(&r);
        assert!(warehouse > 1_000_000 && warehouse < 3_500_000);
        assert!(r.assets.floor.as_ref().unwrap().image.is_none());
        let at = (138 * 240 + 92) * 4;
        let empty = r.pixels(&target).await.unwrap();
        assert!(empty[at + 2] > empty[at] + 12);

        r.update(&[2], bytemuck::cast_slice(&[item])).unwrap();
        r.draw(&view, CAMERA, true);
        let both = bytes(&r);
        assert!(both > warehouse);
        let first = image(&r);
        let live = r.pixels(&target).await.unwrap();
        assert!(live[at] > live[at + 2] + 12);
        for (w, h) in [(239, 159), (480, 320)] {
            let target = crate::texture(&r.device, format, w, h);
            r.resize(w, h);
            r.draw(&target.create_view(&Default::default()), CAMERA, true);
            assert_eq!(first == image(&r), w == 239);
            let pixels = r.pixels(&target).await.unwrap();
            let at = ((138 * h / 160 * w + 92 * w / 240) * 4) as usize;
            assert!(pixels[at] > pixels[at + 2] + 12);
        }
        assert!(bytes(&r) > both);
    });
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn deformed_fitting_separates_in_the_mirror() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let data = crate::tests::packet();
        for shell in [false, true] {
            let mut upload = hall(&data, 4);
            // Two narrow strips share positions at rest. A large batch
            // qualifies for simpler indices in the reflected view.
            let vertices = upload.vertices.to_mut();
            for v in &mut vertices[8..] {
                v.position[0] = -0.75 + 0.24 * (v.position[0] + 0.75);
            }
            vertices.extend_from_within(8..12);
            let mut shape = vertices[8..].to_vec();
            let idx = upload.indices.to_mut();
            idx.truncate(12);
            idx.extend([8, 9, 10, 8, 10, 11, 12, 13, 14, 12, 14, 15].repeat(128));
            upload.scene.draws[2].index_count = 128 * 12;
            upload.scene.draws[2].instance_count = 128;
            let mut row = upload.scene.instances[2];
            row.color[3] = 0.;
            upload.scene.instances.resize(130, row);
            upload.scene.surfaces.resize(130, upload.scene.surfaces[2]);
            let format = wgpu::TextureFormat::Rgba8Unorm;
            let target = crate::texture(&device, format, 240, 160);
            let view = target.create_view(&Default::default());
            let mut r = crate::Renderer::configured(
                device.clone(),
                queue.clone(),
                format,
                upload,
                240,
                160,
                crate::Settings {
                    shadow_size: 64,
                    reflections: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert!(r.tables.reduced.ranges[2].is_some());
            r.draw(&view, CAMERA, true);
            let before = r.pixels(&target).await.unwrap();
            for v in &mut shape[4..] {
                v.position[0] += 1.5;
            }
            if shell {
                let points: Vec<_> = shape.iter().map(|v| v.position).collect();
                r.shells(&[2], &points).unwrap();
            } else {
                r.deform(2, bytemuck::cast_slice(&shape), [0., 0., 0., 2.])
                    .unwrap();
            }
            r.draw(&view, CAMERA, true);
            let after = r.pixels(&target).await.unwrap();
            for y in [95, 138] {
                let i = (y * 240 + 147) * 4;
                assert!(
                    i32::from(after[i]) - i32::from(before[i]) > 10,
                    "shell={shell} row {y} {:?} -> {:?}",
                    &before[i..i + 3],
                    &after[i..i + 3]
                );
            }
        }
    })
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn shell_batches_update_disjoint_draw_ranges_in_both_views() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let data = crate::tests::packet();
        let mut upload = hall(&data, 4);
        let scene = &mut upload.scene;
        for i in 3..6 {
            upload.vertices.to_mut().extend_from_within(8..12);
            upload
                .indices
                .to_mut()
                .extend([0, 1, 2, 0, 2, 3].map(|v| v + 4 * i));
            scene.draws.push(Draw {
                first_index: 6 * i,
                first_instance: i,
                ..scene.draws[2]
            });
            scene.instances.push(scene.instances[2]);
            scene.surfaces.push(scene.surfaces[2]);
        }
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let target = crate::texture(&device, format, 240, 160);
        let view = target.create_view(&Default::default());
        let mut r = crate::Renderer::configured(
            device,
            queue,
            format,
            upload,
            240,
            160,
            crate::Settings {
                shadow_size: 64,
                reflections: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // Draw 3 stays on the left. The other three panels enter and
        // leave the view in two separate runs of the same upload.
        for hidden in [0, 1, 2] {
            let centers = [-1.6, 0., 1.6];
            let positions: Vec<_> = centers
                .into_iter()
                .enumerate()
                .flat_map(|(i, x)| {
                    let x = if i == hidden { 10. } else { x };
                    [
                        [x - 0.4, 0.2, 0.],
                        [x + 0.4, 0.2, 0.],
                        [x + 0.4, 1., 0.],
                        [x - 0.4, 1., 0.],
                    ]
                })
                .collect();
            r.shells(&[2, 4, 5], &positions).unwrap();
            r.draw(&view, CAMERA, true);
            let pixels = r.pixels(&target).await.unwrap();
            for y in [95, 140] {
                for (i, x) in [60, 120, 180, 92].into_iter().enumerate() {
                    let k = (y * 240 + x) * 4;
                    let red = i32::from(pixels[k]) - i32::from(pixels[k + 2]);
                    assert_eq!(
                        red > 8,
                        i != hidden,
                        "panel {i}, hidden {hidden}, row {y}, red {red}"
                    );
                }
            }
        }
    });
}
