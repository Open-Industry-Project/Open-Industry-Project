//! Editor queries over Structured Text source: top-level outline, structure,
//! located addresses, word tables, value references and identifier references.
use crate::lexer::{ADDR, EOF, ERROR, IDENT, KW, OP, QUALIFIED, STRIDE, eq_ascii, lex};
use std::collections::{BTreeMap, HashSet};
pub mod controller;
pub mod diagrams;
pub mod editor;
mod io_assign;
pub mod json;
mod machine_tools;
mod machines;
mod scopes;
mod specialize;
pub mod structure;
mod tags;
mod udt;
pub use machines::MachineLibrary;
pub use specialize::specialize_functions;

/// Dispatch a JSON-encoded editor query (ops 1..=6, 10..=14).
pub fn query_json(op: u32, source: &[u16], input: &[u8]) -> Vec<u8> {
    let args = if input.is_empty() {
        json::JsonVal::Null
    } else {
        json::parse_json(input).unwrap_or(json::JsonVal::Null)
    };
    match op {
        1 => scopes::query_watch_scopes(source, &args),
        2 => controller::query_controller(source, &args),
        3 => udt::query_udt(source, &args),
        4 => io_assign::query_io_assign(source, &args),
        5 => tags::query_tags(source, &args),
        6 => machine_tools::query_machine(source, &args),
        10 => diagrams::query_read_diagrams(source),
        11 => diagrams::query_check_sfc_duration(source),
        12 => diagrams::query_check_sfc_fragment(source, &args),
        13 => diagrams::query_own_catalog(source, &args),
        14 => diagrams::query_ladder_marks(source),
        15 => editor::query_breakpoint_expr(source),
        16 => editor::query_st_completions(source, &args),
        17 => editor::query_branch_source(source),
        _ => Vec::new(),
    }
}

pub const OUTLINE_STRIDE: usize = 6; // kind, name_start, name_end, start, end, line
pub const OUTLINE_PROGRAM: u32 = 1;
pub const OUTLINE_FUNCTION_BLOCK: u32 = 2;
pub const OUTLINE_FUNCTION: u32 = 3;
pub const OUTLINE_CLASS: u32 = 4;
pub const OUTLINE_INTERFACE: u32 = 5;
pub const OUTLINE_CONFIGURATION: u32 = 6;
pub const OUTLINE_TYPE: u32 = 7;

/// The sections that a project can share between independent controllers.
/// Ranges include the closing keyword and use the source's UTF-16 offsets.
pub enum ControllerSection {
    Program(String, std::ops::Range<usize>),
    Global(std::ops::Range<usize>),
    Library(std::ops::Range<usize>),
    Configuration,
    Statements,
}

pub fn controller_sections(source: &[u16]) -> Vec<ControllerSection> {
    use ControllerSection::*;
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let outline = outline_rows(source, rows);
    let mut blocks = outline
        .as_chunks::<OUTLINE_STRIDE>()
        .0
        .iter()
        .filter(|r| r[0] != OUTLINE_TYPE)
        .peekable();
    let mut out = Vec::new();
    let mut i = 0;
    let mut body = false;
    while i < rows.len() {
        let [kind, start, end, ..] = rows[i];
        if kind == EOF || kind == ERROR {
            break;
        }
        if let Some(row) = blocks.next_if(|row| row[3] == start) {
            let span = start as usize..row[4] as usize;
            out.push(match row[0] {
                OUTLINE_PROGRAM => Program(
                    String::from_utf16_lossy(&source[row[1] as usize..row[2] as usize]),
                    span,
                ),
                OUTLINE_CONFIGURATION => Configuration,
                _ => Library(span),
            });
            while i < rows.len() && rows[i][1] < row[4] {
                i += 1;
            }
            continue;
        }
        let word = &source[start as usize..end as usize];
        let global = eq_ascii(word, b"VAR_GLOBAL");
        let ty = eq_ascii(word, b"TYPE");
        if ty
            || global
            || [
                b"VAR".as_slice(),
                b"VAR_INPUT",
                b"VAR_OUTPUT",
                b"VAR_IN_OUT",
                b"VAR_EXTERNAL",
                b"VAR_TEMP",
            ]
            .iter()
            .any(|k| eq_ascii(word, k))
        {
            let close = if ty {
                b"END_TYPE".as_slice()
            } else {
                b"END_VAR"
            };
            while i < rows.len() {
                let [_, a, b, ..] = rows[i];
                i += 1;
                if eq_ascii(&source[a as usize..b as usize], close) {
                    let span = start as usize..b as usize;
                    if ty {
                        out.push(Library(span));
                    } else if global {
                        out.push(Global(span));
                    }
                    break;
                }
            }
        } else {
            body |= !eq_ascii(word, b";");
            i += 1;
        }
    }
    if body {
        out.push(Statements);
    }
    out
}

