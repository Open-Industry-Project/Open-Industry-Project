use super::*;
use serde_json::Value as Json;

fn script(body: &str) -> Json {
    serde_json::from_str(&crate::compile(&format!("oip Part {{ {body} }}"))).unwrap()
}

fn words(value: &Json) -> Vec<u32> {
    let list = value.as_array().unwrap().iter();
    list.map(|n| n.as_u64().unwrap() as u32).collect()
}

/// Compile a drawing and run it with these parameters. Return the position of
/// every vertex of every mesh, or the builder's error.
fn run(body: &str, params: &[(&str, f64)]) -> Vec<Vec<[f64; 3]>> {
    let result = script(body);
    assert!(result.get("error").is_none(), "{body}: {result}");
    let draw = &result["draw"];
    let mut state = vec![0.; 3];
    let registers = draw["registers"].as_array().unwrap().iter();
    state.extend(registers.map(|n| n.as_f64().unwrap()));
    for binding in draw["bindings"].as_array().unwrap() {
        if let Some(&(_, value)) = params.iter().find(|p| binding["key"] == p.0) {
            state[3 + binding["slot"].as_u64().unwrap() as usize] = value;
        }
    }
    let meshes = draw["meshes"].as_array().unwrap();
    let out = oip_drawing::build(
        &mut state,
        &words(&draw["code"]),
        &words(&draw["commands"]),
        &[],
        &vec![2; meshes.len()],
    );
    if out[0] != 0. {
        return vec![vec![[out[0]; 3]]];
    }
    let mut at = 1;
    let read = |_: &Json| {
        let [vertices, indices] = [out[at] as usize, out[at + 1] as usize];
        let points = out[at + 3..at + 3 + 3 * vertices].as_chunks::<3>().0;
        at += 3 + 5 * vertices + indices;
        points.to_vec()
    };
    meshes.iter().map(read).collect()
}

const CORNERS: &str = "vec3(0, 0, 0), vec3(0, 1, 0), vec3(0, 0, 1)";

// Show a list of numbers as the X coordinates of triangles.
fn shown(setup: &str, values: &str, params: &[(&str, f64)]) -> Vec<f64> {
    let body = format!(
        "{setup} for shown in {values} {{ triangle m(vec3(shown, 0, 0), vec3(shown, 1, 0), vec3(shown, 0, 1)); }}"
    );
    let body = match body.split_once("draw {") {
        Some((before, after)) => format!("{before} draw {{ mesh m {{}}; {after} }}"),
        None => format!("draw {{ mesh m {{}}; {body} }}"),
    };
    let points = &run(&body, params)[0];
    points.iter().step_by(3).map(|p| p[0]).collect()
}

#[test]
fn scan_and_draw_have_independent_registers_and_limits() {
    let logic = r#"
        param length: number = 2;
        input enabled: bool = "Go";
        output size: number = "Size";
        state n: number = 1;
        next n = n + 1;
        fn extent(x: number) -> number { return x * 2; }
        write size = enabled ? extent(length) + n : 0;
    "#;
    let example = capabilities();
    let combined = script(&format!(
        "{} {}",
        example["example"].as_str().unwrap(),
        logic
    ));
    assert_eq!(combined["program"], script(logic)["program"]);
    assert_eq!(combined["draw"]["bindings"][0]["key"], "length");
    assert_eq!(combined["draw"]["meshes"][0]["finish"], "frame");
    let drawing = format!(
        "draw {{ mesh m {{}}; let n = 0; {} box m(vec3(n, 1, 1), vec3(0, 0, 0)); }}",
        "n = n + 1;".repeat(300)
    );
    let large = script(&format!("{logic} {drawing}"));
    assert!(large["draw"]["code"].as_array().unwrap().len() > 300 * 5);
    assert_eq!(large["program"], combined["program"]);
    assert_eq!(
        script(&drawing.replace(
            "let n = 0;",
            &format!("let n = 0; {}", "n = n + 1;".repeat(2048))
        ))["code"],
        code::LIMIT
    );
}

#[test]
fn draw_scope_checks_both_branches_and_keeps_parameters_read_only() {
    for (body, error) in [
        ("x = 1;", code::INVALID_TARGET),
        ("let f = dt();", code::INVALID_TARGET),
        ("let f = enabled;", code::UNKNOWN_NAME),
        ("let f = gridPoint(false);", code::TYPE_MISMATCH),
        ("let f = gridCount(1);", code::TYPE_MISMATCH),
        ("if 1 {}", code::TYPE_MISMATCH),
        (
            "if true {} else { let v = undeclared; }",
            code::UNKNOWN_NAME,
        ),
        ("if true {} else if 1 {}", code::TYPE_MISMATCH),
        ("if false { let v = undeclared; }", code::UNKNOWN_NAME),
        ("while false { let v = undeclared; }", code::UNKNOWN_NAME),
        ("if true { mesh local {}; }", code::INVALID_TARGET),
        ("if true { fn f() {} }", code::INVALID_TARGET),
        ("if true { let v = 1; } let n = v;", code::UNKNOWN_NAME),
        ("for i in 0..x { i = 3; }", code::INVALID_TARGET),
        ("for p in [1, 2] { p = 3; }", code::INVALID_TARGET),
        ("for i in 0..x {} let n = i;", code::UNKNOWN_NAME),
        ("for i in 0..true {}", code::TYPE_MISMATCH),
        ("for i in true..3 {}", code::TYPE_MISMATCH),
        ("for i in vec3(0, 1, 2) {}", code::TYPE_MISMATCH),
        ("while x {}", code::TYPE_MISMATCH),
        ("let v = vec3(1,2,3); v.y = true;", code::TYPE_MISMATCH),
        ("let x = 1;", code::DUPLICATE),
        ("let a = [1, 2]; let b = a[2];", code::INVALID_VALUE),
        ("let a = [1, 2]; let b = a[1 - 2];", code::INVALID_VALUE),
        ("let a = [1, 2]; let b = a[0.5];", code::INVALID_VALUE),
        ("let a = [1, 2]; let b = a[true];", code::TYPE_MISMATCH),
        ("let b = x[0];", code::TYPE_MISMATCH),
        ("let a = [0; 129];", code::LIMIT),
        ("let a = [0; x];", code::INVALID_VALUE),
        ("let a = \"w\";", code::INVALID_VALUE),
        ("let m = s;", code::UNKNOWN_NAME),
        ("let m = mode;", code::UNKNOWN_NAME),
        ("if mode == \"round\" {}", code::INVALID_VALUE),
        ("let o = opacity(x);", code::TYPE_MISMATCH),
        ("let o = hingeTurns(rows);", code::INVALID_TARGET),
    ] {
        let bad = script(&format!(
            r#"param x: number = 1;
            param s: string = "a";
            param mode: enum = "flat" {{ options: [{{ value: "flat", label: "Flat" }}] }};
            param rows: numberList = [[0]] {{ arity: 1 }};
            input enabled: bool = "Run"; draw {{ {body} }}"#
        ));
        assert_eq!(bad["code"], error, "{body}: {bad}");
    }
    for body in [
        "draw {} draw {}",
        "drawing bladeStop; draw {}",
        "draw {} drawing bladeStop;",
    ] {
        assert_eq!(script(body)["code"], code::DUPLICATE);
    }
    for open in [
        "if true {",
        "if false {} else {",
        "for i# in 0..2 {",
        "place (vec3(0, 0, 0)) {",
        "while true {",
    ] {
        let blocks: String = (0..13).map(|i| open.replace('#', &i.to_string())).collect();
        let nested = format!("draw {{ {blocks} {} }}", "}".repeat(13));
        assert_eq!(script(&nested)["code"], code::LIMIT);
    }
}

