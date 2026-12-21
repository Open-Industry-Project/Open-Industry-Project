use super::{geometry::*, run};

const SLACK: f64 = 0.05;
const REST_GAP: f64 = 0.03;
const STANDOFF: f64 = 0.006;
const SKIRT: f64 = 0.1;

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn wrap_reach(dy: f64) -> f64 {
    run(|d| {
        let [x, y, z, w] = quat(d);
        let xx = 1. - 2. * (y * y + z * z);
        let zx = 2. * (w * y + z * x);
        let xy = 2. * (w * z + x * y);
        let zy = 2. * (y * z - w * x);
        let xz = 2. * (x * z - w * y);
        let zz = 1. - 2. * (x * x + y * y);
        let det = (xx * zz - xz * zx).abs();
        if det < 0.1 {
            return -1.;
        }
        let u = d[4] + SLACK + xy.abs() * dy;
        let v = d[5] + SLACK + zy.abs() * dy;
        (zz.abs() * u + xz.abs() * v).max(zx.abs() * u + xx.abs() * v) / det + 1e-6
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn wrap_anchor() -> i32 {
    run(|d| anchor(d.as_chunks::<3>().0).map_or(-1, |row| row[0] as i32))
}

pub(super) fn anchor<const N: usize>(rows: &[[f64; N]]) -> Option<&[f64; N]> {
    rows.iter().reduce(|best, row| {
        let (base, pallet) = (row[2] != 0., best[2] != 0.);
        if (base && !pallet) || (base == pallet && row[1] < best[1]) {
            row
        } else {
            best
        }
    })
}

fn film(half: V, mut b: Bounds, pallet: bool) -> Bounds {
    if pallet {
        let reaches = [0, 2]
            .iter()
            .all(|&k| half[k] - b.hi[k] <= SKIRT && b.lo[k] + half[k] <= SKIRT);
        if b.lo[0] > b.hi[0] || reaches {
            for k in [0, 2] {
                b.lo[k] = b.lo[k].min(-half[k]);
                b.hi[k] = b.hi[k].max(half[k]);
            }
        } else {
            b.lo[1] = half[1];
        }
    }
    b.lo[0] -= STANDOFF;
    b.lo[2] -= STANDOFF;
    b.hi = add(b.hi, [STANDOFF; 3]);
    b
}

/// Anchor pose and half extents followed by candidate rows with their original
/// indices. Explicit members skip the footprint and support tests.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn wrap(pallet: bool, explicit: bool) -> usize {
    run(|d| {
        let anchor = Pose::read(d);
        let h = vec(&d[7..]);
        let mut b = if pallet {
            Bounds {
                lo: [f64::INFINITY, 0., f64::INFINITY],
                hi: [f64::NEG_INFINITY, h[1], f64::NEG_INFINITY],
            }
        } else {
            Bounds {
                lo: h.map(|x| -x),
                hi: h,
            }
        };
        let mut candidates = Vec::new();
        for row in d[10..].as_chunks::<11>().0 {
            let p = anchor.relative(Pose::read(row));
            if !explicit
                && (p.p[1] <= 0. || p.p[0].abs() > h[0] + SLACK || p.p[2].abs() > h[2] + SLACK)
            {
                continue;
            }
            let bounds = p.bounds(vec(&row[7..]), 0.);
            if explicit {
                for k in 0..3 {
                    b.lo[k] = b.lo[k].min(bounds.lo[k]);
                    b.hi[k] = b.hi[k].max(bounds.hi[k]);
                }
            } else {
                candidates.push((row[10] as u32, bounds));
            }
        }
        candidates.sort_unstable_by(|a, b| {
            a.1.lo[1]
                .partial_cmp(&b.1.lo[1])
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.0.cmp(&b.0))
        });
        let mut n = 0;
        for (i, c) in candidates {
            if c.lo[1] > b.hi[1] + REST_GAP {
                break;
            }
            d[n + 6] = i as f64;
            n += 1;
            b.hi[1] = b.hi[1].max(c.hi[1]);
            for k in [0, 2] {
                b.lo[k] = b.lo[k].min(c.lo[k]);
                b.hi[k] = b.hi[k].max(c.hi[k]);
            }
        }
        film(h, b, pallet).write(d);
        n
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn web_corner() {
    run(|d| {
        let b = Bounds::read(d);
        let (x, z) = (d[6], d[7]);
        let (ox, oz) = ((b.lo[0] + b.hi[0]) * 0.5 - x, (b.lo[2] + b.hi[2]) * 0.5 - z);
        let behind = if oz * d[8] - ox * d[9] < 0. { -1. } else { 1. };
        let mut angle = f64::NEG_INFINITY;
        for u in [b.lo[0], b.hi[0]] {
            for v in [b.lo[2], b.hi[2]] {
                let (dx, dz) = (u - x, v - z);
                let a = behind * (ox * dz - oz * dx).atan2(ox * dx + oz * dz);
                if a > angle {
                    angle = a;
                    d[0] = u;
                    d[1] = v;
                }
            }
        }
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grow_dressing(max_y: f64, existing: bool) -> bool {
    run(|d| {
        let mut b = Bounds::read(d);
        b.hi[1] = b.hi[1].min(max_y);
        if existing {
            let old = Bounds::read(&d[6..]);
            for k in [0, 2] {
                b.lo[k] = b.lo[k].min(old.lo[k]);
            }
            for k in 0..3 {
                b.hi[k] = b.hi[k].max(old.hi[k]);
            }
        } else if b.hi[1] <= b.lo[1] {
            return false;
        }
        b.write(d);
        true
    })
}
