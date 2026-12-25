//! Validate enumeration identity before using the INT storage representation.
use super::*;

// Give inline declarations a unique type for resolution. Keep the authored
// member list as the name in the layout, matching editor declarations.
pub(super) struct Normal {
    pub text: String,
    pub inline: Vec<String>,
    /// Where a run of the text starts, in UTF-16 units, and the word it came from.
    pub origins: Vec<(u32, usize)>,
}

pub(super) fn normalize(words: &[String], kinds: &[u32]) -> Option<Option<Normal>> {
    let mut named = HashSet::new();
    let mut inline = Vec::new();
    let mut declarations = String::new();
    let mut edits = HashMap::<usize, (usize, String)>::new();
    let mut in_types = false;
    // The final separator of a type block is optional. Materialize it
    // for the declaration reader without relaxing the separators inside.
    for (i, pair) in words.windows(2).enumerate() {
        if pair[1].eq_ignore_ascii_case("END_TYPE")
            && pair[0] != ";"
            && !pair[0].eq_ignore_ascii_case("TYPE")
        {
            edits.insert(i + 1, (i + 2, "; END_TYPE".to_owned()));
        }
    }
    // Give an inline subrange a type. A TYPE entry already names its own.
    let mut entry = false;
    for i in 0..words.len().saturating_sub(5) {
        match words[i].to_ascii_uppercase().as_str() {
            "TYPE" | "END_STRUCT" => entry = true,
            "END_TYPE" | "STRUCT" => entry = false,
            _ => (),
        }
        let typed = words[i] == ":" && !entry || words[i].eq_ignore_ascii_case("OF");
        if !typed
            || words[i + 2] != "("
            || !source::scalar(&words[i + 1].to_ascii_uppercase())
                .is_some_and(|ty| ty.number() && !ty.real())
        {
            continue;
        }
        let end = i + 3 + words[i + 3..].iter().take(6).position(|w| w == ")")?;
        if !words[i + 3..end].iter().any(|w| w == "..") {
            continue;
        }
        let key = format!("OIP_ANON_{}", inline.len());
        let ty = words[i + 1..=end].join(" ");
        declarations.push_str(&format!("TYPE {key} : {ty}; END_TYPE\n"));
        inline.push(words[i + 1..=end].concat());
        edits.insert(i + 1, (end + 1, key));
    }
    let mut i = 0;
    let mut member = false;
    while i + 2 < words.len() {
        if words[i].eq_ignore_ascii_case("TYPE") {
            in_types = true;
        }
        if words[i].eq_ignore_ascii_case("END_TYPE") {
            in_types = false;
        }
        if words[i].eq_ignore_ascii_case("STRUCT") {
            member = true;
        }
        if words[i].eq_ignore_ascii_case("END_STRUCT") {
            member = false;
        }
        let element = words[i].eq_ignore_ascii_case("OF") && words[i + 1] == "(";
        if !element && (kinds[i] != lexer::IDENT || words[i + 1] != ":" || words[i + 2] != "(") {
            i += 1;
            continue;
        }
        if in_types && !member && !element {
            named.insert(words[i].to_ascii_uppercase());
            i += 3;
            continue;
        }
        let start = if element { i + 1 } else { i + 2 };
        let mut j = start + 1;
        let mut parts = Vec::new();
        loop {
            if *kinds.get(j)? != lexer::IDENT {
                return None;
            }
            let mut part = words.get(j)?.clone();
            j += 1;
            if words.get(j)? == ":=" {
                j += 1;
                let from = j;
                if words.get(j)? == "-" {
                    j += 1;
                }
                if *kinds.get(j)? != lexer::NUM {
                    return None;
                }
                j += 1;
                part.push_str(" := ");
                part.push_str(&words[from..j].join(""));
            }
            parts.push(part);
            if words.get(j)? == ")" {
                break;
            }
            if words[j] != "," {
                return None;
            }
            j += 1;
        }
        if !matches!(words.get(j + 1)?.as_str(), ";" | ":=") {
            return None;
        }
        let key = format!("OIP_ANON_{}", inline.len());
        let ty = format!("({})", parts.join(", "));
        declarations.push_str(&format!("TYPE {key} : {ty}; END_TYPE\n"));
        inline.push(ty);
        edits.insert(start, (j + 1, key));
        i = j + 1;
    }
    if !named.is_empty() {
        let mut in_type = false;
        // A member can have the same name as its type.
        let mut member = false;
        for (i, w) in words.windows(3).enumerate() {
            if w[0].eq_ignore_ascii_case("TYPE") {
                in_type = true;
            } else if w[0].eq_ignore_ascii_case("END_TYPE") {
                in_type = false;
            } else if w[0].eq_ignore_ascii_case("STRUCT") {
                member = true;
            } else if w[0].eq_ignore_ascii_case("END_STRUCT") {
                member = false;
            }
            if kinds[i] != lexer::IDENT || !named.contains(&w[0].to_ascii_uppercase()) {
                continue;
            }
            if w[1] == "." && kinds[i + 2] == lexer::IDENT && (i == 0 || words[i - 1] != ".") {
                edits.insert(i, (i + 3, format!("{}#{}", w[0], w[2])));
            } else if in_type && !member && w[1] == ":" && w[2] != "(" {
                return None;
            }
        }
    }
    if edits.is_empty() {
        return Some(None);
    }
    let mut origins = Vec::with_capacity(words.len());
    let mut units = declarations.encode_utf16().count() as u32;
    let mut i = 0;
    while i + 1 < words.len() {
        origins.push((units, i));
        let start = declarations.len();
        if let Some((to, text)) = edits.remove(&i) {
            declarations.push_str(&text);
            i = to;
        } else {
            declarations.push_str(&words[i]);
            i += 1;
        }
        declarations.push(' ');
        units += declarations[start..].encode_utf16().count() as u32;
        if declarations.len() > MAX_DOCUMENT {
            return None;
        }
    }
    origins.push((units, words.len() - 1));
    edits.is_empty().then_some(Some(Normal {
        text: declarations,
        inline,
        origins,
    }))
}

