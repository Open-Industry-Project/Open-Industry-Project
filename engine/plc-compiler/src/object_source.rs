//! A method runs in its receiver's storage. A private selector and typed
//! ports let existing block calls perform argument and result transfers.
//! The method table is resolved for each concrete class before emission.
use crate::{incremental::MAX_DOCUMENT, lexer, source};
use std::{
    collections::{HashMap, HashSet},
    ops::Range,
};

const SELECTOR: &str = "OIP_FN_OBJ_SELECT";
const MAX_METHODS: usize = 128;
mod addresses;
mod arrays;
mod handles;
mod hierarchy;
mod issues;
pub(crate) use issues::diagnose;
mod records;
mod references;
use references::{Binding, flag};

struct Tokens {
    text: Vec<String>,
    keys: Vec<String>,
    kinds: Vec<u32>,
    offsets: Vec<u32>,
}

impl Tokens {
    fn read(src: &str) -> Option<Self> {
        if src.len() > MAX_DOCUMENT {
            return None;
        }
        let source: Vec<_> = src.encode_utf16().collect();
        let mut tokens = Vec::new();
        lexer::lex(&source, &mut tokens);
        Self::from_tokens(&source, &tokens)
    }

    fn from_tokens(source: &[u16], tokens: &[u32]) -> Option<Self> {
        let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
        if rows.last()?[0] != lexer::EOF {
            return None;
        }
        let mut text = Vec::new();
        let mut keys = Vec::new();
        let mut kinds = Vec::new();
        for &[kind, from, to, ..] in rows {
            let word = String::from_utf16(source.get(from as usize..to as usize)?).ok()?;
            let key = word.to_ascii_uppercase();
            // One identifier can be copied into every generated arm.
            if kind == lexer::IDENT
                && (key.len() > 1024
                    || key.starts_with("OIP_FN_")
                    || key.starts_with("MC_")
                    || key.starts_with("AXIS_"))
            {
                return None;
            }
            text.push(word);
            keys.push(key);
            kinds.push(kind);
        }
        Some(Self {
            text,
            keys,
            kinds,
            offsets: rows.iter().map(|row| row[1]).collect(),
        })
    }

    fn key(&self, i: usize) -> &str {
        self.keys.get(i).map_or("", String::as_str)
    }
    fn take(&self, i: &mut usize, word: &str) -> bool {
        if self.key(*i) != word {
            return false;
        }
        *i += 1;
        true
    }
    fn require(&self, i: &mut usize, word: &str) -> Option<()> {
        self.take(i, word).then_some(())
    }
    fn name(&self, i: &mut usize) -> Option<usize> {
        let at = *i;
        if *self.kinds.get(at)? != lexer::IDENT {
            return None;
        }
        *i += 1;
        Some(at)
    }
    fn scalar(&self, i: &mut usize) -> Option<usize> {
        let at = *i;
        let kind = source::scalar(self.key(at))?;
        if matches!(kind, crate::Scalar::String | crate::Scalar::Wstring) {
            return None;
        }
        *i += 1;
        Some(at)
    }
    fn until(&self, i: &mut usize, stop: &str) -> Option<Range<usize>> {
        let start = *i;
        while self.key(*i) != stop {
            if self.key(*i).is_empty() {
                return None;
            }
            *i += 1;
        }
        let end = *i;
        *i += 1;
        self.take(i, ";");
        Some(start..end)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Local,
    Input,
    Output,
    InOut,
}
use Mode::*;

#[derive(Clone, Copy)]
struct Field {
    name: usize,
    ty: usize,
    mode: Mode,
    reference: bool,
    init: Option<(usize, usize)>,
}

impl Field {
    fn initial(&self, d: &Tokens) -> String {
        if let Some((a, b)) = self.init {
            return d.text[a..b].join(" ");
        }
        match d.key(self.ty) {
            "BOOL" => "FALSE",
            "TIME" => "T#0ms",
            "REAL" | "LREAL" => "0.0",
            _ => "0",
        }
        .into()
    }

    fn write(&self, d: &Tokens, out: &mut String) -> Option<()> {
        if self.reference {
            out.push_str(&format!(
                "VAR OIP_FN_OBJ_REF{} : DINT; END_VAR\n",
                self.name
            ));
            return Some(());
        }
        let section = match self.mode {
            Local => "VAR",
            Input => "VAR_INPUT",
            Output => "VAR_OUTPUT",
            InOut => return None,
        };
        out.push_str(&format!(
            "{section} {} : {}",
            d.text[self.name], d.text[self.ty]
        ));
        if self.init.is_some() {
            out.push_str(&format!(" := {}", self.initial(d)));
        }
        out.push_str("; END_VAR\n");
        Some(())
    }
}

struct Method {
    owner: usize,
    name: usize,
    result: Option<usize>,
    signature: Vec<Field>,
    body: Range<usize>,
    abstracted: bool,
    sealed: bool,
}

impl Method {
    fn compatible(&self, other: &Self, d: &Tokens) -> bool {
        let params = |m: &Self| {
            m.signature
                .iter()
                .filter(|f| f.mode != Local)
                .map(|f| (d.key(f.name), d.key(f.ty), f.mode))
                .collect::<Vec<_>>()
        };
        self.result.map(|i| d.key(i)) == other.result.map(|i| d.key(i))
            && params(self) == params(other)
    }
}

struct Class<'a> {
    interface: bool,
    depth: usize,
    name: usize,
    parent: Option<usize>,
    abstracted: bool,
    sealed: bool,
    fields: Vec<Field>,
    methods: Vec<usize>,
    by_name: HashMap<&'a str, usize>,
    body: Range<usize>,
}

struct Program<'a> {
    d: &'a Tokens,
    classes: Vec<Class<'a>>,
    by_name: HashMap<&'a str, usize>,
    methods: Vec<Method>,
    locals: HashMap<&'a str, Field>,
}

impl<'a> Program<'a> {
    fn fields(&self, i: &mut usize, method: bool, main: bool) -> Option<Vec<Field>> {
        let d = self.d;
        let mut all = Vec::new();
        let mut names = HashSet::new();
        loop {
            let mode = match d.key(*i) {
                "VAR" => Local,
                "VAR_TEMP" if method => Local,
                "VAR_INPUT" => Input,
                "VAR_OUTPUT" => Output,
                "VAR_IN_OUT" if method => InOut,
                _ => break,
            };
            *i += 1;
            while !d.take(i, "END_VAR") {
                let start = *i;
                loop {
                    let at = d.name(i)?;
                    if !names.insert(d.key(at)) {
                        return None;
                    }
                    if !d.take(i, ",") {
                        break;
                    }
                }
                let end = *i;
                d.require(i, ":")?;
                let pointer = !method && ((main && mode == Local) || (!main && mode == Input));
                let mut reference = pointer && d.take(i, "REF_TO");
                let ty = if pointer && self.by_name.contains_key(d.key(*i)) {
                    let class = &self.classes[self.by_name[d.key(*i)]];
                    if class.interface {
                        if reference {
                            return None;
                        }
                        reference = true;
                    }
                    if !main && !class.interface {
                        return None;
                    }
                    if class.abstracted && !reference {
                        return None;
                    }
                    d.name(i)?
                } else if !method
                    && !main
                    && mode == Local
                    && crate::standard_records::kind(d.key(*i)).is_some()
                {
                    d.name(i)?
                } else {
                    d.scalar(i)?
                };
                let init = if d.take(i, ":=") {
                    if reference || mode == InOut || source::scalar(d.key(ty)).is_none() {
                        return None;
                    }
                    let a = *i;
                    if !d.take(i, "-") {
                        d.take(i, "+");
                    }
                    if *d.kinds.get(*i)? != lexer::NUM && !matches!(d.key(*i), "TRUE" | "FALSE") {
                        return None;
                    }
                    *i += 1;
                    Some((a, *i))
                } else {
                    None
                };
                d.require(i, ";")?;
                for name in (start..end).step_by(2) {
                    all.push(Field {
                        name,
                        ty,
                        mode,
                        reference,
                        init,
                    });
                }
            }
            d.take(i, ";");
        }
        Some(all)
    }

