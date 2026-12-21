//! TC6 2.01 section 6.5 connector/continuation alias resolution.
use crate::xml::XmlNode;
use std::collections::{HashMap, HashSet};

fn is_alias(n: &XmlNode) -> bool {
    n.name == "connector" || n.name == "continuation"
}

fn label(n: &XmlNode) -> Result<String, String> {
    let name = n.attr("name").unwrap_or("").trim();
    if name.is_empty() {
        return Err(format!(
            "{} {} has no name",
            n.name,
            n.attr("localId").unwrap_or("")
        ));
    }
    Ok(name.to_ascii_uppercase())
}

fn id(value: Option<&str>) -> Result<String, String> {
    let raw = value.unwrap_or("");
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("invalid connector or diagram element id '{raw}'"));
    }
    let Ok(n) = raw.parse::<u64>() else {
        return Err(format!("invalid connector or diagram element id '{raw}'"));
    };
    if n > (1u64 << 53) - 1 {
        return Err(format!("invalid connector or diagram element id '{raw}'"));
    }
    Ok(n.to_string())
}

fn source_link(link: &XmlNode, source: &XmlNode, name: &str) -> Result<XmlNode, String> {
    let mut out = link.clone();
    out.set_attr(
        "refLocalId".to_owned(),
        source.attr("localId").unwrap_or("").to_owned(),
    );
    if source.name == "block" {
        let outputs: Vec<&XmlNode> = source
            .kid("outputVariables")
            .map(|g| g.kids("variable").collect())
            .unwrap_or_default();
        let mut pins: Vec<&XmlNode> = outputs.clone();
        if let Some(g) = source.kid("inOutVariables") {
            pins.extend(g.kids("variable"));
        }
        let pin = link.attr("formalParameter").map(str::to_ascii_uppercase);
        let matches: Vec<&XmlNode> = if let Some(ref pin_u) = pin {
            pins.into_iter()
                .filter(|p| {
                    p.attr("formalParameter")
                        .is_some_and(|f| f.eq_ignore_ascii_case(pin_u))
                })
                .collect()
        } else {
            outputs
                .into_iter()
                .filter(|p| {
                    p.attr("formalParameter")
                        .is_some_and(|f| !f.eq_ignore_ascii_case("ENO"))
                })
                .collect()
        };
        if pin.is_some() && matches.len() > 1 {
            return Err(format!(
                "ambiguous block output '{}' for connector '{name}'",
                pin.unwrap()
            ));
        }
        let Some(matched) = matches.first() else {
            return Err(format!(
                "connector '{name}' has no matching block output '{}'",
                pin.unwrap_or_default()
            ));
        };
        let Some(fp) = matched.attr("formalParameter") else {
            return Err(format!(
                "connector '{name}' has no matching block output '{}'",
                pin.unwrap_or_default()
            ));
        };
        if fp.is_empty() {
            return Err(format!(
                "connector '{name}' has no matching block output '{}'",
                pin.unwrap_or_default()
            ));
        }
        out.set_attr("formalParameter".to_owned(), fp.to_owned());
    }
    Ok(out)
}

