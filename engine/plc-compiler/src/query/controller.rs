//! Controller, document, and export queries over ST source.
use super::json::{JsonOut, JsonVal};
use super::structure::{
    CleanTokens, PouKind, eq_str_ci, is_blank_u16, parse_structure, pou_name_index,
    rename_ident_tokens, skip_text_u16, u16_str,
};
use crate::lexer::{IDENT, KW, NUM, QUALIFIED, eq_ascii};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocBlockKind {
    Type,
    Global,
    FunctionBlock,
    Function,
    Program,
    ProgramPou,
    Configuration,
}

#[derive(Debug, Clone)]
pub struct DocBlock {
    pub kind: DocBlockKind,
    pub name: String,
    pub text: String,
    pub start: usize,
    pub end: usize,
}

fn is_word_char(c: u16) -> bool {
    c < 128 && ((c as u8).is_ascii_alphanumeric() || c as u8 == b'_')
}

fn is_space(c: u16) -> bool {
    matches!(c, 0x09 | 0x0A | 0x0B | 0x0C | 0x0D | 0x20 | 0xA0 | 0xFEFF)
}

fn is_ident_start(c: u16) -> bool {
    c < 128 && ((c as u8).is_ascii_alphabetic() || c as u8 == b'_')
}

/// Build trivia mask (1 = inside comment or string literal) matching `sourceSplit.ts`.
pub fn trivia_mask(source: &[u16]) -> Vec<u8> {
    let n = source.len();
    let mut mask = vec![0u8; n];
    let mut i = 0;
    while i < n {
        let ch = source[i];
        if ch == b'/' as u16 && source.get(i + 1) == Some(&(b'/' as u16)) {
            let start = i;
            i += 2;
            while i < n && source[i] != b'\n' as u16 {
                i += 1;
            }
            mask[start..i].fill(1);
            continue;
        }
        if ch == b'(' as u16 && source.get(i + 1) == Some(&(b'*' as u16)) {
            let start = i;
            i += 2;
            while i + 1 < n && !(source[i] == b'*' as u16 && source[i + 1] == b')' as u16) {
                i += 1;
            }
            i = if i + 1 < n { i + 2 } else { n };
            mask[start..i].fill(1);
            continue;
        }
        if ch == b'\'' as u16 || ch == b'"' as u16 {
            let start = i;
            i += 1;
            while i < n && source[i] != b'\n' as u16 {
                if source[i] == b'$' as u16 {
                    i = (i + 2).min(n);
                    continue;
                }
                if source[i] == ch {
                    i += 1;
                    break;
                }
                i += 1;
            }
            mask[start..i].fill(1);
            continue;
        }
        i += 1;
    }
    mask
}

fn first_code(source: &[u16], mask: &[u8], mut from: usize) -> usize {
    while from < source.len() && (mask[from] == 1 || is_space(source[from])) {
        from += 1;
    }
    from
}

fn match_word_at(source: &[u16], at: usize, word: &[u8]) -> bool {
    let end = at + word.len();
    if end > source.len() {
        return false;
    }
    if at > 0 && is_word_char(source[at - 1]) {
        return false;
    }
    if end < source.len() && is_word_char(source[end]) {
        return false;
    }
    eq_ascii(&source[at..end], word)
}

fn find_word_in_code(source: &[u16], mask: &[u8], from: usize, word: &[u8]) -> Option<(usize, usize)> {
    let n = source.len();
    let wlen = word.len();
    let mut i = from;
    while i + wlen <= n {
        if mask[i] == 0 && match_word_at(source, i, word) {
            return Some((i, i + wlen));
        }
        i += 1;
    }
    None
}

fn starts_with_word_and_ident(source: &[u16], at: usize, word: &[u8]) -> bool {
    if !match_word_at(source, at, word) {
        return false;
    }
    let mut j = at + word.len();
    let ws_start = j;
    while j < source.len() && is_space(source[j]) {
        j += 1;
    }
    j > ws_start && j < source.len() && is_ident_start(source[j])
}

fn find_char_in_code(source: &[u16], mask: &[u8], from: usize, ch: u8) -> Option<usize> {
    let target = ch as u16;
    (from..source.len()).find(|&i| mask[i] == 0 && source[i] == target)
}