#[cfg(test)]
pub const REF_STRIDE: usize = 2; // offset, line

fn eq_ident(a: &[u16], b: &[u16]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(&x, &y)| {
            if x < 128 && y < 128 {
                (x as u8).eq_ignore_ascii_case(&(y as u8))
            } else {
                x == y
            }
        })
}

fn is_pou_qualifier(word: &[u16]) -> bool {
    eq_ascii(word, b"FINAL")
        || eq_ascii(word, b"ABSTRACT")
        || eq_ascii(word, b"PUBLIC")
        || eq_ascii(word, b"INTERNAL")
}

/// Return `[offset, line]` pairs for every identifier token matching `name`
/// (ASCII case-insensitive). Returns empty on a lexical error.
pub fn text_refs(source: &[u16], name: &[u16]) -> Vec<u32> {
    if name.is_empty() {
        return Vec::new();
    }
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    let (rows, _) = tokens.as_chunks::<STRIDE>();
    let mut out = Vec::new();
    for &[kind, start, end, line, _] in rows {
        if kind == ERROR {
            return Vec::new();
        }
        if kind == EOF {
            break;
        }
        if kind == IDENT && eq_ident(&source[start as usize..end as usize], name) {
            out.push(start);
            out.push(line);
        }
    }
    out
}

/// Return `[kind, name_start, name_end, start, end, line]` records for top-level
/// POUs and type declarations inside valid `TYPE ... END_TYPE` blocks.
pub fn outline(source: &[u16]) -> Vec<u32> {
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    outline_rows(source, tokens.as_chunks::<STRIDE>().0)
}

fn outline_rows(source: &[u16], rows: &[[u32; STRIDE]]) -> Vec<u32> {
    let mut out = Vec::new();
    let mut i = 0;

    while i < rows.len() {
        let [kind, start, end, line, _] = rows[i];
        if kind == EOF || kind == ERROR {
            break;
        }
        let word = &source[start as usize..end as usize];

        if kind == KW && eq_ascii(word, b"TYPE") {
            i = scan_type_block(source, rows, i + 1, &mut out);
            continue;
        }

        let pou = if kind == KW && eq_ascii(word, b"FUNCTION_BLOCK") {
            Some((OUTLINE_FUNCTION_BLOCK, b"END_FUNCTION_BLOCK" as &[u8]))
        } else if kind == KW && eq_ascii(word, b"FUNCTION") {
            Some((OUTLINE_FUNCTION, b"END_FUNCTION" as &[u8]))
        } else if kind == IDENT && eq_ascii(word, b"PROGRAM") {
            Some((OUTLINE_PROGRAM, b"END_PROGRAM" as &[u8]))
        } else if kind == IDENT && eq_ascii(word, b"CLASS") {
            Some((OUTLINE_CLASS, b"END_CLASS" as &[u8]))
        } else if kind == IDENT && eq_ascii(word, b"INTERFACE") {
            Some((OUTLINE_INTERFACE, b"END_INTERFACE" as &[u8]))
        } else if kind == IDENT && eq_ascii(word, b"CONFIGURATION") {
            Some((OUTLINE_CONFIGURATION, b"END_CONFIGURATION" as &[u8]))
        } else {
            None
        };

        if let Some((pou_kind, end_kw)) = pou {
            let mut j = i + 1;
            while j < rows.len()
                && rows[j][0] == IDENT
                && is_pou_qualifier(&source[rows[j][1] as usize..rows[j][2] as usize])
            {
                j += 1;
            }
            let name_tok = if j < rows.len() && rows[j][0] == IDENT {
                Some((rows[j][1], rows[j][2]))
            } else {
                None
            };
            let mut k = j;
            let mut block_end = end;
            while k < rows.len() {
                let [tk, ts, te, _, _] = rows[k];
                if tk == EOF || tk == ERROR {
                    break;
                }
                if (tk == KW || tk == IDENT) && eq_ascii(&source[ts as usize..te as usize], end_kw)
                {
                    block_end = te;
                    k += 1;
                    break;
                }
                k += 1;
            }
            if let Some((ns, ne)) = name_tok {
                out.extend_from_slice(&[pou_kind, ns, ne, start, block_end, line]);
            }
            i = k;
            continue;
        }

        i += 1;
    }

    out
}

