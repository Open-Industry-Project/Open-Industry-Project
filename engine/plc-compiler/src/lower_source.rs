//! Prepare whole graphical bodies and generic functions before the normal
//! ST passes. A partial lowering is never submitted for execution.
use crate::lexer::{self, IDENT, KW, STRIDE, eq_ascii};
use crate::source_build::word;
use std::collections::HashMap;

#[path = "edge_inputs.rs"]
mod edge_inputs;

#[path = "motion_source.rs"]
mod motion;
#[path = "namespace_source.rs"]
pub(crate) mod namespaces;

struct Change {
    start: u32,
    end: u32,
    original: u32,
}

#[derive(Default)]
pub(crate) struct Expansion {
    generated_names: HashMap<String, std::collections::HashSet<String>>,
    pub text: Vec<u16>,
    changes: Vec<Change>,
    subscripts: Vec<(u32, u32)>,
    pub edges: Vec<u16>,
    pub functions: bool,
    pub constants: bool,
    pub names: Vec<String>,
}

impl Expansion {
    pub(crate) fn original_offset(&self, offset: u32) -> u32 {
        let n = self.changes.partition_point(|c| c.start <= offset);
        if n == 0 {
            return offset;
        }
        let c = &self.changes[n - 1];
        c.original + offset.saturating_sub(c.end)
    }

    // Only an indexed operand has a precise origin inside a diagram.
    // Ordinary ST between diagrams moves by the preceding change in length.
    pub(crate) fn operand_offset(&self, at: u32) -> u32 {
        match self.subscripts.binary_search_by_key(&at, |p| p.0) {
            Ok(i) => self.subscripts[i].1,
            Err(_) => self.original_offset(at),
        }
    }

    fn move_sites(&mut self, origin: impl Fn(u32) -> u32) {
        for change in &mut self.changes {
            change.original = origin(change.original);
        }
        if self.changes.is_empty() {
            let text = String::from_utf16_lossy(&self.text);
            self.text = move_sites(&text, origin).encode_utf16().collect();
        }
    }

    pub(crate) fn plain(text: Vec<u16>) -> Self {
        Self {
            text,
            ..Default::default()
        }
    }
    fn rewritten(sheet: Option<Self>, text: Vec<u16>, names: Vec<String>, functions: bool) -> Self {
        let mut result = sheet.unwrap_or_default();
        result.text = text;
        result.names = names;
        result.functions = functions;
        result.changes.clear();
        result.subscripts = Vec::new();
        result
    }
    pub fn generated(&self, owner: &str, field: &str, at: u32) -> bool {
        if self
            .generated_names
            .get(owner)
            .is_some_and(|names| names.contains(field))
        {
            return true;
        }
        let pos = self.changes.partition_point(|c| c.end <= at);
        self.changes.get(pos).is_some_and(|c| at >= c.start)
    }
    // Lowered code retains the lexical order of the arithmetic sites within
    // each body unless an expansion duplicates or removes an expression.
    // Map the sites separately from generated spans. A zero-length change
    // updates the offset without hiding any field declarations.
    // Returns whether the text already named each site's position.
    fn arithmetic_sites(&mut self, source: &[u16], tokens: &[u32]) -> bool {
        if !self.changes.is_empty() {
            return false;
        }
        let pins = self.names.iter().any(|entry| entry.starts_with('#'));
        let original: HashMap<_, _> = fault_sites(source, tokens, pins).into_iter().collect();
        if original.is_empty() {
            return true;
        }
        let mut lowered = Vec::new();
        lexer::lex(&self.text, &mut lowered);
        let generated = fault_sites(&self.text, &lowered, pins);
        // The pass that inlines a function writes the position after each operator.
        let marked: Vec<(u32, u32)> = generated
            .iter()
            .flat_map(|(_, sites)| sites)
            .filter_map(|&(_, at)| Some((at, self.marked_site(at)?)))
            .collect();
        for &(at, offset) in &marked {
            self.site(at, offset);
        }
        let owners = if marked.is_empty() {
            generated
        } else {
            Vec::new()
        };
        for (owner, sites) in owners {
            let Some(orig) = original.get(&owner) else {
                continue;
            };
            for op in 0..3 {
                let positions: Vec<_> = orig.iter().filter(|x| x.0 == op).map(|x| x.1).collect();
                let generated = sites.iter().filter(|x| x.0 == op);
                if positions.len() != 1 && generated.clone().count() != positions.len() {
                    continue;
                }
                for (&(_, at), &offset) in generated.zip(positions.iter().cycle()) {
                    self.site(at, offset);
                }
            }
        }
        self.changes.sort_unstable_by_key(|c| c.start);
        !marked.is_empty()
    }
    fn site(&mut self, at: u32, offset: u32) {
        self.changes.push(Change {
            start: at,
            end: at,
            original: offset,
        });
        self.changes.push(Change {
            start: at + 1,
            end: at + 1,
            original: at + 1,
        });
    }

    fn marked_site(&self, at: u32) -> Option<u32> {
        let rest = self.text.get(at as usize..)?;
        let rest = String::from_utf16_lossy(&rest[..rest.len().min(32)]);
        let mark = rest.find("(*OIP_FN_AT_").filter(|&n| n <= 4)?;
        rest[mark + 12..].split_once("*)")?.0.parse().ok()
    }

    pub fn encode(&self, bytes: &mut Vec<u8>) {
        let mut push = |n: u32| bytes.extend(n.to_le_bytes());
        push(u32::from(self.functions) | (u32::from(self.constants) << 1));
        push(self.changes.len() as u32);
        for c in &self.changes {
            push(c.start);
            push(c.end);
            push(c.original);
        }
        push(self.names.len() as u32);
        for name in &self.names {
            push(name.encode_utf16().count() as u32);
        }
        push(self.text.len() as u32);
        push(self.edges.len() as u32);
        for name in &self.names {
            for n in name.encode_utf16() {
                bytes.extend(n.to_le_bytes());
            }
        }
        for n in self.text.iter().chain(&self.edges) {
            bytes.extend(n.to_le_bytes());
        }
    }
}