#[test]
fn a_part_with_ports_can_have_parameters_that_only_its_drawing_reads() {
    let ports = r#"input go: bool = "Go"; output done: bool = "Done"; write done = go;"#;
    let color = r##"param tint: color = "#336699";"##;
    let part = script(&format!(
        "{ports} {color} draw {{ mesh m {{ colorParam: \"tint\" }}; box m(vec3(1, 1, 1), vec3(0, 0, 0)); }}"
    ));
    assert!(part.get("error").is_none(), "{part}");
    assert!(part["program"].is_object());
    // Without a drawing nothing can read the color.
    assert_eq!(
        script(&format!("{ports} {color}"))["code"],
        code::TYPE_MISMATCH
    );
}

#[test]
fn lines_of_the_source_are_kept_beside_the_program() {
    let draw = "draw {\n  mesh m {};\n  let n = 0;\n  n = n + 1;\r\n  fn mark() {\n    box m(vec3(n, 1, 1), vec3(0, 0, 0)); }\r  mark();\n}";
    let first = script(draw);
    let later = script(&format!("\n\n{draw}"));
    assert_eq!(first["draw"], later["draw"]);
    // Two instructions for the assignment, the box and the mesh.
    assert_eq!(first["drawLines"], json!([4, 4, 6, 2]), "{first}");
    assert_eq!(later["drawLines"], json!([6, 6, 8, 4]));
}

#[test]
fn common_mistakes_are_answered_with_the_right_spelling() {
    for (body, hint) in [
        ("x = 1;", "Declare 'x' with let"),
        ("width = 1;", "A drawing cannot change 'width'"),
        ("let a = 1; a += 1;", "as in a = a + 1"),
        ("let a = 1; a++;", "as in a = a + 1"),
        ("let a = min(1, 2, 3);", "min takes two numbers"),
        ("let a = clamp(1, 2);", "clamp takes three numbers"),
        (
            "m.box(vec3(1, 1, 1), vec3(0, 0, 0));",
            "before the mesh, as in box m(...)",
        ),
        (
            "m box(vec3(1, 1, 1), vec3(0, 0, 0));",
            "before the mesh, as in box m(...)",
        ),
        ("for i in 0..3 { i = 1; }", "The loop sets 'i'"),
        ("for i in 0...3 {}", "Write two dots"),
        ("for i in 0..3 { break; }", "statement 'break'"),
        ("let width = 1;", "'width' is already a parameter"),
        ("let a = 1; let a = 2;", "'a' is already declared"),
        (
            "cube m(vec3(1, 1, 1), vec3(0, 0, 0));",
            "The mesh commands are box, bevelBox",
        ),
        (
            "box(vec3(1, 1, 1), vec3(0, 0, 0));",
            "Name a mesh after 'box'",
        ),
        (
            "fn f() { if width > 1 { return; } }",
            "the last statement of a function with a result",
        ),
        (
            "fn f() -> number { return 1; let a = 2; }",
            "must be the last statement",
        ),
        ("fn f() { return 1; }", "Only a function with a result type"),
        (
            "fn post(height: number) {} post(vec3(1, 2, 3));",
            "for 'height' of post",
        ),
        (
            "let v = vec3(1, 2, 3) + vec3(1, 2, 3);",
            "add, sub and scale",
        ),
        ("let v = 2 * vec3(1, 2, 3);", "add, sub and scale"),
        ("let a = 7 % 2;", "mod(a, b)"),
        ("let a = * 2;", "found '*'"),
        (
            "let p = arc(vec3(0, 0, 0), 1, 0, 1);",
            "as the path of a sweep or loft",
        ),
        (
            "mesh n { finish: frame };",
            "text in double quotes, found frame",
        ),
        (
            "sweep m([[0,0],[1,0],[1,1]], [vec3(0,0,0), vec3(1,0,0)], \"level\");",
            "caps before the frame",
        ),
        (
            "lathe m(\"z\", 8, 0, [[1, 0], [1, 1]]);",
            "before the profile",
        ),
        (
            "bevelBox m(vec3(1, 1, 1), vec3(0, 0, 0), [\"y-\"]);",
            "the bevel before the sides",
        ),
        (
            "extrude m(\"z\", 0, 1, [[0,0],[1,0],[1,1]], 0.1);",
            "Write [] for none",
        ),
        ("let a = later;", "Declare it above this line"),
        ("let a = [0; width];", "one whole number before ]"),
        ("let a = [0; 2 * 3];", "one whole number before ]"),
        ("let a: number[2] = [0, 0];", "as [number; 4]"),
        (
            "let a: [number[2]; 2] = [[0, 0], [0, 0]];",
            "as [number; 4]",
        ),
        ("let a: [number] = [0];", "as [number; 4]"),
        (
            "let a: [number; 2][2] = [[0, 0], [0, 0]];",
            "as [number; 4]",
        ),
        ("fn f(a: vec3[2]) {}", "as [number; 4]"),
        ("fn f() -> number[2] { return [0, 0]; }", "as [number; 4]"),
        ("console.log(1);", "Unknown drawing statement 'console'"),
        (
            "box.m(vec3(1, 1, 1), vec3(0, 0, 0));",
            "Expected a name, found '.'",
        ),
        ("box = 4;", "Declare 'box' with let"),
        ("width.x = 4;", "A drawing cannot change 'width'"),
        (
            "fn f(x: number) -> number { x / 2 }",
            "must end with return",
        ),
        (
            "fn f(x: number) -> number { x / 2; }",
            "must end with return",
        ),
        (
            "fn f(x: number) -> number { let return = x; }",
            "must end with return",
        ),
        (
            "fn f(x: number) -> number { max(x, 2) }",
            "must end with return",
        ),
        (
            "fn f(x: number) -> number { let a = x; a }",
            "must end with return",
        ),
        (
            "fn f(x: number) -> number { if x > 1 { 2 } else { 3 } }",
            "must end with return",
        ),
        ("max(1, 2);", "'max' returns a value"),
        (
            "mesh n { castShadow: True };",
            "true, false or text in double quotes, found True",
        ),
        (
            "let a = quat(0, 0, 0, 1) * quat(0, 0, 0, 1);",
            "Combine rotations with mul",
        ),
        ("let a = [1, 2] + [1, 2];", "as in list[0]"),
        ("/* note */", "A comment starts with //"),
        ("let a = 2 ^ 3;", "Write x * x"),
        ("for (let i = 0; i < 3; i++) {}", "without parentheses"),
        ("if width = 4 {}", "Compare with =="),
        ("let on = true; while on = true {}", "Compare with =="),
        (
            "let p = [[0.1, 0], [0.1, 1]]; lathe m(\"y\", 12, 0, p);",
            "before the profile",
        ),
        ("let a = [0; 4;", "before ], as in [0; 4]"),
    ] {
        let bad = script(&format!(
            "param width: number = 1; draw {{ mesh m {{}}; {body} box m(vec3(1, 1, 1), vec3(0, 0, 0)); }}"
        ));
        let message = bad["error"].as_str().unwrap_or_default();
        assert!(message.contains(hint), "{body}: {bad}");
    }
}

