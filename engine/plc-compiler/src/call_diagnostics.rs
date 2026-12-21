//! Diagnostics for standard function calls, conversions, formal pins, and byte-array string helpers.
use crate::{
    check,
    diagnostics::Diagnostic,
    lexer::{self, STRIDE},
    rules::Scalar,
    source,
    source_body::numeric,
    source_build::word,
};
use std::collections::{HashMap, HashSet};

fn ty_name(ty: Scalar) -> String {
    format!("{ty:?}").to_ascii_uppercase()
}

fn text_type(t: Scalar) -> bool {
    matches!(t, Scalar::String | Scalar::Wstring | Scalar::Ustring) || source::character(t)
}

fn clock_type(t: Scalar) -> bool {
    matches!(t, Scalar::Time | Scalar::Date | Scalar::Tod | Scalar::Dt)
        || crate::source_body::long_calendar::long(t)
}

fn text_conversion(a: Scalar, b: Scalar) -> String {
    let (x, y) = (ty_name(a), ty_name(b));
    if [a, b]
        .iter()
        .all(|t| matches!(t, Scalar::String | Scalar::Wstring))
    {
        format!(
            "a STRING and a WSTRING do not mix (convert one side: {x}_TO_{y}(...) or {y}_TO_{x}(...))"
        )
    } else {
        format!("{x} and {y} need an explicit text conversion")
    }
}

/// Check `IS_VALID`, `IS_VALID_BCD`, `DAY_OF_WEEK`, `TRUNC_*`, `*_TRUNC_*`,
/// `*_TO_BCD*`, `BCD_TO_*`, and `TO_*` calls.
pub(super) fn unary_builtin(
    name: &str,
    args: &[Scalar],
    arg_is_untyped_nonneg_int: &[bool],
) -> Option<Result<Scalar, String>> {
    let (_, from, to, constraint) = numeric::unary(name)?;
    if args.len() != 1 {
        return Some(Err(format!(
            "'{name}' expects 1 argument(s), got {}",
            args.len()
        )));
    }
    let arg = args[0];
    if let Some(expected) = from {
        let ok = arg == expected
            || (matches!(
                expected,
                Scalar::Usint | Scalar::Uint | Scalar::Udint | Scalar::Ulint
            ) && arg_is_untyped_nonneg_int.first().copied().unwrap_or(false));
        if !ok {
            return Some(Err(format!("'{name}' needs {}", ty_name(expected))));
        }
        return Some(Ok(to));
    }
    match constraint {
        1 if !matches!(arg, Scalar::Real | Scalar::Lreal) => {
            return Some(Err(format!("'{name}' needs REAL or LREAL")));
        }
        2 if !arg.bits() => {
            return Some(Err(format!("'{name}' needs BYTE, WORD, DWORD or LWORD")));
        }
        3 if to.number() && (clock_type(arg) || arg == Scalar::Bool) => {
            return Some(Err(format!("'{name}' needs a number")));
        }
        _ => {}
    }
    Some(Ok(to))
}

/// Check `<SRC>_TO_<DST>` where either side is `STRING` or `WSTRING`.
pub(super) fn text_conv(name: &str, args: &[Scalar]) -> Option<Result<Scalar, String>> {
    let (left, right) = name.split_once("_TO_")?;
    let from = source::scalar(left)?;
    let to = source::scalar(right)?;
    if !matches!(from, Scalar::String | Scalar::Wstring)
        && !matches!(to, Scalar::String | Scalar::Wstring)
    {
        return None;
    }
    if args.len() != 1 {
        return Some(Err(format!(
            "'{name}' expects 1 argument(s), got {}",
            args.len()
        )));
    }
    let got = args[0];
    if got != from {
        let got_name = ty_name(got);
        let from_name = ty_name(from);
        if matches!(from, Scalar::String | Scalar::Wstring)
            && matches!(got, Scalar::String | Scalar::Wstring)
        {
            return Some(Err(format!(
                "{name} converts from {from_name}, got {got_name} (write {got_name}_TO_{from_name}(...) first)"
            )));
        }
        return Some(Err(format!(
            "{name} converts from {from_name}, got {got_name}"
        )));
    }
    Some(Ok(to))
}

