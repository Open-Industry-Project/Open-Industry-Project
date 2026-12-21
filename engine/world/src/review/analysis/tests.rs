use crate::{World, review::Review, tests::factory};
use serde_json::{Value, json};

fn request() -> Value {
    let mut plan = factory();
    let program =
        "VAR Samples : ARRAY[0..9999] OF STRING[4]; Count : DINT; END_VAR Count := Count + 1;";
    plan["plc"] = json!({"hz":60,"source":program});
    let mut world = World::from_plan(plan.clone()).unwrap();
    let mut inputs =
        vec![json!({"step":0,"input":{"type":"runProgram","runs":[{"source":program}]}})];
    let mut checks = Vec::new();
    for text in ["First", "Next", "End"] {
        let input = json!({"type":"writePlcVars","values":{"Samples[9999]":text}});
        world.plc_command(&input).unwrap();
        inputs.push(json!({"step":world.steps(),"input":input}));
        world.step().unwrap();
        world.step().unwrap();
        checks.push(world.checkpoint().unwrap());
    }
    json!({"type":"review","plan":plan,"scene":{"parts":[]},"step":6,
        "analysis":{"mode":"verify"},
        "log":{"physics":"rust","inputs":inputs,"checks":checks,"end":6,"finalWorld":checks[2]["world"]}
    })
}

#[test]
fn zero_probe_and_branch_precede_the_recorded_controller() {
    let mut req = request();
    req["analysis"] = Value::Null;
    req["step"] = json!(0);
    req["variables"] = json!(["Count"]);
    let mut review = Review::default();
    let mut send = |request| review.command(request, &[]).0;
    let sample = send(req);
    assert_eq!(sample["type"], "frame", "{sample}");
    assert_eq!(sample["plc"], Value::Null);
    assert_eq!(sample["checkpoint"]["plc"], Value::Null);
    for msg in [
        json!({"type":"branchStart","step":0,"variables":["Count"]}),
        json!({"type":"branchAdvance","steps":2}),
    ] {
        let frame = send(msg);
        assert_eq!(frame["type"], "branchFrame", "{frame}");
        assert_eq!(frame["plc"], Value::Null);
    }
    let resumed = send(json!({"type":"seek","step":2,"variables":["Count"]}));
    assert_eq!(resumed["type"], "frame", "{resumed}");
    assert!(resumed["plc"]["watch"]["Count"].is_number());
}

#[test]
fn earlier_commands_cannot_address_a_controller_loaded_for_replay() {
    let mut req = request();
    let inputs = req["log"]["inputs"].as_array_mut().unwrap();
    let early = [
        json!({"type":"setForces","forces":{"Count":17}}),
        json!({"type":"writePlcVars","values":{"Count":88}}),
        json!({"type":"setScanPeriod","periodSec":0.5}),
        json!({"type":"rebindProgram","wired":{"inputs":[],"outputs":[]}}),
    ];
    inputs.splice(
        0..0,
        early
            .into_iter()
            .map(|input| json!({"step":0,"input":input})),
    );
    let mut review = Review::default();
    let (answer, _) = review.command(req, &[]);
    assert_eq!(answer["type"], "analysis", "{answer}");
    assert_eq!(answer["checked"], 3);
    assert_eq!(answer["mismatch"], Value::Null);
}

#[test]
fn distinguishes_verification_from_comparison_and_final_hash() {
    let mut req = request();
    let mut review = Review::default();
    let (answer, poses) = review.command(req.clone(), &[]);
    assert!(poses.is_empty());
    assert_eq!(answer["type"], "analysis", "{answer}");
    assert_eq!(answer["checked"], 3);
    assert_eq!(answer["mismatch"], Value::Null);
    assert_eq!(
        answer["report"],
        json!({"counts":{},"omitted":0,"events":[]})
    );
    req["log"]["finalWorld"] = json!(0.5);
    let answer = review.command(req.clone(), &[]).0;
    assert_eq!(answer["mismatch"], "world");
    assert_eq!(answer["report"]["firstWorldDifference"], 6);
    req["log"]["checks"][1]["world"] = json!(0.5);
    let answer = review.command(req.clone(), &[]).0;
    assert_eq!(answer["step"], 4);
    assert_eq!(answer["checked"], 1);
    assert_eq!(answer["report"], json!({}));
    req["log"]["checks"][0]["plc"] = json!(0.5);
    let answer = review.command(req.clone(), &[]).0;
    assert_eq!(answer["mismatch"], "plc");
    assert_eq!(answer["checked"], 0);
    req["analysis"]["mode"] = "compare".into();
    let answer = review.command(req, &[]).0;
    assert_eq!(answer["checked"], 3);
    assert_eq!(answer["report"]["firstPlcDifference"], 2);
    assert_eq!(answer["report"]["firstWorldDifference"], 4);
}

#[test]
fn multi_probe_reports_cells_before_inputs_and_checks_the_next_boundary() {
    let mut req = request();
    let plan = req["plan"].take();
    req["rebind"] = true.into();
    req["variables"] = json!(["samples[9999]", "Samples[10000]"]);
    req["analysis"] =
        json!({"mode":"probe","steps":[0,2,3],"include":{"plc":true,"cargo":true,"parts":true}});
    req["log"]["checks"][1]["world"] = json!(0.5);
    let mut review = Review::default();
    assert_eq!(review.command(req.clone(), &[]).0["type"], "needsPlan");
    let (answer, _) = review.command(json!({"type":"init","plan":plan}), &[]);
    assert_eq!(answer["type"], "analysis", "{answer}");
    assert_eq!(answer["step"], 4);
    assert_eq!(answer["report"]["firstWorldDifference"], 4);
    let states = &answer["states"];
    assert_eq!(states[0]["plc"], Value::Null);
    assert_eq!(states[1]["plc"]["variables"]["samples[9999]"], "Firs");
    assert_eq!(states[1]["plc"]["missing"], json!(["Samples[10000]"]));
    assert_eq!(states[2]["plc"]["variables"]["samples[9999]"], "Next");
    assert_eq!(states[2]["cargo"]["count"], 0);
    assert_eq!(states[2]["parts"], json!({"tags":{}}));
    req["analysis"]["steps"] = json!([5, 2]);
    req["plan"] = plan;
    assert_eq!(review.command(req, &[]).0["type"], "unsupported");
}
