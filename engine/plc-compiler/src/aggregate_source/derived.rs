//! A pure generic that returns its input unchanged can forward a value
//! without converting a named type to its scalar storage representation.
//! Retain the actual syntax tree for assignment and nominal type checks.
use super::*;

struct Forward {
    pin: String,
    parameters: Vec<String>,
    end: usize,
    derived: bool,
}
impl Forward {
    fn read(d: &Document, at: usize) -> Option<Self> {
        let w = d.words.get(at..at + 15)?;
        let name = d.key(at + 1);
        let family = d.key(at + 3);
        if d.kinds[at + 1] != lexer::IDENT || crate::function_source::reserved(&name) || w[2] != ":"
        {
            return None;
        }
        let mut i = at + 4;
        let mut parameters = Vec::new();
        while d.key(i) == "VAR_INPUT" {
            i += 1;
            while d.key(i) != "END_VAR" {
                let decl = d.root(i, DECL)?;
                if !decl.is(Kind::Declaration)
                    || decl.child(1).is_some()
                    || d.key(decl.token()) != family
                    || decl.next() != decl.token() + 2
                {
                    return None;
                }
                for j in (i..decl.token()).step_by(2) {
                    let key = d.key(j);
                    if key == name || parameters.len() >= 128 || parameters.contains(&key) {
                        return None;
                    }
                    parameters.push(key);
                }
                i = decl.next();
            }
            i += 1;
        }
        if !d.words.get(i + 4)?.eq_ignore_ascii_case("END_FUNCTION")
            || d.key(i) != name
            || d.words[i + 1] != ":="
            || d.words[i + 3] != ";"
        {
            return None;
        }
        let pin = d.key(i + 2);
        if !parameters.contains(&pin) {
            return None;
        }
        Some(Self {
            pin,
            parameters,
            end: i + 5,
            derived: family == "ANY_DERIVED",
        })
    }
}

// A specialized identity call around another of the same declared type
// contributes no conversion, alias or effect. Keep both definitions so the
// ordinary declaration checks still see every function and parameter.
fn nested_copies(doc: Document) -> Option<Document> {
    let mut copies = HashMap::new();
    for i in 0..doc.words.len().saturating_sub(4) {
        if doc.words[i].eq_ignore_ascii_case("FUNCTION")
            && doc.kinds[i + 3] == lexer::IDENT
            && !doc.key(i + 3).starts_with("ANY")
            && let Some(f) = Forward::read(&doc, i)
            && f.parameters.len() == 1
        {
            copies.insert(doc.key(i + 1), doc.key(i + 3));
        }
    }
    if copies.is_empty() {
        return Some(doc);
    }
    let mut text = String::new();
    let mut start = 0;
    for i in 0..doc.words.len().saturating_sub(8) {
        if doc.words[i + 1] != ":=" || doc.words[i + 3] != "(" || doc.words[i + 5] != "(" {
            continue;
        }
        let Some(ty) = copies.get(&doc.key(i + 2)) else {
            continue;
        };
        if i < start || copies.get(&doc.key(i + 4)) != Some(ty) {
            continue;
        }
        let Some(stmt) = doc.root(i, STMT) else {
            continue;
        };
        if !stmt.is(Kind::Assign) || !stmt.child(1)?.is(Kind::Atom) {
            continue;
        }
        let mut call = stmt.child(2)?;
        let mut end = stmt.next().checked_sub(1)?;
        if doc.words.get(end)? != ";" || call.token() != i + 2 {
            continue;
        }
        while call.is(Kind::Call)
            && call.r[call.id + 2] == 0
            && let &[[_, arg]] = call.pairs()
        {
            let inner = call.at(arg);
            if !inner.is(Kind::Call)
                || inner.token() != call.token() + 2
                || copies.get(&doc.key(inner.token())) != Some(ty)
                || doc.words.get(end.checked_sub(1)?)? != ")"
            {
                break;
            }
            end -= 1;
            call = inner;
        }
        if call.token() == i + 2 {
            continue;
        }
        text.push_str(&doc.words[start..i + 2].join(" "));
        text.push(' ');
        text.push_str(&doc.words.get(call.token()..end)?.join(" "));
        text.push(' ');
        start = stmt.next() - 1;
    }
    if start == 0 {
        return Some(doc);
    }
    text.push_str(&doc.words[start..].join(" "));
    Document::read(&text, Some(doc.inline))
}

