//! Belt supports and frame fasteners. Each bank instances one shared mesh.
use super::{Belt, Part, Point, extrude};
use crate::math::{atan2, cos, hypot, max, min, sin};
use crate::mesh::{Error, Mesh};
use std::f64::consts::{FRAC_1_SQRT_2, PI};

const UP: [f64; 4] = [-FRAC_1_SQRT_2, 0., 0., FRAC_1_SQRT_2];
const HALF_WIDTH: f64 = 0.0508;
const PLATE: f64 = 0.009;

fn channel() -> Result<Mesh, Error> {
    let outline = [
        [-0.5, -0.5],
        [-0.423, 0.39],
        [0.423, 0.39],
        [0.5, -0.5],
        [0.478, 0.5],
        [-0.478, 0.5],
    ];
    let mut mesh = extrude(&outline, &[], -0.5, 0.5, 1)?;
    for (p, uv) in mesh
        .positions
        .as_chunks::<3>()
        .0
        .iter()
        .zip(mesh.uvs.as_chunks_mut::<2>().0)
    {
        *uv = [p[1] + 0.5, p[0] + 0.5];
    }
    Ok(mesh)
}

fn bolt_head() -> Result<Mesh, Error> {
    let mut mesh = Mesh::default();
    let ring = [0, 1, 2, 3, 4, 5].map(|i| {
        let a = i as f64 * PI / 3. + PI / 6.;
        [cos(a), sin(a)]
    });
    for i in 0..6 {
        let [x, y] = ring[i];
        let [u, v] = ring[(i + 1) % 6];
        let cap = mesh.vertex([x, y, 0.5], 0., 0.)?;
        for point in [[x, y, 0.5], [x, y, -0.5], [u, v, -0.5], [u, v, 0.5]] {
            mesh.vertex(point, 0., 0.)?;
        }
        mesh.face(&[cap + 1, cap + 2, cap + 3, cap + 4])?;
        if i > 1 {
            mesh.face(&[0, cap - 5, cap])?;
        }
    }
    Ok(mesh)
}

fn bolt(bank: &mut Part, p: Point, radius: f64, height: f64, up: bool) -> Result<(), Error> {
    let rotation = if up {
        Some(UP)
    } else if p[2] < 0. {
        Some([0., 1., 0., 0.])
    } else {
        None
    };
    bank.instance(p, rotation, Some([radius, radius, height]))
}

struct Stand<'a> {
    legs: &'a mut Part,
    bolts: &'a mut Part,
    x: f64,
    floor: f64,
    face: f64,
}

