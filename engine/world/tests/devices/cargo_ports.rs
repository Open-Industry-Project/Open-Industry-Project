use crate::CATALOG;
use oip_world::{World, compile_project};
use serde_json::{Value, json};

const SCRIPT: &str = r#"oip Station {
    param key: string = "serial";
    param flag: string = "passed";
    input stamp: bool = "Stamp";
    input numberIn: dint = "NumberIn";
    input passed: bool = "Passed";
    input fill: bool = "Fill";
    input target: real = "Target";
    output serial: dint = "Serial";
    output valid: bool = "Valid";
    output ok: bool = "OK";
    output flagValid: bool = "FlagValid";
    output kg: real = "Kg";
    output eligible: bool = "Eligible";
    output permit: bool = "Permit";
    output amount: real = "Amount";
    component cargoMark { beam: "eye", markParam: "key", tagParam: "serial",
        validTagParam: "valid", enableTagParam: "stamp", valueTagParam: "numberIn" };
    component cargoMark { beam: "eye", markParam: "flag", tagParam: "ok",
        validTagParam: "flagValid", enableTagParam: "stamp", valueTagParam: "passed" };
    component cargoMass { beam: "eye", tagParam: "kg", validTagParam: "eligible",
        enableFrom: "permit", valueFrom: "amount" };
    write permit = fill;
    write amount = target;
}"#;

fn station(x: f64) -> World {
    let version =
        serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"].clone();
    let project = json!({"scene":{"version":version,"parts":[
        {"type":"part","id":"station","packageId":"example.station","position":[0,0,0],"rotationY":0,"params":{}},
        {"type":"part","id":"box","packageId":"oip.box","position":[x,0.2,0],"rotationY":0,"params":{"mass":3}}
    ]},"packages":[
        {"id":"example.station","name":"Station","behavior":SCRIPT,"geometry":{
            "kind":"rig","joints":[],"links":[{"name":"eye","offset":[0,0.2,1],
                "shape":{"kind":"frame"},"beam":{"range":2,"axis":[0,0,-1]}}]
        }}
    ]});
    let mut world = World::from_plan(compile_project(CATALOG, &project, 60).unwrap()).unwrap();
    assert!(world.control(&json!({"type":"setDrivenTags","tags":["Stamp","NumberIn","Passed","Fill","Target"]})).unwrap());
    world
}

fn tick(world: &mut World) -> Value {
    world.step().unwrap();
    json!(world.frames().next().unwrap().1.tags)
}

fn drive(world: &mut World, tags: Value) {
    assert!(
        world
            .control(&json!({"type":"setTags","tags":tags}))
            .unwrap()
    );
}

#[test]
fn samples_before_writing_and_preserves_typed_zero() {
    let mut world = station(0.);
    drive(
        &mut world,
        json!({"Stamp":true,"NumberIn":0,"Passed":false,"Fill":true,"Target":7.25}),
    );
    let first = tick(&mut world);
    assert_eq!(first["Valid"], false);
    assert_eq!(first["FlagValid"], false);
    assert_eq!(first["Kg"], 3.);
    drive(
        &mut world,
        json!({"Stamp":true,"NumberIn":120000,"Passed":true,"Fill":true,"Target":7.25}),
    );
    let second = tick(&mut world);
    assert_eq!(second["Serial"], 0.);
    assert_eq!(second["Valid"], true);
    assert_eq!(second["OK"], false);
    assert_eq!(second["FlagValid"], true);
    assert_eq!(second["Kg"], 3.);
    drive(&mut world, json!({"Fill":true,"Target":2001}));
    let third = tick(&mut world);
    assert_eq!(third["Kg"], 7.25);
    assert_eq!(third["Serial"], 120000.);
    assert_eq!(third["OK"], true);
    drive(&mut world, json!({}));
    assert_eq!(tick(&mut world)["Eligible"], false);
    assert_eq!(tick(&mut world)["Kg"], 7.25);
}

#[test]
fn empty_beam_never_targets_nearby_stock() {
    let mut world = station(2.);
    drive(
        &mut world,
        json!({"Stamp":true,"NumberIn":7,"Fill":true,"Target":9}),
    );
    for _ in 0..3 {
        let tags = tick(&mut world);
        assert_eq!(tags["Valid"], false);
        assert_eq!(tags["Eligible"], false);
        assert_eq!(tags["Kg"], 0.);
    }
    assert!(
        world
            .product_marks()
            .all(|(_, m)| !m.contains_key("serial"))
    );
}