#[test]
fn drawing_functions_cannot_pass_grid_reads_into_the_scan() {
    let bad = script(
        r#"
        fn station() -> vec3 { return gridPoint(0); }
        draw { mesh m {}; box m(vec3(1,1,1),station()); }
        output first: number = "First";
        write first = station().x;
    "#,
    );
    assert_eq!(bad["code"], code::UNKNOWN_NAME);
}

#[test]
fn functions_draw_compute_and_see_what_is_declared_above_them() {
    let body = r#"
        param n: number = 2;
        fn half(x: number) -> number { return x / 2; }
        draw {
            mesh a {};
            mesh b {};
            let total = 0;
            fn sum(count: number) -> number {
                let s = 0;
                for i in 0..count { s = s + i; }
                return s;
            }
            fn mark(m: mesh, x: number) {
                let total2 = total;
                total = total + x;
                let x2 = half(x * 2);
                triangle m(vec3(x2, 0, total2), vec3(x2, 1, total2), vec3(x2, 0, total));
            }
            fn both(n: number) { mark(a, n); if n > 3 { mark(b, n + 1); } }
            both(n);
            both(sum(n + 2));
            mark(b, total);
        }
    "#;
    let meshes = run(body, &[("n", 2.)]);
    let xz = |p: [f64; 3]| [p[0], p[2]];
    let ends = |mesh: usize| -> Vec<_> {
        let triangles = meshes[mesh].as_chunks::<3>().0.iter();
        triangles.map(|t| (xz(t[0]), xz(t[2]))).collect()
    };
    // sum(4) is 6.
    assert_eq!(ends(0), [([2., 0.], [2., 2.]), ([6., 2.], [6., 8.])]);
    assert_eq!(ends(1), [([7., 8.], [7., 15.]), ([15., 15.], [15., 30.])]);
}

#[test]
fn an_axis_can_be_passed_as_a_number() {
    let pin = |axis: &str| {
        format!("lathe m({axis}, 6, 0, true, [[0, 1], [0.5, 1], [0.5, 2], [0, 2]], vec3(1, 2, 3));")
    };
    for axis in ["\"x\"", "\"y\"", "\"z\""] {
        let direct = run(&format!("draw {{ mesh m {{}}; {} }}", pin(axis)), &[]);
        let helper = format!(
            "draw {{ mesh m {{}}; fn pin(axis: number) {{ {} }} pin({axis}); }}",
            pin("axis")
        );
        assert!(!direct[0].is_empty());
        assert_eq!(run(&helper, &[]), direct, "{axis}");
    }
}

