//! Flow event tracking (inside, through, dropped, lost, tipped, flicker,
//! stalled, and failed — global and scoped) using the shared oip-flow classifier.
use crate::{Part, World, cargo::Holder, frame::Fields};
use oip_contact::bridge;
use oip_flow::FlowTracker;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

mod message;
use message::{fixed, label, product};

// Positions in FLOW_FACT_KINDS and observation flags from oip-flow.
const INSIDE: u32 = 1 << 0;
const THROUGH: u32 = 1 << 1;
const DROPPED: u32 = 1 << 2;
const LOST: u32 = 1 << 3;
const TIPPED: u32 = 1 << 4;
const FLICKER: u32 = 1 << 5;
const STALLED: u32 = 1 << 6;
const FAILED: u32 = 1 << 7;
const ALL: u32 = INSIDE | THROUGH | DROPPED | LOST | TIPPED | FLICKER | STALLED | FAILED;
const DECK_FLAG: u32 = 1 << 31;
const INSIDE_DEPTH: f64 = 0.005;
const CONFIRM: u32 = 2;
const CANCEL: u32 = 4;
const DROP: u32 = 8;
const TIP: u32 = 16;
const MOVED: u32 = 32;
const LOOK_UP: u32 = 64;
const CHECK_SPEED: u32 = 128;

pub(crate) struct Body<'a> {
    pub id: u32,
    pub kind: u32,
    pub collider: u32,
    pub part: Option<&'a str>,
    pub origin: Option<&'a str>,
    pub product: &'a str,
    pub pose: [f32; 7],
    pub half: [f64; 3],
    pub held: bool,
    pub heavy: bool,
}

struct BeamSample<'a> {
    part: &'a str,
    link: &'a str,
    hit: bool,
    cargo: Option<u32>,
    point: [f64; 3],
    tags: &'a Fields,
}

#[derive(Clone, Copy)]
struct ContactDeck {
    part: usize,
    zone: usize,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
    min_z: f64,
    max_z: f64,
}

#[derive(Clone)]
struct DeckSupport {
    part: String,
    zone: usize,
}

enum Support<'a> {
    #[cfg(test)]
    None,
    Guided(&'a crate::guided::Line),
    Contact {
        parts: &'a [Part],
        decks: Vec<ContactDeck>,
        geometry: Option<(usize, &'a HashMap<u32, String>)>,
    },
}

impl<'a> Support<'a> {
    fn from_contact(world: usize, parts: &'a [Part], mut decks: Vec<ContactDeck>, solids: &'a HashMap<u32, String>) -> Self {
        decks.clear();
        bridge::with_buffers(world, |b| {
            for (i, part) in parts.iter().enumerate() {
                let Some(drive) = &part.drive else {
                    continue;
                };
                for (zone, &body) in drive.bodies().iter().enumerate() {
                    if let Some(aabb) = b.factory.bounds(body) {
                        decks.push(ContactDeck {
                            part: i,
                            zone,
                            min_x: f64::from(aabb.mins.x),
                            max_x: f64::from(aabb.maxs.x),
                            min_y: f64::from(aabb.mins.y),
                            max_y: f64::from(aabb.maxs.y),
                            min_z: f64::from(aabb.mins.z),
                            max_z: f64::from(aabb.maxs.z),
                        });
                    }
                }
            }
        });
        Self::Contact { parts, decks, geometry: Some((world, solids)) }
    }

    fn under(&self, x: f64, z: f64, bottom: f64, tol: f64) -> Option<String> {
        self.deck_under(x, z, bottom, tol).map(|deck| deck.part)
    }

    fn deck_under(&self, x: f64, z: f64, bottom: f64, tol: f64) -> Option<DeckSupport> {
        match self {
            #[cfg(test)]
            Self::None => None,
            Self::Guided(line) => line
                .conveyor_under(x, z, bottom, tol)
                .map(|part| DeckSupport {
                    part: part.to_owned(),
                    zone: 0,
                }),
            Self::Contact { parts, decks, .. } => {
                let mut best: Option<(&ContactDeck, f64)> = None;
                // Adjacent flex decks overlap at the hinges. Prefer the nearer
                // center within one conveyor and keep scene order between parts.
                let distance = |d: &ContactDeck| {
                    let dx = x - (d.min_x + d.max_x) * 0.5;
                    let dz = z - (d.min_z + d.max_z) * 0.5;
                    dx * dx + dz * dz
                };
                for deck in decks {
                    if x < deck.min_x - 1e-6
                        || x > deck.max_x + 1e-6
                        || z < deck.min_z - 1e-6
                        || z > deck.max_z + 1e-6
                        || bottom < deck.min_y - tol
                        || bottom > deck.max_y + tol
                        || parts[deck.part].drive.as_ref().is_some_and(|d| d.outside_belt(x, z))
                    {
                        continue;
                    }
                    let gap = if bottom >= deck.min_y && bottom <= deck.max_y {
                        0.
                    } else {
                        (bottom - deck.max_y).abs()
                    };
                    if gap <= tol && best.is_none_or(|(prev, g)| {
                        (gap, deck.part, distance(deck)) < (g, prev.part, distance(prev))
                    }) {
                        best = Some((deck, gap));
                    }
                }
                best.map(|(d, _)| DeckSupport {
                    part: parts[d.part].id.clone(),
                    zone: d.zone,
                })
            }
        }
    }

    fn touching(&self, body: &Body<'_>, part: &str) -> Vec<String> {
        match self {
            #[cfg(test)]
            Self::None => Vec::new(),
            Self::Guided(line) => line.stall_contacts(&body.pose, body.half),
            Self::Contact { geometry: None, .. } => Vec::new(),
            Self::Contact { parts, geometry: Some((world, solids)), .. } => {
                let decks = parts.iter().find(|p| p.id == part)
                    .and_then(|p| p.drive.as_ref()).map_or(&[][..], |d| d.bodies());
                let mut hits = Vec::new();
                bridge::with_buffers(*world, |b| {
                    b.factory.cargo_contacts(body.collider, 0.005, decks.first().copied(), &mut hits);
                });
                let mut names = hits.iter().filter_map(|h| {
                    let name = solids.get(&h.id)?;
                    let (owner, link) = parse_solid(name);
                    if owner? == part && (link.is_none() || decks.contains(&h.id)) {
                        return None;
                    }
                    Some(name.clone())
                }).collect::<Vec<_>>();
                names.sort_unstable();
                names.dedup();
                names
            }
        }
    }

    fn speed(&self, deck: &DeckSupport) -> f64 {
        match self {
            #[cfg(test)]
            Self::None => 0.,
            Self::Guided(line) => line.conveyor_speed(&deck.part),
            Self::Contact { parts, .. } => parts
                .iter()
                .find(|p| p.id == deck.part)
                .and_then(|p| {
                    p.drive
                        .as_ref()
                        .and_then(|d| d.zone_speed(deck.zone))
                        .or(p.frame.speed)
                })
                .unwrap_or(0.),
        }
    }
}

#[derive(Clone)]
struct State {
    slot: usize,
    kind: u32,
    part: Option<String>,
    origin: Option<String>,
    seen: u64,
    support: Option<Option<DeckSupport>>,
    stalling: Option<String>,
    pending: Option<(f64, Value)>,
}

#[derive(Clone)]
struct StallEpisode {
    id: u32,
    t: f64,
    part: String,
    product: String,
    bodies: HashSet<u32>,
    max_boxes: usize,
    empty_since: Option<f64>,
    fact: Value,
    index: Option<usize>,
}

// Links on a part can clear on different steps. Keep only the Boolean
// columns and share their names across overlapping gap baselines.
#[derive(Clone, Default)]
struct BeamBits {
    keys: std::sync::Arc<[String]>,
    words: Vec<u64>,
}

impl BeamBits {
    fn read(&mut self, tags: &Fields, previous: &Self) {
        let bits = || {
            tags.iter()
                .filter_map(|(key, value)| Some((key, value.as_bool()?)))
        };
        let mut input = bits();
        let keys = &previous.keys;
        if !std::sync::Arc::ptr_eq(&self.keys, keys) {
            // A controller can take over a tag. Clear padding left by a
            // formerly longer row before comparing the final word.
            self.keys.clone_from(keys);
            self.words.clear();
            self.words.resize(keys.len().div_ceil(64), 0);
        }
        for (i, key) in keys.iter().enumerate() {
            let Some((name, value)) = input.next() else {
                return self.rebind(bits());
            };
            if name != key {
                return self.rebind(bits());
            }
            let mask = 1 << (i % 64);
            let word = &mut self.words[i / 64];
            if (*word & mask != 0) != value {
                *word ^= mask;
            }
        }
        if input.next().is_some() {
            self.rebind(bits());
        }
    }

    fn rebind<'a>(&mut self, bits: impl Iterator<Item = (&'a String, bool)>) {
        self.words.clear();
        let mut keys = Vec::new();
        for (i, (name, value)) in bits.enumerate() {
            if i % 64 == 0 {
                self.words.push(0);
            }
            if value {
                self.words[i / 64] |= 1 << (i % 64);
            }
            keys.push(name.clone());
        }
        self.keys = keys.into();
    }

    fn changes(&self, current: &Self, tags: &Fields, out: &mut BTreeSet<String>) {
        let mut note = |key: &String| {
            if !out.contains(key) {
                out.insert(key.clone());
            }
        };
        if std::sync::Arc::ptr_eq(&self.keys, &current.keys) {
            for (i, (a, b)) in self.words.iter().zip(&current.words).enumerate() {
                let mut diff = a ^ b;
                while diff != 0 {
                    note(&self.keys[i * 64 + diff.trailing_zeros() as usize]);
                    diff &= diff - 1;
                }
            }
        } else {
            // A tag may disappear or change type while a beam is clear.
            for (i, key) in self.keys.iter().enumerate() {
                if let Some(now) = tags.get(key).and_then(Value::as_bool)
                    && now != (self.words[i / 64] & (1 << (i % 64)) != 0)
                {
                    note(key);
                }
            }
        }
    }
}

