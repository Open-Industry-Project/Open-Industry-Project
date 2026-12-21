//! Project binding, physical devices and repeated trial costs.
use oip_world::{Project, ProjectPlan, World};
use serde_json::json;
use std::{path::Path, time::Instant};

// Separate integration binaries would each link the entire world and Wasmtime.
mod devices {
    mod cargo_ports;
    mod load_cells;
    mod magazines;
    mod zones;
}
mod snapshots {
    mod instances;
    mod worlds;
}

const CATALOG: &[u8] = include_bytes!("../web/catalog.json");

fn project(name: &str) -> Project {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/projects");
    Project::open(CATALOG, base.join(name)).unwrap()
}

#[test]
fn external_array_wiring_survives_checkpoint_restore_and_replay() {
    let mut pkg: serde_json::Value = serde_json::from_str(include_str!(
        "../../../examples/oip-script/array-io/manifest.json"
    ))
    .unwrap();
    pkg["behavior"] = r#"oip Probe {
        input eyes: [bool; 10000] = "Eye";
        output present: bool = "Connected";
        output sensed: bool = "Active";
        write present = driven(eyes)[9999];
        write sensed = eyes[9999];
    }"#
    .into();
    let project = json!({
        "name":"External inputs","version":9,"simHz":100,
        "scene":{"version":4,"parts":[{"id":"cell","type":"part",
            "packageId":pkg["id"],"position":[0,1,0],"rotationY":0,"params":{}}]},
        "packages":[pkg]
    });
    let plan = Project::from_bytes(CATALOG, serde_json::to_vec(&project).unwrap(), 1 << 20)
        .unwrap()
        .bind(None)
        .unwrap();
    let tags = ["Connected", "Active"];
    let mut run = plan.start_recorded().unwrap();
    for command in [
        json!({"type":"setScanPeriod","periodSec":0.01}),
        json!({"type":"rebindProgram","wired":{"inputs":[],"outputs":[]}}),
    ] {
        assert!(run.input(command).is_err());
    }
    assert!(
        run.recording().unwrap()["inputs"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    run.input(json!({"type":"setDrivenTags","tags":["Eye[9999]"]}))
        .unwrap();
    run.input(json!({"type":"setTags","tags":{"Eye[9999]":false}}))
        .unwrap();
    run.step(100).unwrap();
    assert_eq!(
        run.inspect(&tags).unwrap()["tags"],
        json!({"Connected":true,"Active":false})
    );
    run.input(json!({"type":"setTags","tags":{"Eye[9999]":true}}))
        .unwrap();
    let saved = run.checkpoint().unwrap();
    let replayed = plan.replay(run.recording().unwrap()).unwrap();
    for mut trial in [run, saved.restore().unwrap(), replayed] {
        trial.step(1).unwrap();
        assert_eq!(
            trial.inspect(&tags).unwrap()["tags"],
            json!({"Connected":true,"Active":true})
        );
        trial
            .input(json!({"type":"setDrivenTags","tags":[]}))
            .unwrap();
        trial.step(1).unwrap();
        assert_eq!(
            trial.inspect(&tags).unwrap()["tags"],
            json!({"Connected":false,"Active":false})
        );
    }
}

#[test]
fn a_branch_can_reselect_a_high_array_element_without_resetting_the_plc() {
    let mut pkg: serde_json::Value = serde_json::from_str(include_str!(
        "../../../examples/oip-script/array-io/manifest.json"
    ))
    .unwrap();
    pkg["behavior"] = r#"oip Probe {
        input command: bool = "Drive[9999]";
        output active: bool = "Active";
        write active = driven(command) && command;
    }"#
    .into();
    let doc = json!({
        "name":"High cell","version":9,"simHz":100,"stScanMs":10,
        "stProgram":"VAR Drive: ARRAY[0..9999] OF BOOL; END_VAR VAR_OUTPUT Scans:DINT; END_VAR Scans := Scans+1; Drive[9999] := TRUE;",
        "scene":{"version":4,"parts":[{"id":"cell","type":"part",
            "packageId":pkg["id"],"position":[0,1,0],"rotationY":0,"params":{}}]},
        "packages":[pkg]
    });
    let plan = Project::from_document(CATALOG, doc)
        .unwrap()
        .bind(None)
        .unwrap();
    let select = |name| json!({"type":"rebindProgram","wired":{"inputs":[],"outputs":[name]}});
    let mut run = plan.start_recorded().unwrap();
    run.step(5).unwrap();
    let before = run.inspect(&["Active", "Scans"]).unwrap();
    assert_eq!(before["tags"]["Active"], true);
    let mut missing = select("Drive[3]");
    missing["controller"] = json!("Unknown");
    assert!(run.input(missing).is_err());
    assert!(
        run.input(json!({"type":"setScanPeriod","periodSec":0}))
            .is_err()
    );
    assert_eq!(run.inspect(&["Active", "Scans"]).unwrap(), before);
    run.input(select("Drive[3]")).unwrap();
    run.step(95).unwrap();
    assert_eq!(run.inspect(&["Active"]).unwrap()["tags"]["Active"], false);
    let saved = run.checkpoint().unwrap();
    let log = run.recording().unwrap();
    for mut trial in [run, saved.restore().unwrap(), plan.replay(log).unwrap()] {
        assert!(
            trial
                .input(json!({"type":"rebindProgram","wired":{"inputs":[]}}))
                .is_err()
        );
        trial.input(select("Drive[9999]")).unwrap();
        trial.step(2).unwrap();
        let state = trial.inspect(&["Active", "Scans"]).unwrap();
        assert_eq!(state["tags"]["Active"], true);
        assert_eq!(state["tags"]["Scans"], 101.);
        assert_eq!(state["scans"], 101);
    }
}