/// Check `CONCAT`, `LEFT`, `RIGHT`, `MID`, `INSERT`, `DELETE`, `REPLACE`, `FIND`.
pub(super) fn string_fn(name: &str, args: &[Scalar]) -> Option<Result<Scalar, String>> {
    if name == "CONCAT" {
        if args.len() < 2 {
            return Some(Err(format!(
                "'CONCAT' expects at least 2 argument(s), got {}",
                args.len()
            )));
        }
        let first = args[0];
        if !text_type(first) {
            return Some(Err("'CONCAT' needs a STRING argument".into()));
        }
        for &ty in &args[1..] {
            if !text_type(ty) {
                return Some(Err("'CONCAT' mixes STRING and non-STRING arguments".into()));
            }
            if ty != first {
                return Some(Err(format!("'CONCAT': {}", text_conversion(ty, first))));
            }
        }
        return Some(Ok(first));
    }
    let (expected, text_indices): (usize, &[usize]) = match name {
        "LEFT" | "RIGHT" => (2, &[0]),
        "MID" | "DELETE" => (3, &[0]),
        "INSERT" => (3, &[0, 1]),
        "REPLACE" => (4, &[0, 1]),
        "FIND" => (2, &[0, 1]),
        _ => return None,
    };
    if args.len() != expected {
        return Some(Err(format!(
            "'{name}' expects {expected} argument(s), got {}",
            args.len()
        )));
    }
    let mut text_kind: Option<Scalar> = None;
    for &idx in text_indices {
        let ty = args[idx];
        if !text_type(ty) {
            return Some(Err(format!("'{name}' needs a STRING argument")));
        }
        if let Some(prev) = text_kind {
            if prev != ty {
                return Some(Err(format!("'{name}': {}", text_conversion(ty, prev))));
            }
        } else {
            text_kind = Some(ty);
        }
    }
    let result = if name == "FIND" {
        Scalar::Int
    } else {
        text_kind.unwrap_or(Scalar::String)
    };
    Some(Ok(result))
}

