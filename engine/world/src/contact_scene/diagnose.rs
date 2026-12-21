//! A failed rebind must name the user's part, even if the factory's original
//! scene used an unrelated set of packages. Only run this after both solvers
//! and the original scene binding have failed.
use super::*;

pub(crate) fn diagnose(binding: &Value, request: &Value) -> Option<String> {
    let templates = binding["catalog"]["contact"].as_array()?;
    let scene = &request["scene"];
    let mut catalog = HashMap::new();
    for pkg in scene["packages"].as_array()? {
        let key = pkg["id"].as_str()?;
        let Some(row) = templates.iter().find(|row| {
            row["id"] == key && row["signature"].is_string() && row["signature"] == pkg["signature"]
        }) else {
            if templates.iter().any(|row| row["id"] == key) {
                return Some(format!(
                    "The changed package {key} needs its current source or a new editor binding"
                ));
            }
            return Some(format!("No matching source binding for package {key}"));
        };
        if catalog.insert(key, row).is_some() {
            return Some(format!("Duplicate package {key}"));
        }
    }
    let mut ids = HashSet::new();
    let mut parts = Vec::new();
    for part in scene["parts"].as_array()? {
        let id = part["id"].as_str()?;
        if !ids.insert(id) {
            return Some(format!("Duplicate part {id}"));
        }
        match part["type"].as_str()? {
            "annotation" | "group" => continue,
            "building" => {
                if building::Building::new(part).is_none() {
                    return Some(format!("Invalid building geometry for part {id}"));
                }
                continue;
            }
            "part" => (),
            ty => return Some(format!("Part {id} has unsupported type {ty}")),
        }
        let package = part["packageId"].as_str()?;
        let Some(&row) = catalog.get(package) else {
            return Some(format!("Part {id} is missing package {package}"));
        };
        if Placement::new(part).is_none() {
            return Some(format!("Invalid placement for part {id} ({package})"));
        }
        parts.push((part, row));
    }
    let Some(beds) = conveyor::resolve(parts.iter().copied()) else {
        for (part, row) in parts {
            if conveyor::resolve([(part, row)]).is_none() {
                return Some(format!(
                    "Invalid conveyor geometry for part {} ({})",
                    part["id"].as_str()?,
                    row["id"].as_str()?
                ));
            }
        }
        return Some("Cannot resolve conveyor junctions in this layout".into());
    };
    let Some(cuts) = crate::project::rig::structure::resolve(parts.iter().copied()) else {
        return Some("Unsupported deck connection geometry".into());
    };
    let mut assembly = Assembly::new(templates.first()?)?;
    for (part, row) in parts {
        let id = part["id"].as_str()?;
        let row = cuts.get(id).unwrap_or(row);
        let package = row["id"].as_str()?;
        let Some(recipe) = conveyor::recipe(row, part, &beds) else {
            return Some(format!("Cannot assemble conveyor {id} ({package})"));
        };
        if assembly.place(recipe, part).is_none() {
            let reason = placement_error(row, part);
            return Some(format!("Part {id} ({package}): {reason}"));
        }
    }
    Some("This layout requires a scene binding from the editor".into())
}

fn placement_error(row: &Value, part: &Value) -> String {
    if row["geometry"].is_object() || row.get("draw").is_some() {
        if let Err(reason) = crate::project::oip::assemble(&mut row.clone(), part) {
            return reason;
        }
    } else if let Some(params) = part["params"].as_object() {
        for (key, value) in params {
            if row["defaults"].get(key) != Some(value)
                && configure(&mut row.clone(), &json!({"params":{(key):value}}), false).is_none()
            {
                if let Some(kind) = row["parts"][0]["rig"]["kind"].as_str()
                    && kind != "passive"
                {
                    let problem = match row["defaults"].get(key) {
                        None => "is unknown. Check the parameter name",
                        Some(Value::Number(_)) if !value.is_number() => "requires a number",
                        Some(Value::Bool(_)) if !value.is_boolean() => "requires a boolean",
                        Some(Value::String(_)) if !value.is_string() => "requires a string",
                        _ => {
                            "cannot use this linked override. Remove it or use a project-defined rig"
                        }
                    };
                    return format!("Controller {kind} parameter {key} {problem}");
                }
                return format!("Invalid or unsupported parameter {key}");
            }
        }
    }
    "Unsupported placement or parameter combination".into()
}

