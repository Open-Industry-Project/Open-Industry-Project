//! Logical cargo rows are separate from shapes in the contact solver. A
//! pallet load can have one moving body and dozens of identifiable boxes.
mod shells;

const NONE: u32 = u32::MAX;
const CACHE_SLOTS: usize = 64;

#[derive(Clone, Default)]
struct Query {
    epoch: u64,
    cells: [i32; 4],
    rows: Vec<u32>,
}

#[derive(Clone, Default)]
pub(crate) struct Grid {
    pub rows: Vec<u32>,
    stamps: Vec<f64>,
    heads: Vec<u32>,
    links: Vec<Link>,
    revision: f64,
    rebuilt: f64,
    epoch: u64,
    queries: Vec<Query>,
}

#[derive(Clone, Copy)]
struct Link {
    x: i32,
    z: i32,
    prev: u32,
    next: u32,
}

fn cell(x: f64) -> i32 {
    (x * 0.5).floor().clamp(-1e9, 1e9) as i32
}

fn footprint(x0: f64, z0: f64, x1: f64, z1: f64) -> Option<[i32; 4]> {
    if ![x0, z0, x1, z1].into_iter().all(f64::is_finite) || x0 > x1 || z0 > z1 {
        return None;
    }
    let (a, b, c, d) = (cell(x0), cell(x1), cell(z0), cell(z1));
    ((b - a + 1) as i64 * (d - c + 1) as i64 <= 256).then_some([a, b, c, d])
}

fn hash(x: i32, z: i32) -> usize {
    ((x as u32).wrapping_mul(73856093) ^ (z as u32).wrapping_mul(19349663)) as usize
}

impl Grid {
    fn bucket(&self, x: i32, z: i32) -> usize {
        hash(x, z) & (self.heads.len() - 1)
    }

    pub fn update(&mut self, poses: &[[f32; 7]], revision: f64, changes: Option<&[u32]>) -> bool {
        let n = poses.len();
        self.revision = revision;
        if changes.is_none() {
            self.rebuilt = revision;
            let buckets = 2 * n.max(64).next_power_of_two();
            self.heads.resize(buckets, NONE);
            self.heads.fill(NONE);
            self.stamps.resize(buckets, 0.);
            self.rows.resize(n, 0);
            self.links.clear();
            self.links.resize(
                n,
                Link {
                    x: 0,
                    z: 0,
                    prev: NONE,
                    next: NONE,
                },
            );
        }
        let mut crossed = false;
        for k in (0..changes.map_or(n, |c| c.len())).rev() {
            let i = changes.map_or(k, |c| c[k] as usize);
            let p = poses[i];
            let (x, z) = (cell(p[0] as f64), cell(p[2] as f64));
            if changes.is_some() {
                let old = self.links[i];
                let b = self.bucket(old.x, old.z);
                self.stamps[b] = revision;
                if old.x == x && old.z == z {
                    continue;
                }
                if old.prev == NONE {
                    self.heads[b] = old.next;
                } else {
                    self.links[old.prev as usize].next = old.next;
                }
                if old.next != NONE {
                    self.links[old.next as usize].prev = old.prev;
                }
            }
            crossed = true;
            let b = self.bucket(x, z);
            self.stamps[b] = revision;
            let next = self.heads[b];
            self.links[i] = Link {
                x,
                z,
                prev: NONE,
                next,
            };
            if next != NONE {
                self.links[next as usize].prev = i as u32;
            }
            self.heads[b] = i as u32;
        }
        if crossed || changes.is_none() {
            self.epoch += 1;
        }
        crossed
    }

    /// A pose change inside one cell invalidates ray tests, but its sorted
    /// candidates stay valid until a product crosses a cell boundary.
    pub fn region_revision(&self, x0: f64, z0: f64, x1: f64, z1: f64) -> f64 {
        if self.rebuilt == self.revision {
            return self.revision;
        }
        let Some([a, b, c, d]) = footprint(x0, z0, x1, z1) else {
            return self.revision;
        };
        let mut latest = self.rebuilt;
        for x in a..=b {
            for z in c..=d {
                latest = latest.max(self.stamps[self.bucket(x, z)]);
                if latest == self.revision {
                    return latest;
                }
            }
        }
        latest
    }

    pub fn select(&mut self, x0: f64, z0: f64, x1: f64, z1: f64) -> &mut [u32] {
        let Some(cells) = footprint(x0, z0, x1, z1) else {
            for (i, row) in self.rows.iter_mut().enumerate() {
                *row = i as u32;
            }
            return &mut self.rows;
        };
        self.select_cells(cells)
    }

    /// Host consumers can use a plain scan for an unbounded footprint.
    pub fn candidates(&mut self, x0: f64, z0: f64, x1: f64, z1: f64) -> Option<usize> {
        let cells @ [a, b, c, d] = footprint(x0, z0, x1, z1)?;
        if self.rows.is_empty() {
            return Some(0);
        }
        let span = (b - a) * 7 + (d - c) * 13;
        let slot = (hash(a, c) ^ span as usize) & (CACHE_SLOTS - 1);
        if self.queries.is_empty() {
            self.queries.resize_with(CACHE_SLOTS, Query::default);
        }
        let saved = &self.queries[slot];
        if saved.epoch == self.epoch && saved.cells == cells {
            self.rows[..saved.rows.len()].copy_from_slice(&saved.rows);
            return Some(saved.rows.len());
        }
        let n = self.select_cells(cells).len();
        let saved = &mut self.queries[slot];
        saved.epoch = self.epoch;
        saved.cells = cells;
        saved.rows.clear();
        saved.rows.extend_from_slice(&self.rows[..n]);
        Some(n)
    }

