//! Direct PLCopen FBD feedback-cycle detection (Kosaraju SCC), min-heap topological
//! ordering, and scalar type propagation, matching `src/plc/fbd/fbdFeedback.ts`.
use crate::xml::XmlNode;
use oip_plc_compiler::lexer::{KW, NUM, STRIDE, lex};
use oip_plc_compiler::standard_records;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};

pub fn order_of(n: &XmlNode) -> Result<u64, String> {
    let Some(raw) = n.attr("executionOrderId") else {
        return Ok(0);
    };
    let t = raw.trim();
    let digits = t.strip_prefix('+').unwrap_or(t);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            "an invalid executionOrderId '{raw}' on localId {}",
            n.attr("localId").unwrap_or("")
        ));
    }
    let Ok(v) = digits.parse::<u64>() else {
        return Err(format!(
            "an invalid executionOrderId '{raw}' on localId {}",
            n.attr("localId").unwrap_or("")
        ));
    };
    if v > (1u64 << 53) - 1 {
        return Err(format!(
            "an invalid executionOrderId '{raw}' on localId {}",
            n.attr("localId").unwrap_or("")
        ));
    }
    Ok(v)
}

pub fn pins<'a>(n: &'a XmlNode, group: &str) -> Vec<&'a XmlNode> {
    n.kid(group)
        .map(|g| g.kids("variable").collect())
        .unwrap_or_default()
}

#[derive(Clone)]
struct Link {
    source: usize,
    target: usize,
    pin_id: usize, // unique pin identifier (target_idx, pin_idx_in_target)
    pin_name: String,
    output: String,
}

fn is_non_string_scalar(ty: &str) -> bool {
    matches!(
        ty,
        "BOOL"
            | "SINT"
            | "INT"
            | "DINT"
            | "LINT"
            | "USINT"
            | "UINT"
            | "UDINT"
            | "ULINT"
            | "BYTE"
            | "WORD"
            | "DWORD"
            | "LWORD"
            | "REAL"
            | "LREAL"
            | "TIME"
            | "DATE"
            | "TOD"
            | "DT"
            | "LTIME"
            | "LDATE"
            | "LTOD"
            | "LDT"
            | "CHAR"
            | "WCHAR"
            | "UCHAR"
    )
}

fn is_comparison(ty: &str) -> bool {
    matches!(ty, "GT" | "GE" | "LT" | "LE" | "EQ" | "NE")
}

fn is_same_type_op(ty: &str) -> bool {
    matches!(
        ty,
        "MOVE"
            | "NOT"
            | "AND"
            | "OR"
            | "XOR"
            | "ADD"
            | "SUB"
            | "MUL"
            | "DIV"
            | "MOD"
            | "MAX"
            | "MIN"
            | "LIMIT"
    )
}

fn unary_result_type(name: &str) -> Option<&'static str> {
    if matches!(name, "IS_VALID" | "IS_VALID_BCD") {
        return Some("BOOL");
    }
    if name == "DAY_OF_WEEK" {
        return Some("SINT");
    }
    let integers = [
        "SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT",
    ];
    let unsigned = ["USINT", "UINT", "UDINT", "ULINT"];
    let bits = ["BYTE", "WORD", "DWORD", "LWORD"];
    if let Some(dst) = name
        .strip_prefix("REAL_TRUNC_")
        .or_else(|| name.strip_prefix("LREAL_TRUNC_"))
        .or_else(|| name.strip_prefix("TRUNC_"))
    {
        return integers.iter().copied().find(|&t| t == dst);
    }
    if let Some(rest) = name.strip_prefix("BCD_TO_") {
        return unsigned.iter().copied().find(|&t| t == rest);
    }
    for &b in &bits {
        if let Some(rest) = name.strip_prefix(b)
            && let Some(dst) = rest.strip_prefix("_BCD_TO_")
        {
            return unsigned.iter().copied().find(|&t| t == dst);
        }
    }
    for (i, &u) in unsigned.iter().enumerate() {
        if let Some(rest) = name.strip_prefix(u) {
            if rest == "_TO_BCD" {
                return Some(bits[i]);
            }
            if let Some(dst) = rest.strip_prefix("_TO_BCD_") {
                return bits.iter().copied().find(|&b| b == dst);
            }
        }
    }
    if let Some(dst) = name.strip_prefix("TO_") {
        let all = [
            "SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT", "BYTE", "WORD",
            "DWORD", "LWORD", "REAL", "LREAL", "BOOL", "TIME", "LTIME", "DATE", "TOD", "DT",
            "LDATE", "LTOD", "LDT", "CHAR", "WCHAR", "STRING", "WSTRING",
        ];
        return all.iter().copied().find(|&t| t == dst);
    }
    None
}