/// A generated check names the position it was written for. Move each one from the text of an
/// earlier pass to the text that pass read.
pub(crate) fn move_sites(text: &str, origin: impl Fn(u32) -> u32) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("OIP_FN_") {
        let name = rest[at..]
            .find(|c: char| c != '_' && !c.is_ascii_alphanumeric())
            .map_or(rest.len(), |n| at + n);
        let digits = rest[at..name].find("_AT_").map(|n| at + n + 4);
        let site = digits.and_then(|start| {
            let end = rest[start..name]
                .find(|c: char| !c.is_ascii_digit())
                .map_or(name, |n| start + n);
            Some((start, end, rest[start..end].parse::<u32>().ok()?))
        });
        if let Some((start, end, site)) = site {
            out.push_str(&rest[..start]);
            out.push_str(&origin(site).to_string());
            rest = &rest[end..];
        } else {
            out.push_str(&rest[..name]);
            rest = &rest[name..];
        }
    }
    out.push_str(rest);
    out
}

type Names = HashMap<String, String>;
#[derive(Default)]
struct Scope {
    vars: Names,
    result: Option<String>,
    ports: Vec<(String, String, String)>,
}

// Use the same variable names for lowering a box and resolving its ports.
// The ST declaration reader checks the actual declarations after lowering.
fn environment(local: &Scope, globals: &Scope, defs: &HashMap<String, Scope>) -> Option<Names> {
    let mut names = globals.vars.clone();
    names.extend(local.vars.clone());
    let mut budget = 16 * 1024 * 1024usize;
    let mut pins = Names::new();
    for (name, def) in defs {
        if let Some(result) = &def.result {
            pins.insert(format!("{name}()"), result.clone());
            for (pin, section, t) in &def.ports {
                pins.insert(format!("{name}.{pin}"), format!("{section} {t}"));
            }
        }
    }
    for (name, ty) in &names {
        let Some(def) = defs.get(ty) else { continue };
        for (pin, section, t) in &def.ports {
            budget = budget.checked_sub(name.len() + pin.len() + t.len() + 128)?;
            if t == "BOOL" {
                let suffix = if section == "VAR_INPUT" { "." } else { ".." };
                pins.entry(format!("{name}{suffix}"))
                    .or_insert_with(|| pin.clone());
            }
            pins.insert(format!("{name}.{pin}"), format!("{section} {t}"));
        }
    }
    names.extend(pins);
    Some(names)
}

struct Diagram {
    declarations: usize,
    start: usize,
    end: usize,
    scope: String,
}

// The position of a remembered edge is part of a controller's state.
// Keep the whole edge rung and its ordinal across an online edit.
fn edge_key(words: &[String], out: &mut Vec<u16>) {
    let mut first = 0;
    let mut edge = false;
    out.push(0);
    for (n, t) in words.iter().enumerate() {
        if n >= 2
            && matches!(words[n - 2].as_str(), "(" | "|")
            && matches!(words[n - 1].as_str(), "P" | "N")
            && !matches!(t.as_str(), "|" | ")")
        {
            edge = true;
        }
        if n > 0 && ((t == ">" && words[n - 1] == ">") || t == ":" || t == "RETURN") {
            edge = true;
        }
        if t == ";" {
            out.push(1);
            if edge {
                for w in &words[first..=n] {
                    out.extend(w.encode_utf16());
                    out.push(2);
                }
            }
            first = n + 1;
            edge = false;
        }
    }
}

