//! PLCopen TC6 `<LD>` reader (series-parallel reduction + contact bridge expansion)
//! and writer, matching `src/plc/ladder/ladderXml.ts`.
use crate::connections::connected_diagram;
use crate::xml::{XmlNode, esc};
use std::collections::{HashMap, HashSet};

pub const OIP_XML: &str = "http://www.openindustryproject.org/plcopenxml";

fn iec_pin_name(ty: &str, pin: &str) -> String {
    let t = ty.to_ascii_uppercase();
    let p = pin.to_ascii_uppercase();
    match (t.as_str(), p.as_str()) {
        ("CTU", "RESET") => "R".to_owned(),
        ("CTD", "LOAD") => "LD".to_owned(),
        ("CTUD", "RESET") => "R".to_owned(),
        ("CTUD", "LOAD") => "LD".to_owned(),
        ("SR", "SET1") => "S1".to_owned(),
        ("SR", "RESET") => "R".to_owned(),
        ("RS", "SET") => "S".to_owned(),
        ("RS", "RESET1") => "R1".to_owned(),
        _ => pin.to_owned(),
    }
}

// ── Reading <LD> back into LADDER ... END_LADDER ───────────────────────────

#[derive(Clone)]
struct Link {
    ref_id: i64,
    param: String,
}

fn links_of(point: Option<&XmlNode>) -> Vec<Link> {
    let Some(p) = point else {
        return Vec::new();
    };
    p.kids("connection")
        .map(|c| Link {
            ref_id: c
                .attr("refLocalId")
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(-1),
            param: c.attr("formalParameter").unwrap_or("").to_owned(),
        })
        .collect()
}

fn text_of(n: Option<&XmlNode>) -> String {
    n.map_or_else(String::new, |node| node.deep_text().trim().to_owned())
}

#[derive(Clone)]
enum Tree {
    El { text: String, at: usize },
    Ser(Vec<Tree>),
    Par(Vec<Tree>),
}

impl Tree {
    fn at_of(&self) -> usize {
        match self {
            Tree::El { at, .. } => *at,
            Tree::Ser(items) | Tree::Par(items) => {
                items.iter().map(Tree::at_of).min().unwrap_or(usize::MAX)
            }
        }
    }

    fn is_empty_wire(&self) -> bool {
        matches!(self, Tree::Ser(items) if items.is_empty())
    }

    fn print(&self) -> String {
        match self {
            Tree::El { text, .. } => text.clone(),
            Tree::Ser(items) => items
                .iter()
                .map(Tree::print)
                .collect::<Vec<_>>()
                .join(" "),
            Tree::Par(items) => format!(
                "[{}]",
                items
                    .iter()
                    .map(Tree::print)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        }
    }
}

fn ser(a: Tree, b: Tree) -> Tree {
    let mut items = match a {
        Tree::Ser(v) => v,
        other => vec![other],
    };
    match b {
        Tree::Ser(v) => items.extend(v),
        other => items.push(other),
    }
    if items.len() == 1 {
        items.pop().unwrap()
    } else {
        Tree::Ser(items)
    }
}

fn par(all: Vec<Tree>) -> Tree {
    let mut items: Vec<Tree> = Vec::new();
    for t in all {
        match t {
            Tree::Par(v) => items.extend(v),
            other => items.push(other),
        }
    }
    items.sort_by_key(Tree::at_of);
    let is_exit = |t: &Tree| {
        matches!(t, Tree::El { text, .. } if text.starts_with(">>") || text == "RETURN")
    };
    let mut exits = Vec::new();
    let mut rest = Vec::new();
    for t in items {
        if is_exit(&t) {
            exits.push(t);
        } else {
            rest.push(t);
        }
    }
    if exits.len() == 1
        && !rest.is_empty()
        && rest
            .iter()
            .all(|t| matches!(t, Tree::El { text, .. } if text.starts_with('(')))
    {
        let left = if rest.len() == 1 {
            rest.pop().unwrap()
        } else {
            Tree::Par(rest)
        };
        return ser(left, exits.pop().unwrap());
    }
    rest.extend(exits);
    rest.sort_by_key(Tree::at_of);
    Tree::Par(rest)
}

#[derive(Clone)]
struct Edge {
    from: String,
    to: String,
    tree: Tree,
}

fn cyclic(graph: &[Edge]) -> bool {
    let mut degree: HashMap<&str, usize> = HashMap::new();
    let mut outgoing: HashMap<&str, Vec<&str>> = HashMap::new();
    for e in graph {
        degree.entry(e.from.as_str()).or_insert(0);
        *degree.entry(e.to.as_str()).or_insert(0) += 1;
        outgoing.entry(e.from.as_str()).or_default().push(e.to.as_str());
    }
    let mut ready: Vec<&str> = degree
        .iter()
        .filter_map(|(&k, &d)| (d == 0).then_some(k))
        .collect();
    let mut i = 0;
    while i < ready.len() {
        let node = ready[i];
        i += 1;
        if let Some(outs) = outgoing.get(node) {
            for &to in outs {
                let left = degree.get_mut(to).unwrap();
                *left -= 1;
                if *left == 0 {
                    ready.push(to);
                }
            }
        }
    }
    ready.len() != degree.len()
}

fn is_plain_contact_text(s: &str) -> bool {
    let Some(inner) = s.strip_prefix('|').and_then(|x| x.strip_suffix('|')) else {
        return false;
    };
    let inner = inner.strip_prefix('/').unwrap_or(inner);
    let bytes = inner.as_bytes();
    if bytes.is_empty() || !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    let mut i = 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    while i < bytes.len() {
        if bytes[i] == b'.' {
            i += 1;
            if i >= bytes.len() || !(bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
                return false;
            }
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
        } else if bytes[i] == b'[' {
            i += 1;
            if bytes.get(i) == Some(&b'-') {
                i += 1;
            }
            let d0 = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i == d0 || bytes.get(i) != Some(&b']') {
                return false;
            }
            i += 1;
        } else {
            return false;
        }
    }
    true
}

fn contact_bridge(group: &[Edge], left: &str, right: &str) -> Option<Tree> {
    let mut into: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut coils: Vec<usize> = Vec::new();
    let mut contacts = 0usize;
    for (idx, e) in group.iter().enumerate() {
        if e.tree.is_empty_wire() && e.to == right {
            continue;
        }
        let Tree::El { text, .. } = &e.tree else {
            return None;
        };
        if text.starts_with('(') {
            coils.push(idx);
            continue;
        }
        if !is_plain_contact_text(text) {
            return None;
        }
        into.entry(e.to.as_str()).or_default().push(idx);
        contacts += 1;
    }
    let terminal = coils.first().map(|&i| group[i].from.as_str())?;
    if coils.iter().any(|&ci| {
        group[ci].from != terminal
            || group
                .iter()
                .any(|e| e.from == group[ci].to && e.to != right)
    }) {
        return None;
    }
    let mut paths: Vec<Tree> = Vec::new();
    let mut visited: HashSet<usize> = HashSet::new();
    let mut pending: Vec<(&str, Vec<Tree>)> = vec![(terminal, Vec::new())];
    let mut budget: isize = 4096;
    while let Some((node, tail)) = pending.pop() {
        if node == left {
            budget -= tail.len() as isize;
            if paths.len() == 256 || budget < 0 {
                return None;
            }
            paths.push(Tree::Ser(tail));
            continue;
        }
        let incoming = into.get(node)?;
        if pending.len() + incoming.len() > 256 || tail.len() as isize >= budget {
            return None;
        }
        for &ei in incoming {
            visited.insert(ei);
            let mut next_tail = Vec::with_capacity(tail.len() + 1);
            next_tail.push(group[ei].tree.clone());
            next_tail.extend(tail.iter().cloned());
            pending.push((group[ei].from.as_str(), next_tail));
        }
    }
    if visited.len() != contacts || paths.len() < 2 {
        return None;
    }
    let coil_tree = if coils.len() == 1 {
        group[coils[0]].tree.clone()
    } else {
        par(coils.iter().map(|&i| group[i].tree.clone()).collect())
    };
    Some(ser(par(paths), coil_tree))
}

struct UnionFind {
    parent: HashMap<String, String>,
}

impl UnionFind {
    fn new() -> Self {
        Self {
            parent: HashMap::new(),
        }
    }

