//! Resolve references as typed identities, including reference fields in
//! aggregates and temporary call frames. The generated code consists of
//! normal scalar assignments, calls, control flow and checked faults.
use super::*;
mod calls;
mod declarations;
mod issues;
mod recursion;
mod storage;
use declarations::{FieldDef, Model, Routine, integer};
pub(super) use issues::{members, unknown_parameter};
use storage::{Cell, Place, Value, guard};

#[derive(Default)]
struct Scope {
    vars: HashMap<String, Place>,
    receiver: Option<usize>,
    owner: Option<String>,
    returned: Option<String>,
    resume: Option<(Range<usize>, Place)>,
}

struct Context<'a> {
    d: &'a Tokens,
    p: &'a Model,
    cells: Vec<Cell>,
    globals: HashMap<String, Place>,
    bindings: HashMap<(usize, String), Place>,
    array_slots: HashMap<(usize, String), String>,
    declarations: String,
    body: String,
    names: Vec<String>,
    counter: usize,
    active: HashSet<usize>,
    checked: HashSet<usize>,
    conditional: usize,
    budget: usize,
}

impl Context<'_> {
    fn limit(&mut self) -> Option<()> {
        self.budget = self.budget.checked_sub(1)?;
        (self.declarations.len() + self.body.len() < MAX_DOCUMENT && self.counter < 4096)
            .then_some(())
    }

    // Check against the method's declaring class, even on a derived receiver.
    fn own_field(&self, s: &Scope, key: &str) -> Option<bool> {
        let owner = self.p.objects.get(s.owner.as_ref()?)?;
        let Some(i) = owner.fields.iter().position(|f| self.d.key(f.name) == key) else {
            return Some(false);
        };
        if i < owner.inherited && self.p.private.contains(&owner.fields[i].name) {
            return None;
        }
        Some(true)
    }
    // An uncalled routine still needs writable storage for each IN_OUT
    // argument while its body is checked. No actual call uses this frame.
    fn check_body(
        &mut self,
        routine: &Routine,
        receiver: Option<usize>,
        owner: Option<&str>,
    ) -> Option<()> {
        self.body.push_str("IF FALSE THEN\n");
        let mut args = Vec::new();
        for arg in routine.args.iter().filter(|item| item.mode == InOut) {
            let id = self.allocate(&arg.ty, None, Some(arg), false, 0)?;
            args.push(calls::Actual {
                label: Some(self.d.key(arg.name).to_owned()),
                output: false,
                value: Value::Place(self.place(id)),
            });
        }
        self.run(routine, receiver, &args, owner)?;
        self.body.push_str("END_IF;\n");
        Some(())
    }
    fn lookup(&self, s: &Scope, key: &str) -> Option<Place> {
        if let Some(p) = s.vars.get(key) {
            return Some(p.clone());
        }
        if let Some(id) = s.receiver {
            if let Some(p) = self.bindings.get(&(id, key.to_owned())) {
                return Some(p.clone());
            }
            if self.own_field(s, key)? {
                return Some(self.pulse(self.child(&self.place(id), key)?));
            }
        }
        self.globals.get(key).cloned()
    }

    fn access(&mut self, s: &Scope, token: usize) -> Option<Place> {
        let key = self.d.key(token);
        let place = self.lookup(s, key)?;
        if !s.vars.contains_key(key)
            && let Some(id) = s.receiver
            && let Some(slot) = self.array_slots.get(&(id, key.to_owned()))
            && !place
                .targets
                .iter()
                .any(|(_, id)| self.cells[*id].temporary)
        {
            let at = self.d.offsets[token];
            self.body.push_str(&format!(
                "IF {slot}=0 THEN OIP_FN_UNBOUND_ARRAY_AT_{at}(); END_IF;\n"
            ));
        }
        Some(place)
    }

    fn element(&mut self, p: Place, s: &Scope, i: &mut usize) -> Option<Place> {
        let d = self.d;
        let (lo, hi, item) = self.p.arrays.get(&p.ty)?.clone();
        if matches!(d.key(*i), "LOWER_BOUND" | "UPPER_BOUND") {
            let lower = d.key(*i) == "LOWER_BOUND";
            *i += 1;
            d.require(i, "(")?;
            let field = d.name(i)?;
            if self.access(s, field)?.ty != p.ty {
                return None;
            }
            d.require(i, ",")?;
            d.require(i, "1")?;
            d.require(i, ")")?;
            d.require(i, "]")?;
            return self.child(&p, &(if lower { lo } else { hi }).to_string());
        }
        if d.kinds.get(*i) == Some(&lexer::NUM) || d.key(*i) == "-" {
            let n = integer(d, i)?;
            d.require(i, "]")?;
            if (lo..=hi).contains(&n) {
                return self.child(&p, &n.to_string());
            }
            if !self.handle(&item) {
                return None;
            }
            let index = self.scratch("INT")?;
            self.body.push_str(&format!(
                "{index}:={n}; OIP_FN_ARRAY_BOUND({index}, {lo}, {hi});\n"
            ));
            return self.child(&p, &lo.to_string());
        }
        let at = d.offsets[*i];
        let value = self.expr(s, i, 1, 0)?;
        d.require(i, "]")?;
        if let Value::Place(p) = &value
            && !crate::source::scalar(&p.ty).is_some_and(|ty| ty.number() && !ty.real())
        {
            return None;
        }
        let int = matches!(&value, Value::Place(p) if p.ty == "INT");
        let source = self.scalar(value)?;
        let index = if int {
            self.scratch("INT")?
        } else {
            // The fault reports a value wider than INT from this pair of slots.
            self.counter += 1;
            let n = self.counter;
            self.declarations.push_str(&format!(
                "VAR OIP_PAD_RANGE_{n}:LINT; OIP_PAD_DELTA_{n}:DINT; END_VAR\n"
            ));
            self.limit()?;
            format!("OIP_PAD_RANGE_{n}")
        };
        self.body.push_str(&format!("{index}:={source}; IF ({index}<{lo}) OR ({index}>{hi}) THEN OIP_FN_ARRAY_BOUND_AT_{at}({index}, {lo}, {hi}); END_IF;\n"));
        let mut targets = Vec::new();
        for n in lo..=hi {
            let child = self.child(&p, &n.to_string())?;
            for (test, id) in child.targets {
                if targets.len() >= 128 {
                    return None;
                }
                targets.push((guard(&test, &format!("{index}={n}")), id));
            }
        }
        Some(Place {
            ty: item,
            targets,
            readonly: p.readonly,
        })
    }

    fn property(
        &mut self,
        s: &Scope,
        receiver: Place,
        field: &str,
        parent: Option<&str>,
        set: bool,
    ) -> Option<Value> {
        if set {
            if receiver.readonly {
                return None;
            }
            Some(Value::Setter {
                receiver,
                name: format!("SET:{field}"),
                parent: parent.map(str::to_owned),
            })
        } else {
            self.method(s, receiver, &format!("GET:{field}"), &[], parent)
        }
    }

    fn primary(&mut self, s: &Scope, i: &mut usize, depth: usize) -> Option<Value> {
        if depth > 32 {
            return None;
        }
        self.limit()?;
        let d = self.d;
        if let Some((site, child)) = &s.resume
            && *i == site.start
        {
            *i = site.end;
            return Some(Value::Place(child.clone()));
        }
        if d.take(i, "(") {
            let v = self.expr(s, i, 1, depth + 1)?;
            d.require(i, ")")?;
            return Some(v);
        }
        if d.take(i, "NULL") {
            return Some(Value::Null);
        }
        if d.take(i, "REF") {
            d.require(i, "(")?;
            let Value::Place(p) = self.primary(s, i, depth + 1)? else {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "cannot take REF() of a CONSTANT or expression".into()
                });
                return None;
            };
            d.require(i, ")")?;
            let (code, borrowed) = self.address(&p)?;
            return Some(Value::Handle {
                ty: format!("^{}", p.ty),
                code,
                borrowed,
            });
        }
        if matches!(d.key(*i), "NOT" | "-" | "+") {
            let op = d.key(*i);
            *i += 1;
            let value = self.primary(s, i, depth + 1)?;
            let text = self.scalar(value)?;
            return Some(Value::Scalar(format!("({op} {text})")));
        }
        if matches!(d.kinds.get(*i), Some(&lexer::NUM | &lexer::STR))
            || matches!(d.key(*i), "TRUE" | "FALSE")
        {
            *i += 1;
            return Some(Value::Scalar(d.text[*i - 1].clone()));
        }
        let token = d.name(i)?;
        let key = d.key(token);
        if d.key(*i) == "(" {
            if matches!(key, "LOWER_BOUND" | "UPPER_BOUND") {
                *i += 1;
                let array = d.name(i)?;
                let actual = self.access(s, array)?;
                let (lo, hi, _) = self.p.arrays.get(&actual.ty)?;
                let bound = if key == "LOWER_BOUND" { *lo } else { *hi };
                d.require(i, ",")?;
                d.require(i, "1")?;
                d.require(i, ")")?;
                let value = self.scratch("DINT")?;
                self.body.push_str(&format!("{value}:={bound};\n"));
                return Some(Value::Scalar(value));
            }
            let args = self.arguments(s, i, depth)?;
            if let Some(f) = self.p.functions.get(key) {
                return self.run(f, None, &args, None);
            }
            if let Some(id) = s.receiver
                && self.p.lookup(&self.cells[id].ty, key).is_some()
            {
                return self.method(s, self.place(id), key, &args, None);
            }
            if crate::function_source::reserved(key) {
                let mut text = Vec::new();
                for a in args {
                    if a.output {
                        return None;
                    }
                    let value = self.scalar(a.value)?;
                    text.push(match a.label {
                        Some(pin) => format!("{pin}:={value}"),
                        None => value,
                    });
                }
                return Some(Value::Scalar(format!("{key}({})", text.join(","))));
            }
            let p = self.lookup(s, key)?;
            self.block(&p, &args)?;
            return Some(Value::Void);
        }
        if !s.vars.contains_key(key)
            && let Some(id) = s.receiver
            && let Some(owner) = s.owner.as_ref()
            && self.p.property(owner, key)
        {
            return self.property(s, self.place(id), key, None, d.key(*i) == ":=");
        }
        if self.lookup(s, key).is_none()
            && self
                .p
                .enums
                .values()
                .any(|(_, members)| members.contains_key(key))
        {
            return Some(Value::Enumerator(key.to_owned()));
        }
        let mut current = matches!(key, "THIS" | "SUPER");
        let mut parent = None;
        let mut p = if current {
            if key == "SUPER" {
                d.require(i, "^")?;
                parent = Some(
                    self.p
                        .objects
                        .get(s.owner.as_ref()?)?
                        .parent
                        .as_ref()?
                        .as_str(),
                );
            }
            self.place(s.receiver?)
        } else {
            self.access(s, token)?
        };
        loop {
            if d.take(i, "^") {
                p = self.indirect(&p, false)?;
            } else if d.take(i, "[") {
                p = self.element(p, s, i)?;
            } else if d.key(*i) == "(" {
                // SUPER runs the base body in the same instance. Calls to
                // methods in that body still dispatch to the concrete type.
                if let Some(base) = parent {
                    if d.key(*i + 1) != ")" {
                        return None;
                    }
                    p.ty = base.to_owned();
                } else if current || p.readonly {
                    return None;
                }
                let args = self.arguments(s, i, depth)?;
                self.block(&p, &args)?;
                return Some(Value::Void);
            } else if d.take(i, ".") {
                let field = d.key(d.name(i)?);
                if d.key(*i) == "(" {
                    let args = self.arguments(s, i, depth)?;
                    return self.method(s, p, field, &args, parent);
                }
                let ty = if current {
                    parent.or(s.owner.as_deref())?
                } else {
                    &p.ty
                };
                if self.p.property(ty, field) {
                    return self.property(s, p, field, parent, d.key(*i) == ":=");
                }
                if parent.is_some() || (current && !self.own_field(s, field)?) {
                    return None;
                }
                let object = self.p.objects.get(&p.ty);
                let restricted = object.is_some_and(|class| {
                    !class
                        .fields
                        .iter()
                        .any(|f| d.key(f.name) == field && self.p.public.contains(&f.name))
                });
                p = self.child(&p, field)?;
                if current {
                    p = self.pulse(p);
                }
                p.readonly |= restricted && !current;
                if restricted
                    && !current
                    && p.targets
                        .iter()
                        .any(|(_, id)| self.cells[*id].mode != Output)
                {
                    return None;
                }
            } else {
                break;
            }
            current = false;
        }
        if parent.is_some() {
            return None;
        }
        Some(Value::Place(p))
    }

    fn pointer_ty<'a>(&self, value: &'a Value) -> Option<&'a str> {
        match value {
            Value::Handle { ty, .. } => Some(ty),
            Value::Place(p) if self.handle(&p.ty) => Some(&p.ty),
            _ => None,
        }
    }

    fn expr(&mut self, s: &Scope, i: &mut usize, min: u8, depth: usize) -> Option<Value> {
        let d = self.d;
        let mut left = self.primary(s, i, depth)?;
        loop {
            let op = d.key(*i);
            let priority = match op {
                "OR" => 1,
                "XOR" => 2,
                "AND" | "&" => 3,
                "=" | "<>" | "<" | ">" | "<=" | ">=" => 4,
                "+" | "-" => 5,
                "*" | "/" | "MOD" => 6,
                _ => break,
            };
            if priority < min {
                break;
            }
            let at = d.offsets[*i];
            *i += 1;
            // Preserve the left operand across a method that can change it.
            if let Value::Place(p) = &left
                && self.p.scalar(&p.ty)
            {
                let text = self.read(p)?;
                let ty = p.ty.clone();
                let tmp = self.scratch(&ty)?;
                self.body.push_str(&format!("{tmp}:={text};\n"));
                left = Value::Scalar(tmp);
            } else if let Value::Place(p) = &left
                && self.handle(&p.ty)
            {
                let (text, borrowed) = self.handle_value(&left, &p.ty)?;
                let tmp = self.scratch("DINT")?;
                self.body.push_str(&format!("{tmp}:={text};\n"));
                left = Value::Handle {
                    ty: p.ty.clone(),
                    code: tmp,
                    borrowed,
                };
            }
            let right = self.expr(s, i, priority + 1, depth + 1)?;
            let (a, b) =
                if let Some(ty) = self.pointer_ty(&left).or_else(|| self.pointer_ty(&right)) {
                    if !matches!(op, "=" | "<>") {
                        return None;
                    }
                    (
                        self.handle_value(&left, ty)?.0,
                        self.handle_value(&right, ty)?.0,
                    )
                } else {
                    (self.scalar(left)?, self.scalar(right)?)
                };
            // Only these can fault. An inlined body no longer shows where its operator stood.
            let site = if matches!(op, "/" | "MOD") {
                format!("(*OIP_FN_AT_{at}*) ")
            } else {
                String::new()
            };
            left = Value::Scalar(format!("({a} {op} {site}{b})"));
            self.limit()?;
        }
        Some(left)
    }

    fn statements(&mut self, s: &Scope, range: Range<usize>) -> Option<()> {
        let d = self.d;
        let mut i = range.start;
        let mut control = Vec::new();
        // RETURN exits this invocation only. The guard also encloses any
        // helper calls emitted while lowering an assignment or condition.
        let guard = s
            .returned
            .as_ref()
            .map(|flag| format!("NOT {flag}"))
            .unwrap_or_default();
        while i < range.end {
            self.limit()?;
            match d.key(i) {
                "IF" => {
                    i += 1;
                    self.begin(&guard);
                    let expr = self.expr(s, &mut i, 1, 0)?;
                    let cond = self.scalar(expr)?;
                    d.require(&mut i, "THEN")?;
                    control.push("IF");
                    self.conditional += 1;
                    self.body.push_str(&format!("IF {cond} THEN\n"));
                }
                "ELSE" => {
                    if control.pop()? != "IF" {
                        return None;
                    }
                    control.push("ELSE");
                    i += 1;
                    self.body.push_str("ELSE\n");
                }
                "END_IF" => {
                    if !matches!(control.pop()?, "IF" | "ELSE") {
                        return None;
                    }
                    i += 1;
                    d.require(&mut i, ";")?;
                    self.body.push_str("END_IF;\n");
                    self.end(&guard);
                    self.conditional -= 1;
                }
                "RETURN" => {
                    let flag = s.returned.as_ref()?;
                    i += 1;
                    d.require(&mut i, ";")?;
                    self.body.push_str(&format!("{flag}:=TRUE;\n"));
                }
                "FOR" => {
                    if !guard.is_empty() {
                        return None;
                    }
                    i += 1;
                    let key = d.key(d.name(&mut i)?);
                    let p = self.lookup(s, key)?;
                    if p.ty != "INT" {
                        return None;
                    }
                    let counter = self.read(&p)?;
                    d.require(&mut i, ":=")?;
                    let lo = integer(d, &mut i)?;
                    d.require(&mut i, "TO")?;
                    let hi = integer(d, &mut i)?;
                    d.require(&mut i, "DO")?;
                    control.push("FOR");
                    self.conditional += 1;
                    self.body
                        .push_str(&format!("FOR {counter}:={lo} TO {hi} DO\n"));
                }
                "END_FOR" => {
                    if control.pop()? != "FOR" {
                        return None;
                    }
                    i += 1;
                    d.require(&mut i, ";")?;
                    self.body.push_str("END_FOR;\n");
                    self.conditional -= 1;
                }
                _ => {
                    self.begin(&guard);
                    let start = i;
                    let lhs = self.primary(s, &mut i, 0)?;
                    if d.take(&mut i, ":=") {
                        if i >= 2 && d.key(i - 2) == ")" {
                            return None;
                        }
                        let rhs = self.expr(s, &mut i, 1, 0)?;
                        match lhs {
                            Value::Place(p) => self.write(&p, rhs)?,
                            Value::Setter {
                                receiver,
                                name,
                                parent,
                            } => {
                                let input = calls::Actual {
                                    label: None,
                                    output: false,
                                    value: rhs,
                                };
                                self.method(s, receiver, &name, &[input], parent.as_deref())?;
                            }
                            _ => return None,
                        }
                    } else if i == start || d.key(i - 1) != ")" || d.key(start) == "REF" {
                        return None;
                    }
                    d.require(&mut i, ";")?;
                    self.end(&guard);
                }
            }
            if control.len() > 32 {
                return None;
            }
        }
        (i == range.end && control.is_empty()).then_some(())
    }
}

