//! Bind the motion library to its caller's axes. An AXIS_REF owns one
//! kernel. Each library call borrows the same record for the whole call.
use crate::{incremental::MAX_DOCUMENT, lexer};
use std::collections::{HashMap, HashSet};

struct Text {
    raw: Vec<String>,
    keys: Vec<String>,
}
impl Text {
    fn read(source: &[u16], tokens: &[u32]) -> Option<Self> {
        let raw = tokens
            .as_chunks::<{ lexer::STRIDE }>()
            .0
            .iter()
            .map(|r| String::from_utf16(&source[r[1] as usize..r[2] as usize]).ok())
            .collect::<Option<Vec<_>>>()?;
        let keys = raw.iter().map(|s| s.to_ascii_uppercase()).collect();
        Some(Self { raw, keys })
    }
    fn at(&self, i: usize) -> &str {
        self.keys.get(i).map_or("", String::as_str)
    }
    fn find(&self, i: usize, s: &str) -> Option<usize> {
        self.keys
            .get(i..)?
            .iter()
            .position(|w| w == s)
            .map(|n| n + i)
    }
}
struct Field {
    name: String,
    ty: String,
    enumeration: Option<(String, String)>,
    default: String,
    direction: String,
}
struct Template {
    fields: Vec<Field>,
    body: std::ops::Range<usize>,
}
struct Library {
    text: Text,
    enums: HashMap<String, HashMap<String, String>>,
    blocks: HashMap<String, Template>,
}

impl Library {
    fn load() -> Option<Self> {
        let src: Vec<_> = include_str!("motion.st").encode_utf16().collect();
        let mut tokens = Vec::new();
        lexer::lex(&src, &mut tokens);
        let text = Text::read(&src, &tokens)?;
        let mut enums = HashMap::<String, HashMap<String, String>>::new();
        let mut first = HashMap::new();
        let mut blocks = HashMap::new();
        let mut i = 0;
        while i + 1 < text.keys.len() {
            let name = text.at(i + 1).to_owned();
            if text.at(i) == "FUNCTION" {
                i = text.find(i, "END_FUNCTION")? + 1;
                continue;
            }
            if text.at(i) == "TYPE" && text.at(i + 3) == "(" {
                i += 4;
                let mut map = HashMap::new();
                loop {
                    let member = text.at(i).to_owned();
                    if text.at(i + 1) != ":=" {
                        return None;
                    }
                    i += 2;
                    let start = i;
                    while i < text.keys.len() && !matches!(text.at(i), "," | ")") {
                        i += 1;
                    }
                    let value = text.keys.get(start..i)?.join("");
                    if map.is_empty() {
                        first.insert(name.clone(), value.clone());
                    }
                    map.insert(member, value);
                    if text.at(i) == ")" {
                        break;
                    }
                    i += 1;
                }
                enums.insert(name, map);
                i = text.find(i, "END_TYPE")? + 1;
                continue;
            }
            let axis = text.at(i) == "TYPE";
            let mut fields = vec![];
            i += if axis { 3 } else { 2 };
            while matches!(
                text.at(i),
                "STRUCT" | "VAR" | "VAR_IN_OUT" | "VAR_INPUT" | "VAR_OUTPUT"
            ) {
                let direction = text.keys[i].clone();
                i += 1;
                while !matches!(text.at(i), "END_VAR" | "END_STRUCT") {
                    let end = text.find(i, ";")?;
                    if text.at(i + 1) != ":" {
                        return None;
                    }
                    let ty = text.at(i + 2).to_string();
                    if direction != "VAR_IN_OUT" {
                        let en = enums.get(&ty);
                        let default = if text.at(i + 3) != ":=" {
                            String::new()
                        } else if let Some(values) = en {
                            format!(" := {}", values.get(text.at(i + 6))?)
                        } else {
                            format!(" := {}", text.keys.get(i + 4..end)?.join(" "))
                        };
                        fields.push(Field {
                            name: text.raw[i].clone(),
                            direction: direction.clone(),
                            enumeration: first.get(&ty).map(|value| (ty.clone(), value.clone())),
                            ty: if en.is_some() { "INT".into() } else { ty },
                            default,
                        });
                    }
                    i = end + 1;
                }
                i += 1;
            }
            let end = text.find(
                i,
                if axis {
                    "END_TYPE"
                } else {
                    "END_FUNCTION_BLOCK"
                },
            )?;
            blocks.insert(
                name,
                Template {
                    fields,
                    body: i..end,
                },
            );
            i = end + 1;
        }
        Some(Self {
            text,
            enums,
            blocks,
        })
    }