#[derive(Default)]
pub(super) struct Table {
    defs: HashMap<String, Rc<Definition>>,
    unqualified: HashMap<String, String>,
}

pub(super) struct Definition {
    pub key: String,
    pub name: String,
    pub first: i16,
    pub(super) initial: i16,
    members: HashMap<String, i16>,
}

impl Definition {
    pub(super) fn value(&self, d: &Document, node: Option<Node>) -> Option<i16> {
        let Some(node) = node else {
            return Some(self.initial);
        };
        if !node.is(Kind::Atom) {
            return None;
        }
        let text = d.key(node.token());
        let (ty, member) = text.split_once('#').unwrap_or((&self.key, &text));
        if ty != self.key {
            return None;
        }
        self.members.get(member).copied()
    }
}

impl Table {
    pub(super) fn get(&self, key: &str) -> Option<Rc<Definition>> {
        self.defs.get(key).cloned()
    }

    pub(super) fn alias(&mut self, name: String, def: &Rc<Definition>) -> Option<()> {
        self.defs.insert(name, def.clone()).is_none().then_some(())
    }

    pub(super) fn contains(&self, key: &str) -> bool {
        self.defs.contains_key(key)
    }

    pub(super) fn define(&mut self, d: &Document, start: usize) -> Option<usize> {
        let key = d.key(start);
        if d.kinds[start] != lexer::IDENT || d.words[start + 1] != ":" || self.contains(&key) {
            return None;
        }
        let mut i = start + 3;
        let mut members = HashMap::new();
        let mut values = HashSet::new();
        let mut first = None;
        let mut next = 0;
        while d.words.get(i)? != ")" {
            if d.kinds[i] != lexer::IDENT {
                return None;
            }
            let member = d.key(i);
            i += 1;
            if d.words.get(i)? == ":=" {
                i += 1;
                next = d.integer(&mut i)?;
            }
            let Ok(value) = i16::try_from(next) else {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!("{next} does not fit in INT")
                });
                return None;
            };
            first.get_or_insert(value);
            if members.insert(member.clone(), value).is_some() || !values.insert(value) {
                return None;
            }
            if self.unqualified.insert(member, key.clone()).is_some() {
                return None;
            }
            next += 1;
            if d.words.get(i)? != "," {
                break;
            }
            i += 1;
        }
        if d.words.get(i)? != ")" {
            return None;
        }
        i += 1;
        if matches!(
            d.key(i).as_str(),
            "INT" | "UINT" | "DINT" | "UDINT" | "SINT" | "USINT" | "BYTE" | "WORD" | "DWORD"
        ) {
            i += 1;
        } else if !matches!(d.words.get(i).map(String::as_str), Some(";" | ":="))
            && d.key(i) != "END_TYPE"
        {
            let bad = d.words.get(i).cloned().unwrap_or_default();
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                format!("base type is an integer type, not {bad}")
            });
            return None;
        }
        let initial = if d.words.get(i)? == ":=" {
            let text = d.key(i + 1);
            let (ty, member) = text.split_once('#').unwrap_or((&key, &text));
            if ty != key || !members.contains_key(member) {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!(
                        "enumeration '{}' default must be one of its members",
                        d.words[start]
                    )
                });
                return None;
            }
            i += 2;
            *members.get(member)?
        } else {
            first?
        };
        if d.words.get(i)? == ";" {
            i += 1;
        } else if d.key(i) != "END_TYPE" {
            return None;
        }
        self.defs.insert(
            key.clone(),
            Rc::new(Definition {
                key,
                name: if let Some(id) = d.words[start].strip_prefix("OIP_ANON_") {
                    d.inline.get(id.parse::<usize>().ok()?)?.clone()
                } else {
                    d.words[start].clone()
                },
                first: first?,
                initial,
                members,
            }),
        );
        Some(i)
    }

    fn member(&self, key: &str) -> Option<(String, i16)> {
        let (kind, member) = if let Some((ty, name)) = key.split_once('#') {
            (ty, name)
        } else {
            (self.unqualified.get(key)?.as_str(), key)
        };
        let def = self.defs.get(kind)?;
        Some((def.key.clone(), *def.members.get(member)?))
    }

    pub(super) fn declare(
        &self,
        out: &mut Emit<'_>,
        scope: &mut Scope<'_>,
        node: Node,
    ) -> Option<()> {
        let d = out.doc;
        let ty = d.key(node.token());
        let def = self.defs.get(&ty)?;
        let init = if let Some(value) = node.child(1) {
            let var_name = &d.words[node.r[2] as usize];
            if !value.is(Kind::Atom) {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!(
                        "cannot initialise '{var_name}' of type enumeration {} with this expression",
                        def.name
                    )
                });
                return None;
            }
            let raw = &d.words[value.token()];
            let key = d.key(value.token());
            if scope.roots.contains_key(&key) {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!(
                        "cannot initialise '{var_name}' of type enumeration {} with '{raw}'",
                        def.name
                    )
                });
                return None;
            }
            let Some((kind, n)) = self.member(&key) else {
                let got = if d.kinds[value.token()] == lexer::NUM {
                    "INT".to_owned()
                } else {
                    format!("'{raw}'")
                };
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!(
                        "cannot initialise '{var_name}' of type enumeration {} with {got}",
                        def.name
                    )
                });
                return None;
            };
            if def.key != kind {
                let other = self
                    .defs
                    .get(&kind)
                    .map_or(kind.as_str(), |o| o.name.as_str());
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!(
                        "cannot initialise '{var_name}' of type enumeration {} with enumeration {other}",
                        def.name
                    )
                });
                return None;
            }
            n
        } else {
            def.initial
        };
        for at in (node.r[2] as usize..node.token()).step_by(2) {
            let id = out.names.len();
            if scope.roots.insert(d.key(at), def.key.clone()).is_some() {
                return None;
            }
            scope.enums.insert(d.key(at), id);
            if out.section == "VAR_INPUT" {
                scope.inputs.push(d.key(at));
            }
            out.reserve_leaf(d.words[at].len() + def.name.len())?;
            out.names
                .push(format!("{}:{}:{}", d.words[at], def.name, def.first));
            out.text
                .push_str(&format!("OIP_ENUM_{id} : INT := {init}; "));
            scope.size = scope.size.checked_next_multiple_of(2)?.checked_add(2)?;
            scope.align = scope.align.max(2);
        }
        Some(())
    }

    pub(super) fn check(
        &self,
        d: &Document,
        env: &Environment<'_, '_>,
        stmt: Node,
    ) -> Option<HashMap<usize, String>> {
        if self.defs.is_empty() {
            return Some(HashMap::new());
        }
        let mut pass = Pass {
            d,
            table: self,
            env,
            out: HashMap::new(),
        };
        pass.statement(stmt, 0)?;
        Some(pass.out)
    }
}

