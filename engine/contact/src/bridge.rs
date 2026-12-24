//! The host borrows one scratch span between commands. No host pointer or
//! slice lives across a call that can grow WebAssembly memory.
use super::*;
use std::cell::RefCell;

struct Slot {
    factory: Factory,
    cargo: crate::cargo::Cargo,
    sensors: crate::sensing::Sensors,
    driven: DrivenContacts,
    supplied: Vec<oip_motion::Supplied>,
    scratch: Vec<f32>,
    ids: Vec<u32>,
    hits: Vec<Hit>,
}

impl Slot {
    fn new(factory: Factory) -> Self {
        Self {
            factory,
            cargo: Default::default(),
            sensors: Default::default(),
            driven: Default::default(),
            supplied: Vec::new(),
            scratch: vec![0.; 64],
            ids: Vec::new(),
            hits: Vec::new(),
        }
    }
    fn fork(&self) -> Self {
        let mut copy = Self::new(self.factory.fork());
        copy.cargo = self.cargo.clone();
        copy.sensors = self.sensors.clone();
        copy.driven = self.driven.clone();
        copy
    }

    fn write_hits(&mut self) -> usize {
        self.scratch.clear();
        for h in &self.hits {
            self.scratch.extend([f32::from_bits(h.id), h.distance]);
            self.scratch.extend(h.normal.to_array());
            self.scratch.extend(h.point.to_array());
        }
        self.hits.len()
    }
}

thread_local! { static WORLDS: RefCell<Vec<Option<Slot>>> = const { RefCell::new(Vec::new()) }; }

/// A linked consumer borrows the last sample without advancing the world.
pub fn with_poses<T>(world: usize, read: impl FnOnce(&[oip_motion::Packed]) -> T) -> Option<T> {
    WORLDS.with_borrow(|worlds| Some(read(worlds.get(world)?.as_ref()?.factory.packed())))
}

/// Linked hosts can borrow checked slices instead of retaining heap addresses.
pub struct Buffers<'a> {
    pub factory: &'a mut Factory,
    pub scratch: &'a mut Vec<f32>,
    pub ids: &'a mut Vec<u32>,
    pub hits: &'a [Intrusion],
    pub cargo_slots: &'a [u32],
    pub rows: &'a [u32],
    pub geometry: &'a mut Vec<f64>,
    pub rays: &'a mut Vec<f64>,
    pub zone: &'a mut [f64; 10],
    pub blocked: &'a [u32],
}