    fn find(&mut self, k: &str) -> String {
        let mut r = k.to_owned();
        while let Some(p) = self.parent.get(&r) {
            if p == &r {
                break;
            }
            r = p.clone();
        }
        self.parent.insert(k.to_owned(), r.clone());
        r
    }

    fn join(&mut self, a: &str, b: &str) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            self.parent.insert(ra, rb);
        }
    }
}

pub fn read_ld_body(
    body: &XmlNode,
    pou: &str,
    notes: &mut impl FnMut(String),
) -> Option<String> {
    let ld = connected_diagram(body, pou, notes)?;
    let mut by_id: HashMap<i64, usize> = HashMap::new();
    for (i, el) in ld.children.iter().enumerate() {
        if let Some(id) = el.attr("localId").and_then(|s| s.parse::<i64>().ok()) {
            by_id.insert(id, i);
        }
    }
    for el in &ld.children {
        if el.name == "actionBlock" {
            notes(format!(
                "POU '{pou}' draws a {} in its ladder, which this engine's ladder does not have yet, so the POU was left out.",
                el.name
            ));
            return None;
        }
    }

    let mut uf = UnionFind::new();
    let out_key = |l: &Link| -> String {
        if by_id
            .get(&l.ref_id)
            .is_some_and(|&idx| ld.children[idx].name == "leftPowerRail")
        {
            "rail:left".to_owned()
        } else {
            format!("out:{}:{}", l.ref_id, l.param)
        }
    };

    fn inputs_of(el: &XmlNode) -> Vec<&XmlNode> {
        let mut v = Vec::new();
        if let Some(g) = el.kid("inputVariables") {
            v.extend(g.kids("variable"));
        }
        if let Some(g) = el.kid("inOutVariables") {
            v.extend(g.kids("variable"));
        }
        v
    }

    let consumers_of = |id: i64, param: &str| -> Vec<usize> {
        let mut out = Vec::new();
        for (idx, el) in ld.children.iter().enumerate() {
            let mut matched = false;
            for p in el.kids("connectionPointIn") {
                if links_of(Some(p))
                    .iter()
                    .any(|l| l.ref_id == id && l.param == param)
                {
                    matched = true;
                    break;
                }
            }
            if !matched {
                for v in inputs_of(el) {
                    if links_of(v.kid("connectionPointIn"))
                        .iter()
                        .any(|l| l.ref_id == id && l.param == param)
                    {
                        matched = true;
                        break;
                    }
                }
            }
            if matched {
                out.push(idx);
            }
        }
        out
    };

    let mut edges: Vec<Edge> = Vec::new();
    let mut ends: Vec<String> = Vec::new();
    struct Ahead {
        at: usize,
        label: Option<String>,
        comment: Option<String>,
    }
    let mut ahead: Vec<Ahead> = Vec::new();

    let parse_res: Result<(), String> = (|| {
        for (at, el) in ld.children.iter().enumerate() {
            let id = el
                .attr("localId")
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(-1);
            match el.name.as_str() {
                "comment" => {
                    let text = text_of(el.kid("content"));
                    if !text.is_empty() {
                        ahead.push(Ahead {
                            at,
                            label: None,
                            comment: Some(text),
                        });
                    }
                }
                "label" => {
                    ahead.push(Ahead {
                        at,
                        label: Some(el.attr("label").unwrap_or("").to_owned()),
                        comment: None,
                    });
                }
                "jump" | "return" => {
                    let into = format!("in:{id}");
                    let links = links_of(el.kid("connectionPointIn"));
                    if links.is_empty() {
                        uf.join(&into, "rail:left");
                    }
                    for l in &links {
                        uf.join(&into, &out_key(l));
                    }
                    let text = if el.name == "jump" {
                        format!(">>{}", el.attr("label").unwrap_or(""))
                    } else {
                        "RETURN".to_owned()
                    };
                    edges.push(Edge {
                        from: into,
                        to: "rail:right".to_owned(),
                        tree: Tree::El { text, at },
                    });
                }
                "leftPowerRail" | "vendorElement" | "inVariable" | "documentation" | "addData" => {}
                "outVariable" => {
                    if links_of(el.kid("connectionPointIn")).iter().any(|l| {
                        !by_id
                            .get(&l.ref_id)
                            .is_some_and(|&idx| ld.children[idx].name == "block")
                    }) {
                        return Err(format!(
                            "the rung wired straight into a variable, '{}' (draw a coil)",
                            text_of(el.kid("expression"))
                        ));
                    }
                }
                "rightPowerRail" => {
                    for p in el.kids("connectionPointIn") {
                        for l in links_of(Some(p)) {
                            ends.push(out_key(&l));
                        }
                    }
                }
                "contact" | "coil" => {
                    let variable = text_of(el.kid("variable"));
                    if variable.is_empty() {
                        return Err(format!("a {} with no variable", el.name));
                    }
                    let negated = el.attr("negated") == Some("true");
                    let edge = el.attr("edge").unwrap_or("none");
                    let storage = el.attr("storage").unwrap_or("none");
                    let mut marks = Vec::new();
                    if negated {
                        marks.push("/");
                    }
                    if edge == "rising" {
                        marks.push("P ");
                    } else if edge == "falling" {
                        marks.push("N ");
                    }
                    if storage == "set" {
                        marks.push("S ");
                    } else if storage == "reset" {
                        marks.push("R ");
                    }
                    if marks.len() > 1 || (el.name == "contact" && storage != "none") {
                        let mut parts = Vec::new();
                        if negated {
                            parts.push("negated".to_owned());
                        }
                        if edge != "none" {
                            parts.push(format!("{edge}-edge"));
                        }
                        if storage != "none" {
                            parts.push(storage.to_owned());
                        }
                        return Err(format!(
                            "a {} on '{variable}' that is {}",
                            el.name,
                            parts.join(" and ")
                        ));
                    }
                    let mark = marks.first().copied().unwrap_or("");
                    let into = format!("in:{id}");
                    let links = links_of(el.kid("connectionPointIn"));
                    if links.is_empty() {
                        uf.join(&into, "rail:left");
                    }
                    for l in &links {
                        uf.join(&into, &out_key(l));
                    }
                    let text = if el.name == "contact" {
                        format!("|{mark}{variable}|")
                    } else {
                        format!("({mark}{variable})")
                    };
                    edges.push(Edge {
                        from: into,
                        to: format!("out:{id}:"),
                        tree: Tree::El { text, at },
                    });
                }
                "block" => {
                    let ty = el.attr("typeName").unwrap_or("");
                    let instance = el.attr("instanceName");
                    let label = match instance {
                        Some(inst) if !inst.is_empty() => format!("'{inst}'"),
                        _ => format!("a {ty} box"),
                    };
                    let mut pins: Vec<String> = Vec::new();
                    let mut power_in: Option<String> = None;
                    let pin_name = |v: &XmlNode, side: &str| -> Result<String, String> {
                        let raw = v.attr("formalParameter").unwrap_or("");
                        if raw.is_empty() {
                            return Err(format!(
                                "{label} with an {side} pin that has no name (an empty formalParameter)"
                            ));
                        }
                        Ok(iec_pin_name(ty, raw))
                    };
                    for v in inputs_of(el) {
                        let name = pin_name(v, "input")?;
                        if v.kid("connectionPointOut")
                            .and_then(|p| p.kid("expression"))
                            .is_some()
                        {
                            return Err(format!(
                                "{label} with in-out pin {name} bound to a second destination"
                            ));
                        }
                        if v.attr("negated") == Some("true")
                            || v.attr("edge").unwrap_or("none") != "none"
                        {
                            return Err(format!(
                                "{label} with its input {name} negated or edge-sensing"
                            ));
                        }
                        let point = v.kid("connectionPointIn");
                        if let Some(expr) = point.and_then(|p| p.kid("expression")) {
                            pins.push(format!("{name} := {}", text_of(Some(expr))));
                            continue;
                        }
                        let links = links_of(point);
                        if links.is_empty() {
                            continue;
                        }
                        let from: Vec<Option<&XmlNode>> = links
                            .iter()
                            .map(|l| by_id.get(&l.ref_id).map(|&idx| &ld.children[idx]))
                            .collect();
                        if links.len() == 1
                            && from[0].is_some_and(|n| n.name == "inVariable")
                        {
                            pins.push(format!(
                                "{name} := {}",
                                text_of(from[0].unwrap().kid("expression"))
                            ));
                            continue;
                        }
                        if from
                            .iter()
                            .any(|n| n.is_some_and(|x| x.name == "block" || x.name == "inVariable"))
                            && links.iter().any(|l| {
                                by_id
                                    .get(&l.ref_id)
                                    .is_some_and(|&idx| ld.children[idx].name == "block")
                                    && consumers_of(l.ref_id, &l.param).iter().all(|&ci| {
                                        ld.children[ci].name == "block" && ci != at
                                    })
                            })
                        {
                            return Err(format!(
                                "a value wired into {label}'s {name} straight from another box (give it a variable)"
                            ));
                        }
                        if let Some(prev_in) = &power_in {
                            return Err(format!(
                                "{label} on the rung by two inputs, {prev_in} and {name}"
                            ));
                        }
                        power_in = Some(name);
                        let into = format!("in:{id}");
                        for l in &links {
                            uf.join(&into, &out_key(l));
                        }
                    }

                    let mut power_out: Option<String> = None;
                    let mut power_out_link = String::new();
                    if let Some(out_vars) = el.kid("outputVariables") {
                        for v in out_vars.kids("variable") {
                            let raw = v.attr("formalParameter").unwrap_or("");
                            let name = pin_name(v, "output")?;
                            let on_pin =
                                v.kid("connectionPointOut").and_then(|p| p.kid("expression"));
                            let consumers = consumers_of(id, raw);
                            let places: Vec<usize> = consumers
                                .iter()
                                .copied()
                                .filter(|&ci| ld.children[ci].name == "outVariable")
                                .collect();
                            let mut bound: Vec<String> = Vec::new();
                            if let Some(ep) = on_pin {
                                bound.push(text_of(Some(ep)));
                            }
                            for &pi in &places {
                                bound.push(text_of(ld.children[pi].kid("expression")));
                            }
                            if bound.len() > 1 {
                                return Err(format!("{label}'s {name} bound to two places"));
                            }
                            if bound.len() == 1 {
                                pins.push(format!("{name} => {}", bound[0]));
                            }
                            if consumers.len() > places.len() {
                                if !bound.is_empty() {
                                    return Err(format!(
                                        "{label}'s {name} both bound to a place and carried on along the rung"
                                    ));
                                }
                                if let Some(prev_out) = &power_out {
                                    return Err(format!(
                                        "{label} on the rung by two outputs, {prev_out} and {name}"
                                    ));
                                }
                                power_out = Some(name);
                                power_out_link = raw.to_owned();
                            }
                        }
                    }

                    let func = instance.is_none_or(str::is_empty);
                    let edge = if let Some(in_name) = power_in {
                        if func && !in_name.eq_ignore_ascii_case("EN") {
                            return Err(format!(
                                "a {ty} function fed by the rung on {in_name} rather than EN"
                            ));
                        }
                        if func
                            && power_out
                                .as_deref()
                                .is_some_and(|o| o.eq_ignore_ascii_case("OUT"))
                        {
                            pins.push("OUT".to_owned());
                        } else if func
                            && let Some(po) = &power_out
                            && !po.eq_ignore_ascii_case("ENO")
                        {
                            return Err(format!(
                                "a {ty} function carrying the rung on from {po} rather than ENO or OUT"
                            ));
                        }
                        let text = if func {
                            format!("{ty}({})", pins.join(", "))
                        } else {
                            let mut all_pins = vec![in_name];
                            all_pins.extend(pins);
                            if let Some(po) = power_out {
                                all_pins.push(po);
                            }
                            format!("{}({})", instance.unwrap(), all_pins.join(", "))
                        };
                        Edge {
                            from: format!("in:{id}"),
                            to: format!("out:{id}:{power_out_link}"),
                            tree: Tree::El { text, at },
                        }
                    } else if func
                        && let Some(po) = power_out
                        && !po.eq_ignore_ascii_case("ENO")
                    {
                        pins.push(po);
                        Edge {
                            from: "rail:left".to_owned(),
                            to: format!("out:{id}:{power_out_link}"),
                            tree: Tree::El {
                                text: format!("{ty}({})", pins.join(", ")),
                                at,
                            },
                        }
                    } else {
                        return Err(format!("{label} that nothing on the rung feeds"));
                    };
                    edges.push(edge);
                }
                other => return Err(format!("a <{other}> element")),
            }
        }
        Ok(())
    })();

    if let Err(msg) = parse_res {
        notes(format!(
            "POU '{pou}': its ladder has {msg}, which a rung here cannot express, so the POU was left out."
        ));
        return None;
    }

    let left = uf.find("rail:left");
    let right = uf.find("rail:right");
    let mut g: Vec<Edge> = edges
        .into_iter()
        .map(|e| Edge {
            from: uf.find(&e.from),
            to: uf.find(&e.to),
            tree: e.tree,
        })
        .collect();
    for k in ends {
        g.push(Edge {
            from: uf.find(&k),
            to: right.clone(),
            tree: Tree::Ser(Vec::new()),
        });
    }
    let snapshot: Vec<String> = g.iter().map(|e| e.to.clone()).collect();
    let has_from: HashSet<String> = g.iter().map(|e| e.from.clone()).collect();
    for to in snapshot {
        if to != right && !has_from.contains(&to) {
            g.push(Edge {
                from: to,
                to: right.clone(),
                tree: Tree::Ser(Vec::new()),
            });
        }
    }
    let mut wires: HashSet<(String, String)> = HashSet::new();
    let graph: Vec<Edge> = g
        .into_iter()
        .filter(|e| {
            if !e.tree.is_empty_wire() {
                return true;
            }
            wires.insert((e.from.clone(), e.to.clone()))
        })
        .collect();

    if cyclic(&graph) {
        notes(format!(
            "POU '{pou}' has a cycle in its ladder wiring. The POU was left out."
        ));
        return None;
    }
    let has_to: HashSet<&str> = graph.iter().map(|e| e.to.as_str()).collect();
    for e in &graph {
        if e.from != left && !has_to.contains(e.from.as_str()) {
            notes(format!(
                "POU '{pou}': an element of its ladder is not connected to the left rail, so the POU was left out."
            ));
            return None;
        }
    }

    // Connected components (ignoring rails)
    let mut placed = vec![false; graph.len()];
    let mut groups: Vec<Vec<Edge>> = Vec::new();
    for start in 0..graph.len() {
        if placed[start] {
            continue;
        }
        placed[start] = true;
        let mut stack = vec![start];
        let mut group = Vec::new();
        while let Some(ei) = stack.pop() {
            group.push(graph[ei].clone());
            let inner_from = (graph[ei].from != left && graph[ei].from != right)
                .then_some(graph[ei].from.as_str());
            let inner_to = (graph[ei].to != left && graph[ei].to != right)
                .then_some(graph[ei].to.as_str());
            for fi in 0..graph.len() {
                if !placed[fi]
                    && (inner_from.is_some_and(|n| graph[fi].from == n || graph[fi].to == n)
                        || inner_to.is_some_and(|n| graph[fi].from == n || graph[fi].to == n))
                {
                    placed[fi] = true;
                    stack.push(fi);
                }
            }
        }
        groups.push(group);
    }

    let mut rungs: Vec<(usize, String)> = Vec::new();
    for group in groups {
        let mut es = group.clone();
        loop {
            if es.len() == 1 && es[0].from == left && es[0].to == right {
                break;
            }
            let mut changed = false;
            // Parallel reduction
            let mut by_ends: HashMap<(String, String), Vec<usize>> = HashMap::new();
            let mut order_ends: Vec<(String, String)> = Vec::new();
            for (idx, e) in es.iter().enumerate() {
                let key = (e.from.clone(), e.to.clone());
                if !by_ends.contains_key(&key) {
                    order_ends.push(key.clone());
                }
                by_ends.entry(key).or_default().push(idx);
            }
            let mut remove = vec![false; es.len()];
            let mut merged = Vec::new();
            for key in order_ends {
                let idxs = &by_ends[&key];
                if idxs.len() < 2 {
                    continue;
                }
                let mut trees = Vec::with_capacity(idxs.len());
                for &idx in idxs {
                    remove[idx] = true;
                    trees.push(es[idx].tree.clone());
                }
                merged.push(Edge {
                    from: key.0,
                    to: key.1,
                    tree: par(trees),
                });
                changed = true;
            }
            if changed {
                let mut next_es: Vec<Edge> = es
                    .into_iter()
                    .enumerate()
                    .filter_map(|(i, e)| (!remove[i]).then_some(e))
                    .collect();
                next_es.extend(merged);
                es = next_es;
            }

            // Series reduction
            let mut pair_idx = None;
            for i in 0..es.len() {
                let v = es[i].to.as_str();
                if v == left || v == right {
                    continue;
                }
                let ins: Vec<usize> = (0..es.len()).filter(|&j| es[j].to == v).collect();
                let outs: Vec<usize> = (0..es.len()).filter(|&j| es[j].from == v).collect();
                if ins.len() == 1 && outs.len() == 1 {
                    pair_idx = Some((i, outs[0]));
                    break;
                }
            }
            if let Some((i, j)) = pair_idx {
                let new_edge = Edge {
                    from: es[i].from.clone(),
                    to: es[j].to.clone(),
                    tree: ser(es[i].tree.clone(), es[j].tree.clone()),
                };
                let mut next_es: Vec<Edge> = es
                    .into_iter()
                    .enumerate()
                    .filter_map(|(k, e)| (k != i && k != j).then_some(e))
                    .collect();
                next_es.push(new_edge);
                es = next_es;
                changed = true;
            }

            if !changed {
                if let Some(bridge) = contact_bridge(&group, &left, &right) {
                    es = vec![Edge {
                        from: left.clone(),
                        to: right.clone(),
                        tree: bridge,
                    }];
                    break;
                }
                notes(format!(
                    "POU '{pou}': a network of its ladder is not series-parallel (a bridge). Only plain contacts feeding one set of terminal coils can be expanded, up to 256 paths and 4096 contact reads. The POU was left out."
                ));
                return None;
            }
        }
        let tree = &es[0].tree;
        rungs.push((tree.at_of(), format!("{};", tree.print())));
    }
    rungs.sort_by_key(|(at, _)| *at);

    ahead.sort_by_key(|a| a.at);
    let mut heads: HashMap<usize, (Option<String>, Vec<String>)> = HashMap::new();
    for a in ahead {
        let k = match rungs.iter().position(|(at, _)| *at > a.at) {
            Some(pos) => pos,
            None => {
                rungs.push((usize::MAX, ";".to_owned()));
                rungs.len() - 1
            }
        };
        let entry = heads.entry(k).or_insert_with(|| (None, Vec::new()));
        if let Some(lbl) = a.label {
            entry.0 = Some(lbl);
        }
        if let Some(cmt) = a.comment {
            entry.1.push(cmt);
        }
    }

    let mut lines = vec!["LADDER".to_owned()];
    for (k, (_, text)) in rungs.into_iter().enumerate() {
        if let Some((lbl, comments)) = heads.get(&k) {
            for c in comments {
                for line in c.split('\n') {
                    lines.push(format!("  (* {} *)", line.replace("*)", "* )")));
                }
            }
            if let Some(l) = lbl {
                lines.push(format!("  {l}: {text}"));
            } else {
                lines.push(format!("  {text}"));
            }
        } else {
            lines.push(format!("  {text}"));
        }
    }
    lines.push("END_LADDER".to_owned());
    Some(lines.join("\n"))
}

