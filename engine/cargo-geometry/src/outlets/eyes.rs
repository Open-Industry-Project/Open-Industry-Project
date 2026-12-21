//! Sensor rows refer to the previous solver frame until the host publishes
//! the plan. An earlier outlet can expose a second box behind the first.
use super::{LINE, Line};
use crate::{
    geometry::{Pose, V, quat, vec},
    run,
    sensing::ray_box,
};

#[derive(Clone)]
pub(super) struct Eye {
    origin: V,
    direction: V,
    range: f64,
    outlets: usize,
    arrivals: Vec<(usize, f64)>,
}

impl Eye {
    fn distance(&self, pose: Pose, half: V) -> f64 {
        let [x, y, z] = crate::geometry::sub(self.origin, pose.p);
        let [dx, dy, dz] = self.direction;
        let [qx, qy, qz, qw] = pose.q;
        ray_box(
            x, y, z, dx, dy, dz, qx, qy, qz, qw, half[0], half[1], half[2],
        )
    }

    fn absent(&self, line: &Line, row: usize) -> bool {
        line.removed
            .binary_search_by_key(&row, |r| r.0)
            .is_ok_and(|i| line.removed[i].1 < self.outlets)
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn line_eyes() {
    LINE.with_borrow_mut(|l| {
        run(|d| {
            let (feeds, eyes) = d.split_at(l.feeds.len() * 7);
            let shapes = feeds.as_chunks::<7>().0;
            let mut order: Vec<_> = (0..l.feeds.len()).collect();
            let mut reach = 0f64;
            let mut min = [f64::INFINITY; 3];
            let mut max = [f64::NEG_INFINITY; 3];
            for &i in &order {
                let p = l.sources[i].pos;
                reach = reach.max(shapes[i][0] + shapes[i][2]);
                for k in [0, 2] {
                    min[k] = min[k].min(p[k]);
                    max[k] = max[k].max(p[k]);
                }
            }
            let axis = if max[0] - min[0] > max[2] - min[2] {
                0
            } else {
                2
            };
            let coord = |&i: &usize| l.sources[i].pos[axis];
            order.sort_unstable_by(|a, b| coord(a).total_cmp(&coord(b)));
            l.eyes.clear();
            for r in eyes.as_chunks::<9>().0 {
                let mut eye = Eye {
                    origin: vec(r),
                    direction: vec(&r[3..]),
                    range: r[6],
                    outlets: r[8] as usize,
                    arrivals: Vec::new(),
                };
                let extent = reach + eye.range;
                let first = order.partition_point(|i| coord(i) < r[axis] - extent);
                for &i in &order[first..] {
                    if coord(&i) > r[axis] + extent {
                        break;
                    }
                    if i >= r[7] as usize {
                        continue;
                    }
                    let shape = &shapes[i];
                    let dist = eye.distance(
                        Pose {
                            p: l.sources[i].pos,
                            q: quat(&shape[3..]),
                        },
                        vec(shape),
                    );
                    if dist.is_finite() && dist <= eye.range {
                        eye.arrivals.push((i, dist));
                    }
                }
                eye.arrivals
                    .sort_unstable_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
                l.eyes.push(eye);
            }
        })
    })
}

// Request the old poses only if a deleted target needs a new cast.
// Leave the first pass untouched so the host can append those poses.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn line_sense(count: usize, recast: bool) -> bool {
    LINE.with_borrow(|line| {
        run(|d| {
            let (samples, poses) = d.split_at_mut(count * 3);
            let samples = samples.as_chunks_mut::<3>().0;
            if !recast
                && !line.removed.is_empty()
                && samples
                    .iter()
                    .any(|r| r[1] >= 0. && line.eyes[r[0] as usize].absent(line, r[1] as usize))
            {
                return true;
            }
            for sample in samples {
                let [index, mut row, mut distance] = *sample;
                let eye = &line.eyes[index as usize];
                if recast && row >= 0. && eye.absent(line, row as usize) {
                    row = -1.;
                    distance = f64::INFINITY;
                    for (i, body) in poses.as_chunks::<10>().0.iter().enumerate() {
                        if eye.absent(line, i) {
                            continue;
                        }
                        let hit = eye.distance(Pose::read(body), vec(&body[7..]));
                        if hit <= eye.range && hit < distance {
                            row = i as f64;
                            distance = hit;
                        }
                    }
                }
                for &(feed, hit) in &eye.arrivals {
                    if hit >= distance {
                        break;
                    }
                    if let Some(i) = line.feeds[feed].first
                        && !eye.absent(line, i)
                    {
                        row = i as f64;
                        distance = hit;
                        break;
                    }
                }
                sample[1] = row;
                sample[2] = if row < 0. { eye.range } else { distance };
            }
            false
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DATA;
    #[test]
    fn preceding_outlet_reveals_the_next_target_only_to_later_eyes() {
        let mut line = Line::default();
        line.removed.push((0, 0));
        LINE.replace(line);
        DATA.with_borrow_mut(|d| {
            d.clear();
            for outlets in [0., 1.] {
                d.extend([0., 0., 0., 1., 0., 0., 10., 0., outlets]);
            }
        });
        line_eyes();
        DATA.with_borrow_mut(|d| {
            d.clear();
            d.extend([0., 0., 1., 1., 0., 1.]);
        });
        assert!(line_sense(2, false));
        DATA.with_borrow_mut(|d| {
            for x in [2., 4.] {
                d.extend([x, 0., 0., 0., 0., 0., 1., 1., 1., 1.]);
            }
        });
        assert!(!line_sense(2, true));
        run(|d| assert_eq!(&d[..6], &[0., 0., 1., 1., 1., 3.]));
    }
}