fn trim_span(source: &[u16], mut s: usize, mut e: usize) -> (usize, usize) {
    while s < e && is_space(source[s]) {
        s += 1;
    }
    while e > s && is_space(source[e - 1]) {
        e -= 1;
    }
    (s, e)
}

fn declared_library_name_u16(text: &[u16], word: &[u8]) -> String {
    let mask = trivia_mask(text);
    let mut at = 0;
    while let Some((s, e)) = find_word_in_code(text, &mask, at, word) {
        let mut j = e;
        let ws = j;
        while j < text.len() && is_space(text[j]) {
            j += 1;
        }
        if j > ws && j < text.len() && is_ident_start(text[j]) {
            let nstart = j;
            while j < text.len() && is_word_char(text[j]) {
                j += 1;
            }
            return u16_str(text, nstart, j);
        }
        at = s + 1;
    }
    String::new()
}

pub fn declared_name_u16(text: &[u16]) -> String {
    let Some(toks) = CleanTokens::lex(text) else {
        return String::new();
    };
    for i in 0..toks.len() {
        if toks.rows[i][0] == KW
            && (eq_ascii(toks.word(text, i), b"FUNCTION_BLOCK")
                || eq_ascii(toks.word(text, i), b"FUNCTION"))
        {
            let ni = pou_name_index(text, &toks, i);
            if ni < toks.len() && toks.rows[ni][0] == IDENT {
                return toks.text(text, ni);
            }
            return String::new();
        }
    }
    String::new()
}

pub fn declared_type_name_u16(text: &[u16]) -> String {
    let Some(toks) = CleanTokens::lex(text) else {
        return String::new();
    };
    if toks.len() == 0 {
        return String::new();
    }
    let word = toks.upper(text, 0);
    if !matches!(word.as_str(), "CLASS" | "NAMESPACE" | "INTERFACE" | "USING") {
        return String::new();
    }
    if word == "USING" {
        return "USING".to_owned();
    }
    let mut i = pou_name_index(text, &toks, 0);
    if i >= toks.len() || toks.rows[i][0] != IDENT {
        return String::new();
    }
    let mut name = toks.text(text, i);
    while i + 2 < toks.len() && toks.is_op(text, i + 1, b'.') && toks.rows[i + 2][0] == IDENT {
        i += 2;
        name.push('.');
        name.push_str(&toks.text(text, i));
    }
    name
}

