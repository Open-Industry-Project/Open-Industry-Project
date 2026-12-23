//! A script's zone components, checked against placed cargo whose size, place
//! and age are known.
use super::motion::{near, run, set, steps, tag};
use super::*;

const HZ: usize = 100;

/// A gate at the origin with a zone 1 m square and 1 m high, standing 0.05 m
/// above the floor so its heights differ from the world's.
fn gate(behavior: &str, cargo: Value) -> Value {
    let mut pkg = package();
    pkg["geometry"] = json!({"kind":"rig","links":[
        {"name":"field","shape":{"kind":"frame"},"offset":[0,0.5,0],"zone":{"size":[1,1,1]}},
        {"name":"roll","shape":{"kind":"frame"},"offset":[0,0.2,0.9]}
    ],"joints":[]});
    pkg["materials"] = json!([{"id":"film","color":[0.1,0.2,0.3]}]);
    pkg["behavior"] = behavior.into();
    let mut scene = scene();
    scene["parts"].as_array_mut().unwrap().truncate(1);
    scene["parts"][0]["params"] = json!({});
    scene["parts"][0]["position"] = json!([0, 0.05, 0]);
    scene["parts"]
        .as_array_mut()
        .unwrap()
        .extend(cargo.as_array().unwrap().iter().cloned());
    json!({"scene":scene,"packages":[pkg]})
}

/// A 0.4 m cube with its centre at `at`.
fn carton(id: &str, at: [f64; 3]) -> Value {
    json!({"type":"part","id":id,"packageId":"oip.box","position":at,"rotationY":0,
        "params":{"length":0.4,"height":0.4,"width":0.4}})
}

fn pallet(at: [f64; 3]) -> Value {
    json!({"type":"part","id":"pallet","packageId":"oip.pallet","position":at,"rotationY":0,"params":{}})
}

fn row(world: &World, product: &str) -> usize {
    let mut rows = (0..world.cargo.boxes.len())
        .filter(|&i| world.cargo.boxes[i].spec.product == product);
    let row = rows.next().unwrap();
    assert!(rows.next().is_none(), "more than one {product}");
    row
}

#[test]
fn a_zone_sensor_counts_filters_and_ages_its_cargo() {
    let project = gate(
        r#"oip Gate {
            param only: string = "oip.pallet";
            output count: int = "Count";
            output pallets: int = "Pallets";
            output boxes: int = "Boxes";
            output totes: bool = "Totes";
            output age: real = "Age";
            component zoneSensor { zone: "field", countTagParam: "count", ageTagParam: "age" };
            component zoneSensor { zone: "field", productParam: "only", countTagParam: "pallets" };
            component zoneSensor { zone: "field", cargo: "box", countTagParam: "boxes" };
            component zoneSensor { zone: "field", cargo: "tote", presentTagParam: "totes" };
        }"#,
        json!([
            pallet([0., 0.08, 0.]),
            carton("in", [0., 0.37, 0.]),
            carton("out", [3., 0.2, 0.])
        ]),
    );
    let mut world = run(&project, &[]);
    steps(&mut world, HZ + 1);
    assert_eq!(tag(&world, "Count"), 2.);
    assert_eq!(tag(&world, "Pallets"), 1.);
    assert_eq!(tag(&world, "Boxes"), 1.);
    assert_eq!(tag(&world, "Totes"), false);
    // Two items, each read one second after the run began.
    near(tag(&world, "Age").as_f64().unwrap(), 2., 1e-9);
}