fn diagrams(source: &[u16], tokens: &[u32]) -> Option<Expansion> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let words = (0..rows.len())
        .map(|i| word(source, tokens, i))
        .collect::<Option<Vec<_>>>()?;
    let mut defs = HashMap::<String, Scope>::new();
    let mut owner = String::new();
    let mut sections = Vec::new();
    let mut declarations = 0;
    let mut i = 0;
    defs.insert(String::new(), Scope::default());
    while i < words.len() - 1 {
        match words[i].as_str() {
            "FUNCTION_BLOCK" | "FUNCTION" | "PROGRAM" if rows[i + 1][0] == IDENT => {
                if !owner.is_empty() {
                    return None;
                }
                owner = words[i + 1].clone();
                let mut scope = Scope::default();
                if words[i] == "FUNCTION" {
                    if words.get(i + 2)? != ":" {
                        return None;
                    }
                    let result = words.get(i + 3)?.clone();
                    scope.vars.insert(owner.clone(), result.clone());
                    scope.result = Some(result);
                }
                defs.insert(owner.clone(), scope);
                declarations = i + if words[i] == "FUNCTION" { 4 } else { 2 };
                i += 2;
            }
            "END_FUNCTION_BLOCK" | "END_FUNCTION" | "END_PROGRAM" => {
                owner.clear();
                i += 1;
                declarations = i;
            }
            "END_TYPE" => {
                i += 1;
                declarations = i;
            }
            "CONFIGURATION" => break,
            "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP" | "VAR_GLOBAL"
            | "VAR_EXTERNAL" => {
                let section = &words[i];
                let scope = defs.get_mut(&owner)?;
                i += 1;
                while matches!(
                    words.get(i).map(String::as_str),
                    Some("RETAIN" | "NON_RETAIN" | "CONSTANT" | "PERSISTENT")
                ) && !matches!(words.get(i + 1)?.as_str(), ":" | "," | "AT")
                {
                    i += 1;
                }
                while words.get(i)? != "END_VAR" {
                    let start = i;
                    while rows.get(i)?[0] == IDENT {
                        i += 1;
                        if words.get(i)? != "," {
                            break;
                        }
                        i += 1;
                    }
                    let names_end = i;
                    if words.get(i).map(String::as_str) == Some("AT") {
                        i += 2;
                    }
                    if words.get(i)? != ":" {
                        return None;
                    }
                    let ty = words.get(i + 1)?;
                    for name in words.get(start..names_end)?.iter().step_by(2) {
                        scope.vars.insert(name.clone(), ty.clone());
                        if matches!(section.as_str(), "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT") {
                            scope
                                .ports
                                .push((name.clone(), section.clone(), ty.clone()));
                        }
                    }
                    while words.get(i)? != ";" {
                        i += 1;
                    }
                    i += 1;
                }
                i += 1;
                declarations = i;
            }
            // These words are also variable names, and `CASE Step OF` puts a keyword after one.
            // Only the start of a statement can open a chart.
            "INITIAL_STEP" | "STEP" | "ACTION" | "TRANSITION"
                if matches!(rows[i + 1][0], IDENT | KW)
                    && (i == declarations || words[i - 1] == ";") =>
            {
                let start = i;
                let end = i + words[i..].iter().position(|t| {
                    matches!(t.as_str(), "END_PROGRAM" | "END_FUNCTION_BLOCK" | "")
                })? - 1;
                // An SFC owns the whole body. Only LD and FBD can follow statements.
                if start != declarations {
                    return None;
                }
                sections.push(Diagram {
                    declarations,
                    start,
                    end,
                    scope: owner.clone(),
                });
                i = end + 1;
            }
            "LADDER" | "FBD" if lexer::opens_sheet(source, rows, i) => {
                let start = i;
                let last = if words[i] == "FBD" {
                    "END_FBD"
                } else {
                    "END_LADDER"
                };
                let end = i + words[i..].iter().position(|t| t == last)?;
                if start > 0
                    && !matches!(words[start - 1].as_str(), "END_VAR" | ";")
                    && !(start > 1
                        && matches!(words[start - 2].as_str(), "PROGRAM" | "FUNCTION_BLOCK"))
                {
                    return None;
                }
                sections.push(Diagram {
                    declarations,
                    start,
                    end,
                    scope: owner.clone(),
                });
                i = end + 1;
            }
            _ => i += 1,
        }
    }
    if sections.is_empty() {
        return None;
    }
    let globals = defs.get("")?;
    let mut result = Expansion::default();
    // Generated storage belongs with the POU declarations, even when
    // executable text or another diagram precedes the first indexed rung.
    let mut edits = Vec::new();
    let mut budget = crate::incremental::MAX_DOCUMENT;
    for diagram in sections {
        let (a, b) = (diagram.start, diagram.end);
        let mut names = environment(defs.get(&diagram.scope)?, globals, &defs)?;
        if let Some(taken) = result.generated_names.get(&diagram.scope) {
            for name in taken {
                names.insert(name.clone(), String::new());
            }
        }
        let chart = !matches!(words[a].as_str(), "FBD" | "LADDER");
        let (head, tail) = if chart { (1, 2) } else { (2, 1) };
        let body =
            String::from_utf16(&source[rows[a][head] as usize..rows[b][tail] as usize]).ok()?;
        let mut subscripts = Vec::new();
        let (decls, st) = if words[a] == "FBD" {
            crate::network_source::fbd(&body, &names)?
        } else if chart {
            // Action statement bodies can change in a live online edit without
            // changing the chart's state layout; keep action names, steps, qualifiers
            // and transitions in `edges`, and skip tokens inside `ACTION <name> : ... END_ACTION`.
            let mut in_action = false;
            let mut idx = a;
            while idx <= b {
                let w = &words[idx];
                if w == "ACTION" {
                    result.edges.extend(w.encode_utf16());
                    result.edges.push(0);
                    if let Some(name) = words.get(idx + 1) {
                        result.edges.extend(name.encode_utf16());
                        result.edges.push(0);
                    }
                    in_action = true;
                    idx += 2;
                    continue;
                }
                if w == "END_ACTION" {
                    in_action = false;
                    result.edges.extend(w.encode_utf16());
                    result.edges.push(0);
                    idx += 1;
                    continue;
                }
                if !in_action {
                    result.edges.extend(w.encode_utf16());
                    result.edges.push(0);
                }
                idx += 1;
            }
            crate::chart_source::sfc(&body, &names)?
        } else {
            if defs.get(&diagram.scope)?.result.is_some()
                && words[a + 1..b].windows(3).any(|w| {
                    matches!(w[0].as_str(), "(" | "|")
                        && matches!(w[1].as_str(), "P" | "N")
                        && !matches!(w[2].as_str(), "|" | ")")
                })
            {
                return None;
            }
            let whole_before = a == 0
                || matches!(
                    words[a - 1].as_str(),
                    "END_VAR" | "END_TYPE" | "END_FUNCTION_BLOCK" | "END_PROGRAM" | "END_FUNCTION"
                )
                || (a >= 2 && matches!(words[a - 2].as_str(), "PROGRAM" | "FUNCTION_BLOCK"));
            let whole_after = matches!(
                words.get(b + 1).map(String::as_str),
                None | Some(
                    "" | "END_PROGRAM" | "END_FUNCTION_BLOCK" | "END_FUNCTION" | "CONFIGURATION"
                )
            );
            if !whole_before || !whole_after {
                result.edges.push(u16::MAX);
            }
            edge_key(&words[a + 1..b], &mut result.edges);
            crate::diagram_source::ladder(&body, &names, &mut subscripts)?
        };
        // Later ST passes can move these declarations. Keep their name
        // and owner so generated chart state stays out of the user tags.
        if !decls.is_empty() {
            let helpers = result.generated_names.entry(diagram.scope).or_default();
            for pair in crate::diagram_source::tokens(&decls)?.windows(2) {
                if pair[0].kind == IDENT && pair[1].value == ":" {
                    helpers.insert(pair[0].value.clone());
                }
            }
        }
        budget = budget.checked_sub(decls.len() + st.len())?;
        if !decls.is_empty() {
            let at = rows.get(diagram.declarations)?[1];
            edits.push((at, at, decls, Vec::new()));
        }
        for (_, at) in &mut subscripts {
            *at += rows[a][head];
        }
        edits.push((rows[a][1], rows[b][2], st, subscripts));
    }
    edits.sort_by_key(|(start, end, ..)| (*start, *end));
    let mut cursor = 0;
    for (from, to, text, subscripts) in edits {
        result
            .text
            .extend_from_slice(source.get(cursor..from as usize)?);
        let start = result.text.len() as u32;
        result.text.push(b'\n' as u16);
        result.subscripts.extend(
            subscripts
                .into_iter()
                .map(|(at, source)| (start + 1 + at, source)),
        );
        result.text.extend(text.encode_utf16());
        result.text.push(b'\n' as u16);
        if result.text.len() > crate::incremental::MAX_DOCUMENT {
            return None;
        }
        cursor = to as usize;
        result.changes.push(Change {
            start,
            end: result.text.len() as u32,
            original: to,
        });
    }
    result.text.extend_from_slice(&source[cursor..]);
    (result.text.len() <= crate::incremental::MAX_DOCUMENT).then_some(result)
}

type BodySites = (String, Vec<(u8, u32)>);

