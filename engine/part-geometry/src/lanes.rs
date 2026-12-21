//! Static rig solids over a conveyor. Index their actual reach because a
//! machine body may project far past the declared footprint of its deck.
use crate::belt_path::{BeltPath, belt_x_to_s, sample_belt_path};
use crate::math::{cos, hypot, sin, tan};
use crate::spatial::visit_contacts;
use crate::sweep_path::{SweepRowFrame, sweep_candidates_at};

type Corner = [f64; 3];
type Bounds = [f64; 6]; // min, max for X, Z, Y
const EMPTY: Bounds = [
    f64::INFINITY,
    f64::NEG_INFINITY,
    f64::INFINITY,
    f64::NEG_INFINITY,
    f64::INFINITY,
    f64::NEG_INFINITY,
];
const INSET: f64 = 0.02;
const RISE: f64 = 0.002;
const STEP: f64 = 0.05;

fn include(bounds: &mut Bounds, [x, y, z]: Corner) {
    for (i, v) in [(0, x), (2, z), (4, y)] {
        bounds[i] = bounds[i].min(v);
        bounds[i + 1] = bounds[i + 1].max(v);
    }
}

pub struct Obstacle {
    id: usize,
    bounds: Bounds,
    solids: Vec<[Corner; 8]>,
}

impl Obstacle {
    /// Local boxes from the rig resolver, each with its centre, half extents
    /// and quaternion. Rotate the corners before taking any bounds.
    pub fn new(id: usize, [x, y, z, yaw]: [f64; 4], boxes: &[[f64; 10]]) -> Self {
        let (c, s) = (cos(yaw), sin(yaw));
        let mut bounds = EMPTY;
        let solids = boxes
            .iter()
            .map(|&[px, py, pz, hx, hy, hz, qx, qy, qz, qw]| {
                std::array::from_fn(|k| {
                    let a = if k & 1 == 0 { -hx } else { hx };
                    let b = if k & 2 == 0 { -hy } else { hy };
                    let d = if k & 4 == 0 { -hz } else { hz };
                    let tx = 2. * (qy * d - qz * b);
                    let ty = 2. * (qz * a - qx * d);
                    let tz = 2. * (qx * b - qy * a);
                    let lx = a + qw * tx + (qy * tz - qz * ty) + px;
                    let ly = b + qw * ty + (qz * tx - qx * tz);
                    let lz = d + qw * tz + (qx * ty - qy * tx) + pz;
                    let p = [x + (lx * c + lz * s), y + ly + py, z + (-lx * s + lz * c)];
                    include(&mut bounds, p);
                    p
                })
            })
            .collect();
        Self { id, bounds, solids }
    }
}

pub enum Surface {
    Decks(Vec<[f64; 5]>),
    Straight {
        width: f64,
        length: f64,
        incline: f64,
    },
    Belt {
        width: f64,
        extent: f64,
        path: BeltPath,
    },
    Ring {
        inner: f64,
        outer: f64,
    },
    Sweep {
        width: f64,
        frames: Vec<SweepRowFrame>,
    },
}

pub struct Host {
    pub id: usize,
    pub pose: [f64; 4],
    pub bounds: Bounds,
    pub footprint: [f64; 4],
    pub height: f64,
    pub surface: Surface,
}

pub struct Hit {
    pub solid: usize,
    pub deck: Option<usize>,
    pub inset: f64,
    pub rise: f64,
    pub gap: f64,
    pub uses_height: bool,
}

fn points(lo: f64, hi: f64) -> impl Iterator<Item = f64> {
    let n = ((hi - lo) / STEP).ceil().min(200.) as usize;
    (0..=n).map(move |i| {
        if n == 0 {
            lo
        } else {
            lo + (hi - lo) * i as f64 / n as f64
        }
    })
}

impl Surface {
    /// On a belt and a straight bed the surface height depends only on X.
    /// Sample each station once if any grid point falls inside its width.
    fn samples(&self, [x0, x1, z0, z1]: [f64; 4], mut sample: impl FnMut(f64)) {
        let xs = points(x0, x1);
        let inside = |width: f64| points(z0, z1).any(|z| z.abs() <= width / 2. + 1e-6);
        match self {
            Self::Decks(_) => unreachable!(),
            Self::Straight {
                width,
                length,
                incline,
            } => {
                if !inside(*width) {
                    return;
                }
                let limit = length / 2. * cos(*incline) + 1e-6;
                let slope = tan(*incline);
                for x in xs {
                    if x.abs() <= limit {
                        sample(x * slope);
                    }
                }
            }
            Self::Belt {
                width,
                extent,
                path,
            } => {
                if !inside(*width) {
                    return;
                }
                for x in xs {
                    if x >= -1e-6 && x <= extent + 1e-6 {
                        sample(sample_belt_path(path, belt_x_to_s(path, x)).y);
                    }
                }
            }
            Self::Ring { inner, outer } => {
                for x in xs {
                    if points(z0, z1).any(|z| {
                        let r = hypot(x, z);
                        r >= inner - 1e-6 && r <= outer + 1e-6
                    }) {
                        sample(0.);
                        return;
                    }
                }
            }
            Self::Sweep { width, frames } => {
                for x in xs {
                    for z in points(z0, z1) {
                        // Without a height hint the lowest pass of a spiral wins.
                        if let Some(y) = sweep_candidates_at(frames, *width, x, z)
                            .iter()
                            .map(|c| c.pose.y)
                            .reduce(f64::min)
                        {
                            sample(y);
                        }
                    }
                }
            }
        }
    }
}

