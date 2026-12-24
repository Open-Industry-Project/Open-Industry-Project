use super::*;

const EMPTY: (bool, f64) = (false, f64::NAN);

/// The rig keeps this binding for the lifetime of its contact layout.
/// Copies of a magazine share a volume but close and release independently.
#[derive(Clone, Copy, Default)]
pub(crate) struct GripPort {
    binding: Option<usize>,
}

#[derive(Clone, Default)]
pub(super) struct Hands {
    volumes: Vec<Grip>,
    names: HashMap<String, HashMap<String, usize>>,
    bindings: Vec<Binding>,
    owners: Vec<usize>,
    work: Work,
}

#[derive(Clone)]
struct Binding {
    volume: usize,
    slot: usize,
}

#[derive(Clone, Default)]
struct Work {
    data: Vec<f64>,
    candidates: Vec<usize>,
    anchors: Vec<usize>,
}

impl Hands {
    pub(super) fn new(volumes: Vec<Grip>) -> Self {
        let mut hands = Self {
            volumes,
            ..Self::default()
        };
        for (index, grip) in hands.volumes.iter().enumerate() {
            hands
                .names
                .entry(grip.id.clone())
                .or_default()
                .entry(grip.name.clone())
                .or_insert(index);
        }
        hands
    }

    fn bind(&mut self, part: &str, name: &str, port: &mut GripPort) -> Result<usize, String> {
        if let Some(row) = port.binding {
            return Ok(row);
        }
        let link = name.split_once('#').map_or(name, |(link, _)| link);
        let volume = *self
            .names
            .get(part)
            .and_then(|links| links.get(link))
            .ok_or_else(|| format!("Missing grip volume for {part}/{name}"))?;
        let row = self.bindings.len();
        self.bindings.push(Binding { volume, slot: 0 });
        port.binding = Some(row);
        Ok(row)
    }

    fn claim(&mut self, binding: usize, slot: usize) {
        if self.owners.len() <= slot {
            self.owners.resize(slot + 1, usize::MAX);
        }
        self.owners[slot] = binding;
        self.bindings[binding].slot = slot;
    }

    fn forget(&mut self, slot: usize) {
        let binding = std::mem::replace(&mut self.owners[slot], usize::MAX);
        self.bindings[binding].slot = 0;
    }

    pub(super) fn has_part(&self, id: &str) -> bool {
        self.names.contains_key(id)
    }

    pub(super) fn part(&self, slot: usize) -> Option<&str> {
        let hand = self.bindings.get(*self.owners.get(slot)?)?;
        Some(&self.volumes[hand.volume].id)
    }
}

struct Capture<'a> {
    world: usize,
    boxes: &'a mut [Product],
    geometry: &'a mut Session,
    parcels: &'a mut Parcels,
    restitution: f32,
}

