//! Live edits reuse the running solver, controller and product ownership.
//! Validate every changed definition before removing the first old body.
use super::building::{Building, extent};
use super::{Assembly, HashMap, HashSet, Value, conveyor};
use crate::cargo::{Holder, Placement};
use crate::project::rig::structure;
use crate::{Behavior, Device, Part, World, bridge, read, scratch};
use oip_cargo_geometry::host::{Group, Session, wake_bounds, wake_contacts};
use serde::Deserialize;
use std::sync::Arc;

/// Keyframes hold many copies. Definitions are shared until an edit changes them.
#[derive(Clone)]
pub struct SceneEdits {
    scene: Arc<Vec<Value>>,
    signatures: Arc<HashMap<String, Value>>,
    bodies: HashMap<String, Vec<u32>>,
    catalog: Arc<HashMap<String, Value>>,
    sources: Value,
    floor: u32,
    slab: Option<[u32; 25]>,
}

#[derive(Default)]
struct Connections {
    decks: bool,
    guards: bool,
}

struct Replacement {
    id: String,
    cfg: Option<Value>,
    bodies: Vec<(usize, Vec<u32>, String)>,
    retain: Retain,
}

enum Wire {
    Catalog(Box<Device>),
    Script(Box<Device>),
}

enum PreparedPart {
    Bind(Wire),
    Replace(Replacement),
}

enum Retain {
    Fresh,
    Placement,
    Stroke,
}

fn same_pose(before: &Value, after: &Value) -> bool {
    before["position"] == after["position"]
        && ["rotationY", "rotationX", "rotationZ"].iter().all(|axis| {
            before[*axis].as_f64().unwrap_or_default() == after[*axis].as_f64().unwrap_or_default()
        })
}

fn moved(before: &Value, after: &Value) -> bool {
    before["type"] == "part"
        && after["type"] == "part"
        && before["packageId"] == after["packageId"]
        && before["params"] == after["params"]
}

fn scripted(row: &Value) -> bool {
    row["declaration"].is_object() && !row["declaration"]["controller"].is_object()
}

pub(crate) struct PreparedEdit {
    slab: Option<[u32; 25]>,
    removed: HashSet<String>,
    replacements: Vec<Replacement>,
    wires: HashMap<String, Wire>,
    from_guided: bool,
    discard: Vec<usize>,
    additions: Vec<Placement>,
    patch: Vec<(usize, Value)>,
    full: Option<Vec<Value>>,
    parents: Option<HashMap<String, String>>,
    signatures: HashMap<String, Value>,
    recipes: HashMap<String, Value>,
}

fn supported(row: &Value) -> bool {
    if row["type"] == "building" {
        return true;
    }
    matches!(
        row["packageId"].as_str(),
        Some(
            "oip.bollards"
                | "oip.floor-marking"
                | "oip.guard-rail"
                | "oip.fence"
                | "oip.shape"
                | "oip.rack"
                | "oip.platform"
                | "oip.stairs"
                | "oip.diffuse-sensor"
                | "oip.laser-sensor"
                | "oip.color-sensor"
                | "oip.barcode-scanner"
                | "oip.light-curtain"
                | "oip.stack-light"
                | "oip.push-button"
                | "oip.blade-stop"
                | "oip.safety-gate"
                | "oip.diverter"
                | "oip.vision-camera"
                | "oip.despawner"
        )
    ) && row["type"] == "part"
}

fn decoration(row: &Value) -> bool {
    matches!(row["type"].as_str(), Some("annotation" | "group"))
}

fn passive(recipe: &Value) -> bool {
    recipe["cargo"]["stock"]
        .as_array()
        .is_some_and(|items| items.len() == 1 && items[0]["spec"]["owned"] == false)
}

/// A guided transfer materializes the same live rows in the same order.
/// Ambiguous ownership, attachments and assembly changes need a full reconciliation.
fn discard_rows(world: &World, owners: &HashSet<&str>) -> Option<Vec<usize>> {
    if owners.is_empty() {
        return Some(Vec::new());
    }
    let mut rows = Vec::with_capacity(owners.len());
    let mut seen = HashSet::new();
    let mut select = |row, id: &str, free: bool| {
        if let Some(&owner) = owners.get(id) {
            if !free || !seen.insert(owner) {
                return None;
            }
            rows.push(row);
        }
        Some(())
    };
    if let Some(line) = &world.guided {
        for (i, item) in line.flow_bodies().enumerate() {
            if let Some(id) = item.part {
                select(i, id, !item.held)?;
            }
        }
    } else {
        for (i, item) in world.cargo.boxes.iter().enumerate() {
            if let Some(id) = item.spec.part_id.as_deref() {
                select(
                    i,
                    id,
                    !item.spec.owned
                        && item.anchor == 0
                        && item.holder == Holder::Loose
                        && item.unit_id.is_none()
                        && item.load.is_none(),
                )?;
            }
        }
    }
    (rows.len() == owners.len()).then_some(rows)
}

/// A tree edit alone must preserve live motors, cargo and PLC feedback.
fn same_binding(old: &Value, new: &Value) -> bool {
    if old == new || (decoration(old) && decoration(new)) {
        return true;
    }
    if old["type"] == "building" && new["type"] == "building" {
        return ["position", "rotationX", "rotationY", "rotationZ"]
            .iter()
            .all(|k| old[*k] == new[*k])
            && [
                "lengthSections",
                "widthSections",
                "heightSections",
                "columnSpacing",
                "openDoors",
                "rules",
            ]
            .iter()
            .all(|k| old["params"][*k] == new["params"][*k]);
    }
    if old["parent"] == new["parent"] && old["name"] == new["name"] {
        return false;
    }
    let mut copy = old.clone();
    for key in ["parent", "name"] {
        if let Some(value) = new.get(key) {
            copy[key] = value.clone();
        } else if let Some(fields) = copy.as_object_mut() {
            fields.remove(key);
        }
    }
    copy == *new
}

impl SceneEdits {
    pub fn new(plan: &mut Value, scene: &Value) -> Option<Self> {
        let bodies = serde_json::from_value(plan.get_mut("bodyMap")?.take()).ok()?;
        let mut signatures = HashMap::new();
        for pkg in scene["packages"].as_array()? {
            signatures.insert(pkg["id"].as_str()?.to_owned(), pkg["signature"].clone());
        }
        Some(Self {
            scene: Arc::new(scene["parts"].as_array()?.clone()),
            floor: u32::try_from(plan["layout"]["floors"][0].as_u64()?).ok()?,
            slab: None,
            bodies,
            signatures: Arc::new(signatures),
            catalog: Arc::default(),
            sources: if let Some(sources) = scene.get("sources") {
                serde_json::json!({"sources":sources,"packages":scene["packages"]})
            } else {
                Value::Null
            },
        })
    }

    pub(crate) fn rows(&self) -> &Arc<Vec<Value>> {
        &self.scene
    }

