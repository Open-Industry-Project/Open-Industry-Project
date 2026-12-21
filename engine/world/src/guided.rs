//! A compiled conveyor line uses the same solver image and feed scheduler as the browser.
mod contacts;
mod transfer;
pub(super) use transfer::{Transfer, transfer_recipe};
mod controls;
mod io;
mod solver;
#[cfg(test)]
mod tests;

use super::{Part, Tags, World};
use crate::bus::{Bus, OPEN, Signal};
use crate::clock::Instant;
use crate::frame::{Field, SinkFields};
use controls::{Panel, Stop};
use io::{Command, Curtain, Devices, Ray, key, number, row};
use oip_cargo_geometry::host::{self as geo, Group, Session};
use oip_recording::state::digest;
use serde_json::{Value, json};
use solver::{Advance, Queues};
use std::collections::HashMap;

type PartRows<'a> = HashMap<&'a str, usize>;

#[derive(Clone, Copy)]
struct Body {
    feed: usize,
    id: u32,
    pinned: bool,
    // Positions and velocities must describe the same completed solve.
    // A declined attempt may have modified any of the solver rows.
    pose: [f32; 7],
    motion: [f32; 6],
}

#[derive(Clone)]
struct Source {
    id: String,
    product: String,
    shape: String,
    half: [f64; 3],
    color: [f64; 3],
}

#[derive(Clone)]
struct Feed {
    release: [f32; 7],
    part: usize,
    gate: Command,
    conveyor: Option<usize>,
    count: Field,
    display: Field,
}

#[derive(Clone)]
struct Sink {
    id: String,
    part: usize,
    link: String,
    center: [f64; 3],
    watching: Option<Vec<u32>>,
    gate: Command,
    output: SinkFields,
}

#[derive(Clone)]
struct Output {
    pin: usize,
    part: usize,
    key: Field,
    encoded: String,
    value: Value,
}

pub(super) struct Line {
    pub(super) transfer: Option<Transfer>,
    solver: Queues,
    devices: Devices,
    colliders: Vec<contacts::Collider>,
    stops: Vec<Stop>,
    panels: Vec<Panel>,
    panel_state: std::cell::RefCell<oip_recording::state::State>,
    idle: bool,
    rays: Vec<Ray>,
    eye_tags: std::collections::HashSet<String>,
    curtains: Vec<Curtain>,
    sources: Vec<Source>,
    feeds: Vec<Feed>,
    sinks: Vec<Sink>,
    refs: Value,
    bodies: Vec<Body>,
    schedule: Session,
    buffer: Vec<f64>,
    packed: Vec<f64>,
    flags: Vec<bool>,
    revision: u64,
    moved: bool,
    exited: bool,
    last_hash: i32,
    before: Vec<Body>,
    swapped: bool,
    outputs: Vec<Output>,
}

impl Clone for Line {
    fn clone(&self) -> Self {
        Self {
            transfer: self.transfer.clone(),
            solver: self.solver.clone(),
            devices: self.devices.clone(),
            colliders: self.colliders.clone(),
            stops: self.stops.clone(),
            panels: self.panels.clone(),
            panel_state: Default::default(),
            idle: self.idle,
            rays: self.rays.clone(),
            eye_tags: self.eye_tags.clone(),
            curtains: self.curtains.clone(),
            sources: self.sources.clone(),
            feeds: self.feeds.clone(),
            sinks: self.sinks.clone(),
            refs: self.refs.clone(),
            bodies: self.bodies.clone(),
            schedule: self.schedule.clone(),
            buffer: self.buffer.clone(),
            packed: self.packed.clone(),
            flags: self.flags.clone(),
            revision: self.revision,
            moved: self.moved,
            exited: self.exited,
            last_hash: self.last_hash,
            before: self.before.clone(),
            swapped: self.swapped,
            outputs: self.outputs.clone(),
        }
    }
}

fn list(v: &Value) -> Result<&[Value], String> {
    v.as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| "Invalid conveyor plan table".to_owned())
}