pub(super) fn expand(d: &Tokens) -> Option<(String, Vec<String>)> {
    if d.keys.len() > 12000
        || d.keys.iter().any(|k| {
            (k.starts_with("OIP_") && !k.starts_with("OIP_CONST_") && !k.starts_with("OIP_NS_"))
                || k.len() > 256
        })
    {
        return None;
    }
    let p = Model::parse(d)?;
    let mut ctx = Context {
        d,
        p: &p,
        cells: vec![],
        globals: HashMap::new(),
        bindings: HashMap::new(),
        array_slots: HashMap::new(),
        declarations: String::new(),
        body: String::new(),
        names: vec![],
        counter: 0,
        active: HashSet::new(),
        checked: HashSet::new(),
        conditional: 0,
        budget: 30000,
    };
    let mut scope = Scope::default();
    let mut program_at = 0;
    for f in &p.declarations {
        let name = d.key(f.name);
        let id = ctx.allocate(&f.ty, Some(d.text[f.name].clone()), Some(f), false, 0)?;
        let mut var = ctx.place(id);
        var.readonly = name.starts_with("OIP_CONST_");
        if p.globals.contains(name) {
            // Aggregate globals have one generated declaration per leaf.
            // Keep them all outside the program's instance storage.
            let generated = ctx.declarations.split_off(program_at);
            for decl in generated.lines() {
                ctx.declarations.push_str("VAR_GLOBAL ");
                ctx.declarations.push_str(decl.strip_prefix("VAR ")?);
                ctx.declarations.push('\n');
            }
            program_at = ctx.declarations.len();
            ctx.globals.insert(name.to_owned(), var.clone());
        } else if ctx.globals.len() < p.globals.len() {
            return None;
        }
        if scope.vars.insert(name.to_owned(), var).is_some() {
            return None;
        }
    }
    let mut end = d.keys.len() - 1;
    let mut configuration = None;
    if let Some(name) = p.program {
        if let Some(start) = (p.start..end).find(|&i| d.key(i) == "CONFIGURATION") {
            // A single configured instance owns this closed set of handles.
            // Multiple instances would require disjoint address identities.
            if d.keys[start..end]
                .iter()
                .filter(|k| k.as_str() == "PROGRAM")
                .count()
                != 1
            {
                return None;
            }
            configuration = Some(d.text[start..end].join(" "));
            end = start;
        }
        if d.key(end.checked_sub(1)?) == ";" {
            end -= 1;
        }
        end = end.checked_sub(1)?;
        if d.key(end) != "END_PROGRAM" {
            return None;
        }
        ctx.declarations
            .insert_str(program_at, &format!("PROGRAM {}\n", d.text[name]));
    }
    ctx.statements(&scope, p.start..end)?;
    // A rejected unused definition must not disappear from the program.
    // Verify uncalled methods on an unreachable receiver so the ordinary
    // scalar checker still checks their expressions and output transfers.
    let mut classes = p.objects.keys().collect::<Vec<_>>();
    classes.sort();
    for key in classes {
        let class = &p.objects[key];
        if class.interface {
            continue;
        }
        if !class.body.is_empty() && !ctx.checked.contains(&class.body.start) {
            return None;
        }
        let mut methods = class.methods.values().collect::<Vec<_>>();
        methods.sort_by_key(|m| m.name);
        for method in methods {
            if !ctx.checked.contains(&method.name) {
                let receiver = ctx.allocate(key, None, None, false, 0)?;
                ctx.check_body(method, Some(receiver), Some(key))?;
            }
        }
    }
    let mut functions = p.functions.values().collect::<Vec<_>>();
    functions.sort_by_key(|f| f.name);
    for function in functions {
        if !ctx.checked.contains(&function.name) {
            ctx.check_body(function, None, None)?;
        }
    }
    ctx.declarations.push_str(&ctx.body);
    if p.program.is_some() {
        ctx.declarations.push_str("END_PROGRAM\n");
    }
    if let Some(text) = configuration {
        ctx.declarations.push_str(&text);
    }
    ctx.limit()?;
    Some((ctx.declarations, ctx.names))
}