/// Scan a `TYPE ... END_TYPE` block starting after `TYPE`. Emits `OUTLINE_TYPE`
/// records only if the block is structurally balanced and closed by `END_TYPE`.
fn scan_type_block(
    source: &[u16],
    rows: &[[u32; STRIDE]],
    mut i: usize,
    out: &mut Vec<u32>,
) -> usize {
    let mut found: Vec<[u32; OUTLINE_STRIDE]> = Vec::new();
    let mut struct_depth: u32 = 0;
    let mut paren_depth: u32 = 0;
    let mut bracket_depth: u32 = 0;
    let mut expecting_decl = true;
    let mut valid = false;

    while i < rows.len() {
        let [kind, start, end, line, _] = rows[i];
        if kind == EOF || kind == ERROR {
            return i;
        }
        let word = &source[start as usize..end as usize];

        if kind == KW && eq_ascii(word, b"END_TYPE") {
            valid = struct_depth == 0 && paren_depth == 0 && bracket_depth == 0;
            i += 1;
            break;
        }

        if kind == KW && eq_ascii(word, b"STRUCT") {
            struct_depth += 1;
            expecting_decl = false;
            i += 1;
            continue;
        }
        if kind == KW && eq_ascii(word, b"END_STRUCT") {
            if struct_depth == 0 {
                // Unmatched END_STRUCT invalidates this TYPE block.
                return skip_to_end_type(source, rows, i + 1);
            }
            struct_depth -= 1;
            i += 1;
            if struct_depth == 0 && paren_depth == 0 && bracket_depth == 0 {
                // Consume optional `;` after END_STRUCT; if an initializer follows,
                // leave expecting_decl = false until the terminating `;`.
                if i < rows.len() && rows[i][0] == OP && is_single(source, rows[i], b';') {
                    i += 1;
                    expecting_decl = true;
                } else {
                    expecting_decl =
                        !(i < rows.len() && rows[i][0] == OP && is_assign(source, rows[i]));
                }
            }
            continue;
        }

        if kind == OP {
            if is_single(source, rows[i], b'(') {
                paren_depth += 1;
            } else if is_single(source, rows[i], b')') {
                if paren_depth == 0 {
                    return skip_to_end_type(source, rows, i + 1);
                }
                paren_depth -= 1;
            } else if is_single(source, rows[i], b'[') {
                bracket_depth += 1;
            } else if is_single(source, rows[i], b']') {
                if bracket_depth == 0 {
                    return skip_to_end_type(source, rows, i + 1);
                }
                bracket_depth -= 1;
            } else if is_single(source, rows[i], b';')
                && struct_depth == 0
                && paren_depth == 0
                && bracket_depth == 0
            {
                expecting_decl = true;
            }
            i += 1;
            continue;
        }

        if expecting_decl
            && struct_depth == 0
            && paren_depth == 0
            && bracket_depth == 0
            && kind == IDENT
            && i + 1 < rows.len()
            && rows[i + 1][0] == OP
            && is_single(source, rows[i + 1], b':')
        {
            found.push([OUTLINE_TYPE, start, end, start, end, line]);
            expecting_decl = false;
            i += 2;
            continue;
        }

        expecting_decl = false;
        i += 1;
    }

    if valid {
        for rec in found {
            out.extend_from_slice(&rec);
        }
    }
    i
}

