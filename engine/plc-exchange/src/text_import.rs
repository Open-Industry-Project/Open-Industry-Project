//! IEC 61131-3 ST text importer, matching `src/plc/exchange/importText.ts`.
use crate::text_export::{
    find_char_in_code, find_word_in_code, match_incomplete_at, starts_word_ci, trivia_mask,
};
use oip_plc_compiler::lexer::{NUM, STRIDE, lex};
use oip_plc_compiler::time_literal_ms;
use std::collections::HashSet;

pub struct ImportResult {
    pub source: String,
    pub notes: Vec<String>,
    pub feedback_orders: Vec<String>,
    pub scan_ms: Option<f64>,
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | 0x0B | 0x0C)
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && is_ws(bytes[i]) {
        i += 1;
    }
    i
}

fn block_span(src: &str, mask: &[u8], open_kw: &[u8], close_kw: &[u8]) -> Option<(usize, usize, usize, usize)> {
    let (os, oe) = find_word_in_code(src, mask, open_kw, 0)?;
    let (cs, ce) = find_word_in_code(src, mask, close_kw, oe)?;
    Some((os, oe, cs, ce))
}

fn duration_ms(text: &str) -> Option<f64> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut raw = Vec::new();
    lex(&units, &mut raw);
    for r in raw.as_chunks::<STRIDE>().0 {
        if r[0] == oip_plc_compiler::lexer::ERROR {
            return None;
        }
        if r[0] == NUM {
            let s = String::from_utf16_lossy(&units[r[1] as usize..r[2] as usize]);
            let up = s.to_ascii_uppercase();
            if (up.starts_with("T#") || up.starts_with("TIME#"))
                && let Some(ms) = time_literal_ms(&up)
            {
                return Some(ms);
            }
        }
    }
    None
}

fn count_word(src: &str, mask: &[u8], word: &[u8], from: usize, to: usize) -> usize {
    let mut n = 0;
    let mut at = from;
    while let Some((s, e)) = find_word_in_code(src, mask, word, at) {
        if s >= to {
            break;
        }
        n += 1;
        at = e;
    }
    n
}

fn count_word_ident(src: &str, mask: &[u8], word: &[u8], from: usize, to: usize) -> usize {
    let bytes = src.as_bytes();
    let mut n = 0;
    let mut at = from;
    while let Some((s, e)) = find_word_in_code(src, mask, word, at) {
        if s >= to {
            break;
        }
        let p = skip_ws(bytes, e);
        if p > e && p < to && is_ident_start(bytes[p]) {
            n += 1;
        }
        at = e;
    }
    n
}

fn has_program_using(src: &str, mask: &[u8]) -> bool {
    let bytes = src.as_bytes();
    let mut at = 0;
    while let Some((_, e)) = find_word_in_code(src, mask, b"PROGRAM", at) {
        let p = skip_ws(bytes, e);
        if p > e && p < bytes.len() && is_ident_start(bytes[p]) {
            let mut k = p + 1;
            while k < bytes.len() && is_ident_char(bytes[k]) {
                k += 1;
            }
            let u = skip_ws(bytes, k);
            if u > k && starts_word_ci(bytes, u, b"USING") {
                let n0 = skip_ws(bytes, u + 5);
                if n0 > u + 5 && n0 < bytes.len() && is_ident_start(bytes[n0]) {
                    return true;
                }
            }
        }
        at = e;
    }
    false
}