pub(super) fn inline(doc: Document) -> Option<Document> {
    let doc = nested_copies(doc)?;
    let d = &doc;
    if !d
        .words
        .iter()
        .any(|s| s.eq_ignore_ascii_case("ANY_DERIVED") || s.eq_ignore_ascii_case("ANY"))
    {
        return Some(doc);
    }
    let mut forward = HashMap::new();
    let mut names = HashSet::new();
    let mut skip = HashSet::new();
    let mut types = HashSet::new();
    let mut in_type = false;
    for i in 0..d.words.len() - 1 {
        match d.key(i).as_str() {
            "TYPE" => in_type = true,
            "END_TYPE" => in_type = false,
            "FUNCTION" | "FUNCTION_BLOCK" | "PROGRAM" => {
                let name = d.key(i + 1);
                if !names.insert(name.clone()) {
                    return None;
                }
                if d.key(i) == "FUNCTION"
                    && i + 3 < d.words.len()
                    && matches!(d.key(i + 3).as_str(), "ANY_DERIVED" | "ANY")
                    && let Some(template) = Forward::read(d, i)
                {
                    forward.insert(name, template);
                    skip.insert(i);
                }
            }
            _ if in_type && d.words[i + 1] == ":" && i + 2 < d.words.len() => {
                if matches!(d.key(i).as_str(), "ANY_DERIVED" | "ANY") {
                    return Some(doc);
                }
                if matches!(d.key(i + 2).as_str(), "STRUCT" | "ARRAY" | "(")
                    || (d.key(i + 2) == "INT" && d.words.get(i + 3).is_some_and(|s| s == "("))
                {
                    types.insert(d.key(i));
                }
            }
            _ => (),
        }
    }
    if forward.is_empty() {
        return Some(doc);
    }
    let mut used = HashSet::new();
    let mut out = String::new();
    let mut declared = HashMap::new();
    let mut i = 0;
    while i + 1 < d.words.len() {
        if out.len() > MAX_DOCUMENT {
            return None;
        }
        if skip.contains(&i) {
            i = forward.get(&d.key(i + 1))?.end;
            continue;
        }
        let key = d.key(i);
        if matches!(
            key.as_str(),
            "END_FUNCTION_BLOCK" | "END_PROGRAM" | "END_FUNCTION"
        ) {
            declared.clear();
        }
        if let Some(decl) = d.root(i, DECL) {
            if decl.is(Kind::Declaration) {
                let ty = d.key(decl.token());
                for n in (i..decl.token()).step_by(2) {
                    declared.insert(d.key(n), ty.clone());
                }
            }
            out.push_str(&d.words[i..decl.next()].join(" "));
            i = decl.next();
        } else if forward.contains_key(&key) {
            // Only an entire right hand side, with a single value.
            // Removing the call must never turn a result into an lvalue.
            if i == 0 || d.words[i - 1] != ":=" {
                return None;
            }
            let mut derived = false;
            let mut count = 0;
            while let Some(f) = forward.get(&d.key(i)) {
                if d.words.get(i + 1)? != "(" {
                    return None;
                }
                used.insert(d.key(i));
                if f.parameters.len() > 1 {
                    let (args, next) = super::open::arguments(d, i)?;
                    if args.len() != f.parameters.len() {
                        return None;
                    }
                    let mut seen = HashSet::new();
                    let mut common = None;
                    let mut selected = None;
                    for (n, arg) in args.iter().enumerate() {
                        let name = match arg.len() {
                            1 => f.parameters[n].clone(),
                            3 if d.words[arg.start + 1] == ":=" => d.key(arg.start),
                            _ => return None,
                        };
                        if args[0].len() != arg.len()
                            || !f.parameters.contains(&name)
                            || !seen.insert(name.clone())
                        {
                            return None;
                        }
                        let actual = arg.end - 1;
                        let ty = declared.get(&d.key(actual))?;
                        if !types.contains(ty)
                            || common.replace(ty).is_some_and(|other| other != ty)
                        {
                            return None;
                        }
                        if name == f.pin {
                            selected = Some(actual);
                        }
                    }
                    if count != 0 || d.words.get(next)? != ";" {
                        return None;
                    }
                    out.push_str(&d.words[selected?]);
                    out.push(' ');
                    i = next;
                    break;
                }
                count += 1;
                derived |= f.derived;
                i += 2;
                if d.words.get(i + 1)? == ":=" {
                    if d.key(i) != f.pin {
                        return None;
                    }
                    i += 2;
                }
            }
            if count == 0 {
                continue;
            }
            let actual = d.key(i);
            let named = declared.get(&actual).is_some_and(|ty| types.contains(ty))
                || actual
                    .split_once('#')
                    .is_some_and(|(ty, _)| types.contains(ty));
            if !named
                && (derived
                    || (!declared.contains_key(&actual)
                        && !matches!(actual.as_str(), "TRUE" | "FALSE")))
            {
                if derived {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("'{}' does not match ANY_DERIVED", d.words[i])
                    });
                }
                return None;
            }
            out.push_str(&d.words[i]);
            i += 1;
            if !d.words.get(i..i + count)?.iter().all(|s| s == ")")
                || d.words.get(i + count)? != ";"
            {
                return None;
            }
            i += count;
        } else {
            out.push_str(&d.words[i]);
            i += 1;
        }
        out.push(' ');
    }
    if used.len() != forward.len() || out.len() > MAX_DOCUMENT {
        return None;
    }
    Document::read(&out, Some(doc.inline))
}