fn skip_to_end_type(source: &[u16], rows: &[[u32; STRIDE]], mut i: usize) -> usize {
    while i < rows.len() {
        let [kind, start, end, _, _] = rows[i];
        if kind == EOF || kind == ERROR {
            return i;
        }
        if kind == KW && eq_ascii(&source[start as usize..end as usize], b"END_TYPE") {
            return i + 1;
        }
        i += 1;
    }
    i
}

fn is_single(source: &[u16], tok: [u32; STRIDE], ch: u8) -> bool {
    tok[2] == tok[1] + 1 && source[tok[1] as usize] == u16::from(ch)
}

fn is_assign(source: &[u16], tok: [u32; STRIDE]) -> bool {
    tok[2] == tok[1] + 2
        && source[tok[1] as usize] == u16::from(b':')
        && source[tok[1] as usize + 1] == u16::from(b'=')
}

#[derive(Default, Debug, Clone)]
pub struct SourceStructure {
    pub has_error: bool,
    pub has_configuration: bool,
    pub configuration_offset: Option<u32>,
    pub program_types: Vec<String>,
    pub program_type_spans: Vec<(u32, u32)>,
    pub has_top_level_statements: bool,
    pub identifiers: HashSet<String>,
    pub task_intervals: BTreeMap<String, usize>,
    pub task_interval_spans: Vec<(u32, u32, u32)>,
}

