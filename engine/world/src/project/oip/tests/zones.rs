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
