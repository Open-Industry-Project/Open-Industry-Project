//! Which arguments a call can write to. A constant keeps its declared cell, so one bound to a
//! VAR_IN_OUT would be stored into by the block or function it is handed to.
use std::collections::HashMap;

pub(super) struct Declaration {
    pub(super) name: usize,
    /// The POU that holds it. None is a member of a structure.
    pub(super) owner: Option<usize>,
    /// The section keyword it stands in.
    pub(super) section: usize,
    ty: usize,
}

pub(super) struct Calls<'a> {
    words: &'a [String],
    pub(super) declarations: Vec<Declaration>,
    /// Whether each word stands in a section of declarations.
    pub(super) declaring: Vec<bool>,
    by_name: HashMap<&'a str, Vec<usize>>,
    /// The inputs of each POU in the order a positional call fills them, and whether each is a VAR_IN_OUT.
    pins: HashMap<&'a str, Vec<(&'a str, bool)>>,
    /// Types declared as another type or as an array of one.
    aliases: HashMap<&'a str, usize>,
    /// The POU around each word, or zero.
    owners: Vec<usize>,
}

impl<'a> Calls<'a> {
    pub(super) fn new(words: &'a [String]) -> Self {
        let mut calls = Self {
            words,
            declarations: vec![],
            declaring: vec![false; words.len()],
            by_name: HashMap::new(),
            pins: HashMap::new(),
            aliases: HashMap::new(),
            owners: vec![0; words.len()],
        };
        let mut owner = 0;
        let mut pou = "";
        let mut types = false;
        let mut i = 0;
        while i < words.len() {
            let key = words[i].as_str();
            let named = words
                .get(i + 1)
                .is_some_and(|w| !matches!(w.as_str(), ":" | "," | ":=" | ";" | "."));
            match key {
                "FUNCTION" | "FUNCTION_BLOCK" | "PROGRAM" if named => {
                    owner = i + 1;
                    // FINAL may be the name of the block or the word before it.
                    let sealed = words[i + 1] == "FINAL"
                        && words
                            .get(i + 2)
                            .is_some_and(|w| !w.starts_with("VAR") && !w.starts_with("END_"));
                    pou = &words[i + 1 + usize::from(sealed)];
                    calls.pins.entry(pou).or_default();
                }
                "END_FUNCTION" | "END_FUNCTION_BLOCK" | "END_PROGRAM" => (owner, pou) = (0, ""),
                "TYPE" if words.get(i + 2).is_some_and(|w| w == ":") => {
                    types = true;
                    calls.alias(i + 1);
                }
                "END_TYPE" => types = false,
                ";" if types && words.get(i + 2).is_some_and(|w| w == ":") => calls.alias(i + 1),
                "STRUCT" if types => {
                    i = calls.section(i + 1, "END_STRUCT", None, None);
                    continue;
                }
                "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP" | "VAR_GLOBAL"
                | "VAR_EXTERNAL"
                    if named =>
                {
                    let pins = match key {
                        "VAR_INPUT" => Some((pou, false)),
                        "VAR_IN_OUT" => Some((pou, true)),
                        _ => None,
                    };
                    let end = calls.section(i + 1, "END_VAR", Some(owner), pins);
                    calls.owners[i..end].fill(owner);
                    i = end;
                    continue;
                }
                _ => {}
            }
            calls.owners[i] = owner;
            i += 1;
        }
        calls
    }

    fn alias(&mut self, name: usize) {
        let words = self.words;
        if words
            .get(name + 2)
            .is_some_and(|w| w != "STRUCT" && w != "(")
        {
            self.aliases.insert(&words[name], name + 2);
        }
    }

