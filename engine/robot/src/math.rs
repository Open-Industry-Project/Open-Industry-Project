pub type V = [f64; 3];
pub type Q = [f64; 4];
pub const X: V = [1., 0., 0.];
pub const Y: V = [0., 1., 0.];
pub const Z: V = [0., 0., 1.];

pub fn add(a: V, b: V) -> V {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
pub fn sub(a: V, b: V) -> V {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
pub fn scale(v: V, k: f64) -> V {
    v.map(|x| x * k)
}
pub fn dot(a: V, b: V) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
pub fn cross([x, y, z]: V, [a, b, c]: V) -> V {
    [y * c - z * b, z * a - x * c, x * b - y * a]
}
pub fn len(a: V) -> f64 {
    dot(a, a).sqrt()
}
pub fn unit(a: V) -> V {
    let l = len(a);
    if l > 0. { a.map(|x| x / l) } else { a }
}
pub fn apply([x, y, z, w]: Q, v: V) -> V {
    let t = scale(cross([x, y, z], v), 2.);
    add(add(v, scale(t, w)), cross([x, y, z], t))
}
pub fn q_unit(q: Q) -> Q {
    let l = q.iter().map(|x| x * x).sum::<f64>().sqrt();
    q.map(|x| x / l)
}
pub fn mix(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

pub fn rotate(v: V, axis: V, angle: f64) -> V {
    let (s, c) = libm::sincos(angle);
    add(
        add(scale(v, c), scale(cross(axis, v), s)),
        scale(axis, dot(axis, v) * (1. - c)),
    )
}
pub fn perpendicular(a: V, spin: Option<V>) -> V {
    spin.filter(|s| dot(*s, a).abs() < 0.9)
        .unwrap_or_else(|| unit(cross(a, if a[0].abs() < 0.9 { X } else { Y })))
}
pub fn turn_toward(a: V, b: V, t: f64, spin: Option<V>) -> V {
    let angle = libm::acos(dot(a, b).clamp(-1., 1.));
    if angle < 1e-9 {
        return b;
    }
    let k = cross(a, b);
    unit(rotate(
        a,
        if len(k) < 1e-6 {
            perpendicular(a, spin)
        } else {
            unit(k)
        },
        angle * t,
    ))
}
