//! Build all meshes of one placement in a single call.
use crate::{
    Command, MAX_MESHES, MAX_TOTAL_VERTICES, extrude, loft,
    mesh::{Error, MAX_INDICES, MAX_VERTICES, Mesh, count},
    path, primitives, run,
};

const MAX_INSTANCES: usize = 65_536;
// Blocks nest 12 deep in each of up to nine bodies.
const MAX_PLACES: usize = 128;
const INSTANCED: u32 = 1;
const OMIT_EMPTY: u32 = 2;

#[derive(Default)]
struct Bank {
    // Explicit face indices are local to the surface, even between solids.
    solid: Mesh,
    surface: Mesh,
    transforms: Vec<f64>,
    instances: usize,
}

fn charge(fuel: &mut u32, n: usize) -> Result<(), Error> {
    *fuel = fuel
        .checked_sub(u32::try_from(n).map_err(|_| Error::Steps)?)
        .ok_or(Error::Steps)?;
    Ok(())
}

// A generated path has no fixed station count. Sample it before building the
// same loft input used by the SDK, with one, two or n profiles.
fn section_mesh(mesh: &mut Mesh, sweep: bool, args: &[f64], fuel: &mut u32) -> Result<(), Error> {
    let Some((&[mode, width, sections, caps, frame], rest)) = args.split_first_chunk::<5>() else {
        return Err(Error::Invalid);
    };
    let m = count(width)?;
    let k = count(sections)?;
    if !(3..=64).contains(&m) || !(1..=256).contains(&k) || sweep != (k == 1) {
        return Err(Error::Invalid);
    }
    let (profiles, raw) = rest.split_at_checked(2 * m * k).ok_or(Error::Invalid)?;
    let mut points = Vec::new();
    let stations = match count(mode)? {
        0 => raw,
        13 => {
            // Authors give degrees on a curve and metres on a straight.
            let (&step, rows) = raw.split_first().ok_or(Error::Path)?;
            let (rows, extra) = rows.as_chunks::<3>();
            if !extra.is_empty() || rows.is_empty() || rows.len() > 64 || step <= 0. {
                return Err(Error::Path);
            }
            let mut turns = 0.;
            let mut resolved = Vec::with_capacity(raw.len());
            resolved.push(step);
            for &[extent, radius, rise] in rows {
                let r = radius.abs();
                if extent <= 0. || r >= 1000. {
                    return Err(Error::Path);
                }
                let length = if r < 1e-9 {
                    extent
                } else {
                    turns += extent / 360.;
                    if turns > 32. {
                        return Err(Error::Path);
                    }
                    r * extent * (std::f64::consts::PI / 180.)
                };
                resolved.extend([length, radius, rise]);
            }
            path::path(13, &resolved, &mut points)?;
            &points
        }
        op @ 11..=12 => {
            path::path(op as u32, raw, &mut points)?;
            &points
        }
        _ => return Err(Error::Invalid),
    };
    let n = stations.len() / 3;
    if n < 2 || !stations.len().is_multiple_of(3) {
        return Err(Error::Invalid);
    }
    charge(fuel, n * m + if caps == 1. { 2 * m * m } else { 0 })?;
    let mut data = Vec::with_capacity(5 + stations.len() + profiles.len());
    data.extend([n as f64, width, sections, caps, frame]);
    data.extend_from_slice(stations);
    data.extend_from_slice(profiles);
    loft::loft(mesh, &data)
}

/// A position, then an optional unit quaternion and an optional scale.
struct Transform {
    position: [f64; 3],
    rotation: Option<[f64; 4]>,
    scale: [f64; 3],
}

impl Transform {
    fn read(args: &[f64]) -> Result<Self, Error> {
        let (rotation, scale) = match *args {
            [_, _, _] => (None, [1.; 3]),
            [_, _, _, x, y, z] => (None, [x, y, z]),
            [_, _, _, i, j, k, w] => (Some([i, j, k, w]), [1.; 3]),
            [_, _, _, i, j, k, w, x, y, z] => (Some([i, j, k, w]), [x, y, z]),
            _ => return Err(Error::Transform),
        };
        if rotation.is_some_and(|q| (q.iter().map(|v| v * v).sum::<f64>() - 1.).abs() > 1e-5) {
            return Err(Error::Quaternion);
        }
        if scale.iter().any(|&s| s <= 0.) {
            return Err(Error::Scale);
        }
        Ok(Self {
            position: [args[0], args[1], args[2]],
            rotation,
            scale,
        })
    }

    fn apply(&self, positions: &mut [f64], fuel: &mut u32) -> Result<(), Error> {
        charge(fuel, positions.len() / 3)?;
        primitives::transform(positions, self.scale, self.rotation, self.position);
        Ok(())
    }
}

impl Bank {
    fn meshes(&mut self) -> [&mut Mesh; 2] {
        [&mut self.solid, &mut self.surface]
    }

