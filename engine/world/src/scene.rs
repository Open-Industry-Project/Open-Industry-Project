//! Bind a live scene to the immutable collision and device data in a factory.
//! A mismatch asks the sandbox for a fresh plan before any world is created.
use serde_json::Value;
use std::collections::{HashMap, HashSet};

fn verify_packages(expected: &Value, actual: &Value) -> Result<(), String> {
    let mut packages = HashMap::new();
    for pkg in actual.as_array().ok_or("missing packages")? {
        let id = pkg["id"].as_str().ok_or("missing package id")?;
        if packages.insert(id, &pkg["signature"]).is_some() {
            return Err(format!("duplicate package {id}"));
        }
    }
    for pkg in expected.as_array().ok_or("missing package definitions")? {
        let id = pkg["id"].as_str().ok_or("missing package id")?;
        if !pkg["signature"].is_string() || packages.remove(id) != Some(&pkg["signature"]) {
            return Err(format!("changed package {id}"));
        }
    }
    if !packages.is_empty() {
        return Err("additional package definitions".into());
    }
    Ok(())
}

type Endpoints = HashMap<String, (u8, oip_plc_compiler::Scalar)>;

/// Without an editor surface, validate all local and network links together.
/// A linked input may have only one writer across the entire line.
fn validate_links(runs: &[Value], ports: &[Value], endpoints: &Endpoints) -> Result<(), String> {
    let mut writers = HashSet::new();
    for (run, port) in runs.iter().zip(ports) {
        if run["controller"].is_string() && run["machinePlc"].is_null() {
            continue;
        }
        for input in run["wired"]["inputs"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            writers.insert(port["aliases"][input].as_str().unwrap_or(input));
        }
    }
    for run in runs {
        for link in [&run["wired"]["links"], &run["network"]]
            .into_iter().filter_map(Value::as_array).flatten()
        {
            let from = link["from"].as_str().ok_or("Missing PLC link source")?;
            let to = link["to"].as_str().ok_or("Missing PLC link destination")?;
            match (endpoints.get(from), endpoints.get(to)) {
                (Some((2, a)), Some((1, b))) if a == b => {}
                _ => return Err(format!("A PLC link from {from} to {to} requires matching declared ports")),
            }
            if !writers.insert(to) {
                return Err(format!("More than one writer drives PLC input {to}"));
            }
        }
    }
    Ok(())
}