/// Validate formal (named) calls to standard functions, including omitted inputs.
/// Returns `Some(Err(msg))` on a diagnostic error, `Some(Ok(()))` if valid, or `None` if unknown.
pub(super) fn formal_standard_call(
    name: &str,
    pins: &[(String, Scalar)],
) -> Option<Result<(), String>> {
    enum Shape {
        Fixed(&'static [&'static str]),
        Variadic { prefix: &'static str, start: usize },
        Mux,
    }
    let shape = match name {
        "SEL" => Shape::Fixed(&["G", "IN0", "IN1"]),
        "MUX" => Shape::Mux,
        "SHL" | "SHR" | "ROL" | "ROR" => Shape::Fixed(&["IN", "N"]),
        "EXPT" | "SUB" | "DIV" | "MOD" | "FIND" => Shape::Fixed(&["IN1", "IN2"]),
        "LIMIT" => Shape::Fixed(&["MN", "IN", "MX"]),
        "MID" | "DELETE" => Shape::Fixed(&["IN", "L", "P"]),
        "LEFT" | "RIGHT" => Shape::Fixed(&["IN", "L"]),
        "INSERT" => Shape::Fixed(&["IN1", "IN2", "P"]),
        "REPLACE" => Shape::Fixed(&["IN1", "IN2", "L", "P"]),
        "ADD" | "MUL" | "MIN" | "MAX" | "CONCAT" | "EQ" | "NE" | "LT" | "LE" | "GT" | "GE" => {
            Shape::Variadic {
                prefix: "IN",
                start: 1,
            }
        }
        "ABS" | "MOVE" | "TRUNC" | "SQRT" | "SIN" | "COS" | "TAN" | "ASIN" | "ACOS" | "ATAN"
        | "EXP" | "LN" | "LOG" | "LEN" | "LEN_MAX" | "LEN_CODE_UNIT" => Shape::Fixed(&["IN"]),
        _ => return None,
    };

    let mut seen = HashSet::new();
    let mut by_pin: HashMap<String, Scalar> = HashMap::new();
    for (pin, ty) in pins {
        let key = pin.to_ascii_uppercase();
        if !seen.insert(key.clone()) {
            return Some(Err(format!("'{name}' input '{pin}' is given twice")));
        }
        match shape {
            Shape::Fixed(allowed) => {
                if !allowed.contains(&key.as_str()) {
                    return Some(Err(format!(
                        "'{name}' has no input '{pin}' (its inputs are {})",
                        allowed.join(", ")
                    )));
                }
            }
            Shape::Variadic { prefix, start } => {
                let Some(rest) = key.strip_prefix(prefix) else {
                    return Some(Err(format!("'{name}' has no input '{pin}'")));
                };
                if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
                    return Some(Err(format!("'{name}' has no input '{pin}'")));
                }
                let Ok(n) = rest.parse::<usize>() else {
                    return Some(Err(format!(
                        "'{name}': cannot omit more than 64 inputs"
                    )));
                };
                if n < start {
                    return Some(Err(format!("'{name}' has no input '{pin}'")));
                }
                if n > 64 {
                    return Some(Err(format!(
                        "'{name}': cannot omit more than 64 inputs"
                    )));
                }
            }
            Shape::Mux => {
                if key != "K" {
                    let Some(rest) = key.strip_prefix("IN") else {
                        return Some(Err(format!("'{name}' has no input '{pin}'")));
                    };
                    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
                        return Some(Err(format!("'{name}' has no input '{pin}'")));
                    }
                    let Ok(n) = rest.parse::<usize>() else {
                        return Some(Err(format!(
                            "'{name}': cannot omit more than 64 inputs"
                        )));
                    };
                    if n > 64 {
                        return Some(Err(format!(
                            "'{name}': cannot omit more than 64 inputs"
                        )));
                    }
                }
            }
        }
        by_pin.insert(key, *ty);
    }

    // Check omitted overload-determining inputs.
    match name {
        "SEL" => {
            if let Some(&g) = by_pin.get("G")
                && g != Scalar::Bool
            {
                return Some(Err("'SEL' selector (1st arg) must be BOOL".into()));
            }
            if !by_pin.contains_key("IN0") && !by_pin.contains_key("IN1") {
                return Some(Err(
                    "'SEL': cannot infer the type of omitted input 'IN0'".into(),
                ));
            }
        }
        "MUX" => {
            if !by_pin.keys().any(|k| k.starts_with("IN")) {
                return Some(Err(
                    "'MUX': cannot infer the type of omitted input 'IN0'".into(),
                ));
            }
        }
        "SHL" | "SHR" | "ROL" | "ROR" => {
            if !by_pin.contains_key("IN") {
                return Some(Err(format!(
                    "'{name}': cannot infer the type of omitted input 'IN'"
                )));
            }
        }
        "EXPT" => {
            if !by_pin.contains_key("IN1") {
                return Some(Err(
                    "'EXPT': cannot infer the type of omitted input 'IN1'".into(),
                ));
            }
        }
        "MID" | "LEFT" | "RIGHT" | "DELETE" => {
            if !by_pin.contains_key("IN") {
                return Some(Err(format!(
                    "'{name}': cannot infer the type of omitted input 'IN'"
                )));
            }
        }
        "SUB" => {
            if let Some(&in1) = by_pin.get("IN1")
                && matches!(in1, Scalar::Date | Scalar::Tod | Scalar::Dt)
                && !by_pin.contains_key("IN2")
            {
                return Some(Err(
                    "'SUB': cannot infer the type of omitted input 'IN2'".into(),
                ));
            }
        }
        "ADD" => {
            if let Some(&in2) = by_pin.get("IN2")
                && in2 == Scalar::Time
                && !by_pin.contains_key("IN1")
            {
                return Some(Err(
                    "'ADD': cannot infer the type of omitted input 'IN1'".into(),
                ));
            }
        }
        "LIMIT" => {
            let vals: Vec<Scalar> = by_pin.values().copied().collect();
            if vals.iter().any(|&t| clock_type(t))
                && let Some(&clock) = vals.iter().find(|&&t| clock_type(t))
                && let Some(&other) = vals.iter().find(|&&t| t != clock)
            {
                let expected = ty_name(clock);
                return Some(Err(format!(
                    "'LIMIT' mixes {expected} with {}; every argument must be {expected}",
                    ty_name(other)
                )));
            }
        }
        _ => {}
    }
    Some(Ok(()))
}

/// Check if an expression code buffer represents an untyped non-negative integer literal.
pub(super) fn is_untyped_nonneg_int(code: &[u32]) -> bool {
    matches!(code, [w] if *w & check::LITERAL != 0)
}

#[derive(Clone, Copy)]
enum VarKind {
    ByteArray1D,
    OtherArray,
    Scalar(Scalar),
}

