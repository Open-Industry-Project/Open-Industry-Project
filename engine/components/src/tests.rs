use super::*;

#[test]
fn encoder_uses_the_resolved_drive_and_rejects_an_ambiguous_writer() {
    let mut def = json!({
        "params":{"rpm":{"type":"number"},"run":{"type":"tag","dir":"out","stType":"BOOL"},
            "distance":{"type":"tag","dir":"out","stType":"REAL"},"pitch":{"type":"number"}},
        "components":[
            {"kind":"surfaceDrive","speedParam":"rpm","runFrom":"run","runningTagParam":"run"},
            {"kind":"encoder","distanceTagParam":"distance","pitchParam":"pitch","pitchUnit":"in"}
        ]
    });
    let p = json!({"rpm":-2,"run":"Ready","distance":"Length","pitch":2});
    let row = &bind(&def, &p).unwrap()[0];
    assert_eq!(row["encoder"]["pitch"], 0.0508);
    assert_eq!(row["rated"], 2.);
    def["components"]
        .as_array_mut()
        .unwrap()
        .push(json!({"kind":"presence","beam":"eye","rangeParam":"pitch","tagParam":"run"}));
    assert!(bind(&def, &p).unwrap_err().contains("one named output"));
}

#[test]
fn script_placements_have_independent_registers_and_reject_bad_tags() {
    let def = json!({"params":{"time":{"type":"number"},"out":{"type":"tag","stType":"BOOL"}},
        "bindings":[{"key":"time","slot":0,"positive":true}],
        "program":{"kind":"logic","inputs":[],"outputs":[{"tag":"out","type":"BOOL"}],"registers":[0]}});
    let run = |time, tag| bind(&def, &json!({"time":time,"out":tag}));
    assert!(run(0., "A").is_err());
    assert!(run(1., "__proto__").is_err());
    let a = run(2., "A").unwrap();
    let b = run(3., "B").unwrap();
    assert_eq!(a[0]["registers"][0], 2.);
    assert_eq!(b[0]["outputs"][0]["tag"], "B");
    assert_eq!(def["program"]["registers"][0], 0);
}

#[test]
fn load_cell_binds_the_link_and_feedback_to_the_same_placement() {
    let mut def = json!({
        "params":{"raw":{"type":"tag","dir":"out","stType":"REAL"}},
        "components":[{"kind":"loadCell","link":"deck","tagParam":"raw"}],
        "program":{"kind":"logic","inputs":[{"tag":"raw","type":"REAL","previous":true}],"outputs":[]}
    });
    let params = json!({"raw":"Cell.Kg"});
    let rows = bind(&def, &params).unwrap();
    assert_eq!(
        rows[0],
        json!({"kind":"loadCell","link":"deck","tag":"Cell.Kg"})
    );
    assert_eq!(rows[1]["inputs"][0]["tag"], "Cell.Kg");
    assert!(bind(&def, &json!({"raw":""})).is_err());
    def["components"][0]["link"] = "".into();
    assert!(bind(&def, &params).is_err());
}

#[test]
fn a_physical_device_cannot_take_an_array_as_a_scalar_tag() {
    let def = json!({
        "params":{"range":{"type":"number"},"eye":{"type":"tag","dir":"out","stType":"BOOL","length":10}},
        "components":[{"kind":"presence","beam":"lens","rangeParam":"range","tagParam":"eye"}]
    });
    let reason = bind(&def, &json!({"range":1,"eye":"Seen"})).unwrap_err();
    assert_eq!(reason, "Expected a scalar tag for eye");
}

#[test]
fn local_drive_requires_a_boolean_writer_even_without_logic() {
    let mut def = json!({
        "params":{"speed":{"type":"number"}, "permit":{"type":"tag","dir":"out","stType":"BOOL"},
            "seen":{"type":"tag","dir":"out","stType":"REAL"}},
        "components":[
            {"kind":"surfaceDrive","speedParam":"speed","runFrom":"permit"},
            {"kind":"distance","beam":"eye","rangeParam":"speed","tagParam":"seen"}
        ]
    });
    let params = json!({"speed":1,"permit":"Signal","seen":"Signal"});
    let reason = bind(&def, &params).unwrap_err();
    assert!(reason.contains("BOOL") && reason.contains("REAL") && reason.contains("Signal"));
    def["components"][1]["kind"] = "presence".into();
    def["params"]["seen"]["stType"] = "BOOL".into();
    assert_eq!(bind(&def, &params).unwrap()[0]["runFrom"], "Signal");
}

