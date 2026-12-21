//! Static COLLADA (`.dae`) geometry reader in the robot link frame (`core/geometry/collada.ts`).
use crate::xml::{XmlNode, parse_xml};
use std::collections::{HashMap, HashSet};
use std::f64::consts::{FRAC_1_SQRT_2, PI};

pub struct ColladaGeometry {
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
    pub uv: Vec<f32>,
}

pub struct ColladaInstance {
    pub geom_idx: usize,
    pub matrix: [f64; 16],
    pub color: [f64; 4],
    pub map: Option<String>,
}

pub struct ColladaScene {
    pub geometries: Vec<ColladaGeometry>,
    pub instances: Vec<ColladaInstance>,
}

fn strip_hash(url: Option<&str>) -> &str {
    let s = url.unwrap_or("");
    s.strip_prefix('#').unwrap_or(s)
}

fn srgb_linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

fn srgb_color(r: f64, g: f64, b: f64, a: f64) -> [f64; 4] {
    [srgb_linear(r), srgb_linear(g), srgb_linear(b), a]
}

fn numbers(node: Option<&XmlNode>) -> Result<Vec<f64>, String> {
    let text = node.map(|n| n.text.trim()).unwrap_or("");
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for tok in text.split_whitespace() {
        let v: f64 = tok.parse().map_err(|_| "Invalid COLLADA number".to_string())?;
        if !v.is_finite() {
            return Err("Invalid COLLADA number".into());
        }
        out.push(v);
    }
    Ok(out)
}

