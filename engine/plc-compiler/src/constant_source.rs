//! Resolve integer constants before aggregate dimensions are laid out.
//! Keep the declared cells for the watch API. The source image marks
//! them read-only, including external references to global constants.
use crate::{
    Scalar,
    check::literals::integer_fits,
    constants,
    incremental::MAX_DOCUMENT,
    lexer::{self, STRIDE},
    source,
    source_build::word,
};
use std::collections::HashMap;

const PREFIX: &str = "OIP_CONST_";

struct Constant {
    ty: Scalar,
    value: Option<i128>,
    literal: String,
    owner: usize,
    declared: usize,
    aggregate: bool,
}

impl Constant {
    fn visible(&self, scope: usize, at: usize) -> bool {
        self.declared < at && (self.owner == 0 || self.owner == scope)
    }
}

struct Expression<'a> {
    words: &'a [String],
    first: usize,
    scope: usize,
    symbols: &'a HashMap<String, Constant>,
    at: usize,
    code: Vec<u32>,
}

impl Expression<'_> {
    fn expr(&mut self, min: u8, depth: usize) -> Option<()> {
        if depth > 48 {
            return None;
        }
        let key = self.words.get(self.at)?;
        self.at += 1;
        match key.as_str() {
            "-" | "+" => {
                self.expr(3, depth + 1)?;
                self.code.push(if key == "-" { 4 } else { 3 });
            }
            "(" => {
                self.expr(1, depth + 1)?;
                if self.words.get(self.at)? != ")" {
                    return None;
                }
                self.at += 1;
            }
            _ => {
                let (ty, n) = if let Some(c) = self.symbols.get(key) {
                    if !c.visible(self.scope, self.first) {
                        return None;
                    }
                    (c.ty, c.value?)
                } else if let Some((ty, _)) = crate::source_body::numeric::typed(key) {
                    (ty, crate::source_body::numeric::case_label(key, false)?)
                } else {
                    (Scalar::Dint, i128::from(source::whole(key)?))
                };
                let abs = n.unsigned_abs();
                self.code.extend([
                    0,
                    ty as u32,
                    u32::from(n < 0),
                    abs as u32,
                    (abs >> 32) as u32,
                ]);
            }
        }
        while let Some(op) = self.words.get(self.at) {
            let (prec, code) = match op.as_str() {
                "+" => (1, 5),
                "-" => (1, 6),
                "*" => (2, 7),
                "/" => (2, 8),
                "MOD" => (2, 9),
                _ => break,
            };
            if prec < min {
                break;
            }
            self.at += 1;
            self.expr(prec + 1, depth + 1)?;
            self.code.push(code);
        }
        Some(())
    }
}

fn fold(
    words: &[String],
    first: usize,
    scope: usize,
    symbols: &HashMap<String, Constant>,
) -> Option<i128> {
    let mut e = Expression {
        words,
        first,
        scope,
        symbols,
        at: 0,
        code: vec![0],
    };
    e.expr(1, 0)?;
    if e.at != words.len() {
        return None;
    }
    let result = constants::plan(&e.code);
    let &[1, sign, lo, hi] = result.as_slice() else {
        return None;
    };
    let n = i128::from(lo) + (i128::from(hi) << 32);
    Some(if sign == 0 { n } else { -n })
}

/// Whether the word at `i` is the construct it spells. All of these are variable names too.
fn construct(src: &[u16], rows: &[[u32; STRIDE]], words: &[String], i: usize) -> bool {
    match words[i].as_str() {
        "LADDER" | "FBD" => lexer::opens_sheet(src, rows, i),
        "REF" => words.get(i + 1).is_some_and(|w| w == "("),
        "METHOD" | "INTERFACE" | "EXTENDS" | "REF_TO" => {
            rows.get(i + 1)
                .is_some_and(|r| matches!(r[0], lexer::IDENT | lexer::KW))
                && !lexer::before_operator(src, rows, i)
        }
        _ => true,
    }
}

