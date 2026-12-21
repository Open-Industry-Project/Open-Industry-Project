//! Vertex welding and 30-degree crease-angle normal recomputation (`weld.ts`).
use std::collections::HashMap;

const SHARED_VERTS_PER_TRIANGLE: f64 = 1.5;
// cos(30 deg)
const CREASE_COS: f64 = 0.866_025_403_784_438_7;

#[derive(Debug, Default)]
pub struct WeldedMesh {
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
    pub uv: Vec<f32>,
    pub idx: Vec<u32>,
}

fn quant(v: f32, scale: f64) -> i64 {
    let s = f64::from(v) * scale;
    if s >= 0.0 {
        (s + 0.5).floor() as i64
    } else {
        -(((-s) + 0.5).floor() as i64)
    }
}

/// Weld distinct (position, normal, uv) corners. If normals are missing or the welded
/// mesh still has more than 1.5 vertices per triangle corner average, recompute smooth
/// area-weighted normals split at 30-degree creases.
pub fn weld(
    positions: &[f32],
    normals: &[f32],
    uvs: &[f32],
    indices: &[u32],
) -> WeldedMesh {
    let has_nrm = !normals.is_empty() && normals.len() == positions.len();
    let has_uv = !uvs.is_empty() && uvs.len() * 3 == positions.len() * 2;
    let corners = if indices.is_empty() {
        positions.len() / 3
    } else {
        indices.len()
    };

    let mut seen: HashMap<[i64; 8], u32> = HashMap::with_capacity(corners);
    let mut pos: Vec<f32> = Vec::with_capacity(positions.len());
    let mut nrm: Vec<f32> = if has_nrm {
        Vec::with_capacity(positions.len())
    } else {
        Vec::new()
    };
    let mut uv: Vec<f32> = if has_uv {
        Vec::with_capacity(uvs.len())
    } else {
        Vec::new()
    };
    let mut idx: Vec<u32> = Vec::with_capacity(corners);

    for c in 0..corners {
        let i = if indices.is_empty() {
            c
        } else {
            indices[c] as usize
        };
        let p0 = positions[i * 3];
        let p1 = positions[i * 3 + 1];
        let p2 = positions[i * 3 + 2];
        let (n0, n1, n2) = if has_nrm {
            (normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2])
        } else {
            (0.0, 0.0, 0.0)
        };
        let (u0, u1) = if has_uv {
            (uvs[i * 2], uvs[i * 2 + 1])
        } else {
            (0.0, 0.0)
        };
        let key = [
            quant(p0, 1e6),
            quant(p1, 1e6),
            quant(p2, 1e6),
            if has_nrm { quant(n0, 1e3) } else { 0 },
            if has_nrm { quant(n1, 1e3) } else { 0 },
            if has_nrm { quant(n2, 1e3) } else { 0 },
            if has_uv { quant(u0, 1e5) } else { 0 },
            if has_uv { quant(u1, 1e5) } else { 0 },
        ];
        let j = match seen.get(&key) {
            Some(&existing) => existing,
            None => {
                let next = (pos.len() / 3) as u32;
                seen.insert(key, next);
                pos.extend_from_slice(&[p0, p1, p2]);
                if has_nrm {
                    nrm.extend_from_slice(&[n0, n1, n2]);
                }
                if has_uv {
                    uv.extend_from_slice(&[u0, u1]);
                }
                next
            }
        };
        idx.push(j);
    }

    if !has_nrm || (pos.len() as f64) > (idx.len() as f64) * SHARED_VERTS_PER_TRIANGLE {
        creased(&pos, &uv, has_uv, &idx)
    } else {
        WeldedMesh { pos, nrm, uv, idx }
    }
}

