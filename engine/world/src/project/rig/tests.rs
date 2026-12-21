use super::*;

fn template() -> Value {
    json!({
        "parts":[{"beams":[],"zones":[],"bodies":[],"slots":[]}],
        "layout":{"bodies":[null],"decks":[],"facets":[]},
        "poses":[null],"cargo":{"solids":[[1,"floor"]],"grips":[]},"ends":[]
    })
}

#[test]
fn offsets_and_limits_drive_parented_colliders_beams_and_zones() {
    let geometry = json!({"kind":"rig","links":[
        {"name":"eye","parent":"body","offset":[0,0,0.1],"beam":{"range":1,"rangeParam":"reach"},"shape":{"kind":"frame"}},
        {"name":"body","offset":[0,0,0],"offsetParams":[{"axis":0,"param":"width","scale":0.5}],
          "shape":{"kind":"box","size":[1,1,1],"sizeParams":[{"axis":0,"param":"width"}]}},
        {"name":"outlet","offset":[1,0,0],"zone":{"size":[2,1,1]},"shape":{"kind":"frame"}}
    ],"joints":[{"name":"raise","link":"body","type":"prismatic","axis":[0,1,0],"min":0.2,"max":1}]});
    let mut row = template();
    assemble(&geometry, &json!({"width":4,"reach":7}), &mut row).unwrap();
    let part = &row["parts"][0];
    let rig = &part["rig"];
    assert_eq!(rig["packet"][5].as_f64(), Some(1.));
    assert_eq!(rig["packet"][6].as_u64(), Some(2));
    assert_eq!(part["beams"][0]["origin"], json!([2., 0.2, 0.1]));
    assert_eq!(part["beams"][0]["range"].as_f64(), Some(7.));
    assert_eq!(part["zones"][0]["hx"].as_f64(), Some(1.));
    assert_eq!(row["layout"]["bodies"][1]["words"][21], 2f32.to_bits());
    crate::rig::Rig::new(rig).unwrap();
}

#[test]
fn reject_cycles_unbound_joints_and_unsupported_geometry() {
    let mut g = json!({"kind":"rig","links":[{"name":"a","parent":"a","shape":{"kind":"box","size":[1,1,1]}}],"joints":[]});
    assert!(assemble(&g, &json!({}), &mut template()).is_err());
    g["links"][0].as_object_mut().unwrap().remove("parent");
    g["joints"] = json!([{"name":"axis","link":"missing"}]);
    assert!(assemble(&g, &json!({}), &mut template()).is_err());
    g["joints"] = json!([]);
    g["links"][0]["shape"]["kind"] = "unbound".into();
    assert!(assemble(&g, &json!({}), &mut template()).is_err());
}

#[test]
fn a_load_cell_requires_one_solid_box() {
    let mut g = json!({"kind":"rig","links":[
        {"name":"plate","shape":{"kind":"box","size":[1.2,0.1,1]},"loadCell":true}
    ],"joints":[]});
    let mut row = template();
    assemble(&g, &json!({}), &mut row).unwrap();
    let cell = &row["parts"][0]["loadCells"][0];
    assert_eq!(cell["body"], 2);
    assert_eq!(cell["half"], json!([0.6, 0.05, 0.5]));
    for (field, value) in [
        ("array", json!({"copies":2})),
        ("collision", json!("none")),
        ("shape", json!({"kind":"frame"})),
        ("loadCell", json!(1)),
    ] {
        let mut invalid = g.clone();
        invalid["links"][0][field] = value;
        assert!(assemble(&invalid, &json!({}), &mut template()).is_err());
    }
    g["links"][0]["loadCell"] = false.into();
    let mut row = template();
    assemble(&g, &json!({}), &mut row).unwrap();
    assert!(row["parts"][0].get("loadCells").is_none());
}