#[test]
fn a_mark_is_set_only_in_the_zone_and_only_while_switched_on() {
    let project = gate(
        r#"oip Marker {
            param mark: string = "checked";
            param lane: string = "lane";
            param order: string = "order";
            param code: string = "A7";
            input on: bool = "On";
            input number: int = "Number";
            output go: bool = "";
            output marked: int = "Marked";
            write go = on;
            component zoneMark { zone: "field", markParam: "mark", enableTagParam: "on" };
            component zoneMark { zone: "field", markParam: "lane", enableTagParam: "on", valueTagParam: "number" };
            component zoneMark { zone: "field", markParam: "order", enableFrom: "go", textParam: "code" };
            component zoneSensor { zone: "field", markParam: "mark", countTagParam: "marked" };
        }"#,
        json!([carton("in", [0., 0.2, 0.]), carton("out", [3., 0.2, 0.])]),
    );
    let mut world = run(&project, &["On", "Number"]);
    set(&mut world, json!({"On":false,"Number":4}));
    steps(&mut world, 5);
    assert!(world.cargo.boxes.iter().all(|b| b.marks.is_none()));
    set(&mut world, json!({"On":true,"Number":4}));
    steps(&mut world, 1);
    // The sensor read the zone before the first mark was written.
    assert_eq!(tag(&world, "Marked"), 0.);
    steps(&mut world, 2);
    assert_eq!(tag(&world, "Marked"), 1.);
    let marks = world.cargo.boxes[0].marks.as_deref().unwrap();
    assert_eq!(marks["checked"], true);
    assert_eq!(marks["lane"], 4.);
    assert_eq!(marks["order"], "A7");
    assert!(world.cargo.boxes[1].marks.is_none());
}

#[test]
fn a_dressing_follows_its_height_and_never_shrinks() {
    let project = gate(
        r#"oip Wrapper {
            input on: bool = "On";
            input top: real = "Top";
            param clear: number = 0.3;
            component zoneDress { zone: "field", material: "film", opacityParam: "clear",
                enableTagParam: "on", topTagParam: "top",
                rollLink: "roll", rollHeight: 0.5, rollOffset: [0, 0.05, 0] };
        }"#,
        json!([carton("in", [0., 0.2, 0.])]),
    );
    let mut world = run(&project, &["On", "Top"]);
    let film = |world: &World| serde_json::to_value(&world.cargo.dressings).unwrap();
    set(&mut world, json!({"On":false,"Top":0.2}));
    steps(&mut world, 50);
    assert_eq!(film(&world), json!([]));
    set(&mut world, json!({"On":true,"Top":0.2}));
    steps(&mut world, 1);
    let first = film(&world);
    assert_eq!(first[0]["id"], "film");
    assert_eq!(first[0]["color"], json!([0.1, 0.2, 0.3]));
    assert_eq!(first[0]["opacity"], 0.3);
    // The part stands at 0.05 m, so 0.2 m above it is 0.25 m, or 0.05 m above
    // the centre of the carton. Dressings are in the frame of the load.
    near(first[0]["max"][1].as_f64().unwrap(), 0.05, 1e-3);
    set(&mut world, json!({"On":true,"Top":0.05}));
    steps(&mut world, 1);
    near(film(&world)[0]["max"][1].as_f64().unwrap(), 0.05, 1e-3);
    // Past the top it stops at the carton.
    set(&mut world, json!({"On":true,"Top":0.9}));
    steps(&mut world, 1);
    let full = film(&world)[0]["max"][1].as_f64().unwrap();
    assert!((0.2..0.22).contains(&full), "{full}");
}

#[test]
fn a_zone_joins_a_pallet_and_its_carton_into_one_body_once() {
    let project = gate(
        r#"oip Strapper {
            input on: bool = "On";
            component zoneJoin { zone: "field", enableTagParam: "on" };
        }"#,
        json!([pallet([0., 0.08, 0.]), carton("in", [0., 0.37, 0.])]),
    );
    let mut world = run(&project, &["On"]);
    set(&mut world, json!({"On":false}));
    steps(&mut world, 50);
    let bodies =
        |world: &World| world.cargo.boxes.iter().map(|b| b.body).collect::<Vec<_>>();
    let loose = bodies(&world);
    assert_ne!(loose[0], loose[1]);
    set(&mut world, json!({"On":true}));
    steps(&mut world, 1);
    let joined = bodies(&world);
    assert_eq!(joined[0], joined[1]);
    assert!(world.cargo.boxes.iter().all(|b| b.marks.is_none()));
    let revision = world.cargo.layout_revision;
    steps(&mut world, 20);
    assert_eq!(bodies(&world), joined);
    assert_eq!(world.cargo.layout_revision, revision);
}