pub fn with_buffers<T>(world: usize, borrow: impl FnOnce(Buffers<'_>) -> T) -> Option<T> {
    WORLDS.with_borrow_mut(|worlds| {
        let s = worlds.get_mut(world)?.as_mut()?;
        Some(borrow(Buffers {
            factory: &mut s.factory,
            scratch: &mut s.scratch,
            ids: &mut s.ids,
            hits: s.driven.hits(),
            cargo_slots: s.cargo.slots(),
            rows: &s.sensors.grid.rows,
            geometry: &mut s.sensors.geometry,
            rays: &mut s.sensors.rays,
            zone: &mut s.sensors.zone,
            blocked: &s.sensors.blocked,
        }))
    })
}

fn insert(slot: Slot) -> usize {
    WORLDS.with_borrow_mut(|worlds| {
        if let Some(index) = worlds.iter().position(Option::is_none) {
            worlds[index] = Some(slot);
            index
        } else {
            worlds.push(Some(slot));
            worlds.len() - 1
        }
    })
}

fn with<T>(index: usize, f: impl FnOnce(&mut Slot) -> T) -> T {
    WORLDS.with_borrow_mut(|worlds| f(worlds[index].as_mut().expect("retired world")))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn body_limit() -> usize {
    crate::Bodies::LIMIT
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn create_world(raw: bool, reserve: usize) -> usize {
    insert(Slot::new(Factory::with_capacity(
        raw,
        reserve.min(body_limit()),
    )))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn reference_edges(world: usize, raw: bool) {
    with(world, |s| {
        s.factory.drives.raw_edges = raw;
        s.factory.drives.separate_decks = true;
    })
}

// The test control uses central friction and a separate twist limit.
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn reference_friction(world: usize) {
    with(world, |s| {
        s.factory.drives.simplified = true;
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn free_world(world: usize) {
    WORLDS.with_borrow_mut(|worlds| worlds[world] = None)
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn fork_world(world: usize) -> usize {
    insert(with(world, |s| s.fork()))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn restore_world(world: usize, source: usize) {
    let copy = with(source, |s| s.fork());
    with(world, |s| *s = copy)
}

pub fn approx_bytes(world: usize) -> usize {
    WORLDS.with_borrow(|worlds| {
        worlds
            .get(world)
            .and_then(Option::as_ref)
            .map_or(0, |s| s.factory.approx_bytes())
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn scratch(world: usize, n: usize) -> *mut f32 {
    with(world, |s| {
        if n > s.scratch.len() {
            s.scratch.resize(n, 0.);
        }
        s.scratch.as_mut_ptr()
    })
}

fn pose(row: &[f32]) -> Option<Pose> {
    let rotation = Rotation::from_slice(&row[3..]);
    let pos = Vector::from_slice(row);
    (pos.length_squared().is_finite() && (0.9..1.1).contains(&rotation.length_squared()))
        .then(|| Pose::from_parts(pos, rotation.normalize()))
}

fn shape(kind: u32, half: Vector, vertices: &[f32]) -> Option<Geometry> {
    Some(match kind {
        0 => Geometry::Box(half.to_array()),
        1 => Geometry::Cylinder {
            radius: half.x,
            half_height: half.y,
        },
        2 => Geometry::Capsule {
            radius: half.x,
            half_segment: half.y,
        },
        3 => Geometry::Hull(vertices.as_chunks::<3>().0.to_vec()),
        4 => Geometry::Ball(half.x),
        _ => return None,
    })
}

fn motion(kind: u32) -> Motion {
    match kind {
        1 => Motion::Dynamic,
        2 => Motion::Kinematic,
        3 => Motion::Pinned,
        _ => Motion::Fixed,
    }
}

fn build(data: &[f32], n: usize) -> Option<Body> {
    let mut pieces = Vec::with_capacity(n);
    let mut row = data.get(12..)?;
    for _ in 0..n {
        let fields = row.get(..13)?;
        let len = (fields[12] as usize).checked_mul(3)?.checked_add(13)?;
        pieces.push(Piece {
            local: pose(fields)?,
            facet: fields[7] as u32,
            shape: shape(
                fields[8] as u32,
                Vector::from_slice(&fields[9..]),
                row.get(13..len)?,
            )?,
        });
        row = &row[len..];
    }
    Some(Body {
        pose: pose(data)?,
        kind: motion(data[7] as u32),
        layer: data[8] as u32,
        friction: data[9],
        restitution: data[10],
        mass: data[11],
        pieces,
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn add_body(world: usize, n: usize) -> u32 {
    with(world, |s| {
        build(&s.scratch, n)
            .and_then(|b| s.factory.insert(b))
            .unwrap_or(0)
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn add_parcel(world: usize, points: usize, faces: usize) -> u32 {
    with(world, |s| {
        let row = &s.scratch;
        let Some(vertices) = row.get(17..17 + points * 3) else {
            return 0;
        };
        let Some(indices) = row.get(17 + points * 3..17 + (points + faces) * 3) else {
            return 0;
        };
        let Some(pose) = pose(row) else { return 0 };
        s.factory
            .insert_parcel(Parcel {
                pose,
                velocity: Vector::from_slice(&row[7..]),
                spin: Vector::from_slice(&row[10..]),
                mass: row[13],
                friction: row[14],
                layer: row[15] as u32,
                radius: row[16],
                vertices: vertices
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .copied()
                    .map(Vector::from_array)
                    .collect(),
                triangles: indices
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .map(|f| [f[0] as u32, f[1] as u32, f[2] as u32])
                    .collect(),
            })
            .unwrap_or(0)
    })
}

/// The parcel header, then the half size of the lying bag and its fill.
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn add_bag(world: usize) -> u32 {
    with(world, |s| {
        let row = &s.scratch;
        let Some(&[hx, hy, hz, fill]) = row.get(17..21) else {
            return 0;
        };
        let Some(pose) = pose(row) else { return 0 };
        let body = Parcel {
            pose,
            velocity: Vector::from_slice(&row[7..]),
            spin: Vector::from_slice(&row[10..]),
            mass: row[13],
            friction: row[14],
            layer: row[15] as u32,
            radius: row[16],
            vertices: Vec::new(),
            triangles: Vec::new(),
        };
        s.factory
            .insert_bag(Bag::lying(body, [hx, hy, hz], fill))
            .unwrap_or(0)
    })
}

/// Hold a bag by a tool: its pose, then the half size and offset of its box.
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn hold_bag(world: usize, id: u32) -> bool {
    with(world, |s| {
        let d = &s.scratch;
        let (Some(tool), true) = (pose(d), d.len() >= 13) else {
            return false;
        };
        let [half, offset] = [7, 10].map(|i| Vector::from_slice(&d[i..]));
        s.factory.hold_bag(id, tool, half, offset)
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn parcel_mesh(world: usize, id: u32, n: usize, op: u32) -> bool {
    with(world, |s| {
        let Some(data) = s.scratch.get_mut(..n) else {
            return false;
        };
        match op {
            0 | 1 => s.factory.parcel_vertices(id, op == 1, data),
            2 => s.factory.set_parcel_vertices(id, data),
            _ => false,
        }
    })
}

/// The caller supplies the publication order. Borrow until the next edit or step.
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn parcel_positions(world: usize, count: usize, stride: usize) -> *const f32 {
    with(world, |s| {
        let Some(ids) = s.scratch.get(..count) else {
            return std::ptr::null();
        };
        let frame = s.factory.parcel_frame();
        if stride == 0
            || ids.len() != frame.ids().len()
            || !ids
                .iter()
                .zip(frame.rows())
                .all(|(expected, (id, points))| {
                    expected.to_bits() == id && points.len() * 3 == stride
                })
        {
            return std::ptr::null();
        }
        frame.vertices().as_ptr().cast()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn collision_passes(world: usize) -> usize {
    with(world, |s| s.factory.parcels.passes)
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn remove_body(world: usize, id: u32) -> bool {
    with(world, |s| s.factory.remove(id))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn body_state(world: usize, id: u32) -> bool {
    with(world, |s| {
        let Some(b) = s.factory.state(id) else {
            return false;
        };
        let r = &mut s.scratch;
        r.clear();
        r.extend(b.position);
        r.extend(b.rotation);
        r.extend(b.linear);
        r.extend(b.angular);
        r.extend(b.center);
        r.push(b.mass);
        true
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn active(world: usize, id: u32) -> bool {
    with(world, |s| s.factory.active(id))
}

/// Counters from the last contact step. The embedded world borrows no
/// scratch storage when collecting a diagnostic sample.
pub fn work_counts(world: usize) -> [u32; 7] {
    with(world, |s| {
        let w = s.factory.industrial.stats;
        [
            w.groups,
            w.contacts,
            w.passes,
            w.solved,
            w.limited,
            w.improved,
            w.extra,
        ]
        .map(|n| n as u32)
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn solver_work(world: usize) -> *const u32 {
    let counts = work_counts(world);
    with(world, |s| {
        s.scratch.clear();
        s.scratch.extend(counts.map(f32::from_bits));
        s.scratch.as_ptr().cast()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn active_count(world: usize) -> usize {
    with(world, |s| s.factory.active_count())
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn change(world: usize, id: u32, op: u32, value: f32) -> bool {
    with(world, |s| {
        let f = &mut s.factory;
        if !value.is_finite()
            || (matches!(op, 3 | 4) && !matches!(value, 0. | 1. | 2. | 3.))
            || (op == 5 && !(0.0..=1e6).contains(&value))
        {
            return false;
        }
        if op == 0 {
            return f.wake(id);
        }
        if op == 11 {
            return f.set_mass(id, value);
        }
        if op == 12 {
            return f.can_set_mass(id);
        }
        f.transport.disturb();
        if op == 3 {
            return f.set_motion(id, motion(value as u32));
        }
        f.unseat(id);
        let Some(h) = f.handle(id) else { return false };
        if let Some(shell) = f.parcel_mut(h) {
            match op {
                2 => {
                    shell.gravity = value;
                    return true;
                }
                7..=9 => {
                    let v = Vector::from_slice(&s.scratch);
                    if !v.is_finite() {
                        return false;
                    }
                    if op == 7 {
                        let w = Vector::from_slice(&s.scratch[3..]);
                        if !w.is_finite() {
                            return false;
                        }
                        shell.change_velocity(v, w)
                    } else if op == 8 {
                        shell.change_velocity(shell.velocity + v / shell.mass, shell.spin)
                    } else {
                        shell.torque(v)
                    }
                    return true;
                }
                _ => {}
            }
        }
        if matches!(op, 7..=9) {
            f.transport.commanded.push(h);
        }
        let b = &mut f.world.bodies[h];
        match op {
            1 => b.sleep(),
            2 => {
                b.gravity_scale = value;
                b.wake();
            }

            4 => f.set_layer(id, value as u32),
            5 => {
                for &c in b.colliders() {
                    f.world.colliders[c].friction = value;
                }
            }
            6 => {
                let Some(at) = pose(&s.scratch) else {
                    return false;
                };
                f.set_pose(id, at);
            }
            7 => {
                let v = Vector::from_slice(&s.scratch);
                let w = Vector::from_slice(&s.scratch[3..]);
                if !v.is_finite() || !w.is_finite() {
                    return false;
                }
                if b.is_dynamic() {
                    b.linear = v;
                    b.angular = w;
                    b.wake();
                }
            }
            8 | 9 => {
                let v = Vector::from_slice(&s.scratch);
                if !v.is_finite() {
                    return false;
                }
                if op == 8 {
                    b.impulse(v, Vector::ZERO)
                } else {
                    b.impulse(Vector::ZERO, v)
                }
            }
            10 => f.set_enabled(id, value != 0.),
            _ => return false,
        }
        true
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn targets(world: usize, count: usize) -> bool {
    with(world, |s| {
        for row in s.scratch.as_chunks::<8>().0.iter().take(count) {
            let Some(at) = pose(&row[1..]) else {
                return false;
            };
            s.factory.move_link(row[0].to_bits(), at);
        }
        true
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn facets(world: usize, count: usize) -> *mut drive::Facet {
    with(world, |s| s.factory.drive_table(count).as_mut_ptr())
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn drive_writes(world: usize) -> *mut u8 {
    with(world, |s| s.factory.drives.writes.as_mut_ptr())
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn deck(world: usize, id: u32, base: u32, count: u32) {
    with(world, |s| s.factory.register_deck(id, base, count))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn floor_body(world: usize, id: u32) {
    with(world, |s| s.factory.set_floor(id))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn seam(world: usize, first: u32, second: u32) {
    with(world, |s| {
        if first == 0 {
            s.factory.drives.neighbours.clear()
        } else {
            s.factory.link(first, second)
        }
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn step(world: usize, dt: f32) -> usize {
    with(world, |s| {
        s.factory.step(dt);
        s.factory.fault
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn transported(world: usize) -> usize {
    with(world, |s| s.factory.transported())
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn track(world: usize, count: usize, members: usize) -> *mut oip_motion::rig::Pose {
    with(world, |s| {
        let (keys, rows) = s.scratch.split_at(count);
        s.factory.track(keys.iter().map(|v| v.to_bits()));
        if members == 0 {
            return std::ptr::null_mut();
        }
        s.factory
            .attachments(rows[..members].iter().map(|v| v.to_bits() as usize))
            .as_mut_ptr()
    })
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn supplied_poses(world: usize, count: usize) -> *mut oip_motion::Supplied {
    with(world, |s| {
        s.supplied.resize(count, oip_motion::Supplied::default());
        s.supplied.as_mut_ptr()
    })
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn sample(world: usize, supplied: usize) -> usize {
    with(world, |s| {
        s.factory
            .sample_with(&s.supplied[..supplied])
            .unwrap_or(usize::MAX)
    })
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn poses(world: usize) -> *const oip_motion::Packed {
    with(world, |s| s.factory.packed().as_ptr())
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn changed(world: usize) -> *const u32 {
    with(world, |s| s.factory.changes().as_ptr())
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn positions(world: usize) -> *const oip_motion::Position {
    with(world, |s| s.factory.columns().positions.as_ptr())
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn rotations(world: usize) -> *const oip_motion::Rotation {
    with(world, |s| s.factory.columns().rotations.as_ptr())
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn bounds(world: usize, id: u32) -> bool {
    with(world, |s| {
        let Some(b) = s.factory.bounds(id) else {
            return false;
        };
        s.scratch.clear();
        s.scratch.extend(b.mins.to_array());
        s.scratch.extend(b.maxs.to_array());
        true
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn touching(world: usize, a: u32, b: u32) -> bool {
    with(world, |s| s.factory.touching(a, b))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn overlaps(world: usize) -> usize {
    with(world, |s| {
        let lo = Vector::from_slice(&s.scratch);
        let hi = Vector::from_slice(&s.scratch[3..]);
        s.factory.overlaps(Aabb::new(lo, hi), &mut s.ids);
        s.scratch.clear();
        s.scratch.extend(s.ids.iter().map(|id| f32::from_bits(*id)));
        s.ids.len()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn contacts(world: usize, id: u32, gap: f32, authored: bool, support: u32) -> usize {
    with(world, |s| {
        if authored {
            s.factory
                .cargo_contacts(id, gap, (support != 0).then_some(support), &mut s.hits);
        } else {
            s.factory.contacts(id, gap, &mut s.hits);
        }
        s.write_hits()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn ray(world: usize, length: f32, count: usize) -> usize {
    with(world, |s| {
        let r = &s.scratch;
        s.ids.clear();
        s.ids.extend(r[6..6 + count].iter().map(|v| v.to_bits()));
        let hit = s.factory.ray(
            Vector::from_slice(r),
            Vector::from_slice(&r[3..]),
            length,
            &s.ids,
        );
        s.hits.clear();
        s.hits.extend(hit);
        s.write_hits()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn sweep(world: usize, kind: u32, length: f32, exclude: u32) -> usize {
    with(world, |s| {
        let r = &s.scratch;
        let Some(at) = pose(r) else { return 0 };
        let Some(shape) = shape(kind, Vector::from_slice(&r[7..]), &[]) else {
            return 0;
        };
        let hit = s
            .factory
            .cast(at, &shape, Vector::from_slice(&r[10..]), length, exclude);
        s.hits.clear();
        s.hits.extend(hit);
        s.write_hits()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn driven_inputs(world: usize, count: usize) -> *mut u32 {
    with(world, |s| {
        s.ids.resize(count * 2, 0);
        s.ids.as_mut_ptr()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn driven_bind(world: usize) {
    with(world, |s| s.driven.bind(s.ids.as_chunks::<2>().0))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn driven_check(world: usize) -> usize {
    with(world, |s| {
        s.driven
            .check(&mut s.factory, s.ids.as_chunks::<2>().0)
            .len()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn driven_hits(world: usize) -> *const Intrusion {
    with(world, |s| s.driven.hits().as_ptr())
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_spawned(world: usize) -> u32 {
    with(world, |s| s.cargo.spawned())
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_skip(world: usize, spawned: u32) -> bool {
    with(world, |s| s.cargo.skip_to(spawned))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_add(world: usize, hx: f64, hy: f64, hz: f64) -> u32 {
    with(world, |s| s.cargo.add(hx, hy, hz))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_remove(world: usize, row: usize, id: u32) -> u32 {
    with(world, |s| s.cargo.remove(row, id))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_plan(world: usize, count: usize, assembly: bool) -> i32 {
    with(world, |s| {
        let Some(input) = s.scratch.get(..count) else {
            return -1;
        };
        let ids: Vec<_> = input.iter().map(|v| v.to_bits()).collect();
        s.cargo.plan(&ids, assembly, &mut s.scratch)
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_bind(world: usize, count: usize) -> bool {
    with(world, |s| {
        let Some(input) = s.scratch.get(..count) else {
            return false;
        };
        s.cargo.bind(input.iter().map(|v| v.to_bits()).collect())
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_split(world: usize, anchor: u32) -> bool {
    with(world, |s| s.cargo.split(anchor))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_hold(world: usize, id: u32, holder: u8) -> usize {
    with(world, |s| s.cargo.hold(id, holder, &mut s.scratch))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_row(world: usize, id: u32) -> i32 {
    with(world, |s| s.cargo.row(id))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_slots(world: usize, count: usize) -> *const u32 {
    with(world, |s| {
        let slots = s.cargo.slots();
        if slots.len() != count {
            return std::ptr::null();
        }
        slots.as_ptr()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_velocities(world: usize, count: usize, full: bool) -> bool {
    with(world, |s| {
        s.cargo.velocities(&s.factory, count, full, &mut s.scratch)
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_radius(world: usize) -> f64 {
    with(world, |s| s.cargo.radius())
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_fallen(world: usize, limit: f64, changed: i32) -> usize {
    with(world, |s| {
        let delta = (changed >= 0).then(|| &s.factory.changes()[..changed as usize]);
        crate::cargo::fallen(s.factory.packed(), delta, limit, &mut s.scratch);
        s.scratch.len()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn cargo_clear(
    world: usize,
    reach: f64,
    x0: f64,
    y0: f64,
    z0: f64,
    x1: f64,
    y1: f64,
    z1: f64,
) -> bool {
    with(world, |s| {
        let grid = &mut s.sensors.grid;
        let Some(n) = grid.candidates(x0 - reach, z0 - reach, x1 + reach, z1 + reach) else {
            return false;
        };
        s.cargo.clear(
            s.factory.packed(),
            &grid.rows[..n],
            [x0, y0, z0],
            [x1, y1, z1],
        )
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn grid(world: usize, revision: f64, changed: i32) -> bool {
    with(world, |s| {
        // New geometry can add, remove or reorder soft parcels.
        if changed < 0 {
            s.sensors.shells.clear();
        }
        let delta = (changed >= 0).then(|| &s.factory.changes()[..changed as usize]);
        s.sensors.grid.update(s.factory.packed(), revision, delta)
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn region_revision(world: usize, x0: f64, z0: f64, x1: f64, z1: f64) -> f64 {
    with(world, |s| s.sensors.grid.region_revision(x0, z0, x1, z1))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn rows(world: usize, x0: f64, z0: f64, x1: f64, z1: f64) -> i32 {
    with(world, |s| {
        s.sensors
            .grid
            .candidates(x0, z0, x1, z1)
            .map_or(-1, |n| n as i32)
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn sensor_buffer(world: usize, field: u32, count: usize) -> *mut u8 {
    with(world, |s| {
        let data = &mut s.sensors;
        match field {
            1 => data.grid.rows.as_mut_ptr().cast(),
            3 => {
                data.shells.clear();
                data.geometry.resize(count, 0.);
                data.geometry.as_mut_ptr().cast()
            }
            4 => {
                data.rays.resize(count, 0.);
                data.rays.as_mut_ptr().cast()
            }
            5 => data.zone.as_mut_ptr().cast(),
            6 => data.blocked.as_mut_ptr().cast(),
            _ => std::ptr::null_mut(),
        }
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn sense(world: usize, radius: f64) -> usize {
    with(world, |s| {
        s.sensors.cast(s.factory.packed(), radius);
        if s.factory.has_parcels() && !s.sensors.rays.is_empty() {
            s.factory.parcel_frame();
            s.sensors.cast_shells(&s.factory);
        }
        s.sensors.blocked.len()
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn zone(world: usize, refine: bool) -> usize {
    with(world, |s| s.sensors.find_zone(s.factory.packed(), refine))
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn normal_impulses(world: usize, id: u32) -> usize {
    with(world, |s| {
        let f = &s.factory;
        let Some(h) = f.handle(id) else { return 0 };
        let r = &mut s.scratch;
        r.clear();

        f.industrial.impulses(id, r);
        for (other, impulse) in f.parcels.forces(h) {
            let magnitude = impulse.length();
            if f.world.bodies.get(other).is_some() && magnitude > 0. {
                r.extend([f32::from_bits(other.0), magnitude]);
                r.extend((impulse / magnitude).to_array());
            }
        }
        r.len() / 5
    })
}

#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn add_joint(world: usize, a: u32, b: u32, kind: u32, flags: u32) -> u32 {
    with(world, |slot| {
        let kind = match kind {
            0 => JointKind::Fixed,
            1 => JointKind::Hinge,
            2 => JointKind::Slide,
            3 => JointKind::Ball,
            _ => return 0,
        };
        let r = &slot.scratch;
        let (Some(first), Some(second)) = (pose(r), pose(&r[7..])) else {
            return 0;
        };
        slot.factory
            .connect(Joint {
                parent: a,
                child: b,
                kind,
                frames: [first, second],
                limits: (flags & 1 != 0).then_some([r[14], r[15]]),
                collide: flags & 2 != 0,
            })
            .unwrap_or(0)
    })
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn drive_joint(world: usize, id: u32, active: bool) -> bool {
    with(world, |slot| {
        let r = &slot.scratch;
        let motor = active.then(|| Motor {
            target: r[0],
            speed: r[1],
            stiffness: r[2],
            damping: r[3],
            effort: r[4],
        });
        slot.factory.drive_joint(id, motor)
    })
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn remove_joint(world: usize, id: u32) -> bool {
    with(world, |slot| slot.factory.disconnect(id))
}
#[cfg_attr(not(feature = "embedded"), unsafe(no_mangle))]
pub extern "C" fn joint_position(world: usize, id: u32) -> f32 {
    with(world, |slot| {
        slot.factory.joint_position(id).unwrap_or(f32::NAN)
    })
}