#[cfg(test)]
mod tests {
    #[test]
    fn specialized_nested_copies_preserve_nominal_types() {
        let src = "TYPE Item : STRUCT count:INT; END_STRUCT; Level : INT (0..10); END_TYPE
            FUNCTION CopyItem : Item VAR_INPUT x:Item; END_VAR CopyItem:=x; END_FUNCTION
            FUNCTION CopyLevel : Level VAR_INPUT x:Level; END_VAR CopyLevel:=x; END_FUNCTION
            VAR input:Item; output:Item; n:Level:=5; k:Level; END_VAR
            output:=CopyItem(CopyItem(CopyItem(input))); k:=CopyLevel(CopyLevel(n));";
        let build =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        assert!(build(src).is_some());
        assert!(build(&src.replace("CopyItem(input)", "CopyLevel(n)")).is_none());
        assert!(build(&src.replace("CopyLevel(n)", "CopyLevel(input)")).is_none());
    }

    #[test]
    fn nested_forwarders_keep_record_array_enum_and_subrange_identity() {
        let src = "TYPE
          Sample : STRUCT count : INT; END_STRUCT;
          Row : ARRAY[1..2] OF INT;
          Mode : (Off, On);
          Level : INT (0..10);
        END_TYPE
        FUNCTION CopyValue : ANY_DERIVED VAR_INPUT x : ANY_DERIVED; END_VAR
        CopyValue := x; END_FUNCTION
        FUNCTION Echo : ANY VAR_INPUT x : ANY; END_VAR
        Echo := x; END_FUNCTION
        VAR recordIn : Sample := (count := 3); recordOut : Sample;
          rowIn : Row := [4, 5]; rowOut : Row;
          modeOut : Mode; levelIn : Level := 6; levelOut : Level;
          active : BOOL;
        END_VAR
        recordOut := Echo(CopyValue(recordIn)); rowOut := CopyValue(rowIn);
        modeOut := CopyValue(Mode#On); levelOut := CopyValue(Echo(levelIn)); active := Echo(TRUE);";
        let compile =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        compile(src).unwrap();
        assert!(compile(&src.replace("CopyValue(rowIn)", "CopyValue(1)")).is_none());
        assert!(compile(&src.replace("Echo(TRUE)", "CopyValue(TRUE)")).is_none());
        assert!(compile(&src.replace("CopyValue(rowIn)", "CopyValue(recordIn)")).is_none());
        assert!(compile(&src.replace("Level := 6", "Level := 11")).is_none());
    }
}
