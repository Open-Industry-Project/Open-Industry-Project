//! Resolve scalar alias chains as a batch. Cycles and unresolved names
//! decline before publishing any declarations.
use super::*;

/// A POU's opening word and the word that closes it.
fn closing(d: &Document, i: usize) -> Option<&'static str> {
    if d.kinds.get(i + 1) != Some(&lexer::IDENT) {
        return None;
    }
    Some(match d.key(i).as_str() {
        "PROGRAM" => "END_PROGRAM",
        "FUNCTION" => "END_FUNCTION",
        "FUNCTION_BLOCK" => "END_FUNCTION_BLOCK",
        "CONFIGURATION" => "END_CONFIGURATION",
        _ => return None,
    })
}

// TYPE sections arrive in project-file order and may follow the POU that uses
// them. Lay each type out before its first use, after the types and the blocks
// it holds. Keep the order of independent declarations, including enumeration
// members.
pub(super) fn ordered(d: Document) -> Option<Document> {
    let mut parts = vec![];
    // The number of other words before each part.
    let mut written = vec![];
    let mut names = HashMap::new();
    let mut rest = vec![];
    // Where each function block ends among the other words.
    let mut blocks = HashMap::new();
    let mut open: Option<(&str, usize)> = None;
    let mut i = 0;
    while i < d.words.len() {
        // A section stands between POUs. The normal reader reports one inside.
        if open.is_some()
            || !d.words[i].eq_ignore_ascii_case("TYPE")
            || d.words.get(i + 2).is_none_or(|w| w != ":")
        {
            if let Some((end, name)) = open {
                if d.words[i].eq_ignore_ascii_case(end) {
                    if end == "END_FUNCTION_BLOCK" {
                        blocks.insert(d.key(name), rest.len() + 1);
                    }
                    open = None;
                }
            } else {
                open = closing(&d, i).map(|end| (end, i + 1));
            }
            rest.push(i);
            i += 1;
            continue;
        }
        let first = i + 1;
        i = first;
        while d.words.get(i)?.to_ascii_uppercase() != "END_TYPE" {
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
            written.push(rest.len());
        }
        if i == first {
            return None;
        }
        i += 1;
        i += usize::from(d.words.get(i).is_some_and(|w| w == ";"));
    }
    let mut edges = vec![vec![]; parts.len()];
    let mut count = vec![0usize; parts.len()];
    let mut places = vec![0; parts.len()];
    let mut forward = false;
    for (to, part) in parts.iter().enumerate() {
        for j in part.start + 2..part.end {
            if d.words[j - 1] != ":" && d.key(j - 1) != "OF" {
                continue;
            }
            let key = d.key(j);
            if let Some(&from) = names.get(&key) {
                forward |= from >= to;
                edges[from].push(to);
                count[to] += 1;
            } else if let Some(&end) = blocks.get(&key) {
                places[to] = places[to].max(end);
            }
        }
    }
    // The words between a section and a POU, such as globals, may already use its
    // types. Only a section after a POU has to move.
    let pou = rest.iter().position(|&i| closing(&d, i).is_some());
    let late = pou.is_some_and(|pou| written.iter().any(|&at| at > pou));
    if !forward && !late {
        return Some(d);
    }
    let mut ready = std::collections::BTreeSet::new();
    for (id, &n) in count.iter().enumerate() {
        if n == 0 {
            ready.insert(id);
        }
    }
    let mut sections = std::collections::BTreeMap::<usize, Vec<usize>>::new();
    let mut total = 0;
    while let Some(id) = ready.pop_first() {
        total += 1;
        sections.entry(places[id]).or_default().push(id);
        for &to in &edges[id] {
            places[to] = places[to].max(places[id]);
            count[to] -= 1;
            if count[to] == 0 {
                ready.insert(to);
            }
        }
    }
    if total != parts.len() {
        return None;
    }
    let mut order = vec![];
    for (at, word) in rest.into_iter().enumerate() {
        if let Some(section) = sections.remove(&at) {
            order.push(Word::Added("TYPE"));
            for id in section {
                order.extend(parts[id].clone().map(Word::From));
                if d.words[parts[id].end - 1] != ";" {
                    order.push(Word::Added(";"));
                }
            }
            order.push(Word::Added("END_TYPE"));
        }
        order.push(Word::From(word));
    }
    arranged(d, &order)
}

/// Globals may stand ahead of the types and function blocks they name. Lay such a
/// section out after the last of them.
pub(super) fn globals_after_types(d: Document) -> Option<Document> {
    let mut ends = HashMap::new();
    let mut globals = vec![];
    let mut i = 0;
    while i < d.words.len() {
        let end = match d.key(i).as_str() {
            "VAR_GLOBAL" => "END_VAR",
            "TYPE" => "END_TYPE",
            _ => match closing(&d, i) {
                Some(end) => end,
                None => {
                    i += 1;
                    continue;
                }
            },
        };
        let start = i;
        i += d.words[i..]
            .iter()
            .position(|w| w.eq_ignore_ascii_case(end))?
            + 1;
        match end {
            "END_VAR" => globals.push(start..i),
            "END_FUNCTION_BLOCK" => {
                ends.insert(d.key(start + 1), i);
            }
            "END_TYPE" => {
                for j in start + 1..i {
                    if d.words[j] == ":" {
                        ends.insert(d.key(j - 1), i);
                    }
                }
            }
            _ => {}
        }
    }
    let mut moved = std::collections::BTreeMap::<usize, Vec<usize>>::new();
    let mut skipped = HashSet::new();
    for section in globals {
        let after = section
            .clone()
            .skip(1)
            .filter(|&j| d.words[j - 1] == ":" || d.key(j - 1) == "OF")
            .filter_map(|j| ends.get(&d.key(j)))
            .max();
        if let Some(&after) = after
            && after > section.end
        {
            skipped.extend(section.clone());
            moved.entry(after).or_default().extend(section);
        }
    }
    if moved.is_empty() {
        return Some(d);
    }
    let mut order = vec![];
    for i in 0..d.words.len() {
        order.extend(moved.remove(&i).into_iter().flatten().map(Word::From));
        if !skipped.contains(&i) {
            order.push(Word::From(i));
        }
    }
    arranged(d, &order)
}

