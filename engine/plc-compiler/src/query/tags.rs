//! Tag listing, editing, deletion, scoped renaming, and go-to-definition queries.
use super::json::{JsonOut, JsonVal};
use super::structure::{
    CleanTokens, FieldDecl, MethodDef, ParsedStructure, PouDef, PouKind, PropKind, SCALAR_TYPES,
    TopSpan, TopSpanKind, TypeInfo, USER_FB_TYPES, VarDecl, eq_str_ci, is_blank_u16,
    is_keyword_upper, is_valid_ident, line_start_u16, parse_structure, top_level_spans, u16_str,
};
use crate::lexer::{IDENT, KW, OP};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
enum ScopeArg {
    Controller,
    Pou(String),
}

impl ScopeArg {
    fn from_json(v: Option<&JsonVal>) -> Self {
        if let Some(obj) = v
            && obj.get_str("kind") == Some("pou")
            && let Some(name) = obj.get_str("name")
        {
            return ScopeArg::Pou(name.to_owned());
        }
        ScopeArg::Controller
    }
}

fn is_tag_pou(k: PouKind) -> bool {
    matches!(
        k,
        PouKind::Program | PouKind::FunctionBlock | PouKind::Class | PouKind::Function
    )
}

fn pou_kind_str(k: PouKind) -> &'static str {
    match k {
        PouKind::Program => "program",
        PouKind::FunctionBlock | PouKind::Class => "functionBlock",
        PouKind::Function => "function",
        PouKind::Interface => "functionBlock",
    }
}

fn write_tag_row(out: &mut JsonOut, d: &VarDecl, scope_pou: Option<&str>) {
    out.raw("{\"name\":");
    out.str(&d.name);
    out.raw(",\"type\":");
    out.str(&d.type_text);
    out.raw(",\"section\":");
    out.str(&d.section);
    out.raw(",\"scope\":");
    match scope_pou {
        None => out.raw("{\"kind\":\"controller\"}"),
        Some(name) => {
            out.raw("{\"kind\":\"pou\",\"name\":");
            out.str(name);
            out.ch('}');
        }
    }
    out.raw(",\"description\":");
    out.str(&d.description);
    out.raw(",\"init\":");
    out.str(&d.init_text);
    out.raw(",\"constant\":");
    out.bool(d.constant);
    if let Some(loc) = &d.location {
        out.raw(",\"location\":");
        out.str(loc);
    }
    out.raw(",\"offset\":");
    out.u32(d.offset);
    out.ch('}');
}

fn collect_controller_decls(st: &ParsedStructure) -> Vec<&VarDecl> {
    let mut ctl: Vec<&VarDecl> = st.globals.iter().chain(&st.decls).collect();
    ctl.sort_by_key(|d| d.offset);
    ctl
}

fn list_tags_json(st: &ParsedStructure, out: &mut JsonOut) {
    out.ch('[');
    let mut first = true;
    for d in collect_controller_decls(st) {
        if d.section == "VAR_EXTERNAL" {
            continue;
        }
        if !first {
            out.ch(',');
        }
        first = false;
        write_tag_row(out, d, None);
    }
    let mut pous: Vec<&PouDef> = st.pous.iter().filter(|p| is_tag_pou(p.kind)).collect();
    pous.sort_by_key(|p| p.kw_offset);
    for p in pous {
        for d in &p.decls {
            if d.section == "VAR_EXTERNAL" {
                continue;
            }
            if !first {
                out.ch(',');
            }
            first = false;
            write_tag_row(out, d, Some(&p.name));
        }
    }
    out.ch(']');
}

fn section_declarations_json(st: &ParsedStructure, out: &mut JsonOut) {
    out.ch('[');
    let ctl = collect_controller_decls(st);
    for (idx, pou_name) in st.ladder_pous.iter().enumerate() {
        if idx > 0 {
            out.ch(',');
        }
        let kind = if pou_name.is_empty() {
            "top"
        } else if st
            .pous
            .iter()
            .any(|p| p.kind == PouKind::Program && eq_str_ci(&p.name, pou_name))
        {
            "program"
        } else {
            "block"
        };
        out.raw("{\"pou\":");
        out.str(pou_name);
        out.raw(",\"kind\":");
        out.str(kind);
        out.raw(",\"rows\":[");
        let mut first = true;
        if pou_name.is_empty() {
            for d in &ctl {
                if d.section == "VAR_EXTERNAL" {
                    continue;
                }
                if !first {
                    out.ch(',');
                }
                first = false;
                write_tag_row(out, d, None);
            }
        } else if let Some(p) = st
            .pous
            .iter()
            .find(|p| is_tag_pou(p.kind) && eq_str_ci(&p.name, pou_name))
        {
            for d in &p.decls {
                if d.section == "VAR_EXTERNAL" {
                    continue;
                }
                if !first {
                    out.ch(',');
                }
                first = false;
                write_tag_row(out, d, Some(&p.name));
            }
        }
        out.raw("]}");
    }
    out.ch(']');
}

fn tag_scopes_json(source: &[u16], out: &mut JsonOut) {
    out.raw("[{\"scope\":{\"kind\":\"controller\"},\"label\":\"Controller\",\"kind\":\"controller\"}");
    if let Some(toks) = CleanTokens::lex(source) {
        let st = parse_structure(source, &toks);
        let mut pous: Vec<&PouDef> = st.pous.iter().filter(|p| is_tag_pou(p.kind)).collect();
        pous.sort_by_key(|p| p.kw_offset);
        for p in pous {
            out.raw(",{\"scope\":{\"kind\":\"pou\",\"name\":");
            out.str(&p.name);
            out.raw("},\"label\":");
            out.str(&p.name);
            out.raw(",\"kind\":");
            out.str(pou_kind_str(p.kind));
            out.ch('}');
        }
    }
    out.ch(']');
}

fn tag_type_options_json(source: &[u16], out: &mut JsonOut) {
    out.raw("[{\"group\":\"Elementary\",\"types\":");
    out.str_list(SCALAR_TYPES);
    out.raw("},{\"group\":\"Timers, counters, edges (IEC blocks)\",\"types\":");
    out.str_list(USER_FB_TYPES);
    out.ch('}');
    if let Some(toks) = CleanTokens::lex(source) {
        let st = parse_structure(source, &toks);
        let mut user: Vec<&str> = Vec::new();
        for t in &st.type_defs {
            user.push(&t.name);
        }
        for e in &st.enum_defs {
            if !e.inline {
                user.push(&e.name);
            }
        }
        for s in &st.subrange_defs {
            user.push(&s.name);
        }
        for a in &st.alias_defs {
            user.push(&a.name);
        }
        for p in &st.pous {
            if matches!(p.kind, PouKind::FunctionBlock | PouKind::Class) {
                user.push(&p.name);
            }
        }
        if !user.is_empty() {
            out.raw(",{\"group\":\"Defined in this program\",\"types\":");
            out.str_list(&user);
            out.ch('}');
        }
    }
    out.ch(']');
}