#[test]
fn physical_options_match_the_sdk_including_nested_records() {
    let def = json!({
        "joints":["lift"],
        "params":{"speed":{"type":"number"},"hand":{"type":"boolean"},
            "run":{"type":"tag","dir":"in","stType":"BOOL"},"product":{"type":"string"}},
        "components":[
            {"kind":"surfaceDrive","speedParam":"speed","runTagParam":"run",
                "fpm":{"enabledParam":"hand","speedParam":"speed","ratedSpeedParam":"speed"}},
            {"kind":"jointActuator","joint":"lift","tagParam":"run","travelSeconds":1,
                "stroke":{"endParam":"speed","startOffset":-0.1}},
            {"kind":"spawner","productParam":"product","intervalParam":"speed","offset":[0,1,0]}
        ]
    });
    let params = json!({"speed":1,"hand":false,"run":"","product":""});
    assert_eq!(bind(&def, &params).unwrap().len(), 3);
    for (path, key) in [
        ("/components/0", "runTag"),
        ("/components/0", "skewParam"),
        ("/components/0/fpm", "ratedParam"),
        ("/components/1/stroke", "startOffest"),
        ("/components/2", "whenExtened"),
    ] {
        let mut invalid = def.clone();
        invalid.pointer_mut(path).unwrap()[key] = "speed".into();
        assert!(
            bind(&invalid, &params).unwrap_err().contains(key),
            "{path} {key}"
        );
    }
}

#[test]
fn array_ports_are_contiguous_and_previous_reads_use_the_same_names() {
    let def = json!({
        "params":{"eyes":{"type":"tag","stType":"BOOL"},"lights":{"type":"tag","stType":"DINT"}},
        "program":{"kind":"logic","inputs":[
            {"tag":"eyes","type":"BOOL","length":10000},
            {"tag":"lights","type":"DINT","length":10000,"previous":true}
        ],"outputs":[{"tag":"lights","type":"DINT","length":10000}]}
    });
    let bound = bind(&def, &json!({"eyes":"Station.Eye","lights":"Lamp"})).unwrap();
    let ports = bound[0]["inputs"].as_array().unwrap();
    assert_eq!(ports.len(), 20000);
    assert_eq!(
        ports[9999],
        json!({"tag":"Station.Eye[9999]","type":"BOOL"})
    );
    assert_eq!(
        ports[10000],
        json!({"tag":"Lamp[0]","type":"DINT","previous":true})
    );
    assert_eq!(bound[0]["outputs"][9999]["tag"], "Lamp[9999]");
    assert_eq!(def["program"]["inputs"][0]["length"], 10000);
}

#[test]
fn an_alias_cannot_shadow_a_cell_and_dimensions_are_checked_before_expansion() {
    let mut def = json!({"params":{},
        "program":{"kind":"logic","inputs":[],"outputs":[
            {"tag":"lamps","type":"BOOL","length":9},{"tag":"pilot","type":"BOOL"}]}});
    let params = json!({"lamps":"Lamp","pilot":"Lamp[8]"});
    assert!(
        bind(&def, &params)
            .unwrap_err()
            .contains("Duplicate logic output Lamp[8]")
    );
    for length in [json!(0), json!(-1), json!(0.25), json!(1_048_577)] {
        def["program"]["outputs"][0]["length"] = length;
        assert!(bind(&def, &params).unwrap_err().contains("array length"));
    }
}

#[test]
fn sdk_logic_with_many_distinct_scalar_ports() {
    let mut def = json!({"params":{}, "components":[{"kind":"logic","name":"map","outputs":{}}]});
    let mut params = json!({});
    for i in 0..1000 {
        let x = format!("x{i}");
        let y = format!("y{i}");
        def["params"][&x] = json!({"type":"tag","stType":"BOOL","dir":"in"});
        def["params"][&y] = json!({"type":"tag","stType":"BOOL","dir":"out"});
        params[&x] = x.clone().into();
        params[&y] = y.clone().into();
        def["components"][0]["outputs"][&y] = json!(["input", x]);
    }
    let bound = bind(&def, &params).unwrap();
    assert_eq!(bound[0]["inputs"][999]["tag"], "x999");
    assert_eq!(bound[0]["outputs"][999]["tag"], "y999");
}

