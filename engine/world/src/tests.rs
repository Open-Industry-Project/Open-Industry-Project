use super::*;
use serde_json::json;

pub(super) fn factory() -> Value {
    let mut body = [0f32; 25];
    body[6] = 1.;
    body[18] = 1.;
    body[21..24].copy_from_slice(&[2., 0.1, 2.]);
    json!({
        "version": 1, "hz": 60,
        "layout": { "bodies": [{"pieces":1, "words":body.map(f32::to_bits)}],
            "decks":[], "facets":[], "seams":[], "floors":[1], "stock":[] },
        "cargo": {"restitution":0., "stock":[], "units":[], "grips":[], "feeds":[], "dispensers":[]},
        "parts":[{"id":"floor", "kind":"passive"}], "plc":null
    })
}

#[test]
fn trials_resolve_controller_groups_before_applying_scan_overrides() {
    let mut plan = factory();
    plan["plc"] = json!({
        "hz":60, "ports":{"inputs":[], "outputs":[], "aliases":{}},
        "commands":[{"type":"runProgram","runs":[{"controller":"Cell","source":"VAR X : INT; END_VAR"}]}]
    });
    let spec = json!({"duration":1,"scanMs":20,"checks":[{"at":1,"tag":"X","equals":0}]});
    assert_eq!(
        trials::run(plan, &spec).unwrap_err(),
        "scanMs override requires a single controller"
    );
}

#[test]
fn a_device_keeps_feedback_local_when_a_link_overrides_a_plc() {
    let mut plan = factory();
    plan["parts"] = json!([{"id":"inc","ops":[{
        "kind":"logic","fields":[],"registers":[0,0,0,0],
        "inputs":[{"tag":"Drive[1]","type":"DINT"},
                  {"tag":"Step[1]","type":"DINT","previous":true}],
        "outputs":[{"tag":"Step[1]","type":"DINT"},{"tag":"Active","type":"BOOL"}],
        "code":[0,0,0,0,0, 0,1,1,0,0, 4,2,0,1,0, 1,3,0,0,0, 21,0,2,0,0, 21,1,3,0,0]
    }]}]);
    plan["plc"] = json!({
        "hz":60,"periodSec":0.01,
        "source":"VAR_INPUT Step : ARRAY[0..1] OF DINT; END_VAR VAR_OUTPUT Drive : ARRAY[0..1] OF DINT; END_VAR Drive[1] := Step[1] + 1;"
    });
    let mut w = World::from_plan(plan).unwrap();
    let check = |w: &mut World, number: f64, active: bool| {
        w.step().unwrap();
        let tags = &w.frames().next().unwrap().1.tags;
        assert_eq!(tags["Step[1]"].as_f64(), Some(number));
        assert_eq!(tags["Active"], active);
    };
    check(&mut w, 0., true);
    check(&mut w, 1., true);
    w.control(&json!({"type":"setTags","tags":{"Drive[1]":3,"Other":1}}))
        .unwrap();
    check(&mut w, 4., true);
    assert_eq!(w.outputs()["Drive[1]"].as_f64(), Some(2.));
    w.control(&json!({"type":"setDrivenTags","tags":[]}))
        .unwrap();
    check(&mut w, 4., false);
    w.control(&json!({"type":"setDrivenTags","tags":["Drive[1]"]}))
        .unwrap();
    w.control(&json!({"type":"setTags","tags":{}})).unwrap();
    check(&mut w, 9., true);
    w.input("Step[1]", 20.into()).unwrap();
    check(&mut w, 30., true);
    check(&mut w, 51., true);
    w.stop_program();
    w.control(&json!({"type":"setTags","tags":{"Drive[1]":-1}}))
        .unwrap();
    check(&mut w, 50., true);
}

