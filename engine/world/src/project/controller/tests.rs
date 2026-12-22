use super::*;
use crate::{Tags, plc::Group};

fn sampled(cfg: &Value, inputs: Tags, steps: u64) -> Value {
    let mut group = Group::new(cfg).unwrap();
    let mut out = Tags::new();
    for step in 1..=steps {
        group.scan(step, &inputs, &mut out).unwrap();
    }
    group.frame(&out, true)
}

#[test]
fn implicit_program_uses_bare_wired_names_even_on_an_explicit_task() {
    let source = "VAR Eye, Run : BOOL; END_VAR Run := Eye;";
    let fields = json!([{"dir":"out","tag":"Eye"},{"dir":"in","tag":"Run"}]);
    let table = json!({"tasks":[{"name":"Cycle","intervalMs":10,"priority":1,"plc":"Other"}],
        "programs":[{"name":"Top","task":"Cycle"}]});
    let cfg = controller(
        &json!({"stProgram":source,"controller":table}),
        &fields,
        100,
    )
    .unwrap()
    .config;
    assert_eq!(cfg["inputs"], json!(["Eye"]));
    assert_eq!(cfg["outputs"], json!(["Run"]));
    let state = sampled(&cfg, Tags::from_iter([("Eye".into(), true.into())]), 1);
    assert_eq!(state["outputs"]["Run"], true);
    assert_eq!(state["watch"]["Eye"], true);
}

#[test]
fn default_programs_follow_source_order_and_keep_top_level_statements() {
    let source = "(* PROGRAM Pretend END_PROGRAM *)
        PROGRAM Main VAR_OUTPUT Count : INT; END_VAR Count := Count + 1; END_PROGRAM
        PROGRAM Second VAR_OUTPUT Count : INT; END_VAR Count := Count + 2; END_PROGRAM
        VAR Top : INT; END_VAR Top := Top + 3;";
    let cfg = controller(&json!({"stProgram":source,"stScanMs":20}), &json!([]), 100)
        .unwrap()
        .config;
    let text = cfg["source"].as_str().unwrap();
    assert!(text.ends_with("    PROGRAM Main1 WITH MainTask;\n    PROGRAM Main WITH MainTask : Main;\n    PROGRAM Second WITH MainTask : Second;\n  END_RESOURCE\nEND_CONFIGURATION\n"));
    let state = sampled(&cfg, Tags::new(), 2);
    assert_eq!(state["outputs"]["Main.Count"].as_f64(), Some(1.));
    assert_eq!(state["outputs"]["Second.Count"].as_f64(), Some(2.));
    assert_eq!(state["watch"]["Top"].as_f64(), Some(3.));
}

#[test]
fn a_module_replaces_only_the_default_controllers_program() {
    let module = json!({"name":"line","sha256":"0","data":"","manifest":{}});
    let source = "PROGRAM Station VAR N : INT; END_VAR N := N + 1; END_PROGRAM";
    let mut project = json!({"stProgram":source, "module":module,
        "scene":{"plcs":[{"name":"Line"},{"name":"Cell","runsOn":"app"}]},
        "controller":{"tasks":[{"name":"West","intervalMs":10,"priority":1,"plc":"Line"},{"name":"East","intervalMs":10,"priority":1,"plc":"Cell"}],
        "programs":[{"name":"A","type":"Station","task":"West"},{"name":"B","type":"Station","task":"East"}]}});
    let list = runs(&project, &json!([])).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["module"], module);
    assert_eq!(
        (&list[1]["controller"], &list[1]["instances"]),
        (&json!("Cell"), &json!(["B"]))
    );
    project["scene"]["plcs"][1]["connect"] = false.into();
    assert_eq!(runs(&project, &json!([])).unwrap().len(), 1);
    project["controller"]["programs"][0]["machinePlc"] = "Mill".into();
    assert!(runs(&project, &json!([])).is_err());
}

