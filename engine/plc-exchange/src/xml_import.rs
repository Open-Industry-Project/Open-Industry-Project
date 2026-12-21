//! PLCopen TC6 XML importer, matching `src/plc/exchange/importXml.ts`.
use crate::fbd_xml::read_fbd_body;
use crate::ladder_xml::{OIP_XML, read_ld_body};
use crate::sfc_xml::read_sfc_body;
use crate::text_export::split_library;
use crate::text_import::ImportResult;
use crate::xml::{XmlNode, parse_xml};
use oip_plc_compiler::lexer::{ADDR, IDENT, KW, NUM, OP, STR, STRIDE, eq_ascii, lex};
use oip_plc_compiler::query::structure::{CleanTokens, PouKind, is_scalar_type, parse_structure};
use std::collections::HashSet;

const OTHER_XML: &str = "http://www.3s-software.com/plcopenxml/";

struct Notes {
    configured: bool,
    seen: HashSet<String>,
    list: Vec<String>,
    feedback_orders: Vec<String>,
}

impl Notes {
    fn new() -> Self {
        Self {
            configured: false,
            seen: HashSet::new(),
            list: Vec::new(),
            feedback_orders: Vec::new(),
        }
    }

    fn add(&mut self, note: String, review: bool) {
        if review {
            self.feedback_orders.push(note.clone());
        }
        if self.seen.insert(note.clone()) {
            self.list.push(note);
        }
    }
}

fn elementary_name(name: &str) -> Option<String> {
    let up = name.to_ascii_uppercase();
    if up == "STRING" || up == "WSTRING" || is_scalar_type(&up) {
        Some(up)
    } else {
        None
    }
}

fn type_spec(holder: Option<&XmlNode>) -> Option<String> {
    let holder = holder?;
    for c in &holder.children {
        if c.name == "derived" {
            return c.attr("name").map(str::to_owned);
        }
        if c.name == "pointer" {
            let target = type_spec(c.kid("baseType"))?;
            return Some(format!("REF_TO {target}"));
        }
        if c.name == "enum" {
            let mut next: i64 = 0;
            let mut vals = Vec::new();
            if let Some(vs) = c.kid("values") {
                for v in vs.kids("value") {
                    let name = v.attr("name").unwrap_or("");
                    if let Some(raw_val) = v.attr("value") {
                        let n = raw_val.parse::<i64>().unwrap_or(next);
                        if n == next {
                            vals.push(name.to_owned());
                        } else {
                            vals.push(format!("{name} := {raw_val}"));
                        }
                        next = n + 1;
                    } else {
                        vals.push(name.to_owned());
                        next += 1;
                    }
                }
            }
            return (!vals.is_empty()).then(|| format!("({})", vals.join(", ")));
        }
        if c.name == "array" {
            let dims: Vec<String> = c
                .kids("dimension")
                .map(|d| {
                    format!(
                        "{}..{}",
                        d.attr("lower").unwrap_or("0"),
                        d.attr("upper").unwrap_or("0")
                    )
                })
                .collect();
            let elem = type_spec(c.kid("baseType"))?;
            if !dims.is_empty() {
                return Some(format!("ARRAY [{}] OF {elem}", dims.join(", ")));
            }
            return None;
        }
        if let Some(el) = elementary_name(&c.name) {
            if el == "STRING" || el == "WSTRING" {
                if let Some(len) = c.attr("length").filter(|s| !s.is_empty()) {
                    return Some(format!("{el}[{len}]"));
                }
            }
            return Some(el);
        }
    }
    None
}

fn initial_value_text(holder: Option<&XmlNode>) -> Option<String> {
    let holder = holder?;
    if let Some(simple) = holder.kid("simpleValue") {
        return simple.attr("value").map(str::to_owned);
    }
    if let Some(arr) = holder.kid("arrayValue") {
        let mut items = Vec::new();
        for v in arr.kids("value") {
            let inner = initial_value_text(Some(v))?;
            if let Some(rep) = v.attr("repetitionValue") {
                items.push(format!("{rep}({inner})"));
            } else {
                items.push(inner);
            }
        }
        return Some(format!("[{}]", items.join(", ")));
    }
    if let Some(st) = holder.kid("structValue") {
        let mut fields = Vec::new();
        for v in st.kids("value") {
            let inner = initial_value_text(Some(v))?;
            let member = v.attr("member").unwrap_or("");
            fields.push(format!("{member} := {inner}"));
        }
        return Some(format!("({})", fields.join(", ")));
    }
    None
}

fn add_data_of<'a>(holder: Option<&'a XmlNode>, stem: &str, kind: &str) -> Vec<&'a XmlNode> {
    let Some(ad) = holder.and_then(|h| h.kid("addData")) else {
        return Vec::new();
    };
    let want = format!("{stem}{kind}");
    ad.kids("data")
        .filter(|d| d.attr("name") == Some(want.as_str()))
        .flat_map(|d| d.children.iter())
        .collect()
}

fn section_keyword(name: &str) -> Option<&'static str> {
    Some(match name {
        "localVars" => "VAR",
        "inputVars" => "VAR_INPUT",
        "outputVars" => "VAR_OUTPUT",
        "inOutVars" => "VAR_IN_OUT",
        "tempVars" => "VAR_TEMP",
        "globalVars" => "VAR_GLOBAL",
        "externalVars" => "VAR_EXTERNAL",
        _ => return None,
    })
}

fn field_access(v: &XmlNode, allowed: bool) -> Result<String, String> {
    let want = format!("{OIP_XML}/fieldaccess");
    let data: Vec<&XmlNode> = v
        .kid("addData")
        .map(|ad| {
            ad.kids("data")
                .filter(|d| d.attr("name") == Some(want.as_str()))
                .collect()
        })
        .unwrap_or_default();
    if data.is_empty() {
        return Ok(String::new());
    }
    let field = data[0].children.first();
    let access = field.and_then(|f| f.attr("access"));
    if !allowed
        || data.len() != 1
        || data[0].children.len() != 1
        || field.is_none_or(|f| f.name != "fieldAccess")
        || !matches!(
            access,
            Some("PRIVATE" | "PROTECTED" | "PUBLIC" | "INTERNAL")
        )
    {
        return Err("PLCopen import: invalid function block field access".to_owned());
    }
    Ok(format!(" {}", access.unwrap()))
}

