//! Static bindings come from the scene compiler. Commands, FK, gripper
//! feedback and the contact targets remain in the world between ticks.
mod controllers;
mod magazines;
mod ports;
mod rows;
#[cfg(test)]
mod tests;

use crate::bus::Bus;
use crate::{
    Frame, Tags,
    cargo::{Cargo, GripPort},
    scratch,
};
pub(crate) use controllers::scalar_settings;
use controllers::{Controller, Inputs};
use oip_cargo_geometry::host::{Group, Session, rig_targets};
use oip_contact::bridge;
use oip_motion::rig::{IDENTITY, Pose};
use oip_robot::Forward;
use ports::Ports;
use serde_json::Value;
use std::collections::HashMap;

fn decode(v: &Value) -> Result<Vec<f64>, String> {
    let words: Vec<u32> = serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
    let (pairs, tail) = words.as_chunks::<2>();
    if !tail.is_empty() {
        return Err("Truncated rig table".into());
    }
    Ok(pairs
        .iter()
        .map(|&[a, b]| f64::from_bits(a as u64 | ((b as u64) << 32)))
        .collect())
}

#[derive(Clone)]
struct Grip {
    name: String,
    port: GripPort,
    link: usize,
    copy: Option<usize>,
    /// The row that owns the copy. A magazine's copies have none.
    row: Option<usize>,
    closed: bool,
    held: bool,
    revision: u64,
    width: f64,
}

/// Controller output order is independent of the solver's joint order.
#[derive(Clone, Copy)]
struct Joint {
    command: usize,
    output: usize,
}

#[derive(Clone, Copy, Default)]
pub(super) struct GripIndex(Option<usize>);

#[derive(Clone)]
struct Mechanism {
    links: Vec<String>,
    joints: HashMap<String, usize>,
    commands: Vec<f64>,
    grips: Vec<Grip>,
    root: Pose,
    fwd: [f64; 3],
    outputs: Frame,
    failed: Option<String>,
    dirty: bool,
    scale: f64,
    magazine_rest: [f64; 3],
    heights: Vec<f64>,
}

impl Mechanism {
    fn bind_joint(&mut self, name: &str) -> Joint {
        let command = self.joints.get(name).copied().unwrap_or(usize::MAX);
        let output = if name.is_empty() {
            usize::MAX
        } else {
            let field = self.outputs.joints.entry(name.into());
            let column = field.index();
            field.or_insert(Value::Null);
            column
        };
        Joint { command, output }
    }

    fn joint(&mut self, joint: Joint, value: f64) {
        if let Some(slot) = self.commands.get_mut(joint.command) {
            self.dirty |= *slot != value;
            *slot = value;
        }
        if let Some((_, field)) = self.outputs.joints.get_index_mut(joint.output)
            && field.as_f64() != Some(value)
        {
            self.dirty = true;
            *field = value.into();
        }
    }

    fn add_grip(&mut self, name: String, link: usize, copy: Option<usize>) -> GripIndex {
        let row = self.grips.len();
        self.grips.push(Grip {
            name,
            port: GripPort::default(),
            link,
            copy,
            row: None,
            closed: false,
            held: false,
            revision: 0,
            width: f64::NAN,
        });
        GripIndex(Some(row))
    }

    fn bind_grip(&mut self, name: &str) -> GripIndex {
        if let Some(row) = self.grips.iter().position(|g| g.name == name) {
            return GripIndex(Some(row));
        }
        let Some(link) = self.links.iter().position(|n| n == name) else {
            return GripIndex::default();
        };
        self.add_grip(name.into(), link, None)
    }

    fn set_grip(&mut self, index: GripIndex, on: bool) -> bool {
        let Some(row) = index.0 else { return false };
        let grip = &mut self.grips[row];
        self.dirty |= grip.closed != on;
        grip.closed = on;
        grip.held
    }

    /// Drive the whole rig along its heading and turn it, in m/s and rad/s.
    fn drive_root(&mut self, forward: f64, turn: f64, dt: f64) {
        let [x, y, z] = self.root.p;
        let [fx, fy, fz] = self.fwd;
        let mut drive = [16., x, z, fx, fy, fz, forward, turn];
        oip_signals::schedule::commands::commit(&mut drive, 1, dt);
        self.dirty |= x != drive[1] || z != drive[2] || fx != drive[3] || fz != drive[5];
        self.root.p = [drive[1], y, drive[2]];
        self.fwd = [drive[3], 0., drive[5]];
        let h = libm::atan2(-drive[5], drive[3]) / 2.;
        self.root.q = [0., libm::sin(h), 0., libm::cos(h)];
        self.outputs.pos = Some(self.root.p);
        self.outputs.fwd = Some(self.fwd);
    }

