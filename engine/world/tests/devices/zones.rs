//! Test the source compiler and the same sensor table used by prepared worlds.
use crate::CATALOG;
use oip_world::{World, compile_project};
use serde_json::{Value, json};
use std::f64::consts::FRAC_PI_2;

fn project() -> Value {
    let version =
        serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"].clone();
    json!({"scene":{"version":version,"parts":[
        {"type":"part","id":"sink","packageId":"local.sink","params":{},"rotationY":0,"position":[0,1,0]},
        {"type":"part","id":"case","packageId":"oip.box","params":{"length":0.4,"width":0.1,"height":0.2},
            "rotationY":0,"position":[0.25,1,0]}
    ]},"packages":[{"id":"local.sink","name":"Outlet","geometry":{"kind":"rig","joints":[],"links":[
        {"name":"head","shape":{"kind":"frame"},"offset":[0,0,0]},
        {"name":"mouth","parent":"head","shape":{"kind":"frame"},"offset":[0,0,0],"zone":{"size":[0.2,0.2,0.2]}}
    ]},"behavior":r#"oip Outlet {
        param angle: number = 0;
        output quantity: int = "Removed";
        component despawner { zone: "mouth", countTagParam: "quantity" };
    }"#}]})
}

fn check(project: &Value, removed: bool) {
    let plan = compile_project(CATALOG, project, 100).unwrap();
    let mut world = World::from_plan(plan).unwrap();
    assert_eq!(world.motion().count(), 1);
    world.step().unwrap();
    assert_eq!(world.motion().count(), usize::from(!removed));
    let tags = &world.frames().find(|(id, _)| *id == "sink").unwrap().1.tags;
    assert_eq!(tags["Removed"].as_f64(), Some(f64::from(removed)));
}

#[test]
fn overlap_counts_the_leading_edge_and_respects_the_cargo_rotation() {
    let mut p = project();
    check(&p, false);
    p["packages"][0]["geometry"]["links"][1]["zone"]["counts"] = "overlap".into();
    check(&p, true);
    p["scene"]["parts"][1]["rotationY"] = FRAC_PI_2.into();
    check(&p, false);
}

#[test]
fn a_fixed_zone_composes_link_rest_pose_and_placement_independently_of_deck_incline() {
    let mut p = project();
    let geo = &mut p["packages"][0]["geometry"];
    geo["inclineParam"] = "angle".into();
    geo["links"][1]["zone"]["size"] = json!([2, 0.2, 0.2]);
    p["scene"]["parts"][0]["params"]["angle"] = 30.into();
    p["scene"]["parts"][1]["position"] = json!([0.75, 1, 0]);
    check(&p, true);
    p["packages"][0]["geometry"]["links"][0]["rotation"] = json!([0, FRAC_PI_2, 0]);
    check(&p, false);
    p["scene"]["parts"][0]["rotationY"] = FRAC_PI_2.into();
    check(&p, true);
    p["scene"]["parts"][0]["rotationX"] = FRAC_PI_2.into();
    p["scene"]["parts"][1]["position"] = json!([0, 1.75, 0]);
    check(&p, true);
}
