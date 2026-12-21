//! Side-guard opening spans and junction corner/mitre calculations.

use crate::belt_path::{BeltPath, belt_x_to_s_ext, sample_belt_path_ext};
use crate::math::{cos, js_sign, sin};

pub const FRAME_WALL_THICKNESS: f64 = 0.01;
const MAX_MITRE: f64 = 8.0;
const MIN_OPENING: f64 = 0.05;

pub struct Host<'a> {
    pub position: [f64; 3],
    pub cos: f64,
    pub sin: f64,
    pub lo: f64,
    pub hi: f64,
    pub half_width: f64,
    pub slope: f64,
    pub rise: f64,
    pub path: Option<&'a BeltPath>,
    pub tolerance: f64,
    pub contact_height: f64,
}

pub struct Mover {
    pub x: f64,
    pub z: f64,
    pub yaw: f64,
    pub width: f64,
    pub slope: f64,
    pub spur: bool,
    pub faces: [f64; 4],
}

#[derive(Clone, Copy, Debug)]
pub enum Cut {
    Opening {
        side: f64,
        lo: f64,
        hi: f64,
    },
    Mitre {
        side: f64,
        x: f64,
        c: f64,
    },
    Rail {
        side: f64,
        dir: i32,
        x: f64,
        mitre: f64,
        cope: f64,
    },
}

impl Host<'_> {
    fn local_x(&self, x: f64, z: f64) -> f64 {
        (x - self.position[0]) * self.cos - (z - self.position[2]) * self.sin
    }

    fn meets(&self, x: f64, y: f64) -> bool {
        let h = match self.path {
            Some(path) => sample_belt_path_ext(path, belt_x_to_s_ext(path, x)).y,
            None => x * self.rise,
        };
        (y - (self.position[1] + h)).abs() <= self.contact_height
    }

    fn opening(&self, side: f64, a: f64, b: f64, margin: f64) -> Option<Cut> {
        let lo = (a.min(b) - margin).max(self.lo);
        let hi = (a.max(b) + margin).min(self.hi);
        (hi - lo >= MIN_OPENING).then_some(Cut::Opening { side, lo, hi })
    }

    /// A slanted face has unequal margins. Use its actual guard corners for
    /// both the opening and the mover's rail ends whenever they meet.
    fn mouth(&self, m: &Mover, ends: &[[f64; 6]], side: f64) -> Option<JunctionMouth> {
        let [x, _, z] = self.position;
        let wall = side * (self.half_width + FRAME_WALL_THICKNESS);
        let px = x + self.sin * wall;
        let pz = z + self.cos * wall;
        // Match the axes measured between world points in the scene transform.
        let zx = (x + self.sin) - x;
        let zz = (z + self.cos) - z;
        let touches = ends.iter().any(|&[ex, ey, ez, ..]| {
            let d = (ex - px) * (side * zx) + (ez - pz) * (side * zz);
            if d.abs() > self.tolerance {
                return false;
            }
            let lx = self.local_x(ex, ez);
            lx >= self.lo * self.slope - self.tolerance
                && lx <= self.hi * self.slope + self.tolerance
                && self.meets(lx, ey)
        });
        if !touches {
            return None;
        }
        let c = cos(m.yaw);
        let s = sin(m.yaw);
        solve_junction_mouth(
            m.x,
            m.z,
            (m.x + c) - m.x,
            (m.z - s) - m.z,
            (m.x + s) - m.x,
            (m.z + c) - m.z,
            m.width,
            m.slope,
            m.spur,
            m.faces[0],
            m.faces[1],
            m.faces[2],
            m.faces[3],
            x,
            z,
            (x + self.cos) - x,
            (z - self.sin) - z,
            zx,
            zz,
            self.half_width,
            side,
        )
    }

    /// Ends contain position, outward direction in XZ and face width.
    /// Devices and curved beds only supply ends, without straight guard faces.
    pub fn cuts(&self, mover: Option<&Mover>, ends: &[[f64; 6]], mut emit: impl FnMut(Cut)) {
        let mut cornered = false;
        if let Some(m) = mover {
            for side in [-1.0, 1.0] {
                let Some(mouth) = self.mouth(m, ends, side) else {
                    continue;
                };
                for (side, corner) in [(-1.0, mouth.left), (1.0, mouth.right)] {
                    if let Some(c) = corner.filter(|c| c.reaches) {
                        emit(Cut::Rail {
                            side,
                            dir: mouth.dir_sign,
                            x: c.local_x,
                            mitre: c.mitre / m.slope,
                            cope: c.cope,
                        });
                    }
                }
                let (Some(left), Some(right)) = (mouth.left, mouth.right) else {
                    continue;
                };
                let a = self.local_x(left.x, left.z) / self.slope;
                let b = self.local_x(right.x, right.z) / self.slope;
                let Some(span) = self.opening(side, a, b, 0.0) else {
                    continue;
                };
                emit(span);
                cornered = true;
                for (corner, x) in [(left, a), (right, b)] {
                    if corner.reaches && corner.mitre > 0.0 && x >= self.lo && x <= self.hi {
                        emit(Cut::Mitre {
                            side,
                            x,
                            c: corner.mitre / self.slope,
                        });
                    }
                }
            }
        }
        if cornered {
            return;
        }
        // A mounted pusher can have several contacts on the same side.
        for &[x, y, z, out_x, out_z, width] in ends {
            let lz = (x - self.position[0]) * self.sin + (z - self.position[2]) * self.cos;
            if (lz.abs() - self.half_width).abs() > self.tolerance {
                continue;
            }
            let lx = self.local_x(x, z);
            if lx / self.slope < self.lo - self.tolerance
                || lx / self.slope > self.hi + self.tolerance
                || !self.meets(lx, y)
            {
                continue;
            }
            let side = if lz < 0.0 { -1.0 } else { 1.0 };
            let dx = -out_z * (width / 2.0);
            let dz = out_x * (width / 2.0);
            let a = self.local_x(x + dx, z + dz) / self.slope;
            let b = self.local_x(x - dx, z - dz) / self.slope;
            if let Some(span) = self.opening(side, a, b, FRAME_WALL_THICKNESS) {
                emit(span);
            }
        }
    }
}