/// Split document into `DocBlock`s matching `sourceSplit.ts` + `document.ts` `parseDocument`.
pub fn parse_document_blocks(source: &[u16]) -> Vec<DocBlock> {
    let mask = trivia_mask(source);
    let mut raw_blocks: Vec<(DocBlockKind, usize, usize)> = Vec::new();
    let mut at = 0usize;
    let mut split_ok = true;

    loop {
        let start = first_code(source, &mask, at);
        if start >= source.len() {
            break;
        }
        let found: Option<(DocBlockKind, Option<&[u8]>, bool)> =
            if starts_with_word_and_ident(source, start, b"NAMESPACE") {
                Some((DocBlockKind::Type, None, true))
            } else if starts_with_word_and_ident(source, start, b"USING") {
                Some((DocBlockKind::Type, None, false))
            } else if match_word_at(source, start, b"TYPE") {
                Some((DocBlockKind::Type, Some(b"END_TYPE"), false))
            } else if match_word_at(source, start, b"VAR_GLOBAL") {
                Some((DocBlockKind::Global, Some(b"END_VAR"), false))
            } else if match_word_at(source, start, b"FUNCTION_BLOCK") {
                Some((DocBlockKind::FunctionBlock, Some(b"END_FUNCTION_BLOCK"), false))
            } else if starts_with_word_and_ident(source, start, b"INTERFACE") {
                Some((DocBlockKind::Type, Some(b"END_INTERFACE"), false))
            } else if match_word_at(source, start, b"FUNCTION") {
                Some((DocBlockKind::Function, Some(b"END_FUNCTION"), false))
            } else if starts_with_word_and_ident(source, start, b"PROGRAM") {
                Some((DocBlockKind::ProgramPou, Some(b"END_PROGRAM"), false))
            } else if starts_with_word_and_ident(source, start, b"CONFIGURATION") {
                Some((DocBlockKind::Configuration, Some(b"END_CONFIGURATION"), false))
            } else {
                None
            };

        let Some((kind, close_kw, is_ns)) = found else {
            break;
        };
        let close = if is_ns {
            let mut depth = 1i32;
            let mut cur = start + "NAMESPACE".len();
            let mut end_pos = None;
            while cur < source.len() && depth > 0 {
                if mask[cur] == 0 {
                    if starts_with_word_and_ident(source, cur, b"NAMESPACE") {
                        depth += 1;
                        cur += "NAMESPACE".len();
                        continue;
                    }
                    if match_word_at(source, cur, b"END_NAMESPACE") {
                        depth -= 1;
                        cur += "END_NAMESPACE".len();
                        if depth == 0 {
                            end_pos = Some(cur);
                        }
                        continue;
                    }
                }
                cur += 1;
            }
            end_pos
        } else if let Some(kw) = close_kw {
            find_word_in_code(source, &mask, start, kw).map(|(_, e)| e)
        } else {
            find_char_in_code(source, &mask, start, b';').map(|p| p + 1)
        };
        let Some(close_end) = close else {
            split_ok = false;
            break;
        };
        let next = first_code(source, &mask, close_end);
        let end = if next < source.len() && source[next] == b';' as u16 {
            next + 1
        } else {
            close_end
        };
        let (ts, te) = trim_span(source, at, end);
        raw_blocks.push((kind, ts, te));
        at = end;
    }

    if !split_ok {
        let (ts, te) = trim_span(source, 0, source.len());
        return if ts == te {
            Vec::new()
        } else {
            vec![DocBlock {
                kind: DocBlockKind::Program,
                name: String::new(),
                text: u16_str(source, ts, te),
                start: ts,
                end: te,
            }]
        };
    }

    let mut blocks: Vec<DocBlock> = raw_blocks
        .into_iter()
        .map(|(kind, s, e)| {
            let slice = &source[s..e];
            let name = match kind {
                DocBlockKind::FunctionBlock | DocBlockKind::Function => declared_name_u16(slice),
                DocBlockKind::ProgramPou => declared_library_name_u16(slice, b"PROGRAM"),
                DocBlockKind::Configuration => declared_library_name_u16(slice, b"CONFIGURATION"),
                _ => String::new(),
            };
            DocBlock {
                kind,
                name,
                text: u16_str(source, s, e),
                start: s,
                end: e,
            }
        })
        .collect();

    let (rs, re) = trim_span(source, at, source.len());
    if rs < re {
        // Check trailing CONFIGURATION in rest:
        // /\bCONFIGURATION\s+[A-Za-z_]\w*\s+(?:VAR_GLOBAL|RESOURCE|TASK|PROGRAM)\b/i
        let rest_slice = &source[rs..re];
        let rest_mask = trivia_mask(rest_slice);
        let mut cfg_pos = None;
        let mut scan = 0;
        while let Some((s, e)) = find_word_in_code(rest_slice, &rest_mask, scan, b"CONFIGURATION") {
            let mut j = e;
            let ws1 = j;
            while j < rest_slice.len() && is_space(rest_slice[j]) {
                j += 1;
            }
            if j > ws1 && j < rest_slice.len() && is_ident_start(rest_slice[j]) {
                while j < rest_slice.len() && is_word_char(rest_slice[j]) {
                    j += 1;
                }
                let ws2 = j;
                while j < rest_slice.len() && is_space(rest_slice[j]) {
                    j += 1;
                }
                if j > ws2
                    && (match_word_at(rest_slice, j, b"VAR_GLOBAL")
                        || match_word_at(rest_slice, j, b"RESOURCE")
                        || match_word_at(rest_slice, j, b"TASK")
                        || match_word_at(rest_slice, j, b"PROGRAM"))
                {
                    cfg_pos = Some(s);
                    break;
                }
            }
            scan = s + 1;
        }
        if let Some(rel) = cfg_pos {
            let (bs, be) = trim_span(source, rs, rs + rel);
            if bs < be {
                blocks.push(DocBlock {
                    kind: DocBlockKind::Program,
                    name: String::new(),
                    text: u16_str(source, bs, be),
                    start: bs,
                    end: be,
                });
            }
            let (cs, ce) = trim_span(source, rs + rel, re);
            let cname = declared_library_name_u16(&source[cs..ce], b"CONFIGURATION");
            blocks.push(DocBlock {
                kind: DocBlockKind::Configuration,
                name: cname,
                text: u16_str(source, cs, ce),
                start: cs,
                end: ce,
            });
        } else {
            blocks.push(DocBlock {
                kind: DocBlockKind::Program,
                name: String::new(),
                text: u16_str(source, rs, re),
                start: rs,
                end: re,
            });
        }
    }
    blocks
}

