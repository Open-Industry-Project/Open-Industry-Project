//! Resolve one conveyor command and its independent deck overrides before
//! publishing to contact slots. Inputs use NaN for absent numeric commands.
use super::geometry::{V, quat, vec};
use super::run;

type Forward = [f64; 2];

fn along([fx, fz]: Forward, v: V) -> f64 {
    v[0] * fx + v[2] * fz
}

fn slope([fx, fz]: Forward, speed: f64, x: f64, y: f64) -> V {
    [speed * fx * x, speed * y, speed * fz * x]
}

fn local_x(speed: f64, [x, y, z, w]: [f64; 4]) -> V {
    [
        speed * (1. - 2. * (y * y + z * z)),
        speed * 2. * (x * y + w * z),
        speed * 2. * (x * z - w * y),
    ]
}

// A skewed roller keeps the same forward throughput as a straight belt.
fn linear(roller: bool, speed: f64, [fx, fz]: Forward, c: f64, s: f64) -> V {
    let (x, z) = if roller {
        let mag = if c.abs() > 1e-3 { speed / c } else { speed };
        ((fx * c + fz * s) * mag, (-fx * s + fz * c) * mag)
    } else {
        (speed * fx, speed * fz)
    };
    if x.is_finite() && z.is_finite() {
        [x, 0., z]
    } else {
        [0.; 3]
    }
}

fn edge(speed: f64, was: f64) -> bool {
    speed != 0. && was == 0.
}

enum Surface {
    Keep,
    Linear(V),
    Arc(V, f64),
}

struct Command {
    forward: Forward,
    velocity: V,
    arc: V,
    speed: f64,
}

impl Command {
    fn interlock(&self) -> f64 {
        if !self.arc[2].is_nan() {
            self.arc[2]
        } else if !self.speed.is_nan() {
            self.speed
        } else if !self.velocity[0].is_nan() {
            along(self.forward, self.velocity)
        } else {
            0.
        }
    }

    fn resolve(&self, row: &[f64; 14]) -> (Surface, Option<f64>) {
        let [zone, _, _, own, x, y, z, track, a, b, c, rise, tx, ty] = *row;
        // Each override is independent of the other decks on the same part.
        let own_speed = match own as u32 {
            1 => Some(x),
            2 => {
                let v = [x, y, z];
                let speed = along(self.forward, v);
                // A sorter pushing across the conveyor still counts as running.
                let read = if speed == 0. {
                    x.hypot(y).hypot(z)
                } else {
                    speed
                };
                return (Surface::Linear(v), Some(read));
            }
            3 => return (Surface::Arc([x, y, z], f64::NAN), Some(z)),
            _ => None,
        };
        let track = track as u32;
        if own_speed.is_none() && !self.arc[2].is_nan() && track != 5 {
            return (Surface::Arc(self.arc, f64::NAN), None);
        }
        let speed = own_speed.unwrap_or(if zone.is_nan() { self.speed } else { zone });
        if !speed.is_nan() {
            let surface = match track {
                1 => Some(Surface::Linear(local_x(speed, quat(&row[8..])))),
                2 | 3 => Some(Surface::Arc([a, b, c * speed], rise)),
                4 => Some(Surface::Linear([a * speed, b * speed, c * speed])),
                5 => Some(Surface::Linear([
                    speed * self.forward[0],
                    0.,
                    speed * self.forward[1],
                ])),
                _ => None,
            };
            if let Some(surface) = surface {
                return (surface, own_speed);
            }
        }
        if self.velocity[0].is_nan() || own_speed.is_some() {
            (Surface::Keep, own_speed)
        } else if matches!(track, 2..=4) {
            // A straight push would carry cargo off a turn. Run the row along
            // its own path at the commanded forward speed.
            let speed = along(self.forward, self.velocity);
            let surface = if track == 4 {
                Surface::Linear([a * speed, b * speed, c * speed])
            } else {
                Surface::Arc([a, b, c * speed], rise)
            };
            (surface, None)
        } else if !tx.is_nan() {
            (
                Surface::Linear(slope(
                    self.forward,
                    along(self.forward, self.velocity),
                    tx,
                    ty,
                )),
                None,
            )
        } else {
            (Surface::Linear(self.velocity), None)
        }
    }
}

/// The header describes the part. Each following row carries its own drive,
/// last running flags, travel geometry and optional incline tangent.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn deck_drive(kind: u32, speed: f64, cos: f64, sin: f64, radius: f64) -> bool {
    run(|d| {
        let (h, rows) = d.split_at_mut(10);
        resolve_drive(h, rows, kind, speed, cos, sin, radius)
    })
}

