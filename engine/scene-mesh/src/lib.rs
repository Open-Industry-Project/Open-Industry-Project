//! Scene mesh packing, GLB binary decoding, vertex post-processing, procedural
//! primitives, cargo/leg/hardware geometry, convex hulls and pattern rasterization.
pub mod camera;
pub mod cargo;
pub mod gizmos;
pub mod hardware;
pub mod hull;
pub mod ink;
pub mod kinematics;
pub mod passes;
pub mod primitives;
pub mod scene_table;
#[cfg(target_arch = "wasm32")]
mod wasm;

use std::collections::HashMap;

pub const VERTEX_WORDS: usize = 11;
const TRIM_START: u8 = 1;
const TRIM_END: u8 = 2;
const END_BAND: f64 = 0.025;
const END_RISE: f64 = 0.5;

fn cross_f64(a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> [f64; 3] {
    let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    [
        ab[1] * ac[2] - ab[2] * ac[1],
        ab[2] * ac[0] - ab[0] * ac[2],
        ab[0] * ac[1] - ab[1] * ac[0],
    ]
}

fn byte_channel(v: f32) -> u32 {
    let c = (v as f64).clamp(0.0, 1.0) * 255.0;
    (c + 0.5).floor() as u32
}

/// Area-weighted vertex normals matching `engine/drawing/src/mesh.rs::normals`.
pub fn compute_normals(vertices: &mut [f32], indices: &[u32]) -> bool {
    let (rows, extra) = vertices.as_chunks_mut::<VERTEX_WORDS>();
    let (faces, tail) = indices.as_chunks::<3>();
    if !extra.is_empty() || !tail.is_empty() {
        return false;
    }
    for row in &mut *rows {
        row[3..6].fill(0.0);
    }
    for &[a, b, c] in faces {
        if a.max(b).max(c) as usize >= rows.len() {
            return false;
        }
        let point = |id: u32| {
            let v = &rows[id as usize];
            [f64::from(v[0]), f64::from(v[1]), f64::from(v[2])]
        };
        let area = cross_f64(point(a), point(b), point(c));
        for id in [a, b, c] {
            let row = &mut rows[id as usize];
            for i in 0..3 {
                row[3 + i] = (f64::from(row[3 + i]) + area[i]) as f32;
            }
        }
    }
    for row in rows {
        let (x, y, z) = (f64::from(row[3]), f64::from(row[4]), f64::from(row[5]));
        let length = (x * x + y * y + z * z).sqrt();
        if length > 0.0 {
            let inv = length.recip();
            for n in &mut row[3..6] {
                *n = (f64::from(*n) * inv) as f32;
            }
        }
    }
    true
}

pub fn fit_sphere(vertices: &[f32], min: [f32; 3], max: [f32; 3]) -> [f64; 4] {
    let cx = (f64::from(min[0]) + f64::from(max[0])) * 0.5;
    let cy = (f64::from(min[1]) + f64::from(max[1])) * 0.5;
    let cz = (f64::from(min[2]) + f64::from(max[2])) * 0.5;
    let mut r2 = 0.0f64;
    for row in vertices.chunks_exact(VERTEX_WORDS) {
        let dx = f64::from(row[0]) - cx;
        let dy = f64::from(row[1]) - cy;
        let dz = f64::from(row[2]) - cz;
        r2 = r2.max(dx * dx + dy * dy + dz * dz);
    }
    [cx, cy, cz, r2.sqrt()]
}

/// Pack mesh attributes into 11-word (44-byte) interleaved vertices, validate indices
/// and finiteness, compute bounds (and optional area-weighted normals).
/// Returns `Ok((min, max))` or `Err(code)` (1 = positions, 2 = indices, 3 = non-finite).
#[allow(clippy::too_many_arguments)]
pub fn pack_mesh(
    positions: &[f32],
    indices: &[u32],
    normals: &[f32],
    uvs: &[f32],
    light_uvs: &[f32],
    colors: &[f32],
    color_channels: usize,
    out_vertices: &mut Vec<f32>,
) -> Result<([f32; 3], [f32; 3]), u32> {
    if positions.is_empty() || !positions.len().is_multiple_of(3) {
        return Err(1);
    }
    let n = positions.len() / 3;
    if indices.is_empty() || !indices.len().is_multiple_of(3) {
        return Err(2);
    }
    if indices.iter().any(|&idx| idx as usize >= n) {
        return Err(2);
    }
    let has_normals = normals.len() == n * 3;
    let has_uvs = uvs.len() == n * 2;
    let has_light_uvs = light_uvs.len() == n * 2;
    let has_colors = (color_channels == 3 || color_channels == 4) && colors.len() == n * color_channels;

    out_vertices.resize(n * VERTEX_WORDS, 0.0);
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];

    for i in 0..n {
        let o = i * VERTEX_WORDS;
        let p = i * 3;
        let vx = positions[p];
        let vy = positions[p + 1];
        let vz = positions[p + 2];
        if !vx.is_finite() || !vy.is_finite() || !vz.is_finite() {
            return Err(3);
        }
        out_vertices[o] = vx;
        out_vertices[o + 1] = vy;
        out_vertices[o + 2] = vz;
        min[0] = min[0].min(vx);
        min[1] = min[1].min(vy);
        min[2] = min[2].min(vz);
        max[0] = max[0].max(vx);
        max[1] = max[1].max(vy);
        max[2] = max[2].max(vz);

        if has_normals {
            out_vertices[o + 3] = normals[p];
            out_vertices[o + 4] = normals[p + 1];
            out_vertices[o + 5] = normals[p + 2];
        } else {
            out_vertices[o + 3] = 0.0;
            out_vertices[o + 4] = 0.0;
            out_vertices[o + 5] = 0.0;
        }
        if has_uvs {
            out_vertices[o + 6] = uvs[2 * i];
            out_vertices[o + 7] = uvs[2 * i + 1];
        } else {
            out_vertices[o + 6] = 0.0;
            out_vertices[o + 7] = 0.0;
        }
        if has_light_uvs {
            out_vertices[o + 8] = light_uvs[2 * i];
            out_vertices[o + 9] = light_uvs[2 * i + 1];
        } else {
            out_vertices[o + 8] = 0.0;
            out_vertices[o + 9] = 0.0;
        }
        let rgba: u32 = if !has_colors {
            0xffff_ffff
        } else {
            let c = i * color_channels;
            let a = if color_channels == 4 {
                byte_channel(colors[c + 3])
            } else {
                255
            };
            byte_channel(colors[c])
                | (byte_channel(colors[c + 1]) << 8)
                | (byte_channel(colors[c + 2]) << 16)
                | (a << 24)
        };
        out_vertices[o + 10] = f32::from_bits(rgba);
    }

    if !has_normals && !compute_normals(out_vertices, indices) {
        return Err(2);
    }
    Ok((min, max))
}