#[test]
fn named_controllers_run_separate_programs_on_qualified_io() {
    let source = "PROGRAM Station VAR Beam : BOOL; END_VAR VAR_OUTPUT Running : BOOL; END_VAR Running := Beam; END_PROGRAM
        VAR Local : INT; END_VAR";
    let project = json!({"stProgram":source, "scene":{"plcs":[{"name":"Line"},{"name":"Cell","runsOn":"app","connect":true}]},
        "controller":{"tasks":[{"name":"West","intervalMs":10,"priority":1,"plc":"line"},{"name":"East","intervalMs":10,"priority":1,"plc":"cell"}],
        "programs":[{"name":"A","type":"Station","task":"West"},{"name":"B","type":"Station","task":"East"}]}});
    let fields = json!([{"tag":"A.Beam","dir":"out"},{"tag":"Cell::B.Beam","dir":"out"}]);
    let cfg = controller(&project, &fields, 100).unwrap().config;
    assert_eq!(cfg["members"][1]["inputs"], json!(["B.Beam"]));
    assert!(
        !cfg["members"][1]["source"]
            .as_str()
            .unwrap()
            .contains("Local")
    );
    let state = sampled(
        &cfg,
        Tags::from_iter([("Cell::B.Beam".into(), true.into())]),
        1,
    );
    assert_eq!(state["outputs"]["A.Running"], false);
    assert_eq!(state["outputs"]["Cell::B.Running"], true);
}

#[test]
fn machine_and_device_links_bind_private_names_and_network_delays() {
    let source = "PROGRAM Station VAR_INPUT Inc: INT; END_VAR VAR_OUTPUT Count:INT; END_VAR Count := Count + Inc; END_PROGRAM";
    let device = "PROGRAM Receiver VAR_INPUT Taken, Feedback : INT; END_VAR VAR_OUTPUT CopyOut : INT; END_VAR CopyOut := Taken; END_PROGRAM";
    let task = json!({"name":"Cycle","intervalMs":10,"priority":1});
    let project = json!({"stProgram":source,"controller":{"tasks":[task],"programs":[
        {"name":"West","type":"Station","task":"Cycle","machinePlc":"One",
          "parameters":[{"value":3,"targets":[{"kind":"plc","variable":"Inc"}]}]},
        {"name":"East","type":"Receiver","task":"Cycle","machinePlc":"Two"}],
        "devices":[{"name":"Two","source":device,"scanMs":25,"tasks":[task],"programs":[{"name":"Main","type":"Receiver","task":"Cycle","binding":"East"}],
           "links":[{"from":"Main.CopyOut","to":"Main.Feedback"}]}],
        "connections":[{"id":"wire","delayMs":20}],
        "links":[{"from":"West.Count","to":"East.Taken","connection":"wire"}]}});
    let cfg = controller(&project, &json!([]), 100).unwrap().config;
    assert_eq!(cfg["members"][0]["networkOnly"], true);
    assert_eq!(cfg["members"][1]["parameters"]["West.Inc"], 3);
    assert_eq!(cfg["members"][2]["periodSec"], 0.025);
    assert_eq!(
        cfg["members"][2]["links"][0],
        json!({"from":"East.CopyOut","to":"East.Feedback"})
    );
    assert_eq!(cfg["network"][0]["delayMs"], 20);
    let state = sampled(&cfg, Tags::new(), 8);
    assert_eq!(state["outputs"]["West.Count"].as_f64(), Some(24.));
    let copied = state["outputs"]["East.CopyOut"].as_f64().unwrap();
    assert!(copied > 0. && copied < 24.);
    assert_eq!(state["watch"]["East.Feedback"].as_f64(), Some(copied - 3.));
    let writer = json!([{"dir":"out","tag":"East.Taken"}]);
    assert!(
        controller(&project, &writer, 100)
            .unwrap_err()
            .contains("writer")
    );
    let mut incompatible = project;
    incompatible["controller"]["devices"][0]["source"] = device.replace("INT", "DINT").into();
    let err = controller(&incompatible, &json!([]), 100).unwrap_err();
    assert!(err.contains("matching declared ports"), "{err}");
}