/// Top-level PROGRAM/CONFIGURATION structure, identifier table and task INTERVAL
/// offsets derived from the compiler's own UTF-16 lexer.
pub fn scan_structure(source: &[u16]) -> SourceStructure {
    let mut info = SourceStructure::default();
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let mut clean_len = rows.len();
    for (idx, &[kind, start, end, _, _]) in rows.iter().enumerate() {
        if kind == ERROR {
            info.has_error = true;
            clean_len = idx;
            break;
        }
        if kind == EOF {
            clean_len = idx;
            break;
        }
        if kind == IDENT {
            info.identifiers
                .insert(String::from_utf16_lossy(&source[start as usize..end as usize]).to_ascii_uppercase());
        } else if kind == QUALIFIED {
            let span = &source[start as usize..end as usize];
            if let Some(hash) = span.iter().position(|&c| c == b'#' as u16) {
                info.identifiers
                    .insert(String::from_utf16_lossy(&span[hash + 1..]).to_ascii_uppercase());
            }
        }
    }
    let rows = &rows[..clean_len];
    let mut depth_pou = 0usize;
    let mut in_var = false;
    let mut in_type = false;
    let mut in_config = false;
    let mut ns_depth = 0usize;
    let mut k = 0;
    while k < rows.len() {
        let [kind, start, end, _, _] = rows[k];
        let word = &source[start as usize..end as usize];
        if in_config {
            if (kind == IDENT || kind == KW) && eq_ascii(word, b"END_CONFIGURATION") {
                in_config = false;
            } else if kind == IDENT && eq_ascii(word, b"TASK") && k + 1 < rows.len() && rows[k + 1][0] == IDENT {
                let ts = rows[k + 1][1];
                let te = rows[k + 1][2];
                let task_name = String::from_utf16_lossy(&source[ts as usize..te as usize]);
                let mut m = k + 2;
                while m < rows.len() && !(rows[m][0] == OP && is_single(source, rows[m], b';')) {
                    if rows[m][0] == IDENT
                        && eq_ascii(&source[rows[m][1] as usize..rows[m][2] as usize], b"INTERVAL")
                        && m + 2 < rows.len()
                        && rows[m + 1][0] == OP
                        && is_assign(source, rows[m + 1])
                    {
                        let val_offset = rows[m + 2][1];
                        info.task_intervals.insert(task_name, val_offset as usize);
                        info.task_interval_spans.push((ts, te, val_offset));
                        break;
                    }
                    m += 1;
                }
            }
            k += 1;
            continue;
        }
        if in_var {
            if kind == KW && eq_ascii(word, b"END_VAR") {
                in_var = false;
            }
            k += 1;
            continue;
        }
        if in_type {
            if kind == KW && eq_ascii(word, b"END_TYPE") {
                in_type = false;
            }
            k += 1;
            continue;
        }
        if depth_pou > 0 {
            if (kind == KW || kind == IDENT)
                && (eq_ascii(word, b"END_PROGRAM")
                    || eq_ascii(word, b"END_FUNCTION_BLOCK")
                    || eq_ascii(word, b"END_FUNCTION")
                    || eq_ascii(word, b"END_CLASS")
                    || eq_ascii(word, b"END_INTERFACE"))
            {
                depth_pou -= 1;
            } else if (kind == KW && (eq_ascii(word, b"FUNCTION_BLOCK") || eq_ascii(word, b"FUNCTION")))
                || (kind == IDENT
                    && (eq_ascii(word, b"PROGRAM")
                        || eq_ascii(word, b"CLASS")
                        || eq_ascii(word, b"INTERFACE"))
                    && k + 1 < rows.len()
                    && rows[k + 1][0] == IDENT)
            {
                depth_pou += 1;
            }
            k += 1;
            continue;
        }
        if kind == IDENT && eq_ascii(word, b"NAMESPACE") && k + 1 < rows.len() && rows[k + 1][0] == IDENT {
            ns_depth += 1;
            k += 2;
            while k + 1 < rows.len()
                && rows[k][0] == OP
                && is_single(source, rows[k], b'.')
                && rows[k + 1][0] == IDENT
            {
                k += 2;
            }
            continue;
        }
        if ns_depth > 0 && kind == IDENT && eq_ascii(word, b"END_NAMESPACE") {
            ns_depth -= 1;
            k += 1;
            if k < rows.len() && rows[k][0] == OP && is_single(source, rows[k], b';') {
                k += 1;
            }
            continue;
        }
        if kind == IDENT && eq_ascii(word, b"USING") && k + 1 < rows.len() && rows[k + 1][0] == IDENT {
            k += 1;
            while k < rows.len() && !(rows[k][0] == OP && is_single(source, rows[k], b';')) {
                k += 1;
            }
            if k < rows.len() {
                k += 1;
            }
            continue;
        }
        if kind == IDENT
            && eq_ascii(word, b"CONFIGURATION")
            && ns_depth == 0
            && k + 1 < rows.len()
            && rows[k + 1][0] == IDENT
        {
            if !info.has_configuration {
                info.has_configuration = true;
                info.configuration_offset = Some(start);
            }
            in_config = true;
        } else if kind == KW
            && (eq_ascii(word, b"VAR")
                || eq_ascii(word, b"VAR_INPUT")
                || eq_ascii(word, b"VAR_OUTPUT")
                || eq_ascii(word, b"VAR_IN_OUT")
                || eq_ascii(word, b"VAR_TEMP")
                || eq_ascii(word, b"VAR_GLOBAL")
                || eq_ascii(word, b"VAR_EXTERNAL"))
        {
            in_var = true;
        } else if kind == KW && eq_ascii(word, b"TYPE") {
            in_type = true;
        } else if kind == IDENT
            && eq_ascii(word, b"PROGRAM")
            && ns_depth == 0
            && k + 1 < rows.len()
            && rows[k + 1][0] == IDENT
        {
            let ns = rows[k + 1][1];
            let ne = rows[k + 1][2];
            info.program_types
                .push(String::from_utf16_lossy(&source[ns as usize..ne as usize]));
            info.program_type_spans.push((ns, ne));
            depth_pou = 1;
        } else if (kind == KW && (eq_ascii(word, b"FUNCTION_BLOCK") || eq_ascii(word, b"FUNCTION")))
            || (kind == IDENT
                && (eq_ascii(word, b"CLASS") || eq_ascii(word, b"INTERFACE"))
                && k + 1 < rows.len()
                && rows[k + 1][0] == IDENT)
        {
            depth_pou = 1;
        } else if !(kind == OP && is_single(source, rows[k], b';')) {
            info.has_top_level_statements = true;
        }
        k += 1;
    }
    info
}

