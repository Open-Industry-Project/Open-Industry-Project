//! Resolve scalar alias chains as a batch. Cycles and unresolved names
//! decline before publishing any declarations.
use super::*;

// Adjacent TYPE sections often arrive in project-file order. Resolve a row's
// field and element types before calculating offsets. Keep the order of
// independent declarations, including enumeration members.
pub(super) fn ordered(d: Document) -> Option<Document> {
    let mut parts = vec![];
    let mut names = HashMap::new();
    let mut i = 0;
    while d
        .words
        .get(i)
        .is_some_and(|w| w.eq_ignore_ascii_case("TYPE"))
    {
        let first = i + 1;
        i = first;
        while d.key(i) != "END_TYPE" {
            if d.words.get(i + 1)? != ":" || names.insert(d.key(i), parts.len()).is_some() {
                return None;
            }
            let start = i;
            i += 2;
            if d.key(i) == "STRUCT" {
                i += d
                    .words
                    .get(i..)?
                    .iter()
                    .position(|w| w.eq_ignore_ascii_case("END_STRUCT"))?
                    + 1;
            }
            while d.words.get(i)? != ";" && d.key(i) != "END_TYPE" {
                i += 1;
            }
            i += usize::from(d.words[i] == ";");
            parts.push(start..i);
        }
        if i == first {
            return None;
        }
        i += 1;
        i += usize::from(d.words.get(i).is_some_and(|w| w == ";"));
    }
    if parts.len() < 2 {
        return Some(d);
    }
    let mut edges = vec![vec![]; parts.len()];
    let mut count = vec![0usize; parts.len()];
    let mut forward = false;
    for (to, part) in parts.iter().enumerate() {
        for j in part.start + 2..part.end {
            if (d.words[j - 1] == ":" || d.key(j - 1) == "OF")
                && let Some(&from) = names.get(&d.key(j))
            {
                forward |= from >= to;
                edges[from].push(to);
                count[to] += 1;
            }
        }
    }
    if !forward {
        return Some(d);
    }
    let mut ready = std::collections::BTreeSet::new();
    for (id, &n) in count.iter().enumerate() {
        if n == 0 {
            ready.insert(id);
        }
    }
    let mut text = String::from("TYPE ");
    let mut total = 0;
    while let Some(id) = ready.pop_first() {
        total += 1;
        let range = &parts[id];
        text.push_str(&d.words[range.clone()].join(" "));
        if d.words[range.end - 1] != ";" {
            text.push(';');
        }
        text.push(' ');
        for &to in &edges[id] {
            count[to] -= 1;
            if count[to] == 0 {
                ready.insert(to);
            }
        }
    }
    if total != parts.len() {
        return None;
    }
    text.push_str("END_TYPE ");
    text.push_str(&d.words.get(i..)?.join(" "));
    if text.len() > MAX_DOCUMENT {
        return None;
    }
    Document::read(&text, Some(d.inline))
}

impl<'a> Types<'a> {
    pub(super) fn aliases(&mut self, start: usize) -> Option<usize> {
        let d = self.doc;
        let mut i = start;
        let mut ids = HashMap::new();
        let mut nodes = Vec::new();
        while !d.words.get(i)?.eq_ignore_ascii_case("END_TYPE") {
            let Some(decl) = d.root(i, DECL) else {
                break;
            };
            if !decl.is(Kind::Declaration)
                || decl.token() != i + 2
                || d.key(decl.token()) == "ARRAY"
            {
                break;
            }
            let name = d.key(i);
            if self.named.contains_key(&name)
                || source::scalar(&name).is_some()
                || self.enums.contains(&name)
                || self.intervals.contains_key(&name)
                || ids.insert(name, (nodes.len() + 1) as u32).is_some()
            {
                return None;
            }
            nodes.push(decl);
            i = decl.next();
        }
        if nodes.is_empty() {
            return Some(start);
        }
        let mut packet = Vec::new();
        for (n, decl) in nodes.iter().enumerate() {
            let target = ids.get(&d.key(decl.token())).copied().unwrap_or(0);
            if target == 0
                && self
                    .declaration(*decl)
                    .is_none_or(|t| !matches!(t.kind, Form::Atom(_)))
            {
                return Some(start);
            }
            if target != 0 && decl.r[decl.id + 2] != 0 {
                return None;
            }
            packet.extend([
                (n + 1) as u32,
                6,
                target,
                u32::from(decl.child(1).is_some()),
            ]);
        }
        let answer = crate::type_names::plan(&packet);
        for (n, decl) in nodes.iter().enumerate() {
            let row = answer.get(n * 6..n * 6 + 6)?;
            if row[5] != 0 {
                return None;
            }
            let terminal = *nodes.get(row[2].checked_sub(1)? as usize)?;
            let ty = self.declaration(terminal)?;
            let name = d.key(decl.r[2] as usize);
            if let Some(init) = decl.child(1) {
                self.validate_default(&ty, init)?;
            }
            let default = if row[3] == 0 {
                self.initials.get(&d.key(terminal.token())).copied()
            } else {
                Some(nodes.get((row[3] - 1) as usize)?.child(1)?)
            };
            if let Some(init) = default {
                self.initials.insert(name.clone(), init);
            }
            self.named.insert(name, ty);
        }
        Some(i)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn forward_alias_chain_inherits_capacity_and_default() {
        let mut src = String::from("TYPE ");
        for i in 0..2400 {
            src.push_str(&format!("T{i}:T{}; ", i + 1));
        }
        src.push_str("T2400:STRING[11]:='ok'; END_TYPE VAR x:T0; y:T0:='no'; END_VAR");
        let compile =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        let image = compile(&src).unwrap();
        assert_eq!(image.main.fields[0].capacity, 11);
        assert_eq!(image.main.fields[0].text.as_deref(), Some(&[111, 107][..]));
        assert_eq!(image.main.fields[1].text.as_deref(), Some(&[110, 111][..]));
        assert!(compile(&src.replace("STRING[11]", "T0")).is_none());
        assert!(compile(&src.replace("STRING[11]", "Unknown")).is_none());
    }
}
