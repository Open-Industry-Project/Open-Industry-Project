//! Watch scope resolution and CONFIGURATION instance discovery.
use super::json::{JsonOut, JsonVal};
use super::structure::{CleanTokens, PouKind, parse_structure};
use std::collections::{HashMap, HashSet};

struct InstanceArg {
    name: String,
    type_name: Option<String>,
}

fn instances_of_type(instances: &[InstanceArg], ty: &str) -> Vec<String> {
    instances
        .iter()
        .filter(|i| {
            i.type_name
                .as_deref()
                .is_some_and(|t| t.eq_ignore_ascii_case(ty))
        })
        .map(|i| i.name.clone())
        .collect()
}

fn monitored_of(names: &[String], picked: Option<&str>) -> Option<String> {
    if let Some(p) = picked
        && let Some(hit) = names.iter().find(|n| n.eq_ignore_ascii_case(p))
    {
        return Some(hit.clone());
    }
    names.first().cloned()
}

pub fn query_watch_scopes(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let mut instances = Vec::new();
    if let Some(arr) = args.get("instances").and_then(JsonVal::as_arr) {
        for item in arr {
            let Some(name) = item.get_str("name") else {
                continue;
            };
            let type_name = item.get_str("type").map(str::to_owned);
            instances.push(InstanceArg {
                name: name.to_owned(),
                type_name,
            });
        }
    }
    let mut picked: HashMap<String, String> = HashMap::new();
    if let Some(entries) = args.get("picked").and_then(JsonVal::as_obj) {
        for (k, v) in entries {
            if let Some(s) = v.as_str() {
                picked.insert(k.to_ascii_uppercase(), s.to_owned());
            }
        }
    }

    let mut out = JsonOut::with_capacity(512);
    let Some(toks) = CleanTokens::lex(source) else {
        out.raw("{\"pous\":[],\"shared\":[],\"configPrograms\":[]}");
        return out.into_bytes();
    };
    let st = parse_structure(source, &toks);

    out.raw("{\"pous\":[");
    let mut first_pou = true;
    for p in &st.pous {
        if !matches!(
            p.kind,
            PouKind::Program | PouKind::FunctionBlock | PouKind::Class | PouKind::Function
        ) {
            continue;
        }
        if !first_pou {
            out.ch(',');
        }
        first_pou = false;
        let mut locals = Vec::new();
        let mut seen = HashSet::new();
        if p.kind == PouKind::Function {
            let key = p.name.to_ascii_uppercase();
            if seen.insert(key.clone()) {
                locals.push(key);
            }
        }
        for d in &p.decls {
            let key = d.name.to_ascii_uppercase();
            if seen.insert(key.clone()) {
                locals.push(key);
            }
        }
        if matches!(p.kind, PouKind::FunctionBlock | PouKind::Class) {
            for m in &p.methods {
                for d in &m.decls {
                    let key = d.name.to_ascii_uppercase();
                    if seen.insert(key.clone()) {
                        locals.push(key);
                    }
                }
            }
        }
        let kind_str = if p.kind == PouKind::Program {
            "program"
        } else {
            "block"
        };
        let inst = if p.kind == PouKind::Program {
            let names = instances_of_type(&instances, &p.name);
            monitored_of(
                &names,
                picked.get(&p.name.to_ascii_uppercase()).map(String::as_str),
            )
        } else {
            None
        };
        out.raw("{\"kind\":");
        out.str(kind_str);
        out.raw(",\"start\":");
        out.u32(p.kw_offset);
        out.raw(",\"end\":");
        out.u32(p.end_offset);
        out.raw(",\"locals\":");
        out.str_list(&locals);
        out.raw(",\"instance\":");
        out.opt_str(inst.as_deref());
        out.ch('}');
    }
    out.raw("],\"shared\":[");
    let mut first_shared = true;
    for p in &st.pous {
        if p.kind != PouKind::Program {
            continue;
        }
        let names = instances_of_type(&instances, &p.name);
        if names.len() <= 1 {
            continue;
        }
        let monitored = monitored_of(
            &names,
            picked.get(&p.name.to_ascii_uppercase()).map(String::as_str),
        )
        .unwrap_or_default();
        if !first_shared {
            out.ch(',');
        }
        first_shared = false;
        out.raw("{\"type\":");
        out.str(&p.name);
        out.raw(",\"start\":");
        out.u32(p.kw_offset);
        out.raw(",\"instances\":");
        out.str_list(&names);
        out.raw(",\"monitored\":");
        out.str(&monitored);
        out.ch('}');
    }
    out.raw("],\"configPrograms\":[");
    if let Some(cfg) = &st.configuration {
        for (idx, cp) in cfg.programs.iter().enumerate() {
            if idx > 0 {
                out.ch(',');
            }
            out.raw("{\"name\":");
            out.str(&cp.name);
            out.raw(",\"type\":");
            out.opt_str(cp.type_name.as_deref());
            out.ch('}');
        }
    }
    out.raw("]}");
    out.into_bytes()
}