fn fault_sites(source: &[u16], tokens: &[u32], pins: bool) -> Vec<BodySites> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let mut sites = Vec::new();
    let mut current = Vec::new();
    let mut owner = String::new();
    let mut configuration = false;
    let mut instance = None;
    for (i, row) in rows.iter().enumerate() {
        let text = &source[row[1] as usize..row[2] as usize];
        // Lowering can move globals out of CONFIGURATION or expand another
        // pin into several wires. Pin identity survives both changes.
        if pins && row[0] == IDENT && eq_ascii(text, b"CONFIGURATION") {
            configuration = true;
        }
        if configuration {
            if eq_ascii(text, b"PROGRAM") {
                let next = word(source, tokens, i + 1);
                instance = if matches!(next.as_deref(), Some("RETAIN" | "NON_RETAIN")) {
                    word(source, tokens, i + 2)
                } else {
                    next
                };
            } else if eq_ascii(text, b";") {
                instance = None;
            } else if let Some(name) = &instance
                && row[0] == IDENT
                && matches!(word(source, tokens, i + 1).as_deref(), Some(":=" | "=>"))
                && let Some(pin) = word(source, tokens, i)
            {
                sites.push((format!("#wire.{name}.{pin}"), vec![(0, row[1])]));
            }
            continue;
        }
        if row[0] == KW {
            if [b"PROGRAM".as_slice(), b"FUNCTION_BLOCK", b"FUNCTION"]
                .iter()
                .any(|s| eq_ascii(text, s))
            {
                if let Some(name) = rows.get(i + 1) {
                    if !current.is_empty() {
                        sites.push((std::mem::take(&mut owner), std::mem::take(&mut current)));
                    }
                    let name_of = |t: &[u32; STRIDE]| {
                        String::from_utf16_lossy(&source[t[1] as usize..t[2] as usize])
                            .to_ascii_uppercase()
                    };
                    owner = name_of(name);
                    // Each function specialization declares its result first.
                    // Map every copy back to the original function separately.
                    if owner.starts_with("OIP_FN_TYPE")
                        && let Some([section, result]) = rows.get(i + 2..i + 4)
                        && eq_ascii(
                            &source[section[1] as usize..section[2] as usize],
                            b"VAR_OUTPUT",
                        )
                    {
                        owner = name_of(result);
                    }
                }
            } else if [
                b"END_PROGRAM".as_slice(),
                b"END_FUNCTION_BLOCK",
                b"END_FUNCTION",
            ]
            .iter()
            .any(|s| eq_ascii(text, s))
            {
                if !current.is_empty() {
                    sites.push((std::mem::take(&mut owner), std::mem::take(&mut current)));
                }
                owner.clear();
            }
        }
        let op = if eq_ascii(text, b"/") {
            0
        } else if eq_ascii(text, b"MOD") {
            1
        } else if eq_ascii(text, b"DIV") {
            2
        } else {
            continue;
        };
        current.push((op, row[1]));
    }
    if !current.is_empty() {
        sites.push((owner, current));
    }
    sites
}

pub(crate) fn lower(source: &[u16], tokens: &[u32]) -> Option<Option<Expansion>> {
    let mut expanded = expand(source, tokens)?;
    if let Some(result) = &mut expanded {
        result.arithmetic_sites(source, tokens);
    }
    Some(expanded)
}

fn expand(source: &[u16], tokens: &[u32]) -> Option<Option<Expansion>> {
    // These are internal statements introduced after parsing. Never accept
    // them as source, including in a block reused from a previous build.
    let rows = tokens.as_chunks::<STRIDE>().0;
    if rows.iter().any(|t| {
        t[0] == IDENT
            && t[2] - t[1] >= 7
            && eq_ascii(&source[t[1] as usize..t[1] as usize + 7], b"OIP_FN_")
    }) {
        return None;
    }
    if rows.iter().enumerate().any(|(i, t)| {
        t[0] == IDENT
            && matches!(t[2] - t[1], 5 | 9)
            && (eq_ascii(&source[t[1] as usize..t[2] as usize], b"NAMESPACE")
                || eq_ascii(&source[t[1] as usize..t[2] as usize], b"USING")
                    && rows.get(i + 1).is_some_and(|r| r[0] == IDENT))
    }) {
        let (text, origins) = namespaces::expand(source, tokens)?;
        if text.len() > crate::incremental::MAX_DOCUMENT {
            return None;
        }
        let mut fresh = Vec::new();
        lexer::lex(&text, &mut fresh);
        let mut result =
            lower_once(&text, &fresh, true)?.unwrap_or_else(|| Expansion::plain(text.clone()));
        result.move_sites(|at| origin(&origins, at));
        // Bodies have the names this pass gave them, so match their operators to its text.
        if result.changes.is_empty() && !result.arithmetic_sites(&text, &fresh) {
            result.move_sites(|at| origin(&origins, at));
        }
        return Some(Some(result));
    }
    if let Some(text) = imported_types(source, tokens)? {
        let mut fresh = Vec::new();
        lexer::lex(&text, &mut fresh);
        return Some(Some(
            lower_once(&text, &fresh, true)?.unwrap_or_else(|| Expansion::plain(text)),
        ));
    }
    // Keep bit selection attached to its element through array lowering.
    // The member is resolved against the final scalar slot, after indexing.
    let mut text = Vec::new();
    let mut start = 0;
    let mut shifts = Vec::new();
    for pair in rows.windows(2) {
        let [previous, t] = pair else {
            return None;
        };
        if t[0] != lexer::NUM
            || previous[0] != lexer::OP
            || !eq_ascii(&source[previous[1] as usize..previous[2] as usize], b".")
        {
            continue;
        }
        let token = &source[t[1] as usize..t[2] as usize];
        let (prefix, skip) = match token {
            [37, c, ..] if token.len() > 2 => match u8::try_from(*c).ok()?.to_ascii_uppercase() {
                b'X' => ("OIP_FN_BIT_", 2),
                b'B' => ("OIP_FN_SLICE_B", 2),
                b'W' => ("OIP_FN_SLICE_W", 2),
                b'D' => ("OIP_FN_SLICE_D", 2),
                _ => continue,
            },
            _ => ("OIP_FN_BIT_", 0),
        };
        if !token[skip..].iter().all(|&c| (48..=57).contains(&c)) {
            continue;
        }
        // An address consumes a following dot as part of its byte.bit
        // spelling. Keep the selector separate when replacing its %X.
        text.extend_from_slice(source.get(start..previous[1] as usize)?);
        text.push(b' ' as u16);
        text.extend_from_slice(source.get(previous[1] as usize..t[1] as usize)?);
        text.extend(prefix.encode_utf16());
        start = t[1] as usize + skip;
        shifts.push((text.len() as u32, (text.len() - start) as u32));
    }
    if start != 0 {
        text.extend_from_slice(source.get(start..)?);
        if text.len() > crate::incremental::MAX_DOCUMENT {
            return None;
        }
        let mut fresh = Vec::new();
        lexer::lex(&text, &mut fresh);
        let expansion =
            lower_shifted(&text, &fresh, true, &shifts)?.unwrap_or(Expansion::plain(text));
        return Some(Some(expansion));
    }
    lower_once(source, tokens, true)
}