// ── Writing LADDER sections as <LD> XML ────────────────────────────────────

#[derive(Clone)]
pub struct LdPinXml {
    pub name: String,
    pub value: Option<String>,
    pub out: bool,
    pub inout: bool,
}

#[derive(Clone)]
pub struct LdResolvedXml {
    pub type_name: String,
    pub input: Option<String>,
    pub output: String,
}

#[derive(Clone)]
pub enum LdElemXml {
    Contact {
        mode: String,
        operand: String,
    },
    Coil {
        mode: String,
        operand: String,
    },
    Branch {
        paths: Vec<Vec<LdElemXml>>,
    },
    Box {
        head: String,
        func: bool,
        pins: Vec<LdPinXml>,
        resolved: Option<LdResolvedXml>,
    },
}

#[derive(Clone)]
pub enum LdExitXml {
    Jump(String),
    Return,
}

#[derive(Clone)]
pub struct LdRungXml {
    pub comment: String,
    pub label: Option<String>,
    pub elements: Vec<LdElemXml>,
    pub exit: Option<LdExitXml>,
}

const COL: i32 = 96;
const ROW: i32 = 64;
const LEFT: i32 = 32;
const RAIL_GAP: i32 = 40;
const SYM_W: i32 = 21;
const SYM_H: i32 = 20;
const BOX_W: i32 = 64;
const PIN_STEP: i32 = 20;