pub(super) fn drives_eye(spec: &Value, driven: &std::collections::HashSet<String>) -> bool {
    !driven.is_empty()
        && spec["eyes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(eye_tag)
            .any(|name| driven.contains(name))
}

fn eye_tag(eye: &Value) -> Option<&str> {
    eye["tag"]
        .as_str()
        .filter(|name| !name.is_empty() && eye["measurement"].is_null())
}

impl Line {
    pub(super) fn new(
        cfg: &Value,
        hz: u32,
        parts: &[Part],
        transfer: Option<Transfer>,
    ) -> Result<Self, String> {
        // Bind all devices and ports against the same authored rows. Only the
        // row numbers survive compilation, in declaration order.
        let mut parts_by_id = PartRows::with_capacity(parts.len());
        for (i, part) in parts.iter().enumerate() {
            parts_by_id.entry(part.id.as_str()).or_insert(i);
        }
        let spec = &cfg["spec"];
        let products = &cfg["products"];
        let spawners = list(&spec["spawners"])?;
        let outlets = list(&spec["sinks"])?;
        let authored = list(&spec["authored"])?;
        let belts = list(&spec["belts"])?;
        let eyes = list(&spec["eyes"])?;
        let stops = list(&spec["stops"])?
            .iter()
            .map(|s| Stop::new(s, &parts_by_id))
            .collect::<Result<Vec<_>, _>>()?;
        let panels = list(&spec["controls"])?
            .iter()
            .map(|s| Panel::new(s, &parts_by_id))
            .collect::<Result<Vec<_>, _>>()?;
        let layout = serde_json::from_value(cfg["layout"].clone())
            .map_err(|e| format!("Invalid conveyor layout: {e}"))?;
        let mut solver = Queues::new(
            layout,
            belts.len(),
            spawners.len(),
            authored.len(),
            eyes.len(),
            outlets.len(),
            stops.len(),
        )?;
        let devices = Devices::new(spec, &parts_by_id)?;
        let mut buffer = Vec::new();
        let mut feeds = Vec::new();
        let mut belt_rows = HashMap::new();
        if !spawners.is_empty() {
            for (i, belt) in belts.iter().enumerate() {
                belt_rows.entry(key(belt, "id")).or_insert(i);
            }
        }
        for (i, s) in spawners.iter().enumerate() {
            buffer.extend(["periodSec", "rearm", "keepSpacing", "disabled"].map(|k| number(&s[k])));
            let [x, y, z] = ["x", "y", "z"].map(|k| number(&s[k]) as f32);
            let [a, b, c, d]: [f32; 4] =
                serde_json::from_value(products["rotations"][i].clone())
                    .map_err(|e| format!("Invalid conveyor release pose: {e}"))?;
            feeds.push(Feed {
                release: [x, y, z, a, b, c, d],
                part: row(&parts_by_id, s)?,
                gate: key(s, "runTag").into(),
                conveyor: s["conveyor"]
                    .as_str()
                    .and_then(|id| belt_rows.get(id).copied()),
                count: key(s, "countTag").into(),
                display: "spawned".into(),
            });
        }
        let mut sinks = Vec::new();
        for s in outlets {
            let op = &s["op"];
            buffer.extend([
                number(&s["precedingFeeds"]),
                f64::from(!key(op, "rate").is_empty()),
            ]);
            buffer.extend(
                ["cx", "cy", "cz", "hx", "hy", "hz", "cos", "sin"].map(|k| number(&s["zone"][k])),
            );
            sinks.push(Sink {
                id: key(s, "id").to_owned(),
                part: row(&parts_by_id, s)?,
                link: key(&s["zone"], "name").to_owned(),
                center: ["cx", "cy", "cz"].map(|k| number(&s["zone"][k])),
                watching: None,
                gate: key(op, "tag").into(),
                output: SinkFields::new(|name| key(op, name).into()),
            });
        }
        let mut sources = Vec::new();
        for (i, s) in spawners.iter().chain(authored).enumerate() {
            let targets = solver.sinks(i);
            buffer.extend(["x", "y", "z"].map(|k| number(&s[k])));
            buffer.push(targets.len() as f64);
            for &index in targets {
                let only = key(&outlets[index]["op"], "only");
                buffer.extend([
                    index as f64,
                    f64::from(only.is_empty() || s["product"] == only),
                ]);
            }
            sources.push(Source {
                id: key(s, "id").to_owned(),
                product: s["product"].as_str().unwrap_or("oip.box").to_owned(),
                shape: products["keys"][i]
                    .as_str()
                    .ok_or("Missing conveyor product key")?
                    .to_owned(),
                half: ["hx", "hy", "hz"].map(|k| number(&s[k])),
                color: serde_json::from_value(s["color"].clone()).map_err(|e| e.to_string())?,
            });
        }
        let mut schedule = Session::default();
        let count = schedule.command(Group::Line, &mut buffer, || {
            geo::line_init(spawners.len(), outlets.len())
        });
        let mut rays = Vec::new();
        if !eyes.is_empty() {
            buffer.clear();
            for (i, source) in sources.iter().take(spawners.len()).enumerate() {
                buffer.extend(source.half);
                let q: [f64; 4] = serde_json::from_value(products["rotations"][i].clone())
                    .map_err(|e| e.to_string())?;
                buffer.extend(q);
            }
            for eye in eyes {
                buffer.extend(
                    [
                        "x",
                        "y",
                        "z",
                        "dx",
                        "dy",
                        "dz",
                        "range",
                        "precedingFeeds",
                        "precedingSinks",
                    ]
                    .map(|k| number(&eye[k])),
                );
                rays.push(Ray::new(eye, &parts_by_id)?);
            }
            schedule.command(Group::Line, &mut buffer, || geo::line_eyes());
        }
        let mut bodies: Vec<_> = (0..count)
            .map(|i| Body {
                id: i as u32 + 1,
                feed: i + spawners.len(),
                pinned: false,
                pose: [0.; 7],
                motion: [0.; 6],
            })
            .collect();
        if count > 0 {
            solver.append(&mut bodies)?;
            solver.advance(&mut bodies, &devices.speeds, 1. / hz as f64, false, true)?;
        }
        let mut outputs = Vec::new();
        for (i, name) in list(&cfg["outputs"]["names"])?.iter().enumerate() {
            let id = &cfg["outputs"]["parts"][i];
            let part = parts_by_id
                .get(id.as_str().unwrap_or_default())
                .copied()
                .ok_or("Invalid line output")?;
            outputs.push(Output {
                pin: OPEN,
                part,
                key: name.as_str().ok_or("Invalid signal")?.into(),
                encoded: name.to_string(),
                value: Value::Null,
            });
        }
        let mut line = Self {
            transfer,
            solver,
            devices,
            colliders: contacts::Collider::compile(spec)?,
            stops,
            panels,
            panel_state: Default::default(),
            idle: false,
            curtains: Curtain::collect(eyes, &rays),
            eye_tags: eyes.iter().filter_map(eye_tag).map(str::to_owned).collect(),
            rays,
            sources,
            feeds,
            sinks,
            refs: products["shapeRefs"].clone(),
            bodies,
            schedule,
            buffer,
            packed: Vec::new(),
            flags: Vec::new(),
            revision: 1,
            moved: true,
            exited: false,
            last_hash: 0,
            before: Vec::new(),
            swapped: false,
            outputs,
        };
        line.pack();
        Ok(line)
    }

    pub(super) fn bind_bus(&mut self, bus: &mut Bus, driven: &Tags, parts: &[Part]) {
        self.devices.bind_bus(bus, driven);
        for feed in &mut self.feeds {
            feed.gate.bind(bus, driven);
        }
        for sink in &mut self.sinks {
            sink.gate.bind(bus, driven);
        }
        for curtain in &mut self.curtains {
            curtain.muting.bind(bus, driven);
        }
        for stop in &mut self.stops {
            stop.tag.bind(bus, driven);
        }
        for panel in &mut self.panels {
            panel.bind_bus(bus, driven, parts);
        }
        for output in &mut self.outputs {
            output.pin = bus.sensor(&output.key.name);
            if output.pin != OPEN && !output.value.is_null() {
                bus.samples[output.pin] = Signal::read(&output.value);
            }
        }
    }

    fn pack(&mut self) {
        let n = self
            .schedule
            .command(Group::Line, &mut [], || geo::line_state(0., false));
        self.packed.resize(n, 0.);
        self.schedule.resize(&mut self.packed, 0);
    }

    pub(super) fn watch_zones(&mut self, mut select: impl FnMut(usize, &str) -> bool) {
        for sink in &mut self.sinks {
            sink.watching = select(sink.part, &sink.link).then(Vec::new);
        }
    }

    pub(super) fn watched_zones(&self) -> impl Iterator<Item = (usize, &str, [f64; 3], &[u32])> {
        self.sinks
            .iter()
            .filter_map(|s| Some((s.part, s.link.as_str(), s.center, s.watching.as_deref()?)))
    }

    // Releases and exits are resolved before any pose rows are overwritten.
    fn plan(&mut self, now: f64, dt: f64, parts: &mut [Part], bus: &Bus) -> Result<bool, String> {
        let d = &mut self.buffer;
        d.clear();
        for feed in &self.feeds {
            let gate = feed.gate.pin.enabled(bus);
            d.push(f64::from(
                gate && feed.conveyor.is_none_or(|i| self.devices.speeds[i] != 0.),
            ));
        }
        for sink in &self.sinks {
            d.push(f64::from(sink.gate.pin.value(bus) != 0.))
        }
        for &row in self.solver.candidates() {
            d.push(row);
            d.extend(
                self.bodies[row as usize].pose[..3]
                    .iter()
                    .map(|&v| f64::from(v)),
            );
        }
        let watching = self.sinks.iter().any(|s| s.watching.is_some());
        let n = self
            .schedule
            .command(Group::Line, d, || geo::line_plan(now, dt, true, watching));
        let copied = d.len();
        d.resize(n, 0.);
        self.schedule.resize(d, copied);
        let mut at = 10;
        for _ in 0..d[5] as usize {
            let feed = &mut self.feeds[d[at] as usize];
            let f = &mut parts[feed.part].frame;
            feed.count.set(&mut f.tags, d[at + 1]);
            feed.display.set(&mut f.displays, d[at + 1]);
            at += 2;
        }
        for _ in 0..d[6] as usize {
            let sink = &mut self.sinks[d[at] as usize];
            let f = &mut parts[sink.part].frame;
            let count = d[at + 1];
            let mut readout = [count, d[at + 2]];
            self.schedule.command(Group::Geometry, &mut readout, || {
                geo::sink_readout(now + dt)
            });
            let [rate, cycle] = readout;
            sink.output.publish(f, count, rate, cycle);
            at += 3;
        }
        if watching {
            for sink in &mut self.sinks {
                if let Some(ids) = &mut sink.watching {
                    ids.clear();
                }
            }
            for _ in 0..d[7] as usize {
                if let Some(ids) = &mut self.sinks[d[at] as usize].watching {
                    ids.push(d[at + 1] as u32);
                }
                at += 2;
            }
        }
        let old = self.bodies.len();
        // A declined solve leaves pose rows untouched. Only feed and sink
        // activity can change the roster before it is published.
        let changed = d[8] != 0. || d[9] != 0.;
        if changed {
            self.before.clone_from(&self.bodies);
        }
        for _ in 0..d[8] as usize {
            let feed = d[at + 1] as usize;
            self.bodies.push(Body {
                id: d[at] as u32,
                feed,
                pinned: false,
                pose: self.feeds[feed].release,
                motion: [0.; 6],
            });
            at += 3;
        }
        let repack = d[4] != 0.;
        let mut compact = false;
        if d[9] > 0. {
            self.flags.clear();
            self.flags.resize(self.bodies.len(), false);
            for _ in 0..d[9] as usize {
                let slot = d[at] as usize;
                compact |= slot < old;
                self.flags[slot] = true;
                at += 2;
            }
        }
        let removed = d[9] > 0.;
        if (self.moved || changed) && !self.rays.is_empty() {
            d.clear();
            for i in 0..self.rays.len() {
                let [distance, row] = self.solver.hit(i);
                d.extend([
                    i as f64,
                    row,
                    if row >= 0. { distance } else { f64::INFINITY },
                ]);
            }
            let n = self.rays.len();
            if self
                .schedule
                .command(Group::Line, d, || geo::line_sense(n, false))
            {
                for body in &self.bodies[..old] {
                    d.extend(body.pose.map(f64::from));
                    d.extend(self.sources[body.feed].half);
                }
                self.schedule
                    .command(Group::Line, d, || geo::line_sense(n, true));
            }
            for (eye, sample) in self.rays.iter_mut().zip(d.as_chunks::<3>().0) {
                let (source, cargo) = if sample[1] >= 0. {
                    let b = &self.bodies[sample[1] as usize];
                    (Some(&self.sources[b.feed]), Some(b.id))
                } else {
                    (None, None)
                };
                eye.sense(parts, source, cargo, sample[2]);
            }
        }
        for c in &mut self.curtains {
            c.combine(&self.rays, parts, bus);
        }
        if removed {
            if compact {
                self.solver.compact(&self.flags)?
            }
            let mut flags = self.flags.iter();
            self.bodies.retain(|_| !*flags.next().unwrap());
        }
        if changed {
            self.solver.append(&mut self.bodies)?;
            self.revision += 1;
        }
        if repack {
            self.pack()
        }
        Ok(changed)
    }

    pub(super) fn products(&self) -> usize {
        self.bodies.len()
    }

    pub(super) fn production(&self) -> (u32, u64, f64) {
        (self.packed[1] as u32, self.packed[2] as u64, self.packed[3])
    }
    pub(super) fn owns_eye(&self, tag: &str) -> bool {
        self.eye_tags.contains(tag)
    }
    pub(super) fn has_live_product(&self, part: &str) -> bool {
        self.bodies
            .iter()
            .any(|b| b.feed >= self.feeds.len() && self.sources[b.feed].id == part)
    }
    pub(super) fn has_authored(&self, part: &str) -> bool {
        self.sources[self.feeds.len()..]
            .iter()
            .any(|s| s.id == part)
    }
    pub(super) fn authored_ids(&self) -> std::collections::HashSet<String> {
        self.sources
            .iter()
            .skip(self.feeds.len())
            .map(|s| s.id.clone())
            .collect()
    }
    pub(super) fn pin(&mut self, part_id: &str, frozen: bool) -> Result<bool, String> {
        let Some((slot, _)) = self
            .bodies
            .iter()
            .enumerate()
            .find(|(_, b)| b.feed >= self.feeds.len() && self.sources[b.feed].id == part_id)
        else {
            return Ok(false);
        };
        self.pin_slot(slot, frozen)
    }
    pub(super) fn pin_product(&mut self, id: u32, frozen: bool) -> Result<bool, String> {
        let Some(slot) = self
            .bodies
            .iter()
            .position(|b| b.id == id && b.pinned != frozen)
        else {
            return Ok(false);
        };
        self.pin_slot(slot, frozen)
    }
    fn pin_slot(&mut self, slot: usize, frozen: bool) -> Result<bool, String> {
        let body = &mut self.bodies[slot];
        if body.pinned != frozen {
            self.solver.pin(slot, frozen)?;
            body.pinned = frozen;
            self.moved = true;
        }
        Ok(true)
    }
    pub(super) fn active(&self) -> usize {
        if self.moved { self.products() } else { 0 }
    }
    pub(super) fn layout_revision(&self) -> u64 {
        self.revision
    }
    pub(super) fn flow_bodies(&self) -> impl Iterator<Item = crate::breakpoints::Body<'_>> {
        self.bodies.iter().map(|body| {
            let source = &self.sources[body.feed];
            crate::breakpoints::Body {
                id: body.id,
                part: (body.feed >= self.feeds.len()).then_some(source.id.as_str()),
                origin: (body.feed < self.feeds.len()).then_some(source.id.as_str()),
                product: &source.product,
                kind: 0,
                collider: 0,
                pose: body.pose,
                half: source.half,
                held: body.pinned,
                heavy: false,
            }
        })
    }
    pub(super) fn motion_row(&self, index: usize) -> (u32, &[f32; 7]) {
        let body = &self.bodies[index];
        (body.id, &body.pose)
    }
    pub(super) fn conveyor_under(&self, x: f64, z: f64, bottom: f64, tol: f64) -> Option<&str> {
        let mut best: Option<(&str, f64)> = None;
        for deck in &self.devices.decks {
            let ox = x - deck.cx;
            let oz = z - deck.cz;
            let lx = ox * deck.cos - oz * deck.sin;
            let lz = ox * deck.sin + oz * deck.cos;
            if lz.abs() > deck.hz + 1e-6 {
                continue;
            }
            let Some(height) = deck.height(lx) else {
                continue;
            };
            let gap = (bottom - height).abs();
            if gap <= tol && best.is_none_or(|(_, g)| gap < g) {
                best = Some((deck.part.as_str(), gap));
            }
        }
        best.map(|(id, _)| id)
    }

    pub(super) fn conveyor_ids(&self) -> impl Iterator<Item = &str> {
        self.devices.decks.iter().map(|deck| deck.part.as_str())
    }

    pub(super) fn conveyor_speed(&self, part: &str) -> f64 {
        self.devices
            .decks
            .iter()
            .zip(&self.devices.speeds)
            .find_map(|(d, &s)| (d.part == part).then_some(s))
            .unwrap_or(0.)
    }

    pub(super) fn flow_beams(
        &self,
    ) -> impl Iterator<Item = (usize, &str, &str, bool, Option<u32>, [f64; 3])> {
        let point = |r: &Ray| {
            [
                r.origin[0] + r.dir[0] * r.distance,
                r.origin[1] + r.dir[1] * r.distance,
                r.origin[2] + r.dir[2] * r.distance,
            ]
        };
        self.rays
            .iter()
            .map(move |r| {
                (
                    r.part,
                    r.id.as_str(),
                    r.name.as_str(),
                    r.hit,
                    r.cargo,
                    point(r),
                )
            })
            .chain(self.curtains.iter().map(move |bank| {
                let r = &self.rays[bank.nearest];
                (
                    r.part,
                    r.id.as_str(),
                    bank.beam.as_str(),
                    r.hit,
                    r.cargo,
                    point(r),
                )
            }))
    }
    pub(super) fn motion_beams(&self) -> impl Iterator<Item = (&str, &str, f64, [f64; 3], bool)> {
        self.rays
            .iter()
            .map(|r| (r.id.as_str(), r.name.as_str(), r.distance, r.color, r.hit))
            .chain(self.curtains.iter().map(|bank| {
                let r = &self.rays[bank.nearest];
                (
                    r.id.as_str(),
                    bank.beam.as_str(),
                    r.distance,
                    r.color,
                    r.hit,
                )
            }))
    }
    pub(super) fn operable(&self) -> impl Iterator<Item = &str> {
        self.sources
            .iter()
            .take(self.feeds.len())
            .map(|s| s.id.as_str())
            .chain(self.stops.iter().map(|s| s.id.as_str()))
            .chain(self.panels.iter().map(|p| p.id.as_str()))
    }
    pub(super) fn use_part(&mut self, id: &str) -> bool {
        if let Some(stop) = self.stops.iter_mut().find(|s| s.id == id) {
            stop.used = true;
            return true;
        }
        if let Some(panel) = self.panels.iter_mut().find(|p| p.id == id) {
            panel.operate();
            return true;
        }
        if let Some(i) = self
            .sources
            .iter()
            .take(self.feeds.len())
            .position(|s| s.id == id)
        {
            self.schedule.scalar(Group::Line, || geo::line_use(i));
            self.pack();
            return true;
        }
        false
    }
    pub(super) fn motion_layout(&self) -> Value {
        let sources = self.bodies.iter().map(|b| &self.sources[b.feed]);
        json!({
            "ids": self.bodies.iter().map(|b|b.id).collect::<Vec<_>>(),
            "partIds": self.bodies.iter().map(|b|(b.feed>=self.feeds.len()).then_some(&self.sources[b.feed].id)).collect::<Vec<_>>(),
            "shapes":sources.clone().map(|s|&s.shape).collect::<Vec<_>>(),
            "colors":sources.clone().flat_map(|s|s.color).collect::<Vec<_>>(),
            "halfExtents":sources.flat_map(|s|s.half).collect::<Vec<_>>(),
            "shapeRefs": self.refs,
            "kinds": vec![0u8;self.products()],
            "caps": vec![0u8;self.products()],
            "loads":vec![Value::Null;self.products()]
        })
    }

    pub(super) fn cargo_detail(&self) -> Value {
        json!({
            "ids": self.bodies.iter().map(|b|b.id).collect::<Vec<_>>(),
            "velocities":self.bodies.iter().flat_map(|b|b.motion[..3].iter()).collect::<Vec<_>>(),
            "touching":self.touching()
        })
    }

    pub(super) fn hash(&self, tick: u64, parts: &[Part]) -> i32 {
        if self.exited {
            return self.last_hash;
        }
        let mut h = self.solver.hash();
        h = digest(h, &(tick as f64).to_le_bytes());
        h = digest(h, bytemuck::cast_slice(&self.packed[1..]));
        h = digest(h, bytemuck::cast_slice(&self.devices.speeds));
        for stop in &self.stops {
            h = stop.hash(h);
        }
        h = Panel::hash(&self.panels, parts, h, &mut self.panel_state.borrow_mut());
        // Tag order is the declared port order. JS serializes 1.0 as 1.
        let mut buffer = ryu_js::Buffer::new();
        h = digest(h, b"{");
        let mut first = true;
        for output in &self.outputs {
            if output.value.is_null() {
                continue;
            }
            if !first {
                h = digest(h, b",")
            }
            first = false;
            h = digest(h, output.encoded.as_bytes());
            h = digest(h, b":");
            if let Some(n) = output.value.as_f64() {
                h = digest(h, buffer.format(n).as_bytes());
            } else if let Some(value) = output.value.as_bool() {
                h = digest(h, if value { b"true" } else { b"false" });
            } else {
                h = digest(h, output.value.to_string().as_bytes());
            }
        }
        digest(h, b"}") as i32
    }
}