fn tag_name_error(source: &[u16], scope: &ScopeArg, name: &str) -> Option<String> {
    let n = name.trim();
    if n.is_empty() {
        return Some("A name is required.".to_owned());
    }
    if !is_valid_ident(n) {
        return Some(format!(
            "\"{n}\" is not a valid tag name - letters, digits and _ only, starting with a letter or _."
        ));
    }
    let upper = n.to_ascii_uppercase();
    if is_keyword_upper(&upper) {
        return Some(format!("{upper} is a reserved word."));
    }
    let Some(toks) = CleanTokens::lex(source) else {
        return None;
    };
    let st = parse_structure(source, &toks);
    let mut in_scope: HashSet<String> = HashSet::new();
    for d in st.globals.iter().chain(&st.decls) {
        in_scope.insert(d.name.to_ascii_uppercase());
    }
    if let ScopeArg::Pou(pname) = scope
        && let Some(p) = st
            .pous
            .iter()
            .find(|p| is_tag_pou(p.kind) && eq_str_ci(&p.name, pname))
    {
        for d in &p.decls {
            in_scope.insert(d.name.to_ascii_uppercase());
        }
    }
    if in_scope.contains(&upper) {
        return Some(format!("\"{n}\" is already declared here."));
    }
    if st
        .pous
        .iter()
        .any(|p| is_tag_pou(p.kind) && eq_str_ci(&p.name, n))
    {
        return Some(format!("\"{n}\" is a program or block name."));
    }
    None
}

fn declare_at_impl(
    source: &[u16],
    toks: &CleanTokens,
    decl_end: usize,
    name: &str,
    ty: &str,
    section: &str,
    description: &str,
) -> String {
    let desc = description
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace("*)", "* )");
    let line = if desc.is_empty() {
        format!("{name} : {ty};")
    } else {
        format!("{name} : {ty}; (* {desc} *)")
    };
    let line_lead = |at: usize| -> (usize, String, bool) {
        let start = line_start_u16(source, at);
        let lead = &source[start..at.min(source.len())];
        if is_blank_u16(lead) {
            (start, u16_str(source, start, at), true)
        } else {
            (at, String::new(), false)
        }
    };

    let n = toks.len();
    let first_at_or_after = (0..n)
        .find(|&idx| toks.rows[idx][1] as usize >= decl_end)
        .unwrap_or(n);
    let mut j = first_at_or_after as isize - 1;
    while j >= 0 {
        let ju = j as usize;
        if toks.is_op(source, ju, b';') {
            j -= 1;
            if j < 0 {
                break;
            }
        }
        let ju = j as usize;
        if !toks.is_kw(source, ju, b"END_VAR") {
            break;
        }
        let end_off = toks.rows[ju][1] as usize;
        let mut k = ju as isize - 1;
        while k >= 0 {
            let ku = k as usize;
            if toks.rows[ku][0] == KW {
                let w = toks.upper(source, ku);
                if w == "VAR" || w.starts_with("VAR_") {
                    break;
                }
            }
            k -= 1;
        }
        if k < 0 {
            break;
        }
        let ku = k as usize;
        let constant = ku + 1 < n && toks.is_kw(source, ku + 1, b"CONSTANT");
        if toks.upper(source, ku) == section && !constant {
            let (start, indent, own) = line_lead(end_off);
            let text = if own {
                format!("{indent}  {line}\n")
            } else {
                format!(" {line} ")
            };
            return format!(
                "{}{text}{}",
                u16_str(source, 0, start),
                u16_str(source, start, source.len())
            );
        }
        j = k - 1;
    }
    let (_, indent, _) = line_lead(decl_end);
    let lead = if decl_end > 0
        && decl_end >= source.len()
        && source.last() != Some(&(b'\n' as u16))
    {
        "\n"
    } else {
        ""
    };
    format!(
        "{}{lead}{section}\n{indent}  {line}\n{indent}END_VAR\n{indent}{}",
        u16_str(source, 0, decl_end),
        u16_str(source, decl_end, source.len())
    )
}

fn declare_tag_in_impl(
    source: &[u16],
    scope: &ScopeArg,
    name: &str,
    ty: &str,
    section: &str,
    description: &str,
) -> String {
    let Some(toks) = CleanTokens::lex(source) else {
        return String::from_utf16_lossy(source);
    };
    let st = parse_structure(source, &toks);
    let decl_end = match scope {
        ScopeArg::Controller => Some(st.body_start as usize),
        ScopeArg::Pou(pname) => st
            .pous
            .iter()
            .find(|p| is_tag_pou(p.kind) && eq_str_ci(&p.name, pname))
            .map(|p| p.body_start as usize),
    };
    let Some(end) = decl_end else {
        return String::from_utf16_lossy(source);
    };
    declare_at_impl(source, &toks, end, name.trim(), ty.trim(), section, description)
}