impl Stand<'_> {
    fn member(&mut self, p: Point, size: Point, side: f64, angle: f64) -> Result<(), Error> {
        let [x, y, z] = size;
        let (scale, rotation) = if side == 0. {
            if p[2] == 0. {
                ([x, z, y], Some(UP))
            } else {
                ([z, x, y], Some([-0.5, 0.5, 0.5, 0.5]))
            }
        } else {
            let half = if angle == 0. {
                0.
            } else {
                (angle - PI / 2.) / 2.
            };
            let scale = if angle == 0. { size } else { [y, x, z] };
            let rotation = if side < 0. {
                Some([-sin(half), cos(half), 0., 0.])
            } else {
                (half != 0.).then(|| [0., 0., sin(half), cos(half)])
            };
            (scale, rotation)
        };
        self.legs.instance(
            [p[0] + self.x, p[1] + self.floor, p[2]],
            rotation,
            Some(scale),
        )
    }

    fn block(&mut self, lo: Point, hi: Point, side: f64) -> Result<(), Error> {
        let center = [0, 1, 2].map(|k| (lo[k] + hi[k]) / 2.);
        let size = [0, 1, 2].map(|k| max(hi[k] - lo[k], 1e-4));
        self.member(center, size, side, 0.)
    }

    fn mount(&mut self, x: f64, y: f64, side: f64, front: f64, rail: bool) -> Result<(), Error> {
        let back = if rail { self.face - 0.005 } else { self.face };
        let cap = front + 0.007;
        let p = [x + self.x, y + self.floor, side * (back + cap) / 2.];
        bolt(self.bolts, p, 0.009, cap - back, false)
    }

    fn pieces(
        &mut self,
        [hw, frame_depth]: [f64; 2],
        height: f64,
        slope: f64,
        dir: f64,
        room: f64,
    ) -> Result<(), Error> {
        let depth = min(0.0445, max(hw - 0.02, 0.02));
        let top = min(0.076, height - PLATE - 0.004);
        let fall = HALF_WIDTH * slope.abs();
        let reach = min(0.6, min(0.45 * height, room));
        let inner = if height > 0.45 { 0.3 } else { 0. };
        let rise = max(0., min(0.127, frame_depth - 0.045));
        let mount = self.face + 0.02;
        for s in [1., -1.] {
            let outer = s * self.face;
            let inside = s * (self.face - depth);
            let z = s * (self.face - depth / 2.);
            let (lo, hi) = (min(outer, inside), max(outer, inside));
            // Taller stands telescope. Opposing channels overlap at the adjustment bolts.
            if inner > 0. {
                self.block(
                    [-0.042, PLATE, lo + depth * 0.11],
                    [0.042, inner, hi - depth * 0.11],
                    -s,
                )?;
                self.block([-HALF_WIDTH, inner - 0.05, lo], [HALF_WIDTH, height, hi], s)?;
                for x in [-0.025, 0.025] {
                    let p = [x + self.x, inner - 0.025 + self.floor, outer + s * 0.0035];
                    bolt(self.bolts, p, 0.009, 0.007, false)?;
                }
            } else {
                self.block([-HALF_WIDTH, PLATE, lo], [HALF_WIDTH, height, hi], s)?;
            }
            let half = min(0.0508, z.abs() - 0.001);
            self.block([-0.0762, 0., z - half], [0.0762, PLATE, z + half], 0.)?;
            for x in [-0.061, 0.061] {
                let p = [x + self.x, PLATE + 0.0035 + self.floor, z];
                bolt(self.bolts, p, 0.009, 0.007, true)?;
            }
            let (a, c) = (s * mount, s * (mount + 0.006));
            let seat = mount + 0.006 * 0.11;
            self.block(
                [-0.019, height - top, min(a, c)],
                [0.019, height + fall + rise, max(a, c)],
                -s,
            )?;
            for gap in [0.04, 0.1] {
                if gap + 0.009 <= rise {
                    self.mount(0., height + fall + gap, s, seat, true)?;
                }
            }
            self.mount(0., height - top / 2., s, seat, false)?;
            if dir != 0. && height > 1. && reach >= 0.16 {
                let ay = height - reach;
                let bx = dir * reach;
                let by = height + fall + 0.05 + bx * slope;
                let len = hypot(bx, by - ay);
                let (ux, uy) = (bx / len, (by - ay) / len);
                let depth = 0.038 - 0.02;
                let center = [bx / 2., (ay + by) / 2., s * (mount + depth / 2.)];
                self.member(center, [len, 0.032, depth], s, atan2(by - ay, bx))?;
                self.mount(ux * 0.03, ay + uy * 0.03, s, mount + depth, false)?;
                self.mount(bx - ux * 0.016, by - uy * 0.016, s, mount + depth, true)?;
            }
        }
        let z = self.face - depth * 0.11;
        self.block([-0.0222, height - top, -z], [0.0222, height, z], 0.)?;
        let y0 = inner + 0.1;
        let y1 = height - top - 0.1;
        if height >= 0.6 && y1 > y0 {
            let n = ((height / 0.9).floor() as usize).clamp(1, 3);
            for i in 1..=n {
                let y = y0 + i as f64 * (y1 - y0) / (n + 1) as f64;
                self.block([-0.0222, y - 0.019, -z], [0.0222, y + 0.019, z], 0.)?;
            }
        }
        Ok(())
    }
}