/// Update vertex positions in-place, check finiteness/movement, recompute normals,
/// bounds and bounding sphere. Returns `Ok(Some((min, max, sphere)))` if moved,
/// `Ok(None)` if unchanged, or `Err(code)` (1 = count, 2 = indices, 3 = non-finite).
pub fn deform_positions(
    vertices: &mut [f32],
    indices: &[u32],
    positions: &[f32],
) -> Result<Option<([f32; 3], [f32; 3], [f64; 4])>, u32> {
    if !vertices.len().is_multiple_of(VERTEX_WORDS)
        || positions.len() * VERTEX_WORDS != vertices.len() * 3
    {
        return Err(1);
    }
    let mut moved = false;
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    for (p, row) in positions
        .chunks_exact(3)
        .zip(vertices.chunks_exact_mut(VERTEX_WORDS))
    {
        let (x, y, z) = (p[0], p[1], p[2]);
        if !x.is_finite() || !y.is_finite() || !z.is_finite() {
            return Err(3);
        }
        if row[0] != x || row[1] != y || row[2] != z {
            moved = true;
            row[0] = x;
            row[1] = y;
            row[2] = z;
        }
        min[0] = min[0].min(x);
        min[1] = min[1].min(y);
        min[2] = min[2].min(z);
        max[0] = max[0].max(x);
        max[1] = max[1].max(y);
        max[2] = max[2].max(z);
    }
    if !moved {
        return Ok(None);
    }
    if !compute_normals(vertices, indices) {
        return Err(2);
    }
    let sphere = fit_sphere(vertices, min, max);
    Ok(Some((min, max, sphere)))
}

