//! Minimal zero-dependency XML reader and writer for PLCopen TC6 interchange.
//! Handles namespace prefixes, comments, CDATA, self-closing tags, both quote
//! styles, and named plus numeric character entities.

#[derive(Debug, Clone)]
pub struct XmlNode {
    pub name: String,
    pub prefix: Option<String>,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<XmlNode>,
    pub text: String,
}

impl XmlNode {
    pub fn attr(&self, key: &str) -> Option<&str> {
        // Last value wins when an attribute repeats (matches JS object assignment).
        self.attrs
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    pub fn set_attr(&mut self, key: String, value: String) {
        if let Some((_, v)) = self.attrs.iter_mut().find(|(k, _)| k == &key) {
            *v = value;
        } else {
            self.attrs.push((key, value));
        }
    }

    pub fn kids<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a XmlNode> + 'a {
        self.children.iter().filter(move |c| c.name == name)
    }

    pub fn kid(&self, name: &str) -> Option<&XmlNode> {
        self.children.iter().find(|c| c.name == name)
    }

    pub fn at(&self, path: &[&str]) -> Option<&XmlNode> {
        let mut cur = self;
        for &seg in path {
            cur = cur.kid(seg)?;
        }
        Some(cur)
    }

    pub fn deep_text(&self) -> String {
        let mut out = String::new();
        self.append_deep_text(&mut out);
        out
    }

    fn append_deep_text(&self, out: &mut String) {
        out.push_str(&self.text);
        for c in &self.children {
            c.append_deep_text(out);
        }
    }

    pub fn deep_text_lines(&self) -> String {
        let mut out = self.text.clone();
        for (i, c) in self.children.iter().enumerate() {
            if i > 0 {
                out.push('\n');
            }
            out.push_str(&c.deep_text_lines());
        }
        out
    }
}

pub fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_owned();
    }
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&'
            && let Some(rel) = s[i + 1..].find(';')
        {
            let body = &s[i + 1..i + 1 + rel];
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
                i = i + 2 + rel;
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
    let mut quote: u8 = 0;
    let mut i = from + 1;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn local_name(qname: &str) -> &str {
    match qname.find(':') {
        Some(c) => &qname[c + 1..],
        None => qname,
    }
}

fn read_attrs(s: &str) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    let bytes = s.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    while i < n {
        while i < n && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= n {
            break;
        }
        let name_start = i;
        while i < n
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let raw_name = &s[name_start..i];
        if raw_name.is_empty() {
            i += 1;
            continue;
        }
        while i < n && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= n || bytes[i] != b'=' {
            continue;
        }
        i += 1; // '='
        while i < n && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= n || (bytes[i] != b'"' && bytes[i] != b'\'') {
            continue;
        }
        let q = bytes[i];
        i += 1;
        let val_start = i;
        while i < n && bytes[i] != q {
            i += 1;
        }
        if i >= n {
            break;
        }
        let val = decode_entities(&s[val_start..i]);
        i += 1; // closing quote
        attrs.push((local_name(raw_name).to_owned(), val));
    }
    attrs
}

pub fn parse_xml(src: &str, what: &str) -> Result<XmlNode, String> {
    let mut stack: Vec<XmlNode> = vec![XmlNode {
        name: "#document".to_owned(),
        prefix: None,
        attrs: Vec::new(),
        children: Vec::new(),
        text: String::new(),
    }];
    let mut i = 0;
    let n = src.len();

    while i < n {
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
                None => n,
            };
            continue;
        }
        if rest.starts_with("<![CDATA[") {
            let end = match src[lt + 9..].find("]]>") {
                Some(rel) => {
                    let e = lt + 9 + rel;
                    stack.last_mut().unwrap().text.push_str(&src[lt + 9..e]);
                    e + 3
                }
                None => {
                    stack.last_mut().unwrap().text.push_str(&src[lt + 9..]);
                    n
                }
            };
            i = end;
            continue;
        }
        if rest.starts_with("<?") || rest.starts_with("<!") {
            i = match src[lt..].find('>') {
                Some(rel) => lt + rel + 1,
                None => n,
            };
            continue;
        }
        if rest.starts_with("</") {
            let Some(rel) = src[lt..].find('>') else {
                return Err(format!("{what}: unterminated closing tag"));
            };
            if stack.len() > 1 {
                let done = stack.pop().unwrap();
                stack.last_mut().unwrap().children.push(done);
            }
            i = lt + rel + 1;
            continue;
        }

        let Some(end) = find_tag_end(src, lt) else {
            return Err(format!("{what}: unterminated tag"));
        };
        let raw = &src[lt + 1..end];
        let (inner, self_closing) = match raw.strip_suffix('/') {
            Some(s) => (s, true),
            None => (raw, false),
        };
        let trimmed = inner.trim_start();
        let name_len = trimmed
            .bytes()
            .take_while(|&b| !b.is_ascii_whitespace() && b != b'/' && b != b'>')
            .count();
        if name_len == 0 {
            return Err(format!("{what}: tag with no name"));
        }
        let qname = &trimmed[..name_len];
        let (prefix, name) = match qname.find(':') {
            Some(c) if c > 0 => (Some(qname[..c].to_owned()), qname[c + 1..].to_owned()),
            Some(c) => (None, qname[c + 1..].to_owned()),
            None => (None, qname.to_owned()),
        };
        let attrs = read_attrs(&trimmed[name_len..]);
        let node = XmlNode {
            name,
            prefix,
            attrs,
            children: Vec::new(),
            text: String::new(),
        };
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

    let root = stack.pop().unwrap();
    root.children
        .into_iter()
        .find(|c| !c.name.starts_with('#'))
        .ok_or_else(|| format!("{what}: no root element - is this an XML file?"))
}
