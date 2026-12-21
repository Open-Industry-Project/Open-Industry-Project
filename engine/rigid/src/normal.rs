use crate::{Mat3, Vec3};

pub const MAX_POINTS: usize = 12;

// A normal force and two bending moments describe every pressure distribution
// on a plane. Four independent corner constraints have a singular fourth mode.
#[derive(Clone, Copy)]
pub(crate) struct Point {
    pub axis: Vec3,
    pub target: f32,
    pub recovery: f32,
}

impl Point {
    pub const ZERO: Self = Self {
        axis: Vec3::ZERO,
        target: 0.,
        recovery: 0.,
    };
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Polygon {
    index: [u8; MAX_POINTS],
    len: usize,
    area: f32,
}
fn det(a: Vec3, b: Vec3) -> f32 {
    a.y * b.z - a.z * b.y
}

impl Polygon {
    // A clipped face may contain repeated corners and interior samples.
    // Weighting every sample equally would turn a centred pull into a
    // torque. Integrate the contact area as a fan of triangles instead.
    pub fn centroid(self, points: &[Point]) -> (Vec3, f32) {
        if self.len == 0 {
            let mut lo = points[0].axis;
            let mut hi = lo;
            for p in &points[1..] {
                lo = lo.min(p.axis);
                hi = hi.max(p.axis);
            }
            return (((lo + hi) * 0.5).with_x(0.), (hi - lo).length() * 0.5);
        }
        let ids = &self.index[..self.len];
        let first = points[ids[0] as usize].axis;
        let mut a = points[ids[1] as usize].axis - first;
        let mut area = 0.;
        let mut sum = Vec3::ZERO;
        for &id in &ids[2..] {
            let b = points[id as usize].axis - first;
            let w = det(a, b);
            sum += (a + b) * w;
            area += w;
            a = b;
        }
        let mid = if area > 0. {
            first + sum / (3. * area)
        } else {
            first
        };
        let radius = ids
            .iter()
            .map(|&i| (points[i as usize].axis - mid).length())
            .sum::<f32>()
            / self.len as f32;
        (mid.with_x(0.), radius)
    }
    pub fn new(points: &[Point]) -> Self {
        let mut out = Self::default();
        if points.len() < 3 {
            return out;
        }
        let mut first = points[0].axis;
        for p in points {
            if p.axis.y < first.y || p.axis.y == first.y && p.axis.z < first.z {
                first = p.axis;
            }
        }
        let mut point = first;
        // Walk the actual boundary. Coincident and collinear samples
        // must not turn edge contact into face contact.
        for _ in points {
            let mut next = point;
            let mut id = 0;
            for (j, p) in points.iter().enumerate() {
                let a = next - point;
                let b = p.axis - point;
                let turn = det(a, b);
                if turn < 0. || turn == 0. && b.length_squared() > a.length_squared() {
                    next = p.axis;
                    id = j;
                }
            }
            out.index[out.len] = id as u8;
            out.len += 1;
            out.area += det(point, next) * 0.5;
            if next == first {
                if out.len < 3 || out.area <= 1e-10 {
                    return Self::default();
                }
                return out;
            }
            point = next;
        }
        Self::default()
    }
}
/// Response maps an impulse and two moments to speed and two angular speeds.
/// Projecting that result on a point's axis gives its separation speed.
pub(crate) struct Normal {
    pub points: [Point; MAX_POINTS],
    pub count: usize,
    response: Mat3,
    pub polygon: Polygon,
    pub inverse: Mat3,
    pub face: bool,
    pub recover: bool,
}

pub(crate) fn safe_inverse(m: Mat3) -> Mat3 {
    let d = m.determinant();
    if d > 1e-7 * m.x_axis.x * m.y_axis.y * m.z_axis.z {
        let inv = m.inverse();
        if inv.is_finite() {
            return inv;
        }
    }
    Mat3::ZERO
}

impl Normal {
    pub fn new(
        response: Mat3,
        points: [Point; MAX_POINTS],
        count: usize,
        polygon: Polygon,
    ) -> Self {
        Self {
            response,
            polygon,
            inverse: if polygon.len >= 3 {
                safe_inverse(response)
            } else {
                Mat3::ZERO
            },
            face: false,
            recover: points[..count].iter().any(|p| p.recovery > 0.),
            points,
            count,
        }
    }