#[derive(Clone, Default)]
struct BeamHistory {
    step: Option<u64>,
    previous: BeamBits,
    current: BeamBits,
}

impl BeamHistory {
    fn observe(&mut self, step: u64, tags: &Fields) {
        if self.step != Some(step) {
            self.step = Some(step);
            std::mem::swap(&mut self.previous, &mut self.current);
            self.current.read(tags, &self.previous);
        }
    }
}

#[derive(Clone)]
struct BeamState {
    blocked: bool,
    last_cargo: Option<u32>,
    clear_at: f64,
    baseline: Option<BeamBits>,
    toggled: BTreeSet<String>,
    last: Option<FlickerRecord>,
}

#[derive(Clone)]
struct FlickerRecord {
    t: f64,
    cargo: Option<u32>,
    gap: f64,
    count: u64,
    tags: BTreeSet<String>,
    index: Option<usize>,
}

#[derive(Clone)]
struct IgnoreRule {
    kind: u32,
    part: Option<String>,
    link: Option<String>,
}

#[derive(Clone)]
struct ThroughRecord {
    t: f64,
    depth: f64,
    count: u64,
    seated: bool,
    part: String,
    link: Option<String>,
    cargo: Option<u32>,
    cargo_name: Option<String>,
    solid_part: Option<String>,
    solid_link: Option<String>,
    index: Option<usize>,
}

#[derive(Clone, Default)]
pub(super) struct Events {
    runtime: FlowTracker,
    names: HashMap<String, String>,
    watched: u32,
    collect: bool,
    decks: Vec<ContactDeck>,
    symbols: HashMap<String, u32>,
    ignored: Vec<IgnoreRule>,
    bodies: HashMap<u32, State>,
    // A frame may close multiple incidents or pause on the first matching one.
    stalls: std::collections::BTreeMap<String, StallEpisode>,
    throughs: std::collections::BTreeMap<String, ThroughRecord>,
    throughs_done: HashMap<String, (ThroughRecord, f64)>,
    driven_bound: bool,
    driven_machines: HashMap<String, u32>,
    beams: HashMap<String, HashMap<String, BeamState>>,
    prev_tags: HashMap<String, BeamHistory>,
    culled: Vec<(u32, [f32; 3], Option<String>, String)>,
    failed: Vec<(String, [f64; 3], String)>,
    next: u64,
    next_rule: usize,
    pending: super::updates::Updates,
    overflow: usize,
}

fn bit(kind: &Value) -> Result<u32, String> {
    match kind.as_str() {
        Some("inside") => Ok(INSIDE),
        Some("through") => Ok(THROUGH),
        Some("dropped") => Ok(DROPPED),
        Some("lost") => Ok(LOST),
        Some("tipped") => Ok(TIPPED),
        Some("flicker") => Ok(FLICKER),
        Some("stalled") => Ok(STALLED),
        Some("failed") => Ok(FAILED),
        _ => Err("Unknown flow event kind".into()),
    }
}

fn parse_solid(name: &str) -> (Option<&str>, Option<&str>) {
    if name == "floor" {
        return (None, None);
    }
    if let Some(body) = name.strip_suffix(')')
        && let Some((part, link)) = body.split_once(" (")
    {
        return (Some(part), Some(link));
    }
    (Some(name), None)
}

fn cargo_kind_name(kind: u32) -> &'static str {
    match kind {
        1 => "pallet",
        2 => "tote",
        3 => "part",
        _ => "box",
    }
}

fn through_message(names: &HashMap<String, String>, rec: &ThroughRecord) -> String {
    let part = label(names, &rec.part);
    let who = if let Some(cargo) = rec.cargo {
        let name = rec.cargo_name.clone().unwrap_or_else(|| format!("cargo {cargo}"));
        format!("the load {part} holds ({name})")
    } else {
        format!("{part} link '{}'", rec.link.as_deref().unwrap_or(""))
    };
    let solid = message::solid(names, rec.solid_part.as_deref(), rec.solid_link.as_deref());
    let times = if rec.count > 1 {
        format!(" ({} times)", rec.count)
    } else {
        String::new()
    };
    let seated = if rec.seated {
        " (one is seated on the other)"
    } else {
        ""
    };
    format!(
        "{who} passed through {solid}, {} mm deep{times}{seated}",
        (rec.depth * 1000.).round() as i64
    )
}

fn round3(v: f64) -> f64 {
    (v * 1000. + 0.5).floor() / 1000.
}

impl Events {
    pub(super) fn note_lost(&mut self, lost: Vec<(u32, [f32; 3], Option<String>, String)>) {
        if self.watched & LOST != 0 {
            self.culled.extend(lost);
        }
    }

    pub(crate) fn note_failed(&mut self, part: &str, pos: [f64; 3], message: String) {
        if self.watched & FAILED != 0 {
            self.failed.push((part.to_owned(), pos, message));
        }
    }

    pub(crate) fn invalidate_driven(&mut self) {
        self.driven_bound = false;
        self.driven_machines.clear();
    }

    fn machine_id(&mut self, part: &str) -> u32 {
        if let Some(&id) = self.driven_machines.get(part) {
            return id;
        }
        let next = self.driven_machines.len() as u32 + 1;
        *self
            .driven_machines
            .entry(part.to_owned())
            .or_insert(next)
    }

    fn drain_failed(&mut self, t: f64, hit: &mut Option<Value>, logs: &mut Vec<Value>) {
        if self.watched & FAILED == 0 || self.failed.is_empty() {
            self.failed.clear();
            return;
        }
        for (part, pos, msg) in std::mem::take(&mut self.failed) {
            self.next += 1;
            let at = pos.map(round3);
            let fact = json!({
                "id": self.next,
                "kind": "failed",
                "t": t,
                "at": at,
                "part": part,
                "message": format!("{}: {msg}", label(&self.names, &part)),
            });
            self.dispatch(FAILED, (Some(&part), None, None), t, fact, hit, logs);
        }
    }