// Without a namespace declaration, dotted type names resolve to their last
// component. Leave calls and member access untouched. Blank the qualifiers
// in place so line and column information survives the rewrite.
fn imported_types(source: &[u16], tokens: &[u32]) -> Option<Option<Vec<u16>>> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let mut text = None;
    let mut omit = |first: usize, end: usize| {
        let dst = text.get_or_insert_with(|| source.to_vec());
        for row in &rows[first..end] {
            dst[row[1] as usize..row[2] as usize].fill(32);
        }
    };
    let is = |i: usize, key: &[u8]| {
        rows.get(i)
            .is_some_and(|t| eq_ascii(&source[t[1] as usize..t[2] as usize], key))
    };
    let mut i = 0;
    while i + 3 < rows.len() {
        if rows[i + 1][0] != IDENT
            || (!is(i + 2, b".") && !is(i, b"EXTENDS") && !is(i, b"IMPLEMENTS"))
        {
            i += 1;
            continue;
        }
        let bases = is(i, b"EXTENDS") || is(i, b"IMPLEMENTS");
        let array = i > 0 && is(i, b"OF") && is(i - 1, b"]");
        let declaration = i > 0 && is(i, b":") && matches!(rows[i - 1][0], IDENT | lexer::ADDR);
        if !bases && !declaration && !array && !is(i, b"REF_TO") {
            i += 1;
            continue;
        }
        let root = bases && i >= 2 && is(i - 2, b"INTERFACE");
        let mut kept = false;
        loop {
            let first = i + 1;
            let mut last = first;
            while is(last + 1, b".") && rows.get(last + 2).is_some_and(|t| t[0] == IDENT) {
                last += 2;
            }
            if root && last == first + 2 && is(first, b"__SYSTEM") {
                if !kept && is(last + 1, b",") {
                    omit(first, last + 2);
                } else {
                    omit(i, last + 1);
                }
            } else {
                // A CASE arm can start with a member access after a colon.
                if first != last && !(declaration && (is(last + 1, b":=") || is(last + 1, b"("))) {
                    omit(first, last);
                }
                kept = true;
            }
            i = last + 1;
            if !bases || !is(i, b",") {
                break;
            }
        }
    }
    Some(text)
}

fn lower_once(source: &[u16], tokens: &[u32], allow_constants: bool) -> Option<Option<Expansion>> {
    lower_shifted(source, tokens, allow_constants, &[])
}

/// The source position of `at`, from the pairs a rewrite left behind it.
fn origin(origins: &[(u32, u32)], at: u32) -> u32 {
    let n = origins.partition_point(|o| o.0 <= at);
    n.checked_sub(1)
        .map_or(at, |n| at - origins[n].0 + origins[n].1)
}

/// Undo the shifts a bit selector's longer spelling makes.
fn unshift(at: u32, shifts: &[(u32, u32)]) -> u32 {
    let n = shifts.partition_point(|pair| pair.0 <= at);
    n.checked_sub(1)
        .map_or(at, |n| at.saturating_sub(shifts[n].1))
}

