//! Recover statement and declaration spans from incomplete editor snapshots.
//! Token positions stay relative to the unexpanded UTF-16 source.
use super::{Diagnostic, STRIDE, lexer, source};
use crate::standard_records as blocks;
use std::collections::{HashMap, HashSet};

#[path = "conformance_diagnostics.rs"]
mod conformance;
#[path = "definition_checks.rs"]
mod definitions;
#[path = "syntax_diagnostics.rs"]
mod syntax;
#[path = "unresolved_names.rs"]
mod unresolved_names;
pub(super) use unresolved_names::unresolved;

#[derive(Clone)]
struct Var {
    name: usize,
    ty: usize,
    kind: String,
    section: usize,
    fixed: bool,
    rank: usize,
    init: Option<usize>,
    scope: usize,
}

struct Doc<'a> {
    rows: &'a [[u32; STRIDE]],
    raw: Vec<String>,
    keys: Vec<String>,
    errors: Vec<Diagnostic>,
    vars: Vec<Var>,
    defs: HashMap<String, usize>,
    constants: HashMap<String, i64>,
    /// Constants whose value is an expression or whose type is declared in the file.
    unread: HashSet<String>,
    scopes: Vec<usize>,
    declarations: Vec<bool>,
    pairs: HashMap<usize, usize>,
}
fn section(s: &str) -> bool {
    matches!(
        s,
        "VAR"
            | "VAR_INPUT"
            | "VAR_IN_OUT"
            | "VAR_OUTPUT"
            | "VAR_EXTERNAL"
            | "VAR_GLOBAL"
            | "VAR_TEMP"
    )
}

pub(super) fn diagnose(src: &[u16], tokens: &[u32], tree: &[u32]) -> Option<Vec<Diagnostic>> {
    let mut d = Doc::read(src, tokens)?;
    let rows = d.rows;
    let end = rows.len().checked_sub(1)?;
    if end == 0 {
        return None;
    }
    if d.keys
        .iter()
        .any(|w| matches!(w.as_str(), "PROPERTY_GET" | "PROPERTY_SET"))
    {
        return None;
    }
    if syntax::recover(&mut d, tree) {
        return Some(d.errors);
    }
    if !d.fragments(end) {
        d.outline(end)?;
        if d.errors.is_empty() {
            d.sections(end)?;
        }
        if d.errors
            .iter()
            .all(|e| e.message.starts_with("an array bound must be a constant"))
        {
            d.resolve(end);
        }
    }
    d.errors.sort_by_key(|issue| issue.offset);
    if d.errors.is_empty()
        && let Some(v) = d
            .vars
            .iter()
            .find(|v| v.scope == 0 && d.key(v.section) == "VAR_IN_OUT")
    {
        d.report(v.section, 0, "VAR_IN_OUT outside a function block");
        d.errors[0].length |= super::UNSUPPORTED;
    }
    (!d.errors.is_empty()).then_some(d.errors)
}

impl<'a> Doc<'a> {
    fn read(src: &[u16], tokens: &'a [u32]) -> Option<Self> {
        let rows = tokens.as_chunks::<STRIDE>().0;
        let raw = rows
            .iter()
            .map(|row| String::from_utf16(&src[row[1] as usize..row[2] as usize]).ok())
            .collect::<Option<Vec<_>>>()?;
        let keys = raw.iter().map(|w| w.to_ascii_uppercase()).collect();
        Some(Self {
            rows,
            raw,
            keys,
            errors: vec![],
            vars: vec![],
            defs: HashMap::new(),
            constants: HashMap::new(),
            unread: HashSet::new(),
            scopes: vec![0; rows.len()],
            declarations: vec![false; rows.len()],
            pairs: HashMap::new(),
        })
    }
}

