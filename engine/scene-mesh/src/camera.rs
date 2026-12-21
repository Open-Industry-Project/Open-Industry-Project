//! 3D camera projection, sunlight matrix, ray-plane intersection, wheel homothety zoom,
//! framing pose easing, axis view direction, and building wall auto-hide.

pub const MAX_POLAR: f64 = std::f64::consts::FRAC_PI_2 - 0.05;
const MIN_PIVOT_DISTANCE: f64 = 0.3;
const MIN_TARGET_DISTANCE: f64 = 0.2;
const WALL_SHOW_HYSTERESIS: f64 = 3.0;

#[inline]
pub fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub fn add(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub fn scale(a: [f64; 3], s: f64) -> [f64; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
pub fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub fn hypot3(v: [f64; 3]) -> f64 {
    v[0].hypot(v[1]).hypot(v[2])
}

#[inline]
pub fn unit(v: [f64; 3]) -> [f64; 3] {
    let l = hypot3(v);
    if l > 0.0 {
        [v[0] / l, v[1] / l, v[2] / l]
    } else {
        [0.0, 0.0, 0.0]
    }
}

pub fn mul4(a: &[f64; 16], b: &[f64; 16]) -> [f64; 16] {
    let mut out = [0.0f64; 16];
    for c in 0..4 {
        for r in 0..4 {
            out[c * 4 + r] = a[r] * b[c * 4]
                + a[4 + r] * b[c * 4 + 1]
                + a[8 + r] * b[c * 4 + 2]
                + a[12 + r] * b[c * 4 + 3];
        }
    }
    out
}

pub fn look(eye: [f64; 3], target: [f64; 3], vertical: [f64; 3]) -> ([f64; 3], [f64; 3], [f64; 3], [f64; 16]) {
    let forward = unit(sub(target, eye));
    let side = cross(forward, vertical);
    let right = if dot(side, side) < 1e-12 {
        [1.0, 0.0, 0.0]
    } else {
        unit(side)
    };
    let up = cross(right, forward);
    let view = [
        right[0], up[0], -forward[0], 0.0,
        right[1], up[1], -forward[1], 0.0,
        right[2], up[2], -forward[2], 0.0,
        -dot(right, eye), -dot(up, eye), dot(forward, eye), 1.0,
    ];
    (forward, right, up, view)
}

pub fn orthographic_depth(width: f64, height: f64, zero: f64, one: f64) -> [f64; 16] {
    let span = zero - one;
    [
        2.0 / width, 0.0, 0.0, 0.0,
        0.0, 2.0 / height, 0.0, 0.0,
        0.0, 0.0, 1.0 / span, 0.0,
        0.0, 0.0, zero / span, 1.0,
    ]
}

fn perspective(tan: f64, aspect: f64, near: f64, far: f64) -> [f64; 16] {
    let depth = near / (far - near);
    [
        1.0 / (tan * aspect), 0.0, 0.0, 0.0,
        0.0, 1.0 / tan, 0.0, 0.0,
        0.0, 0.0, depth, -1.0,
        0.0, 0.0, far * depth, 0.0,
    ]
}

/// Build projection basis and combined view-projection matrix.
/// Returns 28 f64s: right[3], up[3], forward[3], distance, near, tan, matrix[16].
#[allow(clippy::too_many_arguments)]
pub fn build_projection(
    eye: [f64; 3],
    target: [f64; 3],
    vertical: [f64; 3],
    ortho: bool,
    width: f64,
    height: f64,
    fov: f64,
    near_opt: Option<f64>,
    far: f64,
) -> [f64; 28] {
    let (forward, right, up, view) = look(eye, target, vertical);
    let distance = hypot3(sub(target, eye)).max(0.0001);
    let near = near_opt.unwrap_or_else(|| (distance * 0.05).max(0.001).min(0.1));
    let tan = (fov * std::f64::consts::PI / 360.0).tan();
    let h = 2.0 * tan * distance;
    let aspect = width / height;
    let proj = if ortho {
        orthographic_depth(h * aspect, h, far, near)
    } else {
        perspective(tan, aspect, near, far)
    };
    let m = mul4(&proj, &view);
    let mut out = [0.0f64; 28];
    out[0..3].copy_from_slice(&right);
    out[3..6].copy_from_slice(&up);
    out[6..9].copy_from_slice(&forward);
    out[9] = distance;
    out[10] = near;
    out[11] = tan;
    out[12..28].copy_from_slice(&m);
    out
}

pub fn sunlight_matrix(center: [f64; 3], radius: f64) -> [f64; 16] {
    let eye = add(center, scale([-0.242, 0.94, 0.242], 2.0 * radius));
    let (_, _, _, view) = look(eye, center, [0.0, 1.0, 0.0]);
    let proj = orthographic_depth(2.0 * radius, 2.0 * radius, 0.01, 4.0 * radius);
    mul4(&proj, &view)
}

pub fn ray_plane(
    origin: [f64; 3],
    direction: [f64; 3],
    point: [f64; 3],
    normal: [f64; 3],
    allow_behind: bool,
) -> Option<[f64; 3]> {
    let d = dot(direction, normal);
    if d.abs() < 1e-9 {
        return None;
    }
    let dist = dot(sub(point, origin), normal) / d;
    if !allow_behind && dist < 0.0 {
        None
    } else {
        Some(add(origin, scale(direction, dist)))
    }
}

pub fn zoom_at(
    mut eye: [f64; 3],
    mut target: [f64; 3],
    pivot: [f64; 3],
    log_scale: f64,
    ortho: bool,
    max_distance: f64,
    floor_y: Option<f64>,
) -> ([f64; 3], [f64; 3], f64) {
    let distance = hypot3(sub(target, eye));
    if log_scale == 0.0 || distance == 0.0 {
        return (eye, target, 0.0);
    }
    let forward = scale(sub(target, eye), 1.0 / distance);
    if ortho {
        let shift = scale(forward, dot(sub(pivot, eye), forward) - distance);
        eye = add(eye, shift);
        target = add(target, shift);
    }
    let reach = hypot3(sub(eye, pivot));
    let mut s = log_scale.exp();
    if s < 1.0 {
        let denom = if ortho { distance } else { reach };
        s = s.max((MIN_PIVOT_DISTANCE / denom).min(1.0));
    } else {
        s = s.min((max_distance / distance.max(reach)).max(1.0));
    }
    if s == 1.0 {
        return (eye, target, 0.0);
    }
    eye = add(pivot, scale(sub(eye, pivot), s));
    if ortho {
        target = add(pivot, scale(sub(target, pivot), s));
    } else {
        let mut d = distance * s;
        let depth = dot(sub(pivot, eye), forward);
        if s < 1.0 {
            d = d.max(depth);
        }
        if let Some(floor) = floor_y
            && s > 1.0
            && forward[1] < 0.0
            && eye[1] > floor
        {
            d = d.min((eye[1] - floor) / -forward[1]);
        }
        target = add(eye, scale(forward, d.max(MIN_TARGET_DISTANCE)));
    }
    (eye, target, s.ln())
}

pub fn spherical(theta: f64, phi: f64) -> [f64; 3] {
    let s = phi.sin();
    [theta.sin() * s, phi.cos(), theta.cos() * s]
}

pub fn angles(v: [f64; 3]) -> (f64, f64) {
    (v[0].atan2(v[2]), v[1].clamp(-1.0, 1.0).acos())
}

pub fn axis_view_dir(dir: [f64; 3]) -> Option<[f64; 3]> {
    let (theta, phi) = angles(unit(dir));
    if phi > MAX_POLAR + 0.1 {
        None
    } else {
        Some(spherical(theta, phi.min(MAX_POLAR)))
    }
}

pub fn ease_pose(
    from_forward: [f64; 3],
    from_target: [f64; 3],
    from_dist: f64,
    to_forward: [f64; 3],
    to_target: [f64; 3],
    to_dist: f64,
    t: f64,
) -> ([f64; 3], [f64; 3]) {
    let k = t * t * (3.0 - 2.0 * t);
    let (mut a_theta, a_phi) = angles(scale(from_forward, -1.0));
    let (mut b_theta, b_phi) = angles(scale(to_forward, -1.0));
    if a_phi < 1e-5 {
        a_theta = b_theta;
    }
    if b_phi < 1e-5 {
        b_theta = a_theta;
    }
    let turn = (b_theta - a_theta).sin().atan2((b_theta - a_theta).cos());
    let axis = spherical(a_theta + turn * k, a_phi + k * (b_phi - a_phi));
    let target = add(scale(from_target, 1.0 - k), scale(to_target, k));
    let eye = add(target, scale(axis, from_dist * (1.0 - k) + to_dist * k));
    (eye, target)
}

/// Bitmask: bit 0=nz, bit 1=pz, bit 2=nx, bit 3=px.
pub fn wall_auto_hide(lx: f64, lz: f64, hx: f64, hz: f64, was_hidden: bool, ortho: bool) -> u32 {
    let ox = lx.abs() - hx;
    let oz = lz.abs() - hz;
    if ox <= 0.0 && oz <= 0.0 {
        return 0;
    }
    if !ortho {
        let outside = ox.max(0.0).hypot(oz.max(0.0));
        let band = hx.max(hz);
        if outside >= band + if was_hidden { WALL_SHOW_HYSTERESIS } else { 0.0 } {
            return 0;
        }
    }
    u32::from(lz < -hz)
        | (u32::from(lz > hz) << 1)
        | (u32::from(lx < -hx) << 2)
        | (u32::from(lx > hx) << 3)
}