#[test]
fn two_placements_offset_contact_ids_and_keep_their_own_link_targets() {
    let catalog = include_bytes!("../../../web/catalog.json");
    let scene_version =
        serde_json::from_slice::<Value>(catalog).unwrap()["binding"]["scene"]["version"].clone();
    let mut package: Value = serde_json::from_str(include_str!(
        "../../../../../examples/oip-script/blade-stop/manifest.json"
    ))
    .unwrap();
    package["behavior"] =
        include_str!("../../../../../examples/oip-script/blade-stop/behavior.oips").into();
    let parts:Vec<_> = ["left","right"].iter().enumerate().map(|(i,id)|json!({
        "type":"part","packageId":package["id"],"id":id,"position":[i,1,0],"rotationY":0,"params":{"width":0.6}
    })).collect();
    let project = json!({"scene":{"version":scene_version,"parts":parts},"packages":[package]});
    let plan = crate::compile_project(catalog, &project, 60).unwrap();
    assert_eq!(plan["bodyMap"]["left"], json!([2, 3]));
    assert_eq!(plan["bodyMap"]["right"], json!([4, 5]));
    assert_eq!(plan["parts"][0]["rig"]["packet"][6], 2);
    assert_eq!(plan["parts"][1]["rig"]["packet"][6], 4);
    let mut world = crate::World::from_plan(plan).unwrap();
    world.step().unwrap();
}

fn jointed(package: Value, neighbours: Vec<Value>) -> crate::World {
    let catalog = include_bytes!("../../../web/catalog.json");
    let version =
        serde_json::from_slice::<Value>(catalog).unwrap()["binding"]["scene"]["version"].clone();
    let mut parts = neighbours;
    parts.push(json!({"type":"part","id":"rig","packageId":package["id"],
        "position":[0,1,0],"rotationY":0,"params":{}}));
    let project = json!({"scene":{"version":version,"parts":parts},"packages":[package]});
    let plan = crate::compile_project(catalog, &project, 100).unwrap();
    let mut world = crate::World::from_plan(plan).unwrap();
    world
        .control(&json!({"type":"setDrivenTags","tags":["Move","Run"]}))
        .unwrap();
    for _ in 0..5 {
        world.step().unwrap();
    }
    world
}

fn position(world: &crate::World, body: u32) -> [f32; 3] {
    oip_contact::bridge::with_buffers(world.contact_id(), |b| {
        b.factory.state(body).unwrap().position
    })
    .unwrap()
}

#[test]
fn an_aimed_child_follows_a_clamped_joint_chain_declared_in_reverse() {
    let mut rig = json!({
        "kind":"rig","links":[
            {"name":"lens","parent":"head","offset":[0,0,1],"shape":{"kind":"box","size":[0.05,0.05,0.05]}},
            {"name":"head","aim":{"target":"tip"},"offset":[0,0,-1],"shape":{"kind":"frame"}},
            {"name":"tip","shape":{"kind":"frame"}},
            {"name":"middle","offset":[0,0,1],"shape":{"kind":"box","size":[0.05,0.05,0.05]}},
            {"name":"base","shape":{"kind":"frame"}}
        ],"joints":[
            {"name":"last","link":"tip","type":"prismatic","axis":[1,0,0],"min":0,"max":2,
             "mimic":{"joint":"mirror","multiplier":-2}},
            {"name":"mirror","link":"middle","type":"prismatic","axis":[1,0,0],"min":-0.5,"max":0,
             "mimic":{"joint":"slide","multiplier":-1,"offset":0.1}},
            {"name":"slide","link":"base","type":"prismatic","axis":[1,0,0],"min":0,"max":0.75}
        ]
    });
    let mut world = jointed(
        json!({
            "id":"test.tracker","geometry":rig,
            "behavior":r#"oip Tracker {
            input active: bool = "Move";
            joint "slide" = move(active, 0.75, 0.5);
        }"#
        }),
        vec![],
    );
    // Aimed links are mounted after the first pass, even when declared first.
    assert_eq!(position(&world, 2), [0., 1., 1.]);
    assert_eq!(position(&world, 3), [0., 1., 0.]);
    world
        .control(&json!({"type":"setTags","tags":{"Move":true}}))
        .unwrap();
    for _ in 0..60 {
        world.step().unwrap();
    }
    assert_eq!(position(&world, 2), [-0.5, 1., 1.]);
    let [x, y, z] = position(&world, 3);
    let half = std::f64::consts::FRAC_1_SQRT_2;
    assert_eq!([x, y, z], [half as f32, 1., (half - 1.) as f32]);

    rig["joints"][1]["mimic"]["joint"] = "last".into();
    assert!(
        assemble(&rig, &json!({}), &mut template())
            .unwrap_err()
            .contains("mimic cycle")
    );
    rig["joints"][1]["mimic"]["joint"] = "bad".into();
    assert!(
        assemble(&rig, &json!({}), &mut template())
            .unwrap_err()
            .contains("Unknown mimic joint")
    );
    rig["joints"][1]["mimic"]["joint"] = "slide".into();
    rig["links"][1]["aim"]["up"] = json!([0, 0, 0]);
    assert!(
        assemble(&rig, &json!({}), &mut template())
            .unwrap_err()
            .contains("aim up")
    );
}

