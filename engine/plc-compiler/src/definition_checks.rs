//! Resolve aggregate definitions and signatures without expanding their storage.
use super::{Doc, HashMap, HashSet, Var, source};
use crate::{check::literals::integer_fits, lexer};

impl Doc<'_> {
    pub(super) fn definition_checks(&mut self, vars: &[Var], defs: &[usize]) {
        let mut records: Vec<_> = defs
            .iter()
            .copied()
            .filter(|&i| self.key(i - 1) == "FUNCTION_BLOCK")
            .collect();
        let count = records.len();
        records.extend(
            defs.iter()
                .copied()
                .filter(|&i| self.key(i + 2) == "STRUCT"),
        );
        let ids = records
            .iter()
            .enumerate()
            .map(|(i, &def)| (self.keys[def].clone(), i as u32))
            .collect::<HashMap<_, _>>();
        let mut graph = vec![1, count as u32];
        let mut fields: HashMap<usize, Vec<&Var>> = HashMap::new();
        for v in vars {
            fields.entry(v.scope).or_default().push(v);
        }
        for (idx, &def) in records.iter().enumerate() {
            let start = graph.len();
            graph.push(0);
            if idx < count {
                for v in fields.get(&def).into_iter().flatten() {
                    if !matches!(self.key(v.section), "VAR_IN_OUT" | "VAR_EXTERNAL")
                        && !v.kind.starts_with("REF_TO ")
                        && let Some(&id) = ids.get(self.key(v.ty))
                    {
                        graph.extend([id, v.name as u32]);
                    }
                }
            } else {
                for j in def + 3..self.keys.len() {
                    if self.key(j) == "END_STRUCT" {
                        break;
                    }
                    if matches!(self.key(j), ":" | "OF")
                        && let Some(&id) = ids.get(self.key(j + 1))
                    {
                        graph.extend([id, j as u32]);
                    }
                }
            }
            graph[start] = ((graph.len() - start - 1) / 2) as u32;
        }
        if let [1, owner, at, repeated] = crate::recursion::plan(&graph)[..] {
            let name = self.spelling(records[repeated as usize]);
            let parent = self.spelling(records[owner as usize]);
            self.report(
                at as usize,
                0,
                format!(
                    "recursive function block '{name}': '{}' in '{parent}' holds an instance of it",
                    self.spelling(at as usize)
                ),
            );
        }
        let mut enums = HashMap::new();
        let mut aliases = HashSet::<usize>::new();
        let mut seen = HashSet::new();
        for &i in defs {
            if self.key(i + 1) != ":" || self.key(i - 1) == "FUNCTION" {
                continue;
            }
            let base = i + 2;
            let ty = self.keys[base].clone();
            if ty == "("
                && let Some(values) = self.args(base)
            {
                for member in values {
                    if let Some(prev) = enums.insert(self.keys[member].clone(), i) {
                        self.report(
                            member,
                            0,
                            format!(
                                "enumeration member '{}' is already a member of {}",
                                self.spelling(member),
                                self.spelling(prev)
                            ),
                        );
                    }
                }
            } else if ty == "STRUCT" {
                for f in base + 1..self.keys.len() {
                    if self.key(f) == "END_STRUCT" {
                        break;
                    }
                    if self.key(f + 1) != ":" || self.key(f + 3) != ":=" {
                        continue;
                    }
                    let at = f + 4;
                    let label = format!(
                        "the default of field '{}' of '{}'",
                        self.spelling(f),
                        self.spelling(i)
                    );
                    if let Some(g) = fields.get(&0).into_iter().flatten().find(|v| {
                        self.key(v.section) == "VAR_GLOBAL" && self.key(v.name) == self.key(at)
                    }) {
                        if !g.fixed {
                            self.report(at,1,format!("{label} must be a constant (a literal, an enumeration member or a global CONSTANT): it is every variable's starting value, decided before anything runs"));
                        } else {
                            for v in vars {
                                if self.key(v.ty) == self.key(i)
                                    && fields[&v.scope].iter().any(|d| {
                                        self.key(d.name) == self.key(at)
                                            && self.key(d.section) != "VAR_GLOBAL"
                                    })
                                {
                                    self.report(v.name,0,format!("'{}' starts with a type default that reads '{}', which this POU declares too: rename one, or qualify the enumeration member",self.spelling(v.name),self.spelling(at)));
                                }
                            }
                        }
                    } else {
                        self.initial(&label, f + 2, at, false);
                    }
                }
            } else if ty == "ARRAY" && self.key(base + 1) == "[" {
                if let Some(&end) = self.pairs.get(&(base + 1)) {
                    for index in base + 2..end {
                        if self.kind(index) == lexer::IDENT
                            && !vars.iter().any(|v| {
                                v.fixed && v.name < i && self.key(index) == self.key(v.name)
                            })
                        {
                            self.report(index,0,format!("an array bound must be a constant: '{}' is not an integer CONSTANT declared before it",self.spelling(index)));
                            break;
                        }
                    }
                }
            } else if self.key(base + 1) == "("
                && self.key(base + 3) == ".."
                && let Some(t) = source::scalar(&ty)
                && let (Ok(a), Ok(b)) = (
                    self.key(base + 2).parse::<i128>(),
                    self.key(base + 4).parse::<i128>(),
                )
            {
                if !ty.ends_with("INT") {
                    self.report(
                        i,
                        0,
                        format!("a subrange base must be an integer type, not {ty}"),
                    );
                } else if !integer_fits(a, t) || !integer_fits(b, t) {
                    self.report(i, 0, format!("{a}..{b} does not fit in {ty}"));
                }
            } else if !seen.contains(&i) && self.defs.contains_key(&ty) {
                let mut path = Vec::<usize>::new();
                let mut id = i;
                loop {
                    if !seen.insert(id) {
                        if let Some(pos) = path.iter().position(|&n| n == id) {
                            aliases.extend(&path[pos..]);
                        }
                        break;
                    }
                    path.push(id);
                    let Some(&next) = self.defs.get(self.key(id + 2)) else {
                        break;
                    };
                    if self.key(next + 1) != ":" {
                        break;
                    }
                    id = next;
                }
            }
        }
        for &i in defs {
            if aliases.contains(&i) {
                self.report(i, 0, format!("recursive type '{}'", self.spelling(i)));
            }
        }
        for v in vars {
            if let Some(at) = v.init
                && self.key(at + 1) == "."
                && let Some(&def) = self.defs.get(self.key(at))
                && self.key(def + 2) == "("
                && !enums.contains_key(self.key(at + 2))
                && at + 2 < self.rows.len()
            {
                self.report(
                    at,
                    self.rows[at + 2][2] - self.rows[at][1],
                    format!(
                        "'{}' is not a member of enumeration {}",
                        self.spelling(at + 2),
                        self.spelling(def)
                    ),
                );
            }
        }
        for i in 0..self.keys.len() - 1 {
            if self.declarations[i] || self.kind(i) != lexer::IDENT {
                continue;
            }
            if let Some(&def) = self.defs.get(self.key(i))
                && self.key(def - 1) == "FUNCTION"
                && self.key(i.wrapping_sub(1)) != "."
                && self.key(i + 1) == "("
                && let Some(args) = self.args(i + 1)
            {
                let inputs = fields
                    .get(&def)
                    .into_iter()
                    .flatten()
                    .filter(|v| self.key(v.section) == "VAR_INPUT")
                    .count();
                if inputs > args.len()
                    && self.key(i + 3) != ":="
                    && !fields
                        .get(&def)
                        .into_iter()
                        .flatten()
                        .any(|v| v.init.is_some() || self.key(v.section) == "VAR_IN_OUT")
                {
                    self.report(
                        i,
                        0,
                        format!(
                            "'{}' expects {inputs} argument(s), got {}",
                            self.spelling(def),
                            args.len()
                        ),
                    );
                }
                if self.key(i.wrapping_sub(1)) == ":="
                    && let Some(&ret) = self.defs.get(self.key(def + 2))
                    && let Some(dest) =
                        fields.get(&self.scopes[i]).into_iter().flatten().find(|v| {
                            self.key(v.name) == self.key(i.wrapping_sub(2))
                                && source::scalar(self.key(v.ty)).is_some()
                        })
                {
                    if self.key(ret + 2) == "STRUCT" {
                        self.report(
                            i,
                            1,
                            format!(
                                "'{}' returns a struct; store it in a variable of that type first",
                                self.spelling(def)
                            ),
                        );
                    } else if self.key(ret + 2) == "(" {
                        self.report(
                            i - 2,
                            0,
                            format!(
                                "cannot assign enumeration {} to '{}' of type {}",
                                self.spelling(ret),
                                self.spelling(dest.name),
                                self.key(dest.ty)
                            ),
                        );
                    }
                }
            }
            if self.key(i + 1) == ":="
                && let Some(&en) = enums.get(self.key(i + 2))
                && let Some(v) = fields
                    .get(&self.scopes[i])
                    .into_iter()
                    .flatten()
                    .find(|v| self.key(v.name) == self.key(i) && self.key(v.ty) == "(")
                && let Some(items) = self.args(v.ty)
            {
                let names = items
                    .iter()
                    .map(|&id| self.spelling(id))
                    .collect::<Vec<_>>()
                    .join(", ");
                self.report(
                    i,
                    0,
                    format!(
                        "cannot assign enumeration {} to '{}' of type enumeration ({names})",
                        self.spelling(en),
                        self.spelling(v.name)
                    ),
                );
            }
        }
    }

    pub(super) fn signature(&mut self, i: usize, v: &Var, locals: &HashMap<(usize, String), &Var>) {
        if matches!(self.key(v.ty), "MC_HALT" | "MC_HOME")
            && self.key(i + 1) == "("
            && let Some(args) = self.args(i + 1)
        {
            for a in args {
                if self.key(a) == "BUFFERMODE" && self.key(a + 1) == ":=" {
                    let name = if self.key(v.ty) == "MC_HALT" {
                        "MC_Halt"
                    } else {
                        "MC_Home"
                    };
                    self.report(
                        a,
                        0,
                        format!("'{name}' has no input '{}'", self.spelling(a)),
                    );
                }
            }
        }
        let Some(&def) = self.defs.get(self.key(v.ty)) else {
            return;
        };
        if self.key(def - 1) != "FUNCTION_BLOCK" {
            return;
        }
        let id = self.spelling(def).to_owned();
        if self.key(i + 1) == "("
            && let Some(args) = self.args(i + 1)
        {
            let named = args
                .first()
                .is_none_or(|&arg| matches!(self.key(arg + 1), ":=" | "=>"));
            if named
                && let Some(pin) = locals
                    .values()
                    .filter(|p| {
                        p.scope == def
                            && self.key(p.section) == "VAR_IN_OUT"
                            && p.rank > 0
                            && self.key(p.ty.wrapping_sub(3)) == "*"
                    })
                    .filter(|p| !args.iter().any(|&arg| self.key(arg) == self.key(p.name)))
                    .min_by_key(|p| p.name)
            {
                self.report(
                    pin.name,
                    0,
                    format!(
                        "'{id}' requires VAR_IN_OUT '{}' on every call",
                        self.spelling(pin.name)
                    ),
                );
                return;
            }
            for at in args {
                if self.key(at + 1) == ":="
                    && !locals.contains_key(&(def, self.keys[at].clone()))
                    && self.key(def + 1) != "EXTENDS"
                {
                    self.report(
                        at,
                        0,
                        format!("'{id}' has no input '{}'", self.spelling(at)),
                    );
                }
            }
        } else if self.key(i + 1) == "."
            && self.key(i + 3) != "("
            && self.key(i + 3) != ":="
            && i + 2 < self.rows.len()
        {
            let name = self.spelling(i + 2).to_owned();
            let mut current = def;
            for _ in 0..64 {
                if let Some(output) = locals.get(&(current, self.keys[i + 2].clone()))
                    && self.key(output.section) == "VAR_OUTPUT"
                {
                    return;
                }
                if self.key(current + 1) != "EXTENDS" {
                    break;
                }
                let Some(&base) = self.defs.get(self.key(current + 2)) else {
                    return;
                };
                current = base;
            }
            if !self.keys.iter().any(|w| w == "PROPERTY_GET") {
                self.report(
                    i,
                    self.rows[i + 2][2] - self.rows[i + 2][1],
                    format!("'{id}' has no readable output '{name}'"),
                );
            }
        }
    }
}
