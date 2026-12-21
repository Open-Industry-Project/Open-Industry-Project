//! Diagnostics for SFC charts, FBD blocks, and graphical function boxes.
use crate::{
    diagnostics::Diagnostic,
    lexer::{self, STRIDE},
    source::duration,
    source_build::word,
};
use std::collections::{HashMap, HashSet};

fn make_err(rows: &[[u32; STRIDE]], at: usize, message: String) -> Vec<Diagnostic> {
    let idx = at.min(rows.len().saturating_sub(1));
    let [_, offset, end, line, column] = rows[idx];
    vec![Diagnostic {
        offset,
        line,
        column,
        length: (end - offset).max(1),
        message,
    }]
}

fn spelling(source: &[u16], rows: &[[u32; STRIDE]], at: usize) -> String {
    let [_, start, end, _, _] = rows[at];
    String::from_utf16_lossy(&source[start as usize..end as usize])
}

/// Diagnose invalid SFC charts before general statement passes run.
pub(super) fn diagnose_sfc(source: &[u16], tokens: &[u32]) -> Option<Vec<Diagnostic>> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let has_sfc = rows.iter().enumerate().any(|(i, r)| {
        r[0] == lexer::IDENT
            && word(source, tokens, i).is_some_and(|w| {
                matches!(w.as_str(), "INITIAL_STEP" | "STEP" | "TRANSITION" | "ACTION")
            })
    });
    if !has_sfc {
        return None;
    }

    // Check SFC inside a FUNCTION.
    let mut in_function = false;
    for i in 0..rows.len() {
        let Some(w) = word(source, tokens, i) else {
            continue;
        };
        if w == "FUNCTION" {
            in_function = true;
        } else if w == "END_FUNCTION" {
            in_function = false;
        } else if in_function
            && matches!(w.as_str(), "INITIAL_STEP" | "STEP" | "TRANSITION" | "ACTION")
            && rows.get(i + 1).is_some_and(|r| r[0] == lexer::IDENT)
        {
            return Some(make_err(
                rows,
                i,
                "SFC is only allowed in a PROGRAM or FUNCTION_BLOCK".into(),
            ));
        }
    }

    // Collect steps, actions, transitions and validate syntax + semantics.
    let mut steps: HashSet<String> = HashSet::new();
    let mut has_initial = false;
    let mut first_step_tok: Option<usize> = None;
    let mut actions: HashSet<String> = HashSet::new();
    let mut action_refs: Vec<(usize, String)> = Vec::new();
    let mut transition_step_refs: Vec<(usize, String)> = Vec::new();
    let mut inner_guards: Vec<(usize, usize)> = Vec::new();
    let mut action_bodies: Vec<(usize, usize)> = Vec::new();

    let mut i = 0;
    while i < rows.len() {
        let Some(w) = word(source, tokens, i) else {
            i += 1;
            continue;
        };
        if (w == "INITIAL_STEP" || w == "STEP")
            && rows.get(i + 1).is_some_and(|r| r[0] == lexer::IDENT)
            && word(source, tokens, i + 2).as_deref() == Some(":")
        {
            let name_tok = i + 1;
            let step_key = word(source, tokens, name_tok)?;
            let step_raw = spelling(source, rows, name_tok);
            if first_step_tok.is_none() {
                first_step_tok = Some(i);
            }
            if w == "INITIAL_STEP" {
                has_initial = true;
            }
            if !steps.insert(step_key) {
                return Some(make_err(
                    rows,
                    name_tok,
                    format!("duplicate SFC step '{step_raw}'"),
                ));
            }
            // Scan action links until END_STEP.
            i += 3;
            let mut step_actions: HashSet<String> = HashSet::new();
            while i < rows.len() && word(source, tokens, i).as_deref() != Some("END_STEP") {
                if rows[i][0] == lexer::IDENT && word(source, tokens, i + 1).as_deref() == Some("(")
                {
                    let act_tok = i;
                    let act_key = word(source, tokens, act_tok)?;
                    let act_raw = spelling(source, rows, act_tok);
                    if !step_actions.insert(act_key.clone()) {
                        return Some(make_err(
                            rows,
                            act_tok,
                            format!("action '{act_raw}' is linked twice in step '{step_raw}'"),
                        ));
                    }
                    action_refs.push((act_tok, act_key));
                    let q_tok = i + 2;
                    let qual = word(source, tokens, q_tok).unwrap_or_default();
                    let timed = matches!(qual.as_str(), "L" | "D" | "SD" | "DS" | "SL");
                    let untimed = matches!(qual.as_str(), "N" | "R" | "S" | "P" | "P1" | "P0");
                    if !timed && !untimed {
                        return Some(make_err(
                            rows,
                            q_tok,
                            format!("unknown SFC action qualifier '{}'", spelling(source, rows, q_tok)),
                        ));
                    }
                    let after_q = q_tok + 1;
                    if timed {
                        if word(source, tokens, after_q).as_deref() != Some(",") {
                            return Some(make_err(
                                rows,
                                after_q,
                                format!("qualifier '{qual}' requires a TIME duration"),
                            ));
                        }
                        let dur_tok = after_q + 1;
                        let dur_raw = word(source, tokens, dur_tok).unwrap_or_default();
                        if rows.get(dur_tok).is_none_or(|r| r[0] != lexer::NUM)
                            || !(dur_raw.starts_with("T#") || dur_raw.starts_with("TIME#"))
                        {
                            return Some(make_err(
                                rows,
                                dur_tok,
                                format!("qualifier '{qual}' requires a TIME duration"),
                            ));
                        }
                        if let Some(ms) = duration(&dur_raw) {
                            if ms < 0.0 {
                                return Some(make_err(
                                    rows,
                                    dur_tok,
                                    "SFC action duration must be non-negative".into(),
                                ));
                            }
                        } else {
                            return Some(make_err(
                                rows,
                                dur_tok,
                                format!("qualifier '{qual}' requires a TIME duration"),
                            ));
                        }
                        i = dur_tok + 1;
                    } else {
                        if word(source, tokens, after_q).as_deref() != Some(")") {
                            return Some(make_err(
                                rows,
                                after_q,
                                format!("expected ')' after qualifier '{qual}'"),
                            ));
                        }
                        i = after_q + 1;
                    }
                    while i < rows.len()
                        && word(source, tokens, i).as_deref() != Some(";")
                        && word(source, tokens, i).as_deref() != Some("END_STEP")
                    {
                        i += 1;
                    }
                    if word(source, tokens, i).as_deref() == Some(";") {
                        i += 1;
                    }
                    continue;
                }
                i += 1;
            }
            if word(source, tokens, i).as_deref() == Some("END_STEP") {
                i += 1;
            }
            continue;
        }

        if w == "ACTION"
            && rows.get(i + 1).is_some_and(|r| r[0] == lexer::IDENT)
            && word(source, tokens, i + 2).as_deref() == Some(":")
        {
            let act_key = word(source, tokens, i + 1)?;
            actions.insert(act_key);
            let body_start = i + 3;
            let mut j = body_start;
            while j < rows.len() && word(source, tokens, j).as_deref() != Some("END_ACTION") {
                j += 1;
            }
            action_bodies.push((body_start, j));
            i = if j < rows.len() { j + 1 } else { j };
            continue;
        }

        if w == "TRANSITION" {
            let mut j = i + 1;
            // Optional transition name or priority before FROM.
            while j < rows.len()
                && word(source, tokens, j).as_deref() != Some("FROM")
                && word(source, tokens, j).as_deref() != Some("END_TRANSITION")
            {
                j += 1;
            }
            if word(source, tokens, j).as_deref() != Some("FROM") {
                i += 1;
                continue;
            }
            j += 1;
            match parse_endpoints(source, tokens, rows, &mut j, &mut transition_step_refs) {
                Ok(()) => {}
                Err(err) => return Some(err),
            }
            if word(source, tokens, j).as_deref() != Some("TO") {
                return Some(make_err(rows, j, "expected TO in TRANSITION".into()));
            }
            j += 1;
            match parse_endpoints(source, tokens, rows, &mut j, &mut transition_step_refs) {
                Ok(()) => {}
                Err(err) => return Some(err),
            }
            if word(source, tokens, j).as_deref() != Some(":=") {
                return Some(make_err(rows, j, "expected ':=' in TRANSITION".into()));
            }
            j += 1;
            let guard_start = j;
            while j < rows.len()
                && word(source, tokens, j).as_deref() != Some(";")
                && word(source, tokens, j).as_deref() != Some("END_TRANSITION")
            {
                j += 1;
            }
            let guard_end = j;
            inner_guards.push((guard_start, guard_end));
            if word(source, tokens, j).as_deref() == Some(";") {
                j += 1;
            }
            if word(source, tokens, j).as_deref() != Some("END_TRANSITION") {
                return Some(make_err(rows, j, "expected END_TRANSITION".into()));
            }
            // Check single-token non-BOOL literal guards like `:= 42;`.
            if guard_end == guard_start + 1 && rows[guard_start][0] == lexer::NUM {
                return Some(make_err(
                    rows,
                    guard_start,
                    "SFC transition condition must be BOOL".into(),
                ));
            }
            i = j + 1;
            continue;
        }

        i += 1;
    }

    if let Some(tok) = first_step_tok
        && !has_initial
    {
        return Some(make_err(
            rows,
            tok,
            "an SFC needs at least one INITIAL_STEP".into(),
        ));
    }

    for (tok, act_key) in action_refs {
        if !actions.contains(&act_key) {
            return Some(make_err(
                rows,
                tok,
                format!("unknown SFC action '{}'", spelling(source, rows, tok)),
            ));
        }
    }

    for (tok, step_key) in transition_step_refs {
        if !steps.contains(&step_key) {
            return Some(make_err(
                rows,
                tok,
                format!("unknown SFC step '{}'", spelling(source, rows, tok)),
            ));
        }
    }

    // Protect Step.X and Step.T from assignment or output pin binding inside actions.
    for &(start, end) in &action_bodies {
        let mut j = start;
        while j + 2 < end {
            if rows[j][0] == lexer::IDENT
                && word(source, tokens, j + 1).as_deref() == Some(".")
                && rows[j + 2][0] == lexer::IDENT
                && let Some(step_key) = word(source, tokens, j)
                && steps.contains(&step_key)
                && let Some(field) = word(source, tokens, j + 2)
                && matches!(field.as_str(), "X" | "T")
            {
                let assigned = word(source, tokens, j + 3).as_deref() == Some(":=");
                let out_bound = j > start && word(source, tokens, j - 1).as_deref() == Some("=>");
                if assigned || out_bound {
                    return Some(make_err(
                        rows,
                        j,
                        format!(
                            "SFC step flag '{}.{field}' is read-only",
                            spelling(source, rows, j)
                        ),
                    ));
                }
            }
            j += 1;
        }
    }

    // Check for undeclared variables in SFC transition guards and action bodies at original offsets.
    let mut declared_vars: HashSet<String> = HashSet::new();
    let mut vi = 0usize;
    while vi < rows.len() {
        if matches!(
            word(source, tokens, vi).as_deref(),
            Some("VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP" | "VAR_GLOBAL" | "VAR_EXTERNAL")
        ) {
            vi += 1;
            while vi < rows.len() && word(source, tokens, vi).as_deref() != Some("END_VAR") {
                if rows[vi][0] == lexer::IDENT
                    && matches!(word(source, tokens, vi + 1).as_deref(), Some(":" | "," | "AT"))
                {
                    let mut k = vi;
                    while k < rows.len() && rows[k][0] == lexer::IDENT {
                        if let Some(n) = word(source, tokens, k) {
                            declared_vars.insert(n);
                        }
                        k += 1;
                        if word(source, tokens, k).as_deref() == Some(",") {
                            k += 1;
                        } else {
                            break;
                        }
                    }
                    while k < rows.len()
                        && !matches!(word(source, tokens, k).as_deref(), Some(";" | "END_VAR"))
                    {
                        k += 1;
                    }
                    vi = k + usize::from(word(source, tokens, k).as_deref() == Some(";"));
                    continue;
                }
                vi += 1;
            }
        }
        vi += 1;
    }
    if !declared_vars.is_empty() {
        for (start, end) in inner_guards.iter().chain(&action_bodies) {
            for j in *start..*end {
                if rows[j][0] != lexer::IDENT {
                    continue;
                }
                if j > *start && matches!(word(source, tokens, j - 1).as_deref(), Some("." | "#")) {
                    continue;
                }
                if matches!(word(source, tokens, j + 1).as_deref(), Some("(" | ":="))
                    && j > *start
                    && matches!(word(source, tokens, j - 1).as_deref(), Some("(" | ","))
                {
                    continue;
                }
                if word(source, tokens, j + 1).as_deref() == Some("(") {
                    continue;
                }
                if let Some(key) = word(source, tokens, j)
                    && !declared_vars.contains(&key)
                    && !steps.contains(&key)
                    && !actions.contains(&key)
                    && !matches!(key.as_str(), "TRUE" | "FALSE" | "NULL" | "THIS" | "SUPER")
                {
                    return Some(make_err(
                        rows,
                        j,
                        format!("undeclared variable '{}'", spelling(source, rows, j)),
                    ));
                }
            }
        }
    }

    None
}