// A CONSTANT external can borrow a writable global for read access in
// one POU. The qualifier cannot be folded to the initial value, as a
// different POU can write the same cell before it is read.
fn external_reads(src: &[u16], rows: &[[u32; STRIDE]], words: &[String]) -> Option<Vec<u16>> {
    if words.iter().enumerate().any(|(i, w)| {
        w.starts_with(PREFIX)
            || matches!(
                w.as_str(),
                "VAR_IN_OUT" | "REF" | "REF_TO" | "VAR_ACCESS" | "LADDER" | "FBD"
            ) && construct(src, rows, words, i)
    }) {
        return None;
    }
    let mut out = src.to_vec();
    let mut scopes = vec![std::collections::HashSet::new()];
    let mut i = 0;
    while i + 1 < words.len() {
        let key = words[i].as_str();
        if key == "CONSTANT" {
            out[rows[i][1] as usize..rows[i][2] as usize].fill(b' ' as u16);
            i += 1;
            let first = i;
            while words.get(i)? != "END_VAR" {
                if rows.get(i)?[0] != lexer::IDENT {
                    return None;
                }
                if !scopes.last_mut()?.insert(&words[i]) {
                    return None;
                }
                i += 1;
                if words.get(i)? == "," {
                    i += 1;
                    if words.get(i)? == "END_VAR" {
                        return None;
                    }
                    continue;
                }
                if words.get(i)? != ":"
                    || source::scalar(words.get(i + 1)?).is_none()
                    || words.get(i + 2)? != ";"
                {
                    return None;
                }
                i += 3;
            }
            if first == i {
                return None;
            }
        } else if matches!(
            key,
            "FUNCTION" | "FUNCTION_BLOCK" | "CLASS" | "METHOD" | "PROPERTY_GET" | "PROPERTY_SET"
        ) {
            if scopes.len() > 32 {
                return None;
            }
            scopes.push(std::collections::HashSet::new());
        } else if matches!(
            key,
            "END_FUNCTION" | "END_FUNCTION_BLOCK" | "END_METHOD" | "END_CLASS" | "END_PROPERTY"
        ) {
            scopes.pop()?;
        } else if key == "END_PROGRAM" {
            scopes.last_mut()?.clear();
        } else if scopes.iter().any(|frame| frame.contains(&words[i]))
            && (matches!(words[i + 1].as_str(), ":=" | "." | "[") || i > 0 && words[i - 1] == "=>")
        {
            return None;
        }
        i += 1;
    }
    Some(out)
}