struct Pass<'a, 's, 'doc> {
    d: &'a Document,
    table: &'a Table,
    env: &'a Environment<'s, 'doc>,
    out: HashMap<usize, String>,
}

impl Pass<'_, '_, '_> {
    fn nested(&mut self, mut node: Node, depth: usize) -> Option<Option<String>> {
        if node.is(Kind::Member)
            && let Some(root) = node.child(1)
            && root.is(Kind::Atom)
            && let Some(block) = self.env.block(&self.d.key(root.token()))
        {
            let key = self.d.key(node.token());
            if let Some(id) = block.enums.get(&key) {
                self.out.insert(node.token(), format!("OIP_ENUM_{id}"));
                return Some(Some(block.roots.get(&key)?.clone()));
            }
        }
        // The element type is fixed before a runtime index selects a slot.
        let mut selectors = vec![];
        while node.is(Kind::Index) || node.is(Kind::Member) {
            selectors.push(node);
            node = node.child(1)?;
        }
        if !node.is(Kind::Atom) || !self.env.aggregate(self.d, node.token()) {
            return Some(None);
        }
        let key = self.d.key(node.token());
        let root = if let Some(block) = self.env.block(&key) {
            let member = selectors.pop()?;
            if !member.is(Kind::Member) {
                return None;
            }
            block.places.get(&self.d.key(member.token()))?
        } else {
            self.env.scope(&key).places.get(&key)?
        };
        let mut ty = &root.ty;
        for step in selectors.into_iter().rev() {
            match &ty.kind {
                Form::Row(_, fields) if step.is(Kind::Member) => {
                    let name = &self.d.words[step.token()];
                    ty = &fields
                        .iter()
                        .find(|f| f.name.eq_ignore_ascii_case(name))?
                        .ty;
                }
                Form::Array { dims, element, .. } if step.is(Kind::Index) => {
                    let list = step.r[step.id + 2] as usize;
                    if step.r[list] as usize != dims.len() {
                        return None;
                    }
                    for &index in &step.r[list + 1..list + 1 + dims.len()] {
                        if self.expr(step.at(index), depth + 1)?.is_some() {
                            return None;
                        }
                    }
                    ty = element;
                }
                Form::Atom(_) => return Some(None),
                _ => return None,
            }
        }
        if let Form::Enum(def) = &ty.kind {
            return Some(Some(def.key.clone()));
        }
        Some(None)
    }

    fn atom(&mut self, at: usize, write: bool) -> Option<Option<String>> {
        let key = self.d.key(at);
        if let Some((name, ty)) = &self.env.local.enum_result
            && name == &key
        {
            return Some(Some(ty.clone()));
        }
        let scope = self.env.scope(&key);
        if let Some(ty) = scope.roots.get(&key) {
            if let Some(&id) = scope.enums.get(&key) {
                self.out.insert(at, format!("OIP_ENUM_{id}"));
                return Some(Some(ty.clone()));
            }
            return Some(None);
        }
        if let Some((ty, n)) = self.table.member(&key) {
            if write {
                return None;
            }
            self.out.insert(at, n.to_string());
            return Some(Some(ty));
        }
        if self.d.kinds[at] == lexer::QUALIFIED {
            let raw = &self.d.words[at];
            if let Some((ty, member)) = raw.split_once('#') {
                let ty_key = ty.to_ascii_uppercase();
                if let Some(def) = self.table.defs.get(&ty_key) {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("'{member}' is not a member of enumeration {}", def.name)
                    });
                } else {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("'{ty}' is not an enumeration, so '{raw}' names nothing")
                    });
                }
            }
            return None;
        }
        if self.table.unqualified.contains_key(&key) {
            return None;
        }
        Some(None)
    }

    fn expr(&mut self, node: Node, depth: usize) -> Option<Option<String>> {
        if depth > 48 {
            return None;
        }
        if node.is(Kind::Atom) {
            return self.atom(node.token(), false);
        }
        if node.is(Kind::Unary) {
            if let Some(kind) = self.expr(node.child(1)?, depth + 1)? {
                let name = self
                    .table
                    .defs
                    .get(&kind)
                    .map_or(kind.as_str(), |def| def.name.as_str());
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!(
                        "operator '{}' is not valid on enumeration {name}",
                        self.d.words[node.token()]
                    )
                });
                return None;
            }
        } else if node.is(Kind::Binary) {
            let left = self.expr(node.child(1)?, depth + 1)?;
            let right = self.expr(node.child(2)?, depth + 1)?;
            if left != right
                || left.is_some() && !matches!(self.d.words[node.token()].as_str(), "=" | "<>")
            {
                let kind = left.as_deref().or(right.as_deref()).unwrap_or("");
                let name = self
                    .table
                    .defs
                    .get(kind)
                    .map_or(kind, |def| def.name.as_str());
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!(
                        "operator '{}' is not valid on enumeration {name}",
                        self.d.words[node.token()]
                    )
                });
                return None;
            }
        } else if node.is(Kind::Call) || node.is(Kind::Block) {
            let name = self.d.key(node.token());
            let owner = self
                .env
                .block(&name)
                .or_else(|| self.env.functions.get(&name));
            for (position, &[arg, id]) in node.pairs().iter().enumerate() {
                let key = node.index(arg & 0x7fff_ffff);
                let named = node.r[node.id + 2] != 0;
                let pin = if named {
                    self.d.key(key)
                } else {
                    owner
                        .and_then(|o| o.inputs.get(position))
                        .cloned()
                        .unwrap_or_default()
                };
                let mut expected = None;
                if let Some(block) = owner
                    && let Some(label) = block.enums.get(&pin)
                {
                    if named {
                        self.out.insert(key, format!("OIP_ENUM_{label}"));
                    }
                    expected = Some(block.roots.get(&pin)?.clone());
                }
                if self.expr(node.at(id), depth + 1)? != expected {
                    return None;
                }
            }
            if let Some((_, ty)) = self
                .env
                .functions
                .get(&name)
                .and_then(|f| f.enum_result.as_ref())
            {
                return Some(Some(ty.clone()));
            }
        } else if node.is(Kind::Member) || node.is(Kind::Index) {
            return self.nested(node, depth);
        } else {
            return None;
        }
        Some(None)
    }

    fn statement(&mut self, node: Node, depth: usize) -> Option<()> {
        if depth > 48 {
            return None;
        }
        if node.is(Kind::Assign) {
            let lhs = node.child(1)?;
            let left = if lhs.is(Kind::Atom) {
                self.atom(lhs.token(), true)?
            } else {
                self.nested(lhs, 0)?
            };
            let right = self.expr(node.child(2)?, 0)?;
            if left != right {
                let kind = left.as_deref().or(right.as_deref()).unwrap_or("");
                let name = self
                    .table
                    .defs
                    .get(kind)
                    .map_or(kind, |def| def.name.as_str());
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!("cannot assign with enumeration {name}")
                });
                return None;
            }
        } else if node.is(Kind::Block) {
            self.expr(node, 0)?;
        } else if node.is(Kind::If) || node.is(Kind::Case) {
            let case = node.is(Kind::Case);
            let selector = if case {
                self.expr(node.child(2)?, 0)?
            } else {
                None
            };
            let mut seen = HashSet::new();
            let r = node.r;
            let list = |id: u32| {
                let i = id as usize;
                &r[i + 1..i + 1 + r[i] as usize]
            };
            for &[condition, body, _, _] in list(r[node.id + 1]).as_chunks::<4>().0 {
                if condition != 0 && case {
                    for &offset in list(condition) {
                        let at = node.index(offset);
                        if let Some(ref kind) = selector {
                            let key = self.d.key(at);
                            if self.env.scope(&key).roots.contains_key(&key) {
                                return None;
                            }
                            let Some((ty, value)) = self.table.member(&key) else {
                                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                                    format!(
                                        "'{}' is not a member of enumeration {kind}",
                                        self.d.words[at]
                                    )
                                });
                                return None;
                            };
                            if ty != *kind || value < 0 || !seen.insert(value) {
                                let raw = &self.d.words[at];
                                let member = raw.split_once('#').map_or(raw.as_str(), |(_, m)| m);
                                let got = self
                                    .table
                                    .defs
                                    .get(&ty)
                                    .map_or(ty.as_str(), |def| def.name.as_str());
                                let want = self
                                    .table
                                    .defs
                                    .get(kind)
                                    .map_or(kind.as_str(), |def| def.name.as_str());
                                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                                    format!(
                                        "'{member}' belongs to {got}, but this CASE selects on {want}"
                                    )
                                });
                                return None;
                            }
                            self.out.insert(at, value.to_string());
                        } else if self.d.kinds[at] != lexer::NUM {
                            return None;
                        }
                    }
                } else if condition != 0 && self.expr(node.at(condition), 0)?.is_some() {
                    return None;
                }
                for &id in list(body) {
                    self.statement(node.at(id), depth + 1)?;
                }
            }
        } else if node.is(Kind::For) || node.is(Kind::While) || node.is(Kind::Repeat) {
            let body = if node.is(Kind::For) {
                if self.atom(node.token() + 1, true)?.is_some() {
                    return None;
                }
                4
            } else {
                2
            };
            for n in 1..body {
                if let Some(expr) = node.child(n)
                    && self.expr(expr, 0)?.is_some()
                {
                    return None;
                }
            }
            let at = node.r[node.id + body] as usize;
            for &child in &node.r[at + 1..at + 1 + node.r[at] as usize] {
                self.statement(node.at(child), depth + 1)?;
            }
        } else if !node.is(Kind::Jump) {
            return None;
        }
        Some(())
    }
}