fn parse_endpoints(
    source: &[u16],
    tokens: &[u32],
    rows: &[[u32; STRIDE]],
    i: &mut usize,
    refs: &mut Vec<(usize, String)>,
) -> Result<(), Vec<Diagnostic>> {
    if word(source, tokens, *i).as_deref() != Some("(") {
        if *i < rows.len() && rows[*i][0] == lexer::IDENT {
            if let Some(key) = word(source, tokens, *i) {
                refs.push((*i, key));
            }
            *i += 1;
            return Ok(());
        }
        return Err(make_err(rows, *i, "expected SFC step name".into()));
    }
    let open = *i;
    *i += 1;
    let mut group: HashSet<String> = HashSet::new();
    let mut count = 0usize;
    loop {
        if *i >= rows.len() || rows[*i][0] != lexer::IDENT {
            return Err(make_err(rows, *i, "expected SFC step name in group".into()));
        }
        let key = word(source, tokens, *i).unwrap_or_default();
        if !group.insert(key.clone()) {
            return Err(make_err(
                rows,
                *i,
                format!("duplicate SFC step '{}' in group", spelling(source, rows, *i)),
            ));
        }
        refs.push((*i, key));
        count += 1;
        *i += 1;
        if word(source, tokens, *i).as_deref() == Some(",") {
            *i += 1;
            continue;
        }
        if word(source, tokens, *i).as_deref() == Some(")") {
            *i += 1;
            if count < 2 {
                return Err(make_err(
                    rows,
                    open,
                    "SFC parallel endpoint group needs at least two steps".into(),
                ));
            }
            return Ok(());
        }
        return Err(make_err(rows, *i, "expected ',' or ')' in SFC group".into()));
    }
}