/// Solid guard spans of `[x0, x1]` with `openings` removed.
pub fn kept_segments(x0: f64, x1: f64, openings: &[[f64; 2]]) -> Vec<[f64; 2]> {
    if x1 - x0 <= 1e-4 {
        return Vec::new();
    }
    let mut clamped: Vec<[f64; 2]> = Vec::new();
    for &[a, b] in openings {
        let lo = a.max(x0);
        let hi = b.min(x1);
        if hi - lo > 1e-4 {
            clamped.push([lo, hi]);
        }
    }
    if clamped.is_empty() {
        return vec![[x0, x1]];
    }
    for i in 1..clamped.len() {
        let key = clamped[i];
        let mut j = i;
        while j > 0 && clamped[j - 1][0] > key[0] {
            clamped[j] = clamped[j - 1];
            j -= 1;
        }
        clamped[j] = key;
    }
    let mut merged = vec![clamped[0]];
    for &r in clamped.iter().skip(1) {
        let last = merged.last_mut().unwrap();
        if r[0] <= last[1] {
            last[1] = last[1].max(r[1]);
        } else {
            merged.push(r);
        }
    }
    let mut out = Vec::new();
    let mut cursor = x0;
    for [lo, hi] in merged {
        if lo - cursor > 1e-4 {
            out.push([cursor, lo]);
        }
        cursor = hi;
    }
    if x1 - cursor > 1e-4 {
        out.push([cursor, x1]);
    }
    out
}

/// `cot(phi / 2)` of the angle between two plan unit vectors, clamped to `MAX_MITRE`.
pub fn mitre_coefficient(ax: f64, az: f64, bx: f64, bz: f64) -> f64 {
    let c = ax * bx + az * bz;
    let s = (ax * bz - az * bx).abs();
    if s < 1e-6 {
        return if c > 0.0 { MAX_MITRE } else { 0.0 };
    }
    ((1.0 + c) / s).min(MAX_MITRE)
}