    fn check_inside(
        &mut self,
        world: usize,
        t: f64,
        spawned: Vec<(u32, u32, [f32; 7], u32, String, String)>,
        solids: &HashMap<u32, String>,
        hit: &mut Option<Value>,
        logs: &mut Vec<Value>,
    ) {
        if self.watched & INSIDE == 0 || spawned.is_empty() {
            return;
        }
        let mut seen_bodies = HashSet::new();
        let mut overlaps_by_item = Vec::new();
        bridge::with_buffers(world, |b| {
            let mut hits = Vec::new();
            for (id, body, pose, kind, product, origin) in spawned {
                if !seen_bodies.insert(body) {
                    continue;
                }
                b.factory.cargo_contacts(body, INSIDE_DEPTH as f32, None, &mut hits);
                let mut deepest: HashMap<&str, f64> = HashMap::new();
                for h in &hits {
                    let Some(name) = solids.get(&h.id) else {
                        continue;
                    };
                    let depth = -f64::from(h.distance);
                    if depth <= INSIDE_DEPTH {
                        continue;
                    }
                    deepest
                        .entry(name.as_str())
                        .and_modify(|d| {
                            if depth > *d {
                                *d = depth;
                            }
                        })
                        .or_insert(depth);
                }
                if !deepest.is_empty() {
                    let mut list: Vec<(String, f64)> = deepest
                        .into_iter()
                        .map(|(k, v)| (k.to_owned(), v))
                        .collect();
                    list.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
                    overlaps_by_item.push((id, pose, kind, product, origin, list));
                }
            }
        });
        for (id, pose, kind, product, origin, sorted) in overlaps_by_item {
            let named: Vec<String> = sorted
                .iter()
                .map(|(name, depth)| {
                    let (part, link) = parse_solid(name);
                    let label = message::solid(&self.names, part, link);
                    format!("{label} ({} mm)", (depth * 1000.).round() as i64)
                })
                .collect();
            let against: Vec<Value> = sorted.iter().map(|(n, _)| n.clone().into()).collect();
            let at = [pose[0] as f64, pose[1] as f64, pose[2] as f64].map(round3);
            self.next += 1;
            let fact = json!({
                "id": self.next,
                "kind": "inside",
                "t": t,
                "at": at,
                "cargo": id,
                "part": origin,
                "depth": round3(sorted[0].1),
                "against": against,
                "message": format!(
                    "{} {id} started inside {} when {} spawned it",
                    cargo_kind_name(kind),
                    named.join(", "),
                    label(&self.names, &origin)
                ),
            });
            self.dispatch(
                INSIDE,
                (Some(&origin), None, Some(&product)),
                t,
                fact,
                hit,
                logs,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn check_through(
        &mut self,
        world: usize,
        t: f64,
        parts: &[Part],
        cargo: &crate::cargo::Cargo,
        parents: &HashMap<String, String>,
        hit: &mut Option<Value>,
        logs: &mut Vec<Value>,
    ) {
        if self.watched & THROUGH == 0 {
            return;
        }
        if !self.driven_bound {
            self.driven_machines.clear();
            let mut deck_bodies = HashSet::new();
            let mut convey_links: HashSet<(&str, &str)> = HashSet::new();
            for p in parts {
                self.machine_id(&p.id);
                if let Some(drive) = &p.drive {
                    for &body in drive.bodies() {
                        deck_bodies.insert(body);
                    }
                }
                if let Some(rig) = &p.rig {
                    for (_, link, _) in rig.driven_links() {
                        if rig.conveys_link(link) {
                            convey_links.insert((&p.id, link));
                        }
                    }
                }
            }
            let cargo_bodies: HashSet<u32> = cargo.boxes.iter().map(|b| b.body).collect();
            let mut pairs = Vec::with_capacity(cargo.solids.len() * 2);
            for (&body, name) in &cargo.solids {
                if cargo_bodies.contains(&body) {
                    continue;
                }
                let (part, link) = parse_solid(name);
                let machine = part.map_or(0, |p| self.machine_id(p));
                let is_deck = deck_bodies.contains(&body)
                    || part
                        .zip(link)
                        .is_some_and(|(p, l)| convey_links.contains(&(p, l)));
                pairs.push(body);
                pairs.push(if is_deck { machine | DECK_FLAG } else { machine });
            }
            bridge::with_buffers(world, |b| {
                b.ids.clear();
                b.ids.extend_from_slice(&pairs);
            });
            bridge::driven_bind(world);
            self.driven_bound = true;
        }
        struct Mover<'a> {
            key: u32,
            driver: u32,
            part: &'a str,
            link: Option<&'a str>,
            cargo: Option<u32>,
        }
        let mut movers: Vec<Mover<'_>> = Vec::new();
        for p in parts {
            let Some(rig) = &p.rig else {
                continue;
            };
            if !rig.moved_last() {
                continue;
            }
            let machine = self.machine_id(&p.id);
            for (body, link, crossing) in rig.driven_links() {
                movers.push(Mover {
                    key: body,
                    driver: if crossing { machine | DECK_FLAG } else { machine },
                    part: &p.id,
                    link: Some(link),
                    cargo: None,
                });
            }
        }
        for b in &cargo.boxes {
            if b.holder != Holder::Grip {
                continue;
            }
            let Some(part) = cargo.grip_part(b.grip_slot) else {
                continue;
            };
            let machine = self.machine_id(part);
            movers.push(Mover {
                key: b.body,
                driver: machine,
                part,
                link: None,
                cargo: Some(b.id),
            });
        }
        let raw_hits = if movers.is_empty() {
            Vec::new()
        } else {
            bridge::with_buffers(world, |b| {
                b.ids.clear();
                b.ids.reserve(movers.len() * 2);
                for m in &movers {
                    b.ids.push(m.key);
                    b.ids.push(m.driver);
                }
            });
            let count = bridge::driven_check(world);
            if count == 0 {
                Vec::new()
            } else {
                bridge::with_buffers(world, |b| b.hits.to_vec()).unwrap_or_default()
            }
        };
        if raw_hits.is_empty() && self.throughs.is_empty() {
            return;
        }
        // Keep the deepest hit per (mover, solid name) in mover order.
        let mut deduped: Vec<(usize, String, f64, [f32; 3])> = Vec::new();
        let mut deepest_idx: HashMap<&str, usize> = HashMap::new();
        let mut prev_req = u32::MAX;
        for h in raw_hits {
            let Some(solid_name) = cargo.solids.get(&h.solid) else {
                continue;
            };
            if h.request != prev_req {
                deepest_idx.clear();
                prev_req = h.request;
            }
            let depth = f64::from(h.depth);
            if let Some(&pos) = deepest_idx.get(solid_name.as_str()) {
                if depth > deduped[pos].2 {
                    deduped[pos].2 = depth;
                }
            } else {
                deepest_idx.insert(solid_name.as_str(), deduped.len());
                deduped.push((h.request as usize, solid_name.clone(), depth, h.position));
            }
        }
        let mut seen = HashSet::new();
        for (req_idx, solid, depth, pos) in deduped {
            let m = &movers[req_idx];
            let key = format!(
                "{}|{}|{}|{solid}",
                m.part,
                m.link.unwrap_or(""),
                m.cargo.map_or_else(String::new, |c| c.to_string())
            );
            seen.insert(key.clone());
            let open_depth = self.throughs.get(&key).map_or(f64::NAN, |r| r.depth);
            let since = if open_depth.is_nan() {
                self.throughs_done
                    .get(&key)
                    .map_or(f64::INFINITY, |(_, end)| t - end)
            } else {
                f64::INFINITY
            };
            let action = self.runtime.through(open_depth, depth, since);
            if !open_depth.is_nan() {
                if action == 1
                    && let Some(rec) = self.throughs.get_mut(&key)
                {
                    rec.depth = round3(depth);
                    let msg = through_message(&self.names, rec);
                    if let Some(idx) = rec.index
                        && let Some(existing) = self.pending.get_mut(idx)
                    {
                        existing["depth"] = rec.depth.into();
                        existing["message"] = msg.into();
                    }
                }
                continue;
            }
            if action == 2
                && let Some((mut rec, _)) = self.throughs_done.remove(&key)
            {
                rec.count += 1;
                if round3(depth) > rec.depth {
                    rec.depth = round3(depth);
                }
                let msg = through_message(&self.names, &rec);
                if let Some(idx) = rec.index
                    && let Some(existing) = self.pending.get_mut(idx)
                {
                    existing["count"] = rec.count.into();
                    existing["depth"] = rec.depth.into();
                    existing["message"] = msg.into();
                }
                self.throughs.insert(key, rec);
                continue;
            }
            let (solid_part, solid_link) = parse_solid(&solid);
            let seated = solid_part.is_some_and(|op| {
                parents.get(m.part).map(String::as_str) == Some(op)
                    || parents.get(op).map(String::as_str) == Some(m.part)
            });
            self.next += 1;
            let mut rec = ThroughRecord {
                t,
                depth: round3(depth),
                count: 1,
                seated,
                part: m.part.to_owned(),
                link: m.link.map(str::to_owned),
                cargo: m.cargo,
                cargo_name: m.cargo.and_then(|id| self.bodies.get(&id))
                    .and_then(|b| b.part.as_ref()).and_then(|p| self.names.get(p)).cloned(),
                solid_part: solid_part.map(str::to_owned),
                solid_link: solid_link.map(str::to_owned),
                index: None,
            };
            let at = [pos[0] as f64, pos[1] as f64, pos[2] as f64].map(round3);
            let mut fact = json!({
                "id": self.next,
                "kind": "through",
                "t": t,
                "at": at,
                "part": m.part,
                "against": [solid],
                "depth": rec.depth,
                "message": through_message(&self.names, &rec),
            });
            if let Some(link) = m.link {
                fact["link"] = link.into();
            }
            if let Some(c) = m.cargo {
                self.identify(&mut fact, c, None);
            }
            if seated {
                fact["seated"] = true.into();
            }
            rec.index = self.dispatch(THROUGH, (Some(m.part), m.link, None), t, fact, hit, logs);
            self.throughs.insert(key, rec);
        }
        let ended: Vec<String> = self
            .throughs
            .keys()
            .filter(|k| !seen.contains(*k))
            .cloned()
            .collect();
        for key in ended {
            if let Some(rec) = self.throughs.remove(&key) {
                self.close_incident(rec.index, rec.t, t, false);
                self.throughs_done.insert(key, (rec, t));
            }
        }
    }

    fn intern(&mut self, value: Option<&str>) -> u32 {
        let Some(s) = value.filter(|s| !s.is_empty()) else {
            return 0;
        };
        let next = self.symbols.len() as u32 + 1;
        *self.symbols.entry(s.to_owned()).or_insert(next)
    }

    fn symbol(&self, value: Option<&str>) -> u32 {
        match value {
            None => 0,
            Some(s) => self.symbols.get(s).copied().unwrap_or(u32::MAX),
        }
    }

    fn is_ignored(&self, kind: u32, part: Option<&str>, link: Option<&str>) -> bool {
        self.ignored.iter().any(|rule| {
            rule.kind == kind
                && (rule.part.is_none()
                    || (rule.part.as_deref() == part
                        && (rule.link.is_none() || rule.link.as_deref() == link)))
        })
    }

    fn last_on(&self, slot: usize, support: &Support<'_>) -> Option<String> {
        let mut points = [f32::NAN; 15];
        let at = self.runtime.trail(slot, &mut points) as usize;
        let count = points.len() / 3;
        for i in 0..count {
            let k = ((at + count - i) % count) * 3;
            let x = f64::from(points[k]);
            if x.is_nan() {
                break;
            }
            if let Some(on) = support.under(x, f64::from(points[k + 1]), f64::from(points[k + 2]), 0.5)
            {
                return Some(on);
            }
        }
        let mut row = [0.; 12];
        self.runtime.read(slot, &mut row);
        support.under(row[5], row[6], row[7], 0.5)
    }

    pub(super) fn configure(&mut self, config: &Value) -> Result<(), String> {
        self.watched = 0;
        self.symbols.clear();
        self.ignored.clear();
        for rule in config["ignored"].as_array().into_iter().flatten() {
            let Ok(kind) = bit(&rule["kind"]) else {
                continue;
            };
            let part = rule["part"].as_str().map(str::to_owned);
            let link = rule["link"].as_str().map(str::to_owned);
            self.ignored.push(IgnoreRule { kind, part, link });
        }
        for kind in config["kinds"].as_array().into_iter().flatten() {
            self.watched |= bit(kind)?;
        }
        let stall_seconds = config["stallSeconds"]
            .as_f64()
            .filter(|v| v.is_finite() && *v >= 0.)
            .unwrap_or(oip_flow::STALL_TIME);
        self.runtime.watch_events(self.watched, stall_seconds);
        for rule in config["repeats"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| r["disabled"] != true)
        {
            let kind = bit(&rule["kind"])?;
            let part = rule["part"].as_str();
            let link = rule["link"].as_str();
            let any_link = rule["anyLink"] == true;
            self.watched |= kind;
            let part_id = self.intern(part);
            let link_id = self.intern(link);
            let product = self.intern(rule["productId"].as_str());
            let once = if rule["once"] == true {
                self.next_rule += 1;
                self.next_rule
            } else {
                0
            };
            self.runtime.repeat_event(
                kind,
                part_id,
                link_id,
                any_link,
                product,
                rule["logOnly"] == true,
                once,
            );
        }
        if self.collect {
            self.watched = ALL;
        } else if self.watched == 0 {
            self.bodies.clear();
            self.stalls.clear();
            self.beams.clear();
            self.prev_tags.clear();
            self.culled.clear();
            self.runtime = FlowTracker::default();
            self.next_rule = 0;
        }
        Ok(())
    }

    fn identify(&self, fact: &mut Value, id: u32, part: Option<&str>) {
        fact["cargo"] = id.into();
        if let Some(part) = part.or_else(|| self.bodies.get(&id)?.part.as_deref()) {
            fact["cargoPart"] = part.into();
            if let Some(name) = self.names.get(part).filter(|n| !n.is_empty()) {
                fact["cargoName"] = name.as_str().into();
            }
        }
    }

    fn dispatch(
        &mut self,
        kind: u32,
        scope: (Option<&str>, Option<&str>, Option<&str>),
        t: f64,
        fact: Value,
        hit: &mut Option<Value>,
        logs: &mut Vec<Value>,
    ) -> Option<usize> {
        let (part, link, product) = scope;
        if !self.is_ignored(kind, part, link) {
            let p = self.symbol(part);
            let l = self.symbol(link);
            let prod = self.symbol(product);
            match self.runtime.event_action(kind, p, l, prod, 0, 0., true) {
                1 if hit.is_none() => *hit = Some(fact.clone()),
                2 => logs.push(json!({"time":t,"hit":fact})),
                _ => {}
            }
        }
        self.store(fact)
    }

    fn store(&mut self, fact: Value) -> Option<usize> {
        if self.next <= oip_flow::MAX_FACTS as u64 {
            let idx = self.pending.len();
            self.pending.push(fact);
            Some(idx)
        } else {
            self.overflow += 1;
            None
        }
    }

    fn close_incident(&mut self, index: Option<usize>, start: f64, end: f64, ongoing: bool) {
        if let Some(fact) = index.and_then(|i| self.pending.get_mut(i)) {
            fact["duration"] = round3((end - start).max(0.)).into();
            if ongoing {
                fact["ongoing"] = true.into();
            }
        }
    }

    fn close_stall(&mut self, ep: StallEpisode, t: f64) {
        self.runtime.close_stall(ep.id);
        self.close_incident(ep.index, ep.t, ep.empty_since.unwrap_or(t), ep.empty_since.is_none());
        if let Some(fact) = ep.index.and_then(|i| self.pending.get_mut(i)) {
            fact["message"] = message::stall(&self.names, fact).into();
        }
    }

    fn finish(&mut self, t: f64) {
        for ep in std::mem::take(&mut self.stalls).into_values() {
            self.close_stall(ep, t);
        }
        for rec in std::mem::take(&mut self.throughs).into_values() {
            self.close_incident(rec.index, rec.t, t, true);
        }
        // At the end of a run no later sample can cancel a recent floor contact.
        // Publish in cargo creation order, independent of the hash table seed.
        let mut drops: Vec<_> = self.bodies.iter_mut()
            .filter_map(|(&id, body)| body.pending.take().map(|(_, fact)| (id, fact)))
            .collect();
        drops.sort_unstable_by_key(|(id, _)| *id);
        for (_, mut fact) in drops {
            self.next += 1;
            fact["id"] = self.next.into();
            self.store(fact);
        }
    }

    fn leave_stall(&mut self, body_id: u32, part: &str, t: f64) {
        if let Some(ep) = self.stalls.get_mut(part) {
            ep.bodies.remove(&body_id);
            if ep.bodies.is_empty() && ep.empty_since.is_none() {
                ep.empty_since = Some(t);
            }
        }
    }

    fn join_stall(
        &mut self,
        body: &Body<'_>,
        part: &str,
        from: f64,
        speed: f64,
        touching: Vec<String>,
    ) {
        let [x, y, z] = [body.pose[0] as f64, body.pose[1] as f64, body.pose[2] as f64];
        if let Some(ep) = self.stalls.get_mut(part) {
            ep.bodies.insert(body.id);
            ep.empty_since = None;
            if ep.bodies.len() > ep.max_boxes || !touching.is_empty() {
                ep.max_boxes = ep.max_boxes.max(ep.bodies.len());
                ep.fact["boxes"] = ep.max_boxes.into();
                if !touching.is_empty() {
                    if ep.fact["against"].is_null() {
                        ep.fact["against"] = Value::Array(Vec::new());
                    }
                    let seen = ep.fact["against"].as_array_mut().unwrap();
                    for contact in touching {
                        if !seen.iter().any(|v| v == &contact) {
                            seen.push(contact.into());
                        }
                    }
                }
                ep.fact["message"] = message::stall(&self.names, &ep.fact).into();
                if let Some(idx) = ep.index
                    && let Some(existing) = self.pending.get_mut(idx)
                {
                    existing.clone_from(&ep.fact);
                }
            }
            return;
        }
        self.next += 1;
        let id = self.next as u32;
        let at = [x, y, z].map(round3);
        let mut fact = json!({
            "id": self.next,
            "kind": "stalled",
            "t": from,
            "at": at,
            "part": part,
            "boxes": 1,
            "speed": round3(speed),
        });
        self.identify(&mut fact, body.id, body.part);
        if !touching.is_empty() {
            fact["against"] = json!(touching);
        }
        fact["message"] = message::stall(&self.names, &fact).into();
        let index = if self.next <= oip_flow::MAX_FACTS as u64 {
            let idx = self.pending.len();
            self.pending.push(fact.clone());
            Some(idx)
        } else {
            self.overflow += 1;
            None
        };
        let mut bodies = HashSet::new();
        bodies.insert(body.id);
        self.stalls.insert(
            part.to_owned(),
            StallEpisode {
                id,
                t: from,
                part: part.to_owned(),
                product: body.product.to_owned(),
                bodies,
                max_boxes: 1,
                empty_since: None,
                fact,
                index,
            },
        );
    }

    fn sample<'a>(
        &mut self,
        step: u64,
        hz: u32,
        rows: impl Iterator<Item = Body<'a>>,
        beams: impl Iterator<Item = BeamSample<'a>>,
        support: &Support<'a>,
        logs: &mut Vec<Value>,
    ) -> Option<Value> {
        let t = step as f64 / hz as f64;
        self.runtime.begin(t, t - step.saturating_sub(1) as f64 / hz as f64);
        let mut hit = None;
        if self.watched & (DROPPED | TIPPED | LOST | STALLED) != 0 {
            let lost = std::mem::take(&mut self.culled);
            for (id, pos, part_id, product) in lost {
                let mut height = None;
                let mut over = None;
                let mut origin = None;
                let mut kind = None;
                if let Some(st) = self.bodies.remove(&id) {
                    over = self.last_on(st.slot, support);
                    origin = st.origin;
                    kind = Some(st.kind);
                    if let Some(ref stall_part) = st.stalling {
                        self.leave_stall(id, stall_part, t);
                    }
                    let mut row = [0.; 12];
                    self.runtime.read(st.slot, &mut row);
                    if row[7] > oip_flow::ELEVATED {
                        height = Some(round3(row[7]));
                    }
                    self.runtime.remove_body(st.slot);
                }
                self.next += 1;
                let at = [pos[0] as f64, pos[1] as f64, pos[2] as f64].map(round3);
                let who = message::product(&self.names, id, part_id.as_deref(), kind);
                let where_from = if let Some(deck) = &over {
                    format!(", last over {}", label(&self.names, deck))
                } else if let Some(source) = &origin {
                    format!(", from {}", label(&self.names, source))
                } else {
                    String::new()
                };
                let over = over.or(origin);
                let mut fact = json!({
                    "id": self.next,
                    "kind": "lost",
                    "t": t,
                    "at": at,
                    "message": format!("{who} fell off the world (below the ground) at x {} z {}{where_from}",
                        fixed(pos[0].into(), 2), fixed(pos[2].into(), 2)),
                });
                self.identify(&mut fact, id, part_id.as_deref());
                if let Some(ref p) = over {
                    fact["part"] = p.clone().into();
                }
                if let Some(from) = height {
                    fact["from"] = from.into();
                }
                self.dispatch(
                    LOST,
                    (over.as_deref(), None, Some(&product)),
                    t,
                    fact,
                    &mut hit,
                    logs,
                );
            }
            let watch_stalls = self.watched & STALLED != 0;
            for body in rows {
                let [x, y, z, qx, qy, qz, qw] = body.pose.map(f64::from);
                let [hx, hy, hz] = body.half;
                let (slot_arg, pending_t, support_arg) = match self.bodies.get(&body.id) {
                    None => (-1, f64::NAN, 0),
                    Some(s) => (
                        s.slot as i32,
                        s.pending.as_ref().map_or(f64::NAN, |p| p.0),
                        if !watch_stalls {
                            0
                        } else {
                            match &s.support {
                                None => -1,
                                Some(None) => 0,
                                Some(Some(_)) => 1,
                            }
                        },
                    ),
                };
                let flags = self.runtime.observe(
                    slot_arg,
                    x,
                    y,
                    z,
                    qx,
                    qy,
                    qz,
                    qw,
                    hx,
                    hy,
                    hz,
                    body.held,
                    body.heavy,
                    pending_t,
                    support_arg,
                );
                if slot_arg < 0 {
                    self.bodies.insert(
                        body.id,
                        State {
                            slot: flags as usize,
                            kind: body.kind,
                            part: body.part.map(str::to_owned),
                            origin: body.origin.map(str::to_owned),
                            seen: step,
                            support: None,
                            stalling: None,
                            pending: None,
                        },
                    );
                    continue;
                }
                let slot = {
                    let s = self.bodies.get_mut(&body.id).unwrap();
                    s.seen = step;
                    s.slot
                };
                if flags & (CONFIRM | CANCEL | DROP | TIP) != 0 {
                    let mut row = [0.; 12];
                    self.runtime.read(slot, &mut row);
                    let at = [x, y, z].map(round3);
                    let dropped = if flags & (CONFIRM | CANCEL) != 0 {
                        self.bodies.get_mut(&body.id).unwrap().pending.take()
                    } else {
                        None
                    };
                    if flags & DROP != 0 && self.watched & DROPPED != 0 {
                        let over = self.last_on(slot, support);
                        let origin = self.bodies[&body.id].origin.as_deref();
                        let where_from = if let Some(deck) = &over {
                            format!(", last on {}", label(&self.names, deck))
                        } else if let Some(source) = origin {
                            format!(", from {} (over no conveyor)", label(&self.names, source))
                        } else {
                            String::new()
                        };
                        let who = product(&self.names, body.id, body.part, Some(body.kind));
                        let mut fact = json!({"kind":"dropped","t":t,"at":at,"from":round3(row[7]),"product":body.product,
                            "message": format!("{who} fell to the floor at x {} z {} from {} m{where_from}",
                                fixed(x, 2), fixed(z, 2), fixed(row[7], 2))});
                        self.identify(&mut fact, body.id, body.part);
                        if let Some(p) = over.as_deref().or(origin) {
                            fact["part"] = p.into();
                        }
                        self.bodies.get_mut(&body.id).unwrap().pending = Some((t, fact));
                    }
                    let tipped = if flags & TIP != 0 && self.watched & TIPPED != 0 {
                        // A tip belongs to the current deck, even during a fall.
                        // Only a drop follows the trail back to the last support.
                        let over = support.under(x, z, row[3], 0.5);
                        let on = over.as_ref().map(|deck| format!(" on {}", label(&self.names, deck))).unwrap_or_default();
                        let who = product(&self.names, body.id, body.part, Some(body.kind));
                        let mut fact = json!({"kind":"tipped","t":t,"at":at,"angle":row[4].clamp(-1.,1.).acos().to_degrees().round(),
                            "product":body.product, "message":format!("{who} tipped past {} degrees at x {} z {}{on}",
                                oip_flow::TIP_DEG, fixed(x, 2), fixed(z, 2))});
                        self.identify(&mut fact, body.id, body.part);
                        if let Some(p) = over.as_deref().or(self.bodies[&body.id].origin.as_deref()) {
                            fact["part"] = p.into();
                        }
                        Some(fact)
                    } else {
                        None
                    };
                    let confirmed = dropped
                        .filter(|_| flags & CONFIRM != 0)
                        .map(|(_, fact)| fact);
                    for (kind, fact) in [(DROPPED, confirmed), (TIPPED, tipped)] {
                        let Some(mut fact) = fact else {
                            continue;
                        };
                        self.next += 1;
                        fact["id"] = self.next.into();
                        let part = fact["part"].as_str().map(str::to_owned);
                        self.dispatch(
                            kind,
                            (part.as_deref(), None, Some(body.product)),
                            t,
                            fact,
                            &mut hit,
                            logs,
                        );
                    }
                }
                if watch_stalls {
                    if flags & MOVED != 0 {
                        let prev_stall = {
                            let s = self.bodies.get_mut(&body.id).unwrap();
                            s.support = None;
                            s.stalling.take()
                        };
                        if let Some(part) = prev_stall {
                            self.leave_stall(body.id, &part, t);
                        }
                    } else if flags & CHECK_SPEED != 0 {
                        if flags & LOOK_UP != 0 {
                            let mut row = [0.; 12];
                            self.runtime.read(slot, &mut row);
                            let on = support.deck_under(x, z, row[3], oip_flow::SUPPORT_TOL);
                            self.bodies.get_mut(&body.id).unwrap().support = Some(on);
                        }
                        let on_deck = self
                            .bodies
                            .get(&body.id)
                            .and_then(|s| s.support.as_ref().and_then(Option::as_ref));
                        if let Some(deck) = on_deck {
                            let speed = support.speed(deck);
                            let from = self.runtime.stall(slot, speed != 0.);
                            let stalling_now =
                                self.bodies.get(&body.id).unwrap().stalling.is_some();
                            if speed == 0. && stalling_now {
                                let prev = self.bodies.get_mut(&body.id).unwrap().stalling.take();
                                if let Some(p) = prev {
                                    self.leave_stall(body.id, &p, t);
                                }
                            } else if !stalling_now && !from.is_nan() {
                                let part = deck.part.clone();
                                let touching = support.touching(&body, &part);
                                self.join_stall(&body, &part, from, speed, touching);
                                self.bodies.get_mut(&body.id).unwrap().stalling = Some(part);
                            }
                        }
                    }
                }
            }
            let gone: Vec<(u32, usize, Option<String>)> = self
                .bodies
                .iter()
                .filter(|(_, s)| s.seen != step)
                .map(|(&id, s)| (id, s.slot, s.stalling.clone()))
                .collect();
            for (id, slot, stalling) in gone {
                if let Some(part) = stalling {
                    self.leave_stall(id, &part, t);
                }
                self.runtime.remove_body(slot);
                self.bodies.remove(&id);
            }
            if watch_stalls && !self.stalls.is_empty() {
                let closed: Vec<String> = self
                    .stalls
                    .iter()
                    .filter_map(|(k, ep)| {
                        ep.empty_since
                            .filter(|&since| t - since >= oip_flow::STALL_MERGE_GAP)
                            .map(|_| k.clone())
                    })
                    .collect();
                for k in closed {
                    if let Some(ep) = self.stalls.remove(&k) {
                        self.close_stall(ep, t);
                    }
                }
                for ep in self.stalls.values() {
                    if ep.bodies.is_empty() || self.is_ignored(STALLED, Some(&ep.part), None) {
                        continue;
                    }
                    let p = self.symbol(Some(&ep.part));
                    let prod = self.symbol(Some(&ep.product));
                    match self.runtime.event_action(STALLED, p, 0, prod, ep.id, t - ep.t, true) {
                        1 if hit.is_none() => hit = Some(ep.fact.clone()),
                        2 => logs.push(json!({"time":t,"hit":ep.fact})),
                        _ => {}
                    }
                }
            }
        }
        if self.watched & FLICKER != 0 {
            for sample in beams {
                if !self.beams.contains_key(sample.part) {
                    self.beams.insert(sample.part.into(), HashMap::new());
                    self.prev_tags
                        .insert(sample.part.into(), BeamHistory::default());
                }
                let history = self.prev_tags.get_mut(sample.part).unwrap();
                history.observe(step, sample.tags);
                let links = self.beams.get_mut(sample.part).unwrap();
                let Some(s) = links.get_mut(sample.link) else {
                    links.insert(
                        sample.link.into(),
                        BeamState {
                            blocked: sample.hit,
                            last_cargo: sample.cargo,
                            clear_at: t,
                            baseline: None,
                            toggled: BTreeSet::new(),
                            last: None,
                        },
                    );
                    continue;
                };
                let gap = t - s.clear_at;
                let since = s
                    .last
                    .as_ref()
                    .filter(|last| sample.cargo == last.cargo)
                    .map_or(f64::INFINITY, |last| t - last.t);
                let action = self.runtime.beam(
                    s.blocked,
                    sample.hit,
                    s.baseline.is_some(),
                    sample.cargo == s.last_cargo,
                    gap,
                    since,
                );
                s.blocked = sample.hit;
                if sample.hit {
                    s.last_cargo = sample.cargo;
                }
                if action == 0 {
                    continue;
                }
                if action == 1 {
                    s.clear_at = t;
                    s.baseline = Some(history.previous.clone());
                    s.toggled.clear();
                }
                if action != 3
                    && let Some(base) = &s.baseline
                {
                    base.changes(&history.current, sample.tags, &mut s.toggled);
                }
                if action == 1 || action == 2 {
                    continue;
                }
                s.baseline = None;
                let toggled = std::mem::take(&mut s.toggled);
                if action == 5
                    && let Some(last) = &mut s.last
                {
                    last.count += 1;
                    last.gap = last.gap.max(round3(gap));
                    last.t = t;
                    let before = last.tags.len();
                    last.tags.extend(toggled);
                    if let Some(idx) = last.index
                        && let Some(existing) = self.pending.get_mut(idx)
                    {
                        existing["count"] = last.count.into();
                        existing["gap"] = last.gap.into();
                        existing["t"] = t.into();
                        if last.tags.len() != before {
                            existing["tags"] =
                                Value::Array(last.tags.iter().cloned().map(Into::into).collect());
                        }
                        existing["message"] = message::flicker(&self.names, &self.bodies, existing).into();
                    }
                } else if action == 4 || action == 5 {
                    self.next += 1;
                    let g = round3(gap);
                    let at = sample.point.map(round3);
                    let mut fact = json!({
                        "id": self.next,
                        "kind": "flicker",
                        "t": t,
                        "at": at,
                        "part": sample.part,
                        "link": sample.link,
                        "gap": g,
                    });
                    if let Some(cargo) = sample.cargo {
                        self.identify(&mut fact, cargo, None);
                    }
                    if !toggled.is_empty() {
                        fact["tags"] =
                            Value::Array(toggled.iter().cloned().map(Into::into).collect());
                    }
                    fact["message"] = message::flicker(&self.names, &self.bodies, &fact).into();
                    let stored = self.dispatch(
                        FLICKER,
                        (Some(sample.part), Some(sample.link), None),
                        t,
                        fact,
                        &mut hit,
                        logs,
                    );
                    let state = self
                        .beams
                        .get_mut(sample.part)
                        .unwrap()
                        .get_mut(sample.link)
                        .unwrap();
                    state.last = Some(FlickerRecord {
                        t,
                        cargo: sample.cargo,
                        gap: g,
                        count: 1,
                        tags: toggled,
                        index: stored,
                    });
                }
            }
        }
        hit
    }
}

impl World {
    pub(crate) fn event_names(&mut self) -> &mut HashMap<String, String> {
        &mut self.monitors.events.names
    }

