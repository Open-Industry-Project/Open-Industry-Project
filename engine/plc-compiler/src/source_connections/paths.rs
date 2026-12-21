//! Resolve controller paths against the authored declarations. Resolve their
//! addresses only after instances have their final layout in the typed arena.
use super::*;
use crate::located_source::Address;
use std::ops::Range;

type Dims = Vec<(i32, i32)>;
#[derive(Clone, PartialEq, Eq)]
struct TyRef {
    key: String,
    dims: Dims,
    cap: u16,
}

#[derive(Clone)]
struct Decl {
    name: String,
    ty: TyRef,
    constant: bool,
    location: Option<String>,
    section: String,
    resource: String,
}

#[derive(Default)]
struct Schema {
    fields: HashMap<String, Vec<Decl>>,
    aliases: HashMap<String, TyRef>,
    structs: HashSet<String>,
    ranges: HashMap<String, (String, i128, i128)>,
    resources: HashSet<String>,
    instances: HashMap<String, (String, String, String)>,
}

#[derive(Clone)]
pub enum Shape {
    Scalar(Scalar, u16),
    Array(Dims, Box<Self>),
    Record(String, Vec<(String, Self)>),
}

#[derive(Clone)]
pub struct Port {
    pub path: String,
    pub alias: String,
    pub location: String,
    pub write: bool,
    pub shape: Shape,
    pub range: Option<(String, i128, i128)>,
    pub(in crate::source_build) pos: Span,
    pub value: Option<String>,
}

impl Port {
    pub fn pos_info(&self) -> (u32, u32, u32) {
        (self.pos.from, self.pos.line, self.pos.column)
    }
}

fn word_out(bytes: &mut Vec<u8>, n: u32) {
    bytes.extend(n.to_le_bytes())
}
fn string(bytes: &mut Vec<u8>, s: &str) {
    word_out(bytes, s.encode_utf16().count() as u32);
    for unit in s.encode_utf16() {
        bytes.extend(unit.to_le_bytes());
    }
}
impl Shape {
    fn encode(&self, bytes: &mut Vec<u8>) {
        match self {
            Self::Scalar(t, cap) => {
                word_out(bytes, *t as u32);
                word_out(bytes, *cap as u32);
            }
            Self::Array(dims, elem) => {
                word_out(bytes, 256);
                word_out(bytes, dims.len() as u32);
                for &(lo, hi) in dims {
                    word_out(bytes, lo as u32);
                    word_out(bytes, hi as u32);
                }
                elem.encode(bytes);
            }
            Self::Record(ty, fields) => {
                word_out(bytes, 257);
                word_out(bytes, fields.len() as u32);
                string(bytes, ty);
                for (name, ty) in fields {
                    string(bytes, name);
                    ty.encode(bytes);
                }
            }
        }
    }
}

impl Port {
    pub(in crate::source_build) fn encode(&self, bytes: &mut Vec<u8>) {
        for t in [&self.path, &self.alias, &self.location] {
            string(bytes, t);
        }
        for n in [
            self.pos.from,
            self.pos.line,
            self.pos.column,
            u32::from(self.write),
        ] {
            word_out(bytes, n);
        }
        self.shape.encode(bytes);
        if let Some(value) = &self.value {
            word_out(bytes, 1);
            string(bytes, value)
        } else {
            word_out(bytes, 0)
        }
        if let Some((name, lo, hi)) = &self.range {
            string(bytes, name);
            string(bytes, &lo.to_string());
            string(bytes, &hi.to_string());
        } else {
            string(bytes, "")
        }
    }
}

pub(in crate::source_build) struct Plan {
    pub(in crate::source_build) text: Vec<u16>,
    ports: Vec<Port>,
    aliases: Vec<(String, String, String)>,
    triggers: Vec<(usize, String, bool)>,
    defaults: Vec<(String, String, String)>,
}

struct Doc {
    words: Vec<String>,
    keys: Vec<String>,
    tokens: Vec<u32>,
}

impl Doc {
    fn key(&self, i: usize) -> &str {
        self.keys.get(i).map_or("", String::as_str)
    }
    fn ident(&self, i: usize) -> bool {
        self.tokens.get(i * lexer::STRIDE) == Some(&lexer::IDENT)
    }
    fn span(&self, i: usize) -> Option<Span> {
        Span::at(&self.tokens, i)
    }
    fn integer(&self, i: &mut usize) -> Option<i32> {
        let negative = self.key(*i) == "-";
        *i += usize::from(negative);
        let n = self.key(*i).replace('_', "").parse::<i64>().ok()?;
        *i += 1;
        i32::try_from(if negative { -n } else { n }).ok()
    }
    fn ty(&self, i: &mut usize) -> Option<TyRef> {
        let mut dims = vec![];
        if self.key(*i) == "ARRAY" {
            if self.key(*i + 1) != "[" {
                return None;
            }
            *i += 2;
            loop {
                let lo = self.integer(i)?;
                if self.key(*i) != ".." {
                    return None;
                }
                *i += 1;
                let hi = self.integer(i)?;
                if lo > hi || dims.len() >= 16 {
                    return None;
                }
                dims.push((lo, hi));
                if self.key(*i) != "," {
                    break;
                }
                *i += 1;
            }
            if self.key(*i) != "]" || self.key(*i + 1) != "OF" {
                return None;
            }
            *i += 2;
        }
        let mut key = self.keys.get(*i)?.clone();
        *i += 1;
        if key == "REF_TO" {
            key.push(' ');
            key.push_str(self.key(*i));
            *i += 1;
        }
        let mut cap = 0;
        if matches!(key.as_str(), "STRING" | "WSTRING" | "USTRING") {
            cap = 80;
            if self.key(*i) == "[" {
                cap = self.key(*i + 1).parse().ok()?;
                if cap == 0 || self.key(*i + 2) != "]" {
                    return None;
                }
                *i += 3;
            }
        }
        Some(TyRef { dims, key, cap })
    }