// A support is placed at a plan X coordinate. Exclusions are measured along
// the belt, so the two lookups differ on slopes.
fn at_x(b: &Belt, path: &[Point], x: f64, arc: bool) -> Result<f64, Error> {
    let mut distance = 0.;
    for (i, p) in path.windows(2).enumerate() {
        b.charge(1)?;
        let (dx, dy) = (p[1][0] - p[0][0], p[1][1] - p[0][1]);
        let end = if arc { p[1][0] } else { max(p[0][0], p[1][0]) };
        if x <= end || i + 2 == path.len() {
            let t = if dx.abs() > 1e-9 {
                max(0., min(1., (x - p[0][0]) / dx))
            } else {
                0.
            };
            return Ok(if arc {
                distance + hypot(dx, dy) * t
            } else {
                p[0][1] + dy * t
            });
        }
        if arc {
            distance += hypot(dx, dy);
        }
    }
    Err(Error::Invalid)
}

fn stands(b: &Belt, path: &[Point], legs: &mut Part, bolts: &mut Part) -> Result<(), Error> {
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for &[x, _, _] in path {
        if x < lo {
            lo = x;
        }
        if x > hi {
            hi = x;
        }
    }
    let center = (lo + hi) / 2.;
    let (tail, head) = (lo + b.tail_offset, hi - b.head_offset);
    let short = head - tail < 0.16;
    let first = ((tail + b.tail_clear) / b.spacing).ceil() * b.spacing;
    let last = head - b.head_clear + 1e-6;
    let middle = std::iter::successors(Some(first), |&v| Some(v + b.spacing))
        .take_while(|&v| !short && b.middle && v <= last);
    let mut stations = (short && (b.tail || b.head))
        .then_some(center)
        .into_iter()
        .chain((!short && b.tail).then_some(tail))
        .chain(middle)
        .chain((!short && b.head).then_some(head))
        .peekable();
    let mut previous = None;
    let [start, end] = b.excluded;
    let surface = |x| at_x(b, path, x, false);
    while let Some(x) = stations.next() {
        b.charge(1)?;
        // A station inside the exclusion still limits its neighbour's knee brace.
        let (dir, neighbour) = if x <= center {
            (1., stations.peek().copied())
        } else {
            (-1., previous)
        };
        previous = Some(x);
        if end > start && (start..=end).contains(&at_x(b, path, x, true)?) {
            continue;
        }
        let limit = neighbour.map_or(center, |other| (other + x) / 2.);
        let room = max(0., (limit - x).abs() - 0.04);
        let mut dy = 0.;
        for &[a, c, shift] in b.rests {
            b.charge(1)?;
            if x >= a && x <= c {
                dy = shift;
                break;
            }
        }
        let y = surface(x)?;
        let slope = (surface(x + 0.005)? - surface(x - 0.005)?) / 0.01;
        let height = b.stand - dy + y + b.fb * hypot(1., slope) - HALF_WIDTH * slope.abs();
        if height < 0.05 {
            continue;
        }
        let mut reach = dir * min(0.6, min(0.45 * height, room));
        while reach.abs() >= 0.16 && (surface(x + reach)? - y - slope * reach).abs() > 0.002 {
            reach *= 0.75;
        }
        Stand {
            legs,
            bolts,
            x,
            floor: -b.stand + dy,
            face: b.hw + 0.01,
        }
        .pieces([b.hw, -b.fb], height, slope, dir, reach.abs())?;
    }
    Ok(())
}

