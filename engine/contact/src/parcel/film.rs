//! Limp film around soft contents. The film resists stretch and folds freely.
//! Facing points keep the thickness of the contents between the two sheets.
//! A fold does not collide with the rest of its own bag.
use super::{Parcel, Storage, Vector, shell::Shell};
use contents::{Columns, Contents};
use std::{collections::BTreeMap, sync::Arc};
use wide::f32x4 as Four;

mod contents;

type Points = [Four; 3];

// Two 8 by 8 sheets that share a rim have the vertex and triangle counts of
// the box shell, so both products fit the same published surface.
const CELLS: usize = 8;

// Compliance for a 2 kg product. It scales with mass, as in the box shell.
const STRETCH: f32 = 0.00001;
// The contents hold their thickness and resist gathering and bending. The
// values are illustrative and are not fitted to a real product.
const THICKNESS: f32 = 0.00003;
const BRACE: f32 = 0.004;
const GATHER: f32 = 0.001;
const BEND: f32 = 0.01;
const AIR: f32 = 0.0001;
// Half thickness of a full bag over its least half width.
const FULL: f32 = 0.7;
pub(super) const DAMPING: f32 = 20.;
/// Contents rub on each other and on the film. This slows any change of shape
/// by a fixed rate in m/s2, so a heap of trembling bags comes to rest. Gravity
/// bends a bag three times as hard.
pub(super) const RUB: f32 = 3.;

pub struct Bag {
    /// Vertices and triangles are replaced by the bag's own mesh.
    pub body: Parcel,
    pub half: [f32; 3],
    /// Thickness of the contents as a fraction of the inflated height.
    pub fill: f32,
}

struct Link {
    a: usize,
    b: usize,
    /// The film is free between the packed and the taut length.
    packed: f32,
    taut: f32,
    /// Compliance of the contents when gathered or bent.
    give: f32,
}

pub(super) struct Sheet {
    half: [f32; 3],
    fill: f32,
    links: Vec<Link>,
    /// Facing points, then braces, and the least distance between each pair.
    pack: Vec<(usize, usize, f32)>,
    facing: usize,
    columns: Columns,
}

#[derive(Clone)]
pub(super) struct Film {
    pub sheet: Arc<Sheet>,
    /// Six times the least and the largest volume. The contents keep their
    /// volume, and the sealed film cannot draw in more air.
    limits: [f32; 2],
    /// The outside at each point after the last solve, scaled by area.
    outside: Vec<Vector>,
    pub contents: Contents,
}

struct Mesh {
    points: Vec<Vector>,
    faces: Vec<[u32; 3]>,
    facing: Vec<(usize, usize)>,
    /// Diagonals through the contents. They keep facing points opposite.
    braces: Vec<(usize, usize)>,
}

fn mesh([hx, hy, hz]: [f32; 3], fill: f32) -> Mesh {
    let hy = hy * fill;
    let mut points = Vec::new();
    let mut facing = Vec::new();
    let mut ids = [[[0; 2]; CELLS + 1]; CELLS + 1];
    for (i, row) in ids.iter_mut().enumerate() {
        for (j, pair) in row.iter_mut().enumerate() {
            let u = 2. * i as f32 / CELLS as f32 - 1.;
            let v = 2. * j as f32 / CELLS as f32 - 1.;
            let y = hy * (1. - u * u * u * u) * (1. - v * v * v * v);
            let n = points.len();
            points.push(Vector::new(u * hx, y, v * hz));
            if y > 0. {
                points.push(Vector::new(u * hx, -y, v * hz));
                facing.push((n, n + 1));
                *pair = [n as u32, n as u32 + 1];
            } else {
                *pair = [n as u32; 2];
            }
        }
    }
    let mut faces = Vec::new();
    for i in 0..CELLS {
        for j in 0..CELLS {
            for (side, flip) in [(0, false), (1, true)] {
                let [a, b, c, d] =
                    [(i, j), (i + 1, j), (i + 1, j + 1), (i, j + 1)].map(|(i, j)| ids[i][j][side]);
                // Diagonals run toward the corners. The other choice puts the
                // same triangle on both sheets at two of them.
                let pair = if (i < CELLS / 2) == (j < CELLS / 2) {
                    [[a, d, c], [a, c, b]]
                } else {
                    [[a, d, b], [b, d, c]]
                };
                faces.extend(pair.map(|[x, y, z]| if flip { [x, z, y] } else { [x, y, z] }));
            }
        }
    }
    let mut braces = Vec::new();
    for i in 1..CELLS {
        for j in 1..CELLS {
            let [a, b] = ids[i][j].map(|k| k as usize);
            for (i, j) in [(i + 1, j), (i, j + 1)] {
                if i < CELLS && j < CELLS {
                    let [c, d] = ids[i][j].map(|k| k as usize);
                    braces.extend([(a, d), (b, c)]);
                }
            }
        }
    }
    Mesh {
        points,
        faces,
        facing,
        braces,
    }
}

