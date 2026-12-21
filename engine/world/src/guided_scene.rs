//! Bind stock conveyor lines from live placements without starting a script host.
//! Any unrecognised definition, override or solver layout needs the full compiler.
mod conveyor;
mod layout;
mod product;
mod rig;
#[cfg(test)]
mod tests;

use crate::bus::tag;
use crate::contact_scene::beam_direction;
use crate::contact_scene::building::Building;
use crate::contact_scene::conveyor::{field, resolve, rotate, skewed};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

fn place(row: &mut Value, part: &Value, rig: bool) -> Option<()> {
    row["id"] = part["id"].clone();
    let position = part["position"].as_array()?;
    if position.len() != 3 {
        return None;
    }
    let yaw = part["rotationY"].as_f64()?;
    let q = [0., libm::sin(yaw / 2.), 0., libm::cos(yaw / 2.)];
    let local = [row["x"].as_f64()?, row["y"].as_f64()?, row["z"].as_f64()?];
    let relative = if rig {
        rotate(q, local)
    } else {
        let (c, s) = (libm::cos(yaw), libm::sin(yaw));
        [
            local[0] * c + local[2] * s,
            local[1],
            local[2] * c - local[0] * s,
        ]
    };
    if row["yaw"].is_number() {
        row["yaw"] = (row["yaw"].as_f64()? + yaw).into();
    }
    if row["dx"].is_number() {
        let dir = beam_direction(
            q,
            [
                row["dx"].as_f64()?,
                row["dy"].as_f64()?,
                row["dz"].as_f64()?,
            ],
        )?;
        for (key, v) in ["dx", "dy", "dz"].into_iter().zip(dir) {
            row[key] = v.into();
        }
    }
    for (i, field) in ["x", "y", "z"].into_iter().enumerate() {
        let value = position[i].as_f64()? + relative[i];
        if !value.is_finite() {
            return None;
        }
        row[field] = value.into();
    }
    Some(())
}

fn configure(
    row: &mut Value,
    kind: &str,
    part: &Value,
    recipe: &Value,
    device: Option<&Value>,
) -> Option<()> {
    let p = &part["params"];
    let mut bind_drive = false;
    for (key, value) in p.as_object()? {
        if recipe["defaults"].get(key) == Some(value) {
            continue;
        }
        match (kind, key.as_str()) {
            ("belts", _) if field(recipe, key) => (),
            (_, "enableComms") if *value == true => (),
            ("belts", "standHeight") if value.is_number() => (),
            ("belts", _)
                if device?["device"]["fields"]
                    .as_array()?
                    .iter()
                    .any(|k| k == key) =>
            {
                bind_drive = true;
            }
            ("eyes", "tag") => row["tag"] = tag(value)?,
            ("eyes", "normallyClosed") => row["normallyClosed"] = value.as_bool()?.into(),
            ("eyes", "maxRange")
                if value.as_f64()? > 0. && value.as_f64()? <= row["range"].as_f64()? =>
            {
                row["range"] = value.clone()
            }
            _ => return None,
        }
    }
    if bind_drive {
        let mut ops = crate::project::oip::device_ops(device?, part).ok()?;
        if ops.len() != 1 || ops[0]["kind"] != "surfaceDrive" || ops[0].get("runFrom").is_some() {
            return None;
        }
        row["drive"] = ops.pop()?;
    }
    Some(())
}

fn outputs(spec: &Value) -> Option<Value> {
    let mut names = Vec::new();
    let mut parts = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |key: &Value, row: &Value| {
        if key != "" {
            if !seen.insert(key.as_str()?.to_owned()) {
                return None;
            }
            names.push(key.clone());
            parts.push(row["id"].clone());
        }
        Some(())
    };
    for row in spec["belts"].as_array()? {
        add(&row["drive"]["running"], row)?;
        add(&row["drive"]["velocity"], row)?;
        if let Some(encoder) = row["drive"].get("encoder") {
            add(&encoder["encoderKey"], row)?;
            add(&encoder["pulseKey"], row)?;
        }
    }
    for row in spec["sinks"].as_array()? {
        for key in ["count", "rate", "cycle"] {
            add(&row["op"][key], row)?;
        }
    }
    for row in spec["controls"].as_array()? {
        add(&row["output"], row)?;
    }
    for row in spec["spawners"].as_array()? {
        add(&row["countTag"], row)?;
    }
    for row in spec["eyes"].as_array()? {
        add(&row["tag"], row)?;
    }
    Some(json!({"names":names,"parts":parts}))
}