#[cfg(test)]
mod tests {
    #[test]
    fn reference_formals_never_capture_local_storage() {
        for section in ["VAR_INPUT", "VAR_OUTPUT"] {
            for assignment in ["r:=REF(n);", "local:=REF(n); r:=local;"] {
                let src = format!(
                    "FUNCTION Bad:INT {section} r:REF_TO INT; END_VAR
                    VAR n:INT; local:REF_TO INT; END_VAR {assignment} END_FUNCTION"
                );
                assert!(
                    crate::Compiler::default()
                        .compile(&src.encode_utf16().collect::<Vec<_>>())
                        .is_none(),
                    "{src}"
                );
            }
        }
        compile(
            "FUNCTION ReadIt:INT VAR_INPUT r:REF_TO INT; END_VAR ReadIt:=r^; END_FUNCTION
          VAR n,x:INT; END_VAR x:=ReadIt(REF(n));",
        );
    }

    #[test]
    fn forwarded_open_array_bound_comes_from_the_callers_type() {
        let src = "TYPE Row:ARRAY[-3..-1] OF INT; END_TYPE
           FUNCTION SetLast:DINT VAR_IN_OUT data:ARRAY[*] OF INT; END_VAR
           data[UPPER_BOUND(data,1)]:=data[LOWER_BOUND(data,1)]+2;
           SetLast:=UPPER_BOUND(data,1); END_FUNCTION
           CLASS Worker METHOD PUBLIC Offset:DINT VAR_IN_OUT items:ARRAY[*] OF INT; END_VAR
           Offset:=SetLast(data:=items); END_METHOD END_CLASS
           VAR w:Worker; a:Row:=[8,9,0]; x,y:DINT; END_VAR
           x:=w.Offset(a); y:=a[-1];";
        compile(src);
        let bad = src.replace(
            "SetLast:=UPPER_BOUND(data,1)",
            "SetLast:=UPPER_BOUND(data,2)",
        );
        assert!(
            crate::Compiler::default()
                .compile(&bad.encode_utf16().collect::<Vec<_>>())
                .is_none()
        );
    }