/// The text with its constants resolved, and where each part of it stood: a position in the text
/// and the same position in `src`, one pair after each replaced name or expression.
pub(crate) fn expand(src: &[u16], tokens: &[u32]) -> Option<(Vec<u16>, Vec<(u32, u32)>)> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let words = (0..rows.len())
        .map(|i| word(src, tokens, i))
        .collect::<Option<Vec<_>>>()?;
    if words.first()?.as_str() != "CONSTANT"
        && words
            .windows(2)
            .all(|w| w[1] != "CONSTANT" || w[0] == "VAR_EXTERNAL")
    {
        return Some((external_reads(src, rows, &words)?, Vec::new()));
    }
    let mut symbols = HashMap::<String, Constant>::new();
    let mut edited = Vec::new();
    let mut declarations = std::collections::HashSet::new();
    let mut scope = 1usize;
    let mut scopes = vec![scope; rows.len()];
    // The address pass enforces read-only bindings for outer constants.
    // A function must not see a constant from its caller's local scope.
    let references =
        (0..words.len()).any(|i| words[i] == "REF_TO" && construct(src, rows, &words, i));
    let mut function = false;
    let config = words
        .iter()
        .position(|w| w == "CONFIGURATION")
        .unwrap_or(words.len());
    let mut i = 0;
    while i + 1 < rows.len() {
        let key = words[i].as_str();
        match key {
            "FUNCTION" if !function && scope == 1 && (!references || symbols.is_empty()) => {
                scope = i + 2;
                function = true;
            }
            "END_FUNCTION" if function => {
                function = false;
                scope = 1;
            }
            "FUNCTION" | "END_FUNCTION" => return None,
            "REF" if !references && construct(src, rows, &words, i) => return None,
            "CONSTANT"
                if references && (function || scope != 1 || i == 0 || words[i - 1] != "VAR") =>
            {
                return None;
            }
            _ => {}
        }
        if key.starts_with(PREFIX)
            || matches!(
                key,
                "VAR_IN_OUT" | "METHOD" | "LADDER" | "FBD" | "EXTENDS" | "INTERFACE"
            ) && construct(src, rows, &words, i)
        {
            if key == "VAR_IN_OUT" && words.iter().any(|w| w == "CONSTANT") {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "cannot pass CONSTANT to VAR_IN_OUT".into()
                });
            }
            return None;
        }
        // A named type can reference globals, never a POU's local constants.
        if key == "TYPE" {
            scope = 0;
        } else if matches!(key, "FUNCTION_BLOCK" | "PROGRAM") {
            scope = i + 2;
        }
        if matches!(key, "END_FUNCTION_BLOCK" | "END_PROGRAM" | "END_TYPE") {
            scope = 1;
        }
        scopes[i] = scope;
        if key != "CONSTANT" {
            i += 1;
            continue;
        }
        let mut qualifier = i.checked_sub(1)?;
        if matches!(words[qualifier].as_str(), "RETAIN" | "NON_RETAIN") {
            qualifier = qualifier.checked_sub(1)?;
        }
        let section = words[qualifier].as_str();
        if function && section != "VAR_EXTERNAL" {
            return None;
        }
        let owner = match section {
            "VAR_GLOBAL" => 0,
            "VAR" | "VAR_EXTERNAL" => scope,
            _ => return None,
        };
        edited.push((i, i + 1, String::new()));
        i += 1;
        let start = i;
        while words.get(i)? != "END_VAR" {
            if rows[i][0] != lexer::IDENT
                || words.get(i + 1)? != ":"
                || words[i].starts_with(PREFIX)
            {
                return None;
            }
            let name = &words[i];
            declarations.insert(i);
            scopes[i] = scope;
            if words.get(i + 2).map(String::as_str) == Some("ARRAY") && section != "VAR_EXTERNAL" {
                let end = i + 3 + words.get(i + 3..)?.iter().position(|s| s == ";")?;
                if !words[i + 3..end].iter().any(|s| s == ":=") {
                    return None;
                }
                if symbols
                    .insert(
                        name.clone(),
                        Constant {
                            owner,
                            ty: Scalar::Int,
                            value: None,
                            literal: String::new(),
                            declared: i,
                            aggregate: true,
                        },
                    )
                    .is_some()
                {
                    return None;
                }
                i = end + 1;
                continue;
            }
            let Some(ty) = source::scalar(words.get(i + 2)?) else {
                if section == "VAR_GLOBAL" && words.iter().any(|w| w == "CONFIGURATION") {
                    crate::diagnostics::record_tok(tokens, i, true, || {
                        format!("'{}' is read-only", words[i])
                    });
                }
                return None;
            };
            if !(ty.number() || ty.bits() || ty == Scalar::Bool) {
                return None;
            }
            if section == "VAR_EXTERNAL" {
                let global = symbols.get(name)?;
                if global.owner != 0 || ty != global.ty || words.get(i + 3)? != ";" {
                    return None;
                }
                i += 4;
                continue;
            }
            if words.get(i + 3)? != ":=" {
                return None;
            }
            let first = i + 4;
            let end = first + words.get(first..)?.iter().position(|s| s == ";")?;
            // The normal declaration reader validates and rounds floating
            // literals. Never expose them as integer dimensions or indices.
            let (value, text) = if ty.real() {
                match &words[first..end] {
                    [literal] if source::number(literal).is_some() => (None, literal.clone()),
                    [sign, literal]
                        if matches!(sign.as_str(), "+" | "-")
                            && source::number(literal).is_some() =>
                    {
                        (None, format!("{sign}{literal}"))
                    }
                    [atom] => {
                        let symbol = symbols.get(atom)?;
                        if symbol.ty != ty || !symbol.visible(owner, first) {
                            return None;
                        }
                        (None, symbol.literal.clone())
                    }
                    _ => return None,
                }
            } else if ty == Scalar::Bool {
                let [atom] = &words[first..end] else {
                    return None;
                };
                let n = match atom.as_str() {
                    "TRUE" | "1" => 1,
                    "FALSE" | "0" => 0,
                    _ => {
                        let symbol = symbols.get(atom)?;
                        if symbol.ty != Scalar::Bool || !symbol.visible(owner, first) {
                            return None;
                        }
                        symbol.value?
                    }
                };
                (Some(n), if n == 0 { "FALSE" } else { "TRUE" }.to_owned())
            } else {
                let n = fold(&words[first..end], first, owner, &symbols)?;
                if !integer_fits(n, ty) {
                    return None;
                }
                (Some(n), n.to_string())
            };
            if symbols
                .insert(
                    name.clone(),
                    Constant {
                        owner,
                        ty,
                        value,
                        literal: text.clone(),
                        declared: i,
                        aggregate: false,
                    },
                )
                .is_some()
            {
                return None;
            }
            edited.push((first, end, text));
            i = end + 1;
        }
        if start == i {
            return None;
        }
        i += 1;
    }
    // Fold complete index expressions, never a partial reference. A variable
    // subscript stays available to the ordinary aggregate pass.
    let mut cursor = 0;
    let mut out = Vec::new();
    let mut origins = Vec::new();
    let mut edits = edited.into_iter().peekable();
    let mut i = 0;
    while i + 1 < rows.len() {
        let key = words[i].as_str();
        let mut end = i + 1;
        // STRING and WSTRING capacities resolve against globals, including
        // when the string is an array element inside a POU.
        let capacity = i >= 2
            && matches!(words[i - 2].as_str(), "STRING" | "WSTRING" | "USTRING")
            && matches!(words[i - 1].as_str(), "[" | "(");
        let replacement = if edits.peek().is_some_and(|e| e.0 == i) {
            let (_, to, text) = edits.next()?;
            end = to;
            text
        } else if i >= 4
            && words[i - 3] == ":"
            && words[i - 1] == ":="
            && words[i + 1] == ";"
            && let Some(symbol) = symbols.get(key)
            && symbol.visible(scopes[i], i)
            && source::scalar(&words[i - 2]) == Some(symbol.ty)
        {
            symbol.literal.clone()
        } else if scopes[i] == 0 && i >= 2 && words[i - 1] == ":=" {
            let stop = i + words[i..]
                .iter()
                .take(128)
                .position(|s| s == ";" || s == "END_TYPE")?;
            let section = &words[i..stop];
            if !section.iter().any(|s| symbols.contains_key(s)) {
                i += 1;
                continue;
            }
            end = stop;
            fold(section, i, scopes[i], &symbols)?.to_string()
        } else if capacity || i > 0 && matches!(words[i - 1].as_str(), "[" | "..") {
            let parens = capacity && words[i - 1] == "(";
            let stop = i + words[i..].iter().take(128).position(|s| {
                if parens {
                    s == ")"
                } else if scopes[i] == 0 && words[i - 1] == ".." {
                    matches!(s.as_str(), "]" | ")" | ",")
                } else {
                    matches!(s.as_str(), "]" | ".." | ",")
                }
            })?;
            let section = &words[i..stop];
            if section.iter().any(|s| symbols.contains_key(s)) {
                end = stop;
                let scope = if capacity { 0 } else { scopes[i] };
                fold(section, i, scope, &symbols)?.to_string()
            } else {
                i += 1;
                continue;
            }
        } else if let Some(symbol) = symbols.get(key) {
            if i >= config && !declarations.contains(&i) {
                crate::diagnostics::record_tok(tokens, i, true, || {
                    format!("'{}' is read-only", words[i])
                });
                return None;
            }
            if rows[i][0] != lexer::IDENT
                || (!declarations.contains(&i) && !symbol.visible(scopes[i], i))
            {
                return None;
            }
            let prev = words.get(i.checked_sub(1)?)?.as_str();
            if !declarations.contains(&i) {
                if symbol.aggregate {
                    if matches!(words[i + 1].as_str(), ":=" | ":" | "(" | "." | "^" | "AT")
                        || matches!(
                            prev,
                            "=>" | "."
                                | "FOR"
                                | "VAR"
                                | "VAR_INPUT"
                                | "VAR_OUTPUT"
                                | "VAR_EXTERNAL"
                                | "VAR_GLOBAL"
                        )
                    {
                        return None;
                    }
                    if words[i + 1] == "[" {
                        let close = i + 2 + words.get(i + 2..)?.iter().position(|s| s == "]")?;
                        if words.get(close + 1).map(String::as_str) == Some(":=") {
                            return None;
                        }
                    }
                } else if matches!(words[i + 1].as_str(), ":=" | ":" | "(" | "." | "^" | "AT")
                    || matches!(
                        prev,
                        "=>" | "."
                            | "FOR"
                            | "VAR"
                            | "VAR_INPUT"
                            | "VAR_OUTPUT"
                            | "VAR_EXTERNAL"
                            | "VAR_GLOBAL"
                    )
                {
                    return None;
                }
            }
            if matches!(prev, "TO" | "BY") {
                symbol.value?.to_string()
            } else {
                let raw =
                    String::from_utf16(&src[rows[i][1] as usize..rows[i][2] as usize]).ok()?;
                format!("{PREFIX}{raw}")
            }
        } else {
            i += 1;
            continue;
        };
        if end <= i || end > rows.len() {
            return None;
        }
        out.extend_from_slice(src.get(cursor..rows[i][1] as usize)?);
        out.extend(replacement.encode_utf16());
        if out.len() > MAX_DOCUMENT {
            return None;
        }
        cursor = rows[end - 1][2] as usize;
        origins.push((out.len() as u32, cursor as u32));
        i = end;
    }
    out.extend_from_slice(src.get(cursor..)?);
    (!function && edits.next().is_none() && out.len() <= MAX_DOCUMENT).then_some((out, origins))
}

