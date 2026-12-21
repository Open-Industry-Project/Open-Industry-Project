//! Project the same bound contact rig into a guided line. Fixed bodies are
//! obstacles. Beams, outlets, controls and blade actuators keep scene order.
use crate::{contact_scene, project};
use serde_json::{Value, json};

pub(super) fn bind(
    spec: &mut Value,
    fixtures: &mut Vec<Value>,
    template: &Value,
    part: &Value,
) -> Option<()> {
    if template["mayGuide"] != true {
        return None;
    }
    let id = part["id"].as_str()?;
    let geo = &template["geometry"];
    if template.get("draw").is_some() {
        return project::drawing::obstacles(template, part, fixtures);
    }
    let mut row = template.clone();
    contact_scene::configure(&mut row, part, false)?;
    let device = row["parts"].get_mut(0)?;
    // Moving magazine grips require contact cargo even on a passive part.
    if device["rig"].get("magazines").is_some() {
        return None;
    }
    let placement = contact_scene::Placement::new(part)?;
    placement.device(device)?;
    let params = &device["rig"]["params"];
    if let Some(c) = template["commsParam"].as_str()
        && !c.is_empty()
        && params[c] == false
    {
        return None;
    }
    let op = &device["ops"][0];
    let feeds = spec["spawners"].as_array()?.len();
    let sinks = spec["sinks"].as_array()?.len();
    match (device["kind"].as_str(), op["kind"].as_str()) {
        (Some("passive"), _) => {
            project::rig::obstacles(geo, params, part, fixtures).ok()?;
        }
        (Some("button"), _) | (_, Some("lampBank")) => {
            let mut control = json!({"id":id,"packageId":part["packageId"],"params":params});
            if device["kind"] == "button" {
                control["kind"] = "button".into();
                control["output"] = crate::bus::tag(&params["tag"])?;
            } else {
                project::rig::obstacles(geo, params, part, spec["solids"].as_array_mut()?).ok()?;
                control["output"] = "".into();
                control["ops"] = device["ops"].clone();
            }
            spec["controls"].as_array_mut()?.push(control);
        }
        (_, Some("jointActuator")) => {
            let (_, poses) = project::rig::station_links(geo, params).ok()?;
            let links = geo["links"].as_array()?;
            let collider = |name: &str| {
                let i = links.iter().position(|l| l["name"] == name)?;
                let half = project::rig::station_half(&links[i]["shape"], params).ok()?;
                Some((&links[i], poses.get(i)?.p, half))
            };
            let (blade, local, [hx, hy, hz]) = collider("collider")?;
            let (_, base, [base_hx, base_hy, _]) = collider("baseCollider")?;
            let [x, y, z] = placement.point(local);
            let top = part["position"][1].as_f64()? + base[1] + base_hy;
            spec["stops"].as_array_mut()?.push(json!({
                "id":id,"pos":part["position"], "x":x,"y":y,"z":z, "yaw":part["rotationY"],
                "hx":hx,"hy":hy,"hz":hz,"baseHx":base_hx,"baseTop":top, "params":params,
                "op":op,"friction":blade["friction"].as_f64().unwrap_or(0.6)
            }));
        }
        (_, Some("curtain")) => {
            let eyes = spec["eyes"].as_array_mut()?;
            let mut first = true;
            for beam in device["beams"]
                .as_array()?
                .iter()
                .filter(|b| b["link"] == op["beam"])
            {
                let [x, y, z]: [f64; 3] = serde_json::from_value(beam["origin"].clone()).ok()?;
                let [dx, dy, dz]: [f64; 3] = serde_json::from_value(beam["dir"].clone()).ok()?;
                let tag = if first { op["tag"].as_str()? } else { "" };
                eyes.push(json!({
                    "id":id,"x":x,"y":y,"z":z,"dx":dx,"dy":dy,"dz":dz,
                    "range":beam["range"].as_f64()?.min(op["range"].as_f64()?),
                    "beam":beam["name"],"curtain":op,"tag":tag,"normallyClosed":true,
                    "precedingFeeds":feeds,"precedingSinks":sinks
                }));
                first = false;
            }
            if first {
                return None;
            }
        }
        (_, Some("despawner")) => {
            let zone = device["zones"]
                .as_array()?
                .iter()
                .find(|z| z["name"] == op["zone"])?;
            if zone["overlap"] == true || !zone["inv"].is_null() {
                return None;
            }
            spec["sinks"].as_array_mut()?.push(json!({
                "id":id, "op":op, "zone":zone, "precedingFeeds":feeds
            }));
        }
        (_, Some("presence" | "distance" | "color")) => {
            if op["kind"] == "presence" && params["mode"] != "diffuse"
                || op["mark"].as_str().is_some_and(|s| !s.is_empty())
            {
                return None;
            }
            project::rig::obstacles(geo, params, part, spec["solids"].as_array_mut()?).ok()?;
            let beam = device["beams"]
                .as_array()?
                .iter()
                .find(|v| v["name"] == op["beam"])?;
            let [x, y, z]: [f64; 3] = serde_json::from_value(beam["origin"].clone()).ok()?;
            let [dx, dy, dz]: [f64; 3] = serde_json::from_value(beam["dir"].clone()).ok()?;
            let mut eye = json!({
                "id":id, "x":x,"y":y,"z":z,"dx":dx,"dy":dy,"dz":dz,
                "range":beam["range"].as_f64()?.min(op["range"].as_f64()?),
                "beam":op["beam"],"lamp":op["lamp"],"tag":op["tag"],
                "normallyClosed":op["nc"]==true,"precedingFeeds":feeds,"precedingSinks":sinks
            });
            match op["kind"].as_str()? {
                "distance" => eye["measurement"] = "distance".into(),
                "color" => eye["measurement"] = op.clone(),
                _ => (),
            }
            spec["eyes"].as_array_mut()?.push(eye);
        }
        _ => return None,
    }
    Some(())
}
