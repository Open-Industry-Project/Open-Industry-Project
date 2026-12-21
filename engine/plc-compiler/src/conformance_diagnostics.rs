//! Recover errors that need both declaration types and the unexpanded
//! statement locations. Only diagnose operands whose types are known.
use super::{Doc, HashMap, HashSet, Var, blocks, lexer, source};
use crate::{Scalar, diagnostics::CONFIGURATION, source_body::calendar};

struct Symbols<'a> {
    locals: &'a HashMap<(usize, String), &'a Var>,
    globals: &'a HashMap<String, &'a Var>,
}

impl<'a> Symbols<'a> {
    fn get(&self, d: &Doc, at: usize) -> Option<&'a Var> {
        let key = d.keys.get(at)?;
        self.locals
            .get(&(*d.scopes.get(at)?, key.clone()))
            .or_else(|| self.globals.get(key))
            .copied()
    }
    fn atom(&self, d: &Doc, at: usize) -> Option<Scalar> {
        let key = d.key(at);
        if let Some(v) = self.get(d, at) {
            if v.rank > 0 || v.kind.starts_with("REF_TO ") {
                return None;
            }
            return source::scalar(d.key(v.ty)).or_else(|| calendar::type_name(d.key(v.ty)));
        }
        if matches!(key, "TRUE" | "FALSE") {
            return Some(Scalar::Bool);
        }
        if d.kind(at) != lexer::NUM {
            return None;
        }
        if source::duration(key).is_some() {
            return Some(Scalar::Time);
        }
        let (number, real) = source::number(key)?;
        if real {
            Some(Scalar::Real)
        } else {
            i16::try_from(number as i128).ok().map(|_| Scalar::Int)
        }
    }
}