/// Derive `{ inputs, outputs, aliases }` directly from compiled ST source when
/// a mid-run or replayed `runProgram` carries no precomputed `nativePorts`.
fn ports_from_source(
    source: &str,
    qualify: bool,
    device: &Value,
    wired: &Value,
    mut endpoints: Option<&mut Endpoints>,
    network: &HashSet<&str>,
) -> Result<Value, String> {
    if source.is_empty() {
        return Ok(serde_json::json!({"inputs": [], "outputs": [], "aliases": {}}));
    }
    let (_, image) = crate::plc::compile_controller(source, device, wired, network.iter().copied())?;
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    let mut bindable = Vec::new();
    let mut directions = HashMap::new();
    let explicit = wired["inputs"].is_array() || wired["outputs"].is_array();
    let requested = std::cell::LazyCell::new(|| {
        ["inputs", "outputs"].map(|key| {
            wired[key].as_array().map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<HashSet<_>>()
            })
        })
    });
    let mut addresses = HashSet::new();
    let mut add = |prefix: &str, f: &oip_plc_compiler::Field| {
        // A 64-bit integer can be watched exactly but has no scene tag type.
        if explicit && crate::plc::port_kind(f).is_none() {
            return;
        }
        if let Some(loc) = &f.location {
            let local = loc.split_once("::").map_or(loc.as_str(), |(_, tag)| tag);
            // Long-word addresses stay local even when they hold LREAL.
            if explicit && (local.starts_with("%IL") || local.starts_with("%QL")) {
                return;
            }
            if addresses.insert(loc.clone()) {
                if local.starts_with("%I") { inputs.push(loc.clone()); }
                if local.starts_with("%Q") { outputs.push(loc.clone()); }
            }
            return;
        }
        if f.hidden || f.scalar.is_none() {
            return;
        }
        let sec = if (4..=6).contains(&f.section) {
            f.section - 4
        } else {
            f.section
        };
        let name = if prefix.is_empty() {
            f.name.clone()
        } else {
            format!("{prefix}.{}", f.name)
        };
        if matches!(sec, 1 | 2) && !f.constant
            && let Some(ports) = endpoints.as_deref_mut()
        {
            ports.insert(name.clone(), (sec, f.scalar.unwrap()));
        }
        // An explicit wiring list selects individual array elements, even
        // when the declaration sets their direction. A network endpoint
        // still needs its pin when no part reads or writes that element.
        if matches!(sec, 1 | 2)
            && f.name.contains(['.', '['])
            && !network.contains(name.as_str())
            && let Some(selected) = &requested[usize::from(sec - 1)]
        {
            // Other flattened aggregates are only visible in Watch.
            if crate::plc::array_element(f)
                && (selected.contains(name.as_str()) || selected.contains(f.name.as_str()))
            {
                directions.insert(name.clone(), sec);
                bindable.push(name);
            }
            return;
        }
        match sec {
            1 => inputs.push(name),
            2 => outputs.push(name),
            0 | 3 if !f.constant && (!f.name.contains(['.', '[']) || crate::plc::array_element(f)) => {
                bindable.push(name);
            }
            _ => {}
        }
    };
    for f in &image.globals.fields {
        add("", f);
    }
    let mut aliases = serde_json::Map::new();
    let mut watch_instance = None;
    if let Some(schedule) = &image.schedule {
        let programs: Vec<_> = std::iter::once(&image.main).chain(&image.others).collect();
        for inst in &schedule.instances {
            if let Some(rec) = programs.get(inst.program) {
                let prefix = if rec.name.is_empty() { "" } else { inst.name.as_str() };
                for f in &rec.fields {
                    add(prefix, f);
                }
            }
        }
        if !qualify && schedule.instances.len() == 1 {
            let prefix = format!("{}.", schedule.instances[0].name);
            watch_instance = Some(prefix.clone());
            let upper = prefix.to_ascii_uppercase();
            let shared = crate::plc::SharedArrayRoots::new(&image);
            let all: Vec<&str> = inputs
                .iter()
                .chain(&outputs)
                .chain(&bindable)
                .map(String::as_str)
                .collect();
            let taken: HashSet<String> = all
                .iter()
                .copied()
                // Watch-only globals also reserve their declared names.
                .chain(image.globals.fields.iter()
                    .filter(|f| !f.hidden && f.scalar.is_some()
                        && (f.location.is_some() || f.constant || crate::plc::port_kind(f).is_none()))
                    .map(|f| f.name.as_str()))
                .filter(|n| !n.to_ascii_uppercase().starts_with(&upper))
                .map(|n| n.to_ascii_uppercase())
                .collect();
            for n in all {
                if n.to_ascii_uppercase().starts_with(&upper) {
                    let bare = &n[prefix.len()..];
                    if !bare.is_empty()
                        && !shared.shadows(bare)
                        && !taken.contains(&bare.to_ascii_uppercase())
                        && !aliases.contains_key(bare)
                    {
                        aliases.insert(bare.to_owned(), Value::String(n.to_owned()));
                    }
                }
            }
        }
    } else {
        for f in &image.main.fields {
            add("", f);
        }
    }
    // Preserve declaration order. Each alias immediately follows its qualified
    // port. Only a bindable ordinary variable can acquire a direction from wiring.
    let bare: HashMap<_, _> = aliases.iter().filter_map(|(short, full)| Some((full.as_str()?, short))).collect();
    let extend = |names: &mut Vec<String>| {
        let previous = std::mem::take(names);
        for name in previous {
            let alias = bare.get(name.as_str()).copied();
            names.push(name);
            if let Some(alias) = alias { names.push(alias.clone()); }
        }
    };
    extend(&mut inputs);
    extend(&mut outputs);
    extend(&mut bindable);
    let mut allowed: HashSet<_> = bindable.into_iter().collect();
    for name in inputs.iter().chain(&outputs) { allowed.remove(name); }
    for (key, dir, target) in [("inputs", 1, &mut inputs), ("outputs", 2, &mut outputs)] {
        for name in wired[key].as_array().into_iter().flatten().filter_map(Value::as_str) {
            let full = aliases.get(name).and_then(Value::as_str).unwrap_or(name);
            if directions.get(full).is_some_and(|d| *d != dir) {
                continue;
            }
            if allowed.remove(name) { target.push(name.to_owned()); }
        }
    }
    let mut ports = serde_json::json!({"inputs": inputs, "outputs": outputs, "aliases": aliases});
    if let Some(prefix) = watch_instance {
        ports["watchInstance"] = Value::String(prefix);
    }
    Ok(ports)
}

