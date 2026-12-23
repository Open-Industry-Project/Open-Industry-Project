//! Variable spawner schedules and item draws. The adapter resolves the chosen
//! palette and mark indices to project data only when an item is due.
use std::f64::consts::PI;

const SEED: usize = 15;
const ARMED: usize = 16;
const PAUSED: usize = 17;
const REMAINING: usize = 18;
const SPAWNED: usize = 19;
const LIST_INDEX: usize = 20;
const COUNT: usize = 21;
const TUMBLE: usize = 22;
// A release over an area. The other columns stay zero for a feed from one point.
const BATCH: usize = 23;
const LENGTH: usize = 24;
const WIDE: usize = 25;
const SCATTER: usize = 26;
const HALF: usize = 27;
/// How many of the last rows the adapter found room for.
const PLACED: usize = 30;
/// Items of the current release without a row yet, and the rows still waiting.
const PENDING: usize = 31;
const QUEUED: usize = 32;
const NEXT: usize = 33;
const COLUMNS: usize = 34;
const ITEMS: usize = 35;
const STRIDE: usize = 12;
const WIDTH: usize = ITEMS + 8 * STRIDE;

// Mulberry32, including the wrapping multiplies from core/rng.ts.
fn draw(seed: &mut u32) -> f64 {
    *seed = seed.wrapping_add(0x6d2b_79f5);
    let mut t = *seed;
    t = (t ^ (t >> 15)).wrapping_mul(t | 1);
    t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
    f64::from(t ^ (t >> 14)) / 4294967296.
}

/// A quaternion drawn evenly from all orientations (Shoemake's method).
fn orientation(seed: &mut u32) -> [f64; 4] {
    let (u, a, b) = (draw(seed), draw(seed) * 2. * PI, draw(seed) * 2. * PI);
    let (r, s) = ((1. - u).sqrt(), u.sqrt());
    [
        r * libm::sin(a),
        r * libm::cos(a),
        s * libm::sin(b),
        s * libm::cos(b),
    ]
}

/// Draw the colour, mark, turn, size and orientation of one item.
fn item(d: &mut [f64; WIDTH], at: usize, seed: &mut u32) {
    let (shuffle, colors, marks) = (d[8], d[9], d[10]);
    let (turn, spread, random_size, product) = (d[11], d[12], d[13], d[14]);
    if colors > 0. || marks > 0. {
        // A single draw keeps the two lists correlated even at different lengths.
        if shuffle != 0. {
            let r = draw(seed);
            d[at] = (r * colors).floor();
            d[at + 1] = (r * marks).floor();
        } else {
            d[at] = d[LIST_INDEX] % colors.max(1.);
            d[at + 1] = d[LIST_INDEX] % marks.max(1.);
            d[LIST_INDEX] += 1.;
        }
    }
    let degrees = if spread > 0. {
        turn + (draw(seed) * 2. - 1.) * spread
    } else {
        turn
    };
    d[at + 2] = degrees * PI / 180.;
    if product == 0. {
        return;
    }
    if random_size != 0. {
        d[at + 3] = 0.4 + draw(seed) * 0.4;
        d[at + 4] = 0.3 + draw(seed) * 0.2;
        d[at + 5] = 0.3 + draw(seed) * 0.2;
    }
    if d[TUMBLE] != 0. {
        d[at + 6..at + 10].copy_from_slice(&orientation(seed));
    }
}

/// Half the length and width an item can cover, seen from above.
fn footprint(d: &[f64; WIDTH]) -> [f64; 2] {
    let [x, y, z] = if d[13] != 0. {
        [0.4, 0.25, 0.25]
    } else {
        [d[HALF], d[HALF + 1], d[HALF + 2]]
    };
    if d[TUMBLE] != 0. {
        return [(x * x + y * y + z * z).sqrt(); 2];
    }
    if d[12] > 0. {
        return [(x * x + z * z).sqrt(); 2];
    }
    let turn = d[11] * PI / 180.;
    let (s, c) = (libm::sin(turn).abs(), libm::cos(turn).abs());
    [x * c + z * s, x * s + z * c]
}