/// Binary layout for `wasm::sections`:
/// `[flags, config_offset_or_u32max, num_programs, (ns, ne)..., num_intervals, (ts, te, val_off)...]`
/// flags: bit 0 = has_error, bit 1 = has_configuration, bit 2 = has_top_level_statements.
pub fn encode_structure(source: &[u16]) -> Vec<u32> {
    let info = scan_structure(source);
    let flags = (u32::from(info.has_error))
        | (u32::from(info.has_configuration) << 1)
        | (u32::from(info.has_top_level_statements) << 2);
    let mut out = Vec::with_capacity(
        4 + info.program_type_spans.len() * 2 + info.task_interval_spans.len() * 3,
    );
    out.push(flags);
    out.push(info.configuration_offset.unwrap_or(u32::MAX));
    out.push(info.program_type_spans.len() as u32);
    for (s, e) in info.program_type_spans {
        out.push(s);
        out.push(e);
    }
    out.push(info.task_interval_spans.len() as u32);
    for (ts, te, vo) in info.task_interval_spans {
        out.push(ts);
        out.push(te);
        out.push(vo);
    }
    out
}

fn is_incomplete_addr(raw: &str) -> bool {
    let b = raw.as_bytes();
    if b.len() < 3 || b[0] != b'%' || *b.last().unwrap() != b'*' {
        return false;
    }
    let area = b[1].to_ascii_uppercase();
    if !matches!(area, b'I' | b'Q' | b'M') {
        return false;
    }
    match b.len() {
        3 => true,
        4 => matches!(b[2].to_ascii_uppercase(), b'X' | b'B' | b'W' | b'D' | b'L'),
        _ => false,
    }
}

fn canonical_addr_token(raw: &str) -> Option<String> {
    if is_incomplete_addr(raw) {
        return Some(raw.to_ascii_uppercase());
    }
    let b = raw.as_bytes();
    if b.len() < 3 || b[0] != b'%' || !matches!(b[1].to_ascii_uppercase(), b'I' | b'Q' | b'M') {
        return None;
    }
    let mut i = 2;
    if i < b.len() && matches!(b[i].to_ascii_uppercase(), b'X' | b'B' | b'W' | b'D' | b'L') {
        i += 1;
    }
    if i >= b.len() || !b[i].is_ascii_digit() {
        return None;
    }
    let mut prev_dot = false;
    while i < b.len() {
        let ch = b[i];
        if ch == b'.' {
            if prev_dot || i + 1 >= b.len() {
                return None;
            }
            prev_dot = true;
        } else if ch.is_ascii_digit() {
            prev_dot = false;
        } else {
            return None;
        }
        i += 1;
    }
    let upper = raw.to_ascii_uppercase();
    Some(
        crate::located_source::Address::parse(&upper)
            .map(|a| a.key)
            .unwrap_or(upper),
    )
}

/// Find `ident AT %addr` declarations without allocating JS Token objects.
/// Returns length-prefixed UTF-8 pairs `(addr, name)`. Empty on lexical error.
pub fn located_vars(source: &[u16]) -> Vec<u8> {
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let mut len = rows.len();
    for (idx, &[kind, start, end, _, _]) in rows.iter().enumerate() {
        if kind == ERROR {
            return Vec::new();
        }
        if kind == EOF {
            len = idx;
            break;
        }
        if kind == ADDR {
            let raw = String::from_utf16_lossy(&source[start as usize..end as usize]);
            if canonical_addr_token(&raw).is_none() {
                return Vec::new();
            }
        }
    }
    let rows = &rows[..len];
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for i in 0..rows.len().saturating_sub(2) {
        if rows[i][0] == IDENT && rows[i + 1][0] == IDENT && rows[i + 2][0] == ADDR {
            let at_word = &source[rows[i + 1][1] as usize..rows[i + 1][2] as usize];
            if !eq_ascii(at_word, b"AT") {
                continue;
            }
            let raw = String::from_utf16_lossy(&source[rows[i + 2][1] as usize..rows[i + 2][2] as usize]);
            let Some(addr) = canonical_addr_token(&raw) else {
                continue;
            };
            if seen.insert(addr.clone()) {
                let name = String::from_utf16_lossy(&source[rows[i][1] as usize..rows[i][2] as usize]);
                out.extend_from_slice(&(addr.len() as u32).to_le_bytes());
                out.extend_from_slice(addr.as_bytes());
                out.extend_from_slice(&(name.len() as u32).to_le_bytes());
                out.extend_from_slice(name.as_bytes());
            }
        }
    }
    out
}