#[test]
fn function_declarations_report_mistakes_in_bodies_that_nothing_calls() {
    for (body, error) in [
        (
            "fn f() { let v = later; } let later = 1;",
            code::UNKNOWN_NAME,
        ),
        ("fn f() { g(); } fn g() {}", code::UNKNOWN_NAME),
        ("fn f() { f(); }", code::UNKNOWN_NAME),
        ("fn f() { mesh x {}; }", code::INVALID_TARGET),
        ("fn f() { fn g() {} }", code::INVALID_TARGET),
        ("fn f(a: number, a: number) {}", code::DUPLICATE),
        ("fn f() {} fn f() {}", code::DUPLICATE),
        ("fn scripted() {}", code::DUPLICATE),
        ("fn Pair() {}", code::DUPLICATE),
        ("fn floor() {}", code::RESERVED_NAME),
        ("fn box() {}", code::RESERVED_NAME),
        ("fn place() {}", code::RESERVED_NAME),
        ("fn f() -> number {}", code::SYNTAX),
        ("fn f() -> number { return true; }", code::TYPE_MISMATCH),
        ("fn f() { return 1; }", code::INVALID_TARGET),
        (
            "fn f() -> number { box m(vec3(1,1,1), vec3(0,0,0)); return 1; }",
            code::INVALID_TARGET,
        ),
        (
            "fn f() -> number { place (vec3(0,0,0)) {} return 1; }",
            code::INVALID_TARGET,
        ),
        (
            "fn g() {} fn f() -> number { g(); return 1; }",
            code::INVALID_TARGET,
        ),
        (
            "let t = 0; fn f() -> number { t = 1; return 1; }",
            code::INVALID_TARGET,
        ),
        ("fn f(a: number) {} f();", code::TYPE_MISMATCH),
        ("fn f(a: number) {} f(true);", code::TYPE_MISMATCH),
        ("fn f(a: mesh) {} f(1);", code::TYPE_MISMATCH),
        ("fn f() -> number { return 1; } f();", code::INVALID_TARGET),
        ("fn f() {} let v = f();", code::TYPE_MISMATCH),
        (
            "fn f() { let a = [1, 2]; let b = a[2]; }",
            code::INVALID_VALUE,
        ),
        ("f();", code::UNKNOWN_NAME),
        (
            "mesh t { instanced: true }; place (vec3(0,0,0)) { instance t(vec3(0,0,0)); }",
            code::INVALID_TARGET,
        ),
        (
            "mesh s[2] {}; box s(vec3(1,1,1), vec3(0,0,0));",
            code::TYPE_MISMATCH,
        ),
        (
            "mesh s[2] {}; box s[2](vec3(1,1,1), vec3(0,0,0));",
            code::INVALID_VALUE,
        ),
        (
            "let v = 1; box v(vec3(1,1,1), vec3(0,0,0));",
            code::UNKNOWN_NAME,
        ),
    ] {
        let bad = script(&format!(
            "record Pair {{ a: number, b: number }}
            fn scripted() -> number {{ return 1; }}
            draw {{ mesh m {{}};\n{body}\n box m(vec3(1,1,1), vec3(0,0,0)); }}"
        ));
        assert_eq!(bad["code"], error, "{body}: {bad}");
        assert_eq!(bad["line"], 4, "{body}: {bad}");
    }
    assert_eq!(
        script("fn f(m: mesh) -> number { return 1; }")["code"],
        code::TYPE_MISMATCH
    );
    assert_eq!(script("record R { m: mesh }")["code"], code::TYPE_MISMATCH);
    let calls: String = (1..9)
        .map(|i| format!("fn f{i}() {{ f{}(); }}", i - 1))
        .collect();
    let deep = script(&format!("draw {{ mesh m {{}}; fn f0() {{}} {calls} }}"));
    assert_eq!(deep["code"], code::LIMIT, "{deep}");
}

#[test]
fn a_function_hides_outer_names_and_restores_them() {
    let values = shown(
        r#"param width: number = 5; draw {
            let x = 1;
            fn f(width: number) -> number { let x = width + 10; return x; }
            let r = f(2);
            for i in 0..1 { let y = f(width); r = r + y; }"#,
        "[x, r, width]",
        &[],
    );
    assert_eq!(values, [1., 27., 5.]);
}

#[test]
fn constant_arguments_leave_only_the_code_they_need() {
    let draw = |call: &str| {
        let body = format!(
            r#"param length: number = 3; param depth: number = 2; draw {{
                mesh m {{}};
                let sizes = [1, 2, 3];
                fn f(i: number, deep: bool) {{
                    if i > 2 {{ box m(vec3(length, sizes[i], 1), vec3(0, 0, 0)); }}
                    else if i == 1 && deep {{ box m(vec3(sizes[i] * 2, 1, depth), vec3(0, 0, 0)); }}
                    else {{ box m(vec3(sizes[i], floor(2.5), hypot(3, 4)), vec3(0, 0, 0)); }}
                }}
                {call}
            }}"#
        );
        let result = script(&body);
        assert!(result.get("error").is_none(), "{result}");
        result["draw"].clone()
    };
    let one = draw("f(0, false);");
    assert_eq!(words(&one["code"]).len(), 5, "{one}");
    assert_eq!(one["bindings"], json!([]));
    assert_eq!(one["registers"], json!([0.0, 1.0, 2.0, 5.0]));
    let two = draw("f(1, true);");
    assert_eq!(words(&two["code"]).len(), 5, "{two}");
    assert_eq!(two["bindings"][0]["key"], "depth");
    assert_eq!(two["bindings"].as_array().unwrap().len(), 1);
    // A call reads zero outside an array, whether its argument is known or not.
    let setup =
        "param n: number = 1; draw { let a = [7]; fn at(i: number) -> number { return a[i]; }";
    assert_eq!(
        shown(setup, "[at(0), at(1), at(0.5), at(n)]", &[]),
        [7., 0., 0., 0.]
    );
}

