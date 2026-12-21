use super::*;
use serde::Serialize;

const LOAD_BASE: u32 = 4;

#[derive(Clone, Deserialize)]
pub(super) struct Unit {
    pub(super) id: Option<String>,
    #[serde(default)]
    marks: Tags,
    join: bool,
    filed: Vec<usize>,
    stacked: Vec<usize>,
    product: Option<String>,
    #[serde(default)]
    dress: Vec<Material>,
}

#[derive(Deserialize, Serialize, Clone, PartialEq)]
struct Material {
    id: String,
    color: [f64; 3],
    opacity: f64,
}

#[derive(Clone, Deserialize)]
pub(super) struct Wrapper {
    pub(super) id: String,
    color: [f64; 3],
    height: f64,
    #[serde(skip)]
    previous: Option<[f64; 2]>,
}

#[derive(Serialize, Clone, PartialEq)]
struct Web {
    from: [f64; 2],
    to: [f64; 2],
    y0: f64,
    y1: f64,
}

#[derive(Serialize, Clone, PartialEq)]
pub struct Dressing {
    pub(super) anchor: u32,
    #[serde(flatten)]
    material: Material,
    min: [f64; 3],
    max: [f64; 3],
    #[serde(skip_serializing_if = "Option::is_none")]
    web: Option<Web>,
}

impl Cargo {
    /// Initial unit loads use the same planner as the browser. Determine
    /// membership from the loose products before replacing any bodies.
    pub(super) fn seed(&mut self) -> Result<(), String> {
        let mut data = Vec::new();
        let units = std::mem::take(&mut self.units);
        for unit in &units {
            data.extend([
                unit.join as u8 as f64,
                unit.filed.len() as f64,
                unit.stacked.len() as f64,
            ]);
            for &i in unit.filed.iter().chain(&unit.stacked) {
                let b = self
                    .boxes
                    .get(i)
                    .ok_or_else(|| format!("Missing product row {i}"))?;
                data.extend([
                    i as f64,
                    b.pose[1] as f64,
                    (b.spec.caps & LOAD_BASE) as f64,
                    (b.anchor != 0) as u8 as f64,
                ]);
            }
        }
        let n = self
            .geometry
            .command(Group::Geometry, &mut data, || geo::unit_plan());
        let mut plan = &data[..n];
        while let [action, index, count, rest @ ..] = plan {
            let (rows, tail) = rest.split_at(*count as usize);
            if *action == 2. {
                self.join(&rows.iter().map(|&r| r as usize).collect::<Vec<_>>())?;
            } else {
                let unit = &units[*index as usize];
                if !unit.marks.is_empty() {
                    let shared = Arc::new(unit.marks.clone());
                    for &row in rows {
                        let item = &mut self.boxes[row as usize];
                        if let Some(own) = &mut item.marks {
                            Arc::make_mut(own).extend(unit.marks.clone());
                        } else {
                            item.marks = Some(shared.clone());
                        }
                    }
                }
                let base = &mut self.boxes[rows[0] as usize];
                if unit.join {
                    base.unit_id.clone_from(&unit.id);
                }
                if base.load != unit.product {
                    base.load.clone_from(&unit.product);
                    self.layout_revision += 1;
                }
                if !unit.dress.is_empty() {
                    let anchor = base.id;
                    let pallet = base.spec.caps & LOAD_BASE != 0;
                    let mut fit = Vec::new();
                    fit.extend(base.pose.map(f64::from));
                    fit.extend(base.half);
                    for &row in &rows[1..] {
                        let i = row as usize;
                        self.boxes[i].row(i, &mut fit);
                    }
                    self.geometry
                        .command(Group::Geometry, &mut fit, || geo::wrap(pallet, true));
                    for material in &unit.dress {
                        self.dressings.push(Dressing {
                            anchor,
                            material: material.clone(),
                            min: geo::vec(&fit),
                            max: geo::vec(&fit[3..]),
                            web: None,
                        });
                    }
                }
            }
            plan = tail;
        }
        if self.layout_changed {
            self.sample()?;
        }
        Ok(())
    }

