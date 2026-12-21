//! Built-in procedural primitives (cube, cylinder, box edges, stretch film sleeve).
use crate::{VERTEX_WORDS, pack_mesh};

fn push_quad(
    positions: &mut Vec<f32>,
    normals: &mut Vec<f32>,
    uvs: &mut Vec<f32>,
    indices: &mut Vec<u32>,
    a: [f64; 3],
    b: [f64; 3],
    c: [f64; 3],
    d: [f64; 3],
) {
    let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let cr = [
        ab[1] * ac[2] - ab[2] * ac[1],
        ab[2] * ac[0] - ab[0] * ac[2],
        ab[0] * ac[1] - ab[1] * ac[0],
    ];
    let len = (cr[0] * cr[0] + cr[1] * cr[1] + cr[2] * cr[2]).sqrt();
    let n = if len > 0.0 {
        [(cr[0] / len) as f32, (cr[1] / len) as f32, (cr[2] / len) as f32]
    } else {
        [0.0, 0.0, 0.0]
    };
    let start = (positions.len() / 3) as u32;
    for p in [a, b, c, d] {
        positions.extend_from_slice(&[p[0] as f32, p[1] as f32, p[2] as f32]);
        normals.extend_from_slice(&n);
    }
    uvs.extend_from_slice(&[0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0]);
    indices.extend_from_slice(&[start, start + 1, start + 2, start, start + 2, start + 3]);
}

pub fn cube_mesh(out_vertices: &mut Vec<f32>, out_indices: &mut Vec<u32>) -> ([f32; 3], [f32; 3]) {
    let mut positions = Vec::with_capacity(24 * 3);
    let mut normals = Vec::with_capacity(24 * 3);
    let mut uvs = Vec::with_capacity(24 * 2);
    out_indices.clear();
    for k in 0..3 {
        for sign in [-1.0f64, 1.0] {
            let corner = |a: f64, b: f64| -> [f64; 3] {
                if k == 0 {
                    [sign * 0.5, b, -sign * a]
                } else if k == 1 {
                    [a, sign * 0.5, -sign * b]
                } else {
                    [sign * a, b, sign * 0.5]
                }
            };
            push_quad(
                &mut positions,
                &mut normals,
                &mut uvs,
                out_indices,
                corner(-0.5, -0.5),
                corner(0.5, -0.5),
                corner(0.5, 0.5),
                corner(-0.5, 0.5),
            );
        }
    }
    pack_mesh(&positions, out_indices, &normals, &uvs, &[], &[], 0, out_vertices).unwrap()
}

pub fn cylinder_mesh(
    segments: u32,
    top: f64,
    bottom: f64,
    out_vertices: &mut Vec<f32>,
    out_indices: &mut Vec<u32>,
) -> ([f32; 3], [f32; 3]) {
    let segs = segments.max(3);
    let mut positions = Vec::with_capacity((segs as usize + 1) * 18);
    let mut normals = Vec::with_capacity((segs as usize + 1) * 18);
    let mut uvs = Vec::with_capacity((segs as usize + 1) * 12);
    out_indices.clear();
    let slope = bottom - top;
    for i in 0..=segs {
        let angle = (i as f64) * 2.0 * std::f64::consts::PI / (segs as f64);
        let x = angle.sin();
        let z = angle.cos();
        let len = (x * x + slope * slope + z * z).sqrt();
        let n = [(x / len) as f32, (slope / len) as f32, (z / len) as f32];
        for sign in [-1.0f64, 1.0] {
            let r = if sign < 0.0 { bottom } else { top };
            let px = (x * r) as f32;
            let py = (sign * 0.5) as f32;
            let pz = (z * r) as f32;
            positions.extend_from_slice(&[px, py, pz, px, py, pz, 0.0, py, 0.0]);
            let sy = sign as f32;
            normals.extend_from_slice(&[n[0], n[1], n[2], 0.0, sy, 0.0, 0.0, sy, 0.0]);
            let u0 = (i as f64 / segs as f64) as f32;
            let v0 = ((sign + 1.0) * 0.5) as f32;
            let cu = (x * 0.5 + 0.5) as f32;
            let cv = (z * 0.5 + 0.5) as f32;
            uvs.extend_from_slice(&[u0, v0, cu, cv, 0.5, 0.5]);
        }
        if i < segs {
            let a = i * 6;
            out_indices.extend_from_slice(&[a, a + 6, a + 3, a + 3, a + 6, a + 9]);
            if bottom != 0.0 {
                out_indices.extend_from_slice(&[a + 2, a + 7, a + 1]);
            }
            if top != 0.0 {
                out_indices.extend_from_slice(&[a + 5, a + 4, a + 10]);
            }
        }
    }
    pack_mesh(&positions, out_indices, &normals, &uvs, &[], &[], 0, out_vertices).unwrap()
}

pub fn box_edges_mesh(out_vertices: &mut Vec<f32>, out_indices: &mut Vec<u32>) -> ([f32; 3], [f32; 3]) {
    let mut cube_v = Vec::new();
    let mut cube_i = Vec::new();
    cube_mesh(&mut cube_v, &mut cube_i);
    let mut positions = Vec::with_capacity(12 * 24 * 3);
    out_indices.clear();
    for axis in 0..3 {
        for a in [-0.5f32, 0.5] {
            for b in [-0.5f32, 0.5] {
                let offset = (positions.len() / 3) as u32;
                let mut center = [0.0f32; 3];
                center[(axis + 1) % 3] = a;
                center[(axis + 2) % 3] = b;
                for row in cube_v.chunks_exact(VERTEX_WORDS) {
                    for k in 0..3 {
                        let s = if k == axis { 1.009 } else { 0.009 };
                        positions.push(center[k] + row[k] * s);
                    }
                }
                for &idx in &cube_i {
                    out_indices.push(offset + idx);
                }
            }
        }
    }
    pack_mesh(&positions, out_indices, &[], &[], &[], &[], 0, out_vertices).unwrap()
}

pub fn sleeve_mesh(out_vertices: &mut Vec<f32>, out_indices: &mut Vec<u32>) -> ([f32; 3], [f32; 3]) {
    let mut positions = Vec::with_capacity(16 * 3);
    let mut normals = Vec::with_capacity(16 * 3);
    let mut dummy_uvs = Vec::with_capacity(16 * 2);
    let mut uvs = Vec::with_capacity(16 * 2);
    let mut light_uvs = Vec::with_capacity(16 * 2);
    out_indices.clear();
    let corner = |i: usize, y: f64| -> [f64; 3] {
        [
            if i == 2 || i == 3 { -0.5 } else { 0.5 },
            y,
            if i == 1 || i == 2 { -0.5 } else { 0.5 },
        ]
    };
    for i in 0..4 {
        push_quad(
            &mut positions,
            &mut normals,
            &mut dummy_uvs,
            out_indices,
            corner(i, -0.5),
            corner((i + 1) % 4, -0.5),
            corner((i + 1) % 4, 0.5),
            corner(i, 0.5),
        );
        for along in [0usize, 1, 1, 0] {
            let s = i + along;
            uvs.push((s / 2) as f32);
            uvs.push(((s + 1) / 2) as f32);
            light_uvs.push(along as f32);
            light_uvs.push((1 - (i % 2)) as f32);
        }
    }
    pack_mesh(
        &positions,
        out_indices,
        &normals,
        &uvs,
        &light_uvs,
        &[],
        0,
        out_vertices,
    )
    .unwrap()
}
