use super::*;

// Two authored boxes on a six metre roller. Creation order is opposite the queue.
fn line_plan(upper_limit: f64) -> Value {
    let lane: [f64; 24] = [
        -1.,
        0.,
        1.,
        -0., // -sin(yaw) keeps the sign bit in the solver image.
        0.1,
        0.1,
        0.75,
        4.,
        0.42,
        0.5477225575051661,
        0.,
        0.,
        0.,
        0.04,
        6.,
        0.,
        1.,
        0.5,
        0.,
        -29.,
        upper_limit,
        0.,
        0.,
        0.,
    ];
    let drive = json!({"surface":"roller","unit":1,"fpm":false,"speedParam":"speed",
        "authored":1,"rated":1,"setpoint":"","accelTime":0.2,"decelTime":0.2,
        "run":"","running":"","velocity":"","sign":1});
    let cases = [-1, 0].map(|x| {
        json!({
            "id":format!("box{}",x+1), "x":x, "y":0.85, "z":0,
            "hx":0.1, "hy":0.1, "hz":0.1, "color":[1,1,1]
        })
    });
    let layout = json!({
        "initial":bytemuck::cast_slice::<f64,u32>(&lane),
        "feeds":[{"lane":0,"sign":1,"joins":[]}],
        "placements":[{"lane":0,"s":0,"y":0.85,"sinks":[]},{"lane":0,"s":1,"y":0.85,"sinks":[]}],
        "order":{"poses":[1,0],"rows":[1,0]},
        "spawnCount":0,"hits":22,"bodies":24,"junctions":22,"joinCount":0,"bounds":22,
        "outlets":0,"stopRows":24,"stops":[],"segments":0,"eyes":0
    });
    json!({"version":1,"hz":60,"plc":null,"parts":[{"id":"lane","kind":"passive"}],
        "guided":{"layout":layout,"outputs":{"names":[],"parts":[]},
            "products":{"keys":["box","box"],"shapeRefs":{},"rotations":[]},
            "spec":{"authored":cases,"spawners":[],"sinks":[],"stops":[],"controls":[],"eyes":[],
                "belts":[{"id":"lane","x":0,"y":0.73,"z":0,"hx":3,"hy":0.02,"hz":0.3,"yaw":0,"drive":drive}]}}})
}

#[test]
fn authored_boxes_match_wasm_checkpoints() {
    let mut world = World::from_plan(line_plan(31.)).unwrap();
    let line = world.guided.as_ref().unwrap();
    assert_eq!(
        line.cargo_detail()["touching"],
        json!([[1, ["lane"]], [2, ["lane"]]])
    );
    for (step, expected) in [
        (1, -721033928),
        (60, 1486916223),
        (120, -1778464851),
        (180, 1845184017),
    ] {
        for _ in world.steps()..step {
            world.step().unwrap();
        }
        assert_eq!(world.steps(), step);
        assert_eq!(
            world.guided.as_ref().unwrap().hash(step, &world.parts),
            expected
        );
    }
}

#[test]
fn an_exit_from_the_guided_range_holds_the_last_published_frame() {
    let mut world = World::from_plan(line_plan(1.3)).unwrap();
    for _ in 0..120 {
        let tick = world.steps();
        let line = world.guided.as_ref().unwrap();
        let before = line.hash(tick, &world.parts);
        let pose = line.bodies[1].pose;
        world.step().unwrap();
        if world.guided_exit() {
            let line = world.guided.as_ref().unwrap();
            assert_eq!(line.hash(tick, &world.parts), before);
            assert_eq!(world.steps(), tick);
            assert_eq!(line.bodies[1].pose, pose);
            return;
        }
    }
    panic!("A box left the guided range without a transfer");
}

#[test]
fn pin_uses_creation_order_and_releasing_wakes_the_lane() {
    let mut world = World::from_plan(line_plan(31.)).unwrap();
    let line = world.guided.as_mut().unwrap();
    assert!(!line.pin("unknown", true).unwrap());
    assert!(line.pin("box0", true).unwrap());
    for _ in 0..60 {
        world.step().unwrap();
    }
    let line = world.guided.as_mut().unwrap();
    assert_eq!(line.bodies[0].pose[0], -1.);
    assert!(line.bodies[1].pose[0] > 0.);
    assert!(line.pin("box0", false).unwrap());
    for _ in 0..60 {
        world.step().unwrap();
    }
    assert!(world.guided.as_ref().unwrap().bodies[0].pose[0] > -1.);
}