#[test]
fn compact_array_ports_resolve_sparse_wiring_and_aliases() {
    let mut plan = factory();
    let source = "VAR Dormant : ARRAY[-3..9999] OF DINT; Stamp : INT; END_VAR Stamp := Stamp + 1;";
    let mut w = World::from_plan(plan.clone()).unwrap();
    let msg = json!({"type":"runProgram","runs":[{"controller":null,
        "source":source,"wired":{"inputs":["Dormant[-3]","Dormant[9999]"],"outputs":["Dormant[2]"]}}]});
    assert!(w.attach_program(&msg, None).unwrap());
    assert_eq!(w.writable().len(), 4);
    assert!(w.input("Dormant[19]", 1.into()).is_err());
    w.input("Dormant[-3]", 11.into()).unwrap();
    w.input("Dormant[9999]", 37.into()).unwrap();
    w.step().unwrap();
    w.step().unwrap();
    let values = w.plc_frame(true).unwrap();
    assert_eq!(values["watch"]["Dormant[-3]"].as_f64(), Some(11.));
    assert_eq!(values["watch"]["Dormant[9999]"].as_f64(), Some(37.));
    assert_eq!(values["outputs"]["Dormant[2]"].as_f64(), Some(0.));
    assert!(
        w.apply_program(&source.replace("+ 1", "+ 2"), false)
            .unwrap()
    );
    plan["plc"] = json!({"source":source, "hz":60, "inputs":["End"],"outputs":[],
        "aliases":{"End":"Dormant[9999]"}});
    let mut w = World::from_plan(plan.clone()).unwrap();
    w.input("End", 80.into()).unwrap();
    w.step().unwrap();
    w.step().unwrap();
    assert_eq!(
        w.plc_frame(true).unwrap()["watch"]["Dormant[9999]"].as_f64(),
        Some(80.)
    );
    plan["plc"]["aliases"]["End"] = "Dormant[10000]".into();
    assert!(World::from_plan(plan).is_err());
}

#[test]
fn named_array_aliases_keep_their_width_and_retained_storage() {
    let source = "PROGRAM Panel
        VAR RETAIN Samples : ARRAY[1..1000] OF REAL; END_VAR
        END_PROGRAM
        CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM Station WITH T : Panel;
        END_RESOURCE END_CONFIGURATION";
    let msg = json!({"type":"runProgram","runs":[{"controller":null,
        "source":source,"wired":{"inputs":["Samples[1000]"],"outputs":[]}}]});
    let mut w = World::from_plan(factory()).unwrap();
    assert!(w.attach_program(&msg, None).unwrap());
    w.input("Samples[1000]", 27.125.into()).unwrap();
    w.step().unwrap();
    w.step().unwrap();
    let name = "Station.Samples[1000]";
    assert_eq!(
        w.plc_frame(true).unwrap()["watch"][name].as_f64(),
        Some(27.125)
    );
    assert!(w.apply_program(source, true).unwrap());
    assert_eq!(
        w.plc_frame(true).unwrap()["watch"][name].as_f64(),
        Some(27.125)
    );
}

#[test]
fn nested_text_executes_after_an_unaligned_last_user_cell() {
    let mut plan = factory();
    plan["plc"] = json!({
        "hz":60, "periodSec":0.01,
        "source":"VAR_OUTPUT Head : INT; END_VAR Head := STRING_TO_INT(LEFT('9876',LIMIT(0,2,4)));"
    });
    let mut world = World::from_plan(plan).unwrap();
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(world.outputs()["Head"].as_f64(), Some(98.));
}

#[test]
fn field_overrides_validate_text_before_the_first_scan() {
    let mut plan = factory();
    plan["plc"] = json!({
        "hz":60, "periodSec":0.01,
        "source":"VAR_INPUT Label : STRING[5]; Run : BOOL; END_VAR VAR_OUTPUT CopyOut : STRING[3]; END_VAR CopyOut := Label;"
    });
    let mut world = World::from_plan(plan).unwrap();
    world.input("Label", "start".into()).unwrap();
    assert!(world.input("Label", true.into()).is_err());
    assert!(world.input("Run", "true".into()).is_err());
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(world.outputs()["CopyOut"], "sta");
}

