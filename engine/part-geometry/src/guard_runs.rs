//! Guard-run merging: collinear, coplanar, equal-cross-section guard spans that touch
//! end-to-end are merged into one collider owned by the member with the lowest part rank.

use std::collections::HashMap;

const SEAM_TOL: f64 = 0.02;
const PLANE_TOL: f64 = 0.002;
const SECTION_TOL: f64 = 0.002;
const PARALLEL_DOT: f64 = 0.9998;
const GRID_CELL: f64 = 4.0;

#[derive(Clone, Debug)]
pub struct WallInput {
    pub part_rank: u32,
    pub origin: [f64; 3],
    pub axis: [f64; 3],
    pub hy: f64,
    pub hz: f64,
    pub spans: Vec<[f64; 2]>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct WallPatch {
    pub wall_index: usize,
    pub spans: Vec<[f64; 2]>,
}

#[inline]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn hypot3(x: f64, y: f64, z: f64) -> f64 {
    let ax = x.abs();
    let ay = y.abs();
    let az = z.abs();
    let hi = ax.max(ay).max(az);
    if hi == 0.0 {
        return 0.0;
    }
    let rx = ax / hi;
    let ry = ay / hi;
    let rz = az / hi;
    hi * (rx * rx + ry * ry + rz * rz).sqrt()
}

fn same_wall(a: &WallInput, b: &WallInput) -> bool {
    if (a.hy - b.hy).abs() > SECTION_TOL {
        return false;
    }
    if (a.hz - b.hz).abs() > SECTION_TOL {
        return false;
    }
    if dot(a.axis, b.axis).abs() < PARALLEL_DOT {
        return false;
    }
    let d = sub(b.origin, a.origin);
    let along = dot(d, a.axis);
    let px = d[0] - along * a.axis[0];
    let py = d[1] - along * a.axis[1];
    let pz = d[2] - along * a.axis[2];
    hypot3(px, py, pz) <= PLANE_TOL
}

fn projected(w: &WallInput, ref_origin: [f64; 3], axis: [f64; 3]) -> Vec<[f64; 2]> {
    let base = dot(sub(w.origin, ref_origin), axis);
    let flip = if dot(w.axis, axis) < 0.0 { -1.0 } else { 1.0 };
    w.spans
        .iter()
        .map(|&[lo, hi]| {
            let a = base + flip * lo;
            let b = base + flip * hi;
            if a <= b { [a, b] } else { [b, a] }
        })
        .collect()
}

fn spans_touch(a: &[[f64; 2]], b: &[[f64; 2]]) -> bool {
    for &[alo, ahi] in a {
        for &[blo, bhi] in b {
            if blo - ahi <= SEAM_TOL && alo - bhi <= SEAM_TOL {
                return true;
            }
        }
    }
    false
}

fn union_spans(mut ranges: Vec<[f64; 2]>) -> Vec<[f64; 2]> {
    if ranges.len() < 2 {
        return ranges;
    }
    for i in 1..ranges.len() {
        let key = ranges[i];
        let mut j = i;
        while j > 0 && ranges[j - 1][0] > key[0] {
            ranges[j] = ranges[j - 1];
            j -= 1;
        }
        ranges[j] = key;
    }
    let mut out = vec![ranges[0]];
    for &r in ranges.iter().skip(1) {
        let last = out.last_mut().unwrap();
        if r[0] - last[1] <= SEAM_TOL {
            last[1] = last[1].max(r[1]);
        } else {
            out.push(r);
        }
    }
    out
}

fn cells_of(w: &WallInput) -> Vec<(i32, i32)> {
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_z = f64::INFINITY;
    let mut max_z = f64::NEG_INFINITY;
    for &[lo, hi] in &w.spans {
        for t in [lo, hi] {
            let x = w.origin[0] + w.axis[0] * t;
            let z = w.origin[2] + w.axis[2] * t;
            if x < min_x {
                min_x = x;
            }
            if x > max_x {
                max_x = x;
            }
            if z < min_z {
                min_z = z;
            }
            if z > max_z {
                max_z = z;
            }
        }
    }
    if min_x > max_x {
        return Vec::new();
    }
    let c0x = ((min_x - SEAM_TOL) / GRID_CELL).floor() as i32;
    let c1x = ((max_x + SEAM_TOL) / GRID_CELL).floor() as i32;
    let c0z = ((min_z - SEAM_TOL) / GRID_CELL).floor() as i32;
    let c1z = ((max_z + SEAM_TOL) / GRID_CELL).floor() as i32;
    let mut out = Vec::new();
    for cx in c0x..=c1x {
        for cz in c0z..=c1z {
            out.push((cx, cz));
        }
    }
    out
}

fn find(parent: &mut [usize], x: usize) -> usize {
    let mut root = x;
    while parent[root] != root {
        root = parent[root];
    }
    let mut c = x;
    while parent[c] != root {
        let next = parent[c];
        parent[c] = root;
        c = next;
    }
    root
}

/// Merge collinear touching guard walls into connected runs.
/// Returns patches only for walls that belong to a multi-wall run.
pub fn merge_guard_runs(walls: &[WallInput]) -> Vec<WallPatch> {
    if walls.len() < 2 {
        return Vec::new();
    }
    let n = walls.len();
    let mut parent: Vec<usize> = (0..n).collect();
    let wall_cells: Vec<Vec<(i32, i32)>> = walls.iter().map(cells_of).collect();
    let mut buckets: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
    for (i, cells) in wall_cells.iter().enumerate() {
        for &c in cells {
            buckets.entry(c).or_default().push(i);
        }
    }

    let mut stamp = vec![-1_i32; n];
    for i in 0..n {
        let a = &walls[i];
        for &c in &wall_cells[i] {
            if let Some(bucket) = buckets.get(&c) {
                for &j in bucket {
                    if j <= i || stamp[j] == i as i32 {
                        continue;
                    }
                    stamp[j] = i as i32;
                    let b = &walls[j];
                    if a.part_rank == b.part_rank {
                        continue;
                    }
                    if !same_wall(a, b) {
                        continue;
                    }
                    if !spans_touch(
                        &projected(a, a.origin, a.axis),
                        &projected(b, a.origin, a.axis),
                    ) {
                        continue;
                    }
                    let ri = find(&mut parent, i);
                    let rj = find(&mut parent, j);
                    parent[ri] = rj;
                }
            }
        }
    }

    let mut groups: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut order: Vec<usize> = Vec::new();
    for i in 0..n {
        let root = find(&mut parent, i);
        groups
            .entry(root)
            .or_insert_with(|| {
                order.push(root);
                Vec::new()
            })
            .push(i);
    }

    let mut patches = Vec::new();
    for root in order {
        let idxs = &groups[&root];
        if idxs.len() < 2 {
            continue;
        }
        let mut owner_idx = idxs[0];
        for &i in idxs.iter().skip(1) {
            if walls[i].part_rank < walls[owner_idx].part_rank {
                owner_idx = i;
            }
        }
        let owner = &walls[owner_idx];
        let mut all = Vec::new();
        for &i in idxs {
            all.extend(projected(&walls[i], owner.origin, owner.axis));
        }
        patches.push(WallPatch {
            wall_index: owner_idx,
            spans: union_spans(all),
        });
        for &i in idxs {
            if i == owner_idx {
                continue;
            }
            patches.push(WallPatch {
                wall_index: i,
                spans: Vec::new(),
            });
        }
    }
    patches
}
