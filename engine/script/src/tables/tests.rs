use crate::{code, compile};
use serde_json::{Value, json};

fn check(body: &str) -> Value {
    serde_json::from_str(&compile(&format!("oip Paths {{\n{body}\npassive;\n}}"))).unwrap()
}

#[test]
fn tables_retain_numeric_cells_and_forward_references() {
    let out = check(
        r#"
        param points: numberList = [[-1.5, 0], [2, 3]] {
            rows: 2, arity: 2, columns: ["X", "Y"], rowNames: "names",
            handle: {kind: "path", lengthCol: 1, tiltCol: 0, widthParam: "span"}
        };
        param selected: numberList = [[0]] { rowsOf: "points" };
        param names: string = "First\nLast";
        param span: number = 3;
        param upstream: partRef = "";
        "#,
    );
    assert!(out.get("error").is_none(), "{out}");
    assert_eq!(
        out["params"]["points"]["default"],
        json!([[-1.5, 0.0], [2.0, 3.0]])
    );
    assert_eq!(out["params"]["upstream"]["type"], "partRef");
}

#[test]
fn check_program_shape_before_sending_jobs_to_the_inspector() {
    let source = r#"
        param jobs: numberList = [[1, 2, 1, 1, 50]] {
            arity: 5, program: {names: "names", ops: [
                {code: 1, label: "Halt"},
                {code: 2, label: "Move", args: [
                    {kind: "row", of: "points"},
                    {kind: "choice", options: [{value: 1, label: "Stop"}]},
                    {kind: "number", min: 1, max: 100, default: 50}
                ]}
            ]}
        };
        param points: numberList = [[0], [1]];
        param names: string = "Home";
    "#;
    let result = check(source);
    assert!(result.get("error").is_none(), "{result}");
    for (before, after) in [
        ("code: 2", "code: 1"),
        ("[[1, 2", "[[0, 2"),
        ("[[1, 2", "[[1, 3"),
        (r#"of: "points""#, r#"of: "names""#),
        (r#"names: "names""#, r#"names: "points""#),
        ("value: 1", "value: true"),
        ("min: 1", "min: false"),
        ("default: 50", "defaut: 50"),
        ("args: [", "args: [0,"),
    ] {
        let bad = check(&source.replace(before, after));
        assert_eq!(bad["code"], code::INVALID_VALUE, "{before} {bad}");
        assert_eq!(bad["line"], 3);
    }
}

#[test]
fn malformed_tables_return_located_errors() {
    for value in [
        "[1]",
        "[[false]]",
        "[[0], [0, 1]]",
        "[[1e999]]",
        "[[1]] { arity: 2 }",
        "[[1]] { arity: 0 }",
        "[[1]] { arity: 1.1 }",
        "[] { arity: 1e20 }",
        "[] { rows: 2 }",
        "[] { columns: [1] }",
        "[] { rowsOf: \"missing\" }",
        "[] { handle: {kind: \"sweep\"} }",
        "[] { arity: 2, handle: {kind: \"path\", lengthCol: 2} }",
        "[] { arity: 2, handle: {kind: \"flexPath\", sections: 4, lengthParam: \"missing\"} }",
    ] {
        let result = check(&format!("param points: numberList = {value};"));
        assert!(result["error"].is_string(), "{value} {result}");
        assert_eq!(result["line"], 2);
    }
}
