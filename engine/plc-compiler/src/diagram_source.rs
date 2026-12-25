//! Lower a whole LADDER section to the same ST compiler as a text POU.
//! Keep the scan's temporary variables in source order for online edits.
use crate::{Scalar, lexer, standard_records};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

type Symbols = HashMap<String, String>;

pub(crate) fn tokens(text: &str) -> Option<Vec<Token>> {
    let source: Vec<_> = text.encode_utf16().collect();
    let mut words = Vec::new();
    lexer::lex(&source, &mut words);
    let mut tokens = Vec::new();
    for t in words.as_chunks::<{ lexer::STRIDE }>().0 {
        match t[0] {
            lexer::IDENT | lexer::KW | lexer::NUM | lexer::OP | lexer::QUALIFIED | lexer::STR => {}
            lexer::EOF => continue,
            _ => return None,
        }
        let mut value = String::from_utf16(source.get(t[1] as usize..t[2] as usize)?).ok()?;
        if t[0] != lexer::STR {
            if !value.is_ascii() {
                return None;
            }
            value.make_ascii_uppercase();
        }
        tokens.push(Token {
            kind: t[0],
            offset: t[1],
            value,
        });
    }
    Some(tokens)
}

pub fn ladder(
    text: &str,
    instances: &Symbols,
    origins: &mut Vec<(u32, u32)>,
) -> Option<(String, String)> {
    let mut tokens = tokens(text)?;
    let names = tokens
        .iter()
        .filter(|t| t.kind == lexer::IDENT && t.value.starts_with("LD_"))
        .map(|t| t.value.clone())
        .collect();
    let mut ld = Ladder {
        instances,
        names,
        links: Vec::new(),
        counts: HashMap::new(),
        st: String::new(),
        decls: String::new(),
        expanded: 0,
    };
    // Branches and named pins can change the order of indexed operands.
    // Give each occurrence a distinct name until the final ST is assembled.
    let mut indexed = HashMap::new();
    for i in 1..tokens.len() {
        if tokens[i].value == "[" && tokens[i - 1].kind == lexer::IDENT {
            let root = &mut tokens[i - 1];
            let id = ld.fresh("I");
            indexed.insert(
                id.clone(),
                (std::mem::replace(&mut root.value, id), root.offset),
            );
        }
    }
    let mut parser = Parser { tokens: &tokens };
    let mut labels = HashMap::new();
    let mut jumps = HashMap::new();
    let mut rungs = Vec::new();
    let mut flags = Vec::new();
    let mut flag_decls = String::new();
    while !parser.tokens.is_empty() {
        let labeled = parser.tokens.get(1).is_some_and(|t| t.value == ":");
        if labeled {
            let label = parser.ident()?;
            parser.expect(":")?;
            if labels.insert(label, rungs.len()).is_some() {
                return None;
            }
        }
        let elements = parser.series(0)?;
        let exit = parser.take("RETURN");
        let jump = if parser.tokens.first()?.value == ">" {
            if parser.tokens.get(1)?.offset != parser.tokens[0].offset + 1 {
                return None;
            }
            parser.expect(">")?;
            parser.expect(">")?;
            let label = parser.ident()?;
            jumps.entry(label.clone()).or_insert_with(|| {
                let name = ld.fresh("J");
                writeln!(flag_decls, "{name} : BOOL;").unwrap();
                flags.push(name.clone());
                name
            });
            Some(label)
        } else {
            None
        };
        parser.expect(";")?;
        let start = ld.st.len();
        ld.links.push(Link::rail());
        ld.series(&elements, exit || jump.is_some())?;
        let link = ld.links.pop()?;
        if exit {
            ld.guarded(&link.expr, "RETURN;");
        } else if let Some(target) = &jump {
            writeln!(ld.st, "{} := {};", jumps[target], link.expr).unwrap();
        }
        rungs.push(Rung {
            labeled,
            jump,
            body: start..ld.st.len(),
        });
        if ld.st.len() > MAX_ST {
            return None;
        }
    }
    if !flags.is_empty() {
        let mut schedule = vec![1];
        let mut targets = HashMap::new();
        for rung in &rungs {
            let target = if let Some(label) = &rung.jump {
                let to = labels.get(label)? + 1;
                targets.insert(to as u32, jumps[label].as_str());
                to as u32
            } else {
                0
            };
            schedule.extend([target, u32::from(rung.labeled)]);
        }
        let plan = crate::ladder::lower(&schedule);
        let body = std::mem::take(&mut ld.st);
        for flag in flags {
            writeln!(ld.st, "{flag} := FALSE;").unwrap();
        }
        if *plan.first()? == 0 {
            let mut cursor = 1;
            for rung in rungs {
                let count = plan[cursor] as usize;
                cursor += 1;
                let st = &body[rung.body];
                if count == 0 || st.is_empty() {
                    ld.st.push_str(st);
                } else {
                    let active: Vec<_> = plan[cursor..cursor + count]
                        .iter()
                        .map(|t| targets[t])
                        .collect();
                    writeln!(ld.st, "IF NOT ({}) THEN\n{st}END_IF;", active.join(" OR ")).unwrap();
                }
                cursor += count;
                if ld.st.len() > MAX_ST {
                    return None;
                }
            }
        } else {
            // A backward jump runs one straight-line group per iteration.
            // Use the same watchdog as a loop written in ST.
            let pc = ld.fresh("PC");
            writeln!(flag_decls, "{pc} : DINT;").unwrap();
            writeln!(
                ld.st,
                "{pc} := 0; WHILE {pc} < {} DO CASE {pc} OF",
                rungs.len()
            )
            .unwrap();
            for (n, rung) in rungs.into_iter().enumerate() {
                if n == 0 || plan[n] != 0 {
                    writeln!(ld.st, "{n}:").unwrap();
                }
                ld.st.push_str(&body[rung.body]);
                let next = n + 1;
                if let Some(target) = &rung.jump {
                    writeln!(
                        ld.st,
                        "IF {} THEN {pc} := {}; ELSE {pc} := {next}; END_IF;",
                        jumps[target], labels[target]
                    )
                    .unwrap();
                } else if plan[next] != 0 {
                    writeln!(ld.st, "{pc} := {next};").unwrap();
                }
            }
            ld.st.push_str("END_CASE; END_WHILE;\n");
        }
        ld.decls = format!("VAR\n{flag_decls}{}", ld.decls.trim_start_matches("VAR\n"));
    }
    if !ld.decls.is_empty() {
        ld.decls.push_str("END_VAR\n");
    }
    if !indexed.is_empty() {
        let mut restored = String::with_capacity(ld.st.len());
        let mut cursor = 0;
        // Ladder operands contain only ASCII tokens. Offsets remain UTF-16
        // positions in the original source, including any skipped comments.
        if !ld.st.is_ascii() {
            return None;
        }
        for token in self::tokens(&ld.st)? {
            if let Some((name, source)) = indexed.get(&token.value) {
                restored.push_str(ld.st.get(cursor..token.offset as usize)?);
                origins.push((restored.len() as u32, *source));
                restored.push_str(name);
                cursor = token.offset as usize + token.value.len();
            }
        }
        restored.push_str(ld.st.get(cursor..)?);
        if restored.len() > MAX_ST {
            return None;
        }
        ld.st = restored;
    }
    Some((ld.decls, ld.st))
}

