//! Check references while the declaration and use still share token ids.
//! Defer paths needing a nested record or dynamic type to the full resolver.
use super::*;

#[derive(Default, Clone)]
struct Symbol {
    ty: String,
    constant: bool,
    temporary: bool,
    local: bool,
    output: bool,
}

fn scalar(ty: &str) -> bool {
    source::scalar(ty.split('[').next().unwrap_or("")).is_some()
}

fn read_type(d: &Tokens, i: &mut usize) -> Option<String> {
    if d.take(i, "ARRAY") {
        d.require(i, "[")?;
        while !d.take(i, "]") {
            if !matches!(d.key(*i), ".." | "-" | "," | "+" | "*")
                && d.kinds.get(*i) != Some(&lexer::NUM)
            {
                return None;
            }
            *i += 1;
        }
        d.require(i, "OF")?;
    }
    let mut ty = String::new();
    while d.take(i, "REF_TO") {
        ty.push_str("REF_TO ");
    }
    let name = d.key(*i);
    if !scalar(name) && d.kinds.get(*i) != Some(&lexer::IDENT) {
        return None;
    }
    ty.push_str(name);
    *i += 1;
    if matches!(name, "STRING" | "WSTRING" | "USTRING") && d.take(i, "[") {
        let n = d.key(*i).parse::<u16>().ok()?;
        ty.push_str(&format!("[{n}]"));
        *i += 1;
        d.require(i, "]")?;
    }
    Some(ty)
}