    fn class(&mut self, i: &mut usize, interface: bool) -> Option<()> {
        let d = self.d;
        let owner = self.classes.len();
        if owner >= 128 {
            return None;
        }
        let abstracted = interface || d.take(i, "ABSTRACT");
        let sealed = d.take(i, "FINAL");
        if abstracted && sealed {
            return None;
        }
        let name = d.name(i)?;
        if crate::standard_records::kind(d.key(name)).is_some() {
            return None;
        }
        let implementing = d.take(i, "IMPLEMENTS");
        let parent = if implementing || d.take(i, "EXTENDS") {
            let id = *self.by_name.get(d.key(d.name(i)?))?;
            if self.classes[id].sealed || self.classes[id].interface != implementing || interface {
                return None;
            }
            Some(id)
        } else {
            None
        };
        let base = parent.map(|id| &self.classes[id]);
        let depth = base.map_or(1, |c| c.depth + 1);
        if depth > 16 {
            return None;
        }
        let mut fields = base.map(|c| c.fields.clone()).unwrap_or_default();
        fields.extend(self.fields(i, false, false)?);
        if fields.len() > 2048 || (interface && !fields.is_empty()) {
            return None;
        }
        let mut methods = base.map(|c| c.methods.clone()).unwrap_or_default();
        let mut by_name = base.map(|c| c.by_name.clone()).unwrap_or_default();
        let mut local = HashSet::new();
        while d.take(i, "METHOD") {
            d.take(i, "PUBLIC");
            let abstract_method = interface || d.take(i, "ABSTRACT");
            let final_method = d.take(i, "FINAL");
            let overriding = d.take(i, "OVERRIDE");
            if abstract_method && (!abstracted || final_method) {
                return None;
            }
            let m = d.name(i)?;
            if crate::function_source::reserved(d.key(m)) || !local.insert(d.key(m)) {
                return None;
            }
            let result = if d.take(i, ":") {
                Some(d.scalar(i)?)
            } else {
                None
            };
            let signature = self.fields(i, true, false)?;
            if signature.iter().any(|f| d.key(f.name) == d.key(m)) {
                return None;
            }
            let body = d.until(i, "END_METHOD")?;
            if abstract_method && (!body.is_empty() || signature.iter().any(|f| f.mode == Local)) {
                return None;
            }
            let method = Method {
                owner,
                name: m,
                result,
                signature,
                body,
                abstracted: abstract_method,
                sealed: final_method,
            };
            if let Some(&id) = by_name.get(d.key(m)) {
                if self.methods[id].sealed || !method.compatible(&self.methods[id], d) {
                    return None;
                }
            } else if overriding {
                return None;
            }
            let id = self.methods.len();
            if id >= MAX_METHODS {
                return None;
            }
            methods.push(id);
            by_name.insert(d.key(m), id);
            self.methods.push(method);
        }
        if !abstracted && by_name.values().any(|&id| self.methods[id].abstracted) {
            return None;
        }
        let mut unique = HashSet::new();
        for f in &fields {
            if !unique.insert(d.key(f.name)) || by_name.contains_key(d.key(f.name)) {
                return None;
            }
        }
        let body = d.until(
            i,
            if interface {
                "END_INTERFACE"
            } else {
                "END_FUNCTION_BLOCK"
            },
        )?;
        if d.keys[body.clone()]
            .iter()
            .filter(|s| s.as_str() == "SUPER")
            .count()
            > 1
        {
            return None;
        }
        if abstracted && !body.is_empty() {
            return None;
        }
        if self.by_name.insert(d.key(name), owner).is_some() {
            return None;
        }
        self.classes.push(Class {
            interface,
            depth,
            name,
            parent,
            abstracted,
            sealed,
            fields,
            methods,
            by_name,
            body,
        });
        Some(())
    }
}

fn result(id: usize) -> String {
    format!("OIP_FN_OBJ_R{id}")
}
fn slot(f: &Field) -> String {
    format!("OIP_FN_OBJ_V{}", f.name)
}
fn input(f: &Field) -> String {
    format!("OIP_FN_OBJ_I{}", f.name)
}

enum Destination {
    Place(usize),
    Temporary(String),
    Discard,
}

