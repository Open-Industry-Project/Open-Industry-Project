//! Link operations on a project compiled from source, without a captured layout.
use crate::CATALOG;
use oip_world::{World, compile_project};
use serde_json::{Value, json};

fn project() -> Value {
    let version =
        serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"].clone();
    json!({"scene":{"version":version,"parts":[{"type":"part","id":"m","position":[0,1,0],
    "packageId":"acme.magazine","rotationY":0,"params":{}}]},"packages":[
    {"id":"acme.magazine","name":"Shaft","geometry":{"kind":"rig","joints":[],"links":[
        {"name":"mag","shape":{"kind":"frame"},"offset":[0,0.22,0],
        "grip":{"zone":{"size":[0.18,0.09,0.12]}},
        "array":{"count":"capacity","step":[0,0.42,0],"posable":true},
        "magazine":{"part":"oip.box","out":"down","travel":0.44,"startsFull":true}}
    ]},"behavior":"oip Magazine { param capacity: number = 3 { min: 1, max: 6, step: 1 }; passive; }"}]})
}

#[test]
fn a_dispense_tag_lets_one_item_out_on_each_rising_edge() {
    let mut p = project();
    p["packages"][0]["behavior"] = r#"oip Magazine {
        param capacity: number = 2 { min: 1, max: 6, step: 1 };
        input drop: bool = "Drop";
        output count: int = "Count";
        output empty: bool = "Empty";
        component magazine { magazine: "mag", dispenseTagParam: "drop",
            countTagParam: "count", emptyTagParam: "empty" };
    }"#
    .into();
    let mut world = bind(&p);
    world
        .control(&json!({"type":"setDrivenTags","tags":["Drop"]}))
        .unwrap();
    let mut run = |drop: bool, ticks: usize| {
        world
            .control(&json!({"type":"setTags","tags":{"Drop":drop}}))
            .unwrap();
        for _ in 0..ticks {
            world.step().unwrap();
        }
        let tags = &world.frames().next().unwrap().1.tags;
        (tags["Count"].as_f64().unwrap(), tags["Empty"] == true)
    };
    // The magazine starts full. Holding the tag TRUE lets out no second item.
    assert_eq!(run(false, 90), (2., false));
    assert_eq!(run(true, 180), (1., false));
    assert_eq!(run(false, 60), (1., false));
    assert_eq!(run(true, 180), (0., true));
    // Both items lie below the shaft, one on the other: nothing was removed.
    assert_eq!(world.products(), 2);
    assert!(world.motion().all(|(_, pose)| pose[1] < 1.));
}

#[test]
fn selected_product_and_its_settings_shape_the_generated_stock() {
    let mut p = project();
    let package = &mut p["packages"][0];
    package["behavior"] = r#"oip Magazine {
        param item: string = "oip.box" { product: true, settings: "cfg" };
        param cfg: string = "" { hidden: true };
        param capacity: number = 3 { min: 1, max: 6, step: 1 };
        passive;
    }"#
    .into();
    let mag = &mut package["geometry"]["links"][0]["magazine"];
    mag["part"] = "oip.pallet".into();
    mag["partParam"] = "item".into();
    p["scene"]["parts"][0]["params"]["cfg"] =
        json!({"length":0.3,"height":0.19,"width":0.24,"mass":3})
            .to_string()
            .into();
    let mut world = bind(&p);
    assert_eq!(cycle(&mut world, |_, _| {}), -1_856_931_720);
    assert!((world.motion().next().unwrap().1[1] - 0.095).abs() < 0.001);
    p["scene"]["parts"][0]["params"]["cfg"] = json!({"cargoModel":"soft"}).to_string().into();
    assert!(compile_project(CATALOG, &p, 60).is_err());
}