#[test]
fn a_changed_product_keeps_its_place_speed_marks_and_age() {
    let project = gate(
        r#"oip Labeller {
            param into: string = "oip.pallet" { product: true };
            param mark: string = "seen";
            input on: bool = "On";
            input tag_it: bool = "Tag";
            output age: real = "Age";
            component zoneMark { zone: "field", markParam: "mark", enableTagParam: "tag_it" };
            component zoneProduct { zone: "field", productParam: "into", enableTagParam: "on" };
            component zoneSensor { zone: "field", ageTagParam: "age" };
        }"#,
        // Falling freely, so its speed is known.
        json!([carton("in", [0., 0.95, 0.]), carton("out", [3., 0.2, 0.])]),
    );
    let mut world = run(&project, &["On", "Tag"]);
    set(&mut world, json!({"On":false,"Tag":true}));
    steps(&mut world, 10);
    let before = world.cargo.boxes[row_at(&world, 0.)].pose;
    set(&mut world, json!({"On":true,"Tag":true}));
    steps(&mut world, 1);
    let changed = row(&world, "oip.pallet");
    let item = &world.cargo.boxes[changed];
    // One more step of the fall: about 1 m/s for 0.01 s.
    near(f64::from(before[1] - item.pose[1]), 9.81 * 0.11 * 0.01, 1e-3);
    near(f64::from(item.pose[0]), 0., 1e-4);
    assert_eq!(item.marks.as_deref().unwrap()["seen"], true);
    assert_eq!(item.born_step, 0);
    assert_eq!(world.cargo.boxes.len(), 2);
    // It is that product now, so the switch held on leaves it alone.
    let id = item.id;
    steps(&mut world, 5);
    assert_eq!(world.cargo.boxes[row(&world, "oip.pallet")].id, id);
    near(tag(&world, "Age").as_f64().unwrap(), 0.15, 1e-9);
}

fn row_at(world: &World, x: f32) -> usize {
    (0..world.cargo.boxes.len())
        .find(|&i| (world.cargo.boxes[i].pose[0] - x).abs() < 0.5)
        .unwrap()
}

#[test]
fn zone_components_name_a_zone_a_material_and_a_product_that_exist() {
    let fails = |behavior: &str, expected: &str| {
        let error = compile_project(CATALOG, &gate(behavior, json!([])), 100).unwrap_err();
        assert!(error.contains(expected), "{error}");
    };
    fails(
        r#"oip A { output n: int = "N"; component zoneSensor { zone: "gone", countTagParam: "n" }; }"#,
        "Unknown zone gone",
    );
    fails(
        r#"oip A { input on: bool = "On"; component zoneDress { zone: "field", material: "foil", enableTagParam: "on" }; }"#,
        "Unknown material",
    );
    fails(
        r#"oip A { input on: bool = "On"; component zoneDress { zone: "field", material: "film", enableTagParam: "on", rollLink: "gone", rollHeight: 1 }; }"#,
        "Unknown link gone",
    );
    for product in ["oip.none", "oip.unit-load"] {
        fails(
            &format!(
                r#"oip A {{ input on: bool = "On"; param p: string = "{product}"; component zoneProduct {{ zone: "field", productParam: "p", enableTagParam: "on" }}; }}"#
            ),
            product,
        );
    }
}

/// A 2.5 kg jar, 0.2 x 0.1 x 0.3 m, that starts out capped.
fn jar() -> Value {
    json!({"id":"custom.jar",
        "geometry":{"kind":"cargo","cargoKind":"box","size":{"length":0.2,"width":0.3,"height":0.1}},
        "behavior":"oip Jar { passive; param mass: number = 2.5; param capped: bool = true { attribute: true }; }"})
}

fn check_jar(world: &World) {
    let row = row(world, "custom.jar");
    let item = &world.cargo.boxes[row];
    assert_eq!(item.half, [0.1, 0.05, 0.15]);
    assert_eq!(world.cargo.mass(row), Some(2.5));
    assert_eq!(item.marks.as_deref().unwrap()["capped"], true);
    near(f64::from(item.pose[1]), 0.05, 2e-3);
}

