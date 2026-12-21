//! Indexed material-group baking with world transform, inverse-transpose normals,
//! mirrored-winding flip and optional UV V-flip (`importMesh.ts::bakeMesh`).

#[derive(Debug, Default)]
pub struct BakedMesh {
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
    pub uv: Vec<f32>,
    pub idx: Vec<u32>,
}

fn mat4_inverse(m: &[f64; 16]) -> Option<[f64; 16]> {
    let a00 = m[0]; let a01 = m[1]; let a02 = m[2]; let a03 = m[3];
    let a10 = m[4]; let a11 = m[5]; let a12 = m[6]; let a13 = m[7];
    let a20 = m[8]; let a21 = m[9]; let a22 = m[10]; let a23 = m[11];
    let a30 = m[12]; let a31 = m[13]; let a32 = m[14]; let a33 = m[15];

    let b00 = a00 * a11 - a01 * a10;
    let b01 = a00 * a12 - a02 * a10;
    let b02 = a00 * a13 - a03 * a10;
    let b03 = a01 * a12 - a02 * a11;
    let b04 = a01 * a13 - a03 * a11;
    let b05 = a02 * a13 - a03 * a12;
    let b06 = a20 * a31 - a21 * a30;
    let b07 = a20 * a32 - a22 * a30;
    let b08 = a20 * a33 - a23 * a30;
    let b09 = a21 * a32 - a22 * a31;
    let b10 = a21 * a33 - a23 * a31;
    let b11 = a22 * a33 - a23 * a32;

    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if det.abs() <= 1e-18 || !det.is_finite() {
        return None;
    }
    let inv = det.recip();
    Some([
        (a11 * b11 - a12 * b10 + a13 * b09) * inv,
        (a02 * b10 - a01 * b11 - a03 * b09) * inv,
        (a31 * b05 - a32 * b04 + a33 * b03) * inv,
        (a22 * b04 - a21 * b05 - a23 * b03) * inv,
        (a12 * b08 - a10 * b11 - a13 * b07) * inv,
        (a00 * b11 - a02 * b08 + a03 * b07) * inv,
        (a32 * b02 - a30 * b05 - a33 * b01) * inv,
        (a20 * b05 - a22 * b02 + a23 * b01) * inv,
        (a10 * b10 - a11 * b08 + a13 * b06) * inv,
        (a01 * b08 - a00 * b10 - a03 * b06) * inv,
        (a30 * b04 - a31 * b02 + a33 * b00) * inv,
        (a21 * b02 - a20 * b04 - a23 * b00) * inv,
        (a11 * b07 - a10 * b09 - a12 * b06) * inv,
        (a00 * b09 - a01 * b07 + a02 * b06) * inv,
        (a31 * b01 - a30 * b03 - a32 * b00) * inv,
        (a20 * b03 - a21 * b01 + a22 * b00) * inv,
    ])
}

pub fn bake_mesh(
    positions: &[f32],
    normals: &[f32],
    uvs: &[f32],
    indices: &[u32],
    world: &[f64; 16],
    start: usize,
    count: usize,
    flip_v: bool,
) -> Result<BakedMesh, u32> {
    let available = indices.len().saturating_sub(start);
    let length = (count.min(available) / 3) * 3;
    let num_src = positions.len() / 3;
    let has_uv = !uvs.is_empty() && uvs.len() == num_src * 2;
    let mut remap = vec![-1i32; num_src];
    let mut idx = vec![0u32; length];
    let mut vertices = 0i32;

    for i in 0..length {
        let v = indices[start + i] as usize;
        if v >= num_src {
            return Err(1);
        }
        if remap[v] == -1 {
            remap[v] = vertices;
            vertices += 1;
        }
        idx[i] = remap[v] as u32;
    }

    // Mirror winding flip if upper-left 3x3 determinant < 0
    let c0 = [world[0], world[1], world[2]];
    let c1 = [world[4], world[5], world[6]];
    let c2 = [world[8], world[9], world[10]];
    let det3 = (c0[1] * c1[2] - c0[2] * c1[1]) * c2[0]
        + (c0[2] * c1[0] - c0[0] * c1[2]) * c2[1]
        + (c0[0] * c1[1] - c0[1] * c1[0]) * c2[2];
    if det3 < 0.0 {
        for tri in idx.chunks_exact_mut(3) {
            tri.swap(1, 2);
        }
    }

    let nv = vertices as usize;
    let mut pos = vec![0.0f32; nv * 3];
    let mut nrm = vec![0.0f32; nv * 3];
    let mut uv = if has_uv { vec![0.0f32; nv * 2] } else { Vec::new() };
    let inv = mat4_inverse(world);
    let has_nrm = normals.len() == num_src * 3;

    for (v, &mapped) in remap.iter().enumerate() {
        if mapped < 0 {
            continue;
        }
        let j = mapped as usize;
        let x = f64::from(positions[3 * v]);
        let y = f64::from(positions[3 * v + 1]);
        let z = f64::from(positions[3 * v + 2]);
        for k in 0..3 {
            pos[3 * j + k] = (world[k] * x + world[k + 4] * y + world[k + 8] * z + world[k + 12]) as f32;
        }
        if let Some(inv) = inv
            && has_nrm
        {
            let a = f64::from(normals[3 * v]);
            let b = f64::from(normals[3 * v + 1]);
            let c = f64::from(normals[3 * v + 2]);
            let nx = inv[0] * a + inv[1] * b + inv[2] * c;
            let ny = inv[4] * a + inv[5] * b + inv[6] * c;
            let nz = inv[8] * a + inv[9] * b + inv[10] * c;
            let len = (nx * nx + ny * ny + nz * nz).sqrt();
            let scale = if len > 0.0 { len.recip() } else { 1.0 };
            nrm[3 * j] = (nx * scale) as f32;
            nrm[3 * j + 1] = (ny * scale) as f32;
            nrm[3 * j + 2] = (nz * scale) as f32;
        }
        if has_uv {
            uv[2 * j] = uvs[2 * v];
            let t = uvs[2 * v + 1];
            uv[2 * j + 1] = if flip_v { 1.0 - t } else { t };
        }
    }

    Ok(BakedMesh { pos, nrm, uv, idx })
}