fn component_bytes(component_type: u32) -> Option<usize> {
    match component_type {
        5120 | 5121 => Some(1),
        5122 | 5123 => Some(2),
        5125 | 5126 => Some(4),
        _ => None,
    }
}

fn read_component_f64(buf: &[u8], offset: usize, component_type: u32) -> Option<f64> {
    match component_type {
        5120 => buf.get(offset).map(|&b| f64::from(b as i8)),
        5121 => buf.get(offset).map(|&b| f64::from(b)),
        5122 => buf
            .get(offset..offset + 2)
            .map(|s| f64::from(i16::from_le_bytes([s[0], s[1]]))),
        5123 => buf
            .get(offset..offset + 2)
            .map(|s| f64::from(u16::from_le_bytes([s[0], s[1]]))),
        5125 => buf
            .get(offset..offset + 4)
            .map(|s| f64::from(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))),
        5126 => buf
            .get(offset..offset + 4)
            .map(|s| f64::from(f32::from_le_bytes([s[0], s[1], s[2], s[3]]))),
        _ => None,
    }
}

fn read_component_u32(buf: &[u8], offset: usize, component_type: u32) -> Option<u32> {
    match component_type {
        5120 => buf.get(offset).map(|&b| (b as i8) as u32),
        5121 => buf.get(offset).map(|&b| u32::from(b)),
        5122 => buf
            .get(offset..offset + 2)
            .map(|s| i16::from_le_bytes([s[0], s[1]]) as u32),
        5123 => buf
            .get(offset..offset + 2)
            .map(|s| u32::from(u16::from_le_bytes([s[0], s[1]]))),
        5125 => buf
            .get(offset..offset + 4)
            .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]])),
        _ => None,
    }
}

/// Decode a glTF float accessor (with optional base view, sparse override, integer
/// normalization, and optional KHR_texture_transform).
#[allow(clippy::too_many_arguments)]
pub fn decode_accessor_f32(
    base: &[u8],
    base_offset: usize,
    base_stride: usize,
    has_base: bool,
    count: usize,
    channels: usize,
    component_type: u32,
    normalized: bool,
    sparse_indices: &[u8],
    sparse_idx_offset: usize,
    sparse_idx_type: u32,
    sparse_values: &[u8],
    sparse_val_offset: usize,
    sparse_val_stride: usize,
    sparse_count: usize,
    out: &mut Vec<f32>,
) -> Result<(), u32> {
    let bytes = component_bytes(component_type).ok_or(1u32)?;
    let total = count.checked_mul(channels).ok_or(1u32)?;
    if count == 0 || total > 32 * 1024 * 1024 {
        return Err(1);
    }
    out.clear();
    out.resize(total, 0.0);
    if has_base {
        let stride = if base_stride == 0 { bytes * channels } else { base_stride };
        for i in 0..count {
            let p = base_offset.checked_add(i.checked_mul(stride).ok_or(1u32)?).ok_or(1u32)?;
            for c in 0..channels {
                let v = read_component_f64(base, p + c * bytes, component_type).ok_or(1u32)?;
                out[i * channels + c] = v as f32;
            }
        }
    }
    if sparse_count > 0 {
        let idx_bytes = component_bytes(sparse_idx_type).ok_or(1u32)?;
        let val_stride = if sparse_val_stride == 0 {
            bytes * channels
        } else {
            sparse_val_stride
        };
        for i in 0..sparse_count {
            let row = read_component_u32(
                sparse_indices,
                sparse_idx_offset + i * idx_bytes,
                sparse_idx_type,
            )
            .ok_or(1u32)? as usize;
            if row >= count {
                return Err(2);
            }
            let p = sparse_val_offset + i * val_stride;
            for c in 0..channels {
                let v = read_component_f64(sparse_values, p + c * bytes, component_type).ok_or(1u32)?;
                out[row * channels + c] = v as f32;
            }
        }
    }
    if normalized && component_type != 5126 {
        let signed = component_type == 5120 || component_type == 5122;
        let max = ((1u64 << (8 * bytes - usize::from(signed))) - 1) as f64;
        for v in out.iter_mut() {
            *v = (f64::from(*v) / max).max(-1.0) as f32;
        }
    }
    Ok(())
}