    /// A live session reports all facts. Only configured rules can pause it.
    pub(crate) fn collect_flow_facts(&mut self) {
        self.monitors.events.collect = true;
        self.monitors.events.watched = ALL;
    }

    /// Observe the same poses as the sensors with this tick's conveyor speeds.
    /// A breakpoint pauses at the next completed physics boundary.
    pub(crate) fn capture_flow(&mut self) {
        self.monitors.event_hit = self.check_events();
    }

    fn check_events(&mut self) -> Option<Value> {
        let spawned = std::mem::take(&mut self.cargo.spawned);
        if self.monitors.events.watched == 0 {
            self.monitors.events.failed.clear();
            return None;
        }
        let contact = self.contact.as_ref().map(|c| c.0);
        let t = self.steps as f64 / self.hz as f64;
        let m = &mut self.monitors;
        let mut hit = if let Some(line) = &self.guided {
            let parts = &self.parts;
            let beams = line
                .flow_beams()
                .map(|(idx, part, link, hit, cargo, point)| BeamSample {
                    part,
                    link,
                    hit,
                    cargo,
                    point,
                    tags: &parts[idx].frame.tags,
                });
            let support = Support::Guided(line);
            m.events.sample(
                self.steps,
                self.hz,
                line.flow_bodies(),
                beams,
                &support,
                &mut m.logs,
            )
        } else {
            let rows = self.cargo.boxes.iter().map(|b| Body {
                id: b.id,
                part: b.spec.part_id.as_deref(),
                origin: b.spec.origin.as_deref(),
                product: &b.spec.product,
                kind: b.spec.kind,
                collider: b.body,
                pose: b.pose,
                half: b.half,
                held: b.holder != Holder::Loose,
                heavy: b.spec.caps & 2 != 0,
            });
            let beams = self.components.beams.iter().flat_map(|&i| {
                let p = &self.parts[i];
                p.sensors
                    .flow_beams()
                    .map(move |(link, hit, cargo, point)| BeamSample {
                        part: &p.id,
                        link,
                        hit,
                        cargo,
                        point,
                        tags: &p.frame.tags,
                    })
            });
            let contact_id = contact.expect("a contact layout");
            let support = Support::from_contact(
                contact_id,
                &self.parts,
                std::mem::take(&mut m.events.decks),
                &self.cargo.solids,
            );
            let mut hit = m.events.sample(
                self.steps,
                self.hz,
                rows,
                beams,
                &support,
                &mut m.logs,
            );
            if let Support::Contact { decks, .. } = support {
                m.events.decks = decks;
            }
            m.events.check_inside(
                contact_id,
                t,
                spawned,
                &self.cargo.solids,
                &mut hit,
                &mut m.logs,
            );
            m.events.check_through(
                contact_id,
                t,
                &self.parts,
                &self.cargo,
                &self.parents,
                &mut hit,
                &mut m.logs,
            );
            hit
        };
        m.events.drain_failed(t, &mut hit, &mut m.logs);
        hit
    }