#[test]
fn machine_takes_referenced_declarations_in_source_order() {
    let source = "TYPE LineOnly : INT; Number : DINT; END_TYPE
        FUNCTION LineFn : INT VAR_INPUT Value : LineOnly; END_VAR LineFn := Value; END_FUNCTION
        FUNCTION Updated : Number VAR_INPUT Value : Number; END_VAR Updated := Value + 2; END_FUNCTION
        PROGRAM Station VAR_OUTPUT Total : Number; END_VAR
            (* Ignore LineFn, %IX1.2 and LineOnly. *)
            Total := Updated(Total);
        END_PROGRAM
        PROGRAM Elsewhere VAR Sensor AT %IX1.2 : BOOL; END_VAR END_PROGRAM";
    let project = json!({"stProgram":source,"controller":{
        "tasks":[{"name":"Cycle","intervalMs":10,"priority":1}],
        "programs":[{"name":"West","type":"Station","task":"Cycle","machinePlc":"One"}]
    }});
    let cfg = controller(&project, &json!([]), 100).unwrap().config;
    let machine = cfg["members"][1]["source"].as_str().unwrap();
    assert!(!machine.contains("LineOnly : INT"));
    assert!(!machine.contains("FUNCTION LineFn"));
    assert!(!machine.contains("PROGRAM Elsewhere"));
    assert!(machine.contains("FUNCTION Updated"));
    assert!(machine.contains("Number : DINT"));
    let state = sampled(&cfg, Tags::new(), 2);
    assert_eq!(state["outputs"]["West.Total"].as_f64(), Some(4.));
}

#[test]
fn machine_refuses_project_addresses_and_external_globals() {
    for declaration in [
        "VAR Eye AT %IX1.2 : BOOL; END_VAR",
        "VAR_EXTERNAL Eye : BOOL; END_VAR",
    ] {
        let source = format!("PROGRAM Cell {declaration} END_PROGRAM");
        let project = json!({"stProgram":source,"controller":{
            "tasks":[{"name":"Cycle","intervalMs":10,"priority":1}],
            "programs":[{"name":"West","type":"Cell","task":"Cycle","machinePlc":"One"}]
        }});
        let err = controller(&project, &json!([]), 100).unwrap_err();
        assert!(err.contains("named I/O"), "{err}");
    }
}

#[test]
fn implicit_ports_and_addresses_keep_their_scene_spelling() {
    let source = "VAR Eye, Run : BOOL; Seen AT %IX2.3 : BOOL; END_VAR Run := Eye AND Seen;";
    let fields = json!([{"dir":"out","tag":"Eye"},{"dir":"in","tag":"Run"}]);
    let cfg = controller(&json!({"stProgram":source}), &fields, 100)
        .unwrap()
        .config;
    assert_eq!(cfg["inputs"], json!(["%IX2.3", "Eye"]));
    assert_eq!(cfg["outputs"], json!(["Run"]));
    let state = sampled(
        &cfg,
        Tags::from_iter([("Eye".into(), true.into()), ("%IX2.3".into(), true.into())]),
        1,
    );
    assert_eq!(state["outputs"]["Run"], true);
}

#[test]
fn standalone_device_keeps_implicit_variables_and_addresses_private() {
    let source = "VAR Eye, Run : BOOL; Seen AT %IX2.3 : BOOL; END_VAR Run := Eye AND Seen;";
    let fields = json!([{"dir":"out","tag":"East::Eye"},{"dir":"in","tag":"East::Run"}]);
    let project = json!({"controller":{"tasks":[],"programs":[],"devices":[{
        "name":"East","source":source,"scanMs":10,
        "tasks":[{"name":"Cycle","intervalMs":10,"priority":1}],
        "programs":[{"name":"Main","task":"Cycle"}]
    }]}});
    let cfg = controller(&project, &fields, 100).unwrap().config;
    assert_eq!(
        cfg["members"][1]["inputs"],
        json!(["East::%IX2.3", "East::Eye"])
    );
    let state = sampled(
        &cfg,
        Tags::from_iter([
            ("East::Eye".into(), true.into()),
            ("East::%IX2.3".into(), true.into()),
        ]),
        1,
    );
    assert_eq!(state["outputs"]["East::Run"], true);
    assert_eq!(state["watch"]["East::Run"], true);
}