pub(crate) struct Token {
    pub kind: u32,
    offset: u32,
    pub value: String,
}

struct Rung {
    labeled: bool,
    jump: Option<String>,
    body: std::ops::Range<usize>,
}

struct Parser<'a> {
    tokens: &'a [Token],
}

enum Element {
    Contact(String, String),
    Coil(String, String),
    Branch(Vec<Vec<Element>>),
    Box(String, Vec<Pin>),
}

struct Pin {
    name: String,
    op: &'static str,
    value: String,
}

impl<'a> Parser<'a> {
    fn next(&mut self) -> Option<String> {
        let (t, rest) = self.tokens.split_first()?;
        self.tokens = rest;
        Some(t.value.clone())
    }

    fn take(&mut self, word: &str) -> bool {
        if self.tokens.first().is_some_and(|t| t.value == word) {
            self.tokens = &self.tokens[1..];
            return true;
        }
        false
    }

    fn expect(&mut self, word: &str) -> Option<()> {
        self.take(word).then_some(())
    }

    fn ident(&mut self) -> Option<String> {
        (self.tokens.first()?.kind == lexer::IDENT).then_some(())?;
        self.next()
    }

    fn place(&mut self) -> Option<String> {
        let mut root = self.ident()?;
        loop {
            if self.take("^") {
                root.push('^');
            } else if self.take(".") {
                root.push('.');
                root.push_str(&self.ident()?);
            } else if self.take("[") {
                root.push('[');
                root.push_str(&self.expression("]")?.join(" "));
                self.expect("]")?;
                root.push(']');
            } else {
                break;
            }
        }
        Some(root)
    }

    fn series(&mut self, depth: usize) -> Option<Vec<Element>> {
        if depth > 32 {
            return None;
        }
        let mut out = Vec::new();
        loop {
            let word = self.tokens.first()?.value.as_str();
            out.push(match word {
                ";" | "RETURN" | ">" | "," | "]" => break,
                "[" => {
                    self.next()?;
                    let mut paths = vec![self.series(depth + 1)?];
                    self.expect(",")?;
                    loop {
                        paths.push(self.series(depth + 1)?);
                        if self.take("]") {
                            break;
                        }
                        self.expect(",")?;
                    }
                    Element::Branch(paths)
                }
                "|" | "(" => {
                    let contact = self.take("|");
                    if !contact {
                        self.expect("(")?;
                    }
                    let mode = self.tokens.first()?.value.as_str();
                    let modifier =
                        matches!(mode, "P" | "N") || !contact && matches!(mode, "S" | "R");
                    let mode =
                        if mode == "/" || modifier && self.tokens.get(1)?.kind == lexer::IDENT {
                            self.next()?
                        } else {
                            String::new()
                        };
                    let place = self.place()?;
                    if contact {
                        self.expect("|")?;
                        Element::Contact(mode, place)
                    } else {
                        self.expect(")")?;
                        Element::Coil(mode, place)
                    }
                }
                _ => {
                    let name = if matches!(word, "AND" | "OR" | "XOR" | "NOT" | "MOD") {
                        self.next()?
                    } else {
                        self.ident()?
                    };
                    self.expect("(")?;
                    let mut pins = Vec::new();
                    while !self.take(")") {
                        let name = self.ident()?;
                        let (op, value) = if self.take(":=") {
                            (":=", self.value()?)
                        } else if self.take("=>") {
                            ("=>", self.place()?)
                        } else {
                            ("", String::new())
                        };
                        pins.push(Pin { name, op, value });
                        if !self.take(",") {
                            self.expect(")")?;
                            break;
                        }
                    }
                    Element::Box(name, pins)
                }
            });
        }
        Some(out)
    }