#[derive(Clone, Deserialize)]
pub(super) struct Grip {
    id: String,
    name: String,
    scale: f64,
    zone: bool,
    half: [f64; 3],
    offset: [f64; 3],
    reach: f64,
    seat: Option<Seat>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Seat {
    part: String,
    at: [f64; 3],
    quat: [f64; 4],
    snap: bool,
    reach: Option<f64>,
    max_turn: Option<Limit>,
}

#[derive(Clone, Deserialize)]
#[serde(untagged)]
enum Limit {
    Angle(f64),
    Axes([f64; 3]),
}

fn body_pose(world: usize, body: u32, data: &mut Vec<f64>) -> Result<(), String> {
    let state = physics::with_buffers(world, |b| b.factory.state(body))
        .flatten()
        .ok_or_else(|| format!("Missing gripped body {body}"))?;
    data.extend(state.position.map(f64::from));
    data.extend(state.rotation.map(f64::from));
    Ok(())
}

pub(super) fn change(world: usize, body: u32, op: u32, value: f32) -> Result<(), String> {
    physics::change(world, body, op, value)
        .then_some(())
        .ok_or_else(|| format!("Invalid cargo command {op} for body {body}"))
}

// Every member changes holder, but motion is set only once per body.
pub(super) fn hold(
    world: usize,
    boxes: &mut [Product],
    id: u32,
    kind: Holder,
    release: bool,
) -> Result<(), String> {
    let holder = if release { Holder::Loose } else { kind };
    let n = physics::cargo_hold(world, id, holder as u8);
    if n == 0 {
        return Err(format!("Unknown cargo id {id}"));
    }
    let row = physics::cargo_row(world, id) as usize;
    for i in 0..n {
        let member = if n == 1 {
            row
        } else {
            let id = physics::with_buffers(world, |b| b.scratch[i].to_bits())
                .ok_or("Missing cargo members")?;
            physics::cargo_row(world, id) as usize
        };
        boxes[member].holder = holder;
        if release {
            boxes[member].grip_slot = 0;
        }
    }
    let body = boxes[row].body;
    let flags = geo::hold_transition(kind as u32, release);
    if flags & 4 != 0 {
        change(world, body, 2, 0.)?;
    }
    if flags & 8 != 0 {
        change(world, body, 2, 1.)?;
    }
    if flags & 16 != 0 {
        change(world, body, 3, 1.)?;
    }
    if flags & 1 != 0 {
        scratch(world, &[0.; 6]);
        change(world, body, 7, 0.)?;
    }
    if flags & 64 != 0 {
        change(world, body, 3, 3.)?;
    }
    if flags & 32 != 0 {
        change(world, body, 3, 2.)?;
    }
    if flags & 2 != 0 {
        change(world, body, 0, 0.)?;
    }
    Ok(())
}

impl Grip {
    fn capture(
        &self,
        state: Capture<'_>,
        work: &mut Work,
        pose: [f64; 7],
    ) -> Result<usize, String> {
        let Capture {
            world,
            boxes,
            geometry,
            parcels,
            restitution,
        } = state;
        let Work {
            data: d,
            candidates,
            anchors,
        } = work;
        d.clear();
        d.extend(pose);
        d.extend(self.half);
        d.extend(self.offset);
        let reach = geometry.command(Group::Geometry, d, || {
            geo::grip_volume(
                self.zone,
                self.scale,
                self.reach,
                physics::cargo_radius(world),
            )
        });
        let radius = d[7];
        for (i, item) in boxes.iter().enumerate() {
            if item.holder == Holder::Loose
                && (item.pose[0] as f64 - pose[0]).abs() <= reach
                && (item.pose[2] as f64 - pose[2]).abs() <= reach
            {
                item.row(i, d);
            }
        }
        let n = geometry.command(Group::Geometry, d, || geo::pickup(self.zone, radius));
        if n == 0 {
            return Ok(0);
        }
        candidates.clear();
        candidates.extend(d[..n].iter().map(|&row| row as usize));
        d.clear();
        d.extend(pose);
        let mut picked = candidates.as_slice();
        if let Some(seat) = &self.seat {
            d.extend(seat.at);
            d.extend(seat.quat);
            let turns = match seat.max_turn {
                Some(Limit::Angle(angle)) => {
                    d.extend([angle, 0., 0.]);
                    1
                }
                Some(Limit::Axes(axes)) => {
                    d.extend(axes);
                    3
                }
                None => {
                    d.extend([0.; 3]);
                    0
                }
            };
            for &row in picked {
                let b = &boxes[row];
                body_pose(world, b.body, d)?;
                d.extend([
                    b.id as f64,
                    (b.spec.product == seat.part) as u8 as f64,
                    (b.anchor != 0) as u8 as f64,
                ]);
            }
            let best = geometry.command(Group::Geometry, d, || {
                geo::grip_select(self.scale, seat.reach.unwrap_or(f64::INFINITY), turns)
            });
            if best < 0 {
                return Ok(0);
            }
            picked = &picked[best as usize..=best as usize];
        }
        // Multiple pieces of one pallet can occupy the pickup volume.
        // The first claim marks the entire compound held.
        anchors.clear();
        for &row in picked {
            let b = &boxes[row];
            if b.holder != Holder::Loose {
                continue;
            }
            let id = if b.anchor == 0 { b.id } else { b.anchor };
            // A seat sets the exact place of the whole product.
            let tool = [self.half, self.offset].map(|v| v.map(|n| n * self.scale));
            if self.seat.is_some() || !parcels.hang(world, &boxes[row], pose, tool) {
                parcels.take(world, &mut boxes[row], restitution)?;
            }
            hold(world, boxes, id, Holder::Grip, false)?;
            anchors.push(physics::cargo_row(world, id) as usize);
        }
        d.clear();
        d.extend(pose);
        if let Some(seat) = &self.seat {
            d.extend(seat.at);
            d.extend(seat.quat);
        } else {
            d.extend([0.; 7]);
        }
        for &row in anchors.iter() {
            let b = &boxes[row];
            body_pose(world, b.body, d)?;
            d.extend([b.id as f64, (b.anchor != 0) as u8 as f64]);
            if b.anchor != 0 {
                if !physics::bounds(world, b.body) {
                    return Err("Invalid load bounds".into());
                }
                physics::with_buffers(world, |b| {
                    d.extend(b.scratch[..6].iter().copied().map(f64::from))
                });
            } else {
                d.extend(b.half);
                d.extend([0.; 3]);
            }
        }
        let slot = geometry.command(Group::Grips, d, || {
            geo::grip_capture(self.scale, self.seat.as_ref().is_some_and(|s| s.snap))
        });
        for &row in anchors.iter() {
            boxes[row].grip_slot = slot;
        }
        Ok(slot)
    }
}

impl Cargo {
    pub(super) fn release_grip(&mut self, slot: usize, taken: bool) -> Result<(), String> {
        let n = self
            .geometry
            .command(Group::Grips, &mut [], || geo::grip_release(slot, taken));
        for &id in &self.geometry.result()[..n] {
            hold(self.world, &mut self.boxes, id as u32, Holder::Grip, true)?;
        }
        self.grip_revision += 1;
        Ok(())
    }