fn lower_shifted(
    source: &[u16],
    tokens: &[u32],
    allow_constants: bool,
    shifts: &[(u32, u32)],
) -> Option<Option<Expansion>> {
    let mut edged = false;
    let mut located = false;
    let mut aggregate = false;
    let mut diagram = false;
    let mut function = false;
    let mut objects = false;
    let mut axes = false;
    let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
    for (i, &[kind, from, to, ..]) in rows.iter().enumerate() {
        if kind == lexer::OP
            && to - from == 1
            && source[from as usize] == b':' as u16
            && rows.get(i + 1).is_some_and(|r| {
                r[0] == lexer::OP && eq_ascii(&source[r[1] as usize..r[2] as usize], b"(")
            })
        {
            aggregate = true;
        }
        // A sealed block can appear without methods or a derived block.
        // FINAL alone is also a valid block name.
        if i > 0
            && to - from == 5
            && rows.get(i + 1).is_some_and(|r| r[0] == IDENT)
            && eq_ascii(&source[from as usize..to as usize], b"FINAL")
            && eq_ascii(
                &source[rows[i - 1][1] as usize..rows[i - 1][2] as usize],
                b"FUNCTION_BLOCK",
            )
        {
            objects = true;
        }
        if matches!(kind, IDENT | KW)
            && matches!(to - from, 5..=7 | 9 | 12)
            && rows.get(i + 1).is_some_and(|r| matches!(r[0], IDENT | KW))
            && !lexer::before_operator(source, rows, i)
            && [
                b"METHOD".as_slice(),
                b"REF_TO",
                b"EXTENDS",
                b"PROPERTY_GET",
                b"PROPERTY_SET",
                b"CLASS",
                b"INTERFACE",
            ]
            .iter()
            .any(|name| eq_ascii(&source[from as usize..to as usize], name))
        {
            objects = true;
        } else if kind == IDENT
            && to - from == 6
            && i > 0
            && (eq_ascii(&source[from as usize..to as usize], b"R_EDGE")
                || eq_ascii(&source[from as usize..to as usize], b"F_EDGE"))
            && eq_ascii(
                &source[rows[i - 1][1] as usize..rows[i - 1][2] as usize],
                b"BOOL",
            )
        {
            edged = true;
        } else if kind == KW
            && to - from == 8
            && eq_ascii(&source[from as usize..to as usize], b"CONSTANT")
        {
            if !allow_constants {
                return None;
            }
            // A coil or a block output on a sheet can write a constant. Resolve
            // names in the statements the sheet stands for.
            let mut fresh = Vec::new();
            if (0..rows.len()).any(|i| {
                let name = &source[rows[i][1] as usize..rows[i][2] as usize];
                (eq_ascii(name, b"LADDER") || eq_ascii(name, b"FBD"))
                    && lexer::opens_sheet(source, rows, i)
            }) {
                let sheets = diagrams(source, tokens)?;
                lexer::lex(&sheets.text, &mut fresh);
                let inner = lower_once(&sheets.text, &fresh, true)??;
                let mut moved = Expansion::rewritten(None, inner.text, Vec::new(), false);
                moved.move_sites(|at| unshift(sheets.operand_offset(at), shifts));
                let mut result =
                    Expansion::rewritten(Some(sheets), moved.text, inner.names, inner.functions);
                result.constants = true;
                return Some(Some(result));
            }
            let (text, origins) = crate::constant_source::expand(source, tokens)?;
            lexer::lex(&text, &mut fresh);
            let mut result = lower_once(&text, &fresh, false)?.unwrap_or(Expansion::plain(text));
            result.move_sites(|at| unshift(origin(&origins, at), shifts));
            result.constants = true;
            return Some(Some(result));
        } else if kind == IDENT
            && to - from == 8
            && eq_ascii(&source[from as usize..to as usize], b"AXIS_REF")
        {
            axes = true;
        } else if kind == lexer::ADDR {
            located = true;
        } else if kind == KW
            && ((to - from == 4 && eq_ascii(&source[from as usize..to as usize], b"TYPE"))
                || (to - from == 5 && eq_ascii(&source[from as usize..to as usize], b"ARRAY")))
        {
            aggregate = true;
        } else if kind == KW
            && to - from == 8
            && eq_ascii(&source[from as usize..to as usize], b"FUNCTION")
        {
            function = true;
        } else if kind == IDENT && !diagram {
            let name = &source[from as usize..to as usize];
            diagram = match to - from {
                12 => {
                    rows.get(i + 1).is_some_and(|r| r[0] == IDENT)
                        && eq_ascii(name, b"INITIAL_STEP")
                }
                6 | 3 => {
                    (eq_ascii(name, b"LADDER") || eq_ascii(name, b"FBD"))
                        && lexer::opens_sheet(source, rows, i)
                }
                _ => false,
            };
        }
    }
    if edged && (!allow_constants || located || aggregate || diagram || function) {
        return None;
    }
    if edged && !objects {
        return edge_inputs::expand(source, tokens).map(Some);
    }
    if objects {
        if located {
            return None;
        }
        let sheets = if diagram {
            Some(diagrams(source, tokens)?)
        } else {
            None
        };
        let input = sheets.as_ref().map_or(source, |e| e.text.as_slice());
        if crate::object_source::diagnose(source, tokens).is_some() {
            return None;
        }
        let (text, names) = crate::object_source::lower(&String::from_utf16(input).ok()?)?;
        let mut moved = Expansion::rewritten(None, text.encode_utf16().collect(), Vec::new(), true);
        moved
            .move_sites(|at| unshift(sheets.as_ref().map_or(at, |s| s.operand_offset(at)), shifts));
        return Some(Some(Expansion::rewritten(sheets, moved.text, names, true)));
    }
    if located && let Some(stripped) = crate::located_source::unbound(source, tokens) {
        let mut fresh = Vec::new();
        lexer::lex(&stripped, &mut fresh);
        if let Some(result) = lower(&stripped, &fresh)? {
            return Some(Some(result));
        }
        return Some(Some(Expansion::plain(stripped)));
    }
    if located {
        if function {
            if tokens.as_chunks::<STRIDE>().0.iter().any(|&[k, s, e, ..]| {
                k == lexer::ADDR
                    && source.get(s as usize..e as usize).is_some_and(|w| {
                        w.len() >= 2
                            && w[0] == b'%' as u16
                            && (w[1] == b'I' as u16 || w[1] == b'i' as u16)
                    })
            }) {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "cannot pass read-only input to VAR_IN_OUT".into()
                });
            }
            return None;
        }
        let sheets = if diagram {
            Some(diagrams(source, tokens)?)
        } else {
            None
        };
        let mut fresh = Vec::new();
        let (input, keys) = if let Some(sheet) = &sheets {
            lexer::lex(&sheet.text, &mut fresh);
            (sheet.text.as_slice(), fresh.as_slice())
        } else {
            (source, tokens)
        };
        let (text, names) = if aggregate {
            crate::located_source::aggregates(input, keys)?
        } else {
            crate::located_source::expand(input, keys)?
        };
        return Some(Some(Expansion::rewritten(sheets, text, names, false)));
    }
    let mut expansion = if diagram {
        Some(diagrams(source, tokens)?)
    } else {
        None
    };
    if axes {
        let mut fresh = Vec::new();
        let (input, keys) = if let Some(sheet) = &expansion {
            lexer::lex(&sheet.text, &mut fresh);
            (sheet.text.as_slice(), fresh.as_slice())
        } else {
            (source, tokens)
        };
        if let Some((text, names)) = motion::expand(input, keys) {
            return Some(Some(Expansion::rewritten(expansion, text, names, false)));
        }
    }
    if aggregate {
        let input = expansion.as_ref().map_or(source, |e| e.text.as_slice());
        let (mut text, names) = crate::aggregate_source::expand_at(
            &String::from_utf16(input).ok()?,
            shifts,
            expansion.as_ref(),
        )?;
        if function {
            text = crate::function_source::expand(&text)?;
        }
        return Some(Some(Expansion::rewritten(
            expansion,
            text.encode_utf16().collect(),
            names,
            function,
        )));
    }
    if function {
        let result = expansion.get_or_insert_with(Expansion::default);
        let src = String::from_utf16(if diagram { &result.text } else { source }).ok()?;
        result.text = crate::function_source::expand(&src)?
            .encode_utf16()
            .collect();
        result.functions = true;
        result.changes.clear();
        result.subscripts = Vec::new();
    }
    Some(expansion)
}

#[cfg(test)]
mod graphical_generic_tests {
    fn compile(text: &str) -> Option<crate::Image> {
        crate::Compiler::default().compile(&text.encode_utf16().collect::<Vec<_>>())
    }