#[test]
fn a_project_product_can_replace_cargo() {
    let mut project = gate(
        r#"oip Capper {
            param into: string = "custom.jar" { product: true };
            input on: bool = "On";
            component zoneProduct { zone: "field", productParam: "into", enableTagParam: "on" };
        }"#,
        json!([carton("in", [0., 0.2, 0.])]),
    );
    project["packages"].as_array_mut().unwrap().push(jar());
    let mut world = run(&project, &["On"]);
    set(&mut world, json!({"On":true}));
    // It appears where the carton's centre was and falls to the floor.
    steps(&mut world, HZ);
    assert_eq!(world.cargo.boxes.len(), 1);
    check_jar(&world);
}

/// A part that makes one 0.6 x 0.3 x 0.5 m, 1.2 kg case a quarter second
/// after On, and another each time On is given again.
fn erector(product: &str, params: &str, ready: &str) -> Value {
    gate(
        &format!(
            r#"oip Erector {{
            param item: string = "{product}" {{ product: true, settings: "chosen" }};
            param chosen: string = "" {{ hidden: true }};
            param long: number = 0.6;
            param wide: number = 0.3;
            param tall: number = 0.5;
            param heavy: number = 1.2;
            param every: number = 100;
            input on: bool = "On";
            output ready: bool = "{ready}";
            output made: int = "Made";
            state held: number = 0;
            next held = on ? held + 1 : 0;
            write ready = held > 25;
            component spawner {{ productParam: "item", intervalParam: "every", offset: [0, 0, 0], offsetTo: "underside",
                runFrom: "ready", countTagParam: "made", productParams: {{ {params} }} }};
        }}"#
        ),
        json!([]),
    )
}
const SIZE: &str = r#"length: "long", width: "wide", height: "tall", mass: "heavy""#;

#[test]
fn a_script_times_its_spawner_and_sets_the_size_and_mass() {
    // A local output works with a tag and without one.
    for ready in ["Ready", ""] {
        let mut world = run(&erector("oip.box", SIZE, ready), &["On"]);
        set(&mut world, json!({"On":true}));
        steps(&mut world, HZ / 5);
        assert_eq!(world.cargo.boxes.len(), 0, "{ready}");
        while world.cargo.boxes.is_empty() {
            steps(&mut world, 1);
        }
        // The part stands 0.05 m up, and the case appears standing at that height.
        near(f64::from(world.cargo.boxes[0].pose[1]), 0.3, 2e-3);
        steps(&mut world, HZ);
        assert_eq!(world.cargo.boxes.len(), 1, "{ready}");
        let made = row(&world, "oip.box");
        assert_eq!(world.cargo.boxes[made].half, [0.3, 0.25, 0.15]);
        assert_eq!(world.cargo.mass(made), Some(1.2));
        // Its body has that height too, so it rests with its centre there.
        near(f64::from(world.cargo.boxes[made].pose[1]), 0.25, 2e-3);
        // Holding the output makes no more. Giving it again makes another.
        steps(&mut world, HZ);
        assert_eq!(world.cargo.boxes.len(), 1);
        set(&mut world, json!({"On":false}));
        steps(&mut world, 5);
        set(&mut world, json!({"On":true}));
        steps(&mut world, HZ / 2);
        assert_eq!(world.cargo.boxes.len(), 2, "{ready}");
    }
}