/// Diagnose invalid calls/assignments involving `STRING_TO_ARRAY_OF_BYTE`,
/// `WSTRING_TO_ARRAY_OF_BYTE`, `USTRING_TO_ARRAY_OF_BYTE`, and `ARRAY_OF_BYTE_TO_*`.
pub(super) fn diagnose_byte_array_conversions(
    source: &[u16],
    tokens: &[u32],
) -> Option<Vec<Diagnostic>> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let has_fn = rows.iter().enumerate().any(|(i, r)| {
        r[0] == lexer::IDENT
            && word(source, tokens, i).is_some_and(|w| {
                w.ends_with("_TO_ARRAY_OF_BYTE") || w.starts_with("ARRAY_OF_BYTE_TO_")
            })
    });
    if !has_fn {
        return None;
    }

    // Collect variable declarations (scalar vs 1D ARRAY OF BYTE vs other array).
    let mut vars: HashMap<String, VarKind> = HashMap::new();
    let mut i = 0;
    while i < rows.len() {
        let Some(w) = word(source, tokens, i) else {
            i += 1;
            continue;
        };
        if matches!(
            w.as_str(),
            "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_TEMP" | "VAR_GLOBAL" | "VAR_IN_OUT"
        ) {
            i += 1;
            while i < rows.len() {
                if word(source, tokens, i).as_deref() == Some("END_VAR") {
                    i += 1;
                    break;
                }
                let mut names = Vec::new();
                while i < rows.len() && rows[i][0] == lexer::IDENT {
                    if let Some(n) = word(source, tokens, i) {
                        names.push(n);
                    }
                    i += 1;
                    if word(source, tokens, i).as_deref() == Some(",") {
                        i += 1;
                    } else {
                        break;
                    }
                }
                if word(source, tokens, i).as_deref() == Some(":") {
                    i += 1;
                    let kind = parse_var_kind(source, tokens, rows, &mut i);
                    if let Some(k) = kind {
                        for n in names {
                            vars.insert(n, k);
                        }
                    }
                }
                while i < rows.len() && word(source, tokens, i).as_deref() != Some(";") {
                    if word(source, tokens, i).as_deref() == Some("END_VAR") {
                        break;
                    }
                    i += 1;
                }
                if word(source, tokens, i).as_deref() == Some(";") {
                    i += 1;
                }
            }
            continue;
        }
        i += 1;
    }

    let make_err = |at: usize, message: String| -> Vec<Diagnostic> {
        let [_, offset, end, line, column] = rows[at];
        vec![Diagnostic {
            offset,
            line,
            column,
            length: (end - offset).max(1),
            message,
        }]
    };

    for idx in 0..rows.len() {
        if rows[idx][0] != lexer::IDENT {
            continue;
        }
        let Some(fn_name) = word(source, tokens, idx) else {
            continue;
        };
        if let Some(text_kind) = fn_name.strip_suffix("_TO_ARRAY_OF_BYTE") {
            let Some(expected_scalar) = source::scalar(text_kind) else {
                continue;
            };
            if word(source, tokens, idx + 1).as_deref() != Some("(") {
                continue;
            }
            // Check LHS assignment target (`lhs := FN(...)`).
            if idx >= 2
                && word(source, tokens, idx - 1).as_deref() == Some(":=")
                && let Some(lhs) = word(source, tokens, idx - 2)
            {
                match vars.get(&lhs) {
                    Some(VarKind::ByteArray1D) => {}
                    Some(VarKind::OtherArray) => {
                        return Some(make_err(
                            idx - 2,
                            format!("{fn_name} needs a one-dimensional ARRAY OF BYTE target"),
                        ));
                    }
                    Some(VarKind::Scalar(_)) => {
                        return Some(make_err(
                            idx - 2,
                            format!("can only assign {fn_name} to a one-dimensional ARRAY OF BYTE"),
                        ));
                    }
                    None => {}
                }
            }
            let args = split_call_args(source, tokens, rows, idx + 1)?;
            if args.len() != 1 {
                return Some(make_err(
                    idx,
                    format!("{fn_name} takes one {text_kind} input"),
                ));
            }
            let (ref pin, expr_start) = args[0];
            if let Some(p) = pin
                && p != "IN"
            {
                return Some(make_err(
                    idx,
                    format!("{fn_name} takes one {text_kind} input"),
                ));
            }
            if let Some(arg_kind) = classify_simple_arg(source, tokens, rows, expr_start, &vars)
                && !matches!(arg_kind, VarKind::Scalar(s) if s == expected_scalar)
            {
                return Some(make_err(
                    expr_start,
                    format!("{fn_name} requires {text_kind}"),
                ));
            }
        } else if let Some(text_kind) = fn_name.strip_prefix("ARRAY_OF_BYTE_TO_") {
            if source::scalar(text_kind).is_none() {
                continue;
            }
            if word(source, tokens, idx + 1).as_deref() != Some("(") {
                continue;
            }
            let args = split_call_args(source, tokens, rows, idx + 1)?;
            if args.len() != 1 {
                return Some(make_err(
                    idx,
                    format!("{fn_name} takes one ARRAY OF BYTE input"),
                ));
            }
            let (ref pin, expr_start) = args[0];
            if let Some(p) = pin
                && p != "IN"
            {
                return Some(make_err(
                    idx,
                    format!("{fn_name} takes one ARRAY OF BYTE input"),
                ));
            }
            if let Some(arg_kind) = classify_simple_arg(source, tokens, rows, expr_start, &vars)
                && !matches!(arg_kind, VarKind::ByteArray1D)
            {
                return Some(make_err(
                    expr_start,
                    format!("{fn_name} requires a one-dimensional ARRAY OF BYTE"),
                ));
            }
        }
    }
    None
}

