//! IEC 61131-3 text export, canonical syntax normalization, bit-access expansion,
//! and source-level POU / library splitting.
use oip_plc_compiler::lexer::{IDENT, NUM, OP, STRIDE, eq_ascii, lex};
use std::collections::{HashMap, HashSet};

pub struct IecTextOptions {
    pub program_name: String,
    pub project_name: String,
    pub company_name: String,
    pub scan_ms: f64,
    pub banner: bool,
}

impl Default for IecTextOptions {
    fn default() -> Self {
        Self {
            program_name: "Main".to_owned(),
            project_name: String::new(),
            company_name: "Open Industry Project".to_owned(),
            scan_ms: 100.0,
            banner: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LibraryBlock {
    pub kind: &'static str, // "type" | "global" | "fb" | "interface" | "func" | "declaration" | "program" | "configuration"
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct SplitProgram {
    pub types: Vec<String>,
    pub globals: Vec<String>,
    pub pous: Vec<(&'static str, String)>,
    pub blocks: Vec<LibraryBlock>,
    pub program: String,
}

#[derive(Debug, Clone)]
pub struct BodySection {
    pub keyword: String,
    pub text: String,
    pub as_global: String,
    pub constant: bool,
    pub decls: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
pub struct ControllerBody {
    pub blocks: Vec<LibraryBlock>,
    pub sections: Vec<BodySection>,
    pub statements: String,
    pub configuration: String,
    pub runners: Vec<String>,
    pub type_name: String,
    pub shared: bool,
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

fn is_word_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !is_ident_char(bytes[idx - 1])
}

fn is_word_boundary_after(bytes: &[u8], end: usize) -> bool {
    end >= bytes.len() || !is_ident_char(bytes[end])
}

pub fn starts_word_ci(bytes: &[u8], at: usize, word: &[u8]) -> bool {
    if !is_word_boundary_before(bytes, at) || at + word.len() > bytes.len() {
        return false;
    }
    bytes[at..at + word.len()].eq_ignore_ascii_case(word)
        && is_word_boundary_after(bytes, at + word.len())
}

/// Byte mask marking comments (`//`, `(* ... *)`) and single/double-quoted strings (`$` escapes).
pub fn mask_of(src: &str, keep_opening_quotes: bool) -> Vec<u8> {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut mask = vec![0u8; n];
    let mut i = 0;
    while i < n {
        let ch = bytes[i];
        if ch == b'/' && bytes.get(i + 1) == Some(&b'/') {
            let mut end = i + 2;
            while end < n && bytes[end] != b'\n' {
                end += 1;
            }
            mask[i..end].fill(1);
            i = end;
            continue;
        }
        if ch == b'(' && bytes.get(i + 1) == Some(&b'*') {
            let mut end = i + 2;
            let mut found = n;
            while end + 1 < n {
                if bytes[end] == b'*' && bytes[end + 1] == b')' {
                    found = end + 2;
                    break;
                }
                end += 1;
            }
            mask[i..found].fill(1);
            i = found;
            continue;
        }
        if ch == b'\'' || ch == b'"' {
            let mut k = i + 1;
            while k < n && bytes[k] != b'\n' {
                if bytes[k] == b'$' {
                    k = (k + 2).min(n);
                    continue;
                }
                if bytes[k] == ch {
                    k += 1;
                    break;
                }
                k += 1;
            }
            let from = if keep_opening_quotes { (i + 1).min(k) } else { i };
            mask[from..k].fill(1);
            i = k;
            continue;
        }
        i += 1;
    }
    mask
}

pub fn trivia_mask(src: &str) -> Vec<u8> {
    mask_of(src, false)
}

pub fn first_code(src: &str, mask: &[u8], mut i: usize) -> usize {
    let bytes = src.as_bytes();
    while i < bytes.len() && (mask[i] == 1 || is_ws(bytes[i])) {
        i += 1;
    }
    i
}

pub fn last_code(src: &str, mask: &[u8], i: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut p = i;
    while p > 0 {
        p -= 1;
        if mask[p] != 1 && !is_ws(bytes[p]) {
            return Some(p);
        }
    }
    None
}

pub fn find_word_in_code(src: &str, mask: &[u8], word: &[u8], from: usize) -> Option<(usize, usize)> {
    let bytes = src.as_bytes();
    let mut i = from;
    while i + word.len() <= bytes.len() {
        if mask[i] != 1 && starts_word_ci(bytes, i, word) {
            return Some((i, i + word.len()));
        }
        i += 1;
    }
    None
}

pub fn find_char_in_code(src: &str, mask: &[u8], ch: u8, from: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut i = from;
    while i < bytes.len() {
        if mask[i] != 1 && bytes[i] == ch {
            return Some(i);
        }
        i += 1;
    }
    None
}

pub fn find_pair_in_code(src: &str, mask: &[u8], a: u8, b: u8, from: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut i = from;
    while i + 1 < bytes.len() {
        if mask[i] != 1 && bytes[i] == a && bytes[i + 1] == b {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn apply_edits(src: &str, mut edits: Vec<(usize, usize, String)>) -> String {
    if edits.is_empty() {
        return src.to_owned();
    }
    edits.sort_by_key(|e| (e.0, e.1));
    let mut out = String::with_capacity(src.len());
    let mut from = 0;
    for (at, end, text) in edits {
        if at < from {
            continue;
        }
        out.push_str(&src[from..at]);
        out.push_str(&text);
        from = end;
    }
    out.push_str(&src[from..]);
    out
}

fn drop_empty_args(src: &str) -> String {
    let mask = mask_of(src, true);
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut edits = Vec::new();
    let mut i = 0;
    while i < n {
        if mask[i] != 1 && is_ident_start(bytes[i]) && is_word_boundary_before(bytes, i) {
            let start = i;
            i += 1;
            while i < n && is_ident_char(bytes[i]) {
                i += 1;
            }
            let mut k = i;
            while k < n && (bytes[k] == b' ' || bytes[k] == b'\t') {
                k += 1;
            }
            let is_arg = k + 1 < n
                && mask[k] != 1
                && ((bytes[k] == b':' && bytes[k + 1] == b'=')
                    || (bytes[k] == b'=' && bytes[k + 1] == b'>'));
            if is_arg {
                let next = first_code(src, &mask, k + 2);
                if bytes.get(next) == Some(&b',') {
                    let mut end = next + 1;
                    while end < n && (bytes[end] == b' ' || bytes[end] == b'\t') {
                        end += 1;
                    }
                    edits.push((start, end, String::new()));
                    i = end;
                    continue;
                } else if bytes.get(next) == Some(&b')') {
                    let prev = last_code(src, &mask, start);
                    let cut = if prev.is_some_and(|p| bytes[p] == b',') {
                        prev.unwrap()
                    } else {
                        start
                    };
                    edits.push((cut, next, String::new()));
                    i = next;
                    continue;
                }
            }
        } else {
            i += 1;
        }
    }
    apply_edits(src, edits)
}

fn scan_ident(bytes: &[u8], i: usize) -> Option<usize> {
    if i < bytes.len() && is_ident_start(bytes[i]) {
        let mut k = i + 1;
        while k < bytes.len() && is_ident_char(bytes[k]) {
            k += 1;
        }
        Some(k)
    } else {
        None
    }
}

fn skip_hspace(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
        i += 1;
    }
    i
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && is_ws(bytes[i]) {
        i += 1;
    }
    i
}

/// Match `AT [ \t]+ %[IQM][XBWDL]?*` starting at `at` (which is the `AT` offset).
pub fn match_incomplete_at(bytes: &[u8], at: usize) -> Option<usize> {
    if !starts_word_ci(bytes, at, b"AT") {
        return None;
    }
    let mut k = at + 2;
    let sp0 = k;
    while k < bytes.len() && is_ws(bytes[k]) {
        k += 1;
    }
    if k == sp0 || bytes.get(k) != Some(&b'%') {
        return None;
    }
    k += 1;
    if !bytes
        .get(k)
        .is_some_and(|b| matches!(b.to_ascii_uppercase(), b'I' | b'Q' | b'M'))
    {
        return None;
    }
    k += 1;
    if bytes
        .get(k)
        .is_some_and(|b| matches!(b.to_ascii_uppercase(), b'X' | b'B' | b'W' | b'D' | b'L'))
    {
        k += 1;
    }
    if bytes.get(k) == Some(&b'*') {
        Some(k + 1)
    } else {
        None
    }
}

pub fn canonical_syntax(text: &str, iec_text: bool) -> String {
    let mut src = text.to_owned();
    loop {
        let next = drop_empty_args(&src);
        if next == src {
            break;
        }
        src = next;
    }
    let mask = mask_of(&src, false);
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    let mut semis: HashSet<usize> = HashSet::new();

    // 1. Semicolon after END_IF, END_CASE, END_FOR, END_WHILE, END_REPEAT, END_STRUCT
    let end_kws: &[&[u8]] = &[
        b"END_IF",
        b"END_CASE",
        b"END_FOR",
        b"END_WHILE",
        b"END_REPEAT",
        b"END_STRUCT",
    ];
    let mut i = 0;
    while i < n {
        if mask[i] != 1 && is_ident_start(bytes[i]) && is_word_boundary_before(bytes, i) {
            for &kw in end_kws {
                if starts_word_ci(bytes, i, kw) {
                    let end = i + kw.len();
                    let next = first_code(&src, &mask, end);
                    if bytes.get(next) != Some(&b';') {
                        semis.insert(end);
                    }
                    break;
                }
            }
        }
        i += 1;
    }

    // 2. TYPE ... END_TYPE spans + trailing semicolon
    let mut type_blocks: Vec<(usize, usize)> = Vec::new();
    i = 0;
    while i < n {
        if mask[i] != 1 && starts_word_ci(bytes, i, b"TYPE") {
            if let Some((close_start, _)) = find_word_in_code(&src, &mask, b"END_TYPE", i + 4) {
                type_blocks.push((i, close_start));
                if let Some(p) = last_code(&src, &mask, close_start)
                    && p > i + 3
                    && bytes[p] != b';'
                {
                    semis.insert(p + 1);
                }
            }
            i += 4;
            continue;
        }
        i += 1;
    }
    for p in semis {
        edits.push((p, p, ";".to_owned()));
    }

    // 3. STRING(80) / WSTRING(80) / USTRING(80) -> STRING[80]
    i = 0;
    while i < n {
        if mask[i] != 1 && is_word_boundary_before(bytes, i) {
            let matched = if starts_word_ci(bytes, i, b"WSTRING") {
                Some(7)
            } else if starts_word_ci(bytes, i, b"USTRING") {
                Some(7)
            } else if starts_word_ci(bytes, i, b"STRING") {
                Some(6)
            } else {
                None
            };
            if let Some(wlen) = matched {
                let prev = i.checked_sub(1).map(|p| bytes[p]);
                if prev != Some(b'.') && prev != Some(b'#') {
                    let mut k = skip_hspace(bytes, i + wlen);
                    if bytes.get(k) == Some(&b'(') {
                        k = skip_hspace(bytes, k + 1);
                        let d0 = k;
                        while k < n && bytes[k].is_ascii_digit() {
                            k += 1;
                        }
                        if k > d0 {
                            let digits = &src[d0..k];
                            k = skip_hspace(bytes, k);
                            if bytes.get(k) == Some(&b')') {
                                edits.push((i, k + 1, format!("{}[{digits}]", &src[i..i + wlen])));
                            }
                        }
                    }
                }
                i += wlen;
                continue;
            }
        }
        i += 1;
    }

    // 4. Strip `AT %[IQM][XBWDL]?*` when there is no VAR_CONFIG
    if find_word_in_code(&src, &mask, b"VAR_CONFIG", 0).is_none() {
        i = 0;
        while i < n {
            if mask[i] != 1 && starts_word_ci(bytes, i, b"AT") {
                let mut k = skip_hspace(bytes, i + 2);
                if k > i + 2 && bytes.get(k) == Some(&b'%') {
                    k += 1;
                    if bytes
                        .get(k)
                        .is_some_and(|b| matches!(b.to_ascii_uppercase(), b'I' | b'Q' | b'M'))
                    {
                        k += 1;
                        if bytes.get(k).is_some_and(|b| {
                            matches!(b.to_ascii_uppercase(), b'X' | b'B' | b'W' | b'D' | b'L')
                        }) {
                            k += 1;
                        }
                        if bytes.get(k) == Some(&b'*') {
                            let mut lead = i;
                            while lead > 0 && (bytes[lead - 1] == b' ' || bytes[lead - 1] == b'\t')
                            {
                                lead -= 1;
                            }
                            edits.push((lead, k + 1, String::new()));
                            i = k + 1;
                            continue;
                        }
                    }
                }
            }
            i += 1;
        }
    }

    // 5. `VAR PERSISTENT` -> `VAR RETAIN` in IEC text
    if iec_text {
        let var_heads: &[&[u8]] = &[b"VAR_GLOBAL", b"VAR_INPUT", b"VAR_OUTPUT", b"VAR"];
        let quals: &[&[u8]] = &[b"CONSTANT", b"RETAIN", b"NON_RETAIN", b"PERSISTENT"];
        i = 0;
        while i < n {
            if mask[i] != 1 && is_word_boundary_before(bytes, i) {
                let head_len = var_heads
                    .iter()
                    .find(|&&w| starts_word_ci(bytes, i, w))
                    .map(|w| w.len());
                if let Some(hlen) = head_len {
                    let qual_start = i + hlen;
                    let mut k = qual_start;
                    let mut words: Vec<String> = Vec::new();
                    loop {
                        let sp = skip_hspace(bytes, k);
                        if sp == k {
                            break;
                        }
                        let found = quals.iter().find(|&&q| starts_word_ci(bytes, sp, q));
                        if let Some(&q) = found {
                            words.push(src[sp..sp + q.len()].to_owned());
                            k = sp + q.len();
                        } else {
                            break;
                        }
                    }
                    if words.iter().any(|w| w.eq_ignore_ascii_case("PERSISTENT")) {
                        let mut kept: Vec<String> = words
                            .into_iter()
                            .filter(|w| !w.eq_ignore_ascii_case("PERSISTENT"))
                            .collect();
                        if !kept.iter().any(|w| w.eq_ignore_ascii_case("RETAIN")) {
                            kept.push("RETAIN".to_owned());
                        }
                        edits.push((qual_start, k, format!(" {}", kept.join(" "))));
                    }
                    i = k;
                    continue;
                }
            }
            i += 1;
        }
    }

    // 6. INTERFACE cleanup: __SYSTEM.* bases and PUBLIC/ABSTRACT on METHOD
    i = 0;
    while i < n {
        if mask[i] != 1 && starts_word_ci(bytes, i, b"INTERFACE") {
            let after_kw = skip_hspace(bytes, i + 9);
            if after_kw > i + 9
                && after_kw < n
                && is_ident_start(bytes[after_kw])
                && let Some((close_start, _)) =
                    find_word_in_code(&src, &mask, b"END_INTERFACE", after_kw)
            {
                let head = find_word_in_code(&src, &mask, b"EXTENDS", after_kw);
                let first_member = [b"METHOD".as_slice(), b"PROPERTY_GET", b"PROPERTY_SET"]
                    .iter()
                    .filter_map(|w| find_word_in_code(&src, &mask, w, after_kw).map(|(s, _)| s))
                    .min()
                    .unwrap_or(close_start)
                    .min(close_start);
                if let Some((head_start, head_end)) = head
                    && head_start < first_member
                {
                    let mut k = head_end;
                    while k < first_member {
                        if mask[k] != 1 && starts_word_ci(bytes, k, b"__SYSTEM") {
                            let mut p = skip_hspace(bytes, k + 8);
                            if bytes.get(p) == Some(&b'.') {
                                p = skip_hspace(bytes, p + 1);
                                if let Some(ident_end) = scan_ident(bytes, p) {
                                    // Check preceding comma
                                    let mut pre = k;
                                    while pre > head_end && is_ws(bytes[pre - 1]) {
                                        pre -= 1;
                                    }
                                    let has_pre_comma = pre > head_end && bytes[pre - 1] == b',';
                                    let span_start = if has_pre_comma {
                                        let mut c = pre - 1;
                                        while c > head_end && is_ws(bytes[c - 1]) {
                                            c -= 1;
                                        }
                                        c
                                    } else {
                                        k
                                    };
                                    // Check trailing comma
                                    let mut post = ident_end;
                                    while post < first_member && is_ws(bytes[post]) {
                                        post += 1;
                                    }
                                    let has_post_comma =
                                        post < first_member && bytes[post] == b',';
                                    let span_end = if has_post_comma {
                                        let mut c = post + 1;
                                        while c < first_member && is_ws(bytes[c]) {
                                            c += 1;
                                        }
                                        c
                                    } else {
                                        ident_end
                                    };
                                    let lone = !has_pre_comma && !has_post_comma;
                                    let mut at = if lone { head_start } else { span_start };
                                    while lone
                                        && at > 0
                                        && (bytes[at - 1] == b' ' || bytes[at - 1] == b'\t')
                                    {
                                        at -= 1;
                                    }
                                    let rep = if has_pre_comma && has_post_comma {
                                        ", "
                                    } else {
                                        ""
                                    };
                                    edits.push((at, span_end, rep.to_owned()));
                                    k = span_end;
                                    continue;
                                }
                            }
                        }
                        k += 1;
                    }
                }
                let mut k = i;
                while k < close_start {
                    if mask[k] != 1 && starts_word_ci(bytes, k, b"METHOD") {
                        let m_end = k + 6;
                        let mut p = m_end;
                        let mut matched_any = false;
                        loop {
                            let sp = skip_hspace(bytes, p);
                            if sp == p {
                                break;
                            }
                            if starts_word_ci(bytes, sp, b"PUBLIC") {
                                p = sp + 6;
                                matched_any = true;
                            } else if starts_word_ci(bytes, sp, b"ABSTRACT") {
                                p = sp + 8;
                                matched_any = true;
                            } else {
                                break;
                            }
                        }
                        if matched_any {
                            edits.push((m_end, p, String::new()));
                        }
                        k = p;
                        continue;
                    }
                    k += 1;
                }
            }
            i += 9;
            continue;
        }
        i += 1;
    }

    // 7. Enum base types `(Idle, Run) UINT` -> `(Idle, Run)` inside TYPE blocks
    let base_types: &[&[u8]] = &[
        b"SINT", b"INT", b"DINT", b"USINT", b"UINT", b"UDINT", b"BYTE", b"WORD", b"DWORD",
    ];
    for &(b_start, b_end) in &type_blocks {
        let mut k = b_start;
        while k < b_end {
            if mask[k] != 1 && bytes[k] == b')' {
                let p = skip_hspace(bytes, k + 1);
                if let Some(&bt) = base_types.iter().find(|&&w| starts_word_ci(bytes, p, w)) {
                    let after = skip_ws(bytes, p + bt.len());
                    if bytes.get(after) == Some(&b';')
                        || starts_word_ci(bytes, after, b"END_TYPE")
                    {
                        edits.push((k + 1, p + bt.len(), String::new()));
                    }
                }
            }
            k += 1;
        }
    }

    // 8. `Mode.Idle` -> `Mode#Idle` for declared enums
    let mut enums: HashSet<String> = HashSet::new();
    for &(b_start, b_end) in &type_blocks {
        let mut k = b_start;
        while k < b_end {
            if mask[k] != 1 && is_ident_start(bytes[k]) && is_word_boundary_before(bytes, k) {
                let end = scan_ident(bytes, k).unwrap();
                let mut p = skip_ws(bytes, end);
                if p < b_end && bytes[p] == b':' {
                    p = skip_ws(bytes, p + 1);
                    if p < b_end && bytes[p] == b'(' {
                        enums.insert(src[k..end].to_ascii_uppercase());
                    }
                }
                k = end;
                continue;
            }
            k += 1;
        }
    }
    if !enums.is_empty() {
        i = 0;
        while i < n {
            if mask[i] != 1 && is_ident_start(bytes[i]) && is_word_boundary_before(bytes, i) {
                let end1 = scan_ident(bytes, i).unwrap();
                let prev = i.checked_sub(1).map(|p| bytes[p]);
                if prev != Some(b'.')
                    && prev != Some(b'#')
                    && enums.contains(&src[i..end1].to_ascii_uppercase())
                {
                    let mut p = skip_hspace(bytes, end1);
                    if bytes.get(p) == Some(&b'.') {
                        p = skip_hspace(bytes, p + 1);
                        if let Some(end2) = scan_ident(bytes, p) {
                            edits.push((
                                i,
                                end2,
                                format!("{}#{}", &src[i..end1], &src[p..end2]),
                            ));
                            i = end2;
                            continue;
                        }
                    }
                }
                i = end1;
                continue;
            }
            i += 1;
        }
    }

    apply_edits(&src, edits)
}

/// Rewrite `Tag.3` partial bit accesses to `Tag.%X3`, matching `bits.ts`.
pub fn expand_bits(source: &str) -> String {
    let units: Vec<u16> = source.encode_utf16().collect();
    let mut raw = Vec::new();
    lex(&units, &mut raw);
    let rows = raw.as_chunks::<STRIDE>().0;
    if rows.iter().any(|r| r[0] == oip_plc_compiler::lexer::ERROR) {
        return source.to_owned();
    }
    let mut at: Vec<usize> = Vec::new();
    for i in 1..rows.len().saturating_sub(1) {
        let prev = rows[i - 1];
        let dot = rows[i];
        let next = rows[i + 1];
        if dot[0] != OP || !eq_ascii(&units[dot[1] as usize..dot[2] as usize], b".") {
            continue;
        }
        if next[0] != NUM {
            continue;
        }
        let nslice = &units[next[1] as usize..next[2] as usize];
        let is_plain_int = !nslice.is_empty()
            && !nslice.contains(&(b'#' as u16))
            && !nslice.contains(&(b'.' as u16))
            && !nslice.contains(&(b'e' as u16))
            && !nslice.contains(&(b'E' as u16))
            && nslice[0] != b'%' as u16;
        if !is_plain_int {
            continue;
        }
        let prev_ok = prev[0] == IDENT
            || (prev[0] == OP
                && prev[2] - prev[1] == 1
                && matches!(
                    units[prev[1] as usize] as u8,
                    b']' | b')' | b'^'
                ));
        if prev_ok {
            at.push(next[1] as usize);
        }
    }
    if at.is_empty() {
        return source.to_owned();
    }
    let mut out: Vec<u16> = Vec::with_capacity(units.len() + at.len() * 2);
    let mut cursor = 0usize;
    for pos in at {
        out.extend_from_slice(&units[cursor..pos]);
        out.push(b'%' as u16);
        out.push(b'X' as u16);
        cursor = pos;
    }
    out.extend_from_slice(&units[cursor..]);
    String::from_utf16_lossy(&out)
}

#[derive(Clone, Copy)]
struct BlockSpec {
    kw: &'static [u8],
    needs_ident: bool,
    close_kw: &'static [u8], // empty means ';'
    kind: &'static str,
}

const POU_SPECS: &[BlockSpec] = &[
    BlockSpec { kw: b"CLASS", needs_ident: true, close_kw: b"END_CLASS", kind: "declaration" },
    BlockSpec { kw: b"NAMESPACE", needs_ident: true, close_kw: b"END_NAMESPACE", kind: "declaration" },
    BlockSpec { kw: b"USING", needs_ident: true, close_kw: b"", kind: "declaration" },
    BlockSpec { kw: b"TYPE", needs_ident: false, close_kw: b"END_TYPE", kind: "type" },
    BlockSpec { kw: b"VAR_GLOBAL", needs_ident: false, close_kw: b"END_VAR", kind: "global" },
    BlockSpec { kw: b"FUNCTION_BLOCK", needs_ident: false, close_kw: b"END_FUNCTION_BLOCK", kind: "fb" },
    BlockSpec { kw: b"INTERFACE", needs_ident: true, close_kw: b"END_INTERFACE", kind: "interface" },
    BlockSpec { kw: b"FUNCTION", needs_ident: false, close_kw: b"END_FUNCTION", kind: "func" },
];

const LIB_EXTRA: &[BlockSpec] = &[
    BlockSpec { kw: b"PROGRAM", needs_ident: true, close_kw: b"END_PROGRAM", kind: "program" },
    BlockSpec { kw: b"CONFIGURATION", needs_ident: true, close_kw: b"END_CONFIGURATION", kind: "configuration" },
];

fn matches_block_open(bytes: &[u8], start: usize, spec: BlockSpec) -> bool {
    if !starts_word_ci(bytes, start, spec.kw) {
        return false;
    }
    if !spec.needs_ident {
        return true;
    }
    let after = skip_ws(bytes, start + spec.kw.len());
    after > start + spec.kw.len() && after < bytes.len() && is_ident_start(bytes[after])
}

fn close_block(src: &str, mask: &[u8], start: usize, spec: BlockSpec) -> Result<usize, String> {
    let bytes = src.as_bytes();
    if spec.kw == b"NAMESPACE" {
        let mut depth = 1usize;
        let mut at = start + 9;
        while depth > 0 {
            let mut found = None;
            let mut k = at;
            while k < bytes.len() {
                if mask[k] != 1 {
                    if starts_word_ci(bytes, k, b"END_NAMESPACE") {
                        found = Some((k, k + 13, false));
                        break;
                    }
                    if starts_word_ci(bytes, k, b"NAMESPACE") {
                        let after = skip_ws(bytes, k + 9);
                        if after > k + 9 && after < bytes.len() && is_ident_start(bytes[after]) {
                            found = Some((k, k + 9, true));
                            break;
                        }
                    }
                }
                k += 1;
            }
            let Some((_, end, is_open)) = found else {
                return Err("unterminated NAMESPACE".to_owned());
            };
            if is_open {
                depth += 1;
            } else {
                depth -= 1;
            }
            at = end;
        }
        return Ok(at);
    }
    if spec.close_kw.is_empty() {
        find_char_in_code(src, mask, b';', start)
            .map(|p| p + 1)
            .ok_or_else(|| "unterminated block (expected /;/)".to_owned())
    } else {
        find_word_in_code(src, mask, spec.close_kw, start)
            .map(|(_, e)| e)
            .ok_or_else(|| {
                format!(
                    "unterminated block (expected /\\b{}\\b/i)",
                    String::from_utf8_lossy(spec.close_kw)
                )
            })
    }
}

pub fn split_program(src: &str) -> Result<SplitProgram, String> {
    let mask = trivia_mask(src);
    let bytes = src.as_bytes();
    let mut types = Vec::new();
    let mut globals = Vec::new();
    let mut pous = Vec::new();
    let mut blocks = Vec::new();
    let mut at = 0;
    loop {
        let start = first_code(src, &mask, at);
        let Some(&spec) = POU_SPECS.iter().find(|&&s| matches_block_open(bytes, start, s)) else {
            break;
        };
        let close = close_block(src, &mask, start, spec)?;
        let text = src[at..close].trim().to_owned();
        if matches!(spec.kind, "type" | "interface" | "declaration") {
            types.push(text.clone());
        } else if spec.kind == "global" {
            globals.push(text.clone());
        } else {
            pous.push((spec.kind, text.clone()));
        }
        blocks.push(LibraryBlock {
            kind: spec.kind,
            text,
        });
        at = close;
    }
    Ok(SplitProgram {
        types,
        globals,
        pous,
        blocks,
        program: src[at..].trim().to_owned(),
    })
}

pub fn split_library(src: &str) -> Result<(Vec<LibraryBlock>, String), String> {
    let mask = trivia_mask(src);
    let bytes = src.as_bytes();
    let mut blocks = Vec::new();
    let mut at = 0;
    loop {
        let start = first_code(src, &mask, at);
        let Some(&spec) = POU_SPECS
            .iter()
            .chain(LIB_EXTRA)
            .find(|&&s| matches_block_open(bytes, start, s))
        else {
            break;
        };
        let close = close_block(src, &mask, start, spec)?;
        let next = first_code(src, &mask, close);
        let end = if bytes.get(next) == Some(&b';') {
            next + 1
        } else {
            close
        };
        blocks.push(LibraryBlock {
            kind: spec.kind,
            text: src[at..end].trim().to_owned(),
        });
        at = end;
    }
    Ok((blocks, src[at..].trim().to_owned()))
}

pub fn declared_library_name(text: &str, word: &str) -> String {
    let mask = trivia_mask(text);
    let bytes = text.as_bytes();
    let kw = word.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if mask[i] != 1 && starts_word_ci(bytes, i, kw) {
            let p = skip_ws(bytes, i + kw.len());
            if p > i + kw.len()
                && let Some(end) = scan_ident(bytes, p)
            {
                return text[p..end].to_owned();
            }
        }
        i += 1;
    }
    String::new()
}

fn indent_block(block: &str) -> String {
    block
        .split('\n')
        .map(|l| format!("  {l}"))
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn one_global_block(globals: &[String]) -> Vec<String> {
    struct Group {
        lead: String,
        header: String,
        bodies: Vec<String>,
    }
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Group> = HashMap::new();
    let quals: &[&[u8]] = &[b"CONSTANT", b"RETAIN", b"NON_RETAIN", b"PERSISTENT"];

    for text in globals {
        let mask = trivia_mask(text);
        let bytes = text.as_bytes();
        let lead_end = first_code(text, &mask, 0);
        // Find trailing `END_VAR ;?`
        let end_var = {
            let mut last = None;
            let mut k = lead_end;
            while k < bytes.len() {
                if mask[k] != 1 && starts_word_ci(bytes, k, b"END_VAR") {
                    let after = skip_ws(bytes, k + 7);
                    let after_semi = if bytes.get(after) == Some(&b';') {
                        skip_ws(bytes, after + 1)
                    } else {
                        after
                    };
                    if after_semi == bytes.len() {
                        last = Some(k);
                    }
                }
                k += 1;
            }
            last
        };
        if !starts_word_ci(bytes, lead_end, b"VAR_GLOBAL") || end_var.is_none() {
            let key = format!("\0{}", order.len());
            order.push(key.clone());
            groups.insert(
                key,
                Group {
                    lead: String::new(),
                    header: String::new(),
                    bodies: vec![text.clone()],
                },
            );
            continue;
        }
        let end = end_var.unwrap();
        let mut h_end = lead_end + 10;
        loop {
            let sp = skip_ws(bytes, h_end);
            if sp == h_end {
                break;
            }
            if let Some(&q) = quals.iter().find(|&&q| starts_word_ci(bytes, sp, q)) {
                h_end = sp + q.len();
            } else {
                break;
            }
        }
        let lead = &text[..lead_end];
        let header = &text[lead_end..h_end];
        let kind: String = header
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_uppercase();
        let raw_body = &text[h_end..end];
        let mut b = raw_body;
        let b_bytes = b.as_bytes();
        let mut p = 0;
        while p < b_bytes.len() && (b_bytes[p] == b' ' || b_bytes[p] == b'\t') {
            p += 1;
        }
        if b_bytes.get(p) == Some(&b'\r') && b_bytes.get(p + 1) == Some(&b'\n') {
            b = &b[p + 2..];
        } else if b_bytes.get(p) == Some(&b'\n') {
            b = &b[p + 1..];
        }
        let body = b.trim_end().to_owned();
        if let Some(g) = groups.get_mut(&kind) {
            if lead.trim().is_empty() {
                g.bodies.push(body);
            } else {
                g.bodies.push(format!("  {}\n{body}", lead.trim()));
            }
        } else {
            order.push(kind.clone());
            groups.insert(
                kind,
                Group {
                    lead: lead.to_owned(),
                    header: header.to_owned(),
                    bodies: vec![body],
                },
            );
        }
    }
    if order.len() == globals.len() {
        return globals.to_vec();
    }
    order
        .into_iter()
        .map(|k| {
            let g = &groups[&k];
            if g.header.is_empty() {
                g.bodies[0].clone()
            } else {
                let inner: Vec<&str> = g
                    .bodies
                    .iter()
                    .map(String::as_str)
                    .filter(|b| !b.is_empty())
                    .collect();
                format!("{}{}\n{}\nEND_VAR", g.lead, g.header, inner.join("\n"))
            }
        })
        .collect()
}

pub fn with_globals(config_text: &str, globals: &[String]) -> String {
    if globals.is_empty() {
        return config_text.to_owned();
    }
    let mask = trivia_mask(config_text);
    let bytes = config_text.as_bytes();
    let mut header_end = None;
    let mut i = 0;
    while i < bytes.len() {
        if mask[i] != 1 && starts_word_ci(bytes, i, b"CONFIGURATION") {
            let p = skip_ws(bytes, i + 13);
            if p > i + 13
                && let Some(end) = scan_ident(bytes, p)
            {
                header_end = Some(end);
                break;
            }
        }
        i += 1;
    }
    let Some(end) = header_end else {
        return config_text.to_owned();
    };
    let merged: Vec<String> = one_global_block(globals)
        .iter()
        .map(|g| indent_block(g))
        .collect();
    format!(
        "{}\n{}{}",
        &config_text[..end],
        merged.join("\n"),
        &config_text[end..]
    )
}

pub fn trailing_configuration(rest: &str) -> Option<(String, String)> {
    let mask = trivia_mask(rest);
    let bytes = rest.as_bytes();
    let follow: &[&[u8]] = &[b"VAR_GLOBAL", b"RESOURCE", b"TASK", b"PROGRAM"];
    let mut i = 0;
    while i < bytes.len() {
        if mask[i] != 1 && starts_word_ci(bytes, i, b"CONFIGURATION") {
            let p = skip_ws(bytes, i + 13);
            if p > i + 13
                && let Some(name_end) = scan_ident(bytes, p)
            {
                let next = skip_ws(bytes, name_end);
                if next > name_end && follow.iter().any(|&w| starts_word_ci(bytes, next, w)) {
                    return Some((rest[..i].trim().to_owned(), rest[i..].trim().to_owned()));
                }
            }
        }
        i += 1;
    }
    None
}

fn runner_lines(config: &str) -> Vec<(String, usize)> {
    let mask = trivia_mask(config);
    let bytes = config.as_bytes();
    let n = bytes.len();
    let mut out = Vec::new();
    let mut i = 0;
    while i < n {
        if mask[i] != 1 && starts_word_ci(bytes, i, b"PROGRAM") {
            let mut k = skip_ws(bytes, i + 7);
            if k == i + 7 {
                i += 7;
                continue;
            }
            if starts_word_ci(bytes, k, b"RETAIN") || starts_word_ci(bytes, k, b"NON_RETAIN") {
                let qlen = if starts_word_ci(bytes, k, b"RETAIN") { 6 } else { 10 };
                let after = skip_ws(bytes, k + qlen);
                if after > k + qlen {
                    k = after;
                }
            }
            if let Some(name_end) = scan_ident(bytes, k) {
                let name = config[k..name_end].to_owned();
                let mut p = skip_ws(bytes, name_end);
                if p > name_end && starts_word_ci(bytes, p, b"WITH") {
                    let t0 = skip_ws(bytes, p + 4);
                    if t0 > p + 4
                        && let Some(t_end) = scan_ident(bytes, t0)
                    {
                        p = skip_ws(bytes, t_end);
                    } else {
                        i = name_end;
                        continue;
                    }
                }
                if bytes.get(p) == Some(&b';') {
                    out.push((name, p));
                    i = p + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

fn code_only(src: &str, mask: &[u8], from: usize, to: usize) -> String {
    let mut out = String::with_capacity(to.saturating_sub(from));
    for (idx, ch) in src[from..to].char_indices() {
        if mask[from + idx] == 1 {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

fn code_words(text: &str) -> HashSet<String> {
    let mask = trivia_mask(text);
    let bytes = text.as_bytes();
    let mut out = HashSet::new();
    let mut i = 0;
    while i < bytes.len() {
        if mask[i] != 1 && is_ident_start(bytes[i]) {
            let end = scan_ident(bytes, i).unwrap();
            out.insert(text[i..end].to_ascii_uppercase());
            i = end;
        } else {
            i += 1;
        }
    }
    out
}

fn parse_body_decls(src: &str, mask: &[u8], from: usize, to: usize) -> Vec<(String, String)> {
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    let mut at = from;
    while at < to {
        let end = find_char_in_code(src, mask, b';', at)
            .filter(|&p| p < to)
            .unwrap_or(to);
        // Find `:` not followed by `=`
        let mut colon = None;
        let mut k = at;
        while k < end {
            if mask[k] != 1 && bytes[k] == b':' && bytes.get(k + 1) != Some(&b'=') {
                colon = Some(k);
                break;
            }
            k += 1;
        }
        if let Some(c) = colon {
            let assign = find_pair_in_code(src, mask, b':', b'=', c + 1).filter(|&p| p < end);
            let ty_end = assign.unwrap_or(end);
            let ty: String = code_only(src, mask, c + 1, ty_end)
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            let lhs = code_only(src, mask, at, c);
            // Split off `AT ...` if present
            let names_part = {
                let lb = lhs.as_bytes();
                let mut cut = lhs.len();
                let mut j = 0;
                while j < lb.len() {
                    if starts_word_ci(lb, j, b"AT") {
                        cut = j;
                        break;
                    }
                    j += 1;
                }
                &lhs[..cut]
            };
            for part in names_part.split(',') {
                let name = part.trim();
                if !name.is_empty() {
                    out.push((name.to_owned(), ty.clone()));
                }
            }
        }
        at = end + 1;
    }
    out
}

pub fn controller_body(src: &str) -> Option<ControllerBody> {
    let (blocks, rest) = split_library(src).ok()?;
    let mut body = rest.clone();
    let mut configuration = blocks
        .iter()
        .find(|b| b.kind == "configuration")
        .map(|b| b.text.clone());
    if configuration.is_none() {
        let (b, cfg) = trailing_configuration(&rest)?;
        body = b;
        configuration = Some(cfg);
    }
    let configuration = configuration?;
    let runners: Vec<String> = runner_lines(&configuration)
        .into_iter()
        .map(|(n, _)| n)
        .collect();
    let mask = trivia_mask(&body);
    let b_bytes = body.as_bytes();
    if first_code(&body, &mask, 0) >= body.len() && runners.is_empty() {
        return None;
    }
    let section_kws: &[&[u8]] = &[
        b"VAR_INPUT",
        b"VAR_OUTPUT",
        b"VAR_IN_OUT",
        b"VAR_EXTERNAL",
        b"VAR_TEMP",
        b"VAR",
    ];
    let qual_kws: &[&[u8]] = &[b"CONSTANT", b"RETAIN", b"NON_RETAIN"];
    let mut sections = Vec::new();
    let mut at = 0;
    loop {
        let start = first_code(&body, &mask, at);
        let Some(&kw) = section_kws.iter().find(|&&w| starts_word_ci(b_bytes, start, w)) else {
            break;
        };
        let kw_end = start + kw.len();
        let Some((close_start, close_end)) = find_word_in_code(&body, &mask, b"END_VAR", kw_end)
        else {
            break;
        };
        let next = first_code(&body, &mask, close_end);
        let end = if b_bytes.get(next) == Some(&b';') {
            next + 1
        } else {
            close_end
        };
        let inner_code = code_only(&body, &mask, kw_end, close_start);
        let ic = inner_code.as_bytes();
        let mut qpos = skip_ws(ic, 0);
        let mut constant = false;
        loop {
            let found = qual_kws.iter().find(|&&q| starts_word_ci(ic, qpos, q));
            if let Some(&q) = found {
                let after = skip_ws(ic, qpos + q.len());
                if ic.get(after) == Some(&b':') || ic.get(after) == Some(&b',') {
                    break;
                }
                if q == b"CONSTANT" {
                    constant = true;
                }
                qpos = after;
            } else {
                break;
            }
        }
        let decls = parse_body_decls(&body, &mask, kw_end + qpos, close_start);
        let keyword = String::from_utf8_lossy(kw).to_string();
        let text = body[at..end].trim().to_owned();
        let as_global = format!("{}VAR_GLOBAL{}", &body[at..start], &body[kw_end..end])
            .trim()
            .to_owned();
        sections.push(BodySection {
            keyword,
            text,
            as_global,
            constant,
            decls,
        });
        at = end;
    }

    let tags: HashSet<String> = sections
        .iter()
        .filter(|s| s.keyword != "VAR_EXTERNAL")
        .flat_map(|s| s.decls.iter().map(|(n, _)| n.to_ascii_uppercase()))
        .collect();
    let shared = blocks
        .iter()
        .filter(|b| matches!(b.kind, "program" | "fb" | "func"))
        .any(|b| code_words(&b.text).iter().any(|w| tags.contains(w)));
    let used = code_words(src);
    let base = format!("{}Program", runners.first().map_or("Main", String::as_str));
    let mut type_name = base.clone();
    let mut n = 1usize;
    while used.contains(&type_name.to_ascii_uppercase()) {
        type_name = format!("{base}{n}");
        n += 1;
    }
    let kept_blocks = blocks
        .into_iter()
        .filter(|b| b.kind != "configuration")
        .collect();
    Some(ControllerBody {
        blocks: kept_blocks,
        sections,
        statements: body[at..].trim().to_owned(),
        configuration,
        runners,
        type_name,
        shared,
    })
}

fn externals_for(sections: &[BodySection]) -> Vec<String> {
    let mut out = Vec::new();
    for constant in [false, true] {
        let decls: Vec<&(String, String)> = sections
            .iter()
            .filter(|s| s.keyword != "VAR_EXTERNAL" && s.constant == constant)
            .flat_map(|s| s.decls.iter())
            .collect();
        if !decls.is_empty() {
            out.push(if constant {
                "VAR_EXTERNAL CONSTANT".to_owned()
            } else {
                "VAR_EXTERNAL".to_owned()
            });
            for (name, ty) in decls {
                out.push(format!("  {name} : {ty};"));
            }
            out.push("END_VAR".to_owned());
        }
    }
    out
}

fn typed_runners(config: &str, type_name: &str) -> String {
    let mut out = config.to_owned();
    let mut runners = runner_lines(config);
    runners.reverse();
    for (_, semi) in runners {
        out = format!("{} : {type_name}{}", &out[..semi], &out[semi..]);
    }
    out
}

fn fmt_num(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e15 {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

fn render_controller_body(b: &ControllerBody, opts: &IecTextOptions) -> String {
    let mut out: Vec<String> = Vec::new();
    if opts.banner {
        let proj = if opts.project_name.is_empty() {
            String::new()
        } else {
            format!(" - project \"{}\"", opts.project_name)
        };
        out.push(format!("(* Exported from {}{} *)", opts.company_name, proj));
        out.push(format!(
            "(* The code outside every PROGRAM in the simulator is PROGRAM {} here, run by the CONFIGURATION. *)",
            b.type_name
        ));
        out.push(String::new());
    }
    let as_globals = b.shared || b.runners.is_empty();
    for x in &b.blocks {
        if x.kind != "global" {
            out.push(x.text.clone());
            out.push(String::new());
        }
    }
    if !b.runners.is_empty() {
        out.push(format!("PROGRAM {}", b.type_name));
        if as_globals {
            out.extend(externals_for(&b.sections));
            for s in &b.sections {
                if s.keyword == "VAR_EXTERNAL" {
                    out.push(s.text.clone());
                }
            }
        } else {
            for s in &b.sections {
                out.push(s.text.clone());
            }
        }
        if !b.statements.is_empty() {
            out.push(b.statements.clone());
        }
        out.push("END_PROGRAM".to_owned());
        out.push(String::new());
    }
    let mut globals: Vec<String> = b
        .blocks
        .iter()
        .filter(|x| x.kind == "global")
        .map(|x| x.text.clone())
        .collect();
    if as_globals {
        for s in &b.sections {
            if s.keyword != "VAR_EXTERNAL" {
                globals.push(s.as_global.clone());
            }
        }
    }
    out.push(with_globals(&typed_runners(&b.configuration, &b.type_name), &globals));
    out.push(String::new());
    out.join("\n")
}

fn render_controller(blocks: &[LibraryBlock], rest: &str, opts: &IecTextOptions) -> String {
    let globals: Vec<String> = blocks
        .iter()
        .filter(|b| b.kind == "global")
        .map(|b| b.text.clone())
        .collect();
    let config = blocks.iter().find(|b| b.kind == "configuration");
    let program = blocks.iter().find(|b| b.kind == "program");
    let mut out: Vec<String> = Vec::new();
    if opts.banner {
        let proj = if opts.project_name.is_empty() {
            String::new()
        } else {
            format!(" - project \"{}\"", opts.project_name)
        };
        out.push(format!("(* Exported from {}{} *)", opts.company_name, proj));
        if config.is_none() {
            out.push("(* The CONFIGURATION/RESOURCE/TASK wrapper below is GENERATED: in the simulator the *)".to_owned());
            out.push("(* program runs on the scene's scan time, so the target's task is supplied here.    *)".to_owned());
        }
        out.push(String::new());
    }
    for b in blocks {
        if b.kind != "global" && b.kind != "configuration" {
            out.push(b.text.clone());
            out.push(String::new());
        }
    }
    if let Some(cfg) = config {
        out.push(with_globals(&cfg.text, &globals));
        out.push(String::new());
    } else {
        out.push("CONFIGURATION Config0".to_owned());
        for g in one_global_block(&globals) {
            out.push(indent_block(&g));
        }
        let pname = program
            .map(|p| declared_library_name(&p.text, "PROGRAM"))
            .unwrap_or_else(|| opts.program_name.clone());
        out.push("  RESOURCE Res0 ON PLC".to_owned());
        out.push(format!(
            "    TASK Tick(INTERVAL := T#{}ms, PRIORITY := 0);",
            fmt_num(opts.scan_ms)
        ));
        out.push(format!("    PROGRAM Inst0 WITH Tick : {pname};"));
        out.push("  END_RESOURCE".to_owned());
        out.push("END_CONFIGURATION".to_owned());
        out.push(String::new());
    }
    if !rest.is_empty() {
        out.push(rest.to_owned());
        out.push(String::new());
    }
    out.join("\n")
}

pub fn render_iec_text(source: &str, opts: &IecTextOptions) -> Result<String, String> {
    let source = canonical_syntax(source, true);
    if let Some(outside) = controller_body(&source) {
        return Ok(render_controller_body(&outside, opts));
    }
    let (blocks, rest) = split_library(&source)?;
    if blocks
        .iter()
        .any(|b| b.kind == "program" || b.kind == "configuration")
    {
        return Ok(render_controller(&blocks, &rest, opts));
    }
    let split = split_program(&source)?;
    let mut out: Vec<String> = Vec::new();
    if opts.banner {
        let proj = if opts.project_name.is_empty() {
            String::new()
        } else {
            format!(" - project \"{}\"", opts.project_name)
        };
        out.push(format!("(* Exported from {}{} *)", opts.company_name, proj));
        out.push("(* The CONFIGURATION/RESOURCE/TASK wrapper below is GENERATED: in the simulator the *)".to_owned());
        out.push("(* scan is driven by the sim clock and I/O binds through scene tags, so a target's  *)".to_owned());
        out.push("(* scheduling and addressing are supplied on export rather than authored.           *)".to_owned());
        out.push(String::new());
    }
    for b in &split.blocks {
        if b.kind != "global" {
            out.push(b.text.clone());
            out.push(String::new());
        }
    }
    out.push(format!("PROGRAM {}", opts.program_name));
    out.push(split.program);
    out.push("END_PROGRAM".to_owned());
    out.push(String::new());
    out.push("CONFIGURATION Config0".to_owned());
    for g in one_global_block(&split.globals) {
        out.push(indent_block(&g));
    }
    out.push("  RESOURCE Res0 ON PLC".to_owned());
    out.push(format!(
        "    TASK Tick(INTERVAL := T#{}ms, PRIORITY := 0);",
        fmt_num(opts.scan_ms)
    ));
    out.push(format!("    PROGRAM Inst0 WITH Tick : {};", opts.program_name));
    out.push("  END_RESOURCE".to_owned());
    out.push("END_CONFIGURATION".to_owned());
    out.push(String::new());
    Ok(out.join("\n"))
}
