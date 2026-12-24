//! A held or joined parcel needs a rigid transform. Only its solver body
//! changes. The public cargo id, sensor row and authored shape stay fixed.
//! A bag in a gripper is the exception. It stays soft and hangs from the tool.
use super::*;

#[derive(Clone, Default)]
pub(super) struct Parcels {
    ids: HashMap<u32, u32>,
    constrained: Vec<u32>,
}

enum Form {
    Rigid { restitution: f32 },
    Shell,
}

impl Parcels {
    pub(super) fn ids(&self) -> &HashMap<u32, u32> {
        &self.ids
    }

    pub(super) fn add(&mut self, item: &Product) {
        if item.spec.soft {
            if item.anchor == 0 {
                self.ids.insert(item.body, item.id);
            } else {
                self.constrained.push(item.id);
            }
        }
    }

    pub(super) fn remove(&mut self, item: &Product) {
        if item.spec.soft && self.ids.remove(&item.body).is_none() {
            self.constrained.retain(|id| *id != item.id);
        }
    }

    pub(super) fn active(&self, item: &Product) -> bool {
        item.spec.soft && self.ids.contains_key(&item.body)
    }

    fn replace(world: usize, item: &mut Product, form: Form) -> Result<(), String> {
        let spec = &item.spec;
        let shell = spec.shell.as_ref().ok_or("Missing parcel geometry")?;
        let state = physics::with_buffers(world, |b| b.factory.state(item.body))
            .flatten()
            .ok_or("Missing parcel body")?;
        let mut pose = [0.; 7];
        pose[..3].copy_from_slice(&state.position);
        pose[3..].copy_from_slice(&state.rotation);
        let mut velocity = [0.; 6];
        velocity[..3].copy_from_slice(&state.linear);
        velocity[3..].copy_from_slice(&state.angular);
        if !physics::remove_body(world, item.body) {
            return Err("Cannot remove parcel body".into());
        }
        let body = if let Form::Rigid { restitution } = form {
            let body = make_body(
                world,
                pose,
                spec.mass,
                spec.friction,
                restitution,
                [(None, spec.as_ref(), item.half)],
            );
            scratch(world, &velocity);
            grips::change(world, body, 7, 0.)?;
            body
        } else {
            shell.create(world, pose, velocity, spec, item.half)
        };
        if body == 0 {
            return Err(format!("Cannot replace parcel body for {}", item.id));
        }
        item.body = body;
        item.pose = pose;
        Ok(())
    }

    /// Let a tool carry a free bag by the film it touches.
    pub(super) fn hang(
        &self,
        world: usize,
        item: &Product,
        pose: [f64; 7],
        [half, offset]: [[f64; 3]; 2],
    ) -> bool {
        let bag = item.spec.shell.as_ref().is_some_and(|s| s.fill.is_some());
        if !bag || !self.active(item) {
            return false;
        }
        let mut data = [0.; 13];
        let values = pose.into_iter().chain(half).chain(offset);
        for (word, value) in data.iter_mut().zip(values) {
            *word = value as f32;
        }
        scratch(world, &data);
        physics::hold_bag(world, item.body)
    }

    pub(super) fn take(
        &mut self,
        world: usize,
        item: &mut Product,
        restitution: f32,
    ) -> Result<bool, String> {
        if !self.active(item) {
            return Ok(false);
        }
        let body = item.body;
        Self::replace(world, item, Form::Rigid { restitution })?;
        self.ids.remove(&body);
        self.constrained.push(item.id);
        Ok(true)
    }
}

impl Cargo {
    /// Commands at one boundary can hand the same product to a new holder.
    /// Restore shells in capture order only when the next free step begins.
    pub(crate) fn release_parcels(&mut self) -> Result<(), String> {
        let mut keep = 0;
        for i in 0..self.parcels.constrained.len() {
            let id = self.parcels.constrained[i];
            let row = self.by_id(id).ok_or("Missing constrained parcel")?;
            let item = &mut self.boxes[row];
            if item.anchor != 0 || item.holder != Holder::Loose {
                self.parcels.constrained[keep] = id;
                keep += 1;
                continue;
            }
            Parcels::replace(self.world, item, Form::Shell)?;
            self.parcels.ids.insert(item.body, id);
            self.layout_changed = true;
        }
        if keep != self.parcels.constrained.len() {
            self.parcels.constrained.truncate(keep);
            self.sample()?;
        }
        Ok(())
    }
}
