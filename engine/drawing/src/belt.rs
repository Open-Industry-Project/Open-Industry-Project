//! Conveyor drawings use the same paths and profiles as the SDK.
//! One placement owns the bed, frame, guards, stands and sensor inserts.
mod curve;
mod junction;
mod rollers;
mod spur;
mod steel;
mod supports;

use crate::math::{atan2, cos, hypot, sin};
use crate::mesh::{Error, MAX_INDICES, MAX_VERTICES, Mesh, count};
use crate::{extrude as plate, loft, path};
use std::cell::Cell;
use std::f64::consts::PI;

type Point = [f64; 3];
type Pair = [f64; 2];
const MAX_INSTANCES: usize = 65_536;

struct Belt<'a> {
    hw: f64,
    h: f64,
    fb: f64,
    gh: f64,
    stand: f64,
    metric: bool,
    rails: bool,
    left: bool,
    right: bool,
    legs: bool,
    tail: bool,
    head: bool,
    middle: bool,
    tail_offset: f64,
    head_offset: f64,
    tail_clear: f64,
    head_clear: f64,
    spacing: f64,
    excluded: Pair,
    segments: &'a [Pair],
    openings: &'a [Point],
    holes: &'a [Point],
    mitres: &'a [Point],
    cuts: &'a [Point],
    extents: &'a [Point],
    rests: &'a [Point],
    remaining: Cell<usize>,
}

fn rows<'a, const N: usize>(data: &mut &'a [f64]) -> Result<&'a [[f64; N]], Error> {
    let (n, rest) = data.split_first().ok_or(Error::Invalid)?;
    let len = count(*n)?;
    if len > MAX_VERTICES {
        return Err(Error::Steps);
    }
    let (table, tail) = rest.split_at_checked(len * N).ok_or(Error::Invalid)?;
    *data = tail;
    Ok(table.as_chunks::<N>().0)
}

impl<'a> Belt<'a> {
    fn read(input: &'a [f64], mode: u32) -> Result<Self, Error> {
        let Some((&[width, h, gh, stand, flags], mut data)) = input.split_first_chunk::<5>() else {
            return Err(Error::Invalid);
        };
        // The shape parameters precede the variable-length rows. Only a straight
        // belt has individually adjustable supports.
        let [
            tail_offset,
            head_offset,
            tail_clear,
            head_clear,
            spacing,
            start,
            end,
        ] = if mode == 15 {
            let (settings, tail) = data.split_first_chunk::<7>().ok_or(Error::Invalid)?;
            data = tail;
            *settings
        } else {
            data = data
                .get(if mode <= 17 { 2.. } else { 4.. })
                .ok_or(Error::Invalid)?;
            [0., 0., 1., 1., 3.05, 0., 0.]
        };
        if width <= 0.01
            || h <= 0.
            || spacing <= 0.1
            || input.iter().any(|&n| !(n as f32).is_finite())
        {
            return Err(Error::Dimensions);
        }
        let flags = count(flags)?;
        let result = Self {
            hw: width / 2.,
            h,
            fb: -((h + 0.005) * 1e6).round() / 1e6,
            gh: (gh * 1e4).round() / 1e4,
            stand,
            rails: flags & 1 != 0,
            left: flags & 2 != 0,
            right: flags & 4 != 0,
            legs: flags & 8 != 0,
            tail: flags & 16 != 0,
            head: flags & 32 != 0,
            middle: flags & 64 != 0,
            metric: flags & 128 != 0,
            tail_offset,
            head_offset,
            tail_clear,
            head_clear,
            spacing,
            excluded: [start, end],
            segments: rows(&mut data)?,
            openings: rows(&mut data)?,
            holes: rows(&mut data)?,
            mitres: rows(&mut data)?,
            cuts: rows(&mut data)?,
            extents: rows(&mut data)?,
            rests: rows(&mut data)?,
            remaining: Cell::new(10_000_000),
        };
        if !data.is_empty() || (mode == 15 && result.segments.is_empty()) {
            return Err(Error::Invalid);
        }
        Ok(result)
    }

    fn charge(&self, n: usize) -> Result<(), Error> {
        self.remaining
            .set(self.remaining.get().checked_sub(n).ok_or(Error::Steps)?);
        Ok(())
    }

    fn centerline(&self) -> Result<Vec<f64>, Error> {
        let deg = PI / 180.;
        let max = 89. * deg;
        let mut tilt = 0.;
        let mut corners = Vec::with_capacity(self.segments.len() + 1);
        let (mut x, mut y) = (0., 0.);
        corners.push([x, y, 0.]);
        for &[len, turn] in self.segments {
            tilt = (tilt + turn.clamp(-89., 89.) * deg).clamp(-max, max);
            x += cos(tilt) * len;
            y += sin(tilt) * len;
            corners.push([x, y, 0.]);
        }
        let mut out = Vec::new();
        path::fillet(&corners, self.h, 6, &mut out)?;
        Ok(out)
    }
}

struct Part {
    kind: u32,
    spin: f64,
    mesh: Mesh,
    instances: usize,
    transforms: Vec<f64>,
}