pub(super) fn compile(plan: &Value, request: &Value, driven: &HashSet<String>) -> Option<Value> {
    let scene = &request["scene"];
    let binding = &plan["binding"];
    let catalog = &binding["catalog"];
    if scene["version"] != binding["scene"]["version"] {
        return None;
    }
    let recipes = catalog["recipes"].as_array()?;
    let mut library = HashMap::new();
    let mut devices = HashMap::new();
    for pkg in scene["packages"].as_array()? {
        let id = pkg["id"].as_str()?;
        let matching = |r: &&Value| {
            r["id"] == id && r["signature"].is_string() && r["signature"] == pkg["signature"]
        };
        let device = catalog["contact"].as_array()?.iter().find(matching);
        if let Some(device) = device {
            devices.insert(id, device);
        }
        // A copied controller keeps its package identity. Reuse the lane
        // specification only after the source compiler verified its template.
        let guided = device.and_then(|d| d.get("guidedRecipe")).unwrap_or(pkg);
        let row = recipes
            .iter()
            .find(|r| {
                r["signature"].is_string()
                    && r["id"] == guided["id"]
                    && r["signature"] == guided["signature"]
            })
            .or(device)?;
        if library.insert(id, row).is_some() {
            return None;
        }
    }

    let mut parts = Vec::new();
    let mut seen = HashSet::new();
    let mut spec = json!({"belts":[],"solids":[],"eyes":[],"spawners":[],"sinks":[],"authored":[],"controls":[],"stops":[]});
    let mut products = json!({"keys":[],"shapeRefs":{},"rotations":[]});
    let mut stock = Vec::new();
    let mut guards = Vec::new();
    let mut ground_half = catalog["groundHalf"].as_f64()?;
    let cuts = crate::project::rig::structure::resolve(
        scene["parts"]
            .as_array()?
            .iter()
            .filter_map(|part| Some((part, *devices.get(part["packageId"].as_str()?)?))),
    )?;
    let beds = resolve(
        scene["parts"]
            .as_array()?
            .iter()
            .filter_map(|part| Some((part, *library.get(part["packageId"].as_str()?)?))),
    )?;
    for part in scene["parts"].as_array()? {
        let id = part["id"].as_str()?;
        if !seen.insert(id) {
            return None;
        }
        match part["type"].as_str()? {
            "group" | "annotation" => continue,
            "building" => {
                let building = Building::new(part)?;
                building.guided(id, spec["solids"].as_array_mut()?);
                ground_half = ground_half.max(building.half);
                continue;
            }
            "part" => (),
            _ => return None,
        }
        if crate::contact_scene::tilted(part) {
            return None;
        }
        let package = part["packageId"].as_str()?;
        let recipe = library.get(package)?;
        if skewed(recipe, part) {
            return None;
        }
        if let Some(device) = cuts.get(id).or_else(|| devices.get(package).copied())
            && (device["geometry"].is_object() || recipe.get("spec").is_none())
        {
            rig::bind(&mut spec, &mut guards, device, part)?;
            parts.push(json!({"id":id,"kind":"passive"}));
            continue;
        }
        let origin = &recipe["spec"];
        let kind = ["belts", "eyes", "spawners", "authored"]
            .into_iter()
            .find(|k| origin[*k][0].is_object())?;
        let mut row = origin[kind][0].clone();
        let device = devices.get(package).copied();
        let key = if matches!(kind, "authored" | "spawners") {
            let product = library.get(row["product"].as_str()?)?;
            if product["spec"]["authored"][0]["product"] != row["product"] {
                return None;
            }
            Some(product::bind(
                &mut row,
                kind,
                part,
                recipe,
                device,
                &mut products["shapeRefs"],
            )?)
        } else {
            configure(&mut row, kind, part, recipe, device)?;
            None
        };
        if kind == "belts" {
            let bed = beds.get(id)?;
            conveyor::deck(&mut row, bed, part["position"][1].as_f64()?)?;
            conveyor::guards(&mut guards, bed, part)?;
        }
        place(&mut row, part, kind == "eyes")?;
        if kind != "authored" {
            parts.push(json!({"id":id,"kind":"passive"}));
        }
        if kind == "eyes" {
            row["precedingFeeds"] = spec["spawners"].as_array()?.len().into();
        }
        if let Some(key) = key {
            if kind == "authored" {
                stock.push(Value::from(key));
            } else {
                // The component adds the offset before the half height.
                row["y"] = (part["position"][1].as_f64()?
                    + recipe["baseOffset"].as_f64()?
                    + row["hy"].as_f64()?)
                .into();
                products["keys"].as_array_mut()?.push(key.into());
                let half = row["yaw"].as_f64()? / 2.;
                products["rotations"].as_array_mut()?.push(json!([
                    0,
                    libm::sin(half),
                    0,
                    libm::cos(half)
                ]));
            }
        }
        spec[kind].as_array_mut()?.push(row);
        if kind == "belts" {
            continue;
        }
        for wall in origin["solids"].as_array()? {
            let mut wall = wall.clone();
            place(&mut wall, part, true)?;
            spec["solids"].as_array_mut()?.push(wall);
        }
    }
    // A floor case needs gravity. A sensor or PLC alone has no cargo.
    // Let the shared planner decide both, including when there are no belts.
    spec["solids"].as_array_mut()?.extend(guards);
    products["keys"].as_array_mut()?.extend(stock);
    if super::guided::drives_eye(&spec, driven) {
        return crate::contact_scene::compile_with_beds(plan, request, Some(&beds));
    }
    let layout = match layout::solve(&spec, ground_half, catalog["groundFriction"].as_f64()?)? {
        layout::Layout::Guided(layout) => layout,
        layout::Layout::Contact => {
            return crate::contact_scene::compile_with_beds(plan, request, Some(&beds));
        }
    };
    let outputs = outputs(&spec)?;
    Some(
        json!({"version":1,"hz":request["hz"],"plc":null,"parts":parts,
        "guided":{"spec":spec,"layout":layout,"products":products,"outputs":outputs}}),
    )
}
