use super::{capabilities, object, output_fields};
use crate::{Tokens, code, compile, lex, limits};
use serde_json::{Value, json};

fn script(body: &str) -> Value {
    let source = format!("oip Check {{\n{body}\n}}");
    serde_json::from_str(&compile(&source)).unwrap()
}

fn checked(body: &str) -> Value {
    let result = script(body);
    assert!(result.get("error").is_none(), "{result}");
    result["components"].clone()
}

#[test]
fn published_drive_and_encoder_compile() {
    let caps = capabilities();
    let source = caps["example"].as_str().unwrap();
    let result: Value = serde_json::from_str(&compile(source)).unwrap();
    assert_eq!(
        result["components"],
        json!([
            {"kind":"surfaceDrive", "speedParam":"speed", "runTagParam":"run"},
            {"kind":"encoder", "distanceTagParam":"travel"}
        ])
    );
    assert_eq!(
        caps["kinds"]["lampBank"]["required"]["tagParam"],
        "in INT port"
    );
    assert_eq!(
        output_fields("surfaceDrive").collect::<Vec<_>>(),
        ["runningTagParam", "velocityTagParam"]
    );
}

#[test]
fn drives_accept_surface_specific_fields_and_nested_units() {
    let components = checked(
        r#"
        param speed: number = -1;
        param skew: number = 15;
        param pitch: number = 0.1;
        param fpm: bool = false;
        input setpoint: real = "Setpoint";
        output pulse: bool = "Pulse";
        component surfaceDrive {
            surface: "roller", skewParam: "skew", speedParam: "speed",
            fpm: { enabledParam: "fpm", speedParam: "speed", setpointTagParam: "setpoint" },
        };
        component encoder { pulseTagParam: "pulse", pitchParam: "pitch", pitchUnit: "in" };
    "#,
    );
    assert_eq!(components[0]["fpm"]["setpointTagParam"], "setpoint");
    assert_eq!(components[1]["pitchUnit"], "in");

    let arc = checked(
        r#"
        param width: number = 1.5;
        param radius: number = 0.6;
        param speed: number = 1;
        component surfaceDrive { speedParam: "speed", widthParam: "width",
            innerRadiusParam: "radius", surface: "arc" };
    "#,
    );
    assert_eq!(arc[0]["surface"], "arc");
}

#[test]
fn cargo_ports_require_one_complete_typed_write_pair() {
    let ports = r#"
        param key: string = "serial";
        input stamp: bool = "Stamp";
        input value: dint = "Value";
        input wrong: int = "Wrong";
        output serial: dint = "Serial";
        output valid: bool = "Valid";
    "#;
    let station = |args: &str| {
        format!(
            r#"{ports}
        component cargoMark {{ beam: "eye", markParam: "key", tagParam: "serial",
            validTagParam: "valid", {args} }};"#
        )
    };
    checked(&station(
        r#"enableTagParam: "stamp", valueTagParam: "value""#,
    ));
    for args in [
        r#"enableTagParam: "stamp""#,
        r#"valueTagParam: "value""#,
        r#"enableTagParam: "stamp", valueTagParam: "wrong""#,
        r#"enableFrom: "valid", valueFrom: "serial", enableTagParam: "stamp", valueTagParam: "value""#,
    ] {
        assert!(script(&station(args)).get("error").is_some(), "{args}");
    }
}

#[test]
fn sensors_bind_their_distinct_output_types() {
    let components = checked(
        r##"
        param range: number = 1;
        param tolerance: number = 10;
        param palette: color = "#0000ff,#ffaa00";
        output seen: bool = "Seen";
        output distance: real = "Distance";
        output tint: int = "Color";
        output stop: bool = "Stop";
        input mute: bool = "Mute";
        component presence { beam: "a", rangeParam: "range", tagParam: "seen" };
        component distance { beam: "b", rangeParam: "range", tagParam: "distance" };
        component color { beam: "c", rangeParam: "range", tagParam: "tint",
            lamp: "match", toleranceParam: "tolerance", colorsParam: "palette" };
        component curtain { beam: "d", rangeParam: "range", tagParam: "stop",
            mutingTagParam: "mute", clearLamp: "ready", stopLamp: "halt", mutingLamp: "bypass" };
    "##,
    );
    assert_eq!(components[0]["beam"], "a");
    assert_eq!(components[1]["tagParam"], "distance");
    assert_eq!(components[2]["colorsParam"], "palette");
    assert_eq!(components[3]["mutingTagParam"], "mute");
}