#[derive(Clone, Copy, Debug)]
pub struct JunctionCorner {
    pub x: f64,
    pub z: f64,
    pub local_x: f64,
    pub reaches: bool,
    pub mitre: f64,
    pub cope: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct JunctionMouth {
    pub dir_sign: i32,
    pub left: Option<JunctionCorner>,
    pub right: Option<JunctionCorner>,
}

/// Compute the junction corners where a mover's two side-guard lines cross a host's outer wall plane.
///
/// The caller supplies the mover's local-X face bounds for each side (`face_back_left`, `face_front_left`,
/// `face_back_right`, `face_front_right`), the mover's world origin & axes (`mx, mz, mfx, mfz, mzx, mzz`),
/// the host's world origin & axes (`hx, hz, hfx, hfz, hzx, hzz`), `host_hw`, `side_host` (±1),
/// `mover_width`, `mover_slope`, and `is_spur`.
#[allow(clippy::too_many_arguments)]
pub fn solve_junction_mouth(
    mx: f64,
    mz: f64,
    mfx: f64,
    mfz: f64,
    mzx: f64,
    mzz: f64,
    mover_width: f64,
    mover_slope: f64,
    is_spur: bool,
    face_back_left: f64,
    face_front_left: f64,
    face_back_right: f64,
    face_front_right: f64,
    hx: f64,
    hz: f64,
    hfx: f64,
    hfz: f64,
    hzx: f64,
    hzz: f64,
    host_hw: f64,
    side_host: f64,
) -> Option<JunctionMouth> {
    let to_world = |ox: f64, oz: f64, fx: f64, fz: f64, zx: f64, zz: f64, lx: f64, lz: f64| {
        (ox + fx * lx + zx * lz, oz + fz * lx + zz * lz)
    };
    let to_local_x =
        |ox: f64, oz: f64, fx: f64, fz: f64, wx: f64, wz: f64| (wx - ox) * fx + (wz - oz) * fz;

    let (px, pz) = to_world(
        hx,
        hz,
        hfx,
        hfz,
        hzx,
        hzz,
        0.0,
        side_host * (host_hw + FRAME_WALL_THICKNESS),
    );
    let nx = side_host * hzx;
    let nz = side_host * hzz;

    let dir_sign = if mfx * nx + mfz * nz > 0.0 { -1 } else { 1 };
    let ds = dir_sign as f64;
    let rdx = mfx * ds;
    let rdz = mfz * ds;
    let denom = rdx * nx + rdz * nz;
    if denom.abs() < 0.001 {
        return None;
    }

    let mut left: Option<JunctionCorner> = None;
    let mut right: Option<JunctionCorner> = None;

    for side_mover in [-1.0_f64, 1.0_f64] {
        let inner_z = side_mover * (mover_width / 2.0);
        let (face_back, face_front) = if side_mover < 0.0 {
            (face_back_left, face_front_left)
        } else {
            (face_back_right, face_front_right)
        };
        let trailing_x = (if dir_sign > 0 { face_back } else { face_front }) * mover_slope;
        let (rox, roz) = to_world(
            mx,
            mz,
            mfx,
            mfz,
            mzx,
            mzz,
            trailing_x,
            side_mover * (mover_width / 2.0 + FRAME_WALL_THICKNESS),
        );
        let t = ((px - rox) * nx + (pz - roz) * nz) / denom;
        if t < 0.01 {
            continue;
        }
        let wx = rox + rdx * t;
        let wz = roz + rdz * t;
        let local_x = to_local_x(mx, mz, mfx, mfz, wx, wz) / mover_slope;
        let reaches = is_spur
            || if dir_sign > 0 {
                local_x < face_front + 1e-4
            } else {
                local_x > face_back - 1e-4
            };
        let (rix, riz) = to_world(mx, mz, mfx, mfz, mzx, mzz, trailing_x, inner_z);
        let ti = ((px - rix) * nx + (pz - riz) * nz) / denom;
        let rail_inner_x =
            to_local_x(mx, mz, mfx, mfz, rix + rdx * ti, riz + rdz * ti) / mover_slope;
        let cope = (-ds * (local_x - rail_inner_x)) / FRAME_WALL_THICKNESS;
        let corner = JunctionCorner {
            x: wx,
            z: wz,
            local_x,
            reaches,
            mitre: 0.0,
            cope,
        };
        if side_mover < 0.0 {
            left = Some(corner);
        } else {
            right = Some(corner);
        }
    }

    if let (Some(l), Some(r)) = (left.as_mut(), right.as_mut()) {
        let lx_host = to_local_x(hx, hz, hfx, hfz, l.x, l.z);
        let rx_host = to_local_x(hx, hz, hfx, hfz, r.x, r.z);
        let sx = -mfx * ds;
        let sz = -mfz * ds;
        let away_l = {
            let s = js_sign(lx_host - rx_host);
            if s == 0.0 { 1.0 } else { s }
        };
        let away_r = {
            let s = js_sign(rx_host - lx_host);
            if s == 0.0 { 1.0 } else { s }
        };
        l.mitre = mitre_coefficient(hfx * away_l, hfz * away_l, sx, sz);
        r.mitre = mitre_coefficient(hfx * away_r, hfz * away_r, sx, sz);
    }

    if left.is_none() && right.is_none() {
        return None;
    }
    Some(JunctionMouth {
        dir_sign,
        left,
        right,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::belt_path::{BeltSegment, build_belt_path};

    #[test]
    fn a_contact_must_meet_the_belt_at_its_local_height() {
        let path = build_belt_path(
            &[
                BeltSegment {
                    length: 2.0,
                    tilt_deg: 0.0,
                },
                BeltSegment {
                    length: 3.0,
                    tilt_deg: 30.0,
                },
            ],
            0.1,
        );
        let host = Host {
            position: [4.0, 1.0, 8.0],
            cos: 0.0,
            sin: 1.0,
            lo: 0.0,
            hi: 4.5,
            half_width: 0.3,
            slope: 1.0,
            rise: 0.0,
            path: Some(&path),
            tolerance: 0.15,
            contact_height: 0.1,
        };
        // Only the second contact reaches the sloping section at local X = 3.
        let ends = [
            [4.3, 1.0, 5.0, 1.0, 0.0, 1.0],
            [4.3, 1.577, 5.0, 1.0, 0.0, 0.6],
        ];
        let mut cuts = Vec::new();
        host.cuts(None, &ends, |cut| cuts.push(cut));
        let [Cut::Opening { side, lo, hi }] = cuts[..] else {
            panic!("expected one projected opening");
        };
        assert_eq!(side, 1.0);
        assert!((lo - 2.69).abs() < 1e-12 && (hi - 3.31).abs() < 1e-12);
    }
}