pub(crate) struct GuidedEdit {
    plan: Value,
    authored_specs: HashMap<String, Value>,
    edits: crate::SceneEdits,
    prepared: crate::contact_scene::PreparedEdit,
}

impl GuidedEdit {
    pub(crate) fn commit(mut self, world: &mut World) -> Result<crate::SceneEdits, String> {
        world.finish_guided_transfer(self.plan, self.authored_specs)?;
        self.edits.commit_apply(world, self.prepared)?;
        Ok(self.edits)
    }
}

impl World {
    pub fn guided_steps(&self) -> u64 {
        self.guided
            .as_ref()
            .map_or(self.guided_steps, |g| g.solver.steps)
    }
    pub fn guided_exit(&self) -> bool {
        self.guided.as_ref().is_some_and(|g| g.exited)
    }

    /// Validate a live scene edit before transferring from guided to contact
    /// physics so an unsupported edit leaves the guided world untouched.
    pub fn apply_guided_edit(
        &mut self,
        scene: &Value,
        edit: &Value,
        catalog: &[u8],
    ) -> Result<Option<crate::SceneEdits>, String> {
        let Some(edit) = self.prepare_guided_edit(scene, edit, catalog)? else {
            return Ok(None);
        };
        self.settle_scans()?;
        edit.commit(self).map(Some)
    }