#[test]
fn moving_parent_carries_the_queue_and_drops_one_item() {
    let mut p = project();
    let package = &mut p["packages"][0];
    package["behavior"] = r#"oip Magazine {
        param capacity: number = 3 { min: 1, max: 6, step: 1 };
        input tag: bool = "Down";
        param active: bool = false;
        param rise: number = 0.16;
        param height: number = 0.06;
        joint "lift" = move(tag, stroke(rise,height,-0.12),0.15,active);
    }"#
    .into();
    let geo = &mut package["geometry"];
    geo["joints"] =
        json!([{"name":"lift","link":"lift","type":"prismatic","axis":[0,-1,0],"min":0,"max":0.1}]);
    geo["links"][0]["parent"] = "lift".into();
    geo["links"].as_array_mut().unwrap().insert(
        0,
        json!({"name":"lift","shape":{"kind":"frame"},"offset":[0,0,0]}),
    );
    let mut world = bind(&p);
    assert!(
        world
            .control(&json!({"type":"setDrivenTags","tags":["Down"]}))
            .unwrap()
    );
    let digest = cycle(&mut world, |world, i| {
        if matches!(i, 1 | 50 | 180) {
            assert!(
                world
                    .control(&json!({"type":"setTags","tags":{"Down":i==50}}))
                    .unwrap()
            );
        }
        if i == 91 {
            assert!((world.motion().next().unwrap().1[1] - 1.12).abs() < 1e-5);
        }
    });
    assert_eq!(digest, 1_787_746_346);
}

#[test]
fn intake_picks_up_one_loose_carton_without_filling_its_other_grips() {
    let mut p = project();
    p["scene"]["parts"][0]["position"] = json!([0, 0, 0]);
    p["scene"]["parts"].as_array_mut().unwrap().push(json!({"type":"part","id":"carton","position":[2,0.2,0],"rotationY":0,"packageId":"oip.box","params":{}}));
    let links = p["packages"][0]["geometry"]["links"]
        .as_array_mut()
        .unwrap();
    links[0]["offset"] = json!([0, 0.2, 0]);
    links[0]["magazine"] =
        json!({"part":"oip.box","intake":"in","out":"xPlus","travel":1,"speed":2});
    links.push(json!({"name":"in","shape":{"kind":"frame"},"offset":[0,0.2,0],"zone":{"size":[0.6,0.5,0.6]}}));
    let mut world = bind(&p);
    for _ in 0..60 {
        world.step().unwrap()
    }
    assert!(
        world
            .control(
                &json!({"type":"moveBody","partId":"carton","position":[0,0.2,0],"rotation":null})
            )
            .unwrap()
    );
    for _ in 0..60 {
        world.step().unwrap()
    }
    let poses = &world.frames().next().unwrap().1.sub_poses["mag"]["instances"];
    assert_eq!(poses[0]["position"][1], 0.2);
    assert_ne!(poses[1]["position"][1], 0.62);
    request(&mut world, "mag");
    for _ in 0..60 {
        world.step().unwrap()
    }
    assert!(world.motion().next().unwrap().1[0] > 0.95);
}

#[test]
fn separate_links_share_one_per_part_stock_budget() {
    let mut p = project();
    p["scene"]["parts"][0]["params"] = json!({"capacity":6,"rear.stock":5});
    let links = p["packages"][0]["geometry"]["links"]
        .as_array_mut()
        .unwrap();
    let mut other = links[0].clone();
    other["name"] = "rear".into();
    other["offset"] = json!([1, 0.22, 0]);
    other["magazine"]["speed"] = 1.2.into();
    links.push(other);
    let mut world = bind(&p);
    assert_eq!(
        world.magazines().collect::<Vec<_>>(),
        [("m", "mag"), ("m", "rear")]
    );
    let mut first = 0;
    for _ in 0..90 {
        world.step().unwrap();
        if world.products() > 0 && first == 0 {
            first = world.products()
        }
    }
    assert_eq!(first, 8);
    assert_eq!(world.products(), 11);
    request(&mut world, "rear");
    for _ in 0..60 {
        world.step().unwrap()
    }
    let positions = world.motion().map(|(_, pose)| pose[1]).collect::<Vec<_>>();
    assert!((positions[0] - 1.22).abs() < 1e-5);
    assert!(positions[6] < 0.21);
}

