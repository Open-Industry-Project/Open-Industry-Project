use crate::{CATALOG, project};
use oip_world::{Project, World, compile_scene};
use serde_json::{Value, json};

fn compile(parts: Value) -> World {
    let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
    let packages: Vec<Value> = catalog["binding"]["catalog"]["contact"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| {
            row["id"] == "oip.box"
                || parts
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|p| row["id"] == p["packageId"])
        })
        .map(|row| json!({"id":row["id"],"signature":row["signature"]}))
        .collect();
    let scene = json!({
        "version": catalog["binding"]["scene"]["version"], "parts": parts, "packages": packages
    });
    let plan = compile_scene(catalog, &json!({"scene":scene,"hz":60,"commands":[]})).unwrap();
    World::from_plan(plan).unwrap()
}

#[test]
fn contact_world_snapshot_restore_and_in_place_rewind_match_reference() {
    let raw = project("jam-detect").bind(None).unwrap().into_plan();
    let mut world = World::from_plan(raw).unwrap();
    world.input("Start", json!(true)).unwrap();
    for _ in 0..30 {
        world.step().unwrap();
    }
    world.input("Start", json!(false)).unwrap();
    for _ in 0..90 {
        world.step().unwrap();
    }
    assert!(world.products() > 0, "expected active cargo at snapshot");
    let snap = world.snapshot().unwrap();
    let snap_check = world.checkpoint().unwrap();
    let snap_step = world.steps();
    let snap_poses: Vec<_> = world.motion().map(|(id, p)| (id, *p)).collect();
    assert_eq!(snap.step(), snap_step);
    assert!(snap.approx_bytes() > 0);

    for _ in 0..120 {
        world.step().unwrap();
    }
    let after_check = world.checkpoint().unwrap();
    let after_poses: Vec<_> = world.motion().map(|(id, p)| (id, *p)).collect();
    assert_ne!(snap_poses, after_poses, "expected physical cargo travel");

    let mut fresh = snap.restore().unwrap();
    assert_eq!(fresh.steps(), snap_step);
    assert_eq!(fresh.checkpoint().unwrap(), snap_check);
    assert_eq!(
        fresh.motion().map(|(id, p)| (id, *p)).collect::<Vec<_>>(),
        snap_poses
    );
    for _ in 0..120 {
        fresh.step().unwrap();
    }
    assert_eq!(fresh.checkpoint().unwrap(), after_check);
    assert_eq!(
        fresh.motion().map(|(id, p)| (id, *p)).collect::<Vec<_>>(),
        after_poses
    );

    world.restore_snapshot(&snap).unwrap();
    assert_eq!(world.steps(), snap_step);
    assert_eq!(world.checkpoint().unwrap(), snap_check);
    assert_eq!(
        world.motion().map(|(id, p)| (id, *p)).collect::<Vec<_>>(),
        snap_poses
    );
    for _ in 0..120 {
        world.step().unwrap();
    }
    assert_eq!(world.checkpoint().unwrap(), after_check);
    assert_eq!(
        world.motion().map(|(id, p)| (id, *p)).collect::<Vec<_>>(),
        after_poses
    );
}

#[test]
fn gantry_motion_and_soft_parcel_snapshots_preserve_axes_rigs_and_parcels() {
    // PLCopen motion axes + gantry rig
    let raw = project("gantry-motion").bind(None).unwrap().into_plan();
    let mut world = World::from_plan(raw).unwrap();
    for _ in 0..120 {
        world.step().unwrap();
    }
    let snap = world.snapshot().unwrap();
    let snap_check = world.checkpoint().unwrap();
    for _ in 0..90 {
        world.step().unwrap();
    }
    let target_check = world.checkpoint().unwrap();
    let target_state = world.state().unwrap();

    let mut fresh = snap.restore().unwrap();
    assert_eq!(fresh.checkpoint().unwrap(), snap_check);
    for _ in 0..90 {
        fresh.step().unwrap();
    }
    assert_eq!(fresh.checkpoint().unwrap(), target_check);
    assert_eq!(fresh.state().unwrap(), target_state);

    world.restore_snapshot(&snap).unwrap();
    assert_eq!(world.checkpoint().unwrap(), snap_check);
    for _ in 0..90 {
        world.step().unwrap();
    }
    assert_eq!(world.checkpoint().unwrap(), target_check);
    assert_eq!(world.state().unwrap(), target_state);

    // Deformable soft parcel on a moving conveyor belt
    let mut parcel_world = compile(json!([
        {"id":"belt","type":"part","packageId":"oip.belt-conveyor","position":[0,2,0],"rotationY":0,"params":{"speed":1.2}},
        {"id":"bag","type":"part","packageId":"oip.box","position":[0.8,2.25,0],"rotationY":0,"params":{"cargoModel":"softParcel","length":0.4,"width":0.3,"height":0.15}}
    ]));
    assert!(!parcel_world.is_guided(), "soft parcel uses contact solver");
    for _ in 0..45 {
        parcel_world.step().unwrap();
    }
    let p_snap = parcel_world.snapshot().unwrap();
    let p_check = parcel_world.checkpoint().unwrap();
    for _ in 0..60 {
        parcel_world.step().unwrap();
    }
    let p_after = parcel_world.checkpoint().unwrap();
    let p_state = parcel_world.state().unwrap();

    let mut p_fresh = p_snap.restore().unwrap();
    assert_eq!(p_fresh.checkpoint().unwrap(), p_check);
    for _ in 0..60 {
        p_fresh.step().unwrap();
    }
    assert_eq!(p_fresh.checkpoint().unwrap(), p_after);
    assert_eq!(p_fresh.state().unwrap(), p_state);

    parcel_world.restore_snapshot(&p_snap).unwrap();
    assert_eq!(parcel_world.checkpoint().unwrap(), p_check);
    for _ in 0..60 {
        parcel_world.step().unwrap();
    }
    assert_eq!(parcel_world.checkpoint().unwrap(), p_after);
    assert_eq!(parcel_world.state().unwrap(), p_state);
}

