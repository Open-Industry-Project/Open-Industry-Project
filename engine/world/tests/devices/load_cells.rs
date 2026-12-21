use crate::CATALOG;
use oip_world::{World, compile_project};
use serde_json::{Value, json};

fn scales(boxes: &[(f64, f64, f64)]) -> World {
    let version =
        serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"].clone();
    let mut parts = vec![
        json!({"type":"part","id":"left","packageId":"example.scale","position":[-0.6,1,0],
            "rotationY":0,"params":{"mass":"LeftKg"}}),
        json!({"type":"part","id":"right","packageId":"example.scale","position":[0.6,1,0],
            "rotationY":0,"params":{"mass":"RightKg"}}),
    ];
    for (i, &(x, y, mass)) in boxes.iter().enumerate() {
        parts.push(
            json!({"type":"part","id":format!("box{i}"),"packageId":"oip.box",
            "position":[x,y,0],"rotationY":0,"params":{"mass":mass}}),
        );
    }
    let script = r#"oip Scale {
        output mass: real = "Mass";
        output touched: bool = "Touch";
        component contact { link: "plate", tagParam: "touched" };
        component loadCell { link: "plate", tagParam: "mass" };
    }"#;
    let project = json!({"scene":{"version":version,"parts":parts},"packages":[
        {"id":"example.scale","name":"Scale","behavior":script,"geometry":{
            "kind":"rig","joints":[],"links":[{"name":"plate","offset":[0,-0.05,0],
                "shape":{"kind":"box","size":[1.2,0.1,1]},"loadCell":true}]
        }}
    ]});
    let plan = compile_project(CATALOG, &project, 60).unwrap();
    World::from_plan(plan).unwrap()
}

fn readings(world: &World) -> [f64; 2] {
    let mut frames = world.frames();
    ["LeftKg", "RightKg"].map(|key| frames.next().unwrap().1.tags[key].as_f64().unwrap())
}

#[test]
fn sleeping_boxes_keep_independent_readings_across_worlds() {
    let mut full = scales(&[(-0.6, 1.2, 7.), (0.6, 1.2, 10.)]);
    let mut empty = scales(&[]);
    for i in 1..=900 {
        full.step().unwrap();
        empty.step().unwrap();
        if i == 90 || i == 900 {
            let [left, right] = readings(&full);
            assert!((left - 7.).abs() < 0.05, "{left}");
            assert!((right - 10.).abs() < 0.05, "{right}");
            assert_eq!(readings(&empty), [0., 0.]);
            assert_eq!(full.frames().next().unwrap().1.tags["Touch"], true);
            assert_eq!(empty.frames().next().unwrap().1.tags["Touch"], false);
        }
    }
    assert_eq!(full.active_bodies(), 0);
}

#[test]
fn grabbing_a_sleeping_box_unloads_the_plate_until_release() {
    let mut world = scales(&[(-0.6, 1.2, 7.)]);
    let id = world.motion().next().unwrap().0;
    for _ in 0..900 {
        world.step().unwrap();
    }
    assert_eq!(world.active_bodies(), 0);
    assert!((readings(&world)[0] - 7.).abs() < 0.05);
    for (command, expected) in [("grabBody", 0.), ("releaseBody", 7.)] {
        assert!(world.control(&json!({"type":command,"bodyId":id})).unwrap());
        for _ in 0..90 {
            world.step().unwrap();
        }
        assert!((readings(&world)[0] - expected).abs() < 0.05);
    }
}

#[test]
fn a_stack_bridging_two_plates_shares_its_load() {
    let mut world = scales(&[(0., 1.2, 10.), (0., 1.6, 7.)]);
    for _ in 0..900 {
        world.step().unwrap();
    }
    assert_eq!(world.active_bodies(), 0);
    for kg in readings(&world) {
        assert!((kg - 8.5).abs() < 0.05, "{kg}");
    }
}
