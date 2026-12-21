//! Binary GLB 2.0 packer (`core/glbPack.ts`, `core/urdfGlb.ts`, `core/stepToGlb.ts::writeGlb`).
use crate::json::{JsonVal, to_json_string};
use std::collections::HashMap;

const ARRAY_BUFFER: f64 = 34962.0;
const ELEMENT_ARRAY_BUFFER: f64 = 34963.0;
const FLOAT: f64 = 5126.0;
const UNSIGNED_SHORT: f64 = 5123.0;
const UNSIGNED_INT: f64 = 5125.0;

pub struct GlbBin {
    pub bytes: Vec<u8>,
    pub views: Vec<JsonVal>,
}

impl GlbBin {
    pub fn new() -> Self {
        Self {
            bytes: Vec::new(),
            views: Vec::new(),
        }
    }

    pub fn push(&mut self, data: &[u8], target: Option<f64>) -> usize {
        let pad = (4 - (self.bytes.len() % 4)) % 4;
        if pad > 0 {
            self.bytes.resize(self.bytes.len() + pad, 0);
        }
        let offset = self.bytes.len();
        self.bytes.extend_from_slice(data);
        let mut entries = vec![
            ("buffer", JsonVal::Num(0.0)),
            ("byteOffset", JsonVal::Num(offset as f64)),
            ("byteLength", JsonVal::Num(data.len() as f64)),
        ];
        if let Some(t) = target {
            entries.push(("target", JsonVal::Num(t)));
        }
        self.views.push(JsonVal::obj(entries));
        self.views.len() - 1
    }

    pub fn push_f32(&mut self, data: &[f32], target: f64) -> usize {
        let mut buf = Vec::with_capacity(data.len() * 4);
        for &v in data {
            buf.extend_from_slice(&v.to_le_bytes());
        }
        self.push(&buf, Some(target))
    }

    pub fn push_indices(&mut self, idx: &[u32], small: bool) -> usize {
        if small {
            let mut buf = Vec::with_capacity(idx.len() * 2);
            for &v in idx {
                buf.extend_from_slice(&(v as u16).to_le_bytes());
            }
            self.push(&buf, Some(ELEMENT_ARRAY_BUFFER))
        } else {
            let mut buf = Vec::with_capacity(idx.len() * 4);
            for &v in idx {
                buf.extend_from_slice(&v.to_le_bytes());
            }
            self.push(&buf, Some(ELEMENT_ARRAY_BUFFER))
        }
    }
}

/// Assemble raw glTF JSON bytes and BIN chunk bytes into a GLB 2.0 binary container.
pub fn pack_glb_raw(json: &[u8], bin: &[u8]) -> Vec<u8> {
    let json_len = json.len().div_ceil(4) * 4;
    let bin_len = bin.len().div_ceil(4) * 4;
    let total = 12 + 8 + json_len + 8 + bin_len;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&0x4654_6c67u32.to_le_bytes()); // 'glTF'
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&(total as u32).to_le_bytes());
    out.extend_from_slice(&(json_len as u32).to_le_bytes());
    out.extend_from_slice(&0x4e4f_534au32.to_le_bytes()); // 'JSON'
    out.extend_from_slice(json);
    out.resize(20 + json_len, 0x20);
    out.extend_from_slice(&(bin_len as u32).to_le_bytes());
    out.extend_from_slice(&0x004e_4942u32.to_le_bytes()); // 'BIN\0'
    out.extend_from_slice(bin);
    out.resize(total, 0);
    out
}

pub struct LinkImageInput<'a> {
    pub bytes: &'a [u8],
    pub mime_type: &'a str,
}

pub struct LinkPieceInput<'a> {
    pub color: [f64; 4],
    pub pos: &'a [f32],
    pub nrm: Option<&'a [f32]>,
    pub uv: Option<&'a [f32]>,
    pub idx: &'a [u32],
    pub image: Option<usize>,
}

pub struct LinkMeshesInput<'a> {
    pub name: &'a str,
    pub pieces: Vec<LinkPieceInput<'a>>,
}

