//! What a bag holds slides downhill inside it and takes its weight along. The
//! contents stand in columns between facing points of the two sheets. A level
//! bag keeps the even spread it was made with.
use super::{CELLS, Mesh, Vector};

/// Columns along each side.
const SIDE: usize = CELLS - 1;
/// Friction of the contents on the film and on themselves. Illustrative.
const FRICTION: f32 = 0.6;
/// Speed of contents that nothing holds back, in m/s. Illustrative.
const SPEED: f32 = 0.5;
/// Share of the mass at the thickest column that can leave it. The solver needs
/// some mass at every point.
const LOOSE: f32 = 0.7;
/// The most that one step takes out of a column.
const GULP: f32 = 0.1;

#[derive(Clone)]
pub(in super::super) struct Contents {
    /// Fill of each column over its share when level.
    columns: Vec<f32>,
    /// Inverse mass of each point over that of the mean point. Empty when even.
    pub light: Vec<f32>,
    /// The least length of each pair in the sheet's pack. Empty when even.
    pub least: Vec<f32>,
}

/// The columns of a mesh and the pairs between them.
pub(in super::super) struct Columns {
    facing: Vec<(usize, usize)>,
    height: Vec<f32>,
    /// Columns beside each other, as in the order of the braces.
    beside: Vec<(usize, usize)>,
    /// Square of the level distance that each brace spans.
    span: Vec<f32>,
    most: f32,
}

impl Columns {
    pub(super) fn new(mesh: &Mesh) -> Self {
        let height: Vec<_> = mesh
            .facing
            .iter()
            .map(|&(a, b)| mesh.points[a].distance(mesh.points[b]))
            .collect();
        let mut beside = Vec::new();
        for i in 0..SIDE {
            for j in 0..SIDE {
                let k = i * SIDE + j;
                if i + 1 < SIDE {
                    beside.push((k, k + SIDE));
                }
                if j + 1 < SIDE {
                    beside.push((k, k + 1));
                }
            }
        }
        let span = beside
            .iter()
            .map(|&(k, l)| {
                let across = mesh.points[mesh.facing[k].0] - mesh.points[mesh.facing[l].0];
                across.x * across.x + across.z * across.z
            })
            .collect();
        let most = height.iter().copied().fold(0., f32::max);
        Self {
            facing: mesh.facing.clone(),
            height,
            beside,
            span,
            most,
        }
    }
}

impl Contents {
    pub fn new(columns: &Columns) -> Self {
        Self {
            columns: vec![1.; columns.height.len()],
            light: Vec::new(),
            least: Vec::new(),
        }
    }

    pub fn even(&self) -> bool {
        self.light.is_empty()
    }

    /// Slide for one step. `pull` is gravity as the contents feel it, over
    /// standard gravity, so a falling bag keeps its spread. A column holds at
    /// most `room` times its level share.
    pub fn slide(&mut self, c: &Columns, points: &[Vector], pull: Vector, room: f32, dt: f32) {
        let strength = pull.length_squared();
        let mut moved = false;
        for &(k, l) in &c.beside {
            let middle = |k: usize| {
                let (a, b) = c.facing[k];
                (points[a] + points[b]) * 0.5
            };
            let along = middle(l) - middle(k);
            let length = along.length();
            if length < 1e-6 {
                continue;
            }
            let drive = pull.dot(along) / length;
            let hold = FRICTION * (strength - drive * drive).max(0.).sqrt();
            let excess = drive.abs() - hold;
            if excess <= 0. {
                continue;
            }
            let (from, to) = if drive > 0. { (k, l) } else { (l, k) };
            let share = (SPEED * excess * dt / length).min(GULP);
            let space = ((room - self.columns[to]) * c.height[to]).max(0.);
            let amount = (self.columns[from] * c.height[from] * share).min(space);
            if amount <= 1e-9 {
                continue;
            }
            self.columns[from] -= amount / c.height[from];
            self.columns[to] += amount / c.height[to];
            moved = true;
        }
        if moved {
            self.spread(c, points.len());
        }
    }

    fn spread(&mut self, c: &Columns, points: usize) {
        self.light.resize(points, 1.);
        self.least.clear();
        let height = |k: usize| self.columns[k] * c.height[k];
        let density = LOOSE / c.most;
        for (k, &(a, b)) in c.facing.iter().enumerate() {
            let mass = 1. + density * (height(k) - c.height[k]);
            self.light[a] = 1. / mass;
            self.light[b] = 1. / mass;
            self.least.push(height(k));
        }
        for (&(k, l), &span) in c.beside.iter().zip(&c.span) {
            let rise = (height(k) + height(l)) * 0.5;
            let length = (span + rise * rise).sqrt();
            self.least.extend([length; 2]);
        }
    }
}