    #[test]
    fn recursive_methods_have_independent_frames_and_a_depth_guard() {
        let src = "FUNCTION_BLOCK F METHOD Fact:DINT VAR_INPUT n:DINT; END_VAR
            VAR mine:DINT; END_VAR mine:=n;
            IF n<=1 THEN Fact:=1; RETURN; END_IF;
            Fact:=Fact(n:=n-1)*mine;
            END_METHOD END_FUNCTION_BLOCK VAR f:F; r:DINT; END_VAR r:=f.Fact(n:=10);";
        let (text, _) = super::super::lower(src).expect("lower recursion");
        assert_eq!(text.matches("OIP_FN_METHOD_DEPTH()").count(), 1);
        assert_eq!(text.matches("END_WHILE;").count(), 2);
        compile(src);
        compile(
            "FUNCTION_BLOCK F METHOD Down:INT VAR_INPUT n:INT; END_VAR
            Down:=Down(n:=n+1); END_METHOD END_FUNCTION_BLOCK
            VAR f:F; r:INT; END_VAR r:=f.Down(n:=0);",
        );
        compile(
            "FUNCTION_BLOCK F METHOD Sum:INT VAR_INPUT a,b:INT; END_VAR
            IF b<=0 THEN Sum:=a; RETURN; END_IF; Sum:=b+THIS.Sum(b-1,a);
            END_METHOD END_FUNCTION_BLOCK VAR f:F; r:INT; END_VAR r:=f.Sum(1,3);",
        );
        for invalid in [
            src.replace("n:=n-1", "missing:=n-1"),
            src.replace("*mine", "*Fact(n:=2)"),
            src.replace("n:=n-1", "n:=TRUE"),
            src.replace("mine:=n", "unknown:=n"),
        ] {
            assert!(
                crate::Compiler::default()
                    .compile(&invalid.encode_utf16().collect::<Vec<_>>())
                    .is_none()
            );
        }
    }