pub(super) enum Word {
    From(usize),
    Added(&'static str),
}

/// The document with its words in another order. Each word keeps its position in
/// the source, which locates runtime faults and diagnostics.
pub(super) fn arranged(d: Document, order: &[Word]) -> Option<Document> {
    let mut text = String::new();
    let mut from = Vec::with_capacity(order.len() + 1);
    let mut last = 0;
    for word in order {
        let raw = match word {
            Word::From(i) => {
                last = *i;
                d.words.get(last)?.as_str()
            }
            Word::Added(raw) => raw,
        };
        // The end of the document is an empty word.
        if raw.is_empty() {
            continue;
        }
        text.push_str(raw);
        text.push(' ');
        from.push(last);
    }
    from.push(d.words.len() - 1);
    if text.len() > MAX_DOCUMENT {
        return None;
    }
    let mut out = Document::read(&text, Some(d.inline))?;
    if out.words.len() != from.len() {
        return None;
    }
    out.offsets = from.iter().map(|&i| d.offsets[i]).collect();
    if !d.positions.is_empty() {
        out.positions = from.iter().map(|&i| d.positions[i]).collect();
    }
    Some(out)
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
                    .is_none_or(|t| t.range.is_some() || !matches!(t.kind, Form::Atom(_)))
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
    fn compile(src: &str) -> Option<crate::Image> {
        crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>())
    }

    #[test]
    fn a_type_section_may_follow_the_pou_that_uses_it() {
        let types = "TYPE Outer : STRUCT in : Inner; t : TON; END_STRUCT; END_TYPE
            TYPE Inner : STRUCT n : INT; END_STRUCT; END_TYPE\n";
        let program = "PROGRAM Main VAR o : Outer; END_VAR o.in.n := 1; END_PROGRAM\n";
        assert!(compile(&format!("{program}{types}")).is_some());
        let motor = "FUNCTION_BLOCK Motor VAR_INPUT go : BOOL; END_VAR END_FUNCTION_BLOCK\n";
        let line =
            "FUNCTION_BLOCK Line VAR b : Pair; END_VAR b.k.m(go := TRUE); END_FUNCTION_BLOCK\n";
        let holds = "TYPE Pair : STRUCT k : Bank; END_STRUCT; Bank : STRUCT m : Motor; END_STRUCT; END_TYPE\n";
        let uses = "PROGRAM Main VAR l : Line; END_VAR l(); END_PROGRAM\n";
        for src in [
            format!("{motor}{holds}{line}{uses}"),
            format!("{motor}{line}{uses}{holds}"),
            format!("{holds}{motor}{line}{uses}"),
        ] {
            assert!(compile(&src).is_some(), "{src}");
        }
        // Between POUs only, never inside one or among statements.
        let plain = "TYPE Row : STRUCT n : INT; END_STRUCT; END_TYPE";
        for src in [
            format!("PROGRAM Main VAR i : INT; END_VAR {plain} i := 1; END_PROGRAM"),
            format!("VAR i : INT; END_VAR i := 1; {plain}"),
        ] {
            assert!(compile(&src).is_none(), "{src}");
        }
    }

    #[test]
    fn a_reordered_document_keeps_the_position_of_every_word() {
        let src = "PROGRAM P VAR o : A; END_VAR o.b.n := 1; END_PROGRAM
            TYPE A : STRUCT b : B; END_STRUCT; B : STRUCT n : INT; END_STRUCT; END_TYPE";
        let doc = super::ordered(super::Document::new(src).unwrap()).unwrap();
        assert_eq!((doc.key(0).as_str(), doc.key(1).as_str()), ("TYPE", "B"));
        let end = doc.words.len() - 1;
        for (word, &at) in doc.words[..end].iter().zip(&doc.offsets) {
            if !matches!(word.as_str(), "TYPE" | "END_TYPE") {
                assert!(
                    src[at as usize..].starts_with(word.as_str()),
                    "{word} at {at}"
                );
            }
        }
    }

    #[test]
    fn forward_alias_chain_inherits_capacity_and_default() {
        let mut src = String::from("TYPE ");
        for i in 0..2400 {
            src.push_str(&format!("T{i}:T{}; ", i + 1));
        }
        src.push_str("T2400:STRING[11]:='ok'; END_TYPE VAR x:T0; y:T0:='no'; END_VAR");
        let image = compile(&src).unwrap();
        assert_eq!(image.main.fields[0].capacity, 11);
        assert_eq!(image.main.fields[0].text.as_deref(), Some(&[111, 107][..]));
        assert_eq!(image.main.fields[1].text.as_deref(), Some(&[110, 111][..]));
        assert!(compile(&src.replace("STRING[11]", "T0")).is_none());
        assert!(compile(&src.replace("STRING[11]", "Unknown")).is_none());
    }
}