#[test]
fn a_spawner_uses_each_placements_own_sizes_and_the_chosen_settings() {
    let mut project = erector("oip.box", r#"length: "long""#, "Ready");
    project["scene"]["parts"][0]["params"] = json!({
        "long":0.8,"chosen":r#"{"length":0.2,"mass":3,"capped":true}"#});
    let mut world = run(&project, &["On"]);
    set(&mut world, json!({"On":true}));
    steps(&mut world, HZ);
    let made = row(&world, "oip.box");
    // The part's own length wins, and a setting the box lacks is ignored.
    assert_eq!(world.cargo.boxes[made].half[0], 0.4);
    assert_eq!(world.cargo.mass(made), Some(3.));
}

#[test]
fn a_spawner_sets_the_parameters_of_a_project_product() {
    let mut project = erector("custom.jar", r#"mass: "heavy""#, "Ready");
    project["packages"].as_array_mut().unwrap().push(jar());
    let mut world = run(&project, &["On"]);
    set(&mut world, json!({"On":true}));
    steps(&mut world, HZ);
    let made = row(&world, "custom.jar");
    assert_eq!(world.cargo.mass(made), Some(1.2));
    assert_eq!(world.cargo.boxes[made].half, [0.1, 0.05, 0.15]);
}

#[test]
fn a_spawner_refuses_parameters_its_product_cannot_take() {
    let mut project = erector("custom.jar", SIZE, "Ready");
    project["packages"].as_array_mut().unwrap().push(jar());
    let reason = compile_project(CATALOG, &project, 60).unwrap_err();
    assert!(reason.contains("custom.jar has no parameter"), "{reason}");
    let mut project = erector("oip.box", SIZE, "Ready");
    for (key, value) in [("tall", 0.), ("heavy", 0.), ("long", -1.)] {
        project["scene"]["parts"][0]["params"] = json!({key:value});
        let reason = compile_project(CATALOG, &project, 60).unwrap_err();
        assert!(reason.contains("cannot be made with"), "{key}: {reason}");
    }
}

/// A dump 3 m up that releases when On is given. The box is 0.6 x 0.3 x 0.5 m.
fn dump(options: &str, params: Value) -> Value {
    let mut project = gate(
        &format!(
            r#"oip Dump {{
            param item: string = "oip.box" {{ product: true }};
            param tall: number = 0.3;
            param wide: number = 0.5;
            param every: number = 100;
            param long: number = 0;
            param across: number = 0;
            param items: number = 1;
            param tumble: bool = false;
            input on: bool = "On";
            output made: int = "Made";
            component spawner {{ productParam: "item", intervalParam: "every", offset: [0, 3, 0],
                runTagParam: "on", countTagParam: "made", productParams: {{ height: "tall", width: "wide" }},
                areaLengthParam: "long", areaWidthParam: "across", perReleaseParam: "items",
                tumbleParam: "tumble", {options} }};
        }}"#
        ),
        json!([]),
    );
    project["scene"]["parts"][0]["params"] = params;
    project
}

/// The least and greatest height of a box's corners.
fn heights(b: &crate::cargo::Product) -> [f64; 2] {
    let [x, y, z, w] = [3, 4, 5, 6].map(|i| f64::from(b.pose[i]));
    let up = [
        2. * (x * y + w * z),
        1. - 2. * (x * x + z * z),
        2. * (y * z - w * x),
    ];
    let reach: f64 = (0..3).map(|i| (up[i] * b.half[i]).abs()).sum();
    [f64::from(b.pose[1]) - reach, f64::from(b.pose[1]) + reach]
}

#[test]
fn a_component_spawner_releases_a_level_grid_once_per_command() {
    let params = json!({"long":2.4,"across":1.8,"items":12});
    let mut world = run(&dump(r#"offsetTo: "underside""#, params), &["On"]);
    set(&mut world, json!({"On":true}));
    // Eight of the twelve appear on the first step and the rest on the second.
    steps(&mut world, 1);
    assert_eq!(world.cargo.boxes.len(), 8);
    assert_eq!(tag(&world, "Made"), 0.);
    // The command turns off part way, and the release still finishes.
    set(&mut world, json!({"On":false}));
    steps(&mut world, 1);
    assert_eq!(world.cargo.boxes.len(), 12);
    assert_eq!(tag(&world, "Made"), 8.);
    let mut at: Vec<_> = (world.cargo.boxes.iter())
        .map(|b| [b.pose[0], b.pose[2]].map(|v| (f64::from(v) * 1000.).round()))
        .collect();
    at.sort_by(|a, b| a.partial_cmp(b).unwrap());
    at.dedup();
    // Four columns 0.6 m apart and three rows 0.6 m apart, about the offset.
    let want: Vec<_> = (0..12)
        .map(|i| [f64::from(i / 3) * 600. - 900., f64::from(i % 3) * 600. - 600.])
        .collect();
    assert_eq!(at, want);
    // The part stands 0.05 m up, and every underside starts at the offset.
    near(heights(&world.cargo.boxes[11])[0], 3.05, 2e-3);
    steps(&mut world, HZ);
    assert_eq!(world.cargo.boxes.len(), 12);
    assert_eq!(tag(&world, "Made"), 12.);
    set(&mut world, json!({"On":true}));
    steps(&mut world, 5);
    assert_eq!(world.cargo.boxes.len(), 24);
}

#[test]
fn a_component_spawner_tumbles_about_the_centre_or_above_the_underside() {
    for (place, lowest) in [("center", false), ("underside", true)] {
        let params = json!({"tumble":true});
        let project = dump(&format!(r#"offsetTo: "{place}""#), params);
        let mut world = run(&project, &["On"]);
        set(&mut world, json!({"On":true}));
        steps(&mut world, 1);
        let b = &world.cargo.boxes[0];
        assert!(b.pose[4].abs() < 0.99, "{:?}", b.pose);
        let at = if lowest {
            heights(b)[0]
        } else {
            f64::from(b.pose[1])
        };
        near(at, 3.05, 2e-3);
    }
}

#[test]
fn scattered_items_wait_for_room_and_never_start_inside_each_other() {
    // Forty boxes cannot share this area at once, so later ones wait for the first to fall.
    let params = json!({"long":1.6,"across":1.6,"items":40,"tumble":true});
    let project = dump(r#"arrangement: "scattered""#, params);
    let mut world = run(&project, &["On"]);
    set(&mut world, json!({"On":true}));
    steps(&mut world, 1);
    assert!((1..8).contains(&world.cargo.boxes.len()));
    for _ in 0..HZ * 10 {
        let before = world.cargo.boxes.len();
        steps(&mut world, 1);
        for b in &world.cargo.boxes[before..] {
            // A box pushed out of another one would start with a sideways or upward speed.
            assert!(b.pose[0].abs() < 0.8 && b.pose[2].abs() < 0.8);
            near(f64::from(b.pose[1]), 3.05, 2e-3);
        }
    }
    assert_eq!(world.cargo.boxes.len(), 40);
    assert_eq!(tag(&world, "Made"), 40.);
    // Everything has come to rest on the floor or on another box.
    let low = (world.cargo.boxes.iter()).map(|b| heights(b)[0]);
    assert!(low.fold(f64::MAX, f64::min) > -0.01);
}

#[test]
fn a_release_is_skipped_while_the_last_one_waits_and_every_run_is_the_same() {
    let params = json!({"items":3,"every":0.05,"tumble":true});
    let poses = || {
        let mut world = run(&dump(r#"offsetTo: "center""#, params.clone()), &["On"]);
        set(&mut world, json!({"On":true}));
        steps(&mut world, HZ * 2);
        // From one point only a fallen box makes room for the next. Falling its
        // own size takes about 0.3 s, far longer than the interval.
        assert!((4..12).contains(&world.cargo.boxes.len()));
        set(&mut world, json!({"On":false}));
        steps(&mut world, HZ * 2);
        let made = world.cargo.boxes.len();
        assert_eq!(made % 3, 0, "{made}");
        world.cargo.boxes.iter().map(|b| b.pose).collect::<Vec<_>>()
    };
    assert_eq!(poses(), poses());
}

#[test]
fn a_spawner_makes_a_project_product() {
    let mut project = gate(
        r#"oip Feeder {
            param item: string = "custom.jar" { product: true };
            param every: number = 100;
            component spawner { productParam: "item", intervalParam: "every", offset: [0, 0.2, 0] };
        }"#,
        json!([]),
    );
    project["packages"].as_array_mut().unwrap().push(jar());
    let mut world = run(&project, &[]);
    steps(&mut world, HZ);
    check_jar(&world);
}