impl Sheet {
    fn new(half: [f32; 3], fill: f32, mesh: &Mesh) -> Self {
        let inflated = self::mesh(half, 1.);
        let mut links = Vec::new();
        let mut edges = BTreeMap::new();
        let mut add = |a: u32, b: u32, give| {
            let (a, b) = (a as usize, b as usize);
            links.push(Link {
                a,
                b,
                packed: mesh.points[a].distance(mesh.points[b]),
                taut: inflated.points[a].distance(inflated.points[b]),
                give,
            })
        };
        for &[a, b, c] in &mesh.faces {
            for (x, y, z) in [(a, b, c), (b, c, a), (c, a, b)] {
                if let Some(w) = edges.insert((x.min(y), x.max(y)), z) {
                    add(w, z, BEND);
                } else {
                    add(x, y, GATHER);
                }
            }
        }
        // Points opposite a rim edge face each other. A link there would hold
        // them at the inflated height.
        links.retain(|l| !mesh.facing.contains(&(l.a.min(l.b), l.a.max(l.b))));
        let pack = mesh
            .facing
            .iter()
            .chain(&mesh.braces)
            .map(|&(a, b)| (a, b, mesh.points[a].distance(mesh.points[b])))
            .collect();
        Self {
            half,
            fill,
            links,
            pack,
            facing: mesh.facing.len(),
            columns: Columns::new(mesh),
        }
    }
}

impl Bag {
    /// A bag from the size it has lying flat. Film can only be loose around
    /// contents that are thin for its width. More slack than that lets tall
    /// contents topple inside the bag.
    pub fn lying(body: Parcel, [hx, hy, hz]: [f32; 3], fill: f32) -> Self {
        let full = (hy / fill).min(hy.max(FULL * hx.min(hz)));
        Self {
            body,
            half: [hx, full, hz],
            fill: hy / full,
        }
    }

    pub(super) fn valid(&self) -> bool {
        self.half.iter().all(|h| *h > 0. && h.is_finite()) && self.fill > 0. && self.fill <= 1.
    }

    pub(super) fn build(mut self, previous: Option<&Shell>) -> (Parcel, Film) {
        let mesh = mesh(self.half, self.fill);
        let sheet = previous
            .and_then(|s| s.film.as_ref())
            .filter(|f| f.sheet.half == self.half && f.sheet.fill == self.fill)
            .map(|f| Arc::clone(&f.sheet))
            .unwrap_or_else(|| Arc::new(Sheet::new(self.half, self.fill, &mesh)));
        let film = Film {
            limits: [0.95, 1.2].map(|n| super::shell::volume(&mesh.points, &mesh.faces) * n),
            outside: vec![Vector::ZERO; mesh.points.len()],
            contents: Contents::new(&sheet.columns),
            sheet,
        };
        self.body.vertices = mesh.points;
        self.body.triangles = mesh.faces;
        (self.body, film)
    }
}

impl Film {
    /// Let the contents slide for one step under the gravity they feel.
    pub fn slide(&mut self, points: &[Vector], pull: Vector, dt: f32) {
        let room = 1. / self.sheet.fill;
        self.contents
            .slide(&self.sheet.columns, points, pull, room, dt);
    }

    /// Whether the film's outside at a point looks the same way as a normal.
    pub fn faces_along(&self, point: usize, normal: Vector) -> bool {
        let outside = self.outside[point];
        outside.dot(normal) > 0.3 * outside.length()
    }
}

/// Four bags are solved at once. They share a mesh and an order of
/// constraints, and each lane keeps the lengths of its own bag.
#[derive(Default, Clone)]
pub(super) struct Films {
    points: Vec<Points>,
    gradients: Vec<Points>,
    impulses: Vec<Four>,
    light: Vec<Four>,
}

const ONE: Four = Four::ONE;

