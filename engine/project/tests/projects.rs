use oip_project::{from_value, load};
use serde_json::json;
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

const PROJECTS: [&str; 8] = [
    "examples/projects/start-stop-motor",
    "examples/projects/gantry-motion",
    "examples/projects/jam-detect",
    "examples/plc/Gantry-SFC.oip",
    "examples/plc/Jam-FBD.oip",
    "examples/machines/CartonTransfer.oip",
    "examples/machines/Feeder.oipmachine",
    "examples/machines/Receiver.oipmachine",
];

fn root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
}

#[test]
fn folder_joins_tests_program_and_exact_part_source() {
    let path = root().join(PROJECTS[0]);
    let project = load(&path).unwrap();
    assert_eq!(
        project["stProgram"],
        std::fs::read_to_string(path.join("plc/program.st")).unwrap()
    );
    assert_eq!(
        project["packages"][0]["behavior"],
        std::fs::read_to_string(path.join("parts/demo.motor/behavior.oips")).unwrap()
    );
    assert_eq!(project["tests"].as_array().unwrap().len(), 4);
    assert!(project.get("program").is_none());
    assert_eq!(from_value(project.clone()).unwrap(), project);
}

#[test]
fn folder_preserves_one_behavior_with_its_matching_extension() {
    use std::fs;

    let fixture = root().join(PROJECTS[0]);
    let dir = std::env::temp_dir().join(format!("oip-project-script-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    for subdir in ["", "plc", "tests", "parts/demo.motor"] {
        fs::create_dir_all(dir.join(subdir)).unwrap();
        for entry in fs::read_dir(fixture.join(subdir)).unwrap() {
            let entry = entry.unwrap();
            if entry.path().is_file() && entry.file_name() != "behavior.oips" {
                fs::copy(entry.path(), dir.join(subdir).join(entry.file_name())).unwrap();
            }
        }
    }
    let js = dir.join("parts/demo.motor/behavior.js");
    let oips = js.with_extension("oips");
    let source =
        "// motor\r\noip Motor { output running: bool = \"Running\"; write running = true; }\r\n";
    assert!(load(&dir).is_err());
    fs::write(&oips, "definePart({})").unwrap();
    assert!(load(&dir).is_err());
    fs::write(&oips, source).unwrap();
    assert_eq!(load(&dir).unwrap()["packages"][0]["behavior"], source);
    let callback = "definePart({step(ctx) {}})";
    fs::write(&js, callback).unwrap();
    assert!(load(&dir).is_err());
    fs::remove_file(&oips).unwrap();
    assert_eq!(load(&dir).unwrap()["packages"][0]["behavior"], callback);
    fs::write(&js, source).unwrap();
    assert!(load(&dir).is_err());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn archives_keep_graphical_programs_and_independent_device_sources() {
    for path in &PROJECTS[3..5] {
        let project = load(root().join(path)).unwrap();
        assert!(!project["stProgram"].as_str().unwrap().is_empty());
        assert!(project["packages"][0]["behavior"].is_string());
    }
    let project = load(root().join(PROJECTS[5])).unwrap();
    let devices = &project["controller"]["devices"];
    assert!(devices[0]["source"]
        .as_str()
        .unwrap()
        .contains("StageCarton"));
    assert!(devices[1]["source"]
        .as_str()
        .unwrap()
        .contains("ReceiveCarton"));
    assert_eq!(project["stScanMs"], 10);
    assert!(project["controller"]["links"]
        .as_array()
        .is_some_and(|links| !links.is_empty()));
    assert!(project.get("stProgram").is_none());
}

#[test]
fn folder_joins_comments_by_file_name() {
    use std::fs;

    let dir = std::env::temp_dir().join(format!("oip-project-comments-{}", std::process::id()));
    fs::create_dir_all(dir.join("comments")).unwrap();
    fs::write(dir.join("scene.json"), r#"{"version":4,"parts":[]}"#).unwrap();
    let manifest = |path: &str| {
        let text = json!({"version":12,"name":"Line","scene":"scene.json","comments":[path]});
        fs::write(dir.join("project.json"), text.to_string()).unwrap();
    };
    fs::write(dir.join("comments/c1.comment.json"), r#"{"number":1,"text":"Too close"}"#).unwrap();
    manifest("comments/c1.comment.json");
    let project = load(&dir).unwrap();
    assert_eq!(project["version"], 12);
    assert_eq!(project["comments"], json!([{"number":1,"text":"Too close","id":"c1"}]));
    for path in ["comments/gone.comment.json", "scene.json", "comments/c1.json"] {
        manifest(path);
        assert!(load(&dir).is_err(), "{path}");
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn snapshots_refuse_ambiguous_ids_and_unsupported_programs() {
    let part = json!({"id":"a", "type":"group", "position":[0,0,0], "rotationY":0});
    assert!(
        from_value(json!({"version":9, "scene":{"parts":[part,part]}}))
            .unwrap_err()
            .contains("duplicate")
    );
    for patch in [
        json!({"version":13}),
        json!({"module":{}}),
        json!({"stDialect":"unknown"}),
        json!({"packages":[{"id":"p"},{"id":"p"}]}),
    ] {
        let mut raw = json!({"version":9,"scene":{"parts":[]}});
        raw.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(from_value(raw).is_err());
    }
}

#[test]
#[ignore = "requires the editor's npm dependencies"]
fn compare_editor_and_native_loader() {
    let projects = PROJECTS.map(|path| (path, load(root().join(path)).unwrap()));
    let mut child = Command::new("node")
        .current_dir(root())
        .arg("engine/project/tests/compare.mjs")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&projects).unwrap())
        .unwrap();
    assert!(child.wait().unwrap().success());
}

#[test]
fn native_run_binds_folders_and_archives_to_their_own_library() {
    let names = [
        "oip.belt-conveyor",
        "oip.box-spawner",
        "oip.diffuse-sensor",
        "oip.box",
        "oip.gantry",
    ];
    let builtin = names.into_iter().map(str::to_owned).collect();
    for path in PROJECTS {
        let project = oip_project::open_for_run(root().join(path), &builtin)
            .unwrap_or_else(|e| panic!("{path}: {e}"));
        if root().join(path).is_file() {
            let bytes = std::fs::read(root().join(path)).unwrap();
            let from_bytes = oip_project::open_bytes_for_run(bytes, 512 << 20, &builtin).unwrap();
            assert_eq!(from_bytes, project);
        }
        assert!(project["scene"]["parts"].is_array());
        assert!(project["packages"].is_array());
        assert_eq!(project["simHz"], 60);
        assert!(project["scene"].get("packages").is_none());
    }
}

#[test]
fn native_run_uses_active_machine_and_only_its_tests() {
    let scene = json!({"parts":[]});
    let case = json!({"duration":2,"checks":[{"tag":"On","at":1,"equals":true}]});
    let mut other = case.clone();
    other["scene"] = "first".into();
    let doc = json!({"version":3,"activeScene":1,"simHz":62.7,"scenes":[
        {"id":"first","scene":scene,"simHz":120},
        {"id":"second","scene":scene,"stProgram":"Run:=TRUE;"}],
        "tests":[case,other]});
    let project = oip_project::prepare(doc, &Default::default()).unwrap();
    assert_eq!(project["tests"], json!([case]));
    assert_eq!(project["simHz"], 63);
    assert_eq!(project["stProgram"], "Run:=TRUE;");
}

#[test]
fn native_run_refuses_unknown_packages_and_broken_tests_before_a_step() {
    let p =
        json!({"id":"part","packageId":"unknown","type":"part","position":[0,0,0],"rotationY":0});
    let root = json!({"version":9,"scene":{"parts":[p]}});
    assert!(oip_project::prepare(root, &Default::default())
        .unwrap_err()
        .contains("unknown package"));
    let case = json!({"duration":1,"checks":[{"tag":"On","always":true,"equals":false}]});
    for patch in [
        json!({"duration":0}),
        json!({"uses":[{"at":1,"part":"p"}]}),
        json!({"checks":[]}),
        json!({"checks":[{"at":0,"tag":"a","always":true,"equals":1}]}),
        json!({"cheks":[]}),
    ] {
        let mut spec = case.clone();
        spec.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        let doc = json!({"version":9,"scene":{"parts":[]},"tests":[spec]});
        assert!(oip_project::prepare(doc, &Default::default())
            .unwrap_err()
            .contains("tests[0]"));
    }
}

#[test]
fn native_run_checks_parent_chains_in_either_order() {
    let group = |id: &str, parent: &str| json!({"id":id, "type":"group","position":[0,0,0],"rotationY":0,"parent":parent});
    let prepare = |parts| {
        oip_project::prepare(
            json!({"version":9,"scene":{"parts":parts}}),
            &Default::default(),
        )
    };
    let good = prepare(json!([group("a", "b"), group("b", ""), group("c", "a")])).unwrap();
    assert!(good["scene"]["parts"][1].get("parent").is_none());
    assert!(prepare(json!([group("a", "missing")]))
        .unwrap_err()
        .contains("unknown parent"));
    assert!(prepare(json!([group("a", "a")]))
        .unwrap_err()
        .contains("cycle"));
    assert!(
        prepare(json!([group("c", "a"), group("a", "b"), group("b", "a")]))
            .unwrap_err()
            .contains("cycle")
    );
}

#[test]
fn validate_operands_before_sampling() {
    let lamp = json!({"lamp":{"part":"part","lamp":"status"}});
    let count = json!({"count":{}});
    let check = |predicate| oip_project::validate_test(&json!({"duration":1,"checks":[predicate]}));
    for predicate in [
        json!({"tag":"State","at":0,"equals":{"text":"ready"}}),
        json!({"tag":"Word","at":0,"equals":"18446744073709551615"}),
        json!({"tag":"Elapsed","at":0,"min":"T#1s","max":"T#2s"}),
        json!({"probe":lamp,"always":true,"equals":false}),
        json!({"probe":lamp,"always":true,"equals":{"tag":"Running"}}),
        json!({"probe":count,"always":true,"near":{"probe":count}}),
    ] {
        check(predicate).unwrap();
    }
    for predicate in [
        json!({"tag":"State","at":0,"equals":{"text":"ready","extra":1}}),
        json!({"tag":"Word","at":0,"equals":9007199254740992_u64}),
        json!({"tag":"Word","at":0,"equals":"+1234567890123456"}),
        json!({"probe":lamp,"always":true,"equals":1}),
        json!({"probe":lamp,"always":true,"min":0,"max":1}),
        json!({"probe":lamp,"always":true,"equals":{"probe":count}}),
        json!({"probe":count,"always":true,"equals":{"probe":lamp}}),
        json!({"probe":count,"always":true,"near":{"probe":lamp}}),
        json!({"probe":count,"always":true,"equals":{"text":"4"}}),
        json!({"probe":count,"always":true,"equals":false}),
        json!({"tag":"State","always":true,"equals":{"probe":lamp,"tag":"State"}}),
    ] {
        assert!(check(predicate.clone()).is_err(), "{predicate}");
    }
}

#[test]
fn validate_fault_fields_by_kind_and_event_shapes() {
    let valid = json!({"duration":1,"checks":[{"at":0,"tag":"State","equals":true}],
        "faults":[{"at":0,"kind":"commsLoss","inputs":"hold","outputs":"off","statusTag":"OK"},
            {"at":0,"kind":"sensorStuck","part":"p","value":true,"param":"sensor"},
            {"at":0,"kind":"actuatorDead","part":"p"},
            {"at":0,"kind":"jam","zone":{"min":[0,0,0],"max":[1,1,1]}}]});
    oip_project::validate_test(&valid).unwrap();
    for patch in [
        json!({"faults":[{"at":0,"kind":"commsLoss","inputs":"fail"}]}),
        json!({"faults":[{"at":0,"kind":"commsLoss","part":""}]}),
        json!({"faults":[{"at":0,"kind":"commsLoss","statusTag":false}]}),
        json!({"faults":[{"at":0,"kind":"actuatorDead","part":"p","value":false}]}),
        json!({"faults":[{"at":0,"kind":"sensorStuck","part":"p","value":true,"param":""}]}),
        json!({"faults":[{"at":0,"kind":"jam","param":"p","zone":{"min":[0,0,0],"max":[1,1,1]}}]}),
        json!({"uses":[{"at":0,"part":"p","link":""}]}),
        json!({"inputs":[{"at":0,"tag":"Tag","value":{"text":"OK","other":0}}]}),
    ] {
        let mut spec = valid.clone();
        spec.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(oip_project::validate_test(&spec).is_err(), "{patch}");
    }
}

#[test]
fn memory_loader_limits_the_archive_and_its_expanded_entries_separately() {
    let data = include_bytes!("../../../examples/plc/Gantry-SFC.oip");
    for limit in [data.len() - 1, data.len()] {
        let error =
            oip_project::open_bytes_for_run(data.to_vec(), limit, &Default::default()).unwrap_err();
        assert!(error.contains("loader byte limit"), "{error}");
    }
    assert!(
        oip_project::open_bytes_for_run(b"PK".to_vec(), 100, &Default::default())
            .unwrap_err()
            .contains("invalid .oip archive")
    );
}