    fn decls(
        &self,
        s: &mut Schema,
        owner: &str,
        resource: &str,
        start: usize,
        end: usize,
    ) -> Option<()> {
        let section = self.key(start);
        let mut i = start + 1;
        let constant = self.key(i) == "CONSTANT";
        if constant || matches!(self.key(i), "RETAIN" | "NON_RETAIN") && self.ident(i + 1) {
            i += 1
        }
        while i < end {
            let first = i;
            while self.key(i + 1) == "," {
                i += 2;
            }
            let last = i;
            let location = if self.key(i + 1) == "AT" {
                if first != last {
                    return None;
                }
                i += 2;
                Some(self.key(i).to_owned())
            } else {
                None
            };
            if self.key(i + 1) != ":" {
                return None;
            }
            i += 2;
            let ty = self.ty(&mut i)?;
            while i < end && self.key(i) != ";" {
                i += 1
            }
            for n in (first..=last).step_by(2) {
                let name = self.words.get(n)?.clone();
                s.fields.entry(owner.to_owned()).or_default().push(Decl {
                    name,
                    ty: ty.clone(),
                    constant,
                    location: location.clone(),
                    section: section.into(),
                    resource: resource.into(),
                });
            }
            i += 1;
        }
        Some(())
    }
}

fn ty_desc(d: &Doc, ty: &TyRef) -> String {
    let base = ty_spelling(d, &ty.key);
    if ty.dims.is_empty() {
        return base;
    }
    let dims = ty
        .dims
        .iter()
        .map(|(lo, hi)| format!("{lo}..{hi}"))
        .collect::<Vec<_>>()
        .join(",");
    format!("ARRAY[{dims}] OF {base}")
}

fn ty_spelling(d: &Doc, key: &str) -> String {
    if let Some(rest) = key.strip_prefix("REF_TO ") {
        return format!("REF_TO {}", ty_spelling(d, rest));
    }
    d.words
        .iter()
        .find(|w| w.eq_ignore_ascii_case(key))
        .cloned()
        .unwrap_or_else(|| key.to_string())
}

fn record_doc(d: &Doc, at: usize, message: impl FnOnce() -> String) {
    if !crate::diagnostics::capturing() {
        return;
    }
    let idx = at.min(d.words.len().saturating_sub(1));
    if let Some(s) = d.span(idx) {
        crate::diagnostics::record_span(s.from, s.to, s.line, s.column, true, message);
    } else {
        crate::diagnostics::record_span(0, 1, 1, 1, true, message);
    }
}

impl Schema {
    fn canonical(&self, ty: &TyRef) -> Option<TyRef> {
        let mut t = ty.clone();
        for _ in 0..32 {
            let Some(next) = self.aliases.get(&t.key) else {
                return Some(t);
            };
            if t.dims.is_empty() {
                t = next.clone();
            } else if next.dims.is_empty() {
                t.key.clone_from(&next.key);
                t.cap = next.cap
            } else {
                return None;
            }
        }
        None
    }
    fn shape(&self, ty: &TyRef, budget: &mut usize, depth: u8) -> Option<Shape> {
        if depth > 32 {
            return None;
        }
        *budget = budget.checked_sub(1)?;
        let mut t = self.canonical(ty)?;
        if !t.dims.is_empty() {
            let dims = std::mem::take(&mut t.dims);
            return Some(Shape::Array(
                dims,
                Box::new(self.shape(&t, budget, depth + 1)?),
            ));
        }
        if let Some(ty) = source::scalar(&t.key) {
            return Some(Shape::Scalar(ty, t.cap));
        }
        if !self.structs.contains(&t.key) {
            return None;
        }
        let mut fields = vec![];
        for f in self.fields.get(&t.key)? {
            *budget = budget.checked_sub(f.name.len())?;
            fields.push((f.name.clone(), self.shape(&f.ty, budget, depth + 1)?))
        }
        Some(Shape::Record(t.key, fields))
    }
    fn field(&self, owner: &str, key: &str) -> Option<Decl> {
        self.fields
            .get(owner)?
            .iter()
            .find(|d| d.name.eq_ignore_ascii_case(key))
            .cloned()
    }
    fn path(&self, d: &Doc, i: &mut usize) -> Option<(String, Decl)> {
        let mut scope = "";
        let mut path = String::new();
        let resource = if self.resources.contains(d.key(*i)) && d.key(*i + 1) == "." {
            *i += 2;
            Some(d.key(*i - 2))
        } else {
            None
        };
        if let Some((instance, ty, owner)) = self.instances.get(d.key(*i)) {
            if resource.is_some_and(|r| r != owner) || d.key(*i + 1) != "." {
                record_doc(d, *i, || format!("unknown configuration path '{}'", d.words[*i]));
                return None;
            }
            *i += 2;
            scope = ty;
            path = format!("{instance}.");
        }
        let Some(mut decl) = self.field(scope, d.key(*i)) else {
            record_doc(d, *i, || format!("unknown configuration path '{}'", d.words[*i]));
            return None;
        };
        if scope.is_empty() && resource.is_some_and(|r| r != decl.resource) {
            record_doc(d, *i, || {
                format!("'{}' is not a global of RESOURCE '{}'", d.words[*i], resource.unwrap())
            });
            return None;
        }
        path.push_str(&decl.name);
        *i += 1;
        loop {
            if matches!(
                decl.section.as_str(),
                "VAR_EXTERNAL" | "VAR_TEMP" | "VAR_IN_OUT"
            ) {
                record_doc(d, i.saturating_sub(1), || {
                    if decl.section == "VAR_TEMP" {
                        format!("'{}' is a temporary instance", decl.name)
                    } else if decl.section == "VAR_IN_OUT" {
                        format!("'{}' needs VAR_IN_OUT and cannot be referenced in a configuration path", decl.name)
                    } else {
                        format!("'{}' cannot be referenced in a configuration path", decl.name)
                    }
                });
                return None;
            }
            let mut ty = self.canonical(&decl.ty)?;
            match d.key(*i) {
                "." if ty.dims.is_empty() => {
                    let constant = decl.constant;
                    let Some(next_decl) = self.field(&ty.key, d.key(*i + 1)) else {
                        if self.structs.contains(&ty.key) {
                            record_doc(d, *i + 1, || {
                                format!("'{}' has no field '{}'", ty.key, d.words[*i + 1])
                            });
                        }
                        return None;
                    };
                    decl = next_decl;
                    decl.constant |= constant;
                    path.push('.');
                    path.push_str(&decl.name);
                    *i += 2;
                }
                "[" if !ty.dims.is_empty() => {
                    for (n, (lo, hi)) in ty.dims.drain(..).enumerate() {
                        let c = if n == 0 { "[" } else { "," };
                        if d.key(*i) != c {
                            return None;
                        }
                        *i += 1;
                        let index = d.integer(i)?;
                        if index < lo || index > hi {
                            record_doc(d, i.saturating_sub(1), || {
                                format!("array index {index} is outside {lo}..{hi}")
                            });
                            return None;
                        }
                        path.push_str(&format!("{c}{index}"));
                    }
                    if d.key(*i) != "]" {
                        return None;
                    }
                    *i += 1;
                    path.push(']');
                    decl.ty = ty;
                    decl.location = None;
                }
                _ => break,
            }
        }
        Some((path, decl))
    }
}