#[derive(Clone, PartialEq, Eq)]
struct Producer {
    id: i32,
    param: Option<String>,
}

fn box_pins(pins: &[LdPinXml], resolved: &LdResolvedXml) -> (Vec<String>, Vec<String>) {
    let mut inputs = Vec::new();
    if let Some(inp) = &resolved.input {
        inputs.push(inp.clone());
    }
    for p in pins {
        if !p.out && p.value.is_some() {
            inputs.push(p.name.clone());
        }
    }
    let mut outputs = vec![resolved.output.clone()];
    for p in pins {
        if p.out {
            outputs.push(p.name.clone());
        }
    }
    (inputs, outputs)
}

fn elem_size(el: &LdElemXml) -> (i32, i32) {
    match el {
        LdElemXml::Branch { paths } => {
            let mut max_cols = 1;
            let mut sum_rows = 0;
            for p in paths {
                let (c, r) = series_size(p);
                max_cols = max_cols.max(c);
                sum_rows += r;
            }
            (max_cols, sum_rows)
        }
        LdElemXml::Box { pins, resolved, .. } => {
            let n_in = resolved
                .as_ref()
                .map_or(0, |r| box_pins(pins, r).0.len() as i32);
            let rows = ((n_in * PIN_STEP + PIN_STEP + ROW - 1) / ROW).max(1);
            (2, rows)
        }
        LdElemXml::Contact { .. } | LdElemXml::Coil { .. } => (1, 1),
    }
}

