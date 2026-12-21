//! Method calls resolve against the statically declared receiver. Reuse
//! the instance and signature tables built for emission.
use super::*;
use declarations::Access;

fn is_public_field(d: &Tokens, field_name: usize) -> bool {
    let mut k = field_name;
    while k > 0 {
        k -= 1;
        if d.key(k) == "VAR" {
            return d.key(k + 1) == "PUBLIC";
        }
        if matches!(d.key(k), "END_VAR" | "CLASS" | "FUNCTION_BLOCK") {
            return false;
        }
    }
    false
}

pub(in crate::object_source) fn unknown_parameter(d: &Tokens, at: usize) -> Option<usize> {
    if !matches!(d.key(at.wrapping_sub(1)), "METHOD" | "PUBLIC" | "OVERRIDE") {
        return None;
    }
    let mut i = at + 1;
    while !matches!(d.key(i), "END_METHOD" | "") {
        if d.key(i) == "VAR_INPUT"
            && d.key(i + 2) == ":"
            && d.kinds.get(i + 3) == Some(&lexer::IDENT)
        {
            let name = d.key(i + 3);
            if source::scalar(name).is_none()
                && crate::source_body::calendar::type_name(name).is_none()
                && crate::standard_records::kind(name).is_none()
                && !d.keys.windows(2).any(|w| {
                    matches!(
                        w[0].as_str(),
                        "CLASS" | "TYPE" | "FUNCTION_BLOCK" | "INTERFACE"
                    ) && w[1] == name
                })
                && !d.keys.windows(2).any(|w| w[0] == name && w[1] == ":")
            {
                return Some(i + 1);
            }
        }
        i += 1;
    }
    None
}

