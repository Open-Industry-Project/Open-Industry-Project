//! PLCopen TC6 `<SFC>` reader and writer, matching `src/plc/sfc/sfcXml.ts`.
use crate::connections::connected_diagram;
use crate::xml::{XmlNode, esc};
use oip_plc_compiler::query::diagrams::{query_check_sfc_duration, query_check_sfc_fragment};
use oip_plc_compiler::query::json::{JsonVal, parse_json};
use oip_plc_compiler::query::structure::is_keyword_upper;
use std::collections::{HashMap, HashSet};

const SFC_QUALIFIERS: &[&str] = &[
    "N", "S", "R", "L", "D", "P", "P0", "P1", "SD", "DS", "SL",
];

fn is_timed_qualifier(q: &str) -> bool {
    matches!(q, "L" | "D" | "SD" | "DS" | "SL")
}

fn st_elem(text: &str) -> String {
    format!("<ST><xhtml:p>{}</xhtml:p></ST>", esc(text))
}

// ── Writing SFC sections as <SFC> XML ──────────────────────────────────────

pub struct SfcAssocXml {
    pub name: String,
    pub qualifier: String,
    pub duration: Option<String>,
}

pub struct SfcStepXml {
    pub name: String,
    pub initial: bool,
    pub associations: Vec<SfcAssocXml>,
}

pub struct SfcTransXml {
    pub sources: Vec<String>,
    pub destinations: Vec<String>,
    pub guard: String,
}

pub struct SfcActionXml {
    pub name: String,
    pub body: String,
}

pub struct SfcSectionXml {
    pub steps: Vec<SfcStepXml>,
    pub actions: Vec<SfcActionXml>,
    pub transitions: Vec<SfcTransXml>,
}

pub fn sfc_actions_xml(actions: &[SfcActionXml], indent: &str) -> String {
    if actions.is_empty() {
        return String::new();
    }
    let mut lines = vec![format!("{indent}<actions>")];
    for a in actions {
        lines.push(format!(
            "{indent}  <action name=\"{}\"><body>{}</body></action>",
            esc(&a.name),
            st_elem(&a.body)
        ));
    }
    lines.push(format!("{indent}</actions>"));
    lines.join("\n")
}

#[derive(Clone)]
struct Port {
    id: i32,
    pin: Option<String>,
}

fn link_xml(p: &Port) -> String {
    match &p.pin {
        Some(pin) => format!(
            "<connectionPointIn><connection refLocalId=\"{}\" formalParameter=\"{pin}\"/></connectionPointIn>",
            p.id
        ),
        None => format!(
            "<connectionPointIn><connection refLocalId=\"{}\"/></connectionPointIn>",
            p.id
        ),
    }
}

struct EdgeLayout {
    id: i32,
    trans_idx: usize,
    priority: usize,
    sources: Vec<Port>,
    fork: i32,
    jump: Option<String>,
}

struct StepLayout {
    id: i32,
    row: usize,
    incoming: Vec<Port>,
    choices: usize,
    selection: i32,
    next_pin: usize,
    edges: Vec<EdgeLayout>,
}

