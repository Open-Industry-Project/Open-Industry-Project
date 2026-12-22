//! Drives of the no-code panel, checked against distances and times worked
//! out by hand from the stated speeds and accelerations.
use super::*;
use std::f64::consts::{PI, TAU};

const HZ: u32 = 100;

fn rig(joints: Value, behavior: &str) -> Value {
    let mut pkg = package();
    pkg["geometry"] = json!({"kind":"rig","links":[
        {"name":"a","shape":{"kind":"frame"},"offset":[0,0,0]},
        {"name":"tip","parent":"a","shape":{"kind":"frame"},"offset":[1,0,0]}
    ],"joints":joints});
    pkg["behavior"] = behavior.into();
    let mut scene = scene();
    scene["parts"].as_array_mut().unwrap().truncate(1);
    scene["parts"][0]["params"] = json!({});
    scene["parts"][0]["position"] = json!([0, 0, 0]);
    json!({"scene":scene,"packages":[pkg]})
}

pub(super) fn run(project: &Value, driven: &[&str]) -> World {
    let mut world = World::from_plan(compile_project(CATALOG, project, HZ).unwrap()).unwrap();
    world
        .control(&json!({"type":"setDrivenTags","tags":driven}))
        .unwrap();
    world
}

pub(super) fn set(world: &mut World, tags: Value) {
    world
        .control(&json!({"type":"setTags","tags":tags}))
        .unwrap();
}

pub(super) fn steps(world: &mut World, n: usize) {
    for _ in 0..n {
        world.step().unwrap();
    }
}

fn joint(world: &World, name: &str) -> f64 {
    world.frames().next().unwrap().1.joints[name]
        .as_f64()
        .unwrap()
}

pub(super) fn tag(world: &World, name: &str) -> Value {
    world.frames().next().unwrap().1.tags[name].clone()
}

pub(super) fn near(a: f64, b: f64, within: f64) {
    assert!((a - b).abs() <= within, "{a} is not within {within} of {b}");
}

/// 60 rpm at most, reached in half a second.
fn spindle() -> Value {
    json!([{"name":"spin","link":"a","type":"revolute","axis":[0,1,0],"min":0,"max":TAU,
        "servo":{"maxVelocity":TAU,"maxAccel":2. * TAU,"modulo":TAU}}])
}

#[test]
fn a_servo_ramps_to_its_speed_and_turns_without_end() {
    let project = rig(
        spindle(),
        r#"oip Spindle {
            param rpm: number = 60;
            input run: bool = "Run";
            input speed: real = "";
            output ready: bool = "Ready";
            component servoDrive { servo: "spin", speedParam: "rpm", speedUnit: "rpm",
                runTagParam: "run", speedTagParam: "speed", atSpeedTagParam: "ready" };
        }"#,
    );
    let mut world = run(&project, &["Run"]);
    steps(&mut world, 5);
    assert_eq!(joint(&world, "spin"), 0.);
    set(&mut world, json!({"Run":true}));
    steps(&mut world, 40);
    assert_eq!(tag(&world, "Ready"), false);
    steps(&mut world, 60);
    // A quarter turn over the half second ramp, then half a turn at speed.
    near(joint(&world, "spin"), 0.75 * TAU, 1e-6);
    assert_eq!(tag(&world, "Ready"), true);
    // Past one full turn the link keeps turning instead of stopping at max.
    steps(&mut world, 100);
    let angle = joint(&world, "spin");
    near(angle.rem_euclid(TAU), 0.75 * TAU, 1e-6);
    let tip = world.parts[0].rig.as_ref().unwrap().pose("tip").unwrap();
    near(tip.p[0], angle.cos(), 1e-6);
    near(tip.p[2], -angle.sin(), 1e-6);
    set(&mut world, json!({"Run":false}));
    steps(&mut world, 60);
    let stopped = joint(&world, "spin");
    // The same quarter turn to stop.
    near((stopped - angle).rem_euclid(TAU), 0.25 * TAU, 1e-6);
    steps(&mut world, 10);
    assert_eq!(joint(&world, "spin"), stopped);
    assert_eq!(tag(&world, "Ready"), false);
}

#[test]
fn a_named_speed_tag_sets_a_signed_speed_and_is_reported() {
    let project = rig(
        spindle(),
        r#"oip Spindle {
            param rpm: number = 60;
            input run: bool = "Run";
            input speed: real = "Speed";
            component servoDrive { servo: "spin", speedParam: "rpm", speedUnit: "rpm",
                runTagParam: "run", speedTagParam: "speed" };
        }"#,
    );
    let mut world = run(&project, &["Run", "Speed"]);
    set(&mut world, json!({"Run":true,"Speed":-30}));
    steps(&mut world, 100);
    let before = joint(&world, "spin");
    steps(&mut world, 100);
    near(
        (before - joint(&world, "spin")).rem_euclid(TAU),
        PI,
        1e-6,
    );
    let frame = world.frames().next().unwrap().1;
    assert_eq!(frame.values["rpm"].as_f64(), Some(-30.));
}