    #[test]
    fn constant_declarations_preserve_reference_safety() {
        let src="FUNCTION ReadIt:INT VAR_INPUT r:REF_TO INT; END_VAR ReadIt:=r^; END_FUNCTION
          VAR n:INT; END_VAR VAR CONSTANT fixed:INT:=2; END_VAR VAR wrong:BOOL; END_VAR n:=ReadIt(NULL);";
        compile(src);
        compile(&src.replace("n:=ReadIt(NULL);", ""));
        for target in ["fixed", "wrong"] {
            let invalid = src.replace("ReadIt(NULL)", &format!("ReadIt(REF({target}))"));
            assert!(
                crate::Compiler::default()
                    .compile(&invalid.encode_utf16().collect::<Vec<_>>())
                    .is_none()
            );
        }
    }

    #[test]
    fn bounded_unicode_through_a_reference_keeps_its_capacity() {
        let src = "TYPE Point:STRUCT x:INT; END_STRUCT END_TYPE
            VAR p:Point; a:ARRAY[1..2] OF REF_TO Point; refs:ARRAY[0..2] OF REF_TO USTRING[4];
            msg:USTRING[4]; n:INT; END_VAR
            a[1]:=REF(p); a[2]:=a[1]; a[2]^.x:=a[1]^.x+2; n:=p.x;
            refs[0]:=REF(msg); refs[0]^:=USTRING#'😀x';";
        let image = compile(src);
        assert_eq!(
            image
                .main
                .fields
                .iter()
                .find(|f| f.name == "msg")
                .unwrap()
                .capacity,
            4
        );
        let bad = src.replace("msg:USTRING[4]", "msg:USTRING[5]");
        assert!(
            crate::Compiler::default()
                .compile(&bad.encode_utf16().collect::<Vec<_>>())
                .is_none()
        );
    }