    pub(crate) fn prepare_guided_edit(
        &self,
        scene: &Value,
        edit: &Value,
        catalog: &[u8],
    ) -> Result<Option<GuidedEdit>, String> {
        let Some(g) = &self.guided else {
            return Ok(None);
        };
        let skip = g.authored_ids();
        let Some((mut plan, authored_specs)) =
            crate::contact_scene::compile_for_transfer(catalog, scene, self.hz, &skip)
        else {
            return Ok(None);
        };
        let Some(mut edits) = crate::SceneEdits::new(&mut plan, scene) else {
            return Ok(None);
        };
        let Some(prepared) = edits.prepare_apply(self, edit, catalog)? else {
            return Ok(None);
        };
        Ok(Some(GuidedEdit {
            plan,
            authored_specs,
            edits,
            prepared,
        }))
    }

    /// Switch a compiled guided world to general contact physics in-process.
    pub fn transfer_guided_to_contact(
        &mut self,
        scene: &Value,
        catalog: &[u8],
    ) -> Result<Option<crate::SceneEdits>, String> {
        let Some(g) = &self.guided else {
            return Ok(None);
        };
        let declined = g.exited;
        let skip = g.authored_ids();
        let (scene, layout) = if let Some(source) = &g.transfer {
            source.layout(self.hz, &skip)
        } else {
            (
                scene,
                crate::contact_scene::compile_for_transfer(catalog, scene, self.hz, &skip),
            )
        };
        let Some((mut plan, authored_specs)) = layout else {
            return Ok(None);
        };
        let Some(edits) = crate::SceneEdits::new(&mut plan, scene) else {
            return Ok(None);
        };
        self.finish_guided_transfer(plan, authored_specs)?;
        // The devices, flow observations and drive commands already ran.
        // Complete only the motion that the guided solver declined.
        if declined {
            self.integrate()?;
        }
        Ok(Some(edits))
    }

