//! Editor draws carry a mesh ordinal and vertex count in the two offset
//! fields. Geometry appears once, in first-use order, across material passes.
use super::{Cow, Draw, Instance, Surface, Vertex, allocate, read};

pub(super) const LOCAL_MESHES: u32 = 8;
pub(super) const PLACEMENTS: u32 = 16;
const REFERENCE: u32 = 1 << 31;

impl Draw {
    // The 128 MiB index buffer limit keeps this bit clear on resolved draws.
    pub(crate) fn resident(&self) -> Option<usize> {
        self.first_index.checked_sub(REFERENCE).map(|i| i as usize)
    }
}

struct Mesh {
    start: u32,
    indices: u32,
    vertices: u32,
    sphere: [f32; 4],
}

fn sphere(vertices: &[Vertex]) -> [f32; 4] {
    let mut lo = vertices[0].position;
    let mut hi = lo;
    for v in &vertices[1..] {
        for i in 0..3 {
            lo[i] = lo[i].min(v.position[i]);
            hi[i] = hi[i].max(v.position[i]);
        }
    }
    // Round only when storing the GPU row, as for a deformed mesh.
    let [x, y, z] = std::array::from_fn(|i| (f64::from(lo[i]) + f64::from(hi[i])) * 0.5);
    let mut radius2 = 0.0_f64;
    for v in vertices {
        let [a, b, c] = v.position.map(f64::from);
        let (dx, dy, dz) = (a - x, b - y, c - z);
        radius2 = radius2.max(dx * dx + dy * dy + dz * dz);
    }
    [x as f32, y as f32, z as f32, radius2.sqrt() as f32]
}

pub(super) fn batches(
    vertices: &[Vertex],
    indices: &mut Cow<'_, [u32]>,
    draws: &mut [Draw],
    resident: &[Draw],
) -> Result<(), String> {
    let mut meshes = allocate::<Mesh>(draws.len())?;
    let (mut base, mut start, mut row) = (0_usize, 0_usize, 0_u32);
    for draw in draws {
        let id = draw.first_index as usize;
        let nv = draw.first_instance;
        let ni = draw.index_count;
        draw.first_instance = row;
        row = row
            .checked_add(draw.instance_count)
            .ok_or("Instance overflow")?;
        if let Some(index) = draw.resident() {
            let prior = resident.get(index).ok_or("Invalid resident mesh")?;
            if nv != 0 || ni != prior.index_count {
                return Err("Conflicting resident mesh range".into());
            }
            draw.sphere = prior.sphere;
            continue;
        }
        if id == meshes.len() {
            if nv == 0 || nv as usize > vertices.len() - base || ni as usize > indices.len() - start
            {
                return Err(format!("Invalid geometry range for mesh {id}"));
            }
            let end = start + ni as usize;
            if base == 0 {
                if indices[..end].iter().any(|&i| i >= nv) {
                    return Err(format!("Triangle outside mesh {id}"));
                }
            } else {
                for i in &mut indices.to_mut()[start..end] {
                    if *i >= nv {
                        return Err(format!("Triangle outside mesh {id}"));
                    }
                    *i += base as u32;
                }
            }
            meshes.push(Mesh {
                start: start as u32,
                indices: ni,
                vertices: nv,
                sphere: sphere(&vertices[base..base + nv as usize]),
            });
            base += nv as usize;
            start = end;
        }
        let mesh = meshes.get(id).ok_or("Invalid mesh ordinal")?;
        if mesh.vertices != nv || mesh.indices != ni {
            return Err(format!("Conflicting ranges for mesh {id}"));
        }
        draw.first_index = mesh.start;
        draw.sphere = mesh.sphere;
    }
    if base != vertices.len() || start != indices.len() {
        return Err("Unreferenced mesh data".into());
    }
    Ok(())
}

