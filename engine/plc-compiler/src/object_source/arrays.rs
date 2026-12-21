//! References have no scalar watch entry. Give each fixed array slot a
//! separate local binding so copying a reference copies its selected target.
use super::*;

fn decimal(s: &str) -> Option<usize> {
    if !s.as_bytes().iter().all(u8::is_ascii_digit) {
        return None;
    }
    s.parse().ok()
}

impl Tokens {
    pub(super) fn reference_array(self) -> Option<Self> {
        let Some(array) = self.keys.iter().position(|k| k == "ARRAY") else {
            return Some(self);
        };
        if self.keys.iter().any(|s| s.starts_with("OIP_OBJ_ELEMENT_")) {
            return None;
        }
        let start = array.checked_sub(2)?;
        if self.kinds[start] != lexer::IDENT
            || !matches!(self.key(start.checked_sub(1)?), "VAR" | ";")
            || self.key(start + 1) != ":"
            || self.key(array + 1) != "["
            || self.key(array + 3) != ".."
            || self.key(array + 5) != "]"
            || self.key(array + 6) != "OF"
        {
            return None;
        }
        let first = decimal(self.key(array + 2))?;
        let last = decimal(self.key(array + 4))?;
        if last.checked_sub(first)? > 63 {
            return None;
        }
        let mut end = array + 7;
        let ref_type = self.take(&mut end, "REF_TO");
        if !ref_type
            && !self
                .keys
                .windows(2)
                .any(|pair| pair[0] == "INTERFACE" && pair[1] == self.key(end))
        {
            return None;
        }
        end += 1;
        self.require(&mut end, ";")?;
        let ty = self.text[array + 7..end - 1].join(" ");
        let name = self.key(start);
        let item = |n: usize| format!("OIP_OBJ_ELEMENT_{n}");
        let mut result = self.text[..start].join(" ");
        result.push(' ');
        for n in first..=last {
            result.push_str(&format!("{} : {ty}; ", item(n)));
        }
        let mut i = end;
        let mut counter = None;
        let mut value = 0;
        let mut stop = 0;
        let mut body = 0;
        while i + 1 < self.text.len() {
            if result.len() > MAX_DOCUMENT {
                return None;
            }
            match self.key(i) {
                "FOR" => {
                    if counter.is_some()
                        || self.kinds[i + 1] != lexer::IDENT
                        || self.key(i + 2) != ":="
                        || self.key(i + 4) != "TO"
                        || self.key(i + 6) != "DO"
                    {
                        return None;
                    }
                    if !self
                        .keys
                        .windows(3)
                        .any(|w| w[0] == self.key(i + 1) && w[1] == ":" && w[2] == "INT")
                    {
                        return None;
                    }
                    value = decimal(self.key(i + 3))?;
                    stop = decimal(self.key(i + 5))?;
                    if stop.checked_sub(value)? > 63 || stop > 32766 {
                        return None;
                    }
                    counter = Some(self.key(i + 1));
                    result.push_str(&format!("{} := {value}; ", self.text[i + 1]));
                    i += 7;
                    body = i;
                }
                "END_FOR" => {
                    let index = counter?;
                    value += 1;
                    result.push_str(&format!("{index} := {value}; "));
                    if value <= stop {
                        i = body;
                    } else {
                        counter = None;
                        i += 1;
                    }
                }
                "CONTINUE" | "EXIT" => return None,
                key if Some(key) == counter
                    && (self.key(i + 1) == ":=" || self.key(i - 1) == "=>") =>
                {
                    return None;
                }
                key if key == name => {
                    if self.key(i + 1) != "[" || self.key(i + 3) != "]" {
                        return None;
                    }
                    let at = if Some(self.key(i + 2)) == counter {
                        value
                    } else {
                        decimal(self.key(i + 2))?
                    };
                    if !(first..=last).contains(&at) {
                        return None;
                    }
                    result.push_str(&item(at));
                    result.push(' ');
                    i += 4;
                }
                _ => {
                    result.push_str(&self.text[i]);
                    result.push(' ');
                    i += 1;
                }
            }
        }
        if counter.is_some() || result.len() > MAX_DOCUMENT {
            return None;
        }
        Self::read(&result)
    }
}