    // ST checks types and expression syntax. Delimiters must stay inside
    // the pin or subscript being copied, including multidimensional indices.
    fn expression(&mut self, end: &str) -> Option<Vec<&'a str>> {
        let mut parts = Vec::new();
        let mut groups = Vec::new();
        while let Some((t, rest)) = self.tokens.split_first() {
            let word = t.value.as_str();
            if groups.is_empty() && (word == end || word == "," && end == ")") {
                break;
            }
            match (t.kind, word) {
                (lexer::OP, "(") => groups.push(")"),
                (lexer::OP, "[") => groups.push("]"),
                (lexer::OP, ")" | "]") if groups.pop()? == word => {}
                (
                    lexer::OP,
                    "," | "." | "^" | "+" | "-" | "*" | "/" | "=" | "<>" | "<" | ">" | "<=" | ">=",
                )
                | (lexer::KW, "TRUE" | "FALSE" | "NOT" | "MOD" | "OR" | "XOR" | "AND" | "&")
                | (lexer::IDENT | lexer::NUM | lexer::QUALIFIED, _) => {}
                _ => return None,
            }
            parts.push(word);
            self.tokens = rest;
        }
        (groups.is_empty() && !parts.is_empty()).then_some(parts)
    }

    fn value(&mut self) -> Option<String> {
        let parts = self.expression(")")?;
        Some(match parts.as_slice() {
            [single] => single.to_string(),
            ["-", number] => format!("-{number}"),
            _ => format!("({})", parts.join(" ")),
        })
    }
}

// A series of parallel paths can expand a shared input exponentially.
const MAX_ST: usize = 1 << 22;

#[derive(Clone)]
struct Link {
    expr: String,
    reads: HashSet<String>,
    live: bool,
}

impl Link {
    fn rail() -> Self {
        Self {
            expr: "TRUE".into(),
            reads: HashSet::new(),
            live: false,
        }
    }

    fn append(&mut self, value: &str, root: Option<&str>) {
        if self.expr == "TRUE" {
            self.expr.clear();
        } else {
            self.expr.push_str(" AND ");
        }
        self.expr.push_str(value);
        if let Some(name) = root {
            self.reads.insert(name.to_owned());
        }
    }

    fn replace(&mut self, value: String, root: Option<&str>) {
        self.expr = value;
        self.reads.clear();
        if let Some(name) = root {
            self.reads.insert(name.to_owned());
        }
    }
}

struct Ladder<'a> {
    instances: &'a Symbols,
    names: HashSet<String>,
    counts: HashMap<&'static str, usize>,
    decls: String,
    st: String,
    links: Vec<Link>,
    expanded: usize,
}