// Check literals with the same typed declaration reader used for ordinary
// defaults, including exact 64-bit values and text truncation.
fn literal(raw: &str, ty: Scalar, cap: u16) -> Option<String> {
    let width = if cap > 0 {
        format!("[{cap}]")
    } else {
        String::new()
    };
    let text = format!("VAR dest : {ty:?}{width} := {raw}; END_VAR")
        .encode_utf16()
        .collect::<Vec<_>>();
    let (mut tokens, mut tree) = (vec![], vec![]);
    lexer::lex(&text, &mut tokens);
    parser::parse(&text, &tokens, &mut tree, None);
    let unit = source::parse(&text, &tokens, &tree)?;
    let [v] = unit.main.vars.as_slice() else {
        return None;
    };
    if let Some(data) = v.text.as_ref() {
        return String::from_utf16(data).ok();
    }
    if let Some(n) = v.wide {
        return Some(if ty == Scalar::Lint {
            (n as i64).to_string()
        } else {
            n.to_string()
        });
    }
    Some(v.init?.to_string())
}

struct Resolver<'a> {
    s: &'a Schema,
    d: &'a Doc,
    plan: Plan,
    budget: usize,
    completed: HashMap<String, (String, TyRef)>,
    seen: HashSet<String>,
    generated: String,
}

impl Resolver<'_> {
    fn initialize(
        &mut self,
        path: String,
        decl: Decl,
        location: Option<String>,
        at: usize,
        i: &mut usize,
        depth: u8,
    ) -> Option<()> {
        if depth > 32 || decl.constant {
            return None;
        }
        let d = self.d;
        let mut t = self.s.canonical(&decl.ty)?;
        self.budget = self.budget.checked_sub(path.len() + 64)?;
        if location.is_none()
            && d.key(*i) == "("
            && self.s.fields.contains_key(&t.key)
            && t.dims.is_empty()
        {
            *i += 1;
            loop {
                let child = self.s.field(&t.key, d.key(*i))?;
                if !matches!(
                    child.section.as_str(),
                    "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "STRUCT"
                ) || d.key(*i + 1) != ":="
                {
                    return None;
                }
                *i += 2;
                self.initialize(
                    format!("{path}.{}", child.name),
                    child,
                    None,
                    *i - 2,
                    i,
                    depth + 1,
                )?;
                if d.key(*i) != "," {
                    break;
                }
                *i += 1;
            }
            if d.key(*i) != ")" {
                return None;
            }
            *i += 1;
            return Some(());
        }
        if location.is_none() && d.key(*i) == "[" && !t.dims.is_empty() {
            let dims = std::mem::take(&mut t.dims);
            *i += 1;
            let mut count = 0;
            loop {
                let mut n = count;
                count += 1;
                let mut index = vec![];
                for &(lo, hi) in dims.iter().rev() {
                    let size = i64::from(hi) - i64::from(lo) + 1;
                    index.push((i64::from(lo) + n % size).to_string());
                    n /= size;
                }
                if n != 0 {
                    return None;
                }
                index.reverse();
                let mut child = decl.clone();
                child.ty = t.clone();
                self.initialize(
                    format!("{path}[{}]", index.join(",")),
                    child,
                    None,
                    *i,
                    i,
                    depth + 1,
                )?;
                if d.key(*i) != "," {
                    break;
                }
                *i += 1;
            }
            if d.key(*i) != "]" {
                return None;
            }
            *i += 1;
            return Some(());
        }
        if !t.dims.is_empty() || !self.seen.insert(path.to_ascii_uppercase()) {
            if t.dims.is_empty() {
                record_doc(d, at, || format!("'{path}' is configured twice"));
            }
            return None;
        }
        let ty = source::scalar(&t.key)?;
        let range = self.s.ranges.get(&decl.ty.key).cloned();
        let value = if location.is_some() && d.key(*i) == ";" {
            None
        } else {
            let start = *i;
            *i += 1 + usize::from(matches!(d.key(*i), "-" | "+"));
            let raw = d.words.get(start..*i)?.join("");
            let Some(val) = literal(&raw, ty, t.cap) else {
                record_doc(d, start, || "initial value must be a literal".into());
                return None;
            };
            if let Some((_, lo, hi)) = range.as_ref()
                && !(*lo..=*hi).contains(&val.parse::<i128>().ok()?)
            {
                record_doc(d, start, || {
                    format!("{val} is outside {}", ty_spelling(d, &decl.ty.key))
                });
                return None;
            }
            Some(val)
        };
        let mut addr = String::new();
        if let Some(key) = location {
            let Some(target) = Address::parse(&key) else {
                record_doc(d, at, || {
                    if let Some((_, bit)) = key.rsplit_once('.')
                        && let Ok(b) = bit.parse::<u32>()
                        && b > 7
                    {
                        format!("bit {b} is out of range for '{key}'")
                    } else {
                        format!("invalid direct address '{key}'")
                    }
                });
                return None;
            };
            let Some(prefix) = decl.location.as_deref().and_then(|s| s.strip_suffix('*')) else {
                record_doc(d, at, || format!("'{path}' has no incomplete AT address"));
                return None;
            };
            if !target.key.starts_with(prefix) {
                record_doc(d, at, || format!("'{key}' does not match '{prefix}*'"));
                return None;
            }
            if !target.fits(ty) {
                record_doc(d, at, || format!("'{key}' does not fit {}", t.key));
                return None;
            }
            addr = target.key;
            if self
                .completed
                .insert(addr.clone(), (path.clone(), decl.ty.clone()))
                .is_some()
            {
                record_doc(d, at, || format!("'{addr}' is already the address of another variable"));
                return None;
            }
        }
        self.plan.ports.push(Port {
            path,
            alias: String::new(),
            location: addr,
            write: false,
            shape: Shape::Scalar(ty, t.cap),
            pos: d.span(at)?,
            range,
            value,
        });
        Some(())
    }

    fn entries(&mut self, sections: &[Range<usize>]) -> Option<()> {
        let mut aliases = HashSet::new();
        let d = self.d;
        for access in [false, true] {
            for section in sections {
                if (d.key(section.start) == "VAR_ACCESS") != access {
                    continue;
                }
                let mut i = section.start + 1;
                while i < section.end {
                    let at = i;
                    let alias = if access {
                        if !d.ident(i) || d.key(i + 1) != ":" {
                            return None;
                        }
                        if !aliases.insert(d.key(i)) {
                            record_doc(d, at, || format!("duplicate access name '{}'", d.words[at]));
                            return None;
                        }
                        if self.s.instances.contains_key(d.key(i))
                            || self.s.field("", d.key(i)).is_some()
                        {
                            record_doc(d, at, || format!("duplicate access name '{}'", d.words[at]));
                            return None;
                        }
                        i += 2;
                        d.words[at].clone()
                    } else {
                        String::new()
                    };
                    let head = i + 2 * usize::from(
                        self.s.resources.contains(d.key(i)) && d.key(i + 1) == ".",
                    );
                    let direct = access && d.key(head).starts_with('%');
                    let resolved = if direct {
                        i = head + 1;
                        None
                    } else {
                        Some(self.s.path(d, &mut i)?)
                    };
                    let location = if !access && d.key(i) == "AT" {
                        i += 2;
                        Some(d.key(i - 1).to_owned())
                    } else {
                        None
                    };
                    if d.key(i) != ":" {
                        return None;
                    }
                    i += 1;
                    let ty = d.ty(&mut i)?;
                    let (path, decl) = if let Some(r) = resolved {
                        r
                    } else {
                        let point = Address::parse(d.key(head))?;
                        let t = self.s.canonical(&ty)?;
                        if !t.dims.is_empty() || !point.fits(source::scalar(&t.key)?) {
                            return None;
                        }
                        let addr = point.key;
                        if let Some((_, known)) = self.completed.get(&addr) {
                            if self.s.canonical(known)? != t {
                                return None;
                            }
                        } else {
                            let name = format!("OIP_ACCESS_{}", self.completed.len());
                            self.generated.push_str(&format!(
                                "VAR_GLOBAL {name} AT {addr} : {}; END_VAR ",
                                t.key
                            ));
                            self.completed.insert(addr.clone(), (name, ty.clone()));
                        }
                        (
                            addr.clone(),
                            Decl {
                                name: addr.clone(),
                                section: "VAR_GLOBAL".into(),
                                resource: String::new(),
                                ty: ty.clone(),
                                constant: false,
                                location: Some(addr),
                            },
                        )
                    };
                    if self.s.canonical(&decl.ty)? != self.s.canonical(&ty)?
                        || self.s.ranges.contains_key(&decl.ty.key) && ty.key != decl.ty.key
                    {
                        record_doc(d, at, || {
                            format!("'{path}' has type {}", ty_desc(d, &decl.ty))
                        });
                        return None;
                    }
                    if access {
                        let write = d.key(i) == "READ_WRITE";
                        if matches!(d.key(i), "READ_ONLY" | "READ_WRITE") {
                            i += 1;
                        }
                        let location = decl
                            .location
                            .filter(|p| !p.ends_with('*'))
                            .map(|p| Address::parse(&p).map(|a| a.key))
                            .unwrap_or_else(|| Some(String::new()))?;
                        if write
                            && (decl.constant
                                || location.starts_with("%I")
                                || self.completed.iter().any(|(addr, (name, _))| {
                                    addr.starts_with("%I")
                                        && name.strip_prefix(&path).is_some_and(|rest| {
                                            rest.is_empty() || rest.starts_with(['.', '['])
                                        })
                                }))
                        {
                            record_doc(d, at, || format!("'{path}' is read-only"));
                            return None;
                        }
                        let Some(shape) = self.s.shape(&ty, &mut self.budget, 0) else {
                            record_doc(d, at, || {
                                format!(
                                    "VAR_ACCESS '{alias}' cannot expose hidden block state or references"
                                )
                            });
                            return None;
                        };
                        self.plan.ports.push(Port {
                            path,
                            alias,
                            location,
                            write,
                            shape,
                            pos: d.span(at)?,
                            range: self.s.ranges.get(&ty.key).cloned(),
                            value: None,
                        });
                    } else {
                        if d.key(i) == ":=" {
                            i += 1;
                        } else if location.is_none() {
                            return None;
                        }
                        self.initialize(path, decl, location, at, &mut i, 0)?;
                    }
                    if d.key(i) != ";" {
                        if !access {
                            record_doc(d, i, || "initial value must be a literal".into());
                        }
                        return None;
                    }
                    i += 1;
                }
                if i != section.end {
                    return None;
                }
            }
        }
        Some(())
    }
}