fn variable_decl(v: &XmlNode) -> (Option<String>, String, Option<String>) {
    let name = v.attr("name").unwrap_or("").to_owned();
    let address = v.attr("address").map(str::to_owned);
    let Some(spec) = type_spec(v.kid("type")) else {
        return (None, name, address);
    };
    let init = initial_value_text(v.kid("initialValue"));
    let stem = format!("{OIP_XML}/");
    let direction = add_data_of(Some(v), &stem, "edge")
        .into_iter()
        .find(|n| n.name == "edge")
        .and_then(|n| n.attr("direction"));
    let edge = match direction {
        Some("R") => " R_EDGE",
        Some("F") => " F_EDGE",
        _ => "",
    };
    let addr_str = match &address {
        Some(a) if !a.is_empty() => format!(" AT {a}"),
        _ => String::new(),
    };
    let init_str = match init {
        Some(i) => format!(" := {i}"),
        None => String::new(),
    };
    (
        Some(format!("  {name}{addr_str} : {spec}{edge}{init_str};")),
        name,
        address,
    )
}

fn var_sections(
    holder: Option<&XmlNode>,
    notes: &mut Notes,
    where_str: &str,
    block: bool,
) -> Result<Vec<String>, String> {
    let Some(holder) = holder else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for section in &holder.children {
        let Some(keyword) = section_keyword(&section.name) else {
            continue;
        };
        let constant = if section.attr("constant") == Some("true") {
            " CONSTANT"
        } else {
            ""
        };
        let retain = if section.attr("retain") == Some("true") {
            " RETAIN"
        } else if section.attr("nonretain") == Some("true") {
            " NON_RETAIN"
        } else {
            ""
        };
        let persistent = if section.attr("persistent") == Some("true")
            && section.attr("nonretain") != Some("true")
        {
            " PERSISTENT"
        } else {
            ""
        };
        let mut access = String::new();
        let mut lines: Vec<String> = Vec::new();
        let flush = |out: &mut Vec<String>,
                     lines: &mut Vec<String>,
                     access: &str,
                     notes: &mut Notes| {
            if lines.is_empty() {
                return;
            }
            if !retain.is_empty() || !persistent.is_empty() {
                notes.add(
                    format!("{where_str}:{retain}{persistent} applies to explicit warm restarts. A new simulation run starts cold."),
                    false,
                );
            }
            out.push(format!(
                "{keyword}{access}{retain}{persistent}{constant}\n{}\nEND_VAR",
                lines.join("\n")
            ));
            lines.clear();
        };
        for v in section.kids("variable") {
            let next = field_access(v, block && keyword == "VAR")?;
            if next != access {
                flush(&mut out, &mut lines, &access, notes);
                access = next;
            }
            let (text, name, address) = variable_decl(v);
            if !notes.configured
                && let Some(ref addr) = address
                && addr.ends_with('*')
            {
                notes.add(
                    format!(
                        "{where_str}: '{name}' has an incomplete address ({addr}). Without a VAR_CONFIG binding, wire a part to it by name."
                    ),
                    false,
                );
            }
            match text {
                None => notes.add(
                    format!("{where_str}: '{name}' has a type this subset cannot spell, and was left out."),
                    false,
                ),
                Some(line) => lines.push(line),
            }
        }
        flush(&mut out, &mut lines, &access, notes);
    }
    Ok(out)
}

fn is_wildcard_addr(addr: &str) -> bool {
    let up = addr.to_ascii_uppercase();
    let Some(rest) = up.strip_prefix('%') else {
        return false;
    };
    let bytes = rest.as_bytes();
    if bytes.is_empty() || !matches!(bytes[0], b'I' | b'Q' | b'M') {
        return false;
    }
    let idx = if bytes
        .get(1)
        .is_some_and(|b| matches!(b, b'X' | b'B' | b'W' | b'D' | b'L'))
    {
        2
    } else {
        1
    };
    bytes.get(idx) == Some(&b'*') && idx + 1 == bytes.len()
}