impl Doc<'_> {
    pub(super) fn check_statements(
        &mut self,
        end: usize,
        vars: &[Var],
        locals: &HashMap<(usize, String), &Var>,
        globals: &HashMap<String, &Var>,
    ) {
        let symbols = Symbols { locals, globals };
        if end > 65536 {
            return;
        }
        self.controller(end, vars);
        self.values(end, vars, &symbols);
    }

    fn config_issue(&mut self, at: usize, length: u32, message: impl Into<String>) {
        let before = self.errors.len();
        self.report(at, length, message);
        if let Some(error) = self.errors.get_mut(before) {
            error.length |= CONFIGURATION;
        }
    }

    fn task_errors(&mut self, name: usize) {
        let Some(args) = self.args(name + 1) else {
            return;
        };
        let mut pins = vec![];
        for &at in &args {
            if self.key(at + 1) != ":=" {
                return;
            }
            let id = match self.key(at) {
                "SINGLE" => 1,
                "INTERVAL" => 2,
                "PRIORITY" => 3,
                _ => 0,
            };
            let text = self.key(at + 2);
            let (kind, value) = if id == 1 {
                (0, 0.)
            } else if !matches!(self.key(at + 3), "," | ")") {
                return;
            } else if let Some(ms) = source::duration(text) {
                (1, ms)
            } else if let Some((number, false)) = source::number(text) {
                (2, number)
            } else {
                (0, 0.)
            };
            let bits = value.to_bits();
            pins.push([id, kind, bits as u32, (bits >> 32) as u32]);
        }
        let [issue, arg, ..] = crate::configuration::task(&pins);
        let at = args
            .get(arg.wrapping_sub(1) as usize)
            .copied()
            .unwrap_or(name);
        let id = self.spelling(at);
        match issue {
            1 => self.config_issue(
                at,
                0,
                format!("a TASK takes SINGLE, INTERVAL and PRIORITY, not '{id}'"),
            ),
            2 => self.config_issue(at, 0, format!("{id} is given twice")),
            3 => self.config_issue(
                at,
                0,
                "a TASK's arguments come in the order SINGLE, INTERVAL, PRIORITY",
            ),
            4 => self.config_issue(
                at,
                0,
                format!("TASK '{id}' needs an INTERVAL or a SINGLE trigger"),
            ),
            5 => self.config_issue(
                at + 2,
                1,
                "a TASK INTERVAL must be a duration literal here, such as T#10ms",
            ),
            6 => self.config_issue(at + 2, 1, "a TASK INTERVAL must be longer than zero"),
            7 => self.config_issue(
                at,
                0,
                format!("TASK '{id}' needs a PRIORITY (0 is the highest)"),
            ),
            8 => self.config_issue(
                at + 2,
                1,
                "a TASK PRIORITY must be a whole number, 0 or more",
            ),
            _ => {}
        }
    }

    fn controller(&mut self, end: usize, vars: &[Var]) {
        let Some(config) =
            (0..end).find(|&i| self.key(i) == "CONFIGURATION" && self.kind(i + 1) == lexer::IDENT)
        else {
            return;
        };
        let global_names = vars
            .iter()
            .filter(|v| self.key(v.section) == "VAR_GLOBAL")
            .map(|v| (self.keys[v.name].clone(), v.name))
            .collect::<HashMap<_, _>>();
        for v in vars {
            if v.scope == 0
                && matches!(self.key(v.section), "VAR" | "VAR_INPUT" | "VAR_OUTPUT")
                && let Some(&g) = global_names.get(self.key(v.name))
            {
                self.report(v.name,0,format!("'{}' is outside every POU, which makes it a top-level variable, and VAR_GLOBAL '{}' already has that name",self.spelling(v.name),self.spelling(g)));
            }
        }
        let mut programs = HashSet::new();
        let mut statement = None;
        let mut in_type = false;
        for i in 0..config {
            if self.declarations[i] || self.scopes[i] != 0 {
                continue;
            }
            match self.key(i) {
                "TYPE" => in_type = true,
                "END_TYPE" => in_type = false,
                "PROGRAM" if self.kind(i + 1) == lexer::IDENT => {
                    programs.insert(self.keys[i + 1].clone());
                }
                _ if !in_type
                    && statement.is_none()
                    && self.kind(i) == lexer::IDENT
                    && self.key(i + 1) == ":="
                    && (i == 0
                        || matches!(
                            self.key(i - 1),
                            "END_VAR" | ";" | "END_PROGRAM" | "END_FUNCTION" | "END_FUNCTION_BLOCK"
                        )) =>
                {
                    statement = Some(i)
                }
                _ => {}
            }
        }
        let mut tasks = HashMap::new();
        let mut names = HashMap::new();
        let mut runner = None;
        let mut i = config + 2;
        while i < end {
            if self.declarations[i] {
                i += 1;
                continue;
            }
            match self.key(i) {
                "RESOURCE" | "END_RESOURCE" => tasks.clear(),
                "TASK" if self.kind(i + 1) == lexer::IDENT && self.key(i + 2) == "(" => {
                    if let Some(prev) = tasks.insert(self.keys[i + 1].clone(), i + 1) {
                        let id = self.spelling(i + 1);
                        let first = self.spelling(prev);
                        let mut message = format!("duplicate task '{id}'");
                        if id != first {
                            message.push_str(&format!(
                                " ('{first}' is already declared; identifiers are case-insensitive)"
                            ));
                        }
                        self.config_issue(i + 1, 0, message);
                    }
                    self.task_errors(i + 1);
                    i = self.pairs.get(&(i + 2)).copied().unwrap_or(i);
                }
                "PROGRAM" => {
                    let name =
                        i + 1 + usize::from(matches!(self.key(i + 1), "RETAIN" | "NON_RETAIN"));
                    if self.kind(name) != lexer::IDENT {
                        return;
                    }
                    if let Some(prev) = names.insert(self.keys[name].clone(), name) {
                        let id = self.spelling(name);
                        let first = self.spelling(prev);
                        let mut message = format!("duplicate program instance '{id}'");
                        if id != first {
                            message.push_str(&format!(
                                " ('{first}' is already declared; identifiers are case-insensitive)"
                            ));
                        }
                        self.config_issue(name, 0, message);
                    }
                    let mut after = name + 1;
                    if self.key(after) == "WITH" {
                        if self.kind(after + 1) != lexer::IDENT {
                            return;
                        }
                        if !tasks.contains_key(self.key(after + 1)) {
                            let target = self.key(after + 1);
                            let declared_later = (after + 2..self.keys.len().saturating_sub(1))
                                .take_while(|&k| {
                                    !matches!(self.key(k), "END_RESOURCE" | "END_CONFIGURATION")
                                })
                                .any(|k| self.key(k) == "TASK" && self.key(k + 1) == target);
                            self.config_issue(
                                after + 1,
                                0,
                                if declared_later {
                                    "TASK is declared before the PROGRAM instances".into()
                                } else {
                                    format!("unknown TASK '{}'", self.spelling(after + 1))
                                },
                            );
                        }
                        after += 2;
                    }
                    if self.key(after) == ";" {
                        if let Some(first) = runner {
                            self.config_issue(name,0,format!("the code outside every POU runs from one PROGRAM instance, and '{}' already runs it",self.spelling(first)));
                        } else {
                            runner = Some(name);
                        }
                    } else if self.key(after) == ":"
                        && self.kind(after + 1) == lexer::IDENT
                        && !programs.contains(self.key(after + 1))
                        && self.key(after + 2) != "."
                    {
                        let ty = self.spelling(after + 1);
                        let msg = match self
                            .defs
                            .get(self.key(after + 1))
                            .map(|&at| self.key(at - 1))
                        {
                            Some("FUNCTION_BLOCK") => {
                                format!("'{ty}' is a FUNCTION_BLOCK, not a PROGRAM")
                            }
                            Some("FUNCTION") => format!("'{ty}' is a FUNCTION, not a PROGRAM"),
                            _ => format!("unknown PROGRAM '{ty}'"),
                        };
                        self.config_issue(after + 1, 0, msg);
                    }
                    i = after;
                }
                _ => {}
            }
            i += 1;
        }
        if let Some(at) = statement
            && runner.is_none()
        {
            self.config_issue(at,1,"this is outside every POU, and no PROGRAM instance runs that code: run it from one that names no type (PROGRAM Main WITH <task>;), or move it into a PROGRAM");
        }
    }
    fn values(&mut self, end: usize, vars: &[Var], symbols: &Symbols) {
        let mut enums = HashMap::new();
        for &def in self.defs.values() {
            if self.key(def + 1) == ":"
                && self.key(def + 2) == "("
                && let Some(args) = self.args(def + 2)
            {
                for a in args {
                    enums.insert(self.keys[a].clone(), def);
                }
            }
        }
        for v in vars {
            let Some(at) = v.init else { continue };
            let Some(&def) = self.defs.get(self.key(v.ty)) else {
                continue;
            };
            if self.key(def + 2) == "("
                && let Some(&other) = enums.get(self.key(at))
                && def != other
                && self.key(at + 1) == ";"
                && symbols.get(self, at).is_none()
            {
                self.report(
                    at,
                    1,
                    format!(
                        "cannot initialise '{}' of type enumeration {} with enumeration {}",
                        self.spelling(v.name),
                        self.spelling(def),
                        self.spelling(other)
                    ),
                );
            }
            if self.key(def + 2) == "STRUCT"
                && self.key(at) == "("
                && let Some(args) = self.args(at)
            {
                for arg in args {
                    if self.key(arg + 1) != ":=" || !matches!(self.key(arg + 3), "," | ")") {
                        continue;
                    }
                    let Some(f) = (def + 3..end)
                        .take_while(|&i| self.key(i) != "END_STRUCT")
                        .find(|&i| self.key(i) == self.key(arg) && self.key(i + 1) == ":")
                    else {
                        continue;
                    };
                    if let (Some(dst), Some(src)) =
                        (source::scalar(self.key(f + 2)), symbols.atom(self, arg + 2))
                        && src == Scalar::Bool
                        && dst.number()
                    {
                        self.report(
                            arg + 2,
                            1,
                            format!(
                                "cannot assign BOOL to '{}' field '{}' of type {}",
                                self.spelling(v.name),
                                self.spelling(f),
                                self.key(f + 2)
                            ),
                        );
                    }
                }
            }
        }
        let mut counters = vec![];
        let mut i = 0;
        while i < end && self.errors.len() < 100 {
            let at = i;
            i += 1;
            if self.kind(at) == lexer::QUALIFIED
                && let Some((ty, member)) = self.spelling(at).split_once('#')
                && let Some(&def) = self.defs.get(&ty.to_ascii_uppercase())
                && self.key(def + 2) == "("
                && enums.get(&member.to_ascii_uppercase()) != Some(&def)
            {
                self.report(
                    at,
                    0,
                    format!(
                        "'{member}' is not a member of enumeration {}",
                        self.spelling(def)
                    ),
                );
            }
            if self.declarations[at] {
                continue;
            }
            match self.key(at) {
                "CONFIGURATION" if self.kind(i) == lexer::IDENT => break,
                "LADDER" if self.key(i) != ":=" => {
                    if let Some(stop) = (i..end).find(|&n| self.key(n) == "END_LADDER") {
                        self.rungs(i, stop, symbols);
                        i = stop + 1;
                    }
                    continue;
                }
                "FOR" if self.key(i + 1) == ":=" => {
                    counters.push(i);
                    continue;
                }
                "END_FOR" => {
                    counters.pop();
                }
                _ => {}
            }
            if matches!(
                self.key(at),
                "END_IF" | "END_FOR" | "END_WHILE" | "UNTIL" | "ELSE" | "ELSIF"
            ) && at >= 2
                && self.key(at - 2) == ":="
                && matches!(
                    self.kind(at - 1),
                    lexer::IDENT | lexer::NUM | lexer::STR | lexer::KW
                )
            {
                self.report(at, 1, "expected ';'");
            }
            if self.kind(at) != lexer::IDENT || at > 0 && self.key(at - 1) == "." {
                continue;
            }
            if self.key(i) == "(" {
                self.arguments_at(at, symbols);
            }
            let Some(v) = symbols.get(self, at) else {
                continue;
            };
            let mut j = i;
            if self.key(i) == "[" {
                let Some(&close) = self.pairs.get(&i) else {
                    continue;
                };
                j = close + 1;
            }
            if self.key(j) == "." {
                let user_output = self.defs.get(self.key(v.ty)).is_some_and(|&def| {
                    self.key(def - 1) == "FUNCTION_BLOCK"
                        && symbols
                            .locals
                            .get(&(def, self.keys[j + 1].clone()))
                            .is_some_and(|field| self.key(field.section) == "VAR_OUTPUT")
                });
                if user_output
                    || blocks::kind(self.key(v.ty))
                        .and_then(blocks::pins)
                        .is_some_and(|pins| pins.iter().any(|p| p.2 == 2 && p.0 == self.key(j + 1)))
                {
                    let mut after = j + 2;
                    while matches!(self.key(after), "." | "[") {
                        if self.key(after) == "." {
                            after += 2;
                        } else if let Some(end) = self.pairs.get(&after) {
                            after = *end + 1;
                        } else {
                            break;
                        }
                    }
                    if self.key(after) == ":=" {
                        self.report(
                            at,
                            1,
                            format!(
                                "cannot assign to function-block output '{}'",
                                self.spelling(j + 1)
                            ),
                        );
                    }
                }
                continue;
            }
            if self.key(i) != ":=" || at > 0 && matches!(self.key(at - 1), "FOR" | "(" | ",") {
                continue;
            }
            if counters.iter().any(|&c| self.key(c) == self.key(at)) {
                self.report(
                    at,
                    0,
                    format!(
                        "cannot assign to FOR control variable '{}' inside its own loop",
                        self.spelling(at)
                    ),
                );
            }
            if self.key(i + 2) == ";"
                && let Some(rhs) = symbols.get(self, i + 1)
            {
                self.direct_copy(at, v, rhs);
            }
            if self.key(i + 4) == ";"
                && let Some(a) = symbols.atom(self, i + 1)
                && let Some(b) = symbols.atom(self, i + 3)
            {
                self.clock_op(i + 2, a, b);
            }
        }
    }

    fn direct_copy(&mut self, at: usize, a: &Var, b: &Var) {
        let da = self.defs.get(self.key(a.ty)).copied();
        let db = self.defs.get(self.key(b.ty)).copied();
        let kind = |def: Option<usize>| def.map_or("", |i| self.key(i + 2));
        let label = |var: &Var, def: Option<usize>| {
            if var.rank > 0 {
                var.kind.clone()
            } else {
                def.map_or_else(|| var.kind.clone(), |i| self.spelling(i).to_owned())
            }
        };
        if a.rank == 0 && b.rank == 0 && da != db && kind(da) == "STRUCT" && kind(db) == "STRUCT"
            || (a.rank == 0 && b.rank > 0 && kind(da) == "ARRAY")
            || (b.rank == 0 && a.rank > 0 && kind(db) == "ARRAY")
        {
            self.report(
                at,
                0,
                format!(
                    "cannot assign {} to '{}' of type {}",
                    label(b, db),
                    self.spelling(at),
                    label(a, da)
                ),
            );
        } else if let (Some(target), Some(value)) = (da, db)
            && self.key(target - 1) == "INTERFACE"
            && matches!(self.key(value - 1), "CLASS" | "FUNCTION_BLOCK")
            && !matches!(self.key(value + 1), "EXTENDS" | "IMPLEMENTS")
        {
            self.report(
                at + 2,
                1,
                format!(
                    "'{}' is a {}, which does not implement {}",
                    self.spelling(at + 2),
                    self.spelling(value),
                    self.spelling(target)
                ),
            );
        }
    }
    fn arguments_at(&mut self, at: usize, symbols: &Symbols) {
        use crate::diagnostics::ty_name;
        let Some(args) = self.args(at + 1) else {
            return;
        };
        let key = self.keys[at].clone();
        if let Some(&def) = self.defs.get(&key)
            && self.key(def - 1) == "FUNCTION"
        {
            for a in args {
                if self.key(a + 1) == ":="
                    && !symbols
                        .locals
                        .get(&(def, self.keys[a].clone()))
                        .is_some_and(|v| {
                            matches!(
                                self.key(v.section),
                                "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT"
                            )
                        })
                {
                    self.report(
                        a + 2,
                        1,
                        format!(
                            "'{}' has no input '{}'",
                            self.spelling(def),
                            self.spelling(a)
                        ),
                    );
                    break;
                }
            }
            return;
        }
        if let Some(v) = symbols.get(self, at)
            && let Some(kind) = blocks::kind(self.key(v.ty))
            && let Some(pins) = blocks::pins(kind)
        {
            for a in args {
                if self.key(a + 1) != ":=" || !matches!(self.key(a + 3), "," | ")") {
                    continue;
                }
                let Some((pin, _, _)) = pins
                    .iter()
                    .find(|p| p.0 == self.key(a) && p.1 == Scalar::Time && p.2 == 1)
                else {
                    continue;
                };
                if let Some(got) = symbols.atom(self, a + 2)
                    && got.number()
                {
                    self.report(
                        a,
                        1,
                        format!(
                            "cannot assign {} to {} input '{pin}' of type TIME",
                            ty_name(got),
                            self.key(v.ty)
                        ),
                    );
                }
            }
            return;
        }
        if let Some((from, to)) = key.split_once("_TO_")
            && matches!(from, "STRING" | "WSTRING" | "USTRING")
            && source::scalar(to).is_some()
            && let [a] = args[..]
            && self.key(a + 1) == ")"
            && let Some(ty) = symbols.atom(self, a)
            && matches!(ty, Scalar::String | Scalar::Wstring | Scalar::Ustring)
            && Some(ty) != source::scalar(from)
        {
            let got = ty_name(ty);
            self.report(
                at,
                0,
                format!("{key} converts from {from}, got {got} (write {got}_TO_{from}(...) first)"),
            );
        }
        if matches!(key.as_str(), "ADD" | "SUB")
            && let [a, b] = args[..]
            && self.key(a + 1) == ","
            && self.key(b + 1) == ")"
            && let (Some(left), Some(right)) = (symbols.atom(self, a), symbols.atom(self, b))
            && (left == Scalar::Time && right.number() || right == Scalar::Time && left.number())
        {
            let op = if key == "ADD" { "+" } else { "-" };
            self.report(
                at,
                0,
                format!(
                    "'{key}': {op} needs both operands to be TIME, got {} and {}",
                    ty_name(left),
                    ty_name(right)
                ),
            );
        }
    }

    fn clock_op(&mut self, at: usize, a: Scalar, b: Scalar) {
        use crate::diagnostics::ty_name;
        use Scalar::*;
        match (self.key(at),a,b) {
            ("+",Date,Time)=>self.report(at,1,"a DATE has no time of day to add a TIME to; make it a DT first: CONCAT_DATE_TOD(d, TOD#00:00:00) + t"),
            ("+",Time,Date|Tod|Dt)=>self.report(at,1,format!("write the {} first: {} + TIME",ty_name(b),ty_name(b))),
            ("<"|">"|"="|"<>"|"<="|">=",Date|Tod|Dt,Date|Tod|Dt) if a!=b =>self.report(at,1,format!("cannot compare {} with {}; both sides must be {}",ty_name(a),ty_name(b),ty_name(a))),
            _=>{}
        }
    }

    fn rungs(&mut self, start: usize, end: usize, symbols: &Symbols) {
        let labels = (start..end)
            .filter(|&i| self.kind(i) == lexer::IDENT && self.key(i + 1) == ":")
            .map(|i| self.keys[i].clone())
            .collect::<HashSet<_>>();
        let mut depth = 0usize;
        for i in start..end {
            match self.key(i) {
                "[" => depth += 1,
                "]" => depth = depth.saturating_sub(1),
                ">" if self.key(i + 1) == ">" && self.kind(i + 2) == lexer::IDENT => {
                    if depth > 0 {
                        self.report(i,1,"a jump or a RETURN ends a rung, after everything on it; it cannot stand inside a branch");
                        return;
                    }
                    if !labels.contains(self.key(i + 2)) {
                        self.report(
                            i,
                            self.rows[i + 2][2] - self.rows[i + 2][1] + 2,
                            format!(
                                "there is no rung labelled '{}' in this LADDER section to jump to",
                                self.spelling(i + 2)
                            ),
                        );
                    }
                }

                "|" | "(" if self.kind(i + 1) == lexer::IDENT => {
                    let in_function = self
                        .scopes
                        .get(i)
                        .copied()
                        .filter(|&s| s > 0)
                        .is_some_and(|s| self.key(s - 1) == "FUNCTION");
                    if in_function
                        && matches!(self.key(i + 1), "P" | "N")
                        && self.kind(i + 2) == lexer::IDENT
                        && !matches!(self.key(i + 2), "|" | ")")
                    {
                        let kind = if self.key(i) == "|" { "contact" } else { "coil" };
                        self.report(
                            i + 1,
                            1,
                            format!(
                                "{} {kind} remembers its previous state, and a FUNCTION keeps nothing between calls: use it in a PROGRAM or a FUNCTION_BLOCK",
                                self.key(i + 1)
                            ),
                        );
                        continue;
                    }
                    let what = match (self.key(i), self.key(i + 2)) {
                        ("|", "|") => "a contact examines",
                        ("(", ")") if matches!(self.key(i - 1), "|" | "]" | ")") => "a coil writes",
                        _ => continue,
                    };
                    if let Some(ty) = symbols.atom(self, i + 1)
                        && ty != Scalar::Bool
                    {
                        self.report(
                            i + 1,
                            0,
                            format!(
                                "{what} a BOOL, and '{}' is {}",
                                self.spelling(i + 1),
                                crate::diagnostics::ty_name(ty)
                            ),
                        );
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{Diagnostic, diagnose};

    fn errors(text: &str) -> Vec<Diagnostic> {
        diagnose(&text.encode_utf16().collect::<Vec<_>>())
    }

    fn rejected(text: &str, token: &str, message: &str) {
        let issues = errors(text);
        assert_eq!(issues.len(), 1, "{text}: {issues:?}");
        let issue = &issues[0];
        let at = text.rfind(token).unwrap();
        assert_eq!(issue.offset as usize, text[..at].encode_utf16().count());
        assert_eq!(issue.length as usize, token.encode_utf16().count());
        assert!(issue.message.contains(message), "{issues:?}");
    }

    #[test]
    fn task_names_are_local_and_untyped_programs_share_one_body() {
        let text="PROGRAM P END_PROGRAM CONFIGURATION C
            RESOURCE A ON PLC TASK Tick(INTERVAL:=T#1s,PRIORITY:=1); PROGRAM X WITH Tick:P; END_RESOURCE
            RESOURCE B ON PLC PROGRAM Y WITH Tick:P; END_RESOURCE END_CONFIGURATION";
        rejected(text, "Tick", "unknown TASK");
        let local = text.replace("Y WITH Tick", "Y").replace("X WITH Tick", "X");
        assert!(errors(&local).is_empty());
        rejected(
            &local.replace(",PRIORITY:=1", ""),
            "Tick",
            "needs a PRIORITY",
        );
        let runner = "VAR n:INT; END_VAR n:=1; CONFIGURATION C PROGRAM First; PROGRAM Second; END_CONFIGURATION";
        rejected(runner, "Second", "'First' already runs it");
    }

    #[test]
    fn check_the_written_place_and_the_declaring_scope() {
        let loop_body =
            "VAR idx:INT; value:INT; END_VAR FOR idx:=1 TO 3 DO value:=idx; idx:=2; END_FOR;";
        rejected(loop_body, "idx", "FOR control variable");
        assert!(errors(&loop_body.replace("idx:=2;", "")).is_empty());
        let text = "VAR d:ARRAY[0..7] OF TON; END_VAR d[6].Q:=TRUE;";
        rejected(text, "d", "function-block output");
    }

    #[test]
    fn ladder_diagnostics_use_the_original_label_and_operand() {
        let ladder = "(* 📦 *) VAR x:INT; END_VAR LADDER |x| >>Finished; Finished: ; END_LADDER";
        rejected(ladder, "x", "contact examines a BOOL");
        let valid = ladder.replace("INT", "BOOL");
        assert!(errors(&valid).is_empty());
        rejected(
            &valid.replace("Finished: ;", ""),
            ">>Finished",
            "no rung labelled",
        );
    }

    #[test]
    fn calendar_values_and_text_conversions_check_their_actual_operand() {
        let text = "VAR d:DATE; e:DT; ok:BOOL; END_VAR ok:=d < e;";
        rejected(text, "<", "cannot compare DATE with DT");
        assert!(errors(&text.replace("d:DATE", "d:DT")).is_empty());
        let convert = "VAR label:WSTRING; v:INT; END_VAR v:=STRING_TO_INT(label);";
        rejected(convert, "STRING_TO_INT", "got WSTRING");
        assert!(errors(&convert.replace("STRING_TO_INT", "WSTRING_TO_INT")).is_empty());
    }

    #[test]
    fn located_declaration_errors_survive_checked_assignments() {
        rejected(
            "VAR a AT %IW0:BOOL; END_VAR a:=FALSE;",
            "%IW0",
            "does not fit the word",
        );
        rejected(
            "VAR x AT %QX0.1:BOOL; y AT %QX0.1:BOOL; END_VAR x:=FALSE; y:=x;",
            "%QX0.1",
            "already the address of 'x'",
        );
    }
}