fn rail_bolts(b: &Belt, path: &[Point], bolts: &mut Part) -> Result<(), Error> {
    let mid = b.fb / 2.;
    let z = b.hw + 0.013;
    let gap = max(
        0.001,
        min(
            0.04,
            min(-0.005 - 0.003 - 0.012 - mid, mid - 0.012 - 0.003 - b.fb),
        ),
    );
    let mut total = 0.;
    for pair in path.windows(2) {
        total += hypot(pair[1][0] - pair[0][0], pair[1][1] - pair[0][1]);
    }
    let n = ((total / 1.2).round() as usize).max(2);
    if n > (super::MAX_INSTANCES - bolts.instances) / 4 {
        return Err(Error::Instances);
    }
    // Samples advance monotonically along the path. Reuse the current bracket.
    let mut start = 0.;
    let mut j = 1;
    for i in 0..n {
        let s = (i as f64 + 0.5) / n as f64 * total;
        let (x, y, nx, ny) = loop {
            b.charge(1)?;
            let [x, y, _] = path[j - 1];
            let (dx, dy) = (path[j][0] - x, path[j][1] - y);
            let len = hypot(dx, dy);
            if start + len >= s || j + 1 == path.len() {
                let t = if len > 1e-9 { (s - start) / len } else { 0. };
                let l = if len == 0. { 1. } else { len };
                break (x + dx * t, y + dy * t, -dy / l, dx / l);
            }
            start += len;
            j += 1;
        };
        for side in [-z, z] {
            for offset in [-gap, gap] {
                let p = [x + nx * (mid + offset), y + ny * (mid + offset), side];
                bolt(bolts, p, 0.012, 0.01, false)?;
            }
        }
    }
    Ok(())
}

pub(super) fn build(b: &Belt<'_>, path: &[Point]) -> Result<Vec<Part>, Error> {
    let mut legs = Part::new(5, Mesh::default());
    let mut bolts = Part::new(6, Mesh::default());
    if b.legs {
        stands(b, path, &mut legs, &mut bolts)?;
    }
    if b.rails {
        rail_bolts(b, path, &mut bolts)?;
    }
    finish(legs, bolts)
}

fn finish(mut legs: Part, mut bolts: Part) -> Result<Vec<Part>, Error> {
    let mut parts = Vec::new();
    if legs.instances > 0 {
        legs.mesh = channel()?;
        parts.push(legs);
    }
    if bolts.instances > 0 {
        bolts.mesh = bolt_head()?;
        parts.push(bolts);
    }
    Ok(parts)
}

pub(super) fn curved(b: &Belt, radius: f64, angle: f64) -> Result<Vec<Part>, Error> {
    let length = radius * angle;
    let mut legs = Part::new(5, channel()?);
    let mut bolts = Part::new(6, bolt_head()?);
    let height = b.stand + b.fb;
    if height >= 0.05 {
        Stand {
            legs: &mut legs,
            bolts: &mut bolts,
            x: 0.,
            floor: -b.stand,
            face: b.hw + 0.01,
        }
        .pieces([b.hw, -b.fb], height, 0., 0., 0.)?;
    }
    let mut legs = legs.baked()?;
    let mut bolts = bolts.baked()?;
    if height >= 0.05 {
        let mut place = |s: f64| -> Result<(), Error> {
            if s < 0.05 || s > length - 0.05 {
                return Ok(());
            }
            let t = s / radius;
            let a = (t + PI / 2.) / 2.;
            let pos = [radius * cos(t), 0., -radius * sin(t)];
            let rot = Some([0., sin(a), 0., cos(a)]);
            legs.instance(pos, rot, None)?;
            bolts.instance(pos, rot, None)
        };
        if length < 2. * 0.15 + 0.16 {
            place(length / 2.)?;
        } else {
            place(0.15)?;
            let mut s = 3.05;
            while s <= length - 0.15 - 1. + 1e-6 {
                place(s)?;
                s += 3.05;
            }
            place(length - 0.15)?;
        }
    }
    Ok(vec![legs.baked()?, bolts.baked()?])
}

