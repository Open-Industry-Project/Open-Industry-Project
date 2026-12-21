//! Scene table binary OIR2 packet encoder, IEEE binary16 surface packing,
//! roller bank phase table, node motion matrix composition, fabric UV quantization,
//! drag translation matching, and sparse body pose gathering.
use std::f64::consts::TAU;

use crate::camera::{hypot3, mul4, scale, unit};

const VERTEX_WORDS: usize = 11;
const TILED: u32 = 256;
const LOCAL_MESHES: u32 = 8;
const PLACEMENTS: u32 = 16;
const HIGH_BIT: u32 = 0x8000_0000;
const COUNT_MASK: u32 = 0x00ff_ffff;
const WINDOW: usize = 32;

const IDENTITY_F32: [f32; 16] = [
    1.0, 0.0, 0.0, 0.0,
    0.0, 1.0, 0.0, 0.0,
    0.0, 0.0, 1.0, 0.0,
    0.0, 0.0, 0.0, 1.0,
];

/// Finite IEEE binary16 matching `src/render/scene/surface.ts`.
#[inline]
pub fn half(value: f64) -> u32 {
    let f = value as f32;
    let word = f.to_bits();
    let sign = (word >> 16) & 0x8000;
    let exponent = ((word >> 23) & 255) as i32 - 127;
    if exponent < -14 {
        return sign | ((value.abs() * 16_777_216.0 + 0.5).floor() as u32);
    }
    if exponent > 15 {
        return sign | 0x7bff;
    }
    let mant = (((exponent + 15) as u32) << 10) + (((word & 0x007f_ffff) + 4096) >> 13);
    sign | mant.min(0x7bff)
}

#[inline]
pub fn pair(x: f64, y: f64) -> u32 {
    half(x) | (half(y) << 16)
}

#[inline]
pub fn linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

// ---- OIR2 packet builder ----

struct Oir2Mesh {
    vertices: Vec<f32>,
    indices: Vec<u32>,
}

struct Oir2Draw {
    mesh_id: u32,
    index_count: u32,
    vertex_count: u32,
    capacity: u32,
    default_surface: [u32; 4],
    default_flags: u32,
    slot_start: usize,
}

#[derive(Default)]
pub struct Oir2Builder {
    samples: u32,
    shadow: bool,
    resident: bool,
    meshes: Vec<Oir2Mesh>,
    draws: Vec<Oir2Draw>,
    slot_flags: Vec<u32>,
    slot_models: Vec<f32>,
    slot_colors: Vec<f32>,
    slot_surfaces: Vec<u32>,
}

const SLOT_PRESENT: u32 = 1;
const SLOT_VISIBLE: u32 = 2;
const SLOT_REFLECTED: u32 = 4;
const SLOT_HAS_UV_RATE: u32 = 8;
const SLOT_HAS_ROLLER: u32 = 16;

#[inline]
fn surface_max_layer(s: [u32; 4], has_uv_rate: bool, has_roller: bool) -> u32 {
    let w0 = s[0];
    let mut m = (w0 & 0xff) + 1;
    if !has_uv_rate {
        m = m
            .max(((w0 >> 8) & 0xff) + 1)
            .max(((w0 >> 16) & 0xff) + 1)
            .max(((w0 >> 24) & 0xff) + 1);
    }
    if (s[2] & TILED) == 0 {
        let lm = if has_roller { s[1] & 0xffff } else { s[1] };
        m = m.max(lm + 1);
    }
    m
}

impl Oir2Builder {
    pub fn begin(&mut self, samples: u32, shadow: bool, resident: bool) {
        self.samples = samples;
        self.shadow = shadow;
        self.resident = resident;
        self.meshes.clear();
        self.draws.clear();
        self.slot_flags.clear();
        self.slot_models.clear();
        self.slot_colors.clear();
        self.slot_surfaces.clear();
    }

