//! Each FBD box is an ordered assignment or a named block call. Verify the
//! graphical pin rules and keep the original ST so feedback reads occur in
//! exactly the order the author specified.
use crate::{
    fbd,
    lexer::{self, EOF, IDENT, OP, STRIDE},
    parser::{self, FLAGS, Kind, SHIFT, STMT},
};
use std::collections::HashMap;

pub fn fbd(text: &str, instances: &HashMap<String, String>) -> Option<(String, String)> {
    let source: Vec<_> = text.encode_utf16().collect();
    let mut tokens = Vec::new();
    lexer::lex(&source, &mut tokens);
    let rows = tokens.as_chunks::<STRIDE>().0;
    if rows.last()?[0] != EOF {
        return None;
    }
    // The scalar statement reader has no dereference node. Check the
    // wire layout on the assignment, then let object lowering validate
    // the original destination and emit its null guard.
    let mut write = 0;
    for i in 0..tokens.len() / STRIDE {
        let at = i * STRIDE;
        let caret = i > 0
            && tokens[at - STRIDE] == IDENT
            && tokens[at] == OP
            && tokens.get(at + STRIDE) == Some(&OP)
            && lexer::eq_ascii(
                &source[tokens[at + 1] as usize..tokens[at + 2] as usize],
                b"^",
            )
            && lexer::eq_ascii(
                &source[tokens[at + STRIDE + 1] as usize..tokens[at + STRIDE + 2] as usize],
                b":=",
            );
        if !caret {
            if at != write {
                tokens.copy_within(at..at + STRIDE, write);
            }
            write += STRIDE;
        }
    }
    tokens.truncate(write);
    let rows = tokens.as_chunks::<STRIDE>().0;
    let delimiters: &[&[u8]] = &[b"(", b")", b",", b":=", b"=>", b".", b"[", b"]"];
    let mut tree = Vec::new();
    parser::parse(&source, &tokens, &mut tree, None);
    let mut start = 0;
    while start < rows.len() - 1 {
        let entry = *tree.get(start)?;
        if entry & FLAGS != STMT || rows[start][0] != IDENT {
            return None;
        }
        let record = &tree[(entry & !FLAGS) as usize..];
        let end = record[0] as usize;
        let root = record[1] as usize;
        let kind = record[root] >> SHIFT;
        // The ST parser permits omitted arguments. A connected box pin
        // needs an operand even when the callee has a default value.
        let mut packet = vec![0, 0];
        if kind == Kind::Block as u32 {
            let name = crate::source_build::word(&source, &tokens, start)?;
            instances.get(&name)?;
            if record[record[root + 3] as usize] >> SHIFT != Kind::Atom as u32 {
                return None;
            }
            packet[0] = 4;
        } else if kind == Kind::Assign as u32 {
            let expr = record[record[root + 2] as usize];
            if expr >> SHIFT != Kind::Call as u32 {
                start = end;
                continue;
            }
            let place = record[record[root + 1] as usize];
            if place >> SHIFT != Kind::Atom as u32 {
                return None;
            }
            start += 2; // target and :=
            packet[0] = 2;
            packet[1] = (expr & ((1 << SHIFT) - 1)).checked_sub(2)?;
        } else {
            return None;
        }
        let operands = &rows[start..end - 1];
        for &[kind, from, to, ..] in operands {
            let delimiter = if kind == OP {
                let raw = &source[from as usize..to as usize];
                delimiters
                    .iter()
                    .position(|op| lexer::eq_ascii(raw, op))
                    .map_or(0, |n| n as u32 + 1)
            } else {
                0
            };
            packet.push(delimiter);
        }
        let plan = fbd::lower(&packet);
        if *plan.first()? != 4 {
            return None;
        }
        for &[out, label, a, _] in plan[1..].as_chunks::<4>().0 {
            if out == 0 {
                continue;
            }
            if operands.get(a as usize)?[0] != IDENT {
                return None;
            }
            if kind == Kind::Assign as u32 {
                let &[_, from, to, ..] = operands.get(label.checked_sub(1)? as usize)?;
                if lexer::eq_ascii(&source[from as usize..to as usize], b"OUT") {
                    return None;
                }
            }
        }
        start = end;
    }
    Some((String::new(), text.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_feedback_and_timed_calls_in_sheet_order() {
        let sheet = include_str!("../../../examples/plc/jam.fbd");
        let (decls, rest) = sheet.split_once("\nFBD").unwrap();
        let (body, _) = rest.split_once("END_FBD").unwrap();
        let names = HashMap::from([("BLOCKED".into(), "TON".into())]);
        let (extra, st) = fbd(body, &names).unwrap();
        assert_eq!(st, body);
        assert!(extra.is_empty());
        let source: Vec<_> = format!("{decls}\n{st}").encode_utf16().collect();
        assert!(crate::Compiler::default().compile(&source).is_some());
        let original: Vec<_> = sheet.encode_utf16().collect();
        assert!(crate::Compiler::default().compile(&original).is_some());
    }

    #[test]
    fn checks_pin_rules_and_rejects_control_statements() {
        let names = HashMap::from([("T".into(), "TON".into())]);
        assert!(fbd("", &names).is_some());
        assert!(fbd("Y := ((MAX(A, B))); T(IN := A, Q => Y);", &names).is_some());
        assert!(fbd("Y := Scale(X := A, Alarm => B);", &names).is_some());
        for text in [
            "T(A, TRUE);",
            "T(IN := , Q => X);",
            "T(IN := A, Q => );",
            "X := Scale(X := A, OUT => Y);",
            "T.P(IN := X);",
            "Y := ;",
            "IF A THEN B := A; END_IF;",
            "X := A; RETURN;",
            "T(IN:=TRUE)",
        ] {
            assert!(fbd(text, &names).is_none(), "{text}");
        }
    }
}