pub(crate) fn derive_ports(runs: &[Value]) -> Result<Vec<Value>, String> {
    let distributed = runs.iter().any(|r| r["machinePlc"].is_string());
    let network: HashSet<_> = runs
        .iter()
        .filter_map(|r| r["network"].as_array())
        .flatten()
        .flat_map(|link| [link["from"].as_str(), link["to"].as_str()])
        .flatten()
        .collect();
    let mut endpoints = runs.iter()
        .any(|r| [&r["wired"]["links"], &r["network"]].iter()
            .any(|v| v.as_array().is_some_and(|a| !a.is_empty())))
        .then(Endpoints::new);
    let derived = runs
        .iter()
        .map(|r| {
            let is_machine = r["machinePlc"].is_string();
            let qualify = (is_machine || (distributed && r["controller"].is_null()))
                && r["projectAliases"] != true;
            let src = r["source"].as_str().unwrap_or("");
            let on_line = is_machine || r["controller"].is_null();
            if r["module"].is_object() {
                let module = crate::plc::load_module(&r["module"])?;
                if on_line && let Some(all) = &mut endpoints {
                    all.extend(module.endpoints().map(|(n, way, kind)| (n, (way, kind))));
                }
                return Ok(module.ports(qualify, &r["wired"]));
            }
            ports_from_source(
                src,
                qualify,
                &r["device"],
                &r["wired"],
                endpoints.as_mut().filter(|_| on_line),
                &network,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(types) = endpoints {
        validate_links(runs, &derived, &types)?;
    }
    Ok(derived)
}

/// The same ownership check that rejects duplicate outputs also tells
/// the scene compiler which sensors must display a PLC command.
#[derive(Debug, Default)]
pub(crate) struct ControllerBinding {
    pub(crate) config: Value,
    outputs: HashSet<String>,
}

pub(crate) fn controller_for_runs(
    runs: &[Value],
    ports: Option<&Value>,
    hz: u32,
) -> Result<Option<ControllerBinding>, String> {
    if runs.is_empty() {
        return Ok(None);
    }
    // Only the script worker may have the engine for this module.
    for run in runs {
        if run["module"].is_object() && crate::plc::load_module(&run["module"]).is_err() {
            return Ok(None);
        }
    }
    let derived: Vec<Value>;
    let port_slice: Vec<&Value> = if let Some(p) = ports.filter(|v| !v.is_null()) {
        if let Some(arr) = p.as_array() {
            if arr.len() != runs.len() {
                return Ok(None);
            }
            arr.iter().collect()
        } else if runs.len() == 1 {
            vec![p]
        } else {
            return Ok(None);
        }
    } else {
        derived = derive_ports(runs)?;
        derived.iter().collect()
    };
    let req = serde_json::json!({
        "hz": hz,
        "commands": [{"type": "runProgram", "runs": runs}],
        "ports": port_slice,
    });
    controller(&req).map(Some)
}

/// A sandbox or CLI plan can carry an editor request or a resolved controller.
pub(super) fn resolve_controller(plc: &mut Value) -> Result<(), String> {
    if plc.get("commands").is_some() {
        *plc = controller(plc)?.config;
    }
    Ok(())
}

fn controller(request: &Value) -> Result<ControllerBinding, String> {
    let commands = request["commands"]
        .as_array()
        .ok_or("missing initial commands")?;
    let mut programs = commands
        .iter()
        .enumerate()
        .filter(|(_, m)| m["type"] == "runProgram");
    let Some((attachment, program)) = programs.next() else {
        // A remote link can be the only controller. Its ownership and values
        // still arrive as ordered commands before the first parts step.
        return Ok(ControllerBinding::default());
    };
    // An early rebind has no controller. Only a later one ends the initial wiring.
    let mut driven = None;
    for (i, command) in commands.iter().enumerate() {
        if i > attachment && command["type"] == "rebindProgram" {
            break;
        }
        if command["type"] == "setDrivenTags" {
            driven = Some(command);
        }
    }
    let runs = program["runs"].as_array().ok_or("missing controller")?;
    // A module's manifest declares its ports, so the host may leave them out.
    let derived = match &request["ports"] {
        Value::Null if runs.iter().any(|r| r["module"].is_object()) => derive_ports(runs)?,
        _ => Vec::new(),
    };
    let ports = match request["ports"].as_array() {
        _ if !derived.is_empty() => derived.as_slice(),
        Some(all) => all.as_slice(),
        None => std::slice::from_ref(&request["ports"]),
    };
    if programs.next().is_some() || runs.is_empty() || runs.len() != ports.len() {
        return Err("different controllers".into());
    }
    let distributed = runs.iter().any(|r| r["machinePlc"].is_string());
    let grouped = distributed || runs.len() > 1 || !runs[0]["controller"].is_null();
    let mut members = Vec::new();
    let mut network = Vec::new();
    let mut outputs = HashSet::new();
    let absent = |v: &Value| v.is_null() || v.as_array().is_some_and(Vec::is_empty);
    for (run, ports) in runs.iter().zip(ports) {
        if !matches!(run.get("controller"), Some(Value::Null | Value::String(_)))
            || !(run["module"].is_null() || run["module"].is_object())
            || (!run["device"].is_null() && (!run["machinePlc"].is_string()
                || run["device"]["name"] != run["machinePlc"]))
            || !(run["machinePlc"].is_null() || run["machinePlc"].is_string())
            || !(run["network"].is_null() || run["network"].is_array())
            || !run["source"].is_string()
            || !(run["wired"]["links"].is_null() || run["wired"]["links"].is_array())
            || !(run["wired"]["parameters"].is_null() || run["wired"]["parameters"].is_object())
            || !ports["aliases"].is_object()
            || !ports["inputs"].is_array()
        {
            return Err("different program or wiring".into());
        }
        let is_machine = run["machinePlc"].is_string();
        if let Some(links) = run["network"].as_array() {
            network.extend(links.iter().cloned());
        }
        for port in ports["outputs"].as_array().ok_or("missing outputs")? {
            let name = port.as_str().ok_or("invalid output name")?;
            let key = match run["controller"].as_str() {
                Some(prefix) if !is_machine => format!("{prefix}::{name}"),
                _ => name.to_owned(),
            };
            if !outputs.insert(key) {
                return Err("duplicate output ownership".into());
            }
        }
        // Only field names come from the editor. Compile and resolve the offsets locally.
        let mut member = serde_json::json!({
            "source":run["source"], "periodSec":run["periodSec"], "hz":request["hz"],
            "inputs":ports["inputs"], "outputs":ports["outputs"], "aliases":ports["aliases"],
        });
        if run["module"].is_object() {
            member["module"] = run["module"].clone();
        }
        if let Some(size) = ports.get("watchSize") {
            member["watchSize"] = size.clone();
        }
        if let Some(prefix) = ports["watchInstance"].as_str() {
            member["watchInstance"] = Value::from(prefix);
        }
        if !absent(&run["wired"]["links"]) {
            member["links"] = run["wired"]["links"].clone();
        }
        if let Some(values) = run["wired"]["parameters"].as_object().filter(|v| !v.is_empty()) {
            member["parameters"] = Value::Object(values.clone());
        }
        if grouped {
            member["controller"] = run["controller"].clone();
            member["instances"] = run["instances"].clone();
            if is_machine {
                member["machinePlc"] = run["machinePlc"].clone();
                if !run["device"].is_null() {
                    member["device"] = run["device"].clone();
                }
            } else if distributed && run["controller"].is_null() && run["source"] == ""
                && run["module"].is_null()
            {
                member["networkOnly"] = Value::Bool(true);
            }
        }
        members.push(member);
    }
    if let Some(command) = driven {
        let tags = command["tags"].as_array().ok_or("missing driven tags")?;
        let names: HashSet<_> = tags.iter().filter_map(Value::as_str).collect();
        if outputs.iter().any(|name| !names.contains(name.as_str())) {
            return Err("different output ownership".into());
        }
    }
    let config = if grouped {
        let mut result = serde_json::json!({"hz": request["hz"], "members":members});
        if distributed {
            result["network"] = Value::Array(network);
        }
        result
    } else {
        members.remove(0)
    };
    Ok(ControllerBinding { config, outputs })
}

/// Resolve independent cargo directly from the scene. Units and gripped stock
/// also carry local transforms, so their layout has to match in full.
fn place_stock(plan: &mut Value, old: &Value, new: &Value) -> Option<()> {
    if old["type"] != "part" || old["packageId"] != "oip.box" {
        return None;
    }
    let mut placed = old.clone();
    placed["position"] = new["position"].clone();
    if placed != *new {
        return None;
    }
    let (row_id, item) =
        plan["cargo"]["stock"]
            .as_array()?
            .iter()
            .enumerate()
            .find(|(_, row)| {
                row["spec"]["partId"] == new["id"]
                    && row["spec"]["product"] == old["packageId"]
                    && row["spec"]["owned"] == false
                    && row["anchor"] == 0
                    && row["local"].is_null()
            })?;
    if plan["cargo"]["units"].as_array()?.iter().any(|unit| {
        unit["filed"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|r| r == row_id))
    }) {
        return None;
    }
    let body = usize::try_from(item["body"].as_u64()?)
        .ok()?
        .checked_sub(1)?;
    let words = plan["layout"]["bodies"]
        .get_mut(body)?
        .get_mut("words")?
        .as_array_mut()?;
    let coords = new["position"].as_array()?;
    if coords.len() != 3 {
        return None;
    }
    for (axis, value) in coords.iter().enumerate() {
        let word = words.get_mut(axis)?;
        let reference = old["position"][axis].as_f64()? as f32;
        let coordinate = value.as_f64()? as f32;
        if *word != reference.to_bits() || !coordinate.is_finite() {
            return None;
        }
        *word = coordinate.to_bits().into();
    }
    Some(())
}

/// Keep names on event records after the scene changes. Unnamed parts of a
/// type use the same scene-order numbering as the editor's partDisplayNames.
pub(crate) fn part_names<'a>(
    parts: &[Value],
    packages: impl Iterator<Item = &'a Value>,
) -> HashMap<String, String> {
    let names: HashMap<_, _> = packages
        .filter_map(|row| Some((row["id"].as_str()?, row["name"].as_str()?)))
        .collect();
    let mut counts = HashMap::new();
    let mut result = HashMap::new();
    for row in parts {
        let Some(id) = row["id"].as_str() else { continue };
        let label = match row["name"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            Some(name) => name.to_owned(),
            None => {
                let base = match row["type"].as_str() {
                    Some("building") => "Building",
                    Some("group") => "Group",
                    Some("annotation") => "Annotation",
                    _ => {
                        let package = row["packageId"].as_str().unwrap_or_default();
                        names.get(package).copied().unwrap_or("Part")
                    }
                };
                let n = counts.entry(base).or_insert(0);
                *n += 1;
                if *n == 1 { base.to_owned() } else { format!("{base} {n}") }
            }
        };
        result.entry(id.to_owned()).or_insert(label);
    }
    result
}

pub fn compile_scene(plan: Value, request: &Value) -> Result<Value, String> {
    let commands = request["commands"].as_array().into_iter().flatten();
    compile_session(plan, request, commands)
}

/// Step-zero inputs may include commands issued after the editor received
/// the initial world. Replay those changes on the solver that actually started.
pub(crate) fn compile_review_scene(
    plan: Value,
    request: &Value,
    log: &Value,
) -> Result<Value, String> {
    if log["physics"] == "industrial" {
        let plc = controller(request)?;
        let mut bound = compile_with_controller(plan, request, ControllerBinding::default())?;
        // A controller owning a guided eye could only have attached later.
        // Leave its runProgram in the input stream for the live transition.
        if !super::guided::drives_eye(&bound["guided"]["spec"], &plc.outputs) {
            bound["plc"] = plc.config;
        }
        return Ok(bound);
    }
    let controls = log["inputs"]
        .as_array()
        .ok_or("Missing inputs")?
        .iter()
        .take_while(|row| row["step"] == 0)
        .map(|row| &row["input"]);
    compile_session(plan, request, controls)
}

/// An external driver can take over an eye even without a local program.
/// Keep the ownership decision separate from applying the ordered inputs.
fn compile_session<'a>(
    plan: Value,
    request: &Value,
    commands: impl Iterator<Item = &'a Value>,
) -> Result<Value, String> {
    let mut plc = controller(request)?;
    for command in commands.filter(|cmd| cmd["type"] == "setDrivenTags") {
        for tag in command["tags"].as_array().ok_or("missing driven tags")? {
            let name = tag.as_str().ok_or("invalid driven tag")?;
            if !plc.outputs.contains(name) {
                plc.outputs.insert(name.to_owned());
            }
        }
    }
    compile_with_controller(plan, request, plc)
}

