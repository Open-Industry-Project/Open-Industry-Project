//! Each gripper copy is placed in its parent's coordinates. The source
//! belongs to the magazine, so one part can carry different products.
use super::{Param, links, rotate, vector};
use serde_json::{Value, json};

pub(crate) fn product<'a>(
    mag: &'a Value,
    params: &'a Value,
    defaults: &'a Value,
) -> Option<&'a str> {
    mag["partParam"]
        .as_str()
        .and_then(|key| params.get(key).unwrap_or(&defaults[key]).as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| mag["part"].as_str().filter(|s| !s.is_empty()))
}

fn source(row: &mut Value, mag: &Value, params: Param, key: &str) -> Result<Value, String> {
    let product = &row["products"][key];
    let mut spec = product["spec"].clone();
    if spec["product"] != key || spec["soft"] == true || spec["shell"].is_object() {
        return Err(format!("Unavailable magazine product {key}"));
    }
    let settings = mag["partParam"]
        .as_str()
        .and_then(|k| row["magazineSettings"][k].as_str())
        .and_then(|k| params.0[k].as_str())
        .and_then(|s| serde_json::from_str::<serde_json::Map<String, Value>>(s).ok());
    let mut refs = product["shapeRefs"].clone();
    if let Some(mut settings) = settings {
        settings.retain(|_, v| v.is_number() || v.is_string() || v.is_boolean());
        if !settings.is_empty() {
            refs = json!({});
            crate::contact_scene::magazine_shape(&mut spec, &Value::Object(settings), &mut refs)
                .ok_or("Unsupported magazine product settings")?;
        }
    }
    if let Value::Object(refs) = refs {
        row["cargo"]["shapeRefs"]
            .as_object_mut()
            .ok_or("Missing shape table")?
            .extend(refs);
    }
    Ok(spec)
}

pub(super) fn bind(row: &mut Value, links: &[Value], params: Param) -> Result<(), String> {
    let mut bindings = Vec::new();
    for link in links {
        let Some(mag) = link.get("magazine") else {
            continue;
        };
        let name = link["name"].as_str().ok_or("Missing magazine name")?;
        if name.contains('#')
            || name == "__proto__"
            || params.0["scale"].as_f64().is_some_and(|s| s != 1.)
            || link.get("aim").is_some()
            || !link["grip"]["zone"].is_object()
            || link["array"]["posable"] != true
            || !params.shown(&link["showParam"])
            || [
                "zone",
                "beam",
                "rotationParams",
                "conveys",
                "bed",
                "sideGuard",
            ]
            .iter()
            .any(|k| link.get(*k).is_some())
        {
            return Err(format!("Unsupported magazine attachment on {name}"));
        }
        let parent = link
            .get("parent")
            .map(|p| {
                links
                    .iter()
                    .position(|l| l["name"] == *p)
                    .ok_or("Missing magazine parent")
            })
            .transpose()?;
        let q = links::rotation(link, params)?;
        let base = params.tuple(link, "offset", "offsetParams", false)?;
        let item_at = rotate(
            q,
            link["grip"]["zone"]
                .get("offset")
                .map(vector)
                .transpose()?
                .unwrap_or_default(),
        );
        let mut places = params.deltas(&link["array"])?;
        for p in &mut places {
            let delta = rotate(q, *p);
            *p = std::array::from_fn(|i| base[i] + delta[i]);
        }
        let out = match mag["out"].as_str().unwrap_or("down") {
            "down" => [0., -1., 0.],
            "xPlus" => [1., 0., 0.],
            "xMinus" => [-1., 0., 0.],
            "zPlus" => [0., 0., 1.],
            "zMinus" => [0., 0., -1.],
            _ => return Err("Invalid magazine direction".into()),
        };
        for zone in ["outlet", "intake"] {
            if let Some(target) = mag.get(zone)
                && !links
                    .iter()
                    .any(|l| l["name"] == *target && l["zone"].is_object())
            {
                return Err(format!("Invalid magazine {zone}"));
            }
        }
        let product = product(mag, params.0, &Value::Null).ok_or("Missing magazine product")?;
        let starts_full = mag["startsFull"] == true;
        let stock = params.0[format!("{name}.stock")]
            .as_f64()
            .unwrap_or(places.len() as f64);
        let spec = starts_full
            .then(|| source(row, mag, params, product))
            .transpose()?;
        let speed = params
            .resolve(&mag["speedParam"])
            .or_else(|| mag["speed"].as_f64())
            .unwrap_or(0.3);
        let travel = params
            .resolve(&mag["travelParam"])
            .or_else(|| mag["travel"].as_f64())
            .ok_or("Missing magazine travel")?;
        let move_time = mag["moveTime"].as_f64().unwrap_or(0.);
        if places.is_empty()
            || !speed.is_finite()
            || !travel.is_finite()
            || speed <= 0.
            || travel < 0.
            || move_time < 0.
        {
            return Err("Invalid magazine motion".into());
        }
        bindings.push(json!({"name":name,"product":product,"spec":spec,"parent":parent,"rest":base,"quat":q,"itemAt":item_at,
        "places":places,"out":rotate(q,out),"stock":stock,"startsFull":starts_full,"speed":speed,"moveTime":move_time,
        "travel":travel,"outlet":mag["outlet"],"intake":mag["intake"]}));
    }
    if !bindings.is_empty() {
        row["parts"][0]["rig"]["magazines"] = bindings.into();
    }
    Ok(())
}