    /// Finalize a completed run. Pause, seek and solver transfer are resumable.
    pub(crate) fn finish_flow(&mut self) -> bool {
        let events = &mut self.monitors.events;
        let before = events.overflow;
        events.finish(self.steps as f64 / self.hz as f64);
        events.pending.changed() || events.overflow > before
    }

    /// Every event of the run so far, whether or not it was drained.
    pub(crate) fn events(&self) -> &[Value] {
        self.monitors.events.pending.all()
    }

    pub fn drain_events(&mut self) -> (Vec<Value>, usize) {
        (
            self.monitors.events.pending.drain(),
            self.monitors.events.overflow,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observing_events_keeps_history_when_the_last_breakpoint_is_removed() {
        let mut events = Events {
            collect: true,
            watched: ALL,
            ..Events::default()
        };
        let tick = |events: &mut Events, i, y| {
            let body = Body {
                id: 5,
                part: None,
                origin: None,
                product: "box",
                kind: 0,
                collider: 0,
                pose: [0., y, 0., 0., 0., 0., 1.],
                half: [0.1; 3],
                held: false,
                heavy: false,
            };
            events.sample(
                i,
                60,
                std::iter::once(body),
                std::iter::empty(),
                &Support::None,
                &mut Vec::new(),
            )
        };
        assert!(tick(&mut events, 1, 1.).is_none());
        events.configure(&json!({"kinds":["tipped"]})).unwrap();
        assert!(tick(&mut events, 2, 0.1).is_none());
        events.configure(&json!({"kinds":[]})).unwrap();
        assert!(tick(&mut events, 18, 0.1).is_none());
        let facts = events.pending.drain();
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0]["kind"], "dropped");
    }