#[test]
fn repeated_colliders_follow_their_ancestor_and_keep_fixed_copies_static() {
    let mut world = jointed(
        json!({
            "id":"test.array","geometry":{"kind":"rig","links":[],
                "joints":[{"name":"yaw","type":"revolute","axis":[0,1,0],"link":"base","min":0,"max":2}]},
            "behavior":r#"oip ArrayProbe {
            input on: bool = "Move";
            geometry {
                box "stops" (0.1,0.1,0.1) parent "rail" repeat 2 by (0,0,0.5) centered;
                frame "rail" parent "base" at (0.4,0,0);
                frame "base";
                box "fixed" (0.1,0.1,0.1) at (2,0,0) repeat 2 by (0,0,0.5);
            }
            joint "yaw" = move(on, 1.5707963267948966, 0.5);
        }"#
        }),
        vec![],
    );
    let rig = world.parts[0].rig.as_ref().unwrap();
    assert_eq!(rig.driven_links().count(), 2);
    assert_eq!(position(&world, 2), [0.4, 1., -0.25]);
    assert_eq!(position(&world, 3), [0.4, 1., 0.25]);
    world
        .control(&json!({"type":"setTags","tags":{"Move":true}}))
        .unwrap();
    for _ in 0..55 {
        world.step().unwrap();
    }
    assert_eq!(position(&world, 2), [-0.25, 1., -0.4]);
    assert_eq!(position(&world, 3), [0.25, 1., -0.4]);
    assert_eq!(position(&world, 5), [2., 1., 0.5]);
}

#[test]
fn powered_deck_carries_a_box_along_its_rotated_axis_after_the_rig_parks() {
    let mut world = jointed(
        json!({
            "id":"test.deck","conveyor":{"surface":"belt","speedParam":"speed"},
            "geometry":{"kind":"rig","links":[
                {"name":"deck","parent":"table","shape":{"kind":"box","size":[2,0.1,1]},
                 "offset":[0,-0.05,0],"conveys":true}
            ],"joints":[
                {"name":"yaw","type":"revolute","axis":[0,1,0],"link":"table","min":0,"max":2},
                {"name":"slide","type":"prismatic","axis":[1,0,0],"link":"base","min":0,"max":0.2}
            ]},
            "behavior":r#"oip DeckProbe {
            input on: bool = "Move";
            input motor: bool = "Run";
            param speed: number = 0.5;
            component surfaceDrive { runTagParam: "motor", speedParam: "speed" };
            geometry { frame "base"; frame "table" parent "base"; }
            joint "yaw" = move(on, 1.5707963267948966, 1);
            joint "slide" = move(on, 0.2, 1);
        }"#
        }),
        vec![
            json!({"type":"part","id":"belt","packageId":"oip.belt-conveyor",
            "position":[-5,1,0],"rotationY":0,"params":{}}),
            json!({"type":"part","id":"box","packageId":"oip.box",
            "position":[0,1.1,0],"rotationY":0,
            "params":{"length":0.2,"height":0.2,"width":0.2,"mass":1}}),
        ],
    );
    let deck = world.parts.last().unwrap().drive.as_ref().unwrap().bodies()[0];
    let cargo = world.cargo.boxes[0].body;
    world
        .control(&json!({"type":"setTags","tags":{"Move":true,"Run":false}}))
        .unwrap();
    for _ in 0..110 {
        world.step().unwrap();
    }
    assert_eq!(position(&world, deck), [0.2, 0.95, 0.]);
    let start = position(&world, cargo);
    assert!((start[0] - 0.2).abs() < 0.03, "{start:?}");
    world
        .control(&json!({"type":"setTags","tags":{"Move":true,"Run":true}}))
        .unwrap();
    for _ in 0..100 {
        world.step().unwrap();
    }
    let end = position(&world, cargo);
    assert!((end[0] - start[0]).abs() < 0.03, "{end:?}");
    assert!(
        end[2] < start[2] - 0.3 && end[1] > 1.,
        "{start:?} to {end:?}"
    );
}

