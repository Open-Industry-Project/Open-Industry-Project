//! A manual grip, a pin and pilot carry share the same cargo ownership as rig grips.
use super::*;
use grips::{change, hold};

const HEIGHT: f64 = 1.8;
const RADIUS: f64 = 0.3;
const HALF: f64 = (HEIGHT - 2. * RADIUS) / 2.;

#[derive(Clone)]
struct Carry {
    part: String,
    id: u32,
    target: [f64; 3],
    yaw: f64,
}

#[derive(Clone)]
struct Pilot {
    body: u32,
    target: [f32; 3],
}

#[derive(Clone, Default)]
pub(super) struct Holds {
    carried: Vec<Carry>,
    pilot: Option<Pilot>,
}

impl Holds {
    pub(super) fn forget(&mut self, id: u32) {
        self.carried.retain(|c| c.id != id);
    }
}

fn place(world: usize, body: u32, position: [f32; 3], quat: [f32; 4]) -> Result<(), String> {
    let mut pose = [0.; 7];
    pose[..3].copy_from_slice(&position);
    pose[3..].copy_from_slice(&quat);
    scratch(world, &pose);
    change(world, body, 6, 0.)
}

impl Cargo {
    pub(crate) fn by_id(&self, id: u32) -> Option<usize> {
        usize::try_from(physics::cargo_row(self.world, id)).ok()
    }

    fn part_rows(&self, part: &str) -> Vec<usize> {
        self.boxes
            .iter()
            .enumerate()
            .filter_map(|(i, b)| (b.spec.part_id.as_deref() == Some(part)).then_some(i))
            .collect()
    }

    pub(crate) fn adopt(&mut self, id: u32, part: &str) {
        let Some(row) = self.by_id(id) else {
            return;
        };
        // Feed products share a spec until one is promoted by the editor.
        let spec = Arc::make_mut(&mut self.boxes[row].spec);
        spec.part_id = Some(part.to_owned());
        spec.owned = false;
        self.layout_revision += 1;
    }

    fn release(&mut self, row: usize) -> Result<(), String> {
        let item = &self.boxes[row];
        let id = item.id;
        let kind = item.holder;
        match kind {
            Holder::Loose => return Ok(()),
            Holder::Pilot => {
                let part = item.spec.part_id.clone().ok_or("Missing pilot part")?;
                return self.carry(&part, false);
            }
            Holder::Grip => {
                let root = if item.anchor == 0 {
                    row
                } else {
                    self.by_id(item.anchor).ok_or("Missing grip anchor")?
                };
                let slot = self.boxes[root].grip_slot;
                if slot != 0 {
                    return self.release_grip(slot, true);
                }
            }
            Holder::Pin => {}
        }
        hold(self.world, &mut self.boxes, id, kind, true)
    }

    fn take_out(&mut self, row: usize) -> Result<(), String> {
        let anchor = self.boxes[row].anchor;
        if anchor != 0 {
            // A hand takes one piece out of a wrapped load. A rig grip
            // instead follows its whole compound.
            self.split(anchor)?;
            self.sample()?;
        }
        Ok(())
    }

    fn claim(&mut self, row: usize, kind: Holder) -> Result<(), String> {
        self.take_out(row)?;
        if self.boxes[row].holder == kind {
            return Ok(());
        }
        self.release(row)?;
        if self
            .parcels
            .take(self.world, &mut self.boxes[row], self.restitution)?
        {
            self.layout_changed = true;
            self.sample()?;
        }
        let id = self.boxes[row].id;
        hold(self.world, &mut self.boxes, id, kind, false)
    }

    pub(crate) fn move_part(
        &mut self,
        part: &str,
        position: [f32; 3],
        rotation: Option<[f32; 4]>,
    ) -> Result<(), String> {
        let rows = self.part_rows(part);
        if rows.is_empty() {
            return Ok(());
        }
        for row in rows {
            self.take_out(row)?;
            self.layout_changed |=
                self.parcels
                    .take(self.world, &mut self.boxes[row], self.restitution)?;
            let item = &self.boxes[row];
            let q = rotation.unwrap_or_else(|| std::array::from_fn(|i| item.pose[i + 3]));
            place(self.world, item.body, position, q)?;
            scratch(self.world, &[0.; 6]);
            change(self.world, item.body, 7, 0.)?;
        }
        self.sample()
    }

    pub(crate) fn pin(&mut self, part: &str, frozen: bool) -> Result<(), String> {
        for row in self.part_rows(part) {
            if frozen {
                self.claim(row, Holder::Pin)?;
            } else if self.boxes[row].holder == Holder::Pin {
                self.release(row)?;
            }
        }
        Ok(())
    }

    pub(crate) fn pin_product(&mut self, id: u32, frozen: bool) -> Result<bool, String> {
        let Some(row) = self.by_id(id) else {
            return Ok(false);
        };
        match (frozen, self.boxes[row].holder) {
            (true, Holder::Loose) => self.pin_row(row)?,
            (false, Holder::Pin) => self.release(row)?,
            _ => return Ok(false),
        }
        Ok(true)
    }