    #[test]
    fn return_stops_only_the_current_method_and_preserves_enum_identity() {
        let src = "TYPE Mode:(Idle,Busy); END_TYPE
            FUNCTION_BLOCK M VAR label:STRING[8]:='motor'; END_VAR
              METHOD Name:STRING[8] Name:=label; END_METHOD
              METHOD State:Mode VAR_INPUT x:INT; END_VAR State:=Idle;
                IF x>0 THEN State:=Busy; RETURN; END_IF; State:=Idle;
              END_METHOD
              METHOD Half:REAL VAR_INPUT x:REAL; END_VAR Half:=x/2.0; END_METHOD
            END_FUNCTION_BLOCK
            VAR m:M; s:STRING[8]; st:Mode; h:REAL; END_VAR
            s:=m.Name(); st:=m.State(x:=3); h:=m.Half(x:=3.0);";
        let image = compile(src);
        assert!(image.main.fields.iter().any(|f| f.name == "st"));
        assert!(image.main.fields.iter().any(|f| f.name == "m.label"));
        for bad in [
            src.replace("State:=Busy", "State:=1"),
            src.replace("State:=Idle", "State:=None"),
            src.replace("s:=m.Name()", "s:=m.label"),
        ] {
            assert!(
                crate::Compiler::default()
                    .compile(&bad.encode_utf16().collect::<Vec<_>>())
                    .is_none()
            );
        }
    }