pub(super) fn spur(
    b: &Belt,
    [lo, hi]: [f64; 2],
    rails: [[f64; 2]; 2],
    depth: f64,
) -> Result<Vec<Part>, Error> {
    let mut legs = Part::new(5, Mesh::default());
    let mut bolts = Part::new(6, Mesh::default());
    let h = b.stand + b.fb;
    if hi - lo > 0.1 && h >= 0.05 {
        let mut at = |x, dir, room| {
            Stand {
                legs: &mut legs,
                bolts: &mut bolts,
                x,
                floor: -b.stand,
                face: b.hw + 0.01,
            }
            .pieces([b.hw, depth], h, 0., dir, room)
        };
        let (a, c, mid) = (lo + 0.15, hi - 0.15, (lo + hi) / 2.);
        if c - a < 1. {
            at(mid, 0., 0.)?;
        } else {
            let count = ((c - a) / 3.05).ceil() as usize;
            b.charge(count)?;
            let room = (c - a) / (2. * count as f64) - 0.04;
            at(a, 1., room)?;
            at(c, -1., room)?;
            for i in 1..count {
                let x = a + i as f64 * (c - a) / count as f64;
                at(x, if x <= mid { 1. } else { -1. }, room)?;
            }
        }
    }
    let y = (-0.005 + b.fb) / 2.;
    let gap = max(
        0.001,
        min(
            0.04,
            min(-0.005 - 0.003 - 0.012 - y, y - 0.012 - 0.003 - b.fb),
        ),
    );
    for (side, [cx, len]) in [-1., 1.].into_iter().zip(rails) {
        let n = ((len / 1.2).round() as usize).max(2);
        b.charge(n)?;
        for i in 0..n {
            let x = cx - len / 2. + ((i as f64 + 0.5) / n as f64) * len;
            for dy in [-gap, gap] {
                bolt(
                    &mut bolts,
                    [x, y + dy, side * (b.hw + 0.013)],
                    0.012,
                    0.01,
                    false,
                )?;
            }
        }
    }
    finish(legs, bolts)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn belt() -> Belt<'static> {
        Belt::read(
            &[
                1., 0.17, 0.12, 0.75, 120., 0.15, 0.15, 1., 1., 3.05, 0., 0., 1., 3.,
                0., // one horizontal segment
                0., 0., 0., 0., 0., 0.,
            ],
            15,
        )
        .unwrap()
    }

    #[test]
    fn a_short_belt_has_one_centered_stand_and_its_fasteners() {
        let parts = build(&belt(), &[[0.; 3], [0.24, 0., 0.]]).unwrap();
        let [legs, bolts] = parts.as_slice() else {
            panic!()
        };
        assert_eq!((legs.kind, legs.instances), (5, 9));
        assert_eq!((bolts.kind, bolts.instances), (6, 14));
        assert_eq!(legs.transforms[1], 0.12);
        assert_eq!(legs.transforms[4].to_bits(), (-0_f64).to_bits());
        assert_eq!(bolts.mesh.indices.len(), 48);
    }

    #[test]
    fn rests_shift_the_floor_and_exclusions_remove_a_middle_stand() {
        let mut b = belt();
        b.stand = 1.5;
        b.rests = &[[0., 0.5, 0.3]];
        b.excluded = [2.5, 3.5];
        let parts = build(&b, &[[0.; 3], [6., 0., 0.]]).unwrap();
        assert_eq!(parts[0].instances, 24);
        assert_eq!(parts[1].instances, 36);
        assert_eq!(parts[0].transforms[2], (PLATE + 0.3) / 2. + (-1.5 + 0.3));
    }

    #[test]
    fn rail_bolts_follow_the_incline_without_legs() {
        let mut b = belt();
        b.legs = false;
        b.rails = true;
        let parts = build(&b, &[[0.; 3], [3., 4., 0.]]).unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!((parts[0].kind, parts[0].instances), (6, 16));
        let [x, y] = [parts[0].transforms[1], parts[0].transforms[2]];
        assert_eq!(x, 3. / 8. - 0.8 * (b.fb / 2. - 0.04));
        assert_eq!(y, 4. / 8. + 0.6 * (b.fb / 2. - 0.04));
        assert!(matches!(
            build(&b, &[[0.; 3], [1e6, 0., 0.]]),
            Err(Error::Instances)
        ));
    }
}