fn has_controller_body_feature(body: &str) -> bool {
    let bytes = body.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    while i < n {
        if starts_word_ci(bytes, i, b"VAR_ACCESS") || starts_word_ci(bytes, i, b"VAR_CONFIG") {
            return true;
        }
        if starts_word_ci(bytes, i, b"SINGLE") {
            let p = skip_ws(bytes, i + 6);
            if bytes.get(p) == Some(&b':') && bytes.get(p + 1) == Some(&b'=') {
                return true;
            }
        }
        if starts_word_ci(bytes, i, b"PROGRAM") {
            let p = skip_ws(bytes, i + 7);
            if p > i + 7 && starts_word_ci(bytes, p, b"RETAIN") {
                return true;
            }
            // `PROGRAM[^;]*:\s*[A-Za-z_]\w*\s*\(`
            let mut k = i + 7;
            while k < n && bytes[k] != b';' {
                if bytes[k] == b':' && bytes.get(k + 1) != Some(&b'=') {
                    let t0 = skip_ws(bytes, k + 1);
                    if t0 < n && is_ident_start(bytes[t0]) {
                        let mut t1 = t0 + 1;
                        while t1 < n && is_ident_char(bytes[t1]) {
                            t1 += 1;
                        }
                        let lp = skip_ws(bytes, t1);
                        if bytes.get(lp) == Some(&b'(') {
                            return true;
                        }
                    }
                }
                k += 1;
            }
        }
        i += 1;
    }
    false
}

fn controller_shape(src: &str) -> (bool, Vec<String>) {
    let mask = trivia_mask(src);
    let config = block_span(src, &mask, b"CONFIGURATION", b"END_CONFIGURATION");
    let bytes = src.as_bytes();
    let mut pous = 0usize;
    let mut at = 0;
    while let Some((s, e)) = find_word_in_code(src, &mask, b"PROGRAM", at) {
        let p = skip_ws(bytes, e);
        if p > e && p < bytes.len() && is_ident_start(bytes[p]) {
            if config.is_none_or(|(cs, _, _, ce)| s < cs || s >= ce) {
                pous += 1;
            }
        }
        at = e;
    }
    let (tasks, instances, resources, body) = if let Some((cs, oe, inner_end, ce)) = config {
        let mut b = String::with_capacity(inner_end - oe);
        for (off, ch) in src[oe..inner_end].char_indices() {
            if mask[oe + off] == 1 {
                b.push(' ');
            } else {
                b.push(ch);
            }
        }
        (
            count_word(src, &mask, b"TASK", cs, ce),
            count_word(src, &mask, b"PROGRAM", cs, ce),
            count_word_ident(src, &mask, b"RESOURCE", cs, ce),
            b,
        )
    } else {
        (0, 0, 0, String::new())
    };
    let controller = pous > 1
        || tasks > 1
        || instances > 1
        || resources > 1
        || has_program_using(src, &mask)
        || has_controller_body_feature(&body);
    let mut notes = Vec::new();
    if controller && config.is_none() && pous > 1 {
        notes.push(format!(
            "{pous} PROGRAMs are declared and no CONFIGURATION says which task runs each. The file was loaded as written; add a CONFIGURATION before running it."
        ));
    }
    (controller, notes)
}

fn unsupported_notes(text: &str) -> Vec<String> {
    let mut notes = Vec::new();
    let mask = trivia_mask(text);
    let bytes = text.as_bytes();
    let configured = find_word_in_code(text, &mask, b"VAR_CONFIG", 0).is_some();

    // 1. Incomplete AT %[IQM][XBWDL]?*
    if !configured {
        let mut seen = HashSet::new();
        let mut order = Vec::new();
        let mut i = 0;
        while i < bytes.len() {
            if mask[i] != 1
                && let Some(end) = match_incomplete_at(bytes, i)
            {
                let norm: String = text[i..end]
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if seen.insert(norm.clone()) {
                    order.push(norm);
                }
                i = end;
                continue;
            }
            i += 1;
        }
        for s in order {
            notes.push(format!(
                "{s}: an incomplete address, which the target's I/O configuration completes. Without a VAR_CONFIG binding, wire a part to the variable by name."
            ));
        }
    }

    // 2. RETAIN / NON_RETAIN
    {
        let mut seen = HashSet::new();
        let mut order = Vec::new();
        let mut i = 0;
        while i < bytes.len() {
            if mask[i] != 1 {
                let matched = if starts_word_ci(bytes, i, b"RETAIN") {
                    Some(6)
                } else if starts_word_ci(bytes, i, b"NON_RETAIN") {
                    Some(10)
                } else {
                    None
                };
                if let Some(len) = matched {
                    let s = text[i..i + len].to_owned();
                    if seen.insert(s.clone()) {
                        order.push(s);
                    }
                    i += len;
                    continue;
                }
            }
            i += 1;
        }
        for s in order {
            notes.push(format!(
                "{s}: retention applies to explicit warm restarts. A new simulation run starts cold."
            ));
        }
    }

    notes
}

