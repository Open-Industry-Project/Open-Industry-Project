//! Retain a complete layout only for an untransformed unit. An edit inside
//! one body cannot change declarations if the reader finds the same body
//! start and closing token after re-parsing the entire block.
use super::*;

pub(super) struct Revision {
    source: Vec<u16>,
    image: Image,
}

pub(super) struct Body {
    id: u32,
    start: Span,
    first: u32,
    end: Span,
}

impl Body {
    pub(super) fn new(
        tokens: &[u32],
        start: u32,
        end: u32,
        id: u32,
        pou: &source::Pou,
    ) -> Option<Self> {
        let first = Span::at(tokens, pou.body.first().copied().unwrap_or(end as usize))?.from;
        let end = Span::at(tokens, end as usize)?;
        Some(Self {
            id,
            start: Span::at(tokens, start as usize)?,
            first,
            end,
        })
    }
}

impl Session {
    pub(crate) fn build(&mut self, checker: &mut Checker, text: &[u16]) -> Option<Vec<u8>> {
        if text.len() <= incremental::MAX_DOCUMENT
            && let Some(bytes) = self.rebuild(checker, text)
        {
            return Some(bytes);
        }
        let image = self.compile(checker, text)?;
        let bytes = image.encode();
        if !self.ranges.is_empty()
            && self.ranges.len() == image.blocks.len()
            && image.expansion.is_none()
            && image.schedule.is_none()
        {
            self.revision = Some(Revision {
                source: text.to_vec(),
                image,
            });
        }
        Some(bytes)
    }

