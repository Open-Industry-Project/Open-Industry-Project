//! User-defined data type (STRUCT) queries and edits.
use super::controller::parse_document_blocks;
use super::json::{JsonOut, JsonVal};
use super::structure::{
    ALL_FB_TYPES, CleanTokens, PouKind, SCALAR_TYPES, eq_str_ci, is_blank_u16, is_valid_ident,
    line_start_u16, parse_structure, rename_ident_tokens, u16_str,
};
use crate::lexer::{ADDR, EOF, ERROR, IDENT, KW, QUALIFIED, STRIDE, eq_ascii, lex};
use std::collections::{HashMap, HashSet};

struct MemberInput {
    name: String,
    ty: String,
    description: Option<String>,
}

fn read_members(val: &JsonVal) -> Vec<MemberInput> {
    let mut out = Vec::new();
    if let Some(arr) = val.as_arr() {
        for item in arr {
            let name = item.get_str("name").unwrap_or("").to_owned();
            let ty = item.get_str("type").unwrap_or("").to_owned();
            let description = item.get_str("description").map(str::to_owned);
            out.push(MemberInput {
                name,
                ty,
                description,
            });
        }
    }
    out
}

/// The named type at the bottom of a type string: `ARRAY[0..3] OF Zone` -> `Zone`, `STRING[20]` -> `STRING`.
pub fn element_type_name(ty: &str) -> String {
    let mut t = ty.trim();
    loop {
        let upper = t.to_ascii_uppercase();
        if let Some(rest) = upper.strip_prefix("ARRAY") {
            let after_arr = rest.trim_start();
            if after_arr.starts_with('[')
                && let Some(close) = after_arr.find(']')
            {
                let after_br = after_arr[close + 1..].trim_start();
                if let Some(after_of) = after_br.strip_prefix("OF")
                    && after_of.starts_with(char::is_whitespace)
                {
                    // Slice the original `t` at the same byte offset (ASCII prefix).
                    let prefix_bytes = t.len() - after_of.len();
                    t = t[prefix_bytes..].trim();
                    continue;
                }
            }
        }
        break;
    }
    // Strip trailing `[...]` or `(...)` (e.g. `STRING[20]`, `STRING(20)`).
    if let Some(last) = t.as_bytes().last().copied()
        && (last == b']' || last == b')')
    {
        let open = if last == b']' { '[' } else { '(' };
        if let Some(pos) = t.rfind(open) {
            return t[..pos].trim_end().to_owned();
        }
    }
    t.to_owned()
}