#[test]
fn component_spawner_has_priority_over_stock_and_only_counts_its_own_products() {
    let mut p = project();
    p["packages"][0]["behavior"] = r#"oip Magazine {
        param capacity: number = 6;
        param item: string = "oip.box" { product: true };
        param interval: number = 1;
        input run: bool = "Run";
        output count: int = "Count";
        component spawner { productParam: "item", intervalParam: "interval", offset: [3,0,0],
            runTagParam: "run", countTagParam: "count" };
    }"#
    .into();
    let links = p["packages"][0]["geometry"]["links"]
        .as_array_mut()
        .unwrap();
    let mut rear = links[0].clone();
    rear["name"] = "rear".into();
    rear["offset"][0] = 1.into();
    links.push(rear);
    let mut world = bind(&p);
    world
        .control(&json!({"type":"setDrivenTags","tags":["Run"]}))
        .unwrap();
    let digest = cycle(&mut world, |world, i| {
        if i == 16 {
            assert_eq!(world.products(), 0);
        } else if i == 17 {
            let xs = world.motion().map(|(_, p)| p[0]).collect::<Vec<_>>();
            assert_eq!(xs, [3., 0., 0., 0., 0., 0., 0., 1.]);
        } else {
            return;
        }
        world
            .control(&json!({"type":"setTags","tags":{"Run":i==16}}))
            .unwrap();
    });
    assert_eq!(digest, 1_616_696_920);
    assert_eq!(world.products(), 13);
    let frame = world.frames().next().unwrap().1;
    assert_eq!(frame.tags["Count"].as_f64(), Some(1.));
    assert_eq!(frame.displays["spawned"].as_f64(), Some(1.));
}

fn controller(folder: &str) -> Value {
    let mut p = project();
    let pkg = &mut p["packages"][0];
    let mut mag = pkg["geometry"]["links"][0].take();
    mag["array"] = json!({"copies":2,"step":[0,0.42,0],"posable":true});
    mag["offset"] = json!([1, 3, 0]);
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples/parts")
        .join(folder);
    *pkg = serde_json::from_slice(&std::fs::read(path.join("rig.json")).unwrap()).unwrap();
    pkg["id"] = "acme.magazine".into();
    pkg["geometry"]["links"].as_array_mut().unwrap().push(mag);
    pkg["behavior"] = std::fs::read_to_string(path.join("behavior.oips"))
        .unwrap()
        .into();
    p
}