    pub fn add_mesh(&mut self, vertices: &[f32], indices: &[u32]) -> u32 {
        let id = self.meshes.len() as u32;
        self.meshes.push(Oir2Mesh {
            vertices: vertices.to_vec(),
            indices: indices.to_vec(),
        });
        id
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_draw(
        &mut self,
        mesh_id: u32,
        index_count: u32,
        vertex_count: u32,
        capacity: u32,
        default_surface: [u32; 4],
        default_flags: u32,
        flags: &[u32],
        models: &[f32],
        colors: &[f32],
        surfaces: &[u32],
    ) {
        let cap = capacity as usize;
        let slot_start = self.slot_flags.len();
        self.draws.push(Oir2Draw {
            mesh_id,
            index_count,
            vertex_count,
            capacity,
            default_surface,
            default_flags,
            slot_start,
        });
        let provided = flags.len().min(cap);
        self.slot_flags.extend_from_slice(&flags[..provided]);
        if provided < cap {
            self.slot_flags.resize(slot_start + cap, 0);
        }
        let m_len = (provided * 16).min(models.len());
        self.slot_models.extend_from_slice(&models[..m_len]);
        self.slot_models.resize((slot_start + cap) * 16, 0.0);

        let c_len = (provided * 4).min(colors.len());
        self.slot_colors.extend_from_slice(&colors[..c_len]);
        self.slot_colors.resize((slot_start + cap) * 4, 0.0);

        let s_len = (provided * 4).min(surfaces.len());
        self.slot_surfaces.extend_from_slice(&surfaces[..s_len]);
        self.slot_surfaces.resize((slot_start + cap) * 4, 0);
    }

    #[inline]
    fn same_placement(&self, a: usize, b: usize) -> bool {
        if self.slot_flags[a] != self.slot_flags[b] {
            return false;
        }
        let sa = a * 4;
        let sb = b * 4;
        if self.slot_surfaces[sa..sa + 4] != self.slot_surfaces[sb..sb + 4] {
            return false;
        }
        if self.slot_colors[sa..sa + 4] != self.slot_colors[sb..sb + 4] {
            return false;
        }
        let ma = a * 16;
        let mb = b * 16;
        self.slot_models[ma..ma + 12] == self.slot_models[mb..mb + 12]
    }

    #[inline]
    fn repeat_distance(&self, draw_start: usize, local_start: usize) -> usize {
        let first = local_start.saturating_sub(WINDOW);
        let target = draw_start + local_start;
        let mut i = local_start;
        while i > first {
            i -= 1;
            let earlier = draw_start + i;
            if (self.slot_flags[earlier] & SLOT_PRESENT) != 0 && self.same_placement(target, earlier) {
                return local_start - i;
            }
        }
        0
    }

    pub fn finish(&self, out: &mut Vec<u32>) -> Result<(), u32> {
        let mut nv: usize = 0;
        let mut ni: usize = 0;
        for m in &self.meshes {
            nv += m.vertices.len() / VERTEX_WORDS;
            ni += m.indices.len();
        }
        let mut ns: usize = 0;
        let mut layers: u32 = 1;
        let mut packed: usize = 0;
        let mut runs: Vec<u32> = Vec::new();

        for d in &self.draws {
            if self.resident && d.capacity > COUNT_MASK {
                return Err(1);
            }
            let cap = d.capacity as usize;
            ns += cap;
            let base = d.slot_start;
            let mut j = 0usize;
            while j < cap {
                let idx = base + j;
                let fl = self.slot_flags[idx];
                j += 1;
                if (fl & SLOT_PRESENT) != 0 {
                    let s: [u32; 4] = self.slot_surfaces[idx * 4..idx * 4 + 4].try_into().unwrap();
                    layers = layers.max(surface_max_layer(
                        s,
                        (fl & SLOT_HAS_UV_RATE) != 0,
                        (fl & SLOT_HAS_ROLLER) != 0,
                    ));
                } else {
                    layers = layers.max(surface_max_layer(
                        d.default_surface,
                        (d.default_flags & SLOT_HAS_UV_RATE) != 0,
                        (d.default_flags & SLOT_HAS_ROLLER) != 0,
                    ));
                }
                if !self.resident {
                    continue;
                }
                let start = j - 1;
                if (fl & SLOT_PRESENT) != 0 {
                    let back = self.repeat_distance(base, start);
                    while j < cap && (self.slot_flags[base + j] & SLOT_PRESENT) != 0 {
                        let src = if back != 0 {
                            base + j - back
                        } else {
                            base + start
                        };
                        if (self.slot_flags[src] & SLOT_PRESENT) == 0
                            || !self.same_placement(src, base + j)
                        {
                            break;
                        }
                        j += 1;
                    }
                    let count = j - start;
                    packed += (if back != 0 { 1 } else { 18 }) + 3 * count;
                    runs.push(((back as u32) << 24) | (count as u32));
                } else {
                    while j < cap && (self.slot_flags[base + j] & SLOT_PRESENT) == 0 {
                        j += 1;
                    }
                    let count = j - start;
                    packed += 5;
                    runs.push(HIGH_BIT | (count as u32));
                }
            }
        }

        let vp = if self.shadow { 48 } else { 32 };
        let ip = vp + VERTEX_WORDS * nv;
        let dp = ip + ni;
        let poses_off = dp + 8 * self.draws.len();
        let materials_off = poses_off + 20 * ns;
        let payload_end = if self.resident {
            poses_off + packed
        } else {
            materials_off + 4 * ns
        };
        let total_words = payload_end + layers as usize;

        out.clear();
        out.resize(total_words, 0);

        // Header
        let flags_word = LOCAL_MESHES
            | if self.resident { PLACEMENTS } else { 0 }
            | u32::from(self.shadow)
            | if self.samples == 4 { 2 } else { 0 };
        out[0] = 0x3252_494f;
        out[1] = nv as u32;
        out[2] = ni as u32;
        out[3] = self.draws.len() as u32;
        out[4] = ns as u32;
        out[5] = 1;
        out[6] = layers;
        out[7] = flags_word;

        for (i, &v) in IDENTITY_F32.iter().enumerate() {
            out[8 + i] = v.to_bits();
        }
        let cam = [0.0f32, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 1.0];
        for (i, &v) in cam.iter().enumerate() {
            out[24 + i] = v.to_bits();
        }
        if self.shadow {
            for (i, &v) in IDENTITY_F32.iter().enumerate() {
                out[32 + i] = v.to_bits();
            }
        }

        let mut v_off = vp;
        let mut i_off = ip;
        for m in &self.meshes {
            for &v in &m.vertices {
                out[v_off] = v.to_bits();
                v_off += 1;
            }
            out[i_off..i_off + m.indices.len()].copy_from_slice(&m.indices);
            i_off += m.indices.len();
        }

        let mut draw_off = dp;
        let mut run_idx = 0usize;
        let mut at = poses_off;
        let mut row = 0usize;

        for d in &self.draws {
            let resident_mesh = (d.mesh_id & HIGH_BIT) != 0;
            out[draw_off] = d.mesh_id;
            out[draw_off + 1] = d.index_count;
            out[draw_off + 2] = if resident_mesh { 0 } else { d.vertex_count };
            out[draw_off + 3] = d.capacity;
            draw_off += 8;

            let base = d.slot_start;
            let cap = d.capacity as usize;
            if self.resident {
                let mut j = 0usize;
                while j < cap {
                    let entry = runs[run_idx];
                    run_idx += 1;
                    let idx = base + j;
                    let fl = self.slot_flags[idx];
                    let present = (fl & SLOT_PRESENT) != 0;
                    out[at] = entry;
                    at += 1;
                    if !present || (entry >> 24) == 0 {
                        let surf = if present {
                            &self.slot_surfaces[idx * 4..idx * 4 + 4]
                        } else {
                            &d.default_surface[..]
                        };
                        out[at..at + 4].copy_from_slice(surf);
                        at += 4;
                        if !present {
                            j += (entry & COUNT_MASK) as usize;
                            continue;
                        }
                        let vis = (fl & SLOT_VISIBLE) != 0;
                        let refl = (fl & SLOT_REFLECTED) != 0;
                        if vis || refl {
                            let c = &self.slot_colors[idx * 4..idx * 4 + 4];
                            out[at] = c[0].to_bits();
                            out[at + 1] = c[1].to_bits();
                            out[at + 2] = c[2].to_bits();
                            out[at + 3] = (if vis { c[3] } else { -c[3] }).to_bits();
                        }
                        at += 4;
                        let m = &self.slot_models[idx * 16..idx * 16 + 16];
                        for col in [0, 4, 8] {
                            out[at] = m[col].to_bits();
                            out[at + 1] = m[col + 1].to_bits();
                            out[at + 2] = m[col + 2].to_bits();
                            at += 3;
                        }
                    }
                    let n = (entry & COUNT_MASK) as usize;
                    for k in j..j + n {
                        let m = &self.slot_models[(base + k) * 16..(base + k) * 16 + 16];
                        out[at] = m[12].to_bits();
                        out[at + 1] = m[13].to_bits();
                        out[at + 2] = m[14].to_bits();
                        at += 3;
                    }
                    j += n;
                }
            } else {
                for j in 0..cap {
                    let idx = base + j;
                    let fl = self.slot_flags[idx];
                    let present = (fl & SLOT_PRESENT) != 0;
                    let po = poses_off + row * 20;
                    if present {
                        let m = &self.slot_models[idx * 16..idx * 16 + 16];
                        for k in 0..16 {
                            out[po + k] = m[k].to_bits();
                        }
                        let vis = (fl & SLOT_VISIBLE) != 0;
                        let refl = (fl & SLOT_REFLECTED) != 0;
                        if vis || refl {
                            let c = &self.slot_colors[idx * 4..idx * 4 + 4];
                            out[po + 16] = c[0].to_bits();
                            out[po + 17] = c[1].to_bits();
                            out[po + 18] = c[2].to_bits();
                            out[po + 19] = (if vis { c[3] } else { -c[3] }).to_bits();
                        }
                    } else {
                        for k in 0..16 {
                            out[po + k] = IDENTITY_F32[k].to_bits();
                        }
                    }
                    let mo = materials_off + row * 4;
                    let surf = if present {
                        &self.slot_surfaces[idx * 4..idx * 4 + 4]
                    } else {
                        &d.default_surface[..]
                    };
                    out[mo..mo + 4].copy_from_slice(surf);
                    row += 1;
                }
            }
        }

        for w in &mut out[payload_end..total_words] {
            *w = 0xffff_ffff;
        }
        Ok(())
    }
}

// ---- RollerPhases store ----

#[derive(Default)]
pub struct RollerBank {
    speeds: Vec<f64>,
    offsets: Vec<f64>,
    free: Vec<usize>,
    time: f64,
    running: usize,
    dirty: bool,
    version: u32,
}

impl RollerBank {
    pub fn revision(&self) -> u32 {
        self.version
    }