#[cfg(test)]
mod tests {
    #[test]
    fn external_qualifiers_borrow_live_globals_but_forbid_writes_in_their_scope() {
        let program = "VAR_GLOBAL x:INT:=4; END_VAR
        FUNCTION ReadNow:INT VAR_EXTERNAL CONSTANT x:INT; END_VAR ReadNow:=x; END_FUNCTION
        VAR y:INT; END_VAR x:=x+1; y:=ReadNow();";
        assert!(direct(program));
        assert!(!direct(&program.replace("ReadNow:=x", "x:=1; ReadNow:=x")));
        assert!(!direct(
            &program.replace("CONSTANT x:INT", "CONSTANT x:DINT")
        ));
        assert!(!direct(
            &program.replace("CONSTANT x:INT", "CONSTANT x:INT:=0")
        ));
    }

    fn direct(src: &str) -> bool {
        crate::Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .is_some()
    }

    #[test]
    fn named_bounds_and_external_constants() {
        assert!(direct(
            "VAR CONSTANT n : INT := 4; last : INT := n - 1; END_VAR
            VAR a : ARRAY[0..last] OF INT; x : INT; END_VAR
            a[n-1] := 4; x := a[3];"
        ));
        assert!(direct(
            "VAR_GLOBAL CONSTANT n : INT := 4; END_VAR
            VAR_EXTERNAL CONSTANT n : INT; END_VAR VAR a : INT; END_VAR a := n;"
        ));
    }

