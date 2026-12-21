use super::*;
use std::collections::{BTreeMap, BTreeSet};

const BUTT: f64 = 0.05;

/// Adjacent ends share contacts when they meet in plan and height and
/// face one another. Keep the encounter order of the placement list.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn seams() -> usize {
    DATA.with_borrow_mut(|d| {
        let mut cells: BTreeMap<[i64; 3], Vec<[f64; 6]>> = BTreeMap::new();
        let mut seen = BTreeSet::new();
        let mut pairs = vec![];
        for &row in d.as_chunks::<6>().0 {
            let [id, x, y, z, dx, dz] = row;
            let cell = [x, y, z].map(|v| (v / (BUTT * 2.)).floor() as i64);
            let [a, b, c] = cell;
            for i in -1..=1 {
                for j in -1..=1 {
                    for k in -1..=1 {
                        let Some(others) = cells.get(&[
                            a.saturating_add(i),
                            b.saturating_add(j),
                            c.saturating_add(k),
                        ]) else {
                            continue;
                        };
                        for &[other, ox, oy, oz, ux, uz] in others {
                            let x = x - ox;
                            let z = z - oz;
                            if id != other
                                && x * x + z * z <= BUTT * BUTT
                                && (y - oy).abs() <= BUTT
                                && dx * ux + dz * uz <= -0.9
                                && seen.insert((other as usize, id as usize))
                            {
                                pairs.extend([other, id]);
                            }
                        }
                    }
                }
            }
            cells.entry(cell).or_default().push(row);
        }
        *d = pairs;
        d.len()
    })
}

/// A yaw-only box has exact dimensions in plan. Keep a conservative
/// world box for a tilted obstacle and leave its collider on the host.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn oriented() -> bool {
    DATA.with_borrow_mut(|d| {
        let [hx, hy, hz, x, y, z, w] = *d.first_chunk::<7>().unwrap();
        if x.abs() + z.abs() < 1e-9 {
            d[3] = 2. * y.atan2(w);
            return false;
        }
        let rotate = |[a, b, c]: [f64; 3]| {
            let tx = 2. * (y * c - z * b);
            let ty = 2. * (z * a - x * c);
            let tz = 2. * (x * b - y * a);
            [
                a + w * tx + (y * tz - z * ty),
                b + w * ty + (z * tx - x * tz),
                c + w * tz + (x * ty - y * tx),
            ]
        };
        let a = rotate([hx, 0., 0.]);
        let b = rotate([0., hy, 0.]);
        let c = rotate([0., 0., hz]);
        for i in 0..3 {
            d[i] = a[i].abs() + b[i].abs() + c[i].abs()
        }
        d[3] = 0.;
        true
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn hull(x: f64, y: f64, z: f64, yaw: f64) {
    DATA.with_borrow_mut(|d| {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for pt in d.as_chunks::<3>().0 {
            for i in 0..3 {
                lo[i] = lo[i].min(pt[i]);
                hi[i] = hi[i].max(pt[i]);
            }
        }
        let (c, s) = heading(yaw);
        let [u, v, w]: [f64; 3] = std::array::from_fn(|i| (hi[i] + lo[i]) / 2.);
        d.clear();
        d.extend((0..3).map(|i| (hi[i] - lo[i]) / 2.));
        d.extend([x + (u * c + w * s), y + v, z + (-u * s + w * c)]);
    });
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn guard(lo: f64, hi: f64) -> bool {
    DATA.with_borrow_mut(|d| {
        if hi - lo <= 1e-4 {
            return false;
        }
        let mid = (lo + hi) / 2.;
        for i in 0..3 {
            d[i] += d[i + 3] * mid
        }
        d[3] = (hi - lo) / 2.;
        d[4] = d[4].asin();
        true
    })
}