#[test]
fn names_share_registers_until_a_statement_changes_one() {
    for (setup, values, expected) in [
        (
            "let a = n; let b = a; a = a + 1;",
            "[a, b, n]",
            [3., 2., 2.],
        ),
        (
            "let v = vec3(1, n, 3); let w = v; v = vec3(v.y, v.x, v.z + 1);",
            "[v.x, v.y, w.x * 10 + w.y + v.z]",
            [2., 1., 16.],
        ),
        (
            "let a = [1, 2, n]; let b = a; let i = n; a[i] = 9; a[i - 1] = a[i] + b[i];",
            "[a[1], a[2], b[2]]",
            [11., 9., 2.],
        ),
        (
            "let a = [[1, 2], [3, 4]]; let i = n - 2; a[i] = [a[0][1], a[0][0]]; a[i + 1] = a[i];",
            "[a[0][0], a[1][0], a[1][1]]",
            [2., 2., 1.],
        ),
        (
            "let a = 1; fn f(p: number) { a = a + p; a = a + p; } f(a); f(a);",
            "[a, 0, 0]",
            [9., 0., 0.],
        ),
        (
            "let a = 1; fn f(p: number) { p = p + 1; a = p; } f(n); let b = a; f(a);",
            "[a, b, n]",
            [4., 3., 2.],
        ),
        (
            "let a = [1, 2, 3]; let s = 0; for v in a { a[2] = 10; s = s + v; }",
            "[s, a[2], 0]",
            [6., 10., 0.],
        ),
        (
            "let s = 0; for i in 0..2 { let k = 5; k = k + i; s = s + k; }",
            "[s, 0, 0]",
            [11., 0., 0.],
        ),
        (
            "let s = 0; fn f() -> number { let k = 5; k = k + 1; return k; } for i in 0..n { s = s + f(); }",
            "[s, 0, 0]",
            [12., 0., 0.],
        ),
    ] {
        let setup = format!("param n: number = 2; draw {{ {setup}");
        assert_eq!(shown(&setup, values, &[]), expected, "{setup}");
    }
}

#[test]
fn computed_indexes_read_zero_and_fail_to_write_outside_an_array() {
    let setup = r#"param n: number = 1; draw {
        let table = [[vec3(1, 2, 3), vec3(4, 5, 6)], [vec3(7, 8, 9), vec3(10, 11, 12)]];
        let zeros = [0; 4];
        zeros[n] = 3;
        let flags = [false, true];
        fn pick(points: [[vec3; 2]; 2], i: number) -> vec3 { return points[i][1 - i]; }"#;
    let values = "[table[n][n].y, pick(table, n).z, table[n][0].x, zeros[n] + zeros[n + 9], flags[n] ? 1 : 0, vec3(1, 2, 3)[n]]";
    assert_eq!(shown(setup, values, &[]), [11., 9., 7., 3., 1., 2.]);
    assert_eq!(shown(setup, values, &[("n", 0.)]), [2., 6., 1., 3., 0., 1.]);
    assert_eq!(
        shown(
            setup.replace("zeros[n] = 3;", "").as_str(),
            values,
            &[("n", 2.)]
        ),
        [0., 0., 0., 0., 0., 3.]
    );
    for n in [4., -1., 0.5] {
        let body =
            format!("{setup} triangle m({CORNERS}); }}").replace("draw {", "draw { mesh m {};");
        assert_eq!(run(&body, &[("n", n)]), [[[-23.; 3]]]);
    }
}

#[test]
fn loops_count_visit_lists_and_repeat_while_a_test_holds() {
    let setup = r#"param n: number = 3; draw {
        let up = 0;
        for i in n + 0.9..n + 2.9 { up = up * 10 + i; }
        for i in 5..2 { up = 99; }
        for i in n..0 { up = 99; }
        let sides = 0;
        for side in [-1, 1] { for k in [2, n] { sides = sides * 10 + side * k; } }
        let points = 0;
        for p in [vec3(1, 2, 3), vec3(n, 5, 6)] { points = points + p.x * p.z; }
        let y = 0;
        let steps = 0;
        while y < n { y = y + 0.75; steps = steps + 1; }
        while false { steps = 99; }"#;
    assert_eq!(
        shown(setup, "[up, sides, points, steps]", &[]),
        [34., -2000. - 300. + 20. + 3., 21., 4.]
    );
}

#[test]
fn meshes_are_values_and_an_array_declares_numbered_links() {
    let body = format!(
        r#"param n: number = 1; draw {{
            mesh frame {{}};
            mesh bay[3] {{ link: "bay{{i}}", material: "steel" }};
            mesh last {{ link: "bay{{i}}" }};
            let target = n > 1 ? last : frame;
            let both = [last, frame];
            fn mark(m: mesh) {{ triangle m({CORNERS}); }}
            mark(bay[n]);
            for i in 0..2 {{ mark(both[i]); mark(target); triangle bay[i + 1]({CORNERS}); }}
        }}"#
    );
    let counts = |n: f64| -> Vec<_> {
        run(&body, &[("n", n)])
            .iter()
            .map(|m| m.len() / 3)
            .collect()
    };
    assert_eq!(counts(1.), [3, 0, 2, 1, 1]);
    assert_eq!(counts(2.), [1, 0, 1, 2, 3]);
    assert_eq!(run(&body, &[("n", 3.)]), [[[-23.; 3]]]);
    let draw = &script(&body)["draw"];
    let links: Vec<_> = draw["meshes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["link"].clone())
        .collect();
    assert_eq!(
        links,
        [
            json!(null),
            json!("bay0"),
            json!("bay1"),
            json!("bay2"),
            json!("bay{i}")
        ]
    );
    // A list of meshes in another order must not fall back on mesh zero.
    let outside = body.replace("both[i]", "both[i + n]");
    assert_eq!(run(&outside, &[("n", 2.)]), [[[-23.; 3]]]);
    let row = body.replace(
        "mark(both[i]);",
        "let rows = [[last, frame], [frame, last]]; let row = rows[n + i]; mark(row[0]);",
    );
    assert_eq!(run(&row, &[("n", 2.)]), [[[-23.; 3]]]);
}

#[test]
fn a_condition_can_start_with_a_list() {
    let setup = r#"let odd = 0; let steps = 0; let last = 0;
        for i in 0..3 { if [false, true, false][i] { odd = odd + 10 + i; } }
        while [true, true, false][steps] { steps = steps + 1; }
        if steps > 5 {} else if [false, true][1] { last = 4; }"#;
    assert_eq!(shown(setup, "[odd, steps, last]", &[]), [11., 2., 4.]);
}