impl Program<'_> {
    fn ports(&self, id: usize, out: &mut String) -> Option<()> {
        let d = self.d;
        let m = &self.methods[id];
        if let Some(ty) = m.result {
            out.push_str(&format!(
                "VAR_OUTPUT {} : {}; END_VAR\n",
                result(id),
                d.text[ty]
            ));
        }
        for f in &m.signature {
            let section = match f.mode {
                Local => "VAR",
                Input => "VAR_INPUT",
                Output | InOut => "VAR_OUTPUT",
            };
            let ty = &d.text[f.ty];
            if f.mode == InOut {
                out.push_str(&format!("VAR_INPUT {} : {ty}; END_VAR\n", input(f)));
            }
            out.push_str(&format!("{section} {} : {ty}", slot(f)));
            if f.init.is_some() {
                out.push_str(&format!(" := {}", f.initial(d)));
            }
            out.push_str("; END_VAR\n");
            if out.len() > MAX_DOCUMENT {
                return None;
            }
        }
        Some(())
    }

    fn method(
        &self,
        runtime: usize,
        id: usize,
        active: &mut Vec<usize>,
        out: &mut String,
    ) -> Option<()> {
        let d = self.d;
        let m = &self.methods[id];
        if m.abstracted || active.len() >= 16 || active.contains(&id) {
            return None;
        }
        active.push(id);
        if let Some(ty) = m.result {
            let field = Field {
                name: m.name,
                ty,
                mode: Output,
                init: None,
                reference: false,
            };
            out.push_str(&format!("{} := {};\n", result(id), field.initial(d)));
        }
        for f in &m.signature {
            if f.mode == Input {
                continue;
            }
            let value = if f.mode == InOut {
                input(f)
            } else {
                f.initial(d)
            };
            out.push_str(&format!("{} := {value};\n", slot(f)));
        }
        if out.len() > MAX_DOCUMENT {
            return None;
        }
        self.body(runtime, m.owner, active, out)?;
        active.pop();
        Some(())
    }

    fn body(
        &self,
        runtime: usize,
        owner: usize,
        active: &mut Vec<usize>,
        out: &mut String,
    ) -> Option<()> {
        let d = self.d;
        let class = &self.classes[owner];
        let method = active.last().map(|&id| &self.methods[id]);
        let range = method.map_or_else(|| class.body.clone(), |m| m.body.clone());
        let mut locals = HashMap::new();
        if let Some(m) = method {
            if m.result.is_some() {
                locals.insert(d.key(m.name), result(*active.last()?));
            }
            for field in &m.signature {
                locals.insert(d.key(field.name), slot(field));
            }
        }
        let mut line = String::new();
        let mut control = false;
        let mut standard_call = false;
        let mut i = range.start;
        while i < range.end {
            if out.len() + line.len() > MAX_DOCUMENT {
                return None;
            }
            let key = d.key(i);
            if matches!(key, "RETURN" | "FOR" | "WHILE" | "REPEAT" | "CASE") {
                return None;
            }
            if matches!(key, "IF" | "ELSIF" | "ELSE") {
                control = true;
            }
            if key == "SUPER" && d.key(i + 1) == "^" && d.key(i + 2) == "(" {
                if method.is_some()
                    || !line.is_empty()
                    || d.key(i + 3) != ")"
                    || d.key(i + 4) != ";"
                {
                    return None;
                }
                self.body(runtime, class.parent?, active, out)?;
                i += 5;
                continue;
            }
            if d.kinds[i] == lexer::IDENT {
                let parent = key == "SUPER" && d.key(i + 1) == "^" && d.key(i + 2) == ".";
                let explicit = key == "THIS" && d.key(i + 1) == ".";
                let at = if parent {
                    i + 3
                } else if explicit {
                    i + 2
                } else {
                    i
                };
                let member = d.key(at);
                let field = class.fields.iter().find(|f| d.key(f.name) == member);
                if standard_call
                    && matches!(d.key(i + 1), ":=" | "=>")
                    && matches!(d.key(i - 1), "(" | ",")
                {
                    line.push_str(&d.text[i]);
                    line.push(' ');
                    i += 1;
                    continue;
                }
                if !parent
                    && (explicit || !locals.contains_key(member))
                    && field
                        .and_then(|f| crate::standard_records::kind(d.key(f.ty)))
                        .is_some()
                {
                    if d.key(at + 1) == "." && d.kinds.get(at + 2) == Some(&lexer::IDENT) {
                        line.push_str(&d.text[at..at + 3].join(" "));
                        line.push(' ');
                        i = at + 3;
                        continue;
                    }
                    if d.key(at + 1) != "(" || !line.is_empty() || active.len() > 1 {
                        return None;
                    }
                    standard_call = true;
                    line.push_str(&d.text[at]);
                    line.push(' ');
                    i = at + 1;
                    continue;
                }
                if d.key(at + 1) == "(" {
                    // A standalone call may update the block. An expression
                    // helper may only read it, to preserve evaluation order.
                    let standalone = line.is_empty() && d.key(at + 3) == ";";
                    if control || d.key(at + 2) != ")" || (!standalone && !line.contains(":=")) {
                        return None;
                    }
                    let name = d.key(at);
                    let target = if parent {
                        class.parent?
                    } else {
                        class.by_name.get(name)?;
                        runtime
                    };
                    let nested = *self.classes[target].by_name.get(name)?;
                    let callee = &self.methods[nested];
                    if (!standalone && callee.result.is_none())
                        || callee.signature.iter().any(|f| f.mode != Local)
                    {
                        return None;
                    }
                    self.method(runtime, nested, active, out)?;
                    if standalone {
                        i = at + 4;
                        continue;
                    }
                    line.push_str(&result(nested));
                    line.push(' ');
                    i = at + 3;
                    continue;
                }
                if !explicit && let Some(local) = locals.get(key) {
                    line.push_str(local);
                } else {
                    if parent || field.is_none() || (active.len() > 1 && d.key(at + 1) == ":=") {
                        return None;
                    }
                    line.push_str(&d.text[at]);
                    i = at;
                }
            } else {
                line.push_str(&d.text[i]);
            }
            line.push(' ');
            if key == ";" {
                standard_call = false;
                out.push_str(&line);
                out.push('\n');
                line.clear();
            }
            i += 1;
        }
        if !line.is_empty() {
            out.push_str(&line);
        }
        Some(())
    }

    fn emit_class(&self, id: usize, out: &mut String) -> Option<()> {
        let class = &self.classes[id];
        let d = self.d;
        if class.abstracted {
            return Some(());
        }
        out.push_str(&format!("FUNCTION_BLOCK {}\n", d.text[class.name]));
        if class.fields.iter().any(|f| f.reference) {
            return self.indirect_class(class, out);
        }
        for field in &class.fields {
            field.write(d, out)?;
            if out.len() > MAX_DOCUMENT {
                return None;
            }
        }
        let concrete: Vec<_> = class
            .methods
            .iter()
            .copied()
            .filter(|&m| !self.methods[m].abstracted)
            .collect();
        if !concrete.is_empty() {
            out.push_str(&format!("VAR_INPUT {SELECTOR} : INT; END_VAR\n"));
            for &method in &concrete {
                self.ports(method, out)?;
            }
            out.push_str(&format!("CASE {SELECTOR} OF\n"));
            for &method in &concrete {
                out.push_str(&format!("{}: {SELECTOR} := 0;\n", method + 1));
                self.method(id, method, &mut Vec::new(), out)?;
            }
            out.push_str("ELSE\n");
        }
        self.body(id, id, &mut Vec::new(), out)?;
        if !concrete.is_empty() {
            out.push_str("END_CASE;\n");
        }
        out.push_str("END_FUNCTION_BLOCK\n");
        Some(())
    }
}