pub fn sfc_body_xml(section: &SfcSectionXml, indent: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut id = 0i32;
    let mut step_index: HashMap<String, usize> = HashMap::new();
    let mut layouts: Vec<StepLayout> = Vec::with_capacity(section.steps.len());

    for (row, step) in section.steps.iter().enumerate() {
        id += 1;
        step_index.insert(step.name.to_ascii_uppercase(), row);
        layouts.push(StepLayout {
            id,
            row,
            incoming: Vec::new(),
            choices: 0,
            selection: 0,
            next_pin: 1,
            edges: Vec::new(),
        });
    }
    for t in &section.transitions {
        for s in &t.sources {
            if let Some(&idx) = step_index.get(&s.to_ascii_uppercase()) {
                layouts[idx].choices += 1;
            }
        }
    }
    for st in &mut layouts {
        if st.choices > 1 {
            id += 1;
            st.selection = id;
        }
    }

    for (i, t) in section.transitions.iter().enumerate() {
        let origin_idxs: Vec<usize> = t
            .sources
            .iter()
            .map(|s| step_index[&s.to_ascii_uppercase()])
            .collect();
        let last_idx = origin_idxs
            .iter()
            .copied()
            .max_by_key(|&idx| layouts[idx].row)
            .unwrap();
        let last_row = layouts[last_idx].row;
        let mut sources = Vec::with_capacity(origin_idxs.len());
        for &idx in &origin_idxs {
            let st = &mut layouts[idx];
            if st.selection == 0 {
                sources.push(Port {
                    id: st.id,
                    pin: Some("OUT".to_owned()),
                });
            } else {
                let pin = format!("OUT{}", st.next_pin);
                st.next_pin += 1;
                sources.push(Port {
                    id: st.selection,
                    pin: Some(pin),
                });
            }
        }
        let fork = if t.destinations.len() > 1 {
            id += 1;
            id
        } else {
            0
        };
        id += 1;
        let edge_id = id;
        let mut jump = None;
        for (d_idx, target) in t.destinations.iter().enumerate() {
            let ti = step_index[&target.to_ascii_uppercase()];
            if fork != 0 {
                layouts[ti].incoming.push(Port {
                    id: fork,
                    pin: Some(format!("OUT{}", d_idx + 1)),
                });
            } else if layouts[ti].row == last_row + 1 {
                layouts[ti].incoming.push(Port {
                    id: edge_id,
                    pin: None,
                });
            } else {
                jump = Some(target.clone());
            }
        }
        layouts[last_idx].edges.push(EdgeLayout {
            id: edge_id,
            trans_idx: i,
            priority: i + 1,
            sources,
            fork,
            jump,
        });
    }

    let spacing = 224i32;
    let put = |lines: &mut Vec<String>, line: String| {
        lines.push(format!("{indent}{line}"));
    };
    let split = |lines: &mut Vec<String>,
                 tag: &str,
                 sid: i32,
                 input: &Port,
                 count: usize,
                 x: i32,
                 y: i32| {
        put(
            lines,
            format!(
                "<{tag} localId=\"{sid}\" width=\"{}\" height=\"4\">",
                (count as i32 - 1) * spacing
            ),
        );
        put(lines, format!("  <position x=\"{x}\" y=\"{y}\"/>"));
        put(lines, format!("  {}", link_xml(input)));
        for i in 0..count {
            put(
                lines,
                format!(
                    "  <connectionPointOut formalParameter=\"OUT{}\"><relPosition x=\"{}\" y=\"4\"/></connectionPointOut>",
                    i + 1,
                    i as i32 * spacing
                ),
            );
        }
        put(lines, format!("</{tag}>"));
    };
    let join = |lines: &mut Vec<String>,
                id: &mut i32,
                tag: &str,
                inputs: &[Port],
                x: i32,
                y: i32|
     -> Port {
        *id += 1;
        let port = Port {
            id: *id,
            pin: None,
        };
        put(
            lines,
            format!(
                "<{tag} localId=\"{}\" width=\"{}\" height=\"4\">",
                port.id,
                (inputs.len() as i32 - 1) * spacing
            ),
        );
        put(lines, format!("  <position x=\"{x}\" y=\"{y}\"/>"));
        for p in inputs {
            put(lines, format!("  {}", link_xml(p)));
        }
        put(
            lines,
            "  <connectionPointOut><relPosition x=\"0\" y=\"4\"/></connectionPointOut>".to_owned(),
        );
        put(lines, format!("</{tag}>"));
        port
    };

    let mut top = 32i32;
    for (row, s) in section.steps.iter().enumerate() {
        let lay = &layouts[row];
        let input = if lay.incoming.len() > 1 {
            Some(join(
                &mut lines,
                &mut id,
                "selectionConvergence",
                &lay.incoming,
                96,
                top - 24,
            ))
        } else {
            lay.incoming.first().cloned()
        };
        put(
            &mut lines,
            format!(
                "<step localId=\"{}\" name=\"{}\" initialStep=\"{}\" width=\"128\" height=\"40\">",
                lay.id,
                esc(&s.name),
                s.initial
            ),
        );
        put(&mut lines, format!("  <position x=\"32\" y=\"{top}\"/>"));
        if let Some(inp) = &input {
            put(&mut lines, format!("  {}", link_xml(inp)));
        }
        if lay.choices > 0 {
            put(
                &mut lines,
                "  <connectionPointOut formalParameter=\"OUT\"><relPosition x=\"64\" y=\"40\"/></connectionPointOut>".to_owned(),
            );
        }
        if !s.associations.is_empty() {
            put(
                &mut lines,
                "  <connectionPointOutAction formalParameter=\"A\"><relPosition x=\"128\" y=\"20\"/></connectionPointOutAction>".to_owned(),
            );
        }
        put(&mut lines, "</step>".to_owned());
        if !s.associations.is_empty() {
            id += 1;
            put(
                &mut lines,
                format!(
                    "<actionBlock localId=\"{id}\" width=\"152\" height=\"{}\">",
                    24 * s.associations.len()
                ),
            );
            put(&mut lines, format!("  <position x=\"208\" y=\"{}\"/>", top + 8));
            put(
                &mut lines,
                format!(
                    "  {}",
                    link_xml(&Port {
                        id: lay.id,
                        pin: Some("A".to_owned())
                    })
                ),
            );
            for (ai, a) in s.associations.iter().enumerate() {
                id += 1;
                let time = match &a.duration {
                    Some(d) => format!(" duration=\"{}\"", esc(d)),
                    None => String::new(),
                };
                put(
                    &mut lines,
                    format!(
                        "  <action localId=\"{id}\" qualifier=\"{}\"{time}><relPosition x=\"0\" y=\"{}\"/><reference name=\"{}\"/></action>",
                        a.qualifier,
                        24 * ai,
                        esc(&a.name)
                    ),
                );
            }
            put(&mut lines, "</actionBlock>".to_owned());
        }
        top += (s.associations.len() as i32 * 24 + 32).max(64);
        if lay.selection != 0 {
            split(
                &mut lines,
                "selectionDivergence",
                lay.selection,
                &Port {
                    id: lay.id,
                    pin: Some("OUT".to_owned()),
                },
                lay.choices,
                96,
                top,
            );
            top += 32;
        }
        if lay.edges.iter().any(|e| e.sources.len() > 1) {
            top += 32;
        }
        let mut x = 96i32;
        for edge in &lay.edges {
            let t = &section.transitions[edge.trans_idx];
            let inp = if edge.sources.len() > 1 {
                join(
                    &mut lines,
                    &mut id,
                    "simultaneousConvergence",
                    &edge.sources,
                    x,
                    top - 32,
                )
            } else {
                edge.sources[0].clone()
            };
            put(
                &mut lines,
                format!(
                    "<transition localId=\"{}\" priority=\"{}\" width=\"32\" height=\"4\">",
                    edge.id, edge.priority
                ),
            );
            put(&mut lines, format!("  <position x=\"{}\" y=\"{top}\"/>", x - 16));
            put(&mut lines, format!("  {}", link_xml(&inp)));
            put(
                &mut lines,
                "  <connectionPointOut><relPosition x=\"16\" y=\"4\"/></connectionPointOut>"
                    .to_owned(),
            );
            put(
                &mut lines,
                format!(
                    "  <condition><inline name=\"Guard{}\">{}</inline></condition>",
                    edge.priority,
                    st_elem(&t.guard)
                ),
            );
            put(&mut lines, "</transition>".to_owned());
            if edge.fork != 0 {
                split(
                    &mut lines,
                    "simultaneousDivergence",
                    edge.fork,
                    &Port {
                        id: edge.id,
                        pin: None,
                    },
                    t.destinations.len(),
                    x,
                    top + 36,
                );
            }
            if let Some(jump) = &edge.jump {
                id += 1;
                put(
                    &mut lines,
                    format!("<jumpStep localId=\"{id}\" targetName=\"{}\">", esc(jump)),
                );
                put(&mut lines, format!("  <position x=\"{x}\" y=\"{}\"/>", top + 36));
                put(
                    &mut lines,
                    format!(
                        "  {}",
                        link_xml(&Port {
                            id: edge.id,
                            pin: None
                        })
                    ),
                );
                put(&mut lines, "</jumpStep>".to_owned());
            }
            x += t.destinations.len().max(edge.sources.len()) as i32 * spacing;
        }
        top += 92;
    }
    lines.join("\n")
}