fn main_program_code(source: &[u16]) -> Option<(u32, u32)> {
    let toks = CleanTokens::lex(source)?;
    let st = parse_structure(source, &toks);
    let from = st.body_start as usize;
    let to = st
        .configuration
        .as_ref()
        .map_or(source.len(), |c| c.offset as usize);
    if from >= to || is_blank_u16(&source[from..to]) {
        return None;
    }
    let f = from as u32;
    let t = to as u32;
    let after = st.type_defs.iter().any(|d| d.offset > f && d.offset < t)
        || st.enum_defs.iter().any(|d| d.offset > f && d.offset < t)
        || st.subrange_defs.iter().any(|d| d.offset > f && d.offset < t)
        || st.alias_defs.iter().any(|d| d.offset > f && d.offset < t)
        || st.pous.iter().any(|p| p.kw_offset > f && p.kw_offset < t);
    if after {
        None
    } else {
        Some((f, t))
    }
}

fn extract_controller(source: &[u16], out: &mut JsonOut) {
    let Some(toks) = CleanTokens::lex(source) else {
        out.null();
        return;
    };
    let st = parse_structure(source, &toks);
    let Some(cfg) = &st.configuration else {
        out.null();
        return;
    };
    if cfg.has_access
        || cfg.has_initials
        || cfg.resources.len() > 1
        || cfg
            .programs
            .iter()
            .any(|p| p.retain || !p.connections.is_empty() || !p.block_tasks.is_empty())
    {
        out.null();
        return;
    }

    let mut tasks: Vec<(String, i64, i64)> = Vec::new();
    for t in &cfg.tasks {
        if t.args.iter().any(|a| a.name == "SINGLE") {
            out.null();
            return;
        }
        let Some(iv) = t.args.iter().find(|a| a.name == "INTERVAL") else {
            out.null();
            return;
        };
        let Some(pr) = t.args.iter().find(|a| a.name == "PRIORITY") else {
            out.null();
            return;
        };
        // INTERVAL must be a single TIME duration literal (not LTIME) with whole ms >= 1.
        if iv.val_end_tok != iv.val_start_tok + 1
            || toks.rows[iv.val_start_tok][0] != NUM
        {
            out.null();
            return;
        }
        let iv_raw = toks.upper(source, iv.val_start_tok);
        if !(iv_raw.starts_with("TIME#") || iv_raw.starts_with("T#")) {
            out.null();
            return;
        }
        let Some(ms) = crate::source::duration(&iv_raw) else {
            out.null();
            return;
        };
        if !ms.is_finite() || ms.fract() != 0.0 || ms < 1.0 || ms > 9_007_199_254_740_991.0 {
            out.null();
            return;
        }
        // PRIORITY must be a single untyped non-real integer literal >= 0.
        if pr.val_end_tok != pr.val_start_tok + 1 || toks.rows[pr.val_start_tok][0] != NUM {
            out.null();
            return;
        }
        let pr_raw = toks.text(source, pr.val_start_tok).replace('_', "");
        if pr_raw.contains(['#', '.', 'e', 'E']) {
            out.null();
            return;
        }
        let Ok(prio) = pr_raw.parse::<i64>() else {
            out.null();
            return;
        };
        if prio < 0 {
            out.null();
            return;
        }
        tasks.push((t.name.clone(), ms as i64, prio));
    }

    // Locate END_CONFIGURATION span in UTF-16 source.
    let mask = trivia_mask(source);
    let Some((_, close_end)) =
        find_word_in_code(source, &mask, cfg.offset as usize, b"END_CONFIGURATION")
    else {
        out.null();
        return;
    };
    let next = first_code(source, &mask, close_end);
    let end = if next < source.len() && source[next] == b';' as u16 {
        next + 1
    } else {
        close_end
    };

    let cfg_slice = &source[cfg.offset as usize..end];
    let cfg_mask = trivia_mask(cfg_slice);
    let mut kept: Vec<String> = Vec::new();
    let mut scan = 0;
    while let Some((open_s, open_e)) = find_word_in_code(cfg_slice, &cfg_mask, scan, b"VAR_GLOBAL") {
        let Some((_, close_e)) = find_word_in_code(cfg_slice, &cfg_mask, open_e, b"END_VAR") else {
            break;
        };
        let block = u16_str(cfg_slice, open_s, close_e).trim().to_owned();
        if !block.is_empty() {
            kept.push(block);
        }
        scan = close_e;
    }

    let before = u16_str(source, 0, cfg.offset as usize);
    let after = u16_str(source, end, source.len());
    let rest = format!("{}\n\n{}", before.trim_end(), after.trim_start())
        .trim()
        .to_owned();
    if !rest.is_empty() {
        kept.push(rest);
    }
    let out_source = if kept.is_empty() {
        String::new()
    } else {
        format!("{}\n", kept.join("\n\n"))
    };

    out.raw("{\"source\":");
    out.str(&out_source);
    out.raw(",\"controller\":{\"tasks\":[");
    for (i, (name, iv, pr)) in tasks.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"name\":");
        out.str(name);
        out.raw(",\"intervalMs\":");
        out.i64(*iv);
        out.raw(",\"priority\":");
        out.i64(*pr);
        out.ch('}');
    }
    out.raw("],\"programs\":[");
    for (i, p) in cfg.programs.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"name\":");
        out.str(&p.name);
        if let Some(ty) = &p.type_name {
            out.raw(",\"type\":");
            out.str(ty);
        }
        if let Some(task) = &p.task {
            out.raw(",\"task\":");
            out.str(task);
        }
        out.ch('}');
    }
    out.raw("]}}");
}