fn inset([a, b, c, d]: [f64; 4], [x0, x1, z0, z1, _, _]: Bounds) -> f64 {
    (b.min(x1) - a.max(x0)).min(d.min(z1) - c.max(z0))
}

impl Host {
    fn hit(&self, obstacle: &Obstacle, stands: f64) -> Option<Hit> {
        let [x, y, z, yaw] = self.pose;
        let (c, s) = (cos(yaw), sin(yaw));
        for (solid, corners) in obstacle.solids.iter().enumerate() {
            let mut bounds = EMPTY;
            for &[wx, wy, wz] in corners {
                include(
                    &mut bounds,
                    [
                        (wx - x) * c - (wz - z) * s,
                        wy - y,
                        (wx - x) * s + (wz - z) * c,
                    ],
                );
            }
            let [x0, x1, z0, z1, low, high] = bounds;
            let blocks =
                |top: f64| high > top + RISE && (low - top <= stands || low - top < self.height);
            if let Surface::Decks(decks) = &self.surface {
                for (i, &[a, b, c, d, top]) in decks.iter().enumerate() {
                    let inset = inset([a, b, c, d], bounds);
                    if inset > INSET && blocks(top) {
                        return Some(Hit {
                            solid,
                            deck: Some(i),
                            inset,
                            rise: high - top,
                            gap: low - top,
                            uses_height: low - top > stands,
                        });
                    }
                }
                continue;
            }
            let plan = [x0 + INSET, x1 - INSET, z0 + INSET, z1 - INSET];
            if plan[0] > plan[1] || plan[2] > plan[3] {
                continue;
            }
            let mut rise = 0_f64;
            let mut gap = f64::INFINITY;
            let mut uses_height = false;
            self.surface.samples(plan, |level| {
                let top = (y + level) - y;
                if blocks(top) {
                    rise = rise.max(high - top);
                    gap = gap.min(low - top);
                    uses_height |= low - top > stands;
                }
            });
            if gap.is_finite() {
                return Some(Hit {
                    solid,
                    deck: None,
                    inset: inset(self.footprint, bounds),
                    rise,
                    gap,
                    uses_height,
                });
            }
        }
        None
    }
}

pub fn hits(
    hosts: &[Host],
    obstacles: &[Obstacle],
    xz: f64,
    y: f64,
    stands: f64,
    mut emit: impl FnMut(usize, usize, Hit),
) {
    let boxes: Vec<_> = hosts.iter().map(|h| h.bounds).collect();
    let targets: Vec<_> = obstacles.iter().map(|o| o.bounds).collect();
    visit_contacts(&boxes, &targets, xz, y, |i, j| {
        if hosts[i].id != obstacles[j].id
            && let Some(hit) = hosts[i].hit(&obstacles[j], stands)
        {
            emit(i, j, hit);
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::belt_path::{BeltSegment, build_belt_path};

    #[test]
    fn a_rotated_overhang_blocks_only_products_taller_than_the_gap() {
        let mut host = Host {
            id: 0,
            pose: [0., 0., 0., std::f64::consts::FRAC_PI_2],
            bounds: [-0.5, 0.5, -2., 0., -0.1, 0.1],
            footprint: [0., 2., -0.5, 0.5],
            height: 0.25,
            surface: Surface::Belt {
                path: build_belt_path(
                    &[BeltSegment {
                        length: 2.,
                        tilt_deg: 0.,
                    }],
                    0.2,
                ),
                width: 1.,
                extent: 2.,
            },
        };
        let obstacle = Obstacle::new(
            1,
            [0., 0., -1., 0.],
            &[
                [0.75, 0., 0., 0.2, 0.1, 0.1, 0., 0., 0., 1.],
                [0.65, 0.375, 0., 0.2, 0.125, 0.1, 0., 0., 0., 1.],
            ],
        );
        assert!(host.hit(&obstacle, 0.05).is_none());
        host.height = 0.26;
        let hit = host.hit(&obstacle, 0.05).unwrap();
        assert_eq!(hit.solid, 1);
        assert!(hit.uses_height);
        assert_eq!(hit.gap, 0.25);
        assert!((hit.inset - 0.05).abs() < 1e-10);
    }

    #[test]
    fn belts_only_sample_once_across_the_width() {
        let surface = Surface::Belt {
            path: build_belt_path(
                &[BeltSegment {
                    length: 2.,
                    tilt_deg: 10.,
                }],
                0.2,
            ),
            width: 1.,
            extent: 1.9,
        };
        let mut samples = Vec::new();
        surface.samples([0., 1., -0.7, 0.7], |v| samples.push(v));
        assert_eq!(samples.len(), 21);
        assert!(samples.windows(2).all(|w| w[1] > w[0]));
        surface.samples([0., 1., 0.51, 0.7], |_| panic!("beyond edge"));
    }
}