/// Decode a glTF index accessor and optionally expand triangle strips (mode 5)
/// or fans (mode 6) into a triangle list.
#[allow(clippy::too_many_arguments)]
pub fn decode_accessor_u32(
    base: &[u8],
    base_offset: usize,
    base_stride: usize,
    has_base: bool,
    count: usize,
    component_type: u32,
    sparse_indices: &[u8],
    sparse_idx_offset: usize,
    sparse_idx_type: u32,
    sparse_values: &[u8],
    sparse_val_offset: usize,
    sparse_val_stride: usize,
    sparse_count: usize,
    mode: u32,
    out: &mut Vec<u32>,
) -> Result<(), u32> {
    let bytes = component_bytes(component_type).ok_or(1u32)?;
    if count == 0 || count > 32 * 1024 * 1024 {
        return Err(1);
    }
    let mut raw = vec![0u32; count];
    if has_base {
        let stride = if base_stride == 0 { bytes } else { base_stride };
        for i in 0..count {
            let p = base_offset.checked_add(i.checked_mul(stride).ok_or(1u32)?).ok_or(1u32)?;
            raw[i] = read_component_u32(base, p, component_type).ok_or(1u32)?;
        }
    }
    if sparse_count > 0 {
        let idx_bytes = component_bytes(sparse_idx_type).ok_or(1u32)?;
        let val_stride = if sparse_val_stride == 0 { bytes } else { sparse_val_stride };
        for i in 0..sparse_count {
            let row = read_component_u32(
                sparse_indices,
                sparse_idx_offset + i * idx_bytes,
                sparse_idx_type,
            )
            .ok_or(1u32)? as usize;
            if row >= count {
                return Err(2);
            }
            raw[row] = read_component_u32(
                sparse_values,
                sparse_val_offset + i * val_stride,
                component_type,
            )
            .ok_or(1u32)?;
        }
    }
    expand_topology(&raw, mode, out)
}

pub fn expand_topology(src: &[u32], mode: u32, out: &mut Vec<u32>) -> Result<(), u32> {
    match mode {
        4 => {
            out.clear();
            out.extend_from_slice(src);
            Ok(())
        }
        5 | 6 => {
            if src.len() < 3 {
                out.clear();
                return Ok(());
            }
            let tris = src.len() - 2;
            out.clear();
            out.reserve(tris * 3);
            let strip = mode == 5;
            for i in 0..tris {
                let swap = strip && (i & 1) == 1;
                let s = usize::from(swap);
                out.push(src[if strip { i + s } else { 0 }]);
                out.push(src[i + 1 - s]);
                out.push(src[i + 2]);
            }
            Ok(())
        }
        _ => Err(3),
    }
}

pub fn uv_transform_inplace(uvs: &mut [f32], sx: f64, sy: f64, rot: f64, ox: f64, oy: f64) {
    let (sin, cos) = rot.sin_cos();
    for pair in uvs.chunks_exact_mut(2) {
        let u = f64::from(pair[0]) * sx;
        let v = f64::from(pair[1]) * sy;
        pair[0] = (cos * u - sin * v + ox) as f32;
        pair[1] = (sin * u + cos * v + oy) as f32;
    }
}

fn apply_mat4(m: &[f64; 16], p: [f64; 3]) -> [f64; 3] {
    [
        m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
        m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
        m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
    ]
}

fn dsu_find(root: &mut [u32], mut a: u32) -> u32 {
    while root[a as usize] != a {
        let p = root[a as usize];
        root[a as usize] = root[p as usize];
        a = root[a as usize];
    }
    a
}

fn dsu_union(root: &mut [u32], a: u32, b: u32) {
    let ra = dsu_find(root, a);
    let rb = dsu_find(root, b);
    if ra != rb {
        root[rb as usize] = ra;
    }
}

fn quantize_5(v: f32) -> i64 {
    let scaled = f64::from(v) * 1e5;
    if scaled >= 0.0 {
        (scaled + 0.5).floor() as i64
    } else {
        -(((-scaled) + 0.5).floor() as i64)
    }
}