    fn member<'a>(&'a self, d: &Text, i: usize) -> Option<&'a str> {
        if d.at(i + 1) != "." {
            return None;
        }
        self.enums
            .get(d.at(i))?
            .get(d.at(i + 2))
            .map(String::as_str)
    }
}
struct Instance<'a> {
    block: &'a Template,
    slots: HashMap<String, String>,
    axis: bool,
}
impl Instance<'_> {
    fn slot(&self, key: &str, dir: &str) -> Option<&str> {
        if !self.axis
            && !self
                .block
                .fields
                .iter()
                .any(|f| f.direction == dir && f.name.eq_ignore_ascii_case(key))
        {
            return None;
        }
        self.slots.get(key).map(String::as_str)
    }
}
struct Expand<'a> {
    library: &'a Library,
    d: &'a Text,
    instances: HashMap<String, Instance<'a>>,
    names: Vec<String>,
    code: String,
}
impl<'a> Expand<'a> {
    fn declaration(&mut self, i: usize, ty: &str) -> Option<()> {
        let block = self.library.blocks.get(ty)?;
        let mut slots = HashMap::new();
        for field in &block.fields {
            let kind = if field.enumeration.is_some() {
                "ENUM"
            } else {
                "DATA"
            };
            let slot = format!("OIP_{kind}_{}", self.names.len());
            let mut path = format!("{}.{}", self.d.raw[i], field.name);
            if let Some((name, initial)) = &field.enumeration {
                path.push_str(&format!(":{name}:{initial}"));
            }
            if ty != "AXIS_REF" {
                let mode = match field.direction.as_str() {
                    "VAR_INPUT" => "in",
                    "VAR_OUTPUT" => "out",
                    _ => "local",
                };
                path.push_str(&format!(":!{ty}:{mode}"));
            }
            self.names.push(path);
            slots.insert(field.name.to_ascii_uppercase(), slot.clone());
            let raw = if field.ty == "AXIS_KERNEL" {
                "OIP_FN_AXIS_KERNEL"
            } else {
                &field.ty
            };
            self.code
                .push_str(&format!("{slot} : {raw}{} ; ", field.default));
        }
        let instance = Instance {
            block,
            slots,
            axis: ty == "AXIS_REF",
        };
        self.instances
            .insert(self.d.keys[i].clone(), instance)
            .is_none()
            .then_some(())
    }
    fn expression(&mut self, mut i: usize, end: usize) -> Option<()> {
        while i < end {
            let word = if let Some(value) = self.library.member(self.d, i) {
                i += 2;
                value
            } else if let Some(instance) = self.instances.get(self.d.at(i)) {
                if self.d.at(i + 1) != "." {
                    return None;
                }
                i += 2;
                instance.slot(self.d.at(i), "VAR_OUTPUT")?
            } else {
                self.d.raw.get(i)?
            };
            self.code.push_str(word);
            self.code.push(' ');
            i += 1;
        }
        (i == end).then_some(())
    }