#[test]
fn restored_inputs_include_the_boundary_and_never_follow_later_edits() {
    let plan = project("jam-detect").bind(None).unwrap();
    let mut paused = plan.start().unwrap();
    let mut run = plan.start().unwrap();
    assert!(run.step(0).is_err());
    assert!(
        run.input(json!({"type":"fieldInput","name":"Unknown","value":1}))
            .is_err()
    );
    let input = |value: bool| json!({"type":"fieldInput","name":"Start","value":value});
    run.step(30).unwrap();
    run.input(input(true)).unwrap();
    let saved = run.checkpoint().unwrap();
    assert_eq!(saved.step(), 30);
    run.step(6).unwrap();
    run.input(input(false)).unwrap();
    run.step(684).unwrap();
    let expected = plan.run(plan.case(1).unwrap()).unwrap();
    assert_eq!(run.world().checkpoint().unwrap(), expected["final"]);
    let result = run.inspect(&["BeltRun", "Start", "Unknown"]).unwrap();
    assert_eq!(result["tags"], json!({"BeltRun":true, "Start":false}));
    assert_eq!(paused.world().steps(), 0);
    paused.step(720).unwrap();
    assert_ne!(paused.world().checkpoint().unwrap(), expected["final"]);
    drop(plan);
    drop(run);
    let mut fork = saved.restore().unwrap();
    assert_eq!(fork.inspect(&["Start"]).unwrap()["tags"]["Start"], true);
    fork.step(6).unwrap();
    fork.input(input(false)).unwrap();
    fork.step(684).unwrap();
    assert_eq!(fork.world().checkpoint().unwrap(), expected["final"]);
    assert_eq!(saved.restore().unwrap().world().steps(), 30);
}

#[test]
fn recorded_instances_check_every_second_before_the_final_boundary_inputs() {
    let plan = project("jam-detect").bind(None).unwrap();
    let mut run = plan.start_recorded().unwrap();
    let input = |value: bool| json!({"type":"fieldInput","name":"Start","value":value});
    let hz = u64::from(run.world().hz());
    run.input(input(true)).unwrap();
    run.step(hz).unwrap();
    run.input(input(false)).unwrap();
    run.input(input(true)).unwrap();
    run.step(hz).unwrap();
    run.input(input(false)).unwrap();
    let log = run.recording().unwrap();
    let frame = run.frame().unwrap();
    let branches = [
        run.checkpoint().unwrap().restore().unwrap(),
        plan.replay(log.clone()).unwrap(),
    ];
    for mut branch in branches {
        assert_eq!(branch.frame().unwrap(), frame);
        assert_eq!(branch.recording().unwrap(), log);
        branch.step(1).unwrap();
        assert_eq!(branch.inspect(&["Start"]).unwrap()["tags"]["Start"], false);
    }
    assert_eq!(run.recording().unwrap(), log);
    for pointer in [
        "/finalWorld",
        "/finalPlc",
        "/checks/0/plc",
        "/checks/1/world",
    ] {
        let mut copy = log.clone();
        let field = copy.pointer_mut(pointer).unwrap();
        *field = (field.as_i64().unwrap() ^ 1).into();
        let error = plan.replay(copy).err().expect("modified digest");
        assert!(error.contains("diverged"), "{error}");
    }
    for pointer in [
        "/hz",
        "/inputs/0/step",
        "/checks/0/step",
        "/inputs/3/input/type",
    ] {
        let mut copy = log.clone();
        *copy.pointer_mut(pointer).unwrap() = (hz * 2 + 1).into();
        assert!(plan.replay(copy).is_err(), "{pointer}");
    }
    let mut copy = log.clone();
    copy["checks"].as_array_mut().unwrap().pop();
    assert!(plan.replay(copy).is_err());
    let mut copy = log.clone();
    copy.as_object_mut().unwrap().remove("finalPlc");
    assert!(plan.replay(copy).is_err());
    let mut copy = log.clone();
    copy["inputs"].as_array_mut().unwrap().swap(0, 1);
    assert!(plan.replay(copy).is_err());
    let mut copy = log;
    copy["cutoff"] = "budget".into();
    assert!(plan.replay(copy).is_err());
}

