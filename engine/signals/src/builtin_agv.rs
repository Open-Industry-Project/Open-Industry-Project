//! Waypoint steering and fork control. The host supplies the row selected by an
//! execute edge. Keep the accepted row here so tick cost is independent of route size.
use crate::math::limit;
use libm::{atan2, cos, sin};

const DEG: f64 = std::f64::consts::PI / 180.;
const ANGLE_TOL: f64 = 0.25 * DEG;
const POSITION_TOL: f64 = 0.06;
const LIFT_TOL: f64 = 0.001;
const WHEEL_RADIUS: f64 = 0.125;

const IDLE: u8 = 0;
const REVERSE: u8 = 1;
const FACE_TARGET: u8 = 2;
const DRIVE: u8 = 3;
const ALIGN: u8 = 4;
const SETTLE: u8 = 5;

fn wrap(a: f64) -> f64 {
    atan2(sin(a), cos(a))
}

// Match the two-argument SDK Math.hypot, including the last bit at the
// boundary between a withdrawal and a forward move.
fn distance(x: f64, z: f64) -> f64 {
    let scale = x.abs().max(z.abs());
    if scale == 0. || scale.is_infinite() {
        return scale;
    }
    let (a, b) = (x / scale, z / scale);
    scale * (a * a + b * b).sqrt()
}

pub fn step(data: &mut [f64]) -> bool {
    let Ok(d): Result<&mut [f64; 32], _> = data.try_into() else {
        return false;
    };
    let [dt, px, pz, fx, fz, fork, execute, command, ..] = *d;
    let speed = d[12];
    let turn_rate = d[13] * DEG;
    let lift_step = (d[14] * dt).abs();
    let max_height = d[15];
    let height = |h| limit(h, 0., max_height);
    let reverse_range = d[16];
    let mut phase = d[21] as u8;
    let mut ack = d[22];
    let mut lift = d[24];
    let was_held = d[25] != 0.;
    let mut held = was_held;

    // Settle a simultaneous release and move at the old waypoint's height.
    if (lift - height(d[20])).abs() < LIFT_TOL {
        held = fork != 0.;
    }
    let accepted = command != 0. && phase == IDLE && ack <= 0.;
    if accepted {
        d.copy_within(8..12, 17);
        // Even an instant move must be visible to slower PLC scans.
        ack = 0.5;
    }
    let (dx, dz) = (d[17] - px, d[18] - pz);
    let target_yaw = d[19] * DEG;
    let target_lift = height(d[20]);
    let yaw = atan2(-fz, fx);
    let dist = distance(dx, dz);
    let behind = -(dx * fx + dz * fz);
    if accepted {
        phase = if reverse_range > 0.
            && dist <= reverse_range
            && behind > 0.
            && wrap(target_yaw - yaw).abs() <= 20. * DEG
        {
            REVERSE
        } else {
            FACE_TARGET
        };
    }

    if held == was_held && lift_step.is_finite() {
        let delta = target_lift - lift;
        if delta > lift_step {
            lift += lift_step;
        } else if delta < -lift_step {
            lift -= lift_step;
        } else {
            lift = target_lift;
        }
    }
    let settled = (lift - target_lift).abs() < LIFT_TOL;
    if settled {
        held = fork != 0.;
    }
    let (mut forward, mut turn) = (0., 0.);
    if phase == REVERSE && settled {
        // Withdraw straight until the tines are clear. Correct lateral offsets in the aisle.
        if behind > POSITION_TOL {
            forward = -speed.min(behind / dt);
        } else {
            phase = FACE_TARGET;
        }
    }
    if matches!(phase, FACE_TARGET | DRIVE) {
        if dist <= POSITION_TOL {
            phase = ALIGN;
        } else {
            let angle = wrap(atan2(-dz, dx) - yaw);
            turn = limit(angle / dt, -turn_rate, turn_rate);
            if phase == DRIVE || angle.abs() <= ANGLE_TOL {
                phase = DRIVE;
                forward = speed.min(dist / dt);
            }
        }
    }
    if phase == ALIGN {
        let angle = wrap(target_yaw - yaw);
        if angle.abs() <= ANGLE_TOL {
            phase = SETTLE;
        } else {
            turn = limit(angle / dt, -turn_rate, turn_rate);
        }
    }
    if held != was_held {
        forward = 0.;
        turn = 0.;
    }

    // One last call clears the beacon after parking or raises Done after acknowledgement.
    let beacon = phase != IDLE;
    let again = beacon || ack > 0. || lift != target_lift;
    if phase == SETTLE && settled {
        phase = IDLE;
    }
    let done = phase == IDLE && ack <= 0.;
    if ack > 0. {
        ack = if execute != 0. { ack - dt } else { 0. };
    }
    d[21] = phase as f64;
    d[22] = ack;
    d[23] = wrap(d[23] + forward * dt / WHEEL_RADIUS);
    d[24] = lift;
    d[25] = held as u8 as f64;
    d[26] = forward;
    d[27] = turn;
    d[28] = beacon as u8 as f64;
    d[29] = again as u8 as f64;
    d[30] = done as u8 as f64;
    d[31] = lift * 0.5;
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn truck() -> [f64; 32] {
        let mut d = [0.; 32];
        d[0] = 0.125;
        d[3] = 1.;
        d[12..17].copy_from_slice(&[1., 90., 1., 2., 3.]);
        d
    }

    #[test]
    fn instant_move_acknowledges_until_release() {
        let mut d = truck();
        d[6] = 1.;
        d[7] = 1.;
        assert!(step(&mut d));
        assert_eq!(&d[28..31], &[1., 1., 0.]);
        d[6] = 0.;
        d[7] = 0.;
        step(&mut d);
        assert_eq!(&d[28..31], &[0., 1., 0.]);
        step(&mut d);
        assert_eq!(&d[28..31], &[0., 0., 1.]);
    }

    #[test]
    fn grip_then_lift_then_withdraw_without_turning_in_bay() {
        let mut d = truck();
        d[5] = 1.;
        d[7] = 1.;
        d[8..12].copy_from_slice(&[-2., 0.3, 5., 0.25]);
        step(&mut d);
        assert_eq!(&d[24..28], &[0., 1., 0., 0.]);
        // An execute edge while moving cannot change the target.
        d[8] = 1.;
        step(&mut d);
        assert_eq!(&d[24..28], &[0.125, 1., 0., 0.]);
        d[7] = 0.;
        step(&mut d);
        assert_eq!(&d[24..28], &[0.25, 1., -1., 0.]);
        d[1] = -2.;
        step(&mut d);
        assert_eq!(d[26], 0.);
        assert!(d[27] < 0.);
    }
}