    fn invoke(&mut self, at: usize) -> Option<usize> {
        let d = self.d;
        let mut bound = HashSet::new();
        let mut axis = None;
        let mut outputs = Vec::new();
        let mut i = at + 2;
        while d.at(i) != ")" {
            let formal = d.at(i);
            let op = d.at(i + 1);
            if !bound.insert(formal) || !matches!(op, ":=" | "=>") {
                return None;
            }
            i += 2;
            let start = i;
            let mut depth = 0usize;
            while i < d.keys.len() {
                match d.at(i) {
                    "," | ")" if depth == 0 => break,
                    "(" => depth += 1,
                    ")" => depth -= 1,
                    _ => (),
                }
                i += 1;
            }
            if start == i {
                return None;
            }
            if formal == "AXIS" {
                if op != ":=" || start + 1 != i {
                    return None;
                }
                axis = Some(d.at(start));
            } else if op == ":=" {
                let slot = self.instances.get(d.at(at))?.slot(formal, "VAR_INPUT")?;
                self.code.push_str(slot);
                self.code.push_str(" := ");
                self.expression(start, i)?;
                self.code.push_str("; ");
            } else {
                if start + 1 != i {
                    return None;
                }
                outputs.push((formal, start));
            }
            if d.at(i) == "," {
                i += 1;
            }
        }
        let actual = self.instances.get(axis?)?;
        let fb = self.instances.get(d.at(at))?;
        if !actual.axis || fb.axis || d.at(i + 1) != ";" {
            return None;
        }
        let lib = &self.library.text;
        let mut k = fb.block.body.start;
        while k < fb.block.body.end {
            let key = lib.at(k);
            let token = if key == "AXIS" && lib.at(k + 1) == "." {
                k += 2;
                actual.slots.get(lib.at(k))?.as_str()
            } else if key == "AXIS_LIBSTATE" && lib.at(k + 1) == "(" {
                // The kernel's state code is the value of AXIS_STATE.
                ""
            } else if let Some(value) = self.library.member(lib, k) {
                k += 2;
                value
            } else if lib.at(k - 1) != "."
                && !(lib.at(k + 1) == ":=" && matches!(lib.at(k - 1), "," | "("))
            {
                fb.slots.get(key).unwrap_or(&lib.raw[k]).as_str()
            } else {
                lib.raw[k].as_str()
            };
            self.code.push_str(token);
            self.code.push(' ');
            k += 1;
        }
        for (pin, place) in outputs {
            self.code.push_str(&format!(
                "{} := {} ; ",
                d.raw[place],
                fb.slot(pin, "VAR_OUTPUT")?
            ));
        }
        Some(i + 2)
    }
    fn run(mut self) -> Option<(Vec<u16>, Vec<String>)> {
        let d = self.d;
        let mut i = 0;
        let mut local = false;
        let mut seen = false;
        while i + 1 < d.keys.len() {
            if self.code.len() > MAX_DOCUMENT {
                return None;
            }
            match d.at(i) {
                "VAR" => local = true,
                "END_VAR" => local = false,
                "PROGRAM" if !seen => seen = true,
                "PROGRAM" | "FUNCTION_BLOCK" | "FUNCTION" | "CLASS" | "CONFIGURATION" | "TYPE" => {
                    return None;
                }
                _ => (),
            }
            if local && d.at(i + 1) == ":" && self.library.blocks.contains_key(d.at(i + 2)) {
                if d.at(i + 3) != ";" || !matches!(d.at(i.wrapping_sub(1)), "VAR" | ";") {
                    return None;
                }
                self.declaration(i, d.at(i + 2))?;
                i += 4;
            } else if self.instances.contains_key(d.at(i)) && d.at(i + 1) == "(" {
                i = self.invoke(i)?;
            } else if self.instances.contains_key(d.at(i)) || self.library.member(d, i).is_some() {
                if d.at(i + 3) == ":=" && self.instances.get(d.at(i)).is_none_or(|v| !v.axis) {
                    return None;
                }
                self.expression(i, i + 3)?;
                i += 3;
            } else {
                self.code.push_str(&d.raw[i]);
                self.code.push(' ');
                i += 1;
            }
        }
        if self.names.is_empty() || self.code.len() > MAX_DOCUMENT {
            return None;
        }
        Some((self.code.encode_utf16().collect(), self.names))
    }
}

pub(super) fn expand(source: &[u16], tokens: &[u32]) -> Option<(Vec<u16>, Vec<String>)> {
    let d = Text::read(source, tokens)?;
    if d.keys.iter().any(|key| {
        key.starts_with("OIP_DATA_") || key.starts_with("OIP_ENUM_") || key == "AXIS_KERNEL"
    }) {
        return None;
    }
    let library = Library::load()?;
    Expand {
        library: &library,
        d: &d,
        instances: HashMap::new(),
        names: vec![],
        code: String::new(),
    }
    .run()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn motion_images() {
        let lib = Library::load().expect("motion library");
        for name in lib.blocks.keys().filter(|name| name.as_str() != "AXIS_REF") {
            let text = format!("VAR axis1:AXIS_REF; cmd:{name}; END_VAR cmd(Axis:=axis1);");
            let src: Vec<_> = text.encode_utf16().collect();
            let mut tokens = Vec::new();
            lexer::lex(&src, &mut tokens);
            let (expanded, _) = expand(&src, &tokens).unwrap();
            assert!(
                crate::Compiler::default().compile(&src).is_some(),
                "{name}: {}",
                String::from_utf16_lossy(&expanded)
            );
        }
    }
}