impl Films {
    pub fn solve(&mut self, shells: &mut [Shell], w: &Storage, h: f32, pass: usize) {
        // Resting bags take up no lanes.
        let mut live: Vec<_> = shells
            .iter_mut()
            .filter(|s| s.film.is_some() && s.live(w))
            .collect();
        let mut offset = 0;
        for group in live.chunks_mut(4) {
            offset += self.batch(group, offset, h, pass);
        }
    }

    fn batch(&mut self, group: &mut [&mut Shell], offset: usize, h: f32, pass: usize) -> usize {
        // Tail lanes repeat the first bag. Only live lanes are written back.
        let lanes: [&Shell; 4] =
            std::array::from_fn(|lane| &**group.get(lane).unwrap_or(&group[0]));
        let films = lanes.map(|s| s.film.as_ref().unwrap());
        let sheets = films.map(|f| &*f.sheet);
        let [a, b, c, d] = lanes.map(|s| &s.points[..]);
        let p = &mut self.points;
        p.clear();
        p.extend(a.iter().zip(b).zip(c).zip(d).map(|(((a, b), c), d)| {
            [
                Four::from([a.x, b.x, c.x, d.x]),
                Four::from([a.y, b.y, c.y, d.y]),
                Four::from([a.z, b.z, c.z, d.z]),
            ]
        }));
        let (links, pack) = (sheets[0].links.len(), sheets[0].pack.len());
        let used = links + pack + 1;
        if self.impulses.len() < offset + used {
            self.impulses.resize(offset + used, Four::ZERO);
        }
        let impulses = &mut self.impulses[offset..offset + used];
        if pass == 0 {
            impulses.fill(Four::ZERO);
        }
        let scale = 2. / (p.len() as f32 * h * h);
        let (tension, rest) = impulses.split_at_mut(links);
        let (thickness, pressure) = rest.split_at_mut(pack);
        // Bags of one product read a single length for all lanes.
        let even = films.iter().all(|f| f.contents.even());
        let light = &mut self.light;
        light.clear();
        if !even {
            let contents = films.map(|f| &f.contents);
            let or = |v: &[f32], i: usize, level: f32| v.get(i).copied().unwrap_or(level);
            light.extend((0..p.len()).map(|i| Four::from(contents.map(|c| or(&c.light, i, 1.)))));
            let light = |i: usize| light[i];
            stretch(p, sheets, tension, scale, Four::from, light);
            let least =
                |i: usize| [0, 1, 2, 3].map(|n| or(&contents[n].least, i, sheets[n].pack[i].2));
            hold(p, sheets[0], thickness, scale, |i| least(i).into(), light);
        } else if sheets.iter().all(|s| std::ptr::eq(*s, sheets[0])) {
            let wide = |[v]: [f32; 1]| Four::splat(v);
            stretch(p, [sheets[0]], tension, scale, wide, |_| ONE);
            let least = |i: usize| Four::splat(sheets[0].pack[i].2);
            hold(p, sheets[0], thickness, scale, least, |_| ONE);
        } else {
            stretch(p, sheets, tension, scale, Four::from, |_| ONE);
            let least = |i: usize| Four::from(sheets.map(|s| s.pack[i].2));
            hold(p, sheets[0], thickness, scale, least, |_| ONE);
        }
        self.gradients.clear();
        self.gradients.resize(p.len(), [Four::ZERO; 3]);
        let limits = [0, 1].map(|k| Four::from(films.map(|f| f.limits[k])));
        let skin = Arc::clone(&group[0].skin);
        contain(
            p,
            &mut self.gradients,
            light,
            skin.faces(),
            limits,
            &mut pressure[0],
            scale,
        );
        for (lane, s) in group.iter_mut().enumerate() {
            let read = |v: &Points| Vector::from_array(v.map(|x| x.to_array()[lane]));
            for (v, x) in s.points.iter_mut().zip(p.iter()) {
                *v = read(x);
            }
            if pass == super::PASSES - 1 {
                let film = s.film.as_mut().unwrap();
                for (v, x) in film.outside.iter_mut().zip(&self.gradients) {
                    *v = read(x);
                }
            }
        }
        used
    }
}

