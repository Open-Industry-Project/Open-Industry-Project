//! Split a line into independent controllers. Only cross-controller links
//! use the simulated network. Local links and settings use arena bindings.
use super::*;
use oip_plc_compiler::MachineLibrary;
use std::collections::HashMap;

pub(super) fn parameters(programs: &[Value]) -> Value {
    let mut fixed = json!({});
    for p in programs {
        let Some(name) = p["name"].as_str() else {
            continue;
        };
        for param in rows(p, "parameters") {
            for target in rows(param, "targets") {
                if target["kind"] == "plc"
                    && let Some(var) = target["variable"].as_str()
                {
                    fixed[format!("{name}.{var}")] = param["value"].clone();
                }
            }
        }
    }
    fixed
}

fn device_source(device: &Value, run: &mut Value, links: &mut Vec<Value>) -> Result<(), String> {
    let name = identifier(&device["name"])?;
    let source = device["source"].as_str().ok_or("Missing device source")?;
    let ms = device["scanMs"]
        .as_f64()
        .filter(|v| *v > 0.)
        .ok_or("Invalid device scan period")?;
    let tasks = device["tasks"]
        .as_array()
        .ok_or("Missing device tasks")?
        .iter()
        .collect::<Vec<_>>();
    let programs = device["programs"]
        .as_array()
        .ok_or("Missing device programs")?
        .iter()
        .collect::<Vec<_>>();
    let mut bindings = Vec::new();
    for item in &programs {
        if item["binding"].is_string() {
            bindings.push(json!({"local":item["name"],"publicName":identifier(&item["binding"])?}));
        }
    }
    let public = |value: &Value| -> Result<String, String> {
        let tag = value.as_str().ok_or("Invalid device link")?;
        if let Some((root, path)) = tag.split_once('.')
            && let Some(b) = bindings.iter().find(|b| b["local"] == root)
        {
            return Ok(format!("{}.{path}", b["publicName"].as_str().unwrap()));
        }
        Ok(format!("{name}::{tag}"))
    };
    for link in rows(device, "links") {
        links.push(json!({"from":public(&link["from"])?,"to":public(&link["to"])?}));
    }
    run["source"] = scheduled(source, &tasks, &programs)?.into();
    run["periodSec"] = (ms / 1000.).into();
    run["device"] = json!({"name":name,"bindings":bindings});
    Ok(())
}

pub(super) fn build(
    source: &str,
    doc: &Source,
    table: &Value,
    tasks: &[&Value],
    programs: &[&Value],
    ms: f64,
    wired: Value,
) -> Result<Vec<Value>, String> {
    let mut owners = HashMap::new();
    let mut groups = vec![(None, Vec::new())];
    let mut by_name = HashMap::new();
    let mut add = |name: &str| {
        *by_name.entry(name.to_string()).or_insert_with(|| {
            let index = groups.len();
            groups.push((Some(name.to_owned()), Vec::new()));
            index
        })
    };
    let mut assignments = Vec::new();
    for &p in programs {
        if p["machinePlc"].is_null() && p["type"].is_null() && source.trim().is_empty() {
            continue;
        }
        let i = if p["machinePlc"].is_string() {
            let i = add(identifier(&p["machinePlc"])?);
            owners.insert(identifier(&p["name"])?, i);
            i
        } else {
            0
        };
        assignments.push((i, p));
    }
    let mut devices = HashMap::new();
    for device in rows(table, "devices") {
        let i = add(identifier(&device["name"])?);
        if devices.insert(i, device).is_some() {
            return Err("Duplicate device name".into());
        }
    }
    for (i, p) in assignments {
        groups[i].1.push(p);
    }
    let mut links = rows(table, "links").to_vec();
    let mut runs = Vec::new();
    let mut library = None;
    for (i, (name, instances)) in groups.into_iter().enumerate() {
        let mut run = json!({
            "controller":name.as_ref().map(|n|format!("$machine/{n}")),
            "instances":instances.iter().map(|p|&p["name"]).collect::<Vec<_>>(),
            "periodSec":ms/1000.,
            "wired":{"inputs":[],"outputs":[],"parameters":{},"links":[]}
        });
        if let Some(name) = name {
            run["machinePlc"] = name.into();
        } else if owners.is_empty() {
            run["projectAliases"] = true.into();
        }
        if let Some(device) = devices.get(&i) {
            device_source(device, &mut run, &mut links)?;
        } else if instances.is_empty() {
            run["source"] = "".into();
        } else {
            let assigned = instances
                .iter()
                .filter_map(|p| p["task"].as_str().map(str::to_ascii_uppercase))
                .collect::<HashSet<_>>();
            let tasks = tasks
                .iter()
                .copied()
                .filter(|t| {
                    t["name"]
                        .as_str()
                        .is_some_and(|n| assigned.contains(&n.to_ascii_uppercase()))
                })
                .collect::<Vec<_>>();
            let machine;
            let text = if i == 0 {
                source
            } else {
                let types = instances
                    .iter()
                    .map(|p| identifier(&p["type"]).map(str::to_ascii_uppercase))
                    .collect::<Result<HashSet<_>, _>>()?;
                machine = library
                    .get_or_insert_with(|| MachineLibrary::new(&doc.units))
                    .select(&types)?;
                &machine
            };
            run["source"] = scheduled(text, &tasks, &instances)?.into();
        }
        runs.push(run);
    }
    let owner = |tag: &str| {
        if let Some((name, _)) = tag.split_once("::")
            && let Some(&i) = by_name.get(name)
            && devices.contains_key(&i)
        {
            return i;
        }
        tag.split_once('.')
            .and_then(|(inst, _)| owners.get(inst))
            .copied()
            .unwrap_or(0)
    };
    for dir in ["inputs", "outputs"] {
        for tag in rows(&wired, dir) {
            let name = tag.as_str().ok_or("Invalid machine tag")?;
            runs[owner(name)]["wired"][dir]
                .as_array_mut()
                .unwrap()
                .push(tag.clone());
        }
    }
    for (name, value) in parameters(rows(table, "programs")).as_object().unwrap() {
        runs[owner(name)]["wired"]["parameters"][name] = value.clone();
    }
    let mut network = Vec::new();
    for mut link in links {
        let from = link["from"].as_str().ok_or("Invalid PLC link source")?;
        let to = link["to"].as_str().ok_or("Invalid PLC link destination")?;
        let target = owner(to);
        if owner(from) == target {
            runs[target]["wired"]["links"]
                .as_array_mut()
                .unwrap()
                .push(json!({"from":from,"to":to}));
        } else {
            if let Some(id) = link["connection"].as_str()
                && let Some(connection) = rows(table, "connections").iter().find(|c| c["id"] == id)
                && let Some(delay) = connection["delayMs"].as_u64().filter(|d| *d > 0)
            {
                link["delayMs"] = delay.into();
            }
            network.push(link);
        }
    }
    runs[0]["network"] = Value::Array(network);
    Ok(runs)
}