fn strip_empty_var_blocks(text: &str) -> String {
    // Match `/(^|\n)[ \t]*VAR(?:_INPUT|_OUTPUT|_GLOBAL|_TEMP|_IN_OUT)?(?:\s+(?:CONSTANT|RETAIN|NON_RETAIN))?\s*END_VAR[ \t]*;?[ \t]*(\n|$)/g` -> `$1`
    let units: Vec<u16> = text.encode_utf16().collect();
    let Some(toks) = CleanTokens::lex(&units) else {
        return text.to_owned();
    };
    let n = toks.len();
    let mut cuts: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i < n {
        if toks.rows[i][0] == KW {
            let w = toks.upper(&units, i);
            if matches!(
                w.as_str(),
                "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_GLOBAL" | "VAR_TEMP" | "VAR_IN_OUT"
            ) {
                let mut j = i + 1;
                if j < n
                    && matches!(toks.rows[j][0], KW | IDENT)
                    && matches!(
                        toks.upper(&units, j).as_str(),
                        "CONSTANT" | "RETAIN" | "NON_RETAIN"
                    )
                {
                    j += 1;
                }
                if j < n && toks.is_kw(&units, j, b"END_VAR") {
                    let open_off = toks.rows[i][1] as usize;
                    let mut close_end = toks.rows[j][2] as usize;
                    if j + 1 < n && toks.is_op(&units, j + 1, b';') {
                        close_end = toks.rows[j + 1][2] as usize;
                    }
                    let ls = line_start_u16(&units, open_off);
                    if is_blank_u16(&units[ls..open_off]) {
                        let eol = units[close_end..]
                            .iter()
                            .position(|&c| c == b'\n' as u16)
                            .map_or(units.len(), |d| close_end + d);
                        if is_blank_u16(&units[close_end..eol]) {
                            let end = if eol < units.len() { eol + 1 } else { eol };
                            cuts.push((ls, end));
                            i = j + 1;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }
    if cuts.is_empty() {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for (s, e) in cuts {
        out.push_str(&u16_str(&units, cursor, s));
        cursor = e;
    }
    out.push_str(&u16_str(&units, cursor, units.len()));
    out
}

fn delete_tag_impl(source: &[u16], scope: &ScopeArg, name: &str) -> String {
    let Some(toks) = CleanTokens::lex(source) else {
        return String::from_utf16_lossy(source);
    };
    let st = parse_structure(source, &toks);
    let target_offset = match scope {
        ScopeArg::Controller => st
            .globals
            .iter()
            .chain(&st.decls)
            .find(|d| eq_str_ci(&d.name, name))
            .map(|d| d.offset),
        ScopeArg::Pou(pname) => st
            .pous
            .iter()
            .find(|p| is_tag_pou(p.kind) && eq_str_ci(&p.name, pname))
            .and_then(|p| p.decls.iter().find(|d| eq_str_ci(&d.name, name)))
            .map(|d| d.offset),
    };
    let Some(decl_off) = target_offset else {
        return String::from_utf16_lossy(source);
    };
    let Some(at) = toks.token_at(decl_off) else {
        return String::from_utf16_lossy(source);
    };
    let mut lo = at;
    while lo > 0 {
        let prev = lo - 1;
        let is_var_or_qual = toks.rows[prev][0] == KW
            && {
                let w = toks.upper(source, prev);
                w.starts_with("VAR") || w == "CONSTANT" || w == "RETAIN"
            };
        let is_semi = toks.is_op(source, prev, b';');
        if is_var_or_qual || is_semi {
            break;
        }
        lo -= 1;
    }
    let mut hi = at;
    while hi < toks.len() && !toks.is_op(source, hi, b';') {
        hi += 1;
    }
    if hi >= toks.len() {
        return String::from_utf16_lossy(source);
    }
    let mut names = Vec::new();
    for idx in lo..hi {
        if toks.is_op(source, idx, b':') {
            break;
        }
        if toks.rows[idx][0] == IDENT {
            names.push(idx);
        }
    }
    if names.len() > 1 {
        let pos = names
            .iter()
            .position(|&idx| toks.rows[idx][1] == decl_off)
            .unwrap_or(0);
        let is_last = pos == names.len() - 1;
        let start = if is_last {
            toks.rows[names[names.len() - 2]][2] as usize
        } else {
            toks.rows[names[pos]][1] as usize
        };
        let end = if is_last {
            toks.rows[names[pos]][2] as usize
        } else {
            toks.rows[names[pos + 1]][1] as usize
        };
        return format!(
            "{}{}",
            u16_str(source, 0, start),
            u16_str(source, end, source.len())
        );
    }
    let lo_off = toks.rows[lo][1] as usize;
    let ls = line_start_u16(source, lo_off);
    let lead_blank = is_blank_u16(&source[ls..lo_off]);
    let mut end = toks.rows[hi][1] as usize + 1;
    let eol = source[end..]
        .iter()
        .position(|&c| c == b'\n' as u16)
        .map_or(source.len(), |d| end + d);
    let tail = u16_str(source, end, eol);
    let t = tail.trim();
    let tail_ok =
        t.is_empty() || t.starts_with("//") || (t.starts_with("(*") && t.ends_with("*)"));
    if lead_blank && tail_ok {
        end = if eol < source.len() { eol + 1 } else { eol };
    }
    let from = if lead_blank { ls } else { lo_off };
    let out = format!(
        "{}{}",
        u16_str(source, 0, from),
        u16_str(source, end, source.len())
    );
    strip_empty_var_blocks(&out)
}

// ── Configuration tag resolution (shared by renameTag and definitionAt) ────

fn own_decl<'a>(decls: &'a [VarDecl], upper_key: &str) -> Option<&'a VarDecl> {
    decls
        .iter()
        .find(|d| d.name.eq_ignore_ascii_case(upper_key) && d.section != "VAR_EXTERNAL")
}

/// Resolve token offsets inside CONFIGURATION that refer to a specific `VarDecl` or `FieldDecl`
/// (represented by its declaration offset `decl_offset`).
fn configuration_tag_uses<'a>(
    source: &[u16],
    toks: &CleanTokens,
    st: &'a ParsedStructure,
) -> HashMap<u32, u32> {
    let mut uses: HashMap<u32, u32> = HashMap::new();
    let Some(cfg) = &st.configuration else {
        return uses;
    };
    let globals: Vec<&VarDecl> = st.globals.iter().chain(&st.decls).collect();
    let mut prog_decls: HashMap<String, &[VarDecl]> = HashMap::new();
    for p in &st.pous {
        if p.kind == PouKind::Program {
            prog_decls.insert(p.name.to_ascii_uppercase(), &p.decls);
        }
    }
    let mut instances: HashMap<String, &[VarDecl]> = HashMap::new();
    for cp in &cfg.programs {
        if let Some(ty) = &cp.type_name
            && let Some(&ds) = prog_decls.get(&ty.to_ascii_uppercase())
        {
            instances.insert(cp.name.to_ascii_uppercase(), ds);
        }
    }

    let own_ref = |list: &[&VarDecl], key: &str| -> Option<u32> {
        list.iter()
            .find(|d| d.name.eq_ignore_ascii_case(key) && d.section != "VAR_EXTERNAL")
            .map(|d| d.offset)
    };

    let pin_decl = |inst: &str, name: &str| -> Option<&VarDecl> {
        let ds = instances.get(&inst.to_ascii_uppercase())?;
        let d = own_decl(ds, name)?;
        matches!(
            d.section.as_str(),
            "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT"
        )
        .then_some(d)
    };

    let endpoint = |val_start: usize, val_end: usize, uses: &mut HashMap<u32, u32>| {
        if val_start >= val_end || toks.rows[val_start][0] != IDENT {
            return;
        }
        if val_end == val_start + 1 {
            let name = toks.text(source, val_start);
            if let Some(off) = own_ref(&globals, &name) {
                uses.insert(toks.rows[val_start][1], off);
            }
        } else if val_end == val_start + 3
            && toks.is_op(source, val_start + 1, b'.')
            && toks.rows[val_start + 2][0] == IDENT
        {
            let inst = toks.text(source, val_start);
            let field = toks.text(source, val_start + 2);
            if let Some(d) = pin_decl(&inst, &field) {
                uses.insert(toks.rows[val_start + 2][1], d.offset);
            }
        }
    };

    for t in &cfg.tasks {
        for a in &t.args {
            if a.name == "SINGLE" {
                endpoint(a.val_start_tok, a.val_end_tok, &mut uses);
            }
        }
    }

    let mut bindings: Vec<usize> = Vec::new();
    for cp in &cfg.programs {
        for c in &cp.connections {
            let decl = pin_decl(&cp.name, &c.pin);
            if let Some(d) = decl {
                uses.insert(c.pin_offset, d.offset);
            }
            if decl.is_some_and(|d| d.section == "VAR_IN_OUT")
                && c.val_start_tok + 2 < c.val_end_tok
                && toks.is_op(source, c.val_start_tok + 1, b'.')
            {
                bindings.push(c.val_start_tok);
            } else {
                endpoint(c.val_start_tok, c.val_end_tok, &mut uses);
            }
        }
        for (bname, boff) in &cp.block_tasks {
            if let Some(ds) = instances.get(&cp.name.to_ascii_uppercase())
                && let Some(d) = own_decl(ds, bname)
            {
                uses.insert(*boff, d.offset);
            }
        }
    }

    if !cfg.has_access && !cfg.has_initials && bindings.is_empty() {
        return uses;
    }

    let resources: HashSet<String> = cfg
        .resources
        .iter()
        .map(|r| r.to_ascii_uppercase())
        .collect();
    let aliases: HashMap<String, &TypeInfo> = st
        .alias_defs
        .iter()
        .map(|a| (a.name.to_ascii_uppercase(), &a.target))
        .collect();
    let structs: HashMap<String, &[FieldDecl]> = st
        .type_defs
        .iter()
        .map(|s| (s.name.to_ascii_uppercase(), s.fields.as_slice()))
        .collect();
    let blocks: HashMap<String, &PouDef> = st
        .pous
        .iter()
        .filter(|p| matches!(p.kind, PouKind::FunctionBlock | PouKind::Class))
        .map(|p| (p.name.to_ascii_uppercase(), p))
        .collect();

    let resolve_type = |mut t: &'a TypeInfo| -> &'a TypeInfo {
        let mut seen = HashSet::new();
        while let Some(name) = t.named_type() {
            let k = name.to_ascii_uppercase();
            if !seen.insert(k.clone()) {
                break;
            }
            if let Some(&next) = aliases.get(&k) {
                t = next;
            } else {
                break;
            }
        }
        t
    };

    let lookup_child = |ty: &'a TypeInfo,
                        field: &str,
                        offset: u32,
                        uses: &mut HashMap<u32, u32>|
     -> Option<&'a TypeInfo> {
        let k = resolve_type(ty).named_type()?.to_ascii_uppercase();
        if let Some(fields) = structs.get(&k)
            && let Some(f) = fields.iter().find(|f| eq_str_ci(&f.name, field))
        {
            uses.insert(offset, f.offset);
            return Some(&f.type_info);
        }
        let mut seen = HashSet::new();
        let mut cur = blocks.get(&k).copied();
        while let Some(b) = cur {
            if !seen.insert(b.kw_offset) {
                break;
            }
            if let Some(d) = own_decl(&b.decls, field) {
                uses.insert(offset, d.offset);
                return Some(&d.type_info);
            }
            cur = b
                .extends
                .first()
                .and_then(|e| blocks.get(&e.to_ascii_uppercase()).copied());
        }
        None
    };

    fn walk_init<'a>(
        source: &[u16],
        toks: &CleanTokens,
        idx: &mut usize,
        ty: &'a TypeInfo,
        resolve_type: &dyn Fn(&'a TypeInfo) -> &'a TypeInfo,
        lookup_child: &dyn Fn(&'a TypeInfo, &str, u32, &mut HashMap<u32, u32>) -> Option<&'a TypeInfo>,
        uses: &mut HashMap<u32, u32>,
    ) {
        let t = resolve_type(ty);
        if toks.is_op(source, *idx, b'[') {
            *idx += 1;
            let elem = match t {
                TypeInfo::Array { elem, .. } => Some(elem.as_ref()),
                _ => None,
            };
            while *idx < toks.len() && !toks.is_op(source, *idx, b']') {
                if let Some(el) = elem {
                    walk_init(source, toks, idx, el, resolve_type, lookup_child, uses);
                } else {
                    *idx += 1;
                }
                if toks.is_op(source, *idx, b',') {
                    *idx += 1;
                } else if !toks.is_op(source, *idx, b']') {
                    *idx += 1;
                }
            }
            if toks.is_op(source, *idx, b']') {
                *idx += 1;
            }
            return;
        }
        if toks.is_op(source, *idx, b'(') {
            *idx += 1;
            let mut depth = 1i32;
            while *idx < toks.len() && depth > 0 {
                if toks.is_op(source, *idx, b'(') {
                    depth += 1;
                    *idx += 1;
                    continue;
                }
                if toks.is_op(source, *idx, b')') {
                    depth -= 1;
                    *idx += 1;
                    continue;
                }
                if depth == 1
                    && toks.rows[*idx][0] == IDENT
                    && toks.is_op2(source, *idx + 1, b':', b'=')
                {
                    let fname = toks.text(source, *idx);
                    let foff = toks.rows[*idx][1];
                    *idx += 2;
                    if let Some(ft) = lookup_child(t, &fname, foff, uses) {
                        walk_init(source, toks, idx, ft, resolve_type, lookup_child, uses);
                    }
                    continue;
                }
                *idx += 1;
            }
        }
    }

    let entries = cfg
        .access_entries
        .iter()
        .map(|e| (e.start_tok, e.has_alias, e.init_tok))
        .chain(
            cfg.initial_entries
                .iter()
                .map(|e| (e.start_tok, e.has_alias, e.init_tok)),
        )
        .chain(bindings.into_iter().map(|s| (s, false, None)));

    for (start_tok, has_alias, init_tok) in entries {
        let mut i = start_tok;
        if has_alias {
            i += 2;
        }
        if i + 1 < toks.len()
            && toks.is_op(source, i + 1, b'.')
            && resources.contains(&toks.upper(source, i))
        {
            i += 2;
        }
        if i >= toks.len() || toks.rows[i][0] != IDENT {
            continue;
        }
        let root = toks.upper(source, i);
        let is_inst = instances.contains_key(&root) && toks.is_op(source, i + 1, b'.');
        if is_inst {
            i += 2;
        }
        if i >= toks.len() || toks.rows[i][0] != IDENT {
            continue;
        }
        let name = toks.text(source, i);
        let tok_off = toks.rows[i][1];
        i += 1;
        let decl_found: Option<&VarDecl> = if is_inst {
            instances.get(&root).and_then(|ds| own_decl(ds, &name))
        } else {
            globals
                .iter()
                .copied()
                .find(|d| eq_str_ci(&d.name, &name) && d.section != "VAR_EXTERNAL")
        };
        let Some(d) = decl_found else {
            continue;
        };
        uses.insert(tok_off, d.offset);
        let mut cur_ty: Option<&TypeInfo> = Some(&d.type_info);
        while let Some(ty) = cur_ty {
            if toks.is_op(source, i, b'[') {
                i += 1;
                while i < toks.len() && !toks.is_op(source, i, b']') {
                    i += 1;
                }
                if i < toks.len() {
                    i += 1;
                }
                cur_ty = match resolve_type(ty) {
                    TypeInfo::Array { elem, .. } => Some(elem.as_ref()),
                    _ => None,
                };
            } else if toks.is_op(source, i, b'.') && i + 1 < toks.len() && toks.rows[i + 1][0] == IDENT
            {
                let fname = toks.text(source, i + 1);
                let foff = toks.rows[i + 1][1];
                i += 2;
                cur_ty = lookup_child(ty, &fname, foff, &mut uses);
            } else {
                break;
            }
        }
        if let (Some(ty), Some(mut init_i)) = (cur_ty, init_tok) {
            walk_init(
                source,
                toks,
                &mut init_i,
                ty,
                &resolve_type,
                &lookup_child,
                &mut uses,
            );
        }
    }

    uses
}

fn spells_variable(source: &[u16], toks: &CleanTokens, i: usize) -> bool {
    if i > 0 && toks.is_op(source, i - 1, b'.') {
        return false;
    }
    let given = toks.is_op2(source, i + 1, b':', b'=') || toks.is_op2(source, i + 1, b'=', b'>');
    !(given && i > 0 && (toks.is_op(source, i - 1, b'(') || toks.is_op(source, i - 1, b',')))
}

fn rename_tag_impl(source: &[u16], scope: &ScopeArg, from: &str, to: &str) -> Result<String, String> {
    let Some(toks) = CleanTokens::lex(source) else {
        return Err(
            "The program does not compile as far as its declarations, so a rename cannot tell this tag from other names yet. Fix that first."
                .to_owned(),
        );
    };
    let st = parse_structure(source, &toks);
    let key = from.to_ascii_uppercase();
    let to_key = to.to_ascii_uppercase();
    let pous: Vec<&PouDef> = st.pous.iter().filter(|p| is_tag_pou(p.kind)).collect();
    let spans = top_level_spans(source, &toks);
    let span_of = |name: &str| -> Option<&TopSpan> {
        spans
            .iter()
            .find(|s| s.kind == TopSpanKind::Pou && eq_str_ci(&s.name, name))
    };
    let within = |s: &TopSpan, off: u32| off >= s.start && off < s.end;

    let uses = configuration_tag_uses(source, &toks, &st);
    let mut config_vars: Vec<(u32, u32)> = Vec::new();
    for s in spans.iter().filter(|s| s.kind == TopSpanKind::Configuration) {
        let mut open: Option<u32> = None;
        for idx in 0..toks.len() {
            let [kind, off, ..] = toks.rows[idx];
            if off < s.start || off >= s.end || kind != KW {
                continue;
            }
            let w = toks.upper(source, idx);
            if w == "VAR" || w.starts_with("VAR_") {
                open = Some(off);
            } else if w == "END_VAR"
                && let Some(op) = open.take()
            {
                config_vars.push((op, off));
            }
        }
    }

    let uses_in = |pred: &dyn Fn(u32) -> bool, target_key: &str| -> bool {
        (0..toks.len()).any(|idx| {
            toks.rows[idx][0] == IDENT
                && toks.upper(source, idx) == target_key
                && pred(toks.rows[idx][1])
                && spells_variable(source, &toks, idx)
        })
    };

    let renamed_offset: u32;
    let hidden: HashSet<String>;
    let target_pou_span: Option<TopSpan>;

    match scope {
        ScopeArg::Pou(pname) => {
            let Some(pou) = pous.iter().copied().find(|p| eq_str_ci(&p.name, pname)) else {
                return Err(format!("\"{from}\" is not a tag of {pname}."));
            };
            let Some(span) = span_of(pname).cloned() else {
                return Err(format!("\"{from}\" is not a tag of {pname}."));
            };
            let Some(decl) = own_decl(&pou.decls, &key) else {
                return Err(format!("\"{from}\" is not a tag of {pname}."));
            };
            if pou.kind != PouKind::Program
                && matches!(
                    decl.section.as_str(),
                    "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT"
                )
            {
                return Err(format!(
                    "\"{from}\" is a parameter of {}, and every call of {} names it too. Renaming it here would leave those calls naming a parameter that is gone.",
                    pou.name, pou.name
                ));
            }
            if own_decl(&pou.decls, &to_key).is_none()
                && uses_in(&|off| within(&span, off), &to_key)
            {
                return Err(format!(
                    "{} already uses the top-level variable \"{to}\": renamed, \"{from}\" would take those uses over. Pick another name.",
                    pou.name
                ));
            }
            renamed_offset = decl.offset;
            hidden = HashSet::new();
            target_pou_span = Some(span);
        }
        ScopeArg::Controller => {
            let all_ctl: Vec<&VarDecl> = st.globals.iter().chain(&st.decls).collect();
            let Some(decl) = all_ctl
                .iter()
                .copied()
                .find(|d| d.name.eq_ignore_ascii_case(&key) && d.section != "VAR_EXTERNAL")
            else {
                return Err(format!("\"{from}\" is not a top-level variable."));
            };
            renamed_offset = decl.offset;
            hidden = pous
                .iter()
                .filter(|p| own_decl(&p.decls, &key).is_some())
                .map(|p| p.name.to_ascii_uppercase())
                .collect();
            for p in &pous {
                if !hidden.contains(&p.name.to_ascii_uppercase())
                    && own_decl(&p.decls, &to_key).is_some()
                    && let Some(sp) = span_of(&p.name)
                    && uses_in(&|off| within(sp, off), &key)
                {
                    return Err(format!(
                        "{} declares a \"{to}\" of its own and uses the controller's \"{from}\": renamed, those uses would become uses of its local. Pick another name.",
                        p.name
                    ));
                }
            }
            target_pou_span = None;
        }
    }

    let sees = |off: u32| -> bool {
        if let Some(ref sp) = target_pou_span {
            return within(sp, off);
        }
        let Some(at) = spans.iter().find(|s| within(s, off)) else {
            return true;
        };
        match at.kind {
            TopSpanKind::Type => false,
            TopSpanKind::Configuration => config_vars.iter().any(|&(s, e)| off > s && off < e),
            TopSpanKind::Pou => !hidden.contains(&at.name.to_ascii_uppercase()),
        }
    };

    let to_u16: Vec<u16> = to.encode_utf16().collect();
    let mut out: Vec<u16> = Vec::with_capacity(source.len());
    let mut cursor = 0usize;
    for idx in 0..toks.len() {
        let [kind, start, end, ..] = toks.rows[idx];
        if kind != IDENT || toks.upper(source, idx) != key {
            continue;
        }
        let in_config_use = uses.get(&start) == Some(&renamed_offset);
        if !in_config_use && (!sees(start) || !spells_variable(source, &toks, idx)) {
            continue;
        }
        out.extend_from_slice(&source[cursor..start as usize]);
        out.extend_from_slice(&to_u16);
        cursor = end as usize;
    }
    out.extend_from_slice(&source[cursor..]);
    Ok(String::from_utf16_lossy(&out))
}

fn edit_tag_impl(
    source: &[u16],
    scope: &ScopeArg,
    name: &str,
    next_name: &str,
    next_type: &str,
    next_section: &str,
    next_desc: &str,
) -> Result<String, String> {
    let Some(toks) = CleanTokens::lex(source) else {
        return Ok(String::from_utf16_lossy(source));
    };
    let st = parse_structure(source, &toks);
    let row = match scope {
        ScopeArg::Controller => collect_controller_decls(&st)
            .into_iter()
            .find(|d| d.section != "VAR_EXTERNAL" && eq_str_ci(&d.name, name)),
        ScopeArg::Pou(pname) => st
            .pous
            .iter()
            .find(|p| is_tag_pou(p.kind) && eq_str_ci(&p.name, pname))
            .and_then(|p| {
                p.decls
                    .iter()
                    .find(|d| d.section != "VAR_EXTERNAL" && eq_str_ci(&d.name, name))
            }),
    };
    let Some(row) = row else {
        return Ok(String::from_utf16_lossy(source));
    };
    let to_name = next_name.trim();
    let to_type = next_type.trim();
    let to_desc = next_desc.trim();
    let mut out = String::from_utf16_lossy(source);

    if to_type != row.type_text || next_section != row.section || to_desc != row.description {
        if !row.shared && next_section == row.section {
            let note = if to_desc.is_empty() {
                String::new()
            } else {
                format!(" (* {} *)", to_desc.replace("*)", "* )"))
            };
            let init_suffix = if row.init_text.is_empty() { "" } else { " " };
            // Replace type span (earlier) and comment span (later) in one pass.
            let ts = row.type_start as usize;
            let te = row.type_end as usize;
            let cs = row.comment_start as usize;
            let ce = row.comment_end as usize;
            out = format!(
                "{} {to_type}{init_suffix}{}{note}{}",
                u16_str(source, 0, ts),
                u16_str(source, te, cs),
                u16_str(source, ce, source.len())
            );
        } else {
            let init_clause = u16_str(source, row.type_end as usize, row.semi_offset as usize)
                .trim()
                .to_owned();
            let deleted = delete_tag_impl(source, scope, &row.name);
            let del_u16: Vec<u16> = deleted.encode_utf16().collect();
            let ty_with_init = if init_clause.is_empty() || row.shared {
                to_type.to_owned()
            } else {
                format!("{to_type} {init_clause}")
            };
            out = declare_tag_in_impl(&del_u16, scope, &row.name, &ty_with_init, next_section, to_desc);
        }
    }
    if to_name != row.name {
        let u16_out: Vec<u16> = out.encode_utf16().collect();
        out = rename_tag_impl(&u16_out, scope, &row.name, to_name)?;
    }
    Ok(out)
}

// ── Go to definition ───────────────────────────────────────────────────────

#[derive(Clone)]
struct DefResult<'a> {
    at: u32,
    ty: Option<&'a TypeInfo>,
    decls: Option<&'a [VarDecl]>,
}

struct DefResolver<'a> {
    source: &'a [u16],
    toks: &'a CleanTokens,
    st: &'a ParsedStructure,
    spans: &'a [TopSpan],
    fbs: Vec<&'a PouDef>,
    access_set: bool,
}

impl<'a> DefResolver<'a> {
    fn of_decl(d: &'a VarDecl) -> DefResult<'a> {
        DefResult {
            at: d.offset,
            ty: Some(&d.type_info),
            decls: None,
        }
    }

    fn of_method(m: &'a MethodDef) -> DefResult<'a> {
        DefResult {
            at: m.name_offset,
            ty: m.ret.as_ref(),
            decls: Some(&m.decls),
        }
    }

    fn fb_named(&self, name: &str) -> Option<&'a PouDef> {
        self.fbs.iter().copied().find(|f| eq_str_ci(&f.name, name))
    }

    fn names_member(&self, m: &MethodDef, key: &str) -> bool {
        m.name.eq_ignore_ascii_case(key)
            && match m.property {
                None => true,
                Some(PropKind::Set) => self.access_set,
                Some(PropKind::Get) => !self.access_set,
            }
    }

    fn in_block(&self, fb: Option<&'a PouDef>, key: &str) -> Option<DefResult<'a>> {
        let mut seen = HashSet::new();
        let mut cur = fb;
        while let Some(f) = cur {
            if !seen.insert(f.kw_offset) {
                break;
            }
            if let Some(d) = own_decl(&f.decls, key) {
                return Some(Self::of_decl(d));
            }
            if let Some(m) = f
                .methods
                .iter()
                .find(|x| self.names_member(x, key) && (!x.bodyless || x.property.is_some()))
            {
                return Some(Self::of_method(m));
            }
            cur = f.extends.first().and_then(|e| self.fb_named(e));
        }
        None
    }

    fn member(&self, of: Option<DefResult<'a>>, key: &str) -> Option<DefResult<'a>> {
        let of = of?;
        if let Some(ds) = of.decls
            && let Some(d) = own_decl(ds, key)
        {
            return Some(Self::of_decl(d));
        }
        let ty_name = of.ty?.named_type()?;
        if let Some(fb) = self.fb_named(ty_name) {
            return self.in_block(Some(fb), key);
        }
        if let Some(iface) = self
            .st
            .pous
            .iter()
            .find(|p| p.kind == PouKind::Interface && eq_str_ci(&p.name, ty_name))
            && let Some(m) = iface.methods.iter().find(|m| self.names_member(m, key))
        {
            return Some(Self::of_method(m));
        }
        if let Some(s) = self.st.type_defs.iter().find(|t| eq_str_ci(&t.name, ty_name))
            && let Some(f) = s.fields.iter().find(|x| x.name.eq_ignore_ascii_case(key))
        {
            return Some(DefResult {
                at: f.offset,
                ty: Some(&f.type_info),
                decls: None,
            });
        }
        None
    }

    fn global(&self, key: &str, variables: bool) -> Option<DefResult<'a>> {
        if variables
            && let Some(d) = self
                .st
                .globals
                .iter()
                .chain(&self.st.decls)
                .find(|d| d.name.eq_ignore_ascii_case(key) && d.section != "VAR_EXTERNAL")
        {
            return Some(Self::of_decl(d));
        }
        if let Some(fn_def) = self
            .st
            .pous
            .iter()
            .find(|p| p.kind == PouKind::Function && p.name.eq_ignore_ascii_case(key))
        {
            return Some(DefResult {
                at: fn_def.name_offset,
                ty: fn_def.ret.as_ref(),
                decls: Some(&fn_def.decls),
            });
        }
        if let Some(p) = self.st.pous.iter().find(|p| {
            matches!(
                p.kind,
                PouKind::FunctionBlock | PouKind::Class | PouKind::Program | PouKind::Interface
            ) && p.name.eq_ignore_ascii_case(key)
        }) {
            return Some(DefResult {
                at: p.name_offset,
                ty: None,
                decls: None,
            });
        }
        if let Some(t) = self.st.type_defs.iter().find(|t| t.name.eq_ignore_ascii_case(key)) {
            return Some(DefResult {
                at: t.offset,
                ty: None,
                decls: None,
            });
        }
        if let Some(e) = self
            .st
            .enum_defs
            .iter()
            .find(|e| !e.inline && e.name.eq_ignore_ascii_case(key))
        {
            return Some(DefResult {
                at: e.offset,
                ty: None,
                decls: None,
            });
        }
        if let Some(s) = self
            .st
            .subrange_defs
            .iter()
            .find(|s| s.name.eq_ignore_ascii_case(key))
        {
            return Some(DefResult {
                at: s.offset,
                ty: None,
                decls: None,
            });
        }
        if let Some(a) = self
            .st
            .alias_defs
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case(key))
        {
            return Some(DefResult {
                at: a.offset,
                ty: None,
                decls: None,
            });
        }
        for e in &self.st.enum_defs {
            if let Some((_, moff)) = e.members.iter().find(|(m, _)| m.eq_ignore_ascii_case(key)) {
                return Some(DefResult {
                    at: *moff,
                    ty: None,
                    decls: None,
                });
            }
        }
        None
    }

    fn plain(&self, idx: usize) -> Option<DefResult<'a>> {
        let key = self.toks.upper(self.source, idx);
        let where_off = self.toks.rows[idx][1];
        let span = self
            .spans
            .iter()
            .find(|s| where_off >= s.start && where_off < s.end);
        if let Some(sp) = span
            && sp.kind == TopSpanKind::Pou
        {
            if self.st.has_namespaces
                && let Some(fn_def) = self.st.pous.iter().find(|f| {
                    f.kind == PouKind::Function && f.kw_offset == sp.start && f.name.contains('.')
                })
            {
                if let Some(local) = own_decl(&fn_def.decls, &key) {
                    return Some(Self::of_decl(local));
                }
                if sp.name.eq_ignore_ascii_case(&key) {
                    return self.global(&fn_def.name.to_ascii_uppercase(), false);
                }
            }
            let fb = self.fb_named(&sp.name);
            if let Some(fb) = fb
                && key == "THIS"
            {
                return Some(DefResult {
                    at: fb.kw_offset,
                    ty: None,
                    decls: None,
                });
            }
            let iface = self
                .st
                .pous
                .iter()
                .find(|p| p.kind == PouKind::Interface && eq_str_ci(&p.name, &sp.name));
            let methods = fb
                .map(|f| f.methods.as_slice())
                .or_else(|| iface.map(|i| i.methods.as_slice()));
            if let Some(m) = methods.and_then(|ms| {
                ms.iter()
                    .find(|m| where_off >= m.start && where_off < m.end)
            }) {
                if m.property.is_some() && m.name.eq_ignore_ascii_case(&key) {
                    return Some(Self::of_method(m));
                }
                if let Some(mine) = own_decl(&m.decls, &key) {
                    return Some(Self::of_decl(mine));
                }
            }
            if let Some(pou) = self.st.pous.iter().find(|p| {
                matches!(p.kind, PouKind::Program | PouKind::Function)
                    && eq_str_ci(&p.name, &sp.name)
            }) && let Some(own) = own_decl(&pou.decls, &key)
            {
                return Some(Self::of_decl(own));
            }
            if let Some(inh) = self.in_block(fb, &key) {
                return Some(inh);
            }
        }
        self.global(&key, span.is_none_or(|s| s.kind != TopSpanKind::Type))
    }

    fn resolve_ns_call(&self, idx: usize) -> Option<DefResult<'a>> {
        if !self.st.has_namespaces || !self.toks.is_op(self.source, idx + 1, b'(') {
            return None;
        }
        let mut first = idx;
        while first >= 2
            && self.toks.is_op(self.source, first - 1, b'.')
            && self.toks.rows[first - 2][0] == IDENT
        {
            first -= 2;
        }
        if first < idx {
            let mut full = self.toks.text(self.source, first);
            let mut k = first;
            while k < idx {
                k += 2;
                full.push('.');
                full.push_str(&self.toks.text(self.source, k));
            }
            return self.global(&full.to_ascii_uppercase(), false);
        }
        let name = self.toks.text(self.source, idx);
        let where_off = self.toks.rows[idx][1];
        if let Some(sp) = self
            .spans
            .iter()
            .find(|s| s.kind == TopSpanKind::Pou && where_off >= s.start && where_off < s.end)
            && let Some(pou) = self.st.pous.iter().find(|p| p.kw_offset == sp.start)
        {
            for u in &pou.usings {
                let candidate = format!("{u}.{name}").to_ascii_uppercase();
                if let Some(hit) = self.global(&candidate, false) {
                    return Some(hit);
                }
            }
        }
        for u in &self.st.usings {
            let candidate = format!("{u}.{name}").to_ascii_uppercase();
            if let Some(hit) = self.global(&candidate, false) {
                return Some(hit);
            }
        }
        None
    }

    fn resolve(&self, idx: usize, depth_guard: usize) -> Option<DefResult<'a>> {
        if depth_guard > 32 {
            return None;
        }
        if let Some(ns) = self.resolve_ns_call(idx) {
            return Some(ns);
        }
        if idx >= 2 && self.toks.is_op(self.source, idx - 1, b'.') {
            if self.toks.rows[idx - 2][0] != IDENT {
                return None;
            }
            if self.toks.upper(self.source, idx - 2) == "THIS" {
                let where_off = self.toks.rows[idx - 2][1];
                if let Some(sp) = self
                    .spans
                    .iter()
                    .find(|s| s.kind == TopSpanKind::Pou && where_off >= s.start && where_off < s.end)
                {
                    return self.in_block(self.fb_named(&sp.name), &self.toks.upper(self.source, idx));
                }
            }
            let base = self.resolve(idx - 2, depth_guard + 1);
            return self.member(base, &self.toks.upper(self.source, idx));
        }
        let given = self.toks.is_op2(self.source, idx + 1, b':', b'=')
            || self.toks.is_op2(self.source, idx + 1, b'=', b'>');
        if given
            && idx > 0
            && (self.toks.is_op(self.source, idx - 1, b'(')
                || self.toks.is_op(self.source, idx - 1, b','))
        {
            let mut depth = 0i32;
            let mut j = idx - 1;
            loop {
                if self.toks.rows[j][0] == OP {
                    if self.toks.is_op(self.source, j, b')')
                        || self.toks.is_op(self.source, j, b']')
                    {
                        depth += 1;
                    } else if self.toks.is_op(self.source, j, b'(')
                        || self.toks.is_op(self.source, j, b'[')
                    {
                        if depth > 0 {
                            depth -= 1;
                        } else if self.toks.is_op(self.source, j, b'(')
                            && j > 0
                            && self.toks.rows[j - 1][0] == IDENT
                        {
                            let callee = self.resolve(j - 1, depth_guard + 1);
                            return self.member(callee, &self.toks.upper(self.source, idx));
                        } else {
                            return None;
                        }
                    }
                }
                if j == 0 {
                    break;
                }
                j -= 1;
            }
            return None;
        }
        self.plain(idx)
    }
}

