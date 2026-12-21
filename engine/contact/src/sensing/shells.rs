use super::Sensors;
use crate::Factory;

type Ray = [f64; 9];

fn near(ray: &Ray, bounds: &[f64; 6]) -> Option<f64> {
    let mut enter = 0.0;
    let mut leave = ray[6].min(ray[8]);
    for a in 0..3 {
        let o = ray[a] - bounds[a];
        let d = ray[a + 3];
        let h = bounds[a + 3];
        if d.abs() < 1e-9 {
            if o < -h || o > h {
                return None;
            }
        } else {
            let mut lo = (-h - o) / d;
            let mut hi = (h - o) / d;
            if lo > hi {
                core::mem::swap(&mut lo, &mut hi);
            }
            if lo > enter {
                enter = lo;
            }
            if hi < leave {
                leave = hi;
            }
            if enter > leave {
                return None;
            }
        }
    }
    Some(enter)
}

// Two-sided Moller-Trumbore. The first outward crossing indicates that
// the beam started inside, even when the exit lies beyond its range.
fn surface(ray: &Ray, p: &[[f32; 3]], triangles: &[[u32; 3]], in_bounds: bool) -> f64 {
    let [ox, oy, oz, dx, dy, dz, ..] = *ray;
    let mut nearest = f64::INFINITY;
    let mut inside = false;
    for &[a, b, c] in triangles {
        let point = |i: u32| p[i as usize];
        let [x, y, z] = point(a).map(f64::from);
        let [bx, by, bz] = point(b).map(f64::from);
        let [cx, cy, cz] = point(c).map(f64::from);
        let (ex, ey, ez) = (bx - x, by - y, bz - z);
        let (fx, fy, fz) = (cx - x, cy - y, cz - z);
        let (px, py, pz) = (dy * fz - dz * fy, dz * fx - dx * fz, dx * fy - dy * fx);
        let det = ex * px + ey * py + ez * pz;
        if det.abs() < 1e-14 {
            continue;
        }
        let (tx, ty, tz) = (ox - x, oy - y, oz - z);
        let u = (tx * px + ty * py + tz * pz) / det;
        if !(-1e-10..=1.0 + 1e-10).contains(&u) {
            continue;
        }
        let (qx, qy, qz) = (ty * ez - tz * ey, tz * ex - tx * ez, tx * ey - ty * ex);
        let v = (dx * qx + dy * qy + dz * qz) / det;
        if v < -1e-10 || u + v > 1.0 + 1e-10 {
            continue;
        }
        let t = (fx * qx + fy * qy + fz * qz) / det;
        if t >= 0.0 && (t < nearest || (t == nearest && det > 0.0)) {
            nearest = t;
            inside = det < 0.0;
        }
    }
    if in_bounds && inside { 0.0 } else { nearest }
}

fn bounds(points: &[[f32; 3]]) -> [f64; 6] {
    let mut result = [0.; 6];
    for axis in 0..3 {
        let (mut lo, mut hi) = (f32::INFINITY, f32::NEG_INFINITY);
        for point in points {
            lo = lo.min(point[axis]);
            hi = hi.max(point[axis]);
        }
        result[axis] = (f64::from(lo) + f64::from(hi)) * 0.5;
        result[axis + 3] = (f64::from(hi) - f64::from(lo)) * 0.5;
    }
    result
}

impl Sensors {
    // A deformed tip can cross a beam without the body changing cells.
    // Use the published shell and its actual bounds, even for a sleeping root.
    pub(crate) fn cast_shells(&mut self, world: &Factory) {
        if self.shells.is_empty() {
            for (i, shape) in self
                .geometry
                .as_chunks::<4>()
                .0
                .iter()
                .take(self.grid.rows.len())
                .enumerate()
            {
                if shape[3] < 0. {
                    self.shells.push((i as u32, (-1. - shape[3]) as u32));
                }
            }
        }
        let rays = self.rays.as_chunks_mut::<9>().0;
        let mut added = false;
        for &(row, id) in &self.shells {
            let Some((points, faces)) = world.sampled_surface(id) else {
                continue;
            };
            let bounds = bounds(points);
            let row = f64::from(row);
            for ray in &mut *rays {
                let Some(entry) = near(ray, &bounds) else {
                    continue;
                };
                let t = surface(ray, points, faces, entry == 0.);
                if t <= ray[6] && (t < ray[8] || (t == ray[8] && row < ray[7])) {
                    added |= ray[7] < 0.;
                    ray[7] = row;
                    ray[8] = t;
                }
            }
        }
        if added {
            // Preserve the order of reactive wakes. Rigid hits precede rays
            // blocked only by a shell, each in emitter order.
            let mut next = 1;
            let end = self.blocked.len();
            for (i, ray) in rays.iter().enumerate() {
                if next < end && self.blocked[next] as usize == i {
                    next += 1;
                } else if ray[7] >= 0. {
                    self.blocked.push(i as u32);
                }
            }
            self.blocked[0] = (self.blocked.len() - 1) as u32;
        }
    }
}