#[test]
fn load_cell_writes_a_real_output_and_records_its_rig_target() {
    let body = r#"output raw: real = "Raw";
        component loadCell { link: "deck", tagParam: "raw" };
        output last: real = "Last";
        write last = previous(raw);"#;
    let result = script(body);
    assert_eq!(result["targets"]["loadCell"]["deck"]["line"], 3, "{result}");
    assert_eq!(result["program"]["inputs"][0]["previous"], true);
    assert_eq!(
        script(&body.replace("raw: real", "raw: bool"))["code"],
        code::TYPE_MISMATCH
    );
}

#[test]
fn motion_fields_preserve_parameter_names_and_signed_stroke() {
    let components = checked(
        r#"
        param active: bool = false;
        param speed: number = 1;
        input lift: bool = "Lift";
        input move: bool = "Move";
        output height: real = "Height";
        component jointActuator { joint: "a", tagParam: "move", travelSeconds: 0.2,
            stroke: { endParam: "speed", startOffset: -0.1 }, positionTagParam: "height" };
        component transfer { joint: "b", tagParam: "lift", activeParam: "active",
            timeParam: "speed", speedParam: "speed", stroke: 0.1 };
    "#,
    );
    assert_eq!(
        components[0]["stroke"],
        json!({"endParam": "speed", "startOffset": -0.1})
    );
    assert_eq!(components[1]["stroke"], 0.1);

    let gate = checked(
        r#"
        param open: bool = true;
        param degrees: number = 90;
        output closed: bool = "Closed";
        component gate { joint: "door", tagParam: "closed", activeParam: "open",
            angleParam: "degrees", speedParam: "degrees" };
    "#,
    );
    assert_eq!(gate[0]["joint"], "door");
}

#[test]
fn cylinder_interlocks_and_cargo_bindings_preserve_declaration_order() {
    let components = checked(
        r#"
        input run: bool = "Run";
        output count: int = "Count";
        output cycle: real = "Cycle";
        param duration: number = 0.25;
        param item: string = "oip.box";
        component cylinder { joint: "extend", strokeParam: "duration",
            extendTimeParam: "duration", tagParam: "run" };
        component gripper { gripper: "hand", tagParam: "run", whenExtended: "extend" };
        component indicator { lamp: "busy", tagParam: "run", whenExtended: "extend" };
        component spawner { productParam: "item", intervalParam: "duration", offset: [0, 0.2, -1],
            whenExtended: "extend", countTagParam: "count" };
        component despawner { zone: "mouth", countOnlyParam: "item", cycleTagParam: "cycle" };
    "#,
    );
    assert_eq!(components[0]["joint"], "extend");
    assert_eq!(components[1]["gripper"], "hand");
    assert_eq!(components[2]["lamp"], "busy");
    assert_eq!(components[3]["offset"], json!([0.0, 0.2, -1.0]));
    assert_eq!(components[4]["cycleTagParam"], "cycle");
}

