use super::*;
use oip_rigid::{Contact, MAX_POINTS};

#[derive(Default, Clone, Copy)]
pub(super) struct Face {
    pub normal: Vector,
    pub pieces: [u32; 2],
    pub sites: [Contact; MAX_POINTS],
    pub count: usize,
}

#[derive(Default)]
pub(super) struct Faces {
    raw: Vec<Face>,
    points: Vec<Contact>,
    hull: Vec<Contact>,
}

impl Faces {
    pub fn begin(&mut self) {
        self.raw.clear()
    }

    pub fn add(&mut self, n: Vector, pieces: [u32; 2], hit: Contact) {
        if let Some(last) = self.raw.last_mut()
            && last.pieces == pieces
            && last.count < last.sites.len()
        {
            last.sites[last.count] = hit;
            last.count += 1;
        } else {
            let mut face = Face {
                normal: n,
                pieces,
                count: 1,
                ..Default::default()
            };
            face.sites[0] = hit;
            self.raw.push(face);
        }
    }

    // Only actual contacts participate. An opening remains empty when a
    // tool fits through it. Parallel boards touching the same plate can
    // transmit a single reaction anywhere inside their support polygon.
    pub fn reduce(&mut self) -> &[Face] {
        if self.raw.len() < 2 {
            return &self.raw;
        }
        for i in 0..self.raw.len() {
            let base = self.raw[i];
            if base.count == 0 {
                continue;
            }
            self.points.clear();
            self.points.extend_from_slice(&base.sites[..base.count]);
            let plane = base.normal;
            let first = base.sites[0];
            let same = |face: &Face| {
                face.count > 0
                    && (face.normal - plane).length_squared() < 1e-8
                    && face.sites[..face.count].iter().all(|s| {
                        (s.position - first.position).dot(plane).abs() < 0.0001
                            && (s.gap - first.gap).abs() < 0.0001
                    })
            };
            if !same(&base) {
                continue;
            }
            for other in &self.raw[i + 1..] {
                if same(other) {
                    self.points.extend_from_slice(&other.sites[..other.count]);
                }
            }
            if self.points.len() == base.count {
                continue;
            }
            boundary(&mut self.points, &mut self.hull, plane);
            // Never replace an extreme with an interior point or drop
            // a support edge. Keep the original patches for larger polygons.
            if self.hull.len() > MAX_POINTS {
                continue;
            }
            let mut pieces = base.pieces;
            for other in &mut self.raw[i + 1..] {
                if same(other) {
                    pieces = pieces.min(other.pieces);
                    other.count = 0;
                }
            }
            let merged = &mut self.raw[i];
            merged.pieces = pieces;
            merged.count = self.hull.len();
            merged.sites[..merged.count].copy_from_slice(&self.hull);
        }
        self.raw.retain(|g| g.count > 0);
        &self.raw
    }
}

// Monotone chain in the contact plane. Keep the deepest point in a tie.
fn boundary(pts: &mut [Contact], out: &mut Vec<Contact>, n: Vector) {
    let u = n.any_orthonormal_vector();
    let v = n.cross(u);
    pts.sort_unstable_by(|a, b| {
        a.position
            .dot(u)
            .total_cmp(&b.position.dot(u))
            .then_with(|| a.position.dot(v).total_cmp(&b.position.dot(v)))
            .then_with(|| a.gap.total_cmp(&b.gap))
    });
    out.clear();
    for _ in 0..2 {
        let start = out.len();
        for &p in pts.iter() {
            if out
                .last()
                .is_some_and(|q| q.position.distance_squared(p.position) < 1e-11)
            {
                continue;
            }
            while out.len() >= start + 2 {
                let q = out[out.len() - 2].position;
                let a = out[out.len() - 1].position - q;
                let b = p.position - q;
                if a.cross(b).dot(n) > 8e-6 * b.length() {
                    break;
                }
                out.pop();
            }
            out.push(p);
        }
        if out.len() > start + 1 {
            out.pop();
        }
        pts.reverse();
    }
}