pub(in crate::source_build) fn needed(source: &[u16], tokens: &[u32]) -> bool {
    let mut config = false;
    let mut alias = false;
    let mut located = false;
    let mut program = false;
    for &[kind, from, to, ..] in tokens.as_chunks::<{ lexer::STRIDE }>().0 {
        if !matches!(kind, lexer::IDENT | lexer::KW)
            || !matches!(to - from, 2 | 6 | 7 | 10 | 11 | 13)
        {
            continue;
        }
        let token = |name: &[u8]| lexer::eq_ascii(&source[from as usize..to as usize], name);
        if token(b"VAR_ACCESS") || token(b"VAR_CONFIG") || located && config && token(b"SINGLE") {
            return true;
        }
        located |= token(b"AT");
        if !config && token(b"PROGRAM") {
            program = true;
        } else if token(b"END_PROGRAM") {
            program = false;
        }
        config |= token(b"CONFIGURATION");
        // Open arrays and references on functions have no program alias.
        alias |= program && token(b"VAR_IN_OUT");
        if config && alias {
            return true;
        }
    }
    false
}

pub(in crate::source_build) fn prepare(source: &[u16], tokens: &[u32]) -> Option<Plan> {
    if source.len() > incremental::MAX_DOCUMENT {
        return None;
    }
    let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
    if rows.last()?[0] != lexer::EOF || rows.len() > 250000 {
        return None;
    }
    let words = (0..rows.len())
        .map(|n| Span::at(tokens, n)?.text(source))
        .collect::<Option<Vec<_>>>()?;
    let keys = words
        .iter()
        .map(|s| s.to_ascii_uppercase())
        .collect::<Vec<_>>();
    if keys.iter().any(|s| s.starts_with("OIP_ACCESS_")) {
        return None;
    }
    let d = Doc {
        words,
        keys,
        tokens: tokens.to_vec(),
    };
    let mut s = Schema::default();
    let mut globals = String::new();
    let mut out = d.words.clone();
    let mut resource = String::new();
    let mut owner = String::new();
    let mut sections = vec![];
    let mut programs = HashMap::new();
    let mut instances = Vec::new();
    let mut task_args = Vec::new();
    let mut vars = vec![];
    let mut start = None;
    let mut config = false;
    let mut i = 0;
    while i + 1 < d.words.len() {
        match d.key(i) {
            "CONFIGURATION" if d.ident(i + 1) => {
                config = true;
                i += 2;
            }
            "RESOURCE" if config && d.key(i + 2) == "ON" => {
                resource = d.key(i + 1).into();
                s.resources.insert(resource.clone());
                i += 4;
            }
            "END_RESOURCE" if config => {
                resource.clear();
                i += 1
            }
            "PROGRAM" if config && d.ident(i + 1) => {
                let name = i + 1 + usize::from(matches!(d.key(i + 1), "RETAIN" | "NON_RETAIN"));
                let ty = name + 1 + 2 * usize::from(d.key(name + 1) == "WITH");
                if d.key(ty) == ":" {
                    let key = d.key(ty + 1).to_owned();
                    s.instances.insert(
                        d.key(name).into(),
                        (d.words[name].clone(), key.clone(), resource.clone()),
                    );
                    instances.push((name, key, ty + 2));
                }
                i = d.keys[i..].iter().position(|k| k == ";")? + i + 1;
            }
            "TASK" if config && d.ident(i + 1) => {
                task_args.push(i + 3);
                i += 2;
            }
            "VAR_ACCESS" | "VAR_CONFIG" if config && resource.is_empty() && d.ident(i + 1) => {
                let end = i + d.keys[i..].iter().position(|k| k == "END_VAR")?;
                sections.push(i..end);
                out[i..=end].fill(String::new());
                i = end + 1;
            }
            "TYPE" if !config => {
                i += 1;
                while d.key(i) != "END_TYPE" {
                    if d.key(i + 1) != ":" {
                        return None;
                    }
                    let key = d.key(i).to_owned();
                    let name = d.words[i].clone();
                    i += 2;
                    if d.key(i) == "STRUCT" {
                        let end = i + d.keys.get(i..)?.iter().position(|k| k == "END_STRUCT")?;
                        s.structs.insert(key.clone());
                        d.decls(&mut s, &key, "", i, end)?;
                        i = end + 1;
                        i += usize::from(d.key(i) == ";");
                    } else {
                        let ty = d.ty(&mut i)?;
                        if d.key(i) == "(" {
                            i += 1;
                            let lo = d.integer(&mut i)?;
                            if d.key(i) != ".." {
                                return None;
                            }
                            i += 1;
                            let hi = d.integer(&mut i)?;
                            if d.key(i) != ")" {
                                return None;
                            }
                            i += 1;
                            s.ranges.insert(key.clone(), (name, lo.into(), hi.into()));
                        }
                        s.aliases.insert(key, ty);
                        i += d.keys.get(i..)?.iter().position(|k| k == ";")? + 1;
                    }
                }
                i += 1
            }
            // Functions have no addressable instance. Their open parameters
            // receive concrete bounds later, at the call.
            "FUNCTION" if !config && d.ident(i + 1) => {
                i += d.keys[i..].iter().position(|k| k == "END_FUNCTION")? + 1;
            }
            "FUNCTION_BLOCK" | "PROGRAM" if !config && d.ident(i + 1) => {
                owner = d.key(i + 1).into();
                if d.key(i) == "PROGRAM" {
                    start.get_or_insert(i);
                    let end = i + d.keys[i..].iter().position(|k| k == "END_PROGRAM")?;
                    programs.insert(owner.clone(), i..end);
                }
                i += 2;
            }
            "END_FUNCTION_BLOCK" | "END_PROGRAM" | "END_FUNCTION" => {
                owner.clear();
                i += 1;
            }
            "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_TEMP" | "VAR_GLOBAL" | "VAR_EXTERNAL"
            | "VAR_IN_OUT" => {
                let end = i + d.keys[i..].iter().position(|k| k == "END_VAR")?;
                d.decls(&mut s, &owner, &resource, i, end)?;
                if config && d.key(i) == "VAR_GLOBAL" {
                    globals.push_str(&d.words[i..=end].join(" "));
                    globals.push(' ');
                    out[i..=end].fill(String::new());
                }
                vars.push((owner.clone(), i..end));
                i = end + 1
            }
            _ => i += 1,
        }
    }
    let mut r = Resolver {
        s: &s,
        d: &d,
        budget: incremental::MAX_DOCUMENT,
        completed: HashMap::new(),
        seen: HashSet::new(),
        generated: String::new(),
        plan: Plan {
            text: vec![],
            ports: vec![],
            aliases: vec![],
            triggers: vec![],
            defaults: vec![],
        },
    };
    if sections.is_empty()
        && !task_args
            .iter()
            .any(|&at| d.key(at) == "SINGLE" && d.key(at + 2).starts_with('%'))
        && !s.fields.iter().any(|(owner, decls)| {
            programs.contains_key(owner) && decls.iter().any(|v| v.section == "VAR_IN_OUT")
        })
    {
        r.plan.text = source.to_vec();
        return Some(r.plan);
    }
    for fields in s.fields.values() {
        for v in fields {
            if let Some(key) = v.location.as_ref().filter(|k| !k.ends_with('*')) {
                let p = Address::parse(key)?;
                r.completed.insert(p.key, (v.name.clone(), v.ty.clone()));
            }
        }
    }
    r.entries(&sections)?;
    for (n, &at) in task_args.iter().enumerate() {
        if d.key(at) == "SINGLE"
            && d.key(at + 1) == ":="
            && d.key(at + 2).starts_with('%')
            && d.key(at + 3) == ","
        {
            let address = Address::parse(d.key(at + 2))?;
            if r.completed.contains_key(&address.key)
                || r.plan
                    .ports
                    .iter()
                    .any(|p| p.alias.is_empty() && p.location == address.key)
            {
                if !address.key.contains('X') {
                    return None;
                }
                // A program-local point has no global name. Bind the task to
                // its absolute address once the instance layout is known.
                let periodic = d.key(at + 4) == "INTERVAL";
                if periodic {
                    out[at..at + 4].fill(String::new());
                } else {
                    out[at] = "INTERVAL".into();
                    out[at + 2] = "T#1ms".into();
                }
                r.plan.triggers.push((n, address.key, periodic))
            }
        }
    }
    r.aliases(&programs, &instances, &vars, &mut out)?;
    if !globals.is_empty() || !r.generated.is_empty() {
        let before = start?;
        out[before] = format!("{globals}{} {}", r.generated, out[before]);
    }
    let prepared = out.join(" ");
    if prepared.len() > incremental::MAX_DOCUMENT {
        return None;
    }
    r.plan.text = prepared.encode_utf16().collect();
    Some(r.plan)
}

