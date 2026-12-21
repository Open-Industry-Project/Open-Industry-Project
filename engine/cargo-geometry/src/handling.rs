use super::{geometry::*, run};

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn feed(
    enabled: bool,
    rearm: bool,
    keep_spacing: bool,
    period: f64,
    dt: f64,
    limit: u32,
) -> u32 {
    run(|d| advance_feed(d, enabled, rearm, keep_spacing, period, dt, limit))
}

pub(super) fn advance_feed(
    d: &mut [f64],
    enabled: bool,
    rearm: bool,
    keep_spacing: bool,
    period: f64,
    dt: f64,
    limit: u32,
) -> u32 {
    if !enabled || d[1] != 0. {
        if rearm {
            d[0] = 0.;
        } else if !keep_spacing {
            d[2] = (d[2] - dt).max(0.);
        }
        return 0;
    }
    if d[0] == 0. {
        d[0] = 1.;
        d[2] = 0.;
    }
    d[2] -= dt;
    let mut n = 0;
    while d[2] <= 0. && n < limit {
        d[2] += period;
        n += 1;
    }
    d[3] += n as f64;
    n
}

// A carried body stays dynamic so contacts can stop it at a guard.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn carry(yaw: f64) {
    run(|d| {
        let delta = sub(vec(&d[3..]), vec(d)).map(|v| v * 8.);
        let speed = norm2(delta).sqrt();
        let v = if speed > 10. {
            delta.map(|x| x * (10. / speed))
        } else {
            delta
        };
        d[..3].copy_from_slice(&v);
        d[3..7].copy_from_slice(&[0., (yaw / 2.).sin(), 0., (yaw / 2.).cos()]);
    })
}

/// A suction cup tests surface distance. A multi-grip plate tests centres
/// against an offset volume in the gripper frame. Keep creation order.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn pickup(zone: bool, radius: f64) -> usize {
    run(|d| {
        let frame = Pose::read(d);
        let half = vec(&d[7..]);
        let centre = vec(&d[10..]);
        let mut n = 0;
        for i in (13..d.len()).step_by(11) {
            let part = Pose::read(&d[i..]);
            let ok = if zone {
                let p = apply(conj(frame.q), sub(part.p, frame.p));
                (0..3).all(|j| (p[j] - centre[j]).abs() <= half[j])
            } else {
                let p = apply(conj(part.q), sub(frame.p, part.p));
                let gap = std::array::from_fn(|j| (p[j].abs() - d[i + 7 + j]).max(0.));
                norm2(gap) < radius * radius
            };
            if ok {
                d[n] = d[i + 10];
                n += 1;
            }
        }
        n
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pause_cannot_accumulate_unlimited_releases() {
        crate::cargo_data(4);
        run(|d| d.fill(0.));
        assert_eq!(feed(true, false, false, 1., 0.25, 8), 1);
        assert_eq!(feed(false, false, false, 1., 40., 8), 0);
        assert_eq!(feed(true, false, false, 1., 0.25, 8), 1);
        assert_eq!(run(|d| d[3]), 2.);
    }
}