fn data_type_block(dt: &XmlNode, notes: &mut Notes) -> Option<String> {
    let name = dt.attr("name").unwrap_or("");
    let suffix = match initial_value_text(dt.kid("initialValue")) {
        Some(i) => format!(" := {i}"),
        None => String::new(),
    };
    let base = dt.kid("baseType");
    if let Some(st) = base.and_then(|b| b.kid("struct")) {
        let mut kept = Vec::new();
        for v in st.kids("variable") {
            let fname = v.attr("name").unwrap_or("");
            let spec = type_spec(v.kid("type"));
            if spec.is_none() {
                notes.add(
                    format!(
                        "TYPE {name}: field '{fname}' has a type this subset cannot spell, and was left out."
                    ),
                    false,
                );
            }
            if let Some(sp) = spec {
                let init = match initial_value_text(v.kid("initialValue")) {
                    Some(i) => format!(" := {i}"),
                    None => String::new(),
                };
                let addr = match v.attr("address") {
                    Some(a) if is_wildcard_addr(a) => format!(" AT {a}"),
                    _ => String::new(),
                };
                kept.push(format!("{fname}{addr} : {sp}{init};"));
            }
        }
        return (!kept.is_empty())
            .then(|| format!("TYPE {name} : STRUCT {} END_STRUCT; END_TYPE", kept.join(" ")));
    }
    if let Some(en) = base.and_then(|b| b.kid("enum")) {
        let vals: Vec<String> = en
            .kid("values")
            .map(|vs| {
                vs.kids("value")
                    .map(|v| {
                        let vn = v.attr("name").unwrap_or("");
                        match v.attr("value") {
                            Some(val) => format!("{vn} := {val}"),
                            None => vn.to_owned(),
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        return (!vals.is_empty())
            .then(|| format!("TYPE {name} : ({}){suffix}; END_TYPE", vals.join(", ")));
    }
    for el in ["subrangeSigned", "subrangeUnsigned"] {
        if let Some(sub) = base.and_then(|b| b.kid(el)) {
            if let (Some(inner), Some(range)) = (type_spec(sub.kid("baseType")), sub.kid("range")) {
                let lo = range.attr("lower").unwrap_or("");
                let hi = range.attr("upper").unwrap_or("");
                return Some(format!("TYPE {name} : {inner} ({lo}..{hi}){suffix}; END_TYPE"));
            }
        }
    }
    if let Some(spec) = type_spec(base) {
        return Some(format!("TYPE {name} : {spec}{suffix}; END_TYPE"));
    }
    notes.add(
        format!("TYPE {name}: a data type shape this subset does not have was skipped."),
        false,
    );
    None
}

fn body_text(pou: &XmlNode, notes: &mut Notes) -> Option<String> {
    let body = pou.kid("body");
    if let Some(sfc) = body.and_then(|b| b.kid("SFC")) {
        return read_sfc_body(sfc, pou, &mut |m| notes.add(m, false));
    }
    if let Some(fbd) = body.and_then(|b| b.kid("FBD")) {
        let name = pou.attr("name").unwrap_or("");
        return read_fbd_body(fbd, name, &mut |m, rev| notes.add(m, rev), Some(pou));
    }
    if let Some(ld) = body.and_then(|b| b.kid("LD")) {
        let name = pou.attr("name").unwrap_or("");
        return read_ld_body(ld, name, &mut |m| notes.add(m, false));
    }
    if let Some(st) = body.and_then(|b| b.kid("ST")) {
        let text = if !st.children.is_empty() {
            st.children
                .iter()
                .map(XmlNode::deep_text)
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            st.text.clone()
        };
        return Some(text.trim().to_owned());
    }
    let name = pou.attr("name").unwrap_or("");
    let drawn = body.and_then(|b| {
        b.children
            .iter()
            .find(|c| matches!(c.name.to_ascii_uppercase().as_str(), "FBD" | "LD" | "SFC" | "IL"))
    });
    if let Some(d) = drawn {
        notes.add(
            format!(
                "POU '{name}' has a {} body. This format is unsupported. Rewrite the POU in a supported language and export it again.",
                d.name.to_ascii_uppercase()
            ),
            false,
        );
    } else {
        notes.add(
            format!("POU '{name}' has no Structured Text body, and was left out."),
            false,
        );
    }
    None
}

fn is_dotted_ident(s: &str) -> bool {
    !s.is_empty()
        && s.split('.').all(|seg| {
            let b = seg.as_bytes();
            !b.is_empty()
                && (b[0].is_ascii_alphabetic() || b[0] == b'_')
                && b[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_')
        })
}

fn using_of(pou: &XmlNode, notes: &mut Notes) -> Vec<String> {
    let stem = format!("{OIP_XML}/");
    let mut out = Vec::new();
    for n in add_data_of(Some(pou), &stem, "using") {
        let names: Vec<&str> = n.text.split(',').map(str::trim).collect();
        if n.name == "using" && names.iter().all(|nm| is_dotted_ident(nm)) {
            out.push(format!("USING {};", names.join(", ")));
        } else {
            notes.add(
                format!(
                    "POU '{}' has invalid USING data. Check its imports.",
                    pou.attr("name").unwrap_or("")
                ),
                false,
            );
        }
    }
    out
}

fn has_property_word(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 8 <= bytes.len() {
        let before_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if before_ok && bytes[i..i + 8].eq_ignore_ascii_case(b"PROPERTY") {
            let after = bytes.get(i + 8).copied();
            if after.is_none_or(|b| b == b'_' || !(b.is_ascii_alphanumeric() || b == b'_')) {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Validate that a `CLASS` / `NAMESPACE` / `INTERFACE` / `METHOD` snippet containing property
/// syntax has valid IEC `PROPERTY_GET` / `PROPERTY_SET ... END_PROPERTY` structure.
fn valid_property_tokens(source: &[u16], toks: &CleanTokens) -> bool {
    let mut i = 0;
    while i < toks.len() {
        if toks.rows[i][0] == IDENT {
            let up = toks.upper(source, i);
            if up == "PROPERTY" || (up.starts_with("PROPERTY_") && up != "PROPERTY_GET" && up != "PROPERTY_SET") {
                return false;
            }
        }
        i += 1;
    }
    true
}

fn whole_member(text: &str, name: Option<&str>) -> bool {
    let prefix = "FUNCTION_BLOCK MemberContainer\n";
    let wrapped = format!("{prefix}{text}\nEND_FUNCTION_BLOCK");
    let units: Vec<u16> = wrapped.encode_utf16().collect();
    let Some(toks) = CleanTokens::lex(&units) else {
        return false;
    };
    if !valid_property_tokens(&units, &toks) {
        return false;
    }
    let st = parse_structure(&units, &toks);
    if st.notes || st.pous.len() != 1 || st.pous[0].methods.len() != 1 {
        return false;
    }
    let m = &st.pous[0].methods[0];
    let prefix_u16 = prefix.encode_utf16().count() as u32;
    if m.start != prefix_u16 || (m.property.is_some() && name.is_none()) {
        return false;
    }
    if let Some(expected) = name
        && !m.name.eq_ignore_ascii_case(expected)
    {
        return false;
    }
    // Verify the closing keyword matches the opening keyword (METHOD -> END_METHOD, PROPERTY_* -> END_PROPERTY)
    let end_u16 = m.end as usize;
    let tail = String::from_utf16_lossy(&units[end_u16..]);
    let before_fb = tail.strip_suffix("\nEND_FUNCTION_BLOCK").unwrap_or(&tail);
    let trimmed_tail = before_fb.trim();
    if !(trimmed_tail.is_empty() || trimmed_tail == ";") {
        return false;
    }
    // Verify no extra statements outside the single member inside MemberContainer
    let after_end = m.end.saturating_sub(prefix_u16) as usize;
    let text_u16: Vec<u16> = text.encode_utf16().collect();
    let rest_str = String::from_utf16_lossy(&text_u16[after_end.min(text_u16.len())..]);
    let rest_trim = rest_str.trim();
    rest_trim.is_empty() || rest_trim == ";"
}

fn oip_text(node: &XmlNode, word: &str, notes: &mut Notes, where_str: &str) -> Result<String, String> {
    let text = node.text.trim();
    let ok = if word == "METHOD" {
        whole_member(text, node.attr("name"))
    } else if let Ok((blocks, rest)) = split_library(text) {
        if blocks.len() == 1 && blocks[0].kind == "interface" && rest.is_empty() {
            let units: Vec<u16> = text.encode_utf16().collect();
            CleanTokens::lex(&units).is_some_and(|toks| {
                if !valid_property_tokens(&units, &toks) {
                    return false;
                }
                let st = parse_structure(&units, &toks);
                !st.notes
                    && st.pous.len() == 1
                    && st.pous[0].kind == PouKind::Interface
                    && !st.has_body
            })
        } else {
            false
        }
    } else {
        false
    };
    if ok {
        return Ok(text.to_owned());
    }
    if has_property_word(text) {
        return Err(format!(
            "PLCopen import: invalid IEC property declaration in {where_str}"
        ));
    }
    notes.add(
        format!(
            "{where_str} carries a {word} '{}' that is not {word} ... END_{word} text, so it was left out.",
            node.attr("name").unwrap_or("")
        ),
        false,
    );
    Ok(String::new())
}

fn modifiers(iface: Option<&XmlNode>) -> Vec<&'static str> {
    let mut words = Vec::new();
    if let Some(m) = add_data_of(iface, OTHER_XML, "accessmodifiers").first() {
        if m.attr("Private") == Some("true") {
            words.push("PRIVATE");
        }
        if m.attr("Protected") == Some("true") {
            words.push("PROTECTED");
        }
        if m.attr("Internal") == Some("true") {
            words.push("INTERNAL");
        }
        if m.attr("Abstract") == Some("true") {
            words.push("ABSTRACT");
        }
        if m.attr("Final") == Some("true") {
            words.push("FINAL");
        }
    }
    words
}

fn method_text(
    m: &XmlNode,
    notes: &mut Notes,
    where_str: &str,
    signature: bool,
) -> Result<String, String> {
    let iface = m.kid("interface");
    let ret = type_spec(iface.and_then(|i| i.kid("returnType")));
    let mods = if signature {
        Vec::new()
    } else {
        modifiers(iface)
    };
    let body = if signature || mods.contains(&"ABSTRACT") {
        String::new()
    } else {
        body_text(m, notes).unwrap_or_default()
    };
    let name = m.attr("name").unwrap_or("");
    let mut head_parts: Vec<&str> = mods;
    head_parts.push(name);
    let ret_str = match ret {
        Some(r) => format!(" : {r}"),
        None => String::new(),
    };
    let mut lines = vec![format!("METHOD {}{ret_str}", head_parts.join(" "))];
    lines.extend(var_sections(
        iface,
        notes,
        &format!("{where_str} METHOD '{name}'"),
        false,
    )?);
    if !body.is_empty() {
        lines.push(body);
    }
    lines.push("END_METHOD".to_owned());
    Ok(lines.join("\n"))
}

fn property_note(p: &XmlNode, notes: &mut Notes, where_str: &str) -> String {
    notes.add(
        format!(
            "{where_str} has a PROPERTY '{}' in an unsupported format. It was left out. Use IEC PROPERTY_GET and PROPERTY_SET declarations in Structured Text.",
            p.attr("name").unwrap_or("")
        ),
        false,
    );
    String::new()
}

fn interface_text(i: &XmlNode, notes: &mut Notes) -> Result<String, String> {
    let name = i.attr("name").unwrap_or("");
    let where_str = format!("INTERFACE '{name}'");
    let ext: Vec<String> = i
        .kid("Inheritance")
        .map(|inh| {
            inh.kids("Extends")
                .map(|x| x.text.trim().to_owned())
                .filter(|s| {
                    !s.is_empty() && !s.to_ascii_uppercase().starts_with("__SYSTEM.")
                })
                .collect()
        })
        .unwrap_or_default();
    let ext_str = if ext.is_empty() {
        String::new()
    } else {
        format!(" EXTENDS {}", ext.join(", "))
    };
    let mut lines = vec![format!("INTERFACE {name}{ext_str}")];
    if let Some(ms) = i.kid("Methods") {
        for m in ms.kids("Method") {
            lines.push(method_text(m, notes, &where_str, true)?);
        }
    }
    if let Some(ps) = i.kid("Properties") {
        for p in ps.kids("Property") {
            lines.push(property_note(p, notes, &where_str));
        }
    }
    lines.push("END_INTERFACE".to_owned());
    Ok(lines.join("\n"))
}

fn interval_ms(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    let up = trimmed.to_ascii_uppercase();
    let t = up
        .strip_prefix("TIME#")
        .or_else(|| up.strip_prefix("T#"))
        .unwrap_or(&up);
    let parse_num_unit = |s: &str| -> Option<f64> {
        let mut num_end = 0;
        let bytes = s.as_bytes();
        while num_end < bytes.len() && (bytes[num_end].is_ascii_digit() || bytes[num_end] == b'.')
        {
            num_end += 1;
        }
        if num_end == 0 {
            return None;
        }
        let n: f64 = s[..num_end].parse().ok()?;
        if !n.is_finite() {
            return None;
        }
        let unit = s[num_end..].trim();
        let mult = match unit {
            "MS" => 1.0,
            "S" => 1000.0,
            "M" => 60_000.0,
            "H" => 3_600_000.0,
            _ => return None,
        };
        Some(n * mult)
    };
    parse_num_unit(t).or_else(|| {
        t.strip_prefix("PT")
            .or_else(|| t.strip_prefix('P'))
            .and_then(parse_num_unit)
    })
}

fn connection_value(text: Option<&str>, literal: bool) -> Result<String, String> {
    let raw = text.unwrap_or("");
    let units: Vec<u16> = raw.encode_utf16().collect();
    let mut words = Vec::new();
    lex(&units, &mut words);
    let rows = words.as_chunks::<STRIDE>().0;
    if rows.iter().any(|r| r[0] == oip_plc_compiler::lexer::ERROR) {
        return Err("PLCopen import: invalid task trigger or PROGRAM connection".to_owned());
    }
    // Strip EOF
    let toks = if rows.last().is_some_and(|r| r[0] == oip_plc_compiler::lexer::EOF) {
        &rows[..rows.len() - 1]
    } else {
        rows
    };
    let tok_str = |r: [u32; STRIDE]| String::from_utf16_lossy(&units[r[1] as usize..r[2] as usize]);
    if toks.len() == 1 && (toks[0][0] == ADDR || toks[0][0] == IDENT) {
        return Ok(tok_str(toks[0]));
    }
    if toks.len() == 3
        && toks[0][0] == IDENT
        && toks[1][0] == OP
        && eq_ascii(&units[toks[1][1] as usize..toks[1][2] as usize], b".")
        && toks[2][0] == IDENT
    {
        return Ok(format!("{}.{}", tok_str(toks[0]), tok_str(toks[2])));
    }
    if literal {
        if toks.len() == 1 {
            let k = toks[0][0];
            if k == NUM || k == STR {
                return Ok(tok_str(toks[0]));
            }
            if k == KW {
                let s = tok_str(toks[0]);
                if s.eq_ignore_ascii_case("TRUE") || s.eq_ignore_ascii_case("FALSE") {
                    return Ok(s.to_ascii_uppercase());
                }
            }
        }
        if toks.len() == 2
            && toks[0][0] == OP
            && (eq_ascii(&units[toks[0][1] as usize..toks[0][2] as usize], b"-")
                || eq_ascii(&units[toks[0][1] as usize..toks[0][2] as usize], b"+"))
            && toks[1][0] == NUM
        {
            return Ok(format!("{}{}", tok_str(toks[0]), tok_str(toks[1])));
        }
    }
    Err("PLCopen import: invalid task trigger or PROGRAM connection".to_owned())
}

fn configuration_name(text: Option<&str>) -> Result<String, String> {
    let raw = text.unwrap_or("");
    let b = raw.as_bytes();
    let ok = !b.is_empty()
        && (b[0].is_ascii_alphabetic() || b[0] == b'_')
        && b[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_');
    if !ok {
        return Err("PLCopen import: invalid configuration identifier".to_owned());
    }
    Ok(raw.to_owned())
}

fn configuration_value(holder: &XmlNode) -> Result<String, String> {
    if let Some(simple) = holder.kid("simpleValue") {
        return connection_value(simple.attr("value"), true);
    }
    if let Some(structure) = holder.kid("structValue") {
        let mut fields = Vec::new();
        for f in structure.kids("value") {
            let m = configuration_name(f.attr("member"))?;
            let v = configuration_value(f)?;
            fields.push(format!("{m} := {v}"));
        }
        return Ok(format!("({})", fields.join(", ")));
    }
    if let Some(array) = holder.kid("arrayValue") {
        let mut vals = Vec::new();
        for v in array.kids("value") {
            let inner = configuration_value(v)?;
            if let Some(times) = v.attr("repetitionValue") {
                if times.is_empty() || !times.bytes().all(|b| b.is_ascii_digit()) {
                    return Err("PLCopen import: invalid VAR_CONFIG repetition".to_owned());
                }
                vals.push(format!("{times}({inner})"));
            } else {
                vals.push(inner);
            }
        }
        return Ok(format!("[{}]", vals.join(", ")));
    }
    Err("PLCopen import: invalid VAR_CONFIG initial value".to_owned())
}

fn is_valid_direct_addr(s: &str) -> bool {
    let up = s.to_ascii_uppercase();
    let Some(rest) = up.strip_prefix('%') else {
        return false;
    };
    let b = rest.as_bytes();
    if b.is_empty() || !matches!(b[0], b'I' | b'Q' | b'M') {
        return false;
    }
    let mut i = 1;
    if b.get(i)
        .is_some_and(|c| matches!(c, b'X' | b'B' | b'W' | b'D' | b'L'))
    {
        i += 1;
    }
    let d0 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == d0 {
        return false;
    }
    if i == b.len() {
        return true;
    }
    if b[i] != b'.' {
        return false;
    }
    i += 1;
    let d1 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    i > d1 && i == b.len()
}

fn is_valid_access_direct(path: &str) -> bool {
    if is_valid_direct_addr(path) {
        return true;
    }
    if let Some((res, addr)) = path.split_once('.') {
        return configuration_name(Some(res)).is_ok() && is_valid_direct_addr(addr);
    }
    false
}

fn is_valid_indexed_segment(seg: &str) -> bool {
    let b = seg.as_bytes();
    if b.is_empty() || !(b[0].is_ascii_alphabetic() || b[0] == b'_') {
        return false;
    }
    let mut i = 1;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
        i += 1;
    }
    while i < b.len() {
        if b[i] != b'[' {
            return false;
        }
        i += 1;
        loop {
            if b.get(i) == Some(&b'-') {
                i += 1;
            }
            let d0 = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            if i == d0 {
                return false;
            }
            if b.get(i) == Some(&b',') {
                i += 1;
                while i < b.len() && b[i].is_ascii_whitespace() {
                    i += 1;
                }
            } else {
                break;
            }
        }
        if b.get(i) != Some(&b']') {
            return false;
        }
        i += 1;
    }
    true
}

fn is_valid_config_spec(spec: &str) -> bool {
    let rest = if let Some(after_arr) = spec.strip_prefix("ARRAY [") {
        let Some((dims, tail)) = after_arr.split_once("] OF ") else {
            return false;
        };
        let dims_ok = !dims.is_empty()
            && dims.split(", ").all(|d| {
                let Some((lo, hi)) = d.split_once("..") else {
                    return false;
                };
                let is_int = |x: &str| {
                    let y = x.strip_prefix('-').unwrap_or(x);
                    !y.is_empty() && y.bytes().all(|b| b.is_ascii_digit())
                };
                is_int(lo) && is_int(hi)
            });
        if !dims_ok {
            return false;
        }
        tail
    } else {
        spec
    };
    let (base, len_opt) = match rest.split_once('[') {
        Some((b, l)) => {
            let Some(digits) = l.strip_suffix(']') else {
                return false;
            };
            (b, Some(digits))
        }
        None => (rest, None),
    };
    if let Some(d) = len_opt
        && (d.is_empty() || !d.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    is_dotted_ident(base)
}

fn configuration_sections(config: &XmlNode) -> Result<Vec<String>, String> {
    let mut lines = Vec::new();
    for kind in ["access", "config"] {
        let vars_tag = format!("{kind}Vars");
        let var_tag = format!("{kind}Variable");
        let vars: Vec<&XmlNode> = config
            .kid(&vars_tag)
            .map(|g| g.kids(&var_tag).collect())
            .unwrap_or_default();
        if vars.is_empty() {
            continue;
        }
        lines.push(if kind == "access" {
            "  VAR_ACCESS".to_owned()
        } else {
            "  VAR_CONFIG".to_owned()
        });
        for v in vars {
            let path = v.attr("instancePathAndName").unwrap_or("");
            let spec = type_spec(v.kid("type"));
            let path_ok = !path.is_empty()
                && ((kind == "access" && is_valid_access_direct(path))
                    || path.split('.').all(is_valid_indexed_segment));
            if !path_ok {
                return Err("PLCopen import: invalid configuration path".to_owned());
            }
            let Some(sp) = spec.filter(|s| is_valid_config_spec(s)) else {
                return Err("PLCopen import: invalid configuration type".to_owned());
            };
            if kind == "access" {
                let dir = v.attr("direction").unwrap_or("readOnly");
                if dir != "readOnly" && dir != "readWrite" {
                    return Err("PLCopen import: invalid access direction".to_owned());
                }
                let alias = configuration_name(v.attr("alias"))?;
                let kw = if dir == "readWrite" {
                    "READ_WRITE"
                } else {
                    "READ_ONLY"
                };
                lines.push(format!("    {alias} : {path} : {sp} {kw};"));
            } else {
                let addr = v.attr("address");
                if let Some(a) = addr
                    && !is_valid_direct_addr(a)
                {
                    return Err("PLCopen import: invalid VAR_CONFIG address".to_owned());
                }
                let init = v.kid("initialValue");
                if addr.is_none() && init.is_none() {
                    return Err(
                        "PLCopen import: VAR_CONFIG needs an address or an initial value"
                            .to_owned(),
                    );
                }
                let addr_str = match addr {
                    Some(a) => format!(" AT {a}"),
                    None => String::new(),
                };
                let init_str = match init {
                    Some(iv) => format!(" := {}", configuration_value(iv)?),
                    None => String::new(),
                };
                lines.push(format!("    {path}{addr_str} : {sp}{init_str};"));
            }
        }
        lines.push("  END_VAR".to_owned());
    }
    Ok(lines)
}

fn instance_text(i: &XmlNode, task: Option<&str>) -> Result<String, String> {
    let stem = format!("{OIP_XML}/");
    let data = add_data_of(Some(i), &stem, "programinstance");
    let info = data.first().copied();
    if data.len() > 1 || info.is_some_and(|n| n.name != "programInstance") {
        return Err("PLCopen import: invalid PROGRAM instance data".to_owned());
    }
    let mut pins = Vec::new();
    if let Some(inf) = info {
        for pin in &inf.children {
            match pin.name.as_str() {
                "blockTask" => {
                    pins.push(format!(
                        "{} WITH {}",
                        configuration_name(pin.attr("name"))?,
                        configuration_name(pin.attr("task"))?
                    ));
                }
                "inOut" => {
                    let parts: Vec<&str> = pin.attr("value").unwrap_or("").split('.').collect();
                    if parts.len() > 3 {
                        return Err("PLCopen import: invalid configuration identifier".to_owned());
                    }
                    let mut checked = Vec::with_capacity(parts.len());
                    for p in parts {
                        checked.push(configuration_name(Some(p))?);
                    }
                    pins.push(format!(
                        "{} := {}",
                        configuration_name(pin.attr("name"))?,
                        checked.join(".")
                    ));
                }
                "input" | "output" => {
                    let is_in = pin.name == "input";
                    pins.push(format!(
                        "{} {} {}",
                        configuration_name(pin.attr("name"))?,
                        if is_in { ":=" } else { "=>" },
                        connection_value(pin.attr("value"), is_in)?
                    ));
                }
                _ => return Err("PLCopen import: invalid PROGRAM pin direction".to_owned()),
            }
        }
    }
    let retain = if info.and_then(|n| n.attr("retain")) == Some("true") {
        " RETAIN"
    } else {
        ""
    };
    let with_task = match task {
        Some(t) if !t.is_empty() => format!(" WITH {t}"),
        _ => String::new(),
    };
    let pin_str = if pins.is_empty() {
        String::new()
    } else {
        format!("({})", pins.join(", "))
    };
    Ok(format!(
        "    PROGRAM{retain} {}{with_task} : {}{pin_str};",
        i.attr("name").unwrap_or(""),
        i.attr("typeName").unwrap_or("")
    ))
}

fn fmt_num(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e15 {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

fn configuration_text(
    config: &XmlNode,
    resources: &[&XmlNode],
    notes: &mut Notes,
) -> Result<String, String> {
    let stem = format!("{OIP_XML}/");
    let mut lines = vec![format!(
        "CONFIGURATION {}",
        config.attr("name").unwrap_or("Config0")
    )];
    for &r in resources {
        let on = add_data_of(Some(r), &stem, "resource")
            .first()
            .and_then(|n| n.attr("on"))
            .unwrap_or("PLC");
        lines.push(format!(
            "  RESOURCE {} ON {}",
            r.attr("name").unwrap_or("Res0"),
            configuration_name(Some(on))?
        ));
        for g in var_sections(Some(r), notes, "RESOURCE", false)? {
            lines.push(g);
        }
        let tasks: Vec<&XmlNode> = r.kids("task").collect();
        for &t in &tasks {
            let mut args = Vec::new();
            if let Some(single) = t.attr("single") {
                args.push(format!("SINGLE := {}", connection_value(Some(single), false)?));
            }
            if let Some(iv) = t.attr("interval").filter(|s| !s.is_empty()) {
                match interval_ms(iv) {
                    None => {
                        notes.add(
                            format!(
                                "Could not read the interval {iv} of TASK '{}'; it was written back as given.",
                                t.attr("name").unwrap_or("")
                            ),
                            false,
                        );
                        args.push(format!("INTERVAL := {iv}"));
                    }
                    Some(ms) => {
                        args.push(format!("INTERVAL := T#{}ms", fmt_num(ms)));
                    }
                }
            }
            args.push(format!("PRIORITY := {}", t.attr("priority").unwrap_or("0")));
            lines.push(format!(
                "    TASK {}({});",
                t.attr("name").unwrap_or(""),
                args.join(", ")
            ));
        }
        for &t in &tasks {
            let tname = t.attr("name");
            for i in t.kids("pouInstance") {
                lines.push(instance_text(i, tname)?);
            }
        }
        for i in r.kids("pouInstance") {
            lines.push(instance_text(i, None)?);
        }
        lines.push("  END_RESOURCE".to_owned());
    }
    lines.extend(configuration_sections(config)?);
    lines.push("END_CONFIGURATION".to_owned());
    Ok(lines.join("\n"))
}

pub fn import_plcopen_xml(xml: &str) -> Result<ImportResult, String> {
    let mut notes = Notes::new();
    let project = parse_xml(xml, "PLCopen import")?;
    if project.name != "project" {
        return Err(format!(
            "PLCopen import: expected a <project> root, found <{}>.",
            project.name
        ));
    }

    let stem = format!("{OIP_XML}/");
    let mut blocks: Vec<String> = Vec::new();

    // 1. Configuration
    let configs: Vec<&XmlNode> = project
        .at(&["instances", "configurations"])
        .map(|c| c.kids("configuration").collect())
        .unwrap_or_default();
    if configs.len() > 1 {
        notes.add(
            format!(
                "{} CONFIGURATIONs were declared; a file here holds one controller, so only the first was read.",
                configs.len()
            ),
            false,
        );
    }
    let config = configs.first().copied();
    notes.configured = config.and_then(|c| c.kid("configVars")).is_some();
    let resources: Vec<&XmlNode> = config
        .map(|c| c.kids("resource").collect())
        .unwrap_or_default();
    let tasks: Vec<&XmlNode> = resources.iter().flat_map(|r| r.kids("task")).collect();
    let instances: Vec<&XmlNode> = resources
        .iter()
        .flat_map(|r| {
            r.kids("pouInstance")
                .chain(r.kids("task").flat_map(|t| t.kids("pouInstance")))
        })
        .collect();
    let pous: Vec<&XmlNode> = project
        .at(&["types", "pous"])
        .map(|p| p.kids("pou").collect())
        .unwrap_or_default();
    let programs: Vec<&XmlNode> = pous
        .iter()
        .copied()
        .filter(|p| p.attr("pouType") == Some("program"))
        .collect();

    let controller = notes.configured
        || config.and_then(|c| c.kid("accessVars")).is_some()
        || programs.len() > 1
        || instances.len() > 1
        || tasks.len() > 1
        || resources.len() > 1
        || programs
            .iter()
            .any(|p| !add_data_of(Some(p), &stem, "using").is_empty())
        || tasks.iter().any(|t| t.attr("single").is_some())
        || instances
            .iter()
            .any(|i| !add_data_of(Some(i), &stem, "programinstance").is_empty())
        || resources
            .iter()
            .any(|r| !add_data_of(Some(r), &stem, "resource").is_empty());

    let mut scan_ms: Option<f64> = None;
    let mut program_type_name: Option<String> = None;
    if let Some(cfg) = config {
        for g in var_sections(Some(cfg), &mut notes, "CONFIGURATION", false)? {
            blocks.push(g);
        }
        if !controller {
            for &r in &resources {
                for g in var_sections(Some(r), &mut notes, "RESOURCE", false)? {
                    blocks.push(g);
                }
            }
            if let Some(iv) = tasks
                .first()
                .and_then(|t| t.attr("interval"))
                .filter(|s| !s.is_empty())
            {
                match interval_ms(iv) {
                    Some(ms) if ms > 0.0 => scan_ms = Some(ms.round()),
                    _ => notes.add(
                        format!("Could not read the TASK interval {iv}; the scan time is unchanged."),
                        false,
                    ),
                }
            }
            program_type_name = instances
                .first()
                .and_then(|i| i.attr("typeName"))
                .map(str::to_owned);
        }
    }

    // 2. Data types & OIP declarations (CLASS / NAMESPACE / USING)
    for d in add_data_of(Some(&project), &stem, "declaration") {
        let text = d.text.trim();
        let mut accepted = false;
        if d.name == "declaration"
            && let Ok((lib_blocks, rest)) = split_library(text)
            && rest.is_empty()
            && lib_blocks.len() == 1
            && lib_blocks[0].kind == "declaration"
        {
            if has_property_word(text) {
                let units: Vec<u16> = text.encode_utf16().collect();
                if let Some(toks) = CleanTokens::lex(&units)
                    && valid_property_tokens(&units, &toks)
                {
                    let st = parse_structure(&units, &toks);
                    if !st.notes {
                        accepted = true;
                    }
                }
            } else {
                accepted = true;
            }
        }
        if accepted {
            blocks.push(text.to_owned());
            continue;
        }
        if has_property_word(text) {
            return Err("PLCopen import: invalid IEC property declaration in project data".to_owned());
        }
        notes.add(
            "An invalid CLASS, NAMESPACE or USING declaration was left out.".to_owned(),
            false,
        );
    }

    if let Some(dts) = project.at(&["types", "dataTypes"]) {
        for dt in dts.kids("dataType") {
            if let Some(text) = data_type_block(dt, &mut notes) {
                blocks.push(text);
            }
        }
    }

    // 2b. Interfaces
    for i in add_data_of(Some(&project), &stem, "interface") {
        if i.name == "interface" {
            let text = oip_text(i, "INTERFACE", &mut notes, "The project")?;
            if !text.is_empty() {
                blocks.push(text);
            }
        }
    }
    for i in add_data_of(Some(&project), OTHER_XML, "interface") {
        if i.name == "Interface" {
            blocks.push(interface_text(i, &mut notes)?);
        }
    }

    // 3. POUs
    let main = if controller {
        None
    } else {
        program_type_name
            .as_deref()
            .and_then(|tn| programs.iter().copied().find(|p| p.attr("name") == Some(tn)))
            .or_else(|| programs.first().copied())
    };

    for &pou in &pous {
        let name = pou.attr("name").unwrap_or("");
        if pou.at(&["body", "SFC"]).is_none()
            && (pou.kid("actions").is_some() || pou.kid("transitions").is_some())
        {
            notes.add(
                format!("POU '{name}' declares actions or transitions outside a chart. Only its body was read."),
                false,
            );
        }
        if pou.kid("methods").is_some() || pou.at(&["interface", "methods"]).is_some() {
            notes.add(
                format!("POU '{name}' declares METHODs in a form this importer does not read (only an addData form is), so they were left out."),
                false,
            );
        }
        let pou_type = pou.attr("pouType").unwrap_or("");
        if pou_type == "program" {
            if !controller {
                continue;
            }
            let Some(body) = body_text(pou, &mut notes) else {
                continue;
            };
            let mut parts = vec![format!("PROGRAM {name}")];
            parts.extend(using_of(pou, &mut notes));
            parts.extend(var_sections(
                pou.kid("interface"),
                &mut notes,
                &format!("PROGRAM '{name}'"),
                false,
            )?);
            if !body.is_empty() {
                parts.push(body);
            }
            parts.push("END_PROGRAM".to_owned());
            blocks.push(parts.join("\n"));
            continue;
        }

        let Some(body) = body_text(pou, &mut notes) else {
            continue;
        };
        let iface = pou.kid("interface");
        let mut sections = using_of(pou, &mut notes);
        sections.extend(var_sections(
            iface,
            &mut notes,
            &format!("POU '{name}'"),
            pou_type == "functionBlock",
        )?);
        if pou_type == "function" {
            let Some(ret) = type_spec(iface.and_then(|i| i.kid("returnType"))) else {
                notes.add(
                    format!("FUNCTION '{name}' has a return type this subset cannot spell, and was left out."),
                    false,
                );
                continue;
            };
            let mut parts = vec![format!("FUNCTION {name} : {ret}")];
            parts.extend(sections);
            parts.push(body);
            parts.push("END_FUNCTION".to_owned());
            blocks.push(parts.join("\n"));
        } else if pou_type == "functionBlock" {
            let where_str = format!("FUNCTION_BLOCK '{name}'");
            let ours = add_data_of(Some(pou), &stem, "functionblock")
                .into_iter()
                .find(|n| n.name == "functionBlock");
            let inheritance = add_data_of(iface, OTHER_XML, "pouinheritance")
                .into_iter()
                .next();
            let ext = ours
                .and_then(|o| o.attr("extends"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    inheritance.and_then(|inh| {
                        inh.kids("Extends")
                            .map(|x| x.text.trim().to_owned())
                            .find(|s| !s.is_empty())
                    })
                });
            let mut impls: Vec<String> = Vec::new();
            if let Some(raw_impl) = ours.and_then(|o| o.attr("implements")) {
                for s in raw_impl.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    impls.push(s.to_owned());
                }
            }
            if let Some(inh) = inheritance {
                for x in inh.kids("Implements") {
                    let s = x.text.trim();
                    if !s.is_empty() {
                        impls.push(s.to_owned());
                    }
                }
            }
            let mut words: Vec<&str> = Vec::new();
            if ours.and_then(|o| o.attr("abstract")) == Some("true") {
                words.push("ABSTRACT");
            }
            if ours.and_then(|o| o.attr("final")) == Some("true") {
                words.push("FINAL");
            }
            for w in modifiers(iface) {
                if (w == "ABSTRACT" || w == "FINAL") && !words.contains(&w) {
                    words.push(w);
                }
            }
            let mut head_words: Vec<&str> = words;
            head_words.push(name);
            let ext_str = match ext {
                Some(e) => format!(" EXTENDS {e}"),
                None => String::new(),
            };
            let impl_str = if impls.is_empty() {
                String::new()
            } else {
                format!(" IMPLEMENTS {}", impls.join(", "))
            };
            let head = format!("FUNCTION_BLOCK {}{ext_str}{impl_str}", head_words.join(" "));

            let mut members = Vec::new();
            for m in add_data_of(Some(pou), &stem, "method") {
                if m.name == "method" {
                    let t = oip_text(m, "METHOD", &mut notes, &where_str)?;
                    if !t.is_empty() {
                        members.push(t);
                    }
                }
            }
            for m in add_data_of(Some(pou), OTHER_XML, "method") {
                let t = method_text(m, &mut notes, &where_str, false)?;
                if !t.is_empty() {
                    members.push(t);
                }
            }
            for p in add_data_of(Some(pou), OTHER_XML, "property") {
                let t = property_note(p, &mut notes, &where_str);
                if !t.is_empty() {
                    members.push(t);
                }
            }

            let mut parts = vec![head];
            parts.extend(sections);
            parts.extend(members);
            if !body.is_empty() {
                parts.push(body);
            }
            parts.push("END_FUNCTION_BLOCK".to_owned());
            blocks.push(parts.join("\n"));
        } else {
            notes.add(
                format!("POU '{name}' has an unrecognised pouType '{pou_type}', and was left out."),
                false,
            );
        }
    }

    // 4. Program body or CONFIGURATION
    if controller {
        if let Some(cfg) = config {
            blocks.push(configuration_text(cfg, &resources, &mut notes)?);
        } else {
            notes.add(
                format!(
                    "{} PROGRAMs were declared and no configuration says which task runs each. They were loaded as written; add a CONFIGURATION before running them.",
                    programs.len()
                ),
                false,
            );
        }
    } else if let Some(m) = main {
        let body = body_text(m, &mut notes);
        let sections = var_sections(
            m.kid("interface"),
            &mut notes,
            &format!("PROGRAM '{}'", m.attr("name").unwrap_or("")),
            false,
        )?;
        let mut parts = sections;
        if let Some(ref b) = body
            && !b.is_empty()
        {
            parts.push(b.clone());
        }
        let text = parts.join("\n");
        if body.is_some() && !text.is_empty() {
            blocks.push(text);
        }
    } else {
        notes.add(
            "No PROGRAM was declared in this file, so there is no program body - only the definitions were imported.".to_owned(),
            false,
        );
    }

    // Check unknown project-level addData
    let iface_oip = format!("{stem}interface");
    let decl_oip = format!("{stem}declaration");
    let iface_other = format!("{OTHER_XML}interface");
    if project.kid("addData").is_some_and(|ad| {
        ad.kids("data").any(|d| {
            let n = d.attr("name").unwrap_or("");
            n != iface_oip && n != decl_oip && n != iface_other
        })
    }) {
        notes.add(
            "The file carries vendor addData sections. Those hold toolchain-specific settings with no portable meaning, and were ignored.".to_owned(),
            false,
        );
    }

    let source = blocks
        .into_iter()
        .map(|b| b.trim().to_owned())
        .filter(|b| !b.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");

    Ok(ImportResult {
        source: format!("{source}\n"),
        notes: notes.list,
        feedback_orders: notes.feedback_orders,
        scan_ms,
    })
}