// Program in-out arguments are permanent bindings. Resolve member names
// before flattening so a whole-record assignment observes the same bytes.
impl Resolver<'_> {
    fn aliases(
        &mut self,
        programs: &HashMap<String, Range<usize>>,
        instances: &[(usize, String, usize)],
        vars: &[(String, Range<usize>)],
        out: &mut [String],
    ) -> Option<()> {
        let d = self.d;
        for (owner, region) in programs {
            let Some(fields) = self.s.fields.get(owner) else {
                continue;
            };
            let pins = fields
                .iter()
                .filter(|v| v.section == "VAR_IN_OUT")
                .collect::<Vec<_>>();
            if pins.is_empty() {
                continue;
            }
            let mut names = HashSet::new();
            if fields
                .iter()
                .any(|v| !names.insert(v.name.to_ascii_uppercase()))
            {
                return None;
            }
            let mut calls = Vec::new();
            for (inst, _, at) in instances.iter().filter(|(_, key, _)| key == owner) {
                if d.key(*at) != "(" {
                    record_doc(d, *inst, || {
                        format!("PROGRAM '{}' requires VAR_IN_OUT binding", d.words[*inst])
                    });
                    return None;
                }
                let mut i = at + 1;
                let mut actuals = HashMap::new();
                let mut remaining = vec![];
                while d.key(i) != ")" {
                    if !d.ident(i) {
                        return None;
                    }
                    let name = d.key(i);
                    let first = i;
                    if let Some(pin) = pins.iter().find(|p| p.name.eq_ignore_ascii_case(name)) {
                        if d.key(i + 1) != ":=" {
                            record_doc(d, i + 1, || {
                                if d.key(i + 1) == "=>" {
                                    format!("'{}' is not a VAR_OUTPUT", d.words[i])
                                } else {
                                    "expected ':='".into()
                                }
                            });
                            return None;
                        }
                        i += 2;
                        let start = i;
                        if !d.ident(start) {
                            record_doc(d, start, || {
                                "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                            });
                            return None;
                        }
                        if d.key(start + 1) == "."
                            && !self.s.resources.contains(d.key(start))
                            && self
                                .s
                                .field("", d.key(start))
                                .is_some_and(|g| !self.s.structs.contains(&g.ty.key))
                        {
                            record_doc(d, start, || {
                                "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                            });
                            return None;
                        }
                        let Some((path, decl)) = self.s.path(d, &mut i) else {
                            record_doc(d, start, || {
                                "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                            });
                            return None;
                        };
                        if !matches!(d.key(i), "," | ")") {
                            record_doc(d, i, || {
                                "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                            });
                            return None;
                        }
                        let resource =
                            self.s.resources.contains(d.key(start)) && d.key(start + 1) == ".";
                        let Some(root) = self.s.field("", d.key(start + 2 * usize::from(resource)))
                        else {
                            record_doc(d, start, || {
                                "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                            });
                            return None;
                        };
                        if root.section != "VAR_GLOBAL"
                            || root.constant
                            || decl.constant
                            || path.contains('[')
                            || path.matches('.').count() > 1
                            || path.contains('.') && !self.s.structs.contains(&root.ty.key)
                            || decl
                                .location
                                .as_deref()
                                .is_some_and(|x| x.starts_with("%I"))
                            || self
                                .completed
                                .iter()
                                .any(|(a, (target, _))| a.starts_with("%I") && target == &path)
                        {
                            record_doc(d, start, || {
                                "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                            });
                            return None;
                        }
                        if self.s.canonical(&decl.ty)? != self.s.canonical(&pin.ty)?
                            || decl.ty.key != pin.ty.key
                                && (self.s.ranges.contains_key(&decl.ty.key)
                                    || self.s.ranges.contains_key(&pin.ty.key))
                        {
                            record_doc(d, start, || {
                                format!(
                                    "VAR_IN_OUT '{}' needs exactly {}",
                                    pin.name,
                                    ty_spelling(d, &pin.ty.key)
                                )
                            });
                            return None;
                        }
                        if actuals.insert(name, path).is_some() {
                            record_doc(d, first, || {
                                format!("'{}' is connected twice", d.words[first])
                            });
                            return None;
                        }
                    } else {
                        while !matches!(d.key(i), "" | "," | ")") {
                            i += 1
                        }
                        remaining.push(d.words[first..i].join(" "));
                    }
                    if d.key(i) != "," {
                        break;
                    }
                    i += 1;
                }
                if i >= d.words.len() || d.key(i) != ")" || actuals.len() != pins.len() {
                    if actuals.len() != pins.len() {
                        record_doc(d, *inst, || {
                            format!("PROGRAM '{}' requires VAR_IN_OUT binding", d.words[*inst])
                        });
                    }
                    return None;
                }
                calls.push((*inst, *at..i + 1, actuals, remaining));
            }
            if calls.is_empty() {
                return None;
            }
            let local_sections = vars
                .iter()
                .filter(|(scope, _)| scope == owner)
                .map(|(_, section)| section.clone())
                .collect::<Vec<_>>();
            let body = local_sections.last()?.end + 1;
            for section in &local_sections {
                if d.key(section.start) == "VAR_IN_OUT"
                    && d.keys[section.clone()].iter().any(|s| s == ":=")
                {
                    record_doc(d, section.start, || {
                        "VAR_IN_OUT cannot have an initial value".into()
                    });
                    return None;
                }
                if d.key(section.start) == "VAR_EXTERNAL" {
                    for v in fields.iter().filter(|v| v.section == "VAR_EXTERNAL") {
                        let global = self.s.field("", &v.name)?;
                        if global.ty != v.ty || v.constant != global.constant {
                            return None;
                        }
                    }
                    if d.keys[section.clone()].iter().any(|s| s == ":=") {
                        return None;
                    }
                }
                for i in section.start + 1..section.end {
                    if d.key(i) == ":="
                        && pins
                            .iter()
                            .any(|p| p.name.eq_ignore_ascii_case(d.key(i + 1)))
                    {
                        if d.key(i + 2) != ";"
                            || d.key(i - 2) != ":"
                            || !matches!(d.key(i - 4), "VAR" | ";")
                        {
                            return None;
                        }
                        for (inst, _, args, _) in &calls {
                            self.plan.defaults.push((
                                d.words[*inst].clone(),
                                d.words[i - 3].clone(),
                                args.get(d.key(i + 1))?.clone(),
                            ));
                        }
                        out[i].clear();
                        out[i + 1].clear();
                    }
                }
            }
            // Reference lowering needs a single symbol for the pin and its
            // backing global before the per-instance slots exist.
            if pins
                .iter()
                .all(|p| source::scalar(&p.ty.key).is_some() && p.ty.dims.is_empty())
                && calls
                    .iter()
                    .all(|(_, _, actuals, _)| actuals.values().all(|p| !p.contains('.')))
                && !d.keys[region.clone()].iter().any(|word| word == "REF_TO")
            {
                continue;
            }
            if calls.len() != 1 {
                return None;
            }
            let (inst, range, actuals, remaining) = calls.pop()?;
            out[range.clone()].fill(String::new());
            if !remaining.is_empty() {
                out[range.start] = format!("({})", remaining.join(","));
            }
            for section in &local_sections {
                if matches!(d.key(section.start), "VAR_IN_OUT" | "VAR_EXTERNAL") {
                    out[section.start..=section.end].fill(String::new());
                }
            }
            for pin in pins {
                let target = actuals.get(pin.name.to_ascii_uppercase().as_str())?;
                let first = target.split('.').next()?;
                if fields.iter().any(|v| {
                    v.name.eq_ignore_ascii_case(first)
                        && !matches!(v.section.as_str(), "VAR_EXTERNAL" | "VAR_IN_OUT")
                }) {
                    return None;
                }
                self.plan
                    .aliases
                    .push((d.words[inst].clone(), pin.name.clone(), target.clone()));
            }
            for (i, word) in out.iter_mut().enumerate().take(region.end).skip(body) {
                if d.key(i - 1) == "."
                    || matches!(d.key(i - 1), "(" | ",") && matches!(d.key(i + 1), ":=" | "=>")
                {
                    continue;
                }
                if let Some(path) = actuals.get(d.key(i)) {
                    self.budget = self.budget.checked_sub(path.len())?;
                    word.clone_from(path);
                }
            }
        }
        Some(())
    }
}

fn cell<'a>(image: &'a Image, path: &str) -> Option<(&'a Field, u32)> {
    let mut key = path;
    let mut record = &image.globals;
    let mut base = GUARD;
    if let Some((prefix, rest)) = path.split_once('.')
        && let Some(inst) = image
            .schedule
            .as_ref()?
            .instances
            .iter()
            .find(|i| i.name.eq_ignore_ascii_case(prefix))
    {
        record = std::iter::once(&image.main)
            .chain(&image.others)
            .nth(inst.program)?;
        key = rest;
        base = inst.base;
    }
    loop {
        if let Some(f) = field(record, key) {
            let f = &record.fields[f];
            return Some((f, base.checked_add(f.offset)?));
        }
        let (head, rest) = key.split_once('.')?;
        let parent = &record.fields[field(record, head)?];
        base = base.checked_add(parent.offset)?;
        record = image.blocks.get(parent.block?)?;
        key = rest;
    }
}

fn write(data: &mut [u8], t: Scalar, value: &str) -> Option<()> {
    if matches!(t, Scalar::String | Scalar::Wstring | Scalar::Ustring) {
        let units = value.encode_utf16().collect::<Vec<_>>();
        let n = u16::try_from(units.len()).ok()?;
        data.get_mut(..2)?.copy_from_slice(&n.to_le_bytes());
        for (i, c) in units.iter().enumerate() {
            data.get_mut(2 + i * 2..4 + i * 2)?
                .copy_from_slice(&c.to_le_bytes());
        }
        return Some(());
    }
    let n = *layout::plan(&[1, t as u32, 0]).first()? as usize;
    let bytes = match t {
        Scalar::Real => u64::from(value.parse::<f32>().ok()?.to_bits()).to_le_bytes(),
        Scalar::Lreal | Scalar::Time => value.parse::<f64>().ok()?.to_le_bytes(),
        _ => (value.parse::<i128>().ok()? as u64).to_le_bytes(),
    };
    data.get_mut(..n)?.copy_from_slice(bytes.get(..n)?);
    Some(())
}

impl Plan {
    pub(in crate::source_build) fn bind(&self, image: &mut Image) -> Option<()> {
        if self.ports.is_empty()
            && self.aliases.is_empty()
            && self.defaults.is_empty()
            && self.triggers.is_empty()
        {
            return Some(());
        }
        let mut bytes = HashMap::new();
        let mut points = HashMap::new();
        for field in &mut image.globals.fields {
            if field.name.starts_with("OIP_ACCESS_") {
                let name = field.location.as_ref()?;
                image
                    .expansion
                    .as_mut()?
                    .names
                    .push(format!("@{}:!{name}", field.span.from));
                field.name = name.clone();
                field.hidden = true;
            }
        }
        let config = image.schedule.as_ref()?;
        let programs = std::iter::once(&image.main)
            .chain(&image.others)
            .collect::<Vec<_>>();
        for (base, record) in std::iter::once((GUARD, &image.globals)).chain(
            config
                .instances
                .iter()
                .map(|i| (i.base, programs[i.program])),
        ) {
            for field in &record.fields {
                if let Some(addr) = &field.location {
                    Address::parse(addr)?.claim(&mut bytes)?;
                    points.insert(addr.clone(), base.checked_add(field.offset)?);
                }
            }
        }
        for port in self.ports.iter().filter(|p| p.alias.is_empty()) {
            let (field, offset) = cell(image, &port.path)?;
            let ty = field.scalar?;
            if field.constant || !matches!(port.shape,Shape::Scalar(t,_) if t==ty) {
                return None;
            }
            if !port.location.is_empty() {
                Address::parse(&port.location)?.claim(&mut bytes)?;
                if points.insert(port.location.clone(), offset).is_some() {
                    return None;
                }
            }
            if let Some(value) = &port.value {
                write(image.initial.get_mut(offset as usize..)?, ty, value)?;
            }
        }
        let config = image.schedule.as_mut()?;
        config.paths = self.ports.clone();
        for (n, key, periodic) in &self.triggers {
            let task = config.tasks.get_mut(*n)?;
            if !periodic {
                task.interval_ms = 0.0;
            }
            task.trigger = Some(Endpoint {
                path: key.clone(),
                offset: *points.get(key)?,
            });
        }
        for (inst, pin, target) in &self.aliases {
            let owner = config.instances.iter_mut().find(|p| p.name == *inst)?;
            owner.connections.push(Connection {
                range: None,
                alias: true,
                name: pin.clone(),
                output: false,
                pin: 0,
                size: 0,
                endpoint: Some(Endpoint {
                    path: target.clone(),
                    offset: 0,
                }),
                literal: None,
                boolean: false,
                bytes: [0; 8],
                span: owner.spans[0],
            });
        }
        for (instance, name, src) in &self.defaults {
            let target = format!("{instance}.{name}");
            let (a, offset) = cell(image, src)?;
            let (b, to) = cell(image, &target)?;
            let ty = a.scalar?;
            if b.scalar != Some(ty) || b.capacity != 0 || a.capacity != 0 {
                return None;
            }
            let n = *layout::plan(&[1, ty as u32, 0]).first()? as usize;
            let mut buf = [0u8; 8];
            buf.get_mut(..n)?
                .copy_from_slice(image.initial.get(offset as usize..offset as usize + n)?);
            let value = match ty {
                Scalar::Int => i16::from_le_bytes(buf[..2].try_into().ok()?).to_string(),
                Scalar::Dint => i32::from_le_bytes(buf[..4].try_into().ok()?).to_string(),
                Scalar::Bool | Scalar::Usint | Scalar::Byte => buf[0].to_string(),
                _ => return None,
            };
            let port = Port {
                path: target,
                alias: String::new(),
                location: String::new(),
                write: false,
                shape: Shape::Scalar(ty, 0),
                pos: b.span,
                value: Some(value),
                range: None,
            };
            image
                .initial
                .get_mut(to as usize..to as usize + n)?
                .copy_from_slice(&buf[..n]);
            image.schedule.as_mut()?.paths.push(port);
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn image(text: &str) -> Option<Image> {
        crate::Compiler::default().compile(&text.encode_utf16().collect::<Vec<_>>())
    }
    #[test]
    fn resource_paths_and_direct_views() {
        let src="PROGRAM Worker VAR x AT %ML* : ULINT; END_VAR END_PROGRAM
        CONFIGURATION Cell VAR_GLOBAL CONSTANT k : INT := 9; END_VAR
        RESOURCE CPU ON PLC VAR_GLOBAL shared : DINT; END_VAR PROGRAM Unit1 : Worker; END_RESOURCE
        VAR_ACCESS Result : CPU.shared : DINT READ_WRITE; DefaultK : k : INT;
        Large : %ML1 : ULINT READ_WRITE; Indicator : %QX2.0 : BOOL READ_WRITE; END_VAR
        VAR_CONFIG CPU.Unit1.x AT %ML1 : ULINT := ULINT#18446744073709551615; END_VAR END_CONFIGURATION";
        let units = src.encode_utf16().collect::<Vec<_>>();
        let mut tokens = Vec::new();
        lexer::lex(&units, &mut tokens);
        let prep = prepare(&units, &tokens).unwrap();
        let text = String::from_utf16_lossy(&prep.text);
        let built = image(src).unwrap_or_else(|| panic!("prepared {text}"));
        let (_, at) = cell(&built, "Unit1.x").unwrap();
        assert_eq!(
            &built.initial[at as usize..at as usize + 8],
            &u64::MAX.to_le_bytes()
        );
        assert!(image(&src.replace("k : INT;", "k : INT READ_WRITE;")).is_none());
        assert!(image(&src.replace("AT %ML1", "AT %QL1")).is_none());
    }

    #[test]
    fn aliases_and_per_instance_defaults() {
        let src="PROGRAM Add VAR_IN_OUT x:INT; END_VAR VAR initial:INT:=x; END_VAR x:=x+1; END_PROGRAM
        CONFIGURATION Cell VAR_GLOBAL a:INT:=4; b:INT:=9; END_VAR PROGRAM A1:Add(x:=a); PROGRAM B1:Add(x:=b); END_CONFIGURATION";
        let built = image(src).unwrap();
        let config = built.schedule.as_ref().unwrap();
        assert_ne!(config.instances[0].entry, config.instances[1].entry);
        assert_eq!(built.initial[config.instances[0].base as usize], 4);
        assert_eq!(built.initial[config.instances[1].base as usize], 9);
        assert!(image(&src.replace("x:=a", "x:=42")).is_none());
    }

    #[test]
    fn references_see_the_program_alias_as_the_same_global() {
        let src = "PROGRAM Inspect VAR_IN_OUT x:INT; END_VAR VAR_EXTERNAL n:INT; END_VAR
            VAR a,b:REF_TO INT; same:BOOL; END_VAR a:=REF(x); b:=REF(n); same:=a=b; END_PROGRAM
            CONFIGURATION C VAR_GLOBAL n:INT; END_VAR PROGRAM P:Inspect(x:=n); END_CONFIGURATION";
        let wire = &image(src).unwrap().schedule.unwrap().instances[0].connections[0];
        assert!(wire.alias);
        assert_eq!(wire.endpoint.as_ref().unwrap().path, "n");
        assert!(image(&src.replace("x:INT", "x:DINT")).is_none());
    }

    #[test]
    fn direct_trigger_uses_the_named_instance_slot_and_preserves_interval() {
        let src="PROGRAM Detect VAR count:DINT; start AT %IX3.0:BOOL; END_VAR END_PROGRAM
            CONFIGURATION C VAR_GLOBAL spare : INT; END_VAR
            TASK Sample(SINGLE:=%IX3.0,PRIORITY:=1); PROGRAM Line WITH Sample:Detect; END_CONFIGURATION";
        for ms in [0, 25] {
            let input = if ms == 0 {
                src.to_owned()
            } else {
                src.replace("PRIORITY", "INTERVAL:=T#25ms,PRIORITY")
            };
            let built = image(&input).unwrap();
            let task = &built.schedule.as_ref().unwrap().tasks[0];
            assert_eq!(task.interval_ms, f64::from(ms));
            assert_eq!(
                task.trigger.as_ref().unwrap().offset,
                cell(&built, "Line.start").unwrap().1
            );
        }
        assert!(
            image(
                &src.replace("%IX3.0:BOOL", "%IW3:INT")
                    .replace("%IX3.0", "%IW3")
            )
            .is_none()
        );
        assert!(
            image(&src.replace(
                "Detect; END_CONFIGURATION",
                "Detect; PROGRAM Copy:Detect; END_CONFIGURATION"
            ))
            .is_none()
        );
    }

    #[test]
    fn configured_functions_resolve_open_arrays_at_the_call_site() {
        let src="FUNCTION Read : INT VAR_IN_OUT v:ARRAY[*] OF INT; END_VAR Read:=v[LOWER_BOUND(v,1)]; END_FUNCTION
            PROGRAM ReadValues VAR data:ARRAY[1..2] OF INT; n:INT; END_VAR n:=Read(data); END_PROGRAM
            CONFIGURATION C PROGRAM Line:ReadValues; END_CONFIGURATION";
        assert!(image(src).is_some());
    }
}