    fn magazine_offset(&self, copy: usize) -> [f64; 3] {
        let [x, y, z] = self.magazine_rest;
        [-x, self.heights[copy] - y, -z]
    }
}

#[derive(Clone, Copy)]
struct CopyMount {
    row: usize,
    at: usize,
    magazine: Option<usize>,
}

#[derive(Clone)]
struct Targets {
    session: Session,
    data: Vec<f64>,
    count: usize,
    rays: Vec<String>,
    copies: Vec<CopyMount>,
}

impl Targets {
    fn new(v: &Value, links: usize, magazine_count: usize) -> Result<Self, String> {
        let packet: Vec<f64> =
            serde_json::from_value(v["packet"].clone()).map_err(|e| e.to_string())?;
        let count = v["count"].as_u64().ok_or("Missing body count")? as usize;
        if packet.len() < 5 || count > (packet.len() - 5) / 4 {
            return Err("Invalid rig mounts".into());
        }
        let rays: Vec<String> =
            serde_json::from_value(v["rays"].clone()).map_err(|e| e.to_string())?;
        if packet[1] != links as f64 || packet[2] != count as f64 || packet[3] != rays.len() as f64
        {
            return Err("Rig mounts do not match their binding".into());
        }
        let prefix = 4 * count + 6 * rays.len();
        let mut data = vec![0.; prefix];
        data.extend(packet);
        let mut copies = Vec::new();
        for copy in v["copies"].as_array().ok_or("Missing rig copies")? {
            let row = copy["row"].as_u64().ok_or("Invalid copy row")? as usize;
            let at = copy["at"].as_u64().ok_or("Invalid copy offset")? as usize;
            if row >= count
                || at > data.len().saturating_sub(prefix + 7)
                || copies
                    .last()
                    .is_some_and(|prev: &CopyMount| prev.row >= row)
            {
                return Err("Invalid copy mount".into());
            }
            let magazine = if copy["name"] == "pos" && magazine_count > 0 {
                let i = copy["instance"].as_u64().ok_or("Invalid magazine index")? as usize;
                if i >= magazine_count {
                    return Err("Magazine index out of range".into());
                }
                Some(i)
            } else {
                None
            };
            copies.push(CopyMount {
                row,
                at: prefix + at,
                magazine,
            });
        }
        data.resize(data.len() + links * 7, 0.);
        Ok(Self {
            session: Session::default(),
            data,
            count,
            rays,
            copies,
        })
    }

    fn publish(
        &mut self,
        world: usize,
        poses: &[Pose],
        m: &Mechanism,
        initial: bool,
    ) -> Result<(), String> {
        if self.count == 0 && self.rays.is_empty() {
            return Ok(());
        }
        let start = self.data.len() - 7 * poses.len();
        self.data[start..].copy_from_slice(bytemuck::cast_slice(poses));
        for copy in &self.copies {
            if let Some(i) = copy.magazine {
                self.data[copy.at..copy.at + 3].copy_from_slice(&m.magazine_offset(i));
            }
        }
        if !self.session.command(Group::Geometry, &mut self.data, || {
            rig_targets(self.count, self.rays.len())
        }) {
            return Err("Invalid rig target packet".into());
        }
        // A copy starts at its first commanded position without a sweep from rest.
        let rows: &mut [f32] = bytemuck::cast_slice_mut(&mut self.data[..4 * self.count]);
        let mut count = self.count;
        if initial {
            for copy in &self.copies {
                let row = &rows[copy.row * 8..][..8];
                scratch(world, &row[1..]);
                if !bridge::change(world, row[0].to_bits(), 6, 0.) {
                    return Err("Could not place rig copy".into());
                }
            }
            for copy in self.copies.iter().rev() {
                rows.copy_within((copy.row + 1) * 8..count * 8, copy.row * 8);
                count -= 1;
            }
        }
        if count != 0 {
            scratch(world, &rows[..count * 8]);
            if !bridge::targets(world, count) {
                return Err("Could not move rig bodies".into());
            }
        }
        Ok(())
    }