/// The number of columns that leaves the most room around each item.
fn columns(d: &[f64; WIDTH]) -> f64 {
    let (n, length, width) = (d[BATCH], d[LENGTH], d[WIDE]);
    if width <= 0. {
        return if length > 0. { n } else { 1. };
    }
    if length <= 0. {
        return 1.;
    }
    let [x, z] = footprint(d).map(|v| if v > 0. { v } else { 1. });
    let (mut best, mut room) = (1., 0.);
    for columns in 1..=n as usize {
        let columns = columns as f64;
        let space = (length / columns / x).min(width / (n / columns).ceil() / z);
        if space > room {
            (best, room) = (columns, space);
        }
    }
    best
}

fn scatter(d: &mut [f64; WIDTH], at: usize, seed: &mut u32) {
    let [x, z] = footprint(d);
    d[at + 10] = (draw(seed) - 0.5) * (d[LENGTH] - 2. * x).max(0.);
    d[at + 11] = (draw(seed) - 0.5) * (d[WIDE] - 2. * z).max(0.);
}

/// Release items over an area. A row stays queued until the adapter finds its
/// space clear, so a release that has begun always finishes.
fn area(d: &mut [f64; WIDTH]) {
    let (dt, enabled, rate) = (d[0], d[2] != 0. && d[PAUSED] == 0. && d[4] > 0., d[4]);
    let mut seed = d[SEED] as u32;
    let placed = d[PLACED] as usize;
    d[PLACED] = 0.;
    d[SPAWNED] += placed as f64;
    d.copy_within(ITEMS + placed * STRIDE.., ITEMS);
    let kept = d[QUEUED] as usize - placed;
    d[QUEUED] = kept as f64;
    if d[SCATTER] != 0. {
        // Look for room somewhere else.
        for i in 0..kept {
            scatter(d, ITEMS + i * STRIDE, &mut seed);
        }
    }
    if !enabled {
        if d[6] != 0. {
            d[ARMED] = 0.;
        } else if d[7] == 0. {
            d[REMAINING] = (d[REMAINING] - dt).max(0.);
        }
    } else {
        if d[ARMED] == 0. {
            d[ARMED] = 1.;
            d[REMAINING] = 0.;
        }
        d[REMAINING] -= dt;
        if d[REMAINING] <= 0. {
            if d[PENDING] + d[QUEUED] > 0. {
                // The next release waits for this one, and none are saved up.
                d[REMAINING] = 0.;
            } else {
                let period = 60. * d[BATCH] / rate;
                d[REMAINING] += if d[5] != 0. {
                    period
                } else {
                    period * (0.5 + draw(&mut seed))
                };
                d[REMAINING] = d[REMAINING].max(0.);
                d[PENDING] = d[BATCH];
                d[NEXT] = 0.;
                d[COLUMNS] = columns(d);
            }
        }
    }
    while d[QUEUED] < 8. && d[PENDING] > 0. {
        let at = ITEMS + d[QUEUED] as usize * STRIDE;
        d[at..at + STRIDE].fill(0.);
        item(d, at, &mut seed);
        if d[SCATTER] != 0. {
            scatter(d, at, &mut seed);
        } else {
            let (i, n) = (d[NEXT], d[COLUMNS]);
            let rows = (d[BATCH] / n).ceil();
            d[at + 10] = ((i % n + 0.5) / n - 0.5) * d[LENGTH];
            d[at + 11] = (((i / n).floor() + 0.5) / rows - 0.5) * d[WIDE];
        }
        d[NEXT] += 1.;
        d[PENDING] -= 1.;
        d[QUEUED] += 1.;
    }
    // Use holds the items that are left as well.
    d[COUNT] = if d[PAUSED] != 0. { 0. } else { d[QUEUED] };
    d[SEED] = f64::from(seed);
}

