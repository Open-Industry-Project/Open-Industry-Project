//! Stretch, shear and enclosed volume constraints for the parcel skin.
use super::{Parcel, Storage, Vector, shell::Shell};
use std::{collections::BTreeMap, sync::Arc};
use wide::f32x4 as Four;

type Points = [Four; 3];

#[derive(PartialEq)]
struct Link {
    a: usize,
    b: usize,
    compliance: f32,
}

/// Different sizes can share a constraint order while keeping their own rest lengths.
pub(super) struct Skin {
    pub rest: Vec<Vector>,
    pattern: Arc<Pattern>,
    lengths: Vec<f32>,
}

struct Pattern {
    faces: Vec<[u32; 3]>,
    links: Vec<Link>,
}

impl Skin {
    pub fn new(rest: Vec<Vector>, faces: Vec<[u32; 3]>, previous: Option<&Skin>) -> Self {
        let mut lengths = Vec::new();
        let mut links = Vec::new();
        let mut edges = BTreeMap::new();
        let mut add = |a: usize, b: usize, compliance: f32| {
            let length = rest[a].distance_squared(rest[b]).sqrt();
            if length > 1e-7 {
                lengths.push(length);
                links.push(Link { a, b, compliance })
            }
        };
        for &[a, b, c] in &faces {
            for (x, y, z) in [(a, b, c), (b, c, a), (c, a, b)] {
                let key = (x.min(y), x.max(y));
                if let Some(w) = edges.insert(key, z) {
                    // Opposite vertices constrain shear and bending across an edge.
                    add(w as usize, z as usize, 0.003);
                } else {
                    add(x as usize, y as usize, 0.0006);
                }
            }
        }
        // Through-thickness ties model the packing inside the sealed skin.
        for (i, &p) in rest.iter().enumerate() {
            for (j, &q) in rest[..i].iter().enumerate() {
                if (p + q).length_squared() < 1e-12 {
                    add(i, j, 0.008)
                }
            }
        }
        let pattern = if let Some(s) = previous.filter(|s| {
            s.rest.len() == rest.len() && s.pattern.faces == faces && s.pattern.links == links
        }) {
            Arc::clone(&s.pattern)
        } else {
            Arc::new(Pattern { faces, links })
        };
        Self {
            rest,
            pattern,
            lengths,
        }
    }

    pub fn faces(&self) -> &[[u32; 3]] {
        &self.pattern.faces
    }

    pub fn matches(&self, spec: &Parcel) -> bool {
        self.pattern.faces == spec.triangles
            && self.rest.len() == spec.vertices.len()
            && self
                .rest
                .iter()
                .zip(&spec.vertices)
                .all(|(a, b)| a.to_array().map(f32::to_bits) == b.to_array().map(f32::to_bits))
    }
}

// One lane per parcel keeps the link order within each shell unchanged.
#[derive(Default, Clone)]
pub(super) struct Elastic {
    points: Vec<Points>,
    gradients: Vec<Points>,
    impulses: Vec<Four>,
}

impl Elastic {
    pub(super) fn solve(&mut self, mut shells: &mut [Shell], w: &Storage, h: f32, first: bool) {
        let mut offset = 0;
        while let Some(head) = shells.first() {
            if !head.live(w) || head.film.is_some() {
                shells = &mut shells[1..];
                continue;
            }
            let count = shells
                .iter()
                .take(4)
                .take_while(|s| {
                    Arc::ptr_eq(&s.skin.pattern, &head.skin.pattern)
                        && s.film.is_none()
                        && s.live(w)
                })
                .count();
            let (group, rest) = shells.split_at_mut(count);
            shells = rest;
            let n = group[0].points.len();
            // XPBD compliance scales with particle mass and squared time.
            let scale = 2. / (n as f32 * h * h);
            let p = &mut self.points;
            p.resize(n, [Four::ZERO; 3]);
            // Tail lanes repeat the first parcel. Only live lanes are scattered.
            let lanes: [&Shell; 4] =
                std::array::from_fn(|lane| group.get(lane).unwrap_or(&group[0]));
            let [a, b, c, d] = lanes.map(|s| &s.points);
            for (i, v) in p.iter_mut().enumerate() {
                let (a, b, c, d) = (a[i], b[i], c[i], d[i]);
                *v = [
                    Four::from([a.x, b.x, c.x, d.x]),
                    Four::from([a.y, b.y, c.y, d.y]),
                    Four::from([a.z, b.z, c.z, d.z]),
                ];
            }
            let links = &group[0].skin.pattern.links;
            let end = offset + links.len() + 1;
            if self.impulses.len() < end {
                self.impulses.resize(end, Four::ZERO)
            }
            let impulses = &mut self.impulses[offset..end];
            offset = end;
            if first {
                impulses.fill(Four::ZERO);
            }
            let lengths = lanes.map(|s| &s.skin.lengths);
            // A repeated product reads one rest length per constraint.
            if lanes.iter().all(|s| Arc::ptr_eq(&s.skin, &group[0].skin)) {
                stretch(p, links, &mut impulses[..links.len()], scale, |i| {
                    Four::splat(lengths[0][i])
                });
            } else {
                stretch(p, links, &mut impulses[..links.len()], scale, |i| {
                    Four::from(lengths.map(|r| r[i]))
                });
            }
            self.gradients.resize(n, [Four::ZERO; 3]);
            let rest = Four::from(lanes.map(|s| s.volume));
            pressure(
                p,
                &mut self.gradients,
                &group[0].skin.pattern.faces,
                rest,
                &mut impulses[links.len()],
                scale,
            );
            for (lane, s) in group.iter_mut().enumerate() {
                for (v, &[x, y, z]) in s.points.iter_mut().zip(p.iter()) {
                    *v = Vector::new(x.to_array()[lane], y.to_array()[lane], z.to_array()[lane]);
                }
            }
        }
    }
}

