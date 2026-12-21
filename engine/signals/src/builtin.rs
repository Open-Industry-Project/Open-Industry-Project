//! Per-placement records for controllers that use the part host's rig and
//! sensing interfaces. The native driver lends us the record for one call.
//! Wasm uses one reusable staging buffer independent of other signal images.
use crate::{builtin_agv, builtin_dispenser, builtin_feed, builtin_gantry, builtin_wrapper};

pub fn step(kind: u32, data: &mut [f64]) -> bool {
    match kind {
        1 => builtin_agv::step(data),
        2 => builtin_dispenser::step(data),
        3 => builtin_wrapper::step(data),
        4 => button(data),
        5 => builtin_gantry::step(data),
        6 => builtin_feed::step(data),
        7 if data.len() == 2 => {
            data[1] = data[0] * (std::f64::consts::PI / 180.);
            true
        }
        _ => false,
    }
}

#[cfg(target_arch = "wasm32")]
thread_local! { static RECORD: std::cell::RefCell<Vec<f64>> = Default::default(); }

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn builtin_buffer(n: usize) -> *mut f64 {
    RECORD.with_borrow_mut(|data| {
        if n > data.len() {
            data.resize(n, 0.);
        }
        data.as_mut_ptr()
    })
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn builtin_step(kind: u32, n: usize) -> bool {
    RECORD.with_borrow_mut(|data| data.get_mut(..n).is_some_and(|row| step(kind, row)))
}

fn button(data: &mut [f64]) -> bool {
    let [
        dt,
        used,
        emergency,
        momentary,
        start_struck,
        start_pressed,
        nc,
        source,
        lamp,
        external,
        initialized,
        pressed,
        pulse,
        twist,
        spring,
        depth,
        lit,
        contact,
        again,
        x,
        y,
        turn,
    ] = data
    else {
        return false;
    };
    let emergency = *emergency != 0.;
    let closed = emergency || *nc != 0.;
    if *initialized == 0. {
        *initialized = 1.;
        *pressed = if emergency {
            *start_struck
        } else if *momentary == 0. {
            *start_pressed
        } else {
            0.
        };
        *depth = if emergency && *pressed != 0. {
            -0.007
        } else {
            0.
        };
    }
    *turn = 0.;
    *again = 0.;
    if emergency {
        let twisting = (0.5 / *dt).ceil();
        let returning = (0.2 / *dt).ceil();
        if *used != 0. && *twist == 0. {
            if *pressed == 0. {
                *pressed = 1.;
                *spring = 0.;
            } else {
                *twist = twisting;
            }
        }
        // A release keeps the contact struck until the twist finishes.
        if *twist > 0. {
            *twist -= 1.;
            let u = 1. - *twist / twisting;
            *turn = -0.75 * u * (2. - u);
            if *twist == 0. {
                *pressed = 0.;
                *spring = returning;
            }
        } else if *spring > 0. {
            *spring -= 1.;
            let v = *spring / returning;
            *turn = -0.75 * v * v;
        }
    } else if *momentary != 0. {
        if *used != 0. {
            *pulse = (0.3 / *dt).ceil();
        }
        *pressed = f64::from(*pulse > 0.);
        if *pulse > 0. {
            *pulse -= 1.;
            *again = 1.;
        }
    } else if *used != 0. {
        *pressed = 1. - *pressed;
    }
    let shown = if external.is_nan() {
        *pressed != 0.
    } else {
        (*external != 0.) != closed
    };
    *lit = match *source as u32 {
        1 => 1.,
        2 => 0.,
        3 => *lamp,
        _ => f64::from(shown),
    };
    *contact = f64::from((*pressed != 0.) != closed);
    if emergency {
        let target = if shown { -0.007 } else { 0. };
        let travel = 0.007 * *dt / 0.1;
        let delta = target - *depth;
        *depth = if delta.abs() <= travel {
            target
        } else {
            *depth + delta.signum() * travel
        };
        *again = f64::from(*depth != target || *twist > 0. || *spring > 0.);
    } else {
        *depth = if shown { -0.01 } else { 0. };
    }
    *x = 0.045 * libm::sin(*turn);
    *y = 0.045 * (1. - libm::cos(*turn));
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_unknown_or_truncated_records() {
        for kind in 0..=8 {
            assert!(!step(kind, &mut []));
        }
    }
    #[test]
    fn momentary_release_gets_one_last_wakeup() {
        let mut data = [0.; 22];
        data[0] = 0.1;
        data[1] = 1.;
        data[3] = 1.;
        data[9] = f64::NAN;
        for expected in [1., 1., 1., 0.] {
            assert!(button(&mut data));
            assert_eq!(data[16..19], [expected; 3]);
            data[1] = 0.;
        }
    }
}