fn definition_at_impl(source: &[u16], offset: u32) -> Option<u32> {
    let toks = CleanTokens::lex(source)?;
    let st = parse_structure(source, &toks);
    let n = toks.len();
    if n == 0 {
        return None;
    }

    // Binary search for token containing or ending at `offset`.
    let slice = &toks.rows[..n];
    let lo = slice.partition_point(|r| r[1] <= offset);
    let mut at = lo.checked_sub(1)?;
    let on_name = |idx: usize| -> bool {
        toks.rows
            .get(idx)
            .is_some_and(|r| r[0] == IDENT && offset <= r[2])
    };
    if !on_name(at) && toks.rows[at][1] == offset {
        at = at.checked_sub(1)?;
    }
    if !on_name(at) {
        return None;
    }

    if let Some(cfg) = &st.configuration
        && offset > cfg.offset
        && let Some(&target) = configuration_tag_uses(source, &toks, &st).get(&toks.rows[at][1])
    {
        return Some(target);
    }

    let spans = top_level_spans(source, &toks);
    let fbs: Vec<&PouDef> = st
        .pous
        .iter()
        .filter(|p| matches!(p.kind, PouKind::FunctionBlock | PouKind::Class))
        .collect();
    let resolver = DefResolver {
        source,
        toks: &toks,
        st: &st,
        spans: &spans,
        fbs,
        access_set: toks.is_op2(source, at + 1, b':', b'='),
    };
    resolver.resolve(at, 0).map(|r| r.at)
}