#[test]
fn sdk_array_declarations_check_types_indices_and_aliases() {
    let mut def = json!({
        "params":{
            "x":{"type":"tag","dir":"in","stType":"BOOL","length":4},
            "y":{"type":"tag","dir":"out","stType":"BOOL","length":4},
            "z":{"type":"tag","dir":"out","stType":"BOOL"}
        },
        "components":[{"kind":"logic","name":"test",
            "state":{"a":{"length":4,"initial":false}},
            "next":{"a":["each",["input","x",["index"]]]},
            "outputs":{"y":["each",["state","a",["index"]]],"z":["input","x",0]}
        }]
    });
    let params = json!({"x":"Eye","y":"Lamp","z":"Ready"});
    let row = &bind(&def, &params).unwrap()[0];
    let mut placement = Placement::new(&def, &params);
    let program = logic::compile(&mut placement, &def["components"][0]).unwrap();
    assert_eq!(program["inputs"].as_array().unwrap().len(), 1);
    assert_eq!(program["inputs"][0]["length"], 4);
    let split = json!({"params":def["params"], "program":program});
    assert_eq!(&bind(&split, &params).unwrap()[0], row);
    assert_eq!(row["inputs"].as_array().unwrap().len(), 4);
    assert_eq!(row["outputs"][4]["tag"], "Ready");
    assert_eq!(
        row["code"]
            .as_array()
            .unwrap()
            .as_chunks::<5>()
            .0
            .iter()
            .filter(|op| op[0] == 34)
            .count(),
        1
    );
    for (key, value, reason) in [
        ("/state/a/length", json!(0), "array length"),
        ("/state/a/length", json!(1.5), "array length"),
        ("/state/a/length", json!(SLOTS + 1), "array length"),
        (
            "/state/a/initial",
            json!("false"),
            "finite number or boolean",
        ),
        ("/next/a", json!(["each", 5]), "boolean"),
        ("/next/a", json!(["setAt", true, false]), "array index"),
        (
            "/next/a",
            json!(["each", ["input", "x", true]]),
            "array index",
        ),
        ("/next/a", json!(["input", "x", 1]), "each or setAt"),
        (
            "/outputs/y",
            json!(["each", ["state", "missing", 0]]),
            "array state",
        ),
        ("/outputs/z", json!(["index"]), "requires an each"),
        ("/outputs/z", json!(["input", "x"]), "scalar tag"),
        ("/outputs/z", json!(["previous", "z", 0]), "array tag"),
        ("/outputs/z", json!(["input", "y", 0]), "BOOL input"),
    ] {
        let mut invalid = def.clone();
        *invalid["components"][0].pointer_mut(key).unwrap() = value;
        let err = bind(&invalid, &params).unwrap_err();
        assert!(err.contains(reason), "{key}: {err}");
    }
    let alias = json!({"x":"Eye","y":"Lamp","z":"Lamp[3]"});
    assert_eq!(
        bind(&split, &alias).unwrap_err(),
        bind(&def, &alias).unwrap_err()
    );
    assert!(
        bind(&def, &alias)
            .unwrap_err()
            .contains("Duplicate logic output")
    );
    def["params"]["x"]["length"] = json!(-1);
    assert!(bind(&def, &params).unwrap_err().contains("array length"));
}

#[test]
fn sdk_loops_check_storage_and_scan_work_before_expanding_ports() {
    let mut def = json!({
        "params":{"y":{"type":"tag","dir":"out","stType":"BOOL","length":SLOTS}},
        "components":[{"kind":"logic","name":"test","outputs":{"y":["each",false]}}]
    });
    let params = json!({"y":"Lamp"});
    assert!(bind(&def, &params).unwrap_err().contains("budget"));
    def["params"]["y"]["length"] = json!(SLOTS / 2);
    let mut expr = json!(false);
    for _ in 0..32 {
        expr = json!(["not", expr]);
    }
    def["components"][0]["outputs"]["y"] = json!(["each", expr]);
    assert!(
        bind(&def, &params)
            .unwrap_err()
            .contains("scan work budget")
    );
}