fn ident() -> [f64; 16] {
    [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
}

fn mul(a: &[f64; 16], b: &[f64; 16]) -> [f64; 16] {
    let mut out = [0.0; 16];
    for c in 0..4 {
        for r in 0..4 {
            out[c * 4 + r] = a[r] * b[c * 4]
                + a[4 + r] * b[c * 4 + 1]
                + a[8 + r] * b[c * 4 + 2]
                + a[12 + r] * b[c * 4 + 3];
        }
    }
    out
}

fn from_trs(t: Option<&[f64]>, q: Option<[f64; 4]>, s: Option<&[f64]>) -> [f64; 16] {
    let [qx, qy, qz, qw] = q.unwrap_or([0.0, 0.0, 0.0, 1.0]);
    let sx = s.and_then(|v| v.first().copied()).unwrap_or(1.0);
    let sy = s.and_then(|v| v.get(1).copied()).unwrap_or(1.0);
    let sz = s.and_then(|v| v.get(2).copied()).unwrap_or(1.0);
    let tx = t.and_then(|v| v.first().copied()).unwrap_or(0.0);
    let ty = t.and_then(|v| v.get(1).copied()).unwrap_or(0.0);
    let tz = t.and_then(|v| v.get(2).copied()).unwrap_or(0.0);

    let x2 = qx + qx;
    let y2 = qy + qy;
    let z2 = qz + qz;
    let xx = qx * x2;
    let xy = qx * y2;
    let xz = qx * z2;
    let yy = qy * y2;
    let yz = qy * z2;
    let zz = qz * z2;
    let wx = qw * x2;
    let wy = qw * y2;
    let wz = qw * z2;
    [
        (1.0 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0.0,
        (xy - wz) * sy, (1.0 - (xx + zz)) * sy, (yz + wx) * sy, 0.0,
        (xz + wy) * sz, (yz - wx) * sz, (1.0 - (xx + yy)) * sz, 0.0,
        tx, ty, tz, 1.0,
    ]
}

fn matrix_of(n: &XmlNode) -> Result<[f64; 16], String> {
    let a = numbers(Some(n))?;
    if a.len() != 16 {
        return Err("Invalid COLLADA matrix".into());
    }
    let mut out = [0.0; 16];
    for i in 0..16 {
        out[i] = a[(i % 4) * 4 + (i / 4)];
    }
    Ok(out)
}

fn node_matrix(node: &XmlNode, parent: &[f64; 16]) -> Result<[f64; 16], String> {
    let mut world = *parent;
    for child in &node.children {
        match child.name.as_str() {
            "matrix" => world = mul(&world, &matrix_of(child)?),
            "translate" => {
                let v = numbers(Some(child))?;
                world = mul(&world, &from_trs(Some(&v), None, None));
            }
            "scale" => {
                let v = numbers(Some(child))?;
                world = mul(&world, &from_trs(None, None, Some(&v)));
            }
            "rotate" => {
                let v = numbers(Some(child))?;
                let x = v.first().copied().unwrap_or(0.0);
                let y = v.get(1).copied().unwrap_or(0.0);
                let z = v.get(2).copied().unwrap_or(0.0);
                let deg = v.get(3).copied().unwrap_or(0.0);
                let half = deg * PI / 360.0;
                let len = (x * x + y * y + z * z).sqrt();
                let s = half.sin() / if len == 0.0 { 1.0 } else { len };
                world = mul(&world, &from_trs(None, Some([x * s, y * s, z * s, half.cos()]), None));
            }
            _ => {}
        }
    }
    Ok(world)
}

struct Source {
    array: Vec<f32>,
    stride: usize,
    start: usize,
}

#[derive(Clone)]
struct Group {
    symbol: String,
    pos: Vec<f32>,
    nrm: Vec<f32>,
    uv: Vec<f32>,
}

fn parse_nonneg_int(s: Option<&str>, default: usize, err: &str) -> Result<usize, String> {
    match s {
        None => Ok(default),
        Some(raw) => {
            let v: f64 = raw.trim().parse().map_err(|_| err.to_string())?;
            if !v.is_finite() || v < 0.0 || v.fract() != 0.0 {
                return Err(err.into());
            }
            Ok(v as usize)
        }
    }
}

fn groups_of(mesh: &XmlNode) -> Result<Vec<Group>, String> {
    let mut sources: HashMap<&str, Source> = HashMap::new();
    for source in mesh.kids("source") {
        let Some(data) = source.kid("float_array") else { continue };
        let Some(sid) = source.attr("id") else { continue };
        let accessor = source.kid("technique_common").and_then(|t| t.kid("accessor"));
        let stride = parse_nonneg_int(accessor.and_then(|a| a.attr("stride")), 3, "Invalid COLLADA accessor")?;
        if stride < 1 {
            return Err("Invalid COLLADA accessor".into());
        }
        let start = parse_nonneg_int(accessor.and_then(|a| a.attr("offset")), 0, "Invalid COLLADA accessor")?;
        let vals = numbers(Some(data))?;
        sources.insert(
            sid,
            Source {
                array: vals.into_iter().map(|v| v as f32).collect(),
                stride,
                start,
            },
        );
    }

    let mut groups = Vec::new();
    for prim in &mesh.children {
        if !matches!(
            prim.name.as_str(),
            "triangles" | "polylist" | "polygons" | "trifans" | "tristrips"
        ) {
            continue;
        }
        let mut stride = 0usize;
        let mut attributes: HashMap<&str, (&Source, usize)> = HashMap::new();
        for input in prim.kids("input") {
            let offset = parse_nonneg_int(input.attr("offset"), 0, "Invalid COLLADA offset")?;
            stride = stride.max(offset + 1);
            let vertex = if input.attr("semantic") == Some("VERTEX") {
                let target_id = strip_hash(input.attr("source"));
                mesh.kids("vertices").find(|n| n.attr("id") == Some(target_id))
            } else {
                None
            };
            let bindings: Vec<&XmlNode> = match vertex {
                Some(v) => v.kids("input").collect(),
                None => vec![input],
            };
            for binding in bindings {
                let Some(semantic) = binding.attr("semantic") else { continue };
                let Some(src) = sources.get(strip_hash(binding.attr("source"))) else { continue };
                if semantic == "TEXCOORD" && attributes.contains_key("TEXCOORD") {
                    let set_num: f64 = binding.attr("set").and_then(|s| s.parse().ok()).unwrap_or(0.0);
                    if set_num != 0.0 {
                        continue;
                    }
                }
                attributes.insert(semantic, (src, offset));
            }
        }
        let Some(&pos_attr) = attributes.get("POSITION") else {
            return Err("Missing COLLADA vertex positions".into());
        };
        let nrm_attr = attributes.get("NORMAL").copied();
        let uv_attr = attributes.get("TEXCOORD").copied();

        let mut pos = Vec::new();
        let mut nrm = Vec::new();
        let mut uv = Vec::new();

        let emit = |indices: &[f64], at: usize, attr: (&Source, usize), out: &mut Vec<f32>, size: usize| -> Result<(), String> {
            let (src, offset) = attr;
            let raw_idx = *indices.get(at + offset).ok_or_else(|| "Invalid COLLADA vertex index".to_string())?;
            if !raw_idx.is_finite() || raw_idx < 0.0 || raw_idx.fract() != 0.0 {
                return Err("Invalid COLLADA vertex index".into());
            }
            let idx = raw_idx as usize;
            let from = src.start + idx * src.stride;
            if from + size > src.array.len() {
                return Err("Invalid COLLADA vertex index".into());
            }
            out.extend_from_slice(&src.array[from..from + size]);
            Ok(())
        };

        let counts = numbers(prim.kid("vcount"))?;
        let mut polygon = 0usize;
        for p in prim.kids("p") {
            let indices = numbers(Some(p))?;
            let mut start = 0usize;
            while start < indices.len() {
                let count_f = if prim.name == "triangles" {
                    3.0
                } else if polygon < counts.len() {
                    let c = counts[polygon];
                    polygon += 1;
                    c
                } else {
                    polygon += 1;
                    if stride == 0 {
                        return Err("Invalid COLLADA face".into());
                    }
                    indices.len() as f64 / stride as f64
                };
                if !count_f.is_finite() || count_f <= 0.0 || count_f.fract() != 0.0 {
                    return Err("Invalid COLLADA face".into());
                }
                let count = count_f as usize;
                if start + count * stride > indices.len() {
                    return Err("Invalid COLLADA face".into());
                }
                for j in 2..count {
                    let last = start + j * stride;
                    let corners = if prim.name == "tristrips" {
                        let a = last - if j % 2 == 0 { 2 } else { 1 } * stride;
                        let b = last - if j % 2 == 0 { 1 } else { 2 } * stride;
                        [a, b, last]
                    } else {
                        [start, last - stride, last]
                    };
                    for at in corners {
                        emit(&indices, at, pos_attr, &mut pos, 3)?;
                        if let Some(a) = nrm_attr {
                            emit(&indices, at, a, &mut nrm, 3)?;
                        }
                        if let Some(a) = uv_attr {
                            emit(&indices, at, a, &mut uv, 2)?;
                        }
                    }
                }
                start += count * stride;
            }
        }
        if !pos.is_empty() {
            groups.push(Group {
                symbol: prim.attr("material").unwrap_or("").to_string(),
                pos,
                nrm,
                uv,
            });
        }
    }
    Ok(groups)
}

#[derive(Clone)]
struct Surface {
    color: [f64; 4],
    map: Option<String>,
}

fn surface_of(material: Option<&XmlNode>, nodes: &HashMap<&str, &XmlNode>) -> Result<Surface, String> {
    let effect = material
        .and_then(|m| m.kid("instance_effect"))
        .and_then(|e| nodes.get(strip_hash(e.attr("url"))).copied());
    let profile = effect.and_then(|e| e.kid("profile_COMMON"));
    let shader = profile
        .and_then(|p| p.kid("technique"))
        .and_then(|t| {
            t.children
                .iter()
                .find(|n| matches!(n.name.as_str(), "phong" | "blinn" | "lambert" | "constant"))
        });
    let diffuse = shader
        .and_then(|s| s.kid("diffuse"))
        .or_else(|| shader.and_then(|s| s.kid("emission")));
    let diff_vals = numbers(diffuse.and_then(|d| d.kid("color")))?;
    let r = diff_vals.first().copied().unwrap_or(1.0);
    let g = diff_vals.get(1).copied().unwrap_or(1.0);
    let b = diff_vals.get(2).copied().unwrap_or(1.0);
    let a = diff_vals.get(3).copied().unwrap_or(1.0);

    let alpha = shader.and_then(|s| s.kid("transparent"));
    let factor_vals = numbers(shader.and_then(|s| s.kid("transparency")).and_then(|t| t.kid("float")))?;
    let factor = factor_vals.first().copied().unwrap_or(1.0);
    let mode = alpha.and_then(|n| n.attr("opaque")).unwrap_or("A_ONE");
    let tint = numbers(alpha.and_then(|n| n.kid("color")))?;
    let tint_idx = if mode.starts_with("RGB") { 0 } else { 3 };
    let transparency = tint.get(tint_idx).copied().unwrap_or(1.0) * factor;
    let opacity = if mode.ends_with("ZERO") {
        1.0 - transparency
    } else {
        transparency
    };
    let color = srgb_color(r, g, b, a * opacity);
    let Some(sampler) = diffuse
        .and_then(|d| d.kid("texture"))
        .and_then(|t| t.attr("texture"))
    else {
        return Ok(Surface { color, map: None });
    };
    let param = |sid: &str| {
        profile.and_then(|p| p.kids("newparam").find(|np| np.attr("sid") == Some(sid)))
    };
    let source = param(sampler).and_then(|p| p.kid("sampler2D"));
    let source_sid = source
        .and_then(|s| s.kid("source"))
        .map(|n| n.text.trim())
        .unwrap_or("");
    let surface_node = param(source_sid).and_then(|p| p.kid("surface"));
    let init_from_text = surface_node
        .and_then(|s| s.kid("init_from"))
        .map(|n| n.text.trim())
        .unwrap_or("");
    let inst_img = source
        .and_then(|s| s.kid("instance_image"))
        .map(|n| strip_hash(n.attr("url")))
        .unwrap_or("");
    let key = if !init_from_text.is_empty() {
        init_from_text
    } else if !inst_img.is_empty() {
        inst_img
    } else {
        sampler
    };
    let image = nodes.get(strip_hash(Some(key))).copied();
    let url = image.and_then(|i| i.kid("init_from"));
    let ref_text = url.and_then(|u| u.kid("ref")).map(|r| r.text.trim()).unwrap_or("");
    let url_text = url.map(|u| u.text.trim()).unwrap_or("");
    let map = if !ref_text.is_empty() {
        ref_text
    } else if !url_text.is_empty() {
        url_text
    } else {
        key
    };
    Ok(Surface {
        color,
        map: Some(map.to_string()),
    })
}

pub fn read_collada(text: &str) -> Result<ColladaScene, String> {
    let document = parse_xml(text, "COLLADA")?;
    if document.name != "COLLADA" {
        return Err("Missing COLLADA root".into());
    }
    let asset = document.kid("asset");
    let scale: f64 = asset
        .and_then(|a| a.kid("unit"))
        .and_then(|u| u.attr("meter"))
        .map(|s| s.trim().parse().unwrap_or(f64::NAN))
        .unwrap_or(1.0);
    if !scale.is_finite() || scale <= 0.0 {
        return Err("Invalid COLLADA scale".into());
    }
    let up = asset
        .and_then(|a| a.kid("up_axis"))
        .map(|n| n.text.trim())
        .unwrap_or("");
    let h = FRAC_1_SQRT_2;
    let rotation = if up == "Z_UP" {
        None
    } else if up == "X_UP" {
        Some([0.0, -h, 0.0, h])
    } else {
        Some([h, 0.0, 0.0, h])
    };
    let base = from_trs(None, rotation, Some(&[scale, scale, scale]));

    let mut nodes: HashMap<&str, &XmlNode> = HashMap::new();
    let mut pending = vec![&document];
    while let Some(node) = pending.pop() {
        if let Some(id_attr) = node.attr("id") {
            nodes.insert(id_attr, node);
        }
        for child in &node.children {
            pending.push(child);
        }
    }

    let mut meshes: HashMap<*const XmlNode, Vec<(String, usize)>> = HashMap::new();
    let mut geometries: Vec<ColladaGeometry> = Vec::new();
    let mut materials: HashMap<String, Surface> = HashMap::new();
    let mut instances: Vec<ColladaInstance> = Vec::new();
    let mut active: HashSet<*const XmlNode> = HashSet::new();
    let mut visits = 0usize;

    #[allow(clippy::too_many_arguments)]
    fn visit<'a>(
        node: &'a XmlNode,
        parent: &[f64; 16],
        nodes: &HashMap<&'a str, &'a XmlNode>,
        meshes: &mut HashMap<*const XmlNode, Vec<(String, usize)>>,
        geometries: &mut Vec<ColladaGeometry>,
        materials: &mut HashMap<String, Surface>,
        instances: &mut Vec<ColladaInstance>,
        active: &mut HashSet<*const XmlNode>,
        visits: &mut usize,
    ) -> Result<(), String> {
        let ptr = node as *const XmlNode;
        *visits += 1;
        if active.contains(&ptr) || active.len() > 512 || *visits > 100_000 {
            return Err("Invalid or excessively nested COLLADA scene".into());
        }
        active.insert(ptr);
        let world = node_matrix(node, parent)?;
        for part in &node.children {
            match part.name.as_str() {
                "node" => visit(part, &world, nodes, meshes, geometries, materials, instances, active, visits)?,
                "instance_node" => {
                    if let Some(&other) = nodes.get(strip_hash(part.attr("url"))) {
                        visit(other, &world, nodes, meshes, geometries, materials, instances, active, visits)?;
                    }
                }
                "instance_geometry" | "instance_controller" => {
                    let target = nodes.get(strip_hash(part.attr("url"))).copied();
                    let skin = target.and_then(|t| t.kid("skin").or_else(|| t.kid("morph")));
                    let bind = skin.and_then(|s| s.kid("bind_shape_matrix"));
                    let local = match bind {
                        Some(b) => mul(&world, &matrix_of(b)?),
                        None => world,
                    };
                    let mesh_holder = match skin {
                        Some(s) => nodes.get(strip_hash(s.attr("source"))).copied(),
                        None => target,
                    };
                    let Some(mesh) = mesh_holder.and_then(|h| h.kid("mesh")) else {
                        continue;
                    };
                    let mesh_ptr = mesh as *const XmlNode;
                    if !meshes.contains_key(&mesh_ptr) {
                        let parsed = groups_of(mesh)?;
                        let mut refs = Vec::with_capacity(parsed.len());
                        for g in parsed {
                            let idx = geometries.len();
                            geometries.push(ColladaGeometry {
                                pos: g.pos,
                                nrm: g.nrm,
                                uv: g.uv,
                            });
                            refs.push((g.symbol, idx));
                        }
                        meshes.insert(mesh_ptr, refs);
                    }
                    let groups = meshes.get(&mesh_ptr).unwrap().clone();
                    let bindings: Vec<&XmlNode> = part
                        .kid("bind_material")
                        .and_then(|b| b.kid("technique_common"))
                        .map(|t| t.kids("instance_material").collect())
                        .unwrap_or_default();
                    for (symbol, geom_idx) in groups {
                        let target_name = bindings
                            .iter()
                            .find(|n| n.attr("symbol") == Some(symbol.as_str()))
                            .and_then(|n| n.attr("target"))
                            .unwrap_or(symbol.as_str());
                        let name = strip_hash(Some(target_name)).to_string();
                        if !materials.contains_key(&name) {
                            let s = surface_of(nodes.get(name.as_str()).copied(), nodes)?;
                            materials.insert(name.clone(), s);
                        }
                        let surface = materials.get(&name).unwrap();
                        instances.push(ColladaInstance {
                            geom_idx,
                            matrix: local,
                            color: surface.color,
                            map: surface.map.clone(),
                        });
                    }
                }
                _ => {}
            }
        }
        active.remove(&ptr);
        Ok(())
    }

    let scene = document
        .kid("scene")
        .and_then(|s| s.kid("instance_visual_scene"))
        .and_then(|iv| nodes.get(strip_hash(iv.attr("url"))).copied())
        .or_else(|| document.kid("library_visual_scenes").and_then(|l| l.kid("visual_scene")));

    if let Some(sc) = scene {
        visit(sc, &base, &nodes, &mut meshes, &mut geometries, &mut materials, &mut instances, &mut active, &mut visits)?;
    } else if let Some(lib) = document.kid("library_geometries") {
        for geom in lib.kids("geometry") {
            if let Some(mesh) = geom.kid("mesh") {
                for g in groups_of(mesh)? {
                    let surface = surface_of(nodes.get(g.symbol.as_str()).copied(), &nodes)?;
                    let geom_idx = geometries.len();
                    geometries.push(ColladaGeometry {
                        pos: g.pos,
                        nrm: g.nrm,
                        uv: g.uv,
                    });
                    instances.push(ColladaInstance {
                        geom_idx,
                        matrix: base,
                        color: surface.color,
                        map: surface.map,
                    });
                }
            }
        }
    }
    let _ = ident();
    Ok(ColladaScene { geometries, instances })
}