impl Ladder<'_> {
    fn fresh(&mut self, stem: &'static str) -> String {
        let n = self.counts.entry(stem).or_default();
        loop {
            *n += 1;
            let name = format!("LD_{stem}{n}");
            if !self.instances.contains_key(&name) && self.names.insert(name.clone()) {
                return name;
            }
        }
    }

    fn temp(&mut self, stem: &'static str) -> String {
        let name = self.fresh(stem);
        if self.decls.is_empty() {
            self.decls.push_str("VAR\n");
        }
        writeln!(self.decls, "{name} : BOOL;").unwrap();
        name
    }

    fn guarded(&mut self, condition: &str, statement: &str) {
        if condition == "TRUE" {
            writeln!(self.st, "{statement}").unwrap();
        } else {
            writeln!(self.st, "IF {condition} THEN {statement} END_IF;").unwrap();
        }
    }

    fn capture(&mut self, i: usize) {
        let link = &self.links[i];
        if link.reads.is_empty() && !link.expr.contains(' ') {
            return;
        }
        let name = self.temp("C");
        writeln!(self.st, "{name} := {};", self.links[i].expr).unwrap();
        self.links[i].replace(name, None);
    }

    // The input of a branch and the outputs of earlier paths can both
    // remain live while a later path writes a variable they examined.
    fn before_write(&mut self, writes: &[&str]) {
        for i in 0..self.links.len() {
            let link = &self.links[i];
            if link.live && writes.iter().any(|&name| link.reads.contains(name)) {
                self.capture(i);
            }
        }
    }

    fn series(&mut self, elements: &[Element], used: bool) -> Option<()> {
        let i = self.links.len() - 1;
        for (n, element) in elements.iter().enumerate() {
            self.links[i].live = used || n + 1 < elements.len();
            match element {
                Element::Contact(mode, name) => self.contact(i, mode, name)?,
                Element::Coil(mode, name) => self.coil(i, mode, name)?,
                Element::Box(head, pins) => self.call(i, head, pins)?,
                Element::Branch(paths) => self.branch(i, paths)?,
            }
            if self.st.len() > MAX_ST || self.links[i].expr.len() > MAX_ST {
                return None;
            }
        }
        self.links[i].live = used;
        Some(())
    }

    fn branch(&mut self, i: usize, paths: &[Vec<Element>]) -> Option<()> {
        // Each write checks the links of earlier paths for aliases.
        if paths.len() > 1024 {
            return None;
        }
        let used = self.links[i].live;
        let mut order: Vec<_> = paths.iter().collect();
        order.sort_by_key(|path| {
            !path.is_empty() && path.iter().all(|e| matches!(e, Element::Coil(..)))
        });
        for (n, path) in order.into_iter().enumerate() {
            self.links[i].live = n + 1 < paths.len();
            self.expanded += self.links[i].expr.len();
            if self.expanded > MAX_ST {
                return None;
            }
            self.links.push(self.links[i].clone());
            self.series(path, used)?;
        }
        let mut joined = Link::rail();
        if used && !self.links[i + 1..].iter().any(|link| link.expr == "TRUE") {
            joined.expr = "(".into();
            for link in &mut self.links[i + 1..] {
                if joined.expr.len() > 1 {
                    joined.expr.push_str(" OR ");
                }
                joined.expr.push_str(&link.expr);
                joined.reads.extend(link.reads.drain());
            }
            joined.expr.push(')');
        }
        self.links.truncate(i + 1);
        self.links[i] = joined;
        Some(())
    }

    fn contact(&mut self, i: usize, mode: &str, name: &str) -> Option<()> {
        // Sample an indexed contact once, even when multiple paths or
        // an edge detector use it. A later box can change the index.
        let sampled;
        let (name, root) = if name.contains('[') {
            sampled = self.temp("C");
            writeln!(self.st, "{sampled} := {name};").unwrap();
            (sampled.as_str(), None)
        } else if let Some((root, field)) = name.split_once('.')
            && self.block(root)?
        {
            (self.pin(root, field)? == 2).then_some(())?;
            (name, Some(root))
        } else if name.contains('.') {
            // A structure's field. The assignment checks that it is a BOOL.
            sampled = self.temp("C");
            writeln!(self.st, "{sampled} := {name};").unwrap();
            (sampled.as_str(), None)
        } else {
            let ty = self.instances.get(name)?;
            if ty != "BOOL" {
                if crate::function_source::members(ty)? & (1 << Scalar::Bool as u32) == 0 {
                    return None;
                }
                // A concrete BOOL destination checks the contact again
                // when the function template is specialized.
                let check = self.temp("C");
                writeln!(self.st, "{check}:={name};").unwrap();
            }
            (name, Some(name))
        };
        match mode {
            "" => self.links[i].append(name, root),
            "/" => self.links[i].append(&format!("NOT {name}"), root),
            _ => {
                let edge = self.temp("E");
                let memory = self.temp("M");
                let pulse = transition(name, mode, &memory);
                writeln!(self.st, "{edge} := {pulse};\n{memory} := {name};").unwrap();
                self.links[i].append(&edge, None);
            }
        }
        Some(())
    }

    fn coil(&mut self, i: usize, mode: &str, name: &str) -> Option<()> {
        if !name.contains('[') {
            let writable = match name.split_once('.') {
                Some((root, _)) => !self.block(root)?,
                None => self.instances.get(name)? == "BOOL",
            };
            writable.then_some(())?;
        }
        self.before_write(&[name]);
        let link = &self.links[i].expr;
        match mode {
            "" => writeln!(self.st, "{name} := {link};").unwrap(),
            "/" => writeln!(self.st, "{name} := NOT ({link});").unwrap(),
            "S" | "R" => {
                let value = if mode == "S" { "TRUE" } else { "FALSE" };
                self.guarded(&link.clone(), &format!("{name} := {value};"));
            }
            _ => {
                let memory = self.temp("M");
                self.capture(i);
                let link = &self.links[i].expr;
                let pulse = transition(link, mode, &memory);
                writeln!(self.st, "{name} := {pulse};\n{memory} := {link};").unwrap();
            }
        }
        Some(())
    }

    /// Whether a variable is a function block instance, whose pins have directions.
    fn block(&self, name: &str) -> Option<bool> {
        let ty = self.instances.get(name)?;
        Some(
            standard_records::kind(ty).is_some()
                || self.instances.contains_key(&format!("{name}."))
                || self.instances.contains_key(&format!("{name}..")),
        )
    }

    // Only BOOL ports can carry power. Explicitly wired arguments are
    // type checked in the ordinary ST call.
    fn pin(&self, instance: &str, field: &str) -> Option<u8> {
        if let Some(kind) = standard_records::kind(self.instances.get(instance)?) {
            return standard_records::pins(kind)?
                .iter()
                .find_map(|&(name, ty, dir)| (name == field && ty == Scalar::Bool).then_some(dir));
        }
        match self.instances.get(&format!("{instance}.{field}"))?.as_str() {
            "VAR_INPUT BOOL" => Some(1),
            "VAR_OUTPUT BOOL" => Some(2),
            _ => None,
        }
    }

    fn default_pin(&self, instance: &str, dir: u8) -> Option<&str> {
        if let Some(kind) = standard_records::kind(self.instances.get(instance)?) {
            return standard_records::pins(kind)?
                .iter()
                .find_map(|&(name, ty, d)| (d == dir && ty == Scalar::Bool).then_some(name));
        }
        let suffix = if dir == 1 { "." } else { ".." };
        Some(self.instances.get(&format!("{instance}{suffix}"))?)
    }

    fn call(&mut self, i: usize, head: &str, pins: &[Pin]) -> Option<()> {
        let mut writes: Vec<&str> = pins
            .iter()
            .filter(|p| p.op == "=>")
            .map(|p| p.value.as_str())
            .collect();
        if let Some(formals) = formals(head) {
            self.before_write(&writes);
            return self.function(i, head, pins, formals);
        }
        if let Some(ty) = self.instances.get(&format!("{head}()")) {
            let mut args = Vec::new();
            let mut output = None;
            let mut enabled = false;
            for p in pins {
                match (p.name.as_str(), p.op) {
                    ("OUT", "" | "=>") if output.is_none() => output = Some(p.value.as_str()),
                    ("EN" | "ENO", "") => enabled = true,
                    ("EN", _) => return None,
                    (name, ":=" | "=>") => args.push(format!("{name} {} {}", p.op, p.value)),
                    _ => return None,
                }
            }
            let can_carry = !enabled
                && (ty == "BOOL"
                    || crate::function_source::members(ty)
                        .is_some_and(|m| m & (1 << Scalar::Bool as u32) != 0));
            let expr = format!("{head}({})", args.join(", "));
            self.before_write(&writes);
            return self.result(i, output?, &expr, can_carry);
        }
        writes.push(head);
        self.before_write(&writes);
        let mut input = None;
        let mut output = None;
        let mut args = Vec::new();
        for pin in pins {
            let name = pin.name.as_str();
            if pin.op.is_empty() {
                let into = match name {
                    "EN" => &mut input,
                    "ENO" => &mut output,
                    _ => match self.pin(head, name)? {
                        1 => &mut input,
                        2 => &mut output,
                        _ => return None,
                    },
                };
                if into.replace(name).is_some() {
                    return None;
                }
            } else {
                if matches!(name, "EN" | "ENO") {
                    return None;
                }
                args.push(format!("{name} {} {}", pin.op, pin.value));
            }
        }
        let input = input.or_else(|| self.default_pin(head, 1))?;
        let enabled = input == "EN";
        let output = output
            .or_else(|| {
                if enabled {
                    Some("ENO")
                } else {
                    self.default_pin(head, 2)
                }
            })?
            .to_owned();
        let link = &self.links[i].expr;
        if enabled {
            self.guarded(&link.clone(), &format!("{head}({});", args.join(", ")));
        } else {
            args.insert(0, format!("{input} := {link}"));
            writeln!(self.st, "{head}({});", args.join(", ")).unwrap();
        }
        if output != "ENO" {
            self.links[i].replace(format!("{head}.{output}"), Some(head));
        }
        Some(())
    }

    fn function(&mut self, i: usize, head: &str, pins: &[Pin], formals: &[&str]) -> Option<()> {
        let variadic = matches!(
            head,
            "AND" | "OR" | "XOR" | "ADD" | "MUL" | "MIN" | "MAX" | "CONCAT" | "MUX"
        );
        let arity = if variadic {
            pins.iter()
                .filter(|p| p.op == ":=")
                .count()
                .max(formals.len())
        } else {
            formals.len()
        };
        let mut args = vec![None; arity];
        let mut output = None;
        let mut enabled = false;
        for p in pins {
            match (p.name.as_str(), p.op) {
                ("OUT", "" | "=>") if output.is_none() => output = Some(&p.value),
                ("EN" | "ENO", "") => enabled = true,
                (name, ":=") => {
                    let slot = if variadic && !(head == "MUX" && name == "K") {
                        let index = name.strip_prefix("IN")?.parse::<usize>().ok()?;
                        (format!("IN{index}") == name).then_some(())?;
                        if head == "MUX" {
                            index.checked_add(1)?
                        } else {
                            index.checked_sub(1)?
                        }
                    } else {
                        formals.iter().position(|&n| n == name)?
                    };
                    if args.get_mut(slot)?.replace(p.value.as_str()).is_some() {
                        return None;
                    }
                }
                _ => return None,
            }
        }
        let args = args.into_iter().collect::<Option<Vec<_>>>()?;
        let expr = match head {
            "MOVE" => args[0].to_owned(),
            "NOT" => format!("NOT {}", args[0]),
            "AND" | "OR" | "XOR" => args.join(&format!(" {head} ")),
            "ADD" => args.join(" + "),
            "MUL" => args.join(" * "),
            "DIV" | "SUB" | "EQ" | "NE" | "GT" | "GE" | "LT" | "LE" | "MOD" => {
                let op = match head {
                    "DIV" => "/",
                    "MUL" => "*",
                    "ADD" => "+",
                    "SUB" => "-",
                    "EQ" => "=",
                    "NE" => "<>",
                    "GT" => ">",
                    "GE" => ">=",
                    "LT" => "<",
                    "LE" => "<=",
                    _ => head,
                };
                format!("{} {op} {}", args[0], args[1])
            }
            _ => format!("{head}({})", args.join(", ")),
        };
        let can_carry = !enabled
            && (validation(head)
                || head.ends_with("_TO_BOOL")
                || matches!(head, "TO_BOOL" | "EQ" | "NE" | "GT" | "GE" | "LT" | "LE"));
        self.result(i, output?, &expr, can_carry)
    }

    fn result(&mut self, i: usize, target: &str, expr: &str, can_carry: bool) -> Option<()> {
        if !target.is_empty() {
            self.guarded(&self.links[i].expr.clone(), &format!("{target} := {expr};"));
        } else {
            if !can_carry {
                return None;
            }
            let temp = self.temp("R");
            let link = &self.links[i].expr;
            if link == "TRUE" {
                writeln!(self.st, "{temp} := {expr};").unwrap();
            } else {
                writeln!(
                    self.st,
                    "IF {link} THEN {temp} := {expr}; ELSE {temp} := FALSE; END_IF;"
                )
                .unwrap();
            }
            self.links[i].replace(temp, None);
        }
        Some(())
    }
}