    fn rebuild(&mut self, checker: &mut Checker, text: &[u16]) -> Option<Vec<u8>> {
        let Revision { source: old, image } = self.revision.as_mut()?;
        let edit = incremental::Common::find(old, text);
        let index = self
            .ranges
            .partition_point(|b| (b.end.from as usize) < edit.prefix);
        let b = self.ranges.get(index)?;
        if edit.prefix < b.first as usize || old.len() - edit.suffix > b.end.from as usize {
            return None;
        }
        let limit = text.len().checked_sub(old.len() - b.end.to as usize)?;
        let input = text.get(..limit)?;
        let mut tokens = Vec::new();
        lexer::lex_from(
            input,
            &mut tokens,
            b.start.from as usize,
            b.start.line,
            b.start.column,
            false,
        );
        let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
        let last = rows.len().checked_sub(2)?;
        if rows.last()?[0] != lexer::EOF
            || word(input, &tokens, last)? != "END_FUNCTION_BLOCK"
            || crate::lower_source::lower(input, &tokens)?.is_some()
        {
            return None;
        }
        let end = Span::at(&tokens, last)?;
        if end.to as usize != limit {
            return None;
        }
        let mut tree = Vec::new();
        parser::parse(input, &tokens, &mut tree, None);
        let unit = source::parse(input, &tokens, &tree)?;
        let [block] = unit.blocks.as_slice() else {
            return None;
        };
        if !unit.globals.is_empty()
            || !unit.others.is_empty()
            || !unit.main.body.is_empty()
            || !unit.main.vars.is_empty()
            || unit.main.name.is_some()
            || unit.config.is_some()
            || Span::at(&tokens, *block.body.first()?)?.from != b.first
            || Span::at(&tokens, block.name?)?.from != image.blocks[index].span.from
        {
            return None;
        }
        let calls = self
            .globals
            .calls
            .iter()
            .filter(|(_, (_, slot))| *slot >= image.blocks.len() as u32)
            .map(|(key, &call)| (key.clone(), call))
            .collect();
        let previous = self.previous.get(&b.id)?;
        let scratch = std::cell::Cell::new(previous.scratch.start);
        let module = previous.bindings.generate(
            checker,
            &block.body,
            image.blocks[index].span.from,
            (input, &tokens, &tree),
            (&self.globals, &calls),
            (self.hold, &scratch),
        )?;
        if scratch.get() != previous.scratch.end {
            return None;
        }
        // Nothing below this point can fail. Keep the previous unit intact
        // for full recompilation if a check above declined the edit.
        let before = b.end;
        let shift = |span: &mut Span| {
            if span.from < before.from {
                return;
            }
            span.from = span.from - before.from + end.from;
            span.to = span.to - before.from + end.from;
            if span.line == before.line {
                span.column = span.column - before.column + end.column;
            }
            span.line = span.line - before.line + end.line;
        };
        image.blocks[index].module = module;
        image.reused = image.blocks.len() as u32 - 1;
        image.moved = if end.from == before.from {
            0
        } else {
            image.reused - index as u32
        };
        if end.from != before.from || end.line != before.line || end.column != before.column {
            for record in image.blocks[index + 1..]
                .iter_mut()
                .chain([&mut image.main, &mut image.globals])
                .chain(&mut image.others)
            {
                shift(&mut record.span);
                for field in &mut record.fields {
                    shift(&mut field.span);
                }
            }
            self.ranges[index].end = end;
            for next in &mut self.ranges[index + 1..] {
                shift(&mut next.start);
                shift(&mut next.end);
                next.first = next.first - before.from + end.from;
            }
        }
        old.clear();
        old.extend_from_slice(text);
        Some(image.encode())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_text_edits_keep_private_buffers_separate() {
        let mut compiler = Session::default();
        let mut checker = Checker::default();
        let source=format!("(*{}*) FUNCTION_BLOCK A VAR_OUTPUT n:INT; END_VAR n:=X1; END_FUNCTION_BLOCK
            FUNCTION_BLOCK B VAR_OUTPUT y:INT; END_VAR y:=STRING_TO_INT(LEFT('9876',LIMIT(0,2,4))); END_FUNCTION_BLOCK
            VAR a1:A; b1:B; END_VAR a1(); b1();", "x".repeat(incremental::MIN_DOCUMENT));
        for expr in [
            "1",
            "STRING_TO_INT(LEFT('123', LIMIT(0, 1, 2)))",
            "STRING_TO_INT(LEFT('12345678901234567890', LIMIT(0, 2, 5)))",
            "STRING_TO_INT(LEFT('234', LIMIT(0, 2, 5)))",
            "3",
        ] {
            let text = source
                .replace("X1", expr)
                .encode_utf16()
                .collect::<Vec<_>>();
            let mut edited = compiler.build(&mut checker, &text).unwrap();
            edited[16..24].fill(0);
            let clean = Session::default()
                .build(&mut Checker::default(), &text)
                .unwrap();
            assert!(edited == clean, "stale expression scratch after {expr}");
        }
    }

    #[test]
    fn edited_blocks_match_a_clean_build_including_positions() {
        let source = format!(
            "(*{}*) FUNCTION_BLOCK A VAR_OUTPUT n:DINT; END_VAR n:=n+1; END_FUNCTION_BLOCK \
             FUNCTION_BLOCK B VAR_OUTPUT y:DINT; END_VAR y:=y+2; END_FUNCTION_BLOCK\n\
             VAR a1:A; b1:B; END_VAR a1(); b1();",
            "x".repeat(incremental::MIN_DOCUMENT)
        );
        let mut compiler = Session::default();
        let mut checker = Checker::default();
        let edited = source.replace("n+1", "n+\n123 (* 📦 *)");
        let both = edited.replace("y+2", "y+4096");
        let cases = [
            source.clone(),
            edited,
            both.clone(),
            both.replace("n+\n123 (* 📦 *)", "n-5"),
            both.replace("y+4096", "y AND 4"),
            both.replace("n:DINT", "n:INT"),
            both.replace("n+\n123", "n+1; END_FUNCTION_BLOCK (*"),
            source,
        ];
        for (i, text) in cases.iter().enumerate() {
            let text: Vec<_> = text.encode_utf16().collect();
            let mut built = compiler.build(&mut checker, &text);
            if (1..=3).contains(&i) {
                assert_ne!(compiler.document.text, text, "unexpected full parse {i}");
                let bytes = built.as_ref().unwrap();
                assert_eq!(&bytes[16..20], 1u32.to_le_bytes());
                assert_eq!(&bytes[20..24], u32::from(i != 2).to_le_bytes());
            }
            if let Some(bytes) = &mut built {
                bytes[16..24].fill(0);
            }
            let fresh = Session::default().build(&mut Checker::default(), &text);
            assert!(built == fresh, "stale image at edit {i}");
        }
    }
}