    #[test]
    fn properties_dispatch_as_methods_with_typed_inputs_and_results() {
        compile(
            "INTERFACE IReading
                PROPERTY_GET Reading : INT END_PROPERTY
                PROPERTY_SET Reading : INT END_PROPERTY END_INTERFACE
            CLASS Gauge IMPLEMENTS IReading VAR PRIVATE raw:INT; END_VAR
                PROPERTY_GET PUBLIC Reading:INT Reading:=raw; END_PROPERTY
                PROPERTY_SET PUBLIC Reading:INT raw:=LIMIT(0, Reading, 100); END_PROPERTY END_CLASS
            VAR meter:Gauge; dial:IReading; result:INT; END_VAR
            dial:=meter; dial.Reading:=105; result:=meter.Reading+dial.Reading;",
        );
        compile(
            "FUNCTION_BLOCK Meter VAR PRIVATE value:DINT; END_VAR
                PROPERTY_GET PUBLIC Reading:DINT Reading:=value; END_PROPERTY
                PROPERTY_SET PUBLIC Reading:DINT value:=Reading; END_PROPERTY
                METHOD PUBLIC AddOne Reading:=THIS.Reading+1; END_METHOD END_FUNCTION_BLOCK
            FUNCTION_BLOCK Offset EXTENDS Meter
                PROPERTY_GET PUBLIC OVERRIDE Reading:DINT Reading:=SUPER^.Reading+2; END_PROPERTY
            END_FUNCTION_BLOCK
            VAR meters:ARRAY[1..2] OF Offset; i:INT:=2; a,b:DINT; END_VAR
            meters[i].Reading:=10; meters[i].AddOne(); a:=meters[1].Reading; b:=meters[i].Reading;",
        );
        compile(
            "FUNCTION_BLOCK Buffer VAR stored:STRING[4]; END_VAR
                PROPERTY_SET PUBLIC Label:STRING[4] stored:=Label; END_PROPERTY
                PROPERTY_GET PUBLIC Label:STRING[4] VAR scratch:STRING[4]; END_VAR
                    scratch:=stored; Label:=scratch; END_PROPERTY END_FUNCTION_BLOCK
            VAR box:Buffer; got:STRING; END_VAR box.Label:='abcde'; got:=box.Label;",
        );
    }

    #[test]
    fn properties_enforce_access_type_and_address_rules() {
        let get = "PROPERTY_GET PUBLIC Reading:INT Reading:=2; END_PROPERTY";
        let set = "PROPERTY_SET PUBLIC Reading:INT raw:=Reading; END_PROPERTY";
        for (members, body) in [
            (get.to_owned(), "meter.Reading:=3;"),
            (set.to_owned(), "n:=meter.Reading;"),
            (get.replace("PUBLIC", ""), "n:=meter.Reading;"),
            (set.replace("PUBLIC", "PRIVATE"), "meter.Reading:=3;"),
            (format!("{get} {}", set.replace("INT", "DINT")), ""),
            (format!("{get} {get}"), ""),
            (format!("{get} METHOD Reading END_METHOD"), ""),
            (get.to_owned(), "ptr:=REF(meter.Reading);"),
            (get.to_owned(), "n:=meter.Reading();"),
            (get.replace(":INT", ""), ""),
            (set.to_owned(), "meter.Reading:=TRUE;"),
        ] {
            let src = format!(
                "FUNCTION_BLOCK Gauge VAR raw:INT; END_VAR {members} END_FUNCTION_BLOCK
                VAR meter:Gauge; n:INT; ptr:REF_TO INT; END_VAR {body}"
            );
            assert!(
                crate::Compiler::default()
                    .compile(&src.encode_utf16().collect::<Vec<_>>())
                    .is_none(),
                "{src}"
            );
        }
    }

    #[test]
    fn private_and_protected_calls_resolve_against_the_declaring_class() {
        let src = "CLASS Base VAR PRIVATE hidden:INT; END_VAR VAR PROTECTED shared:INT; END_VAR
            METHOD PRIVATE Secret:INT Secret:=hidden; END_METHOD
            METHOD PROTECTED ReadValue:INT ReadValue:=Secret(); END_METHOD END_CLASS
            CLASS Child EXTENDS Base METHOD PUBLIC Total:INT Total:=THIS.shared+ReadValue(); END_METHOD END_CLASS
            VAR c:Child; x:INT; END_VAR x:=c.Total();";
        compile(src);
        for invalid in [
            src.replace("+ReadValue()", "+Secret()"),
            src.replace("c.Total()", "c.ReadValue()"),
        ] {
            assert!(
                crate::Compiler::default()
                    .compile(&invalid.encode_utf16().collect::<Vec<_>>())
                    .is_none(),
                "{invalid}"
            );
        }
    }

    #[test]
    fn derived_methods_cannot_read_private_fields_but_inherited_methods_can() {
        for read in ["n", "THIS.n"] {
            let src = format!(
                "CLASS B VAR PRIVATE n:INT; END_VAR END_CLASS
                CLASS D EXTENDS B METHOD Get:INT Get:={read}; END_METHOD END_CLASS
                VAR obj:D; x:INT; END_VAR x:=obj.Get();"
            );
            assert!(
                crate::Compiler::default()
                    .compile(&src.encode_utf16().collect::<Vec<_>>())
                    .is_none(),
                "{src}"
            );
        }
        compile(
            "CLASS B VAR PRIVATE n:INT; END_VAR VAR PROTECTED m:INT; END_VAR
            METHOD Get:INT Get:=THIS.n+n; END_METHOD END_CLASS
            CLASS D EXTENDS B METHOD ReadValue:INT ReadValue:=m+THIS.m; END_METHOD END_CLASS
            VAR obj:D; x:INT; END_VAR x:=obj.Get()+obj.ReadValue();",
        );
    }

    #[test]
    fn reject_inherited_field_collisions_even_when_unused() {
        let src = "FUNCTION_BLOCK B VAR x:INT; END_VAR END_FUNCTION_BLOCK
            FUNCTION_BLOCK D EXTENDS B VAR X:DINT; END_VAR END_FUNCTION_BLOCK";
        assert!(
            crate::Compiler::default()
                .compile(&src.encode_utf16().collect::<Vec<_>>())
                .is_none()
        );
    }