pub fn import_iec_text(text: &str) -> ImportResult {
    let mut src = text.replace("\r\n", "\n");
    let (is_controller, mut notes) = controller_shape(&src);
    if is_controller {
        notes.extend(unsupported_notes(text));
        return ImportResult {
            source: format!("{}\n", src.trim()),
            notes,
            feedback_orders: Vec::new(),
            scan_ms: None,
        };
    }

    let mut notes = Vec::new();
    let mut scan_ms: Option<f64> = None;

    // 1. CONFIGURATION
    let mask = trivia_mask(&src);
    let mut globals: Vec<String> = Vec::new();
    if let Some((cs, oe, inner_end, ce)) =
        block_span(&src, &mask, b"CONFIGURATION", b"END_CONFIGURATION")
    {
        let inner = &src[oe..inner_end];
        let inner_mask = trivia_mask(inner);
        if let Some((ts, _)) = find_word_in_code(inner, &inner_mask, b"TASK", 0)
            && let Some(semi) = find_char_in_code(inner, &inner_mask, b';', ts)
        {
            let task_text = &inner[ts..=semi];
            let tb = task_text.as_bytes();
            let mut k = 0;
            while k < tb.len() {
                if starts_word_ci(tb, k, b"INTERVAL") {
                    let mut p = skip_ws(tb, k + 8);
                    if tb.get(p) == Some(&b':') && tb.get(p + 1) == Some(&b'=') {
                        p += 2;
                        let val_start = p;
                        while p < tb.len() && tb[p] != b',' && tb[p] != b')' {
                            p += 1;
                        }
                        let raw_val = task_text[val_start..p].trim();
                        match duration_ms(raw_val) {
                            Some(ms) if ms > 0.0 => scan_ms = Some(ms),
                            _ => notes.push(format!(
                                "Could not read the TASK interval {raw_val}; the scan time is unchanged."
                            )),
                        }
                        break;
                    }
                }
                k += 1;
            }
        }
        let mut at = 0;
        while at < inner.len() {
            let sub = &inner[at..];
            let sub_mask = trivia_mask(sub);
            let Some((gs, _, _, ge)) = block_span(sub, &sub_mask, b"VAR_GLOBAL", b"END_VAR")
            else {
                break;
            };
            globals.push(sub[gs..ge].trim().to_owned());
            at += ge;
        }
        src = format!("{}{}", &src[..cs], &src[ce..]);
    }

    // 2. PROGRAM POU (match `PROGRAM[^\n]*` .. `END_PROGRAM`)
    let mask = trivia_mask(&src);
    let mut body = String::new();
    if let Some((ps, pe)) = find_word_in_code(&src, &mask, b"PROGRAM", 0) {
        let line_end = src[pe..]
            .find('\n')
            .map_or(src.len(), |rel| pe + rel);
        if let Some((es, ee)) = find_word_in_code(&src, &mask, b"END_PROGRAM", line_end) {
            body = src[line_end..es].trim().to_owned();
            src = format!("{}{}", &src[..ps], &src[ee..]);
        }
    }

    // 3. Remaining TYPE / FUNCTION / FUNCTION_BLOCK defs
    let defs = src.trim().to_owned();
    notes.extend(unsupported_notes(text));
    let mut parts: Vec<&str> = Vec::new();
    for g in &globals {
        let t = g.trim();
        if !t.is_empty() {
            parts.push(t);
        }
    }
    if !defs.is_empty() {
        parts.push(&defs);
    }
    if !body.is_empty() {
        parts.push(&body);
    }
    ImportResult {
        source: format!("{}\n", parts.join("\n\n")),
        notes,
        feedback_orders: Vec::new(),
        scan_ms,
    }
}