impl Doc<'_> {
    fn define(&mut self, token: usize, name: usize, kind: &str) {
        let key = self.key(name).to_owned();
        if let Some(&previous) = self.defs.get(&key) {
            let first = self.spelling(previous);
            let current = self.spelling(name);
            let mut message = format!("duplicate {kind} '{current}'");
            if current != first {
                message.push_str(&format!(
                    " ('{first}' is already declared; identifiers are case-insensitive)"
                ));
            }
            let [_, start, end, ..] = self.rows[name];
            self.report(token, end - start, message);
        } else {
            self.defs.insert(key, name);
        }
    }
    fn key(&self, i: usize) -> &str {
        self.keys.get(i).map_or("", String::as_str)
    }
    fn spelling(&self, i: usize) -> &str {
        self.raw.get(i).map_or("", String::as_str)
    }
    fn kind(&self, i: usize) -> u32 {
        self.rows.get(i).map_or(lexer::EOF, |row| row[0])
    }
    fn report(&mut self, i: usize, length: u32, message: impl Into<String>) {
        if self.errors.len() >= 100 {
            return;
        }
        if let Some(&[_, offset, end, line, column]) = self.rows.get(i) {
            self.errors.push(Diagnostic {
                offset,
                line,
                column,
                length: if length == 0 {
                    (end - offset).max(1)
                } else {
                    length
                },
                message: message.into(),
            });
        }
    }
    fn fragments(&mut self, end: usize) -> bool {
        // A fragment starting in the middle of a declaration list is
        // parsed as a sequence of statements up to each semicolon.
        if self.key(0) == "LADDER" && end == 1 {
            self.report(end, 1, "expected ':='");
            return true;
        }
        if !(matches!(
            self.key(0),
            "END_VAR" | "END_FUNCTION_BLOCK" | "END_PROGRAM"
        ) || self.kind(0) == lexer::IDENT
            && self.key(1) == ":"
            && self.keys.iter().any(|w| w == "END_VAR"))
        {
            return false;
        }
        let mut i = 0;
        while i < end {
            if matches!(self.key(i), "END_VAR" | "END_FUNCTION_BLOCK") {
                self.report(
                    i,
                    1,
                    format!("unsupported statement near '{}'", self.spelling(i)),
                );
                i += 1;
            }
            if self.key(i + 1) == ":" || self.key(i) == "END_PROGRAM" {
                self.report(i + 1, 1, "expected ':='");
            }
            while i < end && self.key(i) != ";" {
                i += 1;
            }
            i += 1;
        }
        true
    }
    fn outline(&mut self, end: usize) -> Option<()> {
        let mut stack = Vec::new();
        let mut openings = Vec::new();
        let mut config = false;
        let mut programs = vec![];
        let mut type_section = false;
        let mut structure = false;
        let mut top_body = false;
        for i in 0..end {
            self.scopes[i] = stack.last().copied().unwrap_or(0);
            let prev = self.key(i.wrapping_sub(1));
            match self.key(i) {
                "("|"["=>openings.push(i),
                ")"|"]"=>if let Some(start)=openings.pop() {self.pairs.insert(start,i);},
                "CONFIGURATION"=>config=true,
                "END_CONFIGURATION"=>config=false,
                "TYPE"=>type_section=true,
                "END_TYPE"=>type_section=false,
                "STRUCT"=>structure=true,
                "END_STRUCT"=>structure=false,
                "VAR"|"VAR_INPUT"|"VAR_OUTPUT"|"VAR_IN_OUT" if stack.is_empty() && !type_section && !config =>{
                    top_body=true;
                    if !programs.is_empty() && !self.keys.iter().any(|w|w=="CONFIGURATION") {
                        self.report(i,0,format!("'{}' is outside every POU: a file that declares a PROGRAM puts its variables and statements inside one, or runs them from a CONFIGURATION with a PROGRAM instance that names no type (PROGRAM Main WITH <task>;)",self.spelling(i)));
                        return Some(());
                    }
                },
                "CLASS" if top_body && stack.is_empty()=>self.report(i,0,"CLASS cannot stand here: declare a CLASS outside a POU, before the program statements"),
                "METHOD" if stack.is_empty()=>self.report(i,0,"METHOD cannot stand here: a METHOD is declared inside a FUNCTION_BLOCK or CLASS, after its variables (or inside an INTERFACE, as a signature)"),
                "METHOD"=>stack.push(i+1),
                "END_METHOD"=>{stack.pop();},
                "TASK" if !config && self.kind(i+1)==lexer::IDENT =>self.report(i,0,"TASK cannot stand here: a TASK is declared inside a CONFIGURATION, or inside its RESOURCE"),
                "PROGRAM" if !config => {
                    if top_body || !stack.is_empty() {
                        self.report(i,0,"PROGRAM cannot stand here: a PROGRAM is declared at the top level of a file, before any statement; a file that declares PROGRAMs puts every variable and statement inside one");
                        if let Some(&start) = stack.last() {
                            if let Some(n)=(i..end).find(|&j|self.key(j)=="END_PROGRAM") {self.report(n,1,"expected ':='");}
                            self.report(end,1,format!("expected END_{}",self.key(start-1)));
                        }
                        return Some(());
                    }
                    programs.push(i);
                    stack.push(i+1);
                },
                "FUNCTION"|"FUNCTION_BLOCK"|"CLASS"|"INTERFACE" if !config => {
                    let mut name=i+1;
                    while matches!(self.key(name),"ABSTRACT"|"FINAL"|"PUBLIC"|"PRIVATE") {name+=1;}
                    if name>=end {return None;}
                    self.define(i,name,"definition");
                    stack.push(i+1);
                },
                "END_FUNCTION_BLOCK"|"END_FUNCTION"|"END_PROGRAM"|"END_CLASS"|"END_INTERFACE" if !config=>{stack.pop();},
                "INITIAL_STEP" if prev==";" => self.report(i,0,"INITIAL_STEP cannot stand here: a diagram must occupy the whole body of a POU"),
                ";" if matches!(prev,":="|"+"|"-"|"*"|"/")=>self.report(i,1,"unexpected ';' in expression"),
                _ if type_section && !structure && self.key(i+1)==":"=>{
                    if prev!="TYPE" && prev!=";" { self.report(i,1,"expected ';'"); }
                    self.define(i,i,"type");
                }
                _ if self.kind(i)==lexer::IDENT && self.key(i+1)==":=" && i>=3 && self.kind(i-1)==lexer::NUM && self.key(i-2)==":="=>self.report(i,1,"expected ';'"),
                _=>{}
            }
        }
        if self.key(end - 1) == ":=" {
            self.report(end, 1, "unexpected 'eof' in expression");
        }
        if let Some(&i) = openings.last() {
            self.report(
                end,
                1,
                if self.key(i) == "(" {
                    "expected ')'"
                } else {
                    "expected ']'"
                },
            );
        }
        if self.key(end - 1) == "LADDER" {
            self.report(end, 1, "expected ':='");
        }
        for start in stack.into_iter().rev().take(1) {
            self.report(end, 1, format!("expected END_{}", self.key(start - 1)));
        }
        if programs.len() > 1 && !self.keys.iter().any(|w| w == "CONFIGURATION") {
            self.report(programs[1],0,format!("{} PROGRAMs are declared, and no CONFIGURATION says which task runs each one; declare one: CONFIGURATION ... TASK ... PROGRAM <instance> WITH <task> : <type>; ... END_CONFIGURATION",programs.len()));
        }
        Some(())
    }

    fn sections(&mut self, end: usize) -> Option<()> {
        let mut i = 0;
        while i < end {
            if !section(self.key(i)) {
                i += 1;
                continue;
            }
            let start = i;
            let scope = self.scopes[i];
            i += 1;
            let mut fixed = false;
            let mut retention = None;
            while !matches!(self.key(i + 1), ":" | ",") {
                match self.key(i) {
                    "CONSTANT" => fixed = true,
                    "PRIVATE" | "PROTECTED" | "PUBLIC" | "INTERNAL" => {}
                    "RETAIN" | "NON_RETAIN" | "PERSISTENT" => {
                        if retention.is_some_and(|at| {
                            (self.key(at) == "NON_RETAIN") != (self.key(i) == "NON_RETAIN")
                        }) {
                            self.report(i + 1, 1, "RETAIN and NON_RETAIN cannot be combined");
                        }
                        retention = Some(i);
                    }
                    _ => break,
                }
                i += 1;
            }
            while i < end && self.key(i) != "END_VAR" {
                let first = i;
                while i < end && !matches!(self.key(i), ";" | "END_VAR") {
                    i += 1;
                }
                let Some(colon) = (first..i).find(|&n| self.key(n) == ":") else {
                    self.report((first + 1).min(i), 1, "expected ':'");
                    i += usize::from(self.key(i) == ";");
                    continue;
                };
                if self.key(i) != ";" {
                    self.report(i, 1, "expected ';'");
                    break;
                }
                let mut ty = colon + 1;
                if matches!(self.key(ty), "TRUE" | "FALSE" | ";") {
                    self.report(ty, 1, "expected a type");
                    i += 1;
                    continue;
                }
                let init = (ty..i).find(|&n| self.key(n) == ":=").map(|n| n + 1);
                if let Some(at) = init {
                    if self.key(start) == "VAR_EXTERNAL" {
                        self.report(at-1,0,"a VAR_EXTERNAL has no initial value of its own; the VAR_GLOBAL it names does");
                    }
                    if matches!(self.key(at), ";" | ",") {
                        self.report(
                            at,
                            1,
                            format!("unexpected '{}' in expression", self.key(at)),
                        );
                    }
                }
                let mut rank = 0;
                let mut kind = String::new();
                if self.key(ty) == "ARRAY" {
                    if self.key(ty + 1) != "[" {
                        return None;
                    }
                    let close = *self.pairs.get(&(ty + 1))?;
                    if self.key(close + 1) != "OF" || close >= i {
                        return None;
                    }
                    let mut dimensions = Vec::new();
                    let open = self.key(ty + 2) == "*";
                    let mut a = ty + 2;
                    let mut count = Some(1usize);
                    for b in ty + 2..=close {
                        if b != close && self.key(b) != "," {
                            continue;
                        }
                        rank += 1;
                        let star = self.key(a) == "*";
                        if open != star {
                            self.report(
                                a,
                                1,
                                if open {
                                    "All dimensions of an ARRAY[*] parameter must be open"
                                } else {
                                    "An array cannot mix fixed and open dimensions"
                                },
                            );
                        } else if !open {
                            if let Some(split) = (a..b).find(|&n| self.key(n) == "..")
                                && let (Some(lo), Some(hi)) = (
                                    self.bound(a, split, "an array bound"),
                                    self.bound(split + 1, b, "an array bound"),
                                )
                            {
                                if hi < lo {
                                    if self.kind(a) == lexer::NUM || self.key(a) == "-" {
                                        self.report(
                                            split + 1,
                                            1,
                                            "array bounds must be ascending (lo..hi)",
                                        );
                                    } else {
                                        self.report(
                                            first,
                                            0,
                                            format!("array bounds must be ascending ({lo}..{hi})"),
                                        );
                                    }
                                }
                                dimensions.push(format!("{lo}..{hi}"));
                                count = count.and_then(|n| {
                                    n.checked_mul(
                                        usize::try_from(hi.checked_sub(lo)?.checked_add(1)?)
                                            .ok()?,
                                    )
                                });
                            } else {
                                count = None;
                            }
                        }
                        a = b + 1;
                    }
                    if open && self.key(start) != "VAR_IN_OUT" {
                        self.report(ty + 2, 1, "ARRAY[*] requires a VAR_IN_OUT parameter");
                    } else if open && (init.is_some() || fixed || retention.is_some()) {
                        self.report(ty,1,"ARRAY[*] takes its storage from the caller and cannot be initialized, constant or retained");
                    }
                    if let Some(at) = init {
                        if self.key(at) != "[" {
                            self.report(at, 1, "expected '['");
                        } else if let Some(total) = count {
                            self.initial_array(first, at, close + 2, total)?;
                        }
                    }
                    kind = format!("ARRAY[{}] OF ", dimensions.join(", "));
                    ty = close + 2;
                }
                if self.key(ty) == "REF_TO" {
                    kind.push_str("REF_TO ");
                    ty += 1;
                }
                if ty >= i {
                    return None;
                }
                kind.push_str(self.key(ty));
                if matches!(
                    self.key(ty),
                    "STRING" | "WSTRING" | "USTRING" | "CHAR" | "WCHAR" | "UCHAR"
                ) {
                    let ch = self.key(ty).ends_with("CHAR");
                    let mut cap = 80;
                    if matches!(self.key(ty + 1), "[" | "(") {
                        if ch {
                            self.report(
                                ty + 1,
                                1,
                                format!(
                                    "{} holds one character and has no length parameter",
                                    self.key(ty)
                                ),
                            );
                        } else {
                            let close = *self.pairs.get(&(ty + 1))?;
                            if let Some(n) = self.bound(ty + 2, close, "a STRING capacity") {
                                cap = n;
                                if n <= 0 {
                                    self.report(
                                        if self.kind(ty + 2) == lexer::NUM {
                                            ty + 1
                                        } else {
                                            ty + 2
                                        },
                                        1,
                                        "a STRING capacity must be a positive integer",
                                    );
                                }
                            }
                        }
                    }
                    if !ch {
                        kind.push_str(&format!("[{cap}]"));
                    }
                }
                let mut name = first;
                while name < colon {
                    if matches!(self.key(ty + 1), "R_EDGE" | "F_EDGE") {
                        let edge = self.key(ty + 1);
                        let id = self.spelling(name);
                        if self.key(start) != "VAR_INPUT" || self.key(ty) != "BOOL" {
                            self.report(ty+1,0,format!("{edge} marks a BOOL in VAR_INPUT of a FUNCTION_BLOCK: {id} : BOOL {edge};"));
                        } else if self.key(scope.wrapping_sub(1)) != "FUNCTION_BLOCK" {
                            let owner = if self.key(scope.wrapping_sub(1)) == "FUNCTION" {
                                "FUNCTION"
                            } else {
                                "program"
                            };
                            self.report(name,0,format!("{edge} marks an input of a FUNCTION_BLOCK, which keeps what its last call gave it; a {owner} has no call before to compare with (use an R_TRIG or F_TRIG instance)"));
                        }
                    }
                    if fixed && self.key(start) != "VAR_EXTERNAL" {
                        if let Some(at) = init {
                            if kind.ends_with("INT")
                                && let Ok(n) = self.spelling(at).parse::<i64>()
                            {
                                self.constants.insert(self.key(name).to_owned(), n);
                            } else if kind.ends_with("INT") || source::scalar(&kind).is_none() {
                                self.unread.insert(self.key(name).to_owned());
                            }
                        } else {
                            self.report(
                                name,
                                0,
                                format!(
                                    "CONSTANT '{}' needs an initial value",
                                    self.spelling(name)
                                ),
                            );
                        }
                    }
                    self.vars.push(Var {
                        name,
                        ty,
                        kind: kind.clone(),
                        section: start,
                        fixed,
                        rank,
                        init,
                        scope,
                    });
                    if self.key(name + 1) != "," {
                        break;
                    }
                    name += 2;
                }
                i += 1;
            }
            if i == end {
                self.report(end, 1, "expected END_VAR");
            }
            self.declarations[start..=i].fill(true);
            i += 1;
        }
        Some(())
    }

    fn bound(&mut self, a: usize, b: usize, context: &str) -> Option<i64> {
        let mut value = None;
        let mut op = "+";
        for j in a..b {
            let key = self.key(j);
            if matches!(key, "+" | "-" | "/" | "*") {
                op = key;
                continue;
            }
            let Some(n) = key
                .parse::<i64>()
                .ok()
                .or_else(|| self.constants.get(key).copied())
            else {
                if self.kind(j) == lexer::IDENT && !self.unread.contains(key) {
                    self.report(j,0,format!("{context} must be a constant: '{}' is not an integer CONSTANT declared before it",self.spelling(j)));
                }
                return None;
            };
            let prev: i64 = value.unwrap_or(0);
            value = Some(match op {
                "+" => prev.checked_add(n)?,
                "-" => prev.checked_sub(n)?,
                "*" => prev.checked_mul(n)?,
                "/" if n == 0 => {
                    self.report(j - 1, 1, format!("{context} divides by zero"));
                    return None;
                }
                "/" => prev.checked_div(n)?,
                _ => return None,
            });
        }
        value
    }

    fn args(&self, at: usize) -> Option<Vec<usize>> {
        let end = *self.pairs.get(&at)?;
        let mut args = Vec::new();
        let mut i = at + 1;
        while i < end {
            args.push(i);
            while i < end && self.key(i) != "," {
                i = self.pairs.get(&i).copied().unwrap_or(i) + 1;
            }
            i += 1;
        }
        Some(args)
    }

    fn initial_array(&mut self, name: usize, at: usize, ty: usize, total: usize) -> Option<()> {
        let mut len = 0usize;
        let label = format!("'{}' element", self.spelling(name));
        for mut arg in self.args(at)? {
            let mut n = 1;
            if self.kind(arg) == lexer::NUM && self.key(arg + 1) == "(" {
                n = self.key(arg).parse().ok()?;
                arg += 2;
            }
            len = len.checked_add(n)?;
            self.initial(&label, ty, arg, true);
            if blocks::kind(self.key(ty)).is_some() {
                return Some(());
            }
        }
        if len != total {
            self.report(
                name,
                0,
                format!(
                    "'{}' needs {total} initial value(s), got {len}",
                    self.spelling(name)
                ),
            );
        }
        Some(())
    }

    fn known(&self, name: &str) -> bool {
        self.defs.contains_key(name)
            || source::scalar(name).is_some()
            || blocks::kind(name).is_some()
            || crate::source_body::calendar::type_name(name).is_some()
            || name.starts_with("ANY")
            || matches!(name, "(" | "AXIS_REF")
            || name.starts_with("MC_")
    }

    fn initial(&mut self, label: &str, ty: usize, at: usize, element: bool) {
        let t = self.key(ty);
        if blocks::kind(t).is_some() {
            self.report(
                at,
                1,
                format!("{label} is a function-block instance, which cannot take an initial value"),
            );
            return;
        }
        if let Some(&def) = self.defs.get(t) {
            if self.key(def - 1) == "FUNCTION_BLOCK" && self.key(at) != "(" {
                self.report(
                    at,
                    1,
                    format!("{label} is a function-block instance, which cannot take an initial value other than (input := value)"),
                );
            } else if self.key(def + 2) == "STRUCT" {
                if self.key(at) != "(" {
                    self.report(
                        at,
                        1,
                        if label.ends_with("element") {
                            format!(
                                "{label} is a struct, so its initial value is a (field := ...) list"
                            )
                        } else {
                            format!("{label} is a struct, so it cannot take a single initial value")
                        },
                    );
                } else if let Some(args) = self.args(at) {
                    let mut given = HashSet::new();
                    for arg in args {
                        let field = (def + 3..self.rows.len())
                            .take_while(|&j| self.key(j) != "END_STRUCT")
                            .find(|&j| self.key(j) == self.key(arg) && self.key(j + 1) == ":");
                        if let Some(j) = field {
                            if !given.insert(j) {
                                self.report(
                                    arg,
                                    0,
                                    format!("{label} gives field '{}' twice", self.spelling(j)),
                                );
                            }
                            if blocks::kind(self.key(j + 2)).is_some() {
                                self.report(arg+2,1,format!("{label} field '{}' is a function-block instance, which cannot take an initial value",self.spelling(j)));
                            } else if self.key(arg + 2) == "["
                                && source::scalar(self.key(j + 2)).is_some()
                            {
                                self.report(arg+2,1,format!("{label} field '{}' is a single value, so it cannot take a [...] list",self.spelling(j)));
                            } else if source::scalar(self.key(j + 2)).is_some() {
                                let field = format!("{label} field '{}'", self.spelling(j));
                                self.initial(&field, j + 2, arg + 2, false);
                            }
                        } else {
                            self.report(
                                arg,
                                0,
                                format!(
                                    "'{}' has no field '{}'",
                                    self.spelling(def),
                                    self.spelling(arg)
                                ),
                            );
                        }
                    }
                }
            }
            return;
        }
        if self.key(at) == "(" && self.key(at + 2) == ":=" && source::scalar(t).is_some() {
            let why = if element {
                "is a single value, so it cannot take a (field := ...) list"
            } else {
                "is not a struct, so it cannot take a (field := ...) initializer"
            };
            self.report(at, 1, format!("{label} {why}"));
            return;
        }
        if !matches!(self.key(at + 1), ";" | "," | "]" | ")") {
            return;
        }
        let from = match self.key(at) {
            "TRUE" | "FALSE" if t.ends_with("INT") => "BOOL",
            _ if t == "LINT"
                && self
                    .key(at)
                    .replace('_', "")
                    .parse::<u64>()
                    .is_ok_and(|n| n > i64::MAX as u64) =>
            {
                "ULINT"
            }
            _ if self.kind(at) == lexer::NUM
                && t == "BOOL"
                && self.key(at).parse::<i64>().is_ok() =>
            {
                "INT"
            }
            _ if self.kind(at) == lexer::NUM
                && t == "INT"
                && self
                    .key(at)
                    .parse::<i32>()
                    .is_ok_and(|n| n > i16::MAX as i32) =>
            {
                "DINT"
            }
            _ if self.kind(at) == lexer::STR
                && self.spelling(at).starts_with('"')
                && t == "STRING" =>
            {
                "WSTRING"
            }
            _ if self.kind(at) == lexer::STR
                && self.spelling(at).starts_with('\'')
                && t == "WSTRING" =>
            {
                "STRING"
            }
            _ if self.kind(at) == lexer::STR
                && source::scalar(t).is_some_and(|t| !super::text_type(t)) =>
            {
                if self.spelling(at).starts_with('"') {
                    "WSTRING"
                } else {
                    "STRING"
                }
            }
            _ => return,
        };
        let number = source::scalar(t).is_some_and(|t| !super::text_type(t));
        let fix = if t == "BOOL" || from == "BOOL" || self.kind(at) == lexer::STR && number {
            // An initial value cannot call a conversion function.
            String::new()
        } else {
            format!(" (write {from}_TO_{t}(...))")
        };
        self.report(
            at,
            1,
            format!("cannot assign {from} to {label} of type {t}{fix}"),
        );
    }

    fn resolve(&mut self, end: usize) {
        let vars = std::mem::take(&mut self.vars);
        let configured = self.keys.iter().any(|w| w == "CONFIGURATION");
        let shared = |v: &Var| {
            configured
                && v.scope == 0
                && matches!(self.key(v.section), "VAR" | "VAR_INPUT" | "VAR_OUTPUT")
        };
        let globals = vars
            .iter()
            .filter(|v| self.key(v.section) == "VAR_GLOBAL" || shared(v))
            .map(|v| (self.keys[v.name].clone(), v))
            .collect::<HashMap<_, _>>();
        let mut locals = HashMap::new();
        let mut missing = HashSet::new();
        let mut bad_function = HashSet::new();
        let mut defs = self.defs.values().copied().collect::<Vec<_>>();
        defs.sort_unstable();
        self.definition_checks(&vars, &defs);
        for &d in &defs {
            if self.key(d - 1) != "FUNCTION_BLOCK" || self.key(d + 1) != "EXTENDS" {
                continue;
            }
            let mut parent = d;
            for _ in 0..64 {
                if self.key(parent + 1) != "EXTENDS" {
                    break;
                }
                let Some(&base) = self.defs.get(self.key(parent + 2)) else {
                    break;
                };
                parent = base;
                if let Some(pin) = vars
                    .iter()
                    .find(|v| v.scope == base && matches!(self.key(v.ty + 1), "R_EDGE" | "F_EDGE"))
                {
                    let edge = self.key(pin.ty + 1);
                    let trigger = if edge == "R_EDGE" { "R_TRIG" } else { "F_TRIG" };
                    let (derived, owner, name) = (
                        self.spelling(d),
                        self.spelling(base),
                        self.spelling(pin.name),
                    );
                    self.report(d+2,0,format!("'{derived}' EXTENDS '{owner}', whose input '{name}' is {edge}: a block with an edge input cannot be extended yet. Make '{name}' a plain BOOL in '{owner}' and detect the edge there with an {trigger} instance"));
                    return;
                }
            }
        }
        for i in defs {
            if self.key(i - 1) == "FUNCTION" && self.key(i + 1) == ":" {
                let result = self.key(i + 2);
                let name = self.spelling(i).to_owned();
                let len = self.rows[i][2] - self.rows[i][1];
                if result == "ARRAY" {
                    self.report(i-1,len,format!("a FUNCTION result must be a type name, and an ARRAY written out in place is not one: '{name}' (declare TYPE Name : ARRAY ... and return that)"));
                } else if (!self.known(result) || blocks::kind(result).is_some())
                    && self.key(i + 3) != "."
                    && result != "REF_TO"
                {
                    if !self.known(result) {
                        self.report(
                            i - 1,
                            len,
                            format!("unknown type '{}'", self.spelling(i + 2)),
                        );
                    }
                    self.report(
                        i - 1,
                        len,
                        format!("a function cannot return a function-block instance: '{name}'"),
                    );
                    bad_function.insert(i);
                }
            } else if self.key(i + 2) == "STRUCT" {
                let mut fields = HashMap::new();
                for f in i + 3..end {
                    if self.key(f) == "END_STRUCT" {
                        break;
                    }
                    if self.key(f + 1) != ":" {
                        continue;
                    }
                    let key = self.keys[f].clone();
                    if let Some(prev) = fields.insert(key, f) {
                        self.report(f,0,format!("duplicate field '{}' in '{}' ('{}' is already declared; identifiers are case-insensitive)",self.spelling(f),self.spelling(i),self.spelling(prev)));
                    }
                    if self.key(f + 2) == self.key(i) {
                        self.report(i, 1, format!("recursive struct '{}'", self.spelling(i)));
                    } else if !self.known(self.key(f + 2))
                        && !matches!(self.key(f + 2), "ARRAY" | "REF_TO")
                        && self.key(f + 3) != "."
                    {
                        self.report(f, 1, format!("unknown type '{}'", self.spelling(f + 2)));
                    }
                }
            } else if self.key(i + 1) == ":"
                && self.key(i + 3) == ":="
                && globals.get(self.key(i + 4)).is_some_and(|v| !v.fixed)
            {
                self.report(
                    i + 4,
                    1,
                    format!(
                        "the default of type '{}' must be a constant",
                        self.spelling(i)
                    ),
                );
            }
        }
        for v in &vars {
            let name = self.spelling(v.name).to_owned();
            let owner = self.key(v.scope.wrapping_sub(1)).to_owned();
            let key = (v.scope, self.keys[v.name].clone());
            if self.key(v.section) != "VAR_GLOBAL"
                && let Some(old) = locals.insert(key.clone(), v)
            {
                let first = self.spelling(old.name);
                let mut msg = format!("duplicate declaration '{name}'");
                if first != name {
                    msg += &format!(
                        " ('{first}' is already declared; identifiers are case-insensitive)"
                    );
                }
                self.report(v.name, 0, msg);
                continue;
            }
            if self.key(v.section) == "VAR_EXTERNAL" {
                if let Some(g) = globals.get(self.key(v.name)) {
                    if g.kind != v.kind {
                        self.report(
                            v.name,
                            0,
                            format!(
                                "VAR_EXTERNAL '{name}' is declared {}, but the VAR_GLOBAL is {}",
                                v.kind, g.kind
                            ),
                        );
                    } else if g.fixed && !v.fixed {
                        self.report(v.name,0,format!("VAR_EXTERNAL '{name}' must be declared CONSTANT, because the VAR_GLOBAL it names is"));
                    }
                } else {
                    self.report(
                        v.name,
                        0,
                        format!("VAR_EXTERNAL '{name}' names no VAR_GLOBAL"),
                    );
                    missing.insert(key);
                }
                continue;
            }
            if self.key(v.section) == "VAR_IN_OUT" && owner == "PROGRAM" && !configured {
                self.report(v.name,0,format!("a PROGRAM cannot take VAR_IN_OUT '{name}' without a CONFIGURATION connecting it to a writable global"));
            }
            if self.key(v.ty + 1) == "." {
                continue;
            }
            let ty = self.key(v.ty).to_owned();
            if ty.starts_with("ANY_") && owner != "FUNCTION" {
                self.report(v.name,0,format!("'{ty}' is a type family. Use it in a generic FUNCTION or declare a concrete type here"));
            }
            let unknown = !self.known(&ty);
            if unknown {
                let raw = self.spelling(v.ty);
                let is_program = self
                    .keys
                    .windows(2)
                    .any(|w| w[0] == "PROGRAM" && w[1] == ty);
                if is_program {
                    self.report(
                        v.name,
                        0,
                        format!("'{raw}' is a PROGRAM, and no variable can hold one"),
                    );
                } else {
                    self.report(v.name, 0, format!("unknown type '{raw}'"));
                }
            }
            if owner == "FUNCTION"
                && (unknown || blocks::kind(&ty).is_some())
                && bad_function.insert(v.scope)
            {
                self.report(v.name,0,format!("a function cannot contain function-block instances (use a FUNCTION_BLOCK): '{name}'"));
            }
            if let Some(at) = v.init
                && self.key(at) == "("
                && let Some(&def) = self.defs.get(&ty)
                && self.key(def - 1) == "FUNCTION_BLOCK"
                && let Some(args) = self.args(at)
            {
                for arg in args {
                    if let Some(field) = vars
                        .iter()
                        .find(|f| f.scope == def && self.key(f.name) == self.key(arg))
                        && !self.known(self.key(field.ty))
                    {
                        self.report(arg+2,1,format!("'{name}' member '{}' is a function-block instance, which cannot take an initial value",self.spelling(field.name)));
                    }
                }
            }
            if let Some(at) = v.init
                && v.rank == 0
                && !v.kind.starts_with("REF_TO ")
            {
                self.initial(&format!("'{name}'"), v.ty, at, false);
            }
        }
        let members = self.inline_members();
        let mut skipped = 0;
        let mut graphical = false;
        let simple = !self.keys.iter().any(|w| {
            matches!(
                w.as_str(),
                "CONFIGURATION" | "METHOD" | "NAMESPACE" | "TYPE" | "LADDER" | "INTERFACE"
            )
        });
        for i in 0..end {
            if matches!(self.key(i), "END_LADDER" | "END_FBD") {
                graphical = false;
            }
            if matches!(self.key(i), "LADDER" | "FBD") && self.key(i + 1) != ":=" {
                graphical = true;
            }
            if graphical {
                continue;
            }
            if i < skipped
                || self.declarations[i]
                || self.kind(i) != lexer::IDENT
                || self.key(i.wrapping_sub(1)) == "."
            {
                continue;
            }
            if members.contains(self.key(i)) && self.key(i + 1) != ":=" {
                continue;
            }
            let key = (self.scopes[i], self.keys[i].clone());
            if missing.remove(&key) {
                self.report(i, 0, format!("undeclared variable '{}'", self.spelling(i)));
                continue;
            }
            if let Some(v) = locals.get(&key).or_else(|| globals.get(&key.1)) {
                if self.key(i.wrapping_sub(1)) == "FOR"
                    && v.kind.ends_with("INT")
                    && !matches!(v.kind.as_str(), "LINT" | "ULINT")
                {
                    for j in i + 2..end {
                        if self.key(j) == "DO" {
                            break;
                        }
                        if let Some(b) = locals.get(&(v.scope, self.keys[j].clone()))
                            && matches!(b.kind.as_str(), "LINT" | "ULINT")
                        {
                            let (name, ty, other) = (self.spelling(v.name), &v.kind, &b.kind);
                            self.report(i-1,1,format!("FOR counter '{name}' is {ty} and one of its bounds is {other}: declare the counter {other}, or convert the bound ({other}_TO_{ty}(...))"));
                            break;
                        }
                    }
                }
                self.use_var(i, v, &locals);
                self.signature(i, v, &locals);
            } else if simple
                && self.key(i + 1) == ":="
                && matches!(self.key(i.wrapping_sub(1)), ";" | "END_VAR" | "THEN" | "DO")
                && !self.defs.contains_key(self.key(i))
            {
                self.report(i, 0, format!("undeclared variable '{}'", self.spelling(i)));
                skipped = (i..end).find(|&n| self.key(n) == ";").unwrap_or(end);
            } else if self.key(i + 1) == "("
                && matches!(self.key(i.wrapping_sub(1)), ":=" | "+" | "-" | "*" | "/")
                && !bad_function.contains(&key.0)
            {
                let call = if self.kind(i + 2) == lexer::IDENT
                    && self.key(i + 3) == "("
                    && !self.defs.contains_key(self.key(i + 2))
                {
                    i + 2
                } else {
                    i
                };
                self.function(call);
            } else if self.errors.is_empty()
                && simple
                && matches!(self.key(i.wrapping_sub(1)), ":=" | "OR" | "AND")
                && matches!(self.key(i + 1), "." | ";")
                && !self.defs.contains_key(self.key(i))
                && self.key(i) != "NULL"
                && !self.key(i).starts_with("MC_")
            {
                self.report(i, 0, format!("undeclared variable '{}'", self.spelling(i)));
            }
        }
        if self.errors.is_empty() {
            self.check_statements(end, &vars, &locals, &globals);
        }
        self.vars = vars;
    }

    /// The values of the enumerations written in place of a type name: `mode : (Idle, Run);`.
    fn inline_members(&self) -> HashSet<String> {
        let mut members = HashSet::new();
        for i in 2..self.rows.len() {
            if self.key(i) != "(" || !matches!(self.key(i - 1), ":" | "OF") {
                continue;
            }
            let mut at = i + 1;
            while self.kind(at) == lexer::IDENT {
                members.insert(self.key(at).to_owned());
                at += 1;
                while !matches!(self.key(at), "," | ")" | ";" | "") {
                    at += 1;
                }
                at += usize::from(self.key(at) == ",");
            }
        }
        members
    }

    fn use_var(&mut self, i: usize, v: &Var, locals: &HashMap<(usize, String), &Var>) {
        let name = self.spelling(v.name).to_owned();
        let mut j = i + 1;
        let indexed = self.key(j) == "[";
        if indexed {
            let Some(idx) = self.args(j) else {
                return;
            };
            if v.rank > 0 && idx.len() != v.rank {
                self.report(
                    i,
                    0,
                    format!("array expects {} index(es), got {}", v.rank, idx.len()),
                );
                return;
            }
            for at in idx {
                if self.kind(at) == lexer::NUM && self.key(at).contains('.') {
                    self.report(at, 1, "array index must be an integer");
                }
            }
            j = self.pairs[&j] + 1;
        }
        // `call(k := 1)` names a parameter of the call.
        let formal = i > 0 && matches!(self.key(i - 1), "(" | ",");
        if self.key(j) == ":=" && v.fixed && !formal {
            if i > 0 && self.key(i - 1) == "FOR" {
                self.report(
                    i - 1,
                    1,
                    format!("cannot use CONSTANT '{name}' as a loop variable"),
                );
            } else if indexed {
                self.report(i, 0, format!("cannot assign into CONSTANT '{name}'"));
            } else {
                self.report(i, 0, format!("cannot assign to CONSTANT '{name}'"));
            }
            return;
        }
        let ty = self.keys[v.ty].clone();
        if !indexed
            && v.rank == 0
            && self.key(j) == "("
            && matches!(
                self.key(i.wrapping_sub(1)),
                ":=" | "+" | "-" | "*" | "/" | "IF" | "ELSIF" | "WHILE"
            )
            && (blocks::kind(&ty).is_some()
                || self
                    .defs
                    .get(&ty)
                    .is_some_and(|at| self.key(at - 1) == "FUNCTION_BLOCK"))
        {
            self.report(i, 0, format!("'{}' is a function block. Call it as a statement and read its outputs separately", self.spelling(i)));
            return;
        }
        if self.key(j) == "."
            && self.kind(j + 1) == lexer::NUM
            && !indexed
            && v.rank == 0
            && let Some(t) = source::scalar(&ty)
        {
            self.partial_access(i, j + 1, t);
            return;
        }
        if let Some(kind) = blocks::kind(&ty) {
            if self.key(j) == "(" {
                self.block_call(j, kind, &ty, locals);
            } else if self.key(j) == "."
                && self.key(j + 2) != "("
                && blocks::pins(kind)
                    .is_some_and(|ports| !ports.iter().any(|p| p.0 == self.key(j + 1) && p.2 == 2))
            {
                self.report(
                    i,
                    self.rows[j + 1][2] - self.rows[j + 1][1],
                    format!("{ty} has no output '{}'", self.spelling(j + 1)),
                );
            } else if self.key(j) == ":=" {
                let target = self.raw[i..j].join("");
                self.report(
                    i,
                    target.encode_utf16().count() as u32,
                    format!("cannot assign to function block '{target}'"),
                );
            }
            return;
        }
        if i >= 2
            && matches!(self.key(i - 2), "LOWER_BOUND" | "UPPER_BOUND")
            && self.key(i - 1) == "("
        {
            let op = self.keys[i - 2].clone();
            if v.rank == 0 {
                self.report(i, 0, format!("{op} requires an array variable"));
            } else if matches!(self.key(i + 2), "TRUE" | "FALSE") {
                self.report(i + 2, 1, format!("{op} requires an integer dimension"));
            } else if self
                .key(i + 2)
                .parse::<usize>()
                .is_ok_and(|n| n == 0 || n > v.rank)
            {
                self.report(
                    i + 2,
                    1,
                    format!("{op} dimension must be in [1..{}]", v.rank),
                );
            }
            return;
        }
        if self.key(j) == "^" && !v.kind.contains("REF_TO ") && source::scalar(&ty).is_some() {
            self.report(
                i,
                0,
                format!("'{name}' is {ty}, not a REF_TO, so ^ cannot dereference it"),
            );
        }
        if self.key(j) == "." && matches!(ty.as_str(), "STRING" | "WSTRING" | "USTRING") {
            self.report(i,(self.rows[j+1][2]-self.rows[j+1][1]).max(1),format!("'.{}': a {ty} has no members in IEC 61131-3 - read its length with LEN() and its characters with MID()",self.spelling(j+1)));
        }
        if self.key(j) == ":="
            && !indexed
            && let Some(other) = locals.get(&(v.scope, self.keys[j + 1].clone()))
            && self.key(j + 2) == ";"
        {
            if v.rank > 0 && other.rank > 0 && other.kind != v.kind {
                self.report(
                    i,
                    0,
                    format!(
                        "cannot assign {} to '{name}' of type {}",
                        other.kind, v.kind
                    ),
                );
            } else if v.rank == 0 && source::scalar(&ty).is_some() && other.rank > 0 {
                self.report(
                    j + 1,
                    0,
                    format!(
                        "'{}' is an array; index it to read a value",
                        self.spelling(other.name)
                    ),
                );
            } else if self
                .defs
                .get(&other.kind)
                .is_some_and(|&n| self.key(n + 2) == "STRUCT")
                && source::scalar(&ty).is_some()
            {
                self.report(
                    j + 1,
                    0,
                    format!(
                        "'{}' is a struct; access a field to read a value",
                        self.spelling(other.name)
                    ),
                );
            } else if self
                .defs
                .get(&other.kind)
                .is_some_and(|&n| self.key(n + 2) == "ARRAY")
                && self
                    .defs
                    .get(&v.kind)
                    .is_some_and(|&n| self.key(n + 2) == "ARRAY")
                && other.kind != v.kind
            {
                self.report(
                    i,
                    0,
                    format!(
                        "cannot assign {} to '{name}' of type {}",
                        self.defs
                            .get(&other.kind)
                            .map_or(other.kind.as_str(), |&n| self.spelling(n)),
                        self.spelling(self.defs[&v.kind])
                    ),
                );
            }
        }
        if self.key(j) == ":="
            && !indexed
            && self.kind(j + 1) == lexer::NUM
            && self.key(j + 2) == ";"
            && let Some(aggregate) = if v.rank > 0 {
                Some(v.kind.as_str())
            } else {
                self.defs
                    .get(&ty)
                    .filter(|&&at| matches!(self.key(at + 2), "STRUCT" | "ARRAY"))
                    .map(|&at| self.spelling(at))
            }
            && let Some((number, real)) = source::number(self.key(j + 1))
            && (real || i16::try_from(number as i128).is_ok())
        {
            let from = if real { "REAL" } else { "INT" };
            self.report(
                i,
                0,
                format!("cannot assign {from} to '{name}' of type {aggregate}"),
            );
        }
        if self.key(j) == "."
            && let Some(&def) = self.defs.get(&ty)
            && self.key(def + 2) == "STRUCT"
            && !(def + 3..self.rows.len())
                .take_while(|&k| self.key(k) != "END_STRUCT")
                .any(|k| self.key(k) == self.key(j + 1))
        {
            self.report(
                i,
                self.rows[j + 1][2] - self.rows[j + 1][1],
                format!(
                    "'{}' has no field '{}'",
                    self.spelling(def),
                    self.spelling(j + 1)
                ),
            );
        }
    }

    fn partial_access(&mut self, at: usize, member: usize, ty: crate::Scalar) {
        let raw = self.key(member);
        let (bits, digits) = match raw.get(..2) {
            Some("%W") => (16, &raw[2..]),
            Some("%B") => (8, &raw[2..]),
            Some("%D") => (32, &raw[2..]),
            Some("%X") => (1, &raw[2..]),
            _ => (1, raw),
        };
        let Ok(index) = digits.parse::<u32>() else {
            return;
        };
        let plan = crate::subscripts::plan(&[1, ty as u32, index, bits]);
        let &[status, count, part] = plan.as_slice() else {
            return;
        };
        let part = super::ty_name(crate::rules::TYPES[part as usize]);
        let base = self.spelling(at);
        let text = if bits == 1 {
            format!("{base}.{index}")
        } else {
            format!("{base}.{raw}")
        };
        let length = text.encode_utf16().count() as u32;
        let msg = match status {
            3 => format!("'{text}' needs a bit string wider than {part}"),
            4 => {
                let what = if bits == 1 {
                    "bits".to_owned()
                } else {
                    format!("{part} indices")
                };
                format!(
                    "'{text}': {} has {what} 0..{}",
                    super::ty_name(ty),
                    count - 1
                )
            }
            _ => return,
        };
        self.report(at, length, msg);
    }

    fn block_call(
        &mut self,
        j: usize,
        kind: usize,
        ty: &str,
        locals: &HashMap<(usize, String), &Var>,
    ) {
        let Some(ports) = blocks::pins(kind) else {
            return;
        };
        let Some(args) = self.args(j) else {
            return;
        };
        let named = matches!(self.key(j + 2), ":=" | "=>");
        let inputs = ports
            .iter()
            .filter_map(|&(name, _, dir)| (dir == 1).then_some(name))
            .collect::<Vec<_>>();
        for &a in &args {
            let bind = self.key(a + 1);
            if named != matches!(bind, ":=" | "=>") {
                self.report(
                    a + 1,
                    0,
                    "a call is either all-positional or all-named, not a mix",
                );
                return;
            }
            if !named {
                continue;
            }
            let output = bind == "=>";
            let dir = if output { "output" } else { "input" };
            let spelling = self.spelling(a);
            let pin = blocks::input_alias(kind, self.key(a)).unwrap_or(self.key(a));
            if !ports
                .iter()
                .any(|p| p.0 == pin && p.2 == if output { 2 } else { 1 })
            {
                self.report(a, 0, format!("{ty} has no {dir} '{spelling}'"));
            } else if output
                && locals
                    .get(&(self.scopes[j], self.keys[a + 2].clone()))
                    .is_some_and(|v| v.fixed)
            {
                self.report(
                    a + 2,
                    0,
                    format!(
                        "cannot bind {ty} output '{spelling}' into CONSTANT '{}'",
                        self.spelling(a + 2)
                    ),
                );
            } else if let Some(input) = locals.get(&(self.scopes[j], self.keys[a + 2].clone()))
                && !output
                && let Some((_, dest, _)) = ports.iter().find(|p| p.0 == pin)
                && let Some(src) = source::scalar(&input.kind)
                && matches!(input.kind.as_str(), "LINT" | "ULINT")
                && !src.assignable(*dest)
            {
                let (from, to) = (&input.kind, super::ty_name(*dest));
                self.report(a,1,format!("cannot assign {from} to {ty} input '{spelling}' of type {to} (write {from}_TO_{to}(...))"));
            } else if ty == "RTC" && pin == "PDT" && source::duration(self.key(a + 2)).is_some() {
                self.report(a, 1, "cannot assign TIME to RTC input 'PDT' of type DT");
            }
        }
        if !named && args.len() > inputs.len() {
            self.report(
                args[inputs.len()],
                1,
                format!(
                    "{ty} takes {} argument(s) ({}), got {}",
                    inputs.len(),
                    inputs.join(", "),
                    args.len()
                ),
            );
        }
    }

    fn function(&mut self, i: usize) {
        let key = self.keys[i].clone();
        if let Some(&def) = self.defs.get(&key) {
            if self.key(def - 1) == "FUNCTION" && self.scopes[i] == def {
                self.report(
                    def - 1,
                    1,
                    format!("recursive function '{}'", self.spelling(def)),
                );
            }
            return;
        }
        let Some(args) = self.args(i + 1) else {
            return;
        };
        let formals: &[&str] = match key.as_str() {
            "LIMIT" => &["MN", "IN", "MX"],
            "ABS" | "SQRT" | "SIN" | "COS" | "TAN" | "ASIN" | "ACOS" | "ATAN" | "LOG" | "LN"
            | "EXP" | "TRUNC" | "MOVE" => &["IN"],
            "SEL" => &["G", "IN0", "IN1"],
            "SHL" | "SHR" | "ROL" | "ROR" => &["IN", "N"],
            _ => &[],
        };
        if !formals.is_empty() {
            let mut found = HashSet::new();
            for a in args {
                if self.key(a + 1) != ":=" {
                    continue;
                }
                if !formals.contains(&self.key(a)) {
                    self.report(
                        i,
                        0,
                        format!(
                            "'{key}' has no input '{}' (its inputs are {})",
                            self.spelling(a),
                            formals.join(", ")
                        ),
                    );
                    return;
                }
                if !found.insert(self.keys[a].clone()) {
                    self.report(
                        i,
                        0,
                        format!("'{key}' input '{}' is given twice", self.spelling(a)),
                    );
                    return;
                }
            }
        } else if !matches!(
            key.as_str(),
            "CONCAT"
                | "MID"
                | "LEFT"
                | "RIGHT"
                | "INSERT"
                | "DELETE"
                | "REPLACE"
                | "FIND"
                | "LEN"
                | "LEN_MAX"
                | "LEN_CODE_UNIT"
                | "REF"
                | "LOWER_BOUND"
                | "UPPER_BOUND"
                | "MAX"
                | "MIN"
                | "ADD"
                | "SUB"
                | "MUL"
                | "DIV"
                | "MOD"
                | "GT"
                | "GE"
                | "LT"
                | "LE"
                | "EQ"
                | "NE"
                | "EXPT"
                | "MUX"
                | "MULTIME"
                | "DIVTIME"
                | "IS_VALID"
                | "IS_VALID_BCD"
                | "DAY_OF_WEEK"
                | "__ISVALIDREF"
        ) && !key.contains("_TO_")
            && !key.contains("TRUNC_")
            && !key.contains("_TO_BCD")
            && !key.contains("BCD_TO_")
            && !key.starts_with("CONCAT_")
            && !key.starts_with("SPLIT_")
            && !key
                .strip_prefix("TO_")
                .is_some_and(|target| source::scalar(target).is_some())
            && !key.starts_with("MUTEX_")
            && !key.starts_with("SEMA_")
            && !self
                .keys
                .iter()
                .any(|w| matches!(w.as_str(), "METHOD" | "NAMESPACE") || w.starts_with("ANY_"))
        {
            self.report(i, 0, format!("unknown function '{}'", self.spelling(i)));
        }
    }
}
