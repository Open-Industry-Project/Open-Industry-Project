//! Compare the editor's full contact layout with a fresh compilation from
//! placement records. The catalog given to Rust contains no demo bindings.
use super::compare;
use crate::{World, compile_scene};
use serde_json::{Value, json};
use std::path::Path;
use std::process::Command;

fn capture() -> Value {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let file = root.join("target/palletizer-reference.json");
    let status = Command::new("node")
        .current_dir(root.join("../.."))
        .args(["scripts/native-world.mjs", "--out"])
        .arg(&file)
        .status()
        .expect("Node is required for the editor reference");
    assert!(status.success(), "Could not capture the editor demo");
    serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap()
}

fn compare_binding(reference: &Value, actual: &Value, label: &str) {
    let mut reference = reference.clone();
    // The editor reserves spare zero-filled facet rows. Only the occupied
    // prefix is exported by the native compiler. Step both original layouts.
    let used = reference["layout"]["decks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|deck| deck[1].as_u64().unwrap() + deck[2].as_u64().unwrap())
        .max()
        .unwrap() as usize;
    let facets = reference["layout"]["facets"].as_array_mut().unwrap();
    for row in &facets[used..] {
        assert_eq!(row.as_array().unwrap().len(), 16);
        assert!(
            row.as_array()
                .unwrap()
                .iter()
                .all(|x| x.as_f64() == Some(0.))
        );
    }
    facets.truncate(used);
    crate::scene::resolve_controller(&mut reference["plc"]).unwrap();
    compare(&reference, actual, label);
}

fn operator_events(plan: &Value) -> Vec<(usize, String)> {
    let parts = plan["parts"].as_array().unwrap();
    let button = |name: &str| {
        parts
            .iter()
            .find(|p| p["kind"] == "button" && p["params"]["tag"] == name)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let gate = parts
        .iter()
        .find(|p| {
            p["ops"]
                .as_array()
                .is_some_and(|ops| ops.iter().any(|op| op["kind"] == "gate"))
        })
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    vec![
        (5, button("Start")),
        (61, button("Stop")),
        (75, button("EStop")),
        (102, button("EStop")),
        (130, gate.clone()),
        (158, gate),
    ]
}

fn replay(reference: Value, actual: Value, with_plc: bool) {
    let events = if with_plc {
        operator_events(&reference)
    } else {
        Vec::new()
    };
    let mut editor = World::from_plan(reference).unwrap();
    let mut placed = World::from_plan(actual).unwrap();
    assert!(!editor.is_guided() && !placed.is_guided());
    let steps = if with_plc { 180 } else { 60 };
    for step in 1..=steps {
        for (_, id) in events.iter().filter(|(at, _)| *at == step) {
            editor.use_part(id).unwrap();
            placed.use_part(id).unwrap();
        }
        editor.step().unwrap();
        placed.step().unwrap();
        assert_eq!(
            placed.checkpoint().unwrap(),
            editor.checkpoint().unwrap(),
            "step {step}, PLC {with_plc}"
        );
    }
    assert_eq!(placed.scans(), editor.scans());
    assert_eq!(placed.scans() > 0, with_plc);
}

#[test]
#[ignore = "requires Node and the editor dependencies"]
fn complete_palletizer_replay() {
    let mut reference = capture();
    let mut binding = reference
        .as_object_mut()
        .unwrap()
        .remove("binding")
        .unwrap();
    let scene = binding["scene"].take();
    let catalog: Value =
        serde_json::from_slice(include_bytes!("../../../web/catalog.json")).unwrap();
    assert!(catalog.get("layout").is_none() && catalog.get("parts").is_none());
    assert!(catalog["binding"]["scene"].get("parts").is_none());
    let mut request = reference["plc"].clone();
    assert_eq!(request["hz"], reference["hz"]);
    request["scene"] = scene;
    let bare = json!({"scene":request["scene"],"hz":request["hz"],"commands":[]});
    let mut physical = reference.clone();
    physical["plc"] = Value::Null;
    let free = compile_scene(catalog.clone(), &bare).unwrap();
    compare_binding(&physical, &free, "demo.contact");
    let running = compile_scene(catalog, &request).unwrap();
    compare_binding(&reference, &running, "demo.controller");
    replay(physical, free, false);
    replay(reference, running, true);
}