fn numeric_conversion_dst(name: &str) -> Option<&'static str> {
    let (_, dst) = name.split_once("_TO_")?;
    let all = [
        "BOOL", "SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT", "BYTE", "WORD",
        "DWORD", "LWORD", "REAL", "LREAL", "TIME", "DATE", "TOD", "DT", "LTIME", "LDATE", "LTOD",
        "LDT", "CHAR", "WCHAR", "UCHAR",
    ];
    let (src, _) = name.split_once("_TO_")?;
    let valid_src = all.contains(&src)
        || matches!(
            src,
            "STRING" | "WSTRING" | "USTRING" | "TIME_OF_DAY" | "DATE_AND_TIME" | "LTIME_OF_DAY" | "LDATE_AND_TIME"
        );
    if !valid_src {
        return None;
    }
    let canon = match dst {
        "TIME_OF_DAY" => "TOD",
        "DATE_AND_TIME" => "DT",
        "LTIME_OF_DAY" => "LTOD",
        "LDATE_AND_TIME" => "LDT",
        other => other,
    };
    all.iter().copied().find(|&t| t == canon)
}

fn scalar_name(s: oip_plc_compiler::Scalar) -> &'static str {
    use oip_plc_compiler::Scalar::*;
    match s {
        Bool => "BOOL",
        Sint => "SINT",
        Int => "INT",
        Dint => "DINT",
        Lint => "LINT",
        Usint => "USINT",
        Uint => "UINT",
        Udint => "UDINT",
        Ulint => "ULINT",
        Byte => "BYTE",
        Word => "WORD",
        Dword => "DWORD",
        Lword => "LWORD",
        Real => "REAL",
        Lreal => "LREAL",
        Time => "TIME",
        Ltime => "LTIME",
        Date => "DATE",
        Tod => "TOD",
        Dt => "DT",
        Ldate => "LDATE",
        Ltod => "LTOD",
        Ldt => "LDT",
        String => "STRING",
        Wstring => "WSTRING",
        Ustring => "USTRING",
        Char => "CHAR",
        Wchar => "WCHAR",
        Uchar => "UCHAR",
    }
}

fn fb_pin_type(fb_type: &str, pin_name: &str, want_dir: u8) -> Option<&'static str> {
    let kind = standard_records::kind(fb_type)?;
    let pins = standard_records::pins(kind)?;
    let p_up = pin_name.to_ascii_uppercase();
    // Handle input aliases (RESET->R, LOAD->LD, SET1->S1, SET->S, RESET1->R1)
    let canon = match (fb_type, p_up.as_str()) {
        ("CTU" | "CTUD" | "SR", "RESET") => "R",
        ("CTD" | "CTUD", "LOAD") => "LD",
        ("SR", "SET1") => "S1",
        ("RS", "SET") => "S",
        ("RS", "RESET1") => "R1",
        (_, s) => s,
    };
    pins.iter()
        .find(|&&(n, _, d)| d == want_dir && n == canon)
        .map(|&(_, sc, _)| scalar_name(sc))
}

fn literal_type(text: &str) -> Option<&'static str> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut raw = Vec::new();
    lex(&units, &mut raw);
    let rows = raw.as_chunks::<STRIDE>().0;
    if rows.len() != 2 {
        return None;
    }
    let t = rows[0];
    let word = String::from_utf16_lossy(&units[t[1] as usize..t[2] as usize]);
    let up = word.to_ascii_uppercase();
    if t[0] == KW && (up == "TRUE" || up == "FALSE") {
        return Some("BOOL");
    }
    if t[0] == NUM {
        if let Some((prefix, _)) = up.split_once('#') {
            return match prefix {
                "T" | "TIME" => Some("TIME"),
                "LT" | "LTIME" => Some("LTIME"),
                "D" | "DATE" => Some("DATE"),
                "LD" | "LDATE" => Some("LDATE"),
                "TOD" | "TIME_OF_DAY" => Some("TOD"),
                "LTOD" | "LTIME_OF_DAY" => Some("LTOD"),
                "DT" | "DATE_AND_TIME" => Some("DT"),
                "LDT" | "LDATE_AND_TIME" => Some("LDT"),
                other if is_non_string_scalar(other) => {
                    // Return static str
                    [
                        "BOOL", "SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT",
                        "BYTE", "WORD", "DWORD", "LWORD", "REAL", "LREAL", "TIME", "DATE", "TOD",
                        "DT", "LTIME", "LDATE", "LTOD", "LDT", "CHAR", "WCHAR", "UCHAR",
                    ]
                    .iter()
                    .copied()
                    .find(|&s| s == other)
                }
                _ => None,
            };
        }
    }
    None
}