    fn lookup<'a>(
        &'a self,
        recipes: &'a HashMap<String, Value>,
        part: &Value,
    ) -> Option<&'a Value> {
        let key = part["packageId"].as_str()?;
        recipes.get(key).or_else(|| self.catalog.get(key))
    }

    fn removable(&self, world: &World, recipes: &HashMap<String, Value>, prev: &Value) -> bool {
        if supported(prev) {
            return true;
        }
        let Some(id) = prev["id"].as_str() else {
            return false;
        };
        if !self.lookup(recipes, prev).is_some_and(scripted) || world.cargo.has_part_binding(id) {
            return false;
        }
        world.parts.iter().find(|p| p.id == id).is_none_or(|part| {
            part.drive.is_none()
                && !part.rig.as_ref().is_some_and(|r| r.has_magazines())
                && !matches!(part.behavior, Behavior::Controller | Behavior::Feed(_))
        })
    }

    fn replaceable(
        &self,
        world: &World,
        recipes: &HashMap<String, Value>,
        before: &Value,
        after: &Value,
    ) -> bool {
        if supported(before) {
            return true;
        }
        let Some(row) = self.lookup(recipes, before) else {
            return false;
        };
        if !scripted(row) {
            return false;
        }
        if moved(before, after) {
            return true;
        }
        let Some(key) = before["packageId"].as_str() else {
            return false;
        };
        if before["packageId"] != after["packageId"] || world.is_script_reloaded(key) {
            return false;
        }
        let Some(id) = before["id"].as_str() else {
            return false;
        };
        let Some(live) = world.parts.iter().find(|p| p.id == id) else {
            return false;
        };
        if live.drive.is_some()
            || live.rig.as_ref().is_some_and(|r| r.has_magazines())
            || world.cargo.has_part_binding(id)
        {
            return false;
        }
        match &live.behavior {
            Behavior::Passive => true,
            Behavior::Device(_) => {
                !world.is_guided()
                    && same_pose(before, after)
                    && before["params"]
                        .as_object()
                        .zip(after["params"].as_object())
                        .is_some_and(|(old, new)| {
                            crate::project::retains_feedback(row, &Value::Null, old, new)
                        })
            }
            _ => false,
        }
    }

    fn product(
        &self,
        recipes: &HashMap<String, Value>,
        part: &Value,
        signatures: &HashMap<String, Value>,
    ) -> Option<Placement> {
        let row = self.lookup(recipes, part)?;
        if part["type"] != "part"
            || !passive(row)
            || signatures.get(part["packageId"].as_str()?)? != &row["signature"]
        {
            return None;
        }
        let mut one = Assembly::new(row)?;
        one.place(row.clone(), part)?;
        if !one.parts.is_empty() || one.stock != 1 || one.body_count != 1 || one.slots != 0 {
            return None;
        }
        Placement::prepare(&one.layout, &one.cargo)
    }

    fn connected<'a>(
        &'a self,
        recipes: &'a HashMap<String, Value>,
        changed: &Connections,
        after: &'a [&'a Value],
        pending: &mut Vec<&'a Value>,
        removed: &mut HashSet<String>,
    ) -> Option<HashMap<&'a str, Value>> {
        let recipe = |p: &'a Value| Some((p, self.lookup(recipes, p)?));
        let old = self.scene.iter().filter_map(recipe);
        let new = after.iter().copied().filter_map(recipe);
        if changed.guards {
            let guards = conveyor::resolve(old.clone())?;
            let updated = conveyor::resolve(new.clone())?;
            // A guard belongs to the active conveyor. Hand off the update
            // before touching any live drive slot if its merged spans change.
            if guards.len() != updated.len()
                || guards
                    .iter()
                    .any(|(id, bed)| updated.get(id).is_none_or(|next| !bed.same_openings(next)))
            {
                return None;
            }
        }
        if !changed.decks {
            return Some(HashMap::new());
        }
        let previous = structure::resolve(old)?;
        let cuts = structure::resolve(new)?;
        let explicit: HashSet<_> = pending.iter().filter_map(|p| p["id"].as_str()).collect();
        for &row in after {
            let id = row["id"].as_str()?;
            if !explicit.contains(id) && previous.get(id) != cuts.get(id) {
                removed.insert(id.to_owned());
                pending.push(row);
            }
        }
        Some(cuts)
    }

    fn prepare(
        &self,
        world: &World,
        recipes: &HashMap<String, Value>,
        part: &Value,
        signatures: &HashMap<String, Value>,
        cut: Option<&Value>,
        before: Option<&Value>,
        guided: bool,
    ) -> Option<PreparedPart> {
        if part["type"] == "building" {
            let id = part["id"].as_str()?;
            let building = Building::new(part)?;
            let bodies = building
                .bodies()
                .map(|words| (1, words.to_vec(), id.into()))
                .collect();
            return Some(PreparedPart::Replace(Replacement {
                id: id.into(),
                cfg: None,
                bodies,
                retain: Retain::Fresh,
            }));
        }
        let key = part["packageId"].as_str()?;
        let row = cut
            .or_else(|| recipes.get(key))
            .or_else(|| self.catalog.get(key))?;
        // A reloaded script has newer bytecode than the cached recipe, so only
        // a move can reuse the live instance with its original bindings.
        let moving = before.is_some_and(|old| moved(old, part));
        let is_script = scripted(row);
        let eligible = if is_script {
            moving || !world.is_script_reloaded(key)
        } else {
            supported(part)
        };
        if !eligible || signatures.get(key)? != &row["signature"] {
            return None;
        }
        let mut assembly = Assembly::new(row)?;
        assembly.place(row.clone(), part)?;
        let cfg = assembly.parts.pop()?;
        if !assembly.parts.is_empty()
            || assembly.slots != 0
            || assembly.stock != 0
            || ["feeds", "dispensers", "changes", "wrappers", "grips", "units"]
                .iter()
                .any(|k| {
                    assembly.cargo[*k]
                        .as_array()
                        .is_some_and(|rows| !rows.is_empty())
                })
        {
            return None;
        }
        let candidate = Part::new(cfg.clone(), 0).ok()?;
        if candidate.rig.as_ref().is_some_and(|r| r.has_magazines())
            || matches!(candidate.behavior, Behavior::Controller | Behavior::Feed(_))
        {
            return None;
        }
        let mut retain = Retain::Fresh;
        if moving {
            if !matches!(&candidate.behavior, Behavior::Device(device) if device.sensor_only()) {
                retain = Retain::Placement;
            }
        } else if is_script && let Some(old) = before {
            let id = part["id"].as_str()?;
            let live = world.parts.iter().find(|p| p.id == id)?;
            if matches!(
                (&live.behavior, &candidate.behavior),
                (Behavior::Passive, Behavior::Passive)
            ) {
                retain = Retain::Fresh;
            } else if !guided
                && old["packageId"] == key
                && same_pose(old, part)
                && crate::project::retains_feedback(
                    row,
                    &Value::Null,
                    old["params"].as_object()?,
                    part["params"].as_object()?,
                )
                && let (Behavior::Device(prior), Behavior::Device(mut next)) =
                    (&live.behavior, candidate.behavior)
            {
                let mut prev = Assembly::new(row)?;
                prev.place(row.clone(), old)?;
                let prior_cfg = prev.parts.pop()?;
                let mut frame = crate::Frame::default();
                if next
                    .transfer_from(prior, (&prior_cfg, &cfg), (&live.frame, &mut frame), true)
                    .ok()
                    != Some(true)
                {
                    return None;
                }
                return Some(PreparedPart::Bind(Wire::Script(next)));
            } else {
                return None;
            }
        } else if let Some(old) = before.filter(|p| p["packageId"] == key)
            && same_pose(old, part)
            && row["device"].is_object()
            && crate::project::retains_feedback(
                row,
                &Value::Null,
                old["params"].as_object()?,
                part["params"].as_object()?,
            )
            && let Behavior::Device(device) = candidate.behavior
        {
            return Some(PreparedPart::Bind(Wire::Catalog(device)));
        } else if !guided
            && let Some(old) = before.filter(|p| p["packageId"] == key)
            && let Some([op]) = cfg["ops"].as_array().map(Vec::as_slice)
            && op.get("joint").is_some()
        {
            let mut prior = row.clone();
            super::configure(&mut prior, old, false)?;
            if Device::same_stroke(&prior["parts"][0]["ops"][0], op) {
                retain = Retain::Stroke;
            }
        }
        let mut bodies = Vec::new();
        for (i, b) in assembly.layout["bodies"]
            .as_array()?
            .iter()
            .enumerate()
            .skip(1)
        {
            let solid = assembly.cargo["solids"]
                .as_array()?
                .iter()
                .find(|v| v[0].as_u64() == Some(i as u64 + 1))?;
            bodies.push((
                b["pieces"].as_u64()? as usize,
                Vec::deserialize(&b["words"]).ok()?,
                solid[1].as_str()?.to_owned(),
            ));
        }
        Some(PreparedPart::Replace(Replacement {
            id: part["id"].as_str()?.to_owned(),
            cfg: Some(cfg),
            bodies,
            retain,
        }))
    }

    pub fn apply(
        &mut self,
        world: &mut World,
        edit: &Value,
        catalog: &[u8],
    ) -> Result<bool, String> {
        if world.contact.is_none() {
            return Ok(false);
        }
        let Some(prepared) = self.prepare_apply(world, edit, catalog)? else {
            return Ok(false);
        };
        self.commit_apply(world, prepared)?;
        Ok(true)
    }

    pub(crate) fn prepare_apply(
        &mut self,
        world: &World,
        edit: &Value,
        catalog: &[u8],
    ) -> Result<Option<PreparedEdit>, String> {
        if edit["syncPackages"] == true {
            return Ok(None);
        }
        let mut signatures = (*self.signatures).clone();
        if let Some(rows) = edit["nativeSignatures"].as_array() {
            for pkg in rows {
                let Some(key) = pkg["id"].as_str() else {
                    return Ok(None);
                };
                signatures
                    .entry(key.to_owned())
                    .or_insert_with(|| pkg["signature"].clone());
            }
        }
        if self.catalog.is_empty() {
            let mut source: Value = serde_json::from_slice(catalog).map_err(|e| e.to_string())?;
            // The page's binder prepared this run when Rust could not compile a part.
            // Decline the edit, so that the run moves to the host that can take it.
            if crate::project::bind_sources(&mut source, &self.sources).is_err() {
                return Ok(None);
            }
            self.sources = Value::Null;
            self.slab = <[u32; 25]>::deserialize(
                &source["binding"]["catalog"]["contact"][0]["layout"]["bodies"][0]["words"],
            )
            .ok();
            let templates = Arc::make_mut(&mut self.catalog);
            for row in source["binding"]["catalog"]["contact"]
                .as_array_mut()
                .ok_or("Missing contact catalog")?
                .drain(..)
            {
                templates.insert(
                    row["id"]
                        .as_str()
                        .ok_or("Invalid contact template")?
                        .to_owned(),
                    row,
                );
            }
        }
        // Recordings omit transport metadata. Recover a first placement's signature
        // and recipe from its embedded definition, while retaining already registered copies.
        let mut recipes = HashMap::new();
        let mut base_templates: Option<Vec<Value>> = None;
        let packages = edit["scene"]
            .get("packages")
            .or_else(|| edit.get("packages"));
        if let Some(packages) = packages.and_then(Value::as_array) {
            for pkg in packages {
                let Some(id) = pkg["id"].as_str() else {
                    continue;
                };
                let computed = crate::project::signature(pkg, false).ok();
                if !signatures.contains_key(id)
                    && let Some(ref sig) = computed
                {
                    signatures.insert(id.to_owned(), sig.clone().into());
                }
                if self.catalog.contains_key(id) || recipes.contains_key(id) {
                    continue;
                }
                if let Some(source) = pkg["behavior"].as_str()
                    && oip_project::is_oip_script(source)
                    && let Some(sig) = computed
                    && signatures.get(id).and_then(Value::as_str) == Some(sig.as_str())
                {
                    if base_templates.is_none() {
                        let Ok(mut source) = serde_json::from_slice::<Value>(catalog) else {
                            continue;
                        };
                        let Some(rows) = source["binding"]["catalog"]["contact"]
                            .as_array_mut()
                            .map(std::mem::take)
                        else {
                            continue;
                        };
                        base_templates = Some(rows);
                    }
                    if let Some(templates) = base_templates.as_deref()
                        && let Ok(row) = crate::project::oip::recipe(pkg, &sig, templates)
                    {
                        recipes.insert(id.to_owned(), row);
                    }
                }
            }
        }
        let mut removed = HashSet::new();
        let mut previous = HashMap::new();
        let mut gone = HashSet::new();
        let mut additions = Vec::new();
        let mut connections = Connections::default();
        let mut changed = |row: &Value| {
            if let Some(recipe) = self.lookup(&recipes, row) {
                let snap = &recipe["snap"];
                connections.decks |=
                    snap.get("surfaces").is_some() || snap.get("edgeMount").is_some();
                connections.guards |= snap.get("mounts").is_some()
                    || recipe["ends"].as_array().is_some_and(|v| !v.is_empty());
            }
        };
        let mut pending = Vec::new();
        let mut patch = Vec::new();
        let mut full = None;
        let mut parents = None;
        let mut check_floor = false;
        if let Some(changes) = edit["changes"].as_array() {
            let mut seen = HashSet::new();
            for change in changes {
                let Some(i) = change[0].as_u64().map(|v| v as usize) else {
                    return Ok(None);
                };
                let Some(old) = self.scene.get(i) else {
                    return Ok(None);
                };
                let row = &change[1];
                if !seen.insert(i) || old["id"] != row["id"] {
                    return Ok(None);
                }
                if old == row {
                    continue;
                }
                let id = row["id"].as_str().ok_or("Invalid part ID")?;
                if same_binding(old, row)
                    || (world.has_live_product(id) && row["packageId"] == old["packageId"])
                {
                    patch.push((i, row.clone()));
                    continue;
                }
                if !self.replaceable(world, &recipes, old, row) {
                    return Ok(None);
                }
                previous.insert(id, old);
                check_floor |= old["type"] == "building" || row["type"] == "building";
                changed(old);
                changed(row);
                removed.insert(id.to_owned());
                pending.push(row);
                patch.push((i, row.clone()));
            }
            if patch
                .iter()
                .any(|(i, row)| row["parent"] != self.scene[*i]["parent"])
            {
                let mut changed: HashMap<_, _> = patch.iter().map(|(i, row)| (*i, row)).collect();
                let updated = self
                    .scene
                    .iter()
                    .enumerate()
                    .map(|(i, row)| changed.remove(&i).unwrap_or(row));
                parents = Some(oip_project::parent_map(updated)?);
            }
        } else if let Some(parts) = edit["scene"]["parts"].as_array() {
            parents = Some(oip_project::parent_map(parts)?);
            let mut old: HashMap<_, _> = self
                .scene
                .iter()
                .map(|p| (p["id"].as_str().unwrap_or(""), p))
                .collect();
            for row in parts {
                let Some(id) = row["id"].as_str() else {
                    return Ok(None);
                };
                if let Some(prev) = old.remove(id) {
                    if same_binding(prev, row)
                        || (world.has_live_product(id) && row["packageId"] == prev["packageId"])
                    {
                        continue;
                    }
                    if !self.replaceable(world, &recipes, prev, row) {
                        return Ok(None);
                    }
                    previous.insert(id, prev);
                    check_floor |= prev["type"] == "building";
                    changed(prev);
                    removed.insert(id.to_owned());
                } else if world.has_live_product(id) || decoration(row) {
                    continue;
                } else if self.lookup(&recipes, row).is_some_and(passive) {
                    let Some(item) = self.product(&recipes, row, &signatures) else {
                        return Ok(None);
                    };
                    additions.push(item);
                    continue;
                }
                check_floor |= row["type"] == "building";
                changed(row);
                pending.push(row);
            }
            for (id, prev) in old {
                if decoration(prev) {
                    continue;
                }
                if self.lookup(&recipes, prev).is_some_and(passive) {
                    gone.insert(id);
                    continue;
                }
                if !self.removable(world, &recipes, prev) {
                    return Ok(None);
                }
                check_floor |= prev["type"] == "building";
                changed(prev);
                removed.insert(id.to_owned());
            }
            full = Some(parts.clone());
        } else {
            return Ok(None);
        }
        let reconnect = connections.decks || connections.guards;
        let next = if reconnect || check_floor {
            if let Some(parts) = &full {
                parts.iter().collect::<Vec<_>>()
            } else {
                let changed: HashMap<_, _> = patch.iter().map(|(i, row)| (*i, row)).collect();
                self.scene
                    .iter()
                    .enumerate()
                    .map(|(i, row)| changed.get(&i).copied().unwrap_or(row))
                    .collect()
            }
        } else {
            Vec::new()
        };
        let cuts = if reconnect {
            let Some(cuts) =
                self.connected(&recipes, &connections, &next, &mut pending, &mut removed)
            else {
                return Ok(None);
            };
            cuts
        } else {
            HashMap::new()
        };
        let mut replacements = Vec::with_capacity(pending.len());
        let mut wires = HashMap::new();
        for row in pending {
            let id = row["id"].as_str().ok_or("Invalid part ID")?;
            let Some(new) = self.prepare(
                world,
                &recipes,
                row,
                &signatures,
                cuts.get(id),
                previous.get(id).copied(),
                world.is_guided(),
            ) else {
                return Ok(None);
            };
            match new {
                PreparedPart::Bind(device) => {
                    removed.remove(id);
                    wires.insert(id.to_owned(), device);
                }
                PreparedPart::Replace(new) => replacements.push(new),
            }
        }
        let mut slab = None;
        if check_floor {
            let Some(mut words) = self.slab else {
                return Ok(None);
            };
            let base = f64::from(f32::from_bits(words[21]));
            let expand = |half: f64, p: &Value| {
                if p["type"] == "building" {
                    extent(p, half)
                } else {
                    Some(half)
                }
            };
            let before = self.scene.iter().try_fold(base, expand);
            let after = next.iter().copied().try_fold(base, expand);
            let (Some(before), Some(after)) = (before, after) else {
                return Ok(None);
            };
            if before != after {
                words[21] = (after as f32).to_bits();
                words[23] = words[21];
                slab = Some(words);
            }
        }
        let Some(discard) = discard_rows(world, &gone) else {
            return Ok(None);
        };
        let products = !discard.is_empty() || !additions.is_empty();
        // Leave pending assembly membership and mixed equipment insertion order
        // to the full scene reconciliation.
        if products
            && (world.cargo.pending_units() || !removed.is_empty() || !replacements.is_empty())
        {
            return Ok(None);
        }
        if check_floor || reconnect || products {
            let retained: usize = self
                .bodies
                .iter()
                .filter(|(id, _)| !removed.contains(*id))
                .map(|(_, ids)| ids.len())
                .sum();
            let adding: usize = replacements.iter().map(|p| p.bodies.len()).sum();
            let stock = world.products() - discard.len() + additions.len();
            let pilot = usize::from(world.cargo.pilot_position().is_some());
            if retained + adding + stock + pilot + 1 > bridge::body_limit() {
                return Ok(None);
            }
        }
        if !additions.is_empty() {
            let spawned = world.guided.as_ref().map_or_else(
                || bridge::cargo_spawned(world.contact_id()),
                |g| g.production().0,
            );
            if additions.len() > (u32::MAX - spawned) as usize
                || !Placement::validate_batch(&additions)
            {
                return Ok(None);
            }
        }
        Ok(Some(PreparedEdit {
            slab,
            removed,
            replacements,
            wires,
            from_guided: world.is_guided(),
            discard,
            additions,
            patch,
            full,
            parents,
            signatures,
            recipes,
        }))
    }

    pub(crate) fn commit_apply(
        &mut self,
        world: &mut World,
        prepared: PreparedEdit,
    ) -> Result<(), String> {
        let handle = world.contact.as_ref().ok_or("Missing contact layout")?.0;
        let PreparedEdit {
            slab,
            removed,
            replacements,
            mut wires,
            from_guided,
            discard,
            additions,
            patch,
            full,
            parents,
            signatures,
            recipes,
        } = prepared;
        world.settle_scans()?;
        // A wiring edit retains both the live bodies and the writer's position.
        // Removing and appending it can change which PLC input wins a shared tag.
        let mut rebind = !wires.is_empty();
        if rebind {
            for part in &mut world.parts {
                if let Some(wire) = wires.remove(&part.id)
                    && let Behavior::Device(old) = &mut part.behavior
                {
                    match wire {
                        Wire::Catalog(mut next) => {
                            next.rewire(old, &part.sensors, !from_guided);
                            *old = next;
                        }
                        Wire::Script(mut next) => {
                            next.bind_sensors(&part.sensors);
                            next.retire_tags();
                            *old = next;
                        }
                    }
                }
            }
        }
        let mut areas = Vec::new();
        if !discard.is_empty() || !additions.is_empty() {
            for &row in &discard {
                let item = &world.cargo.boxes[row];
                bounds(handle, item.body, &mut areas);
                if let Some(owner) = &item.spec.part_id {
                    self.bodies.remove(owner);
                }
            }
            world.cargo.remove_placed(&discard)?;
            if !additions.is_empty() {
                let step = world.steps();
                for placement in additions {
                    let body = world.cargo.add_placed(placement, step)?;
                    bounds(handle, body, &mut areas);
                }
                world.cargo.sample()?;
            }
            wake(world, handle, std::mem::take(&mut areas));
        }
        let changed = !removed.is_empty() || !replacements.is_empty();
        if changed {
            for prev in self.scene.iter() {
                let Some(id) = prev["id"].as_str().filter(|id| removed.contains(*id)) else {
                    continue;
                };
                for body in self.bodies.remove(id).unwrap_or_default() {
                    bounds(handle, body, &mut areas);
                    if !bridge::remove_body(handle, body) {
                        return Err("Missing edited body".into());
                    }
                    world.cargo.solids.remove(&body);
                }
            }
            let part_count = world.parts.len();
            let mut replaced: HashMap<_, _> = world
                .parts
                .extract_if(.., |p| removed.contains(&p.id))
                .map(|part| (part.id.clone(), part))
                .collect();
            rebind |=
                world.parts.len() != part_count || replacements.iter().any(|r| r.cfg.is_some());
            for Replacement {
                id,
                cfg,
                bodies,
                retain,
            } in replacements
            {
                let mut ids = Vec::new();
                for (pieces, words, label) in bodies {
                    scratch(handle, bytemuck::cast_slice(&words));
                    let body = bridge::add_body(handle, pieces);
                    if body == 0 {
                        return Err("Cannot allocate edited body".into());
                    }
                    world.cargo.solids.insert(body, label);
                    bounds(handle, body, &mut areas);
                    ids.push(body);
                }
                let Some(mut cfg) = cfg else {
                    self.bodies.insert(id, ids);
                    continue;
                };
                if let Some(cells) = cfg.get_mut("loadCells").and_then(Value::as_array_mut) {
                    for cell in cells {
                        remap(&mut cell["body"], &ids)?;
                    }
                }
                if let Some(rig) = cfg.get_mut("rig") {
                    for i in 0..rig["count"].as_u64().unwrap_or_default() as usize {
                        remap(&mut rig["packet"][6 + 4 * i], &ids)?;
                    }
                    if let Some(copies) = rig["copies"].as_array_mut() {
                        for row in copies {
                            remap(&mut row["id"], &ids)?;
                        }
                    }
                }
                let mut part = Part::new(cfg, 0)?;
                if let Some(mut old) = replaced.remove(&id)
                    && let (Behavior::Device(next), Behavior::Device(prior)) =
                        (&mut part.behavior, &mut old.behavior)
                {
                    match retain {
                        Retain::Fresh => {}
                        Retain::Placement => {
                            prior.relocate(next, &part.sensors);
                            std::mem::swap(next, prior);
                            part.frame = old.frame;
                        }
                        Retain::Stroke => {
                            next.carry_stroke(prior);
                            part.frame.joints = old.frame.joints;
                        }
                    }
                    if !part.frame.joints.is_empty()
                        && let Some(rig) = &mut part.rig
                    {
                        rig.sync_joints(&part.frame.joints);
                        rig.drive(handle)?;
                        part.sensors.update(rig);
                    }
                }
                self.bodies.insert(id, ids);
                world.parts.push(part);
            }
            if let Some(words) = slab {
                // The floor is independent of wall ids. Replace it last and wake
                // all loads, including ones outside the old footprint.
                if !bridge::remove_body(handle, self.floor) {
                    return Err("Missing ground slab".into());
                }
                world.cargo.solids.remove(&self.floor);
                scratch(handle, bytemuck::cast_slice(&words));
                self.floor = bridge::add_body(handle, 1);
                if self.floor == 0 {
                    return Err("Cannot allocate ground slab".into());
                }
                bridge::floor_body(handle, self.floor);
                world.cargo.solids.insert(self.floor, "floor".into());
                for load in &world.cargo.boxes {
                    bridge::change(handle, load.body, 0, 0.);
                }
            } else {
                wake(world, handle, areas);
            }
            world.cargo.layout_revision += 1;
        }
        if rebind {
            world.components = crate::Components::bind(&world.parts);
            world.bind_bus();
            world.rewatch_zones();
        }
        let relabel = full.is_some()
            || patch.iter().any(|(i, row)| {
                row["type"] != self.scene[*i]["type"]
                    || row["name"] != self.scene[*i]["name"]
                    || row["packageId"] != self.scene[*i]["packageId"]
            });
        if let Some(parts) = full {
            self.scene = Arc::new(parts);
        }
        for (i, row) in patch {
            Arc::make_mut(&mut self.scene)[i] = row;
        }
        if !recipes.is_empty() {
            Arc::make_mut(&mut self.catalog).extend(recipes);
        }
        if relabel {
            *world.event_names() = crate::scene::part_names(&self.scene, self.catalog.values());
        }
        if let Some(parents) = parents {
            world.parents = parents;
        }
        self.signatures = Arc::new(signatures);
        Ok(())
    }
}

