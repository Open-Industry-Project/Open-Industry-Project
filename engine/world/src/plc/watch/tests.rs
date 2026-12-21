use super::*;

fn replacement(source: &str, period: f64) -> Value {
    json!({"type":"runProgram","runs":[{"controller":null,"periodSec":period,"source":source}]})
}

fn indicator() -> World {
    let mut plan = crate::tests::factory();
    plan["parts"] = json!([{"id":"light","ops":[
        {"kind":"indicator","requires":-1,"tag":"A","lamp":"lit"}
    ]}]);
    let mut world = World::from_plan(plan).unwrap();
    let a = replacement("VAR_OUTPUT A:BOOL; END_VAR A:=TRUE;", 0.01);
    assert!(world.attach_program(&a, None).unwrap());
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], true);
    world
}

#[test]
fn old_outputs_hold_until_the_replacement_releases() {
    let mut world = indicator();
    world.stop_program();
    assert!(world.plc_frame(false).is_none());
    world.step().unwrap();
    assert_eq!(world.outputs()["A"], true);
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], true);
    let b = replacement("VAR_OUTPUT B:BOOL; END_VAR B:=TRUE;", 0.05);
    assert!(world.attach_program(&b, None).unwrap());
    assert!(!world.driven.contains_key("A"));
    assert!(world.driven.contains_key("B"));
    for _ in 0..2 {
        world.step().unwrap();
        assert_eq!(world.plc_frame(false).unwrap()["outputs"], json!({}));
        assert_eq!(world.outputs()["A"], true);
        assert_eq!(world.frames().next().unwrap().1.lamps["lit"], true);
    }
    world.step().unwrap();
    assert_eq!(
        world.plc_frame(false).unwrap()["outputs"],
        json!({"B":true})
    );
    assert!(!world.outputs().contains_key("A"));
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], false);
}

#[test]
fn a_fast_peer_publishes_without_the_previous_controllers_slow_output() {
    let mut world = indicator();
    let group = json!({"type":"runProgram","runs":[
        {"controller":"Peer","periodSec":0.01,"source":"VAR_OUTPUT B:BOOL; END_VAR B:=TRUE;"},
        {"controller":null,"periodSec":0.05,"source":"VAR_OUTPUT A:BOOL; END_VAR A:=TRUE;"}
    ]});
    assert!(world.attach_program(&group, None).unwrap());
    world.step().unwrap();
    assert_eq!(
        world.plc_frame(false).unwrap()["outputs"],
        json!({"Peer::B":true})
    );
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], false);
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], true);

    let empty = replacement("VAR LocalValue:DINT; END_VAR LocalValue:=1;", 0.01);
    assert!(world.attach_program(&empty, None).unwrap());
    world.step().unwrap();
    assert!(world.outputs().is_empty());
    assert!(world.driven.is_empty());
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], false);
}

#[test]
fn rewiring_holds_each_previous_image_until_its_own_scan() {
    let mut plan = crate::tests::factory();
    plan["hz"] = 100.into();
    plan["parts"] = json!([{"id":"light","ops":[
        {"kind":"indicator","requires":-1,"tag":"A","lamp":"lit"}
    ]}]);
    let mut world = World::from_plan(plan).unwrap();
    let run = |name: Value, period: f64| {
        json!({
            "controller":name, "periodSec":period, "wired":{"inputs":[],"outputs":["A"]},
            "source":"VAR A, B, C:BOOL; END_VAR A:=TRUE; B:=TRUE; C:=TRUE;"
        })
    };
    let group = json!({"type":"runProgram","runs":[run(Value::Null,0.03),run("Peer".into(),0.01)]});
    assert!(world.attach_program(&group, None).unwrap());
    for _ in 0..4 {
        world.step().unwrap();
    }
    for (controller, output) in [(None, "B"), (None, "C"), (Some("Peer"), "B")] {
        assert!(world.control(&json!({
            "type":"rebindProgram","controller":controller,"wired":{"inputs":[],"outputs":[output]}
        })).unwrap());
    }
    assert_eq!(
        world.plc_frame(false).unwrap()["outputs"],
        json!({"A":true,"Peer::A":true})
    );
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(
        world.plc_frame(false).unwrap()["outputs"],
        json!({"A":true,"Peer::B":true})
    );
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], true);
    world.step().unwrap();
    assert_eq!(
        world.plc_frame(false).unwrap()["outputs"],
        json!({"C":true,"Peer::B":true})
    );
    assert_eq!(world.outputs().len(), 2);
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], false);
}

#[test]
fn stopping_a_machine_before_its_first_release_publishes_the_offline_image() {
    let mut world = indicator();
    let group = json!({"type":"runProgram","runs":[{
        "controller":"$machine/Cell","machinePlc":"Cell","periodSec":1.,
        "source":"VAR_OUTPUT B:BOOL; END_VAR B:=TRUE;"
    }]});
    assert!(world.attach_program(&group, None).unwrap());
    world
        .plc_command(&json!({"type":"controlMachinePlc","name":"Cell","action":"stop"}))
        .unwrap();
    assert_eq!(world.scans(), 0);
    assert_eq!(
        world.plc_frame(false).unwrap()["outputs"],
        json!({"B":false})
    );
    assert!(!world.outputs().contains_key("A"));
    world.step().unwrap();
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], false);
}

#[test]
fn an_external_writer_can_keep_a_retired_pin_and_release_it_to_zero() {
    let mut world = indicator();
    let send = |w: &mut World, tags: Value| {
        assert!(w.control(&json!({"type":"setTags","tags":tags})).unwrap());
    };
    assert!(
        world
            .control(&json!({"type":"setDrivenTags","tags":["A","B"]}))
            .unwrap()
    );
    send(&mut world, json!({"A":true, "B":false}));
    let b = replacement("VAR_OUTPUT B:BOOL; END_VAR B:=TRUE;", 0.01);
    assert!(world.attach_program(&b, None).unwrap());
    world.step().unwrap();
    assert!(world.driven.contains_key("A"));
    assert_eq!(
        world.plc_frame(false).unwrap()["outputs"],
        json!({"B":true})
    );
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], true);
    assert_eq!(world.bus.command(world.bus.drive("B")), 0.);
    send(&mut world, json!({}));
    world.step().unwrap();
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], false);
    assert_eq!(world.bus.command(world.bus.drive("B")), 1.);
}