    fn select_cells(&mut self, [a, b, c, d]: [i32; 4]) -> &mut [u32] {
        if self.rows.is_empty() {
            return &mut [];
        }
        let mut count = 0;
        for x in a..=b {
            for z in c..=d {
                let mut row = self.heads[self.bucket(x, z)];
                while row != NONE {
                    let l = self.links[row as usize];
                    if l.x == x && l.z == z {
                        self.rows[count] = row;
                        count += 1;
                    }
                    row = l.next;
                }
            }
        }
        // Tied beams, first-item reads and mark operations use creation order.
        let selected = &mut self.rows[..count];
        selected.sort_unstable();
        selected
    }
}

#[derive(Clone, Default)]
pub(crate) struct Sensors {
    pub grid: Grid,
    pub geometry: Vec<f64>,
    pub rays: Vec<f64>,
    pub shells: Vec<(u32, u32)>,
    pub zone: [f64; 10],
    pub blocked: Vec<u32>,
}

impl Sensors {
    pub fn find_zone(&mut self, p: &[[f32; 7]], refine: bool) -> usize {
        let [x, y, z, hx, hy, hz, c, s, ex, ez] = self.zone;
        let rows = self.grid.select(x - ex, z - ez, x + ex, z + ez);
        if refine {
            return rows.len();
        }
        let mut count = 0;
        for i in 0..rows.len() {
            let v = p[rows[i] as usize];
            if (v[1] as f64) < y - hy || v[1] as f64 > y + hy {
                continue;
            }
            let (dx, dz) = (v[0] as f64 - x, v[2] as f64 - z);
            if (dx * c - dz * s).abs() <= hx && (dx * s + dz * c).abs() <= hz {
                rows[count] = rows[i];
                count += 1;
            }
        }
        count
    }

    pub fn cast(&mut self, p: &[[f32; 7]], radius: f64) {
        let r = radius + 1e-6;
        self.blocked.clear();
        self.blocked.push(0);
        for (i, ray) in self.rays.as_chunks_mut::<9>().0.iter_mut().enumerate() {
            let (x, z) = (ray[0], ray[2]);
            let (ex, ez) = (x + ray[3] * ray[6], z + ray[5] * ray[6]);
            let rows = self
                .grid
                .select(x.min(ex) - r, z.min(ez) - r, x.max(ex) + r, z.max(ez) + r);
            let mut best = f64::INFINITY;
            ray[7] = -1.;
            for &row in rows.iter() {
                let at = 4 * row as usize;
                let pose = p[row as usize];
                let shape = &self.geometry[at..at + 4];
                if shape[3] < 0. {
                    continue;
                }
                let o = [
                    x - pose[0] as f64,
                    ray[1] - pose[1] as f64,
                    z - pose[2] as f64,
                ];
                let d = [ray[3], ray[4], ray[5]];
                let q = [
                    pose[3] as f64,
                    pose[4] as f64,
                    pose[5] as f64,
                    pose[6] as f64,
                ];
                let a = local(o, &q);
                let v = local(d, &q);
                let mut t = intersection(a, v, shape);
                if t > ray[6] || t >= best {
                    continue;
                }
                if shape[3] != 0. {
                    let index = shape[3] as usize;
                    let pieces = &self.geometry[index..];
                    t = f64::INFINITY;
                    for piece in pieces[1..]
                        .as_chunks::<10>()
                        .0
                        .iter()
                        .take(pieces[0] as usize)
                    {
                        let origin = local(
                            [a[0] - piece[0], a[1] - piece[1], a[2] - piece[2]],
                            &piece[3..],
                        );
                        t = t.min(intersection(origin, local(v, &piece[3..]), &piece[7..]));
                    }
                    if t > ray[6] || t >= best {
                        continue;
                    }
                }
                best = t;
                ray[7] = row as f64;
            }
            ray[8] = best;
            if ray[7] >= 0. {
                self.blocked.push(i as u32);
            }
        }
        self.blocked[0] = (self.blocked.len() - 1) as u32;
    }
}

fn local([x, y, z]: [f64; 3], q: &[f64]) -> [f64; 3] {
    let (a, b, c, w) = (-q[0], -q[1], -q[2], q[3]);
    let (u, v, t) = (
        2. * (b * z - c * y),
        2. * (c * x - a * z),
        2. * (a * y - b * x),
    );
    [
        x + w * u + (b * t - c * v),
        y + w * v + (c * u - a * t),
        z + w * t + (a * v - b * u),
    ]
}

fn intersection(o: [f64; 3], d: [f64; 3], half: &[f64]) -> f64 {
    let miss = f64::INFINITY;
    let (mut near, mut far) = (0_f64, miss);
    let cylinder = half[0] < 0.;
    let axes = if cylinder { 1..2 } else { 0..3 };
    for i in axes {
        if d[i].abs() < if cylinder { 1e-12 } else { 1e-9 } {
            if o[i].abs() > half[i] {
                return miss;
            }
        } else {
            let (a, b) = ((-half[i] - o[i]) / d[i], (half[i] - o[i]) / d[i]);
            near = near.max(a.min(b));
            far = far.min(a.max(b));
            if far < near {
                return miss;
            }
        }
    }
    if cylinder {
        let a = d[0] * d[0] + d[2] * d[2];
        let c = o[0] * o[0] + o[2] * o[2] - half[0] * half[0];
        if a < 1e-12 {
            if c > 0. {
                return miss;
            }
        } else {
            let b = o[0] * d[0] + o[2] * d[2];
            let disc = b * b - a * c;
            if disc < 0. {
                return miss;
            }
            let root = disc.sqrt();
            near = near.max((-b - root) / a);
            far = far.min((-b + root) / a);
            if far < near {
                return miss;
            }
        }
    }
    near
}
