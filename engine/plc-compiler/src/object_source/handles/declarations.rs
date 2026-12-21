//! Resolve declarations before allocating storage. An address never
//! requires allocating the type it points at, including a recursive type.
use super::*;

#[derive(Clone)]
pub(super) struct FieldDef {
    pub name: usize,
    pub ty: String,
    pub mode: Mode,
    pub init: Option<String>,
    pub retain: bool,
}
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum Access {
    #[default]
    Public,
    Protected,
    Private,
}

#[derive(Clone, Default)]
pub(super) struct Routine {
    pub name: usize,
    pub result: Option<String>,
    pub result_init: Option<String>,
    pub args: Vec<FieldDef>,
    pub body: Range<usize>,
    pub access: Access,
    pub abstracted: bool,
}
#[derive(Default)]
pub(super) struct Blueprint {
    pub sealed: bool,
    pub abstracted: bool,
    pub name: usize,
    pub fields: Vec<FieldDef>,
    pub inherited: usize,
    pub parent: Option<String>,
    pub ancestors: HashSet<String>,
    pub implements: Option<String>,
    pub methods: HashMap<String, Routine>,
    pub body: Range<usize>,
    pub interface: bool,
    pub block: bool,
}
#[derive(Default)]
pub(super) struct Model {
    pub edges: HashMap<usize, bool>,
    pub public: HashSet<usize>,
    pub private: HashSet<usize>,
    pub aliases: HashMap<String, String>,
    defaults: HashMap<String, String>,
    intervals: HashMap<String, crate::aggregate_source::Interval>,
    pub input_checks: HashMap<usize, crate::aggregate_source::Interval>,
    pub program: Option<usize>,
    pub objects: HashMap<String, Blueprint>,
    pub arrays: HashMap<String, (i16, i16, String)>,
    pub records: HashMap<String, Vec<FieldDef>>,
    pub enums: HashMap<String, (String, HashMap<String, i16>)>,
    pub functions: HashMap<String, Routine>,
    pub declarations: Vec<FieldDef>,
    pub globals: HashSet<String>,
    externals: Vec<(usize, String)>,
    pub start: usize,
}

pub(super) fn integer(d: &Tokens, i: &mut usize) -> Option<i16> {
    let signed = d.take(i, "-");
    let n = d.key(*i).parse::<u16>().ok()? as i32;
    *i += 1;
    i16::try_from(if signed { -n } else { n }).ok()
}

impl Model {
    fn ty(&mut self, d: &Tokens, i: &mut usize, depth: usize) -> Option<String> {
        if depth >= 10 {
            return None;
        }
        if d.take(i, "REF_TO") {
            return Some(format!("^{}", self.ty(d, i, depth + 1)?));
        }
        if d.take(i, "ARRAY") {
            d.require(i, "[")?;
            if d.take(i, "*") {
                d.require(i, "]")?;
                d.require(i, "OF")?;
                return Some(format!("[*]{}", self.ty(d, i, depth + 1)?));
            }
            let lo = integer(d, i)?;
            d.require(i, "..")?;
            let hi = integer(d, i)?;
            d.require(i, "]")?;
            d.require(i, "OF")?;
            if !(0..64).contains(&(i32::from(hi) - i32::from(lo))) {
                return None;
            }
            let item = self.ty(d, i, depth + 1)?;
            let key = format!("[{lo}..{hi}]{item}");
            self.arrays.insert(key.clone(), (lo, hi, item));
            return Some(key);
        }
        let mut name = d.key(*i).to_owned();
        if d.kinds.get(*i) != Some(&lexer::IDENT)
            && source::scalar(&name).is_none()
            && crate::function_source::members(&name).is_none()
        {
            return None;
        }
        *i += 1;
        if matches!(name.as_str(), "STRING" | "WSTRING" | "USTRING") && d.take(i, "[") {
            let n = integer(d, i)?;
            if n <= 0 {
                return None;
            }
            d.require(i, "]")?;
            name.push_str(&format!("[{n}]"));
        }
        Some(self.aliases.get(&name).cloned().unwrap_or(name))
    }

