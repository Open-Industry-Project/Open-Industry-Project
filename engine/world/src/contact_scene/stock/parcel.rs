//! The renderer and recordings address vertices in the order of core/parcelMesh.ts.
use crate::cargo::Shell;
use serde_json::{Value, json};
use std::sync::LazyLock;

const GRID: [usize; 3] = [6, 4, 4];
const MOVING: f32 = 1.;
static MESH: LazyLock<Mesh> = LazyLock::new(Mesh::new);

struct Mesh {
    points: Vec<[f64; 3]>,
    triangles: Vec<u32>,
}

impl Mesh {
    fn new() -> Self {
        let [nx, ny, nz] = GRID;
        let mut ids = [[[u32::MAX; GRID[2] + 1]; GRID[1] + 1]; GRID[0] + 1];
        let mut points = Vec::new();
        let mut triangles = Vec::new();
        // Adjacent faces must share vertices and wind outward for shell pressure.
        for axis in 0..3 {
            for side in [0, GRID[axis]] {
                let mut vertex = |u, v| {
                    let [i, j, k] = match axis {
                        0 => [side, u, v],
                        1 => [v, side, u],
                        _ => [u, v, side],
                    };
                    let id = &mut ids[i][j][k];
                    if *id == u32::MAX {
                        *id = points.len() as u32;
                        let x = 2. * i as f64 / nx as f64 - 1.;
                        let y = 2. * j as f64 / ny as f64 - 1.;
                        let z = 2. * k as f64 / nz as f64 - 1.;
                        points.push([
                            x * (1. - 0.05 * (y * y + z * z)),
                            y * (1. - 0.12 * (x * x + z * z)),
                            z * (1. - 0.08 * (x * x + y * y)),
                        ]);
                    }
                    *id
                };
                for i in 0..GRID[(axis + 1) % 3] {
                    for j in 0..GRID[(axis + 2) % 3] {
                        let a = vertex(i, j);
                        let b = vertex(i + 1, j);
                        let c = vertex(i + 1, j + 1);
                        let d = vertex(i, j + 1);
                        triangles.extend(if side == 0 {
                            [a, d, c, a, c, b]
                        } else {
                            [a, b, c, a, c, d]
                        });
                    }
                }
            }
        }
        Self { points, triangles }
    }
}

fn radius([hx, hy, hz]: [f64; 3]) -> f32 {
    (0.003 * libm::cbrt((hx * hy * hz) / (0.3 * 0.15 * 0.2))) as f32
}

fn vertices([hx, hy, hz]: [f64; 3]) -> impl Iterator<Item = f32> {
    MESH.points
        .iter()
        .flat_map(move |&[x, y, z]| [(x * hx) as f32, (y * hy) as f32, (z * hz) as f32])
}

impl Shell {
    pub(crate) fn has_box_topology(&self) -> bool {
        self.vertices.len() == MESH.points.len() * 3 && self.triangles == MESH.triangles
    }

    /// A feed shares the shell topology across releases. Scale the canonical
    /// coordinates before rounding to f32, including after a rigid hold.
    pub(crate) fn resize_box(words: &mut [f32], half: [f64; 3]) {
        words[16] = radius(half);
        for (dst, value) in words[17..].iter_mut().zip(vertices(half)) {
            *dst = value;
        }
    }
}

pub(super) fn bind(spec: &mut Value, half: [f64; 3]) -> Option<Shell> {
    let radius = radius(half);
    if !radius.is_finite() || radius <= 0. {
        return None;
    }
    let shell = Shell {
        layer: MOVING,
        radius,
        vertices: vertices(half).collect(),
        triangles: MESH.triangles.clone(),
    };
    spec["soft"] = true.into();
    spec["shell"] = json!(shell);
    Some(shell)
}

pub(super) fn body(spec: &mut Value, half: [f64; 3]) -> Option<Value> {
    let shell = bind(spec, half)?;
    // Placement writes the world pose after the catalog recipe is configured.
    let words = shell.words(
        [0., 0., 0., 0., 0., 0., 1.],
        [0.; 6],
        spec["mass"].as_f64()? as f32,
        spec["friction"].as_f64()? as f32,
    );
    Some(json!({
        "pieces": 0,
        "parcel": [shell.vertices.len() / 3, shell.triangles.len() / 3],
        "words": bytemuck::cast_slice::<f32, u32>(&words)
    }))
}
