mod palletizer;
use super::*;
use crate::contact_scene::conveyor::{BELT, Bed, ROLLER};

fn standalone(parts: Value) -> Result<crate::World, String> {
    let plan = crate::compile_project(
        include_bytes!("../../web/catalog.json"),
        &json!({"scene":{"version":4,"parts":parts},"packages":[]}),
        60,
    )?;
    crate::World::from_plan(plan)
}

#[test]
fn the_project_compiler_selects_contacts_for_a_controller_owned_eye() {
    let parts = json!([
        {"type":"part","id":"lane","packageId":"oip.belt-conveyor",
         "position":[0.085,0.8,0.],"rotationY":0,"params":{"width":0.8,"segments":[[3.83,0.]]}},
        {"type":"part","id":"eye","packageId":"oip.diffuse-sensor",
         "position":[1.5,0.9,-1.],"rotationY":0,"params":{"tag":"Seen","enableComms":true}}
    ]);
    assert!(standalone(parts.clone()).unwrap().is_guided());
    let project = json!({
        "scene":{"version":4,"parts":parts},"packages":[],
        "stProgram":"VAR_OUTPUT Seen:BOOL; END_VAR Seen := TRUE;"
    });
    let plan =
        crate::compile_project(include_bytes!("../../web/catalog.json"), &project, 60).unwrap();
    assert!(plan["layout"].is_object());
    let mut world = crate::World::from_plan(plan).unwrap();
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(world.outputs()["Seen"], true);
    let eye = world.frames().find(|(id, _)| *id == "eye").unwrap().1;
    assert!(!eye.tags.contains_key("Seen"));
}

#[test]
fn a_lane_photoeye_reports_the_point_its_beam_reaches() {
    let mut world = standalone(json!([
        {"type":"part","id":"lane","packageId":"oip.belt-conveyor",
         "position":[0.085,0.8,0.],"rotationY":0,"params":{"width":0.8,"segments":[[3.83,0.]]}},
        {"type":"part","id":"feed","packageId":"oip.box-spawner",
         "position":[0.4,1.5,0.],"rotationY":0,"params":{}},
        {"type":"part","id":"eye","packageId":"oip.diffuse-sensor",
         "position":[1.5,0.9,-1.],"rotationY":0,"params":{"tag":"Seen","maxRange":1.5}}
    ]))
    .unwrap();
    assert!(world.is_guided());
    let mut clear = None;
    let mut blocked = None;
    for _ in 0..1200 {
        world.step().unwrap();
        let line = world.guided.as_ref().unwrap();
        let (_, part, _, hit, cargo, point) = line.flow_beams().next().unwrap();
        assert_eq!(part, "eye");
        if hit {
            let body = line.flow_bodies().find(|b| Some(b.id) == cargo).unwrap();
            blocked = Some((point, body.pose.map(f64::from), body.half.map(f64::from)));
            break;
        }
        clear = Some(point);
    }
    // The beam points along +z from the lens of the sensor at z = -1.
    let [x, y, z] = clear.unwrap();
    assert!(
        (x - 1.5).abs() < 0.02 && (y - 0.9).abs() < 0.2,
        "{x} {y} {z}"
    );
    assert!((0.4..0.7).contains(&z), "{z}");
    let ([x, y, z], pose, half) = blocked.unwrap();
    assert!((x - 1.5).abs() < 0.02, "{x}");
    assert!((x - pose[0]).abs() <= half[0] + 0.02 && (y - pose[1]).abs() <= half[1]);
    assert!(
        (z - (pose[2] - half[2])).abs() < 0.01,
        "{z} {pose:?} {half:?}"
    );
}

fn carton(id: &str, position: [f64; 3], params: Value) -> Value {
    json!({"id":id,"type":"part","packageId":"oip.box","params":params,"position":position,"rotationY":0})
}