fn source_words_set(source: &[u16]) -> Option<HashSet<String>> {
    let mut tokens = Vec::new();
    lex(source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let mut words = HashSet::new();
    for &[kind, start, end, ..] in rows {
        if kind == ERROR {
            return None;
        }
        if kind == EOF {
            break;
        }
        if kind == ADDR {
            let raw = u16_str(source, start as usize, end as usize);
            super::canonical_addr_token(&raw)?;
        } else if kind == IDENT {
            words.insert(u16_str(source, start as usize, end as usize).to_ascii_uppercase());
        } else if kind == QUALIFIED {
            let span = &source[start as usize..end as usize];
            if let Some(hash) = span.iter().position(|&c| c == b'#' as u16) {
                words.insert(String::from_utf16_lossy(&span[hash + 1..]).to_ascii_uppercase());
            }
        } else if kind == KW {
            let span = &source[start as usize..end as usize];
            if span.len() == 1 && span[0] == b'&' as u16 {
                words.insert("AND".to_owned());
            } else {
                words.insert(String::from_utf16_lossy(span).to_ascii_uppercase());
            }
        }
    }
    Some(words)
}

fn find_keyword_u16(source: &[u16], keyword: &[u8], from: usize) -> Option<usize> {
    let klen = keyword.len();
    if from + klen > source.len() {
        return None;
    }
    for i in from..=source.len() - klen {
        if eq_ascii(&source[i..i + klen], keyword) {
            return Some(i);
        }
    }
    None
}

fn format_desc(desc: Option<&str>) -> String {
    match desc.map(str::trim).filter(|s| !s.is_empty()) {
        Some(d) => format!(" (* {} *)", d.replace("*)", "* )")),
        None => String::new(),
    }
}

fn list_udts(source: &[u16], out: &mut JsonOut) {
    out.ch('[');
    let Some(toks) = CleanTokens::lex(source) else {
        out.ch(']');
        return;
    };
    let st = parse_structure(source, &toks);
    let doc_blocks = parse_document_blocks(source);
    let block_of = |offset: usize| -> i32 {
        let idx = doc_blocks.partition_point(|b| b.end <= offset);
        if let Some(b) = doc_blocks.get(idx)
            && offset >= b.start
        {
            idx as i32
        } else {
            -1
        }
    };
    for (idx, s) in st.type_defs.iter().enumerate() {
        if idx > 0 {
            out.ch(',');
        }
        out.raw("{\"name\":");
        out.str(&s.name);
        out.raw(",\"members\":[");
        for (fi, f) in s.fields.iter().enumerate() {
            if fi > 0 {
                out.ch(',');
            }
            out.raw("{\"name\":");
            out.str(&f.name);
            out.raw(",\"type\":");
            out.str(&f.type_text);
            if !f.description.is_empty() {
                out.raw(",\"description\":");
                out.str(&f.description);
            }
            out.ch('}');
        }
        out.raw("],\"block\":");
        out.i64(block_of(s.offset as usize) as i64);
        out.ch('}');
    }
    out.ch(']');
}

fn udt_error(source: &[u16], name: &str, members: &[MemberInput], renaming: Option<&str>) -> Option<String> {
    if !is_valid_ident(name.trim()) {
        return Some(format!(
            "\"{name}\" is not a valid type name - letters, digits and _ only, starting with a letter or _."
        ));
    }
    let self_key = name.trim().to_ascii_uppercase();
    let was_key = renaming.map(|r| r.trim().to_ascii_uppercase());
    if was_key.as_deref() != Some(self_key.as_str())
        && let Some(words) = source_words_set(source)
        && words.contains(&self_key)
    {
        return Some(format!("\"{name}\" is already used in this program."));
    }
    if members.is_empty() {
        return Some("A data type needs at least one member.".to_owned());
    }
    let mut seen = HashSet::new();
    for m in members {
        if !is_valid_ident(m.name.trim()) {
            return Some(format!("\"{}\" is not a valid member name.", m.name));
        }
        let mk = m.name.trim().to_ascii_uppercase();
        if !seen.insert(mk) {
            return Some(format!("Member \"{}\" is listed twice.", m.name));
        }
        if m.ty.trim().is_empty() {
            return Some(format!("Member \"{}\" needs a type.", m.name));
        }
    }

    let mut known: HashSet<String> = HashSet::new();
    for &t in SCALAR_TYPES {
        known.insert(t.to_owned());
    }
    for &t in ALL_FB_TYPES {
        known.insert(t.to_owned());
    }
    let mut uses: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(toks) = CleanTokens::lex(source) {
        let st = parse_structure(source, &toks);
        for s in &st.type_defs {
            let sk = s.name.to_ascii_uppercase();
            known.insert(sk.clone());
            if was_key.as_deref() != Some(sk.as_str()) {
                let mut refs = Vec::new();
                for f in &s.fields {
                    f.type_info.collect_named(&mut refs);
                }
                let mapped: Vec<String> = refs
                    .into_iter()
                    .map(|n| {
                        let k = n.to_ascii_uppercase();
                        if was_key.as_deref() == Some(k.as_str()) {
                            self_key.clone()
                        } else {
                            k
                        }
                    })
                    .collect();
                uses.insert(sk, mapped);
            }
        }
        for e in &st.enum_defs {
            if !e.inline {
                known.insert(e.name.to_ascii_uppercase());
            }
        }
        for s in &st.subrange_defs {
            known.insert(s.name.to_ascii_uppercase());
        }
        for a in &st.alias_defs {
            known.insert(a.name.to_ascii_uppercase());
        }
        for p in &st.pous {
            if matches!(p.kind, PouKind::FunctionBlock | PouKind::Class) {
                known.insert(p.name.to_ascii_uppercase());
            }
        }
    }
    known.insert(self_key.clone());

    for m in members {
        let el = element_type_name(&m.ty);
        if !known.contains(&el.to_ascii_uppercase()) {
            return Some(format!(
                "Member \"{}\": there is no data type \"{el}\".",
                m.name
            ));
        }
    }
    uses.insert(
        self_key.clone(),
        members
            .iter()
            .map(|m| element_type_name(&m.ty).to_ascii_uppercase())
            .collect(),
    );
    fn reaches(
        from: &str,
        target: &str,
        uses: &HashMap<String, Vec<String>>,
        visited: &mut HashSet<String>,
    ) -> bool {
        let Some(nexts) = uses.get(from) else {
            return false;
        };
        for next in nexts {
            if next == target {
                return true;
            }
            if visited.insert(next.clone()) && reaches(next, target, uses, visited) {
                return true;
            }
        }
        false
    }
    if reaches(&self_key, &self_key, &uses, &mut HashSet::new()) {
        return Some(format!(
            "\"{name}\" would contain itself, directly or through another data type."
        ));
    }
    None
}

fn set_udt(source: &[u16], old_name: &str, new_name: &str, members: &[MemberInput]) -> String {
    let Some(toks) = CleanTokens::lex(source) else {
        return String::from_utf16_lossy(source);
    };
    let st = parse_structure(source, &toks);
    let Some(def) = st.type_defs.iter().find(|s| eq_str_ci(&s.name, old_name)) else {
        return String::from_utf16_lossy(source);
    };
    let start = def.offset as usize;
    let Some(end_kw) = find_keyword_u16(source, b"END_STRUCT", start) else {
        return String::from_utf16_lossy(source);
    };
    let mut end = end_kw + "END_STRUCT".len();
    if source.get(end) == Some(&(b';' as u16)) {
        end += 1;
    }
    let line_start = line_start_u16(source, start);
    let indent = if is_blank_u16(&source[line_start..start]) {
        u16_str(source, line_start, start)
    } else {
        "  ".to_owned()
    };
    let rows: Vec<String> = members
        .iter()
        .map(|m| {
            format!(
                "{indent}  {} : {};{}",
                m.name.trim(),
                m.ty.trim(),
                format_desc(m.description.as_deref())
            )
        })
        .collect();
    let replacement = format!(
        "{} : STRUCT\n{}\n{indent}END_STRUCT;",
        new_name.trim(),
        rows.join("\n")
    );
    let mut out = format!(
        "{}{replacement}{}",
        u16_str(source, 0, start),
        u16_str(source, end, source.len())
    );
    if !eq_str_ci(new_name, old_name) {
        let u16_out: Vec<u16> = out.encode_utf16().collect();
        out = rename_ident_tokens(&u16_out, old_name, new_name.trim());
    }
    out
}

fn strip_empty_type_blocks(text: &str) -> String {
    // Match JS `/(^|\n)[ \t]*TYPE\s*\n\s*END_TYPE[ \t]*;?[ \t]*(\n|$)/g` -> `$1`
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    let mut i = 0;
    while i < lines.len() {
        let cur = lines[i].trim_end_matches('\r');
        let trimmed_start = cur.trim_start_matches([' ', '\t']);
        if trimmed_start == "TYPE" || trimmed_start.starts_with("TYPE ") || trimmed_start.starts_with("TYPE\t")
        {
            if trimmed_start.trim() == "TYPE" {
                let mut j = i + 1;
                while j < lines.len() && lines[j].trim().is_empty() {
                    j += 1;
                }
                if j < lines.len() {
                    let close = lines[j].trim();
                    if close == "END_TYPE" || close == "END_TYPE;" {
                        i = j + 1;
                        continue;
                    }
                }
            }
        }
        out.push(lines[i]);
        i += 1;
    }
    out.join("\n")
}

fn delete_udt(source: &[u16], name: &str) -> String {
    let Some(toks) = CleanTokens::lex(source) else {
        return String::from_utf16_lossy(source);
    };
    let st = parse_structure(source, &toks);
    let Some(def) = st.type_defs.iter().find(|s| eq_str_ci(&s.name, name)) else {
        return String::from_utf16_lossy(source);
    };
    let start = line_start_u16(source, def.offset as usize);
    let Some(end_kw) = find_keyword_u16(source, b"END_STRUCT", def.offset as usize) else {
        return String::from_utf16_lossy(source);
    };
    let mut end = end_kw + "END_STRUCT".len();
    if source.get(end) == Some(&(b';' as u16)) {
        end += 1;
    }
    let eol = source[end..]
        .iter()
        .position(|&c| c == b'\n' as u16)
        .map_or(source.len(), |d| end + d + 1);
    let cut = format!(
        "{}{}",
        u16_str(source, 0, start),
        u16_str(source, eol, source.len())
    );
    let cleaned = strip_empty_type_blocks(&cut);
    let u16_cleaned: Vec<u16> = cleaned.encode_utf16().collect();
    let blocks = parse_document_blocks(&u16_cleaned);
    blocks
        .iter()
        .map(|b| b.text.trim())
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub fn query_udt(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let kind = args.get_str("kind").unwrap_or("");
    let mut out = JsonOut::with_capacity(256);
    match kind {
        "list" => list_udts(source, &mut out),
        "error" => {
            let udt = args.get("udt");
            let name = udt.and_then(|u| u.get_str("name")).unwrap_or("");
            let members = udt
                .and_then(|u| u.get("members"))
                .map(read_members)
                .unwrap_or_default();
            let renaming = args.get_str("renaming");
            let err = udt_error(source, name, &members, renaming);
            out.raw("{\"error\":");
            out.opt_str(err.as_deref());
            out.ch('}');
        }
        "set" => {
            let old_name = args.get_str("name").unwrap_or("");
            let udt = args.get("udt");
            let new_name = udt.and_then(|u| u.get_str("name")).unwrap_or("");
            let members = udt
                .and_then(|u| u.get("members"))
                .map(read_members)
                .unwrap_or_default();
            let next = set_udt(source, old_name, new_name, &members);
            out.raw("{\"source\":");
            out.str(&next);
            out.ch('}');
        }
        "delete" => {
            let name = args.get_str("name").unwrap_or("");
            let next = delete_udt(source, name);
            out.raw("{\"source\":");
            out.str(&next);
            out.ch('}');
        }
        _ => out.null(),
    }
    out.into_bytes()
}