#[test]
fn a_test_guards_the_side_that_it_rules_out() {
    // With constants the other side leaves no code, as in an if statement.
    let setup = r#"param n: number = 5; draw {
        let sizes = [1, 2, 3];
        fn gap(i: number) -> number { return i > 0 ? sizes[i - 1] : 0; }
        fn large(i: number) -> number { return i < 3 && sizes[i] > 1 ? 1 : 0; }
        fn digits(x: number) -> number { let left = x; let n = 0; while left != 0 { left = left - 1; n = n + 1; } return n; }
        fn pick(i: number) -> number { let r = [0, 0, 0]; r[i] = 7; return r[0] + r[1] + r[2]; }"#;
    let values = "[gap(0), gap(2), large(5), large(1), 1 > 2 ? sizes[9] : 4]";
    assert_eq!(shown(setup, values, &[]), [0., 2., 0., 1., 4.]);
    let plain = script(&format!(
        "{setup} mesh m {{}}; box m(vec3(n, 1, 1), vec3(0, 0, 0)); }}"
    ));
    let chosen = script(&format!(
        "{setup} mesh m {{}}; box m(vec3(true ? n : tan(n) * 2, 1, 1), vec3(0, 0, 0)); }}"
    ));
    assert_eq!(plain["draw"], chosen["draw"], "{chosen}");
    // A side that could fail or never end runs only when its test asks for it.
    for (values, n, shows) in [
        ("[n < 3 ? pick(n) : 9, n >= 3 ? 9 : pick(n)]", 5., [9., 9.]),
        ("[n < 3 ? pick(n) : 9, n >= 3 ? 9 : pick(n)]", 1., [7., 7.]),
        (
            "[n < 3 && pick(n) > 0 ? 1 : 2, n > 3 || pick(n) > 7 ? 1 : 2]",
            5.,
            [2., 1.],
        ),
        (
            "[n < 3 && pick(n) > 0 ? 1 : 2, n > 3 || pick(n) > 7 ? 1 : 2]",
            1.,
            [1., 2.],
        ),
        (
            "[mod(n, 1) == 0 ? digits(n) : 9, n == 1 ? 1 : n == 2 ? pick(n) : 3]",
            0.5,
            [9., 3.],
        ),
        (
            "[mod(n, 1) == 0 ? digits(n) : 9, n == 1 ? 1 : n == 2 ? pick(n) : 3]",
            2.,
            [2., 7.],
        ),
    ] {
        assert_eq!(shown(setup, values, &[("n", n)]), shows, "{values} {n}");
    }
}

#[test]
fn a_function_keeps_the_names_it_was_declared_with() {
    let setup = r##"param tint: color = "#11223380"; draw {
        fn alpha() -> number { return opacity(tint); }
        fn opacity(x: number) -> number { return x * 2; }"##;
    let shows = shown(setup, "[opacity(3)]", &[]);
    assert_eq!(shows, [6.]);
    let early = script(&format!(
        "{setup} mesh m {{}}; box m(vec3(alpha(), 1, 1), vec3(0, 0, 0)); }}"
    ));
    assert_eq!(early["draw"]["bindings"][0]["opacity"], true, "{early}");
    let bad = script(
        "fn half(x: number) -> number { return x / 2; } draw { mesh m {}; box m(vec3(1, 1, 1), vec3(0, 0, 0)); half(2); }",
    );
    assert_eq!(bad["code"], code::INVALID_TARGET, "{bad}");
}

#[test]
fn place_moves_the_block_and_the_functions_it_calls() {
    let body = format!(
        r#"param x: number = 5; draw {{
            mesh a {{}};
            mesh b {{}};
            fn mark(m: mesh) {{ triangle m({CORNERS}); }}
            mark(a);
            place (vec3(x, 0, 0), quat(0, 1, 0, 0), vec3(2, 2, 2)) {{
                mark(a);
                place (vec3(0, 1, 0)) {{ mark(b); }}
            }}
            mark(b);
        }}"#
    );
    let meshes = run(&body, &[]);
    let still = [[0., 0., 0.], [0., 1., 0.], [0., 0., 1.]];
    assert_eq!(meshes[0][..3], still);
    assert_eq!(meshes[0][3..], [[5., 0., 0.], [5., 2., 0.], [5., 0., -2.]]);
    assert_eq!(meshes[1][..3], [[5., 2., 0.], [5., 4., 0.], [5., 2., -2.]]);
    assert_eq!(meshes[1][3..], still);
}