fn compare(actual: &Value, expected: &Value, path: &str) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => assert_eq!(a.as_f64(), b.as_f64(), "{path}"),
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len(), "{path}");
            for (i, (a, b)) in a.iter().zip(b).enumerate() {
                compare(a, b, &format!("{path}/{i}"));
            }
        }
        (Value::Object(a), Value::Object(b)) => {
            for (k, value) in b {
                compare(&actual[k], value, &format!("{path}/{k}"));
            }
            assert_eq!(a.len(), b.len(), "{path}");
        }
        _ => assert_eq!(actual, expected, "{path}"),
    }
}

#[test]
#[ignore = "requires node and the editor dependencies"]
fn compare_editor_rig_bindings() {
    let output = std::process::Command::new("node")
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
        .arg("scripts/native-rig-fixtures.mjs")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let fixtures: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    assert!(fixtures.len() >= 14);
    for case in fixtures {
        let reference = &case["row"];
        let id = reference["id"].as_str().unwrap();
        let mut row = template();
        row["conveyor"] = case["conveyor"].clone();
        row["parts"][0]["kind"] = reference["parts"][0]["kind"].clone();
        row["poses"][0] = reference["poses"][0].clone();
        row["layout"]["bodies"][0] = reference["layout"]["bodies"][0].clone();
        assemble(&case["geometry"], &reference["defaults"], &mut row)
            .unwrap_or_else(|e| panic!("{id}: {e}"));
        // Array copies keep the delta separate until the placement rotates it.
        // Compare the exact solver words after the same identity placement
        // that the editor uses to capture its fixture.
        let placement =
            crate::contact_scene::Placement::new(&json!({"position":[0,0,0],"rotationY":0}))
                .unwrap();
        let n = reference["poses"].as_array().unwrap().len();
        assert_eq!(row["poses"].as_array().unwrap().len(), n, "{id}/poses");
        for i in 1..n {
            let pose = row["poses"][i].clone();
            if !pose.is_object() {
                compare(&pose, &reference["poses"][i], &format!("{id}/poses/{i}"));
            }
            placement
                .body(&mut row["layout"]["bodies"][i], &pose, true)
                .unwrap();
        }
        // The editor captures the final origins of array beams as well as bodies.
        let device = &mut row["parts"][0];
        device["pos"] = json!([0, 0, 0]);
        device["fwd"] = json!([1, 0, 0]);
        placement.device(device).unwrap();
        compare(&row["ends"], &reference["ends"], &format!("{id}/ends"));
        for key in ["bodies", "decks", "facets"] {
            compare(
                &row["layout"][key],
                &reference["layout"][key],
                &format!("{id}/layout/{key}"),
            );
        }
        for key in [
            "rig",
            "bodies",
            "slots",
            "deckPlan",
            "beams",
            "zones",
            "loadCells",
        ] {
            let expected = &reference["parts"][0][key];
            let actual = &row["parts"][0][key];
            if expected.is_null() && actual.as_array().is_some_and(Vec::is_empty) {
                continue;
            }
            compare(actual, expected, &format!("{id}/{key}"));
        }
        for key in ["solids", "grips"] {
            compare(
                &row["cargo"][key],
                &reference["cargo"][key],
                &format!("{id}/{key}"),
            );
        }
    }
}