fn series_size(els: &[LdElemXml]) -> (i32, i32) {
    let mut cols = 0;
    let mut rows = 1;
    for el in els {
        let (c, r) = elem_size(el);
        cols += c;
        rows = rows.max(r);
    }
    (cols, rows)
}

struct LdWriter<'a> {
    indent: &'a str,
    lines: Vec<String>,
    next_id: i32,
}

impl<'a> LdWriter<'a> {
    fn new(indent: &'a str) -> Self {
        Self {
            indent,
            lines: Vec::new(),
            next_id: 1,
        }
    }

    fn id(&mut self) -> i32 {
        let n = self.next_id;
        self.next_id += 1;
        n
    }

    fn put(&mut self, depth: usize, s: String) {
        let mut line = String::with_capacity(self.indent.len() + depth * 2 + s.len());
        line.push_str(self.indent);
        for _ in 0..depth {
            line.push_str("  ");
        }
        line.push_str(&s);
        self.lines.push(line);
    }

    fn point_in(&mut self, depth: usize, from: &[Producer], rx: i32, ry: i32) {
        self.put(depth, "<connectionPointIn>".to_owned());
        self.put(depth + 1, format!("<relPosition x=\"{rx}\" y=\"{ry}\"/>"));
        for p in from {
            let attr = match &p.param {
                Some(param) => format!(" formalParameter=\"{}\"", esc(param)),
                None => String::new(),
            };
            self.put(
                depth + 1,
                format!("<connection refLocalId=\"{}\"{attr}/>", p.id),
            );
        }
        self.put(depth, "</connectionPointIn>".to_owned());
    }

