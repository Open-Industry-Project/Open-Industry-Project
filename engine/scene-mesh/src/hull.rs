//! Support volume box detection and convex hull face triangulation (`src/render/scene/supports.ts`).
use crate::pack_mesh;
use std::collections::HashSet;

fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn add(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

fn scale(a: [f64; 3], s: f64) -> [f64; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn unit(v: [f64; 3]) -> [f64; 3] {
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if len > 0.0 {
        [v[0] / len, v[1] / len, v[2] / len]
    } else {
        [0.0, 0.0, 0.0]
    }
}

pub enum VolumeKind {
    Empty,
    Box([f64; 16]),
    Mesh { min: [f32; 3], max: [f32; 3] },
}

/// Detect an affine box (returning a 4x4 matrix for unit CUBE) or triangulate a convex hull
/// of `points` into `out_vertices` (11-word packed) and `out_indices`.
pub fn convex_volume(
    points: &[[f64; 3]],
    out_vertices: &mut Vec<f32>,
    out_indices: &mut Vec<u32>,
) -> VolumeKind {
    if points.is_empty() {
        return VolumeKind::Empty;
    }
    if points.len() == 8 {
        let a = points[0];
        let x = sub(points[4], a);
        let y = sub(points[2], a);
        let z = sub(points[1], a);
        let is_box = points.iter().enumerate().all(|(i, p)| {
            (0..3).all(|k| {
                let expected = a[k]
                    + if i & 4 != 0 { x[k] } else { 0.0 }
                    + if i & 2 != 0 { y[k] } else { 0.0 }
                    + if i & 1 != 0 { z[k] } else { 0.0 };
                (p[k] - expected).abs() < 1e-7
            })
        });
        if is_box {
            let c = add(a, scale(add(x, add(y, z)), 0.5));
            return VolumeKind::Box([
                x[0], x[1], x[2], 0.0, y[0], y[1], y[2], 0.0, z[0], z[1], z[2], 0.0, c[0], c[1],
                c[2], 1.0,
            ]);
        }
    }
    out_indices.clear();
    let mut faces: HashSet<Vec<u32>> = HashSet::new();
    let n = points.len();
    for i in 0..n {
        for j in (i + 1)..n {
            for k in (j + 1)..n {
                let edge = sub(points[j], points[i]);
                let normal = unit(cross(edge, sub(points[k], points[i])));
                if dot(normal, normal) == 0.0 {
                    continue;
                }
                let mut above = false;
                let mut below = false;
                let mut face = Vec::new();
                for (v, &p) in points.iter().enumerate() {
                    let d = dot(normal, sub(p, points[i]));
                    if d > 1e-7 {
                        above = true;
                    } else if d < -1e-7 {
                        below = true;
                    }
                    if d.abs() <= 1e-7 {
                        face.push(v as u32);
                    }
                }
                if above == below || face.len() < 3 {
                    continue;
                }
                if !faces.insert(face.clone()) {
                    continue;
                }
                let mut sum = [0.0f64; 3];
                for &v in &face {
                    sum = add(sum, points[v as usize]);
                }
                let center = scale(sum, 1.0 / face.len() as f64);
                let out_n = if above { scale(normal, -1.0) } else { normal };
                let side = cross(out_n, edge);
                face.sort_by(|&l, &r| {
                    let dl = sub(points[l as usize], center);
                    let dr = sub(points[r as usize], center);
                    let al = dot(dl, side).atan2(dot(dl, edge));
                    let ar = dot(dr, side).atan2(dot(dr, edge));
                    al.total_cmp(&ar)
                });
                for q in 2..face.len() {
                    out_indices.push(face[0]);
                    out_indices.push(face[q - 1]);
                    out_indices.push(face[q]);
                }
            }
        }
    }
    if out_indices.is_empty() {
        return VolumeKind::Empty;
    }
    let mut positions = Vec::with_capacity(points.len() * 3);
    for p in points {
        positions.push(p[0] as f32);
        positions.push(p[1] as f32);
        positions.push(p[2] as f32);
    }
    match pack_mesh(&positions, out_indices, &[], &[], &[], &[], 0, out_vertices) {
        Ok((min, max)) => VolumeKind::Mesh { min, max },
        Err(_) => VolumeKind::Empty,
    }
}