#[test]
fn a_named_controller_and_an_independent_magazine_both_run() {
    for folder in [
        "vision-camera",
        "box-spawner",
        "palletSpawner",
        "stretch-wrapper",
        "gantry",
        "six-axis-robot",
    ] {
        let mut p = controller(folder);
        let feed = matches!(folder, "box-spawner" | "palletSpawner");
        if feed {
            p["scene"]["parts"][0]["params"] = json!({"countTag":"Count"});
        }
        let mut world = bind(&p);
        assert_eq!(world.magazines().collect::<Vec<_>>(), [("m", "mag")]);
        for _ in 0..60 {
            world.step().unwrap();
        }
        let frame = world.frames().next().unwrap().1;
        assert_eq!(
            frame.sub_poses["mag"]["instances"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        if feed {
            assert_eq!(
                world.products(),
                2 + frame.tags["Count"].as_f64().unwrap() as usize,
                "{folder}"
            );
        } else {
            assert_eq!(world.products(), 2, "{folder}");
        }
        request(&mut world, "mag");
        world.step().unwrap();
    }
}

#[test]
fn controller_magazines_match_the_script_worker_through_release() {
    for (folder, params, expected) in [
        ("push-button", json!({}), 1_229_114_505),
        (
            "barcode-scanner",
            json!({"countTag":"Count"}),
            1_053_565_785,
        ),
        (
            "agv",
            json!({"executeTag":"Execute","waypoints":[[0,4,90,0]]}),
            -1_366_842_419,
        ),
    ] {
        let mut p = controller(folder);
        p["scene"]["parts"][0]["params"] = params;
        let mut world = bind(&p);
        if folder == "agv" {
            world
                .control(&json!({"type":"setTags","tags":{"Execute":true}}))
                .unwrap();
        }
        assert_eq!(cycle(&mut world, |_, _| {}), expected, "{folder}");
    }
}

#[test]
fn stock_on_an_agv_uses_its_measured_root_and_heading() {
    for waypoint in [[4, 0, 0, 0], [0, 4, 90, 0]] {
        let mut p = controller("agv");
        p["scene"]["parts"][0]["params"] = json!({"executeTag":"Execute","waypoints":[waypoint]});
        let mut world = bind(&p);
        world
            .control(&json!({"type":"setTags","tags":{"Execute":true}}))
            .unwrap();
        for _ in 0..15 {
            world.step().unwrap();
        }
        assert_eq!(world.products(), 0);
        let frame = world.frames().next().unwrap().1;
        let [x, y, z] = frame.pos.unwrap();
        let [fx, _, fz] = frame.fwd.unwrap();
        assert!(if waypoint[0] == 4 { x > 0.1 } else { fz > 0.1 });
        world.step().unwrap();
        assert_eq!(world.products(), 2);
        let pose = world.motion().next().unwrap().1;
        let yaw = (-fz).atan2(fx);
        for (actual, expected) in pose.iter().zip([
            x + fx,
            y + 3.,
            z + fz,
            0.,
            (yaw / 2.).sin(),
            0.,
            (yaw / 2.).cos(),
        ]) {
            assert!(
                (*actual as f64 - expected).abs() < 1e-5,
                "{pose:?} at {x}, {y}, {z}, {yaw}"
            );
        }
    }
}

#[test]
fn fixed_stations_and_conflicting_grips_cannot_silently_lose_a_magazine() {
    for folder in ["flex-conveyor", "turntable-conveyor", "pallet-dispenser"] {
        assert!(
            compile_project(CATALOG, &controller(folder), 60)
                .unwrap_err()
                .contains("magazine")
        );
    }
    let mut p = controller("six-axis-robot");
    p["scene"]["parts"][0]["params"] = json!({"scale":0.85});
    assert!(compile_project(CATALOG, &p, 60).is_err());
    let mut p = controller("push-button");
    let links = p["packages"][0]["geometry"]["links"]
        .as_array_mut()
        .unwrap();
    links.last_mut().unwrap()["parent"] = "cap".into();
    assert!(compile_project(CATALOG, &p, 60).is_err());
    let mut p = controller("agv");
    let links = p["packages"][0]["geometry"]["links"]
        .as_array_mut()
        .unwrap();
    let mag = links.pop().unwrap();
    let grip = links
        .iter_mut()
        .find(|link| link["name"] == "gripper")
        .unwrap();
    grip["array"] = mag["array"].clone();
    grip["grip"] = mag["grip"].clone();
    grip["magazine"] = mag["magazine"].clone();
    assert!(
        compile_project(CATALOG, &p, 60)
            .unwrap_err()
            .contains("independent magazine grip")
    );
}

#[test]
fn authored_stock_blocks_the_outlet_until_it_clears() {
    let mut p = project();
    p["scene"]["parts"][0]["params"] = json!({"mag.stock":2});
    let parts = p["scene"]["parts"].as_array_mut().unwrap();
    for (id, position) in [("existing", [0., 1.22, 0.]), ("blocker", [2., 0.2, 0.])] {
        parts.push(json!({"type":"part","id":id,"position":position,"rotationY":0,"packageId":"oip.box","params":{}}));
    }
    let links = p["packages"][0]["geometry"]["links"]
        .as_array_mut()
        .unwrap();
    links[0]["magazine"]["outlet"] = "out".into();
    links.push(json!({"name":"out","shape":{"kind":"frame"},"offset":[2,-0.8,0],"zone":{"size":[0.6,0.45,0.6]}}));
    let mut world = bind(&p);
    for _ in 0..90 {
        world.step().unwrap()
    }
    // One authored carton fills the first grip. Make only the missing one.
    assert_eq!(world.products(), 3);
    request(&mut world, "mag");
    for _ in 0..130 {
        world.step().unwrap();
    }
    assert!((world.motion().next().unwrap().1[1] - 1.22).abs() < 1e-5);
    assert!(
        world
            .control(
                &json!({"type":"moveBody","partId":"blocker","position":[4,0.2,0],"rotation":null})
            )
            .unwrap()
    );
    for _ in 0..130 {
        world.step().unwrap();
    }
    assert!(world.motion().next().unwrap().1[1] < 0.21);
}

#[test]
fn moving_carriers_follow_the_same_poses_as_their_grips() {
    let mut p = project();
    let link = &mut p["packages"][0]["geometry"]["links"][0];
    link["shape"] = json!({"kind":"box","size":[0.02,0.05,0.1]});
    link["grip"]["zone"]["offset"] = json!([0.4, 0, 0]);
    let plan = compile_project(CATALOG, &p, 60).unwrap();
    let rig = &plan["parts"][0]["rig"];
    assert_eq!(rig["count"], 3);
    assert_eq!(rig["copies"][2]["instance"], 2);
    let mut world = World::from_plan(plan).unwrap();
    assert_eq!(cycle(&mut world, |_, _| {}), -1_661_455_463);
}

#[test]
fn unsupported_layouts_decline_instead_of_discarding_a_gripper_or_stock() {
    for (field, value) in [
        ("array", json!({"copies":2,"step":[0,0.42,0]})),
        ("grip", json!({"radius":0.1})),
        (
            "magazine",
            json!({"part":"oip.box","outlet":"missing","travel":1}),
        ),
        (
            "magazine",
            json!({"part":"local.unknown","travel":1,"startsFull":true}),
        ),
    ] {
        let mut p = project();
        p["packages"][0]["geometry"]["links"][0][field] = value;
        assert!(compile_project(CATALOG, &p, 60).is_err(), "{field}");
    }
    let mut p = project();
    p["packages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"oip.box","behavior":"oip Decor { passive; }",
       "geometry":{"kind":"rig","links":[{"name":"dummy","shape":{"kind":"frame"}}],"joints":[]}}));
    assert!(
        compile_project(CATALOG, &p, 60).is_err(),
        "a project-local box is not the stock template"
    );
}