    fn point_out(&mut self, depth: usize, rx: i32, ry: i32) {
        self.put(depth, "<connectionPointOut>".to_owned());
        self.put(depth + 1, format!("<relPosition x=\"{rx}\" y=\"{ry}\"/>"));
        self.put(depth, "</connectionPointOut>".to_owned());
    }

    fn rung(&mut self, r: &LdRungXml, top: i32) -> Result<i32, String> {
        let (cols, rows) = series_size(&r.elements);
        let height = rows * ROW;
        if !r.comment.is_empty() {
            let lines: Vec<&str> = r.comment.split('\n').collect();
            let max_len = lines.iter().map(|l| l.encode_utf16().count()).max().unwrap_or(0);
            let cid = self.id();
            self.put(
                0,
                format!(
                    "<comment localId=\"{cid}\" height=\"{}\" width=\"{}\">",
                    lines.len() * 16,
                    max_len * 7 + 16
                ),
            );
            self.put(1, format!("<position x=\"{LEFT}\" y=\"{top}\"/>"));
            self.put(1, format!("<content><xhtml:p>{}</xhtml:p></content>", esc(&r.comment)));
            self.put(0, "</comment>".to_owned());
        }
        if let Some(lbl) = &r.label {
            let lid = self.id();
            self.put(
                0,
                format!(
                    "<label localId=\"{lid}\" height=\"20\" width=\"{}\" label=\"{}\">",
                    lbl.encode_utf16().count() * 8 + 16,
                    esc(lbl)
                ),
            );
            self.put(1, format!("<position x=\"0\" y=\"{}\"/>", top + ROW / 2 - 10));
            self.put(0, "</label>".to_owned());
        }
        let left = self.id();
        self.put(
            0,
            format!("<leftPowerRail localId=\"{left}\" width=\"3\" height=\"{height}\">"),
        );
        self.put(1, format!("<position x=\"{LEFT}\" y=\"{top}\"/>"));
        self.put(1, "<connectionPointOut formalParameter=\"\">".to_owned());
        self.put(2, format!("<relPosition x=\"3\" y=\"{}\"/>", ROW / 2));
        self.put(1, "</connectionPointOut>".to_owned());
        self.put(0, "</leftPowerRail>".to_owned());

        let mut coils = 0usize;
        while r.exit.is_some()
            && coils < r.elements.len()
            && matches!(r.elements[r.elements.len() - 1 - coils], LdElemXml::Coil { .. })
        {
            coils += 1;
        }
        let head = &r.elements[..r.elements.len() - coils];
        let tail = &r.elements[head.len()..];
        let feed = self.series(head, LEFT + RAIL_GAP, top, &[Producer { id: left, param: None }])?;
        let out = if tail.is_empty() {
            feed.clone()
        } else {
            self.series(
                tail,
                LEFT + RAIL_GAP + series_size(head).0 * COL,
                top,
                &feed,
            )?
        };
        let exit_from = if r.exit.is_some() && coils > 0 {
            &feed
        } else {
            &out
        };
        let rail_x = LEFT + RAIL_GAP + cols * COL + RAIL_GAP;
        if let Some(exit) = &r.exit {
            let eid = self.id();
            match exit {
                LdExitXml::Jump(lbl) => {
                    self.put(
                        0,
                        format!(
                            "<jump localId=\"{eid}\" height=\"20\" width=\"{}\" label=\"{}\">",
                            lbl.encode_utf16().count() * 8 + 24,
                            esc(lbl)
                        ),
                    );
                    self.put(
                        1,
                        format!(
                            "<position x=\"{}\" y=\"{}\"/>",
                            rail_x - RAIL_GAP / 2,
                            top + ROW / 2 - 10
                        ),
                    );
                    self.point_in(1, exit_from, 0, 10);
                    self.put(0, "</jump>".to_owned());
                }
                LdExitXml::Return => {
                    self.put(0, format!("<return localId=\"{eid}\" height=\"20\" width=\"56\">"));
                    self.put(
                        1,
                        format!(
                            "<position x=\"{}\" y=\"{}\"/>",
                            rail_x - RAIL_GAP / 2,
                            top + ROW / 2 - 10
                        ),
                    );
                    self.point_in(1, exit_from, 0, 10);
                    self.put(0, "</return>".to_owned());
                }
            }
        }
        let right = self.id();
        self.put(
            0,
            format!("<rightPowerRail localId=\"{right}\" width=\"3\" height=\"{height}\">"),
        );
        self.put(1, format!("<position x=\"{rail_x}\" y=\"{top}\"/>"));
        if !out.is_empty() && (r.exit.is_none() || coils > 0) {
            self.point_in(1, &out, 0, ROW / 2);
        }
        self.put(0, "</rightPowerRail>".to_owned());
        Ok(top + height + ROW / 2)
    }