#[test]
fn the_host_supplies_choices_opacity_and_hinge_turns_once_per_parameter() {
    let body = r##"
        param mode: enum = "cone" { options: [{ value: "box", label: "Box" }, { value: "cone", label: "Cone" }] };
        param tint: color = "#11223380" { alpha: true };
        param length: number = 8;
        param points: numberList = [[3, 0], [8, 0]] { arity: 2, handle: { kind: "flexPath", lengthParam: "length", sections: 4 } };
        draw {
            let t = hingeTurns(points);
            let n = length - 5;
            let solid = mode == "cone" ? opacity(tint) : 0;
            let other = mode != "box" && opacity(tint) > 0.5 ? 1 : 0;"##;
    let values = "[solid, other, t[0], t[n], t[n + 1]]";
    assert_eq!(shown(body, values, &[]), [128. / 255., 1., 0., 0., 0.]);
    assert_eq!(shown(body, values, &[("mode", 0.)]), [0.; 5]);
    let draw = &script(&format!(
        "{} mesh m {{}}; for v in {values} {{ triangle m(vec3(v, 0, 0), vec3(v, 1, 0), vec3(v, 0, 1)); }} }}",
        body
    ))["draw"];
    let bindings = draw["bindings"].as_array().unwrap();
    let describe = |key: &str| {
        let mut binding = bindings.iter().find(|b| b["key"] == key).unwrap().clone();
        binding.as_object_mut().unwrap().remove("slot");
        binding
    };
    assert_eq!(bindings.len(), 4);
    assert_eq!(
        describe("mode"),
        json!({"key": "mode", "options": ["box", "cone"]})
    );
    assert_eq!(describe("tint"), json!({"key": "tint", "opacity": true}));
    assert_eq!(describe("points"), json!({"key": "points", "turns": 4}));
    assert_eq!(describe("length"), json!({"key": "length"}));
}

#[test]
fn the_host_writes_all_turns_even_when_the_drawing_reads_one() {
    let draw = &script(
        r#"param points: numberList = [[3, 0]] { arity: 2, handle: { kind: "flexPath", lengthParam: "n", sections: 4 } };
        param n: number = 3;
        draw { mesh m {}; let t = hingeTurns(points); box m(vec3(t[2], 1, 1), vec3(0, 0, 0)); }"#,
    )["draw"];
    let slot = draw["bindings"][0]["slot"].as_u64().unwrap();
    assert_eq!(
        draw["bindings"],
        json!([{"key": "points", "slot": slot, "turns": 4}])
    );
    let size = words(&draw["commands"])[2];
    assert_eq!(u64::from(size), slot + 2);
}

#[test]
fn constants_and_parameters_give_an_expression_the_same_value() {
    let values =
        "[a - b, a / b, b - -a, a < b ? 1 : 0, a <= 5 ? 1 : 0, a > 5 ? 1 : 0, a >= 5 ? 1 : 0,
        a == 5 ? 1 : 0, a != 5 ? 1 : 0, yes && no ? 1 : 0, no && yes ? 1 : 0, yes || no ? 1 : 0,
        no || yes ? 1 : 0, !no ? 1 : 0, abs(b - a), abs(a), min(a, b), min(b, a), max(a, b),
        max(b, a), clamp(a, 0, b), clamp(-a, 0, b), clamp(b, 0, a), approach(a, b, 1),
        approach(b, a, 1), approach(a, b, 9), sqrt(a + 4), floor(a / b), ceil(a / b),
        mod(a, b), mod(-a, b), hypot(3, a - 1), floor(sin(b) * 100),
        floor(cos(b) * 100), floor(tan(b) * 100), floor(atan2(a, -b) * 100)]";
    let expected = [
        3., 2.5, 7., 0., 1., 0., 1., 1., 0., 0., 0., 1., 1., 1., 3., 5., 2., 2., 5., 5., 2., 0.,
        2., 4., 3., 2., 3., 2., 3., 1., -1., 5., 90., -42., -219., 195.,
    ];
    let names = [
        "a: number = 5;",
        "yes: bool = true;",
        "b: number = 2;",
        "no: bool = false;",
    ];
    // The first names are parameters and the others are constants.
    for names in [names, [names[2], names[3], names[0], names[1]]] {
        for count in [0, 2, 4] {
            let (params, locals) = names.split_at(count);
            let declare = |word: &str, names: &[&str]| -> String {
                names.iter().map(|name| format!("{word} {name} ")).collect()
            };
            let setup = format!(
                "{} draw {{ {}",
                declare("param", params),
                declare("let", locals)
            );
            assert_eq!(shown(&setup, values, &[]), expected, "{setup}");
        }
    }
}

#[test]
fn pi_is_a_number_unless_the_script_declares_it() {
    let half = std::f64::consts::FRAC_PI_2;
    for (setup, expected) in [
        ("draw { let half = pi / 2;", half),
        (
            "fn turn() -> number { return pi; } draw { let half = turn() / 2;",
            half,
        ),
        (
            "draw { fn turn() -> number { return pi; } let half = turn() / 2;",
            half,
        ),
        ("draw { let pi = 4; let half = pi / 2;", 2.),
        ("param pi: number = 6; draw { let half = pi / 2;", 3.),
        (
            "fn turn(pi: number) -> number { return pi; } draw { let half = turn(8) / 2;",
            4.,
        ),
    ] {
        assert_eq!(shown(setup, "[half]", &[]), [expected], "{setup}");
    }
    let scan = "output out: number = \"Out\"; write out = sin(pi / 2);";
    assert!(script(scan).get("error").is_none());
    let bad = script("output pi: number = \"Out\"; write pi = pi;");
    assert_eq!(bad["code"], code::INVALID_TARGET);
}

#[test]
fn the_snippets_of_the_capabilities_compile() {
    let text = capabilities();
    let snippets = |key: &str| -> Vec<String> {
        let list = text[key].as_array().unwrap().iter();
        list.map(|v| v.as_str().unwrap().replace("...", ""))
            .collect()
    };
    let mut body = String::from(
        "param pitch: number = 1; param height: number = 1; param length: number = 1;
        draw { mesh name { instanced: true }; ",
    );
    body += text["mesh"].as_str().unwrap();
    body += &snippets("declare").concat();
    for (names, value) in [
        ("size center position scale point a b c d", "vec3(1, 1, 1)"),
        ("quaternion", "quat(0, 0, 0, 1)"),
        (
            "profile startProfile endProfile outline hole",
            "[[0, 0], [1, 0], [1, 1]]",
        ),
        ("path points", "[vec3(0, 0, 0), vec3(1, 0, 0)]"),
        ("y from startAngle z0 rise", "0"),
        ("segments", "8"),
        ("smooth", "true"),
        (
            "to bevel u v radius radius0 radius1 z1 endAngle extent",
            "1",
        ),
    ] {
        for name in names.split(' ') {
            body += &format!("let {name} = {value}; ");
        }
    }
    body += "box tubes(size, center); ";
    body += &snippets("control").concat();
    body += &snippets("commands").concat();
    for path in snippets("paths") {
        body += &format!("sweep name(profile, {path}); ");
    }
    let result = script(&(body + "}"));
    assert!(result.get("error").is_none(), "{result}");
}

#[test]
fn a_mesh_drawn_only_in_a_function_that_nothing_calls_is_not_drawn() {
    let shape = "box m(vec3(1, 1, 1), vec3(0, 0, 0));";
    let body = format!("fn f() {{ {shape} }}");
    let bad = script(&format!("draw {{ mesh m {{}}; {body} }}"));
    assert_eq!(bad["code"], code::SYNTAX, "{bad}");
    let bad = script(&format!(
        "draw {{ mesh m {{}}; {body} transform m(vec3(1, 0, 0)); {shape} }}"
    ));
    assert_eq!(bad["code"], code::INVALID_TARGET, "{bad}");
}

#[test]
fn a_constant_can_switch_a_shape_off_like_a_parameter() {
    let shape = "box trim(vec3(1, 1, 1), vec3(0, 0, 0));";
    for body in [
        format!("let detail = false; if detail {{ {shape} }}"),
        format!("let count = 0; for i in 0..count {{ {shape} }}"),
        format!("if shown {{ {shape} }}"),
    ] {
        let meshes = run(
            &format!(
                "param shown: bool = false; draw {{ mesh body {{}}; mesh trim {{ omitEmpty: true }};
                box body(vec3(1, 1, 1), vec3(0, 0, 0)); {body} transform trim(vec3(0, 1, 0)); }}"
            ),
            &[],
        );
        assert_eq!(meshes[0].len(), 24, "{body}");
        assert!(meshes[1].is_empty(), "{body}");
    }
}