// ── Reading <SFC> back into INITIAL_STEP / STEP / TRANSITION / ACTION ──────

fn name_of(value: Option<&str>) -> Result<String, String> {
    let raw = value.unwrap_or("");
    let bytes = raw.as_bytes();
    let valid = !bytes.is_empty()
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'_');
    if !valid || is_keyword_upper(&raw.to_ascii_uppercase()) {
        return Err(format!("invalid SFC name '{raw}'"));
    }
    Ok(raw.to_owned())
}

fn number_of(value: Option<&str>) -> Result<u64, String> {
    let Some(raw) = value else {
        return Err("invalid SFC element id or priority".to_owned());
    };
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid SFC element id or priority".to_owned());
    }
    let Ok(n) = raw.parse::<u64>() else {
        return Err("invalid SFC element id or priority".to_owned());
    };
    if n > (1u64 << 53) - 1 {
        return Err("invalid SFC element id or priority".to_owned());
    }
    Ok(n)
}

fn check_fragment(source: &str, kind: &str) -> Result<(), String> {
    let units: Vec<u16> = source.encode_utf16().collect();
    let args = parse_json(format!("{{\"kind\":\"{kind}\"}}").as_bytes()).unwrap_or(JsonVal::Null);
    let raw = query_check_sfc_fragment(&units, &args);
    let parsed = parse_json(&raw).unwrap_or(JsonVal::Null);
    if parsed.get_bool("ok") == Some(true) {
        Ok(())
    } else {
        Err(parsed
            .get_str("message")
            .unwrap_or("invalid SFC fragment")
            .to_owned())
    }
}