impl Program<'_> {
    fn receiver(&self, at: usize) -> Option<usize> {
        let field = self.locals.get(self.d.key(at))?;
        self.by_name.get(self.d.key(field.ty)).copied()
    }

    fn writable(&self, at: usize, ty: usize) -> Option<()> {
        let f = self.locals.get(self.d.key(at))?;
        if f.reference || self.d.key(f.ty) != self.d.key(ty) {
            return None;
        }
        Some(())
    }

    fn call(
        &self,
        receiver: usize,
        method: usize,
        assign: Option<usize>,
        out: &mut String,
    ) -> Option<usize> {
        let dest = assign.map_or(Destination::Discard, Destination::Place);
        let mut end = self.invoke(receiver, method, dest, out)?;
        self.d.require(&mut end, ";")?;
        Some(end)
    }

    fn invoke(
        &self,
        receiver: usize,
        method: usize,
        assign: Destination,
        out: &mut String,
    ) -> Option<usize> {
        let d = self.d;
        let class = &self.classes[self.receiver(receiver)?];
        let id = *class.by_name.get(d.key(method))?;
        let m = &self.methods[id];
        if m.abstracted && !class.interface {
            return None;
        }
        let mut i = method + 1;
        d.require(&mut i, "(")?;
        let formal = d.key(i) == ")" || matches!(d.key(i + 1), ":=" | "=>");
        let mut pins = vec![format!("{SELECTOR} := {}", id + 1)];
        let mut values = HashMap::new();
        let mut position = 0;
        let positional: Vec<_> = m
            .signature
            .iter()
            .filter(|v| matches!(v.mode, Input | InOut))
            .collect();
        while d.key(i) != ")" {
            let (name, output) = if formal {
                let name = d.name(&mut i)?;
                let output = d.take(&mut i, "=>");
                if !output {
                    d.require(&mut i, ":=")?;
                }
                (d.key(name), output)
            } else {
                let name = d.key(positional.get(position)?.name);
                position += 1;
                (name, false)
            };
            let start = i;
            let mut depth = 0;
            while depth != 0 || !matches!(d.key(i), ")" | ",") {
                match d.key(i) {
                    "" | ";" | "=>" | ":=" | "^" => return None,
                    "(" => depth += 1,
                    ")" => depth -= 1,
                    _ => (),
                }
                i += 1;
            }
            if i == start || values.insert(name, (output, start..i)).is_some() {
                return None;
            }
            if !d.take(&mut i, ",") {
                break;
            }
            if d.key(i) == ")" {
                return None;
            }
        }
        d.require(&mut i, ")")?;
        if !formal && positional.len() != position {
            return None;
        }
        let mut written = HashSet::new();
        for f in &m.signature {
            if f.mode == Local {
                continue;
            }
            let Some((output, span)) = values.remove(d.key(f.name)) else {
                match f.mode {
                    Input if formal => pins.push(format!("{} := {}", slot(f), f.initial(d))),
                    Output => (),
                    _ => return None,
                }
                continue;
            };
            if output != (f.mode == Output) {
                return None;
            }
            if matches!(f.mode, Output | InOut) {
                if span.len() != 1 || !written.insert(d.key(span.start)) {
                    return None;
                }
                self.writable(span.start, f.ty)?;
            }
            let arg = d.text[span].join(" ");
            if class.interface {
                if f.mode != Input {
                    return None;
                }
                out.push_str(&format!("{} := {arg};\n", slot(f)));
            }
            if f.mode == InOut {
                pins.push(format!("{} := {arg}", input(f)));
            }
            let transfer = if f.mode == Input { ":=" } else { "=>" };
            pins.push(format!("{} {transfer} {arg}", slot(f)));
        }
        if !values.is_empty() {
            return None;
        }
        match assign {
            Destination::Place(place) => {
                self.writable(place, m.result?)?;
                if !written.insert(d.key(place)) {
                    return None;
                }
                pins.push(format!("{} => {}", result(id), d.text[place]));
            }
            Destination::Temporary(name) if m.result.is_some() => {
                pins.push(format!("{} => {name}", result(id)))
            }
            Destination::Temporary(_) => return None,
            Destination::Discard => (),
        }
        if class.interface {
            out.push_str("OIP_FN_NULL_INTERFACE();\n");
        } else {
            out.push_str(&format!("{}({});\n", d.text[receiver], pins.join(", ")));
        }
        Some(i)
    }

    // Each invocation finishes before the next one starts, even if they
    // share a receiver. Preserve the result before its output is reused.
    fn expression(
        &self,
        place: usize,
        declarations: &mut String,
        out: &mut String,
    ) -> Option<usize> {
        let d = self.d;
        let mut i = place + 2;
        let mut expression = String::new();
        loop {
            let class = &self.classes[self.receiver(i)?];
            if self.reference(i) || d.key(i + 1) != "." || d.key(i + 3) != "(" {
                return None;
            }
            let id = *class.by_name.get(d.key(i + 2))?;
            let m = &self.methods[id];
            let ty = &d.text[m.result?];
            let name = format!("OIP_FN_OBJ_TEMP{i}");
            declarations.push_str(&format!("VAR {name}:{ty}; END_VAR\n"));
            expression.push_str(&name);
            if declarations.len() + expression.len() + out.len() > MAX_DOCUMENT {
                return None;
            }
            i = self.invoke(i, i + 2, Destination::Temporary(name), out)?;
            if d.take(&mut i, ";") {
                break;
            }
            if !matches!(d.key(i), "+" | "-" | "*") {
                return None;
            }
            expression.push_str(&d.text[i]);
            i += 1;
        }
        out.push_str(&format!("{}:={expression};\n", d.text[place]));
        Some(i)
    }

    fn reference(&self, i: usize) -> bool {
        self.locals.get(self.d.key(i)).is_some_and(|f| f.reference)
    }

    fn target(&self, reference: usize, at: usize) -> Option<()> {
        let d = self.d;
        let from = self.locals.get(d.key(reference))?;
        let to = self.locals.get(d.key(at))?;
        if !from.reference || to.reference {
            return None;
        }
        let mut ty = d.key(to.ty);
        while ty != d.key(from.ty) {
            let id = *self.by_name.get(ty)?;
            let parent = self.classes[id].parent?;
            ty = d.key(self.classes[parent].name);
        }
        Some(())
    }

    fn binding(&self, start: usize) -> Option<(usize, usize)> {
        let d = self.d;
        let mut i = start;
        let name = d.name(&mut i)?;
        if !self.reference(name) {
            return None;
        }
        d.require(&mut i, ":=")?;
        d.require(&mut i, "REF")?;
        d.require(&mut i, "(")?;
        let at = d.name(&mut i)?;
        d.require(&mut i, ")")?;
        d.require(&mut i, ";")?;
        self.target(name, at)?;
        Some((at, i))
    }

    // Keep the runtime condition. Each arm establishes a concrete target
    // before the immediately following virtual call. No pointer is guessed
    // for an unbound path or for a later scan.
    fn branch(&self, start: usize, out: &mut String) -> Option<usize> {
        let d = self.d;
        let then = start + 1;
        if d.key(then + 1) != "THEN" || !self.reference(then + 2) {
            return None;
        }
        let variable = then + 2;
        let (left, mut i) = self.binding(variable)?;
        d.require(&mut i, "ELSE")?;
        if d.key(i) != d.key(variable) {
            return None;
        }
        let (right, mut i) = self.binding(i)?;
        d.require(&mut i, "END_IF")?;
        d.require(&mut i, ";")?;
        let place = d.name(&mut i)?;
        d.require(&mut i, ":=")?;
        d.require(&mut i, d.key(variable))?;
        d.require(&mut i, "^")?;
        d.require(&mut i, ".")?;
        let method = d.name(&mut i)?;
        self.classes[self.receiver(variable)?]
            .by_name
            .get(d.key(method))?;
        out.push_str(&format!(
            "{} := 1; IF {} THEN\n",
            flag(self.locals[d.key(variable)]),
            d.text[then]
        ));
        self.call(left, method, Some(place), out)?;
        out.push_str("ELSE\n");
        let end = self.call(right, method, Some(place), out)?;
        out.push_str("END_IF;\n");
        Some(end)
    }

    fn main(&self, mut i: usize, declarations: &mut String, out: &mut String) -> Option<()> {
        let d = self.d;
        // A read before the first assignment could see a binding retained
        // by an earlier scan. Only a slot never assigned is known null.
        let assigned_names: HashSet<_> = d
            .keys
            .windows(2)
            .filter(|w| w[1] == ":=")
            .map(|w| w[0].as_str())
            .collect();
        let mut references: HashMap<&str, Binding> = HashMap::new();
        let mut checked = HashSet::new();
        let mut depth = 0usize;
        while i + 1 < d.keys.len() {
            if out.len() > MAX_DOCUMENT {
                return None;
            }
            let key = d.key(i);
            if depth == 0 && key == "IF" && d.key(i + 2) == "THEN" && self.is_interface(i + 3) {
                let (binding, next) = self.choice(i, out)?;
                references.insert(d.key(i + 3), binding);
                i = next;
                continue;
            }
            if depth == 0
                && key == "IF"
                && d.key(i + 2) == "THEN"
                && self.reference(i + 3)
                && d.key(i + 5) == "REF"
            {
                references.remove(d.key(i + 3));
                i = self.branch(i, out)?;
                continue;
            }
            if d.key(i + 1) == "("
                && let Some(class) = self.receiver(i).map(|id| &self.classes[id])
                && class.fields.iter().any(|f| f.reference)
            {
                i = self.indirect_call(class, i, &references, out)?;
                checked.insert(class.name);
                continue;
            }
            let assigned = d.key(i + 1) == ":=";
            if assigned
                && self.reference(i + 2)
                && d.key(i + 3) == "^"
                && d.key(i + 4) == ";"
                && !assigned_names.contains(d.key(i + 2))
            {
                let ty = self.locals[d.key(i + 2)].ty;
                source::scalar(d.key(ty))?;
                self.writable(i, ty)?;
                out.push_str("OIP_FN_NULL_REF();\n");
                i += 5;
                continue;
            }
            let compound =
                assigned && d.key(i + 2) == key && matches!(d.key(i + 3), "+" | "-" | "*");
            let receiver = if compound { i + 4 } else { i + 2 };
            if assigned
                && self.is_interface(receiver)
                && d.key(receiver + 1) == "."
                && d.key(receiver + 3) == "("
            {
                let variable = self.locals.get(key)?;
                let next = if let Some(binding) = references.get(d.key(receiver)) {
                    if compound {
                        out.push_str(&format!("{} := {};\n", slot(variable), d.text[i]));
                    }
                    self.dispatch(receiver, *binding, receiver + 2, i, out)?
                } else if !assigned_names.contains(d.key(receiver)) {
                    self.call(receiver, receiver + 2, Some(i), out)?
                } else {
                    return None;
                };
                if compound {
                    out.push_str(&format!(
                        "{} := {} {} {};\n",
                        d.text[i],
                        slot(variable),
                        d.text[i + 3],
                        d.text[i]
                    ));
                }
                i = next;
                continue;
            }
            let target = if assigned { i + 2 } else { i };
            let indirect = d.key(target + 1) == "^";
            let dot = target + 1 + usize::from(indirect);
            if d.key(dot) == "." && d.key(dot + 2) == "(" {
                if i > 0
                    && !matches!(
                        d.key(i - 1),
                        "END_VAR" | ";" | "THEN" | "ELSE" | "DO" | "END_IF"
                    )
                {
                    return None;
                }
                if !indirect && self.is_interface(target) {
                    let place = assigned.then_some(i)?;
                    i = self.dispatch(
                        target,
                        *references.get(d.key(target))?,
                        dot + 1,
                        place,
                        out,
                    )?;
                    continue;
                }
                let receiver = if indirect {
                    self.classes[self.receiver(target)?]
                        .by_name
                        .get(d.key(dot + 1))?;
                    references.get(d.key(target))?.direct()?
                } else {
                    if self.reference(target) {
                        return None;
                    }
                    target
                };
                if assigned
                    && !indirect
                    && d.keys[dot + 3..]
                        .iter()
                        .take_while(|k| k.as_str() != ";")
                        .any(|k| k == ".")
                {
                    i = self.expression(i, declarations, out)?;
                } else {
                    i = self.call(receiver, dot + 1, assigned.then_some(i), out)?;
                }
                continue;
            }
            if self.reference(i) {
                let variable = self.locals[key];
                if matches!(d.key(i + 1), "=" | "<>")
                    && (d.key(i + 2) == "NULL" || self.is_interface(i) && d.key(i + 2) == "0")
                {
                    out.push_str(&format!("{} {} 0 ", flag(variable), d.key(i + 1)));
                    i += 3;
                    continue;
                }
                if assigned {
                    if i > 0 && !matches!(d.key(i - 1), "END_VAR" | ";" | "THEN" | "ELSE") {
                        return None;
                    }
                    if d.key(i + 2) == "NULL" && d.key(i + 3) == ";" {
                        out.push_str(&format!("{} := 0;\n", flag(variable)));
                        if let Some(prior) = references.get_mut(key) {
                            prior.nullable = true;
                        }
                        i += 4;
                    } else if self.reference(i + 2) && d.key(i + 3) == ";" {
                        let mut rhs = *references.get(d.key(i + 2))?;
                        if d.key(variable.ty) != d.key(self.locals[d.key(i + 2)].ty) {
                            return None;
                        }
                        if depth != 0 {
                            let old = references.get(key)?;
                            if old.first != rhs.first || old.second != rhs.second {
                                return None;
                            }
                            rhs.nullable |= old.nullable;
                        }
                        out.push_str(&format!(
                            "{} := {};\n",
                            flag(variable),
                            flag(self.locals[d.key(i + 2)])
                        ));
                        references.insert(key, rhs);
                        i += 4;
                    } else {
                        if depth != 0 {
                            return None;
                        }
                        let (target, next) = if self.is_interface(i) && d.key(i + 3) == ";" {
                            self.target(i, i + 2)?;
                            (i + 2, i + 4)
                        } else {
                            self.binding(i)?
                        };
                        out.push_str(&format!("{} := 1;\n", flag(variable)));
                        references.insert(
                            key,
                            Binding {
                                first: target,
                                second: None,
                                nullable: false,
                            },
                        );
                        i = next;
                    }
                    continue;
                }
                if d.key(i + 1) != "^" {
                    return None;
                }
                let at = references.get(key)?.direct()?;
                out.push_str(&d.text[at]);
                out.push(' ');
                i += 2;
                continue;
            }
            match key {
                "IF" | "FOR" | "WHILE" | "CASE" | "REPEAT" => depth += 1,
                "END_IF" | "END_FOR" | "END_WHILE" | "END_CASE" | "END_REPEAT" => {
                    depth = depth.checked_sub(1)?
                }
                _ => (),
            }
            out.push_str(&d.text[i]);
            out.push(' ');
            i += 1;
        }
        // This body's type checks are performed in the caller. Never drop
        // an unused definition whose reference binding was never checked.
        if self
            .classes
            .iter()
            .any(|class| class.fields.iter().any(|f| f.reference) && !checked.contains(&class.name))
        {
            return None;
        }
        (depth == 0).then_some(())
    }
}