    fn counts(&self) -> (usize, usize) {
        (
            self.solid.count() + self.surface.count(),
            self.solid.indices.len() + self.surface.indices.len(),
        )
    }

    fn emit(
        &mut self,
        kind: Command,
        instanced: bool,
        args: &[f64],
        fuel: &mut u32,
    ) -> Result<(), Error> {
        match (kind, args) {
            (Command::Box | Command::BevelBox, &[x, y, z, a, b, c, ref rest @ ..]) => {
                if x <= 0. || y <= 0. || z <= 0. {
                    return Err(Error::Dimensions);
                }
                let (size, center) = ([x, y, z], [a, b, c]);
                let mesh = &mut self.solid;
                match *rest {
                    [] => primitives::add_box(mesh, size, center),
                    [bevel, square] => {
                        // It tests 26 faces and can draw none of them.
                        charge(fuel, 26)?;
                        let square = count(square)? as u32;
                        primitives::bevel_box(mesh, size, center, bevel, square)
                    }
                    _ => Err(Error::Invalid),
                }
            }
            (Command::Lathe, &[axis, segments, smooth, start, x, y, z, ref rest @ ..]) => {
                let (profile, extra) = rest.as_chunks::<2>();
                if !extra.is_empty() || !(2..=64).contains(&profile.len()) {
                    return Err(Error::Invalid);
                }
                let sides = segments as usize;
                if !matches!(axis, 0. | 1. | 2.)
                    || sides as f64 != segments
                    || !(3..=256).contains(&sides)
                {
                    return Err(Error::Lathe);
                }
                // The sine of a very large angle takes about 24 times as long.
                let turn = if start.abs() > 1e6 { 24 } else { 0 };
                charge(fuel, (profile.len() + turn) * sides)?;
                if profile.iter().any(|p| p[0] < 0.) {
                    return Err(Error::Radius);
                }
                primitives::lathe(
                    &mut self.solid,
                    profile,
                    axis as usize,
                    sides,
                    smooth != 0.,
                    start,
                    [x, y, z],
                )
            }
            (Command::Vertex, &[x, y, z]) => self.surface.vertex([x, y, z], 0., 0.).map(|_| ()),
            (Command::Vertex, &[x, y, z, u, v]) => self.surface.vertex([x, y, z], u, v).map(|_| ()),
            (Command::Triangle | Command::Quad, _) => {
                let mut ids = [0; 4];
                let ids = &mut ids[..if kind == Command::Quad { 4 } else { 3 }];
                if args.len() == ids.len() {
                    for (id, &value) in ids.iter_mut().zip(args) {
                        *id = value as u32;
                        if f64::from(*id) != value || *id as usize >= self.surface.count() {
                            return Err(Error::Index);
                        }
                    }
                } else if args.len() == ids.len() * 3 {
                    for (id, &xyz) in ids.iter_mut().zip(args.as_chunks::<3>().0) {
                        *id = self.surface.vertex(xyz, 0., 0.)?;
                    }
                } else {
                    return Err(Error::Invalid);
                }
                self.surface.face(ids)
            }
            (Command::Sweep | Command::Loft, _) => {
                section_mesh(&mut self.solid, kind == Command::Sweep, args, fuel)
            }
            (Command::Extrude, [axis, from, to, bevel, ..]) => {
                if !matches!(*axis, 0. | 1. | 2.) || from == to || *bevel < 0. {
                    return Err(Error::Extrusion);
                }
                // Bridging holes and clipping caps visit pairs of outline points.
                let n = args.len() / 2;
                charge(fuel, n * n)?;
                extrude::extrude(&mut self.solid, args)
            }
            (Command::Transform, _) => {
                let transform = Transform::read(args)?;
                for mesh in self.meshes() {
                    transform.apply(&mut mesh.positions, fuel)?;
                }
                Ok(())
            }
            (Command::Instance, _) => {
                if !instanced {
                    return Err(Error::Instanced);
                }
                Transform::read(args)?;
                self.transforms.push(args.len() as f64);
                self.transforms.extend_from_slice(args);
                self.instances += 1;
                Ok(())
            }
            _ => Err(Error::Invalid),
        }
    }
}

struct Drawing<'a> {
    flags: &'a [u32],
    banks: Vec<Bank>,
    // The open place blocks, each with the number of coordinates of every mesh at its start.
    places: Vec<(Transform, Vec<[usize; 2]>)>,
    vertices: usize,
    indices: usize,
    instances: usize,
}