#[test]
fn instances_are_checked_where_they_can_run() {
    let body = r#"draw {
        mesh plate {};
        mesh pins { instanced: true };
        fn put(m: mesh, p: vec3, copies: bool) {
            if copies { instance m(p); } else { box m(vec3(1, 1, 1), p); }
        }
        put(plate, vec3(0, 0, 0), false);
        place (vec3(0, 1, 0)) { put(pins, vec3(0, 0, 0), false); }
        put(pins, vec3(1, 0, 0), true);"#;
    let good = script(&format!("{body} }}"));
    assert!(good["error"].is_null(), "{good}");
    for wrong in [
        "put(plate, vec3(0, 0, 0), true);",
        "place (vec3(0, 1, 0)) { put(pins, vec3(0, 0, 0), true); }",
    ] {
        let bad = script(&format!("{body} {wrong} }}"));
        assert_eq!(bad["code"], code::INVALID_TARGET, "{wrong}: {bad}");
    }
}

#[test]
fn a_solid_mesh_cannot_have_instances() {
    let bad = script(
        "draw { mesh posts { collision: \"box\", instanced: true };
        box posts(vec3(1, 1, 1), vec3(0, 0, 0)); instance posts(vec3(1, 0, 0)); }",
    );
    assert_eq!(bad["code"], code::INVALID_VALUE, "{bad}");
}

#[test]
fn a_local_or_a_function_can_have_the_name_of_a_statement() {
    let values = shown(
        r#"fn opacity(x: number) -> number { return x / 2; }
        fn hingeTurns(x: number) -> number { return x * 3; }
        draw {
            let place = 1; let while = 2; let fn = vec3(1, 2, 3); let bevelBox = [1, 2]; let mesh = 4;
            place = place + 1; while = while + place; fn.y = 5; bevelBox[1] = 7; mesh = mesh + 1;
            let m = 3;"#,
        "[place, while, fn.y, bevelBox[1], mesh, opacity(8), hingeTurns(1)]",
        &[],
    );
    assert_eq!(values, [2., 4., 5., 7., 5., 4., 3.]);
}

#[test]
fn a_function_outside_draw_cannot_draw() {
    for (function, hint) in [
        (
            "fn post(m: mesh, x: number) { box m(vec3(1, 1, 1), vec3(x, 0, 0)); }",
            "inside draw",
        ),
        (
            "fn post(x: number) { box m(vec3(1, 1, 1), vec3(x, 0, 0)); }",
            "inside draw",
        ),
    ] {
        let bad = script(&format!(
            "{function} draw {{ mesh m {{}}; box m(vec3(1, 1, 1), vec3(0, 0, 0)); }}"
        ));
        assert!(
            bad["error"].as_str().unwrap_or_default().contains(hint),
            "{function}: {bad}"
        );
    }
}

#[test]
fn an_assignment_by_index_keeps_the_elements_that_nothing_reads() {
    let setup = "draw { let a = [0; 3]; let b = 7; b = b + 1; for i in 0..3 { a[i] = i + 1; }";
    assert_eq!(shown(setup, "[a[0], b, 9]", &[]), [1., 8., 9.]);
}

#[test]
fn an_outer_index_outside_reads_zero_whatever_the_inner_one_is() {
    let setup = "param n: number = 1; draw { let table = [[1, 2, 3], [4, 5, 6]];";
    assert_eq!(
        shown(
            setup,
            "[table[n][n], table[n + 1][n], table[n - 2][n + 1]]",
            &[]
        ),
        [5., 0., 0.]
    );
}

#[test]
fn expression_nesting_counts_across_calls() {
    let chain = |functions: usize| -> Json {
        let body = |i: usize| {
            let (open, close) = ("(".repeat(6), ")".repeat(6));
            format!(
                "fn f{i}(x: number) -> number {{ return {open}f{}(x){close}; }}",
                i - 1
            )
        };
        let functions: String = (1..=functions).map(body).collect();
        script(&format!(
            "draw {{ mesh m {{}}; fn f0(x: number) -> number {{ return x; }} {functions} box m(vec3(1, 1, 1), vec3(0, 0, 0)); }}"
        ))
    };
    assert!(chain(3).get("error").is_none());
    assert_eq!(chain(6)["code"], code::LIMIT);
}

#[test]
fn a_function_without_a_return_is_refused_where_it_is_declared() {
    for body in [
        "x / 2;",
        "x / 2",
        "max(x, 2)",
        "let a = x; a",
        "let a = x;",
        "",
    ] {
        let function = format!("\nfn f(x: number) -> number {{ {body} }}\n");
        let draw = "draw { mesh m {}; box m(vec3(f(1), 1, 1), vec3(0, 0, 0)); }";
        let bad = script(&format!("{function}{draw}"));
        assert_eq!(bad["error"], "A function must end with return", "{body}");
        assert_eq!([&bad["line"], &bad["column"]], [2, 4], "{body}");
    }
}