    pub(super) fn pin_row(&mut self, row: usize) -> Result<(), String> {
        self.claim(row, Holder::Pin)
    }

    pub(crate) fn grab(&mut self, id: u32) -> Result<(), String> {
        if let Some(row) = self.by_id(id)
            && self.boxes[row].holder == Holder::Loose
        {
            self.claim(row, Holder::Grip)?;
        }
        Ok(())
    }

    pub(crate) fn pose_grip(
        &mut self,
        id: u32,
        position: [f32; 3],
        q: [f32; 4],
    ) -> Result<(), String> {
        if let Some(row) = self.by_id(id)
            && self.boxes[row].holder == Holder::Grip
        {
            place(self.world, self.boxes[row].body, position, q)?;
            self.sample()?;
        }
        Ok(())
    }

    pub(crate) fn drop_grip(&mut self, id: u32) -> Result<(), String> {
        if let Some(row) = self.by_id(id)
            && self.boxes[row].holder == Holder::Grip
        {
            self.release(row)?;
        }
        Ok(())
    }

    pub(crate) fn carry(&mut self, part: &str, held: bool) -> Result<(), String> {
        self.holds.carried.retain(|c| c.part != part);
        let rows = self.part_rows(part);
        if held {
            let mut target = None;
            for row in rows {
                self.claim(row, Holder::Pilot)?;
                let item = &self.boxes[row];
                let position =
                    *target.get_or_insert_with(|| std::array::from_fn(|i| f64::from(item.pose[i])));
                self.holds.carried.push(Carry {
                    part: part.to_owned(),
                    id: item.id,
                    target: position,
                    yaw: 0.,
                });
            }
        } else {
            for row in rows {
                let item = &self.boxes[row];
                if item.holder == Holder::Pilot {
                    let id = item.id;
                    hold(self.world, &mut self.boxes, id, Holder::Pilot, true)?;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn aim(&mut self, part: &str, position: [f64; 3], yaw: f64) {
        for c in self.holds.carried.iter_mut().filter(|c| c.part == part) {
            c.target = position;
            c.yaw = yaw;
        }
    }

    pub(crate) fn set_pilot(&mut self, feet: Option<[f64; 3]>) -> Result<(), String> {
        let Some([x, y, z]) = feet else {
            if let Some(pilot) = self.holds.pilot.take()
                && !physics::remove_body(self.world, pilot.body)
            {
                return Err("Missing pilot capsule".into());
            }
            return Ok(());
        };
        let target = [x, y + HEIGHT / 2., z].map(|v| v as f32);
        if let Some(pilot) = &mut self.holds.pilot {
            pilot.target = target;
        } else {
            // Start at the requested point so creation cannot sweep from the origin.
            let mut d = [0.; 25];
            d[..3].copy_from_slice(&target);
            d[6..10].copy_from_slice(&[1., 2., 1., 0.6]);
            d[18] = 1.;
            d[20..24].copy_from_slice(&[2., RADIUS as f32, HALF as f32, RADIUS as f32]);
            scratch(self.world, &d);
            let body = physics::add_body(self.world, 1);
            if body == 0 {
                return Err("Cannot create pilot capsule".into());
            }
            self.holds.pilot = Some(Pilot { body, target });
        }
        Ok(())
    }

    pub(crate) fn drive_holds(&mut self) -> Result<(), String> {
        let world = self.world;
        for c in &self.holds.carried {
            let row = self.by_id(c.id).ok_or("Missing held cargo")?;
            let item = &self.boxes[row];
            let [x, y, z] = std::array::from_fn(|i| item.pose[i]);
            let mut d = [0.; 7];
            d[..3].copy_from_slice(&[x.into(), y.into(), z.into()]);
            d[3..6].copy_from_slice(&c.target);
            self.geometry
                .command(Group::Geometry, &mut d, || geo::carry(c.yaw));
            scratch(world, &[d[0] as f32, d[1] as f32, d[2] as f32, 0., 0., 0.]);
            change(world, item.body, 7, 0.)?;
            place(
                world,
                item.body,
                [x, y, z],
                std::array::from_fn(|i| d[i + 3] as f32),
            )?;
        }
        if let Some(pilot) = &self.holds.pilot {
            let [x, y, z] = pilot.target;
            scratch(
                world,
                &[f32::from_bits(pilot.body), x, y, z, 0., 0., 0., 1.],
            );
            if !physics::targets(world, 1) {
                return Err("Invalid pilot capsule target".into());
            }
        }
        Ok(())
    }

    pub(crate) fn pilot_position(&self) -> Option<[f64; 3]> {
        let pilot = self.holds.pilot.as_ref()?;
        physics::with_buffers(self.world, |b| b.factory.state(pilot.body))
            .flatten()
            .map(|s| s.position.map(f64::from))
    }

    pub(crate) fn pilot_hit(center: [f64; 3], origin: [f64; 3], dir: [f64; 3]) -> f64 {
        let [x, y, z] = std::array::from_fn(|i| origin[i] - center[i]);
        geo::ray_capsule(x, y, z, dir[0], dir[1], dir[2], HALF, RADIUS)
    }
}