    fn fields(&mut self, d: &Tokens, i: &mut usize, scope: &str) -> Option<Vec<FieldDef>> {
        let mut fields = Vec::new();
        let mut seen = HashSet::new();
        loop {
            let (mode, end) = match d.key(*i) {
                "VAR" => (Local, "END_VAR"),
                "VAR_GLOBAL" if scope == "main" => (Local, "END_VAR"),
                "VAR_EXTERNAL" if matches!(scope, "main" | "call" | "class") => (Local, "END_VAR"),
                "VAR_TEMP" if scope == "call" || scope == "class" => (Local, "END_VAR"),
                "VAR_INPUT" => (Input, "END_VAR"),
                "VAR_OUTPUT" => (Output, "END_VAR"),
                "VAR_IN_OUT" if scope != "main" => (InOut, "END_VAR"),
                "STRUCT" if scope == "record" => (Local, "END_STRUCT"),
                _ => break,
            };
            let global = d.key(*i) == "VAR_GLOBAL";
            let external = d.key(*i) == "VAR_EXTERNAL";
            let temp = scope == "class" && d.key(*i) == "VAR_TEMP";
            *i += 1;
            let field = scope == "class"
                && mode == Local
                && !temp
                && !external
                && (d.kinds.get(*i + 1) == Some(&lexer::IDENT) || d.key(*i + 1) == "RETAIN");
            let public = field && d.take(i, "PUBLIC");
            let private = field && !public && d.take(i, "PRIVATE");
            if field && !public && !private && !d.take(i, "PROTECTED") {
                d.take(i, "INTERNAL");
            }
            let retain = !external
                && !temp
                && (scope == "main" || scope == "class" && mode == Local)
                && d.take(i, "RETAIN");
            while !d.take(i, end) {
                let mut names = vec![d.name(i)?];
                while d.take(i, ",") {
                    names.push(d.name(i)?);
                }
                d.require(i, ":")?;
                let mut initial = self.defaults.get(d.key(*i)).cloned();
                let ty = if let Some(interval) = self.intervals.get(d.key(*i)) {
                    if mode != Input || scope != "call" || d.key(*i + 1) != ";" {
                        return None;
                    }
                    let (ty, default) = interval.parameter();
                    initial = Some(default);
                    for &name in &names {
                        self.input_checks.insert(name, interval.clone());
                    }
                    *i += 1;
                    ty
                } else {
                    self.ty(d, i, 0)?
                };
                if matches!(d.key(*i), "R_EDGE" | "F_EDGE") {
                    if scope != "class" || mode != Input || ty != "BOOL" || d.key(*i + 1) != ";" {
                        return None;
                    }
                    for id in &names {
                        self.edges.insert(*id, d.key(*i) == "R_EDGE");
                    }
                    *i += 1;
                }
                let init = if d.take(i, ":=") {
                    if mode == InOut || ty.starts_with('^') {
                        return None;
                    }
                    let start = *i;
                    if d.take(i, "[") {
                        while !d.take(i, "]") {
                            if !matches!(d.kinds.get(*i), Some(&lexer::NUM)) && d.key(*i) != "," {
                                return None;
                            }
                            *i += 1;
                        }
                    } else {
                        d.take(i, "-");
                        if !matches!(d.kinds.get(*i), Some(&lexer::NUM | &lexer::STR))
                            && !matches!(d.key(*i), "TRUE" | "FALSE")
                        {
                            return None;
                        }
                        *i += 1;
                    }
                    Some(d.text[start..*i].join(""))
                } else {
                    None
                };
                d.require(i, ";")?;
                for name in names {
                    if public {
                        self.public.insert(name);
                    } else if private {
                        self.private.insert(name);
                    }
                    let key = d.key(name).to_owned();
                    if !seen.insert(key.clone()) || fields.len() >= 2048 {
                        return None;
                    }
                    if global {
                        self.globals.insert(key);
                    }
                    if external {
                        if init.is_some() || private || public {
                            return None;
                        }
                        self.externals.push((name, ty.clone()));
                        continue;
                    }
                    if temp {
                        // A block temporary is not part of its instance.
                        // Leave frames with live block temporaries to the
                        // general allocator until they have a call slot.
                        if init.is_some()
                            || !self.scalar(ty.trim_start_matches('^'))
                            || d.keys[*i..].iter().any(|k| k == d.key(name))
                        {
                            if !self.scalar(ty.trim_start_matches('^')) {
                                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                                    format!(
                                        "cannot bind temporary instance '{}' in VAR_TEMP",
                                        d.text[name]
                                    )
                                });
                            }
                            return None;
                        }
                        continue;
                    }
                    fields.push(FieldDef {
                        name,
                        ty: ty.clone(),
                        mode,
                        init: init.clone().or_else(|| initial.clone()),
                        retain,
                    });
                }
            }
            if scope == "record" {
                break;
            }
            d.take(i, ";");
        }
        Some(fields)
    }
    fn routine(
        &mut self,
        d: &Tokens,
        i: &mut usize,
        kind: &str,
        issue: &mut Option<(usize, u32, String)>,
    ) -> Option<Routine> {
        let property = matches!(kind, "PROPERTY_GET" | "PROPERTY_SET");
        let name = d.name(i)?;
        if crate::function_source::reserved(d.key(name)) {
            return None;
        }
        let result_init = self.defaults.get(d.key(*i + 1)).cloned();
        let mut result = if d.take(i, ":") {
            if d.key(*i) == "ARRAY" {
                return None;
            }
            Some(self.ty(d, i, 0)?)
        } else if kind == "FUNCTION" || property {
            if property {
                *issue = Some((
                    name,
                    0,
                    format!("property '{}' needs a type", d.text[name]),
                ));
            }
            return None;
        } else {
            None
        };
        d.take(i, ";");
        let mut args = self.fields(d, i, "call")?;
        if args
            .iter()
            .any(|a| d.key(a.name) == d.key(name) || property && a.mode != Local)
        {
            return None;
        }
        // The setter's implicit input and getter's result have the property
        // name. Both use ordinary call frames and bounded string transfers.
        if kind == "PROPERTY_SET" {
            args.insert(
                0,
                FieldDef {
                    name,
                    ty: result.take()?,
                    mode: Input,
                    init: None,
                    retain: false,
                },
            );
        }
        let body = d.until(
            i,
            match kind {
                "FUNCTION" => "END_FUNCTION",
                "METHOD" => "END_METHOD",
                _ => "END_PROPERTY",
            },
        )?;
        Some(Routine {
            name,
            result,
            result_init,
            args,
            body,
            access: Access::Public,
            abstracted: false,
        })
    }

    pub fn parse(d: &Tokens) -> Option<Self> {
        Self::read(d, &mut None)
    }

    pub fn read(d: &Tokens, issue: &mut Option<(usize, u32, String)>) -> Option<Self> {
        Self::read_unit(d, issue, false).or_else(|| {
            if d.key(0) != "TYPE" || issue.is_some() {
                return None;
            }
            Self::read_unit(d, issue, true)
        })
    }

    fn read_unit(
        d: &Tokens,
        issue: &mut Option<(usize, u32, String)>,
        resolve_aliases: bool,
    ) -> Option<Self> {
        let mut p = Self::default();
        let mut i = 0;
        let mut names = HashSet::new();
        if resolve_aliases {
            while d.take(&mut i, "TYPE") {
                d.until(&mut i, "END_TYPE")?;
                d.take(&mut i, ";");
            }
            let types = crate::aggregate_source::object_aliases(&d.text[..i])?;
            names = types.names;
            p.aliases = types.scalars;
            p.defaults = types.defaults;
        }
        let mut main = false;
        while i + 1 < d.text.len() {
            if main
                && matches!(
                    d.key(i),
                    "TYPE" | "FUNCTION" | "FUNCTION_BLOCK" | "CLASS" | "INTERFACE"
                )
            {
                return None;
            }
            if d.take(&mut i, "TYPE") {
                while !d.take(&mut i, "END_TYPE") {
                    let name = d.name(&mut i)?;
                    let key = d.key(name).to_owned();
                    if !names.insert(key.clone()) {
                        return None;
                    }
                    d.require(&mut i, ":")?;
                    if d.take(&mut i, "(") {
                        let mut values = HashMap::new();
                        loop {
                            let member = d.key(d.name(&mut i)?).to_owned();
                            let ordinal = i16::try_from(values.len()).ok()?;
                            if values.insert(member, ordinal).is_some() {
                                return None;
                            }
                            if !d.take(&mut i, ",") {
                                break;
                            }
                        }
                        d.require(&mut i, ")")?;
                        p.enums.insert(key, (d.text[name].clone(), values));
                    } else if d.key(i) == "STRUCT" {
                        let fields = p.fields(d, &mut i, "record")?;
                        if fields.is_empty() {
                            return None;
                        }
                        p.records.insert(key, fields);
                    } else if d.key(i + 1) == "(" && matches!(d.key(i), "INT" | "LINT" | "ULINT") {
                        let range =
                            crate::aggregate_source::Interval::method_type(&d.text, name, &mut i)?;
                        p.intervals.insert(key, range);
                    } else {
                        let ty = p.ty(d, &mut i, 0)?;
                        if p.scalar(&ty) || ty.starts_with('^') || p.interface(&ty) {
                            p.aliases.insert(key, ty);
                        } else {
                            p.arrays.insert(key, p.arrays.get(&ty)?.clone());
                        }
                    }
                    if !d.take(&mut i, ";") && d.key(i) != "END_TYPE" {
                        return None;
                    }
                }
                d.take(&mut i, ";");
            } else if d.take(&mut i, "FUNCTION") {
                let fun = p.routine(d, &mut i, "FUNCTION", issue)?;
                let key = d.key(fun.name).to_owned();
                if !names.insert(key.clone()) {
                    return None;
                }
                p.functions.insert(key, fun);
            } else if matches!(d.key(i), "CLASS" | "FUNCTION_BLOCK" | "INTERFACE") {
                let kind = d.key(i);
                i += 1;
                let sealed = kind != "INTERFACE" && d.take(&mut i, "FINAL");
                let abstracted = kind != "INTERFACE" && !sealed && d.take(&mut i, "ABSTRACT");
                let token = d.name(&mut i)?;
                let name = d.key(token).to_owned();
                if !names.insert(name.clone()) || crate::standard_records::kind(&name).is_some() {
                    return None;
                }
                let mut b = Blueprint {
                    sealed,
                    abstracted,
                    name: token,
                    interface: kind == "INTERFACE",
                    block: kind == "FUNCTION_BLOCK",
                    ..Default::default()
                };
                if d.take(&mut i, "EXTENDS") {
                    let base_tok = d.name(&mut i)?;
                    let parent = d.key(base_tok).to_owned();
                    let Some(base) = p.objects.get(&parent) else {
                        if d.keys.windows(4).any(|w| {
                            matches!(w[0].as_str(), "FUNCTION_BLOCK" | "CLASS" | "INTERFACE")
                                && w[1] == parent
                                && w[2] == "EXTENDS"
                                && w[3] == name
                        }) {
                            *issue = Some((
                                base_tok,
                                0,
                                format!("'{}' derives from itself", d.text[token]),
                            ));
                        }
                        return None;
                    };
                    if base.sealed {
                        *issue = Some((
                            base_tok,
                            0,
                            format!("'{}' is FINAL and cannot be extended", d.text[base.name]),
                        ));
                        return None;
                    }
                    if base.interface != b.interface || base.block != b.block {
                        *issue = Some((
                            base_tok,
                            0,
                            if b.block {
                                format!(
                                    "FUNCTION_BLOCK '{}' can only extend another FUNCTION_BLOCK, not '{}'",
                                    d.text[token], d.text[base.name]
                                )
                            } else if !b.interface {
                                format!(
                                    "CLASS '{}' can only extend another CLASS, not '{}'",
                                    d.text[token], d.text[base.name]
                                )
                            } else {
                                format!(
                                    "INTERFACE '{}' can only extend another INTERFACE, not '{}'",
                                    d.text[token], d.text[base.name]
                                )
                            },
                        ));
                        return None;
                    }
                    b.fields = base.fields.clone();
                    b.inherited = b.fields.len();
                    if b.fields
                        .iter()
                        .any(|field| p.edges.contains_key(&field.name))
                    {
                        return None;
                    }
                    if b.interface {
                        b.methods = base.methods.clone();
                        b.ancestors = base.ancestors.clone();
                        b.ancestors.insert(parent.clone());
                        let mut direct = HashSet::from([parent.clone()]);
                        while d.take(&mut i, ",") {
                            let other = d.key(d.name(&mut i)?).to_owned();
                            let interface = p.objects.get(&other)?;
                            if !interface.interface || !direct.insert(other.clone()) {
                                return None;
                            }
                            b.ancestors.insert(other);
                            b.ancestors.extend(interface.ancestors.iter().cloned());
                            for (key, method) in &interface.methods {
                                if let Some(previous) = b.methods.get(key) {
                                    if previous.name != method.name {
                                        return None;
                                    }
                                } else {
                                    b.methods.insert(key.clone(), method.clone());
                                }
                            }
                        }
                    }
                    b.parent = Some(parent);
                }
                if d.take(&mut i, "IMPLEMENTS") {
                    let base = d.key(d.name(&mut i)?).to_owned();
                    if b.interface || !p.objects.get(&base)?.interface {
                        return None;
                    }
                    b.implements = Some(base);
                }
                let start = i;
                b.fields.extend(p.fields(d, &mut i, "class")?);
                if kind == "CLASS"
                    && d.keys[start..i].iter().any(|s| {
                        matches!(
                            s.as_str(),
                            "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP"
                        )
                    })
                {
                    return None;
                }
                // Check inheritance even for a class with no instances.
                let mut field_names = HashSet::new();
                for field in &b.fields {
                    let key = d.key(field.name);
                    if field_names.contains(key)
                        && let Some(parent) = &b.parent
                    {
                        let base = p.objects.get(parent)?;
                        if base.fields.iter().any(|f| d.key(f.name) == key) {
                            *issue = Some((
                                field.name,
                                0,
                                format!(
                                    "'{}' is already a variable of '{}', which '{}' derives from",
                                    d.text[field.name], d.text[base.name], d.text[token]
                                ),
                            ));
                            return None;
                        }
                    }
                    if !field_names.insert(key)
                        || b.parent
                            .as_ref()
                            .is_some_and(|base| p.lookup(base, key).is_some())
                    {
                        return None;
                    }
                }
                if b.interface && !b.fields.is_empty() {
                    return None;
                }
                let end = format!("END_{kind}");
                let member = |i: usize| {
                    matches!(d.key(i), "METHOD" | "PROPERTY_GET" | "PROPERTY_SET")
                        && matches!(d.kinds.get(i + 1), Some(&lexer::IDENT | &lexer::KW))
                };
                // A block can have members on either side of one
                // uninterrupted body, including after a restored import.
                while d.key(i) != end {
                    if !member(i) {
                        if !b.block || !b.body.is_empty() {
                            return None;
                        }
                        let first = i;
                        while !member(i) && d.key(i) != end {
                            if d.key(i).is_empty() {
                                return None;
                            }
                            i += 1;
                        }
                        b.body = first..i;
                        continue;
                    }
                    let kind = d.key(i);
                    i += 1;
                    let access = if d.take(&mut i, "PUBLIC") {
                        Access::Public
                    } else if d.take(&mut i, "PRIVATE") {
                        Access::Private
                    } else if d.take(&mut i, "PROTECTED") || kind != "METHOD" && !b.interface {
                        Access::Protected
                    } else {
                        Access::Public
                    };
                    if b.interface && access != Access::Public {
                        return None;
                    }
                    let overrides = d.take(&mut i, "OVERRIDE");
                    let method_abstract = d.take(&mut i, "ABSTRACT");
                    let mut m = p.routine(d, &mut i, kind, issue)?;
                    m.access = access;
                    m.abstracted = method_abstract;
                    let raw = d.key(m.name);
                    if b.interface && !m.body.is_empty() {
                        return None;
                    }
                    if b.fields.iter().any(|f| d.key(f.name) == raw) {
                        *issue = Some((
                            m.name,
                            0,
                            format!(
                                "'{}' is a variable of '{}', and a method cannot share its name",
                                d.text[m.name], d.text[token]
                            ),
                        ));
                        return None;
                    }
                    if let Some(f) = m
                        .args
                        .iter()
                        .find(|a| crate::standard_records::kind(&a.ty).is_some() && a.mode == Local)
                    {
                        *issue = Some((
                            f.name,
                            0,
                            format!(
                                "method '{}' declares '{}', which holds a function-block instance: a method's variables start over on every call, so declare it in the function block",
                                d.text[m.name], d.text[f.name]
                            ),
                        ));
                        return None;
                    }
                    let prior = |k: &str| {
                        b.methods
                            .get(k)
                            .or_else(|| b.parent.as_ref().and_then(|base| p.lookup(base, k)))
                    };
                    let get = format!("GET:{raw}");
                    let set = format!("SET:{raw}");
                    let key = match kind {
                        "METHOD" if prior(&get).is_none() && prior(&set).is_none() => {
                            raw.to_owned()
                        }
                        "PROPERTY_GET" if prior(raw).is_none() => {
                            if let Some(setter) = prior(&set)
                                && m.result.as_ref()? != &setter.args.first()?.ty
                            {
                                *issue = Some((
                                    m.name,
                                    0,
                                    format!(
                                        "property '{}' getter and setter must have the same type",
                                        d.text[m.name]
                                    ),
                                ));
                                return None;
                            }
                            get
                        }
                        "PROPERTY_SET" if prior(raw).is_none() => {
                            if let Some(getter) = prior(&get)
                                && getter.result.as_ref()? != &m.args.first()?.ty
                            {
                                *issue = Some((
                                    m.name,
                                    0,
                                    format!(
                                        "property '{}' getter and setter must have the same type",
                                        d.text[m.name]
                                    ),
                                ));
                                return None;
                            }
                            set
                        }
                        _ => {
                            *issue = Some((
                                m.name,
                                0,
                                format!(
                                    "'{}' shares its name with another member of '{}'",
                                    d.text[m.name], d.text[token]
                                ),
                            ));
                            return None;
                        }
                    };
                    if let Some(prev) = b.parent.as_ref().and_then(|n| p.lookup(n, &key)) {
                        if !compatible(d, &p.input_checks, prev, &m) {
                            let base = p.objects.get(b.parent.as_ref()?)?;
                            *issue = Some((
                                m.name,
                                0,
                                format!(
                                    "method '{}' overrides the one of '{}', so it takes and returns exactly what that one does",
                                    d.text[m.name], d.text[base.name]
                                ),
                            ));
                            return None;
                        }
                        if prev.access == Access::Private || access != prev.access {
                            return None;
                        }
                    } else if overrides {
                        *issue = Some((
                            m.name,
                            0,
                            format!(
                                "'{}' inherits no method of that name to override",
                                d.text[token]
                            ),
                        ));
                        return None;
                    }
                    if b.methods.insert(key, m).is_some() {
                        *issue = Some((
                            i.saturating_sub(1),
                            0,
                            format!("property or method '{}' is declared twice", d.text[token]),
                        ));
                        return None;
                    }
                }
                d.require(&mut i, &end)?;
                d.take(&mut i, ";");
                if !b.abstracted && !b.interface {
                    let mut anc = b.parent.as_deref();
                    while let Some(base_name) = anc {
                        if let Some(base) = p.objects.get(base_name) {
                            for (mkey, m) in &base.methods {
                                if m.abstracted && !b.methods.contains_key(mkey) {
                                    *issue = Some((
                                        token,
                                        0,
                                        format!(
                                            "'{}' is not ABSTRACT, so it implements method '{}'",
                                            d.text[token], d.text[m.name]
                                        ),
                                    ));
                                    return None;
                                }
                            }
                            anc = base.parent.as_deref();
                        } else {
                            break;
                        }
                    }
                }
                p.objects.insert(name.clone(), b);
                let mut interface = p.objects.get(&name)?.implements.as_ref();
                while let Some(base) = interface {
                    let specification = p.objects.get(base)?;
                    for (method, sig) in &specification.methods {
                        let Some(implementation) = p.lookup(&name, method) else {
                            *issue = Some((
                                token,
                                0,
                                format!(
                                    "'{}' IMPLEMENTS {}, and has no method '{}'",
                                    d.text[token], d.text[specification.name], d.text[sig.name]
                                ),
                            ));
                            return None;
                        };
                        if !compatible(d, &p.input_checks, sig, implementation) {
                            *issue = Some((
                                implementation.name,
                                0,
                                format!(
                                    "method '{}' of '{}' implements the one of interface {}, so it takes and returns exactly what that one does",
                                    d.text[implementation.name],
                                    d.text[token],
                                    d.text[specification.name]
                                ),
                            ));
                            return None;
                        }
                        if implementation.access != Access::Public {
                            *issue = Some((
                                implementation.name,
                                0,
                                format!(
                                    "method '{}' of '{}' implements {} and must be PUBLIC",
                                    d.text[implementation.name],
                                    d.text[token],
                                    d.text[specification.name]
                                ),
                            ));
                            return None;
                        }
                    }
                    interface = specification.parent.as_ref();
                }
            } else if matches!(
                d.key(i),
                "VAR_GLOBAL" | "VAR_EXTERNAL" | "VAR" | "VAR_INPUT" | "VAR_OUTPUT"
            ) {
                let start = i;
                let decls = p.fields(d, &mut i, "main")?;
                main |= d.keys[start..i]
                    .iter()
                    .any(|k| matches!(k.as_str(), "VAR" | "VAR_INPUT" | "VAR_OUTPUT"));
                p.declarations.extend(decls);
            } else {
                break;
            }
        }
        if d.take(&mut i, "PROGRAM") {
            if main || p.globals.len() != p.declarations.len() {
                return None;
            }
            let name = d.name(&mut i)?;
            if names.contains(d.key(name)) {
                return None;
            }
            p.program = Some(name);
            let start = i;
            let locals = p.fields(d, &mut i, "main")?;
            if d.key(i) == "VAR_TEMP" {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "cannot bind a temporary instance in VAR_TEMP".into()
                });
                return None;
            }
            if d.keys[start..i].iter().any(|k| k == "VAR_GLOBAL") {
                return None;
            }
            p.declarations.extend(locals);
        }
        p.start = i;
        // A function result can name a scalar alias declared later in the
        // same library. Resolve it before validating the storage graph.
        for function in p.functions.values_mut() {
            if let Some(result) = &mut function.result
                && let Some(ty) = p.aliases.get(result)
                && source::scalar(ty).is_some()
            {
                result.clone_from(ty);
            }
        }
        // Externals borrow the global cells, including every member of
        // an array. No shadow field is allocated in the call frame.
        for (at, ty) in &p.externals {
            let name = d.key(*at);
            if !p.globals.contains(name)
                || !p
                    .declarations
                    .iter()
                    .any(|f| d.key(f.name) == name && f.ty == *ty)
            {
                return None;
            }
        }
        for f in &p.declarations {
            if let Some(b) = p.objects.get(&f.ty)
                && b.abstracted
            {
                let name = &d.text[b.name];
                *issue = Some((
                    f.name,
                    0,
                    format!(
                        "'{name}' is ABSTRACT, so nothing is an instance of it: declare an instance of a block derived from it (or a REF_TO {name})"
                    ),
                ));
                return None;
            }
        }
        for ty in p
            .declarations
            .iter()
            .map(|f| &f.ty)
            .chain(p.records.values().flatten().map(|f| &f.ty))
            .chain(p.objects.values().flat_map(|b| &b.fields).map(|f| &f.ty))
            .chain(
                p.functions
                    .values()
                    .chain(p.objects.values().flat_map(|b| b.methods.values()))
                    .flat_map(|r| r.args.iter().map(|f| &f.ty).chain(&r.result)),
            )
            .chain(p.arrays.values().map(|(_, _, item)| item))
        {
            let base = ty.strip_prefix("[*]").unwrap_or(ty).trim_start_matches('^');
            if !p.scalar(base)
                && crate::function_source::members(base).is_none()
                && !p.enums.contains_key(base)
                && !p.records.contains_key(base)
                && !p.arrays.contains_key(base)
                && !p.objects.contains_key(base)
            {
                return None;
            }
        }
        let mut complete = HashSet::new();
        let mut visiting = HashSet::new();
        for ty in p
            .records
            .keys()
            .chain(p.objects.keys())
            .chain(p.arrays.keys())
        {
            p.storage(ty, &mut visiting, &mut complete)?;
        }
        Some(p)
    }

    // Value fields contribute to the storage graph. A reference contributes
    // only its own handle, allowing a link back to the containing record.
    fn storage<'a>(
        &'a self,
        ty: &'a str,
        visiting: &mut HashSet<&'a str>,
        complete: &mut HashSet<&'a str>,
    ) -> Option<()> {
        if ty.starts_with('^')
            || complete.contains(ty)
            || self.scalar(ty)
            || self.interface(ty)
            || self.enums.contains_key(ty)
        {
            return Some(());
        }
        if visiting.len() >= 48 || !visiting.insert(ty) {
            return None;
        }
        if let Some((_, _, item)) = self.arrays.get(ty) {
            self.storage(item, visiting, complete)?;
        } else {
            let fields = self
                .records
                .get(ty)
                .or_else(|| self.objects.get(ty).map(|b| &b.fields))?;
            for f in fields.iter().filter(|f| f.mode != InOut) {
                self.storage(&f.ty, visiting, complete)?;
            }
        }
        visiting.remove(ty);
        complete.insert(ty);
        Some(())
    }
    pub fn lookup(&self, name: &str, method: &str) -> Option<&Routine> {
        self.owner(name, method).map(|(_, r)| r)
    }
    pub fn owner(&self, name: &str, method: &str) -> Option<(&str, &Routine)> {
        let (mut key, mut b) = self.objects.get_key_value(name)?;
        for _ in 0..32 {
            if let Some(m) = b.methods.get(method) {
                return Some((key, m));
            }
            (key, b) = self.objects.get_key_value(b.parent.as_ref()?)?;
        }
        None
    }
    pub fn property(&self, ty: &str, name: &str) -> bool {
        self.objects.contains_key(ty)
            && (self.lookup(ty, &format!("GET:{name}")).is_some()
                || self.lookup(ty, &format!("SET:{name}")).is_some())
    }
    pub fn interface(&self, ty: &str) -> bool {
        self.objects.get(ty).is_some_and(|b| b.interface)
    }
    pub fn scalar(&self, ty: &str) -> bool {
        source::scalar(ty.split('[').next().unwrap_or("")).is_some()
    }
    pub fn subtype(&self, from: &str, to: &str) -> bool {
        let mut current = Some(from);
        for _ in 0..32 {
            let Some(key) = current else {
                break;
            };
            if key == to {
                return true;
            }
            let Some(b) = self.objects.get(key) else {
                break;
            };
            if b.ancestors.contains(to) {
                return true;
            }
            if let Some(interface) = &b.implements
                && self.subtype(interface, to)
            {
                return true;
            }
            current = b.parent.as_deref();
        }
        false
    }
}

fn compatible(
    d: &Tokens,
    checks: &HashMap<usize, crate::aggregate_source::Interval>,
    a: &Routine,
    b: &Routine,
) -> bool {
    let signature = |f: &Routine| {
        f.args
            .iter()
            .filter(|v| v.mode != Local)
            .map(|v| {
                (
                    d.key(v.name),
                    v.ty.clone(),
                    v.mode,
                    checks.get(&v.name).map(|r| r.name.as_str()),
                )
            })
            .collect::<Vec<_>>()
    };
    a.result == b.result && signature(a) == signature(b)
}
