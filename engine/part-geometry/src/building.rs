//! Static warehouse geometry shared by the contact, guided and callback worlds.
use crate::math::{cos, sin};

const SECTION: f64 = 10.;
const WALL: f64 = 0.4;
const COLUMN: f64 = 0.4;
const DOOR_HALF: f64 = 1.5;
const EAVE: f64 = 12.;

pub fn column_lines(sections: f64, spacing: f64) -> impl ExactSizeIterator<Item = f64> + Clone {
    let (n, s) = (sections.floor() as usize, spacing.floor() as usize);
    let first = if s == 0 || n <= s {
        n
    } else {
        let offset = (n % s) / 2;
        if offset == 0 { s } else { offset }
    };
    (first..n)
        .step_by(s.max(1))
        .map(move |i| (i as f64 - n as f64 / 2.) * SECTION)
}

pub struct Rule {
    pub start: f64,
    pub run: f64,
    pub gap: f64,
    pub count: f64,
    /// Zero for solid walls, one or two for docks.
    pub leaves: u8,
}

impl Rule {
    pub fn matches(&self, index: f64, perimeter: f64) -> bool {
        if self.run <= 0. || perimeter <= 0. {
            return false;
        }
        let modulo = |x: f64, m: f64| (x % m + m) % m;
        let at = modulo(index - self.start, perimeter);
        if self.count > 0. && at >= self.count * self.run + (self.count - 1.) * self.gap {
            return false;
        }
        modulo(at, self.run + self.gap) < self.run
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Solid {
    pub half: [f64; 3],
    pub center: [f64; 3],
}

pub struct Footprint {
    origin: [f64; 3],
    c: f64,
    s: f64,
    length: f64,
    width: f64,
}

impl Footprint {
    pub fn new(origin: [f64; 3], yaw: f64, length: f64, width: f64) -> Option<Self> {
        if !origin.iter().all(|n| n.is_finite())
            || !yaw.is_finite()
            || ![length, width].iter().all(|n| n.is_finite() && *n > 0.)
        {
            return None;
        }
        Some(Self {
            origin,
            c: cos(yaw),
            s: sin(yaw),
            length,
            width,
        })
    }

    fn point(&self, x: f64, z: f64) -> [f64; 2] {
        [
            self.origin[0] + (x * self.c + z * self.s),
            self.origin[2] + (-x * self.s + z * self.c),
        ]
    }

    pub fn ground(&self, base: f64) -> f64 {
        let h = self.length * SECTION / 2. + WALL;
        let w = self.width * SECTION / 2. + WALL;
        let mut half = base;
        for x in [-h, h] {
            for z in [-w, w] {
                let [px, pz] = self.point(x, z);
                half = half.max(px.abs() + 1.).max(pz.abs() + 1.);
            }
        }
        half
    }

    // Inspect only the requested leaves. Later paint rules override earlier docks.
    fn openings(&self, rules: &[Rule], open: &[[f64; 2]]) -> [Vec<f64>; 4] {
        let (l, w) = (self.length, self.width);
        let perimeter = 2. * (l + w);
        let mut gaps: [Vec<f64>; 4] = Default::default();
        for &[cell, leaf] in open {
            if !(0. ..perimeter).contains(&cell) || cell.fract() != 0. {
                continue;
            }
            let Some(rule) = rules.iter().rev().find(|r| r.matches(cell, perimeter)) else {
                continue;
            };
            let offset = match (rule.leaves, leaf) {
                (1, 0.) => 5.,
                (2, 0.) => 2.75,
                (2, 1.) => 7.25,
                _ => continue,
            };
            // Front and right run forward from their cell corner. Back and left run backwards.
            let (side, at) = if cell < l {
                (0, (cell - l / 2.) * SECTION + offset)
            } else if cell < 2. * l {
                (1, (cell - l + 1. - l / 2.) * SECTION - offset)
            } else if cell < 2. * l + w {
                (2, (cell - 2. * l + 1. - w / 2.) * SECTION - offset)
            } else {
                (3, (cell - 2. * l - w - w / 2.) * SECTION + offset)
            };
            gaps[side].push(at);
        }
        gaps
    }

    pub fn solids(
        &self,
        levels: f64,
        spacing: f64,
        rules: &[Rule],
        open: &[[f64; 2]],
    ) -> Option<Vec<Solid>> {
        if !levels.is_finite() || levels <= 0. || !spacing.is_finite() {
            return None;
        }
        let (l, w) = (self.length * SECTION / 2., self.width * SECTION / 2.);
        let hy = levels * EAVE / 2.;
        let y = self.origin[1] + hy;
        let xs = column_lines(self.length, spacing);
        let zs = column_lines(self.width, spacing);
        // Contact body ids reserve 18 bits for the slot. Leave room for the floor and four walls.
        let columns = xs.len().checked_mul(zs.len())?;
        if columns > (1 << 18) - 6 {
            return None;
        }
        let mut solids = Vec::with_capacity(4 + columns);
        let mut push = |x, z, hx, hz| {
            let [x, z] = self.point(x, z);
            solids.push(Solid {
                half: [hx, hy, hz],
                center: [x, y, z],
            });
        };
        let t = WALL / 2.;
        for (side, mut gaps) in self.openings(rules, open).into_iter().enumerate() {
            let wall = [-w, w, -l, l][side];
            let end = if side < 2 { l } else { w } + t;
            let mut from = -end;
            gaps.sort_unstable_by(f64::total_cmp);
            gaps.dedup();
            for gap in gaps.into_iter().map(Some).chain([None]) {
                let to = gap.map_or(end, |at| at - DOOR_HALF);
                if to - from > 1e-3 {
                    let (mid, half) = ((from + to) / 2., (to - from) / 2.);
                    if side < 2 {
                        push(mid, wall, half, t);
                    } else {
                        push(wall, mid, t, half);
                    }
                }
                if let Some(at) = gap {
                    from = at + DOOR_HALF;
                }
            }
        }
        if columns > 0 {
            for x in xs {
                for z in zs.clone() {
                    push(x, z, COLUMN / 2., COLUMN / 2.);
                }
            }
        }
        (solids.len() + 1 < (1 << 18)).then_some(solids)
    }
}

/// Monotone-chain 2D convex hull of `pts` followed by SAT overlap test against `|x| <= hx, |z| <= hz`.
pub fn points_hull_hits_box(pts: &[[f64; 2]], hx: f64, hz: f64) -> bool {
    if pts.is_empty() {
        return false;
    }
    let mut p = pts.to_vec();
    p.sort_by(|a, b| a[0].total_cmp(&b[0]).then_with(|| a[1].total_cmp(&b[1])));
    let poly: Vec<[f64; 2]> = if p.len() < 3 {
        p
    } else {
        let cross = |o: [f64; 2], a: [f64; 2], b: [f64; 2]| -> f64 {
            (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
        };
        let mut lower: Vec<[f64; 2]> = Vec::new();
        for &q in &p {
            while lower.len() >= 2 && cross(lower[lower.len() - 2], lower[lower.len() - 1], q) <= 0.0 {
                lower.pop();
            }
            lower.push(q);
        }
        let mut upper: Vec<[f64; 2]> = Vec::new();
        for &q in p.iter().rev() {
            while upper.len() >= 2 && cross(upper[upper.len() - 2], upper[upper.len() - 1], q) <= 0.0 {
                upper.pop();
            }
            upper.push(q);
        }
        lower.pop();
        upper.pop();
        lower.extend(upper);
        lower
    };
    if poly.is_empty() {
        return false;
    }
    let mut axes: Vec<[f64; 2]> = Vec::with_capacity(2 + poly.len());
    axes.push([1.0, 0.0]);
    axes.push([0.0, 1.0]);
    for i in 0..poly.len() {
        let a = poly[i];
        let b = poly[(i + 1) % poly.len()];
        if a[0] != b[0] || a[1] != b[1] {
            axes.push([b[1] - a[1], a[0] - b[0]]);
        }
    }
    for [nx, nz] in axes {
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        for &[x, z] in &poly {
            let d = x * nx + z * nz;
            if d < lo {
                lo = d;
            }
            if d > hi {
                hi = d;
            }
        }
        let r = hx * nx.abs() + hz * nz.abs();
        if lo >= r || hi <= -r {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_leaf_per_wall_and_wrapped_overpaint() {
        let shell = Footprint::new([0.; 3], 0., 4., 3.).unwrap();
        let rules = [
            Rule {
                start: 0.,
                run: 1.,
                gap: 0.,
                count: 0.,
                leaves: 2,
            },
            Rule {
                start: 13.,
                run: 1.,
                gap: 1.,
                count: 2.,
                leaves: 1,
            },
            Rule {
                start: 2.,
                run: 1.,
                gap: 0.,
                count: 1.,
                leaves: 0,
            },
        ];
        let keys = [
            [0., 1.],
            [1., 0.],
            [1., 1.],
            [2., 0.],
            [4., 0.],
            [8., 0.],
            [13., 0.],
            [13., 0.],
            [14., 0.],
        ];
        let boxes = shell.solids(1., 0., &rules, &keys).unwrap();
        assert_eq!(boxes.len(), 9);
        assert_eq!(boxes[0].center, [(-20.2 - 14.25) / 2., 6., -15.]);
        assert_eq!(boxes[3].center, [(-20.2 - 14.25) / 2., 6., 15.]);
        assert_eq!(boxes[5].center, [-20., 6., (-15.2 - 9.25) / 2.]);
        assert_eq!(boxes[7].center, [20., 6., (-15.2 + 8.5) / 2.]);
    }

    #[test]
    fn quarter_turn_expands_the_slab_and_centers_the_grid() {
        let shell = Footprint::new([0., 1., 20.], std::f64::consts::FRAC_PI_2, 6., 4.).unwrap();
        assert_eq!(shell.ground(30.), 51.4);
        let boxes = shell.solids(2., 2., &[], &[]).unwrap();
        assert_eq!(boxes.len(), 6);
        assert_eq!(boxes[4].half, [0.2, 12., 0.2]);
        assert_eq!(boxes[4].center[1..], [13., 30.]);
        assert_eq!(boxes[5].center[1..], [13., 10.]);
        assert!(
            Footprint::new([0.; 3], 0., 1e20, 1e20)
                .unwrap()
                .solids(1., 1., &[], &[])
                .is_none()
        );
    }
}