pub fn validation(head: &str) -> bool {
    matches!(head, "IS_VALID" | "IS_VALID_BCD")
}

pub fn formals(head: &str) -> Option<&'static [&'static str]> {
    Some(match head {
        "MOVE" | "ABS" | "NOT" | "SQRT" | "TRUNC" | "LEN" | "LEN_CODE_UNIT" | "LEN_MAX"
        | "DAY_OF_WEEK" => &["IN"],
        _ if validation(head) => &["IN"],
        "EXPT" | "CONCAT" | "FIND" => &["IN1", "IN2"],
        _ if crate::source_body::builtin::FUNCTIONS.contains(&head) => &["IN"],
        "LOWER_BOUND" | "UPPER_BOUND" => &["ARR", "DIM"],
        "ROL" | "ROR" | "SHL" | "SHR" => &["IN", "N"],
        "LEFT" | "RIGHT" => &["IN", "L"],
        "DELETE" | "MID" => &["IN", "L", "P"],
        "INSERT" => &["IN1", "IN2", "P"],
        "REPLACE" => &["IN1", "IN2", "L", "P"],
        "MUX" => &["K", "IN0", "IN1"],
        "CONCAT_DATE" | "CONCAT_LDATE" => &["YEAR", "MONTH", "DAY"],
        "CONCAT_TOD" | "CONCAT_LTOD" => &["HOUR", "MINUTE", "SECOND", "MILLISECOND"],
        "CONCAT_DT" | "CONCAT_LDT" => &[
            "YEAR",
            "MONTH",
            "DAY",
            "HOUR",
            "MINUTE",
            "SECOND",
            "MILLISECOND",
        ],
        "SEL" => &["G", "IN0", "IN1"],
        "LIMIT" => &["MN", "IN", "MX"],
        "MIN" | "MAX" | "ADD" | "MUL" | "DIV" | "SUB" | "AND" | "OR" | "XOR" | "MOD" | "EQ"
        | "NE" | "GT" | "GE" | "LT" | "LE" => &["IN1", "IN2"],
        // Standard conversions have a single IN pin. The ordinary call
        // checker resolves both type names and validates the transfer.
        _ if head.starts_with("TO_") || head.contains("_TO_") || head.contains("TRUNC_") => &["IN"],
        _ if ["ADD_", "SUB_", "MUL_", "DIV_", "CONCAT_"]
            .iter()
            .any(|p| head.starts_with(p)) =>
        {
            &["IN1", "IN2"]
        }
        _ => return None,
    })
}

