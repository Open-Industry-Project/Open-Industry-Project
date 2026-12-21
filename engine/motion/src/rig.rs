//! Parent-first machine poses. A target is read before any aiming turns
//! its parent. Translations and quaternions stay in f64 until publication.

pub type Vector = [f64; 3];
pub type Rotation = [f64; 4];
/// Recompute this link after reading all original target positions.
pub const AIM: u32 = 1;
/// Floor supports remain vertical on inclined machinery.
pub const LEG: u32 = 2;
pub const IDENTITY: Pose = Pose {
    p: [0.; 3],
    q: [0., 0., 0., 1.],
};

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "embedded", derive(bytemuck::Zeroable, bytemuck::Pod))]
#[repr(C)]
pub struct Pose {
    pub p: Vector,
    pub q: Rotation,
}

/// One compiled joint in parent-first order. Row indices use the original
/// link order so a single pose array serves physics, sensors and drawing.
/// Negative parent and target indices mean no parent or target.
#[repr(C)]
#[derive(Clone, Copy)]
#[cfg_attr(feature = "embedded", derive(bytemuck::Zeroable, bytemuck::Pod))]
pub struct Link {
    pub rest: Pose,
    pub axis: Vector,
    /// Zero for fixed links and overrides, negative for slides, otherwise the rotation axis length.
    pub axis_length: f64,
    pub value: f64,
    pub row: u32,
    pub parent: i32,
    pub target: i32,
    pub flags: u32,
    pub up: Vector,
}

#[inline]
fn qmul([x, y, z, w]: Rotation, [a, b, c, d]: Rotation) -> Rotation {
    [
        x * d + w * a + y * c - z * b,
        y * d + w * b + z * a - x * c,
        z * d + w * c + x * b - y * a,
        w * d - x * a - y * b - z * c,
    ]
}

#[inline]
fn rotate(q: Rotation, p: Vector) -> Vector {
    rotate_at(p, q, p)
}

#[inline]
fn rotate_at(origin: Vector, [a, b, c, d]: Rotation, [x, y, z]: Vector) -> Vector {
    let t = 2. * (b * z - c * y);
    let u = 2. * (c * x - a * z);
    let v = 2. * (a * y - b * x);
    [
        origin[0] + d * t + (b * v - c * u),
        origin[1] + d * u + (c * t - a * v),
        origin[2] + d * v + (a * u - b * t),
    ]
}

#[inline]
fn cross([a, b, c]: Vector, [x, y, z]: Vector) -> Vector {
    [b * z - c * y, c * x - a * z, a * y - b * x]
}

#[inline]
// Scaling and compensated addition keep the shortest vector on an aim
// threshold on the same side as its authored value.
fn length([x, y, z]: Vector) -> f64 {
    let m = x.abs().max(y.abs()).max(z.abs());
    if m == 0. {
        return 0.;
    }
    if m.is_infinite() {
        return m;
    }
    let x = x / m;
    let y = y / m;
    let z = z / m;
    let a = x * x;
    let b = y * y;
    let sum = a + b;
    let err = (sum - a) - b;
    libm::sqrt(sum + (z * z - err)) * m
}

fn axes([a, b, c]: Vector, [d, e, f]: Vector, [g, h, i]: Vector) -> Rotation {
    let trace = a + e + i;
    if trace > 0. {
        let s = 0.5 / libm::sqrt(trace + 1.);
        [(f - h) * s, (g - c) * s, (b - d) * s, 0.25 / s]
    } else if a > e && a > i {
        let s = 2. * libm::sqrt(1. + a - e - i);
        [0.25 * s, (d + b) / s, (g + c) / s, (f - h) / s]
    } else if e > i {
        let s = 2. * libm::sqrt(1. + e - a - i);
        [(d + b) / s, 0.25 * s, (h + f) / s, (g - c) / s]
    } else {
        let s = 2. * libm::sqrt(1. + i - a - e);
        [(g + c) / s, (h + f) / s, 0.25 * s, (b - d) / s]
    }
}

pub fn aim(eye: Vector, target: Vector, up: Vector, otherwise: Rotation) -> Rotation {
    let diff = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
    let distance = length(diff);
    if distance >= 1e-3 {
        let z = diff.map(|x| x / distance);
        let right = cross(up, z);
        let span = length(right);
        if span >= 1e-6 {
            let x = right.map(|d| d / span);
            return axes(x, cross(z, x), z);
        }
    }
    otherwise
}

impl Pose {
    /// A joined product adds the body origin before the rotation terms.
    /// Preserve that rounding order, then narrow once to the cargo columns.
    #[cfg(any(not(target_arch = "wasm32"), feature = "embedded"))]
    pub(crate) fn on_body(self, p: [f32; 3], q: [f32; 4]) -> ([f32; 3], [f32; 4]) {
        let q = q.map(f64::from);
        (
            rotate_at(
                std::array::from_fn(|i| f64::from(p[i]) + self.p[i]),
                q,
                self.p,
            )
            .map(|v| v as f32),
            qmul(q, self.q).map(|v| v as f32),
        )
    }

