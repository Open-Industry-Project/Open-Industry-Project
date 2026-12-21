//! Keep the argument level in the port, even if a later call omits it.
//! Two private BOOL cells hold its previous level and the pulse seen by
//! statements in the block. They share the ordinary per-instance arena.
use super::{Change, Expansion, IDENT, STRIDE, word};
use crate::incremental::MAX_DOCUMENT;
use std::collections::HashSet;

pub(super) fn expand(src: &[u16], tokens: &[u32]) -> Option<Expansion> {
    let rows = tokens.as_chunks::<STRIDE>().0;
    let words = (0..rows.len())
        .map(|i| word(src, tokens, i))
        .collect::<Option<Vec<_>>>()?;
    if words.iter().any(|s| s.starts_with("OIP_FN_")) {
        return None;
    }
    let mut expansion = Expansion {
        functions: true,
        ..Expansion::default()
    };
    let mut cursor = 0;
    let mut edit = |at: usize, end: usize, value: &str| -> Option<()> {
        let from = rows.get(at)?[1] as usize;
        expansion.text.extend_from_slice(src.get(cursor..from)?);
        let start = expansion.text.len() as u32;
        expansion.text.extend(value.encode_utf16());
        if expansion.text.len() > MAX_DOCUMENT {
            return None;
        }
        cursor = if end == at {
            from
        } else {
            rows.get(end - 1)?[2] as usize
        };
        expansion.changes.push(Change {
            start,
            end: expansion.text.len() as u32,
            original: cursor as u32,
        });
        Some(())
    };
    let mut i = 0;
    while i + 1 < words.len() {
        if words[i] != "FUNCTION_BLOCK" {
            i += 1;
            continue;
        }
        i += 2;
        let mut names = HashSet::new();
        let mut vars = String::new();
        let mut code = String::new();
        while matches!(
            words.get(i)?.as_str(),
            "VAR_INPUT" | "VAR" | "VAR_OUTPUT" | "VAR_EXTERNAL"
        ) {
            let inputs = words[i] == "VAR_INPUT";
            i += 1;
            while words.get(i)? != "END_VAR" {
                let end = i + words[i..].iter().position(|s| s == ";")?;
                if inputs
                    && end >= i + 4
                    && words[end - 2] == "BOOL"
                    && matches!(words[end - 1].as_str(), "R_EDGE" | "F_EDGE")
                {
                    if end != i + 4 || rows[i][0] != IDENT || words[i + 1] != ":" {
                        return None;
                    }
                    let name = &words[i];
                    if !names.insert(name) {
                        return None;
                    }
                    let name =
                        String::from_utf16(&src[rows[i][1] as usize..rows[i][2] as usize]).ok()?;
                    let was = format!("OIP_FN_INPUT_{name}_BEFORE");
                    let edge = format!("OIP_FN_INPUT_{name}_EDGE");
                    vars.push_str(&format!("{edge}, {was} : BOOL; "));
                    let (left, right) = if words[end - 1] == "R_EDGE" {
                        ("", "NOT ")
                    } else {
                        ("NOT ", "")
                    };
                    code.push_str(&format!(
                        "{edge} := {left}{name} AND {right}{was}; {was} := {name}; "
                    ));
                    edit(end - 1, end, "")?;
                }
                i = end + 1;
            }
            i += 1;
        }
        if !names.is_empty() {
            edit(i, i, &format!("VAR {vars} END_VAR {code}"))?;
        }
        while words.get(i)? != "END_FUNCTION_BLOCK" {
            let name = &words[i];
            if names.contains(name)
                && words[i - 1] != "."
                && !(matches!(words[i - 1].as_str(), "(" | ",")
                    && matches!(words.get(i + 1)?.as_str(), ":=" | "=>"))
            {
                edit(i, i + 1, &format!("OIP_FN_INPUT_{name}_EDGE"))?;
            }
            i += 1;
        }
        i += 1;
    }
    expansion.text.extend_from_slice(src.get(cursor..)?);
    (!expansion.changes.is_empty() && expansion.text.len() <= MAX_DOCUMENT).then_some(expansion)
}
