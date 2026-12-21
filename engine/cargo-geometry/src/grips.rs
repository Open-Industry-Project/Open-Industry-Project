//! Gripper commands and cargo poses.
use super::{assembly::turn, geometry::*, run};
use std::{cell::RefCell, f64::consts::PI};

#[derive(Clone, Copy)]
struct Held {
    id: u32,
    offset: Pose,
    reach: f64,
}

// One instance per world. Zero means unbound. A bound empty gripper stays
// latched after another holder took its load, until the next open command.
#[derive(Clone, Default)]
pub(super) struct Grips {
    slots: Vec<Vec<Held>>,
    free: Vec<usize>,
}

impl Grips {
    fn allocate(&mut self) -> usize {
        self.free.pop().unwrap_or_else(|| {
            self.slots.push(Vec::new());
            self.slots.len()
        })
    }
}

thread_local! {
    pub(super) static GRIPS: RefCell<Grips> = RefCell::default();
}

const IDLE: u32 = 0;
const SEEK: u32 = 1;
const CARRY: u32 = 2;
const OPEN: u32 = 3;

/// Scale the authored pickup volume in place and return a conservative
/// radius for the floor grid. Cups reach the surface of a box, so include
/// the largest cargo radius when looking up centres.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_volume(zone: bool, scale: f64, reach: f64, row_radius: f64) -> f64 {
    run(|d| {
        let radius = if zone {
            for value in &mut d[7..13] {
                *value *= scale;
            }
            let corner = std::array::from_fn(|i| d[7 + i] + d[10 + i].abs());
            norm2(corner).sqrt()
        } else {
            d[7] = (d[7].max(d[8]).max(d[9]) + reach) * scale;
            d[7].abs() + row_radius
        };
        radius + 1e-6
    })
}

fn grip_action(slot: usize, closed: bool, cargo: bool) -> u32 {
    match (closed, slot) {
        (true, 0) if cargo => SEEK,
        (_, 0) => IDLE,
        (false, _) => OPEN,
        (true, _) => GRIPS.with_borrow(|g| {
            if g.slots[slot - 1].is_empty() {
                IDLE
            } else {
                CARRY
            }
        }),
    }
}

/// One rig in command order. Replace (slot, closed) by (action, reach).
/// A parked empty hand must resume seeking when cargo arrives. A hand whose
/// load was taken has a slot and must wait for an open command instead.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_plan(cargo: bool) -> bool {
    run(|d| {
        let mut waiting = false;
        for row in d.as_chunks_mut::<2>().0 {
            let slot = row[0] as usize;
            let closed = row[1] != 0.;
            waiting |= slot == 0 && closed;
            let action = grip_action(slot, closed, cargo);
            row[0] = action as f64;
            row[1] = if action == CARRY {
                grip_width(slot)
            } else {
                -1.
            };
        }
        waiting
    })
}

// Remove twist around the freest axis first. A bottle can spin about
// its axis without that spin counting against its allowed tilt.
fn within_axes(limit: V, held: Q, actual: Q) -> bool {
    let mut d = mul(conj(held), actual);
    let mut order = [0, 1, 2];
    order.sort_by(|&a, &b| limit[b].total_cmp(&limit[a]));
    for k in order {
        let n = d[k].hypot(d[3]);
        if n < 1e-9 {
            continue;
        }
        let twist = 2. * d[k].abs().atan2(d[3].abs()) * 180. / PI;
        if twist > limit[k] + 1e-6 {
            return false;
        }
        let mut undo = [0., 0., 0., d[3] / n];
        undo[k] = -d[k] / n;
        d = mul(d, undo);
    }
    true
}

fn scaled_pose(d: &[f64], scale: f64) -> Pose {
    let mut pose = Pose::read(d);
    pose.p = pose.p.map(|x| x * scale);
    pose
}