    fn finish_guided_transfer(
        &mut self,
        mut plan: Value,
        raw_specs: HashMap<String, Value>,
    ) -> Result<(), String> {
        let layout: crate::Layout = serde_json::from_value(plan["layout"].take())
            .map_err(|e| format!("Invalid contact layout: {e}"))?;
        let contact = layout.load()?;
        let mut cargo = crate::Cargo::new(contact.0, &plan["cargo"])?;
        let mut parts = plan["parts"]
            .as_array_mut()
            .ok_or("Missing contact parts")?
            .iter_mut()
            .map(|cfg| {
                Part::bind(
                    &crate::PartLayout::try_from(cfg.take())?,
                    layout.facets.len(),
                    Some(&cargo),
                )
            })
            .collect::<Result<Vec<_>, _>>()?;
        layout.bind_surfaces(&mut parts);
        let mut facets = layout.facets;
        let mut authored_specs = HashMap::with_capacity(raw_specs.len());
        for (id, spec) in raw_specs {
            authored_specs.insert(id, crate::Cargo::parse_spec(spec)?);
        }

        let mut g = self.guided.take().ok_or("Missing guided line")?;
        if g.swapped {
            // On exit the last published frame remains visible. The saved
            // pre-solve rows include this tick's releases and removals.
            std::mem::swap(&mut g.before, &mut g.bodies);
        }
        let old_parts = std::mem::take(&mut self.parts);
        let mut old_frames: HashMap<String, crate::Frame> =
            old_parts.into_iter().map(|p| (p.id, p.frame)).collect();
        for part in &mut parts {
            if let Some(frame) = old_frames.remove(&part.id) {
                part.frame = frame;
            }
        }
        let part_rows: HashMap<String, usize> = parts
            .iter()
            .enumerate()
            .map(|(i, p)| (p.id.clone(), i))
            .collect();

        for (id, signed_speed, encoder) in g.devices.snapshots() {
            let &row = part_rows
                .get(&id)
                .ok_or_else(|| format!("Missing transferred belt {id}"))?;
            let drive = parts[row]
                .drive
                .as_mut()
                .ok_or_else(|| format!("Expected drive on {id}"))?;
            drive.restore(contact.0, &mut facets, signed_speed, encoder)?;
        }

        let n = g
            .schedule
            .command(Group::Line, &mut [], || geo::line_state(0., true));
        let mut state = vec![0.; n];
        g.schedule.resize(&mut state, 0);
        let spawned = state[1] as u32;
        cargo.completions = self
            .cargo
            .completions
            .map(|tally| crate::cargo::Completions {
                count: state[2] as u64,
                seconds: state[3],
                ..tally
            });
        let mut at = 4;
        for i in 0..g.feeds.len() {
            let flags = state[at] as u8;
            let clock = [
                f64::from(flags & 1),
                f64::from((flags >> 1) & 1),
                state[at + 1],
                state[at + 2],
            ];
            cargo.restore_feed(&g.sources[i].id, clock, flags & 4 != 0)?;
            at += 3;
        }
        for sink in &g.sinks {
            let count = state[at];
            let time = state[at + 1];
            at += 2;
            let &row = part_rows
                .get(&sink.id)
                .ok_or_else(|| format!("Missing transferred sink {}", sink.id))?;
            if let crate::Behavior::Device(d) = &mut parts[row].behavior {
                d.restore_sink(count, time)?;
            } else {
                return Err(format!("Expected despawner device on {}", sink.id));
            }
        }

        let layout_revision = g.layout_revision() + 1;
        let has_controls = !g.panels.is_empty();
        for panel in g.panels {
            let (id, device) = panel.into_device();
            if let Some(&row) = part_rows.get(&id) {
                parts[row].behavior = crate::Behavior::Device(Box::new(device));
            }
        }

        let has_stops = !g.stops.is_empty();
        for stop in &g.stops {
            let (id, position, active, used) = stop.snapshot();
            let &row = part_rows
                .get(id)
                .ok_or_else(|| format!("Missing transferred stop {id}"))?;
            let part = &mut parts[row];
            if let crate::Behavior::Device(d) = &mut part.behavior {
                d.restore_motion(position, active, used)?;
            }
            if let Some(rig) = part.rig.as_mut() {
                rig.sync_joints(&part.frame.joints);
            }
        }

        if has_stops || has_controls {
            for part in &mut parts {
                if let Some(rig) = part.rig.as_mut() {
                    rig.drive(contact.0)?;
                    part.sensors.update(rig);
                }
            }
        }

        let mut pins = Vec::new();
        for body in &g.bodies {
            let id = state[at] as u32;
            let born = state[at + 1];
            at += 2;
            if id != body.id {
                return Err(format!(
                    "Cargo order mismatch during transfer ({id} != {})",
                    body.id
                ));
            }
            let born_step = (born * self.hz as f64).round().max(0.) as u64;
            let spec = if body.feed < g.feeds.len() {
                cargo
                    .feed_spec(&g.sources[body.feed].id)
                    .ok_or_else(|| format!("Missing feed spec for {}", g.sources[body.feed].id))?
            } else {
                authored_specs
                    .get(&g.sources[body.feed].id)
                    .cloned()
                    .ok_or_else(|| {
                        format!("Missing authored spec for {}", g.sources[body.feed].id)
                    })?
            };
            cargo.restore_guided_box(body.id, body.pose, body.motion, born_step, spec)?;
            if body.pinned {
                pins.push(body.id);
            }
        }
        cargo.finish_guided_restore(spawned, &pins, layout_revision)?;

        self.guided_steps = g.solver.steps;
        self.guided_frame = true;
        self.contact = Some(contact);
        self.cargo = cargo;
        self.facets = facets;
        self.components = crate::Components::bind(&parts);
        self.parts = parts;
        self.bind_bus();
        self.rewatch_zones();
        Ok(())
    }