fn names_in_block(text: &str) -> Option<HashSet<String>> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let toks = CleanTokens::lex(&units)?;
    let mut out = HashSet::new();
    for i in 0..toks.len() {
        let k = toks.rows[i][0];
        if k == IDENT {
            out.insert(toks.upper(&units, i));
        } else if k == QUALIFIED {
            let s = toks.upper(&units, i);
            if let Some((q, m)) = s.split_once('#') {
                out.insert(q.to_owned());
                out.insert(m.to_owned());
            } else {
                out.insert(s);
            }
        }
    }
    Some(out)
}

fn controller_export_filter(source: &[u16], args: &JsonVal, out: &mut JsonOut) {
    let blocks: Vec<DocBlock> = parse_document_blocks(source)
        .into_iter()
        .filter(|b| !b.text.trim().is_empty())
        .collect();
    let is_pou = |k: DocBlockKind| {
        matches!(
            k,
            DocBlockKind::ProgramPou | DocBlockKind::FunctionBlock | DocBlockKind::Function
        )
    };
    let mut pou_index: HashMap<String, usize> = HashMap::new();
    for (idx, b) in blocks.iter().enumerate() {
        if is_pou(b.kind) {
            pou_index.insert(b.name.to_ascii_uppercase(), idx);
        }
    }
    let mut kept = vec![false; blocks.len()];
    let mut pending: Vec<String> = Vec::new();
    if let Some(roots) = args.get("roots").and_then(JsonVal::as_arr) {
        for r in roots {
            if let Some(s) = r.as_str() {
                pending.push(s.to_ascii_uppercase());
            }
        }
    }
    let reach = |b: &DocBlock, pending: &mut Vec<String>| match names_in_block(&b.text) {
        Some(names) => pending.extend(names),
        None => pending.extend(pou_index.keys().cloned()),
    };
    for (idx, b) in blocks.iter().enumerate() {
        if !is_pou(b.kind) {
            kept[idx] = true;
            reach(b, &mut pending);
        }
    }
    while let Some(name) = pending.pop() {
        if let Some(&idx) = pou_index.get(&name)
            && !kept[idx]
        {
            kept[idx] = true;
            reach(&blocks[idx], &mut pending);
        }
    }
    let kept_text: Vec<&str> = blocks
        .iter()
        .zip(&kept)
        .filter_map(|(b, &k)| k.then_some(b.text.trim()))
        .collect();
    let dropped: Vec<&str> = blocks
        .iter()
        .zip(&kept)
        .filter_map(|(b, &k)| (!k && !b.name.is_empty()).then_some(b.name.as_str()))
        .collect();
    let src = format!("{}\n", kept_text.join("\n\n"));
    out.raw("{\"source\":");
    out.str(&src);
    out.raw(",\"dropped\":");
    out.str_list(&dropped);
    out.ch('}');
}