    fn compile(src: &str) -> crate::Image {
        crate::Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap_or_else(|| panic!("handle lowering failed for {src}"))
    }

    #[test]
    fn inherited_body_on_an_indexed_instance_and_forward_result_alias() {
        let source = "FUNCTION_BLOCK Base VAR_OUTPUT n:INT; END_VAR n:=n+1; END_FUNCTION_BLOCK
            FUNCTION_BLOCK Derived EXTENDS Base SUPER^(); END_FUNCTION_BLOCK
            FUNCTION Make:Count Make:=4; END_FUNCTION TYPE Count:INT; END_TYPE
            VAR stations:ARRAY[1..2] OF Derived; got:INT; END_VAR
            stations[1](); got:=stations[1].n+Make();";
        compile(source);
        for invalid in [
            source.replace("SUPER^()", "SUPER^(1)"),
            source.replace("Make:Count", "Make:Bad"),
            source.replace("stations[1]()", "stations[3]()"),
        ] {
            assert!(
                crate::Compiler::default()
                    .compile(&invalid.encode_utf16().collect::<Vec<_>>())
                    .is_none()
            );
        }
    }

    #[test]
    fn method_calls_observe_the_previous_input_sampling() {
        let source = "FUNCTION_BLOCK Count VAR_INPUT pulse:BOOL R_EDGE; END_VAR
            METHOD Read:BOOL Read:=pulse; END_METHOD END_FUNCTION_BLOCK
            VAR c:Count; sig,total:BOOL; END_VAR c(pulse:=sig); total:=c.Read();";
        compile(source);
        let (text, names) = super::super::lower(source).unwrap();
        assert!(names.iter().any(|s| s.starts_with("c.pulse#edge:")));
        assert!(names.iter().any(|s| s.starts_with("c.pulse#was:")));
        assert_eq!(text.matches("AND NOT").count(), 1);
    }
    #[test]
    fn copy_nested_and_rebind_references() {
        let image = compile(
            "TYPE Data : STRUCT value : INT; next:REF_TO Data; END_STRUCT; END_TYPE
        VAR first,other:Data; p:REF_TO INT; pp:REF_TO REF_TO INT; x:INT; ok:BOOL; END_VAR
        first.next:=REF(other); p:=REF(first.next^.value); pp:=REF(p);
        pp^^:=42; x:=other.value; pp^:=NULL; ok:=p=NULL;",
        );
        assert!(image.main.fields.iter().any(|f| f.name == "x"));
        assert!(
            image
                .main
                .fields
                .iter()
                .filter(|f| f.name.starts_with("OIP_FN_"))
                .all(|f| f.hidden)
        );
        compile(
            "VAR refs,others:ARRAY[1..3] OF REF_TO INT; x:INT; END_VAR
            others[1]:=REF(x); refs:=others; others[1]:=NULL; refs[1]^:=5;",
        );
    }
    #[test]
    fn lifetime_checked_reference_results() {
        compile(
            "FUNCTION Pick:REF_TO INT VAR_INPUT value:REF_TO INT; take:BOOL; END_VAR
           IF take THEN Pick:=value; END_IF; END_FUNCTION
           VAR a:INT; p:REF_TO INT; empty:BOOL; END_VAR
           p:=Pick(REF(a),TRUE); p^:=7; empty:=Pick(p,FALSE)=NULL;",
        );
        for body in [
            "Bad:=REF(n);",
            "r:=REF(n); Bad:=r;",
            "r:=REF(n); Bad:=REF(r^);",
        ] {
            let src = format!(
                "FUNCTION Bad:REF_TO INT VAR n:INT; r:REF_TO INT; END_VAR {body} END_FUNCTION VAR p:REF_TO INT; END_VAR p:=Bad();"
            );
            assert!(
                crate::Compiler::default()
                    .compile(&src.encode_utf16().collect::<Vec<_>>())
                    .is_none(),
                "{body}"
            );
        }
    }
    #[test]
    fn class_dispatch_through_a_copied_interface() {
        compile("INTERFACE I METHOD Value:INT END_METHOD END_INTERFACE
          CLASS C IMPLEMENTS I VAR n:INT; END_VAR METHOD PUBLIC Value:INT n:=n+1; Value:=n; END_METHOD
          METHOD Self:I Self:=THIS; END_METHOD END_CLASS
          CLASS D EXTENDS C METHOD OVERRIDE Value:INT Value:=SUPER^.Value()+10; END_METHOD END_CLASS
          TYPE Item:STRUCT source:I; END_STRUCT; END_TYPE
          VAR c:D; a,b:Item; x:INT; END_VAR a.source:=c.Self(); b:=a; a.source:=NULL; x:=b.source.Value();");
    }
    #[test]
    fn null_references_and_array_bounds_are_runtime_faults() {
        compile("VAR p:REF_TO INT; END_VAR p^:=1;");
        compile("VAR a:ARRAY[0..1] OF REF_TO INT; END_VAR a[2]:=NULL;");
        compile(
            "VAR an:INT; index:INT:=1; selections:ARRAY[1..2] OF REF_TO INT; END_VAR
           selections[index]:=REF(an); selections[1]^:=5;",
        );
    }
}
