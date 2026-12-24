use super::{bridge, scratch};
use serde::Deserialize;

#[derive(Deserialize)]
pub(super) struct Body {
    pieces: usize,
    parcel: Option<[usize; 2]>,
    #[serde(default)]
    bag: bool,
    words: Vec<u32>,
}

impl Body {
    pub(super) fn validate(&self) -> Result<(), String> {
        if self.pieces > self.words.len() / 13 {
            return Err("invalid collision geometry".into());
        }
        if let Some([points, faces]) = self.parcel
            && (points > self.words.len() / 3
                || faces > self.words.len() / 3
                || self.words.len() != 17 + 3 * (points + faces))
        {
            return Err("Invalid parcel mesh length".into());
        }
        if self.bag && self.words.len() != 21 {
            return Err("Invalid bag length".into());
        }
        Ok(())
    }

    pub(super) fn create(&self, world: usize) -> u32 {
        scratch(world, bytemuck::cast_slice(&self.words));
        if let Some([points, faces]) = self.parcel {
            bridge::add_parcel(world, points, faces)
        } else if self.bag {
            bridge::add_bag(world)
        } else {
            bridge::add_body(world, self.pieces)
        }
    }
}

#[derive(Deserialize)]
pub struct Layout {
    bodies: Vec<Body>,
    floors: Vec<u32>,
    decks: Vec<(u32, u32, u32)>,
    seams: Vec<(u32, u32)>,
    stock: Vec<[f64; 3]>,
    pub facets: Vec<[f64; 16]>,
}

pub struct Contact(pub usize);
impl Clone for Contact {
    fn clone(&self) -> Self {
        Self(bridge::fork_world(self.0))
    }
}
impl Drop for Contact {
    fn drop(&mut self) {
        bridge::free_world(self.0);
    }
}

impl Layout {
    pub(super) fn bind_surfaces(&self, parts: &mut [super::Part]) {
        for drive in parts.iter_mut().filter_map(|p| p.drive.as_mut()) {
            drive.bind_surface(self);
        }
    }

    // A single level belt is a fixed box offset along local X. Its collider
    // extends half the belt thickness past the conveying surface at each end.
    pub(super) fn belt_span(&self, id: u32) -> Option<[f64; 2]> {
        let body = self.bodies.get(id.checked_sub(1)? as usize)?;
        if body.pieces != 1 || body.words.len() != 25 {
            return None;
        }
        let words: &[f32] = bytemuck::cast_slice(&body.words);
        let face = &words[12..];
        if words[7] != 0. || face[8] != 0. || face[2..7] != [0., 0., 0., 0., 1.] {
            return None;
        }
        let [hx, hy, hz] = [face[9], face[10], face[11]];
        let half = hx - hy;
        (half > 0. && (face[0] - half).abs() < 1e-5 && (face[1] + hy).abs() < 1e-5)
            .then_some([2. * f64::from(half), f64::from(hz)])
    }

    pub fn load(&self) -> Result<Contact, String> {
        let n = self.bodies.len();
        if n == 0 || n > bridge::body_limit() || self.stock.len() > n {
            return Err("invalid world size".into());
        }
        let contact = Contact(bridge::create_world(false, self.stock.len()));
        let world = contact.0;
        let valid = |id: u32| id > 0 && id as usize <= n;
        for (i, body) in self.bodies.iter().enumerate() {
            body.validate()?;
            let id = body.create(world);
            if id as usize != i + 1 {
                return Err(format!("invalid body {}", i + 1));
            }
        }
        for &id in &self.floors {
            if !valid(id) {
                return Err("invalid floor".into());
            }
            bridge::floor_body(world, id);
        }
        bridge::with_buffers(world, |b| {
            b.factory
                .reserve_drives(self.facets.len())
                .copy_from_slice(&self.facets)
        });
        for &(id, base, count) in &self.decks {
            if !valid(id) || base as usize + count as usize > self.facets.len() {
                return Err("invalid deck".into());
            }
            bridge::deck(world, id, base, count);
        }
        for &(a, b) in &self.seams {
            if !valid(a) || !valid(b) {
                return Err("invalid seam".into());
            }
            bridge::seam(world, a, b);
        }
        for (i, &[x, y, z]) in self.stock.iter().enumerate() {
            if bridge::cargo_add(world, x, y, z) as usize != i + 1 {
                return Err("invalid initial product".into());
            }
        }
        Ok(contact)
    }
}