#[test]
fn malformed_options_have_located_errors() {
    let defaults = r#"param n: number = 1; param zero: number = 0; param yes: bool = true; param item: string = "oip.box";
        input run: bool = "Run"; output on: bool = "On";"#;
    for (line, expected, at) in [
        (r#"missing {}"#, code::UNKNOWN_NAME, "missing"),
        (
            r#"surfaceDrive { speedParam: "n", bad: true }"#,
            code::UNKNOWN_NAME,
            "bad",
        ),
        (
            r#"surfaceDrive { speedParam: "n", fpm: { speedParam: "n", enabledParam: "yes", wrong: 1 } }"#,
            code::UNKNOWN_NAME,
            "wrong",
        ),
        (
            r#"surfaceDrive { speedParam: "n", speedParam: "n" }"#,
            code::DUPLICATE,
            "speedParam",
        ),
        (
            r#"surfaceDrive { speedParam: "n", runTagParam: "on" }"#,
            code::TYPE_MISMATCH,
            r#""on""#,
        ),
        (
            r#"surfaceDrive { speedParam: "n", runFrom: "run" }"#,
            code::TYPE_MISMATCH,
            r#""run""#,
        ),
        (
            r#"spawner { productParam: "item", intervalParam: "n", offset: [0, 0, 0], runFrom: "on", runTagParam: "run" }"#,
            code::INVALID_TARGET,
            "spawner",
        ),
        (
            r#"spawner { productParam: "item", intervalParam: "n", offset: [0, 0, 0], runFrom: "run" }"#,
            code::TYPE_MISMATCH,
            r#""run""#,
        ),
        (
            r#"spawner { productParam: "item", intervalParam: "n", offset: [0, 0, 0], productParams: { mass: "run" } }"#,
            code::TYPE_MISMATCH,
            r#""run""#,
        ),
        (
            r#"spawner { productParam: "item", intervalParam: "n", offset: [0, 0, 0], tumbleParam: "n" }"#,
            code::TYPE_MISMATCH,
            r#""n""#,
        ),
        (
            r#"surfaceDrive { speedParam: "n", runFrom: "on", runTagParam: "run" }"#,
            code::INVALID_TARGET,
            "surfaceDrive",
        ),
        (
            r#"surfaceDrive { speedParam: "missing" }"#,
            code::UNKNOWN_NAME,
            r#""missing""#,
        ),
        (
            r#"surfaceDrive { speedParam: "n", surface: "arc" }"#,
            code::INVALID_TARGET,
            "surfaceDrive",
        ),
        (
            r#"surfaceDrive { speedParam: "n", skewParam: "n" }"#,
            code::INVALID_TARGET,
            "surfaceDrive",
        ),
        (
            r#"surfaceDrive { speedParam: "n", surface: "belt" }"#,
            code::INVALID_VALUE,
            r#""belt""#,
        ),
        (
            r#"cylinder { strokeParam: "zero" }"#,
            code::INVALID_VALUE,
            r#""zero""#,
        ),
        (r#"spawner { offset: [1, 2] }"#, code::INVALID_VALUE, "["),
        (
            r#"jointActuator { travelSeconds: -1 }"#,
            code::INVALID_VALUE,
            "-1",
        ),
        (
            r#"jointActuator { stroke: {startParam: "n"} }"#,
            code::INVALID_TARGET,
            "stroke",
        ),
        (
            r#"indicator { lamp: "__proto__" }"#,
            code::RESERVED_NAME,
            r#""__proto__""#,
        ),
    ] {
        let result = script(&format!("{defaults}\ncomponent {line};"));
        assert_eq!(result["code"], expected, "{line} {result}");
        assert_eq!(result["line"], 4, "{line} {result}");
        assert_eq!(
            result["column"],
            "component ".len() + line.rfind(at).unwrap() + 1,
            "{line} {result}"
        );
    }
}

#[test]
fn lamp_bank_checks_mask_width_names_and_inputs() {
    let body = r#"param tiers: number = 3;
        param value: number = 0 { bits: "tiers" };
        input signal: int = "";
        component lampBank { lamps: ["go", "stop"], maskParam: "value", tagParam: "signal",
            countParam: "tiers", testSeconds: 0.4 };"#;
    let result = script(body);
    assert_eq!(result["components"][0]["kind"], "lampBank", "{result}");
    assert_eq!(result["targets"]["lamp"]["stop"]["line"], 5);
    assert_eq!(result["params"]["value"]["bits"], "tiers");
    for (old, new) in [
        ("int", "bool"),
        ("0.4", "0"),
        (r#""stop""#, r#""go""#),
        (r#"["go", "stop"]"#, "[]"),
        (r#"bits: "tiers""#, "bits: 32"),
    ] {
        let invalid = body.replace(old, new);
        assert!(script(&invalid)["error"].is_string(), "{invalid}");
    }
}

#[test]
fn product_attributes_are_scalar() {
    for (ty, default) in [("bool", "true"), ("number", "1"), ("string", r#""00145""#)] {
        let result = script(&format!(
            "param mark: {ty} = {default} {{ attribute: true }}; passive;"
        ));
        assert_eq!(result["params"]["mark"]["attribute"], true, "{result}");
    }
    for bad in [
        r##"param mark: color = "#abc" { attribute: true };"##,
        r#"param mark: number = 1 { attribute: "yes" };"#,
    ] {
        assert_eq!(script(bad)["code"], code::INVALID_VALUE);
    }
}

#[test]
fn unit_load_binds_fields_and_optional_dressing_to_parameters() {
    let result = script(
        r##"unit {
            joinWhen: "wrapped", pieces: {pallet: "crate.base", case: "crate.item"},
            dress: [{id: "sleeve", material: "foil", when: "wrapped",
                     colorParam: "film", opacityParam: "alpha"}]
        };
        param wrapped: bool = true { attribute: true };
        param film: color = "#ffffff";
        param alpha: number = 0.4;"##,
    );
    assert!(result.get("error").is_none(), "{result}");
    assert!(result.get("program").is_none());
    assert_eq!(result["unit"]["joinWhen"], "wrapped");
    assert_eq!(result["unit"]["pieces"]["case"], "crate.item");
    assert_eq!(result["unit"]["dress"][0]["colorParam"], "film");
    for (source, expected) in [
        ("unit {}; unit {};", code::DUPLICATE),
        (
            "unit {}; input move: bool = \"Move\";",
            code::INVALID_TARGET,
        ),
        ("unit { unknown: 1 };", code::UNKNOWN_NAME),
        (r#"unit { pieces: {case: "item"} };"#, code::INVALID_TARGET),
        (r#"unit { joinWhen: "missing" };"#, code::UNKNOWN_NAME),
        (
            r#"param n: number = 1; unit { joinWhen: "n" };"#,
            code::TYPE_MISMATCH,
        ),
        (r#"unit { dress: [{id: "film"}] };"#, code::INVALID_TARGET),
        (
            r#"unit { dress: [{id: "", material: "foil"}] };"#,
            code::INVALID_VALUE,
        ),
    ] {
        let result = script(source);
        assert_eq!(result["code"], expected, "{source}: {result}");
        assert_eq!(result["line"], 2);
    }
}

#[test]
fn feed_inspector_options_and_parameter_types() {
    let result = script(
        r#"param item: string = "crate" {product: true, settings: "config"};
        param config: string = "" {hidden: true};
        param conveyor: partRef = "" {visibleWhen: {param: "item", is: ["crate", "bag"]}};
        input run: bool = "Run" {onlyWhenDriven: true};
        output ready: bool = "Ready";
        component indicator {lamp: "led", tagParam: "run"};
        write ready = !driven(run) || run;"#,
    );
    assert!(result.get("error").is_none(), "{result}");
    let params = &result["params"];
    assert_eq!(params["item"]["settings"], "config");
    assert_eq!(params["config"]["hidden"], true);
    assert_eq!(params["conveyor"]["type"], "partRef");
    assert_eq!(params["run"]["onlyWhenDriven"], true);
    for bad in [
        r#"param x: string = "" {settings: "unused"};"#,
        r#"param x: number = 1 {hidden: "no"};"#,
        r#"param x: number = 1 {visibleWhen: {param: "a", is: [1]}};"#,
        r#"param x: number = 1 {visibleWhen: {param: "a", equals: true}};"#,
        r#"output x: bool = "" {onlyWhenDriven: true};"#,
    ] {
        assert_eq!(script(bad)["code"], code::INVALID_VALUE, "{bad}");
    }
}

#[test]
fn metadata_accepts_bounded_literal_values_only() {
    let parse = |source: &str| {
        let tokens = lex::lex(source)?;
        object(&mut Tokens(&tokens))
    };
    let metadata = parse(
        r#"{enabled: true, aliases: ["One", "Two"], values: [{value: -2, label: "Reverse"}]}"#,
    )
    .ok();
    assert_eq!(
        metadata,
        Some(
            json!({"enabled":true, "aliases":["One","Two"], "values":[{"value":-2.0, "label":"Reverse"}]})
        )
    );
    for bad in [
        "{a: 0, a: 1}",
        "{a: value}",
        "{a: 1e999}",
        "{a: [1,}",
        "{a: {__proto__: false}}",
    ] {
        assert!(parse(bad).is_err(), "{bad}");
    }
    let too_deep = "[".repeat(limits::DEPTH as usize + 1);
    assert_eq!(
        parse(&format!("{{a: {too_deep}")).err().unwrap().code,
        code::LIMIT
    );
}

#[test]
fn zone_components_need_one_switch_and_consistent_options() {
    let ports = r#"input on: bool = "On"; input level: real = "Level"; output n: int = "N";
        output age: real = "Age"; param key: string = "seen"; "#;
    let compile = |component: &str| script(&format!("{ports}{component}"));
    let ok = checked(
        r#"input on: bool = "On"; param key: string = "seen";
        component zoneMark { zone: "field", markParam: "key", enableTagParam: "on" };"#,
    );
    assert_eq!(ok[0]["zone"], "field");
    for component in [
        r#"component zoneJoin { zone: "field" };"#,
        r#"component zoneSensor { zone: "field", productParam: "key" };"#,
        r#"component zoneSensor { zone: "field", productParam: "key", markParam: "key", countTagParam: "n" };"#,
        r#"component zoneSensor { zone: "field", markParam: "key", ageTagParam: "age" };"#,
        r#"component zoneMark { zone: "field", markParam: "key", enableTagParam: "on", valueTagParam: "level", textParam: "key" };"#,
        r#"component zoneDress { zone: "field", material: "film", enableTagParam: "on", rollLink: "roll" };"#,
        r#"component zoneDress { zone: "field", material: "film", enableTagParam: "on", rollOffset: [0, 0, 0] };"#,
    ] {
        let result = compile(component);
        assert_eq!(
            result["code"],
            code::INVALID_TARGET,
            "{component}: {result}"
        );
    }
    let twice =
        r#"component zoneProduct { zone: "field", productParam: "key", enableTagParam: "on" };"#;
    assert_eq!(compile(&twice.repeat(2))["code"], code::DUPLICATE);
}
