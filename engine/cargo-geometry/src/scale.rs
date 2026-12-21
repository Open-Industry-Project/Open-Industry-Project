//! A scale weighs each stack through its base. Query the live contact world
//! only for bodies near the deck, including platforms outside the cargo index.
use super::geometry::*;
use super::run;
use std::cell::RefCell;
use std::collections::BTreeMap;

const STACK_TOL: f64 = 0.03;
const BASE_LAYER: f64 = 0.02;
const SAMPLES: [f64; 4] = [-0.75, -0.25, 0.25, 0.75];
const G: f64 = 9.81;

#[derive(Clone, Copy)]
pub(super) struct Reading {
    base: u32,
    vy: f64,
    share: f64,
}
pub(super) type History = BTreeMap<u32, Reading>;
thread_local! {
    pub(super) static SCALES: RefCell<BTreeMap<u32,History>> = const {RefCell::new(BTreeMap::new())};
}

struct Body {
    id: u32,
    asleep: bool,
    mass: f64,
    vy: f64,
    center: [f64; 2],
    pieces: Vec<(Pose, V)>,
    bottom: f64,
    top: f64,
    base: Option<u32>,
}

impl Body {
    fn underside(&self) -> impl Iterator<Item = V> + '_ {
        self.pieces
            .iter()
            .filter(|(p, h)| p.p[1] - h[1] <= self.bottom + BASE_LAYER)
            .flat_map(|(p, h)| {
                SAMPLES.into_iter().flat_map(move |x| {
                    SAMPLES
                        .into_iter()
                        .map(move |z| add(p.p, apply(p.q, [h[0] * x, -h[1], h[2] * z])))
                })
            })
    }
}

trait Contacts {
    fn touching(&self, a: u32, b: u32) -> bool;
    fn supports(&self, deck: u32, base: &Body, area: Bounds) -> Vec<Bounds>;
}

pub trait ContactQuery {
    fn touching(&self, a: u32, b: u32) -> bool;
    fn bounds(&self, id: u32) -> Bounds;
    fn visit(&self, area: Bounds, accept: impl FnMut(u32));
}

impl<T: ContactQuery> Contacts for T {
    fn touching(&self, a: u32, b: u32) -> bool {
        ContactQuery::touching(self, a, b)
    }

