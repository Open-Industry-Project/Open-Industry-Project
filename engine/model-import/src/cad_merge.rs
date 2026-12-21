//! STEP and USD geometry processing: axis rotation, small-part filtering, origin
//! centering, colour/material group merging, and min/max bounding boxes.
use std::collections::HashMap;

const COLOUR_STEP: f64 = 1.0 / 64.0;

pub struct StepInput<'a> {
    pub index: usize,
    pub colour: [f32; 3],
    pub pos: &'a [f32],
    pub nrm: &'a [f32],
    pub idx: &'a [u32],
}

pub struct StepGroup {
    pub source_index: usize,
    pub colour: [f32; 3],
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
    pub idx: Vec<u32>,
    pub min: [f32; 3],
    pub max: [f32; 3],
}

pub struct StepOutput {
    pub skipped: u32,
    pub size: [f64; 3],
    pub groups: Vec<StepGroup>,
}

fn round_js(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

pub fn process_step(
    solids: &[StepInput<'_>],
    min_part_mm: f64,
    merge_by_colour: bool,
    z_up: bool,
) -> StepOutput {
    let min_diag = min_part_mm / 1000.0;
    struct Piece {
        source_index: usize,
        colour: [f32; 3],
        pos: Vec<f32>,
        nrm: Vec<f32>,
        idx: Vec<u32>,
    }

    let mut pieces: Vec<Piece> = Vec::with_capacity(solids.len());
    let mut skipped = 0u32;

    for s in solids {
        if s.pos.len() < 9 || s.idx.len() < 3 {
            continue;
        }
        let mut pos = vec![0.0f32; s.pos.len()];
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for i in (0..s.pos.len()).step_by(3) {
            let x = s.pos[i];
            let y = if z_up { s.pos[i + 2] } else { s.pos[i + 1] };
            let z = if z_up { -s.pos[i + 1] } else { s.pos[i + 2] };
            pos[i] = x;
            pos[i + 1] = y;
            pos[i + 2] = z;
            let pts = [f64::from(x), f64::from(y), f64::from(z)];
            for k in 0..3 {
                lo[k] = lo[k].min(pts[k]);
                hi[k] = hi[k].max(pts[k]);
            }
        }
        let dx = hi[0] - lo[0];
        let dy = hi[1] - lo[1];
        let dz = hi[2] - lo[2];
        if (dx * dx + dy * dy + dz * dz).sqrt() < min_diag {
            skipped += 1;
            continue;
        }
        let mut nrm = Vec::new();
        if s.nrm.len() == s.pos.len() {
            nrm.resize(s.nrm.len(), 0.0);
            for i in (0..s.nrm.len()).step_by(3) {
                nrm[i] = s.nrm[i];
                nrm[i + 1] = if z_up { s.nrm[i + 2] } else { s.nrm[i + 1] };
                nrm[i + 2] = if z_up { -s.nrm[i + 1] } else { s.nrm[i + 2] };
            }
        }
        pieces.push(Piece {
            source_index: s.index,
            colour: s.colour,
            pos,
            nrm,
            idx: s.idx.to_vec(),
        });
    }

    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for p in &pieces {
        for tri in p.pos.chunks_exact(3) {
            for k in 0..3 {
                lo[k] = lo[k].min(f64::from(tri[k]));
                hi[k] = hi[k].max(f64::from(tri[k]));
            }
        }
    }
    let shift = if pieces.is_empty() {
        [0.0; 3]
    } else {
        [-(lo[0] + hi[0]) * 0.5, -lo[1], -(lo[2] + hi[2]) * 0.5]
    };
    let size = if pieces.is_empty() {
        [0.0; 3]
    } else {
        [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]]
    };

    for p in &mut pieces {
        for v in p.pos.chunks_exact_mut(3) {
            v[0] = (f64::from(v[0]) + shift[0]) as f32;
            v[1] = (f64::from(v[1]) + shift[1]) as f32;
            v[2] = (f64::from(v[2]) + shift[2]) as f32;
        }
    }

    let compute_minmax = |pos: &[f32]| -> ([f32; 3], [f32; 3]) {
        let mut mn = [f32::INFINITY; 3];
        let mut mx = [f32::NEG_INFINITY; 3];
        for v in pos.chunks_exact(3) {
            for k in 0..3 {
                mn[k] = mn[k].min(v[k]);
                mx[k] = mx[k].max(v[k]);
            }
        }
        (mn, mx)
    };

    let groups: Vec<StepGroup> = if !merge_by_colour {
        pieces
            .into_iter()
            .map(|p| {
                let (min, max) = compute_minmax(&p.pos);
                StepGroup {
                    source_index: p.source_index,
                    colour: p.colour,
                    pos: p.pos,
                    nrm: p.nrm,
                    idx: p.idx,
                    min,
                    max,
                }
            })
            .collect()
    } else {
        let mut order: Vec<[i64; 3]> = Vec::new();
        let mut buckets: HashMap<[i64; 3], Vec<usize>> = HashMap::new();
        for (pi, p) in pieces.iter().enumerate() {
            let key = [
                round_js(f64::from(p.colour[0]) / COLOUR_STEP),
                round_js(f64::from(p.colour[1]) / COLOUR_STEP),
                round_js(f64::from(p.colour[2]) / COLOUR_STEP),
            ];
            let entry = buckets.entry(key).or_insert_with(|| {
                order.push(key);
                Vec::new()
            });
            entry.push(pi);
        }
        order
            .into_iter()
            .map(|key| {
                let ids = &buckets[&key];
                let first = &pieces[ids[0]];
                let total_v: usize = ids.iter().map(|&i| pieces[i].pos.len()).sum();
                let total_i: usize = ids.iter().map(|&i| pieces[i].idx.len()).sum();
                let keep_nrm = ids.iter().all(|&i| !pieces[i].nrm.is_empty());
                let mut pos = Vec::with_capacity(total_v);
                let mut nrm = if keep_nrm {
                    Vec::with_capacity(total_v)
                } else {
                    Vec::new()
                };
                let mut idx = Vec::with_capacity(total_i);
                for &i in ids {
                    let base = (pos.len() / 3) as u32;
                    pos.extend_from_slice(&pieces[i].pos);
                    if keep_nrm {
                        nrm.extend_from_slice(&pieces[i].nrm);
                    }
                    for &id in &pieces[i].idx {
                        idx.push(id + base);
                    }
                }
                let (min, max) = compute_minmax(&pos);
                StepGroup {
                    source_index: first.source_index,
                    colour: first.colour,
                    pos,
                    nrm,
                    idx,
                    min,
                    max,
                }
            })
            .collect()
    };

    StepOutput {
        skipped,
        size,
        groups,
    }
}

pub struct MergedUsdGroup {
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
    pub uv: Vec<f32>,
    pub idx: Vec<u32>,
    pub min: [f32; 3],
    pub max: [f32; 3],
}

/// Shift and merge a list of USD pieces sharing a material into one primitive buffer.
pub fn merge_usd_group(
    pieces: &[(&[f32], &[f32], &[f32], &[u32])],
    shift: [f64; 3],
) -> MergedUsdGroup {
    let total_verts: usize = pieces.iter().map(|p| p.0.len() / 3).sum();
    let total_idx: usize = pieces.iter().map(|p| p.3.len()).sum();
    let keep_nrm = !pieces.is_empty() && pieces.iter().all(|p| p.1.len() == p.0.len());
    let keep_uv = pieces.iter().any(|p| p.2.len() * 3 == p.0.len() * 2 && !p.2.is_empty());

    let mut pos = Vec::with_capacity(total_verts * 3);
    let mut nrm = if keep_nrm {
        Vec::with_capacity(total_verts * 3)
    } else {
        Vec::new()
    };
    let mut uv = if keep_uv {
        vec![0.0f32; total_verts * 2]
    } else {
        Vec::new()
    };
    let mut idx = Vec::with_capacity(total_idx);
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    let mut base = 0u32;

    for &(p_pos, p_nrm, p_uv, p_idx) in pieces {
        let nv = p_pos.len() / 3;
        for j in 0..nv {
            let x = (f64::from(p_pos[3 * j]) + shift[0]) as f32;
            let y = (f64::from(p_pos[3 * j + 1]) + shift[1]) as f32;
            let z = (f64::from(p_pos[3 * j + 2]) + shift[2]) as f32;
            pos.extend_from_slice(&[x, y, z]);
            min[0] = min[0].min(x);
            min[1] = min[1].min(y);
            min[2] = min[2].min(z);
            max[0] = max[0].max(x);
            max[1] = max[1].max(y);
            max[2] = max[2].max(z);
        }
        if keep_nrm {
            nrm.extend_from_slice(p_nrm);
        }
        if keep_uv && p_uv.len() == nv * 2 {
            let dst_start = (base as usize) * 2;
            uv[dst_start..dst_start + p_uv.len()].copy_from_slice(p_uv);
        }
        for &id in p_idx {
            idx.push(id + base);
        }
        base += nv as u32;
    }

    MergedUsdGroup {
        pos,
        nrm,
        uv,
        idx,
        min,
        max,
    }
}
