//! Contact slots own ids and unit membership. A product keeps its age when
//! a station replaces its body. Only a sink contributes to completion totals.
use super::run;
use std::{cell::RefCell, collections::BTreeMap};

#[derive(Clone, Default)]
pub(super) struct Lifecycle {
    born: BTreeMap<u32, f64>,
    replacement: Option<f64>,
    completed: f64,
    seconds: f64,
}

thread_local! {
    pub(super) static LIFE: RefCell<Lifecycle> = RefCell::default();
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn life_arrive(id: u32, at: f64) {
    LIFE.with_borrow_mut(|life| {
        life.born.insert(id, at);
    });
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn life_depart(id: u32, spent: bool) {
    LIFE.with_borrow_mut(|life| {
        let born = life.born.remove(&id);
        // A swap retires riders first and its root last.
        if spent {
            life.replacement = born;
        }
    });
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn life_inherit(id: u32) -> f64 {
    LIFE.with_borrow_mut(|life| {
        let Some(born) = life.replacement.take() else {
            return f64::NAN;
        };
        life.born.insert(id, born);
        born
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn life_restore() {
    LIFE.with_borrow_mut(|life| {
        life.born.clear();
        life.replacement = None;
        run(|d| {
            life.born
                .extend(d.as_chunks::<2>().0.iter().map(|r| (r[0] as u32, r[1])))
        });
    });
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn life_totals(completed: f64, seconds: f64) {
    LIFE.with_borrow_mut(|life| {
        life.completed = completed;
        life.seconds = seconds;
    });
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn life_completed() -> f64 {
    LIFE.with_borrow(|life| life.completed)
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn life_seconds() -> f64 {
    LIFE.with_borrow(|life| life.seconds)
}

/// Consume ascending [row, id, carried by a person] triples. Emit descending
/// row indices so removing a body cannot change another pending selection.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn despawn(now: f64) -> usize {
    LIFE.with_borrow_mut(|life| {
        run(|d| {
            let (candidates, out) = d.split_at_mut(d.len() / 4 * 3);
            let mut n = 0;
            for &[row, id, carried] in candidates.as_chunks::<3>().0.iter().rev() {
                if carried != 0. {
                    continue;
                }
                let Some(&born) = life.born.get(&(id as u32)) else {
                    continue;
                };
                life.completed += 1.;
                life.seconds += now - born;
                out[n] = row;
                n += 1;
            }
            n
        })
    })
}

// Match the contact world's holder kinds. The command order matters for
// position-driven bodies, which derive their velocity from the next pose.
const PIN: u32 = 1;
const PILOT: u32 = 2;
const GRIP: u32 = 3;
const STOP: u32 = 1;
const WAKE: u32 = 2;
const GRAVITY_OFF: u32 = 4;
const GRAVITY_ON: u32 = 8;
const DYNAMIC: u32 = 16;
const KINEMATIC: u32 = 32;
const PINNED: u32 = 64;

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn hold_transition(kind: u32, release: bool) -> u32 {
    match (kind, release) {
        (PILOT, false) => GRAVITY_OFF | WAKE,
        (PIN, false) => STOP | PINNED,
        (GRIP, false) => STOP | KINEMATIC,
        (PILOT, true) => GRAVITY_ON | STOP | WAKE,
        (PIN | GRIP, true) => DYNAMIC | STOP | WAKE,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transferred_products_complete_once_and_pilot_loads_stay() {
        crate::cargo_data(4);
        run(|d| d.copy_from_slice(&[5., 3., 8., 4.]));
        life_restore();
        life_totals(2., 12.);
        life_depart(5, true);
        life_arrive(9, 7.);
        assert_eq!(life_inherit(9), 3.);
        life_arrive(10, 8.);
        crate::cargo_data(12);
        run(|d| d[..9].copy_from_slice(&[0., 8., 1., 1., 9., 0., 2., 10., 0.]));
        assert_eq!(despawn(10.), 2);
        run(|d| assert_eq!(&d[9..11], &[2., 1.]));
        assert_eq!(life_completed(), 4.);
        assert_eq!(life_seconds(), 21.);
    }
}