fn check_duration(text: &str) -> Result<(), String> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let raw = query_check_sfc_duration(&units);
    let parsed = parse_json(&raw).unwrap_or(JsonVal::Null);
    if parsed.get_bool("ok") == Some(true) {
        Ok(())
    } else {
        Err(parsed
            .get_str("message")
            .unwrap_or("invalid TIME duration")
            .to_owned())
    }
}

fn fragment(body: Option<&XmlNode>, kind: &str) -> Result<String, String> {
    let Some(block) = body.and_then(|b| b.kid("ST")) else {
        return Err(format!("expected an ST {kind}"));
    };
    fn text_join(n: &XmlNode) -> String {
        let mut s = n.text.clone();
        let parts: Vec<String> = n.children.iter().map(text_join).collect();
        s.push_str(&parts.join("\n"));
        s
    }
    let source = text_join(block).trim().to_owned();
    check_fragment(&source, kind)?;
    Ok(source)
}

fn is_sfc_shape(name: &str) -> bool {
    matches!(
        name,
        "step"
            | "transition"
            | "actionBlock"
            | "selectionDivergence"
            | "selectionConvergence"
            | "simultaneousDivergence"
            | "simultaneousConvergence"
            | "jumpStep"
    )
}

fn is_metadata(name: &str) -> bool {
    matches!(name, "comment" | "documentation" | "addData" | "vendorElement")
}