#[test]
fn plc_forces_and_online_edits_survive_snapshot_and_in_place_restore() {
    let base = "PROGRAM Line
        VAR_INPUT Go : BOOL; END_VAR
        VAR_OUTPUT Out : DINT; Held : BOOL; END_VAR
        VAR Saved : DINT; END_VAR
        IF Go THEN Saved := Saved + 1; END_IF;
        Out := Saved;
        Held := Go;
        END_PROGRAM";
    let doc = json!({
        "name": "PLC snapshot",
        "version": 9,
        "simHz": 100,
        "stScanMs": 10,
        "stProgram": base,
        "scene": {"version": 4, "parts": []}
    });
    let raw = Project::from_document(CATALOG, doc)
        .unwrap()
        .bind(None)
        .unwrap()
        .into_plan();
    // Binding adds the project's task configuration. An online edit has to
    // keep it, or the controller layout differs and the edit is refused.
    let bound = raw["plc"]["source"].as_str().unwrap().to_owned();
    let edited = bound.replace("Saved + 1;", "Saved + 10;");
    assert_ne!(edited, bound);
    let mut world = World::from_plan(raw).unwrap();
    assert!(!world.apply_program(base, false).unwrap());
    world.input("Go", json!(true)).unwrap();
    world
        .plc_command(&json!({"type":"setForces","forces":{"Held":false}}))
        .unwrap();
    for _ in 0..5 {
        world.step().unwrap();
    }
    assert_eq!(
        Value::Object(world.read_tags(&["Out", "Held"])),
        json!({"Out": 4., "Held": false})
    );

    let snap = world.snapshot().unwrap();
    let snap_check = world.checkpoint().unwrap();

    // Mutate live world: clear forces, apply online edit, and advance.
    world
        .plc_command(&json!({"type":"setForces","forces":{}}))
        .unwrap();
    assert!(world.apply_program(&edited, false).unwrap());
    for _ in 0..4 {
        world.step().unwrap();
    }
    // The scan released at step 5 still runs the old code (4 + 1). Three of
    // the four edited scans have published by step 9 (5 + 3 * 10).
    assert_eq!(
        Value::Object(world.read_tags(&["Out", "Held"])),
        json!({"Out": 35., "Held": true})
    );

    // Fresh restore from snapshot must revert to base code, step 5, and Held=false force.
    let mut fresh = snap.restore().unwrap();
    assert_eq!(fresh.checkpoint().unwrap(), snap_check);
    for _ in 0..3 {
        fresh.step().unwrap();
    }
    assert_eq!(
        Value::Object(fresh.read_tags(&["Out", "Held"])),
        json!({"Out": 7., "Held": false})
    );
    let expected = fresh.checkpoint().unwrap();

    // In-place restore after an online code edit and force change must match fresh restore.
    world.restore_snapshot(&snap).unwrap();
    assert_eq!(world.checkpoint().unwrap(), snap_check);
    for _ in 0..3 {
        world.step().unwrap();
    }
    assert_eq!(world.checkpoint().unwrap(), expected);
    assert_eq!(
        Value::Object(world.read_tags(&["Out", "Held"])),
        json!({"Out": 7., "Held": false})
    );
}