/// Merge URDF link pieces by material + image and emit a GLB (`core/urdfGlb.ts::linkMeshesToGlb`).
pub fn link_meshes_to_glb(
    links: &[LinkMeshesInput<'_>],
    images: &[LinkImageInput<'_>],
) -> (Vec<u8>, u32) {
    let mut bin = GlbBin::new();
    let mut accessors: Vec<JsonVal> = Vec::new();
    let mut materials: Vec<JsonVal> = Vec::new();
    let mut material_index: HashMap<String, usize> = HashMap::new();
    let mut meshes: Vec<JsonVal> = Vec::new();
    let mut nodes: Vec<JsonVal> = Vec::new();
    let mut gltf_images: Vec<JsonVal> = Vec::new();
    let mut textures: Vec<JsonVal> = Vec::new();
    let mut texture_index: HashMap<usize, usize> = HashMap::new();
    let mut webp = false;
    let mut triangles: u32 = 0;

    let image_of = |p: &LinkPieceInput<'_>| -> Option<usize> {
        let img = p.image?;
        let uv = p.uv?;
        if img < images.len() && uv.len() == (p.pos.len() / 3) * 2 {
            Some(img)
        } else {
            None
        }
    };

    for link in links {
        let kept: Vec<&LinkPieceInput<'_>> = link
            .pieces
            .iter()
            .filter(|p| p.idx.len() >= 3 && p.pos.len() >= 9)
            .collect();
        if kept.is_empty() {
            continue;
        }
        let mut by_mat_order: Vec<usize> = Vec::new();
        let mut by_mat: HashMap<usize, Vec<&LinkPieceInput<'_>>> = HashMap::new();

        for p in kept {
            let img = image_of(p);
            let key = format!(
                "{:.4},{:.4},{:.4},{:.4}|{}",
                p.color[0],
                p.color[1],
                p.color[2],
                p.color[3],
                img.map(|i| i.to_string()).unwrap_or_default()
            );
            let mat_idx = if let Some(&existing) = material_index.get(&key) {
                existing
            } else {
                let mut pbr = vec![
                    (
                        "baseColorFactor",
                        JsonVal::Arr(p.color.iter().map(|&v| JsonVal::Num(v)).collect()),
                    ),
                    ("metallicFactor", JsonVal::Num(0.0)),
                    ("roughnessFactor", JsonVal::Num(0.6)),
                ];
                if let Some(im) = img {
                    let tex_idx = if let Some(&t) = texture_index.get(&im) {
                        t
                    } else {
                        let image_in = &images[im];
                        let bv = bin.push(image_in.bytes, None);
                        gltf_images.push(JsonVal::obj(vec![
                            ("bufferView", JsonVal::Num(bv as f64)),
                            ("mimeType", JsonVal::Str(image_in.mime_type.to_string())),
                        ]));
                        let source = gltf_images.len() - 1;
                        if image_in.mime_type == "image/webp" {
                            webp = true;
                            textures.push(JsonVal::obj(vec![(
                                "extensions",
                                JsonVal::obj(vec![(
                                    "EXT_texture_webp",
                                    JsonVal::obj(vec![("source", JsonVal::Num(source as f64))]),
                                )]),
                            )]));
                        } else {
                            textures.push(JsonVal::obj(vec![("source", JsonVal::Num(source as f64))]));
                        }
                        let t = textures.len() - 1;
                        texture_index.insert(im, t);
                        t
                    };
                    pbr.push((
                        "baseColorTexture",
                        JsonVal::obj(vec![("index", JsonVal::Num(tex_idx as f64))]),
                    ));
                }
                let mname = format!(
                    "{}_{}",
                    if img.is_some() { "textured" } else { "color" },
                    materials.len() + 1
                );
                let mut m_entries = vec![
                    ("name", JsonVal::Str(mname)),
                    ("pbrMetallicRoughness", JsonVal::obj(pbr)),
                ];
                if p.color[3] < 1.0 {
                    m_entries.push(("alphaMode", JsonVal::Str("BLEND".into())));
                }
                materials.push(JsonVal::obj(m_entries));
                let idx = materials.len() - 1;
                material_index.insert(key, idx);
                idx
            };
            if !by_mat.contains_key(&mat_idx) {
                by_mat_order.push(mat_idx);
            }
            by_mat.entry(mat_idx).or_default().push(p);
        }

        let mut primitives: Vec<JsonVal> = Vec::new();
        for mat_idx in by_mat_order {
            let list = &by_mat[&mat_idx];
            let verts: usize = list.iter().map(|p| p.pos.len() / 3).sum();
            let count: usize = list.iter().map(|p| p.idx.len()).sum();
            let has_nrm = list.iter().all(|p| p.nrm.is_some());
            let has_uv = image_of(list[0]).is_some();
            let mut pos = Vec::with_capacity(verts * 3);
            let mut nrm = if has_nrm { Vec::with_capacity(verts * 3) } else { Vec::new() };
            let mut uv = if has_uv { Vec::with_capacity(verts * 2) } else { Vec::new() };
            let mut idx = Vec::with_capacity(count);
            let mut v_off = 0u32;
            for p in list {
                pos.extend_from_slice(p.pos);
                if has_nrm {
                    nrm.extend_from_slice(p.nrm.unwrap());
                }
                if has_uv {
                    uv.extend_from_slice(p.uv.unwrap());
                }
                for &ii in p.idx {
                    idx.push(ii + v_off);
                }
                v_off += (p.pos.len() / 3) as u32;
            }
            triangles += (count / 3) as u32;
            let mut min = [f32::INFINITY; 3];
            let mut max = [f32::NEG_INFINITY; 3];
            for tri in pos.chunks_exact(3) {
                for k in 0..3 {
                    min[k] = min[k].min(tri[k]);
                    max[k] = max[k].max(tri[k]);
                }
            }
            let mut attrs = vec![("POSITION", JsonVal::Num(accessors.len() as f64))];
            let pos_bv = bin.push_f32(&pos, ARRAY_BUFFER);
            accessors.push(JsonVal::obj(vec![
                ("bufferView", JsonVal::Num(pos_bv as f64)),
                ("componentType", JsonVal::Num(FLOAT)),
                ("count", JsonVal::Num(verts as f64)),
                ("type", JsonVal::Str("VEC3".into())),
                ("min", JsonVal::Arr(min.iter().map(|&x| JsonVal::Num(f64::from(x))).collect())),
                ("max", JsonVal::Arr(max.iter().map(|&x| JsonVal::Num(f64::from(x))).collect())),
            ]));
            if has_nrm {
                attrs.push(("NORMAL", JsonVal::Num(accessors.len() as f64)));
                let nrm_bv = bin.push_f32(&nrm, ARRAY_BUFFER);
                accessors.push(JsonVal::obj(vec![
                    ("bufferView", JsonVal::Num(nrm_bv as f64)),
                    ("componentType", JsonVal::Num(FLOAT)),
                    ("count", JsonVal::Num(verts as f64)),
                    ("type", JsonVal::Str("VEC3".into())),
                ]));
            }
            if has_uv {
                attrs.push(("TEXCOORD_0", JsonVal::Num(accessors.len() as f64)));
                let uv_bv = bin.push_f32(&uv, ARRAY_BUFFER);
                accessors.push(JsonVal::obj(vec![
                    ("bufferView", JsonVal::Num(uv_bv as f64)),
                    ("componentType", JsonVal::Num(FLOAT)),
                    ("count", JsonVal::Num(verts as f64)),
                    ("type", JsonVal::Str("VEC2".into())),
                ]));
            }
            let small = verts <= 0xffff;
            let idx_bv = bin.push_indices(&idx, small);
            let idx_acc = accessors.len();
            accessors.push(JsonVal::obj(vec![
                ("bufferView", JsonVal::Num(idx_bv as f64)),
                ("componentType", JsonVal::Num(if small { UNSIGNED_SHORT } else { UNSIGNED_INT })),
                ("count", JsonVal::Num(idx.len() as f64)),
                ("type", JsonVal::Str("SCALAR".into())),
            ]));
            primitives.push(JsonVal::obj(vec![
                ("attributes", JsonVal::obj(attrs)),
                ("indices", JsonVal::Num(idx_acc as f64)),
                ("material", JsonVal::Num(mat_idx as f64)),
            ]));
        }

        meshes.push(JsonVal::obj(vec![
            ("name", JsonVal::Str(format!("{}_visual", link.name))),
            ("primitives", JsonVal::Arr(primitives)),
        ]));
        nodes.push(JsonVal::obj(vec![
            ("name", JsonVal::Str(link.name.to_string())),
            ("mesh", JsonVal::Num((meshes.len() - 1) as f64)),
        ]));
    }

    let scene_nodes: Vec<JsonVal> = (0..nodes.len()).map(|j| JsonVal::Num(j as f64)).collect();
    let mut gltf = vec![
        (
            "asset",
            JsonVal::obj(vec![
                ("version", JsonVal::Str("2.0".into())),
                ("generator", JsonVal::Str("oip-web URDF import".into())),
            ]),
        ),
        ("scene", JsonVal::Num(0.0)),
        ("scenes", JsonVal::Arr(vec![JsonVal::obj(vec![("nodes", JsonVal::Arr(scene_nodes))])])),
        ("nodes", JsonVal::Arr(nodes)),
        ("meshes", JsonVal::Arr(meshes)),
        ("materials", JsonVal::Arr(materials)),
        ("accessors", JsonVal::Arr(accessors)),
    ];
    if !textures.is_empty() {
        gltf.push(("textures", JsonVal::Arr(textures)));
        gltf.push(("images", JsonVal::Arr(gltf_images)));
    }
    if webp {
        let ext = JsonVal::Arr(vec![JsonVal::Str("EXT_texture_webp".into())]);
        gltf.push(("extensionsUsed", ext.clone()));
        gltf.push(("extensionsRequired", ext));
    }
    gltf.push(("bufferViews", JsonVal::Arr(bin.views)));
    gltf.push((
        "buffers",
        JsonVal::Arr(vec![JsonVal::obj(vec![("byteLength", JsonVal::Num(bin.bytes.len() as f64))])]),
    ));
    let json = to_json_string(&JsonVal::obj(gltf));
    (pack_glb_raw(json.as_bytes(), &bin.bytes), triangles)
}
