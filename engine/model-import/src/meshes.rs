//! URDF primitives, binary/ASCII STL parser, and Wavefront OBJ parser (`robotMeshes.ts`).
use std::f64::consts::PI;

pub struct RawTriangles {
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
    pub idx: Vec<u32>,
}

/// `kind`: 0 = box (a,b,c), 1 = cylinder (radius=a, length=b), 2 = sphere (radius=a).
pub fn primitive_geometry(kind: u32, a: f64, b: f64, c: f64) -> Option<RawTriangles> {
    let mut pos = Vec::new();
    let mut nrm = Vec::new();
    let mut idx = Vec::new();
    let push_v = |pos: &mut Vec<f32>, nrm: &mut Vec<f32>, p: [f64; 3], n: [f64; 3]| {
        pos.extend_from_slice(&[p[0] as f32, p[1] as f32, p[2] as f32]);
        nrm.extend_from_slice(&[n[0] as f32, n[1] as f32, n[2] as f32]);
    };
    match kind {
        0 => {
            if !(a > 0.0 && b > 0.0 && c > 0.0) {
                return None;
            }
            let size = [a, b, c];
            for axis in 0..3 {
                for sign in [1.0f64, -1.0] {
                    let u = (axis + 1) % 3;
                    let v = (axis + 2) % 3;
                    let first = (pos.len() / 3) as u32;
                    let mut n = [0.0; 3];
                    n[axis] = sign;
                    for y in [-1.0f64, 1.0] {
                        for x in [-1.0f64, 1.0] {
                            let mut p = [0.0; 3];
                            p[axis] = sign * size[axis] * 0.5;
                            p[u] = sign * x * size[u] * 0.5;
                            p[v] = y * size[v] * 0.5;
                            push_v(&mut pos, &mut nrm, p, n);
                        }
                    }
                    idx.extend_from_slice(&[first, first + 1, first + 2, first + 2, first + 1, first + 3]);
                }
            }
        }
        1 => {
            let (radius, length) = (a, b);
            if !(radius > 0.0 && length > 0.0) {
                return None;
            }
            let sides = 32usize;
            push_v(&mut pos, &mut nrm, [0.0, 0.0, -length * 0.5], [0.0, 0.0, -1.0]);
            push_v(&mut pos, &mut nrm, [0.0, 0.0, length * 0.5], [0.0, 0.0, 1.0]);
            for i in 0..sides {
                let ang = 2.0 * PI * i as f64 / sides as f64;
                let (y, x) = ang.sin_cos();
                for d in [-1.0f64, 1.0] {
                    let p = [radius * x, radius * y, d * length * 0.5];
                    push_v(&mut pos, &mut nrm, p, [x, y, 0.0]);
                    push_v(&mut pos, &mut nrm, p, [0.0, 0.0, d]);
                }
                let j = (2 + 4 * i) as u32;
                let k = (2 + 4 * ((i + 1) % sides)) as u32;
                idx.extend_from_slice(&[j, k, j + 2, j + 2, k, k + 2, 0, k + 1, j + 1, 1, j + 3, k + 3]);
            }
        }
        2 => {
            let radius = a;
            if !(radius > 0.0) {
                return None;
            }
            let slices = 24usize;
            let rings = 16usize;
            for i in 0..=rings {
                let ang = PI * i as f64 / rings as f64;
                let (r, y) = ang.sin_cos();
                for j in 0..slices {
                    let b_ang = 2.0 * PI * j as f64 / slices as f64;
                    let (sb, cb) = b_ang.sin_cos();
                    let x = -r * cb;
                    let z = r * sb;
                    push_v(&mut pos, &mut nrm, [radius * x, radius * y, radius * z], [x, y, z]);
                    if i == rings {
                        continue;
                    }
                    let p = (i * slices + j) as u32;
                    let q = (i * slices + ((j + 1) % slices)) as u32;
                    let s = slices as u32;
                    if i > 0 {
                        idx.extend_from_slice(&[q, p, q + s]);
                    }
                    if i < rings - 1 {
                        idx.extend_from_slice(&[p, p + s, q + s]);
                    }
                }
            }
        }
        _ => return None,
    }
    Some(RawTriangles { pos, nrm, idx })
}

pub struct StlMesh {
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
}

