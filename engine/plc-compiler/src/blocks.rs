//! An id certifies unchanged syntax, including comments inside a block.
//! The checker still has to validate the bindings in the current scope.
use crate::lexer::{IDENT, KW, STRIDE, eq_ascii};
use std::collections::HashMap;

const MAX_UNITS: usize = 4 * 1024 * 1024;

struct Block {
    id: u32,
    seen: bool,
}

#[derive(Default)]
pub struct Index {
    previous: HashMap<Box<[u16]>, Block>,
    issued: u32,
}

impl Index {
    pub fn append(&mut self, source: &[u16], tokens: &[u32], out: &mut Vec<u32>) {
        if source.len() > MAX_UNITS || self.issued == u32::MAX {
            out.push(0);
            return;
        }
        let rows = tokens.as_chunks::<STRIDE>().0;
        let mut start = None;
        let base = out.len();
        for (i, &[kind, from, to, _, _]) in rows.iter().enumerate() {
            if kind != KW {
                continue;
            }
            let word = &source[from as usize..to as usize];
            if eq_ascii(word, b"FUNCTION_BLOCK") || eq_ascii(word, b"FUNCTION") {
                let function = eq_ascii(word, b"FUNCTION");
                start = rows
                    .get(i + 1)
                    .is_some_and(|t| t[0] == IDENT)
                    .then_some((i, function));
            } else if let Some((first, function)) = start
                && if function {
                    eq_ascii(word, b"END_FUNCTION")
                } else {
                    eq_ascii(word, b"END_FUNCTION_BLOCK")
                }
            {
                start = None;
                let text = &source[rows[first][1] as usize..to as usize];
                let id = if let Some(block) = self.previous.get_mut(text) {
                    block.seen = true;
                    block.id
                } else {
                    let Some(id) = self.issued.checked_add(1) else {
                        // Reusing an id could admit an unrelated checked body.
                        self.previous.clear();
                        out.truncate(base);
                        out.push(0);
                        return;
                    };
                    self.issued = id;
                    self.previous.insert(text.into(), Block { id, seen: true });
                    id
                };
                out.extend([first as u32, i as u32, id]);
            }
        }
        // Expressions read during lowering must not displace the open file.
        let count = (out.len() - base) / 3;
        if count != 0 {
            self.previous.retain(|_, b| std::mem::take(&mut b.seen));
            if self.previous.capacity() > 4 * count {
                self.previous.shrink_to_fit();
            }
        }
        out.push(count as u32);
    }
}

#[cfg(test)]
mod tests {
    use crate::Compiler;

    fn blocks(c: &mut Compiler, source: &str) -> Vec<[u32; 3]> {
        let packet = c.read(&source.encode_utf16().collect::<Vec<_>>());
        let (&count, rest) = packet.split_last().unwrap();
        let start = rest.len() - 3 * count as usize;
        assert!(start >= 4 + packet[0] as usize);
        rest[start..].as_chunks::<3>().0.to_vec()
    }

    const A: &str = "FUNCTION_BLOCK A x := 1; END_FUNCTION_BLOCK";
    const B: &str = "function_block B x := 'END_FUNCTION_BLOCK'; end_function_block";

    #[test]
    fn identities_follow_whole_blocks_across_moves_and_edits() {
        let c = &mut Compiler::default();
        let first = blocks(c, &format!("{A} {B}"));
        assert_eq!(first, [[0, 6, 1], [7, 13, 2]]);
        assert!(blocks(c, "x := 9;").is_empty());
        assert!(blocks(c, "(* unfinished").is_empty());
        let moved = format!("(* 🐝 FUNCTION_BLOCK *)\r\n{B}; {{pragma}} {A}");
        assert_eq!(blocks(c, &moved), [[0, 6, 2], [8, 14, 1]]);
        let changed = moved.replace("x := 1", "x := 2");
        assert_eq!(blocks(c, &changed), [[0, 6, 2], [8, 14, 3]]);
        assert_eq!(blocks(c, &changed.replace(" 2", " (*x*) 2"))[1][2], 4);
        assert_eq!(blocks(c, A), [[0, 6, 5]]);
        assert_eq!(blocks(c, B), [[0, 6, 6]]);
    }

    #[test]
    fn function_ids_survive_caller_moves_and_edits() {
        let c = &mut Compiler::default();
        let f = "FUNCTION F : INT F := 4; END_FUNCTION";
        let first = blocks(c, &format!("{f} {A}"));
        let second = blocks(c, &format!("{A} {f}"));
        assert_eq!(first[0][2], second[1][2]);
        assert_eq!(first[1][2], second[0][2]);
        assert_ne!(first[0][2], blocks(c, &f.replace('4', "5"))[0][2]);
    }

    #[test]
    fn incomplete_blocks_and_exhausted_ids_have_no_entries() {
        let c = &mut Compiler::default();
        assert!(blocks(c, "FUNCTION_BLOCK X").is_empty());
        assert!(blocks(c, "FUNCTION_BLOCK END_FUNCTION_BLOCK").is_empty());
        assert!(blocks(c, "'FUNCTION_BLOCK X END_FUNCTION_BLOCK'").is_empty());
        c.blocks.issued = u32::MAX - 1;
        assert!(blocks(c, &format!("{A} {B}")).is_empty());
        assert!(blocks(c, A).is_empty());
        assert!(c.blocks.previous.is_empty());
    }
}