    pub fn allocate(&mut self) -> u32 {
        let row = if let Some(r) = self.free.pop() {
            r
        } else {
            let r = self.speeds.len();
            self.speeds.push(0.0);
            self.offsets.push(0.0);
            r
        };
        self.version = self.version.wrapping_add(1);
        self.dirty = true;
        row as u32
    }

    pub fn release(&mut self, row: usize) {
        if row >= self.speeds.len() {
            return;
        }
        self.reset(row);
        self.free.push(row);
        if self.free.len() == self.speeds.len() {
            self.free.clear();
            self.speeds.clear();
            self.offsets.clear();
            self.dirty = false;
        }
    }

    pub fn drive(&mut self, row: usize, speed: f64, offset: Option<f64>) {
        if row >= self.speeds.len() {
            return;
        }
        let was = self.speeds[row];
        let speed = if speed.is_finite() { speed } else { 0.0 };
        if was == speed && offset.is_none_or(|o| o == self.offsets[row]) {
            return;
        }
        if was == 0.0 && speed != 0.0 {
            self.running += 1;
        } else if was != 0.0 && speed == 0.0 {
            self.running = self.running.saturating_sub(1);
        }
        self.offsets[row] = offset.unwrap_or_else(|| self.angle(row) - self.time * speed);
        self.speeds[row] = speed;
        if offset.is_some() {
            self.dirty = true;
        }
        self.version = self.version.wrapping_add(1);
    }