    #[inline]
    pub fn compose(self, local: Self) -> Self {
        let [x, y, z] = rotate(self.q, local.p);
        Self {
            p: [self.p[0] + x, self.p[1] + y, self.p[2] + z],
            q: qmul(self.q, local.q),
        }
    }
}

impl Link {
    #[inline]
    pub fn local(&self) -> Pose {
        let mut result = self.rest;
        if self.axis_length > 0. {
            let a = self.value / 2.;
            let s = libm::sin(a) / self.axis_length;
            let [x, y, z] = self.axis;
            result.q = qmul(result.q, [x * s, y * s, z * s, libm::cos(a)]);
        } else if self.axis_length < 0. {
            let dir = rotate(result.q, self.axis);
            let span = length(dir);
            let span = if span > 0. { span } else { 1. };
            for (p, v) in result.p.iter_mut().zip(dir) {
                *p += v / span * self.value;
            }
        }
        result
    }

    pub fn local_on_incline(&self, incline: f64) -> Pose {
        let mut pose = self.local();
        if incline != 0. && self.parent < 0 && self.flags & LEG == 0 {
            pose.turn(tilt(incline));
        }
        pose
    }
}

fn tilt(incline: f64) -> Rotation {
    let h = incline / 2.;
    let s = libm::sin(h);
    [0. * s, 0. * s, s, libm::cos(h)]
}

impl Pose {
    fn turn(&mut self, q: Rotation) {
        self.p = rotate(q, self.p);
        self.q = qmul(q, self.q);
    }
}

#[inline]
fn parent(r: &Link, out: &[Pose]) -> Pose {
    if r.parent < 0 {
        IDENTITY
    } else {
        out[r.parent as usize]
    }
}

/// Resolve all links, then apply scale, incline and world placement.
/// Provide one scratch vector per link when the rig has aim targets.
pub fn solve(
    plan: &[Link],
    out: &mut [Pose],
    targets: &mut [Vector],
    scale: f64,
    incline: f64,
    root: Option<Pose>,
) {
    for r in plan {
        out[r.row as usize] = parent(r, out).compose(r.local());
    }
    if !targets.is_empty() {
        for r in plan {
            if r.target >= 0 {
                targets[r.row as usize] = out[r.target as usize].p;
            }
        }
        for r in plan {
            if r.flags & AIM == 0 {
                continue;
            }
            let p = parent(r, out);
            let mut pose = p.compose(r.local());
            let i = r.row as usize;
            if r.target >= 0 {
                pose.q = aim(pose.p, targets[i], rotate(p.q, r.up), pose.q);
            }
            out[i] = pose;
        }
    }
    if scale != 1. {
        for pose in &mut *out {
            pose.p = pose.p.map(|x| x * scale);
        }
    }
    if incline != 0. {
        let q = tilt(incline);
        for r in plan {
            if r.flags & LEG == 0 {
                out[r.row as usize].turn(q);
            }
        }
    }
    if let Some(base) = root {
        for pose in out {
            *pose = base.compose(*pose);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(row: u32) -> Link {
        Link {
            rest: IDENTITY,
            axis: [0.; 3],
            axis_length: 0.,
            value: 0.,
            row,
            parent: -1,
            target: -1,
            flags: 0,
            up: [0., 1., 0.],
        }
    }

    fn close(actual: Vector, expected: Vector) {
        for (a, b) in actual.into_iter().zip(expected) {
            assert!((a - b).abs() < 1e-12, "{a} != {b}");
        }
    }

    #[test]
    fn a_slide_follows_the_rotating_joint_in_declaration_order() {
        let mut base = link(1);
        base.axis = [0., 0., 2.];
        base.axis_length = 2.;
        base.value = core::f64::consts::FRAC_PI_2;
        let mut slide = link(0);
        slide.parent = 1;
        slide.axis = [-2., 0., 0.];
        slide.axis_length = -1.;
        slide.value = 0.5;
        let root = Pose {
            p: [10., 1., 0.],
            ..IDENTITY
        };
        let mut out = [IDENTITY; 2];
        solve(&[base, slide], &mut out, &mut [], 3., 0., Some(root));
        close(out[1].p, root.p);
        close(out[0].p, [10., -0.5, 0.]);
        close(slide.local_on_incline(1.).p, [-0.5, 0., 0.]);
        slide.axis_length = 0.;
        slide.rest.p = [0., 0., 1.];
        solve(&[base, slide], &mut out, &mut [], 1., 0., None);
        close(out[0].p, slide.rest.p);
    }

    #[test]
    fn aiming_reads_the_target_before_its_parent_turns() {
        let mut head = link(0);
        head.flags = AIM;
        head.target = 3;
        let mut child = link(1);
        child.parent = 0;
        child.flags = AIM;
        child.rest.p = [0., 0., 2.];
        let mut watcher = link(2);
        watcher.target = 1;
        watcher.flags = AIM;
        let mut stop = link(3);
        stop.rest.p = [1., 0., 0.];
        let mut out = [IDENTITY; 4];
        solve(
            &[head, child, watcher, stop],
            &mut out,
            &mut [[0.; 3]; 4],
            1.,
            0.,
            None,
        );
        close(out[1].p, [2., 0., 0.]);
        assert_eq!(out[2], IDENTITY);
    }
}