    fn supports(&self, deck: u32, base: &Body, area: Bounds) -> Vec<Bounds> {
        let mut out = Vec::new();
        self.visit(area, |id| {
            if id == base.id || id == deck || !ContactQuery::touching(self, base.id, id) {
                return;
            }
            let bounds = self.bounds(id);
            if (bounds.hi[1] - base.bottom).abs() <= STACK_TOL {
                out.push(bounds);
            }
        });
        out
    }
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
struct World;

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
impl ContactQuery for World {
    fn touching(&self, a: u32, b: u32) -> bool {
        #[link(wasm_import_module = "contact")]
        unsafe extern "C" {
            fn touching(a: u32, b: u32) -> bool;
        }
        unsafe { touching(a, b) }
    }
    fn visit(&self, area: Bounds, mut accept: impl FnMut(u32)) {
        #[link(wasm_import_module = "contact")]
        unsafe extern "C" {
            fn overlaps(x: f64, y: f64, z: f64, x1: f64, y1: f64, z1: f64) -> u32;
            fn hit(i: u32) -> u32;
        }
        let [x, y, z] = area.lo;
        let [x1, y1, z1] = area.hi;
        let n = unsafe { overlaps(x, y, z, x1, y1, z1) };
        for i in 0..n {
            accept(unsafe { hit(i) });
        }
    }
    fn bounds(&self, id: u32) -> Bounds {
        #[link(wasm_import_module = "contact")]
        unsafe extern "C" {
            fn read_bounds(id: u32, out: *mut f64);
        }
        let mut data = [0.; 6];
        // The contact host copies six world coordinates into this stack allocation.
        unsafe {
            read_bounds(id, data.as_mut_ptr());
        }
        Bounds::read(&data)
    }
}

#[derive(Default)]
struct Centroid {
    x: f64,
    z: f64,
    m: f64,
}
impl Centroid {
    fn add(&mut self, x: f64, z: f64, m: f64) {
        self.x += x * m;
        self.z += z * m;
        self.m += m;
    }
    fn point(self) -> [f64; 2] {
        [self.x / self.m, self.z / self.m]
    }
}

// Split a bridging load in proportion to its centre of mass between bearing points.
fn portion(mine: Centroid, other: Centroid, center: Centroid) -> f64 {
    if mine.m == 0. {
        return 0.;
    }
    if other.m == 0. {
        return 1.;
    }
    let [ax, az] = mine.point();
    let [bx, bz] = other.point();
    let [cx, cz] = center.point();
    let (x, z) = (bx - ax, bz - az);
    let den = x * x + z * z;
    if den <= 1e-12 {
        1.
    } else {
        (1. - ((cx - ax) * x + (cz - az) * z) / den).clamp(0., 1.)
    }
}

fn measure(world: &impl Contacts, deck: u32, dt: f64, d: &[f64], prev: &mut History) -> f64 {
    let platform = Pose::read(d);
    let h = vec(&d[7..]);
    let local = |p| apply(conj(platform.q), sub(p, platform.p));
    let on_deck = |p| {
        let [x, _, z] = local(p);
        x.abs() <= h[0] && z.abs() <= h[2]
    };
    let mut index = BTreeMap::new();
    let mut bodies = Vec::new();
    for row in d[10..].as_chunks::<16>().0 {
        let id = row[0] as u32;
        let i = *index.entry(id).or_insert_with(|| {
            let i = bodies.len();
            bodies.push(Body {
                id,
                asleep: row[1] == 0.,
                mass: row[2],
                vy: row[3],
                center: [row[4], row[5]],
                pieces: Vec::new(),
                bottom: f64::INFINITY,
                top: f64::NEG_INFINITY,
                base: None,
            });
            i
        });
        let b = &mut bodies[i];
        let p = Pose::read(&row[6..]);
        let half = vec(&row[13..]);
        b.bottom = b.bottom.min(p.p[1] - half[1]);
        b.top = b.top.max(p.p[1] + half[1]);
        b.pieces.push((p, half));
    }

    let mut order = Vec::new();
    for (i, b) in bodies.iter_mut().enumerate() {
        let stands = match prev.get(&b.id) {
            Some(was) if b.asleep => was.base == b.id,
            _ => b.pieces.iter().any(|(p, _)| local(p.p)[1] > h[1]) && world.touching(deck, b.id),
        };
        if stands && b.underside().any(on_deck) {
            b.base = Some(b.id);
            order.push(i);
        }
    }
    let bases = order.len();
    // Resolve stacks in discovery order. Side contacts cannot transmit weight.
    while !order.is_empty() {
        let before = order.len();
        for i in 0..bodies.len() {
            let b = &bodies[i];
            if b.base.is_some() {
                continue;
            }
            let base = match prev.get(&b.id) {
                Some(was) if b.asleep => index
                    .get(&was.base)
                    .and_then(|&j| bodies[j].base.filter(|&id| id == was.base)),
                _ => order.iter().find_map(|&j| {
                    let s = &bodies[j];
                    if b.bottom >= s.top - STACK_TOL && world.touching(s.id, b.id) {
                        s.base
                    } else {
                        None
                    }
                }),
            };
            if base.is_some() {
                bodies[i].base = base;
                order.push(i);
            }
        }
        if before == order.len() {
            break;
        }
    }

    let mut shares = BTreeMap::new();
    for &i in &order[..bases] {
        let base = &bodies[i];
        let mut center = Centroid::default();
        let mut sleeping = true;
        for &j in &order {
            let b = &bodies[j];
            let inv = 1. / b.mass;
            if b.base == Some(base.id) && inv > 0. {
                center.add(b.center[0], b.center[1], 1. / inv);
                sleeping &= b.asleep;
            }
        }
        if let Some(was) = prev.get(&base.id).filter(|r| sleeping && r.base == base.id) {
            shares.insert(base.id, was.share);
            continue;
        }
        let mut area = Bounds {
            lo: [f64::INFINITY, base.bottom - STACK_TOL, f64::INFINITY],
            hi: [
                f64::NEG_INFINITY,
                base.bottom + STACK_TOL,
                f64::NEG_INFINITY,
            ],
        };
        for p in base.underside() {
            for j in [0, 2] {
                area.lo[j] = area.lo[j].min(p[j] - 0.05);
                area.hi[j] = area.hi[j].max(p[j] + 0.05);
            }
        }
        let supports = world.supports(deck, base, area);
        let mut mine = Centroid::default();
        let mut other = Centroid::default();
        for p in base.underside() {
            if on_deck(p) {
                mine.add(p[0], p[2], 1.);
            } else if supports
                .iter()
                .any(|s| [0, 2].iter().all(|&j| p[j] >= s.lo[j] && p[j] <= s.hi[j]))
            {
                other.add(p[0], p[2], 1.);
            }
        }
        shares.insert(base.id, portion(mine, other, center));
    }

    let mut next = History::new();
    let mut force = 0.;
    for i in order {
        let b = &bodies[i];
        let inv = 1. / b.mass;
        if inv > 0. {
            let a = prev.get(&b.id).map_or(0., |was| (b.vy - was.vy) / dt);
            let base = b.base.unwrap();
            let share = shares[&base];
            force += share * ((G + a) / inv);
            next.insert(
                b.id,
                Reading {
                    base,
                    vy: b.vy,
                    share,
                },
            );
        }
    }
    *prev = next;
    force / G
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
#[unsafe(no_mangle)]
pub extern "C" fn weigh(deck: u32, dt: f64) -> f64 {
    weigh_in(&World, deck, dt)
}
pub fn weigh_in(world: &impl ContactQuery, deck: u32, dt: f64) -> f64 {
    SCALES.with_borrow_mut(|scales| {
        run(|d| measure(world, deck, dt, d, scales.entry(deck).or_default()))
    })
}
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn forget_scale(deck: u32) {
    SCALES.with_borrow_mut(|scales| {
        scales.remove(&deck);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Stack;
    impl Contacts for Stack {
        fn touching(&self, a: u32, b: u32) -> bool {
            a + 1 == b
        }
        fn supports(&self, _: u32, _: &Body, _: Bounds) -> Vec<Bounds> {
            vec![]
        }
    }
    #[test]
    fn stack_acceleration_and_departure() {
        let mut data = vec![0., 0., 0., 0., 0., 0., 1., 1., 0.5, 1.];
        data.extend([
            2., 1., 4., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0.5, 0.5, 0.5,
        ]);
        data.extend([
            3., 1., 6., 0., 0., 0., 0., 2., 0., 0., 0., 0., 1., 0.5, 0.5, 0.5,
        ]);
        let mut prev = History::new();
        assert_eq!(measure(&Stack, 1, 1., &data, &mut prev), 10.);
        data[13] = G;
        assert_eq!(measure(&Stack, 1, 1., &data, &mut prev), 14.);
        assert_eq!(measure(&Stack, 1, 1., &data[..10], &mut prev), 0.);
        assert!(prev.is_empty());
    }
}
