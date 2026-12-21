//! Number tables are Inspector data. They are never allocated by the logic scan.
#[cfg(test)]
mod tests;

use super::{Result, Token, Tokens, code, components::array, limits};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

type Params = Map<String, Value>;

pub(super) fn rows(tokens: &mut Tokens) -> Result<Value> {
    array(tokens, |row| {
        array(row, |value| Ok(json!(value.signed_number()?)))
    })
}

fn count(value: &Value) -> Option<usize> {
    value
        .as_f64()
        .filter(|n| n.fract() == 0. && (1.0..=limits::TOKENS as f64).contains(n))
        .map(|n| n as usize)
}

pub(super) fn option(key: &str, value: &Value) -> bool {
    match key {
        "arity" | "rows" => count(value).is_some(),
        "columns" => value
            .as_array()
            .is_some_and(|cols| cols.iter().all(Value::is_string)),
        "rowsOf" | "rowNames" => value.is_string(),
        "program" | "handle" => value.is_object(),
        "min" | "max" | "step" => value.is_number(),
        _ => false,
    }
}

// The lexer represents numeric literals as doubles, including a whole-number index.
fn integer(value: &Value) -> Option<i64> {
    value
        .as_f64()
        .filter(|n| n.fract() == 0. && n.abs() < (1u64 << 53) as f64)
        .map(|n| n as i64)
}

fn refers(params: &Params, name: &Value, kind: &str) -> bool {
    name.as_str()
        .and_then(|name| params.get(name))
        .is_some_and(|p| p["type"] == kind)
}

pub(super) fn fields(value: &Value, mut valid: impl FnMut(&str, &Value) -> bool) -> bool {
    value
        .as_object()
        .is_some_and(|obj| obj.iter().all(|(k, v)| valid(k, v)))
}

fn argument(value: &Value, params: &Params) -> bool {
    let kind = &value["kind"];
    let valid = match kind.as_str() {
        Some("row") => refers(params, &value["of"], "numberList"),
        Some("number") => true,
        Some("choice") => value["options"].as_array().is_some_and(|options| {
            !options.is_empty()
                && options.iter().all(|choice| {
                    choice["value"].is_number()
                        && choice["label"].is_string()
                        && fields(choice, |k, v| match k {
                            "value" | "label" => true,
                            "param" => refers(params, v, "tag"),
                            _ => false,
                        })
                })
        }),
        _ => false,
    };
    valid
        && fields(value, |k, v| match k {
            "kind" => true,
            "label" => v.is_string(),
            "unit" => kind == "number" && v.is_string(),
            "min" | "max" | "step" => kind == "number" && v.is_number(),
            "of" => kind == "row",
            "default" => kind != "row" && v.is_number(),
            "options" => kind == "choice",
            _ => false,
        })
}

fn program(spec: &Value, params: &Params, arity: usize, rows: &[Value]) -> bool {
    if !fields(spec, |key, value| match key {
        "names" => refers(params, value, "string"),
        "ops" => true,
        _ => false,
    }) {
        return false;
    }
    let Some(ops) = spec["ops"].as_array() else {
        return false;
    };
    let mut width = 2;
    let mut codes = BTreeSet::new();
    for op in ops {
        let Some(code) = integer(&op["code"]) else {
            return false;
        };
        if !codes.insert(code)
            || op["label"].as_str().is_none_or(str::is_empty)
            || !fields(op, |k, v| match k {
                "code" | "label" => true,
                "desc" => v.is_string(),
                "args" => v.as_array().is_some_and(|args| {
                    width = width.max(2 + args.len());
                    args.iter().all(|arg| argument(arg, params))
                }),
                _ => false,
            })
        {
            return false;
        }
    }
    !codes.is_empty()
        && arity == width
        && rows.iter().all(|row| {
            count(&row[0]).is_some() && integer(&row[1]).is_some_and(|code| codes.contains(&code))
        })
}

fn handle(spec: &Value, params: &Params, arity: usize) -> bool {
    let kind = &spec["kind"];
    let valid = match kind.as_str() {
        Some("path") => arity > 1,
        Some("sweep") => arity == 4,
        Some("flexPath") => {
            arity == 2
                && refers(params, &spec["lengthParam"], "number")
                && count(&spec["sections"]).is_some()
        }
        _ => false,
    };
    valid
        && fields(spec, |key, value| match key {
            "kind" => true,
            "lengthCol" | "tiltCol" => {
                kind == "path" && integer(value).is_some_and(|n| n >= 0 && n < arity as i64)
            }
            "heightParam" => kind == "path" && refers(params, value, "number"),
            "widthParam" => kind != "flexPath" && refers(params, value, "number"),
            "leftGuardParam" | "rightGuardParam" => {
                kind != "flexPath" && refers(params, value, "boolean")
            }
            "lengthParam" | "sections" => kind == "flexPath",
            "maxHingeDeg" => kind == "flexPath" && value.is_number(),
            "infeedBrakeParam" | "dischargeBrakeParam" => {
                kind == "flexPath" && refers(params, value, "boolean")
            }
            "scissor" => {
                kind == "flexPath"
                    && refers(params, &value["widthParam"], "number")
                    && count(&value["rollers"]).is_some()
                    && fields(value, |k, _| matches!(k, "widthParam" | "rollers"))
            }
            _ => false,
        })
}

pub(super) fn validate(id: Token, params: &Params) -> Result<()> {
    let spec = &params[id.text];
    let arity = count(&spec["arity"]).unwrap_or(1);
    let rows = spec["default"].as_array().unwrap();
    let invalid = |message: &str| {
        id.error(
            code::INVALID_VALUE,
            format!("Invalid numberList '{}': {message}", id.text),
        )
    };
    if rows
        .iter()
        .any(|row| row.as_array().unwrap().len() != arity)
        || spec["columns"]
            .as_array()
            .is_some_and(|cols| cols.len() != arity)
    {
        return Err(invalid("each row and columns must match arity"));
    }
    if count(&spec["rows"]).is_some_and(|n| n != rows.len()) {
        return Err(invalid("rows must match the default row count"));
    }
    if spec
        .get("rowsOf")
        .is_some_and(|name| arity != 1 || name == id.text || !refers(params, name, "numberList"))
    {
        return Err(invalid("rowsOf needs arity 1 and another numberList"));
    }
    if spec
        .get("rowNames")
        .is_some_and(|name| !refers(params, name, "string"))
    {
        return Err(invalid("rowNames must name a string parameter"));
    }
    if spec
        .get("program")
        .is_some_and(|p| !program(p, params, arity, rows))
    {
        return Err(invalid(
            "check program operations, references and row width",
        ));
    }
    if spec
        .get("handle")
        .is_some_and(|h| !handle(h, params, arity))
    {
        return Err(invalid("check path, sweep or flexPath fields and arity"));
    }
    Ok(())
}
