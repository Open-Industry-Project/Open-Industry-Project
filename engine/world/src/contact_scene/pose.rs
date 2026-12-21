use oip_cargo_geometry::host as geo;
use serde_json::{Value, json};

pub(crate) struct Placement {
    origin: [f64; 3],
    c: f64,
    s: f64,
    quat: [f64; 4],
    tilted: bool,
}

fn numbers<const N: usize>(v: &Value) -> Option<[f64; N]> {
    let values = v.as_array()?;
    if values.len() != N {
        return None;
    }
    let mut out = [0.; N];
    for (x, v) in out.iter_mut().zip(values) {
        *x = v.as_f64()?;
    }
    Some(out)
}

fn opt_angle(v: &Value) -> Option<f64> {
    if v.is_null() {
        Some(0.0)
    } else {
        v.as_f64().filter(|x| x.is_finite())
    }
}

/// Intrinsic YXZ Euler angles `(rx, ry, rz)` to unit quaternion `[x, y, z, w]`,
/// matching `quatFromYXZ` in `src/core/math.ts`.
fn quat_from_yxz(rx: f64, ry: f64, rz: f64) -> [f64; 4] {
    let c1 = libm::cos(rx / 2.0);
    let c2 = libm::cos(ry / 2.0);
    let c3 = libm::cos(rz / 2.0);
    let s1 = libm::sin(rx / 2.0);
    let s2 = libm::sin(ry / 2.0);
    let s3 = libm::sin(rz / 2.0);
    [
        s1 * c2 * c3 + c1 * s2 * s3,
        c1 * s2 * c3 - s1 * c2 * s3,
        c1 * c2 * s3 - s1 * s2 * c3,
        c1 * c2 * c3 + s1 * s2 * s3,
    ]
}

pub(crate) fn q_apply([qx, qy, qz, qw]: [f64; 4], [x, y, z]: [f64; 3]) -> [f64; 3] {
    let tx = 2.0 * (qy * z - qz * y);
    let ty = 2.0 * (qz * x - qx * z);
    let tz = 2.0 * (qx * y - qy * x);
    [
        x + qw * tx + (qy * tz - qz * ty),
        y + qw * ty + (qz * tx - qx * tz),
        z + qw * tz + (qx * ty - qy * tx),
    ]
}

// The rig emits a unit ray after quaternion rotation, even for a pure yaw.
pub(crate) fn beam_direction(quat: [f64; 4], axis: [f64; 3]) -> Option<[f64; 3]> {
    let dir = q_apply(quat, axis);
    let max = dir.iter().map(|x| x.abs()).fold(0., f64::max);
    if max == 0. {
        return None;
    }
    let mut sum = 0.;
    let mut correction = 0.;
    for v in dir {
        let term = (v / max).powi(2) - correction;
        let next = sum + term;
        correction = (next - sum) - term;
        sum = next;
    }
    let len = max * sum.sqrt();
    Some(dir.map(|v| v / len))
}

fn q_mul([ax, ay, az, aw]: [f64; 4], [bx, by, bz, bw]: [f64; 4]) -> [f64; 4] {
    [
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ]
}

impl Placement {
    pub fn new(part: &Value) -> Option<Self> {
        let origin = numbers(&part["position"])?;
        let yaw = part["rotationY"].as_f64()?;
        let rx = opt_angle(&part["rotationX"])?;
        let rz = opt_angle(&part["rotationZ"])?;
        let tilted = rx != 0.0 || rz != 0.0;
        let quat = if tilted {
            quat_from_yxz(rx, yaw, rz)
        } else {
            [0.0, libm::sin(yaw / 2.0), 0.0, libm::cos(yaw / 2.0)]
        };
        Some(Self {
            origin,
            c: libm::cos(yaw),
            s: libm::sin(yaw),
            quat,
            tilted,
        })
    }

    pub fn direction(&self, [x, y, z]: [f64; 3]) -> [f64; 3] {
        if self.tilted {
            q_apply(self.quat, [x, y, z])
        } else {
            [self.c * x + self.s * z, y, self.c * z - self.s * x]
        }
    }

