//! Machine PROGRAM extraction, tag inspection, and conflict-checked merging.
use super::controller::{DocBlockKind, parse_document_blocks};
use super::json::{JsonOut, JsonVal};
use super::structure::{
    ALL_FB_TYPES, CleanTokens, MOTION_LIBRARY_NAMES, ParsedStructure, PouKind, TypeInfo,
    calendar_canonical, eq_str_ci, is_64bit_scalar, is_scalar_type, parse_structure, u16_str,
};
use crate::lexer::{ADDR, IDENT, KW, NUM, QUALIFIED, STR, eq_ascii};
use std::collections::{HashMap, HashSet};

fn ok_error(out: &mut JsonOut, err: &str) {
    out.raw("{\"ok\":false,\"error\":");
    out.str(err);
    out.ch('}');
}

fn machine_tags(source: &[u16], prog_type: &str, out: &mut JsonOut) {
    let Some(toks) = CleanTokens::lex(source) else {
        ok_error(out, "Fix the PLC syntax before moving a machine.");
        return;
    };
    let st = parse_structure(source, &toks);
    let Some(prog) = st
        .pous
        .iter()
        .find(|p| p.kind == PouKind::Program && eq_str_ci(&p.name, prog_type))
    else {
        ok_error(
            out,
            &format!("The PLC source has no PROGRAM named \"{prog_type}\"."),
        );
        return;
    };

    let aliases: HashMap<String, &TypeInfo> = st
        .alias_defs
        .iter()
        .map(|d| (d.name.to_ascii_uppercase(), &d.target))
        .collect();
    let enums: HashSet<String> = st
        .enum_defs
        .iter()
        .filter(|e| !e.inline)
        .map(|d| d.name.to_ascii_uppercase())
        .collect();
    let ranges: HashMap<String, &str> = st
        .subrange_defs
        .iter()
        .map(|d| (d.name.to_ascii_uppercase(), d.base.as_str()))
        .collect();
    let mut aggregates: HashSet<String> = HashSet::new();
    for s in &st.type_defs {
        aggregates.insert(s.name.to_ascii_uppercase());
    }
    for p in &st.pous {
        if matches!(p.kind, PouKind::FunctionBlock | PouKind::Class | PouKind::Interface) {
            aggregates.insert(p.name.to_ascii_uppercase());
        }
    }

    let resolve_port = |start: &TypeInfo| -> Option<(String, Option<Option<i64>>)> {
        let mut seen = HashSet::new();
        let mut length: Option<Option<i64>> = None;
        let mut cur = start.clone();
        loop {
            match cur {
                TypeInfo::Array {
                    dims,
                    variable,
                    elem,
                } => {
                    if variable || length.is_some() || dims.len() != 1 {
                        return None;
                    }
                    let d = &dims[0];
                    if d.lo.is_some_and(|lo| lo > 0) || d.hi.is_some_and(|hi| hi < 0) {
                        return None;
                    }
                    length = Some(match (d.lo, d.hi) {
                        (Some(_), Some(hi)) => Some(hi + 1),
                        _ => None,
                    });
                    cur = *elem;
                }
                TypeInfo::Named(name) => {
                    let k = name.to_ascii_uppercase();
                    if !seen.insert(k.clone()) || aggregates.contains(&k) {
                        return None;
                    }
                    if enums.contains(&k) {
                        return Some((k, length));
                    }
                    if let Some(&next) = aliases.get(&k) {
                        cur = next.clone();
                    } else if let Some(&base) = ranges.get(&k) {
                        cur = TypeInfo::Scalar(base.to_owned());
                    } else if let Some(cal) = calendar_canonical(&k) {
                        cur = TypeInfo::Scalar(cal.to_owned());
                    } else {
                        return None;
                    }
                }
                TypeInfo::Scalar(s) => {
                    return (is_scalar_type(&s) && !is_64bit_scalar(&s)).then_some((s, length));
                }
                _ => return None,
            }
        }
    };

    let mut tags: Vec<(&str, &str, Option<Option<i64>>)> = Vec::new();
    let mut types: Vec<(&str, String)> = Vec::new();
    for d in &prog.decls {
        if d.constant || d.location.is_some() {
            continue;
        }
        let dir = match d.section.as_str() {
            "VAR_INPUT" => "input",
            "VAR_OUTPUT" => "output",
            "VAR" => "local",
            _ => continue,
        };
        if let Some((ty, len)) = resolve_port(&d.type_info) {
            tags.push((d.name.as_str(), dir, len));
            types.push((d.name.as_str(), ty));
        }
    }

    out.raw("{\"ok\":true,\"tags\":[");
    for (i, (name, dir, len)) in tags.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"name\":");
        out.str(name);
        out.raw(",\"direction\":");
        out.str(dir);
        if let Some(opt_len) = len {
            out.raw(",\"length\":");
            match opt_len {
                Some(v) => out.i64(*v),
                None => out.null(),
            }
        }
        out.ch('}');
    }
    out.raw("],\"types\":{");
    for (i, (name, ty)) in types.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.key(name);
        out.str(ty);
    }
    out.raw("}}");
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DefKind {
    Program,
    Function,
    FunctionBlock,
    Interface,
    Struct,
    Subrange,
    Alias,
    Enum,
}