/// Unique ASCII-uppercased identifiers and keywords in `source`.
/// Encoding: `[status: u8 (1=ok, 0=err), num_idents: u32, num_kws: u32, (len: u32, utf8)...]`
pub fn source_words(source: &[u16]) -> Vec<u8> {
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let mut idents = Vec::new();
    let mut kws = Vec::new();
    let mut seen_ident = HashSet::new();
    let mut seen_kw = HashSet::new();
    for &[kind, start, end, _, _] in rows {
        if kind == ERROR {
            return vec![0];
        }
        if kind == EOF {
            break;
        }
        if kind == ADDR {
            let raw = String::from_utf16_lossy(&source[start as usize..end as usize]);
            if canonical_addr_token(&raw).is_none() {
                return vec![0];
            }
        } else if kind == IDENT {
            let s = String::from_utf16_lossy(&source[start as usize..end as usize]).to_ascii_uppercase();
            if seen_ident.insert(s.clone()) {
                idents.push(s);
            }
        } else if kind == QUALIFIED {
            let span = &source[start as usize..end as usize];
            if let Some(hash) = span.iter().position(|&c| c == b'#' as u16) {
                let s = String::from_utf16_lossy(&span[hash + 1..]).to_ascii_uppercase();
                if seen_ident.insert(s.clone()) {
                    idents.push(s);
                }
            }
        } else if kind == KW {
            let span = &source[start as usize..end as usize];
            let s = if span.len() == 1 && span[0] == b'&' as u16 {
                "AND".to_owned()
            } else {
                String::from_utf16_lossy(span).to_ascii_uppercase()
            };
            if seen_kw.insert(s.clone()) {
                kws.push(s);
            }
        }
    }
    let mut out = Vec::with_capacity(9 + (idents.len() + kws.len()) * 12);
    out.push(1);
    out.extend_from_slice(&(idents.len() as u32).to_le_bytes());
    out.extend_from_slice(&(kws.len() as u32).to_le_bytes());
    for s in idents.into_iter().chain(kws) {
        out.extend_from_slice(&(s.len() as u32).to_le_bytes());
        out.extend_from_slice(s.as_bytes());
    }
    out
}

