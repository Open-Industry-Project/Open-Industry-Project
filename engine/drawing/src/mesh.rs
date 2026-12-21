//! Portable positions and UVs stay in double precision until the renderer packs them.
use crate::primitives;

pub(crate) use crate::MAX_VERTICES;
pub(crate) const MAX_INDICES: usize = 6 * MAX_VERTICES;

#[derive(Debug, PartialEq)]
pub(crate) enum Error {
    Invalid,
    Steps,
    Coordinate,
    Vertices(usize),
    Indices,
    Instances,
    Dimensions,
    Radius,
    Quaternion,
    Scale,
    Transform,
    Instanced,
    Index,
    Empty,
    Faces,
    Area,
    MeshCoordinate,
    CsgOpen(usize, usize),
    CsgVolume(usize, usize),
    CsgFragments,
    Extrusion,
    Path,
    Element,
    Total,
    Lathe,
}

impl Error {
    pub(crate) fn report(self) -> Vec<f64> {
        let code = match self {
            Self::Invalid => -1,
            Self::Steps => -2,
            Self::Coordinate => -3,
            Self::Vertices(n) => return vec![-4., n as f64],
            Self::Indices => -5,
            Self::Instances => -6,
            Self::Dimensions => -7,
            Self::Radius => -8,
            Self::Quaternion => -9,
            Self::Scale => -10,
            Self::Transform => -11,
            Self::Instanced => -12,
            Self::Index => -13,
            Self::Empty => -14,
            Self::Faces => -15,
            Self::Area => -16,
            Self::MeshCoordinate => -17,
            Self::CsgOpen(i, n) => return vec![-18., i as f64, n as f64],
            Self::CsgVolume(i, n) => return vec![-19., i as f64, n as f64],
            Self::CsgFragments => -20,
            Self::Extrusion => -21,
            Self::Path => -22,
            Self::Element => -23,
            Self::Total => -24,
            Self::Lathe => -25,
        };
        vec![f64::from(code)]
    }
}

#[derive(Default)]
pub(crate) struct Mesh {
    pub(crate) positions: Vec<f64>,
    pub(crate) uvs: Vec<f64>,
    pub(crate) indices: Vec<u32>,
}

impl Mesh {
    pub(crate) fn count(&self) -> usize {
        self.positions.len() / 3
    }

    pub(crate) fn vertex(&mut self, point: [f64; 3], u: f64, v: f64) -> Result<u32, Error> {
        let id = self.count();
        if id >= MAX_VERTICES {
            return Err(Error::Vertices(id + 1));
        }
        self.positions.extend(point);
        self.uvs.extend([u, v]);
        Ok(id as u32)
    }

    pub(crate) fn face(&mut self, ids: &[u32]) -> Result<(), Error> {
        match *ids {
            [a, b, c] => self.indices.extend([a, b, c]),
            [a, b, c, d] => self.indices.extend([a, b, c, a, c, d]),
            _ => return Err(Error::Invalid),
        }
        if self.indices.len() > MAX_INDICES {
            return Err(Error::Indices);
        }
        Ok(())
    }

    pub(crate) fn validate(&self) -> Result<(), Error> {
        if self.indices.is_empty() {
            return Err(Error::Faces);
        }
        let mut numbers = self.positions.iter().chain(&self.uvs);
        if numbers.any(|&v| !(v as f32).is_finite()) {
            return Err(Error::MeshCoordinate);
        }
        Ok(())
    }

    /// Remove the triangles from this index on that have no area. Returns how many there were.
    pub(crate) fn trim(&mut self, from: usize) -> usize {
        let points = self.positions.as_chunks::<3>().0;
        let end = self.indices.len();
        let mut write = from;
        for read in (from..end).step_by(3) {
            let [a, b, c] = [0, 1, 2].map(|k| points[self.indices[read + k] as usize]);
            if cross(a, b, c) != [0.; 3] {
                self.indices.copy_within(read..read + 3, write);
                write += 3;
            }
        }
        self.indices.truncate(write);
        (end - write) / 3
    }

    pub(crate) fn append(&mut self, other: &Self) {
        let base = self.count() as u32;
        self.positions.extend_from_slice(&other.positions);
        self.uvs.extend_from_slice(&other.uvs);
        self.indices.extend(other.indices.iter().map(|i| i + base));
    }