pub(in crate::object_source) fn members(d: &Tokens) -> Option<(usize, u32, String)> {
    let mut issue = None;
    let Some(model) = Model::read(d, &mut issue) else {
        return issue;
    };
    for v in &model.declarations {
        if let Some(obj) = model.objects.get(&v.ty)
            && obj.abstracted
        {
            return Some((
                v.name,
                0,
                format!(
                    "'{}' is ABSTRACT, so nothing is an instance of it",
                    d.text[obj.name]
                ),
            ));
        }
    }
    let array_vars: HashMap<&str, String> = d
        .keys
        .windows(5)
        .enumerate()
        .filter_map(|(k, w)| {
            if d.kinds[k] == lexer::IDENT && w[1] == ":" && w[2] == "ARRAY" && w[3] == "[" {
                let mut end = k + 4;
                while end < d.keys.len() && d.key(end) != "]" {
                    end += 1;
                }
                if d.key(end + 1) == "OF" && !d.keys[k + 4..end].iter().any(|s| s == "*") {
                    let sig = format!(
                        "{}:{}",
                        d.keys[k + 4..end].join(""),
                        d.key(end + 2)
                    );
                    return Some((d.key(k), sig));
                }
            }
            None
        })
        .collect();
    if !array_vars.is_empty() {
        for i in model.start..d.keys.len().saturating_sub(2) {
            if matches!(d.key(i + 1), ":=")
                && let (Some(a), Some(b)) = (array_vars.get(d.key(i)), array_vars.get(d.key(i + 2)))
                && a != b
            {
                return Some((i + 2, 0, "array dimensions do not match".into()));
            }
        }
    }
    for obj in model.objects.values() {
        let Some(parent_key) = obj.parent.as_deref() else {
            continue;
        };
        let mut priv_fields: HashMap<&str, &str> = HashMap::new();
        let mut anc = Some(parent_key);
        while let Some(ak) = anc {
            if let Some(base) = model.objects.get(ak) {
                for f in &base.fields {
                    if f.mode == Mode::Local && !is_public_field(d, f.name) {
                        let mut k = f.name;
                        let mut is_priv = false;
                        while k > 0 {
                            k -= 1;
                            if d.key(k) == "VAR" {
                                is_priv = d.key(k + 1) == "PRIVATE";
                                break;
                            }
                            if matches!(d.key(k), "END_VAR" | "CLASS" | "FUNCTION_BLOCK") {
                                break;
                            }
                        }
                        if is_priv {
                            priv_fields.insert(d.key(f.name), &d.text[base.name]);
                        }
                    }
                }
                anc = base.parent.as_deref();
            } else {
                break;
            }
        }
        if priv_fields.is_empty() {
            continue;
        }
        for m in obj.methods.values() {
            for idx in m.body.clone() {
                if d.kinds[idx] == lexer::IDENT
                    && d.key(idx.wrapping_sub(1)) != "."
                    && let Some(&owner_name) = priv_fields.get(d.key(idx))
                {
                    return Some((
                        idx,
                        0,
                        format!("'{}' is PRIVATE to '{owner_name}'", d.text[idx]),
                    ));
                }
            }
        }
    }
    let vars = model
        .declarations
        .iter()
        .map(|v| (d.key(v.name), v))
        .collect::<HashMap<_, _>>();
    for i in model.start..d.keys.len() - 1 {
        let Some(var) = vars.get(d.key(i)) else {
            continue;
        };
        let Some(object) = model.objects.get(&var.ty) else {
            continue;
        };
        let instance = &d.text[i];
        let ty = &d.text[object.name];
        if object.interface
            && i >= 2
            && d.key(i - 1) == ":="
            && d.key(i + 1) == ";"
            && !vars
                .get(d.key(i - 2))
                .and_then(|lhs| model.objects.get(&lhs.ty))
                .is_some_and(|lhs_obj| lhs_obj.interface)
        {
            return Some((
                i,
                0,
                format!("'{instance}' is an interface: call its methods"),
            ));
        }
        if d.key(i + 1) == "(" && !object.block && !object.interface {
            return Some((
                i,
                1,
                format!("CLASS '{ty}' has no callable body. Call a METHOD of '{instance}'"),
            ));
        }
        if d.key(i + 1) != "." {
            continue;
        }
        let name = &d.text[i + 2];
        let member_key = d.key(i + 2);
        if d.key(i + 3) != "(" {
            let get_key = format!("GET:{member_key}");
            let set_key = format!("SET:{member_key}");
            let getter = model.owner(&var.ty, &get_key);
            let setter = model.owner(&var.ty, &set_key);
            if getter.is_some() || setter.is_some() {
                if i >= 2 && d.key(i - 2) == "REF" && d.key(i - 1) == "(" {
                    return Some((
                        i + 2,
                        0,
                        format!("property '{name}' has no address and cannot be passed to REF()"),
                    ));
                }
                let writing = d.key(i + 3) == ":=";
                let target = if writing { setter } else { getter };
                let Some((owner, accessor)) = target else {
                    return Some((
                        i + 2,
                        0,
                        if writing {
                            format!("property '{name}' is read-only")
                        } else {
                            format!("property '{name}' is write-only")
                        },
                    ));
                };
                let declaring = &d.text[model.objects.get(owner)?.name];
                match accessor.access {
                    Access::Private => {
                        return Some((
                            i + 2,
                            0,
                            format!("property '{name}' is PRIVATE to '{declaring}'"),
                        ));
                    }
                    Access::Protected => {
                        return Some((
                            i + 2,
                            0,
                            format!("property '{name}' is PROTECTED to '{declaring}'"),
                        ));
                    }
                    Access::Public => {}
                }
                if writing
                    && let Some(param) = accessor.args.first()
                    && matches!(d.key(i + 4), "TRUE" | "FALSE")
                    && param.ty != "BOOL"
                {
                    return Some((
                        i + 4,
                        0,
                        format!(
                            "cannot assign BOOL to property '{name}' of type {}",
                            param.ty
                        ),
                    ));
                }
            } else if let Some(field) = object.fields.iter().find(|f| d.key(f.name) == member_key)
                && field.mode == Mode::Local
                && !is_public_field(d, field.name)
            {
                return Some((
                    i + 2,
                    0,
                    format!("'{name}' is PRIVATE to '{ty}' and is not an output"),
                ));
            }
            continue;
        }
        let Some((owner, method)) = model.owner(&var.ty, member_key) else {
            return Some((i, 1, format!("'{ty}' has no method '{name}'")));
        };
        let declaring = &d.text[model.objects.get(owner)?.name];
        let name = &d.text[method.name];
        let len = name.encode_utf16().count() as u32;
        match method.access {
            Access::Private => {
                return Some((
                    i,
                    len,
                    format!(
                        "method '{name}' is PRIVATE to '{declaring}': only its own body and methods may use it"
                    ),
                ));
            }
            Access::Protected => {
                return Some((
                    i,
                    len,
                    format!(
                        "method '{name}' is PROTECTED: only '{declaring}' and the blocks derived from it may use it"
                    ),
                ));
            }
            Access::Public => {}
        }
        if method.result.is_none() && d.key(i.wrapping_sub(1)) == ":=" {
            return Some((
                i,
                1,
                format!(
                    "'{name}' returns nothing, so it is called as a statement of its own: {instance}.{name}(...);"
                ),
            ));
        }
    }
    None
}