impl Drawing<'_> {
    fn emit(
        &mut self,
        kind: Command,
        mesh: f64,
        args: &[f64],
        fuel: &mut u32,
    ) -> Result<(), Error> {
        match kind {
            Command::Place => {
                charge(fuel, self.banks.len())?;
                if self.places.len() == MAX_PLACES {
                    return Err(Error::Invalid);
                }
                let start = self.banks.iter_mut();
                let start = start.map(|bank| bank.meshes().map(|m| m.positions.len()));
                self.places.push((Transform::read(args)?, start.collect()));
                return Ok(());
            }
            Command::End if args.is_empty() => {
                let (transform, start) = self.places.pop().ok_or(Error::Invalid)?;
                for (bank, start) in self.banks.iter_mut().zip(start) {
                    for (mesh, start) in bank.meshes().into_iter().zip(start) {
                        transform.apply(&mut mesh.positions[start..], fuel)?;
                    }
                }
                return Ok(());
            }
            _ => {}
        }
        let id = mesh as usize;
        if id as f64 != mesh || id >= self.banks.len() {
            return Err(Error::Element);
        }
        let bank = &mut self.banks[id];
        let (v, i) = bank.counts();
        let [solid, surface] = bank.meshes().map(|m| m.indices.len());
        bank.emit(kind, self.flags[id] & INSTANCED != 0, args, fuel)?;
        // Some triangles of a solid collapse where a bevel reaches half its size, two bends meet or a section tapers
        // to a point. The corners of a face are the author's own.
        let gone = bank.solid.trim(solid);
        if (gone > 0 && bank.solid.indices.len() == solid) || bank.surface.trim(surface) > 0 {
            return Err(Error::Area);
        }
        let (vertices, indices) = bank.counts();
        if vertices > MAX_VERTICES {
            return Err(Error::Vertices(vertices));
        }
        if indices > MAX_INDICES {
            return Err(Error::Indices);
        }
        self.vertices += vertices - v;
        self.indices += indices - i;
        if self.vertices > MAX_TOTAL_VERTICES || self.indices > 6 * MAX_TOTAL_VERTICES {
            return Err(Error::Total);
        }
        self.instances += usize::from(kind == Command::Instance);
        if self.instances > MAX_INSTANCES {
            return Err(Error::Instances);
        }
        Ok(())
    }
}

/// One word of flags declares each mesh.
fn assemble<'a>(
    place: &mut usize,
    state: &mut [f64],
    code: &[u32],
    commands: &[u32],
    grid: &[f64],
    flags: &'a [u32],
) -> Result<Drawing<'a>, Error> {
    if flags.len() > MAX_MESHES {
        return Err(Error::Invalid);
    }
    let mut drawing = Drawing {
        flags,
        banks: flags.iter().map(|_| Bank::default()).collect(),
        places: Vec::new(),
        vertices: 0,
        indices: 0,
        instances: 0,
    };
    let emit = |kind, mesh, args: &[f64], fuel: &mut u32| drawing.emit(kind, mesh, args, fuel);
    run(place, state, code, commands, grid, emit)?;
    if !drawing.places.is_empty() {
        return Err(Error::Invalid);
    }
    for (i, (bank, &flag)) in drawing.banks.iter_mut().zip(flags).enumerate() {
        *place = code.len() / 5 + i;
        if flag & OMIT_EMPTY != 0
            && (bank.counts().0 == 0 || (flag & INSTANCED != 0 && bank.instances == 0))
        {
            *bank = Bank::default();
            continue;
        }
        if bank.solid.count() == 0 {
            bank.solid = std::mem::take(&mut bank.surface);
        } else {
            bank.solid.append(&bank.surface);
            bank.surface = Mesh::default();
        }
        if bank.solid.count() == 0 {
            return Err(Error::Empty);
        }
        bank.solid.validate()?;
    }
    Ok(drawing)
}

/// Collision compilation only needs the local points of each mesh. Skip
/// packing UVs, triangle indices and render transforms for the solver.
pub fn positions(
    state: &mut [f64],
    code: &[u32],
    commands: &[u32],
    flags: &[u32],
) -> Result<Vec<Vec<f64>>, String> {
    let mut place = 0;
    let d = assemble(&mut place, state, code, commands, &[], flags)
        .map_err(|e| format!("Drawing operation {place} failed ({e:?})"))?;
    Ok(d.banks.into_iter().map(|b| b.solid.positions).collect())
}

/// An error ends with its place: the number of an instruction or, after the last
/// instruction, of a mesh.
pub fn build(
    state: &mut [f64],
    code: &[u32],
    commands: &[u32],
    grid: &[f64],
    flags: &[u32],
) -> Vec<f64> {
    let mut place = 0;
    let drawing = match assemble(&mut place, state, code, commands, grid, flags) {
        Ok(drawing) => drawing,
        Err(error) => {
            let mut out = error.report();
            out.push(place as f64);
            return out;
        }
    };
    let transforms: usize = drawing.banks.iter().map(|b| b.transforms.len()).sum();
    let size = 1 + flags.len() * 3 + drawing.vertices * 5 + drawing.indices + transforms;
    let mut out = Vec::with_capacity(size);
    out.push(0.);
    for bank in drawing.banks {
        bank.solid.write(&mut out, bank.instances, &bank.transforms);
    }
    out
}