fn bind(project: &Value) -> World {
    let plan = compile_project(CATALOG, project, 60).expect("magazine layout");
    let world = World::from_plan(plan).expect("magazine world");
    assert!(!world.is_guided());
    world
}

fn request(world: &mut World, link: &str) {
    assert!(
        world
            .control(&json!({"type":"dispense","partId":"m","link":link}))
            .unwrap()
    );
}

// General worker fixtures use the same command at the same boundary and
// include every intervening contact and instance pose in the digest.
fn cycle(world: &mut World, mut before: impl FnMut(&mut World, usize)) -> i32 {
    let mut digest = 0_i32;
    for i in 1..=240 {
        before(world, i);
        if i == 91 {
            request(world, "mag");
        }
        world.step().unwrap();
        let hash = world.checkpoint().unwrap()["world"].as_i64().unwrap() as i32;
        digest = digest.wrapping_mul(31).wrapping_add(hash);
    }
    digest
}

#[test]
fn magazine_matches_the_general_worker_through_fill_dispense_and_advance() {
    let mut world = bind(&project());
    assert_eq!(world.magazines().collect::<Vec<_>>(), [("m", "mag")]);
    assert!(
        !world
            .control(&json!({"type":"usePart","partId":"m","link":"mag"}))
            .unwrap()
    );
    assert!(
        world
            .control(&json!({"type":"dispense","partId":"m","link":"other"}))
            .unwrap_err()
            .contains("No magazine")
    );
    let digest = cycle(&mut world, |world, i| {
        if i == 91 {
            assert_eq!(world.products(), 3);
            assert_eq!(
                world.frames().next().unwrap().1.sub_poses["mag"]["instances"]
                    .as_array()
                    .unwrap()
                    .len(),
                3
            );
        }
    });
    // Paired with src/sim/magazineNode.test.ts. Every step includes contact
    // motion, grip movement and the published instance transforms.
    assert_eq!(digest, 1_608_213_676);
    assert!(world.motion().next().unwrap().1[1] < 0.21);
}

#[test]
fn partial_stock_uses_the_parent_frame_grip_offset_and_side_exit() {
    let mut p = project();
    let part = &mut p["scene"]["parts"][0];
    part["position"] = json!([1, 1, -2]);
    part["rotationY"] = 0.5.into();
    part["params"] = json!({"mag.stock":2});
    let links = p["packages"][0]["geometry"]["links"]
        .as_array_mut()
        .unwrap();
    links.insert(
        0,
        json!({"name":"rack","shape":{"kind":"frame"},"offset":[0.1,0.2,0.3],"rotation":[0,0.4,0]}),
    );
    let mag = &mut links[1];
    mag["parent"] = "rack".into();
    mag["offset"] = json!([0.1, 0.22, 0.2]);
    mag["rotation"] = json!([0, 0.25, 0]);
    mag["grip"]["zone"]["offset"] = json!([0.05, 0.01, -0.02]);
    mag["magazine"] = json!({"part":"oip.box","startsFull":true,"out":"xPlus","speed":1.4,"moveTime":0.32,"travel":0.78});
    let mut world = bind(&p);
    assert_eq!(cycle(&mut world, |_, _| {}), 1_598_639_615);
    assert_eq!(world.products(), 2);
}