    /// The wrapper's zone chooses the pallet, while support and footprint
    /// tests include boxes above the top of the zone.
    fn zone_load(&mut self, rows: &[usize]) -> Option<(usize, usize, Vec<f64>)> {
        if rows.is_empty() {
            return None;
        }
        let mut d = Vec::with_capacity(11 * self.boxes.len());
        for &row in rows {
            let p = &self.boxes[row];
            d.extend([
                row as f64,
                p.pose[1] as f64,
                (p.spec.caps & LOAD_BASE) as f64,
            ]);
        }
        let first = self
            .geometry
            .command(Group::Geometry, &mut d, || geo::wrap_anchor());
        if first < 0 {
            return None;
        }
        let anchor = first as usize;
        let base = &self.boxes[anchor];
        d.clear();
        d.extend(base.pose.map(f64::from));
        d.extend(base.half);
        for (i, b) in self.boxes.iter().enumerate() {
            if i != anchor {
                b.row(i, &mut d);
            }
        }
        let n = self.geometry.command(Group::Geometry, &mut d, || {
            geo::wrap(base.spec.caps & LOAD_BASE != 0, false)
        });
        Some((anchor, n, d))
    }

    pub fn wrap(&mut self, _id: &str, join: bool, rows: &[usize]) -> Result<(), String> {
        if join
            && let Some((anchor, n, d)) = self.zone_load(rows)
            && n > 0
        {
            let mut members = vec![anchor];
            members.extend(d[6..6 + n].iter().map(|&r| r as usize));
            self.join(&members)?;
            for &row in &members {
                self.boxes[row].mark("wrapped");
            }
            let base = &mut self.boxes[anchor];
            if base.anchor != 0 && base.load.is_none() && base.spec.caps & LOAD_BASE != 0 {
                base.load = self.load_types.get(&base.spec.product).cloned();
            }
            if self.layout_changed {
                self.sample()?;
            }
        }
        Ok(())
    }

    pub fn dress(
        &mut self,
        id: &str,
        top: f64,
        pose: Option<oip_motion::rig::Pose>,
        rows: &[usize],
    ) {
        let Some((anchor, count, d)) = self.zone_load(rows) else {
            return;
        };
        let Some(machine) = self.wrappers.get_mut(id) else {
            return;
        };
        let base = &self.boxes[anchor];
        if count == 0 && base.spec.caps & LOAD_BASE != 0 {
            return;
        }
        let previous = self
            .dressings
            .iter_mut()
            .find(|f| f.anchor == base.id && f.material.id == "film");
        let mut bounds = [0.; 12];
        bounds[..6].copy_from_slice(&d[..6]);
        if let Some(old) = &previous {
            bounds[6..9].copy_from_slice(&old.min);
            bounds[9..].copy_from_slice(&old.max);
        }
        let root = geo::Pose::read(&base.pose.map(f64::from));
        if !self.geometry.command(Group::Geometry, &mut bounds, || {
            geo::grow_dressing(machine.height + top - root.p[1], previous.is_some())
        }) {
            return;
        }
        let web = pose.and_then(|p| {
            // Travel in the anchor frame also covers a rotating load.
            let [x, y0, z] = geo::add(p.p, geo::apply(p.q, [-0.115, 0.03, 0.]));
            let [u, _, v] = geo::apply(geo::conj(root.q), [x - root.p[0], 0., z - root.p[2]]);
            let [last_u, last_v] = machine.previous.replace([u, v])?;
            if u == last_u && v == last_v {
                return None;
            }
            let mut corner = bounds;
            corner[6..10].copy_from_slice(&[u, v, u - last_u, v - last_v]);
            self.geometry
                .command(Group::Geometry, &mut corner, || geo::web_corner());
            let [a, _, b] = geo::apply(root.q, [corner[0], 0., corner[1]]);
            Some(Web {
                from: [x, z],
                to: [root.p[0] + a, root.p[2] + b],
                y0,
                y1: y0 + 0.5,
            })
        });
        let min = geo::vec(&bounds);
        let max = geo::vec(&bounds[3..]);
        if let Some(old) = previous {
            old.min = min;
            old.max = max;
            old.web = web;
        } else {
            let material = Material {
                id: "film".into(),
                color: machine.color,
                opacity: 0.42,
            };
            self.dressings.push(Dressing {
                anchor: base.id,
                material,
                min,
                max,
                web,
            });
        }
    }