/// Each run gives the high byte of its count to the placement pattern.
/// Zero introduces a basis and finish. A distance repeats earlier rows
/// of this draw with new translations. Spare slots keep just the finish.
pub(super) fn placements(
    mut bytes: &[u8],
    draws: &[Draw],
    count: usize,
) -> Result<(Vec<Instance>, Vec<Surface>), String> {
    let mut poses = allocate::<Instance>(count)?;
    let mut materials = allocate::<Surface>(count)?;
    for draw in draws {
        let mut left = draw.instance_count;
        while left > 0 {
            let run = read::<u32>(bytes.split_off(..4).ok_or("Missing placement")?);
            let n = run & 0xff_ffff;
            let pattern = run >> 24;
            if n == 0 || n > left {
                return Err("Placement outside draw".into());
            }
            if pattern != 0 && pattern != 128 {
                if pattern > 32 || pattern > draw.instance_count - left {
                    return Err("Invalid placement distance".into());
                }
                let positions = bytes
                    .split_off(..12 * n as usize)
                    .ok_or("Missing translations")?;
                for xyz in positions.chunks_exact(12) {
                    let source = poses.len() - pattern as usize;
                    let mut pose = poses[source];
                    pose.model[12..15].copy_from_slice(&read::<[f32; 3]>(xyz));
                    poses.push(pose);
                    materials.push(materials[source]);
                }
                left -= n;
                continue;
            }
            left -= n;
            let end = poses.len() + n as usize;
            materials.resize(end, read(bytes.split_off(..16).ok_or("Missing finish")?));
            if pattern == 128 {
                poses.resize(
                    end,
                    Instance {
                        model: [
                            1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
                        ],
                        color: [0.; 4],
                    },
                );
                continue;
            }
            let common = bytes.split_off(..52).ok_or("Missing placement basis")?;
            let color = read(&common[..16]);
            let [a, b, c, d, e, f, g, h, i] = read::<[f32; 9]>(&common[16..]);
            let positions = bytes
                .split_off(..12 * n as usize)
                .ok_or("Missing translations")?;
            for xyz in positions.chunks_exact(12) {
                let [x, y, z] = read::<[f32; 3]>(xyz);
                poses.push(Instance {
                    model: [a, b, c, 0., d, e, f, 0., g, h, i, 0., x, y, z, 1.],
                    color,
                });
            }
        }
    }
    if !bytes.is_empty() {
        return Err("Trailing placement data".into());
    }
    Ok((poses, materials))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::Upload;
    use bytemuck::Zeroable;

    fn draw(id: u32, capacity: u32) -> Draw {
        Draw {
            first_index: id,
            first_instance: 3,
            index_count: 3,
            instance_count: capacity,
            sphere: [0.; 4],
        }
    }

    fn reference() -> Vec<u8> {
        let mut bytes = crate::tests::packet();
        bytes.truncate(128);
        bytes[4..20].copy_from_slice(bytemuck::cast_slice(&[0u32, 0, 1, 3]));
        bytes[28..32].copy_from_slice(&(LOCAL_MESHES | PLACEMENTS).to_le_bytes());
        bytes.extend_from_slice(bytemuck::bytes_of(&Draw {
            first_instance: 0,
            ..draw(REFERENCE, 3)
        }));
        bytes.extend_from_slice(bytemuck::cast_slice(&[2u32, 0, 0, 8, 0]));
        bytes.extend_from_slice(bytemuck::cast_slice(&[
            0.5f32, 0.25, 1., -1., 0., 3., 0., -2., 0., 0., 0., 0., 1., 1., 2., 3., -4., -5., -6.,
        ]));
        bytes.extend_from_slice(bytemuck::cast_slice(&[REFERENCE | 1, 0, 0, 8, 0, u32::MAX]));
        bytes
    }

    #[test]
    fn resident_placements_expand_exact_affines_and_keep_reserved_slots_hidden() {
        let bytes = reference();
        let mut scene = Upload::parse(&crate::tests::packet()).unwrap().scene;
        let edit = Upload::parse_edit(&bytes, &scene.draws).unwrap();
        assert!(edit.vertices.is_empty() && edit.indices.is_empty());
        assert_eq!(edit.texels, &[255; 4]);
        assert_eq!(edit.scene.draws[0].sphere, scene.draws[0].sphere);
        assert_eq!(
            edit.scene.instances[0].model,
            [
                0., 3., 0., 0., -2., 0., 0., 0., 0., 0., 1., 0., 1., 2., 3., 1.,
            ]
        );
        assert_eq!(&edit.scene.instances[1].model[12..], &[-4., -5., -6., 1.]);
        assert_eq!(edit.scene.instances[1].color, [0.5, 0.25, 1., -1.]);
        assert_eq!(edit.scene.instances[2].color, [0.; 4]);
        assert!(edit.scene.surfaces.iter().all(|s| s.flags == 8));
        scene.append(edit.scene, 3, false);
        assert_eq!(scene.draws[1].first_index, 0);
        assert_eq!(scene.draws[1].first_instance, 1);
    }

    #[test]
    fn repeated_pairs_keep_their_handedness_and_finish_with_new_origins() {
        let mut words = Vec::new();
        for i in [1u32, 2] {
            words.extend([1, i, 0, 8, 0]);
            let x = if i == 1 { 1.0f32 } else { -1. };
            words.extend(
                [1., 1., 1., 1., x, 0., 0., 0., 1., 0., 0., 0., 1., x, 2., 3.].map(f32::to_bits),
            );
        }
        let command = words.len();
        words.push((2 << 24) | 6);
        for i in 2..8 {
            words.extend([i as f32, 4., 5.].map(f32::to_bits));
        }
        let decode = |data: &[u32]| placements(bytemuck::cast_slice(data), &[draw(0, 8)], 8);
        let (poses, materials) = decode(&words).unwrap();
        for i in 2..8 {
            assert_eq!(materials[i].albedo, (1 + i % 2) as u32);
            assert_eq!(poses[i].model[0], poses[i % 2].model[0]);
            assert_eq!(poses[i].model[12..15], [i as f32, 4., 5.]);
        }
        assert!(placements(bytemuck::cast_slice(&words), &[draw(0, 2), draw(1, 6)], 8).is_err());
        assert!(decode(&words[..words.len() - 1]).is_err());
        for pattern in [3, 33, 129] {
            words[command] = (pattern << 24) | 6;
            assert!(decode(&words).is_err());
        }
    }

    #[test]
    fn rejects_missing_mesh_stale_ranges_truncation_and_invalid_placement_runs() {
        let bytes = reference();
        let scene = Upload::parse(&crate::tests::packet()).unwrap().scene;
        assert!(Upload::parse(&bytes).is_err());
        for end in 0..bytes.len() {
            assert!(Upload::parse_edit(&bytes[..end], &scene.draws).is_err());
        }
        for (word, value) in [
            (32, REFERENCE | 1),
            (33, 6),
            (34, 3),
            (40, 0),
            (40, 4),
            (40, u32::MAX),
            (41, 1),
            (45, f32::NAN.to_bits()),
            (58, f32::INFINITY.to_bits()),
        ] {
            let mut corrupt = bytes.clone();
            corrupt[word * 4..word * 4 + 4].copy_from_slice(&value.to_le_bytes());
            assert!(
                Upload::parse_edit(&corrupt, &scene.draws).is_err(),
                "word {word}"
            );
        }
        let mut odd = vec![0u8];
        odd.extend(bytes);
        assert!(Upload::parse_edit(&odd[1..], &scene.draws).is_ok());
        odd.extend([0; 4]);
        assert!(Upload::parse_edit(&odd[1..], &scene.draws).is_err());
    }

    #[test]
    fn shared_passes_use_one_geometry_range_and_separate_instance_rows() {
        let mut vertices = [Vertex::zeroed(); 6];
        vertices[1].position = [2., 0., 0.];
        vertices[2].position = [0., 2., 0.];
        vertices[4].position = [-6., 0., 0.];
        let mut draws = [draw(0, 7), draw(1, 1), draw(0, 9)];
        let mut indices = Cow::Borrowed(&[1, 2, 0, 0, 2, 1][..]);
        batches(&vertices, &mut indices, &mut draws, &[]).unwrap();
        assert_eq!(&*indices, &[1, 2, 0, 3, 5, 4]);
        assert_eq!(draws.map(|d| d.first_instance), [0, 7, 8]);
        assert_eq!(draws.map(|d| d.first_index), [0, 3, 0]);
        assert_eq!(draws[0].sphere, [1., 1., 0., 2_f32.sqrt()]);
        assert_eq!(draws[1].sphere, [-3., 0., 0., 3.]);
        assert_eq!(draws[2].sphere, draws[0].sphere);
    }

    #[test]
    fn reject_cross_mesh_indices_and_inconsistent_descriptors() {
        let vertices = [Vertex::zeroed(); 6];
        let invalid = |indices: &[u32], mut draws: [Draw; 2]| {
            assert!(batches(&vertices, &mut Cow::Borrowed(indices), &mut draws, &[]).is_err());
        };
        let pair = [draw(0, 1), draw(1, 1)];
        invalid(&[3, 0, 1, 2, 0, 1], pair);
        invalid(&[0, 1, 2, 1, 2, 3], pair);
        invalid(&[0; 6], [draw(1, 1), draw(0, 1)]);
        invalid(&[0; 6], [draw(0, 1), draw(0, 1)]);
        invalid(&[0; 6], [draw(0, u32::MAX), draw(1, 1)]);
        invalid(
            &[0; 3],
            [
                draw(0, 1),
                Draw {
                    first_instance: 5,
                    ..draw(0, 2)
                },
            ],
        );
    }
}