fn parse_var_kind(
    source: &[u16],
    tokens: &[u32],
    rows: &[[u32; STRIDE]],
    i: &mut usize,
) -> Option<VarKind> {
    let w = word(source, tokens, *i)?;
    if w == "ARRAY" {
        *i += 1;
        let mut dims = 1usize;
        if word(source, tokens, *i).as_deref() == Some("[") {
            *i += 1;
            while *i < rows.len() && word(source, tokens, *i).as_deref() != Some("]") {
                if word(source, tokens, *i).as_deref() == Some(",") {
                    dims += 1;
                }
                *i += 1;
            }
            if word(source, tokens, *i).as_deref() == Some("]") {
                *i += 1;
            }
        }
        if word(source, tokens, *i).as_deref() == Some("OF") {
            *i += 1;
        }
        let elem = word(source, tokens, *i).unwrap_or_default();
        return Some(if dims == 1 && elem == "BYTE" {
            VarKind::ByteArray1D
        } else {
            VarKind::OtherArray
        });
    }
    source::scalar(&w).map(VarKind::Scalar)
}

fn split_call_args(
    source: &[u16],
    tokens: &[u32],
    rows: &[[u32; STRIDE]],
    open_paren: usize,
) -> Option<Vec<(Option<String>, usize)>> {
    let mut i = open_paren + 1;
    if word(source, tokens, i).as_deref() == Some(")") {
        return Some(Vec::new());
    }
    let mut args = Vec::new();
    let mut depth = 0usize;
    let mut start = i;
    while i < rows.len() {
        let w = word(source, tokens, i)?;
        if w == "(" || w == "[" {
            depth += 1;
        } else if w == ")" || w == "]" {
            if depth == 0 && w == ")" {
                args.push(parse_one_arg(source, tokens, start));
                return Some(args);
            }
            depth = depth.saturating_sub(1);
        } else if w == "," && depth == 0 {
            args.push(parse_one_arg(source, tokens, start));
            start = i + 1;
        }
        i += 1;
    }
    None
}

fn parse_one_arg(source: &[u16], tokens: &[u32], start: usize) -> (Option<String>, usize) {
    if word(source, tokens, start + 1).as_deref() == Some(":=")
        && let Some(pin) = word(source, tokens, start)
    {
        return (Some(pin), start + 2);
    }
    (None, start)
}

fn classify_simple_arg(
    source: &[u16],
    tokens: &[u32],
    rows: &[[u32; STRIDE]],
    at: usize,
    vars: &HashMap<String, VarKind>,
) -> Option<VarKind> {
    let &[kind, _, _, _, _] = rows.get(at)?;
    match kind {
        lexer::STR => source::quoted(source, tokens, at).map(|(s, _)| VarKind::Scalar(s)),
        lexer::NUM => Some(VarKind::Scalar(Scalar::Int)),
        lexer::IDENT => word(source, tokens, at).and_then(|w| vars.get(&w).copied()),
        _ => None,
    }
}
