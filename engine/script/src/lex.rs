use super::{Error, Result, code, limits};
use std::collections::BTreeSet;

#[derive(Clone, Copy)]
pub(super) struct Token<'a> {
    pub text: &'a str,
    pub offset: usize,
}

impl Token<'_> {
    pub fn error(self, code: &'static str, message: impl Into<String>) -> Error {
        Error {
            code,
            offset: self.offset,
            message: message.into(),
        }
    }

    pub fn is_name(self) -> bool {
        self.text
            .starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
    }

    pub fn number(self) -> Result<f64> {
        self.text
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .ok_or_else(|| self.error(code::INVALID_VALUE, "Expected a finite number"))
    }

    pub fn string(self) -> Result<String> {
        serde_json::from_str(self.text)
            .map_err(|_| self.error(code::SYNTAX, "Expected a double-quoted string"))
    }
}

// These names can reach JavaScript records as keys.
pub(super) const RESERVED: &[&str] = &[
    "__proto__",
    "constructor",
    "toString",
    "toLocaleString",
    "valueOf",
    "hasOwnProperty",
    "propertyIsEnumerable",
    "isPrototypeOf",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
];

pub(super) fn lex(source: &str) -> Result<Vec<Token<'_>>> {
    if source.len() > limits::SOURCE_BYTES {
        return Err(Error {
            code: code::LIMIT,
            offset: 0,
            message: "OIP Script exceeds 4 MiB".into(),
        });
    }
    let mut tokens = Vec::new();
    let bytes = source.as_bytes();
    let mut i = 0;
    while let Some(&c) = bytes.get(i) {
        let offset = i;
        let token = Token { text: "", offset };
        i += 1;
        match c {
            b if b.is_ascii_whitespace() => continue,
            b'/' if bytes.get(i) == Some(&b'/') => {
                while i < bytes.len() && !matches!(bytes[i], b'\r' | b'\n') {
                    i += 1;
                }
                continue;
            }
            b'/' if bytes.get(i) == Some(&b'*') => {
                return Err(token.error(code::SYNTAX, "Unexpected '/*'. A comment starts with //"));
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => {
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
            }
            b'.' if bytes.get(i) == Some(&b'.') => i += 1,
            b'.' if !bytes.get(i).is_some_and(u8::is_ascii_digit) => {}
            b'0'..=b'9' | b'.' => {
                while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                    i += 1;
                }
                if c != b'.' && bytes.get(i) == Some(&b'.') && bytes.get(i + 1) != Some(&b'.') {
                    i += 1;
                    while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                        i += 1;
                    }
                }
                if matches!(bytes.get(i), Some(b'e' | b'E')) {
                    i += 1;
                    if matches!(bytes.get(i), Some(b'+' | b'-')) {
                        i += 1;
                    }
                    while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                        i += 1;
                    }
                }
            }
            b'"' => loop {
                match bytes.get(i) {
                    Some(b'"') => {
                        i += 1;
                        break;
                    }
                    None | Some(b'\n' | b'\r') => {
                        return Err(token.error(code::SYNTAX, "Unterminated string"));
                    }
                    Some(b'\\') => i += 2,
                    _ => i += 1,
                }
            },
            b'=' | b'!' | b'<' | b'>' if bytes.get(i) == Some(&b'=') => i += 1,
            b'&' | b'|' if bytes.get(i) == Some(&c) => i += 1,
            b'-' if bytes.get(i) == Some(&b'>') => i += 1,
            b'[' | b']' | b'{' | b'}' | b'(' | b')' | b',' | b';' | b':' | b'?' | b'=' | b'!'
            | b'<' | b'>' | b'+' | b'-' | b'*' | b'/' => {}
            _ => {
                let c = source[offset..].chars().next().unwrap_or_default();
                let hint = match c {
                    '%' => ". Use mod(a, b) in draw",
                    '&' | '|' => ". Use && or ||",
                    '\'' => ". Put text in double quotes",
                    '#' => ". A comment starts with //",
                    '^' => ". Write x * x for a square",
                    _ => "",
                };
                return Err(token.error(code::SYNTAX, format!("Unexpected '{c}'{hint}")));
            }
        }
        if tokens.len() == limits::TOKENS {
            return Err(token.error(code::LIMIT, "OIP Script exceeds the token budget"));
        }
        tokens.push(Token {
            text: &source[offset..i],
            offset,
        });
    }
    tokens.push(Token {
        text: "",
        offset: i,
    });
    Ok(tokens)
}

