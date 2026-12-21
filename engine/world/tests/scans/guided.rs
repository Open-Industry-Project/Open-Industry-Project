//! Run the editor's guided plan with real PLC scans and sparse part frames.
use crate::{CATALOG, allocations::steady};
use oip_world::{World, compile_scene};
use serde_json::{Value, json};

fn line() -> (Value, Value) {
    let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
    let part = |kind: &str, id: &str, pos: [f64; 3], params: Value| {
        json!({
            "type":"part","packageId":format!("oip.{kind}"),"id":id,
            "position":pos,"rotationY":0,"params":params
        })
    };
    let parts = [
        part(
            "belt-conveyor",
            "belt",
            [0.085, 0.8, 0.],
            json!({
                "width":0.8, "segments":[[3.83,0]], "runTag":"Run","speedTag":"Demand",
                "runningTag":"Active","velocityTag":"Velocity","pulseTag":"Tick",
                "encoderTag":"Travel","inchesPerPulse":0.125
            }),
        ),
        part(
            "box-spawner",
            "feed",
            [0.5, 1.25, 0.],
            json!({"runTag":"ReleaseBox","countTag":"Made"}),
        ),
        part(
            "blade-stop",
            "blade",
            [2., 0.8, 0.],
            json!({"width":0.8,"active":false,"tag":"Block","raiseHeight":0.07}),
        ),
        part(
            "push-button",
            "switch",
            [1., 0.75, 2.],
            json!({"tag":"Start","lampSource":"tag","lampTag":"Run"}),
        ),
        part(
            "diffuse-sensor",
            "eye",
            [1.5, 0.9, -1.],
            json!({"tag":"Clear","normallyClosed":true}),
        ),
    ];
    let packages: Vec<Value> = catalog["binding"]["catalog"]["contact"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["id"] == "oip.box" || parts.iter().any(|p| row["id"] == p["packageId"]))
        .map(|row| json!({"id":row["id"],"signature":row["signature"]}))
        .collect();
    let scene =
        json!({"version":catalog["binding"]["scene"]["version"],"parts":parts,"packages":packages});
    let mut plan = compile_scene(catalog, &json!({"scene":scene,"hz":60,"commands":[]})).unwrap();
    assert!(plan["guided"].is_object(), "expected a guided line");
    plan["plc"] = json!({"hz":60, "periodSec":0.01,
        "source": "VAR_INPUT Clear, Start, Active, Tick : BOOL; Travel : LREAL; Velocity, Made : REAL; END_VAR
            VAR_OUTPUT Demand : REAL; LastTravel : LREAL; Run, ReleaseBox, Block, Moving, SawTick : BOOL; END_VAR
            Run := Clear AND NOT Start;
            Demand := 1.25;
            Block := NOT Block;
            ReleaseBox := FALSE;
            Moving := Active AND (Velocity > 0.0);
            LastTravel := Travel;
            SawTick := SawTick OR Tick;"
    });
    (scene, plan)
}

fn travel(world: &World) -> f64 {
    world.frames().find(|(id, _)| *id == "belt").unwrap().1.tags["Travel"]
        .as_f64()
        .unwrap()
}

#[test]
fn guided_numeric_scans_reuse_ports_frames_and_recording_buffers() {
    let (_, plan) = line();
    let mut world = World::from_plan(plan).unwrap();
    steady(&mut world);
    assert!(world.is_guided());
    assert!(travel(&world) > 0.);
    assert_eq!(world.outputs()["Run"], true);
    assert_eq!(world.outputs()["Moving"], true);
    assert_eq!(world.outputs()["SawTick"], true);
    world.settle_scans().unwrap();
    assert_eq!(world.outputs()["LastTravel"].as_f64(), Some(travel(&world)));
}

#[test]
fn an_external_gate_overlays_the_plc_until_the_link_releases_it() {
    let (_, plan) = line();
    let mut world = World::from_plan(plan).unwrap();
    for _ in 0..12 {
        world.step().unwrap();
    }
    let speed = |world: &World| {
        world
            .frames()
            .find(|(id, _)| *id == "belt")
            .unwrap()
            .1
            .speed
            .unwrap()
    };
    let running = speed(&world);
    assert!(running > 0.);
    assert!(
        world
            .control(&json!({"type":"setTags","tags":{"Run":false}}))
            .unwrap()
    );
    world.step().unwrap();
    let braking = speed(&world);
    assert!(braking < running);
    assert_eq!(world.outputs()["Run"], true);
    assert!(world.control(&json!({"type":"setTags","tags":{}})).unwrap());
    world.step().unwrap();
    assert!(speed(&world) > braking);
}