    fn series(&mut self, els: &[LdElemXml], x: i32, y: i32, from: &[Producer]) -> Result<Vec<Producer>, String> {
        let mut at = x;
        let mut feed = from.to_vec();
        for (i, el) in els.iter().enumerate() {
            let rest = &els[i..];
            if rest.len() > 1
                && rest
                    .iter()
                    .all(|e| matches!(e, LdElemXml::Coil { .. }))
            {
                let mut outs = Vec::new();
                let mut row = y;
                for coil in rest {
                    outs.extend(self.element(coil, at, row, &feed)?);
                    row += ROW;
                }
                return Ok(dedup_producers(outs));
            }
            feed = self.element(el, at, y, &feed)?;
            at += elem_size(el).0 * COL;
        }
        Ok(feed)
    }

    fn element(&mut self, el: &LdElemXml, x: i32, y: i32, from: &[Producer]) -> Result<Vec<Producer>, String> {
        match el {
            LdElemXml::Contact { mode, operand } | LdElemXml::Coil { mode, operand } => {
                let is_contact = matches!(el, LdElemXml::Contact { .. });
                let tag = if is_contact { "contact" } else { "coil" };
                let id = self.id();
                let negated = if is_contact {
                    mode == "closed"
                } else {
                    mode == "negated"
                };
                let edge = if mode == "rising" || mode == "falling" {
                    mode.as_str()
                } else {
                    "none"
                };
                let storage = if !is_contact && (mode == "set" || mode == "reset") {
                    mode.as_str()
                } else {
                    "none"
                };
                self.put(
                    0,
                    format!(
                        "<{tag} localId=\"{id}\" negated=\"{negated}\" edge=\"{edge}\" storage=\"{storage}\" width=\"{SYM_W}\" height=\"{SYM_H}\">"
                    ),
                );
                self.put(1, format!("<position x=\"{x}\" y=\"{}\"/>", y + ROW / 2 - SYM_H / 2));
                self.point_in(1, from, 0, SYM_H / 2);
                self.point_out(1, SYM_W, SYM_H / 2);
                self.put(1, format!("<variable>{}</variable>", esc(operand)));
                self.put(0, format!("</{tag}>"));
                Ok(vec![Producer { id, param: None }])
            }
            LdElemXml::Branch { paths } => {
                let mut outs = Vec::new();
                let mut row = y;
                for path in paths {
                    if path.is_empty() {
                        outs.extend(from.iter().cloned());
                    } else {
                        outs.extend(self.series(path, x, row, from)?);
                    }
                    row += series_size(path).1 * ROW;
                }
                Ok(dedup_producers(outs))
            }
            LdElemXml::Box {
                head,
                func,
                pins,
                resolved,
            } => {
                let Some(r) = resolved else {
                    return Err(format!(
                        "the box '{head}' was never lowered, so its pins are not known"
                    ));
                };
                let (pin_inputs, pin_outputs) = box_pins(pins, r);
                let id = self.id();
                let bx = x + COL / 2;
                let by = y + ROW / 2 - PIN_STEP;
                let height = pin_inputs.len().max(pin_outputs.len()) as i32 * PIN_STEP + PIN_STEP;
                let mut sources: HashMap<String, i32> = HashMap::new();
                for p in pins {
                    if p.out || p.value.is_none() {
                        continue;
                    }
                    let val = p.value.as_deref().unwrap();
                    let v = self.id();
                    sources.insert(p.name.to_ascii_uppercase(), v);
                    let idx = pin_inputs
                        .iter()
                        .position(|n| n == &p.name)
                        .unwrap_or(0) as i32;
                    let py = by + (idx + 1) * PIN_STEP;
                    let w = (val.encode_utf16().count() as i32 * 8).max(24);
                    self.put(
                        0,
                        format!("<inVariable localId=\"{v}\" width=\"{w}\" height=\"20\">"),
                    );
                    self.put(1, format!("<position x=\"{}\" y=\"{}\"/>", bx - COL / 2, py - 10));
                    self.point_out(1, w, 10);
                    self.put(1, format!("<expression>{}</expression>", esc(val)));
                    self.put(0, "</inVariable>".to_owned());
                }
                let instance = if *func {
                    String::new()
                } else {
                    format!(" instanceName=\"{}\"", esc(head))
                };
                let starts = r.input.is_none();
                let rung_out = &r.output;
                let ty_name = if r.type_name.is_empty() {
                    head.as_str()
                } else {
                    r.type_name.as_str()
                };
                self.put(
                    0,
                    format!(
                        "<block localId=\"{id}\" width=\"{BOX_W}\" height=\"{height}\" typeName=\"{}\"{instance}>",
                        esc(ty_name)
                    ),
                );
                self.put(1, format!("<position x=\"{bx}\" y=\"{by}\"/>"));
                let inouts: HashSet<String> = pins
                    .iter()
                    .filter(|p| p.inout)
                    .map(|p| p.name.to_ascii_uppercase())
                    .collect();
                for group in ["inputVariables", "inOutVariables"] {
                    let is_io = group == "inOutVariables";
                    if is_io && inouts.is_empty() {
                        self.put(1, "<inOutVariables/>".to_owned());
                        continue;
                    }
                    self.put(1, format!("<{group}>"));
                    for (i, name) in pin_inputs.iter().enumerate() {
                        if inouts.contains(&name.to_ascii_uppercase()) != is_io {
                            continue;
                        }
                        let ry = (i as i32 + 1) * PIN_STEP;
                        self.put(2, format!("<variable formalParameter=\"{}\">", esc(name)));
                        if i == 0 && !starts {
                            self.point_in(3, from, 0, ry);
                        } else {
                            let sid = sources[&name.to_ascii_uppercase()];
                            self.point_in(3, &[Producer { id: sid, param: None }], 0, ry);
                        }
                        self.put(2, "</variable>".to_owned());
                    }
                    self.put(1, format!("</{group}>"));
                }
                self.put(1, "<outputVariables>".to_owned());
                for (i, name) in pin_outputs.iter().enumerate() {
                    let bound = pins
                        .iter()
                        .find(|p| p.out && &p.name == name)
                        .and_then(|p| p.value.as_deref());
                    let fp = if i == 0 { rung_out.as_str() } else { name.as_str() };
                    self.put(2, format!("<variable formalParameter=\"{}\">", esc(fp)));
                    self.put(3, "<connectionPointOut>".to_owned());
                    self.put(
                        4,
                        format!("<relPosition x=\"{BOX_W}\" y=\"{}\"/>", (i as i32 + 1) * PIN_STEP),
                    );
                    if let Some(b) = bound {
                        self.put(4, format!("<expression>{}</expression>", esc(b)));
                    }
                    self.put(3, "</connectionPointOut>".to_owned());
                    self.put(2, "</variable>".to_owned());
                }
                self.put(1, "</outputVariables>".to_owned());
                self.put(0, "</block>".to_owned());
                Ok(vec![Producer {
                    id,
                    param: Some(rung_out.clone()),
                }])
            }
        }
    }
}

fn dedup_producers(all: Vec<Producer>) -> Vec<Producer> {
    let mut out = Vec::new();
    for p in all {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

pub fn ladder_body_xml(rungs: &[LdRungXml], indent: &str) -> Result<String, String> {
    let mut w = LdWriter::new(indent);
    let mut top = 32;
    for r in rungs {
        top = w.rung(r, top)?;
    }
    Ok(w.lines.join("\n"))
}
