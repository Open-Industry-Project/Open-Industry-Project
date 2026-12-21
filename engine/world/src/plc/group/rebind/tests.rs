use crate::World;
use serde_json::{Value, json};

fn start(runs: Value) -> World {
    let mut plan = crate::tests::factory();
    plan["hz"] = 100.into();
    let mut w = World::from_plan(plan).unwrap();
    assert!(
        w.attach_program(&json!({"type":"runProgram","runs":runs}), None)
            .unwrap()
    );
    w.step().unwrap();
    w.step().unwrap();
    w
}

#[test]
fn rebind_finishes_the_pending_scan_and_preserves_forces_and_source_edits() {
    let source = "VAR_INPUT Fixed : BOOL; END_VAR VAR_OUTPUT Always : BOOL; END_VAR
        VAR Eye, Run, Held : BOOL; Count : DINT; END_VAR
        Count := Count + 1; Run := NOT Eye; Always := Held;";
    let mut world = start(json!([{"controller":null,"source":source,"periodSec":0.01,
        "wired":{"inputs":[],"outputs":["Run"]}}]));
    assert_eq!(world.outputs()["Run"], true);
    assert!(
        world
            .control(&json!({"type":"rebindProgram","wired":{
        "inputs":["Eye","Eye","Unknown","Always"],"outputs":["Eye","Run","Count","Fixed"]}}))
            .unwrap()
    );
    assert_eq!(world.scans(), 2);
    world.input("Eye", true.into()).unwrap();
    world
        .plc_command(&json!({"type":"setForces","forces":{"Held":true}}))
        .unwrap();
    assert!(
        world
            .apply_program(&source.replace("+ 1", "+ 2"), false)
            .unwrap()
    );
    world.step().unwrap();
    assert_eq!(world.outputs()["Run"], true);
    world.step().unwrap();
    assert_eq!(world.scans(), 3);
    assert_eq!(world.outputs()["Run"], false);
    assert_eq!(world.outputs()["Always"], true);
    assert_eq!(world.outputs()["Count"], 4.);
    assert_eq!(world.outputs().len(), 3);
}

#[test]
fn rebind_selects_sparse_cells_and_holds_the_old_image_until_publication() {
    let source = "PROGRAM Reader
        VAR Samples : ARRAY[-3..9999] OF DINT; Labels : ARRAY[-3..9999] OF STRING[8]; END_VAR
        END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM Line WITH T : Reader;
        END_RESOURCE END_CONFIGURATION";
    let mut world = start(json!([{"controller":null,"source":source,"wired":{
        "inputs":[],"outputs":["Samples[-3]"]}}]));
    world
        .plc_command(&json!({"type":"writePlcVars","values":{"Line.Labels[9999]":"ready"}}))
        .unwrap();
    assert!(
        world
            .control(&json!({"type":"rebindProgram","wired":{
        "inputs":["Samples[-3]"],"outputs":["Samples[9999]","Labels[9999]","Samples[10000]"]}}))
            .unwrap()
    );
    world.input("Samples[-3]", 17.into()).unwrap();
    world.step().unwrap();
    assert!(world.outputs().contains_key("Samples[-3]"));
    world.step().unwrap();
    assert_eq!(world.plc_watch("Samples[-3]").unwrap(), 17.);
    assert_eq!(world.outputs()["Samples[9999]"], 0.);
    assert_eq!(world.outputs()["Labels[9999]"], "ready");
    assert_eq!(world.outputs().len(), 2);
    assert!(world.apply_program(source, false).unwrap());
}

