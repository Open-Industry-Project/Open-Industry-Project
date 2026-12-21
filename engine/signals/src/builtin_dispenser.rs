//! The dispenser grips individual pallets. A released position stays empty while
//! the other grippers lift the remaining stack clear of the outgoing pallet.
use crate::math::approach;

const MAX: usize = 10;
const PITCH: f64 = 0.135;
const HOLD: f64 = 0.25;
const STROKE: f64 = 0.23;
const SET_GAP: f64 = 0.012;
const INDEX_HEIGHT: f64 = SET_GAP + PITCH + 0.01;
const DWELL: f64 = 0.15;
const AUTO_WAIT: f64 = 1.5;
const REFILL_WAIT: f64 = 12.;
const LOAD_SETTLE: f64 = 2.;
const SPAWN_BATCH: usize = 8;

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Start,
    Idle,
    Lower,
    Release,
    Index,
    Engage,
    Separate,
    Takeup,
    Raise,
    Refill,
}
use Phase::*;

/// The first 17 words are inputs, followed by commands and 15 private state
/// words. A zeroed state starts a fresh magazine. See builtinDispenser.ts.
pub fn step(data: &mut [f64]) -> bool {
    let Some((io, state)) = data.split_first_chunk_mut::<45>() else {
        return false;
    };
    let Ok(state): Result<&mut [f64; 15], _> = state.try_into() else {
        return false;
    };
    let [
        phase,
        mut lift,
        mut fork,
        bottom,
        held,
        mut stack_y,
        making,
        made,
        gripped,
        mut wait,
        pending,
        mut clear_for,
        mut empty_for,
        mut load_for,
        mut dispensed,
    ] = *state;
    let phases = [
        Start, Idle, Lower, Release, Index, Engage, Separate, Takeup, Raise, Refill,
    ];
    let Some(mut phase) = phases.get(phase as usize).copied() else {
        return false;
    };
    let mut bottom = bottom as usize;
    let mut held = held != 0.;
    let mut making = making as usize;
    let mut made = made as usize;
    let mut gripped = gripped as u16;
    let mut pending = pending != 0.;

    let cap = (io[0].round() as usize).clamp(1, MAX);
    let auto_feed = io[2] != 0.;
    let auto_refill = io[3] != 0.;
    let dt = io[6];
    let driven = io[7] != 0.;
    let enabled = io[9] != 0.;
    let seated = io[10] >= 1.;
    let bay_clear = io[13] == 0.;
    let magazine = io[14] as usize;
    let measured = io[15] as u16;
    let blink = io[16] < 0.5;

    // Spawn one tick after closing the grippers. The host accepts eight per tick.
    let batch = making.saturating_sub(made).min(SPAWN_BATCH);
    io[26] = batch as f64;
    for y in &mut io[27..27 + batch] {
        *y = stack_y + made as f64 * PITCH + PITCH / 2. + 0.001;
        made += 1;
    }
    if phase == Start {
        let standing = seated && io[11] >= 1.;
        let placed = (io[12] as usize).min(cap);
        let stock = (io[1].round() as usize).min(cap);
        if !standing && (placed > 0 || stock > 0) {
            lift = HOLD;
            held = true;
            if placed > 0 {
                bottom = cap - placed;
            } else {
                bottom = cap - stock;
                making = stock;
            }
        } else {
            bottom = MAX;
            fork = STROKE;
        }
        phase = Idle;
    }

    let left = cap.saturating_sub(bottom);
    pending |= io[8] != 0.;
    if !driven {
        clear_for = if bay_clear && phase == Idle {
            clear_for + dt
        } else {
            0.
        };
        pending |= auto_feed && clear_for >= AUTO_WAIT && left > 0;
    }
    // Dropping enable cancels outstanding requests and freezes a cycle in progress.
    pending &= enabled;
    let v = if enabled { io[4].max(0.01) * dt } else { 0. };
    let fv = if enabled {
        STROKE / io[5].max(0.05) * dt
    } else {
        0.
    };
    let parked = left == 0 && phase == Idle;
    if parked && enabled {
        held = false;
        lift = approach(lift, 0., v);
        fork = approach(fork, STROKE, fv);
        load_for = if seated && magazine >= 2 && lift == 0. && fork == STROKE {
            load_for + dt
        } else {
            0.
        };
        if load_for >= LOAD_SETTLE {
            bottom = cap - magazine.min(cap);
            gripped = 0;
            load_for = 0.;
            empty_for = 0.;
            phase = Takeup;
            wait = DWELL;
        } else {
            empty_for = if magazine == 0 { empty_for + dt } else { 0. };
            if auto_refill && empty_for >= REFILL_WAIT {
                empty_for = 0.;
                phase = Refill;
            }
        }
    } else {
        load_for = 0.;
        empty_for = 0.;
    }

    match phase {
        _ if !enabled => {}
        _ if wait > 0. => wait -= dt,
        Idle => {
            // Only skip a lost pallet after a confirmed grip. A closing jaw
            // or the editor preview may have no feedback yet.
            gripped |= measured;
            while held && bottom < cap && (gripped & !measured) & (1 << bottom) != 0 {
                gripped &= !(1 << bottom);
                bottom += 1;
            }
            if pending && bottom < cap && bay_clear {
                pending = false;
                phase = Lower;
            }
        }
        Lower => {
            lift = approach(lift, SET_GAP, v);
            if lift == SET_GAP {
                if bottom >= cap {
                    return false;
                }
                gripped &= !(1 << bottom);
                bottom += 1;
                dispensed += 1.;
                stack_y = lift + PITCH;
                phase = Release;
                wait = DWELL;
            }
        }
        Release => {
            fork = approach(fork, STROKE, fv);
            if fork == STROKE {
                phase = Index;
                wait = DWELL;
            }
        }
        Index => {
            lift = approach(lift, INDEX_HEIGHT, v);
            if lift == INDEX_HEIGHT {
                phase = Engage;
                wait = DWELL;
            }
        }
        Engage => {
            fork = approach(fork, 0., fv);
            if fork == 0. {
                phase = Separate;
                wait = DWELL;
            }
        }
        Separate | Raise => {
            lift = approach(lift, HOLD, v);
            if lift == HOLD {
                phase = Idle;
            }
        }
        Takeup => {
            lift = approach(lift, 0., v);
            if lift == 0. {
                fork = approach(fork, 0., fv);
                if fork == 0. {
                    held = true;
                    phase = Raise;
                    wait = DWELL;
                }
            }
        }
        Refill => {
            fork = approach(fork, 0., fv);
            if fork == 0. {
                lift = approach(lift, HOLD, v);
                if lift == HOLD {
                    bottom = 0;
                    held = true;
                    making = cap;
                    made = 0;
                    gripped = 0;
                    phase = Idle;
                }
            }
        }
        Start => unreachable!(),
    }

    stack_y = if matches!(phase, Release | Index | Engage) {
        approach(stack_y, INDEX_HEIGHT, v)
    } else {
        lift
    };
    let mut closed = 0u16;
    for (i, y) in io[35..45].iter_mut().enumerate() {
        *y = if i >= bottom && i < cap {
            if held {
                closed |= 1 << i;
            }
            stack_y + (i - bottom) as f64 * PITCH
        } else {
            -40.
        };
    }
    let remaining = cap.saturating_sub(bottom);
    let busy = pending || phase != Idle;
    let ready = !busy && remaining > 0;
    let low = if remaining == 0 {
        blink
    } else {
        remaining <= 2
    };
    let feeding = !driven && auto_feed && bay_clear && clear_for < AUTO_WAIT;
    let loading = parked
        && enabled
        && (lift != 0. || fork != STROKE || load_for > 0. || (auto_refill && empty_for > 0.));
    let wake = if busy || wait > 0. || made < making || feeding || left != remaining || loading {
        -1.
    } else if remaining > 0 {
        0.
    } else if blink {
        0.5
    } else {
        1.
    };

    io[17..26].copy_from_slice(&[
        lift - HOLD,
        fork,
        ready.into(),
        low.into(),
        busy.into(),
        dispensed,
        remaining as f64,
        wake,
        closed.into(),
    ]);
    *state = [
        phase as u8 as f64,
        lift,
        fork,
        bottom as f64,
        held.into(),
        stack_y,
        making as f64,
        made as f64,
        gripped.into(),
        wait,
        pending.into(),
        clear_for,
        empty_for,
        load_for,
        dispensed,
    ];
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dispenser() -> [f64; 60] {
        let mut row = [0.; 60];
        row[0] = MAX as f64;
        row[4] = 0.6;
        row[5] = 0.2;
        row[6] = 1. / 60.;
        row[9] = 1.;
        row
    }

    #[test]
    fn stock_spawns_into_closed_grips_in_two_batches() {
        let mut row = dispenser();
        row[1] = 10.;
        assert!(step(&mut row));
        assert_eq!(&row[23..27], &[10., -1., 1023., 0.]);
        assert!(step(&mut row));
        assert_eq!(row[26], 8.);
        assert_eq!(row[27], HOLD + PITCH / 2. + 0.001);
        assert!(step(&mut row));
        assert_eq!(row[26], 2.);
        assert_eq!(row[28], HOLD + 9. * PITCH + PITCH / 2. + 0.001);
        assert_eq!(row[24], 0.);
    }

    #[test]
    fn blocked_request_then_frozen_lowering_releases_only_one_pallet() {
        let mut row = dispenser();
        row[8] = 1.;
        row[12] = 2.;
        row[13] = 1.;
        assert!(step(&mut row));
        assert_eq!(&row[21..24], &[1., 0., 2.]);
        row[8] = 0.;
        for _ in 0..120 {
            assert!(step(&mut row));
        }
        assert_eq!(row[17], 0.);
        row[13] = 0.;
        for _ in 0..10 {
            assert!(step(&mut row));
        }
        let height = row[17];
        assert!(height < 0.);
        row[9] = 0.;
        for _ in 0..120 {
            assert!(step(&mut row));
        }
        assert_eq!(row[17], height);
        assert_eq!(row[25], 768.);
        row[9] = 1.;
        for _ in 0..200 {
            assert!(step(&mut row));
        }
        assert_eq!(&row[21..26], &[0., 1., 1., 0., 512.]);
        assert_eq!(row[17], 0.);
    }
}