#[test]
fn the_lane_planner_places_sized_cartons_and_declines_mixed_or_unsupported_loads() {
    let belt = json!({"id":"belt","type":"part","packageId":"oip.belt-conveyor",
        "position":[0.085,0.8,0],"rotationY":0,"params":{"segments":[[3.83,0]],"width":0.8}});
    let sized = json!({"length":0.5,"width":0.36,"height":0.42,"mass":7,"color":"#ef3012"});
    let a = carton("a", [0.5, 1.01, 0.], sized.clone());
    let b = carton("b", [1.2, 1.01, 0.], sized);
    let mut line = standalone(json!([belt, a, b])).unwrap();
    assert!(line.is_guided());
    line.step().unwrap();
    let frame = line.motion_layout();
    assert_eq!(frame["partIds"], json!(["a", "b"]));
    assert_eq!(
        frame["halfExtents"],
        json!([0.25, 0.21, 0.18, 0.25, 0.21, 0.18])
    );
    assert_eq!(frame["shapeRefs"].as_object().unwrap().len(), 1);
    let key = frame["shapes"][0].as_str().unwrap();
    assert_eq!(frame["shapeRefs"][key]["params"], a["params"]);
    assert_eq!(frame["colors"][0].as_f64(), Some(239. / 255.));
    let grab = json!({"type":"grabBody","bodyId":frame["ids"][0]});
    assert!(line.control(&grab).unwrap());
    assert!(!line.is_guided());
    let transferred = line.motion_layout();
    for field in ["shapes", "shapeRefs", "colors", "halfExtents", "partIds"] {
        assert_eq!(transferred[field], frame[field], "{field}");
    }
    let default = carton("c", [1.2, 1., 0.], json!({}));
    assert!(!standalone(json!([belt, a, default])).unwrap().is_guided());
    let floor = carton("f", [0., 0.2, 0.], json!({"color":"#ef3012"}));
    let world = standalone(json!([floor])).unwrap();
    assert!(!world.is_guided());
    assert_eq!(
        world.motion_layout()["shapes"][0],
        r##"oip.box|[["color","#ef3012"]]"##
    );
    let soft = carton("soft", [1., 1., 0.], json!({"cargoModel":"softParcel"}));
    let mut contact = standalone(json!([belt, soft])).unwrap();
    assert!(!contact.is_guided());
    contact.step().unwrap();
    let mut surfaces = Vec::new();
    contact.for_each_parcel(|id, points| surfaces.push((id, points.len())));
    assert_eq!(surfaces, [(1, 390)]);
    for bad in [json!({"length":0}), json!({"unknown":1})] {
        assert!(standalone(json!([belt, carton("x", [1., 1., 0.], bad)])).is_err());
    }
}

#[test]
fn sensor_only_projects_use_lane_rays_unless_they_filter_marks() {
    let mut eye = json!({"id":"eye","type":"part","packageId":"oip.diffuse-sensor",
        "position":[0,0.5,-1],"rotationY":0,"params":{"tag":"Clear","normallyClosed":true,"maxRange":4}});
    for guided in [true, false] {
        let mut world = standalone(json!([eye])).unwrap();
        assert_eq!(world.is_guided(), guided);
        world.step().unwrap();
        assert_eq!(world.read_tags(&["Clear"])["Clear"], true);
        eye["params"]["mark"] = "code".into();
    }
}

fn recipe(kind: &str) -> Value {
    json!({"id":kind, "defaults":{
        "width":0.8, "height":0.17, "length":3, "frameHeight":0.17,
        "guardHeight":0.15, "leftGuard":true, "rightGuard":true, "friction":0.59,
        "segments":[[3.83,0]], "tiltDeg":0,"skew":0,"guardOpenings":[]
    }})
}

#[test]
fn rejects_incomplete_surfaces_and_defers_skew_to_contact() {
    let belt = recipe(BELT);
    for params in [
        json!({"segments":[]}),
        json!({"segments":[[-1,0]]}),
        json!({"width":0}),
        json!({"friction":-1}),
        json!({"rightGuard":1}),
        json!({"leftGuard":null}),
        json!({"guardOpenings":[[1,2,"both"]]}),
    ] {
        assert!(Bed::new(&belt, &json!({"params":params})).is_none());
    }
    let roller = recipe(ROLLER);
    assert!(!skewed(&roller, &json!({"params":{"skew":0}})));
    assert!(skewed(&roller, &json!({"params":{"skew":12}})));
    assert!(Bed::new(&roller, &json!({"params":{"tiltDeg":32}})).is_none());
}

#[test]
fn a_project_definition_with_a_catalog_id_has_its_own_geometry() {
    let mut row = recipe(ROLLER);
    row["declaration"] = json!({});
    let part = json!({"id":"x","params":{"skew":-12}});
    assert!(!skewed(&row, &part));
    assert!(!field(&row, "width"));
    assert!(resolve([(&part, &row)]).unwrap().is_empty());

    // An unrecognised end can open a nearby belt. Let the planner handle it.
    row["conveyor"] = json!({"bed":"straight"});
    let belt = recipe(BELT);
    let host = json!({"id":"b","position":[0,0,0],"rotationY":0,"params":{}});
    assert!(resolve([(&part, &row), (&host, &row)]).unwrap().is_empty());
    assert!(resolve([(&part, &row), (&host, &belt)]).is_none());
}

#[test]
fn adjoining_belts_have_a_single_wall_per_side_owned_by_lowest_id() {
    let belt = recipe(BELT);
    let first = json!({"id":"b","position":[0.085,0.8,0],"rotationY":0,"params":{}});
    let second = json!({"id":"a","position":[4.085,0.8,0],"rotationY":0,"params":{}});
    let beds = resolve([(&first, &belt), (&second, &belt)]).unwrap();
    let mut walls = Vec::new();
    conveyor::guards(&mut walls, &beds["b"], &first).unwrap();
    assert!(walls.is_empty());
    conveyor::guards(&mut walls, &beds["a"], &second).unwrap();
    assert_eq!(walls.len(), 2);
    for wall in walls {
        assert_eq!(wall["id"], "a");
        assert!((wall["hx"].as_f64().unwrap() - 4.).abs() < 1e-12);
    }
}