fn read_chart(sfc: &XmlNode, pou: &XmlNode) -> Result<String, String> {
    if pou.attr("pouType") == Some("function") {
        return Err("a function cannot remember a step".to_owned());
    }
    // Index all shape nodes by their position in sfc.children
    let mut id_to_idx: HashMap<u64, usize> = HashMap::new();
    let mut node_idxs: Vec<usize> = Vec::new();
    for (idx, n) in sfc.children.iter().enumerate() {
        if is_metadata(&n.name) {
            continue;
        }
        if !is_sfc_shape(&n.name) {
            return Err(format!("unsupported SFC element {}", n.name));
        }
        if matches!(n.attr("negated"), Some("true" | "1")) {
            return Err(format!("negated {}", n.name));
        }
        let id = number_of(n.attr("localId"))?;
        if id_to_idx.contains_key(&id) {
            return Err(format!("duplicate localId {id}"));
        }
        id_to_idx.insert(id, idx);
        node_idxs.push(idx);
    }

    let mut inputs: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut outputs: HashMap<usize, Vec<(usize, Option<String>)>> = HashMap::new();
    for &idx in &node_idxs {
        inputs.insert(idx, Vec::new());
        outputs.insert(idx, Vec::new());
    }
    for &idx in &node_idxs {
        let node = &sfc.children[idx];
        for point in node.kids("connectionPointIn") {
            if point.kid("expression").is_some() {
                return Err(format!(
                    "an expression cannot replace a step link on {}",
                    node.name
                ));
            }
            for c in point.kids("connection") {
                let ref_id = number_of(c.attr("refLocalId"))?;
                let Some(&prev) = id_to_idx.get(&ref_id) else {
                    return Err(format!(
                        "broken link to localId {}",
                        c.attr("refLocalId").unwrap_or("")
                    ));
                };
                inputs.get_mut(&idx).unwrap().push(prev);
                outputs
                    .get_mut(&prev)
                    .unwrap()
                    .push((idx, c.attr("formalParameter").map(str::to_owned)));
            }
        }
    }

    let single = |idx: usize,
                  back: bool,
                  inputs: &HashMap<usize, Vec<usize>>,
                  outputs: &HashMap<usize, Vec<(usize, Option<String>)>>|
     -> Result<usize, String> {
        let len = if back {
            inputs[&idx].len()
        } else {
            outputs[&idx].len()
        };
        if len != 1 {
            return Err(format!(
                "{} needs exactly one {} connection",
                sfc.children[idx].name,
                if back { "incoming" } else { "outgoing" }
            ));
        }
        Ok(if back {
            inputs[&idx][0]
        } else {
            outputs[&idx][0].0
        })
    };

    for &idx in &node_idxs {
        let node = &sfc.children[idx];
        let incoming = &inputs[&idx];
        let outgoing = &outputs[&idx];
        if node.name == "step" || node.name == "jumpStep" {
            if node.name == "jumpStep" {
                single(idx, true, &inputs, &outputs)?;
                if !outgoing.is_empty() {
                    return Err("a jump cannot have an outgoing connection".to_owned());
                }
            }
            if incoming.iter().any(|&p| {
                !matches!(
                    sfc.children[p].name.as_str(),
                    "transition" | "simultaneousDivergence" | "selectionConvergence"
                )
            }) {
                return Err(format!("invalid connection into {}", node.name));
            }
        }
        if node.name == "simultaneousDivergence" || node.name == "selectionDivergence" {
            single(idx, true, &inputs, &outputs)?;
            let pins: Vec<Option<&str>> = node
                .kids("connectionPointOut")
                .map(|p| p.attr("formalParameter"))
                .collect();
            if outgoing.len() < 2 || (!pins.is_empty() && pins.len() != outgoing.len()) {
                return Err(format!("incomplete {}", node.name));
            }
            if !pins.is_empty() && outgoing.iter().any(|(_, pin)| pin.is_some()) {
                let mut by_pin: HashMap<&str, (usize, Option<String>)> = HashMap::new();
                for (target, pin) in outgoing {
                    if let Some(p) = pin {
                        by_pin.insert(p.as_str(), (*target, Some(p.clone())));
                    }
                }
                let unique: HashSet<Option<&str>> = pins.iter().copied().collect();
                if unique.len() != pins.len()
                    || pins
                        .iter()
                        .any(|p| p.is_none_or(|s| s.is_empty() || !by_pin.contains_key(s)))
                {
                    return Err(format!("ambiguous outputs on {}", node.name));
                }
                let reordered: Vec<(usize, Option<String>)> = pins
                    .iter()
                    .map(|p| by_pin[p.unwrap()].clone())
                    .collect();
                outputs.insert(idx, reordered);
            }
        }
        if node.name == "simultaneousConvergence" || node.name == "selectionConvergence" {
            single(idx, false, &inputs, &outputs)?;
            if incoming.len() < 2 {
                return Err(format!("incomplete {}", node.name));
            }
        }
    }

    let mut used: HashSet<usize> = HashSet::new();
    let mut endpoints = |t_idx: usize, back: bool| -> Result<String, String> {
        let selection = if back {
            "selectionDivergence"
        } else {
            "selectionConvergence"
        };
        let parallel = if back {
            "simultaneousConvergence"
        } else {
            "simultaneousDivergence"
        };
        let first = single(t_idx, back, &inputs, &outputs)?;
        let root = if sfc.children[first].name == selection {
            used.insert(first);
            single(first, back, &inputs, &outputs)?
        } else {
            first
        };
        let branches: Vec<usize> = if sfc.children[root].name == parallel {
            used.insert(root);
            let raw_links: Vec<usize> = if back {
                inputs[&root].clone()
            } else {
                outputs[&root].iter().map(|(x, _)| *x).collect()
            };
            let mut b = Vec::with_capacity(raw_links.len());
            for l in raw_links {
                let target = if sfc.children[l].name == selection {
                    used.insert(l);
                    single(l, back, &inputs, &outputs)?
                } else {
                    l
                };
                b.push(target);
            }
            b
        } else {
            vec![root]
        };
        let mut names = Vec::with_capacity(branches.len());
        let mut seen_upper = HashSet::new();
        for b_idx in branches {
            let bn = &sfc.children[b_idx];
            let nm = if bn.name == "step" {
                name_of(bn.attr("name"))?
            } else if !back && bn.name == "jumpStep" {
                name_of(bn.attr("targetName"))?
            } else {
                return Err(format!(
                    "expected a step {} a transition, found {}",
                    if back { "before" } else { "after" },
                    bn.name
                ));
            };
            if !seen_upper.insert(nm.to_ascii_uppercase()) {
                return Err(format!("duplicate step on {parallel}"));
            }
            names.push(nm);
        }
        Ok(if names.len() == 1 {
            names.pop().unwrap()
        } else {
            format!("({})", names.join(", "))
        })
    };

    let mut actions_order: Vec<String> = Vec::new();
    let mut actions: HashMap<String, String> = HashMap::new();
    if let Some(acts) = pou.kid("actions") {
        for a in acts.kids("action") {
            let name = name_of(a.attr("name"))?;
            let key = name.to_ascii_uppercase();
            if actions.contains_key(&key) {
                return Err(format!("duplicate action {name}"));
            }
            let body = fragment(a.kid("body"), "action")?;
            actions.insert(key.clone(), format!("ACTION {name} :\n{body}\nEND_ACTION"));
            actions_order.push(key);
        }
    }

    let mut guards: HashMap<String, String> = HashMap::new();
    if let Some(trs) = pou.kid("transitions") {
        for t in trs.kids("transition") {
            let name = name_of(t.attr("name"))?.to_ascii_uppercase();
            if guards.contains_key(&name) {
                return Err(format!("duplicate transition {name}"));
            }
            guards.insert(name, fragment(t.kid("body"), "guard")?);
        }
    }

    let mut attachments: HashMap<usize, Vec<(String, String)>> = HashMap::new();
    for (idx, block) in sfc.children.iter().enumerate() {
        if block.name != "actionBlock" {
            continue;
        }
        let step_idx = single(idx, true, &inputs, &outputs)?;
        if sfc.children[step_idx].name != "step" {
            return Err("an action block needs a step".to_owned());
        }
        let entry = attachments.entry(step_idx).or_default();
        for item in block.kids("action") {
            if item.attr("indicator").is_some_and(|s| !s.is_empty())
                || item.kid("inline").is_some()
            {
                return Err(
                    "only named actions without indicator variables are supported".to_owned(),
                );
            }
            let name = name_of(item.kid("reference").and_then(|r| r.attr("name")))?;
            let key = name.to_ascii_uppercase();
            if !actions.contains_key(&key) {
                return Err(format!("unknown action {name}"));
            }
            if entry.iter().any(|(k, _)| k == &key) {
                return Err(format!("duplicate action {name} on a step"));
            }
            let q = item.attr("qualifier").unwrap_or("N").to_ascii_uppercase();
            if !SFC_QUALIFIERS.contains(&q.as_str()) {
                return Err(format!("unsupported action qualifier {q}"));
            }
            let duration = item.attr("duration").map(str::trim);
            if is_timed_qualifier(&q) {
                let Some(dur) = duration.filter(|d| !d.is_empty()) else {
                    return Err(format!("qualifier {q} needs a TIME duration"));
                };
                if let Err(msg) = check_duration(dur) {
                    return Err(format!("invalid TIME duration for action {name} ({msg})"));
                }
                entry.push((key, format!("{name}({q}, {dur});")));
            } else {
                if duration.is_some() {
                    return Err(format!("qualifier {q} cannot take a duration"));
                }
                entry.push((key, format!("{name}({q});")));
            }
        }
    }

    let mut lines: Vec<String> = Vec::new();
    let mut step_names: HashSet<String> = HashSet::new();
    let mut has_initial = false;
    for (idx, step) in sfc.children.iter().enumerate() {
        if step.name != "step" {
            continue;
        }
        let name = name_of(step.attr("name"))?;
        if !step_names.insert(name.to_ascii_uppercase()) {
            return Err(format!("duplicate step {name}"));
        }
        let flag = step.attr("initialStep").unwrap_or("false");
        if !matches!(flag, "true" | "false" | "1" | "0") {
            return Err(format!("invalid initialStep on step {name}"));
        }
        let initial = matches!(flag, "true" | "1");
        has_initial |= initial;
        let mut parts = vec![
            if initial {
                "INITIAL_STEP".to_owned()
            } else {
                "STEP".to_owned()
            },
            name,
            ":".to_owned(),
        ];
        if let Some(att) = attachments.get(&idx) {
            for (_, text) in att {
                parts.push(text.clone());
            }
        }
        parts.push("END_STEP".to_owned());
        lines.push(parts.join(" "));
    }
    if !has_initial {
        return Err("a chart needs at least one initial step".to_owned());
    }

    for jump in sfc.kids("jumpStep") {
        let name = name_of(jump.attr("targetName"))?;
        if !step_names.contains(&name.to_ascii_uppercase()) {
            return Err(format!("unknown step {name}"));
        }
    }

    let mut transitions: Vec<(u64, String)> = Vec::new();
    for (idx, t) in sfc.children.iter().enumerate() {
        if t.name != "transition" {
            continue;
        }
        let from = endpoints(idx, true)?;
        let to = endpoints(idx, false)?;
        let condition = t.kid("condition");
        let value = if let Some(ref_el) = condition.and_then(|c| c.kid("reference")) {
            let rname = name_of(ref_el.attr("name"))?.to_ascii_uppercase();
            guards
                .get(&rname)
                .cloned()
                .ok_or_else(|| "unknown transition condition".to_owned())?
        } else {
            fragment(condition.and_then(|c| c.kid("inline")), "guard")?
        };
        if value.is_empty() {
            return Err("unknown transition condition".to_owned());
        }
        let guard = if matches!(
            condition.and_then(|c| c.attr("negated")),
            Some("true" | "1")
        ) {
            format!("NOT ({value}\n)")
        } else {
            value
        };
        let priority = match t.attr("priority") {
            None => u64::MAX,
            Some(p) => number_of(Some(p))?,
        };
        let tail_nl = if guard.contains("//") { "\n" } else { "" };
        transitions.push((
            priority,
            format!("TRANSITION FROM {from} TO {to} := {guard}{tail_nl}; END_TRANSITION"),
        ));
    }

    for &idx in &node_idxs {
        let name = &sfc.children[idx].name;
        if (name.ends_with("Divergence") || name.ends_with("Convergence")) && !used.contains(&idx)
        {
            return Err(format!("disconnected {name}"));
        }
    }

    transitions.sort_by_key(|(prio, _)| *prio);
    for (_, text) in transitions {
        lines.push(text);
    }
    for key in actions_order {
        lines.push(actions[&key].clone());
    }
    Ok(lines.join("\n"))
}

pub fn read_sfc_body(
    sfc: &XmlNode,
    pou: &XmlNode,
    notes: &mut impl FnMut(String),
) -> Option<String> {
    let pou_name = pou.attr("name").unwrap_or("");
    let body = connected_diagram(sfc, pou_name, notes)?;
    match read_chart(&body, pou) {
        Ok(text) => Some(text),
        Err(msg) => {
            notes(format!(
                "POU '{pou_name}' has an unsupported SFC body ({msg}). The POU was left out."
            ));
            None
        }
    }
}
