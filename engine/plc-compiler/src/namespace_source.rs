//! Bind qualified definitions and imports before type and object lowering.
//! Assign a private spelling to each scoped symbol, including enum members.
use crate::{
    lexer::{IDENT, QUALIFIED, STRIDE},
    source_build::word,
};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
struct Scope {
    path: String,
    parent: Option<usize>,
    imports: Vec<(usize, String)>,
    result: Option<(String, String)>,
    locals: HashSet<String>,
}

fn join(path: &str, name: &str) -> String {
    if path.is_empty() {
        name.to_owned()
    } else {
        format!("{path}.{name}")
    }
}

fn prefixes(mut path: &str) -> impl Iterator<Item = &str> {
    let mut end = false;
    std::iter::from_fn(move || {
        if end {
            return None;
        }
        let part = path;
        if path.is_empty() {
            end = true;
        } else {
            path = path.rsplit_once('.').map_or("", |v| v.0);
        }
        Some(part)
    })
}

fn resolve<'a>(
    scopes: &[Scope],
    mut n: usize,
    name: &str,
    defs: &'a HashMap<String, String>,
) -> Result<Option<&'a str>, (String, String)> {
    loop {
        let scope = &scopes[n];
        if let Some(x) = defs.get(&join(&scope.path, name)) {
            return Ok(Some(x));
        }
        let mut hit: Option<(&str, String)> = None;
        for (_, path) in &scope.imports {
            let full = join(path, name);
            if let Some(x) = defs.get(&full) {
                if let Some((prev, prev_full)) = &hit
                    && *prev != x
                {
                    return Err((prev_full.clone(), full));
                }
                hit = Some((x, full));
            }
        }
        if let Some((x, _)) = hit {
            return Ok(Some(x));
        }
        let Some(p) = scope.parent else {
            return Ok(None);
        };
        if scopes[p].path != scope.path {
            for prefix in prefixes(&scope.path)
                .skip(1)
                .take_while(|&k| k != scopes[p].path)
            {
                if let Some(x) = defs.get(&join(prefix, name)) {
                    return Ok(Some(x));
                }
            }
        }
        n = p;
    }
}

fn dotted(w: &[String], k: &[u32], i: &mut usize) -> Option<String> {
    if !matches!(*k.get(*i)?, IDENT | QUALIFIED) {
        return None;
    }
    let mut name = w[*i].clone();
    *i += 1;
    while w.get(*i).is_some_and(|x| x == ".") {
        *i += 1;
        if !matches!(*k.get(*i)?, IDENT | QUALIFIED) {
            return None;
        }
        name.push('.');
        name.push_str(&w[*i]);
        *i += 1;
    }
    Some(name)
}