    pub fn point(&self, pos: [f64; 3]) -> [f64; 3] {
        let dir = self.direction(pos);
        std::array::from_fn(|i| dir[i] + self.origin[i])
    }

    pub(crate) fn link(&self, p: [f64; 3], q: [f64; 4]) -> ([f64; 3], [f64; 4]) {
        let delta = q_apply(self.quat, p);
        (
            std::array::from_fn(|i| self.origin[i] + delta[i]),
            self.rotation(q),
        )
    }

    fn rotation(&self, [x, y, z, w]: [f64; 4]) -> [f64; 4] {
        if self.tilted {
            q_mul(self.quat, [x, y, z, w])
        } else {
            let qy = self.quat[1];
            let qw = self.quat[3];
            [
                qw * x + qy * z,
                qw * y + qy * w,
                qw * z - qy * x,
                qw * w - qy * y,
            ]
        }
    }

    /// Generated cargo is a distinct authored part. The editor turns its
    /// world quaternion into YXZ angles before constructing the body. This
    /// round trip also picks the quaternion sign across half turns.
    pub fn unit_body(&self, row: &mut Value, pose: &Value) -> Option<()> {
        let [x, y, z, a, b, c, d] = numbers(pose)?;
        let offset = q_apply(self.quat, [x, y, z]);
        let point = std::array::from_fn(|i| self.origin[i] + offset[i]);
        let [x, y, z, w] = q_mul(self.quat, [a, b, c, d]);
        let m23 = 2. * (y * z - w * x);
        let rx = libm::asin(-m23.clamp(-1., 1.));
        let (ry, rz) = if m23.abs() > 0.9999999 {
            (
                libm::atan2(-2. * (x * z - w * y), 1. - 2. * (y * y + z * z)),
                0.,
            )
        } else {
            (
                libm::atan2(2. * (x * z + w * y), 1. - 2. * (x * x + y * y)),
                libm::atan2(2. * (x * y + w * z), 1. - 2. * (x * x + z * z)),
            )
        };
        Self::write_pose(row, point, quat_from_yxz(rx, ry, rz))
    }

    pub fn body(&self, row: &mut Value, pose: &Value, rig: bool) -> Option<()> {
        if let Some(delta) = pose.get("delta") {
            let (mut p, q) = self.link(numbers(&pose["origin"])?, numbers(&pose["rotation"])?);
            let guard = pose.get("guardOffset");
            if let Some(grow) = guard {
                for (x, d) in p.iter_mut().zip(q_apply(q, numbers(grow)?)) {
                    *x += d;
                }
            }
            for (x, d) in p.iter_mut().zip(q_apply(q, numbers(delta)?)) {
                *x += d;
            }
            let oriented = self.tilted || guard.is_some() || pose["copy"] == true;
            return Self::write_pose(row, p, if oriented { q } else { self.quat });
        }
        let [x, y, z, a, b, c, d] = numbers(pose)?;
        let (p, q) = if rig {
            self.link([x, y, z], [a, b, c, d])
        } else {
            (self.point([x, y, z]), self.rotation([a, b, c, d]))
        };
        Self::write_pose(row, p, q)
    }

    fn write_pose(row: &mut Value, point: [f64; 3], quat: [f64; 4]) -> Option<()> {
        let words = row["words"].as_array_mut()?.get_mut(..7)?;
        for (dst, value) in words.iter_mut().zip(point.into_iter().chain(quat)) {
            let value = value as f32;
            if !value.is_finite() {
                return None;
            }
            *dst = value.to_bits().into();
        }
        Some(())
    }

    pub fn ends(&self, index: usize, data: &mut Vec<f64>, ends: &Value) -> Option<()> {
        let list = ends.as_array()?;
        if self.tilted && !list.is_empty() {
            return None;
        }
        for end in list {
            let [x, y, z, u, v] = numbers(end)?;
            let [dx, _, dz] = self.direction([u, 0., v]);
            data.push(index as f64);
            data.extend(self.point([x, y, z]));
            data.extend([dx, dz]);
        }
        Some(())
    }