struct DefEntry {
    name: String,
    key: String,
    kind: DefKind,
    offset: u32,
    text: String,
    extends: Vec<String>,
    implements: Vec<String>,
    decls_names: Vec<String>,
    var_externals: Vec<String>,
    method_spans: Vec<(u32, u32, String, Vec<String>)>,
}

fn collect_definitions(
    source: &[u16],
    st: &ParsedStructure,
) -> Result<(Vec<DefEntry>, HashMap<String, usize>), String> {
    let mut items: Vec<(u32, String, DefKind, Vec<String>, Vec<String>, Vec<String>, Vec<String>, Vec<(u32, u32, String, Vec<String>)>)> = Vec::new();
    for p in &st.pous {
        let kind = match p.kind {
            PouKind::Program => DefKind::Program,
            PouKind::Function => DefKind::Function,
            PouKind::FunctionBlock | PouKind::Class => DefKind::FunctionBlock,
            PouKind::Interface => DefKind::Interface,
        };
        let decls_names = p.decls.iter().map(|d| d.name.to_ascii_uppercase()).collect();
        let var_externals = p
            .decls
            .iter()
            .filter(|d| d.section == "VAR_EXTERNAL")
            .map(|d| d.name.clone())
            .collect();
        let method_spans = p
            .methods
            .iter()
            .map(|m| {
                (
                    m.start,
                    m.end,
                    m.name.to_ascii_uppercase(),
                    m.decls.iter().map(|d| d.name.to_ascii_uppercase()).collect(),
                )
            })
            .collect();
        items.push((
            p.kw_offset,
            p.name.clone(),
            kind,
            p.extends.clone(),
            p.implements.clone(),
            decls_names,
            var_externals,
            method_spans,
        ));
    }
    for s in &st.type_defs {
        items.push((
            s.offset,
            s.name.clone(),
            DefKind::Struct,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        ));
    }
    for s in &st.subrange_defs {
        items.push((
            s.offset,
            s.name.clone(),
            DefKind::Subrange,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        ));
    }
    for a in &st.alias_defs {
        items.push((
            a.offset,
            a.name.clone(),
            DefKind::Alias,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        ));
    }
    for e in &st.enum_defs {
        if !e.inline {
            items.push((
                e.offset,
                e.name.clone(),
                DefKind::Enum,
                Vec::new(),
                Vec::new(),
                Vec::new(),
                Vec::new(),
                Vec::new(),
            ));
        }
    }
    items.sort_by_key(|x| x.0);

    let doc_blocks = parse_document_blocks(source);
    let mut entries = Vec::new();
    let mut by_key: HashMap<String, usize> = HashMap::new();
    let mut index = 0usize;

    for block in &doc_blocks {
        let first = index;
        while index < items.len() && (items[index].0 as usize) < block.end {
            index += 1;
        }
        if index == first {
            continue;
        }
        if block.kind == DocBlockKind::Program
            || (index - first > 1 && block.kind != DocBlockKind::Type)
        {
            return Err("The PLC source could not be split into separate definitions.".to_owned());
        }
        let block_u16: Vec<u16> = block.text.encode_utf16().collect();
        let block_toks = if index - first > 1 {
            CleanTokens::lex(&block_u16)
        } else {
            None
        };
        for i in first..index {
            let (off, ref name, kind, ref ext, ref imp, ref dnames, ref exts, ref mspans) =
                items[i];
            let key = name.to_ascii_uppercase();
            if by_key.contains_key(&key) {
                return Err(format!(
                    "The PLC source declares \"{name}\" more than once."
                ));
            }
            let text = if let Some(ref btoks) = block_toks {
                let rel_off = (off as usize).saturating_sub(block.start) as u32;
                let begin = btoks.token_at(rel_off).unwrap_or(1);
                let end = if i + 1 < index {
                    let next_rel = (items[i + 1].0 as usize).saturating_sub(block.start) as u32;
                    btoks.token_at(next_rel).unwrap_or(btoks.len())
                } else {
                    (0..btoks.len())
                        .find(|&t| btoks.is_kw(&block_u16, t, b"END_TYPE"))
                        .unwrap_or(btoks.len())
                };
                let prev_end = if begin > 0 {
                    btoks.rows[begin - 1][2] as usize
                } else {
                    0
                };
                let stop = if i + 1 < index {
                    btoks.rows[end.saturating_sub(1)][1] as usize + 1
                } else {
                    btoks.rows[end.min(btoks.len().saturating_sub(1))][1] as usize
                };
                let part = u16_str(&block_u16, prev_end, stop).trim().to_owned();
                format!("TYPE\n{part}\nEND_TYPE")
            } else {
                block.text.clone()
            };
            let idx = entries.len();
            by_key.insert(key.clone(), idx);
            entries.push(DefEntry {
                name: name.clone(),
                key,
                kind,
                offset: off,
                text,
                extends: ext.clone(),
                implements: imp.clone(),
                decls_names: dnames.clone(),
                var_externals: exts.clone(),
                method_spans: mspans.clone(),
            });
        }
    }
    Ok((entries, by_key))
}