    pub(super) fn forget_grip(&mut self, row: usize) {
        let product = &self.boxes[row];
        let slot = product.grip_slot;
        if slot == 0 {
            return;
        }
        self.grip_revision += 1;
        if !self
            .geometry
            .scalar(Group::Grips, || geo::grip_forget(slot, product.id))
        {
            self.hands.forget(slot);
        }
    }

    fn plan(&mut self, slot: usize, close: bool) -> (u32, f64) {
        let mut d = [slot as f64, close as u8 as f64];
        self.geometry.command(Group::Grips, &mut d, || {
            geo::grip_plan(!self.boxes.is_empty())
        });
        (d[0] as u32, d[1])
    }

    pub fn grip(
        &mut self,
        part: &str,
        name: &str,
        port: &mut GripPort,
        close: bool,
        mut pose: [f64; 7],
    ) -> Result<(bool, f64), String> {
        let slot = port.binding.map_or(0, |i| self.hands.bindings[i].slot);
        let (action, width) = self.plan(slot, close);
        let world = self.world;
        match action {
            1 => {
                let binding = self.hands.bind(part, name, port)?;
                let grip = &self.hands.volumes[self.hands.bindings[binding].volume];
                let loose = self.parcels.ids().len();
                let slot = grip.capture(
                    Capture {
                        world,
                        boxes: &mut self.boxes,
                        geometry: &mut self.geometry,
                        parcels: &mut self.parcels,
                        restitution: self.restitution,
                    },
                    &mut self.hands.work,
                    pose,
                )?;
                if loose != self.parcels.ids().len() {
                    self.layout_changed = true;
                    self.sample()?;
                }
                if slot == 0 {
                    return Ok(EMPTY);
                }
                self.grip_revision += 1;
                self.hands.claim(binding, slot);
                Ok((true, self.plan(slot, true).1))
            }
            2 => {
                let n = self
                    .geometry
                    .command(Group::Grips, &mut pose, || geo::grip_follow(slot));
                for target in self.geometry.result()[..n * 8].as_chunks::<8>().0 {
                    let row = physics::cargo_row(world, target[7] as u32);
                    if row < 0 || self.boxes[row as usize].holder != Holder::Grip {
                        continue;
                    }
                    let body = self.boxes[row as usize].body;
                    let placement: [f32; 7] = std::array::from_fn(|i| target[i] as f32);
                    scratch(world, &placement);
                    change(world, body, 6, 0.)?;
                }
                Ok((true, width))
            }
            3 => {
                self.release_grip(slot, false)?;
                self.hands.forget(slot);
                Ok(EMPTY)
            }
            _ => Ok(EMPTY),
        }
    }
}