    pub fn reset(&mut self, row: usize) {
        if row >= self.speeds.len() {
            return;
        }
        if self.speeds[row] != 0.0 {
            self.drive(row, 0.0, None);
        } else {
            self.version = self.version.wrapping_add(1);
        }
        self.offsets[row] = 0.0;
        self.dirty = true;
    }

    pub fn set_time(&mut self, seconds: f64) {
        if self.running != 0 && self.time != seconds {
            self.dirty = true;
        }
        self.time = seconds;
    }

    #[inline]
    pub fn angle(&self, row: usize) -> f64 {
        if row >= self.speeds.len() {
            return 0.0;
        }
        (self.offsets[row] + self.time * self.speeds[row]) % TAU
    }

    #[inline]
    pub fn get(&self, row: usize) -> u32 {
        let a = self.angle(row);
        pair(a.cos() - 1.0, a.sin())
    }

    pub fn snapshot(&self, out: &mut Vec<f64>) {
        out.clear();
        out.reserve(self.speeds.len() * 2);
        for i in 0..self.speeds.len() {
            out.push(self.angle(i));
            out.push(self.speeds[i]);
        }
    }

    pub fn flush(&mut self, rebuild: bool, out: &mut Vec<u32>) -> bool {
        let send = !self.speeds.is_empty() && (self.dirty || rebuild);
        if send {
            out.clear();
            out.reserve(self.speeds.len());
            for i in 0..self.speeds.len() {
                out.push(self.get(i));
            }
        }
        self.dirty = false;
        send
    }
}

#[derive(Default)]
pub struct RollerStore {
    banks: Vec<Option<RollerBank>>,
}

impl RollerStore {
    pub fn create(&mut self) -> u32 {
        if let Some(pos) = self.banks.iter().position(Option::is_none) {
            self.banks[pos] = Some(RollerBank::default());
            return pos as u32;
        }
        let id = self.banks.len() as u32;
        self.banks.push(Some(RollerBank::default()));
        id
    }