/// Warehouse framing corner trimming (`corners.ts::trimmedEnds`).
/// Returns `None` if no end pieces exist; otherwise returns `[indices_mask1, indices_mask2, indices_mask3]`.
pub fn trimmed_ends(
    vertices: &[f32],
    indices: &[u32],
    local: &[f64; 16],
    x0: f64,
    x1: f64,
) -> Option<[Vec<u32>; 3]> {
    let n = vertices.len() / VERTEX_WORDS;
    if n == 0 || !indices.len().is_multiple_of(3) {
        return None;
    }
    let mut root: Vec<u32> = (0..n as u32).collect();
    let mut seen: HashMap<[i64; 3], u32> = HashMap::with_capacity(n);
    for (i, row) in vertices.chunks_exact(VERTEX_WORDS).enumerate() {
        let key = [quantize_5(row[0]), quantize_5(row[1]), quantize_5(row[2])];
        if let Some(&first) = seen.get(&key) {
            dsu_union(&mut root, first, i as u32);
        } else {
            seen.insert(key, i as u32);
        }
    }
    for tri in indices.chunks_exact(3) {
        dsu_union(&mut root, tri[0], tri[1]);
        dsu_union(&mut root, tri[0], tri[2]);
    }
    // [lo_x, hi_x, bottom_y, top_y] per component root
    let mut stats: HashMap<u32, [f64; 4]> = HashMap::new();
    let mut y0 = f64::INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    for (i, row) in vertices.chunks_exact(VERTEX_WORDS).enumerate() {
        let r = dsu_find(&mut root, i as u32);
        let p = apply_mat4(local, [f64::from(row[0]), f64::from(row[1]), f64::from(row[2])]);
        let (x, y) = (p[0], p[1]);
        let entry = stats
            .entry(r)
            .or_insert([f64::INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::NEG_INFINITY]);
        entry[0] = entry[0].min(x);
        entry[1] = entry[1].max(x);
        entry[2] = entry[2].min(y);
        entry[3] = entry[3].max(y);
        y0 = y0.min(y);
        y1 = y1.max(y);
    }
    let band = (x1 - x0) * END_BAND;
    let rise = (y1 - y0) * END_RISE;
    let mut end_mask: HashMap<u32, u8> = HashMap::with_capacity(stats.len());
    let mut any = false;
    for (r, [lo, hi, bottom, top]) in stats {
        let m = if top - bottom < rise {
            0
        } else if hi <= x0 + band {
            TRIM_START
        } else if lo >= x1 - band {
            TRIM_END
        } else {
            0
        };
        if m != 0 {
            any = true;
            end_mask.insert(r, m);
        }
    }
    if !any {
        return None;
    }
    let mut out = [Vec::new(), Vec::new(), Vec::new()];
    for mask in 1..=3u8 {
        let keep = &mut out[(mask - 1) as usize];
        keep.reserve(indices.len());
        for tri in indices.chunks_exact(3) {
            let r = dsu_find(&mut root, tri[0]);
            if (end_mask.get(&r).copied().unwrap_or(0) & mask) != 0 {
                continue;
            }
            keep.extend_from_slice(tri);
        }
    }
    Some(out)
}

/// Warehouse wall panel UV remapping (`warehouse.ts::panelCoordinates`).
pub fn panel_coordinates(vertices: &mut [f32], local: &[f64; 16], trim: f64) {
    for row in vertices.chunks_exact_mut(VERTEX_WORDS) {
        let p = apply_mat4(local, [f64::from(row[0]), f64::from(row[1]), f64::from(row[2])]);
        if p[1] > 0.20 && p[1] < 0.36 && f64::from(row[7]) < trim {
            row[6] = 0.0;
            row[7] = 0.0;
            continue;
        }
        row[6] = (p[0] / 2.5) as f32;
        row[7] = ((p[1] - 6.0) / 1.5625) as f32;
    }
}

