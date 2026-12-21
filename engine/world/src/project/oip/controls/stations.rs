//! Station controllers own their contact slots and outlets. Keep their
//! topology fixed while rebuilding the body poses, sizes and joint program.
use serde_json::{Value, json};

pub(super) fn validate(
    kind: &str,
    pkg: &Value,
    geometry: &Value,
    original: &Value,
) -> Result<(), String> {
    match kind {
        "dispenser" => {
            let positions: Vec<_> = (0..10).map(|n| format!("pos#{n}")).collect();
            if pkg["holds"]
                != json!({"part":"oip.pallet", "positions":positions, "limitParam":"capacity", "params":{"size":"palletSize"}})
            {
                return Err(
                    "Controller dispenser requires its pallet positions and size binding".into(),
                );
            }
        }
        "turntable" | "flex" => {
            let mut bed = json!({"surface":"roller","speedParam":"speed"});
            if kind == "turntable" {
                bed["bed"] = "turntable".into();
            }
            if pkg["conveyor"] != bed {
                return Err(format!(
                    "Controller {kind} requires its roller conveyor binding"
                ));
            }
        }
        _ => return Err("Unknown station".into()),
    }
    if geometry["joints"] != original["joints"] || geometry.get("inclineParam").is_some() {
        return Err(format!("Controller {kind} requires its station joints"));
    }
    let links = geometry["links"]
        .as_array()
        .ok_or("Missing station links")?;
    let reference = original["links"]
        .as_array()
        .ok_or("Missing station geometry")?;
    if links.len() != reference.len() {
        return Err(format!(
            "Controller {kind} requires its station link layout"
        ));
    }
    for (link, base) in links.iter().zip(reference) {
        let name = base["name"].as_str().ok_or("Missing station link name")?;
        let mut allowed = base.clone();
        // The station assembler resolves each box collider from the authored
        // shape. The dispenser's fixed sensors and the turntable rim are separate.
        let movable = base["shape"]["kind"] == "box"
            && !base["zone"].is_object()
            && !base["grip"].is_object()
            && !base["beam"].is_object();
        for key in [
            "color",
            "outline",
            "opacity",
            "material",
            "finish",
            "hidden",
            "offset",
            "offsetParams",
        ] {
            if !movable && matches!(key, "offset" | "offsetParams") {
                continue;
            }
            if let Some(value) = link.get(key) {
                allowed[key] = value.clone();
            } else if let Some(fields) = allowed.as_object_mut() {
                fields.remove(key);
            }
        }
        if movable && link["shape"]["kind"] == "box" {
            for key in ["size", "sizeParams"] {
                if let Some(value) = link["shape"].get(key) {
                    allowed["shape"][key] = value.clone();
                }
            }
        }
        if &allowed != link {
            return Err(format!("Controller {kind} requires compatible link {name}"));
        }
    }
    Ok(())
}