/// The candidates already intersect the pickup volume. A part-specific
/// gripper takes one loose piece, nearest to its seat, breaking ties by id.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_select(scale: f64, reach: f64, turns: u32) -> i32 {
    run(|d| {
        let frame = Pose::read(d);
        let seat = scaled_pose(&d[7..], scale);
        let limit = vec(&d[14..]);
        let mut best = (f64::INFINITY, f64::INFINITY);
        let mut index = -1;
        for (i, row) in d[17..].as_chunks::<10>().0.iter().enumerate() {
            if row[8] == 0. || row[9] != 0. {
                continue;
            }
            let p = frame.relative(Pose::read(row));
            let distance = norm2(sub(p.p, seat.p)).sqrt();
            let key = (distance, row[7]);
            if distance > reach * scale || key >= best {
                continue;
            }
            let fits = match turns {
                1 => turn(seat.q, p.q) <= limit[0],
                3 => within_axes(limit, seat.q, p.q),
                _ => true,
            };
            if fits {
                best = key;
                index = i as i32;
            }
        }
        index
    })
}

// A clamp closes against the outer edge on either side of its X axis.
// Joined pieces share one body, so project its entire world bounds.
fn reach(frame: Pose, offset: Pose, shape: &[f64], joined: bool) -> f64 {
    let (centre, axis, half) = if joined {
        let b = Bounds::read(shape);
        let mid = add(b.lo, b.hi).map(|x| x / 2.);
        (
            apply(conj(frame.q), sub(mid, frame.p))[0],
            apply(frame.q, [1., 0., 0.]),
            sub(b.hi, b.lo).map(|x| x / 2.),
        )
    } else {
        let [x, y, z, w] = offset.q;
        let row = [
            1. - 2. * (y * y + z * z),
            2. * (x * y - z * w),
            2. * (x * z + y * w),
        ];
        (offset.p[0], row, vec(shape))
    };
    (0..3).fold(centre.abs(), |r, i| r + axis[i].abs() * half[i])
}

/// Read poses after claim, since taking a deformable parcel replaces its
/// body. Return one fork entry face per load in input order.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_capture(scale: f64, snap: bool) -> usize {
    GRIPS.with_borrow_mut(|g| {
        let slot = g.allocate();
        let load = &mut g.slots[slot - 1];
        run(|d| {
            let frame = Pose::read(d);
            let seat = snap.then(|| scaled_pose(&d[7..], scale));
            for i in (14..d.len()).step_by(15) {
                let row = &d[i..];
                let offset = seat.unwrap_or_else(|| frame.relative(Pose::read(row)));
                let held = Held {
                    id: row[7] as u32,
                    offset,
                    reach: reach(frame, offset, &row[9..], row[8] != 0.) / scale,
                };
                let axis = apply(offset.q, [1., 0., 0.]);
                d[load.len()] = f64::from(axis[0].abs() >= axis[2].abs());
                load.push(held);
            }
        });
        slot
    })
}

// Capture local offsets directly. Re-measuring after a snapped pickup can
// yield a different offset until the next hand command reaches the body.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_checkpoint(slot: usize) -> usize {
    GRIPS.with_borrow(|g| {
        let load = &g.slots[slot - 1];
        super::cargo_data(load.len() * 9);
        run(|d| {
            for (row, held) in d.as_chunks_mut::<9>().0.iter_mut().zip(load) {
                held.offset.write(row);
                row[7] = held.id as f64;
                row[8] = held.reach;
            }
            d.len()
        })
    })
}

// A zero-length record restores the latch on a hand whose load was taken.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_restore() -> usize {
    GRIPS.with_borrow_mut(|g| {
        let slot = g.allocate();
        run(|d| {
            g.slots[slot - 1].extend(d.as_chunks::<9>().0.iter().map(|r| Held {
                offset: Pose::read(r),
                id: r[7] as u32,
                reach: r[8],
            }));
        });
        slot
    })
}

fn grip_width(slot: usize) -> f64 {
    GRIPS.with_borrow(|g| {
        g.slots[slot - 1]
            .iter()
            .map(|h| h.reach)
            .fold(-1., f64::max)
    })
}

/// Replace the hand pose with target poses and body ids.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_follow(slot: usize) -> usize {
    GRIPS.with_borrow(|g| {
        let load = &g.slots[slot - 1];
        super::cargo_data(load.len() * 8);
        run(|d| {
            let frame = Pose::read(d);
            for (row, held) in d.as_chunks_mut::<8>().0.iter_mut().zip(load) {
                frame.compose(held.offset).write(row);
                row[7] = held.id as f64;
            }
        });
        load.len()
    })
}