/// Roller radial normal alignment & bearing recess AO bake (`rollers.ts::rollerFinish`).
/// Returns `true` if the mesh is a turned roller with bearing recesses (vertices modified).
pub fn roller_finish(vertices: &mut [f32], min_z: f64, max_z: f64) -> bool {
    let half_sqrt3 = 3.0f64.sqrt() * 0.5;
    let mut bearing = false;
    for row in vertices.chunks_exact_mut(VERTEX_WORDS) {
        let (x, y, z) = (f64::from(row[0]), f64::from(row[1]), f64::from(row[2]));
        let (nx, ny, nz) = (f64::from(row[3]), f64::from(row[4]), f64::from(row[5]));
        let r = x.hypot(y);
        let dot = x * nx + y * ny;
        let sign = if dot > 0.0 {
            1.0
        } else if dot < 0.0 {
            -1.0
        } else {
            0.0
        };
        let radial = sign * nx.hypot(ny);
        if r > 0.0 && radial != 0.0 {
            let alignment = dot.abs() / (r * radial.abs());
            if alignment >= 0.99 {
                row[3] = (x * radial / r) as f32;
                row[4] = (y * radial / r) as f32;
            } else if (alignment - half_sqrt3).abs() > 1e-4 {
                return false;
            }
        }
        let depth = (max_z - z).min(z - min_z);
        let recess = depth > 0.05 * r && nz.abs() > 0.99;
        if radial < -0.5 && depth > 0.05 * r {
            bearing = true;
        }
        let value: u32 = if radial < -0.5 {
            43
        } else if recess {
            29
        } else if nz.abs() > 0.99 {
            173
        } else {
            255
        };
        row[10] = f32::from_bits(0xff00_0000 | (value * 0x010101));
    }
    bearing
}

/// Merge multiple rigid transformed meshes into one interleaved vertex/index buffer
/// preserving UVs, light UVs, vertex colors and cofactor-transformed normals (`product.ts::combine`).
pub fn combine_meshes(
    pieces: &[(&[f32], &[u32], [f64; 16])],
    out_vertices: &mut Vec<f32>,
    out_indices: &mut Vec<u32>,
) -> Result<([f32; 3], [f32; 3]), u32> {
    let mut total_verts = 0usize;
    let mut total_indices = 0usize;
    for (v, idx, _) in pieces {
        if !v.len().is_multiple_of(VERTEX_WORDS) || !idx.len().is_multiple_of(3) {
            return Err(1);
        }
        total_verts += v.len() / VERTEX_WORDS;
        total_indices += idx.len();
    }
    if total_verts == 0 || total_indices == 0 {
        return Err(1);
    }
    out_vertices.clear();
    out_vertices.reserve(total_verts * VERTEX_WORDS);
    out_indices.clear();
    out_indices.reserve(total_indices);
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    let mut base = 0u32;
    for &(v, idx, m) in pieces {
        let nv = (v.len() / VERTEX_WORDS) as u32;
        for &id in idx {
            if id >= nv {
                return Err(2);
            }
            out_indices.push(base + id);
        }
        let cx = [m[0], m[1], m[2]];
        let cy = [m[4], m[5], m[6]];
        let cz = [m[8], m[9], m[10]];
        let nx = [
            cy[1] * cz[2] - cy[2] * cz[1],
            cy[2] * cz[0] - cy[0] * cz[2],
            cy[0] * cz[1] - cy[1] * cz[0],
        ];
        let ny = [
            cz[1] * cx[2] - cz[2] * cx[1],
            cz[2] * cx[0] - cz[0] * cx[2],
            cz[0] * cx[1] - cz[1] * cx[0],
        ];
        let nz = [
            cx[1] * cy[2] - cx[2] * cy[1],
            cx[2] * cy[0] - cx[0] * cy[2],
            cx[0] * cy[1] - cx[1] * cy[0],
        ];
        for row in v.chunks_exact(VERTEX_WORDS) {
            let p = apply_mat4(&m, [f64::from(row[0]), f64::from(row[1]), f64::from(row[2])]);
            let px = p[0] as f32;
            let py = p[1] as f32;
            let pz = p[2] as f32;
            if !px.is_finite() || !py.is_finite() || !pz.is_finite() {
                return Err(3);
            }
            min[0] = min[0].min(px);
            min[1] = min[1].min(py);
            min[2] = min[2].min(pz);
            max[0] = max[0].max(px);
            max[1] = max[1].max(py);
            max[2] = max[2].max(pz);
            let a = f64::from(row[3]);
            let b = f64::from(row[4]);
            let c = f64::from(row[5]);
            let tx = a * nx[0] + b * ny[0] + c * nz[0];
            let ty = a * nx[1] + b * ny[1] + c * nz[1];
            let tz = a * nx[2] + b * ny[2] + c * nz[2];
            let len = (tx * tx + ty * ty + tz * tz).sqrt();
            let inv = if len > 0.0 { len.recip() } else { 1.0 };
            out_vertices.extend_from_slice(&[
                px,
                py,
                pz,
                (tx * inv) as f32,
                (ty * inv) as f32,
                (tz * inv) as f32,
                row[6],
                row[7],
                row[8],
                row[9],
                row[10],
            ]);
        }
        base += nv;
    }
    Ok((min, max))
}