    #[test]
    fn pauses_on_tip_and_only_reports_a_confirmed_drop() {
        let mut events = Events::default();
        events
            .configure(&json!({"kinds":["dropped","tipped"]}))
            .unwrap();
        events.names.insert("carton".into(), "Case 2".into());
        let body = |y, q| Body {
            id: 5,
            part: Some("carton"),
            origin: Some("feed"),
            product: "box",
            kind: 0,
            collider: 0,
            pose: [0., y, 0., q, 0., 0., 1. - q],
            half: [0.1; 3],
            held: false,
            heavy: false,
        };
        let mut tick = |i, y, q| {
            events.sample(
                i,
                60,
                std::iter::once(body(y, q)),
                std::iter::empty(),
                &Support::None,
                &mut Vec::new(),
            )
        };
        assert!(tick(1, 1., 0.).is_none());
        let tipped = tick(2, 1., 1.).unwrap();
        assert_eq!(tipped["kind"], "tipped");
        assert_eq!(tipped["part"], "feed");
        assert!(tick(3, 0.1, 1.).is_none());
        assert!(tick(17, 0.1, 1.).is_none());
        let dropped = tick(18, 0.1, 1.).unwrap();
        assert_eq!(dropped["kind"], "dropped");
        assert_eq!(dropped["part"], "feed");
        assert_eq!(dropped["cargoPart"], "carton");
        assert_eq!(dropped["cargoName"], "Case 2");
        assert!(dropped["message"].as_str().unwrap().starts_with("Case 2 fell"));
    }

