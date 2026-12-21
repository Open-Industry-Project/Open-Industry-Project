//! Commit commands after cargo actions have sampled the old root pose.
//! Commands never read another attachment's mutable tables.
use std::cell::RefCell;

const WIDTH: usize = 8;
// Opaque host table changes followed by the optional root motion command.
const POSE: u32 = 1;
const GRIPS: u32 = 2;
const LAMPS: u32 = 4;
const DISPLAY: u32 = 8;
const DRIVE: u32 = 16;
const MOBILE: u32 = 32;
const DECKS: u32 = 64;
// Decisions consumed by the frame and rig bindings.
const WAKE: u32 = 128;
const FRAME: u32 = 256;
const HEADING: u32 = 512;
const LOCATION: u32 = 1024;

pub fn commit(data: &mut [f64], count: usize, dt: f64) -> bool {
    let Some(commands) = data.get_mut(..count.saturating_mul(WIDTH)) else {
        return false;
    };
    for d in commands.as_chunks_mut::<WIDTH>().0 {
        let mut flags = d[0] as u32;
        if flags & (POSE | GRIPS | DRIVE) != 0 {
            flags |= WAKE;
        }
        if flags & (POSE | LAMPS | DISPLAY | DRIVE | MOBILE | DECKS) != 0 {
            flags |= FRAME;
        }
        if flags & DRIVE != 0 {
            let yaw = libm::atan2(-d[5], d[3]) + d[7] * dt;
            let fx = libm::cos(yaw);
            let fz = -libm::sin(yaw);
            let distance = d[6] * dt;
            let x = d[1] + fx * distance;
            let z = d[2] + fz * distance;
            // Object.is distinguishes signed zero. Preserve references of a parked base.
            if fx.to_bits() != d[3].to_bits() || fz.to_bits() != d[5].to_bits() || d[4] != 0. {
                flags |= HEADING;
                d[3] = fx;
                d[5] = fz;
            }
            if x.to_bits() != d[1].to_bits() || z.to_bits() != d[2].to_bits() {
                flags |= LOCATION;
                d[1] = x;
                d[2] = z;
            }
        }
        d[0] = flags as f64;
    }
    true
}

thread_local! {
    static COMMANDS: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_commands(words: usize) -> *mut f64 {
    COMMANDS.with_borrow_mut(|v| {
        v.resize(words, 0.);
        v.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn schedule_commit(count: usize, dt: f64) -> bool {
    COMMANDS.with_borrow_mut(|v| commit(v, count, dt))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grip_only_wakes_and_lamp_only_publishes() {
        let mut data = [0.; WIDTH * 2];
        data[0] = GRIPS as f64;
        data[WIDTH] = LAMPS as f64;
        assert!(!commit(&mut data, 3, 0.25));
        assert!(commit(&mut data, 2, 0.25));
        assert_eq!(data[0] as u32, WAKE | GRIPS);
        assert_eq!(data[WIDTH] as u32, FRAME | LAMPS);
    }

    #[test]
    fn turns_before_travel_and_preserves_an_idle_pose() {
        let mut d = [DRIVE as f64, 3., 4., 1., 0., -0., 0., 0.];
        assert!(commit(&mut d, 1, 0.5));
        assert_eq!(d[0] as u32, DRIVE | FRAME | WAKE);
        d[6] = 2.;
        d[7] = std::f64::consts::PI;
        assert!(commit(&mut d, 1, 0.5));
        assert_eq!(d[0] as u32, DRIVE | FRAME | WAKE | LOCATION | HEADING);
        assert_eq!([d[1], d[2], d[5]], [3., 3., -1.]);
    }
}
