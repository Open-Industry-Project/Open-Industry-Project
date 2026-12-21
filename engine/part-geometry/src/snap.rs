//! Place a conveying end against an end, a port or a side rail.
use crate::math::{atan2, cos, hypot, sin};
use std::f64::consts::{PI, TAU};

const TIE: f64 = 1e-9;

fn angle(yaw: f64) -> f64 {
    let t = yaw % TAU;
    if t <= -PI {
        t + TAU
    } else if t > PI {
        t - TAU
    } else {
        t
    }
}

#[derive(Clone, Copy)]
struct Pose {
    x: f64,
    y: f64,
    z: f64,
    yaw: f64,
    c: f64,
    s: f64,
}

impl Pose {
    fn new(x: f64, y: f64, z: f64, yaw: f64) -> Self {
        Self {
            x,
            y,
            z,
            yaw,
            c: cos(yaw),
            s: sin(yaw),
        }
    }

    fn world(&self, x: f64, z: f64) -> (f64, f64) {
        (
            self.x + (x * self.c + z * self.s),
            self.z + (-x * self.s + z * self.c),
        )
    }

    fn local(&self, x: f64, z: f64) -> (f64, f64) {
        let dx = x - self.x;
        let dz = z - self.z;
        (dx * self.c - dz * self.s, dx * self.s + dz * self.c)
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Preference {
    Cost,
    FreeEnd,
    Turn,
}

struct Choice {
    end: usize,
    socket: usize,
    pose: Pose,
    cost: f64,
    cue: [f64; 3],
    score: f64,
    turn: f64,
}

/// Input rows carry the resolved ends and sockets in declaration order.
/// A finite socket span denotes a flank. Other sockets are world points.
pub fn solve(data: &[f64], n: usize, mode: u32, out: &mut Vec<f64>) {
    let proposed = Pose::new(data[0], data[1], data[2], data[3]);
    let target = Pose::new(data[4], data[5], data[6], data[7]);
    let [
        x0,
        x1,
        z0,
        z1,
        reach,
        max_turn,
        flank_turn,
        turn_cost,
        height_cost,
        epsilon,
    ] = <[f64; 10]>::try_from(&data[8..18]).unwrap();
    let (ends, sockets) = data[18..].split_at(6 * n);
    let ends = ends.as_chunks::<6>().0;
    let sockets = sockets.as_chunks::<9>().0;
    let priority = match mode {
        1 => Preference::FreeEnd,
        2 => Preference::Turn,
        _ => Preference::Cost,
    };
    let mut best: Option<Choice> = None;
    for pair in 0..ends.len() * sockets.len() {
        // Curves break ties in moving-end order. Other joins use socket order.
        let (i, j) = if priority == Preference::FreeEnd {
            (pair / sockets.len(), pair % sockets.len())
        } else {
            (pair % n, pair / n)
        };
        let [ex, ey, ez, dx, dz, bit] = ends[i];
        let [wx, wy, wz, ox, oz, lo, hi, gap, mask] = sockets[j];
        if mask as u32 & bit as u32 == 0 {
            continue;
        }
        let flank = lo.is_finite();
        let yaw = angle(atan2(oz, -ox) - atan2(-dz, dx));
        let turn = angle(yaw - proposed.yaw).abs();
        if priority != Preference::Turn && turn > (if flank { flank_turn } else { max_turn }) + 1e-6
        {
            continue;
        }
        let (px, pz) = proposed.world(ex, ez);
        let (lx, lz) = target.local(px, pz);
        let (cx, cz) = if flank {
            target.world(lx.max(lo).min(hi), wz)
        } else {
            (wx, wz)
        };
        let x = cx + ox * gap;
        let z = cz + oz * gap;
        let travel = hypot(px - x, pz - z);
        // An end inside the bed may slide out through the nearest edge.
        if priority != Preference::Turn {
            let depth = if turn <= flank_turn + 1e-6 {
                (x1 - lx).min(lx - x0).min(z1 - lz).min(lz - z0).max(0.)
            } else {
                0.
            };
            if travel > reach + depth + epsilon {
                continue;
            }
        }
        let mut pose = Pose::new(0., wy - ey, 0., yaw);
        let (rx, rz) = pose.world(ex, ez);
        pose.x = x - rx;
        pose.z = z - rz;
        let cost = travel + turn_cost * turn + height_cost * (proposed.y - pose.y).abs();
        let score = match priority {
            Preference::Turn => turn,
            Preference::Cost => cost,
            Preference::FreeEnd if n == 2 && sockets.len() >= 2 => {
                let free = ends[1 - i];
                let (u, v) = proposed.world(free[0], free[2]);
                let (a, b) = pose.world(free[0], free[2]);
                hypot(a - u, b - v)
            }
            Preference::FreeEnd => travel,
        };
        if best.as_ref().is_none_or(|b| {
            score < b.score - TIE
                || (priority == Preference::FreeEnd && score <= b.score + TIE && turn < b.turn)
        }) {
            let cue = if gap > 0. { [cx, wy, cz] } else { [x, wy, z] };
            best = Some(Choice {
                end: i,
                socket: j,
                pose,
                cost,
                cue,
                score,
                turn,
            });
        }
    }
    if let Some(b) = best {
        let p = b.pose;
        out.extend([b.end as f64, b.socket as f64, p.x, p.y, p.z, p.yaw, b.cost]);
        out.extend(b.cue);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_port_ignores_distance_and_respects_end_mask() {
        let mut args = vec![
            0.,
            0.,
            0.,
            0.,
            20.,
            0.,
            0.,
            0.,
            -1.,
            1.,
            -1.,
            1.,
            0.3,
            PI / 2.,
            PI / 4.,
            0.5,
            0.2,
            1e-7,
        ];
        args.extend([1., 0., 0., 1., 0., 1., -1., 0., 0., -1., 0., 2.]);
        args.extend([20., 0., 0., 1., 0., f64::NAN, 0., 0.1, 2.]);
        let mut out = vec![];
        solve(&args, 2, 0, &mut out);
        assert!(out.is_empty());
        solve(&args, 2, 2, &mut out);
        assert_eq!(out[0], 1.);
        assert_eq!(out[2], 21.1);
        assert_eq!(out[7], 20.);
    }
}