#[test]
fn a_servo_takes_the_short_way_to_an_angle() {
    let project = rig(
        spindle(),
        r#"oip Table {
            param rpm: number = 60;
            input target: real = "Target";
            output actual: real = "Actual";
            output done: bool = "Done";
            component servoDrive { servo: "spin", speedParam: "rpm", speedUnit: "rpm", unit: "deg",
                targetTagParam: "target", positionTagParam: "actual", inPositionTagParam: "done" };
        }"#,
    );
    let mut world = run(&project, &["Target"]);
    set(&mut world, json!({"Target":90}));
    // A quarter turn is too short to reach full speed. It takes
    // 2 * sqrt(distance / acceleration) = 2 * sqrt((pi / 2) / (4 pi)) s.
    steps(&mut world, 70);
    assert_eq!(tag(&world, "Done"), false);
    steps(&mut world, 4);
    assert_eq!(tag(&world, "Done"), true);
    near(tag(&world, "Actual").as_f64().unwrap(), 90., 1e-6);
    // 90 to 350 is 100 degrees back through zero, not 260 forward.
    set(&mut world, json!({"Target":350}));
    steps(&mut world, 40);
    let half = joint(&world, "spin");
    assert!(half < PI / 2. && half > -PI / 18., "{half}");
    steps(&mut world, 60);
    assert_eq!(tag(&world, "Done"), true);
    near(tag(&world, "Actual").as_f64().unwrap(), 350., 1e-6);
    near(joint(&world, "spin").rem_euclid(TAU), 350. * PI / 180., 1e-9);
}

#[test]
fn a_linear_servo_holds_a_target_past_its_limit_at_the_limit() {
    let project = rig(
        json!([{"name":"slide","link":"a","type":"prismatic","axis":[1,0,0],"min":0.5,"max":1,
            "servo":{"maxVelocity":1,"maxAccel":10}}]),
        r#"oip Slide {
            param speed: number = 1;
            input target: real = "Target";
            output actual: real = "Actual";
            output done: bool = "Done";
            component servoDrive { servo: "slide", speedParam: "speed",
                targetTagParam: "target", positionTagParam: "actual", inPositionTagParam: "done" };
        }"#,
    );
    let mut world = run(&project, &["Target"]);
    set(&mut world, json!({"Target":2}));
    steps(&mut world, 100);
    assert_eq!(joint(&world, "slide"), 1.);
    assert_eq!(tag(&world, "Done"), false);
    // The axis is not in an error state: it takes the next target.
    set(&mut world, json!({"Target":0.75}));
    steps(&mut world, 100);
    near(joint(&world, "slide"), 0.75, 1e-9);
    assert_eq!(tag(&world, "Done"), true);
}

#[test]
fn an_axis_without_a_drive_stands_at_its_rest_position() {
    let mut joints = spindle();
    joints[0]["rest"] = json!({"param":"angle","scale":PI / 180.});
    let project = rig(joints, "oip Rest { param angle: number = 90; passive; }");
    let mut world = run(&project, &[]);
    steps(&mut world, 10);
    let tip = world.parts[0].rig.as_ref().unwrap().pose("tip").unwrap();
    near(tip.p[0], 0., 1e-9);
    near(tip.p[2], -1., 1e-9);
}

#[test]
fn a_two_position_drive_crosses_its_travel_in_the_stated_time() {
    let project = rig(
        json!([{"name":"feed","link":"a","type":"prismatic","axis":[0,-1,0],"min":0.1,"max":0.15}]),
        r#"oip Feed {
            param time: number = 0.5;
            input down: bool = "Down";
            output up: bool = "Up";
            output low: bool = "Low";
            component positionDrive { joint: "feed", min: 0.1, max: 0.15, travelTimeParam: "time",
                commandTagParam: "down", atMinTagParam: "up", atMaxTagParam: "low" };
        }"#,
    );
    let mut world = run(&project, &["Down"]);
    steps(&mut world, 1);
    // Zero is outside the travel, so the joint starts at the nearest limit.
    assert_eq!(joint(&world, "feed"), 0.1);
    assert_eq!((tag(&world, "Up"), tag(&world, "Low")), (true.into(), false.into()));
    set(&mut world, json!({"Down":true}));
    steps(&mut world, 25);
    near(joint(&world, "feed"), 0.125, 1e-9);
    assert_eq!((tag(&world, "Up"), tag(&world, "Low")), (false.into(), false.into()));
    steps(&mut world, 25);
    assert_eq!(joint(&world, "feed"), 0.15);
    assert_eq!((tag(&world, "Up"), tag(&world, "Low")), (false.into(), true.into()));
    set(&mut world, json!({"Down":false}));
    steps(&mut world, 50);
    assert_eq!(joint(&world, "feed"), 0.1);
}