pub(crate) fn lower(src: &str) -> Option<(String, Vec<String>)> {
    let mut d = Tokens::read(src)?;
    let moved = if hierarchy::types_first(&mut d)? {
        d.text.join(" ")
    } else {
        String::new()
    };
    let src = if moved.is_empty() { src } else { &moved };
    if d.keys
        .iter()
        .any(|k| matches!(k.as_str(), "EXTENDS" | "IMPLEMENTS"))
    {
        hierarchy::order(&mut d)?;
    }
    if d.keys.iter().any(|k| k.starts_with("OIP_OB_")) {
        return None;
    }
    if d.keys
        .iter()
        .any(|k| k.starts_with("OIP_CONST_") || k == "CONFIGURATION")
    {
        return handles::expand(&d);
    }
    if d.keys.iter().any(|k| k == "REF_TO")
        && let Some(result) = crate::function_source::read_refs(src)
    {
        return Some(result);
    }
    if d.key(0) == "TYPE" {
        if d.keys.iter().any(|k| k == "METHOD") {
            return records::methods(&d).or_else(|| handles::expand(&d));
        }
        return addresses::expand(&d).or_else(|| handles::expand(&d));
    }
    if d.keys
        .iter()
        .any(|k| matches!(k.as_str(), "FUNCTION" | "CLASS" | "TYPE"))
    {
        return handles::expand(&d);
    }
    if let Some(text) = lower_tokens(d) {
        return Some((text, Vec::new()));
    }
    let mut d = Tokens::read(src)?;
    if d.keys
        .iter()
        .any(|k| matches!(k.as_str(), "EXTENDS" | "IMPLEMENTS"))
    {
        hierarchy::order(&mut d)?;
    }
    handles::expand(&d)
}