#[test]
fn a_roller_meeting_a_belt_opens_only_the_facing_guard() {
    let (belt, roller) = (recipe(BELT), recipe(ROLLER));
    let host = json!({"id":"main","position":[0.085,0.8,0],"rotationY":0,"params":{}});
    let mover = json!({"id":"branch","position":[2,0.8,1.91],"rotationY":std::f64::consts::FRAC_PI_2,"params":{}});
    let beds = resolve([(&host, &belt), (&mover, &roller)]).unwrap();
    let mut walls = Vec::new();
    conveyor::guards(&mut walls, &beds["main"], &host).unwrap();
    assert_eq!(walls.len(), 3);
    assert_eq!(walls[0]["hx"].as_f64(), Some(2.));
    for wall in &walls[1..] {
        assert!(wall["z"].as_f64().unwrap() > 0.);
        assert!((wall["hx"].as_f64().unwrap() - 0.795).abs() < 1e-12);
    }
}

fn compare(a: &Value, b: &Value, path: &str) {
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            for (k, child) in a {
                compare(
                    child,
                    b.get(k).unwrap_or_else(|| panic!("{path}.{k} missing")),
                    &format!("{path}.{k}"),
                );
            }
            assert_eq!(a.len(), b.len(), "{path} fields");
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len(), "{path} length");
            for (i, (x, y)) in a.iter().zip(b).enumerate() {
                compare(x, y, &format!("{path}[{i}]"));
            }
        }
        // The catalog's JS encoder writes whole doubles as integers.
        (Value::Number(a), Value::Number(b)) => assert_eq!(a.as_f64(), b.as_f64(), "{path}"),
        _ => assert_eq!(a, b, "{path}"),
    }
}

// The worker supplies a frozen plan. Derive the extra reload metadata from the
// source and each placement so the comparison still checks every field.
fn with_reload(reference: &Value, scene: &Value) -> Value {
    let mut expected = reference.clone();
    let Some(sources) = scene["sources"].as_array() else {
        return expected;
    };
    for part in expected
        .get_mut("parts")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        let Some(source) = sources.iter().find(|s| s["id"] == part["packageId"]) else {
            continue;
        };
        let placed = scene["parts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == part["id"])
            .unwrap();
        let (script, interface) =
            crate::reload::compile(source["behavior"].as_str().unwrap()).unwrap();
        let Some(interface) = interface else { continue };
        let mut params = serde_json::Map::new();
        for binding in script["bindings"].as_array().into_iter().flatten() {
            let key = binding["key"].as_str().unwrap();
            let schema = &script["params"][key];
            let initial = schema.get("whenAbsent").unwrap_or(&schema["default"]);
            params.insert(
                key.to_owned(),
                placed["params"].get(key).unwrap_or(initial).clone(),
            );
        }
        let logic = part["ops"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|op| op["kind"] == "logic")
            .unwrap();
        logic["script"] = json!({"id":placed["packageId"], "interface":interface, "params":params});
    }
    expected
}

fn parity(reference: &Value, actual: Value, scene: &Value, name: &str) {
    assert_eq!(
        actual.is_null(),
        reference.is_null(),
        "{name} solver eligibility"
    );
    if actual.is_null() {
        return;
    }
    compare(&with_reload(reference, scene), &actual, name);
    let mut supplied = crate::World::from_plan(reference.clone()).unwrap();
    let mut compiled = crate::World::from_plan(actual).unwrap();
    for _ in 0..60 {
        supplied.step().unwrap();
        compiled.step().unwrap();
        assert_eq!(
            supplied.checkpoint().unwrap(),
            compiled.checkpoint().unwrap(),
            "{name}"
        );
    }
}

#[test]
#[ignore = "node scripts/verify-world-conveyors.mjs produces the editor fixtures"]
fn editor_placement_parity() {
    let data: Value =
        serde_json::from_slice(&std::fs::read("target/conveyor-bindings.json").unwrap()).unwrap();
    let plan = &data["plan"];
    // Run every case through the contact path too, even when Play would choose guided.
    let mut forced = plan.clone();
    forced["binding"]["catalog"]["recipes"] = Value::Null;
    for row in forced["binding"]["catalog"]["contact"]
        .as_array_mut()
        .unwrap()
    {
        row["mayGuide"] = false.into();
    }
    for case in data["fixtures"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let req = &case["req"];
        let selected = crate::scene::compile_scene(plan.clone(), req)
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        parity(
            case.get("guided").unwrap_or(&case["contact"]),
            selected,
            &req["scene"],
            &format!("{name}.automatic"),
        );
        if case.get("guided").is_some() {
            parity(
                &case["contact"],
                crate::scene::compile_scene(forced.clone(), req)
                    .unwrap_or_else(|e| panic!("{name}.contact: {e}")),
                &req["scene"],
                &format!("{name}.contact"),
            );
        }
    }
}
