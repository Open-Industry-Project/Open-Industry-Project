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
use std::collections::{HashMap, HashSet};

#[path = "constant_calls.rs"]
mod calls;
use calls::{Calls, path_end};

const PREFIX: &str = "OIP_CONST_";

#[derive(Clone)]
struct Constant {
    /// None is a type the program declares, or an array.
    ty: Option<Scalar>,
    /// The words of its declared type.
    spelled: Vec<String>,
    value: Option<i128>,
    /// The initial value as one literal, or empty when it is not one.
    literal: String,
    owner: usize,
    declared: usize,
    /// A constant that is only read from its cell, never folded.
    opaque: bool,
}

impl Constant {
    fn visible(&self, scope: usize, at: usize) -> bool {
        self.declared < at && (self.owner == 0 || self.owner == scope)
    }
}

/// The constants of each name, one for each scope that declares it.
#[derive(Default)]
struct Symbols {
    named: HashMap<String, Vec<Constant>>,
    /// Every name a POU declares for itself, which hides a global.
    local: HashSet<(usize, String)>,
}

impl Symbols {
    /// The constant a name means in a scope, declared before or after it.
    fn resolve(&self, name: &str, scope: usize) -> Option<&Constant> {
        let found = self.named.get(name)?;
        found.iter().find(|c| c.owner == scope).or_else(|| {
            if self.local.contains(&(scope, name.to_owned())) {
                return None;
            }
            found.iter().find(|c| c.owner == 0)
        })
    }

    fn insert(&mut self, name: &str, constant: Constant) -> Option<()> {
        let found = self.named.entry(name.to_owned()).or_default();
        if found.iter().any(|c| c.owner == constant.owner) {
            return None;
        }
        found.push(constant);
        Some(())
    }
}