pub fn resolve_drive(
    h: &mut [f64],
    rows: &mut [f64],
    kind: u32,
    speed: f64,
    cos: f64,
    sin: f64,
    radius: f64,
) -> bool {
    let forward = [h[0], h[1]];
    if kind != 0 {
        h[7] = f64::NAN;
        h[8] = f64::NAN;
        if kind == 3 {
            let omega = speed / radius;
            h[2..5].fill(0.);
            if omega.is_finite() && h[5].is_finite() && h[6].is_finite() {
                h[7] = omega;
            }
        } else {
            h[2..5].copy_from_slice(&linear(kind == 2, speed, forward, cos, sin));
        }
    }
    let cmd = Command {
        forward,
        velocity: vec(&h[2..]),
        arc: vec(&h[5..]),
        speed: h[8],
    };
    let mut interlock = cmd.interlock();
    let mut moving = interlock != 0.;
    for (i, row) in rows.as_chunks_mut::<14>().0.iter_mut().enumerate() {
        let (surface, read) = cmd.resolve(row);
        if i == 0
            && let Some(own) = read
        {
            interlock = own;
        }
        let zone = row[0];
        let zoned = !zone.is_nan() && cmd.arc[2].is_nan();
        let on = zoned && zone != 0.;
        moving |= on;
        let start = (on && row[1] == 0.) || edge(read.unwrap_or(0.), row[2]);
        row[5] = f64::from(u8::from(on));
        row[6] = f64::from(u8::from(read.is_some_and(|v| v != 0.)));
        row[7] = f64::from(u8::from(start));
        match surface {
            Surface::Keep => row[0] = 0.,
            Surface::Linear(v) => {
                row[0] = 1.;
                row[1..4].copy_from_slice(&v);
            }
            Surface::Arc(v, rise) => {
                row[0] = 2.;
                row[1..4].copy_from_slice(&v);
                row[4] = rise;
            }
        }
    }
    h[0] = interlock;
    h[1] = f64::from(u8::from(moving));
    moving && h[9] == 0.
}

// JS rounds exact ties towards positive infinity, including -0.5 to -0.
fn round_readout(value: f64) -> f64 {
    let lo = value.floor();
    if value - lo < 0.5 { lo } else { value.ceil() }
}

/// Once per sampled ramp, before individual decks apply their geometry.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn drive_samples() {
    run(|d| {
        for row in d.as_chunks_mut::<4>().0 {
            let [speed, sign, rated, unit] = *row;
            let v = speed * sign;
            let feedback = if rated > 0. { (v / rated) * 30. } else { 0. };
            *row = [
                v,
                f64::from(u8::from(v != 0.)),
                feedback,
                round_readout(v / unit),
            ];
        }
    })
}

