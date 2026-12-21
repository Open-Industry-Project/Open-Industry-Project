//! A legacy machine shares the line's source file. Compile just the requested
//! PROGRAMs and their transitive dependencies, in declaration order.
use super::*;
use crate::lexer::{ADDR, QUALIFIED};
use std::collections::{HashMap, HashSet};

struct Definition {
    kind: u32,
    text: String,
    dependencies: Vec<usize>,
    unavailable: Option<String>,
}

pub struct MachineLibrary {
    definitions: Vec<Definition>,
    by_name: HashMap<String, usize>,
}

impl MachineLibrary {
    pub fn new(source: &[u16]) -> Self {
        let mut tokens = Vec::new();
        lex(source, &mut tokens);
        let rows = tokens.as_chunks::<STRIDE>().0;
        let rows = &rows[..rows
            .iter()
            .position(|r| matches!(r[0], EOF | ERROR))
            .unwrap_or(rows.len())];
        let outline = outline_rows(source, rows);
        let blocks = outline.as_chunks::<OUTLINE_STRIDE>().0;
        let word = |i: usize| &source[rows[i][1] as usize..rows[i][2] as usize];
        let key = |i| String::from_utf16_lossy(word(i)).to_ascii_uppercase();
        let mut by_name = HashMap::new();
        let mut members = HashMap::new();
        let mut spans = Vec::new();
        for (i, &[kind, ns, ne, start, end, _]) in blocks.iter().enumerate() {
            let name =
                String::from_utf16_lossy(&source[ns as usize..ne as usize]).to_ascii_uppercase();
            by_name.insert(name, i);
            let from = rows.partition_point(|t| t[1] < start);
            let mut to = rows.partition_point(|t| t[1] < end);
            if kind == OUTLINE_TYPE {
                // An outline row names one declaration inside a TYPE block.
                let limit = blocks.get(i + 1).map_or(u32::MAX, |r| r[3]);
                while to < rows.len() && rows[to][1] < limit && !eq_ascii(word(to), b"END_TYPE") {
                    to += 1;
                }
                if from + 2 < to && eq_ascii(word(from + 2), b"(") {
                    for (j, row) in rows.iter().enumerate().take(to).skip(from + 3) {
                        if row[0] == IDENT && (j == from + 3 || eq_ascii(word(j - 1), b",")) {
                            members.insert(key(j), i);
                        }
                    }
                }
            }
            spans.push(from..to);
        }
        let mut definitions = Vec::with_capacity(blocks.len());
        for (block, span) in blocks.iter().zip(spans) {
            let kind = block[0];
            let end = rows[span.end - 1][2] as usize;
            let mut text = String::from_utf16_lossy(&source[block[3] as usize..end]);
            if kind == OUTLINE_TYPE {
                text = format!("TYPE\n{text}\nEND_TYPE");
            }
            let mut dependencies = Vec::new();
            let mut unavailable = None;
            for j in span.clone() {
                let token = rows[j][0];
                if token == ADDR && word(j).last() != Some(&(b'*' as u16))
                    || eq_ascii(word(j), b"VAR_EXTERNAL")
                {
                    unavailable = Some(String::from_utf16_lossy(word(j)));
                    continue;
                }
                if !matches!(token, IDENT | QUALIFIED)
                    || j == span.start
                    || eq_ascii(word(j - 1), b".")
                {
                    continue;
                }
                let mut name = key(j);
                if let Some(hash) = name.find('#') {
                    name.truncate(hash);
                }
                if let Some(&index) = by_name.get(&name) {
                    // A formal parameter or local variable can have the same
                    // spelling as a library definition.
                    let prev = word(j - 1);
                    let call = j + 1 < span.end && eq_ascii(word(j + 1), b"(");
                    let ty = [
                        b":".as_slice(),
                        b"OF",
                        b"REF_TO",
                        b"EXTENDS",
                        b"IMPLEMENTS",
                        b",",
                    ]
                    .iter()
                    .any(|v| eq_ascii(prev, v));
                    if token == QUALIFIED || ty || (call && blocks[index][0] == OUTLINE_FUNCTION) {
                        dependencies.push(index);
                    }
                } else if let Some(&index) = members.get(&name) {
                    dependencies.push(index);
                }
            }
            definitions.push(Definition {
                kind,
                text,
                dependencies,
                unavailable,
            });
        }
        Self {
            definitions,
            by_name,
        }
    }

    pub fn select(&self, programs: &HashSet<String>) -> Result<String, String> {
        let mut pending = Vec::new();
        for name in programs {
            let &i = self
                .by_name
                .get(&name.to_ascii_uppercase())
                .filter(|&&i| self.definitions[i].kind == OUTLINE_PROGRAM)
                .ok_or_else(|| format!("No machine PROGRAM named {name}"))?;
            pending.push(i);
        }
        let mut keep = vec![false; self.definitions.len()];
        while let Some(i) = pending.pop() {
            if keep[i] {
                continue;
            }
            let def = &self.definitions[i];
            if let Some(reason) = &def.unavailable {
                return Err(format!(
                    "Machine programs require named I/O instead of {reason}"
                ));
            }
            keep[i] = true;
            pending.extend(&def.dependencies);
        }
        Ok(self
            .definitions
            .iter()
            .zip(keep)
            .filter_map(|(def, yes)| yes.then_some(def.text.as_str()))
            .collect::<Vec<_>>()
            .join("\n\n"))
    }
}
