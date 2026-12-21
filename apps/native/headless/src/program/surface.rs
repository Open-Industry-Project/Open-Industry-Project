//! JSON adapter over `oip_plc_compiler::surface` for the native headless program worker.
use oip_plc_compiler::{ArrayPort, Image, surface::scalar_name, surface_from_image};
use serde_json::{Map, Value, json};

pub(super) struct CompiledInfo {
    pub surface: Value,
    pub tasks: Value,
    pub kinds: Map<String, Value>,
}

fn column(p: &ArrayPort) -> Value {
    let mut port = json!({"name": p.name, "lo": p.lo, "hi": p.hi, "type": scalar_name(p.scalar)});
    if let Some(alias) = &p.alias {
        port["alias"] = alias.as_str().into();
    }
    if !p.suffix.is_empty() {
        port["suffix"] = p.suffix.as_str().into();
    }
    match p.direction {
        1 => port["dir"] = "in".into(),
        2 => port["dir"] = "out".into(),
        _ => {}
    }
    port
}

pub(super) fn info_from_image(image: &Image, tags: &Value) -> CompiledInfo {
    let asked_tags: Vec<&str> = tags
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let info = surface_from_image(image, &asked_tags);
    let mut vars = Map::new();
    for (name, v) in info.surface.vars {
        let mut entry = json!({
            "type": v.type_name,
            "constant": v.constant,
        });
        if let Some(loc) = v.location {
            entry["location"] = loc.into();
        }
        vars.insert(name, entry);
    }
    let mut wide = Map::new();
    for (name, t) in info.surface.wide {
        wide.insert(name, Value::String(t.to_owned()));
    }
    let aliases: Vec<Value> = info
        .surface
        .aliases
        .into_iter()
        .map(|(a, b)| json!([a, b]))
        .collect();
    let mut surface = json!({
        "inputs": info.surface.inputs,
        "outputs": info.surface.outputs,
        "bindable": info.surface.bindable,
        "aliases": aliases,
        "vars": vars,
        "wide": wide,
    });
    if !info.surface.array_ports.is_empty() {
        surface["arrayPorts"] = Value::Array(info.surface.array_ports.iter().map(column).collect());
    }
    let tasks: Vec<Value> = info
        .tasks
        .into_iter()
        .map(|t| {
            let mut row = json!({
                "name": t.name,
                "kind": t.kind,
                "periodSec": t.period_sec,
                "priority": t.priority,
                "programs": t.programs,
            });
            if let Some(trigger) = t.trigger {
                row["trigger"] = trigger.into();
            }
            row
        })
        .collect();
    let kinds: Map<String, Value> = info
        .kinds
        .into_iter()
        .map(|(k, v)| (k, Value::String(v.to_owned())))
        .collect();
    CompiledInfo {
        surface,
        tasks: Value::Array(tasks),
        kinds,
    }
}