#[test]
fn one_project_plan_runs_on_separate_threads_with_distinct_solver_state() {
    let plan = project("gantry-motion").bind(None).unwrap();
    let run = || {
        let mut run = plan.start().unwrap();
        run.step(150).unwrap();
        let saved = run.checkpoint().unwrap();
        run.step(60).unwrap();
        let mut restored = saved.restore().unwrap();
        restored.step(60).unwrap();
        assert_eq!(
            run.world().state().unwrap(),
            restored.world().state().unwrap()
        );
        run.inspect(&["Cycles", "Fault"]).unwrap()
    };
    std::thread::scope(|scope| {
        let a = scope.spawn(run);
        let b = scope.spawn(run);
        assert_eq!(a.join().unwrap(), b.join().unwrap());
    });
}

#[test]
fn a_period_override_leaves_the_bound_clock_alone() {
    let plan = project("jam-detect").bind(None).unwrap();
    let spec = plan.case(1).unwrap();
    let baseline = plan.run(spec).unwrap();
    let mut slower = spec.clone();
    slower["scanMs"] = 80.into();
    let variant = plan.run(&slower).unwrap();
    assert!(variant["scans"].as_u64().unwrap() < baseline["scans"].as_u64().unwrap());
    assert_eq!(baseline, plan.run(spec).unwrap());
}

#[test]
#[ignore = "release throughput measurement"]
fn restart_cost() {
    for name in ["jam-detect", "gantry-motion"] {
        let raw = project(name).bind(None).unwrap().into_plan();
        let plan = ProjectPlan::from_plan(raw.clone());
        let mut times = [Vec::new(), Vec::new()];
        let mut expected = plan.start().unwrap();
        expected.step(60).unwrap();
        let digest = expected.world().checkpoint().unwrap();
        for i in 0..51 {
            for j in [i % 2, 1 - i % 2] {
                let start = Instant::now();
                let result = if j == 0 {
                    let mut world = World::from_plan(raw.clone()).unwrap();
                    for _ in 0..60 {
                        world.step().unwrap();
                    }
                    world.checkpoint().unwrap()
                } else {
                    let mut run = plan.start().unwrap();
                    run.step(60).unwrap();
                    run.world().checkpoint().unwrap()
                };
                times[j].push(start.elapsed());
                assert_eq!(digest, result);
            }
        }
        let [cold, reused] = times.map(|mut values| {
            values.sort();
            values[25]
        });
        println!("{name}: fresh {cold:?}, reused {reused:?}, final {digest}");
    }
}

#[test]
#[ignore = "release throughput measurement"]
fn repeated_case() {
    for name in ["jam-detect", "gantry-motion"] {
        let plan = project(name).bind(None).unwrap();
        let test = plan.case(1).unwrap();
        let expected = plan.run(test).unwrap();
        let mut samples = Vec::new();
        for _ in 0..31 {
            let before = Instant::now();
            let result = plan.run(test).unwrap();
            samples.push(before.elapsed());
            assert_eq!(expected, result);
        }
        samples.sort();
        println!(
            "{name}: median {:?}, final {}",
            samples[15], expected["final"]
        );
    }
}