fn transition(link: &str, mode: &str, memory: &str) -> String {
    if mode == "P" {
        format!("{link} AND NOT {memory}")
    } else {
        format!("NOT {link} AND {memory}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ladder(text: &str, instances: &Symbols) -> Option<(String, String)> {
        super::ladder(text, instances, &mut Vec::new())
    }

    fn symbols() -> Symbols {
        [
            ("A", "BOOL"),
            ("B", "BOOL"),
            ("C", "BOOL"),
            ("D", "BOOL"),
            ("N", "INT"),
            ("WAIT", "TON"),
            ("EDGE", "R_TRIG"),
            ("F", "USERBLOCK"),
            ("F.", "RUN"),
            ("F..", "READY"),
            ("F.RUN", "VAR_INPUT BOOL"),
            ("F.READY", "VAR_OUTPUT BOOL"),
        ]
        .into_iter()
        .map(|(name, ty)| (name.into(), ty.into()))
        .collect()
    }

    #[test]
    fn captures_a_live_link_and_updates_edges_outside_the_guard() {
        let (vars, st) = ladder("(* test *) |a| |P b| (/a) (s C); |A| (N D);", &symbols()).unwrap();
        assert_eq!(
            vars,
            "VAR\nLD_E1 : BOOL;\nLD_M1 : BOOL;\nLD_C1 : BOOL;\nLD_M2 : BOOL;\nLD_C2 : BOOL;\nEND_VAR\n"
        );
        assert_eq!(
            st,
            concat!(
                "LD_E1 := B AND NOT LD_M1;\nLD_M1 := B;\n",
                "LD_C1 := A AND LD_E1;\nA := NOT (LD_C1);\nIF LD_C1 THEN C := TRUE; END_IF;\n",
                "LD_C2 := A;\nD := NOT LD_C2 AND LD_M2;\nLD_M2 := LD_C2;\n"
            )
        );
    }

    #[test]
    fn reads_contact_paths_before_coil_only_paths() {
        let (vars, st) = ladder("|a| [(b), |b| (c)] (d);", &symbols()).unwrap();
        assert!(vars.contains("LD_C1 : BOOL;"));
        assert_eq!(
            st,
            "C := A AND B;\nLD_C1 := A AND B;\nB := A;\nD := (LD_C1 OR A);\n"
        );
    }

    #[test]
    fn resolves_user_block_outputs_and_avoids_collisions() {
        let mut names = symbols();
        names.insert("LD_R1".into(), "BOOL".into());
        let (vars, st) = ladder("EQ(IN2 := 2, IN1 := n, OUT) f(Run) (b);", &names).unwrap();
        assert_eq!(vars, "VAR\nLD_R2 : BOOL;\nEND_VAR\n");
        assert_eq!(st, "LD_R2 := N = 2;\nF(RUN := LD_R2);\nB := F.READY;\n");
    }

    #[test]
    fn feeds_the_text_compiler_timers_triggers_and_numeric_boxes() {
        let (vars, st) = ladder(
            "[|A|, |/B|] Wait(IN, PT := T#10ms); |Wait.Q| Edge(CLK) ADD(IN1 := N, IN2 := 1, OUT => N);
             GE(IN1 := N, IN2 := 2, OUT) (C); SEL(G := C, IN0 := 1, IN1 := 2, OUT => N);",
            &symbols(),
        ).unwrap();
        let text = format!("VAR A,B,C:BOOL; Wait:TON; Edge:R_TRIG; N:INT; END_VAR {vars}{st}");
        let source: Vec<_> = text.encode_utf16().collect();
        assert!(
            crate::Compiler::default().compile(&source).is_some(),
            "{text}"
        );
    }

    #[test]
    fn standard_functions_use_the_same_signatures_as_text_calls() {
        let source = "FUNCTION Twice:INT VAR_INPUT x:INT; END_VAR Twice:=x*2; END_FUNCTION
            VAR enabled,q:BOOL; count:INT:=3; y:REAL; n:LINT; duration:LTIME;
            ch:UCHAR; code:UINT; formatted:USTRING; END_VAR
            LADDER |enabled| EXPT(IN2:=2,IN1:=count,OUT=>y) (q);
                REAL_TRUNC_LINT(IN:=y,OUT=>n);
                INT_TO_LTIME(IN:=count,OUT=>duration);
                USINT_TO_UCHAR(IN:=count,OUT=>ch);
                UCHAR_TO_UINT(IN:=ch,OUT=>code);
                UINT_TO_USTRING(IN:=code,OUT=>formatted);
            END_LADDER";
        let compile =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        assert!(compile(source).is_some());
        for bad in [
            source.replace("IN2:=2", "IN1:=2"),
            source.replace("IN:=ch", "IN:=count"),
            source.replace("REAL_TRUNC_LINT", "REAL_TRUNC_BOOL"),
        ] {
            assert!(compile(&bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn gated_bounds_read_the_live_dimension() {
        let src = "VAR enabled:BOOL; v:ARRAY[-2..3,4..7] OF INT; dim:INT:=1; result:DINT; END_VAR
            LADDER |enabled| UPPER_BOUND(ARR:=v,DIM:=dim,OUT=>result); END_LADDER";
        let compile =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        assert!(compile(src).is_some());
        assert!(compile(&src.replace("ARR:=v", "ARR:=dim")).is_none());
    }
    #[test]
    fn validation_boxes_use_typed_calls_and_can_carry_power() {
        let body = "IS_VALID_BCD(IN := raw, OUT) (good);";
        let src =
            format!("VAR raw:WORD:=WORD#16#0123; good:BOOL; END_VAR LADDER {body} END_LADDER");
        let compiles = |s: &str| {
            crate::Compiler::default()
                .compile(&s.encode_utf16().collect::<Vec<_>>())
                .is_some()
        };
        assert!(compiles(&src));
        assert!(!compiles(&src.replace("IN := raw", "IN := 1234")));
        assert!(!compiles(&src.replace("IS_VALID_BCD", "IS_VALID")));
        let gated = "|A| IS_VALID(OUT, IN := measure) (B); IS_VALID_BCD(OUT => C, IN := raw);";
        let (_, st) = ladder(gated, &symbols()).unwrap();
        assert!(
            st.contains("IF A THEN LD_R1 := IS_VALID(MEASURE); ELSE LD_R1 := FALSE; END_IF;"),
            "{st}"
        );
        assert!(st.contains("C := IS_VALID_BCD(RAW);"));
        assert!(compiles(&format!(
            "VAR a,b,c:BOOL; measure:REAL; raw:BYTE; END_VAR LADDER {gated} END_LADDER"
        )));
        for bad in [
            "IS_VALID_BCD(IN:=N, IN:=N, OUT) (B);",
            "IS_VALID_BCD(IN1:=N, OUT) (B);",
            "IS_VALID_BCD(OUT) (B);",
        ] {
            assert!(ladder(bad, &symbols()).is_none(), "{bad}");
        }
    }

    #[test]
    fn schedules_overlapping_forwards_and_splits_loop_groups() {
        let (vars, st) = ladder(
            "|A| >>last; |B| >>next; (C); Next: (B); Last: (D);",
            &symbols(),
        )
        .unwrap();
        assert!(vars.starts_with("VAR\nLD_J1 : BOOL;\nLD_J2 : BOOL;"));
        assert!(st.contains("IF NOT (LD_J1 OR LD_J2) THEN\nC := TRUE;"));
        assert!(st.contains("IF NOT (LD_J1) THEN\nB := TRUE;"));
        assert!(st.ends_with("END_IF;\nD := TRUE;\n"));
        let (vars, st) = ladder(
            "MOVE(IN := 0, OUT => N); Top: ADD(IN1 := N, IN2 := 1, OUT => N); LT(IN1 := N, IN2 := 3, OUT) >>Top;",
            &symbols(),
        ).unwrap();
        assert_eq!(
            vars,
            "VAR\nLD_J1 : BOOL;\nLD_PC1 : DINT;\nLD_R1 : BOOL;\nEND_VAR\n"
        );
        assert!(st.contains("WHILE LD_PC1 < 3 DO CASE LD_PC1 OF"));
        assert!(st.contains("IF LD_J1 THEN LD_PC1 := 1; ELSE LD_PC1 := 3;"));
    }

    #[test]
    fn enables_a_named_function_and_resets_false_on_a_dead_link() {
        let mut names = symbols();
        names.insert("CHECK()".into(), "BOOL".into());
        let (_, st) = ladder("|A| Check(x:=N, OUT) (B);", &names).unwrap();
        assert_eq!(
            st,
            "IF A THEN LD_R1 := CHECK(X := N); ELSE LD_R1 := FALSE; END_IF;\nB := LD_R1;\n"
        );
        names.insert("CHECK()".into(), "INT".into());
        assert!(ladder("Check(x:=N, OUT) (B);", &names).is_none());
    }

    #[test]
    fn retains_operand_precedence_and_a_conditional_division() {
        let (vars, st) = ladder(
            "|A| GT(IN1 := N / 10, IN2 := 2, OUT) (B); MUL(IN1 := N + 1, IN2 := 2, OUT => N);",
            &symbols(),
        )
        .unwrap();
        assert!(st.starts_with("IF A THEN LD_R1 := (N / 10) > 2; ELSE"));
        assert!(st.contains("N := (N + 1) * 2;"));
        let text = format!("VAR A, B : BOOL; N : INT; END_VAR {vars}{st}");
        let source: Vec<_> = text.encode_utf16().collect();
        assert!(
            crate::Compiler::default().compile(&source).is_some(),
            "{text}"
        );
    }

    #[test]
    fn orders_variadic_operator_pins() {
        let (_, st) = ladder("|A| AND(IN2:=B, IN1:=A, IN3:=C, OUT=>D);", &symbols()).unwrap();
        assert_eq!(st, "IF A THEN D := A AND B AND C; END_IF;\n");
    }

    #[test]
    fn declines_malformed_ambiguous_or_non_boolean_links() {
        for body in [
            "|a| (b)",
            "|a[]| (b);",
            "|a[(1]]| (b);",
            "|a[1; b := TRUE]| (b);",
            "MOVE(IN := a[1, OUT => N);",
            "MOVE(IN := a[1], OUT => b[x := TRUE]);",
            "|N| (b);",
            "|WAIT.ET| (a);",
            "(P n);",
            "[|A|] (B);",
            "|F.RUN| (a);",
            "f(Ready, Ready);",
            "f(badpin);",
            "WAIT(PT);",
            "(?);",
            "MOVE(IN := 1; B := TRUE, OUT => N);",
            "MOVE(IN := 1, OUT);",
            "EQ(IN1 := A, IN1 := B, OUT) (D);",
            "EQ(IN1 := A, IN2 := B, OUT, EN) (D);",
            "(* unterminated",
            "bad: (a); BAD: (b);",
            "|B| > >Next; Next: (D);",
            "OR(IN1 := A, IN3 := B, OUT => D);",
            "|B| >>label;",
            "[(B), RETURN];",
        ] {
            assert!(ladder(body, &symbols()).is_none(), "{body}");
        }
    }
}