/// Each dispatch record adds six fields to the command header. A negative
/// row count selects compact incline tangents for prebound linear slots.
/// A discarded dispatch suffix must leave its edge state untouched.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn deck_batch() -> bool {
    run(|mut data| {
        while !data.is_empty() {
            let Some((h, rest)) = data.split_at_mut_checked(16) else {
                return false;
            };
            let count = h[15];
            let stride = if count < 0. { 3 } else { 14 };
            let Some(n) = (count.abs() as usize).checked_mul(stride) else {
                return false;
            };
            let Some((rows, tail)) = rest.split_at_mut_checked(n) else {
                return false;
            };
            let forward = [h[0], h[1]];
            let deck = if count < 0. { &mut [][..] } else { &mut *rows };
            let started = resolve_drive(h, deck, h[10] as u32, h[11], h[12], h[13], h[14]);
            h[9] = f64::from(u8::from(started));
            if count < 0. {
                for row in rows.as_chunks_mut::<3>().0 {
                    *row = slope(forward, h[0], row[0], row[1]);
                }
            }
            data = tail;
        }
        true
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn deck_copies() {
    run(|d| {
        for row in d.as_chunks_mut::<6>().0 {
            let speed = row[0];
            let velocity = if speed == 0. {
                [0.; 3]
            } else {
                local_x(speed, quat(&row[2..]))
            };
            row[3] = f64::from(u8::from(edge(speed, row[1])));
            row[4] = f64::from(u8::from(speed != 0.));
            row[..3].copy_from_slice(&velocity);
        }
    })
}

// Include cargo resting against a deck face and allow for contact slop.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn wake_bounds() {
    run(|d| {
        for area in d.as_chunks_mut::<6>().0 {
            for axis in 0..3 {
                area[axis] -= 0.05;
                area[axis + 3] += 0.05;
            }
        }
    })
}

/// Return candidate indices in their original order. Adjacent load pieces
/// sharing a body have identical bounds and need only one wake.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn wake_contacts(count: usize) -> usize {
    run(|d| {
        let (decks, candidates) = d.split_at_mut(count * 6);
        let mut n = 0;
        let mut last = f64::NAN;
        for i in 0..candidates.len() / 7 {
            let b = &candidates[i * 7..];
            if last == b[0] {
                continue;
            }
            last = b[0];
            if decks
                .as_chunks::<6>()
                .0
                .iter()
                .any(|a| (0..3).all(|k| b[k + 4] >= a[k] && b[k + 1] <= a[k + 3]))
            {
                candidates[n] = i as f64;
                n += 1;
            }
        }
        n
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cargo_data;

    fn input(words: &[f64]) {
        cargo_data(words.len());
        run(|d| d.copy_from_slice(words));
    }

    #[test]
    fn roller_throughput_and_slope_use_the_same_signed_speed() {
        input(&[
            0., 1., 0., 0., 0., 0., 0., 0., 0., 0., 2., -2., 0.8, 0.6, 0., -1., 0.8, 0.6, 0., 1.,
            0., 0., 0., 0., 3., 4., 0., 0., 1., 3., 1., 1., 0., 2., 0.,
        ]);
        assert!(deck_batch());
        run(|d| {
            assert_eq!(&d[..5], &[-2., 1., -1.5, 0., -2.]);
            assert_eq!(d[9], 1.);
            assert_eq!(&d[16..19], &[0., -1.2, -1.6]);
            assert_eq!(&d[19..27], &[0.5, 1., 0., 0., 0., 3., 4., 0.5]);
            assert_eq!(d[28], 0.);
        });
        input(&[0.; 15]);
        assert!(!deck_batch());
    }

    #[test]
    fn feedback_respects_direction_and_preserves_negative_zero() {
        input(&[0., -1., 1., 1., 1., -1., 2., 2., 3., -1., 0., 2.]);
        drive_samples();
        run(|d| {
            assert_eq!(d[0].to_bits(), (-0_f64).to_bits());
            assert_eq!(d[2].to_bits(), (-0_f64).to_bits());
            assert_eq!(d[3].to_bits(), (-0_f64).to_bits());
            assert_eq!(&d[4..7], &[-1., 1., -15.]);
            assert_eq!(d[7].to_bits(), (-0_f64).to_bits());
            assert_eq!(&d[8..12], &[-3., 1., 0., -1.]);
        });
        assert_eq!(round_readout(0.5_f64.next_down()), 0.);
        assert_eq!(round_readout((-0.5_f64).next_down()), -1.);
    }

    #[test]
    fn a_reversing_arc_only_starts_once_and_an_invalid_radius_stops_it() {
        for (speed, radius, was, omega, starts) in [
            (1., 2., 0., 0.5, true),
            (-1., 2., 1., -0.5, false),
            (1., 0., 1., 0., false),
        ] {
            input(&[1., 0., 0., 0., 0., 4., 5., 0., 0., was]);
            assert_eq!(deck_drive(3, speed, 0., 0., radius), starts);
            run(|d| assert_eq!(d[0], omega));
        }
    }

    #[test]
    fn a_belt_drive_follows_the_rows_of_a_swept_deck() {
        let row = |track, geometry: [f64; 4]| {
            let mut r = [f64::NAN; 14];
            r[1..7].fill(0.);
            r[7] = track;
            r[8..12].copy_from_slice(&geometry);
            r
        };
        for (kind, cos, sin) in [(1, 1., 0.), (2, 0.8, 0.6)] {
            let mut data = vec![0.; 10];
            data[0] = 0.6;
            data[1] = 0.8;
            data.extend(row(3., [4., 5., 1.25, 0.2]));
            data.extend(row(4., [0., 0.6, -0.8, f64::NAN]));
            input(&data);
            assert!(deck_drive(kind, 1.2, cos, sin, 0.));
            run(|d| {
                assert!((d[0] - 1.2).abs() < 1e-12);
                assert_eq!(d[10], 2.);
                assert_eq!(&d[11..13], &[4., 5.]);
                assert!((d[13] - 1.5).abs() < 1e-12);
                assert_eq!(d[14], 0.2);
                assert_eq!(d[24], 1.);
                assert_eq!(d[25], 0.);
                assert!((d[26] - 0.72).abs() < 1e-12);
                assert!((d[27] + 0.96).abs() < 1e-12);
            });
        }
    }

    #[test]
    fn touching_a_margin_counts_once_for_a_joined_load() {
        input(&[0., 0., 0., 1., 1., 1.]);
        wake_bounds();
        cargo_data(6 + 7 * 4);
        run(|d| {
            d[6..].copy_from_slice(&[
                2., 1.06, 0., 0., 2., 1., 1., 3., 1.05, 0., 0., 2., 1., 1., 3., 1.05, 0., 0., 2.,
                1., 1., 4., 0., -1., 0., 1., -0.05, 1.,
            ])
        });
        assert_eq!(wake_contacts(1), 2);
        run(|d| assert_eq!(&d[6..8], &[1., 3.]));
    }
}