/// Binary or ASCII STL parser. Returns `Err(1)` for invalid binary position, `Err(2)` for invalid ASCII triangles.
pub fn read_stl(data: &[u8]) -> Result<StlMesh, u32> {
    let faces = if data.len() >= 84 {
        u32::from_le_bytes([data[80], data[81], data[82], data[83]]) as u64
    } else {
        0
    };
    if faces > 0 && 84u64.saturating_add(faces.saturating_mul(50)) <= data.len() as u64 {
        let f_count = faces as usize;
        let mut pos = vec![0.0f32; 9 * f_count];
        let mut nrm = vec![0.0f32; 9 * f_count];
        let mut valid_normals = true;
        let mut all_nrm_finite = true;
        for f in 0..f_count {
            let offset = 84 + f * 50;
            let nx = f32::from_le_bytes(data[offset..offset + 4].try_into().unwrap());
            let ny = f32::from_le_bytes(data[offset + 4..offset + 8].try_into().unwrap());
            let nz = f32::from_le_bytes(data[offset + 8..offset + 12].try_into().unwrap());
            if !(nx != 0.0 || ny != 0.0 || nz != 0.0) {
                valid_normals = false;
            }
            if !nx.is_finite() || !ny.is_finite() || !nz.is_finite() {
                all_nrm_finite = false;
            }
            for i in 0..9 {
                let p = f32::from_le_bytes(
                    data[offset + 12 + i * 4..offset + 16 + i * 4]
                        .try_into()
                        .unwrap(),
                );
                if !p.is_finite() {
                    return Err(1);
                }
                pos[9 * f + i] = p;
                nrm[9 * f + i] = [nx, ny, nz][i % 3];
            }
        }
        if !(valid_normals && all_nrm_finite) {
            nrm.clear();
        }
        return Ok(StlMesh { pos, nrm });
    }

    let text = String::from_utf8_lossy(data);
    let mut pos: Vec<f32> = Vec::new();
    let mut nrm: Vec<f32> = Vec::new();
    let mut current_nrm: Option<[f32; 3]> = None;
    let mut all_nrm_valid = true;
    let mut tokens = text.split_whitespace();
    while let Some(tok) = tokens.next() {
        let is_normal = tok.eq_ignore_ascii_case("normal");
        let is_vertex = !is_normal && tok.eq_ignore_ascii_case("vertex");
        if !is_normal && !is_vertex {
            continue;
        }
        let (Some(a), Some(b), Some(c)) = (tokens.next(), tokens.next(), tokens.next()) else {
            break;
        };
        let (Ok(x), Ok(y), Ok(z)) = (a.parse::<f64>(), b.parse::<f64>(), c.parse::<f64>()) else {
            return Err(2);
        };
        if !x.is_finite() || !y.is_finite() || !z.is_finite() {
            if is_vertex {
                return Err(2);
            }
            all_nrm_valid = false;
            current_nrm = None;
            continue;
        }
        if is_normal {
            current_nrm = if x != 0.0 || y != 0.0 || z != 0.0 {
                Some([x as f32, y as f32, z as f32])
            } else {
                None
            };
        } else {
            pos.extend_from_slice(&[x as f32, y as f32, z as f32]);
            if let Some(n) = current_nrm {
                nrm.extend_from_slice(&n);
            }
        }
    }
    if pos.is_empty() || !pos.len().is_multiple_of(9) {
        return Err(2);
    }
    if !all_nrm_valid || nrm.len() != pos.len() {
        nrm.clear();
    }
    Ok(StlMesh { pos, nrm })
}

pub struct ObjGroup {
    pub material: String,
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
    pub uv: Vec<f32>,
}