#[cfg(test)]
mod tests {
    use super::*;
    const CATALOG: &[u8] = include_bytes!("../../web/catalog.json");

    #[test]
    fn distinguishes_a_stale_signature_from_an_unknown_package() {
        let binding = json!({"catalog":{"contact":[{"id":"belt","signature":"installed"}]}});
        let diagnose_package = |id| {
            diagnose(
                &binding,
                &json!({"scene":{"packages":[{"id":id,"signature":"edited"}]}}),
            )
            .unwrap()
        };
        assert!(diagnose_package("belt").contains("changed package belt"));
        assert_eq!(
            diagnose_package("lift"),
            "No matching source binding for package lift"
        );
    }

    #[test]
    fn stock_controller_uses_typed_cycle_settings_and_names_invalid_overrides() {
        let version =
            serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"]
                .clone();
        let mut project = json!({"scene":{"version":version,"parts":[
            {"id":"wrap","packageId":"oip.stretch-wrapper","type":"part","position":[0,1,0],
             "rotationY":0,"params":{"rpm":30,"overlap":40,"liftSpeed":0.5,"baseTurns":1,
                 "topTurns":0.5,"autoWrap":false,"startTag":"Begin"}},
            {"id":"other","packageId":"oip.stretch-wrapper","type":"part","position":[5,1,0],
             "rotationY":0,"params":{}}
        ]}});
        let compile = |p: &Value| crate::compile_project(CATALOG, p, 100);
        let plan = compile(&project).unwrap();
        let params = &plan["parts"][0]["rig"]["params"];
        for (key, value) in project["scene"]["parts"][0]["params"].as_object().unwrap() {
            assert_eq!(&params[key], value, "{key}");
        }
        assert_eq!(plan["parts"][1]["rig"]["params"]["rpm"], 18);
        crate::World::from_plan(plan).unwrap().step().unwrap();
        for (params, reason) in [
            (json!({"rpm":"fast"}), "rpm requires a number"),
            (json!({"autoWrap":1}), "autoWrap requires a boolean"),
            (json!({"rmp":30}), "rmp is unknown"),
            (
                json!({"standHeight":2}),
                "standHeight cannot use this linked override",
            ),
        ] {
            project["scene"]["parts"][0]["params"] = params;
            let error = compile(&project).unwrap_err();
            assert!(error.contains("Part wrap (oip.stretch-wrapper)"), "{error}");
            assert!(error.contains(reason), "{error}");
        }
    }

    #[test]
    fn reports_failed_part_and_reason_instead_of_an_unrelated_package() {
        let version =
            serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"]
                .clone();
        let mut project = json!({"scene":{"version":version,"parts":[
            {"id":"box","packageId":"oip.box","type":"part","position":[0,0,0],"rotationY":0,"params":{"mass":-1}},
            {"id":"counter","packageId":"custom.counter","type":"part","position":[1,0,0],"rotationY":0,"params":{}}
        ]},"packages":[{"id":"custom.counter","geometry":{"kind":"rig","links":[
            {"name":"body","shape":{"kind":"unbound"}}
        ],"joints":[]},"behavior":include_str!("../../../../examples/oip-script/cycle-counter/behavior.oips")}]});
        let reason = |p: &Value| crate::compile_project(CATALOG, p, 60).unwrap_err();
        assert_eq!(
            reason(&project),
            "Part box (oip.box): Invalid or unsupported parameter mass"
        );
        assert_eq!(
            crate::compile_project(CATALOG, &project, 120).unwrap_err(),
            reason(&project)
        );
        project["scene"]["parts"][0]["params"] = json!({});
        assert_eq!(
            reason(&project),
            "Part counter (custom.counter): Unsupported rig collider shape"
        );
        project["scene"]["parts"][1]["parent"] = "box".into();
        assert_eq!(
            reason(&project),
            "Part counter (custom.counter): Unsupported rig collider shape"
        );
        project["scene"]["parts"][0]["parent"] = "counter".into();
        assert!(reason(&project).contains("parent cycle"));
    }
}