    pub fn drop_bank(&mut self, id: u32) {
        if let Some(slot) = self.banks.get_mut(id as usize) {
            *slot = None;
        }
    }

    pub fn get(&self, id: u32) -> Option<&RollerBank> {
        self.banks.get(id as usize)?.as_ref()
    }

    pub fn get_mut(&mut self, id: u32) -> Option<&mut RollerBank> {
        self.banks.get_mut(id as usize)?.as_mut()
    }
}

// ---- DragPoses exact translation detector ----

pub fn drag_translation(base: &[f64], roots: &[f64]) -> Option<[f64; 3]> {
    let n = base.len() / 16;
    if n == 0 || base.len() != n * 16 || roots.len() != base.len() {
        return None;
    }
    let delta = [
        roots[12] - base[12],
        roots[13] - base[13],
        roots[14] - base[14],
    ];
    for i in 0..n {
        let o = i * 16;
        for j in 0..16 {
            let v = base[o + j];
            let want = if (12..15).contains(&j) {
                v + delta[j - 12]
            } else {
                v
            };
            if roots[o + j] != want {
                return None;
            }
        }
    }
    Some(delta)
}

// ---- Sparse BodyPoses gather ----

pub fn gather_body_poses(
    rows: &[u32],
    positions: &[f32],
    quats: &[f32],
    rotate: bool,
    out: &mut Vec<f32>,
) {
    let n = rows.len();
    let total = n * if rotate { 7 } else { 3 };
    out.clear();
    out.resize(total, 0.0);
    for (i, &r) in rows.iter().enumerate() {
        let j = r as usize;
        if j * 3 + 3 <= positions.len() {
            out[i * 3] = positions[j * 3];
            out[i * 3 + 1] = positions[j * 3 + 1];
            out[i * 3 + 2] = positions[j * 3 + 2];
        }
    }
    if rotate {
        let q_off = n * 3;
        for (i, &r) in rows.iter().enumerate() {
            let j = r as usize;
            if j * 4 + 4 <= quats.len() {
                out[q_off + i * 4] = quats[j * 4];
                out[q_off + i * 4 + 1] = quats[j * 4 + 1];
                out[q_off + i * 4 + 2] = quats[j * 4 + 2];
                out[q_off + i * 4 + 3] = quats[j * 4 + 3];
            }
        }
    }
}

// ---- NodeMotion local-axis advance ----

fn trs_slide(axis: [f64; 3], travel: f64) -> [f64; 16] {
    [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        axis[0] * travel, axis[1] * travel, axis[2] * travel, 1.0,
    ]
}

fn trs_spin(axis: [f64; 3], rad: f64) -> [f64; 16] {
    let half = rad * 0.5;
    let s = half.sin();
    let (x, y, z, w) = (axis[0] * s, axis[1] * s, axis[2] * s, half.cos());
    let (x2, y2, z2) = (x + x, y + y, z + z);
    let (xx, xy, xz) = (x * x2, x * y2, x * z2);
    let (yy, yz, zz) = (y * y2, y * z2, z * z2);
    let (wx, wy, wz) = (w * x2, w * y2, w * z2);
    [
        1.0 - (yy + zz), xy + wz, xz - wy, 0.0,
        xy - wz, 1.0 - (xx + zz), yz + wx, 0.0,
        xz + wy, yz - wx, 1.0 - (xx + yy), 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
}

/// Compute `base * motion(travel) * back` for a spin or slide node.
pub fn node_motion_offset(
    base: &[f64; 16],
    back: &[f64; 16],
    axis: [f64; 3],
    is_slide: bool,
    travel: f64,
) -> [f64; 16] {
    let u = unit(axis);
    let motion = if is_slide {
        trs_slide(u, travel)
    } else {
        trs_spin(u, travel)
    };
    let tmp = mul4(base, &motion);
    mul4(&tmp, back)
}

/// Compute fabric strip `(scale_word, offset_word)` and quantized rate matching `src/render/scene/fabric.ts`.
pub fn fabric_strip_words(
    uv: [f64; 4],
    sign: f64,
    distance: f64,
    rate: f64,
    time: f64,
) -> (u32, u32) {
    let base = (sign * uv[1] - distance - rate * time) % 1.0;
    (pair(sign * uv[0], uv[2]), pair(base, uv[3]))
}

pub fn norm3(v: [f64; 3]) -> f64 {
    hypot3(v)
}

pub fn scale3(v: [f64; 3], s: f64) -> [f64; 3] {
    scale(v, s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roller_phases_exact_half_float_words() {
        let mut bank = RollerBank::default();
        let a = bank.allocate() as usize;
        let b = bank.allocate() as usize;
        bank.drive(a, 2.0, None);
        bank.drive(b, -2.0, None);
        bank.set_time(4.125);
        assert_eq!(bank.get(a), 0x3b61_bd8b);
        assert_eq!(bank.get(b), 0xbb61_bd8b);
    }

    #[test]
    fn drag_translation_detects_exact_shift() {
        let mut a = [0.0; 16];
        a[0] = 1.0; a[5] = 1.0; a[10] = 1.0; a[15] = 1.0;
        a[12] = 2.0;
        let mut b = a;
        b[12] = 5.0;
        let mut a2 = a;
        a2[12] = 10.0;
        let mut b2 = b;
        b2[12] = 13.0;
        let base: Vec<f64> = a.into_iter().chain(a2).collect();
        let roots: Vec<f64> = b.into_iter().chain(b2).collect();
        assert_eq!(drag_translation(&base, &roots), Some([3.0, 0.0, 0.0]));
        let mut bad = roots.clone();
        bad[16 + 12] = 14.0;
        assert_eq!(drag_translation(&base, &bad), None);
    }
}
