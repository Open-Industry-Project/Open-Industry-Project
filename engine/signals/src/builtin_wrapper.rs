//! Rotary-arm stretch wrapper. One row per machine, shared with builtinWrapper.ts.
use std::f64::consts::TAU;

const DT: usize = 0;
const STATION: usize = 1;
const DRIVEN: usize = 2;
const ENABLED: usize = 3;
const REQUEST: usize = 4;
const EYE: usize = 5;
const RPM: usize = 6;
const LIFT_SPEED: usize = 7;
const OVERLAP: usize = 8;
const AUTO_WRAP: usize = 9;
const BASE_TURNS: usize = 10;
const TOP_TURNS: usize = 11;

const ANGLE: usize = 12;
const LIFT: usize = 13;
const JOIN: usize = 14;
const FILM_TOP: usize = 15;
const BUSY: usize = 16;
const DONE: usize = 17;
const BEACON: usize = 18;
const READ_EYE: usize = 19;

const PHASE: usize = 20;
const OMEGA: usize = 21;
const TURN_LEFT: usize = 22;
const TURNED: usize = 23;
const CLEAR_FOR: usize = 24;
const PENDING: usize = 25;
const WRAPPED: usize = 26;
const SETTLE: usize = 27;
const BLINK: usize = 28;
const WIDTH: usize = 29;

const IDLE: u8 = 0;
const BASE: u8 = 1;
const CLIMB: u8 = 2;
const TOP: u8 = 3;
const DESCEND: u8 = 4;
const PARK: u8 = 5;

const WEB: f64 = 0.5;
const MAX_LIFT: f64 = 1.5;
const RAMP: f64 = 1.2;
const SAFE_STOP: f64 = 0.4;