fn select_definitions(
    source: &[u16],
    types: &[String],
    destination: Option<&ParsedStructure>,
) -> Result<Vec<DefEntry>, String> {
    let Some(toks) = CleanTokens::lex(source) else {
        return Err("Fix the PLC syntax before moving a machine.".to_owned());
    };
    let st = parse_structure(source, &toks);

    let mut needed_keys: Vec<String> = Vec::new();
    let mut needed_set: HashSet<String> = HashSet::new();
    for t in types {
        let Some(p) = st
            .pous
            .iter()
            .find(|p| p.kind == PouKind::Program && eq_str_ci(&p.name, t))
        else {
            return Err(format!("The PLC source has no PROGRAM named \"{t}\"."));
        };
        let k = p.name.to_ascii_uppercase();
        if needed_set.insert(k.clone()) {
            needed_keys.push(k);
        }
    }

    let (entries, by_key) = collect_definitions(source, &st)?;
    let mut globals: HashSet<String> = st
        .globals
        .iter()
        .chain(&st.decls)
        .map(|d| d.name.to_ascii_uppercase())
        .collect();
    let prog_count = st
        .pous
        .iter()
        .filter(|p| p.kind == PouKind::Program)
        .count();
    if let Some(dest) = destination {
        if st.configuration.is_some()
            || !globals.is_empty()
            || st.has_body
            || prog_count != needed_set.len()
            || st.notes
        {
            return Err(
                "A machine file can contain only its PROGRAM and the definitions it uses."
                    .to_owned(),
            );
        }
        for d in dest.globals.iter().chain(&dest.decls) {
            globals.insert(d.name.to_ascii_uppercase());
        }
    }

    let mut enum_members: HashMap<String, String> = HashMap::new();
    for e in &st.enum_defs {
        if !e.inline {
            let ek = e.name.to_ascii_uppercase();
            for (m, _) in &e.members {
                enum_members.insert(m.to_ascii_uppercase(), ek.clone());
            }
        }
    }

    let mut cursor = 0usize;
    while cursor < needed_keys.len() {
        let key = needed_keys[cursor].clone();
        cursor += 1;
        let Some(&idx) = by_key.get(&key) else {
            continue;
        };
        let def = &entries[idx];

        if let Some(ext_var) = def.var_externals.first() {
            return Err(format!(
                "\"{}\" depends on VAR_EXTERNAL \"{ext_var}\". Use a machine input or output instead.",
                def.name
            ));
        }

        let def_u16: Vec<u16> = def.text.encode_utf16().collect();
        let def_toks = CleanTokens::lex(&def_u16)
            .ok_or_else(|| "Fix the PLC syntax before moving a machine.".to_owned())?;

        // Reject fixed (non-wildcard) addresses.
        for ti in 0..def_toks.len() {
            if def_toks.rows[ti][0] == ADDR {
                let raw = def_toks.text(&def_u16, ti);
                if !raw.ends_with('*') {
                    let canon = super::canonical_addr_token(&raw).unwrap_or(raw);
                    return Err(format!(
                        "\"{}\" uses the fixed address {canon}. Wire a named variable instead.",
                        def.name
                    ));
                }
            }
        }

        let mut add_dep = |name_upper: &str| {
            if by_key.contains_key(name_upper) && needed_set.insert(name_upper.to_owned()) {
                needed_keys.push(name_upper.to_owned());
            }
        };

        for b in &def.extends {
            add_dep(&b.to_ascii_uppercase());
        }
        for im in &def.implements {
            add_dep(&im.to_ascii_uppercase());
        }

        // Collect local variable names (including inherited FB decls and function return name).
        let mut locals: HashSet<String> = HashSet::new();
        let mut base_seen = HashSet::new();
        let mut cur_idx = Some(idx);
        while let Some(ci) = cur_idx {
            if !base_seen.insert(ci) {
                break;
            }
            for d in &entries[ci].decls_names {
                locals.insert(d.clone());
            }
            cur_idx = entries[ci]
                .extends
                .first()
                .and_then(|e| by_key.get(&e.to_ascii_uppercase()).copied());
        }
        if def.kind == DefKind::Function {
            locals.insert(def.key.clone());
        }

        // Walk tokens of this definition tracking declaration context vs statement/expression context.
        let mut in_var = false;
        let mut in_type = false;
        let mut in_struct = false;
        let mut after_colon = false;
        let mut paren_depth = 0i32;
        let mut in_method_locals: Option<HashSet<String>> = None;

        for ti in 0..def_toks.len() {
            let [kind, start, ..] = def_toks.rows[ti];
            let w = def_toks.word(&def_u16, ti);
            if kind == KW {
                if eq_ascii(w, b"VAR")
                    || eq_ascii(w, b"VAR_INPUT")
                    || eq_ascii(w, b"VAR_OUTPUT")
                    || eq_ascii(w, b"VAR_IN_OUT")
                    || eq_ascii(w, b"VAR_TEMP")
                    || eq_ascii(w, b"VAR_GLOBAL")
                    || eq_ascii(w, b"VAR_EXTERNAL")
                {
                    in_var = true;
                    after_colon = false;
                } else if eq_ascii(w, b"END_VAR") {
                    in_var = false;
                    after_colon = false;
                } else if eq_ascii(w, b"TYPE") {
                    in_type = true;
                    after_colon = false;
                } else if eq_ascii(w, b"END_TYPE") {
                    in_type = false;
                    after_colon = false;
                } else if eq_ascii(w, b"STRUCT") {
                    in_struct = true;
                    after_colon = false;
                } else if eq_ascii(w, b"END_STRUCT") {
                    in_struct = false;
                    after_colon = false;
                }
                continue;
            }
            if def_toks.is_op(&def_u16, ti, b':') {
                after_colon = true;
                continue;
            }
            if def_toks.is_op(&def_u16, ti, b';') {
                after_colon = false;
                continue;
            }
            if def_toks.is_op(&def_u16, ti, b'(') {
                paren_depth += 1;
                continue;
            }
            if def_toks.is_op(&def_u16, ti, b')') {
                paren_depth = (paren_depth - 1).max(0);
                continue;
            }
            if kind == IDENT && eq_ascii(w, b"METHOD") && ti + 1 < def_toks.len() {
                // Find matching method locals by name
                let abs_approx = def.offset + start;
                let mut mset = locals.clone();
                if let Some((_, _, mname, mdecls)) = def
                    .method_spans
                    .iter()
                    .find(|(ms, me, _, _)| abs_approx >= *ms && abs_approx < *me)
                {
                    mset.insert(mname.clone());
                    for d in mdecls {
                        mset.insert(d.clone());
                    }
                }
                in_method_locals = Some(mset);
                continue;
            }
            if kind == IDENT && eq_ascii(w, b"END_METHOD") {
                in_method_locals = None;
                continue;
            }

            if kind == QUALIFIED {
                let raw = def_toks.upper(&def_u16, ti);
                if let Some((q, _)) = raw.split_once('#') {
                    add_dep(q);
                }
                continue;
            }
            if kind != IDENT {
                continue;
            }
            // Skip POU header name and member names after `.`
            if ti > 0 && def_toks.is_op(&def_u16, ti - 1, b'.') {
                continue;
            }
            if ti > 0
                && (def_toks.is_word(&def_u16, ti - 1, b"PROGRAM")
                    || def_toks.is_word(&def_u16, ti - 1, b"FUNCTION_BLOCK")
                    || def_toks.is_word(&def_u16, ti - 1, b"FUNCTION")
                    || def_toks.is_word(&def_u16, ti - 1, b"CLASS")
                    || def_toks.is_word(&def_u16, ti - 1, b"INTERFACE"))
            {
                continue;
            }
            // Skip formal parameter / struct field labels: `(Pin := ...)` or `, Pin := ...` or `Pin => ...`
            let next_assign = def_toks.is_op2(&def_u16, ti + 1, b':', b'=')
                || def_toks.is_op2(&def_u16, ti + 1, b'=', b'>');
            if next_assign
                && paren_depth > 0
                && ti > 0
                && (def_toks.is_op(&def_u16, ti - 1, b'(')
                    || def_toks.is_op(&def_u16, ti - 1, b','))
            {
                continue;
            }
            // Skip declaration LHS names in VAR or STRUCT or TYPE before `:`.
            if (in_var || in_struct || in_type) && !after_colon {
                continue;
            }
            // Skip rung labels (`Label: |...|`)
            if !in_var && !in_struct && !in_type && def_toks.is_op(&def_u16, ti + 1, b':') {
                continue;
            }

            let raw_name = def_toks.text(&def_u16, ti);
            let k = raw_name.to_ascii_uppercase();
            if in_var || in_struct || in_type {
                // Inside type spec or initializer after `:`: check named types, enum members, or globals in init expr.
                if let Some(&dep_idx) = by_key.get(&k) {
                    let dep_kind = entries[dep_idx].kind;
                    if matches!(
                        dep_kind,
                        DefKind::FunctionBlock
                            | DefKind::Interface
                            | DefKind::Struct
                            | DefKind::Subrange
                            | DefKind::Alias
                            | DefKind::Enum
                    ) || (dep_kind == DefKind::Function && def_toks.is_op(&def_u16, ti + 1, b'('))
                    {
                        add_dep(&k);
                        continue;
                    }
                }
                if let Some(enum_name) = enum_members.get(&k) {
                    add_dep(enum_name);
                    continue;
                }
            } else {
                // Statement/expression body.
                let is_call = def_toks.is_op(&def_u16, ti + 1, b'(');
                if is_call
                    && let Some(&dep_idx) = by_key.get(&k)
                    && entries[dep_idx].kind == DefKind::Function
                {
                    add_dep(&k);
                    continue;
                }
                let active_locals = in_method_locals.as_ref().unwrap_or(&locals);
                if active_locals.contains(&k) {
                    continue;
                }
                if globals.contains(&k) {
                    return Err(format!(
                        "\"{}\" uses the global \"{raw_name}\". Declare it on the machine PROGRAM instead.",
                        def.name
                    ));
                }
                if let Some(enum_name) = enum_members.get(&k) {
                    add_dep(enum_name);
                } else if let Some(&dep_idx) = by_key.get(&k)
                    && entries[dep_idx].kind == DefKind::Enum
                {
                    add_dep(&k);
                }
            }
        }
    }

    if destination.is_some() && needed_set.len() != entries.len() {
        return Err("The machine file includes unrelated PLC definitions.".to_owned());
    }
    Ok(entries
        .into_iter()
        .filter(|e| needed_set.contains(&e.key))
        .collect())
}