/// 4x4 supersampled procedural pattern rasterizer (`pattern.ts::patternPixels`).
/// `kind`: 0 = stripes, 1 = checker.
pub fn pattern_pixels(
    kind: u32,
    angle: u32,
    ratio: f64,
    c0: [f64; 3],
    c1: [f64; 3],
    size: u32,
    out: &mut Vec<u8>,
) {
    let s = size as usize;
    out.resize(s * s * 4, 0);
    let sf = size as f64;
    const SUPER: usize = 4;
    const INV_N: f64 = 1.0 / ((SUPER * SUPER) as f64);
    for y in 0..s {
        for x in 0..s {
            let mut ones = 0u32;
            for sy in 0..SUPER {
                let t = (y as f64 + (sy as f64 + 0.5) / SUPER as f64) / sf;
                for sx in 0..SUPER {
                    let u = (x as f64 + (sx as f64 + 0.5) / SUPER as f64) / sf;
                    let hit = if kind == 1 {
                        (((u * 2.0).floor() as i64 + (t * 2.0).floor() as i64) & 1) as u32
                    } else {
                        let raw = match angle {
                            0 => t,
                            90 => u,
                            45 => u - t,
                            _ => u + t,
                        };
                        let phase = raw - raw.floor();
                        u32::from(phase >= ratio)
                    };
                    ones += hit;
                }
            }
            let w = ones as f64 * INV_N;
            let k = (y * s + x) * 4;
            for ch in 0..3 {
                let v = (c0[ch] * (1.0 - w) + c1[ch] * w).clamp(0.0, 1.0) * 255.0;
                out[k + ch] = (v + 0.5).floor() as u8;
            }
            out[k + 3] = 255;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packs_mesh_and_computes_normals_and_bounds() {
        let pos = [0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let idx = [0u32, 1, 2];
        let mut verts = Vec::new();
        let (min, max) = pack_mesh(&pos, &idx, &[], &[], &[], &[], 0, &mut verts).unwrap();
        assert_eq!(min, [0.0, 0.0, 0.0]);
        assert_eq!(max, [1.0, 1.0, 0.0]);
        assert_eq!(verts.len(), 3 * VERTEX_WORDS);
        assert!((verts[5] - 1.0).abs() < 1e-6);
        assert_eq!(verts[10].to_bits(), 0xffff_ffff);
    }

    #[test]
    fn decodes_normalized_glb_accessor_and_expands_strip() {
        let bytes = [0u8, 255, 128, 255];
        let mut out = Vec::new();
        decode_accessor_f32(
            &bytes, 0, 0, true, 2, 2, 5121, true, &[], 0, 0, &[], 0, 0, 0, &mut out,
        )
        .unwrap();
        assert_eq!(out[0], 0.0);
        assert_eq!(out[1], 1.0);
        assert!((out[2] - 128.0 / 255.0).abs() < 1e-6);

        let mut tris = Vec::new();
        expand_topology(&[0, 1, 2, 3], 5, &mut tris).unwrap();
        assert_eq!(tris, [0, 1, 2, 2, 1, 3]);
    }

    #[test]
    fn rasterizes_checker_and_stripe_patterns() {
        let mut pixels = Vec::new();
        pattern_pixels(1, 0, 0.5, [0.0, 0.0, 0.0], [1.0, 1.0, 1.0], 8, &mut pixels);
        assert_eq!(pixels.len(), 8 * 8 * 4);
        assert_eq!(&pixels[0..4], &[0, 0, 0, 255]);
        let mid = (4 * 8) * 4;
        assert_eq!(&pixels[mid..mid + 4], &[255, 255, 255, 255]);
    }
}