fn tag_renames_for_scene(source: &[u16], args: &JsonVal, out: &mut JsonOut) {
    let scope = ScopeArg::from_json(args.get("scope"));
    let from = args.get_str("from").unwrap_or("");
    let to = args.get_str("to").unwrap_or("");
    if from == to {
        out.raw("[]");
        return;
    }
    if matches!(scope, ScopeArg::Controller) {
        out.raw("[{\"from\":");
        out.str(from);
        out.raw(",\"to\":");
        out.str(to);
        out.raw("}]");
        return;
    }
    let ScopeArg::Pou(pname) = scope else {
        out.raw("[]");
        return;
    };
    let Some(toks) = CleanTokens::lex(source) else {
        out.raw("[]");
        return;
    };
    let st = parse_structure(source, &toks);
    if !st
        .pous
        .iter()
        .any(|p| p.kind == PouKind::Program && eq_str_ci(&p.name, &pname))
    {
        out.raw("[]");
        return;
    }
    let programs: Vec<(String, Option<String>)> =
        if let Some(arr) = args.get("controllerPrograms").and_then(JsonVal::as_arr) {
            arr.iter()
                .filter_map(|p| {
                    Some((
                        p.get_str("name")?.to_owned(),
                        p.get_str("type").map(str::to_owned),
                    ))
                })
                .collect()
        } else if let Some(cfg) = &st.configuration {
            cfg.programs
                .iter()
                .map(|p| (p.name.clone(), p.type_name.clone()))
                .collect()
        } else {
            Vec::new()
        };

    let mut renames: Vec<(String, String)> = programs
        .iter()
        .filter(|(_, ty)| ty.as_deref().is_some_and(|t| eq_str_ci(t, &pname)))
        .map(|(inst, _)| (format!("{inst}.{from}"), format!("{inst}.{to}")))
        .collect();

    let bare_taken = st
        .globals
        .iter()
        .chain(&st.decls)
        .any(|d| d.section != "VAR_EXTERNAL" && eq_str_ci(&d.name, from));
    if programs.len() == 1 && renames.len() == 1 && !bare_taken {
        renames.push((from.to_owned(), to.to_owned()));
    }
    out.ch('[');
    for (i, (f, t)) in renames.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"from\":");
        out.str(f);
        out.raw(",\"to\":");
        out.str(t);
        out.ch('}');
    }
    out.ch(']');
}