    pub(super) fn clear_webs(&mut self) {
        if !self.wrappers.is_empty() {
            for dressing in &mut self.dressings {
                dressing.web = None;
            }
        }
    }

    fn join(&mut self, rows: &[usize]) -> Result<(), String> {
        let world = self.world;
        let ids: Vec<_> = rows
            .iter()
            .map(|&i| f32::from_bits(self.boxes[i].id))
            .collect();
        scratch(world, &ids);
        if physics::cargo_plan(world, ids.len(), false) < 0 {
            return Ok(());
        }
        for &i in rows {
            let anchor = self.boxes[i].anchor;
            if anchor != 0 {
                self.split(anchor)?;
            }
            self.parcels
                .take(world, &mut self.boxes[i], self.restitution)?;
        }
        let anchor = &self.boxes[rows[0]];
        let id = anchor.id;
        let root = geo::Pose::read(&anchor.pose.map(f64::from));
        let mut mass = 0.;
        let mut locals = Vec::with_capacity(rows.len());
        for &i in rows {
            let product = &self.boxes[i];
            mass += product.spec.mass;
            locals.push(root.relative(geo::Pose::read(&product.pose.map(f64::from))));
        }
        if !physics::body_state(world, anchor.body) {
            return Err("Invalid load anchor".into());
        }
        let state = read(world, 13);
        for &i in rows {
            if !physics::remove_body(world, self.boxes[i].body) {
                return Err("Cannot remove loose cargo from load".into());
            }
        }
        let pieces = rows.iter().zip(&locals).map(|(&i, &local)| {
            let item = &self.boxes[i];
            (Some(local), item.spec.as_ref(), item.half)
        });
        let body = make_body(
            world,
            anchor.pose,
            mass,
            anchor.spec.friction,
            self.restitution,
            pieces,
        );
        if body == 0 {
            return Err("Invalid compound cargo collider".into());
        }
        scratch(world, &state[7..13]);
        if !physics::change(world, body, 7, 0.) {
            return Err("Cannot restore load velocity".into());
        }
        scratch(world, &ids);
        if !physics::cargo_bind(world, ids.len()) {
            return Err("Invalid cargo assembly".into());
        }
        for (&i, local) in rows.iter().zip(locals) {
            let p = &mut self.boxes[i];
            p.body = body;
            p.anchor = id;
            p.local = Some(local);
        }
        self.layout_changed = true;
        Ok(())
    }

    /// Rebuild the individual colliders in the order they joined the load.
    /// A split inherits linear speed but drops the compound's rotation rate.
    pub(super) fn split(&mut self, anchor: u32) -> Result<(), String> {
        let world = self.world;
        let row = physics::cargo_row(world, anchor);
        let Some(root) = self.boxes.get(row as usize) else {
            return Err("Missing cargo anchor".into());
        };
        let body = root.body;
        if root.grip_slot != 0 {
            self.release_grip(root.grip_slot, true)?;
        }
        if !physics::body_state(world, body) {
            return Err("Missing compound body".into());
        }
        let state = read(world, 10);
        let velocity = [state[7], state[8], state[9], 0., 0., 0.];
        let n = physics::cargo_hold(world, anchor, 0);
        let members = read(world, n);
        if !physics::cargo_split(world, anchor) || !physics::remove_body(world, body) {
            return Err("Cannot split cargo load".into());
        }
        for member in members {
            let row = physics::cargo_row(world, member.to_bits()) as usize;
            let item = &mut self.boxes[row];
            let spec = item.spec.as_ref();
            let own = make_body(
                world,
                item.pose,
                spec.mass,
                spec.friction,
                self.restitution,
                [(None, spec, item.half)],
            );
            scratch(world, &velocity);
            if own == 0 || !physics::change(world, own, 7, 0.) {
                return Err("Cannot restore a loose body".into());
            }
            item.body = own;
            item.local = None;
            item.anchor = 0;
            item.unit_id = None;
        }
        self.layout_changed = true;
        Ok(())
    }
}