impl Part {
    fn new(kind: u32, mesh: Mesh) -> Self {
        Self {
            kind,
            spin: 0.,
            mesh,
            instances: 0,
            transforms: Vec::new(),
        }
    }
    fn instance(
        &mut self,
        position: Point,
        rotation: Option<[f64; 4]>,
        scale: Option<Point>,
    ) -> Result<(), Error> {
        if self.instances >= MAX_INSTANCES {
            return Err(Error::Instances);
        }
        let width = 3 + 4 * usize::from(rotation.is_some()) + 3 * usize::from(scale.is_some());
        self.transforms.push(width as f64);
        self.transforms.extend(position);
        if let Some(q) = rotation {
            self.transforms.extend(q);
        }
        if let Some(s) = scale {
            self.transforms.extend(s);
        }
        self.instances += 1;
        Ok(())
    }
    // Curved supports and sensor inserts are single meshes at the renderer
    // boundary. Expand their local instances without a round trip to the host.
    fn baked(self) -> Result<Self, Error> {
        let n = self.instances.saturating_mul(self.mesh.count());
        if n > MAX_VERTICES {
            return Err(Error::Vertices(n));
        }
        if self.instances.saturating_mul(self.mesh.indices.len()) > MAX_INDICES {
            return Err(Error::Indices);
        }
        let mut baked = Mesh::default();
        let mut data = self.transforms.as_slice();
        for _ in 0..self.instances {
            let (&width, rest) = data.split_first().ok_or(Error::Invalid)?;
            let (row, tail) = rest.split_at_checked(count(width)?).ok_or(Error::Invalid)?;
            data = tail;
            let (&pos, params) = row.split_first_chunk::<3>().ok_or(Error::Invalid)?;
            let (rot, scale) = match params {
                [] => (None, [1.; 3]),
                &[x, y, z] => (None, [x, y, z]),
                &[a, b, c, d] => (Some([a, b, c, d]), [1.; 3]),
                &[a, b, c, d, x, y, z] => (Some([a, b, c, d]), [x, y, z]),
                _ => return Err(Error::Invalid),
            };
            let start = baked.positions.len();
            baked.append(&self.mesh);
            crate::primitives::transform(&mut baked.positions[start..], scale, rot, pos);
        }
        Ok(Part::new(self.kind, baked))
    }

    fn band(
        &mut self,
        pos: Point,
        rot: Option<[f64; 4]>,
        scale: Point,
        uv: [f64; 4],
    ) -> Result<(), Error> {
        let header = self.transforms.len();
        self.instance(pos, rot, Some(scale))?;
        // A negative width marks the four additional fabric UV parameters.
        self.transforms[header] *= -1.;
        self.transforms.extend(uv);
        Ok(())
    }
}

fn sweep(section: &[Pair], path: &[Point]) -> Result<Mesh, Error> {
    let mut data = vec![path.len() as f64, section.len() as f64, 1., 1., 0.];
    data.extend_from_slice(path.as_flattened());
    data.extend_from_slice(section.as_flattened());
    let mut mesh = Mesh::default();
    loft::loft(&mut mesh, &data)?;
    Ok(mesh)
}

fn extrude(
    outline: &[Pair],
    holes: &[&[Pair]],
    from: f64,
    to: f64,
    axis: usize,
) -> Result<Mesh, Error> {
    let mut data = vec![axis as f64, from, to, 0., 0.];
    for ring in std::iter::once(outline).chain(holes.iter().copied()) {
        data.push(ring.len() as f64);
        data.extend_from_slice(ring.as_flattened());
    }
    let mut mesh = Mesh::default();
    plate::extrude(&mut mesh, &data)?;
    Ok(mesh)
}

fn tangent(a: Point, b: Point) -> Pair {
    let (x, y) = (b[0] - a[0], b[1] - a[1]);
    let len = hypot(x, y);
    let inv = if len == 0. { 1. } else { len };
    [x / inv, y / inv]
}

fn strip(mesh: &mut Mesh, p: Point, z: f64, u: f64) -> Result<(), Error> {
    let i = mesh.vertex([p[0], p[1], -z], u, 0.)?;
    mesh.vertex([p[0], p[1], z], u, 1.)?;
    if i > 0 {
        mesh.face(&[i - 2, i - 1, i + 1, i])?;
    }
    Ok(())
}