fn resolve(body: &XmlNode) -> Result<XmlNode, String> {
    let mut nodes: HashMap<String, &XmlNode> = HashMap::new();
    let mut drivers: HashMap<String, &XmlNode> = HashMap::new();
    let mut ends: HashMap<String, String> = HashMap::new();
    let mut order_names: Vec<String> = Vec::new();
    let mut seen_order: HashSet<String> = HashSet::new();

    for node in &body.children {
        if !is_alias(node) && node.attr("localId").is_none() {
            continue;
        }
        let key = id(node.attr("localId"))?;
        if nodes.contains_key(&key) {
            return Err(format!("ambiguous connector wiring, duplicate localId {key}"));
        }
        nodes.insert(key.clone(), node);
        if node.name == "continuation" {
            let name = label(node)?;
            if node
                .kid("connectionPointOut")
                .and_then(|p| p.kid("expression"))
                .is_some()
            {
                return Err(format!("continuation '{name}' also writes an expression"));
            }
            if seen_order.insert(name.clone()) {
                order_names.push(name.clone());
            }
            ends.insert(key, name);
        }
        if node.name != "connector" {
            continue;
        }
        let name = label(node)?;
        if drivers.contains_key(&name) {
            return Err(format!("ambiguous drivers for connector '{name}'"));
        }
        let points: Vec<&XmlNode> = node.kids("connectionPointIn").collect();
        let mut links: Vec<&XmlNode> = Vec::new();
        for p in &points {
            links.extend(p.kids("connection"));
            links.extend(p.kids("expression"));
        }
        if links.is_empty() {
            return Err(format!("connector '{name}' has no driver"));
        }
        if points.len() != 1 || links.len() != 1 {
            return Err(format!("ambiguous drivers for connector '{name}'"));
        }
        if seen_order.insert(name.clone()) {
            order_names.push(name.clone());
        }
        drivers.insert(name, links[0]);
    }

    let mut resolved: HashMap<String, XmlNode> = HashMap::new();
    for first in order_names {
        let mut chain: Vec<String> = Vec::new();
        let mut chain_set: HashSet<String> = HashSet::new();
        let mut name = first;
        let final_link = loop {
            if let Some(existing) = resolved.get(&name) {
                break existing.clone();
            }
            if !chain_set.insert(name.clone()) {
                return Err(format!("a cycle of connectors at '{name}'"));
            }
            chain.push(name.clone());
            let Some(&link) = drivers.get(&name) else {
                return Err(format!("continuation '{name}' has no matching connector"));
            };
            if link.name == "expression" {
                if link.text.trim().is_empty() {
                    return Err(format!("connector '{name}' has an empty expression"));
                }
                break link.clone();
            }
            let key = id(link.attr("refLocalId"))?;
            let Some(&producer) = nodes.get(&key) else {
                return Err(format!("connector '{name}' has no source at localId {key}"));
            };
            if matches!(
                producer.name.as_str(),
                "connector" | "outVariable" | "rightPowerRail" | "comment" | "vendorElement"
            ) {
                return Err(format!("connector '{name}' has no source at localId {key}"));
            }
            if let Some(next) = ends.get(&key) {
                if link.attr("formalParameter").is_some_and(|s| !s.is_empty()) {
                    return Err(format!("continuation '{next}' has no named output"));
                }
                name = next.clone();
            } else {
                break source_link(link, producer, &name)?;
            }
        };
        for k in chain {
            resolved.insert(k, final_link.clone());
        }
    }

    fn rewrite(
        node: &XmlNode,
        body_name: &str,
        nodes: &HashMap<String, &XmlNode>,
        ends: &HashMap<String, String>,
        resolved: &HashMap<String, XmlNode>,
    ) -> Result<XmlNode, String> {
        let mut out = node.clone();
        let mut new_children = Vec::with_capacity(node.children.len());
        for p in &node.children {
            if matches!(
                p.name.as_str(),
                "inputVariables" | "inOutVariables" | "variable" | "condition"
            ) {
                new_children.push(rewrite(p, body_name, nodes, ends, resolved)?);
                continue;
            }
            if p.name != "connectionPointIn" {
                new_children.push(p.clone());
                continue;
            }
            let conn_count = p.kids("connection").count();
            let has_expr = p.kid("expression").is_some();
            let mut p_out = p.clone();
            let mut p_children = Vec::with_capacity(p.children.len());
            for link in &p.children {
                if link.name != "connection" {
                    p_children.push(link.clone());
                    continue;
                }
                let r = id(link.attr("refLocalId"))?;
                let Some(name) = ends.get(&r) else {
                    if nodes.get(&r).is_some_and(|n| n.name == "connector") {
                        return Err(format!(
                            "a wire reads connector {r} directly instead of a continuation"
                        ));
                    }
                    p_children.push(link.clone());
                    continue;
                };
                if link.attr("formalParameter").is_some_and(|s| !s.is_empty()) {
                    return Err(format!("continuation '{name}' has no named output"));
                }
                let source = &resolved[name];
                if has_expr || (source.name == "expression" && conn_count != 1) {
                    return Err(format!(
                        "continuation '{name}' supplies one of several values to an input"
                    ));
                }
                if source.name == "expression" && body_name == "LD" && node.name != "variable" {
                    return Err(format!(
                        "connector '{name}' supplies an expression where the rung needs a power link"
                    ));
                }
                p_children.push(source.clone());
            }
            p_out.children = p_children;
            new_children.push(p_out);
        }
        out.children = new_children;
        Ok(out)
    }

    let mut out = body.clone();
    let mut children = Vec::new();
    for c in &body.children {
        if !is_alias(c) {
            children.push(rewrite(c, &body.name, &nodes, &ends, &resolved)?);
        }
    }
    out.children = children;
    Ok(out)
}

pub fn connected_diagram(
    body: &XmlNode,
    pou: &str,
    notes: &mut impl FnMut(String),
) -> Option<XmlNode> {
    if !body.children.iter().any(is_alias) {
        return Some(body.clone());
    }
    match resolve(body) {
        Ok(n) => Some(n),
        Err(msg) => {
            notes(format!(
                "POU '{pou}' has invalid {} wiring. {msg}. The POU was left out.",
                body.name
            ));
            None
        }
    }
}