fn cycles(n: usize, links: &[Link]) -> HashMap<usize, usize> {
    let mut outgoing: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut incoming: Vec<Vec<usize>> = vec![Vec::new(); n];
    for l in links {
        outgoing[l.source].push(l.target);
        incoming[l.target].push(l.source);
    }
    let mut seen = vec![false; n];
    let mut finished = Vec::with_capacity(n);
    for first in 0..n {
        if seen[first] {
            continue;
        }
        let mut stack = vec![(first, false)];
        while let Some((node, closing)) = stack.pop() {
            if closing {
                finished.push(node);
            } else if !seen[node] {
                seen[node] = true;
                stack.push((node, true));
                for &next in &outgoing[node] {
                    if !seen[next] {
                        stack.push((next, false));
                    }
                }
            }
        }
    }
    let mut members = HashMap::new();
    while let Some(first) = finished.pop() {
        if !seen[first] {
            continue;
        }
        let mut stack = vec![first];
        let mut group = Vec::new();
        while let Some(node) = stack.pop() {
            if !seen[node] {
                continue;
            }
            seen[node] = false;
            group.push(node);
            for &next in &incoming[node] {
                if seen[next] {
                    stack.push(next);
                }
            }
        }
        if group.len() > 1 || outgoing[first].contains(&first) {
            for node in group {
                members.insert(node, first);
            }
        }
    }
    members
}

fn internal(l: &Link, members: &HashMap<usize, usize>) -> bool {
    members
        .get(&l.source)
        .is_some_and(|s| members.get(&l.target) == Some(s))
}

fn propose(
    n: usize,
    members: &HashMap<usize, usize>,
    links: &[Link],
    explicit: &[usize],
) -> Result<Vec<usize>, String> {
    let mut edges: Vec<Vec<(usize, bool)>> = vec![Vec::new(); n];
    let mut required = vec![0u32; n];
    let mut preferred = vec![0u32; n];
    let mut precedes = |a: usize, b: usize, within: bool| {
        edges[a].push((b, within));
        if within {
            preferred[b] += 1;
        } else {
            required[b] += 1;
        }
    };
    for l in links {
        precedes(l.source, l.target, internal(l, members));
    }
    for w in explicit.windows(2) {
        precedes(w[0], w[1], false);
    }
    let mut ready: BinaryHeap<Reverse<usize>> = BinaryHeap::new();
    let mut loops: BinaryHeap<Reverse<usize>> = BinaryHeap::new();
    let mut done = vec![false; n];
    for i in 0..n {
        if required[i] == 0 {
            if preferred[i] > 0 {
                loops.push(Reverse(i));
            } else {
                ready.push(Reverse(i));
            }
        }
    }
    let mut result = Vec::with_capacity(n);
    while result.len() < n {
        let Some(Reverse(i)) = ready.pop().or_else(|| loops.pop()) else {
            return Err(
                "executionOrderId values that contradict a dependency outside a feedback cycle"
                    .to_owned(),
            );
        };
        if done[i] {
            continue;
        }
        done[i] = true;
        result.push(i);
        for &(target, within) in &edges[i] {
            if within {
                preferred[target] -= 1;
            } else {
                required[target] -= 1;
            }
            if done[target] || required[target] > 0 {
                continue;
            }
            if preferred[target] == 0 {
                ready.push(Reverse(target));
            } else if !within {
                loops.push(Reverse(target));
            }
        }
    }
    Ok(result)
}

fn expr_upper(n: Option<&XmlNode>) -> String {
    n.and_then(|x| x.kid("expression"))
        .map_or_else(String::new, |e| e.text.trim().to_ascii_uppercase())
}