/// Diagnose FBD syntax/type errors and graphical user-function box pin errors in LADDER.
pub(super) fn diagnose_diagrams(source: &[u16], tokens: &[u32]) -> Option<Vec<Diagnostic>> {
    let rows = tokens.as_chunks::<STRIDE>().0;

    // 1. Check FBD blocks: unclosed END_FBD, invalid statements, or standard block pin type errors.
    for i in 0..rows.len() {
        if rows[i][0] == lexer::IDENT
            && word(source, tokens, i).as_deref() == Some("FBD")
            && word(source, tokens, i + 1).as_deref() != Some(":")
            && word(source, tokens, i + 1).as_deref() != Some(":=")
        {
            // Find matching END_FBD.
            let mut end = i + 1;
            while end < rows.len() && word(source, tokens, end).as_deref() != Some("END_FBD") {
                end += 1;
            }
            if end >= rows.len() {
                return Some(make_err(rows, i, "expected END_FBD".into()));
            }
            // Check for non-FBD control keywords inside FBD.
            for j in i + 1..end {
                if let Some(w) = word(source, tokens, j)
                    && matches!(w.as_str(), "IF" | "FOR" | "WHILE" | "REPEAT" | "CASE")
                {
                    return Some(make_err(
                        rows,
                        j,
                        "expected an FBD assignment or function-block call".into(),
                    ));
                }
            }
            // Strip FBD / END_FBD keywords and let the standard scalar checker inspect block calls.
            let mut stripped = Vec::with_capacity(source.len());
            let mut prev = 0usize;
            for &(s, e) in &[
                (rows[i][1] as usize, rows[i][2] as usize),
                (rows[end][1] as usize, rows[end][2] as usize),
            ] {
                stripped.extend_from_slice(&source[prev..s]);
                stripped.extend(std::iter::repeat_n(u16::from(b' '), e - s));
                prev = e;
            }
            stripped.extend_from_slice(&source[prev..]);
            let mut inner = crate::diagnostics::diagnose(&stripped);
            if !inner.is_empty() {
                for d in &mut inner {
                    if d.message.contains("all-positional or all-named") {
                        d.message = format!("name each FBD pin ({})", d.message);
                    }
                }
                return Some(inner);
            }
        }
    }

    // 1b. Check LADDER blocks for missing END_LADDER, malformed rungs, EN on rung-start functions, and unknown variables.
    let mut ladder_vars: HashSet<String> = HashSet::new();
    {
        let mut vi = 0usize;
        while vi < rows.len() {
            if word(source, tokens, vi).as_deref() == Some("FUNCTION")
                && rows.get(vi + 1).is_some_and(|r| r[0] == lexer::IDENT)
                && let Some(fn_name) = word(source, tokens, vi + 1)
            {
                ladder_vars.insert(fn_name);
            }
            if matches!(
                word(source, tokens, vi).as_deref(),
                Some("VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP" | "VAR_GLOBAL" | "VAR_EXTERNAL")
            ) {
                vi += 1;
                while vi < rows.len() && word(source, tokens, vi).as_deref() != Some("END_VAR") {
                    if rows[vi][0] == lexer::IDENT
                        && matches!(word(source, tokens, vi + 1).as_deref(), Some(":" | "," | "AT"))
                    {
                        let mut k = vi;
                        while k < rows.len() && rows[k][0] == lexer::IDENT {
                            if let Some(n) = word(source, tokens, k) {
                                ladder_vars.insert(n);
                            }
                            k += 1;
                            if word(source, tokens, k).as_deref() == Some(",") {
                                k += 1;
                            } else {
                                break;
                            }
                        }
                        while k < rows.len()
                            && !matches!(word(source, tokens, k).as_deref(), Some(";" | "END_VAR"))
                        {
                            k += 1;
                        }
                        vi = k + usize::from(word(source, tokens, k).as_deref() == Some(";"));
                        continue;
                    }
                    vi += 1;
                }
            }
            vi += 1;
        }
    }
    let mut in_func = false;
    for i in 0..rows.len() {
        if word(source, tokens, i).as_deref() == Some("FUNCTION") {
            in_func = true;
        } else if word(source, tokens, i).as_deref() == Some("END_FUNCTION") {
            in_func = false;
        }
        if rows[i][0] == lexer::IDENT
            && word(source, tokens, i).as_deref() == Some("LADDER")
            && !matches!(word(source, tokens, i + 1).as_deref(), Some(":" | ":="))
        {
            let mut end = i + 1;
            while end < rows.len() && word(source, tokens, end).as_deref() != Some("END_LADDER") {
                end += 1;
            }
            if end >= rows.len() {
                return Some(make_err(rows, i, "expected END_LADDER".into()));
            }
            let mut j = i + 1;
            let mut rung_start = true;
            while j < end {
                let tok = word(source, tokens, j).unwrap_or_default();
                if tok == ";" {
                    rung_start = true;
                    j += 1;
                    continue;
                }
                if in_func
                    && matches!(tok.as_str(), "|" | "(")
                    && let Some(edge) = word(source, tokens, j + 1)
                    && matches!(edge.as_str(), "P" | "N")
                    && !matches!(word(source, tokens, j + 2).as_deref(), Some("|" | ")"))
                {
                    let what = if tok == "|" { "contact" } else { "coil" };
                    return Some(make_err(
                        rows,
                        j + 1,
                        format!("a {edge} {what} remembers its previous state, and a FUNCTION keeps nothing between calls"),
                    ));
                }
                if tok == "(" && matches!(word(source, tokens, j + 1).as_deref(), Some(";" | "END_LADDER")) {
                    return Some(make_err(rows, j, "expected coil variable".into()));
                }
                // A box consumes its whole pin list. A bare pin like Edge(CLK)
                // and groups inside pin expressions are not coils.
                if (rows[j][0] == lexer::IDENT
                    || matches!(tok.as_str(), "AND" | "OR" | "XOR" | "NOT" | "MOD"))
                    && word(source, tokens, j + 1).as_deref() == Some("(")
                {
                    let mut k = j + 2;
                    let mut depth = 0usize;
                    let mut bare_out = false;
                    let mut out_assign: Option<(usize, String)> = None;
                    while k < end {
                        let w = word(source, tokens, k).unwrap_or_default();
                        if w == ";" {
                            break;
                        } else if w == "(" {
                            depth += 1;
                        } else if w == ")" {
                            if depth == 0 {
                                k += 1;
                                break;
                            }
                            depth -= 1;
                        } else if rung_start
                            && depth == 0
                            && w == "EN"
                            && matches!(word(source, tokens, k + 1).as_deref(), Some("," | ")" | ":="))
                        {
                            return Some(make_err(
                                rows,
                                k,
                                "starts the rung by OUT, so nothing feeds it and it has no EN".into(),
                            ));
                        } else if rung_start && depth == 0 && w == "OUT" {
                            if word(source, tokens, k + 1).as_deref() == Some("=>") {
                                out_assign = Some((k, spelling(source, rows, k + 2)));
                            } else if matches!(word(source, tokens, k + 1).as_deref(), Some("," | ")")) {
                                bare_out = true;
                            }
                        }
                        k += 1;
                    }
                    if bare_out {
                        let fn_raw = spelling(source, rows, j);
                        let fn_key = word(source, tokens, j).unwrap_or_default();
                        if let Some((tok_idx, dst)) = out_assign {
                            return Some(make_err(
                                rows,
                                tok_idx,
                                format!("{fn_raw}'s OUT carries the rung, so it cannot also be written to {dst}"),
                            ));
                        }
                        if matches!(
                            fn_key.as_str(),
                            "ADD" | "SUB" | "MUL" | "DIV" | "MOD" | "MOVE" | "LIMIT" | "MIN"
                                | "MAX" | "ABS" | "SQRT" | "LEN" | "CONCAT" | "LEFT" | "RIGHT"
                                | "MID" | "FIND" | "SEL" | "MUX" | "SHL" | "SHR" | "ROL" | "ROR"
                        ) {
                            return Some(make_err(
                                rows,
                                j,
                                format!("{fn_raw}'s result is not a BOOL, so it cannot start a rung"),
                            ));
                        }
                    }
                    j = k;
                    rung_start = false;
                    continue;
                }
                if !ladder_vars.is_empty() && (tok == "|" || tok == "(") {
                    let mut v = j + 1;
                    let mode = word(source, tokens, v);
                    let modifier = matches!(mode.as_deref(), Some("P" | "N"))
                        || tok == "(" && matches!(mode.as_deref(), Some("S" | "R"));
                    if mode.as_deref() == Some("/")
                        || modifier && rows.get(v + 1).is_some_and(|r| r[0] == lexer::IDENT)
                    {
                        v += 1;
                    }
                    let close = if tok == "|" { "|" } else { ")" };
                    if rows.get(v).is_some_and(|r| r[0] == lexer::IDENT)
                        && word(source, tokens, v + 1).as_deref() == Some(close)
                        && let Some(key) = word(source, tokens, v)
                        && !ladder_vars.contains(&key)
                    {
                        return Some(make_err(
                            rows,
                            v,
                            format!("undeclared variable '{}'", spelling(source, rows, v)),
                        ));
                    }
                }
                rung_start = false;
                j += 1;
            }
        }
    }

    // 2. Check user-function boxes in LADDER for unknown/repeated/missing output pins.
    let mut fn_outputs: HashMap<String, (bool, HashSet<String>)> = HashMap::new();
    let mut i = 0;
    while i < rows.len() {
        if word(source, tokens, i).as_deref() == Some("FUNCTION")
            && rows.get(i + 1).is_some_and(|r| r[0] == lexer::IDENT)
        {
            let fn_key = word(source, tokens, i + 1)?;
            let has_ret = word(source, tokens, i + 2).as_deref() == Some(":");
            let mut outs = HashSet::new();
            let mut j = i + 2;
            while j < rows.len() && word(source, tokens, j).as_deref() != Some("END_FUNCTION") {
                if word(source, tokens, j).as_deref() == Some("VAR_OUTPUT") {
                    j += 1;
                    while j < rows.len() && word(source, tokens, j).as_deref() != Some("END_VAR") {
                        if rows[j][0] == lexer::IDENT {
                            let mut k = j;
                            while k < rows.len() && rows[k][0] == lexer::IDENT {
                                if let Some(out_name) = word(source, tokens, k) {
                                    outs.insert(out_name);
                                }
                                k += 1;
                                if word(source, tokens, k).as_deref() == Some(",") {
                                    k += 1;
                                } else {
                                    break;
                                }
                            }
                            while k < rows.len()
                                && word(source, tokens, k).as_deref() != Some(";")
                                && word(source, tokens, k).as_deref() != Some("END_VAR")
                            {
                                k += 1;
                            }
                            j = k + usize::from(word(source, tokens, k).as_deref() == Some(";"));
                            continue;
                        }
                        j += 1;
                    }
                }
                j += 1;
            }
            fn_outputs.insert(fn_key, (has_ret, outs));
            i = j + 1;
            continue;
        }
        i += 1;
    }

    if fn_outputs.is_empty() {
        return None;
    }

    let mut in_ladder = false;
    let mut idx = 0;
    while idx < rows.len() {
        let Some(w) = word(source, tokens, idx) else {
            idx += 1;
            continue;
        };
        if w == "LADDER" {
            in_ladder = true;
            idx += 1;
            continue;
        }
        if w == "END_LADDER" {
            in_ladder = false;
            idx += 1;
            continue;
        }
        if in_ladder
            && rows[idx][0] == lexer::IDENT
            && word(source, tokens, idx + 1).as_deref() == Some("(")
            && let Some((has_ret, outs)) = fn_outputs.get(&w)
        {
            let fn_raw = spelling(source, rows, idx);
            let mut j = idx + 2;
            let mut depth = 0usize;
            let mut seen_outs: HashSet<String> = HashSet::new();
            let mut saw_out = false;
            while j < rows.len() {
                let tok = word(source, tokens, j).unwrap_or_default();
                if tok == "(" || tok == "[" {
                    depth += 1;
                } else if tok == ")" || tok == "]" {
                    if depth == 0 && tok == ")" {
                        break;
                    }
                    depth = depth.saturating_sub(1);
                } else if depth == 0 && tok == "=>" && j > idx + 2 {
                    let pin_tok = j - 1;
                    let pin_key = word(source, tokens, pin_tok).unwrap_or_default();
                    let pin_raw = spelling(source, rows, pin_tok);
                    if pin_key == "OUT" {
                        saw_out = true;
                    } else if !outs.contains(&pin_key) {
                        return Some(make_err(
                            rows,
                            pin_tok,
                            format!("'{fn_raw}' has no output '{pin_raw}'"),
                        ));
                    }
                    if !seen_outs.insert(pin_key) {
                        return Some(make_err(
                            rows,
                            pin_tok,
                            format!("'{fn_raw}' output '{pin_raw}' is given twice"),
                        ));
                    }
                }
                j += 1;
            }
            if *has_ret && !saw_out && !seen_outs.is_empty() {
                return Some(make_err(
                    rows,
                    idx,
                    format!("call to '{fn_raw}' must bind OUT"),
                ));
            }
            idx = j + 1;
            continue;
        }
        idx += 1;
    }

    None
}
