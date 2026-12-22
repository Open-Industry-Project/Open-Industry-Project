use super::compile;
use oip_signals::devices::Plan;
use serde_json::{Value, json};

fn compile_json(source: &str) -> Value {
    serde_json::from_str(&compile(source)).unwrap()
}

#[test]
fn published_geometry_emits_a_parametric_array_without_a_scan() {
    let caps: Value = serde_json::from_str(&super::capabilities()).unwrap();
    let rack = compile_json(caps["geometry"]["example"].as_str().unwrap());
    assert!(rack.get("program").is_none() && rack.get("components").is_none());
    assert_eq!(
        rack["geometry"]["locations"],
        json!([{"line":6,"column":9}])
    );
    assert_eq!(
        rack["geometry"]["links"],
        json!([{
            "name":"shelf","shape":{"kind":"box","size":[1.0,0.04,0.6],
                "sizeParams":[{"axis":0,"param":"width","scale":1.0,"add":0.0}]},
            "offset":[0.0,0.1,0.0],"color":[0.2,0.4,0.6],
            "array":{"count":"levels","step":[0.0,0.4,0.0],
                "stepParams":[{"axis":1,"param":"pitch","scale":1.0,"add":0.0}]}
        }])
    );
}

#[test]
fn rig_links_share_declarations_with_the_device_and_logic() {
    let geometry = r#"geometry {
        frame "arm" at (0, 0, -0.5 * width + 0.25) parent "base";
        box "blade" (width, 0.02, 0.01) parent "arm" throughDeck;
        cylinder "pin" (width / 4, width * 0.5 - 0.25) parent "arm"
            rotate (angle, 0, 0) repeat 2 by (width, 0, 0) centered visual
            roughness 0.3 metalness 0.8;
    }
    param width: number = 2;
    param angle: number = 0.5;"#;
    let stop = compile_json(&format!(
        r#"oip Stop {{ {geometry}
        input up: bool = "Raise";
        joint "raise" = move(up, width, 0.15);
    }}"#
    ));
    let links = &stop["geometry"]["links"];
    assert_eq!(stop["components"][0]["kind"], "jointActuator");
    assert_eq!(links[0]["parent"], "base");
    assert_eq!(links[0]["offset"][2], -0.75);
    assert_eq!(
        links[0]["offsetParams"],
        json!([{"axis":2,"param":"width","scale":-0.5,"add":0.25}])
    );
    assert_eq!(links[1]["throughDeck"], true);
    let pin = &links[2];
    assert_eq!(
        pin["shape"],
        json!({
            "kind":"cylinder","radius":0.5,"height":0.75,
            "sizeParams":[{"axis":0,"param":"width","scale":0.25,"add":0.0},
                          {"axis":1,"param":"width","scale":0.5,"add":-0.25}]
        })
    );
    assert_eq!(pin["parent"], "arm");
    assert_eq!(pin["rotationParams"][0]["param"], "angle");
    assert_eq!(pin["array"]["copies"], 2);
    assert_eq!(pin["array"]["centered"], true);
    assert_eq!(pin["collision"], "none");
    assert_eq!(pin["metalness"], 0.8);
    assert_eq!(pin["roughness"], 0.3);

    let logic = compile_json(&format!(
        r#"oip Check {{ {geometry}
        output valid: bool = "Valid";
        write valid = width > 1;
    }}"#
    ));
    assert_eq!(logic["geometry"]["links"], *links);
    assert_eq!(logic["program"]["kind"], "logic");
}