    #[test]
    fn indexed_ladder_operands_share_st_bounds_and_preserve_their_sites() {
        for last in [19, 9999] {
            let vars = format!(
                "(* 🟢 *) VAR Bits:ARRAY[0..{last}] OF BOOL; Lamp:BOOL;
                Scans:INT; LD_I1:INT; END_VAR"
            );
            let src = format!(
                "{vars}
                LADDER
                ADD(IN1:=Scans, IN2:=1, OUT=>Scans);
                |Bits[Scans]| (Lamp);
                |P Bits[Scans + 1]| (Bits[Scans]);
                MOVE(IN:=Bits[Scans],OUT=>Bits[LD_I1]);
                END_LADDER"
            );
            compile(&src).unwrap_or_else(|| panic!("{src}"));
            let input = src.encode_utf16().collect::<Vec<_>>();
            let mut tokens = Vec::new();
            crate::lexer::lex(&input, &mut tokens);
            let expanded = super::lower(&input, &tokens).unwrap().unwrap();
            let text = String::from_utf16(&expanded.text).unwrap();
            for (at, _) in src.match_indices("Bits[") {
                let at = src[..at].encode_utf16().count();
                assert!(
                    text.contains(&format!("ARRAY_BOUND_AT_{at}")),
                    "missing {at}: {text}"
                );
            }
            assert!(!text.contains("LD_I2"));
            assert!(compile(&src.replace("OF BOOL", "OF INT")).is_none());
            assert!(compile(&format!("{vars} LADDER (Bits[0]); END_LADDER")).is_some());
        }
    }

    #[test]
    fn chart_cannot_follow_executable_text() {
        assert!(compile("VAR a:BOOL; END_VAR a:=TRUE; INITIAL_STEP Idle : END_STEP").is_none());
    }

    #[test]
    fn subscripted_coils_require_writable_bool_elements() {
        for bad in [
            "VAR Values:ARRAY[0..2] OF INT; END_VAR",
            "VAR CONSTANT Values:ARRAY[0..2] OF BOOL:=[TRUE,FALSE,FALSE]; END_VAR",
        ] {
            assert!(compile(&format!("{bad} LADDER (Values[0]); END_LADDER")).is_none());
        }
    }

    #[test]
    fn indexed_contacts_follow_text_and_allow_multiple_dimensions() {
        for (vars, expr) in [
            ("Bits:ARRAY[0..2] OF BOOL;", "Bits[n]"),
            ("Bits:ARRAY[0..2,0..2] OF BOOL;", "Bits[n,0]"),
            (
                "Bits:ARRAY[0..2] OF BOOL; Ids: ARRAY[0..2] OF INT;",
                "Bits[Ids[n]]",
            ),
        ] {
            let src = format!(
                "VAR {vars} n:INT; q:BOOL; END_VAR n:=1;
                LADDER |{expr}| (q); END_LADDER"
            );
            compile(&src).unwrap_or_else(|| panic!("{src}"));
        }
    }

    #[test]
    fn diagrams_can_write_through_a_reference() {
        let vars = "VAR p:REF_TO INT; n:INT; lamp:BOOL; END_VAR";
        for body in [
            "LADDER MOVE(IN:=REF(n),OUT=>p); MOVE(IN:=8,OUT=>p^); |lamp| (lamp); END_LADDER",
            "FBD p:=REF(n); p^:=8; END_FBD",
        ] {
            let src = format!("{vars} {body}");
            let image = compile(&src).unwrap_or_else(|| panic!("{body}"));
            assert_eq!(image.main.fields.iter().filter(|f| !f.hidden).count(), 2);
            assert!(compile(&src.replace("REF_TO INT", "REF_TO REAL")).is_none());
        }
    }

    #[test]
    fn chart_state_stays_private_after_expanding_motion_and_constants() {
        let src = "VAR axis:AXIS_REF; power:MC_Power; target:LREAL; END_VAR
            VAR CONSTANT pick:LREAL:=-1.2; END_VAR
            INITIAL_STEP Home : Drive(N); END_STEP
            ACTION Drive :
                power(Axis:=axis,Enable:=TRUE); target:=pick;
            END_ACTION";
        let image = compile(src).unwrap();
        let state = image
            .main
            .fields
            .iter()
            .filter(|f| f.name.to_ascii_uppercase().starts_with("SFC_"))
            .collect::<Vec<_>>();
        assert!(!state.is_empty() && state.iter().all(|f| f.hidden));
        assert!(compile(&src.replace("target:=pick", "pick:=target")).is_none());
    }

    #[test]
    fn standalone_final_block_has_the_same_declaration_rules_in_a_task() {
        let src = "TYPE Mode : (Idle, Run); END_TYPE
            FUNCTION_BLOCK FINAL Truck VAR_INPUT go : BOOL; END_VAR END_FUNCTION_BLOCK
            FUNCTION Twice : INT VAR_INPUT x : INT; END_VAR Twice := x * 2; END_FUNCTION
            PROGRAM Line VAR flag : BOOL; END_VAR END_PROGRAM
            CONFIGURATION C RESOURCE R ON PLC
            TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM I WITH T : Line;
            END_RESOURCE END_CONFIGURATION";
        compile(src).unwrap();
        compile("FUNCTION_BLOCK FINAL END_FUNCTION_BLOCK VAR m: FINAL; END_VAR m();").unwrap();
        let invalid = "FUNCTION_BLOCK FINAL Base END_FUNCTION_BLOCK
            FUNCTION_BLOCK Child EXTENDS Base END_FUNCTION_BLOCK";
        assert!(compile(invalid).is_none());
    }

    #[test]
    fn positional_block_arguments_follow_pin_order() {
        let src = "FUNCTION_BLOCK Pair VAR_INPUT z:INT; a:BOOL; END_VAR
            VAR_OUTPUT value:INT; END_VAR IF a THEN value:=z; END_IF; END_FUNCTION_BLOCK
            VAR p:Pair; ladder:INT; END_VAR p(7,TRUE); ladder:=p.value;";
        compile(src).unwrap();
        assert!(compile(&src.replace("7,TRUE", "TRUE,7")).is_none());
        assert!(compile(&src.replace("7,TRUE", "7,TRUE,3")).is_none());
    }