    #[test]
    fn string_capacities_require_global_constants() {
        for ty in [
            "STRING",
            "WSTRING",
            "ARRAY[1..2] OF STRING",
            "ARRAY[1..2] OF WSTRING",
        ] {
            for size in ["(k)", "[k]", "[k * 2]", "(k + 1)"] {
                let decl = format!("VAR text : {ty}{size}; END_VAR");
                let local = format!("VAR CONSTANT k : INT := 2; END_VAR {decl}");
                let global = format!("VAR_GLOBAL CONSTANT k : INT := 2; END_VAR {decl}");
                assert!(!direct(&local), "{local}");
                assert!(!direct(&format!(
                    "FUNCTION_BLOCK F {local} END_FUNCTION_BLOCK VAR fb1:F; END_VAR"
                )));
                assert!(direct(&global), "{global}");
            }
        }
    }

    #[test]
    fn declaration_bounds_use_only_preceding_constants_in_scope() {
        assert!(direct(
            "VAR_GLOBAL CONSTANT m : INT := 2; END_VAR
            TYPE Row : ARRAY[1..m] OF INT; END_TYPE VAR r : Row; END_VAR"
        ));
        for src in [
            "TYPE Row : ARRAY[1..M] OF INT; END_TYPE VAR CONSTANT M : INT := 2; END_VAR VAR r : Row; END_VAR",
            "VAR r : ARRAY[1..2 * m] OF INT; END_VAR VAR CONSTANT M : INT := 2; END_VAR",
            "VAR CONSTANT m : INT := 2; END_VAR TYPE Row : ARRAY[1..m] OF INT; END_TYPE VAR r : Row; END_VAR",
        ] {
            assert!(!direct(src), "{src}");
        }
    }

    #[test]
    fn function_references_cannot_capture_program_constants() {
        let function =
            "FUNCTION ReadIt:INT VAR_INPUT p:REF_TO INT; END_VAR ReadIt:=p^; END_FUNCTION";
        let variables = "VAR CONSTANT fixed:INT:=2; END_VAR VAR n:INT; END_VAR";
        assert!(direct(&format!(
            "{function} {variables} n:=ReadIt(REF(n));"
        )));
        for bad in [
            format!("{function} {variables} n:=ReadIt(REF(fixed));"),
            format!("{variables} {function} n:=ReadIt(REF(n));"),
            format!(
                "{} {variables} n:=ReadIt(REF(n));",
                function.replace(
                    "ReadIt:=p^",
                    "VAR CONSTANT local:INT:=1; END_VAR ReadIt:=p^+local"
                )
            ),
        ] {
            assert!(!direct(&bad), "{bad}");
        }
    }

    #[test]
    fn constants_cannot_be_written_or_taken_by_reference() {
        for tail in [
            "n := 3;",
            "VAR p : REF_TO INT; END_VAR p := REF(n);",
            "VAR CONSTANT c : INT := n / 0; END_VAR",
            "VAR CONSTANT too : SINT := n * 100; END_VAR",
            "VAR OIP_CONST_n : INT; END_VAR",
        ] {
            assert!(
                !direct(&format!("VAR CONSTANT n : INT := 4; END_VAR {tail}")),
                "{tail}"
            );
        }
    }
}