#[test]
fn a_new_eye_driver_transfers_the_line_before_the_first_controlled_sample() {
    let (scene, _) = line();
    let plan = compile_scene(
        serde_json::from_slice(CATALOG).unwrap(),
        &json!({"scene":scene,"hz":60,"commands":[],"standalone":true}),
    )
    .unwrap();
    for rebind in [false, true] {
        let mut world = World::from_plan(plan.clone()).unwrap();
        let source = if rebind {
            "VAR Clear : BOOL; END_VAR Clear := TRUE;"
        } else {
            "VAR_OUTPUT Clear : BOOL; END_VAR Clear := TRUE;"
        };
        let attach = json!({"type":"runProgram","runs":[{"controller":null,"source":source,
            "periodSec":0.01,"wired":{"inputs":[],"outputs":[]}}]});
        world.step().unwrap();
        assert!(world.is_guided());
        assert!(world.attach_program(&attach, None).unwrap());
        if rebind {
            assert!(world.is_guided());
            world.step().unwrap();
            assert!(
                world
                    .control(&json!({"type":"rebindProgram",
                "wired":{"inputs":[],"outputs":["Clear"]}}))
                    .unwrap()
            );
        }
        assert!(!world.is_guided());
        world.step().unwrap();
        world.step().unwrap();
        assert_eq!(world.outputs()["Clear"], true);
        let eye = world.frames().find(|(id, _)| *id == "eye").unwrap().1;
        assert!(!eye.tags.contains_key("Clear"));
        assert!(!eye.lamps.is_empty() && eye.lamps.values().all(|value| value == false));
    }
}

#[test]
fn an_unavailable_contact_layout_leaves_the_original_controller_running() {
    let (_, plan) = line();
    let mut world = World::from_plan(plan).unwrap();
    world.step().unwrap();
    let before = world.checkpoint().unwrap();
    let attach = json!({"type":"runProgram","runs":[{"controller":null,
        "source":"VAR_OUTPUT Clear : BOOL; END_VAR Clear := FALSE;","periodSec":0.01}]});
    assert!(!world.attach_program(&attach, None).unwrap());
    assert!(world.is_guided());
    assert_eq!(world.checkpoint().unwrap(), before);
    world.step().unwrap();
    assert_eq!(world.outputs()["Run"], true);
}

#[test]
fn a_rebind_or_contact_transfer_keeps_the_pending_encoder_sample() {
    let (scene, plan) = line();
    let mut world = World::from_plan(plan).unwrap();
    for _ in 0..18 {
        world.step().unwrap();
    }
    let pending = travel(&world);
    assert!(pending > world.outputs()["LastTravel"].as_f64().unwrap());
    let driven = json!({"type":"setDrivenTags","tags":["Run","Demand","Block","ReleaseBox"]});
    assert!(world.control(&driven).unwrap());
    world.settle_scans().unwrap();
    assert_eq!(world.outputs()["LastTravel"].as_f64(), Some(pending));
    world.step().unwrap();
    let pending = travel(&world);
    assert!(
        world
            .transfer_guided_to_contact(&scene, CATALOG)
            .unwrap()
            .is_some()
    );
    assert!(!world.is_guided());
    let state = world.state().unwrap();
    assert_eq!(state["hash"], world.checkpoint().unwrap()["world"]);
    let belt = &state["parts"][0];
    assert_eq!(belt[0], "belt");
    assert_eq!(belt[1]["Travel"].as_f64(), Some(pending));
    assert_eq!(belt[2], Value::Null);
    assert_eq!(belt[3], Value::Null);
    assert_eq!(state["parts"][1][2], json!({}));
    world.settle_scans().unwrap();
    assert_eq!(world.outputs()["LastTravel"].as_f64(), Some(pending));
    world.step().unwrap();
    assert!(travel(&world) > pending);
    let state = world.state().unwrap();
    assert_eq!(state["parts"][0][2], json!({}));
    assert_eq!(state["parts"][0][3], json!({}));
}