fn creased(position: &[f32], uv_attr: &[f32], has_uv: bool, index: &[u32]) -> WeldedMesh {
    let corners = index.len() - (index.len() % 3);
    let mut pid: Vec<u32> = Vec::with_capacity(corners);
    let mut ids: HashMap<[i64; 3], u32> = HashMap::with_capacity(corners / 2);
    let mut pts: Vec<f32> = Vec::new();
    for &i_u32 in &index[..corners] {
        let i = i_u32 as usize;
        let x = position[i * 3];
        let y = position[i * 3 + 1];
        let z = position[i * 3 + 2];
        let key = [quant(x, 1e6), quant(y, 1e6), quant(z, 1e6)];
        let p = match ids.get(&key) {
            Some(&existing) => existing,
            None => {
                let next = (pts.len() / 3) as u32;
                ids.insert(key, next);
                pts.extend_from_slice(&[x, y, z]);
                next
            }
        };
        pid.push(p);
    }

    let num_pts = pts.len() / 3;
    let faces = corners / 3;
    let mut fn_raw: Vec<[f64; 3]> = Vec::with_capacity(faces);
    let mut fn_unit: Vec<[f64; 3]> = Vec::with_capacity(faces);
    let mut around: Vec<Vec<usize>> = vec![Vec::new(); num_pts];

    for f in 0..faces {
        let a = pid[f * 3] as usize * 3;
        let b = pid[f * 3 + 1] as usize * 3;
        let c = pid[f * 3 + 2] as usize * 3;
        let ux = f64::from(pts[b]) - f64::from(pts[a]);
        let uy = f64::from(pts[b + 1]) - f64::from(pts[a + 1]);
        let uz = f64::from(pts[b + 2]) - f64::from(pts[a + 2]);
        let vx = f64::from(pts[c]) - f64::from(pts[a]);
        let vy = f64::from(pts[c + 1]) - f64::from(pts[a + 1]);
        let vz = f64::from(pts[c + 2]) - f64::from(pts[a + 2]);
        let fx = uy * vz - uz * vy;
        let fy = uz * vx - ux * vz;
        let fz = ux * vy - uy * vx;
        fn_raw.push([fx, fy, fz]);
        let len = (fx * fx + fy * fy + fz * fz).sqrt();
        let inv = if len > 0.0 { len.recip() } else { 1.0 };
        fn_unit.push([fx * inv, fy * inv, fz * inv]);
        for k in 0..3 {
            around[pid[f * 3 + k] as usize].push(f);
        }
    }

    let mut pos: Vec<f32> = Vec::with_capacity(pts.len());
    let mut nrm: Vec<f32> = Vec::with_capacity(pts.len());
    let mut uv: Vec<f32> = if has_uv {
        Vec::with_capacity(uv_attr.len())
    } else {
        Vec::new()
    };
    let mut idx: Vec<u32> = Vec::with_capacity(corners);
    let mut seen: HashMap<[i64; 6], u32> = HashMap::with_capacity(corners);

    for c in 0..corners {
        let own = fn_unit[c / 3];
        let mut nx = 0.0f64;
        let mut ny = 0.0f64;
        let mut nz = 0.0f64;
        let p_id = pid[c];
        for &g2 in &around[p_id as usize] {
            let o = fn_unit[g2];
            if own[0] * o[0] + own[1] * o[1] + own[2] * o[2] < CREASE_COS {
                continue;
            }
            let r = fn_raw[g2];
            nx += r[0];
            ny += r[1];
            nz += r[2];
        }
        let len = (nx * nx + ny * ny + nz * nz).sqrt();
        let inv = if len > 0.0 { len.recip() } else { 1.0 };
        let nx = (nx * inv) as f32;
        let ny = (ny * inv) as f32;
        let nz = (nz * inv) as f32;
        let (u, w) = if has_uv {
            let vi = index[c] as usize;
            (uv_attr[vi * 2], uv_attr[vi * 2 + 1])
        } else {
            (0.0, 0.0)
        };
        let key = [
            i64::from(p_id),
            quant(nx, 1e3),
            quant(ny, 1e3),
            quant(nz, 1e3),
            if has_uv { quant(u, 1e5) } else { 0 },
            if has_uv { quant(w, 1e5) } else { 0 },
        ];
        let j = match seen.get(&key) {
            Some(&existing) => existing,
            None => {
                let next = (pos.len() / 3) as u32;
                seen.insert(key, next);
                let p = p_id as usize * 3;
                pos.extend_from_slice(&pts[p..p + 3]);
                nrm.extend_from_slice(&[nx, ny, nz]);
                if has_uv {
                    uv.extend_from_slice(&[u, w]);
                }
                next
            }
        };
        idx.push(j);
    }

    WeldedMesh { pos, nrm, uv, idx }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn welds_flat_quad_and_keeps_sharp_box_creases() {
        // Two triangles sharing an edge on Z=0 plane with no normals
        let pos = [
            0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0,
        ];
        let out = weld(&pos, &[], &[], &[]);
        assert_eq!(out.pos.len() / 3, 4);
        assert_eq!(out.idx.len(), 6);
        assert!((out.nrm[2] - 1.0).abs() < 1e-5);
    }
}