fn same_definition(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let ua: Vec<u16> = a.encode_utf16().collect();
    let ub: Vec<u16> = b.encode_utf16().collect();
    let (Some(ta), Some(tb)) = (CleanTokens::lex(&ua), CleanTokens::lex(&ub)) else {
        return false;
    };
    if ta.len() != tb.len() {
        return false;
    }
    for i in 0..ta.len() {
        let ka = ta.rows[i][0];
        let kb = tb.rows[i][0];
        if ka != kb {
            return false;
        }
        let sa = ta.text(&ua, i);
        let sb = tb.text(&ub, i);
        match ka {
            KW | ADDR | QUALIFIED => {
                if !sa.eq_ignore_ascii_case(&sb) {
                    return false;
                }
            }
            NUM => {
                // Compare normalized numeric literal (case-insensitive, underscores removed).
                let na = sa.replace('_', "").to_ascii_uppercase();
                let nb = sb.replace('_', "").to_ascii_uppercase();
                if na != nb {
                    return false;
                }
            }
            IDENT | STR => {
                if sa != sb {
                    return false;
                }
            }
            _ => {
                if sa != sb {
                    return false;
                }
            }
        }
    }
    true
}

fn ident_words(source: &[u16]) -> HashSet<String> {
    let mut set = HashSet::new();
    let Some(toks) = CleanTokens::lex(source) else {
        return set;
    };
    for i in 0..toks.len() {
        let k = toks.rows[i][0];
        if k == IDENT {
            set.insert(toks.upper(source, i));
        } else if k == QUALIFIED {
            let s = toks.upper(source, i);
            if let Some((_, m)) = s.split_once('#') {
                set.insert(m.to_owned());
            }
        }
    }
    set
}