fn stretch(
    p: &mut [Points],
    links: &[Link],
    impulses: &mut [Four],
    scale: f32,
    length: impl Fn(usize) -> Four,
) {
    for (i, (link, impulse)) in links.iter().zip(impulses).enumerate() {
        let (u, v) = (p[link.a], p[link.b]);
        let x = u[0] - v[0];
        let y = u[1] - v[1];
        let z = u[2] - v[2];
        let dist = (x * x + y * y + z * z).sqrt();
        let alpha = link.compliance * scale;
        let dl = (length(i) - dist - Four::splat(alpha) * *impulse) / Four::splat(2. + alpha);
        // A collapsed edge has no direction. Its correction is masked below.
        let k = dl / dist;
        let delta = [x * k, y * k, z * k];
        let skip = dist.simd_le(Four::splat(1e-8));
        if !skip.any() {
            *impulse += dl;
            p[link.a] = [u[0] + delta[0], u[1] + delta[1], u[2] + delta[2]];
            p[link.b] = [v[0] - delta[0], v[1] - delta[1], v[2] - delta[2]];
            continue;
        }
        *impulse = skip.select(*impulse, *impulse + dl);
        for j in 0..3 {
            p[link.a][j] = skip.select(u[j], u[j] + delta[j]);
            p[link.b][j] = skip.select(v[j], v[j] - delta[j]);
        }
    }
}

fn dot(a: Points, b: Points) -> Four {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn pressure(
    p: &mut [Points],
    gradients: &mut [Points],
    faces: &[[u32; 3]],
    rest: Four,
    impulse: &mut Four,
    scale: f32,
) {
    // Six times the enclosed volume and its derivative at each vertex.
    let mut sum = Four::ZERO;
    gradients.fill([Four::ZERO; 3]);
    for &face in faces {
        let [a, b, c] = face.map(|x| x as usize);
        let x = p[a];
        let y = p[b];
        let z = p[c];
        let [u, v, w] = [y[0] - x[0], y[1] - x[1], y[2] - x[2]];
        let [i, j, k] = [z[0] - x[0], z[1] - x[1], z[2] - x[2]];
        let normal = [v * k - w * j, w * i - u * k, u * j - v * i];
        sum += dot(x, normal);
        for axis in 0..3 {
            gradients[a][axis] += normal[axis];
            gradients[b][axis] += normal[axis];
            gradients[c][axis] += normal[axis];
        }
    }
    let mut denom = Four::ZERO;
    for &g in gradients.iter() {
        denom += dot(g, g)
    }
    let alpha = denom * 0.0004 * scale;
    let dl = (rest - sum - alpha * *impulse) / (denom + alpha);
    let valid = denom.simd_gt(Four::splat(1e-10));
    *impulse = valid.select(*impulse + dl, *impulse);
    for (v, g) in p.iter_mut().zip(gradients) {
        for j in 0..3 {
            v[j] = valid.select(v[j] + g[j] * dl, v[j]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_require_matching_faces_and_links() {
        let vertices = vec![Vector::X, Vector::Y, Vector::Z, -Vector::X];
        let faces = vec![[0, 1, 2], [2, 1, 3]];
        let a = Skin::new(vertices.clone(), faces.clone(), None);
        let b = Skin::new(
            vertices.iter().map(|p| p * 1.5).collect(),
            faces.clone(),
            Some(&a),
        );
        assert!(Arc::ptr_eq(&a.pattern, &b.pattern));
        assert_ne!(a.lengths, b.lengths);
        let c = Skin::new(
            vertices.clone(),
            faces.iter().rev().copied().collect(),
            Some(&a),
        );
        assert!(!Arc::ptr_eq(&a.pattern, &c.pattern));
        // The opposite vertex constraint disappears even though the faces match.
        let mut asymmetric = vertices;
        asymmetric[3].x = -1.25;
        let d = Skin::new(asymmetric, faces, Some(&a));
        assert!(!Arc::ptr_eq(&a.pattern, &d.pattern));
    }
}