/// A transfer releases the entire stack so the remaining cargo can fall.
/// Latch only when another holder took the load out of a closed hand.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_release(slot: usize, taken: bool) -> usize {
    GRIPS.with_borrow_mut(|g| {
        let load = &mut g.slots[slot - 1];
        let n = load.len();
        super::cargo_data(n);
        run(|d| {
            for (id, held) in d.iter_mut().zip(load.drain(..)) {
                *id = held.id as f64;
            }
        });
        if !taken {
            g.free.push(slot);
        }
        n
    })
}

/// A removed body leaves the other offsets intact and never latches the hand.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn grip_forget(slot: usize, id: u32) -> bool {
    GRIPS.with_borrow_mut(|g| {
        let load = &mut g.slots[slot - 1];
        load.retain(|h| h.id != id);
        if !load.is_empty() {
            return true;
        }
        g.free.push(slot);
        false
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: Q = [0., 0., 0., 1.];

    fn about(i: usize, angle: f64) -> Q {
        let (s, c) = (angle.to_radians() / 2.).sin_cos();
        let mut q = [0., 0., 0., c];
        q[i] = s;
        q
    }

    #[test]
    fn scaled_grid_query_covers_the_pickup_volume() {
        crate::cargo_data(13);
        run(|d| d[7..].copy_from_slice(&[1., 2., 2., -2., 2., -10.]));
        assert_eq!(grip_volume(true, 1.5, 0., 5.), 19.5 + 1e-6);
        run(|d| assert_eq!(&d[7..], &[1.5, 3., 3., -3., 3., -15.]));
        assert_eq!(grip_volume(false, 2., 0.5, 1.), 8. + 1e-6);
        assert_eq!(run(|d| d[7]), 7.);
    }

    #[test]
    fn total_turn_ignores_quaternion_sign() {
        let q = about(1, 9.);
        assert!(turn(ID, q) < 10.);
        assert!(turn(ID, q.map(|v| -v)) < 10.);
        let [_, y, _, w] = about(1, 11.);
        let v = y / 2_f64.sqrt();
        assert!(turn(ID, [v, v, 0., w]) > 10.);
    }

    #[test]
    fn twist_is_measured_on_each_seat_axis() {
        let limit = [5., 20., 5.];
        let seat = mul(about(0, 90.), about(2, 30.));
        for (i, angle, fits) in [
            (1, 19., true),
            (1, 21., false),
            (0, 6., false),
            (2, 4., true),
        ] {
            assert_eq!(within_axes(limit, seat, mul(seat, about(i, angle))), fits);
        }
        assert!(within_axes([5., 180., 5.], seat, mul(seat, about(1, 140.))));
        assert!(!within_axes(
            [180., 5., 180.],
            seat,
            mul(seat, about(1, 10.))
        ));
    }

    #[test]
    fn free_spin_does_not_change_tilt_limits() {
        for angle in [0., 45., 90., 150., 170., 179., 180., -120.] {
            let yaw = about(1, angle);
            for (i, tilt, fits) in [
                (0, 0., true),
                (0, 2., true),
                (2, -2., true),
                (0, 10., false),
                (2, 10., false),
            ] {
                assert_eq!(
                    within_axes([5., 180., 5.], ID, mul(about(i, tilt), yaw)),
                    fits
                );
            }
        }
    }

    #[test]
    fn nearest_loose_piece_breaks_ties_by_id() {
        crate::cargo_data(17 + 4 * 10);
        run(|d| {
            d.fill(0.);
            d[6] = 1.;
            d[7] = 1.;
            d[13] = 1.;
            for (i, row) in d[17..].as_chunks_mut::<10>().0.iter_mut().enumerate() {
                row[0] = [2.5, 2., 2., 1.5][i];
                row[6] = 1.;
                row[7] = [40., 30., 20., 10.][i];
                row[8] = f64::from(i != 1);
                row[9] = f64::from(i == 2);
            }
        });
        assert_eq!(grip_select(2., 0.25, 0), 3);
        assert_eq!(grip_select(2., 0.24, 0), -1);
    }

    fn capture() -> usize {
        crate::cargo_data(14 + 2 * 15);
        run(|d| {
            d.fill(0.);
            d[6] = 1.;
            for (i, row) in d[14..].as_chunks_mut::<15>().0.iter_mut().enumerate() {
                row[0] = i as f64;
                row[6] = 1.;
                row[7] = (i + 1) as f64;
                row[9] = 0.5;
            }
        });
        grip_capture(2., false)
    }

    #[test]
    fn rig_plans_distinguish_waiting_from_taken_and_report_a_release_immediately() {
        let held = capture();
        let taken = capture();
        grip_release(taken, true);
        crate::cargo_data(8);
        for cargo in [false, true] {
            run(|d| d.copy_from_slice(&[held as f64, 1., taken as f64, 1., 0., 1., 0., 0.]));
            assert!(grip_plan(cargo));
            let empty = if cargo { SEEK } else { IDLE };
            run(|d| {
                assert_eq!(
                    d,
                    &[
                        CARRY as f64,
                        0.75,
                        IDLE as f64,
                        -1.,
                        empty as f64,
                        -1.,
                        IDLE as f64,
                        -1.
                    ]
                )
            });
        }
        crate::cargo_data(4);
        run(|d| d.copy_from_slice(&[held as f64, 0., taken as f64, 1.]));
        assert!(!grip_plan(true));
        run(|d| assert_eq!(d, &[OPEN as f64, -1., IDLE as f64, -1.]));
        grip_release(held, false);
        grip_release(taken, false);
    }

    #[test]
    fn checkpoint_restores_the_stack_and_empty_latch_in_new_slots() {
        let slot = capture();
        assert_eq!(grip_checkpoint(slot), 18);
        let saved = run(|d| d.to_vec());
        assert_eq!(grip_release(slot, true), 2);
        assert_eq!(grip_checkpoint(slot), 0);
        let latch = grip_restore();
        assert_eq!(grip_action(latch, true, true), IDLE);
        assert_eq!(grip_release(latch, false), 0);
        for _ in 0..2 {
            crate::cargo_data(saved.len());
            run(|d| d.copy_from_slice(&saved));
            let copy = grip_restore();
            assert_eq!(grip_width(copy), 0.75);
            crate::cargo_data(7);
            run(|d| d.copy_from_slice(&[1., 2., 3., 0., 0., 0., 1.]));
            assert_eq!(grip_follow(copy), 2);
            run(|d| assert_eq!(&d[8..], &[2., 2., 3., 0., 0., 0., 1., 2.]));
            assert_eq!(grip_release(copy, false), 2);
        }
    }

    #[test]
    fn transfer_releases_the_stack_and_latches_until_open() {
        assert_eq!(grip_action(0, true, true), SEEK);
        let slot = capture();
        assert_eq!(grip_action(slot, true, false), CARRY);
        assert_eq!(grip_width(slot), 0.75);
        assert_eq!(grip_release(slot, true), 2);
        run(|d| assert_eq!(d, &[1., 2.]));
        assert_eq!(grip_action(slot, true, true), IDLE);
        assert_eq!(grip_width(slot), -1.);
        assert_eq!(grip_action(slot, false, false), OPEN);
        assert_eq!(grip_release(slot, false), 0);
        assert_eq!(capture(), slot);
        assert_eq!(grip_release(slot, false), 2);
    }

    #[test]
    fn removing_one_body_keeps_the_other_live_without_a_latch() {
        let slot = capture();
        assert!(grip_forget(slot, 2));
        assert_eq!(grip_width(slot), 0.25);
        crate::cargo_data(7);
        run(|d| d.copy_from_slice(&[3., 4., 5., 0., 0., 0., 1.]));
        assert_eq!(grip_follow(slot), 1);
        run(|d| assert_eq!(d, &[3., 4., 5., 0., 0., 0., 1., 1.]));
        assert!(!grip_forget(slot, 1));
        assert_eq!(capture(), slot);
        assert_eq!(grip_release(slot, false), 2);
    }
}