    #[test]
    fn global_ignore_suppresses_pause_while_retaining_event_record() {
        let mut events = Events::default();
        events
            .configure(&json!({
                "kinds": ["tipped"],
                "ignored": [{"kind": "tipped"}]
            }))
            .unwrap();
        let body = |q| Body {
            id: 9,
            part: None,
            origin: None,
            product: "box",
            kind: 0,
            collider: 0,
            pose: [0., 1., 0., q, 0., 0., 1. - q],
            half: [0.1; 3],
            held: false,
            heavy: false,
        };
        assert!(
            events
                .sample(
                    1,
                    60,
                    std::iter::once(body(0.)),
                    std::iter::empty(),
                    &Support::None,
                    &mut Vec::new(),
                )
                .is_none()
        );
        assert!(
            events
                .sample(
                    2,
                    60,
                    std::iter::once(body(1.)),
                    std::iter::empty(),
                    &Support::None,
                    &mut Vec::new(),
                )
                .is_none()
        );
        assert_eq!(events.pending.len(), 1);
        assert_eq!(events.pending[0]["kind"], "tipped");
    }

    #[test]
    fn scoped_flicker_rules_and_lost_events_match_scope() {
        let mut events = Events::default();
        events
            .configure(&json!({
                "kinds": ["lost"],
                "repeats": [
                    {"kind": "flicker", "part": "eye1", "link": "lens", "logOnly": true}
                ],
                "ignored": [
                    {"kind": "flicker", "part": "eye2"}
                ]
            }))
            .unwrap();
        let mut logs = Vec::new();
        let mut tags_on = Fields::new();
        tags_on.insert("S1".into(), true.into());
        let mut tags_off = Fields::new();
        tags_off.insert("S1".into(), false.into());
        let beam = |hit, tags| {
            [
                BeamSample {
                    part: "eye1",
                    link: "lens",
                    hit,
                    cargo: hit.then_some(7),
                    point: [1., 2., 3.],
                    tags,
                },
                BeamSample {
                    part: "eye2",
                    link: "lens",
                    hit,
                    cargo: hit.then_some(7),
                    point: [4., 5., 6.],
                    tags,
                },
            ]
        };
        assert!(
            events
                .sample(
                    1,
                    60,
                    std::iter::empty(),
                    beam(true, &tags_on).into_iter(),
                    &Support::None,
                    &mut logs,
                )
                .is_none()
        );
        assert!(
            events
                .sample(
                    2,
                    60,
                    std::iter::empty(),
                    beam(false, &tags_off).into_iter(),
                    &Support::None,
                    &mut logs,
                )
                .is_none()
        );
        assert!(
            events
                .sample(
                    3,
                    60,
                    std::iter::empty(),
                    beam(true, &tags_on).into_iter(),
                    &Support::None,
                    &mut logs,
                )
                .is_none()
        );
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0]["hit"]["kind"], "flicker");
        assert_eq!(logs[0]["hit"]["part"], "eye1");
        assert_eq!(logs[0]["hit"]["tags"], json!(["S1"]));
        assert_eq!(
            logs[0]["hit"]["message"],
            "'eye1' beam 'lens' read clear for 17 ms between two blocked periods by cargo 7; S1 toggled"
        );