    // Each bank stores its counts followed by positions, UVs, triangle indices
    // and variable-width transforms. The leading result word is the status.
    pub(crate) fn write(&self, out: &mut Vec<f64>, instances: usize, transforms: &[f64]) {
        out.reserve(
            3 + self.positions.len() + self.uvs.len() + self.indices.len() + transforms.len(),
        );
        out.extend([
            self.count() as f64,
            self.indices.len() as f64,
            instances as f64,
        ]);
        out.extend_from_slice(&self.positions);
        out.extend_from_slice(&self.uvs);
        out.extend(self.indices.iter().map(|&i| f64::from(i)));
        out.extend_from_slice(transforms);
    }
}

fn cross(a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> [f64; 3] {
    let [x, y, z] = a;
    let [ux, uy, uz] = [b[0] - x, b[1] - y, b[2] - z];
    let [vx, vy, vz] = [c[0] - x, c[1] - y, c[2] - z];
    [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
}

/// Area-weighted normals on the renderer's existing interleaved vertices.
/// Match the f32 accumulation of the vertex buffer at every shared corner.
pub fn normals(vertices: &mut [f32], indices: &[u32]) -> bool {
    let (rows, extra) = vertices.as_chunks_mut::<11>();
    let (faces, tail) = indices.as_chunks::<3>();
    if !extra.is_empty() || !tail.is_empty() {
        return false;
    }
    for row in &mut *rows {
        row[3..6].fill(0.);
    }
    for &[a, b, c] in faces {
        if a.max(b).max(c) as usize >= rows.len() {
            return false;
        }
        let point = |id: u32| {
            let v = &rows[id as usize];
            [f64::from(v[0]), f64::from(v[1]), f64::from(v[2])]
        };
        let area = cross(point(a), point(b), point(c));
        for id in [a, b, c] {
            let row = &mut rows[id as usize];
            for i in 0..3 {
                row[3 + i] = (f64::from(row[3 + i]) + area[i]) as f32;
            }
        }
    }
    for row in rows {
        let (x, y, z) = (f64::from(row[3]), f64::from(row[4]), f64::from(row[5]));
        let length = (x * x + y * y + z * z).sqrt();
        if length > 0. {
            let inverse = length.recip();
            for n in &mut row[3..6] {
                *n = (f64::from(*n) * inverse) as f32;
            }
        }
    }
    true
}

pub(crate) fn count(n: f64) -> Result<usize, Error> {
    let k = n as usize;
    if k as f64 != n {
        return Err(Error::Invalid);
    }
    Ok(k)
}

// SDK merge accepts descriptions from callbacks as well as host primitives.
// Check each local index before adding its destination's vertex offset.
fn merge(mesh: &mut Mesh, mut data: &[f64]) -> Result<(), Error> {
    while !data.is_empty() {
        let [vertices, indices, rest @ ..] = data else {
            return Err(Error::Invalid);
        };
        let (n, m) = (count(*vertices)?, count(*indices)?);
        let offset = mesh.count();
        if n > MAX_VERTICES - offset {
            return Err(Error::Vertices(offset.saturating_add(n)));
        }
        if m > MAX_INDICES - mesh.indices.len() {
            return Err(Error::Indices);
        }
        if rest.len() < 5 * n + m {
            return Err(Error::Invalid);
        }
        mesh.positions.extend_from_slice(&rest[..3 * n]);
        mesh.uvs.extend_from_slice(&rest[3 * n..5 * n]);
        for &id in &rest[5 * n..5 * n + m] {
            let i = count(id)?;
            if i >= n {
                return Err(Error::Index);
            }
            mesh.indices.push((offset + i) as u32);
        }
        data = &rest[5 * n + m..];
    }
    Ok(())
}

fn surface(mesh: &mut Mesh, mut data: &[f64]) -> Result<(), Error> {
    while let Some((&op, args)) = data.split_first() {
        let n = count(op)?;
        let (values, rest) = args.split_at_checked(n).ok_or(Error::Invalid)?;
        match *values {
            [x, y, z, u, v] => {
                mesh.vertex([x, y, z], u, v)?;
            }
            _ if matches!(n, 3 | 4) => {
                let mut ids = [0; 4];
                for (i, &value) in values.iter().enumerate() {
                    ids[i] = u32::try_from(count(value)?).map_err(|_| Error::Index)?;
                }
                mesh.face(&ids[..n])?;
            }
            _ => return Err(Error::Invalid),
        }
        data = rest;
    }
    // The SDK permits forward references as long as they resolve at build().
    if mesh.indices.iter().any(|&i| i as usize >= mesh.count()) {
        return Err(Error::Index);
    }
    Ok(())
}

// Each row is a column-major matrix followed by the local min and max.
// Each axis reaches its extrema at independent endpoints of the three intervals.
// Keep the corner transform's addition order, including translation last.
fn transformed_bounds(data: &[f64], output: &mut Vec<f64>) -> Result<(), Error> {
    let (rows, tail) = data.as_chunks::<22>();
    if rows.is_empty() || !tail.is_empty() || !data.iter().all(|v| v.is_finite()) {
        return Err(Error::Invalid);
    }
    let mut low = [f64::INFINITY; 3];
    let mut high = [f64::NEG_INFINITY; 3];
    for m in rows {
        for k in 0..3 {
            let (x, u) = (m[k] * m[16], m[k] * m[19]);
            let (y, v) = (m[k + 4] * m[17], m[k + 4] * m[20]);
            let (z, w) = (m[k + 8] * m[18], m[k + 8] * m[21]);
            let a = x.min(u) + y.min(v) + z.min(w) + m[k + 12];
            let b = x.max(u) + y.max(v) + z.max(w) + m[k + 12];
            if !a.is_finite() || !b.is_finite() {
                return Err(Error::Invalid);
            }
            low[k] = low[k].min(a);
            high[k] = high[k].max(b);
        }
    }
    output.push(0.);
    output.extend(low);
    output.extend(high);
    Ok(())
}

fn primitive(mode: u32, data: &[f64], mesh: &mut Mesh, output: &mut Vec<f64>) -> Result<(), Error> {
    match (mode, data) {
        (1, &[x, y, z, a, b, c]) => primitives::add_box(mesh, [x, y, z], [a, b, c])?,
        (2, [axis, n, smooth, start, x, y, z, rest @ ..]) => {
            let (profile, extra) = rest.as_chunks::<2>();
            if !extra.is_empty() {
                return Err(Error::Invalid);
            }
            primitives::lathe(
                mesh,
                profile,
                count(*axis)?,
                count(*n)?,
                *smooth != 0.,
                *start,
                [*x, *y, *z],
            )?;
        }
        (3, &[r, h, x, y, z, axis, n]) => {
            primitives::cylinder(mesh, r, h, [x, y, z], count(axis)?, count(n)?)?
        }
        (4, &[x, y, z, a, b, c, bevel, square]) => {
            primitives::bevel_box(mesh, [x, y, z], [a, b, c], bevel, square as u32)?
        }
        (5, [sx, sy, sz, x, y, z, w, tx, ty, tz, positions @ ..]) => {
            if positions.len() > MAX_VERTICES * 3 {
                return Err(Error::Vertices(positions.len() / 3));
            }
            if !positions.len().is_multiple_of(3) {
                return Err(Error::Invalid);
            }
            output.reserve(1 + positions.len());
            output.push(0.);
            output.extend_from_slice(positions);
            primitives::transform(
                &mut output[1..],
                [*sx, *sy, *sz],
                Some([*x, *y, *z, *w]),
                [*tx, *ty, *tz],
            );
            return Ok(());
        }
        (6, data) => merge(mesh, data)?,
        (7, data) => surface(mesh, data)?,
        (8, data) => crate::loft::loft(mesh, data)?,
        (9, data) => crate::extrude::extrude(mesh, data)?,
        (10, data) => crate::loft::triangulate(mesh, data)?,
        (14, data) => crate::csg::subtract(mesh, data)?,
        (15..=19, data) => return crate::belt::draw(mode, data, output),
        (20, data) => return transformed_bounds(data, output),
        (11..=13, data) => {
            output.push(0.);
            return crate::path::path(mode, data, output);
        }
        _ => return Err(Error::Invalid),
    }
    output.reserve(4 + mesh.positions.len() + mesh.uvs.len() + mesh.indices.len());
    output.push(0.);
    mesh.write(output, 0, &[]);
    Ok(())
}

// A single SDK callback can build hundreds of small pieces before merging.
pub(crate) fn shape_into(mode: u32, data: &[f64], mesh: &mut Mesh, output: &mut Vec<f64>) {
    mesh.positions.clear();
    mesh.uvs.clear();
    mesh.indices.clear();
    output.clear();
    if let Err(error) = primitive(mode, data, mesh, output) {
        *output = error.report();
    }
}

pub fn shape(mode: u32, data: &[f64]) -> Vec<f64> {
    let mut output = Vec::new();
    shape_into(mode, data, &mut Mesh::default(), &mut output);
    output
}