pub(crate) fn compile_with_controller(
    plan: Value,
    request: &Value,
    plc: ControllerBinding,
) -> Result<Value, String> {
    let parts = request["scene"]["parts"]
        .as_array()
        .ok_or("Missing scene parts")?;
    let parents = if parts.iter().any(|part| !part["parent"].is_null()) {
        Some(oip_project::parent_map(parts)?)
    } else {
        None
    };
    let packages = plan["binding"]["catalog"]["contact"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(request["scene"]["sources"].as_array().into_iter().flatten());
    let names = part_names(parts, packages);
    let mut bound = bind_layout(plan, request, &plc.outputs)?;
    bound["plc"] = plc.config;
    if !names.is_empty() || bound.get("partNames").is_none() {
        bound["partNames"] = serde_json::json!(names);
    }
    if let Some(parents) = parents {
        bound["parents"] = serde_json::json!(parents);
    }
    Ok(bound)
}

fn bind_layout(
    mut plan: Value,
    request: &Value,
    outputs: &HashSet<String>,
) -> Result<Value, String> {
    // Rebuilt layouts use the requested clock. Only a frozen layout below
    // needs the frequency it was captured with.
    if !matches!(request["hz"].as_u64(), Some(60..=1000)) {
        return Err("Invalid simulation rate".into());
    }
    crate::project::bind_sources(&mut plan, &request["scene"])?;
    if let Some(mut guided) = super::guided_scene::compile(&plan, request, outputs) {
        if request["standalone"] == true && guided["guided"].is_object() {
            let templates = plan["binding"]["catalog"]["contact"].take();
            guided["transfer"] = super::guided::transfer_recipe(&request["scene"], templates)?;
        }
        return Ok(guided);
    }
    if let Some(contact) = super::contact_scene::compile(&plan, request) {
        return Ok(contact);
    }
    let binding = plan.get_mut("binding").ok_or("no scene bindings")?.take();
    let original = &binding["scene"];
    let scene = &request["scene"];
    if original["version"] != scene["version"] {
        return Err("different scene version".into());
    }
    let Some(parts) = original["parts"].as_array() else {
        return Err(crate::contact_scene::diagnose(&binding, request)
            .unwrap_or_else(|| "This layout requires a scene binding from the editor".into()));
    };
    if plan["hz"] != request["hz"] {
        return Err("different physics frequency for a frozen layout".into());
    }
    verify_packages(&original["packages"], &scene["packages"])
        .map_err(|reason| crate::contact_scene::diagnose(&binding, request).unwrap_or(reason))?;
    let live = scene["parts"].as_array().ok_or("missing scene parts")?;
    if parts.len() != live.len() {
        return Err("different part count".into());
    }
    for (old, new) in parts.iter().zip(live) {
        if old != new && place_stock(&mut plan, old, new).is_none() {
            return Err(format!("changed part {}", old["id"]));
        }
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn labels_keep_explicit_names_out_of_the_numbered_series() {
        let parts = json!([
            {"id":"a","type":"part","packageId":"crate"},
            {"id":"b","type":"part","packageId":"crate","name":" Case 2 "},
            {"id":"c","type":"part","packageId":"crate"},
            {"id":"d","type":"group"},
            {"id":"e","type":"annotation","name":"  "},
            {"id":"f","type":"building"},
            {"id":"g","type":"group","name":"Cell"},
            {"id":"h","type":"group"},
            {"id":"d","type":"annotation"},
            {"id":"i","type":"annotation"},
        ]);
        let package = json!({"id":"crate","name":"Box"});
        let names = part_names(parts.as_array().unwrap(), std::iter::once(&package));
        assert_eq!(names["a"], "Box");
        assert_eq!(names["b"], "Case 2");
        assert_eq!(names["c"], "Box 2");
        assert_eq!(names["d"], "Group");
        assert_eq!(names["e"], "Annotation");
        assert_eq!(names["f"], "Building");
        assert_eq!(names["g"], "Cell");
        assert_eq!(names["h"], "Group 2");
        assert_eq!(names["i"], "Annotation 3");
    }

    fn fixture() -> (Value, Value) {
        let scene = json!({
            "version":4, "packages":[{"id":"oip.box","signature":"known"}],
            "parts":[{"type":"part","id":"case","packageId":"oip.box","position":[0,1,2],"params":{}}]
        });
        let plan = json!({
            "binding":{"scene":scene}, "hz":60, "plc":{"source":"old"},
            "layout":{"bodies":[{"words":[0,1f32.to_bits(),2f32.to_bits()]}]},
            "cargo":{"units":[], "stock":[{
                "body":1,"anchor":0,"local":null,"spec":{"partId":"case","product":"oip.box","owned":false}
            }]}
        });
        (plan, json!({"scene":scene,"hz":60,"commands":[]}))
    }

    #[test]
    fn places_independent_stock_and_drops_the_embedded_program() {
        let (plan, mut request) = fixture();
        request["scene"]["parts"][0]["position"] = json!([1.25, -1, 4.5]);
        let bound = compile_scene(plan, &request).unwrap();
        assert!(bound["plc"].is_null());
        assert_eq!(
            bound["layout"]["bodies"][0]["words"],
            json!([1.25f32.to_bits(), (-1f32).to_bits(), 4.5f32.to_bits()])
        );
    }

    #[test]
    fn mismatches_request_new_geometry() {
        let (plan, original) = fixture();
        for pointer in [
            "/hz",
            "/scene/packages/0/signature",
            "/scene/parts/0/id",
            "/scene/parts/0/params",
        ] {
            let mut request = original.clone();
            *request.pointer_mut(pointer).unwrap() = json!("different");
            assert!(compile_scene(plan.clone(), &request).is_err(), "{pointer}");
        }
        let mut faster = original.clone();
        faster["hz"] = 120.into();
        assert_eq!(
            compile_scene(plan.clone(), &faster).unwrap_err(),
            "different physics frequency for a frozen layout"
        );
        let mut unit = plan;
        unit["cargo"]["units"] = json!([{"filed":[0]}]);
        let mut moved = original;
        moved["scene"]["parts"][0]["position"][1] = json!(0);
        assert!(compile_scene(unit, &moved).is_err());
    }

    #[test]
    fn accepts_only_the_current_local_controller_and_its_owned_outputs() {
        let (plan, mut request) = fixture();
        request["commands"] = json!([
            {"type":"setDrivenTags", "tags":["Run"]},
            {"type":"runProgram","runs":[{"controller":null,"source":"current","periodSec":0.02}]}
        ]);
        assert!(controller(&request).is_err());
        request["ports"] = json!({"inputs":[], "outputs":["Run"], "aliases":{"Run":"Main.Run"}});
        let compiled = compile_scene(plan, &request).unwrap();
        assert_eq!(compiled["plc"]["source"], "current");
        assert_eq!(compiled["plc"]["periodSec"], 0.02);
        assert_eq!(compiled["plc"]["aliases"]["Run"], "Main.Run");
        request["commands"][0]["tags"] = json!(["Other"]);
        assert!(controller(&request).is_err());
        request["commands"][0]["tags"] = json!(["Run"]);
        request["commands"][1]["runs"][0]["controller"] = json!("Line");
        assert!(controller(&request).is_err());
        request["commands"][0]["tags"] = json!(["Other", "Line::Run"]);
        assert_eq!(
            controller(&request).unwrap().config["members"][0]["controller"],
            "Line"
        );
        request["commands"].as_array_mut().unwrap().extend([
            json!({"type":"rebindProgram","controller":"Line","wired":{"inputs":[],"outputs":[]}}),
            json!({"type":"setDrivenTags","tags":["Other"]}),
        ]);
        assert!(controller(&request).is_ok());
        request["commands"][0]["tags"] = json!(["Other"]);
        assert!(controller(&request).is_err());
        request["commands"]
            .as_array_mut()
            .unwrap()
            .insert(0, json!({"type":"rebindProgram"}));
        assert!(controller(&request).is_err());
        request["commands"][1]["tags"] = json!(["Other", "Line::Run"]);
        assert!(controller(&request).is_ok());
        request["ports"] = json!([]);
        assert!(controller(&request).is_err());
    }

    #[test]
    fn compiles_distributed_machine_plc_runs_with_network_links() {
        let (_, mut request) = fixture();
        request["commands"] = json!([
            {"type":"setDrivenTags", "tags":["A.Out", "B.Out"]},
            {"type":"runProgram","runs":[
                {"controller":null,"source":"","instances":[],"network":[{"from":"A.Out","to":"B.In","delayMs":10}]},
                {"controller":"$machine/A","machinePlc":"A","source":"srcA","instances":["A"]},
                {"controller":"$machine/B","machinePlc":"B","source":"srcB","instances":["B"]}
            ]}
        ]);
        request["ports"] = json!([
            {"inputs":[], "outputs":[], "aliases":{}},
            {"inputs":[], "outputs":["A.Out"], "aliases":{}},
            {"inputs":["B.In"], "outputs":["B.Out"], "aliases":{}}
        ]);
        let plc = controller(&request).unwrap().config;
        assert_eq!(plc["members"][0]["networkOnly"], true);
        assert_eq!(plc["members"][1]["machinePlc"], "A");
        assert_eq!(plc["network"][0]["delayMs"], 10);
        request["commands"][1]["runs"][1]["device"] = json!({"name":"B","bindings":[]});
        assert!(controller(&request).is_err());
        request["commands"][1]["runs"][1]["device"]["name"] = "A".into();
        let plc = controller(&request).unwrap().config;
        assert_eq!(plc["members"][1]["device"]["name"], "A");
        request["ports"][2]["outputs"] = json!(["A.Out"]);
        assert!(controller(&request).is_err());
    }
}