    fn sleep(&self, world: usize) -> Result<(), String> {
        let mounts = &self.data[4 * self.count + 6 * self.rays.len() + 5..][..4 * self.count];
        for mount in mounts.as_chunks::<4>().0 {
            if !bridge::change(world, mount[1] as u32, 1, 0.) {
                return Err("Could not park rig body".into());
            }
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Rig {
    controller: Controller,
    joint_columns: Vec<usize>,
    magazines: Vec<magazines::Magazine>,
    rows: Vec<rows::Row>,
    used: bool,
    pins: Option<Box<Ports>>,
    params: Value,
    mechanism: Mechanism,
    fk: Forward,
    poses: Vec<Pose>,
    incline: f64,
    targets: Targets,
    through_deck: Vec<String>,
    convey_links: Vec<String>,
    moved_last: bool,
    initial: bool,
    settled: u8,
    /// A script drives the whole rig.
    mobile: bool,
}

impl Rig {
    pub(super) fn can_operate(&self) -> bool {
        matches!(
            self.controller,
            Controller::Wrapper(..) | Controller::Dispenser(..)
        )
    }

    pub(super) fn operate(&mut self) -> bool {
        self.used = self.can_operate();
        self.used
    }

    pub(super) fn can_move(&self) -> bool {
        self.mobile
            || !self.mechanism.joints.is_empty()
            || !matches!(self.controller, Controller::External)
    }

    pub(super) fn motion_links(&self) -> Option<&[[f64; 7]]> {
        let moving = !self.mechanism.joints.is_empty() || self.mechanism.outputs.pos.is_some();
        (!self.initial && moving).then(|| bytemuck::cast_slice(&self.poses))
    }

    pub fn new(v: &Value) -> Result<Self, String> {
        let links: Vec<String> =
            serde_json::from_value(v["links"].clone()).map_err(|e| e.to_string())?;
        let joints: Vec<String> =
            serde_json::from_value(v["joints"].clone()).map_err(|e| e.to_string())?;
        let scale = v["scale"].as_f64().ok_or("Missing rig scale")?;
        let fk = Forward::new(&decode(&v["plan"])?, links.len(), 0, joints.len(), scale)
            .ok_or("Invalid rig plan")?
            .into_owned();
        let root = Pose {
            p: serde_json::from_value(v["pos"].clone()).map_err(|e| e.to_string())?,
            q: serde_json::from_value(v["rotation"].clone()).map_err(|e| e.to_string())?,
        };
        let fwd = serde_json::from_value(v["fwd"].clone()).map_err(|e| e.to_string())?;
        let poses = vec![IDENTITY; links.len()];
        let count = v["magazine"]["count"].as_u64().unwrap_or(0) as usize;
        if count > 65536 {
            return Err("Invalid magazine size".into());
        }
        let mut magazine_rest = [0.; 3];
        if count != 0 {
            let rest: [f64; 7] =
                serde_json::from_value(v["magazine"]["rest"].clone()).map_err(|e| e.to_string())?;
            if rest[3..] != IDENTITY.q {
                return Err("Rotated dispenser magazines are unsupported".into());
            }
            magazine_rest.copy_from_slice(&rest[..3]);
        }
        let targets = Targets::new(v, links.len(), count)?;
        let through_deck: Vec<String> = v["throughDeck"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let convey_links: Vec<String> = v["conveyLinks"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let commands = vec![0.; joints.len()];
        let mut rows = HashMap::with_capacity(joints.len());
        for (i, name) in joints.into_iter().enumerate() {
            rows.entry(name).or_insert(i);
        }
        let mut mechanism = Mechanism {
            links,
            joints: rows,
            commands,
            grips: Vec::new(),
            root,
            fwd,
            outputs: Frame::default(),
            failed: None,
            dirty: true,
            scale,
            magazine_rest,
            heights: vec![f64::NAN; count],
        };
        let mut rig = Self {
            controller: Controller::new(v, &mut mechanism)?,
            joint_columns: Vec::new(),
            magazines: Vec::new(),
            rows: Vec::new(),
            used: false,
            pins: None,
            params: v["params"].clone(),
            mechanism,
            fk,
            poses,
            incline: v["inclineRad"].as_f64().unwrap_or(0.),
            targets,
            through_deck,
            convey_links,
            moved_last: false,
            initial: true,
            settled: 0,
            mobile: false,
        };
        rig.bind_rows(v)?;
        Ok(rig)
    }

    #[cfg(test)]
    fn tick(
        &mut self,
        dt: f64,
        tags: &Tags,
        driven: &Tags,
        beams: &Tags,
        zones: &Tags,
    ) -> Result<crate::frame::Fields, String> {
        let sensors = crate::Sensors::from_samples(beams, zones);
        let mut bus = Bus::default();
        bus.bind(tags, driven);
        self.bind_bus(&mut bus, driven);
        let mut out = crate::frame::Fields::new();
        self.step(dt, &mut bus, &sensors.machine, &mut out)?;
        Ok(out)
    }

    pub(super) fn bind_bus(&mut self, bus: &mut Bus, driven: &Tags) {
        self.pins = Some(Box::new(Ports::bind(
            &self.controller,
            &self.params,
            bus,
            driven,
        )));
    }

    pub fn step(
        &mut self,
        dt: f64,
        bus: &mut Bus,
        sensors: &crate::sensors::MachineSensors,
        tags: &mut crate::frame::Fields,
    ) -> Result<(), String> {
        let binding = self.pins.as_mut().ok_or("Missing machine ports")?;
        let io = Inputs {
            dt,
            used: std::mem::take(&mut self.used),
            bus,
            pins: &binding.commands,
            sensors,
            params: &self.params,
        };
        self.controller
            .tick(&io, &mut self.mechanism, &mut binding.results)?;
        binding.publish(bus, tags)
    }

    pub fn take_failure(&mut self) -> Option<String> {
        self.mechanism.failed.take()
    }

    pub fn root_pos(&self) -> [f64; 3] {
        self.mechanism.root.p
    }

    pub fn frame(&self, f: &mut Frame) {
        if matches!(self.controller, Controller::External) {
            return;
        }
        let b = &self.mechanism.outputs;
        // A machine appends a field on first use and never removes it.
        // Keep the order used by the recording hash.
        for (dst, src) in [
            (&mut f.joints, &b.joints),
            (&mut f.lamps, &b.lamps),
            (&mut f.values, &b.values),
            (&mut f.displays, &b.displays),
        ] {
            if dst.len() != src.len() {
                dst.clone_from(src);
            } else {
                for (slot, value) in dst.values_mut().zip(src.values()) {
                    if slot != value {
                        slot.clone_from(value);
                    }
                }
            }
        }
        if matches!(self.controller, Controller::Dispenser(..)) {
            let m = &self.mechanism;
            // Keep the nested frame values for the life of the magazine.
            if f.sub_poses.is_empty() && m.heights.first().is_some_and(|y| y.is_finite()) {
                let instances: Vec<_> = m
                    .heights
                    .iter()
                    .map(|y| serde_json::json!({"position":[0,y,0]}))
                    .collect();
                f.sub_poses
                    .insert("pos".into(), serde_json::json!({"instances":instances}));
            } else if m.dirty
                && let Some(poses) = f.sub_poses.get_mut("pos")
            {
                let instances = &mut poses["instances"];
                for (i, &y) in m.heights.iter().enumerate() {
                    instances[i]["position"][1] = y.into();
                }
            }
        }
        f.pos = b.pos;
        f.fwd = b.fwd;
    }

    /// External frames append fields on first use. A replacement frame always
    /// arrives with a new rig, including the transfer from guided motion.
    pub fn sync_joints(&mut self, fields: &crate::frame::Fields) {
        let m = &mut self.mechanism;
        if self.joint_columns.len() < fields.len() {
            self.joint_columns
                .reserve(fields.len() - self.joint_columns.len());
            for column in self.joint_columns.len()..fields.len() {
                let (name, _) = fields.get_index(column).unwrap();
                // An unmapped command can still wake a parked rig. Keep its
                // last value beyond the columns read by forward kinematics.
                let row = m.joints.get(name).copied().unwrap_or_else(|| {
                    m.commands.push(f64::NAN);
                    m.commands.len() - 1
                });
                self.joint_columns.push(row);
            }
            m.dirty = true;
        }
        for (&row, value) in self.joint_columns.iter().zip(fields.values()) {
            if let Some(n) = value.as_f64() {
                m.dirty |= m.commands[row] != n;
                m.commands[row] = n;
            }
        }
    }
    /// Where the rig stands, and the direction it faces.
    pub(super) fn mount(&mut self) -> ([f64; 3], [f64; 3]) {
        self.mobile = true;
        (self.mechanism.root.p, self.mechanism.fwd)
    }

    pub(super) fn drive_base(
        &mut self,
        forward: f64,
        turn: f64,
        dt: f64,
        frame: &mut Frame,
    ) -> ([f64; 3], [f64; 3]) {
        let m = &mut self.mechanism;
        m.drive_root(forward, turn, dt);
        frame.pos = m.outputs.pos;
        frame.fwd = m.outputs.fwd;
        (m.root.p, m.fwd)
    }

    pub(super) fn bind_grip(&mut self, name: &str) -> GripIndex {
        self.mechanism.bind_grip(name)
    }

    pub(super) fn set_grip(&mut self, grip: GripIndex, on: bool) -> bool {
        self.mechanism.set_grip(grip, on)
    }

    pub fn drive(&mut self, world: usize) -> Result<(), String> {
        let m = &mut self.mechanism;
        if !m.dirty && self.settled > 0 {
            if self.settled == 1 {
                self.targets.sleep(world)?;
                self.settled = 2;
            }
            self.moved_last = false;
            return Ok(());
        }
        // Reapply the same target for one step to zero residual velocity.
        self.settled = u8::from(!m.dirty);
        m.dirty = false;
        self.fk
            .place(&m.commands, &mut self.poses, self.incline, m.root);
        self.targets.publish(world, &self.poses, m, self.initial)?;
        self.moved_last = true;
        self.initial = false;
        Ok(())
    }

    pub fn moved_last(&self) -> bool {
        self.moved_last
    }

    pub fn conveys_link(&self, link: &str) -> bool {
        self.convey_links.iter().any(|l| l == link)
    }

    pub fn driven_links(&self) -> impl Iterator<Item = (u32, &str, bool)> + '_ {
        let t = &self.targets;
        let mounts = &t.data[4 * t.count + 6 * t.rays.len() + 5..][..4 * t.count];
        mounts.as_chunks::<4>().0.iter().filter_map(|mount| {
            let link_idx = mount[0] as usize;
            let body = mount[1] as u32;
            let name = self.mechanism.links.get(link_idx)?.as_str();
            let crossing = self.through_deck.iter().any(|l| l == name);
            Some((body, name, crossing))
        })
    }

    pub(super) fn pose(&self, name: &str) -> Option<Pose> {
        self.mechanism
            .links
            .iter()
            .position(|n| n == name)
            .map(|i| self.poses[i])
    }

    pub(super) fn ray_names(&self) -> &[String] {
        &self.targets.rays
    }

    pub(super) fn ray(&self, i: usize) -> ([f64; 3], [f64; 3]) {
        let t = &self.targets;
        let ray = &t.data[4 * t.count + 6 * i..];
        ([ray[0], ray[1], ray[2]], [ray[3], ray[4], ray[5]])
    }

    pub fn grip(&mut self, cargo: &mut Cargo, part: &str) -> Result<(), String> {
        self.grip_magazines(cargo, part)?;
        let m = &mut self.mechanism;
        // A parked hand can gain a load, lose it to another holder or see it removed.
        if self.settled == 2
            && !m.grips.iter().any(|g| {
                g.closed
                    && if g.held {
                        g.revision != cargo.grip_revision
                    } else {
                        !cargo.boxes.is_empty()
                    }
            })
        {
            return Ok(());
        }
        for i in 0..m.grips.len() {
            let g = &m.grips[i];
            let mut pose = self.poses[g.link];
            if let (Some(row), Some(copy)) = (g.row, g.copy) {
                pose = pose.compose(self.rows[row].local[copy]);
            } else if let Some(copy) = g.copy {
                let p = m.magazine_offset(copy).map(|x| x * m.scale);
                pose = pose.compose(Pose { p, ..IDENTITY });
            }
            let g = &mut m.grips[i];
            let (held, width) =
                cargo.grip(part, &g.name, &mut g.port, g.closed, bytemuck::cast(pose))?;
            g.held = held;
            g.revision = cargo.grip_revision;
            g.width = width;
        }
        Ok(())
    }

    pub fn dispenser(&self) -> &[f64] {
        match &self.controller {
            Controller::Dispenser(d, _) => &d[27..27 + d[26] as usize],
            _ => &[],
        }
    }

    pub fn wrapper(&self) -> (bool, f64) {
        match &self.controller {
            Controller::Wrapper(d, _) => (d[14] != 0., d[15]),
            _ => (false, 0.),
        }
    }
}