pub fn step(d: &mut [f64]) -> bool {
    if d.len() != WIDTH {
        return false;
    }
    let dt = d[DT];
    let loaded = d[STATION] > 0.;
    let enabled = d[ENABLED] != 0.;
    let mut phase = d[PHASE] as u8;
    if !loaded && phase == IDLE {
        d[WRAPPED] = 0.;
    }
    if d[REQUEST] != 0. {
        d[PENDING] = 1.;
    }
    if d[DRIVEN] == 0. {
        d[SETTLE] = if loaded && phase == IDLE && d[WRAPPED] == 0. {
            d[SETTLE] + dt
        } else {
            0.
        };
        if d[AUTO_WRAP] != 0. && d[SETTLE] >= 1. {
            d[PENDING] = 1.;
        }
    }
    if phase == IDLE && d[PENDING] != 0. {
        d[PENDING] = 0.;
        if loaded && enabled {
            phase = BASE;
            d[TURN_LEFT] = d[BASE_TURNS].max(0.) * TAU;
            d[TURNED] = 0.;
            d[CLEAR_FOR] = 0.;
        }
    }

    let max_rate = d[RPM].max(1.) * TAU / 60.;
    let accel = max_rate / RAMP;
    let mut omega = d[OMEGA];
    if !enabled {
        omega = (omega - max_rate / SAFE_STOP * dt).max(0.);
    } else if phase == PARK {
        let remaining = (TAU - d[ANGLE]) % TAU;
        omega = if remaining <= omega * omega / (2. * accel) + 1e-6 {
            (2. * accel * remaining).max(0.).sqrt()
        } else {
            (omega + accel * dt).min(max_rate)
        };
    } else if phase != IDLE {
        omega = (omega + accel * dt).min(max_rate);
    }

    // Braking on a dropped enable can still carry the arm to its park angle.
    d[JOIN] = 0.;
    if phase == PARK {
        let remaining = (TAU - d[ANGLE]) % TAU;
        if remaining < 1e-3 || omega * dt >= remaining {
            d[ANGLE] = 0.;
            omega = 0.;
            phase = IDLE;
            d[WRAPPED] = 1.;
            d[JOIN] = 1.;
        }
    }
    d[OMEGA] = omega;
    let travel = omega * dt;
    d[ANGLE] = (d[ANGLE] + travel) % TAU;
    if phase != IDLE && phase != PARK {
        d[TURNED] += travel;
    }

    if enabled {
        let drop = 2. * (d[LIFT_SPEED].max(0.01) * dt);
        match phase {
            BASE => {
                d[LIFT] = (d[LIFT] - drop).max(0.);
                d[TURN_LEFT] -= travel;
                if d[TURN_LEFT] <= 0. && d[LIFT] == 0. {
                    phase = CLIMB;
                }
            }
            CLIMB => {
                if d[EYE] != 0. {
                    d[CLEAR_FOR] = 0.;
                    let overlap = (d[OVERLAP] / 100.).clamp(0., 0.9);
                    d[LIFT] = (d[LIFT] + travel / TAU * WEB * (1. - overlap)).min(MAX_LIFT);
                } else {
                    d[CLEAR_FOR] += travel;
                }
                // Gaps between cases can clear the eye for part of a turn.
                if d[CLEAR_FOR] >= TAU / 2. || d[LIFT] >= MAX_LIFT {
                    phase = TOP;
                    d[TURN_LEFT] = d[TOP_TURNS].max(0.) * TAU;
                }
            }
            TOP => {
                d[TURN_LEFT] -= travel;
                if d[TURN_LEFT] <= 0. {
                    phase = DESCEND;
                }
            }
            DESCEND => {
                d[LIFT] = (d[LIFT] - drop).max(0.);
                if d[LIFT] == 0. {
                    phase = PARK;
                }
            }
            _ => {}
        }
    }
    d[PHASE] = f64::from(phase);
    d[READ_EYE] = f64::from(phase == CLIMB);
    d[FILM_TOP] = if phase != IDLE && phase != PARK && d[TURNED] >= TAU / 4. {
        0.03 + 0.03 + d[LIFT] + WEB
    } else {
        0.
    };
    let busy = d[PENDING] != 0. || phase != IDLE;
    d[BLINK] = (d[BLINK] + dt) % 1.;
    d[BEACON] = f64::from(busy && d[BLINK] < 0.5);
    d[BUSY] = f64::from(busy);
    d[DONE] = f64::from(phase == IDLE && d[WRAPPED] != 0. && loaded);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn station() -> [f64; WIDTH] {
        let mut d = [0.; WIDTH];
        d[DT] = 1. / 60.;
        d[STATION] = 1.;
        d[ENABLED] = 1.;
        d[RPM] = 30.;
        d[LIFT_SPEED] = 0.15;
        d
    }

    #[test]
    fn auto_wrap_joins_once_until_the_load_leaves() {
        let mut d = station();
        d[AUTO_WRAP] = 1.;
        for _ in 0..59 {
            assert!(step(&mut d));
            assert_eq!(d[BUSY], 0.);
        }
        step(&mut d);
        assert_eq!(d[BUSY], 1.);
        let mut joins = 0.;
        for _ in 0..600 {
            step(&mut d);
            joins += d[JOIN];
        }
        assert_eq!(joins, 1.);
        assert_eq!((d[BUSY], d[DONE], d[ANGLE]), (0., 1., 0.));
        d[STATION] = 0.;
        step(&mut d);
        assert_eq!(d[DONE], 0.);
    }

    #[test]
    fn dropping_enable_holds_carriage_and_brakes_the_arm() {
        let mut d = station();
        d[REQUEST] = 1.;
        d[EYE] = 1.;
        step(&mut d);
        d[REQUEST] = 0.;
        for _ in 0..100 {
            step(&mut d);
        }
        assert!(d[LIFT] > 0. && d[FILM_TOP] > d[LIFT]);
        let lift = d[LIFT];
        d[ENABLED] = 0.;
        for _ in 0..30 {
            step(&mut d);
        }
        assert_eq!((d[LIFT], d[OMEGA], d[BUSY]), (lift, 0., 1.));
        d[ENABLED] = 1.;
        step(&mut d);
        assert!(d[LIFT] > lift);
    }
}