impl Issues<'_> {
    pub(super) fn reference(&self) -> Option<Diagnostic> {
        let d = self.d;
        let mut names = HashMap::<String, Symbol>::new();
        let mut outer = HashMap::new();
        let mut block = false;
        let mut function = false;
        let mut method = false;
        let mut ranges = HashMap::new();
        let mut aliases = HashMap::<String, String>::new();
        let mut pins = HashMap::<&str, Vec<(&str, usize, String)>>::new();
        let mut active = None;
        let mut borrowed = HashSet::new();
        let mut i = 0;
        while i + 1 < d.keys.len() {
            let key = d.key(i);
            match key {
                "TYPE" => {
                    i += 1;
                    while !d.take(&mut i, "END_TYPE") {
                        let name = d.name(&mut i)?;
                        d.require(&mut i, ":")?;
                        if d.take(&mut i, "STRUCT") {
                            d.until(&mut i, "END_STRUCT")?;
                        } else {
                            let ty = read_type(d, &mut i)?;
                            if d.take(&mut i, "(") {
                                d.until(&mut i, ")")?;
                                ranges.insert(d.key(name), &d.text[name]);
                            } else {
                                let ty = aliases.get(&ty).cloned().unwrap_or(ty);
                                aliases.insert(d.key(name).to_owned(), ty);
                            }
                        }
                        d.take(&mut i, ";");
                    }
                    continue;
                }
                "CLASS" | "FUNCTION_BLOCK" => {
                    block = true;
                    i += 2;
                    continue;
                }
                "METHOD" | "FUNCTION" => {
                    method = key == "METHOD";
                    function = true;
                    outer = names.clone();
                    i += 1;
                    while matches!(d.key(i), "PUBLIC" | "PROTECTED" | "PRIVATE" | "OVERRIDE") {
                        i += 1;
                    }
                    let at = d.name(&mut i)?;
                    active = Some(d.key(at));
                    if d.take(&mut i, ":") {
                        let ty = read_type(d, &mut i)?;
                        let ty = aliases.get(&ty).cloned().unwrap_or(ty);
                        names.insert(
                            d.key(at).to_owned(),
                            Symbol {
                                ty,
                                ..Default::default()
                            },
                        );
                    }
                    continue;
                }
                "END_METHOD" | "END_FUNCTION" => {
                    function = false;
                    method = false;
                    names = std::mem::take(&mut outer);
                    active = None;
                    borrowed.clear();
                }
                "END_FUNCTION_BLOCK" | "END_CLASS" => {
                    block = false;
                    names.clear();
                }
                "VAR" | "VAR_GLOBAL" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP" => {
                    i += 1;
                    let constant = d.take(&mut i, "CONSTANT");
                    let local = matches!(key, "VAR" | "VAR_TEMP") && function;
                    while !d.take(&mut i, "END_VAR") {
                        let mut fields = vec![d.name(&mut i)?];
                        while d.take(&mut i, ",") {
                            fields.push(d.name(&mut i)?);
                        }
                        d.require(&mut i, ":")?;
                        let ty = read_type(d, &mut i)?;
                        let ty = aliases.get(&ty).cloned().unwrap_or(ty);
                        if d.take(&mut i, ":=") {
                            if ty.starts_with("REF_TO ") {
                                let id = fields[0];
                                return Some(self.issue(id,0,format!("'{}' is a REF_TO, and it has no initial value (it starts NULL): give it a reference in the code (r := REF(place);)",d.text[id])));
                            }
                            d.until(&mut i, ";")?;
                        } else {
                            d.require(&mut i, ";")?;
                        }
                        for id in fields {
                            if let Some(owner) = active
                                && matches!(key, "VAR_INPUT" | "VAR_IN_OUT" | "VAR_OUTPUT")
                            {
                                pins.entry(owner).or_default().push((key, id, ty.clone()));
                            }
                            names.insert(
                                d.key(id).to_owned(),
                                Symbol {
                                    ty: ty.clone(),
                                    constant,
                                    local,
                                    temporary: local
                                        || key == "VAR_TEMP"
                                        || (function
                                            && matches!(
                                                key,
                                                "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT"
                                            ))
                                        || (block && key == "VAR_IN_OUT"),
                                    output: block && !function && key == "VAR_OUTPUT",
                                },
                            );
                        }
                    }
                    continue;
                }
                _ => {}
            }
            let at = i;
            i += 1;
            if d.key(at.wrapping_sub(1)) == "." {
                continue;
            }
            if let Some(args) = pins.get(key)
                && d.key(i) == "("
            {
                let (arg, pin) = if d.key(i + 2) == "=>" {
                    (
                        i + 3,
                        args.iter().find(|(_, id, _)| d.key(*id) == d.key(i + 1)),
                    )
                } else {
                    (
                        i + 1,
                        args.iter().find(|(section, _, _)| *section != "VAR_OUTPUT"),
                    )
                };
                if let (Some((section, id, ty)), Some(actual)) = (pin, names.get(d.key(arg)))
                    && d.key(arg + 1) == ")"
                    && ty.starts_with("REF_TO ")
                {
                    if *section == "VAR_OUTPUT" && actual.ty != *ty {
                        return Some(self.issue(
                            arg,
                            1,
                            format!(
                                "VAR_OUTPUT '{}' needs exactly {ty}, got {}",
                                d.text[*id], actual.ty
                            ),
                        ));
                    }
                    if *section == "VAR_IN_OUT" && borrowed.contains(d.key(arg)) {
                        return Some(self.issue(
                            arg,
                            1,
                            format!(
                                "VAR_IN_OUT '{}' cannot keep a reference to a temporary in '{}'",
                                d.text[*id], d.text[arg]
                            ),
                        ));
                    }
                }
            }
            let Some(dest) = names.get(key) else {
                continue;
            };
            let mut name = d.text[at].clone();
            let mut op = i;
            if d.key(op) == "[" && d.key(op + 2) == "]" {
                name.push_str(&d.text[op..op + 3].join(""));
                op += 3;
            }
            let target = dest.ty.strip_prefix("REF_TO ");
            if d.key(op) == "^" {
                let mut carets = 0usize;
                let mut ty_str = dest.ty.as_str();
                while d.key(op + carets) == "^" {
                    if let Some(inner) = ty_str.strip_prefix("REF_TO ") {
                        ty_str = inner;
                        carets += 1;
                    } else {
                        return Some(self.issue(
                            at,
                            1,
                            format!(
                                "'{name}' is {ty_str}, not a REF_TO, so ^ cannot dereference it"
                            ),
                        ));
                    }
                }
                if d.key(op + carets) == ":=" {
                    if d.key(op + carets + 1) == "REF"
                        && d.key(op + carets + 2) == "("
                        && let Some(src) = names.get(d.key(op + carets + 3))
                        && src.temporary
                    {
                        return Some(self.issue(
                            op + carets + 3,
                            0,
                            format!(
                                "cannot store a reference to temporary '{}' through dereferenced reference",
                                d.text[op + carets + 3]
                            ),
                        ));
                    }
                    if borrowed.contains(d.key(op + carets + 1)) {
                        return Some(self.issue(
                            op + carets + 1,
                            0,
                            format!(
                                "cannot store '{}' through dereferenced reference: it holds a reference to a temporary",
                                d.text[op + carets + 1]
                            ),
                        ));
                    }
                }
            }
            if d.key(op) == "." && target.is_none() {
                let mut cur = op;
                while d.key(cur) == "." && d.kinds.get(cur + 1) == Some(&lexer::IDENT) {
                    cur += 2;
                    if d.key(cur) == "[" && d.key(cur + 2) == "]" {
                        cur += 3;
                    }
                }
                if d.key(cur) == ":=" {
                    if dest.constant {
                        return Some(self.issue(
                            at,
                            0,
                            format!("cannot assign to CONSTANT '{}'", d.text[at]),
                        ));
                    }
                    if d.key(cur + 1) == "REF"
                        && d.key(cur + 2) == "("
                        && let Some(src) = names.get(d.key(cur + 3))
                        && src.temporary
                    {
                        return Some(self.issue(
                            cur + 3,
                            0,
                            format!(
                                "cannot store a reference to temporary '{}' in a struct field",
                                d.text[cur + 3]
                            ),
                        ));
                    }
                    if d.key(cur + 1) == "NULL" && cur > op + 2 {
                        return Some(self.issue(
                            op + 1,
                            0,
                            "cannot assign to function-block output",
                        ));
                    }
                }
            }
            if d.key(op) == "."
                && target.is_some()
                && d.kinds.get(op + 1) == Some(&lexer::IDENT)
                && d.key(op + 2) != "("
            {
                return Some(self.issue(at,1,format!("'{name}' is a REF_TO: dereference it to reach what it refers to, {name}^.{}",d.text[op+1])));
            }
            let arg = op + 1;
            if matches!(d.key(op), "=" | "<>") {
                if target.is_some() && d.key(arg) == "0" {
                    return Some(self.issue(
                        op,
                        1,
                        format!("'{name}' is a REF_TO: compare it with NULL, not 0"),
                    ));
                }
                if d.key(arg) == "NULL" && scalar(&dest.ty) && !names.contains_key("NULL") {
                    return Some(self.issue(
                        op,
                        1,
                        "NULL is compared only with a REF_TO (or an interface): r <> NULL",
                    ));
                }
                if let (Some(a), Some(b)) = (
                    target,
                    names
                        .get(d.key(arg))
                        .and_then(|v| v.ty.strip_prefix("REF_TO ")),
                ) && scalar(a)
                    && scalar(b)
                    && a != b
                    && d.key(arg + 1) == ";"
                {
                    return Some(self.issue(
                        op,
                        1,
                        "reference comparison requires matching REF_TO types",
                    ));
                }
            }
            if d.key(op) != ":=" {
                continue;
            }
            let Some(want) = target else {
                if !scalar(&dest.ty) {
                    continue;
                }
                if d.key(arg) == "REF" && d.key(arg + 1) == "(" {
                    return Some(self.issue(arg,0,"REF(x) is a reference to x: give it to a REF_TO (r := REF(x);) or to a REF_TO input; dereference a REF_TO with ^ to read what it refers to"));
                }
                if d.key(arg + 1) != ";" {
                    continue;
                }
                if d.key(arg) == "NULL" && !names.contains_key("NULL") {
                    return Some(self.issue(arg,0,"NULL is the reference to nothing: give it to a REF_TO (r := NULL;) or compare one with it (r <> NULL)"));
                }
                if names
                    .get(d.key(arg))
                    .is_some_and(|v| v.ty.starts_with("REF_TO "))
                {
                    let src = &d.text[arg];
                    return Some(self.issue(arg,1,format!("'{src}' is a REF_TO: dereference it to read what it refers to ({src}^), or compare it with NULL")));
                }
                continue;
            };
            if d.key(arg) == "0" && d.key(arg + 1) == ";" {
                return Some(self.issue(
                    arg,
                    1,
                    format!("'{name}' is a REF_TO: give it NULL for no reference, not 0"),
                ));
            }
            if d.key(arg) == "REF" && d.key(arg + 1) == "(" {
                let pos = arg + 2;
                let src = if d.key(pos) == "THIS" && d.key(pos + 1) == "." {
                    pos + 2
                } else {
                    pos
                };
                let Some(value) = names.get(d.key(src)) else {
                    continue;
                };
                let provided = &d.text[src];
                if matches!(d.key(src + 1), "+" | "-" | "*" | "/" | "MOD") {
                    return Some(self.issue(src+1,1,format!("'{name}': REF() takes a place - a variable, a field, an element - not a value")));
                }
                let mut end_src = src + 1;
                while d.key(end_src) == "^" {
                    end_src += 1;
                }
                if d.key(end_src) != ")" {
                    continue;
                }
                if value.constant {
                    return Some(self.issue(pos,1,format!("'{name}' cannot refer to CONSTANT '{provided}': it would write through to it")));
                }
                if value.output {
                    return Some(self.issue(pos,1,format!("'{name}' cannot expose a writable reference to function-block output '{provided}'")));
                }
                if (value.temporary || borrowed.contains(d.key(src))) && !dest.local {
                    let scope = if method { "method" } else { "function" };
                    return Some(self.issue(pos,1,format!("'{name}' cannot refer to '{provided}': it is a temporary of the {scope} running, gone when it returns, while the reference stays")));
                }
                if value.temporary || borrowed.contains(d.key(src)) {
                    borrowed.insert(key);
                }
                if end_src > src + 1 {
                    continue;
                }
                if let Some(range) = ranges.get(value.ty.as_str()) {
                    return Some(self.issue(pos,1,format!("'{name}' cannot refer to '{provided}': writing through REF_TO {want} would bypass the bounds of {range}")));
                }
                if want != value.ty
                    && scalar(want.trim_start_matches("REF_TO "))
                    && scalar(value.ty.trim_start_matches("REF_TO "))
                {
                    if let Some((base, len)) = value.ty.split_once('[')
                        && matches!(base, "STRING" | "WSTRING" | "USTRING")
                        && want.starts_with(base)
                        && want.contains('[')
                    {
                        let len = len.strip_suffix(']')?;
                        return Some(self.issue(pos,1,format!("'{name}' refers to {want}, and '{provided}' holds {len} characters: their capacities must match")));
                    }
                    return Some(self.issue(pos,1,format!("'{name}' refers to {want}, and '{provided}' is {}: a reference refers to a place of exactly its type",value.ty)));
                }
            } else if let Some(value) = names.get(d.key(arg))
                && (d.key(arg + 1) == ";"
                    || (d.key(arg + 1) == "^" && d.key(arg + 2) == ";"))
                && value.ty.starts_with("REF_TO ")
            {
                if !dest.local && borrowed.contains(d.key(arg)) {
                    return Some(self.issue(
                        arg,
                        1,
                        format!(
                            "'{name}' cannot keep '{}': it holds a reference to a temporary",
                            d.text[arg]
                        ),
                    ));
                }
                if d.key(arg + 1) == ";" && value.ty != dest.ty && scalar(want) {
                    let target = want.split('[').next()?;
                    return Some(self.issue(arg,1,format!("'{name}' refers to {target}, and '{}' is {}: a reference is given one of exactly its type",d.text[arg],value.ty)));
                }
            }
        }
        None
    }
}