fn bed(b: &Belt, path: &[Point]) -> Result<Vec<Part>, Error> {
    let n = path.len();
    let tail = path[0];
    let [x, y, _] = path[n - 1];
    let [dx, dy] = [x - tail[0], y - tail[1]];
    let length = hypot(dx, dy);
    let r = b.h / 2.;
    let bw = b.hw - 0.005;
    let straight = length > 0.02
        && path[1..n - 1]
            .iter()
            .all(|p| ((p[0] - tail[0]) * dy - (p[1] - tail[1]) * dx).abs() / length <= 1e-6);
    if straight {
        // All straight belts share a unit strip and one wrap per drum radius.
        let mut band = Part::new(1, Mesh::default());
        let mut wrap = Part::new(1, Mesh::default());
        strip(&mut band.mesh, [0.; 3], 1., 0.)?;
        strip(&mut band.mesh, [1., 0., 0.], 1., 1.)?;
        for i in 0..=8 {
            let a = i as f64 * PI / 8.;
            let t = PI / 2. - a;
            strip(&mut wrap.mesh, [cos(t) * r, sin(t) * r - r, 0.], 1., r * a)?;
        }
        let angle = atan2(dy, dx);
        let forward = (angle.abs() > 1e-9).then(|| [0., 0., sin(angle / 2.), cos(angle / 2.)]);
        let back = Some([0., 0., sin((angle + PI) / 2.), cos((angle + PI) / 2.)]);
        let span = if b.metric { 2. * bw } else { 1. };
        let u = PI * r;
        let nx = -dy / length;
        let ny = dx / length;
        band.band([0.; 3], forward, [length, 1., bw], [length, 0., span, 0.])?;
        band.band(
            [x - nx * 2. * r, y - ny * 2. * r, 0.],
            back,
            [length, 1., bw],
            [length, length + u, span, 0.],
        )?;
        wrap.band([x, y, 0.], forward, [1., 1., bw], [1., length, span, 0.])?;
        wrap.band(
            [-nx * 2. * r, -ny * 2. * r, 0.],
            back,
            [1., 1., bw],
            [1., 2. * length + u, span, 0.],
        )?;
        return Ok(vec![band, wrap]);
    }

    // The width stays along Z even where the wrap tangent is vertical.
    let normal = |i: usize| {
        let [tx, ty] = tangent(path[i.saturating_sub(1)], path[(i + 1).min(n - 1)]);
        [-ty, tx]
    };
    let mut points = path.as_flattened().to_vec();
    for i in [n - 1, 0] {
        let [nx, ny] = normal(i);
        let theta = atan2(ny, nx);
        let center = [path[i][0] - nx * r, path[i][1] - ny * r, 0.];
        let mut arc = Vec::new();
        if i > 0 {
            path::arc(center, r, theta, theta - PI, 8, &mut arc)?;
            points.extend_from_slice(&arc[3..]);
            for j in (0..n).rev() {
                let [nx, ny] = normal(j);
                points.extend([path[j][0] - nx * 2. * r, path[j][1] - ny * 2. * r, 0.]);
            }
        } else {
            path::arc(center, r, theta + PI, theta, 8, &mut arc)?;
            points.extend_from_slice(&arc[3..arc.len() - 3]);
            points.extend(tail);
        }
    }
    let mut mesh = Mesh::default();
    let mut prev = tail;
    let mut u = 0.;
    for &p in points.as_chunks::<3>().0 {
        u += hypot(p[0] - prev[0], p[1] - prev[1]);
        strip(&mut mesh, p, bw, u)?;
        prev = p;
    }
    Ok(vec![Part::new(1, mesh)])
}

fn straight(b: &Belt) -> Result<Vec<Part>, Error> {
    let xyz = b.centerline()?;
    let path = xyz.as_chunks::<3>().0;
    let n = path.len();
    if n < 2 {
        return Err(Error::Invalid);
    }
    let [tx, ty] = tangent(path[0], path[1]);
    let [ux, uy] = tangent(path[n - 2], path[n - 1]);
    let r = b.h / 2.;
    let mut frame = Vec::with_capacity(n + 2);
    frame.push([path[0][0] - tx * r, path[0][1] - ty * r, 0.]);
    frame.extend_from_slice(path);
    frame.push([path[n - 1][0] + ux * r, path[n - 1][1] + uy * r, 0.]);
    let mut parts = bed(b, path)?;
    let (steel, inserts) = steel::build(b, &frame, [tx, ux])?;
    parts.extend(steel);
    parts.extend(supports::build(b, path)?);
    parts.extend(inserts);
    Ok(parts)
}

pub(crate) fn draw(mode: u32, data: &[f64], out: &mut Vec<f64>) -> Result<(), Error> {
    let b = Belt::read(data, mode)?;
    let parts = match mode {
        15 => straight(&b)?,
        16 | 17 => curve::build(&b, data[5], data[6], mode == 17)?,
        18 | 19 => junction::build(&b, data[5], data[6], data[7], data[8], mode == 19)?,
        _ => return Err(Error::Invalid),
    };
    let (mut v, mut m, mut k) = (0, 0, 0);
    out.extend([0., parts.len() as f64]);
    for part in parts {
        v += part.mesh.count();
        m += part.mesh.indices.len();
        k += part.instances;
        if v > MAX_VERTICES {
            return Err(Error::Vertices(v));
        }
        if m > MAX_INDICES {
            return Err(Error::Indices);
        }
        if k > MAX_INSTANCES {
            return Err(Error::Instances);
        }
        if part
            .mesh
            .positions
            .iter()
            .chain(&part.mesh.uvs)
            .chain(&part.transforms)
            .any(|&x| !(x as f32).is_finite())
        {
            return Err(Error::MeshCoordinate);
        }
        out.extend([part.kind as f64, part.spin]);
        part.mesh.write(out, part.instances, &part.transforms);
    }
    Ok(())
}