/// The text without its namespaces, and a position in it and in `source` after each change.
pub(crate) fn expand(source: &[u16], tokens: &[u32]) -> Option<(Vec<u16>, Vec<(u32, u32)>)> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let k = rows.iter().map(|r| r[0]).collect::<Vec<_>>();
    let w = (0..rows.len())
        .map(|i| word(source, tokens, i))
        .collect::<Option<Vec<_>>>()?;
    if w.iter().any(|s| s.starts_with("OIP_NS_")) {
        return None;
    }
    let mut scopes = vec![Scope::default()];
    let mut current = 0;
    let mut paths = HashSet::new();
    let mut defs = HashMap::new();
    let mut orig = HashMap::<String, String>::new();
    let mut members = HashMap::new();
    let mut replace = HashMap::new();
    let mut owners = vec![0; w.len()];
    let mut i = 0;
    let mut in_type = false;
    let mut in_vars = false;
    let mut end = None;
    while i + 1 < w.len() {
        owners[i] = current;
        let at = i;
        match w[i].as_str() {
            "NAMESPACE" if end.is_none() && !in_type && !in_vars => {
                i += 1;
                let ns_start = i;
                let part = dotted(&w, &k, &mut i)?;
                let raw_part = String::from_utf16(
                    source.get(rows[ns_start][1] as usize..rows[i - 1][2] as usize)?,
                )
                .ok()?;
                let path = join(&scopes[current].path, &part);
                let raw_full = if scopes[current].path.is_empty() {
                    raw_part
                } else {
                    let prev_raw = orig
                        .get(&scopes[current].path)
                        .cloned()
                        .unwrap_or_else(|| scopes[current].path.clone());
                    format!("{prev_raw}.{raw_part}")
                };
                orig.insert(path.clone(), raw_full);
                if path.len() > 1024 || path.matches('.').count() > 63 {
                    return None;
                }
                for p in prefixes(&path).filter(|p| !p.is_empty()) {
                    paths.insert(p.to_owned());
                }
                scopes.push(Scope {
                    path,
                    parent: Some(current),
                    ..Default::default()
                });
                current = scopes.len() - 1;
                replace.insert(at, (i, String::new()));
                continue;
            }
            "END_NAMESPACE" if end.is_none() && !in_vars && !in_type => {
                let Some(parent) = scopes[current].parent else {
                    crate::diagnostics::record_tok(tokens, at, false, || {
                        "unexpected END_NAMESPACE".into()
                    });
                    return None;
                };
                current = parent;
                replace.insert(at, (at + 1, String::new()));
            }
            "USING" if !in_vars && !in_type => {
                i += 1;
                loop {
                    let start_tok = i;
                    scopes[current]
                        .imports
                        .push((start_tok, dotted(&w, &k, &mut i)?));
                    if w.get(i)? == ";" {
                        break;
                    }
                    if w.get(i)? != "," {
                        return None;
                    }
                    i += 1;
                }
                replace.insert(at, (i + 1, String::new()));
            }
            "TYPE" => in_type = true,
            "END_TYPE" => in_type = false,
            "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_EXTERNAL" | "VAR_GLOBAL"
            | "VAR_TEMP" => in_vars = true,
            "END_VAR" => in_vars = false,
            "FUNCTION" | "FUNCTION_BLOCK" | "CLASS" | "INTERFACE" | "PROGRAM"
                if end.is_none() && !in_vars && !in_type && k[i + 1] == IDENT =>
            {
                if w[i] == "PROGRAM" && !scopes[current].path.is_empty() {
                    return None;
                }
                let mut id = i + 1;
                while matches!(
                    w.get(id)?.as_str(),
                    "FINAL" | "ABSTRACT" | "PUBLIC" | "INTERNAL"
                ) && *k.get(id + 1)? == IDENT
                {
                    id += 1;
                }
                let path = scopes[current].path.clone();
                let qualified = join(&path, &w[id]);
                let name = if path.is_empty() {
                    w[id].clone()
                } else {
                    format!("OIP_NS_{}", defs.len())
                };
                let raw_name =
                    String::from_utf16(source.get(rows[id][1] as usize..rows[id][2] as usize)?)
                        .ok()?;
                let raw_path = if path.is_empty() {
                    raw_name
                } else {
                    let prefix_raw = orig.get(&path).cloned().unwrap_or_else(|| path.clone());
                    format!("{prefix_raw}.{raw_name}")
                };
                orig.insert(qualified.clone(), raw_path);
                if defs.insert(qualified, name.clone()).is_some() {
                    return None;
                }
                if !path.is_empty() {
                    replace.insert(id, (id + 1, name.clone()));
                }
                let result = (w[i] == "FUNCTION").then(|| (w[id].clone(), name));
                scopes.push(Scope {
                    path,
                    parent: Some(current),
                    result,
                    ..Default::default()
                });
                current = scopes.len() - 1;
                end = Some(format!("END_{}", w[i]));
                i = id;
            }
            "CONFIGURATION" if current == 0 => break,
            _ if end.as_ref() == Some(&w[i]) => {
                current = scopes[current].parent?;
                end = None;
            }
            _ if in_type
                && k[i] == IDENT
                && w[i + 1] == ":"
                && matches!(w.get(i - 1)?.as_str(), "TYPE" | ";") =>
            {
                let path = &scopes[current].path;
                let name = if path.is_empty() {
                    w[i].clone()
                } else {
                    format!("OIP_NS_{}", defs.len())
                };
                if defs.insert(join(path, &w[i]), name.clone()).is_some() {
                    return None;
                }
                if !path.is_empty() {
                    replace.insert(i, (i + 1, name.clone()));
                }
                if w.get(i + 2)? == "(" {
                    let mut j = i + 3;
                    while w.get(j)? != ")" {
                        if k[j] != IDENT {
                            return None;
                        }
                        let member = format!("OIP_NS_MEMBER_{}", members.len());
                        if members.insert(join(path, &w[j]), member.clone()).is_some() {
                            return None;
                        }
                        defs.insert(
                            format!("{}#{}", join(path, &w[i]), w[j]),
                            format!("{name}#{member}"),
                        );
                        replace.insert(j, (j + 1, member));
                        j += 1;
                        if w.get(j)? == ":=" {
                            j += 2;
                        }
                        if w.get(j)? == "," {
                            j += 1;
                        } else if w[j] != ")" {
                            return None;
                        }
                    }
                }
            }
            _ if in_vars && k[i] == IDENT && matches!(w[i + 1].as_str(), ":" | ",") => {
                scopes[current].locals.insert(w[i].clone());
            }
            _ => {}
        }
        i += 1;
    }
    if current != 0 || in_type || in_vars {
        if current != 0 && end.is_none() {
            crate::diagnostics::record_tok(tokens, 0, false, || {
                "unclosed NAMESPACE (expected END_NAMESPACE)".into()
            });
        }
        return None;
    }
    for s in &mut scopes {
        for (tok, item) in &mut s.imports {
            let Some(found) = prefixes(&s.path)
                .map(|prefix| join(prefix, item))
                .find(|name| paths.contains(name))
            else {
                let name = item.clone();
                crate::diagnostics::record_tok(tokens, *tok, false, || {
                    format!("unknown namespace '{name}' in USING")
                });
                return None;
            };
            *item = found;
        }
    }
    let mut out = Vec::new();
    let mut origins = Vec::new();
    let mut cursor = 0;
    i = 0;
    while i + 1 < w.len() {
        let start = i;
        let owner = owners[i];
        let scope = &scopes[owner];
        let prev = i.checked_sub(1).map_or("", |p| w[p].as_str());
        let (next, text) = if let Some(edit) = replace.remove(&i) {
            edit
        } else if matches!(k[i], IDENT | QUALIFIED) && !matches!(prev, "." | "METHOD" | "OVERRIDE")
        {
            let mut j = i;
            let refname = dotted(&w, &k, &mut j)?;
            let local = scope.locals.contains(&w[i]) || scopes[0].locals.contains(&w[i]);
            let type_ref = matches!(prev, ":" | "OF" | "REF_TO" | "EXTENDS" | "IMPLEMENTS");
            if let Some((short, result)) = &scope.result
                && &w[i] == short
                && !type_ref
            {
                if scope.locals.contains(short) {
                    return None;
                }
                (i + 1, result.clone())
            } else if local && !type_ref {
                i = j;
                continue;
            } else if type_ref || w.get(j)?.as_str() == "(" || refname.contains('#') {
                match resolve(&scopes, owner, &refname, &defs) {
                    Ok(Some(name)) => (j, name.to_owned()),
                    Ok(None) => {
                        if let Ok(Some(name)) = resolve(&scopes, owner, &refname, &members) {
                            (j, name.to_owned())
                        } else if type_ref
                            && (refname.contains('.')
                                || (!matches!(
                                    w.get(j).map(String::as_str),
                                    Some(":=" | "(" | ".")
                                ) && crate::source::scalar(&refname).is_none()
                                    && crate::standard_records::kind(&refname).is_none()
                                    && crate::source_body::calendar::type_name(&refname).is_none()
                                    && !matches!(
                                        refname.as_str(),
                                        "ARRAY"
                                            | "STRUCT"
                                            | "REF_TO"
                                            | "ANY"
                                            | "ANY_NUM"
                                            | "ANY_INT"
                                            | "ANY_REAL"
                                            | "ANY_BIT"
                                            | "ANY_STRING"
                                            | "ANY_DERIVED"
                                            | "ANY_ELEMENTARY"
                                            | "ANY_MAGNITUDE"
                                            | "ANY_DATE"
                                            | "ANY_SIGNED"
                                            | "ANY_UNSIGNED"
                                            | "ANY_CHAR"
                                            | "ANY_CHARS"
                                    )))
                        {
                            let raw_ref = String::from_utf16(
                                source.get(rows[start][1] as usize..rows[j - 1][2] as usize)?,
                            )
                            .ok()?;
                            crate::diagnostics::record_tok(tokens, start, false, || {
                                format!("unknown type '{raw_ref}'")
                            });
                            return None;
                        } else {
                            i = j;
                            continue;
                        }
                    }
                    Err((a, b)) => {
                        let a_raw = orig.get(&a).cloned().unwrap_or(a);
                        let b_raw = orig.get(&b).cloned().unwrap_or(b);
                        crate::diagnostics::record_tok(tokens, start, false, || {
                            format!(
                                "ambiguous name '{refname}' from USING: qualify it as '{a_raw}' or '{b_raw}'"
                            )
                        });
                        return None;
                    }
                }
            } else if let Ok(Some(name)) = resolve(&scopes, owner, &refname, &members) {
                (j, name.to_owned())
            } else {
                i = j;
                continue;
            }
        } else {
            i += 1;
            continue;
        };
        out.extend_from_slice(source.get(cursor..rows[start][1] as usize)?);
        out.extend(text.encode_utf16());
        cursor = rows[next - 1][2] as usize;
        origins.push((out.len() as u32, cursor as u32));
        if out.len() > crate::incremental::MAX_DOCUMENT {
            return None;
        }
        i = next;
    }
    out.extend_from_slice(source.get(cursor..)?);
    Some((out, origins))
}
#[cfg(test)]
mod tests {
    use crate::Compiler;