    pub fn area(&self) -> f32 {
        self.polygon.area
    }

    pub fn contains(&self, load: Vec3) -> bool {
        if load.x <= 0. || self.polygon.len == 0 {
            return false;
        }
        let corners = &self.polygon.index[..self.polygon.len];
        let mut a = self.points[*corners.last().unwrap() as usize].axis;
        for &i in corners {
            let b = self.points[i as usize].axis;
            let edge = b - a;
            let side = det(edge, load - a * load.x);
            if side < -1e-6 * load.x * (edge.y.abs() + edge.z.abs()) {
                return false;
            }
            a = b;
        }
        true
    }

    // Solve for the total reaction. A valid solution has nonnegative pressure,
    // zero residual at loaded points and no inward motion at the rest.
    pub fn solve(&mut self, current: Vec3, previous: Vec3, recovery: bool) -> Vec3 {
        self.face = false;
        let free = current - self.response * previous;
        let ps = &self.points[..self.count];
        let target = |p: Point| if recovery { p.recovery } else { p.target };
        let mut demand = [0.; MAX_POINTS];
        let mut max = 0_f32;
        let mut best = 0;
        for (i, &p) in ps.iter().enumerate() {
            demand[i] = target(p) - free.dot(p.axis);
            if demand[i] > max {
                max = demand[i];
                best = i;
            }
        }
        if max <= 0. {
            return Vec3::ZERO;
        }
        let tol = (1. + max) * 2e-6;
        let valid = |v: Vec3| {
            let response = self.response * v;
            ps.iter()
                .enumerate()
                .all(|(i, p)| response.dot(p.axis) >= demand[i] - tol)
        };

        // A resultant inside a face is a positive combination of at most
        // three corners. Do not assume a winding order from the collision code.
        if self.count >= 3 && self.inverse.x_axis.x > 0. {
            if ps.iter().all(|p| target(*p) == target(ps[0])) {
                let desired = Vec3::X * target(ps[0]) - free;
                let force = self.inverse * desired;
                if self.contains(force) && valid(force) {
                    self.face = true;
                    return force;
                }
            } else {
                for i in 0..ps.len() - 2 {
                    for j in i + 1..ps.len() - 1 {
                        for k in j + 1..ps.len() {
                            let basis = Mat3::from_cols(ps[i].axis, ps[j].axis, ps[k].axis);
                            if basis.determinant().abs() <= 1e-10 {
                                continue;
                            }
                            let inv = basis.inverse();
                            let desired =
                                inv.transpose() * Vec3::new(demand[i], demand[j], demand[k]);
                            let force = self.inverse * desired;
                            if force.x > 0.
                                && (inv * force).min_element() >= -1e-6 * force.x
                                && valid(force)
                            {
                                self.face = true;
                                return force;
                            }
                        }
                    }
                }
            }
        }

        // A tipped carton can bear on a single edge or corner.
        for i in 0..ps.len() {
            let a = ps[i].axis;
            let col = self.response * a;
            let aa = a.dot(col);
            if aa <= 0. {
                continue;
            }
            if demand[i] > 0. {
                let v = a * (demand[i] / aa);
                if valid(v) {
                    return v;
                }
            }
            for j in i + 1..ps.len() {
                let b = ps[j].axis;
                let ab = b.dot(col);
                let bb = b.dot(self.response * b);
                let det = aa * bb - ab * ab;
                if det <= aa * bb * 1e-6 {
                    continue;
                }
                let x = bb * demand[i] - ab * demand[j];
                let y = aa * demand[j] - ab * demand[i];
                if x >= 0. && y >= 0. {
                    let v = (a * x + b * y) / det;
                    if valid(v) {
                        return v;
                    }
                }
            }
        }
        // Nearly coincident corners can lose rank in f32. Project the actual
        // one-sided rows instead of inverting an ill-conditioned matrix.
        let mut reaction = Vec3::ZERO;
        let mut loads = [0.; MAX_POINTS];
        for _ in 0..6 {
            for k in 0..ps.len() {
                let i = (best + k) % ps.len();
                let a = ps[i].axis;
                let mass = a.dot(self.response * a);
                if mass <= 0. {
                    continue;
                }
                let correction = (demand[i] - a.dot(self.response * reaction)) / mass;
                let delta = correction.max(-loads[i]);
                loads[i] += delta;
                reaction += a * delta;
            }
        }
        reaction
    }
}