    pub(super) fn step_guided(&mut self) -> Result<(), String> {
        let g = self.guided.as_mut().ok_or("Missing guided line")?;
        let dt = 1. / self.hz as f64;
        let now = self.steps as f64 / self.hz as f64;
        if g.exited {
            return Err("Guided line awaits transfer to general contact".into());
        }
        let bus = &mut self.bus;
        bus.begin_step();
        let unattended = self.commands.is_empty()
            && !bus.has_links()
            && self.driven.is_empty()
            && self.plc.is_none();
        if unattended && g.idle {
            self.capture_flow();
            self.steps += 1;
            return Ok(());
        }
        if g.transfer.is_none() && (!g.bodies.is_empty() || !g.feeds.is_empty()) {
            // A scene supplied by the host may need a frozen checkpoint
            // for fallback. Standalone plans complete the step in-process.
            g.last_hash = g.hash(self.steps, &self.parts);
        }
        let layout_changed = g.plan(now, dt, &mut self.parts, bus)?;
        for p in &mut g.panels {
            p.advance(&mut self.parts, dt, bus)?;
        }
        let mut changed = g.devices.advance(&mut self.parts, dt, bus);
        for stop in &mut g.stops {
            changed |= stop.advance(&mut self.parts, dt, bus);
        }
        g.solver.move_stops(&g.stops, dt);
        for output in &mut g.outputs {
            if let Some(value) = output.key.get(&self.parts[output.part].frame.tags) {
                if output.value.is_null() {
                    bus.tag_revision = bus.tag_revision.wrapping_add(1);
                }
                output.value.clone_from(value);
                if output.pin != OPEN {
                    bus.samples[output.pin] = Signal::read(value);
                }
            }
        }
        self.capture_flow();
        let g = self.guided.as_mut().unwrap();
        let start = Instant::now();
        let motion = g
            .solver
            .advance(&mut g.bodies, &g.devices.speeds, dt, changed, false);
        self.physics_time += start.elapsed();
        match motion? {
            Advance::Published => g.moved = true,
            Advance::Settled => g.moved = layout_changed,
            Advance::Transfer => {
                g.exited = true;
                if layout_changed {
                    std::mem::swap(&mut g.before, &mut g.bodies);
                    g.swapped = true;
                }
                return Ok(());
            }
        }
        g.idle = unattended
            && !g.moved
            && !changed
            && g.bodies.is_empty()
            && g.feeds.is_empty()
            && g.stops.is_empty()
            && g.panels.is_empty()
            && !g.devices.counting();
        self.steps += 1;
        Ok(())
    }
}