fn merge_machine_source(
    dest_u16: &[u16],
    portable_str: &str,
    types: &[String],
) -> Result<String, String> {
    let Some(dtoks) = CleanTokens::lex(dest_u16) else {
        return Err("Fix the PLC syntax before moving a machine.".to_owned());
    };
    let dest_st = parse_structure(dest_u16, &dtoks);
    let (existing_entries, existing_map) = collect_definitions(dest_u16, &dest_st)?;

    let port_u16: Vec<u16> = portable_str.encode_utf16().collect();
    let incoming = select_definitions(&port_u16, types, Some(&dest_st))?;
    let incoming_keys: HashSet<&str> = incoming.iter().map(|e| e.key.as_str()).collect();

    let mut standard_names: Vec<&str> = Vec::new();
    standard_names.extend_from_slice(ALL_FB_TYPES);
    standard_names.extend_from_slice(MOTION_LIBRARY_NAMES);
    standard_names.extend_from_slice(&[
        "DATE",
        "TOD",
        "TIME_OF_DAY",
        "DT",
        "DATE_AND_TIME",
        "LDATE",
        "LTOD",
        "LTIME_OF_DAY",
        "LDT",
        "LDATE_AND_TIME",
    ]);

    let dest_idents = ident_words(dest_u16);
    let port_idents = ident_words(&port_u16);
    for &name in &standard_names {
        let in_ex = existing_map.contains_key(name);
        let in_inc = incoming_keys.contains(name);
        if in_ex == in_inc {
            continue;
        }
        let other_idents = if in_ex { &port_idents } else { &dest_idents };
        if other_idents.contains(name) {
            return Err(format!(
                "A custom definition of \"{name}\" would replace a standard PLC type. Rename it before importing."
            ));
        }
    }

    let mut additions: Vec<String> = Vec::new();
    for entry in incoming {
        if let Some(&ei) = existing_map.get(&entry.key) {
            if !same_definition(&existing_entries[ei].text, &entry.text) {
                return Err(format!(
                    "The project already has a different definition of \"{}\". Rename one before importing.",
                    entry.name
                ));
            }
        } else {
            additions.push(entry.text);
        }
    }
    let destination = String::from_utf16_lossy(dest_u16);
    if additions.is_empty() {
        return Ok(destination);
    }
    if !destination.is_empty() {
        additions.push(destination);
    }
    Ok(additions.join("\n\n"))
}