#[test]
fn replacement_reorders_output_pins_and_changes_types_without_leaking_old_values() {
    let mut world = indicator();
    let attach = |w: &mut World, source: &str| {
        assert!(w.attach_program(&replacement(source, 0.01), None).unwrap());
        assert_eq!(w.plc_frame(false).unwrap()["outputs"], json!({}));
        w.step().unwrap();
    };
    attach(
        &mut world,
        "VAR_OUTPUT A:DINT; B:STRING; END_VAR A:=17; B:='on';",
    );
    assert_eq!(world.outputs()["A"], 17.);
    assert_eq!(world.outputs()["B"], "on");
    attach(
        &mut world,
        "VAR_OUTPUT B:DINT; A:STRING; END_VAR B:=42; A:='idle';",
    );
    assert_eq!(world.outputs().keys().collect::<Vec<_>>(), ["B", "A"]);
    assert_eq!(world.outputs()["A"], "idle");
    assert_eq!(world.outputs()["B"], 42.);
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], false);
    assert_eq!(world.bus.command(world.bus.drive("B")), 42.);
    attach(&mut world, "VAR_OUTPUT A:BOOL; B:BOOL; END_VAR A:=TRUE;");
    assert_eq!(
        world.plc_frame(false).unwrap()["outputs"],
        json!({"A":true,"B":false})
    );
    assert_eq!(world.frames().next().unwrap().1.lamps["lit"], true);
}