#[test]
fn controller_requests_bind_at_load_and_before_program_override() {
    let mut plan = factory();
    let source = "VAR_OUTPUT Count : INT; END_VAR Count := Count + 1;";
    plan["plc"] = json!({
        "hz":60, "ports":{"inputs":[], "outputs":["Count"], "aliases":{}},
        "commands":[{"type":"setDrivenTags","tags":["Count","External"]},
            {"type":"runProgram","runs":[{"controller":null, "source":source, "periodSec":0.01}]}]
    });
    let mut world = World::from_plan(plan.clone()).unwrap();
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(
        world.plc_frame(true).unwrap()["outputs"]["Count"].as_f64(),
        Some(1.)
    );
    let bytes = serde_json::to_vec(&plan).unwrap();
    let changed = source.replace("+ 1", "+ 3");
    let mut revised = World::with_program(&bytes, Some(&changed)).unwrap();
    revised.step().unwrap();
    revised.step().unwrap();
    assert_eq!(
        revised.plc_frame(true).unwrap()["outputs"]["Count"].as_f64(),
        Some(3.)
    );
    plan["plc"]["commands"][0]["tags"] = json!(["Cell::Count"]);
    assert!(World::from_plan(plan).is_err());
}

#[test]
fn two_instances_advance_independently_without_a_controller() {
    let bytes = serde_json::to_vec(&factory()).unwrap();
    let mut a = World::load(&bytes).unwrap();
    let mut b = World::load(&bytes).unwrap();
    a.step().unwrap();
    let first = a.checkpoint().unwrap();
    assert!(first["plc"].is_null());
    assert_eq!(a.scans(), 0);
    assert_eq!(a.frames().next().unwrap().0, "floor");
    assert_eq!(a.motion().count(), 0);
    assert!(a.input("Start", true.into()).is_err());
    assert!(a.use_part("floor").is_err());
    a.step().unwrap();
    drop(a);
    b.step().unwrap();
    assert_eq!(first, b.checkpoint().unwrap());
}

#[test]
fn passive_sensor_rows_are_bound_in_publication_order() {
    let mut cfg = factory();
    for id in ["z", "a"] {
        cfg["parts"].as_array_mut().unwrap().push(json!({
            "id":id, "kind":"passive",
            "beams":[{"name":"lens", "origin":[0,1,0], "dir":[1,0,0], "range":2}]
        }));
    }
    let mut world = World::from_plan(cfg).unwrap();
    assert_eq!(world.components.machines, [1, 2]);
    assert!(world.components.rigs.is_empty());
    world.step().unwrap();
    let ids: Vec<_> = world.motion_beams().map(|b| b.0).collect();
    assert_eq!(ids, ["z", "a"]);
}

#[test]
fn decline_unbound_or_stale_layouts() {
    let mut cfg = factory();
    cfg["parts"][0]["kind"] = "custom".into();
    assert!(World::load(&serde_json::to_vec(&cfg).unwrap()).is_err());
    cfg["parts"] = json!([]);
    cfg["layout"]["decks"] = json!([[1, 0, 1]]);
    assert!(World::load(&serde_json::to_vec(&cfg).unwrap()).is_err());
    cfg["layout"]["decks"] = json!([]);
    cfg["version"] = 9.into();
    assert!(World::load(&serde_json::to_vec(&cfg).unwrap()).is_err());
}