/// Every value reference (`var` or `inst.member`, skipping `Enum#Member`).
/// Emits `[from, to, member_from, member_to]` quads where `member_from == u32::MAX` for a
/// plain identifier. Returns empty on lexical error.
pub fn value_refs(source: &[u16]) -> Vec<u32> {
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let mut len = rows.len();
    for (idx, &[kind, start, end, _, _]) in rows.iter().enumerate() {
        if kind == ERROR {
            return Vec::new();
        }
        if kind == EOF {
            len = idx;
            break;
        }
        if kind == ADDR {
            let raw = String::from_utf16_lossy(&source[start as usize..end as usize]);
            if canonical_addr_token(&raw).is_none() {
                return Vec::new();
            }
        }
    }
    let rows = &rows[..len];
    let mut out = Vec::new();
    let mut i = 0;
    while i < rows.len() {
        if rows[i][0] == IDENT {
            if i + 2 < rows.len()
                && rows[i + 1][0] == OP
                && is_single(source, rows[i + 1], b'.')
                && rows[i + 2][0] == IDENT
            {
                out.extend_from_slice(&[rows[i][1], rows[i][2], rows[i + 2][1], rows[i + 2][2]]);
                i += 3;
                continue;
            }
            out.extend_from_slice(&[rows[i][1], rows[i][2], u32::MAX, 0]);
        }
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn names(src: &str) -> Vec<(u32, String)> {
        let units = utf16(src);
        let words = outline(&units);
        words
            .as_chunks::<OUTLINE_STRIDE>()
            .0
            .iter()
            .map(|r| {
                let s = String::from_utf16_lossy(&units[r[1] as usize..r[2] as usize]);
                (r[0], s)
            })
            .collect()
    }

    #[test]
    fn outline_reads_multi_type_block_and_ignores_struct_fields() {
        let src = "TYPE\n  Mode : (Idle, Run);\n  Recipe : STRUCT a : INT; b : REAL; END_STRUCT;\n  Speed : INT(0..100);\nEND_TYPE\n";
        assert_eq!(
            names(src),
            vec![
                (OUTLINE_TYPE, "Mode".into()),
                (OUTLINE_TYPE, "Recipe".into()),
                (OUTLINE_TYPE, "Speed".into()),
            ]
        );
    }

    #[test]
    fn outline_rejects_unclosed_struct_in_type_block() {
        let src = "TYPE\n  A : INT;\nEND_TYPE\n\nTYPE\n  B : STRUCT x : INT;\nEND_TYPE\n";
        assert_eq!(names(src), vec![(OUTLINE_TYPE, "A".into())]);
    }

    #[test]
    fn outline_reads_pous_and_skips_config_program_instances() {
        let src = "FUNCTION_BLOCK FINAL Truck\nEND_FUNCTION_BLOCK\nPROGRAM P\nEND_PROGRAM\nCONFIGURATION C\n  RESOURCE R ON PLC\n    PROGRAM I WITH T : P;\n  END_RESOURCE\nEND_CONFIGURATION\n";
        assert_eq!(
            names(src),
            vec![
                (OUTLINE_FUNCTION_BLOCK, "Truck".into()),
                (OUTLINE_PROGRAM, "P".into()),
                (OUTLINE_CONFIGURATION, "C".into()),
            ]
        );
    }

    #[test]
    fn text_refs_matches_case_insensitively_and_ignores_comments_and_strings() {
        let src = "(* Motor *) VAR motor : BOOL; s : STRING := 'Motor'; END_VAR\nMOTOR := TRUE;\n";
        let units = utf16(src);
        let name = utf16("Motor");
        let refs = text_refs(&units, &name);
        let pairs: Vec<[u32; 2]> = refs.as_chunks::<REF_STRIDE>().0.to_vec();
        assert_eq!(pairs.len(), 2);
        assert_eq!(pairs[0][1], 1);
        assert_eq!(pairs[1][1], 2);
    }

    #[test]
    fn structure_located_words_and_value_refs() {
        let src = r#"
PROGRAM Line
VAR
  Eye AT %IX100.0 : BOOL;
  Run : BOOL;
END_VAR
Run := Eye AND OnDelay.Q AND Mode#Idle;
END_PROGRAM

CONFIGURATION Cell
  RESOURCE R ON PLC
    TASK Fast(INTERVAL := T#20ms, PRIORITY := 1);
    PROGRAM L1 WITH Fast : Line;
  END_RESOURCE
END_CONFIGURATION
"#;
        let units = utf16(src);
        let st = scan_structure(&units);
        assert!(!st.has_error);
        assert!(st.has_configuration);
        assert_eq!(st.program_types, vec!["Line"]);
        assert!(!st.has_top_level_statements);
        assert_eq!(
            st.task_intervals.get("Fast").copied(),
            Some(src.find("T#20ms").unwrap())
        );

        let loc = located_vars(&units);
        assert!(!loc.is_empty());
        let alen = u32::from_le_bytes(loc[0..4].try_into().unwrap()) as usize;
        assert_eq!(&loc[4..4 + alen], b"%IX100.0");

        let words = source_words(&units);
        assert_eq!(words[0], 1);
        assert!(st.identifiers.contains("IDLE"));

        let vrefs = value_refs(&units);
        let quads = vrefs.as_chunks::<4>().0;
        assert!(quads.iter().any(|&[a, b, c, d]| {
            c != u32::MAX
                && &src[a as usize..b as usize] == "OnDelay"
                && &src[c as usize..d as usize] == "Q"
        }));
        assert!(!quads.iter().any(|&[a, b, _, _]| &src[a as usize..b as usize] == "Idle"));

        let var_cfg = scan_structure(&utf16(
            "VAR configuration : BOOL; x : BOOL; END_VAR\nIF configuration THEN x := TRUE; END_IF;",
        ));
        assert!(!var_cfg.has_configuration);
        assert!(var_cfg.has_top_level_statements);
    }
}