fn controller() -> Plc {
    Plc::new(&json!({"source":"PROGRAM Count
        VAR_INPUT start: BOOL; END_VAR
        VAR n: DINT; timer: TON; state: WORD; END_VAR
        VAR_OUTPUT result: DINT; ok: BOOL; END_VAR
        timer(IN:=start,PT:=T#20ms);
        n:=n+1; result:=n; ok:=timer.Q;
        END_PROGRAM
        CONFIGURATION C RESOURCE R ON PLC
        TASK Cyclic(INTERVAL:=T#10ms, PRIORITY:=1);
        PROGRAM Main WITH Cyclic : Count;
        END_RESOURCE END_CONFIGURATION",
        "inputs":["start"],"aliases":{"start":"Main.start"},"hz":100}))
    .unwrap()
}

#[test]
fn watch_reads_nested_pins_without_advancing_a_scan() {
    let mut plc = controller();
    let mut out = Tags::new();
    assert!(
        plc.command(&json!({"type":"writePlcVars","values":{"Main.n":12,"Main.missing":5}}))
            .is_err()
    );
    assert_eq!(plc.frame(&out, true)["watch"]["Main.n"], json!(0.));
    let mut input = Tags::new();
    input.insert("start".into(), true.into());
    for _ in 0..3 {
        plc.scan(&input, &mut out).unwrap();
    }
    let hash = plc.hash();
    let state = plc.frame(&out, true);
    assert_eq!(state["scansRun"], 3);
    assert_eq!(state["scanTimes"][0]["task"], "Cyclic");
    assert_eq!(state["inputs"]["start"], true);
    assert_eq!(state["watch"]["Main.timer.Q"], true);
    assert_eq!(state["outputs"]["Main.ok"], true);
    assert_eq!(state["watch"]["Main.n"].as_f64(), Some(3.));
    assert!(plc.frame(&out, false).get("watch").is_none());
    plc.command(&json!({"type":"resetScanTimes"})).unwrap();
    assert_eq!(plc.frame(&out, true)["scanTimes"][0]["scans"], 0);
    assert_eq!(plc.hash(), hash);
}

#[test]
fn wide_subscripts_scan_and_fault_at_the_original_port() {
    let source = "VAR_INPUT Eyes: ARRAY[0..9999] OF BOOL; END_VAR
        VAR_OUTPUT Lamps: ARRAY[0..9999] OF BOOL; END_VAR
        VAR i:DINT; END_VAR FOR i:=0 TO 9999 DO Lamps[i]:=NOT Eyes[i]; END_FOR;";
    let mut controller = super::super::Group::new(&json!({
        "source":source,"hz":100,"inputs":["Eyes[8192]"],"outputs":["Lamps[9999]"]
    }))
    .unwrap();
    let mut out = Tags::new();
    let input = Tags::from_iter([("Eyes[8192]".into(), true.into())]);
    controller.scan(1, &input, &mut out).unwrap();
    let high = controller.bind_watch("Lamps[9999]").unwrap();
    let middle = controller.bind_watch("Lamps[8192]").unwrap();
    assert_eq!(controller.read_watch(&high), true);
    assert_eq!(controller.read_watch(&middle), false);
    controller
        .command(
            &json!({"type":"setForces","forces":{"Lamps[9999]":false}}),
            &mut out,
        )
        .unwrap();
    controller.scan(2, &input, &mut out).unwrap();
    assert_eq!(controller.read_watch(&high), false);

    let source = "VAR before:DINT:=7; Counts: ARRAY[-10..9989] OF DINT; after:DINT:=9; i,j,result:DINT; END_VAR
        Counts[i]:=712; result:=Counts[j];";
    let mut plc = Plc::new(&json!({"source":source,"hz":100})).unwrap();
    plc.command(&json!({"type":"writePlcVars","values":{"i":9989,"j":9989}}))
        .unwrap();
    plc.scan(&Tags::new(), &mut out).unwrap();
    assert_eq!(plc.frame(&out, true)["watch"]["result"], json!(712.));
    for (i, j) in [(-11, 0), (9990, 0), (0, -11), (0, 9990)] {
        plc.restart().unwrap();
        plc.command(&json!({"type":"writePlcVars","values":{"i":i,"j":j}}))
            .unwrap();
        let err = plc.scan(&Tags::new(), &mut out).unwrap_err();
        assert!(
            err.contains(&format!("array index {} out of bounds [-10..9989]", i + j)),
            "{err}"
        );
        let column = source
            .lines()
            .nth(1)
            .unwrap()
            .find(if i != 0 { "Counts[i]" } else { "Counts[j]" })
            .unwrap()
            + 1;
        assert!(
            err.ends_with(&format!("(line 2, column {column})")),
            "{err}"
        );
        let state = plc.frame(&out, true);
        assert_eq!(state["watch"]["before"], json!(7.));
        assert_eq!(state["watch"]["after"], json!(9.));
    }
}

#[test]
fn generated_chart_values_are_observable_and_read_only() {
    let plc = Plc::new(&json!({"hz":100,"source":"VAR active: BOOL; END_VAR
        INITIAL_STEP Home : Drive(N); END_STEP
        ACTION Drive : active := TRUE; END_ACTION"}))
    .unwrap();
    let cells = &plc.watch.cells;
    let name = cells.trial_names().find(|s| s.starts_with("SFC_")).unwrap();
    assert!(cells.probe(name).is_some());
    assert!(
        !cells
            .writable_values()
            .iter()
            .any(|key| key.eq_ignore_ascii_case(name))
    );
    assert!(
        cells
            .holds(&Tags::from_iter([(name.to_owned(), Value::Bool(true))]))
            .is_err()
    );
}

#[test]
fn indexed_watch_checks_arena_extent_and_resolves_a_bare_nested_pin() {
    let mut cfg = controller().config;
    cfg["watchSize"] = json!(32);
    assert!(Plc::new(&cfg).is_err());
    cfg["watchSize"] = json!(65536);
    cfg["watchInstance"] = json!("Main.");
    let mut group = super::super::Group::new(&cfg).unwrap();
    let mut outputs = Tags::new();
    group
        .command(&json!({"type":"setForces","forces":{"n":8}}), &mut outputs)
        .unwrap();
    group.scan(1, &Tags::new(), &mut outputs).unwrap();
    let probe = group.bind_watch("timer.Q").unwrap();
    assert_eq!(group.read_watch(&probe), false);
    assert_eq!(outputs["Main.result"].as_f64(), Some(8.));
    let arenas = group.watch_arenas().unwrap();
    assert_eq!(arenas.len(), 1);
    assert_eq!(arenas[0].len(), 65536);
    assert!(group.frame(&outputs, false).get("watch").is_none());
}

#[test]
fn device_names_isolate_identical_programs_and_route_private_writes_after_replay() {
    let source = "VAR_GLOBAL Rate : DINT := 1; END_VAR
        PROGRAM Station
        VAR_EXTERNAL Rate : DINT; END_VAR
        VAR_INPUT Go : BOOL; END_VAR
        VAR_OUTPUT Count : DINT; END_VAR
        IF Go THEN Count := Count + Rate; END_IF;
        END_PROGRAM
        CONFIGURATION C RESOURCE R ON PLC
        TASK Cycle(INTERVAL:=T#10ms, PRIORITY:=1);
        PROGRAM Main WITH Cycle : Station;
        END_RESOURCE END_CONFIGURATION";
    let runs = [
        json!({"controller":null,"source":"","instances":[],"network":[]}),
        json!({"controller":"$machine/West","machinePlc":"West","source":source,
            "instances":["Left"],"device":{"name":"West","bindings":[{"local":"Main","publicName":"Left"}]}}),
        json!({"controller":"$machine/East","machinePlc":"East","source":source,
            "instances":[],"device":{"name":"East","bindings":[]}}),
    ];
    let config = crate::scene::controller_for_runs(&runs, None, 100)
        .unwrap()
        .unwrap()
        .config;
    let mut group = super::super::Group::new(&config).unwrap();
    let mut outputs = Tags::new();
    group
        .command(
            &json!({"type":"writePlcVars","values":{"East::Rate":8}}),
            &mut outputs,
        )
        .unwrap();
    group
        .command(
            &json!({"type":"setForces","forces":{"Left.Go":true,"East::Main.Go":true}}),
            &mut outputs,
        )
        .unwrap();
    group.scan(1, &Tags::new(), &mut outputs).unwrap();
    let state = group.frame(&outputs, true);
    assert_eq!(state["watch"]["Left.Count"].as_f64(), Some(1.));
    assert_eq!(state["watch"]["East::Main.Count"].as_f64(), Some(8.));
    assert_eq!(state["watch"]["West::Rate"].as_f64(), Some(1.));
    assert!(state["watch"].get("Main.Count").is_none());
    assert_eq!(outputs["Left.Count"].as_f64(), Some(1.));
    assert_eq!(outputs["East::Main.Count"].as_f64(), Some(8.));
    let access = group.writable_scalars();
    assert!(access.contains(&("LEFT.COUNT", ScalarAccess::Bits(32))));
    assert!(access.contains(&("EAST::MAIN.COUNT", ScalarAccess::Bits(32))));
    assert!(!access.iter().any(|(n, _)| *n == "COUNT"));
}

#[test]
fn writable_names_include_aliases_and_exclude_read_only_and_wide_cells() {
    let plc = Plc::new(&json!({"source":"PROGRAM Line
        VAR inputValue: BOOL; trigger: R_TRIG; amount: LINT; labelText: STRING; END_VAR
        VAR CONSTANT maxValue: INT := 10; END_VAR
        trigger(CLK := inputValue);
        END_PROGRAM","aliases":{"start":"inputValue"}}))
    .unwrap();
    let names = plc.watch.cells.writable();
    assert!(names.iter().any(|n| n == "START"));
    assert!(names.iter().any(|n| n == "INPUTVALUE"));
    assert!(!names.iter().any(|n| matches!(
        n.as_str(),
        "AMOUNT" | "LABELTEXT" | "MAXVALUE" | "TRIGGER.CLK"
    )));
}

#[test]
fn operator_scalar_table_carries_exact_holds_and_only_addressable_bits() {
    let mut plc = Plc::new(&json!({
        "source":"VAR Ticket : ULINT; Seen : ULINT; SignedValue : LINT;
            Flags AT %MD0 : DWORD; Counter : CTU_LINT; LabelText : STRING; END_VAR
            VAR CONSTANT LimitValue : INT := 7; END_VAR
            Ticket := 0; Seen := Ticket;",
        "aliases":{"Serial":"Ticket"}
    }))
    .unwrap();
    let table = json!(plc.writable_scalars().collect::<Vec<_>>());
    for (name, access) in [
        ("TICKET", json!(64)),
        ("SERIAL", json!(64)),
        ("SIGNEDVALUE", json!(64)),
        ("FLAGS", json!(32)),
        ("%MD0", json!(32)),
        ("COUNTER.CV", json!(64)),
        ("COUNTER.PV", json!("widePin")),
        ("LABELTEXT", json!("text")),
    ] {
        assert!(
            table.as_array().unwrap().contains(&json!([name, access])),
            "{name} {table}"
        );
    }
    assert!(
        !table
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row[0] == "LIMITVALUE")
    );
    plc.command(
        &json!({"type":"setForces","forces":{"serial":"18446744073709551615","%MD0.31":true}}),
    )
    .unwrap();
    for (name, value) in [
        ("Ticket", json!("-1")),
        ("Serial", json!("18446744073709551616")),
        ("SignedValue", json!("-9223372036854775809")),
        ("Flags.32", json!(true)),
        ("Counter.PV.0", json!(true)),
        ("LabelText", json!("12")),
    ] {
        let error = plc
            .command(&json!({"type":"setForces","forces":{(name):value}}))
            .unwrap_err();
        assert!(error.contains(name), "{error}");
    }
    plc.scan(&Tags::new(), &mut Tags::new()).unwrap();
    for (name, value) in [
        ("Seen", json!("18446744073709551615")),
        ("Flags.31", json!(true)),
    ] {
        assert_eq!(
            plc.watch
                .cells
                .probe(name)
                .unwrap()
                .read(plc.program.arena()),
            value
        );
    }
}

#[test]
fn compact_array_checks_bind_cells_without_listing_all_elements() {
    let source = "VAR Dormant : ARRAY[-3..9999] OF DINT; Mark : INT; END_VAR
        Mark := Mark + 1;";
    let mut g = super::super::Group::new(&json!({
        "source":source, "hz":100, "periodSec":0.005
    }))
    .unwrap();
    let low = g.bind_watch("dormant[-3]").unwrap();
    let high = g.bind_watch("Dormant[9999]").unwrap();
    let bit = g.bind_watch("Dormant[9999].2").unwrap();
    for invalid in [
        "Dormant[-4]",
        "Dormant[10000]",
        "Dormant[9999].32",
        "Dormant[1.2]",
    ] {
        assert!(g.bind_watch(invalid).is_none(), "{invalid}");
    }
    g.observe_trial([(1, &low), (2, &high), (3, &bit)].into_iter());
    let mut out = Tags::new();
    g.command(
        &json!({"type":"writePlcVars","values":{"Dormant[-3]":9,"Dormant[9999]":5}}),
        &mut out,
    )
    .unwrap();
    g.scan(1, &Tags::new(), &mut out).unwrap();
    let samples: Vec<_> = g
        .trial_scans()
        .flat_map(|(_, row)| row.iter().cloned())
        .collect();
    assert_eq!(samples, [(1, json!(9.)), (2, json!(5.)), (3, json!(true))]);
    assert_eq!(g.listed_names().collect::<Vec<_>>(), ["Mark"]);
    assert_eq!(g.writable().len(), 1);
    assert_eq!(
        json!(g.writable_arrays()),
        json!([["DORMANT", -3, 9999, 32]])
    );
    assert_eq!(g.frame(&out, true)["watch"], json!({"Mark":2.}));
}

#[test]
fn wired_banks_advertise_columns_without_repeating_each_operator_key() {
    let names = |base: &str| {
        (0..10_000)
            .map(|i| format!("{base}[{i}]"))
            .collect::<Vec<_>>()
    };
    let mut plc = Plc::new(&json!({
        "source": "VAR_INPUT Eyes : ARRAY[0..9999] OF BOOL; END_VAR
                   VAR_OUTPUT Lamps : ARRAY[0..9999] OF DINT; END_VAR",
        "hz":100, "inputs":names("Eyes"), "outputs":names("Lamps"),
        "aliases":{"lastLamp":"Lamps[9999]"}
    }))
    .unwrap();
    assert_eq!(plc.watch.cells.listed_names().count(), 20_000);
    assert_eq!(plc.writable_scalars().count(), 1);
    assert_eq!(
        plc.writable_scalars().next(),
        Some(("LASTLAMP", ScalarAccess::Bits(32)))
    );
    let mut columns = plc.writable_arrays().collect::<Vec<_>>();
    columns.sort_unstable();
    assert_eq!(
        json!(columns),
        json!([["EYES", 0, 9999, 0], ["LAMPS", 0, 9999, 32]])
    );
    plc.command(&json!({"type":"writePlcVars","values":{"LastLamp":15}}))
        .unwrap();
    let read = plc.watch.cells.probe("Lamps[9999]").unwrap();
    assert_eq!(read.read(plc.program.arena()), 15.);
}

#[test]
fn wired_instance_columns_keep_expanded_globals_and_distinct_aliases() {
    let source = "VAR_GLOBAL CELLS : ARRAY[-2..0] OF INT; END_VAR
        PROGRAM Panel VAR_OUTPUT Cells : ARRAY[0..65536] OF DINT; END_VAR END_PROGRAM
        CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM Line WITH T : Panel;
        END_RESOURCE END_CONFIGURATION";
    let mut plc = Plc::new(&json!({
        "source":source, "hz":100, "watchInstance":"Line.",
        "outputs":["Line.Cells[0]","Line.Cells[9999]"],
        "aliases":{"Cells[9999]":"Line.Cells[9999]", "Alternate":"Line.Cells[0]"}
    }))
    .unwrap();
    let mut keys = plc.writable_scalars().collect::<Vec<_>>();
    assert_eq!(keys.len(), 4);
    keys.sort_unstable();
    assert_eq!(
        json!(keys),
        json!([
            ["ALTERNATE", 32],
            ["CELLS[-1]", 16],
            ["CELLS[-2]", 16],
            ["CELLS[0]", 16]
        ])
    );
    assert_eq!(
        json!(plc.writable_arrays().collect::<Vec<_>>()),
        json!([["LINE.CELLS", 0, 65536, 32]])
    );
    plc.command(&json!({"type":"writePlcVars","values":{
        "Cells[0]":1,"Line.Cells[0]":2,"Cells[9999]":3
    }}))
    .unwrap();
    for (name, value) in [
        ("cells[0]", 1.),
        ("Alternate", 2.),
        ("Line.Cells[9999]", 3.),
    ] {
        let read = plc.watch.cells.probe(name).unwrap();
        assert_eq!(read.read(plc.program.arena()), value);
    }
}

#[test]
fn operator_subranges_are_checked_before_writes_and_hold_replacements() {
    let mut plc = Plc::new(&json!({
        "source":"TYPE Band : INT (-2..5); Ticket : ULINT(18446744073709551614..18446744073709551615); END_TYPE
            VAR Marker : DINT; Gauge AT %QW2 : Band; Serial : Ticket; END_VAR"
    }))
    .unwrap();
    plc.command(
        &json!({"type":"writePlcVars","values":{"Gauge":-2,"Serial":"18446744073709551615"}}),
    )
    .unwrap();
    plc.command(&json!({"type":"setForces","forces":{"Gauge":5}}))
        .unwrap();
    for (name, value) in [
        ("gauge", json!(-3)),
        ("Gauge", json!(6)),
        ("%QW2", json!(6)),
        ("Serial", json!("18446744073709551613")),
    ] {
        for command in [
            json!({"type":"writePlcVars","values":{"Marker":5,(name):value}}),
            json!({"type":"setForces","forces":{"Marker":7,(name):value}}),
        ] {
            let error = plc.command(&command).unwrap_err();
            assert!(error.contains("outside"), "{name} = {value}: {error}");
        }
    }
    plc.scan(&Tags::new(), &mut Tags::new()).unwrap();
    for (name, expected) in [
        ("Marker", json!(0.)),
        ("Gauge", json!(5.)),
        ("Serial", json!("18446744073709551615")),
    ] {
        let probe = plc.watch.cells.probe(name).unwrap();
        assert_eq!(probe.read(plc.program.arena()), expected);
    }
}

#[test]
fn online_edits_must_preserve_operator_subranges_and_holds() {
    let source = "TYPE Band : INT (0..5); END_TYPE
        PROGRAM Reader VAR Gauge : Band; Marker : DINT; END_VAR
        Marker := Marker + 1; END_PROGRAM
        CONFIGURATION C TASK T(INTERVAL := T#10ms, PRIORITY := 0);
        PROGRAM Station WITH T : Reader; END_CONFIGURATION";
    let mut g = super::super::Group::new(&json!({"source":source,"hz":100})).unwrap();
    let mut out = Tags::new();
    let hold = json!({"type":"setForces","forces":{"Station.Gauge":5}});
    g.command(&hold, &mut out).unwrap();
    assert!(
        !g.apply_program(&source.replace("0..5", "0..4"), false)
            .unwrap()
    );
    assert!(
        g.apply_program(&source.replace("+ 1", "+ 2"), false)
            .unwrap()
    );
    let bad = json!({"type":"writePlcVars","values":{"Station.Marker":7,"station.gauge":6}});
    assert!(
        g.command(&bad, &mut out)
            .unwrap_err()
            .contains("outside Band")
    );
    g.scan(1, &Tags::new(), &mut out).unwrap();
    let frame = g.frame(&out, true);
    assert_eq!(frame["watch"]["Station.Gauge"], json!(5.));
    assert_eq!(frame["watch"]["Station.Marker"], json!(2.));
}

#[test]
fn long_time_columns_preserve_nanoseconds_and_check_the_whole_command() {
    let mut plc = Plc::new(&json!({
        "source":"TYPE Stamp : STRUCT Moments : ARRAY[-1..0] OF LDT; END_STRUCT END_TYPE
            VAR Durations : ARRAY[-3..9999] OF LTIME; Dates : ARRAY[-3..9999] OF LDATE;
                Clocks : ARRAY[-3..9999] OF LTOD; History : ARRAY[-3..9999] OF Stamp;
                Seen : LTIME; Marker : DINT;
            END_VAR
            Durations[9999] := LT#0ns; Seen := Durations[9999];"
    }))
    .unwrap();
    let columns = json!(plc.writable_arrays().collect::<Vec<_>>());
    let rows = columns.as_array().unwrap();
    assert_eq!(rows.len(), 4);
    for name in ["DURATIONS", "DATES", "CLOCKS"] {
        assert!(rows.contains(&json!([name, -3, 9999, "longTime"])));
    }
    assert!(rows.contains(&json!(["HISTORY[].MOMENTS[]", -3, 9999,
        {"access":"longTime","bounds":[[-1,0]]}])));
    assert!(
        plc.writable_scalars()
            .any(|row| row == ("SEEN", ScalarAccess::LongTime))
    );
    plc.command(&json!({"type":"writePlcVars","values":{
        "Durations[-3]":"-9223372036854775808", "Clocks[9999]":86_399_999_999_999u64,
        "Dates[9999]":"1709164800000000000", "History[-3].Moments[-1]":"+9223372036854775807"
    }}))
    .unwrap();
    plc.command(&json!({"type":"setForces","forces":{"Durations[9999]":"-9007199254740993"}}))
        .unwrap();
    for (name, value) in [
        ("Durations[-3]", json!("9223372036854775808")),
        ("Durations[-3]", json!("-9223372036854775809")),
        ("Durations[-3]", json!(9_007_199_254_740_992u64)),
        ("Durations[-3]", json!(true)),
        ("Durations[-3]", json!(1.5)),
        ("Dates[9999]", json!("1709164800000000001")),
        ("Dates[9999]", json!(-86_400_000_000_000i64)),
        ("Clocks[9999]", json!(-1)),
        ("Clocks[9999]", json!(86_400_000_000_000i64)),
        ("History[-3].Moments[-1]", json!("-1")),
        ("History[-3].Moments[-1]", json!("9223372036854775808")),
        ("Seen", json!("1e3")),
        ("Seen.0", json!(1)),
    ] {
        for msg in [
            json!({"type":"writePlcVars","values":{"Marker":1,(name):value}}),
            json!({"type":"setForces","forces":{(name):value}}),
        ] {
            assert!(plc.command(&msg).is_err(), "{msg}");
        }
    }
    plc.scan(&Tags::new(), &mut Tags::new()).unwrap();
    for (name, value) in [
        ("Marker", json!(0.)),
        ("Durations[-3]", json!("-9223372036854775808")),
        ("Clocks[9999]", json!(86_399_999_999_999i64)),
        ("Dates[9999]", json!("1709164800000000000")),
        ("History[-3].Moments[-1]", json!("9223372036854775807")),
        ("Seen", json!("-9007199254740993")),
    ] {
        assert_eq!(
            plc.watch
                .cells
                .probe(name)
                .unwrap()
                .read(plc.program.arena()),
            value,
            "{name}"
        );
    }
    plc.command(&json!({"type":"setForces","forces":{}}))
        .unwrap();
    plc.scan(&Tags::new(), &mut Tags::new()).unwrap();
    assert_eq!(
        plc.watch
            .cells
            .probe("Seen")
            .unwrap()
            .read(plc.program.arena()),
        json!(0)
    );
}

#[test]
fn compact_wide_integer_writes_are_exact_and_checked_before_commit() {
    let mut plc = Plc::new(&json!({
        "source": "VAR Tickets : ARRAY[-2..9999] OF LINT;
            Counts : ARRAY[-2..9999] OF ULINT; Flags : ARRAY[-2..9999] OF LWORD;
            Marker : DINT; END_VAR
            Tickets[9999] := 0; Tickets[-2] := Tickets[9999];"
    }))
    .unwrap();
    let columns: Vec<_> = plc.writable_arrays().collect();
    for name in ["TICKETS", "COUNTS", "FLAGS"] {
        assert!(columns.contains(&(name, -2, 9999, ArrayAccess::Scalar(ScalarAccess::Bits(64)))));
    }
    assert_eq!(plc.writable_values(), ["MARKER"]);
    plc.command(&json!({"type":"writePlcVars","values":{
        "Tickets[-2]":"-9223372036854775808","Tickets[9999]":"+9007199254740993",
        "Counts[9999]":"18446744073709551615","Flags[9999].63":true
    }}))
    .unwrap();
    for (name, value) in [
        ("Tickets[9999]", json!(9_007_199_254_740_992u64)),
        ("Tickets[9999]", json!(1.5)),
        ("Tickets[09999]", json!(1)),
        ("Tickets[-0]", json!(1)),
        ("Tickets[+2]", json!(1)),
        ("Tickets[9999]", json!("9223372036854775808")),
        ("Tickets[-2]", json!("-9223372036854775809")),
        ("Counts[9999]", json!("-1")),
        ("Flags[9999]", json!("18446744073709551616")),
        ("Flags[9999].64", json!(true)),
    ] {
        assert!(
            plc.command(&json!({"type":"writePlcVars","values":{"Marker":5,(name):value}}))
                .is_err(),
            "{name} = {value}"
        );
        assert!(
            plc.command(&json!({"type":"setForces","forces":{(name):value}}))
                .is_err(),
            "force {name} = {value}"
        );
    }
    for (name, expected) in [
        ("Tickets[-2]", json!("-9223372036854775808")),
        ("Tickets[9999]", json!("9007199254740993")),
        ("Counts[9999]", json!("18446744073709551615")),
        ("Flags[9999]", json!("9223372036854775808")),
        ("Marker", json!(0.)),
    ] {
        let probe = plc.watch.cells.probe(name).unwrap();
        assert_eq!(probe.read(plc.program.arena()), expected);
    }
    let seen = plc.watch.cells.probe("Tickets[-2]").unwrap();
    plc.command(&json!({"type":"setForces","forces":{"tickets[9999]":"-9007199254740993"}}))
        .unwrap();
    plc.scan(&Tags::new(), &mut Tags::new()).unwrap();
    assert_eq!(seen.read(plc.program.arena()), json!("-9007199254740993"));
    plc.command(&json!({"type":"setForces","forces":{}}))
        .unwrap();
    plc.scan(&Tags::new(), &mut Tags::new()).unwrap();
    assert_eq!(seen.read(plc.program.arena()), json!(0));
}

#[test]
fn compact_record_ports_and_probes_use_padded_strides_and_instance_aliases() {
    let source =
        "TYPE Cell : STRUCT Ready : BOOL; Pressure : REAL; Count : DINT; END_STRUCT; END_TYPE
        PROGRAM Panel VAR Cells : ARRAY[-3..9999] OF Cell; END_VAR END_PROGRAM
        CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#5ms, PRIORITY := 1);
        PROGRAM Station WITH T : Panel; END_RESOURCE END_CONFIGURATION";
    let cfg = crate::scene::controller_for_runs(
        &[json!({"controller":null,"source":source,
            "wired":{"inputs":["Cells[9999].Ready","Station.Cells[9999].Pressure"],
                     "outputs":["Cells[-3].Count"]}})],
        None,
        100,
    )
    .unwrap()
    .unwrap()
    .config;
    assert_eq!(
        cfg["inputs"],
        json!(["Cells[9999].Ready", "Station.Cells[9999].Pressure"])
    );
    assert_eq!(cfg["outputs"], json!(["Cells[-3].Count"]));
    let mut g = super::super::Group::new(&cfg).unwrap();
    let ready = g.bind_watch("Station.Cells[9999].Ready").unwrap();
    let pressure = g.bind_watch("cells[9999].pressure").unwrap();
    let previous = g.bind_watch("Cells[9998].Pressure").unwrap();
    let bit = g.bind_watch("Cells[9998].Count.2").unwrap();
    for bad in [
        "Cells[10000].Ready",
        "Cells[-4].Count",
        "Cells[1].Missing",
        "Cells[2].Ready.0",
    ] {
        assert!(g.bind_watch(bad).is_none(), "{bad}");
    }
    let mut out = Tags::new();
    g.command(
        &json!({"type":"writePlcVars","values":{"Cells[-3].Count":13,"Cells[9998].Count":4}}),
        &mut out,
    )
    .unwrap();
    let inputs = Tags::from_iter([
        ("Cells[9999].Ready".into(), true.into()),
        ("Station.Cells[9999].Pressure".into(), 4.25.into()),
    ]);
    g.scan(1, &inputs, &mut out).unwrap();
    assert_eq!(out["Cells[-3].Count"].as_f64(), Some(13.));
    assert_eq!(g.read_watch(&ready), true);
    assert_eq!(g.read_watch(&pressure), json!(4.25));
    assert_eq!(g.read_watch(&previous), json!(0.));
    assert_eq!(g.read_watch(&bit), true);
    assert!(g.writable_arrays().contains(&(
        "STATION.CELLS[].COUNT",
        -3,
        9999,
        ArrayAccess::Scalar(ScalarAccess::Bits(32))
    )));
}

#[test]
fn compact_columns_use_nested_offsets_and_text_capacities() {
    let config = json!({
        "source": "TYPE Drive : STRUCT OnBit : BOOL; Pressure : LREAL; END_STRUCT; END_TYPE
            TYPE Cell : STRUCT History : ARRAY[1..3] OF INT; Motor : Drive; LabelText : STRING[4]; END_STRUCT; END_TYPE
            VAR Cells : ARRAY[-3..10000] OF Cell; END_VAR",
        "hz":100, "inputs":["Cells[10000].Motor.Pressure","Cells[9999].LabelText"],
        "outputs":["Cells[10000].LabelText"]
    });
    let mut group = super::super::Group::new(&config).unwrap();
    let motor = group.bind_watch("Cells[10000].Motor.Pressure").unwrap();
    let low = group.bind_watch("Cells[-3].LabelText").unwrap();
    let first = group.bind_watch("Cells[0].History[1]").unwrap();
    let last = group.bind_watch("cells[10000].history[3].15").unwrap();
    let next = group.bind_watch("Cells[10000].History[2]").unwrap();
    assert_eq!(group.writable_arrays().len(), 4);
    assert!(
        json!(group.writable_arrays())
            .as_array()
            .unwrap()
            .contains(&json!(["CELLS[].HISTORY[]", -3, 10000, {"access":16,"bounds":[[1,3]]}]))
    );
    assert!(
        json!(group.writable_arrays())
            .as_array()
            .unwrap()
            .contains(&json!(["CELLS[].LABELTEXT", -3, 10000, "text"]))
    );
    let label = group.bind_watch("Cells[9999].LabelText").unwrap();
    let adjacent = group.bind_watch("Cells[9999].Motor.Pressure").unwrap();
    let inputs = Tags::from_iter([
        ("Cells[10000].Motor.Pressure".into(), 17.25.into()),
        ("Cells[9999].LabelText".into(), "abcde".into()),
    ]);
    let mut out = Tags::new();
    group
        .command(
            &json!({"type":"setForces","forces":{"Cells[0].History[1]":42,"Cells[10000].History[3].15":true}}),
            &mut out,
        )
        .unwrap();
    group
        .command(
            &json!({"type":"writePlcVars","values":{"Cells[10000].LabelText":"Text","Cells[-3].LabelText":"Short"}}),
            &mut out,
        )
        .unwrap();
    group.scan(1, &inputs, &mut out).unwrap();
    assert_eq!(out["Cells[10000].LabelText"], "Text");
    assert_eq!(group.read_watch(&low), "Shor");
    assert_eq!(group.read_watch(&label), "abcd");
    assert_eq!(group.read_watch(&motor), json!(17.25));
    assert_eq!(group.read_watch(&adjacent), json!(0.));
    assert_eq!(group.read_watch(&first), json!(42.));
    assert_eq!(group.read_watch(&last), true);
    assert_eq!(group.read_watch(&next), json!(0.));
}

#[test]
fn compact_matrix_paths_check_every_bound_before_writing() {
    let config = json!({
        "source": "TYPE Sample : STRUCT Active : BOOL; LabelText : WSTRING[3]; Code : USTRING[4]; Count : ULINT; END_STRUCT; END_TYPE
            TYPE Batch : STRUCT Flag : BOOL; Samples : ARRAY[-2147483648..-2147483647,-2..1] OF Sample; END_STRUCT; END_TYPE
            VAR Batches : ARRAY[-512..16] OF Batch; END_VAR",
        "hz":100
    });
    let mut group = super::super::Group::new(&config).unwrap();
    assert_eq!(group.listed_names().count(), 0);
    assert_eq!(group.writable_arrays().len(), 5);
    assert!(
        json!(group.writable_arrays()).as_array().unwrap().contains(&json!([
            "BATCHES[].SAMPLES[,].CODE", -512, 16, {"access":"text","bounds":[[-2147483648,-2147483647],[-2,1]]}
        ]))
    );
    let mut out = Tags::new();
    group
        .command(
            &json!({"type":"writePlcVars","values":{
                "Batches[-512].Samples[-2147483648,-2].Active":true,
                "batches[16].samples[-2147483647,1].labeltext":"abcd",
                "Batches[16].Samples[-2147483647,1].Code":"a€b",
                "Batches[16].Samples[-2147483647,1].Count":"18446744073709551615"
            }}),
            &mut out,
        )
        .unwrap();
    assert!(
        group
            .command(
                &json!({"type":"writePlcVars","values":{
                    "Batches[-512].Flag":true,
                    "Batches[16].Samples[-2147483647,2].Count":42
                }}),
                &mut out,
            )
            .is_err()
    );
    let read = |name: &str| group.read_watch(&group.bind_watch(name).unwrap());
    assert_eq!(read("Batches[-512].Samples[-2147483648,-2].Active"), true);
    assert_eq!(read("Batches[-512].Flag"), false);
    assert_eq!(read("Batches[16].Samples[-2147483647,1].LabelText"), "abc");
    assert_eq!(read("Batches[16].Samples[-2147483647,1].Code"), "a€");
    assert_eq!(
        read("Batches[16].Samples[-2147483647,1].Count"),
        "18446744073709551615"
    );
    assert_eq!(read("Batches[16].Samples[-2147483647,1].Count.63"), true);
    for neighbor in [
        "Batches[16].Samples[-2147483647,0].Count",
        "Batches[16].Samples[-2147483648,1].Count",
        "Batches[15].Samples[-2147483647,1].Count",
    ] {
        assert_eq!(read(neighbor), json!(0));
    }
    for bad in [
        "Batches[17].Samples[-2147483648,0].Count",
        "Batches[0].Samples[-2147483649,0].Count",
        "Batches[0].Samples[-2147483646,0].Count",
        "Batches[0].Samples[-2147483648,-3].Count",
        "Batches[0].Samples[-2147483648,2].Count",
        "Batches[0].Samples[-2147483648][1].Count",
        "Batches[0].Samples[-2147483648].Count",
        "Batches[0].Samples[-2147483648,1,0].Count",
        "Batches[0].Samples[-2147483648,01].Count",
        "Batches[0].Samples[-2147483648,-0].Count",
        "Batches[0].Samples[-2147483648,+1].Count",
        "Batches[0].Samples[-2147483648,1].Count.64",
        "Batches[0].Samples[-2147483648,1].Code.0",
    ] {
        assert!(group.bind_watch(bad).is_none(), "{bad}");
    }
}

#[test]
fn compact_device_arrays_keep_private_qualifiers_and_element_widths() {
    let device = |name: &str| {
        json!({
            "controller":format!("$machine/{name}"), "machinePlc":name,
            "device":{"name":name,"bindings":[]}, "hz":100,
            "source":"VAR ValuesA : ARRAY[1..1000] OF REAL; Flags : ARRAY[1..1000] OF BOOL; END_VAR"
        })
    };
    let mut g = super::super::Group::new(&json!({
        "hz":100,"members":[device("East"),device("West")]
    }))
    .unwrap();
    let east = g.bind_watch("East::ValuesA[1000]").unwrap();
    let west = g.bind_watch("West::ValuesA[1000]").unwrap();
    let flag = g.bind_watch("East::Flags[999]").unwrap();
    assert!(g.bind_watch("Flags[999]").is_none());
    assert!(g.bind_watch("East::Flags[999].0").is_none());
    let mut out = Tags::new();
    g.command(&json!({"type":"writePlcVars","values":{"East::ValuesA[1000]":1.5,"East::Flags[999]":true}}), &mut out).unwrap();
    g.scan(1, &Tags::new(), &mut out).unwrap();
    assert_eq!(g.read_watch(&east), json!(1.5));
    assert_eq!(g.read_watch(&west), json!(0.));
    assert_eq!(g.read_watch(&flag), true);
    assert_eq!(g.listed_names().count(), 0);
}

#[test]
fn inferred_aliases_resolve_unwired_array_cells_only_on_a_sole_instance() {
    let source = "PROGRAM Panel
        VAR Totals : ARRAY[0..9999] OF DINT; Counter : CTU_LINT; END_VAR
        END_PROGRAM
        CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#5ms, PRIORITY := 1);
        PROGRAM Station WITH T : Panel;
        END_RESOURCE END_CONFIGURATION";
    let group = |text: &str| {
        let cfg = crate::scene::controller_for_runs(
            &[json!({"controller":null,"source":text})],
            None,
            100,
        )
        .unwrap()
        .unwrap()
        .config;
        super::super::Group::new(&cfg).unwrap()
    };
    let mut one = group(source);
    assert_eq!(one.watch_instance(), Some("Station."));
    assert!(
        one.writable_scalars()
            .contains(&("COUNTER.CV", ScalarAccess::Bits(64)))
    );
    let short = one.bind_watch("Totals[9999]").unwrap();
    let full = one.bind_watch("Station.Totals[9999]").unwrap();
    let mut out = Tags::new();
    one.command(
        &json!({"type":"writePlcVars","values":{"Totals[9999]":23}}),
        &mut out,
    )
    .unwrap();
    assert_eq!(one.read_watch(&full), json!(23.));
    assert_eq!(one.read_watch(&short), json!(23.));
    assert!(one.watch_arenas().is_none());
    let both = group(&source.replace("END_RESOURCE", "PROGRAM Spare WITH T : Panel; END_RESOURCE"));
    assert!(both.watch_instance().is_none());
    assert!(
        !both
            .writable_scalars()
            .iter()
            .any(|(key, _)| *key == "COUNTER.CV")
    );
    assert!(both.bind_watch("Totals[9999]").is_none());
    assert!(both.bind_watch("Station.Totals[9999]").is_some());
    assert!(both.bind_watch("Spare.Totals[9999]").is_some());
}

#[test]
fn a_same_size_compact_array_edit_must_keep_its_declaration() {
    let source = "VAR Totals : ARRAY[0..9999] OF DINT; N : INT; END_VAR N := N + 1;";
    let mut g = super::super::Group::new(&json!({"source":source,"hz":100})).unwrap();
    let cell = g.bind_watch("Totals[9999]").unwrap();
    let mut out = Tags::new();
    g.command(
        &json!({"type":"writePlcVars","values":{"Totals[9999]":41}}),
        &mut out,
    )
    .unwrap();
    for (old, new) in [
        ("Totals", "MoreTotals"),
        ("0..9999", "1..10000"),
        ("DINT", "REAL"),
    ] {
        assert!(!g.apply_program(&source.replace(old, new), false).unwrap());
        assert_eq!(g.read_watch(&cell), json!(41.));
    }
    assert!(
        g.apply_program(&source.replace("+ 1", "+ 2"), false)
            .unwrap()
    );
    g.scan(1, &Tags::new(), &mut out).unwrap();
    assert_eq!(g.read_watch(&cell), json!(41.));
    assert_eq!(g.frame(&out, true)["watch"]["N"], json!(2.));
}

#[test]
fn generated_rung_state_is_readable_but_not_writable() {
    let mut plc = Plc::new(&json!({"source":"PROGRAM Line
        VAR a: BOOL := TRUE; b: BOOL; END_VAR
        LADDER |P a| (b); END_LADDER
        END_PROGRAM","hz":100}))
    .unwrap();
    let mut out = Tags::new();
    plc.scan(&Tags::new(), &mut out).unwrap();
    assert_eq!(plc.frame(&out, true)["watch"]["LD_E1"], true);
    assert!(
        plc.command(&json!({"type":"forceTag","name":"LD_E1","value":false}))
            .is_err()
    );
    plc.scan(&Tags::new(), &mut out).unwrap();
    assert_eq!(plc.frame(&out, true)["watch"]["LD_E1"], false);
}

#[test]
fn a_hold_overrides_a_store_before_the_next_statement_and_releases() {
    let mut plc = controller();
    let mut out = Tags::new();
    plc.command(&json!({"type":"forceTag","name":"main.N","value":7}))
        .unwrap();
    plc.scan(&Tags::new(), &mut out).unwrap();
    assert_eq!(out["Main.result"].as_f64(), Some(8.));
    plc.command(&json!({"type":"setForces","forces":{"Main.n":42,"Main.state.6":true}}))
        .unwrap();
    for _ in 0..3 {
        plc.scan(&Tags::new(), &mut out).unwrap();
        assert_eq!(out["Main.result"].as_f64(), Some(42.));
    }
    assert_eq!(
        plc.frame(&out, true)["watch"]["Main.state"].as_f64(),
        Some(64.)
    );
    plc.command(&json!({"type":"setForces","forces":{}}))
        .unwrap();
    plc.scan(&Tags::new(), &mut out).unwrap();
    assert_eq!(out["Main.result"].as_f64(), Some(43.));
    plc.command(&json!({"type":"writePlcVars","values":{"Main.state.6":false}}))
        .unwrap();
    assert_eq!(
        plc.frame(&out, true)["watch"]["Main.state"].as_f64(),
        Some(0.)
    );
}