        events.note_lost(vec![(7, [1., -6., 2.], None, "box".into())]);
        let hit = events
            .sample(
                4,
                60,
                std::iter::empty(),
                std::iter::empty(),
                &Support::None,
                &mut logs,
            )
            .unwrap();
        assert_eq!(hit["kind"], "lost");
        assert_eq!(hit["cargo"], 7);
    }

    #[test]
    fn flex_stalls_follow_the_supporting_zone_across_stops_and_restarts() {
        let mut part = Part::new(json!({
            "id":"flex", "kind":"passive", "pos":[0,0,0], "fwd":[1,0,0],
            "motor":{"kind":"flex","speed":0.75,"accumulate":true,"release":"Release"},
            "slots":vec![Vec::<usize>::new(); 16], "bodies":[]
        }), 0).unwrap();
        let mut bus = crate::bus::Bus::default();
        let mut driven = crate::Tags::new();
        driven.insert("Release".into(), false.into());
        part.drive.as_mut().unwrap().bind_bus(&mut bus, &driven);
        let mut events = Events::default();
        events.configure(&json!({"kinds":["stalled"],"stallSeconds":1})).unwrap();
        let deck = |zone, x: f64| ContactDeck {
            part: 0, zone, min_x: x - 0.56, max_x: x + 0.56,
            min_y: 0.7, max_y: 0.8, min_z: -1., max_z: 1.,
        };
        // Both centers sit in the overlap. Only the outgoing deck stops.
        let cargo = |id, x| Body {
            id, pose: [x, 0.9, 0., 0., 0., 0., 1.], half: [0.03, 0.1, 0.03],
            kind: 0, product: "box", part: None, origin: None,
            collider: 0, held: false, heavy: false,
        };
        for (first, mask) in [(1, 1 << 15), (121, 0), (241, 1 << 15)] {
            part.drive.as_mut().unwrap().tick(
                0, &mut [], 1. / 60., &mut bus, mask, &mut part.frame, None, [0.; 3], &mut vec![],
            ).unwrap();
            assert_eq!(part.frame.speed, Some(0.75));
            let support = Support::Contact {
                parts: std::slice::from_ref(&part),
                decks: vec![deck(14, 0.), deck(15, 1.)],
                geometry: None,
            };
            for step in first..first + 120 {
                events.sample(
                    step, 60, [cargo(1, 0.46), cargo(2, 0.54)].into_iter(),
                    std::iter::empty(), &support, &mut Vec::new(),
                );
                if step == 150 {
                    assert_eq!(events.stalls["flex"].bodies.len(), 1);
                }
            }
            let stall = &events.stalls["flex"];
            assert_eq!(stall.fact["speed"], 0.75);
            assert!(stall.bodies.contains(&1));
            assert_eq!(stall.bodies.contains(&2), mask == 0);
        }
    }

    #[test]
    fn conveyor_scoped_stall_triggers_once_after_threshold_and_respects_ignore() {
        let mut events = Events::default();
        events
            .configure(&json!({
                "kinds": ["stalled"],
                "stallSeconds": 1.0,
                "ignored": [{"kind": "stalled", "part": "conv_ignored"}]
            }))
            .unwrap();
        let mut conv_live = Part::new(json!({"id": "conv_live", "kind": "passive"}), 0).unwrap();
        conv_live.frame.speed = Some(1.0);
        let mut conv_ignored =
            Part::new(json!({"id": "conv_ignored", "kind": "passive"}), 0).unwrap();
        conv_ignored.frame.speed = Some(1.0);
        let parts = [conv_live, conv_ignored];
        let support = Support::Contact {
            parts: &parts,
            geometry: None,
            decks: vec![
                ContactDeck {
                    part: 0,
                    zone: 0,
                    min_x: -1.,
                    max_x: 1.,
                    min_y: 0.7,
                    max_y: 0.8,
                    min_z: -1.,
                    max_z: 1.,
                },
                ContactDeck {
                    part: 1,
                    zone: 0,
                    min_x: 4.,
                    max_x: 6.,
                    min_y: 0.7,
                    max_y: 0.8,
                    min_z: -1.,
                    max_z: 1.,
                },
            ],
        };
        let bodies = [
            Body {
                id: 1,
                part: None,
                origin: None,
                product: "box",
                kind: 0,
                collider: 0,
                pose: [0., 0.9, 0., 0., 0., 0., 1.],
                half: [0.1; 3],
                held: false,
                heavy: false,
            },
            Body {
                id: 2,
                part: None,
                origin: None,
                product: "box",
                kind: 0,
                collider: 0,
                pose: [5., 0.9, 0., 0., 0., 0., 1.],
                half: [0.1; 3],
                held: false,
                heavy: false,
            },
        ];
        let mut hits = Vec::new();
        for step in 1..=120 {
            let rows = bodies.iter().map(|b| Body {
                id: b.id,
                part: b.part,
                origin: b.origin,
                product: b.product,
                kind: b.kind,
                collider: b.collider,
                pose: b.pose,
                half: b.half,
                held: b.held,
                heavy: b.heavy,
            });
            if let Some(h) = events.sample(step, 60, rows, std::iter::empty(), &support, &mut Vec::new())
            {
                hits.push(h);
            }
        }
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["kind"], "stalled");
        assert_eq!(hits[0]["part"], "conv_live");
        assert_eq!(hits[0]["message"], "box 1 sat still on 'conv_live' while it ran (speed 1.00)");
        events.join_stall(&bodies[1], "conv_live", 1., 1., vec!["gate (collider)".into()]);
        let incident = &events.stalls["conv_live"].fact;
        assert_eq!(incident["against"], json!(["gate (collider)"]));
        assert_eq!(
            incident["message"],
            "2 boxes (first box 1) sat still on 'conv_live' while it ran (speed 1.00), against 'gate' link 'collider'"
        );
    }

    #[test]
    fn failed_inside_and_through_rules_dispatch_and_respect_ignore() {
        let mut events = Events::default();
        events
            .configure(&json!({
                "kinds": ["failed", "inside", "through"],
                "stallSeconds": 3.0,
                "ignored": [{"kind": "failed", "part": "robot_ignored"}]
            }))
            .unwrap();
        let mut hit = None;
        let mut logs = Vec::new();
        events.note_failed("robot_ignored", [1., 0., 2.], "missed grip".into());
        events.note_failed("robot_live", [3., 0., 4.], "slot out of reach".into());
        events.drain_failed(0.5, &mut hit, &mut logs);
        assert_eq!(hit.as_ref().unwrap()["kind"], "failed");
        assert_eq!(hit.as_ref().unwrap()["part"], "robot_live");
        assert_eq!(hit.as_ref().unwrap()["message"], "'robot_live': slot out of reach");
        assert_eq!(events.pending.len(), 2);
        assert_eq!(parse_solid("floor"), (None, None));
        assert_eq!(parse_solid("conv1"), (Some("conv1"), None));
        assert_eq!(parse_solid("conv1 (belt)"), (Some("conv1"), Some("belt")));
    }
}