fn program_file_extension(source: &[u16]) -> &'static str {
    let mask = trivia_mask(source);
    if find_word_in_code(source, &mask, 0, b"END_LADDER").is_some() {
        return "ld";
    }
    if find_word_in_code(source, &mask, 0, b"INITIAL_STEP").is_none()
        && find_word_in_code(source, &mask, 0, b"FBD").is_none()
    {
        return "st";
    }
    let Some(toks) = CleanTokens::lex(source) else {
        return "st";
    };
    for i in 0..toks.len() {
        if toks.rows[i][0] != IDENT || i + 1 >= toks.len() || toks.rows[i + 1][0] != IDENT {
            continue;
        }
        let w = toks.word(source, i);
        if eq_ascii(w, b"INITIAL_STEP") && toks.is_op(source, i + 2, b':') {
            return "sfc";
        }
        if eq_ascii(w, b"FBD")
            && (i == 0
                || !(toks.is_word(source, i - 1, b"PROGRAM")
                    || toks.is_word(source, i - 1, b"FUNCTION_BLOCK")))
        {
            return "fbd";
        }
    }
    "st"
}

pub fn query_controller(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let kind = args.get_str("kind").unwrap_or("");
    let mut out = JsonOut::with_capacity(256);
    match kind {
        "mainProgramCode" => match main_program_code(source) {
            Some((from, to)) => {
                out.raw("{\"from\":");
                out.u32(from);
                out.raw(",\"to\":");
                out.u32(to);
                out.ch('}');
            }
            None => out.null(),
        },
        "extractController" => extract_controller(source, &mut out),
        "programIoNames" => {
            let target = args.get_str("type").unwrap_or("");
            let mut names: Vec<String> = Vec::new();
            if let Some(toks) = CleanTokens::lex(source) {
                let st = parse_structure(source, &toks);
                if let Some(p) = st
                    .pous
                    .iter()
                    .find(|p| p.kind == PouKind::Program && eq_str_ci(&p.name, target))
                {
                    for d in &p.decls {
                        if d.section == "VAR_INPUT" || d.section == "VAR_OUTPUT" {
                            names.push(d.name.clone());
                        }
                    }
                }
            }
            out.str_list(&names);
        }
        "wrappedPrograms" => {
            out.ch('[');
            if let Some(toks) = CleanTokens::lex(source) {
                let st = parse_structure(source, &toks);
                let progs: Vec<_> = st
                    .pous
                    .iter()
                    .filter(|p| p.kind == PouKind::Program)
                    .collect();
                if st.configuration.is_none()
                    && !progs.is_empty()
                    && st.decls.is_empty()
                    && !st.has_body
                {
                    for (idx, p) in progs.iter().enumerate() {
                        if idx > 0 {
                            out.ch(',');
                        }
                        let vars: Vec<&str> = p.decls.iter().map(|d| d.name.as_str()).collect();
                        out.raw("{\"type\":");
                        out.str(&p.name);
                        out.raw(",\"vars\":");
                        out.str_list(&vars);
                        out.ch('}');
                    }
                }
            }
            out.ch(']');
        }
        "controllerExport" => controller_export_filter(source, args, &mut out),
        "renameIdent" => {
            let from = args.get_str("from").unwrap_or("");
            let to = args.get_str("to").unwrap_or("");
            let next = rename_ident_tokens(source, from, to);
            out.raw("{\"source\":");
            out.str(&next);
            out.ch('}');
        }
        "declaredName" => {
            let name = declared_name_u16(source);
            out.raw("{\"name\":");
            out.str(&name);
            out.ch('}');
        }
        "declaredTypeName" => {
            let name = declared_type_name_u16(source);
            out.raw("{\"name\":");
            out.str(&name);
            out.ch('}');
        }
        "programFileExtension" => {
            let ext = program_file_extension(source);
            out.raw("{\"ext\":");
            out.str(ext);
            out.ch('}');
        }
        _ => out.null(),
    }
    out.into_bytes()
}

/// Skip text helper re-exported for tests/helpers.
#[allow(dead_code)]
fn _keep_skip_used(s: &[u16]) -> usize {
    skip_text_u16(s, 0)
}