pub fn query_tags(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let kind = args.get_str("kind").unwrap_or("");
    let mut out = JsonOut::with_capacity(512);
    match kind {
        "list" => {
            if let Some(toks) = CleanTokens::lex(source) {
                let st = parse_structure(source, &toks);
                list_tags_json(&st, &mut out);
            } else {
                out.raw("[]");
            }
        }
        "sectionDecls" => {
            if let Some(toks) = CleanTokens::lex(source) {
                let st = parse_structure(source, &toks);
                section_declarations_json(&st, &mut out);
            } else {
                out.raw("[]");
            }
        }
        "scopes" => tag_scopes_json(source, &mut out),
        "typeOptions" => tag_type_options_json(source, &mut out),
        "nameError" => {
            let scope = ScopeArg::from_json(args.get("scope"));
            let name = args.get_str("name").unwrap_or("");
            let err = tag_name_error(source, &scope, name);
            out.raw("{\"error\":");
            out.opt_str(err.as_deref());
            out.ch('}');
        }
        "declareAt" => {
            let decl_end = args.get("declEnd").and_then(JsonVal::as_usize).unwrap_or(0);
            let tag = args.get("tag");
            let name = tag.and_then(|t| t.get_str("name")).unwrap_or("");
            let ty = tag.and_then(|t| t.get_str("type")).unwrap_or("");
            let section = tag.and_then(|t| t.get_str("section")).unwrap_or("VAR");
            let desc = tag.and_then(|t| t.get_str("description")).unwrap_or("");
            let next = if let Some(toks) = CleanTokens::lex(source) {
                declare_at_impl(source, &toks, decl_end, name, ty, section, desc)
            } else {
                String::from_utf16_lossy(source)
            };
            out.raw("{\"source\":");
            out.str(&next);
            out.ch('}');
        }
        "declareIn" => {
            let scope = ScopeArg::from_json(args.get("scope"));
            let tag = args.get("tag");
            let name = tag.and_then(|t| t.get_str("name")).unwrap_or("");
            let ty = tag.and_then(|t| t.get_str("type")).unwrap_or("");
            let section = tag.and_then(|t| t.get_str("section")).unwrap_or("VAR");
            let desc = tag.and_then(|t| t.get_str("description")).unwrap_or("");
            let next = declare_tag_in_impl(source, &scope, name, ty, section, desc);
            out.raw("{\"source\":");
            out.str(&next);
            out.ch('}');
        }
        "delete" => {
            let scope = ScopeArg::from_json(args.get("scope"));
            let name = args.get_str("name").unwrap_or("");
            let next = delete_tag_impl(source, &scope, name);
            out.raw("{\"source\":");
            out.str(&next);
            out.ch('}');
        }
        "rename" => {
            let scope = ScopeArg::from_json(args.get("scope"));
            let from = args.get_str("from").unwrap_or("");
            let to = args.get_str("to").unwrap_or("");
            match rename_tag_impl(source, &scope, from, to) {
                Ok(src) => {
                    out.raw("{\"source\":");
                    out.str(&src);
                    out.raw(",\"error\":null}");
                }
                Err(err) => {
                    out.raw("{\"source\":null,\"error\":");
                    out.str(&err);
                    out.ch('}');
                }
            }
        }
        "edit" => {
            let scope = ScopeArg::from_json(args.get("scope"));
            let name = args.get_str("name").unwrap_or("");
            let next = args.get("next");
            let nn = next.and_then(|v| v.get_str("name")).unwrap_or("");
            let nt = next.and_then(|v| v.get_str("type")).unwrap_or("");
            let ns = next.and_then(|v| v.get_str("section")).unwrap_or("VAR");
            let nd = next.and_then(|v| v.get_str("description")).unwrap_or("");
            match edit_tag_impl(source, &scope, name, nn, nt, ns, nd) {
                Ok(src) => {
                    out.raw("{\"source\":");
                    out.str(&src);
                    out.raw(",\"error\":null}");
                }
                Err(err) => {
                    out.raw("{\"source\":null,\"error\":");
                    out.str(&err);
                    out.ch('}');
                }
            }
        }
        "renamesForScene" => tag_renames_for_scene(source, args, &mut out),
        "definitionAt" => {
            let offset = args.get("offset").and_then(JsonVal::as_usize).unwrap_or(0) as u32;
            match definition_at_impl(source, offset) {
                Some(at) => out.u32(at),
                None => out.null(),
            }
        }
        _ => out.null(),
    }
    out.into_bytes()
}
