//! A copied checkpoint, a replayed one and the uninterrupted run agree.
use crate::project;
use serde_json::json;

const TAGS: [&str; 2] = ["Run", "MotorFault"];

#[test]
fn a_copied_checkpoint_matches_input_replay_and_the_uninterrupted_run() {
    let plan = project("jam-detect").bind(None).unwrap();
    let mut run = plan.start_recorded().unwrap();
    run.step(400).unwrap();
    let saved = run.checkpoint().unwrap();
    assert!(saved.copied());
    let mut copied = saved.restore().unwrap();
    let mut replayed = saved.replay().unwrap();
    for _ in 0..4 {
        for world in [&mut run, &mut copied, &mut replayed] {
            world.step(75).unwrap();
        }
        let expected = run.inspect(&TAGS).unwrap();
        assert_eq!(copied.inspect(&TAGS).unwrap(), expected);
        assert_eq!(replayed.inspect(&TAGS).unwrap(), expected);
        assert_eq!(copied.frame().unwrap(), run.frame().unwrap());
    }
    assert_eq!(copied.recording().unwrap(), run.recording().unwrap());
}

#[test]
fn a_fix_applied_after_a_restore_is_part_of_the_recording() {
    let source = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../examples/projects/start-stop-motor/plc/program.st"
    ))
    .unwrap();
    // Without the seal-in the motor runs only while Start is held.
    let fixed = source.replace("(Run OR Start)", "Start");
    assert_ne!(source, fixed);
    let plan = project("start-stop-motor").bind(None).unwrap();
    let mut run = plan.start_recorded().unwrap();
    let press = |on: bool| json!({"type":"writePlcVars","values":{"Start":on}});
    run.input(press(true)).unwrap();
    run.step(60).unwrap();
    run.input(press(false)).unwrap();
    run.step(60).unwrap();
    assert_eq!(run.inspect(&TAGS).unwrap()["tags"]["Run"], json!(true));
    let saved = run.checkpoint().unwrap();
    let mut branch = saved.restore().unwrap();
    branch
        .input(json!({"type":"applyProgram","source":fixed}))
        .unwrap();
    branch.step(200).unwrap();
    let log = branch.recording().unwrap();
    let edit = log["inputs"].as_array().unwrap().last().unwrap();
    assert_eq!(
        (&edit["step"], &edit["input"]["type"]),
        (&json!(120), &json!("applyProgram"))
    );
    assert_eq!(branch.inspect(&TAGS).unwrap()["tags"]["Run"], json!(false));
    // Restoring a branch that has an edited program, by copy and by replay.
    let after = branch.checkpoint().unwrap();
    assert!(after.copied());
    let expected = branch.inspect(&TAGS).unwrap();
    assert_eq!(after.restore().unwrap().inspect(&TAGS).unwrap(), expected);
    assert_eq!(after.replay().unwrap().inspect(&TAGS).unwrap(), expected);
    // The run the branch came from is unchanged.
    run.step(200).unwrap();
    assert_eq!(run.inspect(&TAGS).unwrap()["tags"]["Run"], json!(true));
    assert_eq!(
        run.recording().unwrap()["inputs"].as_array().unwrap().len(),
        2
    );
}

#[test]
fn an_earlier_step_restores_without_a_checkpoint_and_repeats_the_run() {
    let plan = project("jam-detect").bind(None).unwrap();
    let mut run = plan.start_recorded().unwrap();
    let freeze = |on: bool| json!({"type":"setForces","forces":if on {json!({"BeltRun":false})} else {json!({})}});
    // What the run was at each step, before the input given there.
    let mut states = vec![];
    for step in 0..900u64 {
        if matches!(step, 1 | 130 | 250 | 299 | 300 | 301 | 640 | 899) {
            states.push((step, run.inspect(&TAGS).unwrap()));
        }
        if step == 300 {
            run.input(freeze(true)).unwrap();
        } else if step == 420 {
            run.input(freeze(false)).unwrap();
        }
        run.step(1).unwrap();
    }
    let end = run.inspect(&TAGS).unwrap();
    let log = run.recording().unwrap();
    for (step, expected) in &states {
        let mut back = run.restore(*step).unwrap();
        assert_eq!(&back.inspect(&TAGS).unwrap(), expected, "step {step}");
        for now in *step..900 {
            match now {
                300 => back.input(freeze(true)).unwrap(),
                420 => back.input(freeze(false)).unwrap(),
                _ => {}
            }
            back.step(1).unwrap();
        }
        assert_eq!(back.inspect(&TAGS).unwrap(), end, "from step {step}");
        assert_eq!(back.recording().unwrap(), log, "from step {step}");
    }
    // A checkpoint can include an input given at its own step.
    let mut saved = run.restore(300).unwrap();
    saved.input(freeze(true)).unwrap();
    let mut held = saved.checkpoint().unwrap().restore().unwrap();
    held.step(20).unwrap();
    assert_eq!(
        held.restore(300).unwrap().inspect(&TAGS).unwrap(),
        states[4].1
    );
    assert_eq!(
        held.restore(310).unwrap().inspect(&TAGS).unwrap()["step"],
        310
    );
    assert!(run.restore(901).err().unwrap().contains("last one"));
}

#[test]
fn a_failed_run_restores_the_steps_before_its_fault() {
    let source =
        "VAR N : DINT; D : DINT := 400; Q : DINT; END_VAR\nN := N + 1;\nQ := 10 / (D - N);";
    let plan = project("start-stop-motor")
        .bind(Some(source.into()))
        .unwrap();
    let mut run = plan.start_recorded().unwrap();
    let error = run.step(5000).unwrap_err();
    assert!(error.contains("division by zero"), "{error}");
    assert!(run.inspect(&[]).is_err());
    let failed: u64 = error["step ".len()..]
        .split(':')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let mut back = run.restore(failed - 1).unwrap();
    assert_eq!(back.inspect(&["N"]).unwrap()["step"], failed - 1);
    assert_eq!(back.step(1).unwrap_err(), error);
    let mut fixed = run.restore(failed - 60).unwrap();
    fixed
        .input(json!({"type":"writePlcVars","values":{"D":100_000}}))
        .unwrap();
    fixed.step(600).unwrap();
}
