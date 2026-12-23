use super::{geometry::*, run};
use std::cell::RefCell;
use std::collections::BTreeSet;

/// All fifteen separating axes. Almost parallel edges need a little slack.
fn overlap(a: V, c: V, [x, y, z, w]: Q, b: V) -> bool {
    let r = [
        [
            1. - 2. * (y * y + z * z),
            2. * (x * y - z * w),
            2. * (x * z + y * w),
        ],
        [
            2. * (x * y + z * w),
            1. - 2. * (x * x + z * z),
            2. * (y * z - x * w),
        ],
        [
            2. * (x * z - y * w),
            2. * (y * z + x * w),
            1. - 2. * (x * x + y * y),
        ],
    ];
    let abs = r.map(|row| row.map(|v| v.abs() + 1e-9));
    for i in 0..3 {
        if c[i].abs() > a[i] + b[0] * abs[i][0] + b[1] * abs[i][1] + b[2] * abs[i][2] {
            return false;
        }
        if (c[0] * r[0][i] + c[1] * r[1][i] + c[2] * r[2][i]).abs()
            > a[0] * abs[0][i] + a[1] * abs[1][i] + a[2] * abs[2][i] + b[i]
        {
            return false;
        }
        let k = (i + 1) % 3;
        let l = (i + 2) % 3;
        for j in 0..3 {
            let u = (j + 1) % 3;
            let v = (j + 2) % 3;
            let reach = a[k] * abs[l][j] + a[l] * abs[k][j] + b[u] * abs[i][v] + b[v] * abs[i][u];
            if (c[l] * r[k][j] - c[k] * r[l][j]).abs() > reach {
                return false;
            }
        }
    }
    true
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn boxes_overlap() -> bool {
    run(|d| overlap(vec(d), vec(&d[3..]), quat(&d[6..]), vec(&d[10..])))
}

/// Whether a new item's space is free. Each row is a pose and the item's own
/// bounds. The new item is first. Items that only touch do not overlap.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn spawn_clear() -> bool {
    const TOUCH: f64 = 0.001;
    let read = |d: &[f64; 13]| {
        let (pose, b) = (Pose::read(d), Bounds::read(&d[7..]));
        let half: V = std::array::from_fn(|i| (b.hi[i] - b.lo[i]) * 0.5);
        let center = std::array::from_fn(|i| (b.hi[i] + b.lo[i]) * 0.5);
        let p = add(pose.p, apply(pose.q, center));
        (Pose { p, q: pose.q }, half, norm2(half).sqrt())
    };
    run(|d| {
        let [first, rest @ ..] = d.as_chunks::<13>().0 else {
            return true;
        };
        let (pose, half, reach) = read(first);
        let half = half.map(|h| (h - TOUCH).max(0.));
        !rest.iter().any(|row| {
            let (other, size, far) = read(row);
            let between = pose.relative(other);
            norm2(between.p) < (reach + far) * (reach + far)
                && overlap(half, between.p, between.q, size)
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn zone_point(
    x: f64,
    y: f64,
    z: f64,
    cx: f64,
    cy: f64,
    cz: f64,
    hx: f64,
    hy: f64,
    hz: f64,
    c: f64,
    s: f64,
) -> bool {
    if y < cy - hy || y > cy + hy {
        return false;
    }
    let (dx, dz) = (x - cx, z - cz);
    (dx * c - dz * s).abs() <= hx && (dx * s + dz * c).abs() <= hz
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn zone_body(volume: bool) -> bool {
    run(|d| {
        zone_contains(
            Pose::read(d),
            vec(&d[7..]),
            vec(&d[10..]),
            volume.then(|| (quat(&d[13..]), vec(&d[17..]))),
        )
    })
}

/// The zone stores the rotation from world to zone coordinates. Supply
/// the cargo's world rotation and half extents to test its whole volume.
pub fn zone_contains(frame: Pose, half: V, center: V, body: Option<(Q, V)>) -> bool {
    let c = apply(frame.q, sub(center, frame.p));
    match body {
        Some((q, size)) => overlap(half, c, mul(frame.q, q), size),
        None => (0..3).all(|j| c[j].abs() <= half[j]),
    }
}

/// One tally slot for each product, load, kind and mark. Return IDs in
/// row order so the same membership update drives logs and breakpoints.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn zone_counts(now: f64, labels: usize) -> usize {
    run(|data| {
        let (tallies, rows) = data.split_at_mut(labels * 3 + 1);
        tallies.fill(0.);
        let mut at = 0;
        let mut n = 0;
        while at < rows.len() {
            let id = rows[at];
            let age = now - rows[at + 1];
            let holder = rows[at + 2];
            let end = at + 4 + rows[at + 3] as usize;
            if holder != 2. {
                tallies[0] += age;
                for &label in &rows[at + 4..end] {
                    let i = 1 + label as usize * 3;
                    tallies[i] += 1.;
                    tallies[i + 1] += age;
                    if holder == 1. {
                        tallies[i + 2] += 1.;
                    }
                }
                rows[n] = id;
                n += 1;
            }
            at = end;
        }
        n
    })
}

#[derive(Clone, Default)]
struct Members {
    sorted: BTreeSet<u32>,
    rows: Vec<u32>,
}

#[derive(Clone, Default)]
pub(super) struct Watch {
    previous: Members,
    current: Members,
}

thread_local! {
    pub(super) static WATCHES: RefCell<Vec<Watch>> = const { RefCell::new(Vec::new()) };
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn watch_layout() {
    WATCHES.with_borrow_mut(|old| {
        *old = run(|d| {
            d.iter()
                .map(|&key| {
                    if key < 0. {
                        Watch::default()
                    } else {
                        std::mem::take(&mut old[key as usize])
                    }
                })
                .collect()
        });
    });
}

// Between ticks, only the last completed membership is live. Retain its order
// so multiple exits still pause on the same product after a restore.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn watch_snapshot() -> usize {
    WATCHES.with_borrow(|watches| {
        super::DATA.with_borrow_mut(|out| {
            out.clear();
            for watch in watches {
                out.push(watch.previous.rows.len() as f64);
                out.extend(watch.previous.rows.iter().copied().map(f64::from));
            }
            out.len()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn watch_restore() -> bool {
    WATCHES.with_borrow_mut(|watches| {
        run(|data| {
            let mut rest = &data[..];
            for watch in watches {
                let Some((&count, tail)) = rest.split_first() else {
                    return false;
                };
                let Some((rows, tail)) = tail.split_at_checked(count as usize) else {
                    return false;
                };
                let rows: Vec<u32> = rows.iter().map(|&id| id as u32).collect();
                watch.previous = Members {
                    sorted: rows.iter().copied().collect(),
                    rows,
                };
                watch.current = Members::default();
                rest = tail;
            }
            rest.is_empty()
        })
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn watch_arrival(key: usize, id: u32, filter: u32) -> bool {
    if filter != 0 && filter != id {
        return false;
    }
    WATCHES.with_borrow_mut(|w| {
        let watch = &mut w[key];
        if !watch.current.sorted.insert(id) {
            return false;
        }
        watch.current.rows.push(id);
        !watch.previous.sorted.contains(&id)
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn watch_finish(key: usize, exit: bool) -> usize {
    WATCHES.with_borrow_mut(|w| {
        let watch = &mut w[key];
        let mut n = 0;
        if exit {
            super::DATA.with_borrow_mut(|out| {
                out.clear();
                out.extend(
                    watch
                        .previous
                        .rows
                        .iter()
                        .filter(|id| !watch.current.sorted.contains(id))
                        .map(|&i| i as f64),
                );
                n = out.len();
            });
        }
        std::mem::swap(&mut watch.previous, &mut watch.current);
        watch.current.sorted.clear();
        watch.current.rows.clear();
        n
    })
}

const MISS: f64 = f64::INFINITY;

fn intersect(o: V, d: V, h: V) -> f64 {
    let cylinder = h[0] < 0.;
    let mut near = 0_f64;
    let mut far = MISS;
    for i in if cylinder { 1..2 } else { 0..3 } {
        if d[i].abs() < if cylinder { 1e-12 } else { 1e-9 } {
            if o[i].abs() > h[i] {
                return MISS;
            }
        } else {
            let a = (-h[i] - o[i]) / d[i];
            let b = (h[i] - o[i]) / d[i];
            near = near.max(a.min(b));
            far = far.min(a.max(b));
            if near > far {
                return MISS;
            }
        }
    }
    if cylinder {
        let a = d[0] * d[0] + d[2] * d[2];
        let c = o[0] * o[0] + o[2] * o[2] - h[0] * h[0];
        if a < 1e-12 {
            if c > 0. {
                return MISS;
            }
        } else {
            let b = o[0] * d[0] + o[2] * d[2];
            let disc = b * b - a * c;
            if disc < 0. {
                return MISS;
            }
            let q = disc.sqrt();
            near = near.max((-b - q) / a);
            far = far.min((-b + q) / a);
            if near > far {
                return MISS;
            }
        }
    }
    near
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn ray_box(
    x: f64,
    y: f64,
    z: f64,
    dx: f64,
    dy: f64,
    dz: f64,
    qx: f64,
    qy: f64,
    qz: f64,
    qw: f64,
    hx: f64,
    hy: f64,
    hz: f64,
) -> f64 {
    let inv = conj([qx, qy, qz, qw]);
    intersect(
        apply(inv, [x, y, z]),
        apply(inv, [dx, dy, dz]),
        [hx, hy, hz],
    )
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn ray_capsule(
    x: f64,
    y: f64,
    z: f64,
    dx: f64,
    dy: f64,
    dz: f64,
    h: f64,
    r: f64,
) -> f64 {
    let sy = if y < -h {
        y + h
    } else if y > h {
        y - h
    } else {
        0.
    };
    if x * x + sy * sy + z * z <= r * r {
        return 0.;
    }
    let mut best = MISS;
    let a = dx * dx + dz * dz;
    if a > 1e-12 {
        let b = x * dx + z * dz;
        let c = x * x + z * z - r * r;
        let disc = b * b - a * c;
        if disc >= 0. {
            let t = (-b - disc.sqrt()) / a;
            if t >= 0. && (y + t * dy).abs() <= h {
                best = t;
            }
        }
    }
    for ey in [-h, h] {
        let py = y - ey;
        let b = x * dx + py * dy + z * dz;
        let c = x * x + py * py + z * z - r * r;
        let disc = b * b - c;
        if disc >= 0. {
            let t = -b - disc.sqrt();
            if t >= 0. {
                best = best.min(t);
            }
        }
    }
    best
}

fn pieces(o: V, d: V, rows: &[f64]) -> f64 {
    let mut best = MISS;
    for row in rows.as_chunks::<10>().0 {
        let p = Pose::read(row);
        let inv = conj(p.q);
        best = best.min(intersect(
            apply(inv, sub(o, p.p)),
            apply(inv, d),
            vec(&row[7..]),
        ));
    }
    best
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn ray_pieces() -> f64 {
    run(|d| {
        let p = Pose::read(&d[6..]);
        let inv = conj(p.q);
        pieces(
            apply(inv, sub(vec(d), p.p)),
            apply(inv, vec(&d[3..])),
            &d[13..],
        )
    })
}

/// Each row carries its pose, half extents, source index and optional
/// constituent colliders. Equal-distance hits keep the first row.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn cast(range: f64) -> i32 {
    run(|data| {
        let o = vec(data);
        let d = vec(&data[3..]);
        let mut at = 6;
        let mut best = MISS;
        let mut hit = -1;
        while at < data.len() {
            let row = &data[at..];
            let p = Pose::read(row);
            let h = vec(&row[7..]);
            let n = row[11] as usize;
            at += 12 + 10 * n;
            let w = sub(p.p, o);
            let r = norm2(h);
            let t = w[0] * d[0] + w[1] * d[1] + w[2] * d[2];
            let w2 = norm2(w);
            if (t < 0. && w2 > r) || (t > range && (t - range) * (t - range) > r) || w2 - t * t > r
            {
                continue;
            }
            let inv = conj(p.q);
            let lo = apply(inv, sub(o, p.p));
            let ld = apply(inv, d);
            let mut time = intersect(lo, ld, h);
            if time > range || time >= best {
                continue;
            }
            if n > 0 {
                time = pieces(lo, ld, &row[12..12 + n * 10]);
            }
            if time <= range && time < best {
                best = time;
                hit = row[10] as i32;
            }
        }
        data[0] = best;
        hit
    })
}

/// Test whether any of `cast_count` rays (`[ox,oy,oz,dx,dy,dz,range]`) hits any of `box_count`
/// OBBs (`[px,py,pz,qx,qy,qz,qw,hx,hy,hz]`) packed sequentially in `DATA`.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn casts_cross_boxes(cast_count: usize, box_count: usize) -> bool {
    run(|data| {
        let cast_end = cast_count * 7;
        let box_end = cast_end + box_count * 10;
        if data.len() < box_end {
            return false;
        }
        let casts = &data[..cast_end];
        let boxes = &data[cast_end..box_end];
        for c in casts.as_chunks::<7>().0 {
            let o = [c[0], c[1], c[2]];
            let d = [c[3], c[4], c[5]];
            let range = c[6];
            for b in boxes.as_chunks::<10>().0 {
                let p = Pose::read(b);
                let h = [b[7], b[8], b[9]];
                let inv = conj(p.q);
                let t = intersect(apply(inv, sub(o, p.p)), apply(inv, d), h);
                if t <= range {
                    return true;
                }
            }
        }
        false
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reordering_watches_keeps_their_members_and_exit_order() {
        super::super::cargo_data(2);
        run(|d| d.fill(-1.));
        watch_layout();
        assert!(watch_arrival(1, 7, 0));
        assert!(watch_arrival(1, 3, 0));
        assert_eq!(watch_finish(1, true), 0);
        assert_eq!(watch_snapshot(), 4);
        WATCHES.with_borrow_mut(|watches| watches[1] = Watch::default());
        assert!(watch_restore());
        super::super::cargo_data(1);
        run(|d| d[0] = 1.);
        watch_layout();
        assert!(!watch_arrival(0, 7, 0));
        assert_eq!(watch_finish(0, true), 1);
        assert_eq!(run(|d| d[0]), 3.);
    }
}