#[test]
fn function_arguments_and_results_preserve_enum_identity() {
    let text = "TYPE Mode:(Idle,Run); Phase:(Stop,Go); END_TYPE
        FUNCTION CopyMode:Mode VAR_INPUT src:Mode; END_VAR CopyMode:=src; END_FUNCTION
        VAR m:Mode; other:Phase; END_VAR m:=CopyMode(src:=Run); m:=CopyMode(m);";
    let build =
        |src: &str| crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>());
    assert!(build(text).is_some());
    assert!(build(&text.replace("src:=Run", "src:=Go")).is_none());
    assert!(build(&text.replace("CopyMode(m)", "CopyMode(other)")).is_none());
    assert!(build(&text.replace("m:=CopyMode(m)", "other:=CopyMode(m)")).is_none());
    assert!(build(&text.replace("CopyMode:=src", "CopyMode:=1")).is_none());
}

#[test]
fn indexed_record_members_keep_their_enum_types_before_slot_selection() {
    let text =
        "TYPE Mode:(Idle,Run); State:(Stop,Go); Point:STRUCT n:INT; m:Mode; END_STRUCT; END_TYPE
        VAR points:ARRAY[1..2] OF Point; idx:INT:=1; END_VAR
        points[idx].m:=Run; points[idx].n:=points[idx].n+1;
        FOR idx:=1 TO 2 DO points[idx].m:=Idle; END_FOR;";
    let build =
        |src: &str| crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>());
    assert!(build(text).is_some());
    assert!(build(&text.replace("m:=Run", "m:=Go")).is_none());
    assert!(build(&text.replace("m:=Run", "m:=2")).is_none());
    assert!(build(&text.replace("points[idx].n+1", "points[idx].m")).is_none());
}