#[test]
fn wire_names_match_initial_binding_while_watch_ignores_case() {
    for last in [2, 9999] {
        let source = format!(
            "TYPE Sensor : STRUCT Ready : BOOL; END_STRUCT; END_TYPE
            PROGRAM Panel
            VAR Motor : BOOL; Eyes : ARRAY[-2..{last}] OF Sensor; END_VAR
            Motor := TRUE; Eyes[-2].Ready := TRUE;
            END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
            TASK T(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM Line WITH T : Panel;
            END_RESOURCE END_CONFIGURATION"
        );
        let wired = json!({"inputs":[], "outputs":["motor", "line.Motor",
            "eyes[-2].Ready", "Eyes[-2].ready", "Line.EYES[0].Ready",
            "Eyes[+1].Ready", "Eyes[01].Ready", "Eyes[-0].Ready",
            "Line.Eyes[0].Ready", "Eyes[-2].Ready"]});
        let run = |ports: Value| json!([{"controller":null,"source":source,"wired":ports}]);
        let direct = start(run(wired.clone()));
        let mut edited = start(run(json!({"inputs":[],"outputs":[]})));
        assert!(
            edited
                .control(&json!({"type":"rebindProgram","wired":wired}))
                .unwrap()
        );
        edited.step().unwrap();
        edited.step().unwrap();
        assert_eq!(edited.plc_watch("motor").unwrap(), true);
        assert_eq!(edited.plc_watch("lINe.eyes[-2].READY").unwrap(), true);
        assert_eq!(edited.outputs(), direct.outputs());
        assert_eq!(edited.outputs()["Eyes[-2].Ready"], true);
        assert_eq!(edited.outputs()["Line.Eyes[0].Ready"], false);
        assert_eq!(edited.outputs().len(), 2);
    }
}

#[test]
fn located_global_keeps_its_watch_name_and_binds_by_address() {
    for address in ["%IX0.1", "%QX0.1", "%MX0.1"] {
        let source = format!(
            "VAR_GLOBAL RUN AT {address} : BOOL; END_VAR
            PROGRAM Panel VAR_OUTPUT Run : BOOL; END_VAR Run := TRUE; END_PROGRAM
            CONFIGURATION C RESOURCE R ON PLC
            TASK T(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM Line WITH T : Panel;
            END_RESOURCE END_CONFIGURATION"
        );
        let world = start(json!([{"controller":null,"source":source,
            "wired":{"inputs":[],"outputs":[]}}]));
        assert_eq!(world.outputs()["Line.Run"], true);
        assert!(!world.outputs().contains_key("Run"));
        assert_eq!(world.plc_watch("Run").unwrap(), false);
        if address.starts_with("%Q") {
            assert_eq!(world.outputs()[address], false);
        }
    }
}

#[test]
fn global_array_reserves_the_base_name_across_bounds_and_spelling() {
    let source = "VAR_GLOBAL CELLS : ARRAY[-2..0] OF DINT; END_VAR
        PROGRAM Panel VAR_OUTPUT Cells : ARRAY[0..3] OF DINT; END_VAR
        Cells[0] := 41; Cells[3] := 43; END_PROGRAM
        CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM Line WITH T : Panel;
        END_RESOURCE END_CONFIGURATION";
    let wired =
        json!({"inputs":[], "outputs":["CELLS[0]", "Cells[0]", "Cells[3]", "Line.Cells[3]"]});
    let run = |ports: Value| json!([{"controller":null,"source":source,"wired":ports}]);
    let direct = start(run(wired.clone()));
    let mut edited = start(run(json!({"inputs":[],"outputs":[]})));
    assert!(
        edited
            .control(&json!({"type":"rebindProgram","wired":wired}))
            .unwrap()
    );
    edited.step().unwrap();
    edited.step().unwrap();
    assert_eq!(edited.outputs(), direct.outputs());
    assert_eq!(edited.outputs().len(), 2);
    assert_eq!(edited.outputs()["CELLS[0]"], 0.);
    assert_eq!(edited.outputs()["Line.Cells[3]"], 43.);
    assert_eq!(edited.plc_watch("Cells[0]").unwrap(), 0.);
    assert_eq!(edited.plc_watch("Line.Cells[0]").unwrap(), 41.);
    assert_eq!(edited.plc_watch("cells[3]").unwrap(), 43.);
}

#[test]
fn rebind_only_changes_the_named_controller() {
    let run = |name: Value| {
        json!({"controller":name,"source":"VAR N : DINT; END_VAR N := N + 1;",
        "periodSec":0.01,"wired":{"inputs":[],"outputs":["N"]}})
    };
    let mut world = start(json!([run(Value::Null), run("Other".into())]));
    assert!(
        world
            .control(
                &json!({"type":"rebindProgram","controller":"Other","wired":{
        "inputs":["N"],"outputs":[]}})
            )
            .unwrap()
    );
    world.input("Other::N", 25.into()).unwrap();
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(world.outputs().len(), 1);
    assert_eq!(world.outputs()["N"], 3.);
    assert_eq!(world.plc_frame(false).unwrap()["inputs"]["Other::N"], 25.);
}

#[test]
fn rebind_moves_network_array_pins_without_dropping_delayed_samples() {
    let source = "PROGRAM Station
        VAR_INPUT Rx : ARRAY[-1..65536] OF DINT; END_VAR
        VAR_OUTPUT Tx : ARRAY[-1..65536] OF DINT; Seen : DINT; END_VAR
        Tx[65536] := Tx[65536] + 1;
        Tx[0] := -7;
        Seen := Rx[-1];
        END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM Main WITH T : Station;
        END_RESOURCE END_CONFIGURATION";
    let machine = |name: &str| {
        json!({
            "controller":format!("$machine/{name}"), "machinePlc":name, "source":source,
            "instances":[name], "device":{"name":name,"bindings":[{"local":"Main","publicName":name}]},
            "wired":{"inputs":[],"outputs":[]}
        })
    };
    let mut world = start(json!([
        {"controller":null,"source":"","instances":[],
            "network":[{"from":"West.Tx[65536]","to":"East.Rx[-1]","delayMs":20}]},
        machine("West"), machine("East")
    ]));
    assert_eq!(world.outputs()["West.Tx[65536]"], 1.);
    let rebind = |name: &str, inputs: &[&str], outputs: &[&str]| {
        json!({"type":"rebindProgram","controller":format!("$machine/{name}"),
            "wired":{"inputs":inputs,"outputs":outputs}})
    };
    // Scan two has sampled 1 for delivery on scan four. Insert a part
    // port ahead of each endpoint, then remove both on a later boundary.
    assert!(
        world
            .control(&rebind("West", &[], &["West.Tx[0]"]))
            .unwrap()
    );
    assert!(
        world
            .control(&rebind("East", &["East.Rx[0]"], &[]))
            .unwrap()
    );
    world.input("East.Rx[0]", 44.into()).unwrap();
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(world.outputs()["East.Seen"], 0.);
    assert_eq!(world.outputs()["West.Tx[0]"], -7.);
    world.step().unwrap();
    assert_eq!(world.outputs()["East.Seen"], 1.);
    assert_eq!(world.plc_watch("East.Rx[0]").unwrap(), 44.);
    assert!(world.control(&rebind("West", &[], &[])).unwrap());
    assert!(world.control(&rebind("East", &[], &[])).unwrap());
    assert_eq!(world.outputs()["East.Seen"], 2.);
    for expected in [2., 3., 4., 5.] {
        world.step().unwrap();
        assert_eq!(world.outputs()["East.Seen"], expected);
    }
    assert!(!world.outputs().contains_key("West.Tx[0]"));
}

#[test]
fn declined_rebind_leaves_the_pending_scan_for_handoff() {
    let mut world = start(json!([{"controller":null,"periodSec":0.01,
        "source":"VAR N : DINT; END_VAR N := N + 1;",
        "wired":{"inputs":[],"outputs":["N"]}}]));
    let change = json!({"type":"rebindProgram","wired":{
        "inputs":[],"outputs":[],"links":[{"from":"N","to":"Other"}]}});
    assert!(!world.control(&change).unwrap());
    assert_eq!(world.scans(), 1);
    assert_eq!(world.outputs()["N"], 1.);
    world.step().unwrap();
    assert_eq!(world.outputs()["N"], 2.);
}

#[test]
fn rebind_installs_only_selected_declared_array_elements() {
    for last in [2, 9999] {
        let source = format!(
            "PROGRAM Panel
            VAR_INPUT Eyes : ARRAY[0..{last}] OF BOOL; END_VAR
            VAR_OUTPUT Lamps : ARRAY[0..{last}] OF BOOL; END_VAR
            Lamps[0] := NOT Eyes[1]; Lamps[{last}] := TRUE;
            END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
            TASK T(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM Line WITH T : Panel;
            END_RESOURCE END_CONFIGURATION"
        );
        let mut world = start(json!([{"controller":null,"source":source,
            "wired":{"inputs":["Eyes[1]"],"outputs":["Lamps[0]"]}}]));
        assert_eq!(world.outputs().len(), 1);
        assert_eq!(world.outputs()["Lamps[0]"], true);
        assert!(world.input("Eyes[0]", true.into()).is_err());
        let lamp = format!("Lamps[{last}]");
        let change = json!({"type":"rebindProgram","wired":{
            "inputs":["Lamps[1]"],"outputs":["Eyes[0]",lamp]}});
        assert!(world.control(&change).unwrap());
        assert!(world.input("Eyes[1]", true.into()).is_err());
        world.step().unwrap();
        world.step().unwrap();
        assert_eq!(world.outputs().len(), 1);
        assert_eq!(world.outputs()[&lamp], true);
    }
}

#[test]
fn a_controller_without_part_bindings_keeps_its_declared_array_ports() {
    let source = "VAR_INPUT Eyes : ARRAY[0..2] OF BOOL; END_VAR
                  VAR_OUTPUT Lamps : ARRAY[0..2] OF BOOL; END_VAR Lamps[2] := Eyes[1];";
    let mut world = start(json!([{"controller":null,"source":source,"periodSec":0.01}]));
    assert_eq!(world.outputs().len(), 3);
    world.input("Eyes[1]", true.into()).unwrap();
    world.step().unwrap();
    assert_eq!(world.outputs()["Lamps[2]"], true);
}

#[test]
fn explicit_part_bindings_keep_aggregate_watch_paths_private() {
    for section in ["VAR", "VAR_GLOBAL", "VAR_OUTPUT"] {
        let source = format!(
            "TYPE Result : STRUCT Active : BOOL; Ended : BOOL; END_STRUCT; END_TYPE
            {section} Status : Result; Matrix : ARRAY[0..1,0..1] OF BOOL; END_VAR
            Status.Active := NOT Status.Ended; Matrix[1,0] := Status.Active;"
        );
        let mut world = start(json!([{"controller":null,"source":source,"periodSec":0.01,
            "wired":{"inputs":["Status.Ended"],"outputs":["Status.Active","Matrix[1,0]"]}}]));
        assert!(world.outputs().is_empty());
        assert!(world.input("Status.Ended", true.into()).is_err());
        assert_eq!(world.plc_watch("Status.Active").unwrap(), true);
        assert_eq!(world.plc_watch("Matrix[1,0]").unwrap(), true);
    }
}

#[test]
fn explicit_part_bindings_keep_long_word_addresses_local_but_export_named_lreal() {
    let source = "VAR Sample AT %IL0 : LREAL; Total AT %QL0 : LREAL; END_VAR
        VAR_OUTPUT Reading : LREAL; END_VAR Total := Sample + 1.5; Reading := Total;";
    let wired = json!({"inputs":["%IL0","Sample"],"outputs":["%QL0","Total"]});
    let mut world = start(json!([{"controller":null,"source":source,"wired":wired}]));
    assert!(world.input("%IL0", 5.into()).is_err());
    assert!(world.input("Sample", 5.into()).is_err());
    assert_eq!(world.outputs().len(), 1);
    assert_eq!(world.outputs()["Reading"], 1.5);
    assert_eq!(world.plc_watch("Total").unwrap(), 1.5);
    assert_eq!(world.plc_watch("%QL0").unwrap(), 1.5);
}

#[test]
fn explicit_part_bindings_preserve_wide_integers_only_in_watch() {
    let source = "VAR_INPUT Inert : LINT; END_VAR VAR_OUTPUT Wide : LINT; END_VAR
        VAR Rows : ARRAY[-1..1] OF LINT; Sample AT %IL0 : LINT; END_VAR
        Wide := LINT#9007199254740993; Rows[1] := -9;";
    let wired = json!({"inputs":["Inert","%IL0"],"outputs":["Wide","Rows[1]"]});
    let mut world = start(json!([{"controller":null,"source":source,"wired":wired}]));
    assert!(world.input("%IL0", 1.into()).is_err());
    assert!(world.input("Inert", 1.into()).is_err());
    assert!(world.outputs().is_empty());
    assert!(
        world
            .control(&json!({"type":"rebindProgram","wired":wired}))
            .unwrap()
    );
    world.step().unwrap();
    world.step().unwrap();
    assert!(world.outputs().is_empty());
    assert_eq!(world.plc_watch("Wide").unwrap(), "9007199254740993");
    assert_eq!(world.plc_watch("Rows[1]").unwrap(), -9);
    assert_eq!(world.plc_watch("%IL0").unwrap(), 0);
}
