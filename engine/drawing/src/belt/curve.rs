//! Circular conveyors. The belt is parameterized by centreline distance.
//! Roller frames follow each edge separately to keep their short terminal stubs square.
use super::{Belt, Error, Mesh, Pair, Part, Point, rollers, steel, supports, sweep};
use crate::math::{cos, sin};
use std::f64::consts::PI;

struct Arc {
    radius: f64,
    angle: f64,
    steps: usize,
    stub: f64,
    roller: bool,
}

fn point(r: f64, t: f64) -> Point {
    [r * cos(t), 0., -r * sin(t)]
}

impl Arc {
    fn theta(&self, i: usize) -> f64 {
        self.angle * i as f64 / self.steps as f64
    }

    fn path(&self, r: f64, span: Option<Pair>) -> Vec<Point> {
        let [lo, hi] = span.unwrap_or([0., self.angle]);
        let mut pts = Vec::with_capacity(self.steps + 3);
        if lo <= 1e-9 {
            pts.push([r, 0., self.stub]);
        }
        if span.is_some() {
            pts.push(point(r, lo));
        }
        for i in 0..=self.steps {
            let t = self.theta(i);
            if span.is_none() || (t > lo + 1e-4 && t < hi - 1e-4) {
                pts.push(point(r, t));
            }
        }
        if span.is_some() {
            pts.push(point(r, hi));
        }
        if hi >= self.angle - 1e-9 {
            let [x, _, z] = point(r, self.angle);
            pts.push([
                x - sin(self.angle) * self.stub,
                0.,
                z - cos(self.angle) * self.stub,
            ]);
        }
        pts
    }

    fn bed(&self, b: &Belt, inner: f64) -> Result<Part, Error> {
        let mut mesh = Mesh::default();
        let ring = |i| {
            let t = self.theta(i);
            let u = t * self.radius;
            let [ix, _, iz] = point(inner + 0.01, t);
            let [ox, _, oz] = point(inner + 2. * b.hw - 0.01, t);
            [
                [ix, 0., iz, u, 0.],
                [ox, 0., oz, u, 1.],
                [ox, -b.h, oz, u, 0.],
                [ix, -b.h, iz, u, 1.],
            ]
        };
        let mut quad = |rows: [[f64; 5]; 4]| -> Result<(), Error> {
            let i = mesh.count() as u32;
            for [x, y, z, u, v] in rows {
                mesh.vertex([x, y, z], u, v)?;
            }
            mesh.face(&[i, i + 1, i + 2, i + 3])
        };
        let first = ring(0);
        let mut prev = first;
        for i in 1..=self.steps {
            let next = ring(i);
            quad([prev[0], prev[1], next[1], next[0]])?;
            quad([prev[1], prev[2], next[2], next[1]])?;
            quad([prev[0], next[0], next[3], prev[3]])?;
            prev = next;
        }
        for (end, dx, dz, sign) in [
            (first, 0., 1., -1.),
            (prev, -sin(self.angle), -cos(self.angle), 1.),
        ] {
            let [mut a, mut c, ..] = end;
            for k in 1..=12 {
                let t = PI * k as f64 / 12.;
                let along = self.stub * sin(t);
                let edge = |[x, _, z, u, v]: [f64; 5]| {
                    [
                        x + dx * along,
                        -self.stub + self.stub * cos(t),
                        z + dz * along,
                        u + sign * (self.stub * t),
                        v,
                    ]
                };
                let (d, e) = (edge(end[0]), edge(end[1]));
                quad([a, c, e, d])?;
                a = d;
                c = e;
            }
        }
        Ok(Part::new(1, mesh))
    }

    fn guard(
        &self,
        b: &Belt,
        side: f64,
        mesh: &mut Mesh,
        panels: &mut steel::Panels,
    ) -> Result<(), Error> {
        let edge = self.radius + side * b.hw;
        let face = edge + side * 0.01;
        let half = 0.05 / face;
        let mut gaps = Vec::new();
        for &[t, y, s] in b.holes {
            if s != side || t - half < 0. || t + half > self.angle {
                continue;
            }
            gaps.push([t - half, t + half]);
            let a = (t + s * PI / 2.) / 2.;
            panels.at_height(b, y, true)?.instance(
                point(face, t),
                Some([0., sin(a), 0., cos(a)]),
                None,
            )?;
        }
        let r = if self.roller { edge } else { self.radius };
        let z = if self.roller { 0.01 } else { b.hw + 0.01 };
        let section = steel::guard_section(b, z * side, side);
        for span in steel::runs([0., self.angle], &mut gaps, 1e-6) {
            b.charge(self.steps + 3)?;
            steel::append(mesh, sweep(&section, &self.path(r, Some(span)))?)?;
        }
        Ok(())
    }
}

pub(super) fn build(b: &Belt, inner: f64, degrees: f64, roller: bool) -> Result<Vec<Part>, Error> {
    let angle = degrees * (PI / 180.);
    let steps = ((angle / (PI / 180.) / 5.).ceil() as usize).max(8);
    if inner <= 0.01 || angle <= 0. || steps > super::MAX_VERTICES / 14 {
        return Err(Error::Dimensions);
    }
    let arc = Arc {
        radius: inner + b.hw,
        angle,
        steps,
        stub: if roller { 0.002 } else { b.h / 2. },
        roller,
    };
    let mut parts = Vec::new();
    if !roller {
        parts.push(arc.bed(b, inner)?);
    }
    let mut frame = Mesh::default();
    let mut guards = Mesh::default();
    let mut panels = steel::Panels::default();
    for (side, on) in [(-1., b.left), (1., b.right)] {
        let (r, z) = if roller {
            (arc.radius + side * b.hw, 0.)
        } else {
            (arc.radius, side * b.hw)
        };
        let rail = sweep(&steel::frame_section(b.fb, z, side), &arc.path(r, None))?;
        steel::append(&mut frame, rail)?;
        if on {
            arc.guard(b, side, &mut guards, &mut panels)?;
        }
    }
    parts.push(Part::new(2, frame));
    if guards.count() > 0 {
        parts.push(Part::new(3, guards));
    }
    parts.extend(supports::curved(b, arc.radius, angle)?);
    if roller {
        parts.extend(rollers::curved(b.hw, arc.radius, angle)?);
    }
    panels.bake(&mut parts)?;
    Ok(parts)
}
