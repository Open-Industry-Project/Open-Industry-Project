//! A semicolon ends every token that can contain another token. Only resume at
//! one the lexer actually saw in both revisions (it might now be in a comment).
use crate::lexer::{EOF, OP, STRIDE, lex, lex_from};

pub(crate) const MIN_DOCUMENT: usize = 4096;
pub(crate) const MAX_DOCUMENT: usize = 4 * 1024 * 1024;
type Record = [u32; STRIDE];

#[derive(Clone, Copy)]
pub(crate) struct Common {
    pub prefix: usize,
    pub suffix: usize,
    pub old_len: usize,
}

impl Common {
    pub(crate) fn find(old: &[u16], new: &[u16]) -> Self {
        let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
        let suffix = old[prefix..]
            .iter()
            .rev()
            .zip(new[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
        Self {
            prefix,
            suffix,
            old_len: old.len(),
        }
    }
}

#[derive(Default)]
pub struct Document {
    pub(crate) text: Vec<u16>,
    records: Vec<u32>,
    scratch: Vec<u32>,
}

impl Document {
    #[cfg(test)]
    pub fn read(&mut self, source: &[u16]) -> (&[u32], Option<(usize, usize)>) {
        self.read_at(source, None)
    }

    pub fn read_at(
        &mut self,
        source: &[u16],
        unchanged: Option<Common>,
    ) -> (&[u32], Option<(usize, usize)>) {
        // Snippets from ladder lowering must not displace the open document.
        if !(MIN_DOCUMENT..=MAX_DOCUMENT).contains(&source.len()) {
            lex(source, &mut self.scratch);
            return (&self.scratch, None);
        }
        let old = self.records.as_chunks::<STRIDE>().0;
        let shared = unchanged.unwrap_or_else(|| Common::find(&self.text, source));
        let reused = splice(shared, old, source, &mut self.scratch).unwrap_or_else(|| {
            lex(source, &mut self.scratch);
            (0, 0)
        });
        // Keep the last complete text through an unfinished quote or comment.
        if self
            .scratch
            .as_chunks::<STRIDE>()
            .0
            .last()
            .is_some_and(|t| t[0] == EOF)
        {
            // A range edit operates on the owned buffer, returned by Compiler::edit.
            if unchanged.is_none() {
                self.text.clear();
                self.text.extend_from_slice(source);
            }
            std::mem::swap(&mut self.records, &mut self.scratch);
            (&self.records, Some(reused))
        } else {
            (&self.scratch, None)
        }
    }
}

fn semicolon(text: &[u16], token: &Record) -> bool {
    token[0] == OP && text[token[1] as usize] == u16::from(b';')
}

fn splice(
    Common {
        prefix,
        suffix,
        old_len,
    }: Common,
    tokens: &[Record],
    new: &[u16],
    out: &mut Vec<u32>,
) -> Option<(usize, usize)> {
    if tokens.is_empty() {
        return None;
    }
    let left = tokens.partition_point(|t| t[2] as usize <= prefix);
    let start = tokens[..left]
        .iter()
        .rposition(|t| semicolon(new, t))
        .map_or(0, |i| i + 1);
    let (offset, line, col) = if start == 0 {
        (0, 1, 1)
    } else {
        let prev = tokens[start - 1];
        (prev[2] as usize, prev[3], prev[4] + 1)
    };
    // Suffix tokens still have their old coordinates. Look up semicolons
    // relative to the end, where the text is known to be unchanged.
    let right = tokens.partition_point(|t| (t[1] as usize) < old_len - suffix);
    let end = tokens[right..]
        .iter()
        .position(|t| t[0] == OP && new[new.len() - (old_len - t[1] as usize)] == u16::from(b';'))
        .map(|i| right + i);
    let limit = end.map_or(new.len(), |i| new.len() - (old_len - tokens[i][2] as usize));
    if offset == 0 && limit == new.len() {
        return None;
    }
    lex_from(&new[..limit], out, offset, line, col, false);
    let middle = out.as_chunks::<STRIDE>().0;
    if middle.last()?[0] != EOF {
        return None;
    }
    if let Some(i) = end {
        let anchor = middle.get(middle.len().checked_sub(2)?)?;
        if anchor[2] as usize != limit || !semicolon(new, anchor) {
            return None;
        }
        let [_, _, _, new_line, new_col] = *anchor;
        let [_, _, _, old_line, old_col] = tokens[i];
        out.truncate(out.len() - STRIDE);
        let delta = (new.len() as u32).wrapping_sub(old_len as u32);
        if delta == 0 && new_line == old_line && new_col == old_col {
            out.extend_from_slice(tokens[i + 1..].as_flattened());
        } else {
            for &[kind, from, to, row, column] in &tokens[i + 1..] {
                let column = if row == old_line {
                    column - old_col + new_col
                } else {
                    column
                };
                out.extend([
                    kind,
                    from.wrapping_add(delta),
                    to.wrapping_add(delta),
                    row - old_line + new_line,
                    column,
                ]);
            }
        }
    }
    let first = tokens[..start].as_flattened();
    if !first.is_empty() {
        let written = out.len();
        out.resize(written + first.len(), 0);
        out.copy_within(..written, first.len());
        out[..first.len()].copy_from_slice(first);
    }
    Some((start, end.map_or(0, |i| tokens.len() - i - 1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_across_lines_comments_and_trivia() {
        let text = "x := x + 1;\r\n".repeat(480);
        let mut doc = Document::default();
        doc.read(&text.encode_utf16().collect::<Vec<_>>());
        let mut expected = Vec::new();
        for replacement in [
            "longer",
            ";\nx := 2; y",
            "(*",
            "{prag}",
            ")",
            "//",
            "(* ;\n ; *)",
            "'a;b'",
            "😀",
            "",
            "x",
        ] {
            let revision = format!("{}{}{}", &text[..2600], replacement, &text[2601..]);
            let source: Vec<_> = revision.encode_utf16().collect();
            lex(&source, &mut expected);
            let (actual, reused) = doc.read(&source);
            assert_eq!(actual, expected);
            if replacement == "longer" {
                let (head, tail) = reused.unwrap();
                assert!(head + tail > 2800);
            }
        }
    }
}