struct Expression<'a> {
    words: &'a [String],
    first: usize,
    scope: usize,
    symbols: &'a Symbols,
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
                let (ty, n) = if let Some(c) = self.symbols.resolve(key, self.scope) {
                    if !c.visible(self.scope, self.first) {
                        return None;
                    }
                    (c.ty?, c.value?)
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

fn fold(words: &[String], first: usize, scope: usize, symbols: &Symbols) -> Option<i128> {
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

/// Report a write to the constant at a word, spelled as the program spells it.
fn refuse_write(src: &[u16], tokens: &[u32], at: usize, pin: Option<&str>) {
    crate::diagnostics::record_tok(tokens, at, false, || {
        let [_, from, to, ..] = tokens.as_chunks::<STRIDE>().0[at];
        let name = String::from_utf16_lossy(&src[from as usize..to as usize]);
        match pin {
            Some(pin) => format!("cannot pass CONSTANT '{name}' to VAR_IN_OUT '{pin}'"),
            None => format!("cannot assign to CONSTANT '{name}'"),
        }
    });
}

/// Whether a word names a member or a parameter, and not a variable.
fn label(words: &[String], i: usize) -> bool {
    let prev = i.checked_sub(1).map_or("", |i| words[i].as_str());
    let next = words.get(i + 1).map_or("", String::as_str);
    matches!(prev, "." | "#") || next == "=>" || next == ":=" && matches!(prev, "(" | ",")
}

/// Refuse a reference that would store into the read-only variable at a word.
fn read_only(src: &[u16], tokens: &[u32], words: &[String], calls: &Calls, i: usize) -> Option<()> {
    if let Some(pin) = calls.written_by(i) {
        refuse_write(src, tokens, i, Some(pin));
        return None;
    }
    if i > 0 && words[i - 1] == "=>"
        || words.get(path_end(words, i)?).map(String::as_str) == Some(":=")
    {
        refuse_write(src, tokens, i, None);
        return None;
    }
    Some(())
}

/// Whether a word stands in the labels of a CASE branch. No other statement has a list before a colon.
fn case_label(rows: &[[u32; STRIDE]], words: &[String], i: usize) -> bool {
    let end = (i..words.len()).find(|&k| {
        !matches!(words[k].as_str(), "," | ".." | "-" | "+")
            && !matches!(rows[k][0], lexer::IDENT | lexer::NUM)
    });
    end.is_some_and(|end| words[end] == ":")
}

/// The types a program declares, each with the position of its definition.
fn declared_types(words: &[String]) -> HashMap<&str, usize> {
    let mut found = HashMap::new();
    let mut inside = false;
    let mut structure = false;
    for (i, key) in words.iter().enumerate() {
        match key.as_str() {
            "TYPE" => inside = true,
            "END_TYPE" => inside = false,
            "STRUCT" => structure = inside,
            "END_STRUCT" => structure = false,
            _ if inside
                && !structure
                && words.get(i + 1).is_some_and(|w| w == ":")
                && matches!(words[i - 1].as_str(), "TYPE" | ";" | "END_STRUCT") =>
            {
                found.insert(key.as_str(), i + 2);
            }
            _ => {}
        }
    }
    found
}

/// The elementary type a name stands for. None is a structure, an array, an enumeration or a subrange.
fn elementary(words: &[String], types: &HashMap<&str, usize>, mut at: usize) -> Option<Scalar> {
    for _ in 0..32 {
        let name = words.get(at)?.as_str();
        if let Some(&next) = types.get(name) {
            at = next;
            continue;
        }
        let text = matches!(name, "STRING" | "WSTRING" | "USTRING");
        return source::scalar(name).filter(|_| text || words.get(at + 1).is_none_or(|w| w != "("));
    }
    None
}

// A CONSTANT external can borrow a writable global for read access in
// one POU. The qualifier cannot be folded to the initial value, as a
// different POU can write the same cell before it is read.
fn external_reads(src: &[u16], tokens: &[u32], words: &[String]) -> Option<Vec<u16>> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    if words.iter().enumerate().any(|(i, w)| {
        w.starts_with(PREFIX)
            || matches!(
                w.as_str(),
                "REF" | "REF_TO" | "VAR_ACCESS" | "LADDER" | "FBD"
            ) && construct(src, rows, words, i)
    }) {
        return None;
    }
    let calls = Calls::new(words);
    let mut out = src.to_vec();
    let mut scopes = vec![HashSet::new()];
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
                let end = i + words[i..].iter().position(|w| w == ";")?;
                if words.get(i)? != ":" || words[i..end].iter().any(|w| w == ":=") {
                    return None;
                }
                i = end + 1;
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
            scopes.push(HashSet::new());
        } else if matches!(
            key,
            "END_FUNCTION" | "END_FUNCTION_BLOCK" | "END_METHOD" | "END_CLASS" | "END_PROPERTY"
        ) {
            scopes.pop()?;
        } else if key == "END_PROGRAM" {
            scopes.last_mut()?.clear();
        } else if scopes.iter().any(|frame| frame.contains(&words[i])) {
            if !label(words, i) {
                read_only(src, tokens, words, &calls, i)?;
            }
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
        return Some((external_reads(src, tokens, &words)?, Vec::new()));
    }
    let mut symbols = Symbols::default();
    // A writable global that a scope declares as a CONSTANT external.
    let mut borrowed = HashSet::new();
    let mut edited = Vec::new();
    let mut declarations = HashSet::new();
    let mut scope = 1usize;
    let mut scopes = vec![scope; rows.len()];
    // The address pass enforces read-only bindings for outer constants.
    // A function must not see a constant from its caller's local scope.
    let references =
        (0..words.len()).any(|i| words[i] == "REF_TO" && construct(src, rows, &words, i));
    let calls = Calls::new(&words);
    let mut function = false;
    let types = declared_types(&words);
    for d in &calls.declarations {
        if let Some(owner) = d.owner
            && !matches!(words[d.section].as_str(), "VAR_GLOBAL" | "VAR_EXTERNAL")
        {
            symbols.local.insert((owner + 1, words[d.name].clone()));
        }
    }
    let config = words
        .iter()
        .position(|w| w == "CONFIGURATION")
        .unwrap_or(words.len());
    let mut i = 0;
    while i + 1 < rows.len() {
        let key = words[i].as_str();
        match key {
            "FUNCTION" if !function && scope == 1 && (!references || symbols.named.is_empty()) => {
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
            || matches!(key, "METHOD" | "LADDER" | "FBD" | "EXTENDS" | "INTERFACE")
                && construct(src, rows, &words, i)
        {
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
        let owner = match section {
            "VAR_GLOBAL" => 0,
            "VAR" | "VAR_EXTERNAL" => scope,
            _ => return None,
        };
        edited.push((i, i + 1, String::new()));
        i += 1;
        let start = i;
        while words.get(i)? != "END_VAR" {
            let mut names = vec![i];
            while words.get(i + 1)? == "," {
                i += 2;
                names.push(i);
            }
            if words.get(i + 1)? != ":"
                || names
                    .iter()
                    .any(|&n| rows[n][0] != lexer::IDENT || words[n].starts_with(PREFIX))
            {
                return None;
            }
            for &n in &names {
                declarations.insert(n);
                scopes[n] = scope;
            }
            let kind = i + 2;
            let stop = kind + words.get(kind..)?.iter().position(|s| s == ";")?;
            let assign = words[kind..stop].iter().position(|s| s == ":=");
            let spelled = words[kind..assign.map_or(stop, |n| kind + n)].to_vec();
            let ty = elementary(&words, &types, kind);
            if ty.is_none()
                && !matches!(spelled.first()?.as_str(), "ARRAY" | "(")
                && !types.contains_key(spelled[0].as_str())
                && source::scalar(&spelled[0]).is_none()
            {
                if section == "VAR_GLOBAL" && words.iter().any(|w| w == "CONFIGURATION") {
                    crate::diagnostics::record_tok(tokens, i, true, || {
                        format!("'{}' is read-only", words[i])
                    });
                }
                return None;
            }
            i = stop + 1;
            if section == "VAR_EXTERNAL" {
                if assign.is_some() {
                    return None;
                }
                for &n in &names {
                    match symbols.named.get(&words[n]) {
                        Some(found) => {
                            let global = found.iter().find(|c| c.owner == 0)?;
                            if global.spelled != spelled {
                                return None;
                            }
                        }
                        None => {
                            declarations.remove(&n);
                            borrowed.insert((scope, words[n].clone()));
                        }
                    }
                }
                continue;
            }
            let first = kind + assign? + 1;
            let value = &words[first..stop];
            let plain = |ty: Scalar| ty.number() || ty.bits() || ty == Scalar::Bool;
            // The normal declaration reader validates and rounds floating
            // literals. Never expose them as integer dimensions or indices.
            let (value, text) = match ty.filter(|&ty| plain(ty)) {
                Some(ty) if ty.real() => match value {
                    [literal] if source::number(literal).is_some() => (None, literal.clone()),
                    [sign, literal]
                        if matches!(sign.as_str(), "+" | "-")
                            && source::number(literal).is_some() =>
                    {
                        (None, format!("{sign}{literal}"))
                    }
                    [atom] => {
                        let symbol = symbols.resolve(atom, owner)?;
                        if symbol.ty != Some(ty) || !symbol.visible(owner, first) {
                            return None;
                        }
                        (None, symbol.literal.clone())
                    }
                    _ => return None,
                },
                Some(Scalar::Bool) => {
                    let [atom] = value else {
                        return None;
                    };
                    let n = match atom.as_str() {
                        "TRUE" | "1" => 1,
                        "FALSE" | "0" => 0,
                        _ => {
                            let symbol = symbols.resolve(atom, owner)?;
                            if symbol.ty != Some(Scalar::Bool) || !symbol.visible(owner, first) {
                                return None;
                            }
                            symbol.value?
                        }
                    };
                    (Some(n), if n == 0 { "FALSE" } else { "TRUE" }.to_owned())
                }
                Some(ty) => {
                    let n = fold(value, first, owner, &symbols)?;
                    if !integer_fits(n, ty) {
                        return None;
                    }
                    (Some(n), n.to_string())
                }
                // Texts keep the case and the escapes of the source.
                None => match value {
                    [atom] => match symbols.resolve(atom, owner) {
                        Some(symbol) => {
                            if !symbol.visible(owner, first)
                                || symbol.literal.is_empty()
                                || (ty.is_none() || symbol.ty != ty) && symbol.spelled != spelled
                            {
                                return None;
                            }
                            (None, symbol.literal.clone())
                        }
                        None => {
                            let [_, from, to, ..] = rows[first];
                            let raw = src.get(from as usize..to as usize)?;
                            (None, String::from_utf16(raw).ok()?)
                        }
                    },
                    _ => (None, String::new()),
                },
            };
            let opaque = !ty.is_some_and(plain);
            for &n in &names {
                symbols.insert(
                    &words[n],
                    Constant {
                        owner,
                        ty,
                        spelled: spelled.clone(),
                        value,
                        literal: text.clone(),
                        declared: n,
                        opaque,
                    },
                )?;
            }
            if !text.is_empty() {
                edited.push((first, stop, text));
            }
        }
        if start == i {
            return None;
        }
        i += 1;
    }
    let mut named = HashSet::new();
    for d in &calls.declarations {
        // Renaming a constant would hide that another variable has its name.
        let scope = match (words[d.section].as_str(), d.owner) {
            (_, None) => None,
            ("VAR_GLOBAL", _) => Some(0),
            (_, Some(owner)) => Some(owner + 1),
        };
        if !declarations.contains(&d.name) {
            let conflict = if words[d.section] == "VAR_EXTERNAL" {
                symbols.resolve(&words[d.name], 0).is_some()
            } else {
                scope.is_some_and(|scope| {
                    symbols
                        .named
                        .get(&words[d.name])
                        .is_some_and(|found| found.iter().any(|c| c.owner == scope))
                })
            };
            if conflict {
                return None;
            }
            named.insert(d.name);
        }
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
        let constant = |k: usize, scope: usize| symbols.resolve(&words[k], scope);
        let mut section = None;
        if !calls.declaring[i] && i > 0 && matches!(words[i - 1].as_str(), "[" | "..") {
            // A subscript that also reads a variable is left to the ordinary passes.
            let stop = i + words[i..]
                .iter()
                .take(128)
                .position(|s| matches!(s.as_str(), "]" | ".." | "," | ":"))?;
            section = (i..stop)
                .any(|k| constant(k, scopes[i]).is_some())
                .then(|| fold(&words[i..stop], i, scopes[i], &symbols))
                .flatten()
                .map(|n| (stop, n.to_string()));
        }
        let replacement = if edits.peek().is_some_and(|e| e.0 == i) {
            let (_, to, text) = edits.next()?;
            end = to;
            text
        } else if !calls.declaring[i]
            && let Some(symbol) = constant(i, scopes[i])
            && symbol.visible(scopes[i], i)
            && (symbol.value.is_some() || symbol.ty.is_none() && !symbol.literal.is_empty())
            && case_label(rows, &words, i)
        {
            symbol.literal.clone()
        } else if calls.declaring[i]
            && i > 0
            && words[i - 1] == ":="
            && !named.contains(&i)
            && let Some(stop) = words[i..].iter().take(128).position(|s| s == ";")
            && stop > 1
            && (i..i + stop).any(|k| constant(k, scopes[i]).is_some())
            && let Some(n) = fold(&words[i..i + stop], i, scopes[i], &symbols)
        {
            end = i + stop;
            n.to_string()
        } else if let Some((stop, text)) = section {
            end = stop;
            text
        } else if i >= 4
            && words[i - 1] == ":="
            && words[i + 1] == ";"
            && let Some(symbol) = constant(i, scopes[i])
            && symbol.visible(scopes[i], i)
            && !symbol.literal.is_empty()
            && (words[i - 3] == ":"
                && (source::scalar(&words[i - 2]).is_some_and(|ty| symbol.ty == Some(ty))
                    || symbol.spelled == words[i - 2..i - 1])
                || calls.declaring[i]
                    && matches!(words[i - 2].as_str(), ")" | "]")
                    && matches!(
                        symbol.ty,
                        Some(Scalar::String | Scalar::Wstring | Scalar::Ustring)
                    ))
        {
            symbol.literal.clone()
        } else if calls.declaring[i]
            && !declarations.contains(&i)
            && !named.contains(&i)
            && !label(&words, i)
            && let Some(symbol) = constant(i, scopes[i])
            && symbol.opaque
            && symbol.visible(scopes[i], i)
            && !symbol.literal.is_empty()
        {
            // A member's or an element's initial value.
            symbol.literal.clone()
        } else if calls.declaring[i]
            && i >= 4
            && words[i - 1] == ":="
            && !named.contains(&i)
            && let Some(symbol) = constant(i, scopes[i])
            && symbol.visible(scopes[i], i)
            && let (Some(ty), Some(value)) = (symbol.ty, symbol.value)
            && match words[i + 1].as_str() {
                ")" | "," => true,
                ";" => {
                    words[i - 3] == ":"
                        && types.contains_key(words[i - 2].as_str())
                        && elementary(&words, &types, i - 2).is_none()
                }
                _ => false,
            }
        {
            // A subrange needs the value to check it. Keep the constant's type.
            format!("{ty:?}#{value}").to_ascii_uppercase()
        } else if scopes[i] == 0 && i >= 2 && words[i - 1] == ":=" {
            let stop = i + words[i..]
                .iter()
                .take(128)
                .position(|s| s == ";" || s == "END_TYPE")?;
            let section = &words[i..stop];
            if !(i..stop).any(|k| constant(k, scopes[i]).is_some()) {
                i += 1;
                continue;
            }
            end = stop;
            fold(section, i, scopes[i], &symbols)?.to_string()
        } else if capacity
            || calls.declaring[i] | (scopes[i] == 0)
                && i > 0
                && matches!(words[i - 1].as_str(), "[" | "..")
        {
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
            let scope = if capacity { 0 } else { scopes[i] };
            if (i..stop).any(|k| constant(k, scope).is_some()) {
                end = stop;
                fold(section, i, scope, &symbols)?.to_string()
            } else {
                i += 1;
                continue;
            }
        } else if i >= config && !declarations.contains(&i) && symbols.named.contains_key(key) {
            crate::diagnostics::record_tok(tokens, i, true, || {
                format!("'{}' is read-only", words[i])
            });
            return None;
        } else if named.contains(&i) || !declarations.contains(&i) && label(&words, i) {
            i += 1;
            continue;
        } else if borrowed.contains(&(scopes[i], words[i].clone())) {
            read_only(src, tokens, &words, &calls, i)?;
            i += 1;
            continue;
        } else if let Some(symbol) = constant(i, scopes[i]) {
            let prev = words.get(i.checked_sub(1)?)?.as_str();
            if rows[i][0] != lexer::IDENT {
                return None;
            }
            if !declarations.contains(&i) {
                if !symbol.visible(scopes[i], i) {
                    return None;
                }
                read_only(src, tokens, &words, &calls, i)?;
                let next = words[i + 1].as_str();
                if matches!(next, ":" | "(" | "^" | "AT") || next == "." && !symbol.opaque {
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

    const BLOCKS: &str = "TYPE Row : STRUCT n : INT; v : ARRAY[0..1] OF INT; END_STRUCT; END_TYPE
        FUNCTION_BLOCK Bump VAR_IN_OUT x : INT; END_VAR x := x + 1; END_FUNCTION_BLOCK
        FUNCTION_BLOCK Show VAR_INPUT x : INT; END_VAR VAR_OUTPUT y : INT; END_VAR y := x; END_FUNCTION_BLOCK
        FUNCTION_BLOCK Fill VAR_IN_OUT r : Row; END_VAR r.n := 1; END_FUNCTION_BLOCK
        FUNCTION Adjust : INT VAR_INPUT inc : INT; END_VAR VAR_OUTPUT was : INT; END_VAR
            VAR_IN_OUT x : INT; END_VAR VAR CONSTANT zero : INT := 0; END_VAR
            was := x; x := x + inc + zero; Adjust := x; END_FUNCTION
        VAR CONSTANT k : INT := 3; fixed : Row := (n := 4, v := [5, 6]); END_VAR
        VAR b : Bump; bank : ARRAY[0..1] OF Bump; s : Show; f : Fill; n, i : INT; r : Row; END_VAR\n";

    #[test]
    fn constants_share_a_program_with_in_outs_and_can_be_a_structure() {
        for body in [
            "b(x := n); n := n + k;",
            // The same pin name on another block is an input.
            "s(x := k); s(k);",
            "n := Adjust(k, n); n := Adjust(inc := k, x := n);",
            "n := fixed.n + fixed.v[1]; r := fixed;",
            "i := 1; n := fixed.v[i];",
            "f(r := r); bank[1](x := r.v[0]);",
            "s(x := fixed.n);",
        ] {
            assert!(direct(&format!("{BLOCKS}{body}")), "{body}");
        }
    }

    #[test]
    fn a_constant_handed_to_an_in_out_is_named() {
        for (body, name, pin) in [
            ("b(x := k);", "k", "X"),
            ("b(k);", "k", "X"),
            ("b(x := (k));", "k", "X"),
            ("bank[n + 1](x := k);", "k", "X"),
            ("n := Adjust(1, k);", "k", "X"),
            ("n := Adjust(x := k, inc := 1);", "k", "X"),
            ("f(r := fixed);", "fixed", "R"),
            ("b(x := fixed.n);", "fixed", "X"),
            ("b(x := fixed.v[1]);", "fixed", "X"),
        ] {
            let src = format!("{BLOCKS}{body}");
            assert!(!direct(&src), "{body}");
            let found = crate::diagnose(&src.encode_utf16().collect::<Vec<_>>());
            assert_eq!(
                found.iter().map(|d| d.message.as_str()).collect::<Vec<_>>(),
                [format!(
                    "cannot pass CONSTANT '{name}' to VAR_IN_OUT '{pin}'"
                )],
                "{body}"
            );
            assert_eq!(found[0].line, src.matches('\n').count() as u32 + 1);
        }
        for body in ["fixed.n := 1;", "fixed.v[1] := 1;", "s(y => fixed.n);"] {
            let src = format!("{BLOCKS}{body}");
            assert!(!direct(&src), "{body}");
            let found = crate::diagnose(&src.encode_utf16().collect::<Vec<_>>());
            assert_eq!(found[0].message, "cannot assign to CONSTANT 'fixed'");
        }
    }

    #[test]
    fn a_read_only_external_is_not_bound_to_an_in_out() {
        let src = "VAR_GLOBAL g : INT := 2; END_VAR
            FUNCTION_BLOCK Bump VAR_IN_OUT x : INT; END_VAR VAR_EXTERNAL CONSTANT g : INT; END_VAR
            x := x + g; END_FUNCTION_BLOCK
            PROGRAM Main VAR_EXTERNAL CONSTANT g : INT; END_VAR VAR b : Bump; n : INT; END_VAR
            b(x := n); END_PROGRAM";
        assert!(direct(src));
        assert!(!direct(&src.replace("x := n", "x := g")));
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