/// A token slice always ends with a sentinel, either EOF or the statement's semicolon.
#[derive(Clone, Copy)]
pub(super) struct Tokens<'a>(pub &'a [Token<'a>]);

impl<'a> Tokens<'a> {
    pub fn peek(self) -> Token<'a> {
        self.0[0]
    }

    pub fn next(&mut self) -> Token<'a> {
        let t = self.peek();
        if self.0.len() > 1 {
            self.0 = &self.0[1..];
        }
        t
    }

    pub fn take(&mut self, text: &str) -> bool {
        if self.peek().text != text {
            return false;
        }
        self.next();
        true
    }

    pub fn expect(&mut self, text: &str) -> Result<()> {
        if !self.take(text) {
            return Err(self
                .peek()
                .error(code::SYNTAX, format!("Expected '{text}'")));
        }
        Ok(())
    }

    pub fn name(&mut self) -> Result<Token<'a>> {
        let t = self.next();
        if !t.is_name() {
            return Err(t.error(code::SYNTAX, format!("Expected a name, found '{}'", t.text)));
        }
        if RESERVED.contains(&t.text) || matches!(t.text, "true" | "false") {
            return Err(t.error(code::RESERVED_NAME, format!("Reserved name '{}'", t.text)));
        }
        Ok(t)
    }

    /// The length that ends an array or its type, as in [0; 4].
    pub fn length(&mut self) -> Result<(Token<'a>, usize)> {
        let at = self.next();
        let length = at.text.parse().ok().filter(|_| self.take("]"));
        let message = "The length of an array must be one whole number before ], as in [0; 4]";
        let length = length.ok_or_else(|| at.error(code::INVALID_VALUE, message))?;
        Ok((at, length))
    }

    pub fn signed_number(&mut self) -> Result<f64> {
        let sign = if self.take("-") { -1. } else { 1. };
        Ok(sign * self.next().number()?)
    }

    /// The items between brackets. A comma can follow the last one.
    pub fn list(&mut self, mut item: impl FnMut(&mut Self) -> Result<()>) -> Result<()> {
        self.expect("[")?;
        while !self.take("]") {
            item(self)?;
            if !self.take(",") {
                return self.expect("]");
            }
        }
        Ok(())
    }

    // Retain the closing brace as a sentinel when a loop or function is expanded.
    pub fn block(&mut self) -> Result<Self> {
        self.expect("{")?;
        let start = self.0;
        let mut depth = 0;
        loop {
            let at = self.next();
            match at.text {
                "" => return Err(at.error(code::SYNTAX, "Expected '}'")),
                "{" => depth += 1,
                "}" if depth == 0 => return Ok(Self(&start[..start.len() - self.0.len()])),
                "}" => depth -= 1,
                _ => {}
            }
        }
    }

    pub fn body(&mut self) -> Result<Self> {
        let start = self.0;
        let mut depth = 0usize;
        loop {
            let t = self.next();
            match t.text {
                "{" | "[" => depth += 1,
                "}" | "]" if depth > 0 => depth -= 1,
                "" | "}" => return Err(t.error(code::SYNTAX, "Expected ';'")),
                ";" if depth == 0 => return Ok(Self(&start[..start.len() - self.0.len()])),
                _ => {}
            }
        }
    }
}

// Step over the fields and indexes after a name, or to the first index unless `whole`. Report whether there is an
// index.
fn skip_path(t: &mut Tokens, whole: bool) -> bool {
    let mut indexed = false;
    let mut depth = 0;
    while t.0.len() > 1 {
        match t.peek().text {
            "[" if !whole => return true,
            "[" => {
                indexed = true;
                depth += 1;
            }
            "]" if depth > 0 => depth -= 1,
            "." if depth == 0 => {
                t.next();
            }
            _ if depth == 0 => break,
            _ => {}
        }
        t.next();
    }
    indexed
}

/// Whether `=` follows the fields and indexes after a name.
pub(super) fn assigns(mut rest: Tokens) -> bool {
    skip_path(&mut rest, true);
    rest.peek().text == "="
}

/// Names that a statement assigns, and names that an index follows.
pub(super) fn uses<'a>(body: Tokens<'a>) -> (BTreeSet<&'a str>, BTreeSet<&'a str>) {
    let (mut assigned, mut indexed) = (BTreeSet::new(), BTreeSet::new());
    let mut before = ";";
    for (i, name) in body.0.iter().enumerate() {
        if name.is_name() && before != "." {
            let mut rest = Tokens(&body.0[i + 1..]);
            // Only the first name of a statement can be assigned.
            let first = matches!(before, ";" | "{" | "}");
            if skip_path(&mut rest, first) {
                indexed.insert(name.text);
            }
            if first && rest.peek().text == "=" {
                assigned.insert(name.text);
            }
        }
        before = name.text;
    }
    (assigned, indexed)
}