    /// Read declarations up to `end` and answer the position of that word.
    fn section(
        &mut self,
        mut i: usize,
        end: &str,
        owner: Option<usize>,
        pins: Option<(&'a str, bool)>,
    ) -> usize {
        let words = self.words;
        let section = i - 1;
        let at = |i: usize| words.get(i).map_or(end, String::as_str);
        while matches!(at(i), "RETAIN" | "NON_RETAIN" | "PERSISTENT" | "CONSTANT")
            && !matches!(at(i + 1), ":" | "," | "AT")
        {
            i += 1;
        }
        while at(i) != end {
            let first = i;
            while at(i + 1) == "," && at(i + 2) != end {
                i += 2;
            }
            let last = i;
            while !matches!(at(i), ":" | ";") && at(i) != end {
                i += 1;
            }
            if at(i) == ":" {
                for name in (first..=last).step_by(2) {
                    self.by_name
                        .entry(&words[name])
                        .or_default()
                        .push(self.declarations.len());
                    self.declarations.push(Declaration {
                        name,
                        owner,
                        section,
                        ty: i + 1,
                    });
                    if let Some((pou, writes)) = pins {
                        self.pins
                            .entry(pou)
                            .or_default()
                            .push((&words[name], writes));
                    }
                }
            }
            while at(i) != ";" && at(i) != end {
                i += 1;
            }
            i += usize::from(at(i) == ";");
        }
        let i = i.min(words.len());
        self.declaring[section..i].fill(true);
        i
    }

    /// The pins of the POU a declared type names, through aliases and array elements.
    fn typed(&self, mut ty: usize) -> Option<&[(&'a str, bool)]> {
        for _ in 0..32 {
            if self.words.get(ty)? == "ARRAY" {
                ty += self.words[ty..].iter().position(|w| w == "OF")? + 1;
                continue;
            }
            while self.words.get(ty + 1).is_some_and(|w| w == ".") {
                ty += 2;
            }
            let name = self.words.get(ty)?.as_str();
            if let Some(pins) = self.pins.get(name) {
                return Some(pins);
            }
            ty = *self.aliases.get(name)?;
        }
        None
    }

    /// The VAR_IN_OUT that takes the reference whose root is the word at `root`.
    pub(super) fn written_by(&self, root: usize) -> Option<&'a str> {
        let word = |i: usize| self.words.get(i).map_or("", String::as_str);
        let mut end = path_end(self.words, root)?;
        let mut start = root;
        // Brackets around the whole argument leave it the same reference.
        while start > 1
            && word(start - 1) == "("
            && word(end) == ")"
            && matches!(word(start - 2), "(" | "," | ":=")
        {
            start -= 1;
            end += 1;
        }
        if !matches!(word(end), "," | ")") {
            return None;
        }
        let mut place = 0;
        let mut depth = 0;
        let mut open = start.checked_sub(1)?;
        loop {
            match word(open) {
                ")" | "]" => depth += 1,
                "(" if depth == 0 => break,
                "(" | "[" => depth -= 1,
                "," if depth == 0 => place += 1,
                ";" => return None,
                _ => {}
            }
            if depth < 0 {
                return None;
            }
            open = open.checked_sub(1)?;
        }
        let pin = match word(start - 1) {
            ":=" => Some(word(start.checked_sub(2)?)),
            "(" | "," => None,
            _ => return None,
        };
        let takes = |pins: &[(&'a str, bool)]| {
            let found = match pin {
                Some(name) => pins.iter().find(|p| p.0 == name),
                None => pins.get(place),
            };
            found.filter(|p| p.1).map(|p| p.0)
        };
        let mut callee = open.checked_sub(1)?;
        if word(callee) == "]" {
            let mut depth = 0;
            loop {
                match word(callee) {
                    "]" => depth += 1,
                    "[" => depth -= 1,
                    _ => {}
                }
                callee = callee.checked_sub(1)?;
                if depth == 0 {
                    break;
                }
            }
        }
        let found = self.by_name.get(word(callee));
        let member = callee > 0 && word(callee - 1) == ".";
        let mut candidates = found
            .into_iter()
            .flatten()
            .map(|&i| &self.declarations[i])
            .filter(|d| d.name != callee)
            .collect::<Vec<_>>();
        if !member {
            // The nearest declaration hides the others.
            for owner in [self.owners[root], 0] {
                if candidates.iter().any(|d| d.owner == Some(owner)) {
                    candidates.retain(|d| d.owner == Some(owner));
                    break;
                }
            }
            if candidates.is_empty() {
                return takes(self.pins.get(word(callee))?);
            }
        }
        candidates
            .into_iter()
            .filter_map(|d| self.typed(d.ty))
            .find_map(takes)
    }
}

/// The word after a reference: its root, then any members and subscripts.
pub(super) fn path_end(words: &[String], root: usize) -> Option<usize> {
    let mut i = root + 1;
    loop {
        match words.get(i)?.as_str() {
            "." => i += 2,
            "[" => {
                let mut depth = 0;
                loop {
                    match words.get(i)?.as_str() {
                        "[" => depth += 1,
                        "]" => depth -= 1,
                        _ => {}
                    }
                    i += 1;
                    if depth == 0 {
                        break;
                    }
                }
            }
            _ => return Some(i),
        }
    }
}
