//! Feed the same deck and cargo rows as the part host into the shared scale.
use super::{Cargo, Group, Holder, geo, physics};
use oip_contact::{Aabb, Vector};

struct Contacts(usize);

impl geo::ContactQuery for Contacts {
    fn touching(&self, a: u32, b: u32) -> bool {
        physics::touching(self.0, a, b)
    }

    fn bounds(&self, id: u32) -> geo::Bounds {
        let b = physics::with_buffers(self.0, |b| b.factory.bounds(id))
            .flatten()
            .expect("body from the current overlap query");
        geo::Bounds {
            lo: b.mins.to_array().map(f64::from),
            hi: b.maxs.to_array().map(f64::from),
        }
    }

    fn visit(&self, area: geo::Bounds, mut accept: impl FnMut(u32)) {
        let vector = |p: [f64; 3]| Vector::from_array(p.map(|x| x as f32));
        let bounds = Aabb::new(vector(area.lo), vector(area.hi));
        // Release the factory borrow before the visitor checks each contact.
        let mut hits = Vec::new();
        physics::with_buffers(self.0, |b| b.factory.overlaps(bounds, &mut hits));
        for id in hits {
            accept(id);
        }
    }
}

impl Cargo {
    pub(crate) fn weigh(
        &mut self,
        deck: u32,
        half: [f64; 3],
        radius: f64,
        dt: f64,
    ) -> Result<(f64, bool), String> {
        let world = self.world;
        let platform = physics::with_buffers(world, |b| b.factory.state(deck))
            .flatten()
            .ok_or("Missing load cell body")?;
        let [x, _, z] = platform.position.map(f64::from);
        let reach = libm::hypot(half[0], half[2]) + radius + 1e-6;
        let near = physics::rows(world, x - reach, z - reach, x + reach, z + reach);
        let n = usize::try_from(near).unwrap_or(self.boxes.len());
        let mut data = Vec::with_capacity(10 + 16 * n);
        let mut touching = false;
        data.extend(platform.position.map(f64::from));
        data.extend(platform.rotation.map(f64::from));
        data.extend(half);
        physics::with_buffers(world, |b| {
            for i in 0..n {
                let row = if near < 0 { i } else { b.rows[i] as usize };
                let item = &self.boxes[row];
                if item.holder != Holder::Loose {
                    continue;
                }
                let id = item.body;
                touching = touching || b.factory.touching(id, deck);
                let state = b.factory.state(id).expect("live cargo body");
                data.extend([
                    f64::from(id),
                    f64::from(b.factory.active(id)),
                    f64::from(state.mass),
                    f64::from(state.linear[1]),
                    f64::from(state.center[0]),
                    f64::from(state.center[2]),
                ]);
                data.extend(item.pose.map(f64::from));
                data.extend(item.half);
            }
        });
        let kg = self.geometry.command(Group::Scales, &mut data, || {
            geo::weigh_in(&Contacts(world), deck, dt)
        });
        Ok((kg, touching))
    }
}