    #[test]
    fn generic_copies_preserve_calendar_and_text_storage() {
        for ty in [
            "DATE", "TOD", "DT", "LDATE", "LTIME", "LDT", "STRING", "WCHAR", "UCHAR",
        ] {
            let src = format!(
                "FUNCTION Echo:ANY VAR_INPUT x:ANY; END_VAR Echo:=x; END_FUNCTION
                FUNCTION Later:ANY_DERIVED VAR_INPUT x:ANY_DERIVED; END_VAR Later:=x; END_FUNCTION
                VAR a:{ty}; END_VAR a:=Echo(a);"
            );
            compile(&src).unwrap_or_else(|| panic!("{ty}"));
            assert!(compile(&src.replace("Later:=x", "Later:=y")).is_none());
        }
    }

    #[test]
    fn interface_and_type_declarations_can_follow_the_implementing_class() {
        let src = "CLASS Meter IMPLEMENTS ICount
            VAR n:INT; END_VAR METHOD PUBLIC ReadCount:INT ReadCount:=n; END_METHOD
            END_CLASS TYPE Item:STRUCT count:ICount; END_STRUCT; END_TYPE
            INTERFACE ICount METHOD ReadCount:INT END_METHOD END_INTERFACE
            VAR m:Meter; it:Item; n:INT; END_VAR it.count:=m; n:=it.count.ReadCount();";
        compile(src).unwrap();
        assert!(
            compile(&src.replace(
                "ICount METHOD ReadCount:INT",
                "ICount METHOD ReadCount:BOOL"
            ))
            .is_none()
        );
    }

    #[test]
    fn method_reads_last_runtime_array_binding() {
        let src = "FUNCTION_BLOCK Group VAR_IN_OUT values:ARRAY[*] OF INT; END_VAR
            METHOD ReadFirst:INT ReadFirst:=values[LOWER_BOUND(values,1)]; END_METHOD
            END_FUNCTION_BLOCK VAR g:Group; a,b:ARRAY[-1..1] OF INT; y:INT; useData:BOOL; END_VAR
            IF useData THEN g(values:=a); END_IF; y:=g.ReadFirst(); g(values:=b);";
        for read in ["LOWER_BOUND(values,1)", "-1"] {
            let text = src.replace("LOWER_BOUND(values,1)", read);
            compile(&text).unwrap();
            let (code, _) = crate::object_source::lower(&text).unwrap();
            assert!(code.contains("OIP_FN_UNBOUND_ARRAY_AT_"));
            assert!(compile(&text.replace("OF INT; y", "OF REAL; y")).is_none());
        }
    }

    #[test]
    fn named_initials_apply_to_instance_fields_and_call_frames() {
        let src = "TYPE Amount:INT:=5; Count:Amount; Batch:Amount:=9;
            Unused:ARRAY[1..2] OF Count:=[3,4]; END_TYPE
            FUNCTION Initial:Count END_FUNCTION
            CLASS Order VAR n:Amount; END_VAR METHOD NextValue:Count
                VAR inc:Batch; END_VAR n:=n+inc; NextValue:=NextValue+n;
            END_METHOD END_CLASS VAR item:Order; n:INT; END_VAR
            n:=Initial()+item.NextValue();";
        let image = compile(src).unwrap();
        assert_eq!(
            image
                .main
                .fields
                .iter()
                .find(|f| f.name == "item.n")
                .unwrap()
                .init,
            Some(5.0)
        );
        let (code, _) = crate::object_source::lower(src).unwrap();
        assert!(code.matches(":=5;").count() >= 3 && code.contains(":=9;"));
        assert!(compile(&src.replace("[3,4]", "[3,40000]")).is_none());
    }

    #[test]
    fn checks_contacts_and_coils_after_specialization() {
        let src = "FUNCTION Pass:BOOL VAR_INPUT x:ANY_BIT; END_VAR
            LADDER |x| (Pass); END_LADDER END_FUNCTION
            VAR Lamp:BOOL; END_VAR Lamp:=Pass(TRUE);";
        compile(src).unwrap();
        assert!(compile(&src.replace("Pass(TRUE)", "Pass(WORD#1)")).is_none());

        let src = "FUNCTION Invert:ANY_BIT VAR_INPUT bits:ANY_BIT; END_VAR
            Invert:=NOT bits; END_FUNCTION
            VAR Flag,Lamp:BOOL; Mask:WORD; END_VAR
            LADDER Invert(bits:=WORD#16#FF00,OUT=>Mask);
            Invert(bits:=Flag,OUT) (Lamp); END_LADDER";
        compile(src).unwrap();
        assert!(compile(&src.replace("bits:=Flag", "bits:=Mask")).is_none());
    }

    #[test]
    fn graphical_arguments_keep_the_open_array_and_output_modes() {
        let head = "FUNCTION UpdateFirst:ANY_NUM
            VAR_IN_OUT values:ARRAY[*] OF ANY_NUM; END_VAR
            VAR_OUTPUT previous:ANY_NUM; END_VAR
            previous:=values[LOWER_BOUND(values,1)];
            UpdateFirst:=previous+previous;
            values[LOWER_BOUND(values,1)]:=UpdateFirst;
            END_FUNCTION
            VAR bins:ARRAY[-1..0] OF DINT:=[7,8]; old,current:DINT; END_VAR ";
        for body in [
            "FBD current:=UpdateFirst(values:=bins, previous=>old); END_FBD",
            "LADDER UpdateFirst(values:=bins,previous=>old,OUT=>current); END_LADDER",
        ] {
            let src = format!("{head}{body}");
            compile(&src).unwrap_or_else(|| panic!("{body}"));
            assert!(compile(&src.replace("previous=>old", "previous:=old")).is_none());
            assert!(compile(&src.replace("old,current:DINT", "old:INT; current:DINT")).is_none());
        }
    }

    #[test]
    fn nested_diagram_functions_specialize_once_per_type() {
        let src = "FUNCTION Twice:ANY_NUM VAR_INPUT x:ANY_NUM; END_VAR
            Twice:=x+x; END_FUNCTION
            VAR n:INT:=6; r:REAL:=1.25; lo:INT; hi:REAL; END_VAR
            VAR_INPUT go:BOOL; END_VAR
            LADDER |go| Twice(x:=Twice(n),OUT=>lo) Twice(x:=r,OUT=>hi); END_LADDER";
        assert_eq!(compile(src).unwrap().blocks.len(), 2);
        assert!(compile(&src.replace("x:=r", "x:=FALSE")).is_none());
    }
}