/// Move two points to the distance that a multiplier asks for.
#[inline(always)]
fn separate(
    p: &mut [Points],
    (a, b): (usize, usize),
    [wa, wb]: [Four; 2],
    impulse: &mut Four,
    next: impl Fn(Four, Four) -> Four,
) {
    let (u, v) = (p[a], p[b]);
    let d: Points = std::array::from_fn(|i| u[i] - v[i]);
    let dist = dot(d, d).sqrt();
    let old = *impulse;
    // Points that coincide have no direction and stay where they are.
    let apart = dist.simd_ge(Four::splat(1e-8));
    let total = apart.select(next(dist, old), old);
    let k = apart.select((total - old) / dist, Four::ZERO);
    p[a] = std::array::from_fn(|i| u[i] + d[i] * k * wa);
    p[b] = std::array::from_fn(|i| v[i] - d[i] * k * wb);
    *impulse = total;
}

fn stretch<const N: usize>(
    p: &mut [Points],
    sheets: [&Sheet; N],
    impulses: &mut [Four],
    scale: f32,
    wide: impl Fn([f32; N]) -> Four,
    light: impl Fn(usize) -> Four,
) {
    let taut_alpha = Four::splat(STRETCH * scale);
    for (i, (l, impulse)) in sheets[0].links.iter().zip(impulses).enumerate() {
        let packed = wide(sheets.map(|s| s.links[i].packed));
        let taut = wide(sheets.map(|s| s.links[i].taut));
        let give = Four::splat(l.give * scale);
        let w = [light(l.a), light(l.b)];
        separate(p, (l.a, l.b), w, impulse, |dist, old| {
            let over = dist.simd_gt(taut);
            let bound = over | dist.simd_lt(packed);
            let length = over.select(taut, packed);
            let alpha = over.select(taut_alpha, give);
            let total = old + (length - dist - alpha * old) / (w[0] + w[1] + alpha);
            bound.select(total, Four::ZERO)
        });
    }
}

fn hold(
    p: &mut [Points],
    sheet: &Sheet,
    impulses: &mut [Four],
    scale: f32,
    least: impl Fn(usize) -> Four,
    light: impl Fn(usize) -> Four,
) {
    for (i, (&(a, b, _), impulse)) in sheet.pack.iter().zip(impulses).enumerate() {
        let least = least(i);
        let give = if i < sheet.facing { THICKNESS } else { BRACE };
        let alpha = Four::splat(give * scale);
        let w = [light(a), light(b)];
        separate(p, (a, b), w, impulse, |dist, old| {
            let total = old + (least - dist - alpha * old) / (w[0] + w[1] + alpha);
            total.simd_gt(Four::ZERO).select(total, Four::ZERO)
        });
    }
}

fn contain(
    p: &mut [Points],
    gradients: &mut [Points],
    light: &[Four],
    faces: &[[u32; 3]],
    [least, most]: [Four; 2],
    impulse: &mut Four,
    scale: f32,
) {
    let mut volume = Four::ZERO;
    for &face in faces {
        let [a, b, c] = face.map(|i| i as usize);
        let x = p[a];
        let u: Points = std::array::from_fn(|i| p[b][i] - x[i]);
        let v: Points = std::array::from_fn(|i| p[c][i] - x[i]);
        let normal = [
            u[1] * v[2] - v[1] * u[2],
            u[2] * v[0] - v[2] * u[0],
            u[0] * v[1] - v[0] * u[1],
        ];
        volume += dot(x, normal);
        for i in [a, b, c] {
            for axis in 0..3 {
                gradients[i][axis] += normal[axis];
            }
        }
    }
    let mut denom = Four::ZERO;
    for (i, &g) in gradients.iter().enumerate() {
        denom += dot(g, g) * light.get(i).copied().unwrap_or(ONE);
    }
    let alpha = Four::splat(AIR) * denom * Four::splat(scale);
    let old = *impulse;
    let solve = |limit: Four| old + (limit - volume - alpha * old) / (denom + alpha);
    let (grow, shrink) = (solve(least), solve(most));
    let total = grow.simd_gt(Four::ZERO).select(grow, Four::ZERO)
        + shrink.simd_lt(Four::ZERO).select(shrink, Four::ZERO);
    let total = denom.simd_gt(Four::splat(1e-12)).select(total, old);
    let change = total - old;
    // Most bags are between their limits.
    if change.simd_ne(Four::ZERO).any() {
        for (i, (v, g)) in p.iter_mut().zip(gradients).enumerate() {
            let change = change * light.get(i).copied().unwrap_or(ONE);
            for axis in 0..3 {
                v[axis] += g[axis] * change;
            }
        }
    }
    *impulse = total;
}

fn dot(a: Points, b: Points) -> Four {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[cfg(test)]
mod tests;