const CATALOG: &[u8] = include_bytes!("../../web/catalog.json");

// Move the discharge to the edge of the floor to trigger an automatic
// transfer. Hashes are from startProject with the same timed inputs.
fn jam(shift: f64) -> (Value, Value) {
    let mut document = oip_project::load(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/projects/jam-detect"),
    )
    .unwrap();
    for part in document["scene"]["parts"].as_array_mut().unwrap() {
        part["position"][0] = (part["position"][0].as_f64().unwrap() + shift).into();
    }
    let plan = crate::compile_project(CATALOG, &document, 60).unwrap();
    (document, plan)
}

#[test]
fn a_declined_step_becomes_one_contact_integration_with_the_same_run_history() {
    let (document, plan) = jam(25.);
    let project = crate::ProjectPlan::from_plan(plan);
    let mut run = project.start().unwrap();
    run.step(30).unwrap();
    run.input(json!({"type":"forceTag","name":"Start","value":true}))
        .unwrap();
    run.step(6).unwrap();
    run.input(json!({"type":"forceTag","name":"Start","value":false}))
        .unwrap();
    run.step(253).unwrap();
    assert!(run.world().is_guided());
    let saved = run.checkpoint().unwrap();
    for (ticks, hash, plc) in [
        (1, 1096476079, 332231523),
        (1, -168713739, -1096759172),
        (69, -1236608506, -1104854547),
    ] {
        run.step(ticks).unwrap();
        assert!(run.world().guided_steps() > 0);
        assert!(!run.world().is_guided());
        let state = run.inspect(&[]).unwrap();
        assert_eq!(state["worldHash"], hash, "{state}");
        assert_eq!(state["plcHash"], plc, "{state}");
    }
    let mut replay = saved.restore().unwrap();
    replay.step(71).unwrap();
    assert_eq!(run.inspect(&[]).unwrap(), replay.inspect(&[]).unwrap());
    let result = project
        .run(&json!({
            "duration":6,"inputs":document["tests"][0]["inputs"],
            "checks":[{"at":5,"tag":"BeltRun","equals":true}]
        }))
        .unwrap();
    assert_eq!(result["final"]["world"], 1838927440, "{result}");
    assert_eq!(result["final"]["plc"], 186689847);
}

#[test]
fn review_and_branch_keep_their_solver_when_crossing_the_last_lane() {
    let (_, mut plan) = jam(25.);
    let scene = plan["transfer"].take()["scene"].take();
    let start = json!({"type":"forceTag","name":"Start","value":true});
    let stop = json!({"type":"forceTag","name":"Start","value":false});
    let log = json!({
        "physics":"industrial", "end":360, "finalWorld":-1236608506,
        "inputs":[{"step":30,"input":start},{"step":36,"input":stop}],
        "checks":[{"step":300,"world":-431257383,"plc":-1692458355},{"step":360,"world":-1236608506,"plc":-1104854547}]
    });
    let mut review = crate::review::Review::default();
    let mut ask = |cmd| review.command(cmd, CATALOG);
    let (end, _) = ask(json!({"type":"review", "step":360, "plan":plan, "scene":scene, "log":log}));
    assert_eq!(end["checkpoint"]["world"], -1236608506, "{end}");
    let (prior, _) = ask(json!({"type":"seek","step":289}));
    assert_eq!(prior["checkpoint"]["world"], -1015158312, "{prior}");
    let (start, _) = ask(json!({"type":"branchStart","step":289}));
    assert_eq!(start["type"], "branchFrame", "{start}");
    let (branch, poses) = ask(json!({"type":"branchAdvance","steps":11}));
    assert_eq!(branch["step"], 300, "{branch}");
    let (sample, original) = ask(json!({"type":"seek","step":300}));
    assert_eq!(sample["checkpoint"]["world"], -431257383, "{sample}");
    assert!(!poses.is_empty());
    assert_eq!(poses, original);
}