pub fn step(data: &mut [f64]) -> bool {
    let Ok(d): Result<&mut [f64; WIDTH], _> = data.try_into() else {
        return false;
    };
    let [
        dt,
        used,
        enabled,
        pallet,
        rate,
        fixed,
        rearm,
        keep_spacing,
        ..,
    ] = *d;
    let pallet = pallet != 0.;
    d[COUNT] = 0.;
    if used != 0. {
        d[PAUSED] = 1. - d[PAUSED];
    }
    if d[BATCH] > 0. {
        area(d);
        return true;
    }
    if enabled == 0. || d[PAUSED] != 0. || rate <= 0. {
        if pallet || rearm != 0. {
            d[ARMED] = 0.;
        } else if keep_spacing == 0. {
            d[REMAINING] = (d[REMAINING] - dt).max(0.);
        }
        return true;
    }
    if d[ARMED] == 0. {
        d[ARMED] = 1.;
        d[REMAINING] = 0.;
    }
    let period = 60. / rate;
    let mut seed = d[SEED] as u32;
    d[REMAINING] -= dt;
    for i in 0..if pallet { 4 } else { 8 } {
        if d[REMAINING] > 0. {
            break;
        }
        d[REMAINING] += if fixed != 0. {
            period
        } else {
            (period * (0.5 + draw(&mut seed))).max(dt)
        };
        if !pallet {
            item(d, ITEMS + i * STRIDE, &mut seed);
        }
        d[COUNT] += 1.;
        d[SPAWNED] += 1.;
    }
    d[SEED] = f64::from(seed);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed() -> [f64; WIDTH] {
        let mut d = [0.; WIDTH];
        d[0] = 0.01;
        d[2] = 1.;
        d[4] = 60.;
        d[14] = 1.;
        d
    }

    #[test]
    fn jitter_palette_marks_turn_and_size_follow_sdk_draw_order() {
        let mut d = feed();
        d[8..14].copy_from_slice(&[1., 4., 2., 10., 15., 1.]);
        assert!(step(&mut d));
        let unit = 4294967296.;
        assert_eq!(d[REMAINING], -0.01 + (0.5 + 1144304738. / unit));
        assert_eq!(&d[ITEMS..ITEMS + 2], &[0., 0.]);
        assert_eq!(
            d[ITEMS + 2],
            (10. + (958946056. / unit * 2. - 1.) * 15.) * PI / 180.
        );
        assert_eq!(d[ITEMS + 3], 0.4 + 627933444. / unit * 0.4);
        assert_eq!(d[ITEMS + 4], 0.3 + 2007157716. / unit * 0.2);
        assert_eq!(d[ITEMS + 5], 0.3 + 2340967985. / unit * 0.2);
    }

    #[test]
    fn tumble_points_items_evenly_in_every_direction() {
        let mut d = feed();
        d[0] = 1.;
        d[5] = 1.;
        d[TUMBLE] = 1.;
        // The mean of each axis's square is 1/3 only when all directions are equally likely.
        let (mut mean, mut square) = ([0.; 3], [0.; 3]);
        const N: usize = 20_000;
        for _ in 0..N {
            step(&mut d);
            assert!(d[COUNT] >= 1.);
            let [x, y, z, w] = d[ITEMS + 6..ITEMS + 10] else {
                panic!()
            };
            assert!((x * x + y * y + z * z + w * w - 1.).abs() < 1e-12);
            // Where the item's own up axis points.
            let up = [
                2. * (x * y - w * z),
                1. - 2. * (x * x + z * z),
                2. * (y * z + w * x),
            ];
            for i in 0..3 {
                mean[i] += up[i] / N as f64;
                square[i] += up[i] * up[i] / N as f64;
            }
        }
        for i in 0..3 {
            assert!(mean[i].abs() < 0.02, "{mean:?}");
            assert!((square[i] - 1. / 3.).abs() < 0.01, "{square:?}");
        }
    }

    #[test]
    fn held_intervals_never_bank_a_burst_and_pallets_rearm() {
        for pallet in [0., 1.] {
            let mut d = feed();
            d[3] = pallet;
            d[5] = 1.;
            step(&mut d);
            d[2] = 0.;
            step(&mut d);
            d[2] = 1.;
            step(&mut d);
            assert_eq!(d[COUNT], pallet);
            d[2] = 0.;
            for _ in 0..500 {
                step(&mut d);
            }
            d[2] = 1.;
            step(&mut d);
            assert_eq!(d[COUNT], 1.);
        }
    }

    /// Rows of one release, placing every item at once.
    fn places(d: &mut [f64; WIDTH]) -> Vec<[f64; 2]> {
        let mut out = Vec::new();
        for _ in 0..60 {
            step(d);
            for row in d[ITEMS..].chunks(STRIDE).take(d[COUNT] as usize) {
                out.push([row[10], row[11]]);
            }
            d[PLACED] = d[COUNT];
        }
        out
    }

    fn area_feed(batch: f64, length: f64, width: f64) -> [f64; WIDTH] {
        let mut d = feed();
        d[4] = 60.;
        d[5] = 1.;
        d[BATCH] = batch;
        d[LENGTH] = length;
        d[WIDE] = width;
        d[HALF..HALF + 3].copy_from_slice(&[0.3, 0.2, 0.2]);
        d
    }

    #[test]
    fn a_grid_fills_the_area_evenly_with_room_for_the_items() {
        // Twelve 0.6 x 0.4 m boxes fit a 2 x 1.8 m area only as 3 across and 4 deep.
        let at = places(&mut area_feed(12., 2., 1.8));
        assert_eq!(at.len(), 12);
        for (i, [x, z]) in at.into_iter().enumerate() {
            assert!((x - ((i % 3) as f64 - 1.) * 2. / 3.).abs() < 1e-12);
            assert!((z - ((i / 3) as f64 - 1.5) * 0.45).abs() < 1e-12);
        }
        let line = places(&mut area_feed(4., 4., 0.));
        assert_eq!(line, [[-1.5, 0.], [-0.5, 0.], [0.5, 0.], [1.5, 0.]]);
    }

    #[test]
    fn scattered_items_stay_inside_the_area() {
        let mut d = area_feed(40., 3., 2.);
        d[SCATTER] = 1.;
        let at = places(&mut d);
        assert_eq!(at.len(), 40);
        let most = |i: usize| at.iter().map(|p| p[i].abs()).fold(0., f64::max);
        assert!(most(0) <= 1.2 && most(0) > 1., "{}", most(0));
        assert!(most(1) <= 0.8 && most(1) > 0.6, "{}", most(1));
    }

    #[test]
    fn a_blocked_item_waits_unchanged_and_later_releases_do_not_pile_up() {
        let mut d = area_feed(3., 0., 0.);
        d[TUMBLE] = 1.;
        step(&mut d);
        let first = d[ITEMS + 6..ITEMS + 10].to_vec();
        for _ in 0..2000 {
            step(&mut d);
            assert_eq!((d[COUNT], d[SPAWNED]), (3., 0.));
        }
        assert_eq!(first, &d[ITEMS + 6..ITEMS + 10]);
        // The gate closes. What was released still comes out, and nothing more.
        d[2] = 0.;
        for left in [2., 1., 0., 0.] {
            d[PLACED] = d[COUNT].min(1.);
            step(&mut d);
            assert_eq!(d[COUNT], left);
        }
        assert_eq!(d[SPAWNED], 3.);
    }

    #[test]
    fn the_feed_rate_counts_items_whatever_the_release_size() {
        for batch in [1., 5., 25.] {
            let mut d = area_feed(batch, 5., 5.);
            d[4] = 300.;
            for _ in 0..6000 {
                step(&mut d);
                d[PLACED] = d[COUNT];
            }
            assert!((d[SPAWNED] - 300.).abs() <= batch, "{batch} {}", d[SPAWNED]);
        }
    }
}