#[test]
fn a_position_drive_reads_degrees_and_a_speed_tag() {
    let project = rig(
        json!([{"name":"turn","link":"a","type":"revolute","axis":[0,1,0],"min":PI / 6.,"max":PI}]),
        &r#"oip Arm {
            param time: number = 1;
            input target: real = "Target";
            input speed: real = "Speed";
            output actual: real = "Actual";
            output done: bool = "Done";
            component positionDrive { joint: "turn", min: LOW, max: HIGH, unit: "deg",
                travelTimeParam: "time", speedTagParam: "speed", targetTagParam: "target",
                positionTagParam: "actual", inPositionTagParam: "done" };
        }"#
        .replace("LOW", &(PI / 6.).to_string())
        .replace("HIGH", &PI.to_string()),
    );
    let mut world = run(&project, &["Target", "Speed"]);
    set(&mut world, json!({"Target":120,"Speed":-45}));
    // The magnitude is the speed: 30 degrees + 45 degrees a second.
    steps(&mut world, 100);
    near(tag(&world, "Actual").as_f64().unwrap(), 75., 1e-6);
    near(joint(&world, "turn"), 75. * PI / 180., 1e-9);
    assert_eq!(tag(&world, "Done"), false);
    steps(&mut world, 100);
    near(tag(&world, "Actual").as_f64().unwrap(), 120., 1e-9);
    assert_eq!(tag(&world, "Done"), true);
    set(&mut world, json!({"Target":20,"Speed":180}));
    steps(&mut world, 100);
    near(tag(&world, "Actual").as_f64().unwrap(), 30., 1e-9);
    assert_eq!(tag(&world, "Done"), false);
}

#[test]
fn a_computed_target_needs_no_tag() {
    // Named and unnamed targets both follow the value of the preceding step.
    let source = |name: &str| {
        r#"oip Follow {
            param speed: number = 100;
            input demand: real = "Demand";
            output spare: [real; 2] = "";
            output aim: real = "NAME";
            component positionDrive { joint: "slide", min: -1, max: 1, speedParam: "speed", targetFrom: "aim" };
            write spare[0] = 9;
            write spare[1] = 9;
            write aim = demand / 2;
        }"#
        .replace("NAME", name)
    };
    let joints = json!([{"name":"slide","link":"a","type":"prismatic","axis":[1,0,0],"min":-1,"max":1}]);
    let trace = |name: &str| {
        let mut world = run(&rig(joints.clone(), &source(name)), &["Demand"]);
        [0.5, 0.5, -1., -1., 0.25, 0.25].map(|demand| {
            set(&mut world, json!({"Demand":demand}));
            steps(&mut world, 1);
            joint(&world, "slide")
        })
    };
    assert_eq!(trace(""), [0., 0.25, 0.25, -0.5, -0.5, 0.125]);
    assert_eq!(trace("Aim"), trace(""));
}

#[test]
fn drives_reject_a_missing_or_unsuitable_joint() {
    let compile = |joints: Value, component: &str| {
        let project = rig(
            joints,
            &format!(
                "oip Bad {{ param v: number = 1; input run: bool = \"Run\"; input at: real = \"At\"; component {component}; }}"
            ),
        );
        compile_project(CATALOG, &project, HZ).unwrap_err()
    };
    let slide = json!([{"name":"slide","link":"a","type":"prismatic","axis":[1,0,0],"min":0,"max":1,
        "servo":{"maxVelocity":1,"maxAccel":10}}]);
    let spin = r#"servoDrive { servo: "slide", speedParam: "v", runTagParam: "run" }"#;
    assert!(compile(slide.clone(), spin).contains("wraps"));
    let other = r#"servoDrive { servo: "none", speedParam: "v", targetTagParam: "at" }"#;
    assert!(compile(slide.clone(), other).contains("servo none"));
    // A servo joint moves by its axis, not by a position drive.
    let plain = r#"positionDrive { joint: "slide", min: 0, max: 1, speedParam: "v", targetTagParam: "at" }"#;
    assert!(compile(slide, plain).contains("joint slide"));
}