#[test]
fn a_branch_from_a_keyframe_enters_contact_like_an_uninterrupted_world() {
    let (_, mut plan) = jam(25.);
    let scene = plan["transfer"].take()["scene"].take();
    let start = json!({"type":"forceTag","name":"Start","value":true});
    let stop = json!({"type":"forceTag","name":"Start","value":false});
    let mut world = World::from_plan(plan.clone()).unwrap();
    let mut edits = None;
    let mut checks = Vec::new();
    let mut left = 0;
    // Record up to the last whole second on the guided line.
    let mut poses = std::collections::HashMap::new();
    for step in 0..3600 {
        if step == 30 {
            world.plc_command(&start).unwrap();
        } else if step == 36 {
            world.plc_command(&stop).unwrap();
        }
        world.step_scene(&scene, CATALOG, &mut edits).unwrap();
        if world.steps() % 60 == 0 && world.is_guided() {
            checks.push(world.checkpoint().unwrap());
        }
        poses.insert(world.steps(), world.motion().map(|(_, p)| *p).collect::<Vec<_>>());
        if !world.is_guided() {
            left = left.max(1);
            left += 1;
            if left > 40 {
                break;
            }
        }
    }
    assert!(!world.is_guided(), "the line never left guided motion");
    let exit = world.steps() - 40;
    let end = checks.last().unwrap().clone();
    let log = json!({
        "physics":"industrial", "end":end["step"], "finalWorld":end["world"], "checks":checks,
        "inputs":[{"step":30,"input":start},{"step":36,"input":stop}],
    });
    let mut review = crate::review::Review::default();
    let mut ask = |cmd| review.command(cmd, CATALOG);
    let last = end["step"].as_u64().unwrap();
    let (seen, _) =
        ask(json!({"type":"review", "step":last, "plan":plan, "scene":scene, "log":log}));
    assert_eq!(seen["checkpoint"], end, "{seen}");
    let fork = last - 7;
    assert_eq!(ask(json!({"type":"seek","step":fork})).0["step"], fork);
    assert_eq!(ask(json!({"type":"branchStart","step":fork})).0["type"], "branchFrame");
    let mut at = fork;
    while at < world.steps() {
        let steps = (world.steps() - at).min(20);
        at += steps;
        let (frame, sample) = ask(json!({"type":"branchAdvance","steps":steps}));
        assert_eq!(frame["step"], at, "{frame}");
        let want: Vec<f32> = poses[&at].iter().flatten().copied().collect();
        assert_eq!(sample, want, "step {at}, exit near {exit}");
    }
}

#[test]
fn a_grab_enters_contact_once_and_replays_from_a_guided_checkpoint() {
    let (_, mut plan) = jam(0.);
    let mut world = World::from_plan(plan.clone()).unwrap();
    assert!(!world.control(&json!({"type":"unknown"})).unwrap());
    assert!(world.control(&json!({"type":"freezeBody"})).is_err());
    for input in [
        json!({"type":"setPilotBody","position":null}),
        json!({"type":"releaseBody","bodyId":1}),
        json!({"type":"freezeBody","partId":"unknown","frozen":true}),
    ] {
        assert!(world.control(&input).unwrap());
    }
    assert!(world.is_guided());
    let mut inputs = Vec::new();
    for (step, input) in [
        (30, json!({"type":"forceTag","name":"Start","value":true})),
        (36, json!({"type":"forceTag","name":"Start","value":false})),
        (150, json!({"type":"grabBody","bodyId":1})),
        (155, json!({"type":"releaseBody","bodyId":1})),
    ] {
        while world.steps() < step {
            world.step().unwrap();
        }
        if step < 150 {
            world.plc_command(&input).unwrap();
        } else {
            assert!(world.control(&input).unwrap());
        }
        assert_eq!(world.is_guided(), step < 150);
        inputs.push(json!({"step":step,"input":input}));
    }
    while world.steps() < 360 {
        world.step().unwrap();
    }
    let check = world.checkpoint().unwrap();
    assert_eq!(
        check,
        json!({"step":360,"world":-2056238151,"plc":-1104854547})
    );
    let scene = plan["transfer"].take()["scene"].take();
    let mut review = crate::review::Review::default();
    let (frame, _) = review.command(json!({
        "type":"review","step":360,"plan":plan,"scene":scene,
        "log":{"physics":"industrial","inputs":inputs,"checks":[check],"end":360,"finalWorld":check["world"]}
    }), CATALOG);
    assert_eq!(frame["checkpoint"], check, "{frame}");
}

#[test]
fn invalid_inverse_slot_order_is_rejected() {
    let mut bad = line_plan(31.);
    bad["guided"]["layout"]["order"]["rows"] = json!([0, 1]);
    assert!(World::from_plan(bad).is_err());
}
