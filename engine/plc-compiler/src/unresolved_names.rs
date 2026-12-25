//! The undeclared names of a program that did not compile and has no other error to report.
//! The declaration checks leave names alone in a program with constructs they do not model.
//! Here the program is known to be wrong, so a name nothing in the file declares is the likely
//! reason. So is the name of a type or a function where a value belongs, and a call that leaves
//! out a VAR_IN_OUT.
use super::*;

pub(crate) fn unresolved(src: &[u16], tokens: &[u32]) -> Vec<Diagnostic> {
    find(src, tokens).unwrap_or_default()
}

fn find(src: &[u16], tokens: &[u32]) -> Option<Vec<Diagnostic>> {
    let mut d = Doc::read(src, tokens)?;
    let end = d.rows.len().checked_sub(1)?;
    // Inherited members, namespaces and diagrams have their own rules for names.
    if d.keys.iter().any(|w| {
        matches!(
            w.as_str(),
            "METHOD"
                | "CLASS"
                | "INTERFACE"
                | "EXTENDS"
                | "NAMESPACE"
                | "USING"
                | "LADDER"
                | "FBD"
                | "INITIAL_STEP"
        )
    }) || d.fragments(end)
    {
        return None;
    }
    d.outline(end)?;
    d.sections(end)?;
    if !d.errors.is_empty() {
        return None;
    }
    let variables: HashSet<(usize, &str)> = d
        .vars
        .iter()
        .map(|v| {
            let shared = d.key(v.section) == "VAR_GLOBAL";
            (if shared { 0 } else { v.scope }, d.key(v.name))
        })
        .collect();
    // The words of a TYPE or CONFIGURATION section are type names, fields, enumeration members
    // and the names of its programs and tasks.
    let mut declared: HashSet<&str> = d.defs.keys().map(String::as_str).collect();
    let inline = d.inline_members();
    declared.extend(inline.iter().map(String::as_str));
    let mut body = Vec::new();
    let mut outside = false;
    // The names of values in the TYPE sections: enumeration members and the fields of structures.
    let mut values: HashSet<&str> = HashSet::new();
    for i in 0..end {
        match d.key(i) {
            "PROGRAM" | "FUNCTION" | "FUNCTION_BLOCK" => {
                declared.insert(d.key(i + 1));
            }
            "END_PROGRAM" | "END_FUNCTION" | "END_FUNCTION_BLOCK" => {}
            "TYPE" | "CONFIGURATION" => outside = true,
            "END_TYPE" | "END_CONFIGURATION" => outside = false,
            _ if d.kind(i) != lexer::IDENT => {}
            word if outside => {
                declared.insert(word);
                if d.defs.get(word) != Some(&i) {
                    values.insert(word);
                }
            }
            _ if !d.declarations[i] => body.push(i),
            _ => {}
        }
    }
    // Whether each open bracket belongs to a call, whose argument names are the callee's pins.
    let mut calls = Vec::new();
    let mut missing = Vec::new();
    let mut at = 0;
    let mut misused = Vec::new();
    for i in body {
        for j in at..i {
            match d.key(j) {
                "(" => calls.push(
                    j > 0
                        && (matches!(d.kind(j - 1), lexer::IDENT | lexer::KW)
                            || d.key(j - 1) == "]"),
                ),
                ")" => {
                    calls.pop();
                }
                ";" => calls.clear(),
                _ => {}
            }
        }
        at = i;
        let (key, next) = (d.key(i), d.key(i + 1));
        // A function's return type stands outside its sections: `FUNCTION f : REF_TO Cell`.
        let result = i >= 3
            && (d.key(i - 1) == "REF_TO" || (d.key(i - 1) == ":" && d.key(i - 3) == "FUNCTION"));
        let pin = calls.last() == Some(&true) && matches!(next, ":=" | "=>");
        if pin
            || result
            || matches!(next, "(" | "#" | ":")
            || (i > 0 && matches!(d.key(i - 1), "." | "#"))
            || matches!(key, "NULL" | "THIS" | "SUPER" | "TRUE" | "FALSE")
            || variables.contains(&(d.scopes[i], key))
            || variables.contains(&(0, key))
        {
            continue;
        }
        if declared.contains(key) {
            if let Some(&def) = d.defs.get(key)
                && !values.contains(key)
                // An enumeration can qualify one of its values.
                && !(next == "." && d.key(def + 2) == "(")
                && !(d.scopes[i] == def)
            {
                misused.push((i, def));
            }
            continue;
        }
        missing.push(i);
    }
    for i in missing {
        d.report(i, 0, format!("undeclared variable '{}'", d.spelling(i)));
    }
    for (i, def) in misused {
        let name = d.spelling(i);
        let message = match d.key(def - 1) {
            "FUNCTION" => format!("'{name}' is a function. Call it as {name}(...)"),
            "FUNCTION_BLOCK" => {
                format!("'{name}' is a function block. Declare an instance of it and use that")
            }
            "PROGRAM" => format!("'{name}' is a program, not a variable"),
            _ => format!("'{name}' is a type, not a variable"),
        };
        d.report(i, 0, message);
    }
    d.unbound(end);
    d.errors.sort_by_key(|issue| issue.offset);
    Some(d.errors)
}

impl Doc<'_> {
    /// Report each call of a function or an instance that leaves out a VAR_IN_OUT.
    fn unbound(&mut self, end: usize) {
        let mut found = Vec::new();
        for i in 0..end {
            if self.declarations[i]
                || self.kind(i) != lexer::IDENT
                || self.key(i + 1) != "("
                || i > 0 && self.key(i - 1) == "."
            {
                continue;
            }
            let key = self.key(i);
            let at = |scope| {
                self.vars.iter().find(|v| {
                    v.scope == scope
                        && self.key(v.name) == key
                        && self.key(v.section) != "VAR_EXTERNAL"
                })
            };
            let shared = || {
                self.vars
                    .iter()
                    .find(|v| self.key(v.section) == "VAR_GLOBAL" && self.key(v.name) == key)
            };
            let ty = at(self.scopes[i])
                .or_else(shared)
                .map_or(key, |v| self.key(v.ty));
            let Some(&def) = self.defs.get(ty) else {
                continue;
            };
            if !matches!(self.key(def - 1), "FUNCTION" | "FUNCTION_BLOCK") {
                continue;
            }
            let Some(args) = self.args(i + 1) else {
                continue;
            };
            let named = args
                .first()
                .is_none_or(|&a| matches!(self.key(a + 1), ":=" | "=>"));
            let missing = self
                .vars
                .iter()
                .filter(|v| {
                    v.scope == def && matches!(self.key(v.section), "VAR_INPUT" | "VAR_IN_OUT")
                })
                .enumerate()
                .find(|(n, v)| {
                    self.key(v.section) == "VAR_IN_OUT"
                        && if named {
                            !args.iter().any(|&a| self.key(a) == self.key(v.name))
                        } else {
                            *n >= args.len()
                        }
                });
            if let Some((_, pin)) = missing {
                found.push((
                    i,
                    self.spelling(def).to_owned(),
                    self.spelling(pin.name).to_owned(),
                ));
            }
        }
        for (i, id, pin) in found {
            self.report(
                i,
                0,
                format!("'{id}' requires VAR_IN_OUT '{pin}' on every call"),
            );
        }
    }
}