/// Wavefront OBJ parser matching `robotMeshes.ts::readObj`.
/// Returns `Err(1)` for invalid coordinate, `Err(2)` for invalid vertex index.
pub fn read_obj(text: &str) -> Result<Vec<ObjGroup>, u32> {
    // Handle line continuations (`\` + newline)
    let mut joined = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                joined.push(' ');
                i += 2;
                continue;
            }
            if i + 2 < bytes.len() && bytes[i + 1] == b'\r' && bytes[i + 2] == b'\n' {
                joined.push(' ');
                i += 3;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        joined.push(ch);
        i += ch.len_utf8();
    }

    let mut positions: Vec<f32> = Vec::new();
    let mut normals: Vec<f32> = Vec::new();
    let mut uvs: Vec<f32> = Vec::new();
    let mut pos: Vec<f32> = Vec::new();
    let mut nrm: Vec<f32> = Vec::new();
    let mut uv: Vec<f32> = Vec::new();
    let mut groups: Vec<ObjGroup> = Vec::new();
    let mut material = String::new();

    let flush = |groups: &mut Vec<ObjGroup>,
                 material: &str,
                 pos: &mut Vec<f32>,
                 nrm: &mut Vec<f32>,
                 uv: &mut Vec<f32>| {
        if pos.is_empty() {
            return;
        }
        let keep_nrm = if nrm.len() == pos.len() {
            std::mem::take(nrm)
        } else {
            nrm.clear();
            Vec::new()
        };
        let keep_uv = if uv.len() * 3 == pos.len() * 2 {
            std::mem::take(uv)
        } else {
            uv.clear();
            Vec::new()
        };
        groups.push(ObjGroup {
            material: material.to_owned(),
            pos: std::mem::take(pos),
            nrm: keep_nrm,
            uv: keep_uv,
        });
    };

    let copy = |field: &str, src: &[f32], count: usize, dst: &mut Vec<f32>| -> Result<(), u32> {
        let index: i64 = field.parse().map_err(|_| 2u32)?;
        if index == 0 {
            return Err(2);
        }
        let at = if index < 0 {
            (src.len() as i64) + (count as i64) * index
        } else {
            (count as i64) * (index - 1)
        };
        if at < 0 || (at as usize) + count > src.len() {
            return Err(2);
        }
        let start = at as usize;
        dst.extend_from_slice(&src[start..start + count]);
        Ok(())
    };

    for raw_line in joined.split(['\r', '\n']) {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let Some((head, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let value = rest.trim();
        if value.is_empty() {
            continue;
        }
        if head.eq_ignore_ascii_case("usemtl") {
            flush(&mut groups, &material, &mut pos, &mut nrm, &mut uv);
            material = value.to_owned();
        } else if head.eq_ignore_ascii_case("g") || head.eq_ignore_ascii_case("o") {
            flush(&mut groups, &material, &mut pos, &mut nrm, &mut uv);
        } else if head.eq_ignore_ascii_case("v")
            || head.eq_ignore_ascii_case("vt")
            || head.eq_ignore_ascii_case("vn")
        {
            let is_vt = head.eq_ignore_ascii_case("vt");
            let count = if is_vt { 2 } else { 3 };
            let mut vals = [0.0f32; 3];
            let mut n = 0;
            for part in value.split_whitespace().take(count) {
                let v: f64 = part.parse().map_err(|_| 1u32)?;
                if !v.is_finite() {
                    return Err(1);
                }
                vals[n] = v as f32;
                n += 1;
            }
            if n != count {
                return Err(1);
            }
            let dst = if head.eq_ignore_ascii_case("v") {
                &mut positions
            } else if head.eq_ignore_ascii_case("vn") {
                &mut normals
            } else {
                &mut uvs
            };
            dst.extend_from_slice(&vals[..count]);
        } else if head.eq_ignore_ascii_case("f") {
            let fields: Vec<&str> = value.split_whitespace().collect();
            for k in 2..fields.len() {
                for &f_tok in &[fields[0], fields[k - 1], fields[k]] {
                    let mut parts = f_tok.split('/');
                    let v_s = parts.next().unwrap_or("");
                    let t_s = parts.next().unwrap_or("");
                    let n_s = parts.next().unwrap_or("");
                    copy(v_s, &positions, 3, &mut pos)?;
                    if !t_s.is_empty() {
                        copy(t_s, &uvs, 2, &mut uv)?;
                    }
                    if !n_s.is_empty() {
                        copy(n_s, &normals, 3, &mut nrm)?;
                    }
                }
            }
        }
    }
    flush(&mut groups, &material, &mut pos, &mut nrm, &mut uv);
    Ok(groups)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ascii_and_binary_stl_and_obj() {
        let ascii = "solid s\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid\n";
        let m = read_stl(ascii.as_bytes()).unwrap();
        assert_eq!(m.pos.len(), 9);
        assert_eq!(m.nrm.len(), 9);

        let obj = "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nusemtl Steel\nf 1 2 3 4\n";
        let g = read_obj(obj).unwrap();
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].material, "Steel");
        assert_eq!(g[0].pos.len(), 18); // 2 triangles = 6 vertices = 18 floats
    }
}