#[test]
fn guided_line_snapshot_restore_and_in_place_rewind_match_reference() {
    let mut world = compile(json!([
        {"id":"belt","type":"part","packageId":"oip.belt-conveyor","position":[0,2,0],"rotationY":0,"params":{"speed":1}},
        {"id":"eye","type":"part","packageId":"oip.diffuse-sensor","position":[2.5,2.05,-0.8],"rotationY":0,"params":{"tag":"Eye"}},
        {"id":"box1","type":"part","packageId":"oip.box","position":[0.8,2.2,0],"rotationY":0,"params":{}}
    ]));
    assert!(world.is_guided(), "expected guided solver for simple belt");
    for _ in 0..60 {
        world.step().unwrap();
    }
    let snap = world.snapshot().unwrap();
    let snap_check = world.checkpoint().unwrap();
    let snap_poses: Vec<_> = world.motion().map(|(id, p)| (id, *p)).collect();

    for _ in 0..90 {
        world.step().unwrap();
    }
    let end_check = world.checkpoint().unwrap();
    let end_poses: Vec<_> = world.motion().map(|(id, p)| (id, *p)).collect();
    assert_ne!(snap_poses, end_poses, "expected guided cargo travel");

    let mut fresh = snap.restore().unwrap();
    assert!(fresh.is_guided());
    assert_eq!(fresh.checkpoint().unwrap(), snap_check);
    for _ in 0..90 {
        fresh.step().unwrap();
    }
    assert_eq!(fresh.checkpoint().unwrap(), end_check);
    assert_eq!(
        fresh.motion().map(|(id, p)| (id, *p)).collect::<Vec<_>>(),
        end_poses
    );

    world.restore_snapshot(&snap).unwrap();
    assert!(world.is_guided());
    assert_eq!(world.checkpoint().unwrap(), snap_check);
    for _ in 0..90 {
        world.step().unwrap();
    }
    assert_eq!(world.checkpoint().unwrap(), end_check);
}

#[test]
fn independent_branches_from_one_snapshot_diverge_accurately() {
    let raw = project("jam-detect").bind(None).unwrap().into_plan();
    let mut base = World::from_plan(raw).unwrap();
    base.input("Start", json!(true)).unwrap();
    for _ in 0..30 {
        base.step().unwrap();
    }
    base.input("Start", json!(false)).unwrap();
    for _ in 0..30 {
        base.step().unwrap();
    }
    let snap = base.snapshot().unwrap();

    let mut running = snap.restore().unwrap();
    let mut stopped = snap.restore().unwrap();
    stopped.input("Stop", json!(true)).unwrap();
    for _ in 0..90 {
        running.step().unwrap();
        stopped.step().unwrap();
    }
    assert_eq!(
        Value::Object(running.read_tags(&["BeltRun"])),
        json!({"BeltRun": true})
    );
    assert_eq!(
        Value::Object(stopped.read_tags(&["BeltRun"])),
        json!({"BeltRun": false})
    );
    assert_ne!(running.checkpoint().unwrap(), stopped.checkpoint().unwrap());
}

#[test]
fn photo_eye_sees_every_soft_parcel_a_feed_releases() {
    // The belt's leg settings only change its drawing, so the scene still compiles.
    let mut world = compile(json!([
        {"id":"belt","type":"part","packageId":"oip.belt-conveyor","position":[0,1,0],"rotationY":0,
            "params":{"segments":[[4,0]],"standHeight":1,"headLegOffset":0.95,"middleLegs":false}},
        {"id":"placed","type":"part","packageId":"oip.box","position":[0,0.16,4],"rotationY":0,
            "params":{"cargoModel":"softParcel","height":0.3,"mass":2}},
        {"id":"feed","type":"part","packageId":"oip.box-spawner","position":[0.5,1.42,0],"rotationY":0,
            "params":{"boxesPerMinute":20,"height":0.3,"mass":2,"productSettings":"{\"cargoModel\":\"softParcel\"}"}},
        {"id":"eye","type":"part","packageId":"oip.diffuse-sensor","position":[2.5,1,-0.8],"rotationY":0,
            "params":{"tag":"Seen","maxRange":1.6}}
    ]));
    let mut arrivals = Vec::new();
    let mut blocked = false;
    for step in 0..600 {
        world.step().unwrap();
        let state = world.state().unwrap();
        let eye = state["parts"].as_array().unwrap().iter().find(|p| p[0] == "eye").unwrap();
        let seen = eye[1]["Seen"] == true;
        if seen && !blocked {
            arrivals.push(step);
        }
        blocked = seen;
    }
    // One leaves every three seconds. The first exists before the eye's first
    // reading, so only the later ones show that new parcels reach it.
    assert!(arrivals.len() >= 3, "arrivals {arrivals:?}");
    for pair in arrivals.windows(2) {
        assert!((175..=185).contains(&(pair[1] - pair[0])), "arrivals {arrivals:?}");
    }
}
