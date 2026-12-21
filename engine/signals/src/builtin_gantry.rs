//! Servo feedback is sampled after power and again when an Execute edge
//! resets or issues commands. All axes must accept a coordinated move.
const RESET: f64 = 1.;
const MOVE: f64 = 2.;
const FOLLOW: f64 = 3.;
const MOVING: usize = 25;
const BUSY: usize = 26;
const FAULT: usize = 27;
const DONE: usize = 28;
const HALT: usize = 29;
const REQUEST: usize = 30;

pub fn step(d: &mut [f64]) -> bool {
    if d.len() != 34 {
        return false;
    }
    let follow = d[1] == 2.;
    let reply = d[REQUEST];
    d[REQUEST] = 0.;
    let errors = d[16] as u8 & 7;
    if reply == 0. {
        d[HALT] = 0.;
        if d[2] == 0. || follow {
            d[MOVING] = 0.;
        }
        if follow {
            // Feedback still refers to last scan's target.
            d[DONE] = f64::from((0..3).all(|i| (d[13 + i] - d[22 + i]).abs() <= 1e-6));
        }
        if d[3] != 0. && d[MOVING] == 0. {
            if follow {
                d[FAULT] = 0.;
                d[REQUEST] = RESET;
                return true;
            }
            if d[5].is_finite() {
                let mut longest: f64 = 0.;
                for i in 0..3 {
                    if d[1] == 0. {
                        let max = if i < 2 {
                            ((d[8 + i] - 0.12) / 2.).max(0.)
                        } else {
                            (d[10] - 0.225).max(0.)
                        };
                        d[5 + i] = d[5 + i].clamp(if i < 2 { -max } else { 0. }, max);
                    }
                    d[31 + i] = (d[5 + i] - d[13 + i]).abs();
                    longest = longest.max(d[31 + i]);
                }
                for i in 0..3 {
                    let share = if longest > 1e-9 {
                        d[31 + i] / longest
                    } else {
                        1.
                    };
                    d[31 + i] = if share > 1e-9 { share } else { 1. };
                }
                d[REQUEST] = MOVE;
                return true;
            }
        }
    }
    if reply == MOVE || reply == FOLLOW {
        let accepted = d[19..22].iter().all(|&id| id > 0.);
        if !accepted {
            d[HALT] = 7.;
            d[FAULT] = 1.;
        }
        if reply == FOLLOW {
            d.copy_within(5..8, 22);
            return true;
        }
        d[MOVING] = f64::from(accepted);
        d[FAULT] = f64::from(!accepted);
        d[BUSY] = 0.;
    }
    if follow || d[MOVING] != 0. {
        if errors != 0 {
            d[HALT] = (7 ^ errors) as f64;
            d[FAULT] = 1.;
            d[MOVING] = 0.;
        } else if follow {
            if d[4] != 0. {
                d[REQUEST] = FOLLOW;
            } else {
                d[HALT] = d[17];
            }
        } else {
            // Even a zero-length move needs a busy window visible to a scan.
            d[BUSY] += d[0];
            if d[BUSY] >= 0.1 && d[18] == 7. {
                d[MOVING] = 0.;
            }
        }
    }
    if !follow {
        d[DONE] = 1. - d[MOVING];
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refused_move_halts_its_peers() {
        let mut d = [0.; 34];
        d[1..8].copy_from_slice(&[1., 1., 1., 1., 2., 0., 1.]);
        assert!(step(&mut d));
        assert_eq!(d[REQUEST], MOVE);
        assert_eq!(d[31..], [1., 1., 0.5]);
        d[19..22].copy_from_slice(&[1., -1., 1.]);
        assert!(step(&mut d));
        assert_eq!(d[FAULT..=HALT], [1., 1., 7.]);
    }
}