// Data-only libraries can declare records containing blocks defined later.
// Validate all storage, including uninstantiated types, before accepting one.
pub(crate) fn storage_library(src: &str) -> Option<(String, Vec<String>)> {
    let d = Tokens::read(src)?;
    if d.key(0) != "TYPE" || !d.keys.iter().any(|k| k == "FUNCTION_BLOCK") {
        return None;
    }
    let mut i = 0;
    while i + 1 < d.text.len() {
        if d.take(&mut i, "TYPE") {
            d.until(&mut i, "END_TYPE")?;
        } else if d.take(&mut i, "FUNCTION_BLOCK") {
            d.name(&mut i)?;
            while d.take(&mut i, "VAR") {
                d.until(&mut i, "END_VAR")?;
            }
            d.require(&mut i, "END_FUNCTION_BLOCK")?;
            d.take(&mut i, ";");
        } else {
            return None;
        }
    }
    if d.keys.iter().any(|k| k == ":=") {
        return None;
    }
    handles::expand(&d)
}

fn expand(src: &str) -> Option<String> {
    let d = Tokens::read(src)?;
    lower_tokens(d)
}
fn lower_tokens(d: Tokens) -> Option<String> {
    if d.keys.windows(2).any(|k| k[0] == "THIS" && k[1] != ".") {
        return None;
    }
    let d = d.reference_array()?;
    let mut p = Program {
        d: &d,
        classes: Vec::new(),
        by_name: HashMap::new(),
        methods: Vec::new(),
        locals: HashMap::new(),
    };
    let mut i = 0;
    // A global section belongs to the enclosing program, outside every
    // block. Preserve it for normal declaration checking and allocation.
    while d.take(&mut i, "VAR_GLOBAL") {
        d.until(&mut i, "END_VAR")?;
    }
    let mut out = d.text[..i].join(" ");
    if i != 0 {
        out.push('\n');
    }
    while matches!(d.key(i), "FUNCTION_BLOCK" | "INTERFACE") {
        let interface = d.key(i) == "INTERFACE";
        i += 1;
        p.class(&mut i, interface)?;
    }
    for (id, class) in p.classes.iter().enumerate() {
        if class.abstracted
            && !class.interface
            && !p.classes.iter().any(|other| other.parent == Some(id))
        {
            return None;
        }
    }
    for id in 0..p.classes.len() {
        p.emit_class(id, &mut out)?;
    }
    if d.take(&mut i, "PROGRAM") {
        let name = d.name(&mut i)?;
        out.push_str(&format!("PROGRAM {}\n", d.text[name]));
    }
    let fields = p.fields(&mut i, false, true)?;
    for f in fields {
        f.write(&d, &mut out)?;
        if out.len() > MAX_DOCUMENT {
            return None;
        }
        p.locals.insert(d.key(f.name), f);
    }
    for class in p.classes.iter().filter(|c| c.interface) {
        for &id in &class.methods {
            for f in &p.methods[id].signature {
                if f.mode != Input {
                    return None;
                }
                out.push_str(&format!("VAR {} : {}; END_VAR\n", slot(f), d.text[f.ty]));
            }
        }
    }
    let mut temps = HashSet::new();
    for k in i..d.text.len() {
        if d.key(k + 1) == ":="
            && d.key(k) == d.key(k + 2)
            && matches!(d.key(k + 3), "+" | "-" | "*")
            && p.is_interface(k + 4)
            && d.key(k + 5) == "."
            && let Some(f) = p.locals.get(d.key(k))
            && temps.insert(f.name)
        {
            out.push_str(&format!("VAR {} : {}; END_VAR\n", slot(f), d.text[f.ty]));
        }
    }
    let mut body = String::new();
    p.main(i, &mut out, &mut body)?;
    out.push_str(&body);
    (out.len() <= MAX_DOCUMENT).then_some(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn global_sections_keep_aliases_and_null_faults_in_the_same_program() {
        let source="VAR_GLOBAL external_flag:BOOL; END_VAR VAR value:INT; refs:ARRAY[1..2] OF REF_TO INT; END_VAR
            refs[1]:=REF(value); refs[2]:=refs[1]; refs[2]^:=refs[1]^+1;";
        let compile =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        let image = compile(source).unwrap();
        assert_eq!(image.globals.fields[0].name, "external_flag");
        assert!(compile(&source.replace("REF(value)", "REF(external_flag)")).is_none());
        assert!(
            compile("VAR_GLOBAL f:BOOL; END_VAR VAR r:REF_TO INT;x:INT; END_VAR x:=r^;").is_some()
        );
    }
    use super::*;
    fn compile(src: &str) -> (crate::Image, String) {
        let text = expand(src).unwrap_or_else(|| panic!("method lowering failed for {src}"));
        let image = crate::Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap_or_else(|| panic!("emission failed for {text}"));
        (image, text)
    }

    #[test]
    fn method_frames_reset_and_transfer_outputs_and_inouts() {
        let (image, text) = compile(
            "FUNCTION_BLOCK Acc
            VAR n:INT; END_VAR METHOD Put:INT VAR_INPUT v:INT; END_VAR
            VAR_OUTPUT twice:INT; END_VAR VAR_IN_OUT tally:INT; END_VAR VAR calls:INT; END_VAR
            calls:=calls+1; n:=n+v; twice:=2*v; tally:=tally+calls; Put:=n; END_METHOD
            METHOD Half:INT VAR_INPUT v:INT; END_VAR Half:=v/2; END_METHOD
            METHOD Reset n:=0; END_METHOD END_FUNCTION_BLOCK
            VAR_INPUT clear:BOOL; END_VAR VAR a:Acc; r1,r2,w,tl,h:INT; END_VAR
            IF clear THEN a.Reset(); END_IF; r1:=a.Put(v:=3, twice=>w,tally:=tl);
            r2:=a.Put(v:=4,tally:=tl); h:=a.Half(r2);",
        );
        assert_eq!(image.blocks.len(), 1);
        assert_eq!(image.blocks[0].fields[0].name, "n");
        assert_eq!(text.matches("=> tl").count(), 2);
        assert_eq!(text.matches("=> w").count(), 1);
    }

    #[test]
    fn calls_preserve_result_order_and_reset_omitted_inputs() {
        let (_, text) = compile(
            "FUNCTION_BLOCK Acc VAR n:INT; END_VAR
            METHOD AddValue:INT VAR_INPUT step:INT:=5; END_VAR
            n:=n+step; AddValue:=n; END_METHOD END_FUNCTION_BLOCK
            VAR a:Acc; x:INT; END_VAR a.AddValue(step:=1); x:=a.AddValue(2)+a.AddValue();",
        );
        assert!(text.contains(":= 5"));
        assert_eq!(text.matches("=> OIP_FN_OBJ_TEMP").count(), 2);
        assert_eq!(text.matches("a(OIP_FN_OBJ_SELECT").count(), 3);
    }

    #[test]
    fn this_bypasses_method_locals_and_keeps_timer_state_on_the_receiver() {
        let (_, text) = compile(
            "FUNCTION_BLOCK M VAR k:INT:=100; END_VAR
            METHOD Peek:INT Peek:=k; END_METHOD
            METHOD Bump:INT VAR k:INT:=7; END_VAR
            THIS.k:=THIS.k+1; Bump:=Peek()+THIS.Peek()+k; END_METHOD END_FUNCTION_BLOCK
            VAR m:M; r:INT; END_VAR r:=m.Bump();",
        );
        assert!(text.contains("k := k + 1"));
        let (_, text) = compile(
            "FUNCTION_BLOCK Gate VAR_INPUT go:BOOL; END_VAR
            VAR_OUTPUT open:BOOL; END_VAR VAR t:TON; END_VAR
            METHOD Tick t(IN:=go, PT:=T#300ms); open:=t.Q; END_METHOD
            Tick(); END_FUNCTION_BLOCK VAR g:Gate; o:BOOL; END_VAR g(go:=TRUE,open=>o);",
        );
        assert_eq!(text.matches("t : TON").count(), 1);
        assert!(
            expand("FUNCTION_BLOCK M METHOD Go:INT Go:=THIS.bad; END_METHOD END_FUNCTION_BLOCK")
                .is_none()
        );
        assert!(
            expand(
                "FUNCTION_BLOCK M METHOD Tick VAR timer:TON; END_VAR END_METHOD END_FUNCTION_BLOCK"
            )
            .is_none()
        );
    }

    #[test]
    fn inherited_method_dispatch_and_explicit_parent_body() {
        let (image, _) = compile(
            "FUNCTION_BLOCK Counter
            VAR_INPUT en:BOOL; END_VAR VAR_OUTPUT cnt:INT; END_VAR
            METHOD Gain:INT Gain:=1; END_METHOD
            METHOD Bump:INT cnt:=cnt+Gain(); Bump:=cnt; END_METHOD
            IF en THEN cnt:=cnt+1; END_IF; END_FUNCTION_BLOCK
            FUNCTION_BLOCK Fast EXTENDS Counter VAR_OUTPUT twice:INT; END_VAR
            METHOD Gain:INT Gain:=SUPER^.Gain()+9; END_METHOD
            SUPER^(); twice:=cnt*2; END_FUNCTION_BLOCK
            FUNCTION_BLOCK Quiet EXTENDS Counter END_FUNCTION_BLOCK
            VAR c:Counter; f:Fast; q:Quiet; x,y:INT; END_VAR
            c(en:=TRUE); f(en:=TRUE); q(en:=TRUE); x:=c.Bump(); y:=f.Bump();",
        );
        assert_eq!(image.blocks.len(), 3);
        assert_eq!(image.blocks[1].fields[1].name, "cnt");
    }

    #[test]
    fn abstract_dispatch_uses_the_concrete_receiver() {
        let (image, _) = compile(
            "FUNCTION_BLOCK ABSTRACT Shape METHOD ABSTRACT Area:REAL END_METHOD
            METHOD Twice:REAL Twice:=2.0*Area(); END_METHOD END_FUNCTION_BLOCK
            FUNCTION_BLOCK FINAL Square EXTENDS Shape VAR_INPUT side:REAL; END_VAR
            METHOD OVERRIDE Area:REAL Area:=side*side; END_METHOD END_FUNCTION_BLOCK
            VAR sq:Square; a:REAL; END_VAR sq(side:=3.0); a:=sq.Twice();",
        );
        assert_eq!(image.blocks.len(), 1);
        assert_eq!(image.blocks[0].name, "Square");
    }

    #[test]
    fn local_aliases_require_a_binding_on_every_incoming_path() {
        compile(
            "VAR a:INT; r1,r2:REF_TO INT; x:INT; END_VAR
            r1:=REF(a); r2:=r1; r2^:=r2^+1; x:=r1^;",
        );
        compile("FUNCTION_BLOCK Base METHOD Gain:INT Gain:=1; END_METHOD END_FUNCTION_BLOCK
            FUNCTION_BLOCK Child EXTENDS Base METHOD Gain:INT Gain:=3; END_METHOD END_FUNCTION_BLOCK
            VAR_INPUT useChild:BOOL; END_VAR VAR c:Child; plain:Base; drive:REF_TO Base; g:INT; END_VAR
            IF useChild THEN drive:=REF(c); ELSE drive:=REF(plain); END_IF; g:=drive^.Gain();");
    }

    #[test]
    fn nullable_reference_input_is_checked_before_writing() {
        let (image,_) = compile("FUNCTION_BLOCK Bump
            VAR_INPUT target:REF_TO INT; END_VAR VAR_OUTPUT seen:BOOL; END_VAR
            seen:=target<>NULL; IF seen THEN target^:=target^+10; END_IF; END_FUNCTION_BLOCK
            VAR_INPUT clear:BOOL; END_VAR VAR a:INT:=1; r1,r2:REF_TO INT; bump:Bump; has1,has2,hit:BOOL; END_VAR
            r1:=REF(a); r2:=r1; r2^:=r2^+1;
            IF clear THEN r1:=NULL; END_IF; IF r1=NULL THEN r2:=r1; END_IF;
            has1:=r1<>NULL; has2:=r2<>NULL; bump(target:=r2,seen=>hit);");
        assert_eq!(image.blocks.len(), 1);
        assert!(expand("VAR a:INT; r:REF_TO INT; END_VAR r:=REF(a); r:=NULL; r^:=5;").is_none());
    }

    #[test]
    fn interface_selection_and_method_forwarding() {
        let (image,_) = compile("INTERFACE IDrive METHOD Travel:INT VAR_INPUT dist:INT; END_VAR END_METHOD END_INTERFACE
            FUNCTION_BLOCK Belt IMPLEMENTS IDrive VAR p:INT; END_VAR
            METHOD Travel:INT VAR_INPUT dist:INT; END_VAR p:=p+dist; Travel:=p; END_METHOD END_FUNCTION_BLOCK
            FUNCTION_BLOCK Lift IMPLEMENTS IDrive VAR h:INT; END_VAR
            METHOD Travel:INT VAR_INPUT dist:INT; END_VAR h:=h+10*dist; Travel:=h; END_METHOD END_FUNCTION_BLOCK
            FUNCTION_BLOCK Mover VAR_INPUT drive:IDrive; END_VAR VAR_OUTPUT pos:INT; END_VAR
            IF drive<>0 THEN pos:=drive.Travel(dist:=1); END_IF; END_FUNCTION_BLOCK
            VAR_INPUT useLift:BOOL; END_VAR VAR belt:Belt; lift:Lift; d:IDrive; mv:Mover; none:BOOL; res,place:INT; END_VAR
            none:=d=0; IF useLift THEN d:=lift; ELSE d:=belt; END_IF;
            res:=d.Travel(dist:=2); mv(drive:=d,pos=>place);");
        assert_eq!(image.blocks.len(), 3);
    }

    #[test]
    fn member_results_transfer_once_through_nested_calls() {
        let src="TYPE Pkg:STRUCT id:INT;dest:INT;END_STRUCT;END_TYPE
            FUNCTION_BLOCK Sorter VAR n:INT; END_VAR
            METHOD Make:Pkg VAR_INPUT id:INT; END_VAR n:=n+1; Make.id:=id; Make.dest:=n; END_METHOD
            METHOD Weigh:INT VAR_INPUT p:Pkg; END_VAR Weigh:=p.id*10+p.dest; END_METHOD END_FUNCTION_BLOCK
            VAR srt:Sorter; box:Pkg; id,dest,w:INT; END_VAR
            box:=srt.Make(id:=7); id:=box.id; dest:=box.dest; w:=srt.Weigh(p:=srt.Make(id:=3));";
        let (out, names) = lower(src).expect("lowering method record results");
        assert!(names.contains(&"box.dest".into()));
        assert!(
            crate::Compiler::default()
                .compile(&src.encode_utf16().collect::<Vec<_>>())
                .is_some(),
            "{out}"
        );
        assert!(lower(&src.replace("id:=3)", "id:=3,)")).is_none());
        assert!(lower(&src.replace("VAR n:INT", "VAR Make,n:INT")).is_none());
        assert!(lower(&src.replace("srt:Sorter", "OIP_OB_TEMP_0:INT; srt:Sorter")).is_none());
    }
    #[test]
    fn null_targets_keep_their_scan_fault() {
        let (_, text) = compile("VAR r:REF_TO INT; x:INT; END_VAR x:=r^;");
        assert!(text.contains("OIP_FN_NULL_REF();"));
        let (_, text) = compile(
            "INTERFACE IFn METHOD PUBLIC Apply:INT
            VAR_INPUT n:INT; END_VAR END_METHOD END_INTERFACE
            VAR f:IFn; x:INT; END_VAR x:=f.Apply(n:=2);",
        );
        assert!(text.contains("OIP_FN_NULL_INTERFACE();"));
        for src in [
            "VAR x:INT; END_VAR OIP_FN_NULL_REF();",
            "VAR OIP_FN_NULL_INTERFACE:REF_TO INT; END_VAR",
        ] {
            assert!(expand(src).is_none());
        }
    }

    #[test]
    fn indexed_reference_aliases_and_interface_calls() {
        compile(
            "VAR a:INT; refs:ARRAY[1..3] OF REF_TO INT; END_VAR
            refs[1]:=REF(a); refs[2]:=refs[1]; refs[2]^:=refs[1]^+1;",
        );
        let (_,text)=compile("INTERFACE IFn METHOD PUBLIC Accumulate:INT VAR_INPUT n:INT; END_VAR END_METHOD END_INTERFACE
            FUNCTION_BLOCK Acc IMPLEMENTS IFn VAR count:INT; END_VAR
            METHOD PUBLIC Accumulate:INT VAR_INPUT n:INT; END_VAR count:=count+n; Accumulate:=count; END_METHOD END_FUNCTION_BLOCK
            VAR targets:ARRAY[0..2] OF IFn; a,b:Acc; i:INT; total:INT; END_VAR
            targets[0]:=a; targets[2]:=b; total:=0;
            FOR i:=0 TO 2 DO
                IF targets[i]<>0 THEN total:=total+targets[i].Accumulate(n:=i+1); END_IF;
            END_FOR;");
        assert_eq!(text.matches("OIP_FN_NULL_INTERFACE();").count(), 1);
    }

    #[test]
    fn method_names_do_not_shadow_standard_functions() {
        for src in [
            "FUNCTION_BLOCK M METHOD Add:INT Add:=1; END_METHOD END_FUNCTION_BLOCK
             VAR obj:M; v:INT; END_VAR v:=obj.Add();",
            "INTERFACE I METHOD PUBLIC mOvE:INT END_METHOD END_INTERFACE
             FUNCTION_BLOCK B IMPLEMENTS I METHOD PUBLIC mOvE:INT mOvE:=1; END_METHOD END_FUNCTION_BLOCK
             VAR obj:B; v:INT; END_VAR v:=obj.mOvE();",
            "CLASS C METHOD LeN:INT LeN:=1; END_METHOD END_CLASS
             VAR obj:C; v:INT; END_VAR v:=obj.LeN();",
        ] {
            assert!(crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>()).is_none(), "{src}");
        }
    }

    #[test]
    fn unsupported_dispatch_does_not_silently_run_another_method() {
        for src in [
            "FUNCTION_BLOCK B METHOD Scale:INT VAR_INPUT x:INT; END_VAR Scale:=x; END_METHOD END_FUNCTION_BLOCK
             FUNCTION_BLOCK D EXTENDS B METHOD Scale:INT VAR_INPUT x:DINT; END_VAR Scale:=1; END_METHOD END_FUNCTION_BLOCK",
            "FUNCTION_BLOCK ABSTRACT Shape METHOD ABSTRACT Area:REAL END_METHOD END_FUNCTION_BLOCK VAR s:Shape; END_VAR",
            "FUNCTION_BLOCK FINAL B END_FUNCTION_BLOCK FUNCTION_BLOCK D EXTENDS B END_FUNCTION_BLOCK",
            "FUNCTION_BLOCK B METHOD M:INT M:=M(); END_METHOD END_FUNCTION_BLOCK",
            "FUNCTION_BLOCK B METHOD M:INT M:=1; END_METHOD END_FUNCTION_BLOCK VAR b:B; x:INT; END_VAR x:=b.M(1);",
            "VAR r:REF_TO INT; x:DINT; END_VAR r:=REF(x);",
            "VAR r:REF_TO INT; x:INT; END_VAR IF TRUE THEN r:=REF(x); END_IF; x:=r^;",
            "VAR OIP_FN_OBJ_SELECT:INT; END_VAR",
        ]{assert!(expand(src).is_none(),"{src}");}
    }
}