fn wire_types(
    all: &[&XmlNode],
    id_to_idx: &HashMap<&str, usize>,
    functions: &[usize],
    links: &[Link],
    variables: &HashMap<String, String>,
) -> Result<HashMap<usize, String>, String> {
    let mut types: HashMap<usize, String> = HashMap::new();
    let mut order_added: Vec<(usize, String)> = Vec::new();
    let mut related: HashMap<usize, Vec<usize>> =
        functions.iter().map(|&f| (f, Vec::new())).collect();

    fn record_ty(
        types: &mut HashMap<usize, String>,
        order_added: &mut Vec<(usize, String)>,
        node: usize,
        ty: Option<&str>,
    ) -> Result<(), String> {
        let Some(t) = ty else {
            return Ok(());
        };
        if !is_non_string_scalar(t) {
            return Ok(());
        }
        if let Some(prev) = types.get(&node) {
            if prev != t {
                return Err("conflicting types on a feedback connection".to_owned());
            }
            return Ok(());
        }
        types.insert(node, t.to_owned());
        order_added.push((node, t.to_owned()));
        Ok(())
    }

    for &f_idx in functions {
        let node = all[f_idx];
        let ty = node.attr("typeName").unwrap_or("").to_ascii_uppercase();
        let fixed = if is_comparison(&ty) {
            Some("BOOL")
        } else {
            unary_result_type(&ty).or_else(|| numeric_conversion_dst(&ty))
        };
        record_ty(&mut types, &mut order_added, f_idx, fixed)?;
        for pin in pins(node, "outputVariables") {
            let expr = expr_upper(pin.kid("connectionPointOut"));
            record_ty(
                &mut types,
                &mut order_added,
                f_idx,
                variables.get(&expr).map(String::as_str),
            )?;
        }
        if !is_same_type_op(&ty) {
            continue;
        }
        for pin in pins(node, "inputVariables") {
            let point = pin.kid("connectionPointIn");
            let source = point
                .and_then(|p| p.kid("connection"))
                .and_then(|c| c.attr("refLocalId"))
                .and_then(|id| id_to_idx.get(id))
                .map(|&idx| all[idx]);
            let name = expr_upper(source.or(point));
            if name.is_empty() {
                continue;
            }
            record_ty(
                &mut types,
                &mut order_added,
                f_idx,
                variables.get(&name).map(String::as_str),
            )?;
            record_ty(&mut types, &mut order_added, f_idx, literal_type(&name))?;
        }
    }

    for l in links {
        let src_node = all[l.source];
        let tgt_node = all[l.target];
        if related.contains_key(&l.source) {
            if tgt_node.name == "outVariable" {
                let expr = expr_upper(Some(tgt_node));
                record_ty(
                    &mut types,
                    &mut order_added,
                    l.source,
                    variables.get(&expr).map(String::as_str),
                )?;
            } else if tgt_node.attr("instanceName").is_some_and(|s| !s.is_empty()) {
                let fb_ty = tgt_node.attr("typeName").unwrap_or("").to_ascii_uppercase();
                record_ty(
                    &mut types,
                    &mut order_added,
                    l.source,
                    fb_pin_type(&fb_ty, &l.pin_name, 1),
                )?;
            }
        }
        let tgt_ty = tgt_node.attr("typeName").unwrap_or("").to_ascii_uppercase();
        if !related.contains_key(&l.target) || !is_same_type_op(&tgt_ty) {
            continue;
        }
        if related.contains_key(&l.source) {
            related.get_mut(&l.source).unwrap().push(l.target);
            related.get_mut(&l.target).unwrap().push(l.source);
        } else if src_node.attr("instanceName").is_some_and(|s| !s.is_empty()) {
            let fb_ty = src_node.attr("typeName").unwrap_or("").to_ascii_uppercase();
            record_ty(
                &mut types,
                &mut order_added,
                l.target,
                fb_pin_type(&fb_ty, &l.output, 2),
            )?;
        }
    }

    let mut qi = 0;
    while qi < order_added.len() {
        let (node, ty) = order_added[qi].clone();
        qi += 1;
        if let Some(neighbors) = related.get(&node) {
            let ns = neighbors.clone();
            for other in ns {
                record_ty(&mut types, &mut order_added, other, Some(&ty))?;
            }
        }
    }

    if types.len() != functions.len() {
        return Err(
            "a feedback cycle without an unambiguous scalar type for every stored result"
                .to_owned(),
        );
    }
    Ok(types)
}