fn remap(v: &mut Value, ids: &[u32]) -> Result<(), String> {
    let index = v
        .as_u64()
        .and_then(|i| i.checked_sub(2))
        .ok_or("Invalid rig reference")?;
    *v = (*ids.get(index as usize).ok_or("Missing rig body")?).into();
    Ok(())
}

fn bounds(world: usize, body: u32, out: &mut Vec<f64>) {
    if bridge::bounds(world, body) {
        out.extend(read(world, 6).into_iter().map(f64::from))
    }
}

fn wake(world: &World, handle: usize, mut areas: Vec<f64>) {
    if areas.is_empty() {
        return;
    }
    let n = areas.len();
    let mut geom = Session::default();
    geom.command(Group::Geometry, &mut areas, || wake_bounds());
    let mut ids = Vec::new();
    for p in &world.cargo.boxes {
        if bridge::active(handle, p.body) || !bridge::bounds(handle, p.body) {
            continue;
        }
        ids.push(p.body);
        areas.push(f64::from(p.body));
        areas.extend(read(handle, 6).into_iter().map(f64::from));
    }
    let count = geom.command(Group::Geometry, &mut areas, || wake_contacts(n / 6));
    for i in &areas[n..n + count] {
        bridge::change(handle, ids[*i as usize], 0, 0.);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::compile_scene;
    use serde_json::json;

    const CATALOG: &[u8] = include_bytes!("../../web/catalog.json");

    fn authored(parts: Value) -> (Value, Value) {
        let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
        let packages: Vec<_> = catalog["binding"]["catalog"]["contact"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|pkg| {
                parts
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|p| p["packageId"] == pkg["id"])
            })
            .map(|pkg| json!({"id":pkg["id"],"signature":pkg["signature"]}))
            .collect();
        let scene = json!({"version":catalog["binding"]["scene"]["version"],"parts":parts,"packages":packages});
        let plan = compile_scene(catalog, &json!({"scene":scene,"hz":60,"commands":[]})).unwrap();
        (scene, plan)
    }

    #[test]
    fn moving_an_eye_requires_a_fresh_reading_even_when_the_beam_stays_clear() {
        let mut eye = json!({"type":"part","id":"eye","packageId":"oip.diffuse-sensor",
            "position":[0,1,0],"rotationY":0,"params":{"tag":"Clear","normallyClosed":true}});
        let (scene, plan) = authored(json!([eye]));
        let mut world = World::from_plan(plan).unwrap();
        assert!(world.is_guided());
        world.step().unwrap();
        eye["position"][0] = 1.into();
        let change = json!({"changes":[[0,eye]]});
        let mut edits = world
            .apply_guided_edit(&scene, &change, CATALOG)
            .unwrap()
            .unwrap();
        assert!(!world.parts[0].frame.tags.contains_key("Clear"));
        world.step().unwrap();
        assert_eq!(world.parts[0].frame.tags["Clear"], true);
        eye["position"][0] = 2.into();
        assert!(
            edits
                .apply(&mut world, &json!({"changes":[[0,eye]]}), CATALOG)
                .unwrap()
        );
        assert!(!world.parts[0].frame.tags.contains_key("Clear"));
        world.step().unwrap();
        assert_eq!(world.parts[0].frame.tags["Clear"], true);
    }

    #[test]
    fn an_edit_beside_a_part_rust_cannot_compile_is_declined_and_not_an_error() {
        let mut eye = json!({"type":"part","id":"eye","packageId":"oip.diffuse-sensor",
            "position":[0,1,0],"rotationY":0,"params":{"tag":"Clear","mark":"special"}});
        let (mut scene, mut plan) = authored(json!([eye]));
        // A conveyor drawn by its script is bound by the page.
        let deck = json!({"format":6,"id":"test.deck","name":"Deck","params":{},
            "conveyor":{"bed":"sweep","surface":"belt"},"geometry":{"kind":"drawn","conveys":true},
            "behavior":"oip Deck { passive; draw { mesh belt; box belt(vec3(1, 1, 1), vec3(0, 0, 0)); } }"});
        let signature = crate::project::signature(&deck, false).unwrap();
        scene["packages"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"test.deck","signature":signature}));
        scene["sources"] = json!([deck]);
        let mut edits = SceneEdits::new(&mut plan, &scene).unwrap();
        let mut world = World::from_plan(plan).unwrap();
        world.step().unwrap();
        eye["position"][0] = 1.into();
        let change = json!({"changes":[[0,eye]]});
        for _ in 0..2 {
            assert!(!edits.apply(&mut world, &change, CATALOG).unwrap());
        }
        world.step().unwrap();
    }

    #[test]
    fn rewiring_an_eye_keeps_its_body_order_and_completed_sample() {
        let mut eye = json!({"type":"part","id":"first","packageId":"oip.diffuse-sensor",
            "position":[0,1,0],"rotationY":0,"params":{"tag":"Old","mark":"special"}});
        let other = json!({"type":"part","id":"last","packageId":"oip.diffuse-sensor",
            "position":[8,1,0],"rotationY":0,"params":{"tag":"Shared","normallyClosed":true}});
        let (scene, mut plan) = authored(json!([eye, other]));
        let mut edits = SceneEdits::new(&mut plan, &scene).unwrap();
        let mut world = World::from_plan(plan).unwrap();
        world.step().unwrap();
        let ids = edits.bodies["first"].clone();
        let layout = world.cargo.layout_revision;
        eye["params"]["tag"] = "Shared".into();
        assert!(
            edits
                .apply(&mut world, &json!({"changes":[[0,eye]]}), CATALOG)
                .unwrap()
        );
        assert_eq!(world.parts[0].id, "first");
        assert_eq!(world.parts[0].frame.tags["Old"], false);
        assert_eq!(edits.bodies["first"], ids);
        assert_eq!(world.cargo.layout_revision, layout);
        world.step().unwrap();
        assert_eq!(world.parts[0].frame.tags["Shared"], false);
        assert!(!world.parts[0].frame.tags.contains_key("Old"));
        assert_eq!(world.parts[1].frame.tags["Shared"], true);
    }

    #[test]
    fn moving_a_reloaded_program_keeps_the_current_code_state_and_feedback() {
        let source = r#"oip Counter {
            output ticks: dint = "Ticks";
            output local: dint = "Local";
            state count: number = 0;
            next count = count + 1;
            write ticks = count;
            write local = previous(local) + 1;
        }"#;
        let pkg = json!({"id":"test.counter","name":"Counter","format":1,"behavior":source,
            "geometry":{"kind":"rig","links":[{"name":"base","offset":[0,0,0],
                "shape":{"kind":"box","size":[0.1,0.1,0.1]}}],"joints":[]}});
        let signature = crate::project::signature(&pkg, false).unwrap();
        let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
        let mut counter = json!({"id":"instance","type":"part","packageId":pkg["id"],
            "position":[1,2,0],"rotationY":0,"params":{}});
        let scene = json!({"version":catalog["binding"]["scene"]["version"],"parts":[counter],
            "packages":[{"id":pkg["id"],"signature":signature}],"sources":[pkg]});
        let mut plan =
            compile_scene(catalog, &json!({"scene":scene,"hz":100,"commands":[]})).unwrap();
        let mut edits = SceneEdits::new(&mut plan, &scene).unwrap();
        let mut world = World::from_plan(plan).unwrap();
        world.step().unwrap();
        let reload = json!({"id":pkg["id"],"behavior":source.replace("count + 1","count + 3")});
        assert!(world.reload_package(&reload).unwrap());
        for x in [3, 4] {
            counter["position"][0] = x.into();
            assert!(
                edits
                    .apply(&mut world, &json!({"changes":[[0,counter]]}), CATALOG)
                    .unwrap()
            );
        }
        world.step().unwrap();
        let tags = &world.parts[0].frame.tags;
        assert_eq!(tags["Ticks"].as_f64(), Some(4.));
        assert_eq!(tags["Local"].as_f64(), Some(2.));
        counter["params"]["ticks"] = "Other".into();
        assert!(
            !edits
                .apply(&mut world, &json!({"changes":[[0,counter]]}), CATALOG)
                .unwrap()
        );
        world.step().unwrap();
        assert_eq!(world.parts[0].frame.tags["Ticks"].as_f64(), Some(7.));
    }

    #[test]
    fn moving_controls_retains_the_stroke_and_the_pressed_contact() {
        let mut blade = json!({"id":"blade","type":"part","packageId":"oip.blade-stop",
            "position":[1,2,0],"rotationY":0,"params":{}});
        let mut button = json!({"id":"button","type":"part","packageId":"oip.push-button",
            "position":[3,2,0],"rotationY":0,"params":{"tag":"Pressed","momentary":false}});
        let (scene, plan) = authored(json!([blade, button]));
        let mut world = World::from_plan(plan).unwrap();
        assert!(world.is_guided());
        for id in ["blade", "button"] {
            world.use_part(id).unwrap();
        }
        for _ in 0..6 {
            world.step().unwrap();
        }
        blade["position"][0] = 2.into();
        button["rotationY"] = 0.5.into();
        let change = json!({"changes":[[0,blade],[1,button]]});
        let mut edits = world
            .apply_guided_edit(&scene, &change, CATALOG)
            .unwrap()
            .unwrap();
        world.step().unwrap();
        let frame =
            |world: &World, id: &str| world.parts.iter().position(|part| part.id == id).unwrap();
        let stroke = |world: &World| {
            world.parts[frame(world, "blade")].frame.joints["raise"]
                .as_f64()
                .unwrap()
        };
        let pressed = |world: &World| {
            world.parts[frame(world, "button")].frame.tags["Pressed"]
                .as_bool()
                .unwrap()
        };
        let raised = stroke(&world);
        assert!(raised > 0.);
        assert!(pressed(&world));
        blade["params"]["tag"] = "Extend".into();
        assert!(
            edits
                .apply(&mut world, &json!({"changes":[[0,blade]]}), CATALOG)
                .unwrap()
        );
        world.step().unwrap();
        assert_eq!(stroke(&world), raised);
        world.use_part("button").unwrap();
        button["position"][0] = 5.into();
        assert!(
            edits
                .apply(
                    &mut world,
                    &json!({"scene":{"parts":[blade,button]}}),
                    CATALOG
                )
                .unwrap()
        );
        world.step().unwrap();
        assert!(!pressed(&world));
        blade["params"]["raiseHeight"] = 0.12.into();
        assert!(
            edits
                .apply(&mut world, &json!({"changes":[[0,blade]]}), CATALOG)
                .unwrap()
        );
        world.step().unwrap();
        assert_eq!(stroke(&world), 0.);
    }

    #[test]
    fn first_live_product_checks_the_package_before_transferring_the_guided_line() {
        let belt = json!({"type":"part","id":"belt","packageId":"oip.belt-conveyor",
            "position":[0,2,0],"rotationY":0,"params":{"segments":[[14,0]],"speed":1,"fpmUnits":false,"standHeight":2}});
        let carton = json!({"type":"part","id":"carton","packageId":"oip.box",
            "position":[2,2.3,0],"rotationY":0,"params":{"length":0.8,"height":0.5,"color":"#00ff00"}});
        let (scene, plan) = authored(json!([belt]));
        let (package, _) = authored(json!([carton]));
        let mut world = World::from_plan(plan).unwrap();
        world.step().unwrap();
        let mut change = json!({"scene":{"parts":[belt,carton]}});
        change["nativeSignatures"] = json!([{"id":"oip.box", "signature":"unknown"}]);
        assert!(
            world
                .apply_guided_edit(&scene, &change, CATALOG)
                .unwrap()
                .is_none()
        );
        assert!(world.is_guided());
        assert_eq!(world.products(), 0);
        change["nativeSignatures"] = package["packages"].clone();
        let mut edits = world
            .apply_guided_edit(&scene, &change, CATALOG)
            .unwrap()
            .unwrap();
        assert!(!world.is_guided());
        assert_eq!(world.steps(), 1);
        let layout = world.motion_layout();
        assert_eq!(layout["partIds"], json!(["carton"]));
        assert_eq!(layout["colors"], json!([0., 1., 0.]));
        assert_eq!(layout["halfExtents"][0], 0.4);
        assert_eq!(world.cargo.boxes[0].pose[..3], [2., 2.3, 0.]);
        world.step().unwrap();
        let remove = json!({"scene":scene});
        assert!(edits.apply(&mut world, &remove, CATALOG).unwrap());
        assert_eq!(world.products(), 0);
        change.as_object_mut().unwrap().remove("nativeSignatures");
        assert!(edits.apply(&mut world, &change, CATALOG).unwrap());
        assert_eq!(world.motion_layout()["ids"], json!([2]));
    }

    #[test]
    fn product_batch_is_atomic_and_uses_fresh_ids_and_live_shape_refs() {
        let product = |id: &str, x: f64| {
            json!({
                "id":id,"packageId":"oip.box","type":"part","params":{"length":0.78},
                "position":[x,2,0],"rotationY":0,
            })
        };
        let mut parcel = product("parcel", -3.);
        parcel["params"] = json!({"cargoModel":"softParcel","mass":2.25,"length":0.67});
        let (scene, mut plan) = authored(json!([parcel]));
        let mut edits = SceneEdits::new(&mut plan, &scene).unwrap();
        let mut world = World::from_plan(plan).unwrap();
        world.step().unwrap();
        let change = |parts: Value| json!({"scene":{"parts":parts}});
        let initial = world.motion_layout();
        let a = product("a", 1.);
        let b = product("b", 2.);
        let bad = change(json!([a, b, product("overflow", 1e100)]));
        let before = world.checkpoint().unwrap();
        assert!(!edits.apply(&mut world, &bad, CATALOG).unwrap());
        assert_eq!(world.checkpoint().unwrap(), before);
        assert_eq!(world.motion_layout(), initial);
        assert_eq!(*edits.scene, [parcel.clone()]);
        let valid = change(json!([a, b]));
        world.cargo.pin("parcel", true).unwrap();
        assert!(!edits.apply(&mut world, &valid, CATALOG).unwrap());
        assert_eq!(world.motion_layout(), initial);
        world.cargo.pin("parcel", false).unwrap();
        assert!(edits.apply(&mut world, &valid, CATALOG).unwrap());
        let next = world.motion_layout();
        assert_eq!(next["partIds"], json!(["a", "b"]));
        assert_eq!(next["ids"], json!([2, 3]));
        assert_eq!(world.cargo.boxes[1].pose[0], 2.);
        assert_eq!(world.cargo.boxes[1].born_step, 1);
        let added_key = next["shapes"][0].as_str().unwrap();
        assert!(next["shapeRefs"].get(added_key).is_some());
        assert!(
            edits
                .apply(&mut world, &change(json!([parcel])), CATALOG)
                .unwrap()
        );
        let last = world.motion_layout();
        assert_eq!(last["ids"], json!([4]));
        assert_eq!(last["partIds"], initial["partIds"]);
        assert_eq!(last["shapes"], initial["shapes"]);
        assert!(last["shapeRefs"].get(added_key).is_none());
        world.step().unwrap();
        assert!(
            edits
                .apply(&mut world, &change(json!([])), CATALOG)
                .unwrap()
        );
        assert_eq!(world.products(), 0);
        assert_eq!(world.steps(), 2);
    }

    #[test]
    fn moving_a_flight_rebuilds_the_opening_and_the_landing() {
        let deck = json!({"type":"part","id":"deck","packageId":"oip.platform",
            "position":[0,2,0],"rotationY":0,"params":{"length":4,"width":4,"height":2}});
        let mut flight = json!({"type":"part","id":"flight","packageId":"oip.stairs",
            "position":[-5.08,0,0.5],"rotationY":0,"params":{"numSteps":11,"width":1.2}});
        let (scene, plan) = authored(json!([deck, flight]));
        assert_eq!(
            plan["guided"]["spec"]["solids"].as_array().unwrap().len(),
            23
        );
        let mut world = World::from_plan(plan).unwrap();
        flight["position"][2] = 2.8.into();
        let mut edits = world
            .apply_guided_edit(&scene, &json!({"changes":[[1,flight]]}), CATALOG)
            .unwrap()
            .unwrap();
        assert_eq!(edits.bodies["deck"].len(), 9);
        assert_eq!(edits.bodies["flight"].len(), 16);
        world.step().unwrap();
        assert!(
            edits
                .apply(&mut world, &json!({"scene":scene}), CATALOG)
                .unwrap()
        );
        assert_eq!(edits.bodies["deck"].len(), 10);
        assert_eq!(edits.bodies["flight"].len(), 13);
        assert!(
            edits
                .apply(&mut world, &json!({"scene":{"parts":[deck]}}), CATALOG)
                .unwrap()
        );
        assert_eq!(edits.bodies["deck"].len(), 9);
        assert!(!edits.bodies.contains_key("flight"));
        world.step().unwrap();
    }

    #[test]
    fn moving_a_guard_opener_hands_off_without_resetting_the_running_belt() {
        let belt = json!({"type":"part","id":"belt","packageId":"oip.belt-conveyor",
            "position":[0.085,0.8,0],"rotationY":0,"params":{"width":0.8,"segments":[[3.83,0]]}});
        let mut push = json!({"type":"part","id":"push","packageId":"oip.diverter",
            "position":[2,0.6,1.4635],"rotationY":0,"params":{"divertDistance":0.8}});
        let (scene, mut plan) = authored(json!([belt, push]));
        let mut control = World::from_plan(plan.clone()).unwrap();
        let mut edits = SceneEdits::new(&mut plan, &scene).unwrap();
        let mut world = World::from_plan(plan).unwrap();
        assert_eq!(edits.bodies["belt"].len(), 4);
        for _ in 0..12 {
            world.step().unwrap();
            control.step().unwrap();
        }
        let before = world.checkpoint().unwrap();
        assert!(world.parts[0].frame.values["speed"].as_f64().unwrap() > 0.);
        push["position"][0] = 9.into();
        assert!(
            !edits
                .apply(&mut world, &json!({"changes":[[1,push]]}), CATALOG)
                .unwrap()
        );
        assert_eq!(world.checkpoint().unwrap(), before);
        assert_eq!(*edits.scene, scene["parts"].as_array().unwrap().clone());
        for _ in 0..12 {
            world.step().unwrap();
            control.step().unwrap();
            assert_eq!(world.checkpoint().unwrap(), control.checkpoint().unwrap());
        }
    }

    #[test]
    fn edits_an_open_dock_and_resizes_the_floor_without_losing_collision_bodies() {
        let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
        let mut hall = json!({"id":"hall", "type":"building", "position":[0,0,0],"rotationY":0,
            "params":{"lengthSections":5,"widthSections":4,"heightSections":1,
            "rules":[{"wall":"dock_door","start":2,"run":1,"count":1,"gap":1,"doorCount":2}]}});
        let scene =
            json!({"version":catalog["binding"]["scene"]["version"], "parts":[hall],"packages":[]});
        let plan = compile_scene(catalog, &json!({"scene":scene,"hz":60,"commands":[]})).unwrap();
        assert_eq!(
            plan["guided"]["spec"]["solids"].as_array().unwrap().len(),
            4
        );
        let mut world = World::from_plan(plan).unwrap();
        let edit = |p: &Value| json!({"changes":[[0,p]]});
        hall["rotationX"] = 0.2.into();
        assert!(
            world
                .apply_guided_edit(&scene, &edit(&hall), CATALOG)
                .unwrap()
                .is_none()
        );
        assert!(world.is_guided());
        hall["rotationX"] = 0.into();
        hall["params"]["openDoors"] = json!(["2:1", "2:0"]);
        let mut edits = world
            .apply_guided_edit(&scene, &edit(&hall), CATALOG)
            .unwrap()
            .unwrap();
        let handle = world.contact.as_ref().unwrap().0;
        let shell = &edits.bodies["hall"];
        assert_eq!(shell.len(), 6);
        assert!(bridge::bounds(handle, shell[1]));
        assert_eq!(read(handle, 6), [-0.75, 0., -20.2, 0.75, 12., -19.8]);
        let front = shell[0];
        let floor = edits.floor;
        let rev = world.cargo.layout_revision;
        hall["params"]["wallsVisible"] = false.into();
        assert!(edits.apply(&mut world, &edit(&hall), CATALOG).unwrap());
        assert_eq!(world.cargo.layout_revision, rev);
        hall["params"]["heightSections"] = (-1).into();
        assert!(!edits.apply(&mut world, &edit(&hall), CATALOG).unwrap());
        assert!(bridge::bounds(handle, front));
        assert_eq!(edits.floor, floor);
        hall["params"]["heightSections"] = 2.into();
        hall["params"]["lengthSections"] = 9.into();
        hall["params"]["widthSections"] = 8.into();
        hall["params"]["columnSpacing"] = 3.into();
        hall["position"] = json!([4., 0.5, 10.]);
        hall["rotationY"] = std::f64::consts::FRAC_PI_2.into();
        assert!(edits.apply(&mut world, &edit(&hall), CATALOG).unwrap());
        assert_eq!(edits.bodies["hall"].len(), 12);
        assert_eq!(world.cargo.solids.len(), 13);
        assert!(!bridge::bounds(handle, front));
        assert!(!bridge::bounds(handle, floor));
        assert!(bridge::bounds(handle, edits.floor));
        assert_eq!(read(handle, 6), [-56.4, -1., -56.4, 56.4, 0., 56.4]);
        world.step().unwrap();
        assert!(
            edits
                .apply(&mut world, &json!({"scene":{"parts":[]}}), CATALOG)
                .unwrap()
        );
        assert_eq!(world.cargo.solids.len(), 1);
        assert!(bridge::bounds(handle, edits.floor));
        assert_eq!(read(handle, 6), [-30., -1., -30., 30., 0., 30.]);
        assert!(
            edits
                .apply(&mut world, &json!({"scene":scene}), CATALOG)
                .unwrap()
        );
        assert_eq!(world.cargo.solids.len(), 5);
        assert_eq!(edits.bodies["hall"].len(), 4);
        world.step().unwrap();
    }

    #[test]
    fn reparent_and_move_across_groups_without_changing_world_poses() {
        let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
        let eye = "oip.diffuse-sensor";
        let row = catalog["binding"]["catalog"]["contact"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == eye)
            .unwrap();
        let mut sensor = json!({"id":"eye","type":"part","packageId":eye,"parent":"group",
            "position":[2,0.7,3],"rotationY":0,"params":{"mode":"retro"}});
        let mut group = json!({"id":"group","type":"group","position":[100,100,100],"rotationY":2.,"parent":"cell"});
        let cell = json!({"id":"cell","type":"group","position":[30,5,30],"rotationY":1.});
        let scene = json!({"version":catalog["binding"]["scene"]["version"],"parts":[sensor,group,cell],
            "packages":[{"id":eye,"signature":row["signature"]}]});
        let mut plan =
            compile_scene(catalog, &json!({"scene":scene,"hz":60,"commands":[]})).unwrap();
        assert_eq!(plan["parts"][0]["pos"], json!([2., 0.7, 3.]));
        let mut edits = SceneEdits::new(&mut plan, &scene).unwrap();
        let mut world = World::from_plan(plan).unwrap();
        assert_eq!(world.parents["group"], "cell");
        assert_eq!(world.parents["eye"], "group");
        let rev = world.cargo.layout_revision;
        group["parent"] = "eye".into();
        let invalid = json!({"changes":[[1,group]]});
        assert!(
            edits
                .apply(&mut world, &invalid, CATALOG)
                .unwrap_err()
                .contains("cycle")
        );
        assert_eq!(world.parents["group"], "cell");
        sensor["parent"] = "cell".into();
        assert!(
            edits
                .apply(&mut world, &json!({"changes":[[0,sensor]]}), CATALOG)
                .unwrap()
        );
        assert_eq!(world.parents["eye"], "cell");
        assert_eq!(world.cargo.layout_revision, rev);
        sensor["position"][0] = 8.into();
        assert!(
            edits
                .apply(&mut world, &json!({"changes":[[0,sensor]]}), CATALOG)
                .unwrap()
        );
        assert_eq!(world.cargo.layout_revision, rev + 1);
        assert_eq!(world.parents["eye"], "cell");
        let invalid = json!({"scene":{"parts":[sensor]}});
        assert!(
            edits
                .apply(&mut world, &invalid, CATALOG)
                .unwrap_err()
                .contains("unknown parent")
        );
        assert_eq!(world.parents["eye"], "cell");
        sensor.as_object_mut().unwrap().remove("parent");
        assert!(
            edits
                .apply(&mut world, &json!({"scene":{"parts":[sensor]}}), CATALOG)
                .unwrap()
        );
        assert!(world.parents.is_empty());
        assert_eq!(world.cargo.layout_revision, rev + 1);
    }

    #[test]
    fn adds_rewires_resizes_and_removes_custom_oip_scripts_and_packages_live() {
        let source = r#"oip Counter {
            output ticks: dint = "Ticks";
            output local: dint = "Local";
            state count: number = 0;
            next count = count + 1;
            write ticks = count;
            write local = previous(local) + 1;
        }"#;
        let counter_pkg = json!({
            "id": "test.counter", "name": "Counter", "format": 1, "behavior": source,
            "geometry": {"kind": "rig", "links": [
                {"name": "base", "offset": [0, 0, 0], "shape": {"kind": "box", "size": [0.2, 0.2, 0.2]}}
            ], "joints": []}
        });
        let rail_source = r#"oip Rail {
            param length: number = 1;
            passive;
        }"#;
        let rail_pkg = json!({
            "id": "test.rail", "name": "Rail", "format": 1, "behavior": rail_source,
            "geometry": {"kind": "rig", "links": [
                {"name": "bar", "offset": [0, 0.5, 0], "shape": {
                    "kind": "box", "size": [1, 0.1, 0.1],
                    "sizeParams": [{"axis": 0, "param": "length"}]
                }}
            ], "joints": []}
        });
        let crate_pkg = json!({
            "id": "test.crate", "name": "Crate", "format": 1,
            "geometry": {"kind": "cargo", "cargoKind": "tote"},
            "behavior": "oip Crate { passive; }"
        });
        let counter_sig = crate::project::signature(&counter_pkg, false).unwrap();
        let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
        let mut c1 = json!({
            "id": "c1", "type": "part", "packageId": "test.counter",
            "position": [1, 2, 0], "rotationY": 0, "params": {}
        });
        let scene = json!({
            "version": catalog["binding"]["scene"]["version"],
            "parts": [c1],
            "packages": [{"id": "test.counter", "signature": counter_sig}],
            "sources": [counter_pkg]
        });
        let mut plan =
            compile_scene(catalog, &json!({"scene": scene, "hz": 100, "commands": []})).unwrap();
        let mut edits = SceneEdits::new(&mut plan, &scene).unwrap();
        let mut world = World::from_plan(plan).unwrap();
        world.step().unwrap();
        world.step().unwrap();
        assert_eq!(world.parts[0].frame.tags["Ticks"].as_f64(), Some(2.));
        assert_eq!(world.parts[0].frame.tags["Local"].as_f64(), Some(2.));

        // Rewire ticks tag in place without changing bodies or resetting count/previous(local).
        let ids = edits.bodies["c1"].clone();
        let rev = world.cargo.layout_revision;
        c1["params"]["ticks"] = "Total".into();
        assert!(
            edits
                .apply(&mut world, &json!({"changes": [[0, c1]]}), CATALOG)
                .unwrap()
        );
        assert_eq!(edits.bodies["c1"], ids);
        assert_eq!(world.cargo.layout_revision, rev);
        assert_eq!(world.parts[0].frame.tags["Ticks"].as_f64(), Some(2.));
        world.step().unwrap();
        assert!(!world.parts[0].frame.tags.contains_key("Ticks"));
        assert_eq!(world.parts[0].frame.tags["Total"].as_f64(), Some(3.));
        assert_eq!(world.parts[0].frame.tags["Local"].as_f64(), Some(3.));

        // Add a second counter and a brand-new passive custom OIP package live.
        let c2 = json!({
            "id": "c2", "type": "part", "packageId": "test.counter",
            "position": [3, 2, 0], "rotationY": 0, "params": {"ticks": "Second"}
        });
        let mut rail = json!({
            "id": "rail", "type": "part", "packageId": "test.rail",
            "position": [0, 0, 2], "rotationY": 0, "params": {"length": 2}
        });
        let added = json!({
            "scene": {
                "parts": [c1, c2, rail],
                "packages": [counter_pkg, rail_pkg]
            }
        });
        assert!(edits.apply(&mut world, &added, CATALOG).unwrap());
        assert_eq!(world.parts.len(), 3);
        world.step().unwrap();
        assert_eq!(world.parts[0].frame.tags["Total"].as_f64(), Some(4.));
        assert_eq!(world.parts[1].frame.tags["Second"].as_f64(), Some(1.));

        // Resize the passive custom OIP part live.
        rail["params"]["length"] = 4.into();
        assert!(
            edits
                .apply(&mut world, &json!({"changes": [[2, rail]]}), CATALOG)
                .unwrap()
        );
        let handle = world.contact.as_ref().unwrap().0;
        let rail_body = edits.bodies["rail"][0];
        assert!(bridge::bounds(handle, rail_body));
        assert_eq!(read(handle, 6)[0], -2.);
        assert_eq!(read(handle, 6)[3], 2.);

        // Remove both custom scripted parts live.
        assert!(
            edits
                .apply(&mut world, &json!({"scene": {"parts": [c1]}}), CATALOG)
                .unwrap()
        );
        assert_eq!(world.parts.len(), 1);
        assert!(!edits.bodies.contains_key("c2"));
        assert!(!edits.bodies.contains_key("rail"));

        // Add and remove a brand-new custom OIP passive cargo package live.
        let tote = json!({
            "id": "tote", "type": "part", "packageId": "test.crate",
            "position": [0, 1, 0], "rotationY": 0, "params": {}
        });
        assert!(
            edits
                .apply(
                    &mut world,
                    &json!({"scene": {"parts": [c1, tote], "packages": [counter_pkg, crate_pkg]}}),
                    CATALOG
                )
                .unwrap()
        );
        assert_eq!(world.products(), 1);
        world.step().unwrap();
        assert!(
            edits
                .apply(&mut world, &json!({"scene": {"parts": [c1]}}), CATALOG)
                .unwrap()
        );
        assert_eq!(world.products(), 0);
    }
}