#[test]
fn reject_invalid_geometry_without_dropping_any_behavior() {
    for (code, row) in [
        ("syntax", ""),
        ("syntax", r#"mesh "m";"#),
        ("reserved_name", r#"frame "__proto__";"#),
        ("duplicate", r#"frame "a"; frame "a";"#),
        ("duplicate", r#"box "a" (1,1,1) visual visual;"#),
        ("invalid_target", r#"frame "a" color (0,0,0);"#),
        ("invalid_target", r#"box "a" (1,1,1) visual throughDeck;"#),
        ("invalid_value", r#"box "a" (1,1,1) color (2,0,0);"#),
        ("unknown_name", r#"cylinder "a" (missing,1);"#),
        ("type_mismatch", r#"frame "a" at (flag,0,0);"#),
        ("invalid_value", r#"box "a" (size-2,1,1);"#),
        ("invalid_value", r#"box "a" (size*size,1,1);"#),
        ("invalid_value", r#"box "a" (1/size,1,1);"#),
        ("invalid_value", r#"box "a" (size/0,1,1);"#),
        ("invalid_value", r#"box "a" (size*1e308,1,1);"#),
        ("invalid_value", r#"box "a" (1,1,1) repeat 257 by (1,0,0);"#),
        ("invalid_value", r#"box "a" (1,1,1) repeat 1.2 by (1,0,0);"#),
        ("syntax", r#"frame "a""#),
    ] {
        let result = compile_json(&format!(
            "oip Bad {{ param size:number=2; param flag:bool=true;\ngeometry {{ {row} }} }}"
        ));
        assert_eq!(result["code"], code, "{row}: {result}");
        assert_eq!(result["line"], 2);
        assert!(result.get("geometry").is_none());
    }
    let links = (0..65)
        .map(|i| format!(r#"frame "x{i}";"#))
        .collect::<String>();
    let result = compile_json(&format!("oip Bad {{ geometry {{ {links} }} }}"));
    assert_eq!(result["code"], "limit");
    for extra in [
        r#"geometry { frame "other"; }"#,
        "state x: bool = true;",
        "write x = true;",
        r#"input x: bool = "Up";"#,
    ] {
        let result = compile_json(&format!(
            r#"oip Bad {{ geometry {{ frame "a"; }} {extra} }}"#
        ));
        assert!(result.get("error").is_some(), "accepted {extra}");
    }
}

#[test]
fn physical_examples_emit_sdk_components_and_rig_locations() {
    let caps: Value = serde_json::from_str(&super::capabilities()).unwrap();
    let examples = &caps["physical"]["examples"];
    let eye = compile_json(examples["presence"].as_str().unwrap());
    assert_eq!(
        eye["components"],
        json!([{
            "kind": "presence", "beam": "lens", "tagParam": "detected", "rangeParam": "range",
            "normallyClosedParam": "nc", "markParam": "mark", "lamp": "led"
        }])
    );
    assert_eq!(
        eye["params"]["mark"],
        json!({"type":"string","default":"","suggest":"marks"})
    );
    assert_eq!(
        eye["locations"],
        json!({
            "beam": {"line":6,"column":25}, "lamp": {"line":7,"column":8}
        })
    );
    let stop = compile_json(examples["jointActuator"].as_str().unwrap());
    assert_eq!(
        stop["components"],
        json!([{
            "kind": "jointActuator", "joint": "raise", "tagParam": "up", "travelSeconds": 0.15,
            "stroke": {"endParam":"stroke"}, "activeParam": "active", "positionTagParam": "height"
        }])
    );
    assert_eq!(stop["locations"], json!({"joint":{"line":6,"column":9}}));
    assert_eq!(stop["params"]["up"]["autoWhenDriven"], true);
    assert_eq!(stop["params"]["height"]["stType"], "REAL");
    for script in [eye, stop] {
        assert!(script.get("program").is_none());
        assert!(script.get("bindings").is_none());
    }
}

#[test]
fn optional_physical_bindings_and_parametric_travel() {
    let stop = compile_json(
        r#"oip Stop {
        input tag: bool = "Raise";
        param width: number = .2;
        param raiseHeight: number = .04;
        param airPressureHeight: number = .07;
        joint "raise" = move(tag, stroke(raiseHeight, airPressureHeight, -0.12), .15);
    }"#,
    );
    assert_eq!(stop["params"]["width"]["default"], 0.2);
    assert!(stop["params"]["tag"].get("autoWhenDriven").is_none());
    assert_eq!(
        stop["components"],
        json!([{
            "kind":"jointActuator","joint":"raise","tagParam":"tag","travelSeconds":0.15,
            "stroke":{"endParam":"raiseHeight","startParam":"airPressureHeight","startOffset":-0.12}
        }])
    );
    let stop =
        compile_json(r#"oip Stop { joint "x" = move(tag, -.04, 1); input tag: bool = ""; }"#);
    assert_eq!(stop["components"][0]["stroke"], -0.04);
    let eye = compile_json(
        r#"oip Eye {
        param range: number = 2;
        param mark: string = "Seen";
        output tag: bool = "Seen";
        write tag = beam("lens", range, mark);
    }"#,
    );
    assert_eq!(
        eye["components"],
        json!([{
            "kind":"presence", "beam":"lens", "rangeParam":"range", "tagParam":"tag", "markParam":"mark"
        }])
    );
    let logic = compile_json(
        r#"oip Logic { input beam: bool = "X"; output y: bool = "Y"; write y = beam; }"#,
    );
    assert_eq!(logic["program"]["kind"], "logic");
}

#[test]
fn reject_invalid_physical_references_and_missing_logic_outputs() {
    let eye = r#"output y: bool = "Y"; param r: number = 1; write y = beam("lens", r);"#;
    let joint = r#"input x: bool = "X"; joint "raise" = move(x, .04, 1);"#;
    let position = r#"output h: real = "H"; write h = position("raise");"#;
    for (code, body) in [
        ("invalid_target", format!("{eye} state count: number = 0;")),
        ("invalid_target", format!("{eye} machine idle {{}}")),
        ("invalid_target", format!(r#"{eye} lamp "led" = r;"#)),
        (
            "duplicate",
            format!(r#"{eye} lamp "led" = y; lamp "led" = y;"#),
        ),
        ("duplicate", format!(r#"{eye} write y = true;"#)),
        ("reserved_name", eye.replace("lens", "constructor")),
        ("unknown_name", eye.replace(", r)", ", missing)")),
        ("invalid_value", eye.replace("= 1;", "= -1;")),
        ("type_mismatch", eye.replace("bool", "real")),
        ("type_mismatch", eye.replace(", r)", ", r, r)")),
        (
            "duplicate",
            format!(r#"{joint} joint "raise" = move(x, .04, 1);"#),
        ),
        ("invalid_value", joint.replace(", 1)", ", 0)")),
        ("type_mismatch", joint.replace("bool", "int")),
        (
            "type_mismatch",
            format!("{joint} {}", position.replace("real", "dint")),
        ),
        (
            "unknown_name",
            format!("{joint} {}", position.replace("raise", "other")),
        ),
        ("invalid_target", position.into()),
        ("syntax", joint.replace(".04", ".04 + 1")),
        ("syntax", eye.replace("r);", "r) && true;")),
    ] {
        let result = compile_json(&format!("oip Bad {{ {body} }}"));
        assert_eq!(result["code"], code, "{body}: {result}");
        assert!(result.get("components").is_none());
    }
}

#[test]
fn published_statements_compile_together_and_drive_a_device() {
    let caps: Value = serde_json::from_str(&super::capabilities()).unwrap();
    let statements = caps["statements"]
        .as_object()
        .unwrap()
        .values()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>()
        .join("\n");
    let source = caps["syntax"]["script"]
        .as_str()
        .unwrap()
        .replace("...", &statements);
    let mut plan = bind(&compile_json(&source));
    step(&mut plan, &[1.], &[1.]);
    step(&mut plan, &[1.], &[1.]);
    step(&mut plan, &[1.], &[0.]);
    for (name, st) in caps["types"]["ports"].as_object().unwrap() {
        let script = compile_json(&format!(
            r#"oip Pass {{input x: {name} = "X"; output y: {name} = "Y"; write y = x;}}"#
        ));
        assert_eq!(&script["params"]["x"]["stType"], st);
        assert_eq!(&script["params"]["y"]["stType"], st);
    }
}

#[test]
fn every_advertised_code_has_a_located_error() {
    let caps: Value = serde_json::from_str(&super::capabilities()).unwrap();
    let mut codes = caps["diagnostics"]["codes"].as_array().unwrap().clone();
    let oversize = vec![b' '; caps["limits"]["sourceBytes"].as_u64().unwrap() as usize + 1];
    let cases: &[(&str, &[u8])] = &[
        ("syntax", b""),
        ("limit", &oversize),
        ("encoding", &[0xff]),
        (
            "unknown_name",
            br#"oip T { output x: bool = "X"; write x = typo; }"#,
        ),
        ("reserved_name", b"oip constructor {}"),
        (
            "duplicate",
            b"oip T { state x: bool = true; state x: bool = false; }",
        ),
        (
            "type_mismatch",
            br#"oip T { output x: bool = "X"; write x = 1; }"#,
        ),
        (
            "invalid_target",
            br#"oip T { output x: bool = "X"; write x = x; }"#,
        ),
        ("missing_write", br#"oip T { output x: bool = "X"; }"#),
        ("invalid_value", b"oip T { param n: number = 1e999; }"),
    ];
    for &(expected, source) in cases {
        let error: Value = serde_json::from_str(&super::compile_bytes(source)).unwrap();
        assert_eq!(error["code"], expected, "{error}");
        assert!(error["error"].is_string());
        assert_eq!(error["line"], 1);
        assert!(error["column"].as_u64().unwrap() > 0);
        let index = codes.iter().position(|code| code == expected).unwrap();
        codes.remove(index);
    }
    assert!(codes.is_empty(), "untested codes {codes:?}");
}

pub(super) fn bind(script: &Value) -> Plan {
    assert!(script.get("error").is_none(), "{script}");
    let op = &script["program"];
    let mut image = vec![
        op["fields"].as_array().unwrap().len() as f64,
        op["registers"].as_array().unwrap().len() as f64,
    ];
    for key in ["registers", "code"] {
        image.extend(
            op[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_f64().unwrap()),
        );
    }
    let mut plan = Plan::default();
    plan.component_bind(0, 13, false, 0., 0., 0., 0.);
    let slots = |kind: &str| {
        op[kind]
            .as_array()
            .unwrap()
            .iter()
            .map(super::io::width)
            .sum()
    };
    assert!(plan.bind_logic(0, &image, slots("inputs"), slots("outputs")));
    plan
}

pub(super) fn step(plan: &mut Plan, inputs: &[f64], expected: &[f64]) {
    let image = plan.logic_inputs(0).unwrap();
    image.fill(0.);
    image[..inputs.len()].copy_from_slice(inputs);
    plan.logic_step(0, 0.25).unwrap();
    assert_eq!(&plan.logic_outputs(0).unwrap()[..expected.len()], expected);
}

#[test]
fn approach_is_bounded_per_step_and_stops_exactly_at_the_setpoint() {
    let mut plan = bind(&compile_json(
        r#"oip Axis {
          input target: real = "Target";
          output actual: real = "Actual";
          output error: real = "Error";
          param max: number = 1.25;
          state x: number = 0;
          next x = approach(x, clamp(target, -max, max), max(0, min(2, 3)) * dt());
          write actual = x;
          write error = abs(target - x);
        }"#,
    ));
    step(&mut plan, &[9.], &[0.5, 8.5]);
    step(&mut plan, &[9.], &[1., 8.]);
    step(&mut plan, &[9.], &[1.25, 7.75]);
    step(&mut plan, &[-9.], &[0.75, 9.75]);
    step(&mut plan, &[0.625], &[0.625, 0.]);
    step(&mut plan, &[0.625], &[0.625, 0.]);
}

#[test]
fn numeric_calls_require_matching_arity_and_numeric_arguments() {
    for expression in [
        "dt(1)",
        "abs()",
        "min(2)",
        "max(1, 2, 3)",
        "clamp(1, 2)",
        "approach(1, 2, 3, 4)",
        "abs(true)",
        "min(0, false)",
        "clamp(1, false, 3)",
        "approach(0, 1, true)",
    ] {
        let result = compile_json(&format!(
            "oip Bad {{ output y:real=\"Y\";\nwrite y = {expression}; }}"
        ));
        assert_eq!(result["line"], 2, "{expression}: {result}");
        assert!(result.get("program").is_none());
        if expression.contains("true") || expression.contains("false") {
            assert_eq!(result["code"], "type_mismatch");
        }
    }
}

#[test]
fn first_enabled_transition_wins_and_timer_samples_the_previous_mode() {
    let script = compile_json(
        r#"
        oip Cycle {
            input start: bool = "Start";
            output busy: bool = "Busy";
            output cycles: dint = "Cycles";
            output pulse: bool = "Pulse";
            param delay: number = 0.5;
            state count: number = 0;
            edge fire = rising(start);
            edge release = falling(start);
            timer done = after(delay, in(run));
            machine idle {
                idle -> run when fire;
                idle -> idle when true;
                run -> idle when fire || done; // no second transition on entry
            }
            next count = fire ? count + 1 : count;
            write busy = in(run);
            write cycles = count;
            write pulse = fire || release;
        }
    "#,
    );
    let mut plan = bind(&script);
    let op = &script["program"];
    assert_eq!(op["name"], "Cycle");
    assert_eq!(op["inputs"], json!([{"tag":"start", "type":"BOOL"}]));
    assert_eq!(op["outputs"][1], json!({"tag":"cycles", "type":"DINT"}));
    assert_eq!(
        script["params"]["start"],
        json!({"type":"tag", "dir":"in", "stType":"BOOL", "default":"Start"})
    );
    assert_eq!(
        script["params"]["delay"],
        json!({"type":"number", "default":0.5})
    );
    let delay = &script["bindings"][0];
    assert_eq!(delay["key"], "delay");
    assert_eq!(delay["positive"], true);
    assert_eq!(
        op["registers"][delay["slot"].as_u64().unwrap() as usize],
        0.5
    );
    for name in [
        "machine",
        "number:count",
        "rising:fire",
        "falling:release",
        "timer:done",
    ] {
        assert!(op["fields"].as_array().unwrap().contains(&json!(name)));
    }
    step(&mut plan, &[1.], &[1., 1., 1.]);
    step(&mut plan, &[1.], &[1., 1., 0.]);
    step(&mut plan, &[1.], &[0., 1., 0.]);
    step(&mut plan, &[0.], &[0., 1., 1.]);
    step(&mut plan, &[1.], &[1., 2., 1.]);
}

#[test]
fn state_updates_commit_together_before_writes() {
    let mut plan = bind(&compile_json(
        r#"oip Swap {
            state a: number = 1;
            state b: number = 2;
            output x: real = "X";
            output y: int = "Y";
            next a = b;
            next b = a;
            write x = a;
            write y = b;
        }"#,
    ));
    step(&mut plan, &[], &[2., 1.]);
    step(&mut plan, &[], &[1., 2.]);
}

#[test]
fn driven_and_precedence_use_the_same_operands_as_the_device_scan() {
    let script = compile_json(
        r#"oip Level {
            input x: real = "Level";
            output score: number = "Score";
            output ok: bool = "Ok";
            output code: int = "Code";
            param enabled: bool = true;
            write score = driven(x) ? -(x + 1) * 2 + 8 / 4 : -1;
            write ok = !enabled || x >= 1 && x < 5 && x != 3;
            write code = x == 3 ? 0 : x <= 1 ? 2 : 3;
        }"#,
    );
    let mut plan = bind(&script);
    assert_eq!(script["params"]["score"]["stType"], "REAL");
    assert_eq!(script["bindings"][0]["positive"], false);
    step(&mut plan, &[f64::NAN], &[-1., 0., 2.]);
    step(&mut plan, &[2.], &[-4., 1., 3.]);
    step(&mut plan, &[3.], &[-6., 0., 0.]);
}

#[test]
fn diagnostics_point_to_the_unknown_name() {
    let error =
        compile_json("oip Bad {\r\n  output ok: bool = \"Ok\"; // flag\r\n  write ok = typo;\r\n}");
    assert_eq!(error["line"], 3);
    assert_eq!(error["column"], 14);
    assert!(error["error"].as_str().unwrap().contains("typo"));
}

#[test]
fn comments_and_escaped_tags_keep_editor_offsets() {
    let source = "\u{feff}// part\r\noip Names {\r\n  output ok: bool = \"🚦\\\"Run\"; write ok = true;\r\n}";
    let script = compile_json(source);
    assert_eq!(script["params"]["ok"]["default"], "🚦\"Run");
    let error = compile_json(&source.replace("= true", "= typo"));
    assert_eq!(error["line"], 3);
    let line = source.lines().nth(2).unwrap();
    let column = line[..line.find("true").unwrap()].encode_utf16().count() + 1;
    assert_eq!(error["column"], column);
}

#[test]
fn an_edge_reads_the_elapsed_timer_on_the_same_step() {
    let source = r#"oip Dwell {
        input seen: bool = "Present";
        output pulse: bool = "Read";
        edge start = rising(ready);
        timer ready = after(0.5, seen);
        write pulse = start;
    }"#;
    let mut plan = bind(&compile_json(source));
    for (seen, pulse) in [(1., 0.), (1., 1.), (1., 0.), (0., 0.), (1., 0.), (1., 1.)] {
        step(&mut plan, &[seen], &[pulse]);
    }
    let cycle = compile_json(&source.replace("0.5, seen", "0.5, start"));
    assert!(cycle["error"].as_str().unwrap().contains("cycle"));
    assert_eq!(cycle["line"], 4);
}

#[test]
fn repeated_parameter_reads_share_one_binding_and_timer_constraint() {
    let script = compile_json(
        r#"oip Delay {
        output ready: bool = "Ready";
        param gate: bool = true;
        param seconds: number = .5;
        timer first = after(seconds, gate);
        timer second = after(seconds, first);
        write ready = gate && second && seconds > 0;
    }"#,
    );
    assert_eq!(script["bindings"].as_array().unwrap().len(), 2);
    assert_eq!(script["bindings"][0]["positive"], false);
    assert_eq!(script["bindings"][1]["positive"], true);
    let mut plan = bind(&script);
    step(&mut plan, &[], &[0.]);
    step(&mut plan, &[], &[0.]);
    step(&mut plan, &[], &[1.]);
}

fn reject(body: &str) {
    let error = compile_json(&format!(r#"oip Bad {{ output ok: bool = "Ok"; {body} }}"#));
    assert!(error["error"].is_string(), "accepted {body}");
    assert!(error.get("program").is_none());
}

#[test]
fn invalid_types_and_references_do_not_produce_a_program() {
    for body in [
        "write ok = true + 1 > 0;",
        "write ok = 1 && true;",
        "write ok = true ? true : 0;",
        "write ok = 0;",
        "write ok = in(absent);",
        "write ok = driven(ok);",
        "state x: bool = false; next x = 1; write ok = x;",
        "edge e = rising(1); write ok = e;",
        "timer t = after(0, true); write ok = t;",
        "param t: number = -1; timer d = after(t, true); write ok = d;",
        "state n: number = 1e999; write ok = true;",
        "param __proto__: bool = true; write ok = true;",
        "input x: bool = \"constructor\"; write ok = x;",
        "input x: bool = \"\\u005f_proto__\"; write ok = x;",
        "input x: bool = \"bad\\q\"; write ok = x;",
        "input x: bool = \"X\"; state x: bool = false; write ok = x;",
        "input x: number = \"Ok\"; write ok = x > 0;",
        "output x: bool = \"Ok\"; write ok = true; write x = false;",
        "machine a {} machine b {} write ok = true;",
        "edge loop = rising(loop); write ok = loop;",
        "timer loop = after(1, loop); write ok = loop;",
        "write ok = ok;",
        "input x: bool = \"Unterminated; write ok = true;",
        "write ok = (true && );",
        "write ok = true; write ok = false;",
        "next ok = false; write ok = true;",
        "write ok = true",
        "",
    ] {
        reject(body);
    }
}

#[test]
fn bounded_syntax_and_device_layout() {
    reject(&format!(
        "{}write ok = true;",
        " ".repeat(super::limits::SOURCE_BYTES)
    ));
    reject(&format!("write ok = {}true;", "!".repeat(16_384)));
    reject(&format!("write ok = {}true;", "!".repeat(1000)));
    reject("state values: [number; 1048577] = [0; 1048577]; write ok = true;");
    let mut modes = String::from("machine idle {");
    for i in 0..64 {
        modes.push_str(&format!("idle -> m{i} when true;"));
    }
    reject(&(modes + "} write ok = true;"));
    reject(r#"input a:[bool;1048576]="A"; input b:bool="B"; write ok=true;"#);
    reject(r#"output a:[int;1048576]="A"; write ok=true;"#);
}

#[test]
fn physical_writers_and_logic_do_not_share_output_slots() {
    let result = compile_json(
        r#"
        oip Lane {
          param range: number = 0.7;
          output seen: bool = "Eye";
          input release: bool = "Release";
          output run: bool = "Run";
          output count: int = "Count";
          output travel: real = "Travel";
          write seen = beam("lens", range);
          write run = release || !previous(seen);
          write count = previous(seen) ? 1 : 0;
          component surfaceDrive { speedParam: "range", runFrom: "run" };
          component encoder { distanceTagParam: "travel" };
        }"#,
    );
    assert_eq!(
        result["paramOrder"],
        json!(["range", "seen", "release", "run", "count", "travel"])
    );
    let program = &result["program"];
    assert_eq!(
        program["inputs"],
        json!([
            {"tag": "release", "type":"BOOL"},
            {"tag":"seen", "type":"BOOL","previous":true}
        ])
    );
    assert_eq!(
        program["outputs"],
        json!([
            {"tag":"run","type":"BOOL"}, {"tag":"count","type":"INT"}
        ])
    );
    let rows = result["components"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[1]["runFrom"], "run");
}

#[test]
fn check_ownership_across_devices_before_binding_a_placement() {
    let prefix = r#"input up: bool="Up"; output pos:real="Position"; param x:number=1;"#;
    let joint = r#"joint "a"=move(up,1,1); write pos=position("a");"#;
    for (code, extra) in [
        (
            "duplicate",
            r#"component jointActuator { joint:"a", tagParam:"up", stroke:1, travelSeconds:1 };"#,
        ),
        (
            "duplicate",
            r#"component distance {beam:"lens",rangeParam:"x",tagParam:"pos"};"#,
        ),
        (
            "duplicate",
            r#"component surfaceDrive {speedParam:"x"}; component surfaceDrive {speedParam:"x"};"#,
        ),
        (
            "invalid_target",
            r#"component encoder {distanceTagParam:"pos"};"#,
        ),
        (
            "invalid_target",
            r#"component indicator {whenExtended:"a",lamp:"on",tagParam:"up"};"#,
        ),
        ("invalid_target", "passive;"),
        (
            "invalid_target",
            r#"output flag: bool="Done"; write flag = previous(up);"#,
        ),
    ] {
        let result = compile_json(&format!("oip X {{ {prefix} {joint}\n{extra} }}"));
        assert_eq!(result["code"], code, "{extra}: {result}");
        assert_eq!(result["line"], 2);
        assert!(result.get("components").is_none());
    }
    let lamps = (0..65)
        .map(|i| format!(r#"component indicator {{lamp:"light{i}",tagParam:"up"}};"#))
        .collect::<String>();
    let result = compile_json(&format!(r#"oip Large {{ input up:bool="Up"; {lamps} }}"#));
    assert_eq!(result["code"], "limit");
}

#[test]
fn passive_options_cannot_override_port_types_or_defaults() {
    let result = compile_json(
        r#"oip Post {
        passive;
        param shape:enum="round" { options:[{value:"round",label:"Round"}] };
        param size:number=1 { min:0.1, handle:{kind:"face",axis:"x"} };
    }"#,
    );
    assert_eq!(result["params"]["size"]["handle"]["axis"], "x");
    assert_eq!(result["params"]["shape"]["options"][0]["value"], "round");
    for field in [
        "type:\"string\"",
        "default:3",
        "dir:\"in\"",
        "min:true",
        "handle:{kind:\"code\"}",
    ] {
        let result = compile_json(&format!(
            "oip X {{ passive; param n:number=1 {{ {field} }}; }}"
        ));
        assert_eq!(result["code"], "invalid_value");
    }
}

#[test]
fn a_whole_number_remainder_makes_a_known_random_sequence() {
    // The minimal standard generator reaches 1043618065 on step 10000 from a seed of 1.
    let result = compile_json(
        r#"oip Random {
          output seed: real = "Seed";
          fn draw(s: number) -> number {
            return s * 16807 - floor(s * 16807 / 2147483647) * 2147483647;
          }
          state s: number = 1;
          next s = draw(s);
          write seed = s;
        }"#,
    );
    let mut plan = bind(&result);
    step(&mut plan, &[], &[16807.]);
    step(&mut plan, &[], &[282475249.]);
    for _ in 2..9999 {
        plan.logic_step(0, 0.25).unwrap();
    }
    step(&mut plan, &[], &[1043618065.]);
}

#[test]
fn atan2_covers_the_whole_circle() {
    let mut plan = bind(&compile_json(
        r#"oip Angle {
          input y: real = "Y";
          input x: real = "X";
          output angle: real = "Angle";
          write angle = atan2(y, x);
        }"#,
    ));
    use std::f64::consts::{FRAC_PI_2, PI};
    step(&mut plan, &[1., 0.], &[FRAC_PI_2]);
    step(&mut plan, &[0., -1.], &[PI]);
    step(&mut plan, &[-1., 0.], &[-FRAC_PI_2]);
    let short = compile_json("oip T { output b: real = \"B\"; write b = floor(1, 2); }");
    assert_eq!(short["code"], "type_mismatch");
    let drawing_only = compile_json("oip T { output b: real = \"B\"; write b = ceil(1); }");
    assert!(drawing_only["error"].is_string());
}
