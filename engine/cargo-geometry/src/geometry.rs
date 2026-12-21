pub type V = [f64; 3];
pub type Q = [f64; 4];

#[derive(Clone, Copy)]
pub struct Pose {
    pub p: V,
    pub q: Q,
}

#[derive(Clone, Copy)]
pub struct Bounds {
    pub lo: V,
    pub hi: V,
}

pub fn vec(d: &[f64]) -> V {
    [d[0], d[1], d[2]]
}

pub fn quat(d: &[f64]) -> Q {
    [d[0], d[1], d[2], d[3]]
}

pub fn add(a: V, b: V) -> V {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

pub fn sub(a: V, b: V) -> V {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

pub fn norm2([x, y, z]: V) -> f64 {
    x * x + y * y + z * z
}

pub fn conj([x, y, z, w]: Q) -> Q {
    [-x, -y, -z, w]
}

pub fn mul([x, y, z, w]: Q, [a, b, c, d]: Q) -> Q {
    [
        x * d + w * a + y * c - z * b,
        y * d + w * b + z * a - x * c,
        z * d + w * c + x * b - y * a,
        w * d - x * a - y * b - z * c,
    ]
}

pub fn apply([x, y, z, w]: Q, [a, b, c]: V) -> V {
    let (tx, ty, tz) = (
        2. * (y * c - z * b),
        2. * (z * a - x * c),
        2. * (x * b - y * a),
    );
    [
        a + w * tx + (y * tz - z * ty),
        b + w * ty + (z * tx - x * tz),
        c + w * tz + (x * ty - y * tx),
    ]
}

impl Pose {
    pub fn read(d: &[f64]) -> Self {
        Self {
            p: vec(d),
            q: quat(&d[3..]),
        }
    }
    pub fn write(self, d: &mut [f64]) {
        d[..3].copy_from_slice(&self.p);
        d[3..7].copy_from_slice(&self.q);
    }
    pub fn compose(self, b: Self) -> Self {
        Self {
            p: add(self.p, apply(self.q, b.p)),
            q: mul(self.q, b.q),
        }
    }
    pub fn relative(self, b: Self) -> Self {
        Self {
            p: apply(conj(self.q), sub(b.p, self.p)),
            q: mul(conj(self.q), b.q),
        }
    }
    pub fn bounds(self, [x, y, z]: V, grow: f64) -> Bounds {
        let a = apply(self.q, [x, 0., 0.]);
        let b = apply(self.q, [0., y, 0.]);
        let c = apply(self.q, [0., 0., z]);
        let r = std::array::from_fn(|i| a[i].abs() + b[i].abs() + c[i].abs() + grow);
        Bounds {
            lo: sub(self.p, r),
            hi: add(self.p, r),
        }
    }
}

impl Bounds {
    pub fn read(d: &[f64]) -> Self {
        Self {
            lo: vec(d),
            hi: vec(&d[3..]),
        }
    }
    pub fn write(self, d: &mut [f64]) {
        d[..3].copy_from_slice(&self.lo);
        d[3..6].copy_from_slice(&self.hi);
    }
    pub fn overlaps(self, b: Self) -> bool {
        (0..3).all(|i| self.lo[i] < b.hi[i] && b.lo[i] < self.hi[i])
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pose_compose(relative: bool) {
    super::run(|d| {
        let a = Pose::read(d);
        let b = Pose::read(&d[7..]);
        let p = if relative {
            a.relative(b)
        } else {
            a.compose(b)
        };
        p.write(d);
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn bounds(grow: f64) {
    super::run(|d| Pose::read(d).bounds(vec(&d[7..]), grow).write(d))
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn overlaps() -> bool {
    super::run(|d| Bounds::read(d).overlaps(Bounds::read(&d[6..])))
}

pub fn piece_extents(d: &[f64]) -> Bounds {
    let mut bounds = Bounds {
        lo: [f64::INFINITY; 3],
        hi: [f64::NEG_INFINITY; 3],
    };
    for piece in d.as_chunks::<10>().0 {
        let pose = Pose::read(piece);
        let [x, y, z] = vec(&piece[7..]);
        for sx in [-x, x] {
            for sy in [-y, y] {
                for sz in [-z, z] {
                    let p = add(pose.p, apply(pose.q, [sx, sy, sz]));
                    for (i, v) in p.into_iter().enumerate() {
                        bounds.lo[i] = bounds.lo[i].min(v);
                        bounds.hi[i] = bounds.hi[i].max(v);
                    }
                }
            }
        }
    }
    bounds
}

/// Keep the corner evaluation order of cargo shape authoring. The bounds
/// also determine the collider's origin and the dimensions used by sensors.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn piece_bounds() {
    super::run(|d| {
        piece_extents(d).write(d);
    });
}