#[test]
fn review_preserves_selected_compact_cells_during_rebind_and_verification() {
    let mut plan = factory();
    plan["plc"] = json!({
        "hz":60,"source":"VAR Names : ARRAY[-3..9999] OF STRING[4]; Calls : DINT; END_VAR
            Calls := Calls + 1;"
    });
    let mut world = World::from_plan(plan.clone()).unwrap();
    let mut inputs = Vec::new();
    for value in ["First", "Last"] {
        let input = json!({"type":"forceTag","name":"Names[-3]","value":value});
        world.plc_command(&input).unwrap();
        inputs.push(json!({"step":world.steps(),"input":input}));
        world.step().unwrap();
    }
    let end = world.checkpoint().unwrap();
    let request = json!({
        "type":"review","step":1,"rebind":true,"scene":{"parts":[]},
        "variables":["names[-3]","Names[10000]"],
        "log":{"inputs":inputs,"checks":[end],"end":2,"finalWorld":end["world"]}
    });
    let mut review = review::Review::default();
    assert_eq!(review.command(request, &[]).0["type"], "needsPlan");
    let (sample, _) = review.command(json!({"type":"init","plan":plan}), &[]);
    assert_eq!(sample["plc"]["watch"], json!({"names[-3]":"Firs"}));
    let (end, _) = review.command(
        json!({"type":"seek","step":2,"variables":["Names[-3]"]}),
        &[],
    );
    assert_eq!(end["plc"]["watch"], json!({"Names[-3]":"Last"}));
}

#[test]
fn review_checks_the_next_boundary_before_exposing_a_sample_or_branch() {
    let plan = factory();
    let mut world = World::from_plan(plan.clone()).unwrap();
    let mut rows = Vec::new();
    for _ in 0..6 {
        world.step().unwrap();
        rows.push(world.checkpoint().unwrap());
    }
    let mut request = json!({
        "type":"review","step":2,"rebind":true,"scene":{"parts":[]},
        "log":{"inputs":[],"checks":[rows[2],rows[5]],"end":6,"finalWorld":rows[5]["world"]}
    });
    let mut review = review::Review::default();
    assert_eq!(review.command(request.clone(), &[]).0["type"], "needsPlan");
    let (sample, _) = review.command(json!({"type":"init","plan":plan}), &[]);
    assert_eq!(sample["checkpoint"], rows[1]);
    let mut send = |msg| review.command(msg, &[]).0;
    assert_eq!(
        send(json!({"type":"branchStart","step":3}))["type"],
        "unsupported"
    );
    assert_eq!(send(json!({"type":"branchStart","step":2}))["step"], 2);
    assert_eq!(send(json!({"type":"branchAdvance","steps":1}))["step"], 3);
    for step in [4, 6, 1] {
        assert_eq!(
            send(json!({"type":"seek","step":step}))["checkpoint"],
            rows[step - 1]
        );
    }
    request["plan"] = plan;
    request["log"]["checks"][0]["world"] = Value::from(1_i64 + rows[2]["world"].as_i64().unwrap());
    let mut invalid = review::Review::default();
    let (reply, poses) = invalid.command(request, &[]);
    assert_eq!(reply["type"], "unsupported");
    assert!(poses.is_empty());
    let branch = invalid
        .command(json!({"type":"branchStart","step":2}), &[])
        .0;
    assert_eq!(branch["type"], "unsupported");
}

#[test]
#[ignore = "release timing probe"]
fn passive_component_cost() {
    use std::{hint::black_box, time::Instant};
    println!("inline part bytes {}", size_of::<Part>());
    let mut plan = factory();
    plan["parts"] = Value::Array(
        (0..100_000)
            .map(|i| json!({"id":format!("part{i}"),"kind":"passive"}))
            .collect(),
    );
    let start = Instant::now();
    let mut world = World::from_plan(plan).unwrap();
    println!(
        "100,000 passive rows with one floor, bind {:?}",
        start.elapsed()
    );
    for _ in 0..6 {
        let start = Instant::now();
        for _ in 0..60 {
            world.step().unwrap();
            black_box(world.motion_beams().count());
            black_box(world.motion_links().count());
        }
        println!(
            "step and enumerate views {:.3} us/step",
            start.elapsed().as_secs_f64() * 1e6 / 60.
        );
    }
}