    pub fn device(&self, row: &mut Value) -> Option<()> {
        // The device heading is planar. Its rig rotation and beam origins
        // still include the placement's pitch and roll.
        let heading = |[x, y, z]: [f64; 3]| [self.c * x + self.s * z, y, self.c * z - self.s * x];
        row["pos"] = json!(self.point(numbers(&row["pos"])?));
        row["fwd"] = json!(heading(numbers(&row["fwd"])?));
        if let Some(rig) = row.get_mut("rig") {
            rig["pos"] = json!(self.point(numbers(&rig["pos"])?));
            rig["fwd"] = json!(heading(numbers(&rig["fwd"])?));
            rig["rotation"] = json!(self.rotation(numbers(&rig["rotation"])?));
        }
        if let Some(beams) = row.get_mut("beams").and_then(Value::as_array_mut) {
            for beam in beams {
                let local = q_apply(self.quat, numbers(&beam["origin"])?);
                let mut point: [f64; 3] = std::array::from_fn(|i| self.origin[i] + local[i]);
                if let Some(delta) = beam.as_object_mut()?.remove("copyDelta") {
                    let d = q_apply(self.quat, numbers(&delta)?);
                    for i in 0..3 {
                        point[i] += d[i];
                    }
                }
                beam["origin"] = json!(point);
                beam["dir"] = json!(beam_direction(self.quat, numbers(&beam["dir"])?)?);
            }
        }
        if let Some(zones) = row.get_mut("zones").and_then(Value::as_array_mut) {
            for zone in zones {
                // The SDK stores the inverse world rotation for turned
                // links, tilted parts and all volume tests.
                if !zone["inv"].is_null() {
                    let link = geo::conj(numbers(&zone["inv"])?);
                    zone["inv"] = json!(geo::conj(geo::mul(self.quat, link)));
                } else if self.tilted || zone["overlap"] == true {
                    zone["inv"] = json!(geo::conj(self.quat));
                }
                let offset = q_apply(
                    self.quat,
                    [
                        zone["cx"].as_f64()?,
                        zone["cy"].as_f64()?,
                        zone["cz"].as_f64()?,
                    ],
                );
                for (i, key) in ["cx", "cy", "cz"].iter().enumerate() {
                    zone[*key] = (self.origin[i] + offset[i]).into();
                }
                let (c, s) = (zone["cos"].as_f64()?, zone["sin"].as_f64()?);
                zone["cos"] = (c * self.c - s * self.s).into();
                zone["sin"] = (s * self.c + c * self.s).into();
            }
        }
        if let Some(rows) = row.get_mut("deckPlan").and_then(Value::as_array_mut) {
            for deck in rows {
                match deck[0].as_u64()? {
                    2 | 3 => self.center(deck, 1, 2)?,
                    4 => self.vector(deck, 1)?,
                    _ => (),
                }
            }
        }
        Some(())
    }

    fn vector(&self, row: &mut Value, at: usize) -> Option<()> {
        let v = self.direction([
            row[at].as_f64()?,
            row[at + 1].as_f64()?,
            row[at + 2].as_f64()?,
        ]);
        for (i, x) in v.into_iter().enumerate() {
            row[at + i] = x.into();
        }
        Some(())
    }

    fn center(&self, row: &mut Value, x: usize, z: usize) -> Option<()> {
        if self.tilted {
            return None;
        }
        let p = self.point([row[x].as_f64()?, 0., row[z].as_f64()?]);
        row[x] = p[0].into();
        row[z] = p[2].into();
        Some(())
    }

    pub fn facet(&self, row: &mut Value) -> Option<()> {
        self.vector(row, 1)?;
        if row[0] == 2 {
            self.center(row, 5, 6)?;
        }
        Some(())
    }
}
