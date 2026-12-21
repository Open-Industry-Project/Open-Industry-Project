//! Select the active machine for a headless run. Keep the original loader's
//! document intact for the editor, which can open the other scenes too.
use crate::{from_value, load, validate_test, Result};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

pub fn sim_hz(project: &Value) -> u32 {
    project["simHz"]
        .as_f64()
        .unwrap_or(60.)
        .round()
        .clamp(60., 1000.) as u32
}

pub fn open_for_run(path: impl AsRef<Path>, builtins: &HashSet<String>) -> Result<Value> {
    normalize(load(path)?, builtins)
}

/// The host limit applies to both the input and the sum of decoded files.
pub fn open_bytes_for_run(
    bytes: Vec<u8>,
    limit: usize,
    builtins: &HashSet<String>,
) -> Result<Value> {
    normalize(crate::decode(bytes, limit)?, builtins)
}

pub fn prepare(project: Value, builtins: &HashSet<String>) -> Result<Value> {
    normalize(from_value(project)?, builtins)
}

/// Scene parents describe direct ownership. Their children already have world
/// poses. Check the complete topology before applying a project or live edit.
pub fn parent_map<'a>(
    parts: impl IntoIterator<Item = &'a Value>,
) -> Result<HashMap<String, String>> {
    let mut ids = HashMap::new();
    let mut parents = HashMap::new();
    for part in parts {
        let id = part["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Missing part id")?;
        if ids.insert(id, None).is_some() {
            return Err(format!("Duplicate part {id}"));
        }
        match &part["parent"] {
            Value::Null => (),
            Value::String(parent) if parent.is_empty() => (),
            Value::String(parent) => {
                parents.insert(id.to_owned(), parent.clone());
            }
            _ => return Err(format!("part {id} needs a parent id")),
        }
    }
    // A chain reached by the same walk twice is cyclic. If an earlier walk
    // reached it, that whole suffix has already been checked.
    for (walk, child) in parents.keys().enumerate() {
        let mut id = child;
        while let Some(parent) = parents.get(id) {
            let seen = ids
                .get_mut(parent.as_str())
                .ok_or_else(|| format!("part {id} has unknown parent {parent}"))?;
            if *seen == Some(walk) {
                return Err(format!("parent cycle at part {parent}"));
            }
            if seen.is_some() {
                break;
            }
            *seen = Some(walk);
            id = parent;
        }
    }
    Ok(parents)
}

fn normalize(mut project: Value, builtins: &HashSet<String>) -> Result<Value> {
    let mut active_id = None;
    let mut scene_ids = HashSet::new();
    if matches!(project["version"].as_u64(), Some(2 | 3)) {
        let mut scenes = project["scenes"].take();
        let scenes = scenes.as_array_mut().unwrap();
        scene_ids.extend(scenes.iter().map(|s| s["id"].as_str().unwrap().to_owned()));
        let index = project["activeScene"]
            .as_u64()
            .filter(|&v| v < scenes.len() as u64)
            .unwrap_or(0);
        let active = &mut scenes[index as usize];
        active_id = active["id"].as_str().map(str::to_owned);
        let root = project.as_object_mut().unwrap();
        for field in [
            "scene",
            "stProgram",
            "stScanMs",
            "controller",
            "simHz",
            "stDialect",
        ] {
            if let Some(value) = active.as_object_mut().unwrap().remove(field) {
                root.insert(field.into(), value);
            }
        }
        root.remove("scenes");
        root.remove("activeScene");
    }
    let root = project.as_object_mut().unwrap();
    if let Some(value) = root.get_mut("tests") {
        let tests = value.as_array_mut().ok_or("tests must be an array")?;
        for (i, spec) in tests.iter().enumerate() {
            validate_test(spec).map_err(|e| format!("tests[{i}].{e}"))?;
            if let Some(scene) = spec["scene"].as_str() {
                if active_id.is_some() && !scene_ids.contains(scene) {
                    return Err(format!("tests[{i}] refers to unknown scene {scene}"));
                }
            }
        }
        tests.retain_mut(|test| {
            let id = test.as_object_mut().unwrap().remove("scene");
            active_id.is_none()
                || id.is_none()
                || id.as_ref().and_then(Value::as_str) == active_id.as_deref()
        });
    }
    if root.get("stProgram").is_some_and(|s| !s.is_string()) {
        return Err("stProgram must be text".into());
    }
    if root.get("controller").is_some_and(|v| !v.is_object()) {
        return Err("controller must be an object".into());
    }
    root.remove("stDialect");
    root.remove("assemblies");
    if project["name"].as_str().is_none_or(str::is_empty) {
        project["name"] = "Untitled Project".into();
    }
    let mut packages = project
        .as_object_mut()
        .unwrap()
        .remove("packages")
        .and_then(|p| match p {
            Value::Array(rows) => Some(rows),
            _ => None,
        })
        .unwrap_or_default();
    let mut ids: HashSet<_> = packages
        .iter()
        .map(|p| p["id"].as_str().unwrap().to_owned())
        .collect();
    let scene = &mut project["scene"];
    if let Some(Value::Array(rows)) = scene.as_object_mut().unwrap().remove("packages") {
        for pkg in rows {
            let id = pkg["id"].as_str().unwrap();
            if builtins.contains(id) && pkg["origin"]["app"].is_null() {
                continue;
            }
            if ids.insert(id.to_owned()) {
                packages.push(pkg);
            }
        }
    }
    for pkg in &packages {
        if !pkg["behavior"].is_string() || !pkg["geometry"].is_object() {
            return Err(format!("package {} needs behavior and geometry", pkg["id"]));
        }
    }
    let parts = scene["parts"].as_array_mut().unwrap();
    for p in parts.iter_mut() {
        if p["parent"] == "" || p["parent"].is_null() {
            p.as_object_mut().unwrap().remove("parent");
        }
        if p["type"] == "part" {
            let id = p["packageId"].as_str().unwrap();
            if !ids.contains(id) && !builtins.contains(id) {
                return Err(format!("part {} refers to unknown package {id}", p["id"]));
            }
            if p.get("params").is_none() {
                p["params"] = Value::Object(Default::default());
            } else if !p["params"].is_object() {
                return Err(format!("part {} needs an object for params", p["id"]));
            }
        }
    }
    parent_map(parts.iter())?;
    project["packages"] = Value::Array(packages);
    project["simHz"] = sim_hz(&project).into();
    Ok(project)
}