fn collect_words(n: &XmlNode, out: &mut HashSet<String>) {
    let mut scan = |s: &str| {
        let bytes = s.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
                let start = i;
                i += 1;
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                out.insert(s[start..i].to_ascii_uppercase());
            } else {
                i += 1;
            }
        }
    };
    scan(&n.text);
    for c in &n.children {
        collect_words(c, out);
    }
}

pub struct FeedbackPlan {
    pub wires: HashMap<usize, String>,
    pub declarations: Vec<String>,
    pub feedback_pins: HashSet<usize>,
    pub proposed: Option<Vec<usize>>,
    pub review: String,
}

/// Pin ID encoding: `(target_idx << 16) | local_pin_idx`. For `outVariable`, `local_pin_idx = 0`.
pub fn encode_pin_id(target_idx: usize, pin_idx: usize) -> usize {
    (target_idx << 16) | pin_idx
}

pub fn feedback_plan(
    all: &[&XmlNode],
    id_to_idx: &HashMap<&str, usize>,
    owner: Option<&XmlNode>,
) -> Result<FeedbackPlan, String> {
    let mut links: Vec<Link> = Vec::new();
    for (t_idx, &target) in all.iter().enumerate() {
        if target.name == "outVariable" {
            if let Some(wire) = target
                .kid("connectionPointIn")
                .and_then(|p| p.kid("connection"))
                && let Some(ref_id) = wire.attr("refLocalId")
                && let Some(&s_idx) = id_to_idx.get(ref_id)
                && all[s_idx].name != "outVariable"
            {
                let output = wire
                    .attr("formalParameter")
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        pins(all[s_idx], "outputVariables")
                            .first()
                            .and_then(|p| p.attr("formalParameter"))
                    })
                    .unwrap_or("")
                    .to_ascii_uppercase();
                links.push(Link {
                    source: s_idx,
                    target: t_idx,
                    pin_id: encode_pin_id(t_idx, 0),
                    pin_name: String::new(),
                    output,
                });
            }
        } else {
            let mut in_pins = pins(target, "inputVariables");
            in_pins.extend(pins(target, "inOutVariables"));
            for (p_idx, pin) in in_pins.into_iter().enumerate() {
                if let Some(wire) = pin
                    .kid("connectionPointIn")
                    .and_then(|p| p.kid("connection"))
                    && let Some(ref_id) = wire.attr("refLocalId")
                    && let Some(&s_idx) = id_to_idx.get(ref_id)
                    && all[s_idx].name != "outVariable"
                {
                    let output = wire
                        .attr("formalParameter")
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            pins(all[s_idx], "outputVariables")
                                .first()
                                .and_then(|p| p.attr("formalParameter"))
                        })
                        .unwrap_or("")
                        .to_ascii_uppercase();
                    links.push(Link {
                        source: s_idx,
                        target: t_idx,
                        pin_id: encode_pin_id(t_idx, p_idx),
                        pin_name: pin.attr("formalParameter").unwrap_or("").to_owned(),
                        output,
                    });
                }
            }
        }
    }

    let mut plan = FeedbackPlan {
        wires: HashMap::new(),
        declarations: Vec::new(),
        feedback_pins: HashSet::new(),
        proposed: None,
        review: String::new(),
    };
    if !links
        .iter()
        .any(|l| all[l.source].name == "block" && all[l.target].name == "block")
    {
        return Ok(plan);
    }
    let members = cycles(all.len(), &links);
    if members.is_empty() {
        return Ok(plan);
    }
    if owner.and_then(|o| o.attr("pouType")) == Some("function") {
        return Err("a feedback cycle in a stateless FUNCTION".to_owned());
    }

    let mut orders: HashMap<u64, usize> = HashMap::new();
    let mut instances: HashMap<String, usize> = HashMap::new();
    for (idx, &node) in all.iter().enumerate() {
        let ord = order_of(node)?;
        if ord > 0 {
            if let Some(&prev) = orders.get(&ord) {
                return Err(format!(
                    "duplicate executionOrderId {ord} on localIds {} and {}",
                    all[prev].attr("localId").unwrap_or(""),
                    node.attr("localId").unwrap_or("")
                ));
            }
            orders.insert(ord, idx);
        }
        if let Some(inst) = node.attr("instanceName").filter(|s| !s.is_empty()) {
            *instances.entry(inst.to_ascii_uppercase()).or_insert(0) += 1;
        }
    }

    let mut functions: Vec<usize> = Vec::new();
    for &idx in members.keys() {
        if let Some(inst) = all[idx].attr("instanceName").filter(|s| !s.is_empty()) {
            if instances[&inst.to_ascii_uppercase()] != 1 {
                return Err("a feedback instance called more than once".to_owned());
            }
        } else {
            functions.push(idx);
        }
    }

    let mut ranks: Vec<u64> = Vec::with_capacity(all.len());
    for &node in all {
        ranks.push(order_of(node)?);
    }
    if orders.len() < all.len() {
        let mut explicit: Vec<(u64, usize)> = orders.iter().map(|(&o, &i)| (o, i)).collect();
        explicit.sort_by_key(|&(o, _)| o);
        let explicit_idxs: Vec<usize> = explicit.into_iter().map(|(_, i)| i).collect();
        let proposed = propose(all.len(), &members, &links, &explicit_idxs)?;
        if members.keys().any(|&idx| ranks[idx] == 0) {
            for (pos, &idx) in proposed.iter().enumerate() {
                ranks[idx] = pos as u64;
            }
            plan.proposed = Some(proposed);
        }
    }

    let back: Vec<&Link> = links
        .iter()
        .filter(|l| internal(l, &members) && ranks[l.source] >= ranks[l.target])
        .collect();
    for l in &back {
        plan.feedback_pins.insert(l.pin_id);
    }

    if let Some(ref proposed) = plan.proposed
        && all.iter().filter(|n| n.name == "block").count() > 1
    {
        let seq: Vec<String> = proposed
            .iter()
            .filter(|&&idx| all[idx].name == "block")
            .map(|&idx| {
                let n = all[idx];
                let lbl = n
                    .attr("instanceName")
                    .filter(|s| !s.is_empty())
                    .or_else(|| n.attr("typeName"))
                    .unwrap_or("");
                format!("#{} {lbl}", n.attr("localId").unwrap_or(""))
            })
            .collect();
        let names: Vec<String> = back
            .iter()
            .map(|l| {
                let s_id = all[l.source].attr("localId").unwrap_or("");
                let t_id = all[l.target].attr("localId").unwrap_or("");
                let out_pin = if l.output.is_empty() {
                    "OUT"
                } else {
                    l.output.as_str()
                };
                format!("#{s_id}.{out_pin} → #{t_id}.{}", l.pin_name)
            })
            .collect();
        let edges = if names.len() == 1 {
            format!("The previous-scan connection is {}.", names[0])
        } else {
            format!("Previous-scan connections are {}.", names.join(", "))
        };
        plan.review = format!(
            "Proposed block order is {}. {edges} The proposal respects positive order IDs and dependencies between loops, using XML order to break ties.",
            seq.join(" → ")
        );
    }

    if functions.is_empty() {
        return Ok(plan);
    }

    let mut variables: HashMap<String, String> = HashMap::new();
    if let Some(iface) = owner.and_then(|o| o.kid("interface")) {
        for group in &iface.children {
            for v in group.kids("variable") {
                let name = v.attr("name").unwrap_or("").to_ascii_uppercase();
                let ty = v
                    .kid("type")
                    .and_then(|t| t.children.first())
                    .map_or_else(String::new, |c| c.name.to_ascii_uppercase());
                variables.insert(name, ty);
            }
        }
    }
    let types = wire_types(all, id_to_idx, &functions, &links, &variables)?;
    let mut used: HashSet<String> = variables.keys().cloned().collect();
    if let Some(oname) = owner.and_then(|o| o.attr("name")) {
        used.insert(oname.to_ascii_uppercase());
    }
    for &n in all {
        if let Some(inst) = n.attr("instanceName") {
            used.insert(inst.to_ascii_uppercase());
        }
        if let Some(ty) = n.attr("typeName") {
            used.insert(ty.to_ascii_uppercase());
        }
        collect_words(n, &mut used);
    }
    functions.sort_by_key(|&idx| ranks[idx]);
    let mut index = 0usize;
    for f_idx in functions {
        let name = loop {
            index += 1;
            let cand = format!("FbdWire{index}");
            if !used.contains(&cand.to_ascii_uppercase()) {
                used.insert(cand.to_ascii_uppercase());
                break cand;
            }
        };
        plan.declarations
            .push(format!("  {name} : {};", types[&f_idx]));
        plan.wires.insert(f_idx, name);
    }
    Ok(plan)
}
