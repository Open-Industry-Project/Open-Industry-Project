//! Minimal XML reader shared by COLLADA, URDF, SRDF, xacro, and `core/xml.ts`.
use crate::json::JsonVal;

#[derive(Clone, Debug)]
pub struct XmlNode {
    pub name: String,
    pub prefix: Option<String>,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<XmlNode>,
    pub text: String,
}

impl XmlNode {
    pub fn new(name: impl Into<String>, prefix: Option<String>) -> Self {
        Self {
            name: name.into(),
            prefix,
            attrs: Vec::new(),
            children: Vec::new(),
            text: String::new(),
        }
    }

    pub fn attr(&self, key: &str) -> Option<&str> {
        // Last attribute with the same local name wins, matching JS object assignment.
        self.attrs
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    pub fn set_attr(&mut self, key: String, val: String) {
        if let Some(existing) = self.attrs.iter_mut().find(|(k, _)| k == &key) {
            existing.1 = val;
        } else {
            self.attrs.push((key, val));
        }
    }

    pub fn kid(&self, name: &str) -> Option<&XmlNode> {
        self.children.iter().find(|c| c.name == name)
    }

    pub fn kids<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a XmlNode> {
        self.children.iter().filter(move |c| c.name == name)
    }
}

pub fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&'
            && let Some(rel_semi) = s[i + 1..].find(';')
        {
            let body = &s[i + 1..i + 1 + rel_semi];
            let decoded = if let Some(hex) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
                if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
                } else {
                    None
                }
            } else if let Some(dec) = body.strip_prefix('#') {
                if !dec.is_empty() && dec.bytes().all(|b| b.is_ascii_digit()) {
                    dec.parse::<u32>().ok().and_then(char::from_u32)
                } else {
                    None
                }
            } else {
                match body {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    _ => None,
                }
            };
            if let Some(ch) = decoded {
                out.push(ch);
                i += rel_semi + 2;
                continue;
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn find_tag_end(src: &str, from: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut quote = 0u8;
    let mut i = from + 1;
    while i < bytes.len() {
        let ch = bytes[i];
        if quote != 0 {
            if ch == quote {
                quote = 0;
            }
        } else if ch == b'"' || ch == b'\'' {
            quote = ch;
        } else if ch == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn local_name(qname: &str) -> &str {
    match qname.find(':') {
        Some(idx) => &qname[idx + 1..],
        None => qname,
    }
}

fn read_attrs(s: &str) -> Vec<(String, String)> {
    let mut attrs: Vec<(String, String)> = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let key = local_name(&s[name_start..i]).to_string();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'"' && bytes[i] != b'\'') {
            continue;
        }
        let q = bytes[i];
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != q {
            i += 1;
        }
        let val = decode_entities(&s[val_start..i]);
        if i < bytes.len() {
            i += 1;
        }
        if let Some(existing) = attrs.iter_mut().find(|(k, _)| k == &key) {
            existing.1 = val;
        } else {
            attrs.push((key, val));
        }
    }
    attrs
}

pub fn parse_xml(src: &str, what: &str) -> Result<XmlNode, String> {
    let mut stack = vec![XmlNode::new("#document", None)];
    let mut i = 0usize;

    while i < src.len() {
        let Some(rel_lt) = src[i..].find('<') else {
            break;
        };
        let lt = i + rel_lt;
        if lt > i {
            let chunk = decode_entities(&src[i..lt]);
            stack.last_mut().unwrap().text.push_str(&chunk);
        }
        let rest = &src[lt..];
        if rest.starts_with("<!--") {
            i = match src[lt + 4..].find("-->") {
                Some(rel) => lt + 4 + rel + 3,
                None => src.len(),
            };
            continue;
        }
        if rest.starts_with("<![CDATA[") {
            let (end_content, next_i) = match src[lt + 9..].find("]]>") {
                Some(rel) => (lt + 9 + rel, lt + 9 + rel + 3),
                None => (src.len(), src.len()),
            };
            stack
                .last_mut()
                .unwrap()
                .text
                .push_str(&src[lt + 9..end_content]);
            i = next_i;
            continue;
        }
        if rest.starts_with("<?") || rest.starts_with("<!") {
            i = match src[lt..].find('>') {
                Some(rel) => lt + rel + 1,
                None => src.len(),
            };
            continue;
        }
        if rest.starts_with("</") {
            let Some(rel_end) = src[lt..].find('>') else {
                return Err(format!("{what}: unterminated closing tag"));
            };
            if stack.len() > 1 {
                let done = stack.pop().unwrap();
                stack.last_mut().unwrap().children.push(done);
            }
            i = lt + rel_end + 1;
            continue;
        }

        let Some(end) = find_tag_end(src, lt) else {
            return Err(format!("{what}: unterminated tag"));
        };
        let raw = &src[lt + 1..end];
        let self_closing = raw.ends_with('/');
        let inner = if self_closing {
            &raw[..raw.len() - 1]
        } else {
            raw
        };
        let trimmed = inner.trim_start();
        let name_end = trimmed
            .find(|c: char| c.is_whitespace() || c == '/' || c == '>')
            .unwrap_or(trimmed.len());
        if name_end == 0 {
            return Err(format!("{what}: tag with no name"));
        }
        let qname = &trimmed[..name_end];
        let colon = qname.find(':');
        let prefix = match colon {
            Some(c) if c > 0 => Some(qname[..c].to_string()),
            _ => None,
        };
        let mut node = XmlNode::new(local_name(qname), prefix);
        node.attrs = read_attrs(&trimmed[name_end..]);
        if self_closing {
            stack.last_mut().unwrap().children.push(node);
        } else {
            stack.push(node);
        }
        i = end + 1;
    }

    while stack.len() > 1 {
        let done = stack.pop().unwrap();
        stack.last_mut().unwrap().children.push(done);
    }

    stack
        .into_iter()
        .next()
        .unwrap()
        .children
        .into_iter()
        .find(|c| !c.name.starts_with('#'))
        .ok_or_else(|| format!("{what}: no root element - is this an XML file?"))
}

pub fn xml_to_json(node: &XmlNode) -> JsonVal {
    let mut entries = Vec::with_capacity(5);
    entries.push(("name".to_string(), JsonVal::Str(node.name.clone())));
    if let Some(p) = &node.prefix {
        entries.push(("prefix".to_string(), JsonVal::Str(p.clone())));
    }
    let attrs = node
        .attrs
        .iter()
        .map(|(k, v)| (k.clone(), JsonVal::Str(v.clone())))
        .collect();
    entries.push(("attrs".to_string(), JsonVal::Obj(attrs)));
    entries.push((
        "children".to_string(),
        JsonVal::Arr(node.children.iter().map(xml_to_json).collect()),
    ));
    entries.push(("text".to_string(), JsonVal::Str(node.text.clone())));
    JsonVal::Obj(entries)
}

pub fn xml_from_json(v: &JsonVal) -> Option<XmlNode> {
    let name = v.get("name")?.as_str()?.to_string();
    let prefix = v.get("prefix").and_then(|p| p.as_str()).map(str::to_string);
    let mut node = XmlNode::new(name, prefix);
    if let Some(attrs) = v.get("attrs").and_then(|a| a.as_obj()) {
        for (k, val) in attrs {
            if let Some(s) = val.as_str() {
                node.attrs.push((k.clone(), s.to_string()));
            }
        }
    }
    if let Some(children) = v.get("children").and_then(|c| c.as_arr()) {
        for child in children {
            if let Some(c) = xml_from_json(child) {
                node.children.push(c);
            }
        }
    }
    if let Some(t) = v.get("text").and_then(|t| t.as_str()) {
        node.text = t.to_string();
    }
    Some(node)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_namespaces_entities_and_cdata() {
        let doc = parse_xml(
            r#"<?xml version="1.0"?><!-- comment --><xacro:robot name="a&amp;b"><link name='x'><![CDATA[<raw>&amp;]]></link></xacro:robot>"#,
            "XML",
        )
        .unwrap();
        assert_eq!(doc.name, "robot");
        assert_eq!(doc.prefix.as_deref(), Some("xacro"));
        assert_eq!(doc.attr("name"), Some("a&b"));
        assert_eq!(doc.children[0].text, "<raw>&amp;");
    }
}
