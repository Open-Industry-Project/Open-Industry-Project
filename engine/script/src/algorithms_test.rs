use super::{
    compile,
    tests::{bind, step},
};
use serde_json::{Value, json};

fn script(body: &str) -> Value {
    serde_json::from_str(&compile(&format!("oip Test {{\n{body}\n}}"))).unwrap()
}

fn layout(body: &str) -> Value {
    let text = format!(r#"oip Test {{ output ok: bool = "OK"; {body} write ok = true; }}"#);
    let (value, layout) = super::compile_for_reload(&text);
    assert!(value.get("error").is_none(), "{value}");
    assert_eq!(value, super::compile_value(&text));
    layout
}

#[test]
fn reload_checks_the_declared_types_before_flattening_state() {
    let body = "record Point { x: number, y: number, z: number }
        record Row { point: Point }
        state rows: [Row; 2] = [Row(Point(0, 0, 0)); 2];";
    let original = layout(body);
    let unrelated = format!("record Other {{ key: [number; 3] }} {body}");
    assert_eq!(original, layout(&unrelated));
    // Vectors and records can produce identical names for every scalar field.
    let vector = "record Row { point: vec3 }
        state rows: [Row; 2] = [Row(vec3(0, 0, 0)); 2];";
    assert_ne!(original, layout(vector));
    assert_ne!(original, layout(&body.replace("Point", "Position")));
    assert_ne!(original, layout(&body.replace("z:", "w:")));
    assert_ne!(original, layout(&body.replace("; 2]", "; 3]")));
    assert_ne!(
        layout("state x: bool = false;"),
        layout("state x: number = 0;")
    );
    assert_ne!(
        layout("state a: bool = false; state b: bool = false;"),
        layout("state b: bool = false; state a: bool = false;")
    );
}

#[test]
fn reload_keeps_one_type_for_an_entire_array_and_skips_passive_parts() {
    let large = layout("state latched: [bool; 10000] = [false; 10000];");
    assert_eq!(large["states"], json!([["latched", "[bool; 10000]"]]));
    let passive = "oip Base { passive; }";
    let (value, state) = super::compile_for_reload(passive);
    assert_eq!(value, super::compile_value(passive));
    assert!(state.is_null());
}

#[test]
fn reload_compares_edge_timer_and_machine_slots_independently_of_expressions() {
    let body = "edge fire = rising(true); timer done = after(1, fire);
        machine idle { idle -> run when done; }";
    let original = layout(body);
    assert_eq!(original, layout(&body.replace("1, fire", "2, !fire")));
    assert_ne!(original, layout(&body.replace("rising", "falling")));
    assert_ne!(original, layout(&body.replace("done", "finished")));
    assert_ne!(original, layout(&body.replace("run", "start")));
    let invalid = "oip Test { state x: bool = 123; output ok: bool = \"OK\"; write ok = x; }";
    let (error, state) = super::compile_for_reload(invalid);
    assert_eq!(error, super::compile_value(invalid));
    assert!(error.get("error").is_some());
    assert!(state.is_null());
}

#[test]
fn check_published_examples_and_forward_calls() {
    let caps: Value = serde_json::from_str(&super::capabilities()).unwrap();
    let alg = &caps["algorithms"];
    let mut plan = bind(&script(&format!(
        r#"
        {}
        output n: int = "Count";
        fn ready(yes: bool) -> number {{
            return count([{}, Sample(yes, vec3(4, 5, 6))]);
        }}
        {}
        write n = ready(false);
    "#,
        alg["record"].as_str().unwrap(),
        alg["constructor"].as_str().unwrap(),
        alg["function"].as_str().unwrap()
    )));
    step(&mut plan, &[], &[1.]);
}

#[test]
fn wide_record_constructors_use_declared_fields_in_state_and_expressions() {
    let fields = (0..65)
        .map(|i| format!("n{i}: number"))
        .collect::<Vec<_>>()
        .join(", ");
    let args = (0..65)
        .map(|i| i.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let body = format!(
        r#"
        record Row {{ {fields}, pair: [number; 2] }}
        input sample: int = "Sample";
        state row: Row = Row({args}, [4, 5]);
        output total: int = "Total";
        next row = Row({args}, [sample, row.pair[0]],);
        write total = row.n64 + row.pair[0] + row.pair[1];
    "#
    );
    let mut plan = bind(&script(&body));
    step(&mut plan, &[5.], &[73.]);
    step(&mut plan, &[-2.], &[67.]);

    let mismatch = script(&body.replace("[sample, row.pair[0]]", "true"));
    assert_eq!(mismatch["code"], "type_mismatch");
    assert!(
        mismatch["error"]
            .as_str()
            .unwrap()
            .contains("'pair' of Row")
    );
    for tail in ["", ", [0, 0], 42"] {
        let wrong = script(&body.replace(", [sample, row.pair[0]],", tail));
        assert_eq!(wrong["code"], "type_mismatch");
        assert_eq!(wrong["error"], "Expected 66 fields for Row");
    }
}

#[test]
fn inferred_record_constructors_respect_the_drawing_value_budget() {
    let body = "record Pair { a: [number; 64], b: [number; 64] }
        draw {
            mesh m {};
            let pair = Pair([1; 64], [2; 64]);
            box m(vec3(pair.a[0], pair.b[1], 1), vec3(0, 0, 0));
        }";
    let valid = script(body);
    assert!(valid.get("draw").is_some(), "{valid}");
    let too_wide = script(&body.replace("64", "65"));
    assert_eq!(too_wide["code"], "limit");
    assert_eq!(too_wide["error"], "Record exceeds the drawing value budget");
}

#[test]
fn published_function_limits_count_arguments_and_only_live_local_names() {
    let caps: Value = serde_json::from_str(&super::capabilities()).unwrap();
    let limits = &caps["limits"];
    let args = limits["functionArguments"].as_u64().unwrap();
    let locals = limits["functionLocals"].as_u64().unwrap();
    assert_eq!((args, locals), (16, 64));
    let parameters = (0..args)
        .map(|i| format!("a{i}: number"))
        .collect::<Vec<_>>()
        .join(", ");
    let values = (0..args)
        .map(|i| i.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let declarations = (0..locals - args - 2)
        .map(|i| format!("let v{i} = {i};"))
        .collect::<String>();
    let body = format!(
        r#"
        fn f({parameters}) -> number {{
            {declarations}
            for i in 0..2 {{ let n = i; a0 = n; }}
            let n = a15;
            return a0 + n;
        }}
        output total: int = "Total";
        write total = f({values});
    "#
    );
    step(&mut bind(&script(&body)), &[], &[16.]);
    let crowded = script(&body.replace("a0 = n;", "let extra = n; a0 = extra;"));
    assert_eq!(crowded["code"], "limit");
    assert!(
        crowded["error"]
            .as_str()
            .unwrap()
            .contains("64 local names")
    );
    for invalid in [
        body.replace("a15: number", "a15: number, a16: number"),
        body.replace("14, 15)", "14, 15, 16)"),
    ] {
        let diagnostic = script(&invalid);
        assert_eq!(diagnostic["code"], "limit");
        assert_eq!(diagnostic["error"], "At most 16 function arguments");
    }
    let oversized = script(
        r#"fn f(a: number, b: bool) -> bool { return b; }
        output y: bool = "Y";
        write y = f([0; 1048576], true);"#,
    );
    assert_eq!(oversized["code"], "limit");
    assert_eq!(
        oversized["error"],
        "Function arguments exceed the register budget"
    );
}

#[test]
fn compose_and_replace_nested_values_without_aliasing() {
    let compiled = script(
        r#"
        record Sample { pos: vec3, ok: bool }
        record Row { points: [Sample; 2] }
        fn set(r: Row, x: number) -> Row {
            let next: Row = r;
            next.points[1].pos.x = x;
            next.points[1].ok = true;
            return next;
        }
        fn delta(r: Row, v: number) -> number {
            let updated = set(r, v);
            return updated.points[1].ok ? updated.points[1].pos.x - r.points[1].pos.x : 0;
        }
        input x: number = "X";
        output y: number = "Y";
        state r: Row = Row([Sample(vec3(0, 0, 0), false), Sample(vec3(2, 0, 0), false)]);
        write y = delta(r, x);
    "#,
    );
    assert_eq!(compiled["program"]["fields"][4], "number:r.points[1].pos.x");
    let mut plan = bind(&compiled);
    step(&mut plan, &[5.], &[3.]);
    step(&mut plan, &[7.], &[5.]);
}

#[test]
fn commit_together_and_unroll_to_scalar_registers() {
    let compiled = script(
        r#"
        fn sum(window: [[number; 2]; 2]) -> number {
            let total = 0;
            for row in 0..len(window) {
                for col in 0..len(window[row]) {
                    total = total + window[row][col];
                }
            }
            return total;
        }
        input x: number = "X";
        output total: number = "Total";
        output last: number = "Last";
        state samples: [number; 2] = [1, 2];
        state prev: [number; 2] = [3, 4];
        next samples = [x, samples[0]];
        next prev = samples;
        write total = sum([prev, samples]);
        write last = prev[1];
    "#,
    );
    assert_eq!(
        compiled["program"]["fields"],
        json!([
            "number:samples[0]",
            "number:samples[1]",
            "number:prev[0]",
            "number:prev[1]"
        ])
    );
    let ops = compiled["program"]["code"].as_array().unwrap();
    assert_eq!(
        ops.as_chunks::<5>()
            .0
            .iter()
            .filter(|op| op[0] == 4)
            .count(),
        4
    );
    let mut plan = bind(&compiled);
    step(&mut plan, &[5.], &[9., 2.]);
    step(&mut plan, &[8.], &[19., 1.]);
}

#[test]
fn loop_index_is_a_value_and_assignments_are_local_to_a_call() {
    let mut plan = bind(&script(
        r#"
        fn populate(a: [number; 3]) -> [number; 3] {
            for i in 1..3 {
                let n: number = i;
                a[i] = n * 2;
            }
            return a;
        }
        input use: bool = "Use";
        output x: number = "X";
        output y: number = "Y";
        state a: [number; 3] = [1, 0, 0];
        write x = (use ? populate(a) : a)[2];
        write y = a[2] + len(a);
    "#,
    ));
    step(&mut plan, &[1.], &[4., 3.]);
    step(&mut plan, &[0.], &[0., 3.]);
}

#[test]
fn diagnose_bad_declarations_even_when_unused() {
    for (why, source) in [
        ("duplicate", "record Size { x: number, x: number }"),
        (
            "duplicate",
            "fn f(x: number, x: bool) -> bool { return true; }",
        ),
        ("reserved_name", "fn dot() -> number { return 1; }"),
        ("type_mismatch", "fn bad() -> bool { return 2; }"),
        (
            "type_mismatch",
            "fn bad() -> number { let a = [1, true]; return 0; }",
        ),
        (
            "type_mismatch",
            "record One { n: number } fn bad() -> number { return One(2); }",
        ),
        (
            "type_mismatch",
            "record R { a: number } fn f() -> R { return R(false); }",
        ),
        (
            "type_mismatch",
            "fn f(n: number) -> number { return n; } fn g() -> number { return f(); }",
        ),
        (
            "type_mismatch",
            "fn f(n: number) -> number { return n; } fn g() -> number { return f(true); }",
        ),
        ("unknown_name", "fn f() -> number { return vec3(1,0,0).w; }"),
        (
            "unknown_name",
            "param x: number = 2; fn f() -> number { return x; }",
        ),
        ("invalid_target", "fn f() -> number { return dt(); }"),
        (
            "invalid_target",
            "fn f() -> number { return g(); } fn g() -> number { return f(); }",
        ),
        (
            "invalid_target",
            "fn f() -> number { for i in 0..3 { i = 1; } return 0; }",
        ),
        (
            "invalid_target",
            "fn f() -> number { for i in 0..3 { return i; } return 0; }",
        ),
        (
            "invalid_value",
            "fn f(a: [number; 2]) -> number { return a[2]; }",
        ),
        (
            "type_mismatch",
            "fn f(n: bool) -> number { return [1, 2][n]; }",
        ),
        (
            "invalid_value",
            "fn f(n: number) -> number { for i in 0..n {} return 1; }",
        ),
        (
            "invalid_value",
            "fn f() -> number { for i in 2..2 {} return 1; }",
        ),
        ("syntax", "fn f() -> number { let a = 1; }"),
        (
            "limit",
            "fn f() -> number { for i in 0..1048577 {} return 1; }",
        ),
        ("limit", "fn f(a: [number; 0]) -> number { return 1; }"),
        ("limit", "fn f(a: [vec3; 400000]) -> number { return 1; }"),
        (
            "limit",
            "fn f() -> number { for i in 0..256 { for j in 0..256 { for k in 0..256 {} } } return 1; }",
        ),
        (
            "limit",
            "fn f() -> number { let s = 0; for i in 0..10000 { for j in 0..10000 { s = s + 1; } } return s; }",
        ),
    ] {
        let diagnostic = script(&format!("{source} passive;"));
        assert_eq!(diagnostic["code"], why, "{source}: {diagnostic}");
        assert_eq!(diagnostic["line"], 2);
        assert!(diagnostic["column"].as_u64().unwrap() > 0);
    }
}

#[test]
fn reuse_constants_without_aliasing_state_or_parameters() {
    let program = script(
        r#"
        param offset: number = 2;
        state n: number = 2;
        fn unused() -> number { return 300 + 400; }
        fn sum(x: number) -> number {
            for i in 0..4 {
                for j in 0..4 { x = x + 2; }
            }
            return x;
        }
        output y: number = "Y";
        next n = sum(n);
        write y = offset + n;
    "#,
    );
    let mut plan = bind(&program);
    step(&mut plan, &[], &[36.]);
    step(&mut plan, &[], &[68.]);
    // Two persistent/bound values, four distinct literals and seventeen results.
    assert_eq!(
        program["program"]["registers"].as_array().unwrap().len(),
        23
    );
}

#[test]
fn locate_mistyped_return_and_name_the_expected_record() {
    let error = script(
        "record Color { r: number }\nfn red() -> Color {\n let x = 1;\n return x;\n}\npassive;",
    );
    assert_eq!(error["line"], 5);
    assert_eq!(error["column"], 2);
    assert_eq!(error["error"], "Expected Color, found number");
}