pub fn query_machine(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let kind = args.get_str("kind").unwrap_or("");
    let mut out = JsonOut::with_capacity(512);
    match kind {
        "tags" => {
            let ty = args.get_str("type").unwrap_or("");
            machine_tags(source, ty, &mut out);
        }
        "source" => {
            let types: Vec<String> = args
                .get("types")
                .and_then(JsonVal::as_arr)
                .map(|a| {
                    a.iter()
                        .filter_map(JsonVal::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            match select_definitions(source, &types, None) {
                Ok(defs) => {
                    let text = defs
                        .iter()
                        .map(|d| d.text.as_str())
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    out.raw("{\"ok\":true,\"source\":");
                    out.str(&text);
                    out.ch('}');
                }
                Err(e) => ok_error(&mut out, &e),
            }
        }
        "merge" => {
            let portable = args.get_str("portable").unwrap_or("");
            let types: Vec<String> = args
                .get("types")
                .and_then(JsonVal::as_arr)
                .map(|a| {
                    a.iter()
                        .filter_map(JsonVal::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            match merge_machine_source(source, portable, &types) {
                Ok(text) => {
                    out.raw("{\"ok\":true,\"source\":");
                    out.str(&text);
                    out.ch('}');
                }
                Err(e) => ok_error(&mut out, &e),
            }
        }
        _ => out.null(),
    }
    out.into_bytes()
}