    #[test]
    fn imported_classes_keep_public_access_and_program_dispatch() {
        let library="NAMESPACE Plant
          INTERFACE ICount METHOD Advance:DINT VAR_INPUT amount:DINT; END_VAR END_METHOD END_INTERFACE
          CLASS Counter IMPLEMENTS ICount VAR PRIVATE count:DINT:=1; END_VAR
            METHOD PUBLIC Advance:DINT VAR_INPUT amount:DINT; END_VAR
            count:=count+amount; Advance:=count; END_METHOD END_CLASS
          NAMESPACE Line CLASS FINAL DoubleCounter EXTENDS Counter
            METHOD PUBLIC OVERRIDE Advance:DINT VAR_INPUT amount:DINT; END_VAR
            Advance:=SUPER^.Advance(amount*2); END_METHOD END_CLASS END_NAMESPACE END_NAMESPACE";
        let src=format!("{library} PROGRAM Main USING Plant;
          VAR feed:Line.DoubleCounter; other:Plant.Counter; count:ICount; refCount:REF_TO Counter; a,b,c:DINT; END_VAR
          count:=feed; refCount:=REF(feed); a:=count.Advance(amount:=2);
          b:=refCount^.Advance(3); c:=other.Advance(1); END_PROGRAM");
        let mut compiler = Compiler::default();
        let mut accepts = |s: &str| {
            compiler
                .compile(&s.encode_utf16().collect::<Vec<_>>())
                .is_some()
        };
        assert!(accepts(library));
        assert!(accepts(&src));
        assert!(!accepts(
            &src.replace("c:=other.Advance(1)", "c:=other.count")
        ));
        assert!(!accepts(
            &src.replace("CLASS Counter", "CLASS FINAL Counter")
        ));
    }

    #[test]
    fn scoped_aliases_functions_and_public_members_do_not_collide() {
        let src="NAMESPACE East TYPE Count:DINT; END_TYPE
          FUNCTION Scale:Count VAR_INPUT n:Count; END_VAR Scale:=n*2; END_FUNCTION
          FUNCTION_BLOCK Line VAR_OUTPUT n:Count; END_VAR n:=Scale(n+1); END_FUNCTION_BLOCK END_NAMESPACE
          NAMESPACE West FUNCTION Scale:INT VAR_INPUT n:INT; END_VAR Scale:=n+10; END_FUNCTION
          CLASS Box VAR PUBLIC n:INT; END_VAR METHOD Scale:INT VAR_INPUT x:INT; END_VAR Scale:=n+x; END_METHOD END_CLASS
          END_NAMESPACE USING East; VAR belt:Line; other:West.Box; a,b:DINT; END_VAR
          belt(); a:=belt.n+WEST.Scale(n:=3); other.n:=3; b:=other.Scale(4)+eAst.Scale(5);";
        let mut compiler = Compiler::default();
        let mut accepts = |s: &str| {
            compiler
                .compile(&s.encode_utf16().collect::<Vec<_>>())
                .is_some()
        };
        assert!(accepts(src));
        assert!(!accepts(&src.replace("VAR PUBLIC", "VAR PRIVATE")));
    }
    #[test]
    fn nested_scopes_resolve_before_removing_imports() {
        let src =
            "NAMESPACE A FUNCTION F:INT VAR_INPUT v:INT; END_VAR F:=v+1; END_FUNCTION END_NAMESPACE
        NAMESPACE B FUNCTION F:INT VAR_INPUT v:INT; END_VAR F:=v+2; END_FUNCTION END_NAMESPACE
        USING A; VAR x:INT; END_VAR x:=F(1)+B.F(2);";
        let mut c = Compiler::default();
        let mut compile = |s: &str| c.compile(&s.encode_utf16().collect::<Vec<_>>());
        assert!(compile(src).is_some());
        assert!(compile(&src.replace("USING A;", "USING A,B;")).is_none());
        assert!(compile(&src.replace("USING A;", "USING Missing;")).is_none());
    }
}
