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
const ITEMS: usize = 23;
const STRIDE: usize = 10;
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
        shuffle,
        colors,
        marks,
        turn,
        spread,
        random_size,
        product,
        ..,
    ] = *d;
    let pallet = pallet != 0.;
    d[COUNT] = 0.;
    if used != 0. {
        d[PAUSED] = 1. - d[PAUSED];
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
            let at = ITEMS + i * STRIDE;
            if colors > 0. || marks > 0. {
                // A single draw keeps the two lists correlated even at different lengths.
                if shuffle != 0. {
                    let r = draw(&mut seed);
                    d[at] = (r * colors).floor();
                    d[at + 1] = (r * marks).floor();
                } else {
                    d[at] = d[LIST_INDEX] % colors.max(1.);
                    d[at + 1] = d[LIST_INDEX] % marks.max(1.);
                    d[LIST_INDEX] += 1.;
                }
            }
            let degrees = if spread > 0. {
                turn + (draw(&mut seed) * 2. - 1.) * spread
            } else {
                turn
            };
            d[at + 2] = degrees * PI / 180.;
            if product == 0. {
                continue;
            }
            if random_size != 0. {
                d[at + 3] = 0.4 + draw(&mut seed) * 0.4;
                d[at + 4] = 0.3 + draw(&mut seed) * 0.2;
                d[at + 5] = 0.3 + draw(&mut seed) * 0.2;
            }
            if d[TUMBLE] != 0. {
                d[at + 6..at + 10].copy_from_slice(&orientation(&mut seed));
            }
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
}
