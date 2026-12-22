//! Read ST declarations, statements and expressions that parse without
//! recovery. The host handles contextual qualifiers and diagnostics.
//! It chooses which kind of root is valid at each point.
//!
//! The word per token points at [next token, node, first token, size], or
//! zero if absent. All references inside the record are relative to its
//! start, so an edit can move the whole record. Lists store a word count
//! and then their entries. See parserRust.ts.

use crate::lexer::{
    ADDR, EOF, IDENT, KW, NUM, OP, QUALIFIED, STR, STRIDE, eq_ascii, scalar_keyword,
};

mod aggregates;

pub(crate) const STMT: u32 = 1 << 31;
pub(crate) const DECL: u32 = 1 << 30;
pub(crate) const FLAGS: u32 = STMT | DECL;
pub(crate) const SHIFT: u32 = 24;
const MAX_DEPTH: usize = 48;
/// The later passes walk an expression recursively and stop at this height.
const MAX_HEIGHT: usize = 64;

/// The first place a program passes a depth limit, as a token index.
#[derive(Clone, Copy)]
pub(crate) struct TooDeep {
    pub at: usize,
    pub message: &'static str,
}
const LONG: &str = "this expression is too long here. An expression can chain about 60 operations, so assign part of it to a variable first";
const NESTED: &str = "this expression is nested too deep here. Brackets and calls can nest 48 levels, and each NOT counts as one, so assign part of it to a variable first";
const STATEMENTS: &str = "statements are nested too deep here. They can nest 48 levels, so move the inner ones to a function block or a CASE";

#[repr(u32)]
#[derive(Clone, Copy)]
pub(crate) enum Kind {
    Atom = 1,
    Member,
    Index,
    Unary,
    Binary,
    Call,
    Method,
    Assign,
    Block,
    Jump,
    If,
    While,
    Repeat,
    For,
    Case,
    Declaration,
    Structure,
    Array,
    Bound,
    ArrayInit,
    StructInit,
}

type Id = u32;

/// Both the parser's recursion and the depth of left-associated trees must
/// be bounded. The latter matters when a host projects the tree recursively.
#[derive(Clone, Copy)]
struct Expr {
    id: Id,
    height: usize,
}

struct Parser<'a> {
    source: &'a [u16],
    tokens: &'a [u32],
    at: usize,
    start: usize,
    record: usize,
    nodes: &'a mut Vec<u32>,
    lists: Vec<u32>,
    deep: Option<TooDeep>,
}

#[derive(Default)]
pub struct Cache {
    count: usize,
    words: Vec<u32>,
}

impl Cache {
    // Keep the token after a prefix root, since it may extend an expression.
    // Keep the preceding token at the suffix too, since it determines context.
    fn previous(
        &self,
        at: usize,
        count: usize,
        prefix: usize,
        suffix: usize,
    ) -> Option<(u32, &[u32])> {
        let old = if at < prefix {
            at
        } else if count - at < suffix {
            self.count.checked_sub(count - at)?
        } else {
            return None;
        };
        let key = *self.words.get(old)?;
        let root = (key & !FLAGS) as usize;
        if root == 0 || (at < prefix && self.words[root] as usize >= prefix) {
            return None;
        }
        Some((
            key & FLAGS,
            &self.words[root..root + self.words[root + 3] as usize],
        ))
    }
}

pub fn parse(
    source: &[u16],
    tokens: &[u32],
    out: &mut Vec<u32>,
    cache: Option<(&mut Cache, usize, usize)>,
) -> usize {
    read(source, tokens, out, cache).0
}

/// Asked only about a program that did not compile and has no other error.
pub(crate) fn too_deep(source: &[u16], tokens: &[u32]) -> Option<TooDeep> {
    read(source, tokens, &mut Vec::new(), None).1
}

fn read(
    source: &[u16],
    tokens: &[u32],
    out: &mut Vec<u32>,
    cache: Option<(&mut Cache, usize, usize)>,
) -> (usize, Option<TooDeep>) {
    out.clear();
    let end = tokens
        .as_chunks::<STRIDE>()
        .0
        .iter()
        .position(|row| row[0] == EOF);
    let Some(end) = end.filter(|&n| n < 1 << SHIFT) else {
        if let Some((cached, _, _)) = cache {
            *cached = Cache::default();
        }
        return (0, None);
    };
    let count = end + 1;
    if let Some((old, _, _)) = &cache {
        out.reserve(old.words.len().min(count * 4));
    }
    out.resize(count, 0);
    let mut parser = Parser {
        source,
        tokens,
        at: 0,
        start: 0,
        record: 0,
        nodes: out,
        lists: Vec::new(),
        deep: None,
    };
    // A failed attempt discards its nodes and keeps the advanced cursor.
    // Even a file of incomplete nested blocks is read only once.
    let mut reused = 0;
    while parser.at < end {
        let start = parser.at;
        let mark = parser.nodes.len();
        if let Some((old, prefix, suffix)) = &cache
            && let Some((flag, record)) = old.previous(start, count, *prefix, *suffix)
        {
            parser.at += (record[0] - record[2]) as usize;
            parser.nodes[start] = mark as u32 | flag;
            parser.nodes.extend_from_slice(record);
            parser.nodes[mark] = parser.at as u32;
            parser.nodes[mark + 2] = start as u32;
            reused += 1;
            continue;
        }
        parser.start = start;
        parser.record = mark;
        parser.nodes.extend([0; 4]);
        let (kind, root) = if parser.after_expression_start() {
            (0, parser.expr(1, 0).map(|e| e.id))
        } else if parser.kind(start) == IDENT
            && (parser.matches(start + 1, OP, b":") || parser.matches(start + 1, OP, b","))
        {
            (DECL, parser.declaration())
        } else {
            (STMT, parser.statement(0))
        };
        if let Some(id) = root {
            parser.nodes[start] = mark as u32 | kind;
            let size = parser.nodes.len() - mark;
            parser.nodes[mark..mark + 4].copy_from_slice(&[
                parser.at as u32,
                id,
                start as u32,
                size as u32,
            ]);
        } else {
            parser.nodes.truncate(mark);
            parser.lists.clear();
            parser.at = parser.at.max(start + 1);
        }
    }
    let deep = parser.deep;
    if let Some((old, _, _)) = cache {
        old.count = count;
        old.words.clone_from(out);
    }
    (reused, deep)
}

impl Parser<'_> {
    fn limit(&mut self, at: usize, message: &'static str) {
        self.deep.get_or_insert(TooDeep { at, message });
    }

    fn kind(&self, at: usize) -> u32 {
        self.tokens.get(at * STRIDE).copied().unwrap_or(EOF)
    }

    fn raw(&self, at: usize) -> &[u16] {
        let row = &self.tokens[at * STRIDE..];
        &self.source[row[1] as usize..row[2] as usize]
    }

    fn matches(&self, at: usize, kind: u32, spelling: &[u8]) -> bool {
        self.kind(at) == kind && eq_ascii(self.raw(at), spelling)
    }

    fn op(&self, op: &[u8]) -> bool {
        self.matches(self.at, OP, op)
    }

    fn kw(&self, kw: &[u8]) -> bool {
        self.matches(self.at, KW, kw)
    }

    fn take(&mut self, kind: u32, spelling: &[u8]) -> Option<()> {
        if !self.matches(self.at, kind, spelling) {
            return None;
        }
        self.at += 1;
        Some(())
    }

    fn after_expression_start(&self) -> bool {
        if self.at == 0 {
            return false;
        }
        let prev = self.at - 1;
        self.matches(prev, OP, b":=")
            || self.matches(prev, OP, b"=>")
            || self.matches(prev, KW, b"ELSIF")
            || self.matches(prev, KW, b"UNTIL")
    }

    fn node(&mut self, kind: Kind, at: usize, children: &[u32]) -> Id {
        let id = (self.nodes.len() - self.record) as Id;
        self.nodes
            .push((kind as u32) << SHIFT | (at - self.start) as u32);
        self.nodes.extend_from_slice(children);
        id
    }

    fn list(&mut self, mark: usize) -> Id {
        let id = (self.nodes.len() - self.record) as Id;
        self.nodes.push((self.lists.len() - mark) as u32);
        self.nodes.extend_from_slice(&self.lists[mark..]);
        self.lists.truncate(mark);
        id
    }

    fn precedence(&self) -> u8 {
        match self.kind(self.at) {
            KW => {
                let word = self.raw(self.at);
                if eq_ascii(word, b"OR") {
                    1
                } else if eq_ascii(word, b"XOR") {
                    2
                } else if eq_ascii(word, b"AND") || eq_ascii(word, b"&") {
                    3
                } else if eq_ascii(word, b"MOD") {
                    6
                } else {
                    0
                }
            }
            OP => match self.raw(self.at) {
                [60..=62] | [60, 61 | 62] | [62, 61] => 4, // < = > <= <> >=
                [43 | 45] => 5,                            // + -
                [42 | 47] => 6,                            // * /
                [42, 42] => 7,                             // **
                _ => 0,
            },
            _ => 0,
        }
    }

    fn expr(&mut self, min: u8, depth: usize) -> Option<Expr> {
        if depth > MAX_DEPTH {
            self.limit(self.at, NESTED);
            return None;
        }
        let start = self.at;
        let mut left = if self.op(b"-") || self.op(b"+") || (min <= 4 && self.kw(b"NOT")) {
            // NOT applies to the comparison. A sign binds tighter than **.
            let binding = if self.kw(b"NOT") { 4 } else { 8 };
            self.at += 1;
            let arg = self.expr(binding, depth + 1)?;
            Expr {
                id: self.node(Kind::Unary, start, &[arg.id]),
                height: arg.height + 1,
            }
        } else if self.op(b"(") {
            self.at += 1;
            let inner = self.expr(1, depth + 1)?;
            self.take(OP, b")")?;
            inner
        } else if self.kind(start) == IDENT && self.matches(start + 1, OP, b"(") {
            self.at += 1;
            self.call(start, None, depth)?
        } else if matches!(self.kind(start), IDENT | ADDR) {
            let p = self.place(depth)?;
            if self.kind(start) == IDENT
                && self.op(b"(")
                && self.nodes[self.record + p.id as usize] >> SHIFT == Kind::Member as u32
            {
                self.call(start, Some(p), depth)?
            } else {
                p
            }
        } else if matches!(self.kind(start), NUM | STR | QUALIFIED)
            || self.kw(b"TRUE")
            || self.kw(b"FALSE")
        {
            self.at += 1;
            Expr {
                id: self.node(Kind::Atom, start, &[]),
                height: 1,
            }
        } else {
            return None;
        };
        loop {
            let priority = self.precedence();
            if priority < min {
                // The host gives a specific error for unsupported operators.
                if min == 1 && matches!(self.kind(self.at), IDENT | QUALIFIED) {
                    return None;
                }
                return Some(left);
            }
            let op = self.at;
            self.at += 1;
            let right = self.expr(priority + 1, depth + 1)?;
            let height = 1 + left.height.max(right.height);
            if height > MAX_HEIGHT {
                self.limit(op, LONG);
            }
            if height > 256 {
                return None;
            }
            left = Expr {
                id: self.node(Kind::Binary, op, &[left.id, right.id]),
                height,
            };
        }
    }

    fn place(&mut self, depth: usize) -> Option<Expr> {
        let start = self.at;
        if !matches!(self.kind(start), IDENT | ADDR) {
            return None;
        }
        self.at += 1;
        let mut p = Expr {
            id: self.node(Kind::Atom, start, &[]),
            height: 1,
        };
        loop {
            if p.height > 256 || self.op(b"^") {
                return None;
            }
            if self.take(OP, b".").is_some() {
                // Bit access and qualified members also affect the surrounding
                // parser's metadata. Leave the entire statement to it.
                if !matches!(self.kind(self.at), IDENT | KW) {
                    return None;
                }
                p.id = self.node(Kind::Member, self.at, &[p.id]);
                self.at += 1;
            } else if self.take(OP, b"[").is_some() {
                let mark = self.lists.len();
                loop {
                    let index = self.expr(1, depth + 1)?;
                    p.height = p.height.max(index.height);
                    self.lists.push(index.id);
                    if self.take(OP, b",").is_none() {
                        break;
                    }
                }
                self.take(OP, b"]")?;
                let indices = self.list(mark);
                p.id = self.node(Kind::Index, start, &[p.id, indices]);
            } else {
                return Some(p);
            }
            p.height += 1;
        }
    }

    fn named_arg(&self) -> bool {
        self.kind(self.at) == IDENT
            && (self.matches(self.at + 1, OP, b":=") || self.matches(self.at + 1, OP, b"=>"))
    }

    fn call(&mut self, start: usize, target: Option<Expr>, depth: usize) -> Option<Expr> {
        self.take(OP, b"(")?;
        let mark = self.lists.len();
        let formal = self.named_arg();
        let mut height = target.map_or(0, |e| e.height);
        while !self.op(b")") {
            let arg = self.at;
            let mut output = false;
            if formal {
                if !self.named_arg() {
                    return None;
                }
                self.at += 1;
                output = self.op(b"=>");
                self.at += 1;
                // A named slot left empty retains its previous value.
                if self.op(b")") || self.take(OP, b",").is_some() {
                    continue;
                }
            }
            let value = if target.is_some() && output {
                self.place(depth)?
            } else {
                self.expr(1, depth + 1)?
            };
            height = height.max(value.height);
            self.lists.extend([
                (arg - self.start) as u32 | ((output as u32) << 31),
                value.id,
            ]);
            if self.take(OP, b",").is_none() {
                break;
            }
        }
        self.take(OP, b")")?;
        let args = self.list(mark);
        let kind = if target.is_some() {
            Kind::Method
        } else {
            Kind::Call
        };
        let id = self.node(
            kind,
            start,
            &[args, formal as u32, target.map_or(0, |e| e.id)],
        );
        Some(Expr {
            id,
            height: height + 1,
        })
    }

    // Keep the index of the sign, when present, so both consumers can
    // recover the literal exactly from the token stream.
    fn case_integer(&mut self) -> Option<i128> {
        let negative = self.take(OP, b"-").is_some();
        if !negative {
            self.take(OP, b"+");
        }
        if self.kind(self.at) != NUM {
            return None;
        }
        let text = String::from_utf16(self.raw(self.at))
            .ok()?
            .to_ascii_uppercase();
        if negative && text.contains("#-") {
            return None;
        }
        let value = crate::source_body::numeric::case_label(&text, negative)?;
        self.at += 1;
        Some(value)
    }

    fn statement(&mut self, depth: usize) -> Option<Id> {
        if depth > MAX_DEPTH {
            self.limit(self.at, STATEMENTS);
            return None;
        }
        let start = self.at;
        if matches!(self.kind(start), IDENT | ADDR) {
            if self.matches(start, IDENT, b"LADDER") && !self.matches(start + 1, OP, b":=") {
                return None;
            }
            let p = self.place(0)?;
            let id = if self.op(b"(") {
                let call = self.call(start, Some(p), 0)?;
                self.nodes[self.record + call.id as usize] =
                    (Kind::Block as u32) << SHIFT | (start - self.start) as u32;
                call.id
            } else {
                self.take(OP, b":=")?;
                let value = self.expr(1, 0)?;
                self.node(Kind::Assign, start, &[p.id, value.id])
            };
            self.take(OP, b";")?;
            return Some(id);
        }
        if self.kind(start) != KW {
            return None;
        }
        let id = if self.kw(b"EXIT") || self.kw(b"RETURN") || self.kw(b"CONTINUE") {
            self.at += 1;
            self.take(OP, b";")?;
            return Some(self.node(Kind::Jump, start, &[]));
        } else if self.kw(b"IF") {
            let mark = self.lists.len();
            loop {
                self.at += 1;
                let cond = self.expr(1, 0)?;
                self.take(KW, b"THEN")?;
                self.arm(cond.id, depth)?;
                if !self.kw(b"ELSIF") {
                    break;
                }
            }
            if self.take(KW, b"ELSE").is_some() {
                self.arm(0, depth)?;
            }
            self.take(KW, b"END_IF")?;
            let arms = self.list(mark);
            self.node(Kind::If, start, &[arms])
        } else if self.take(KW, b"WHILE").is_some() {
            let cond = self.expr(1, 0)?;
            self.take(KW, b"DO")?;
            let body = self.body(depth)?;
            self.take(KW, b"END_WHILE")?;
            self.node(Kind::While, start, &[cond.id, body])
        } else if self.take(KW, b"REPEAT").is_some() {
            let body = self.body(depth)?;
            self.take(KW, b"UNTIL")?;
            let cond = self.expr(1, 0)?;
            self.take(KW, b"END_REPEAT")?;
            self.node(Kind::Repeat, start, &[cond.id, body])
        } else if self.take(KW, b"FOR").is_some() {
            if self.kind(self.at) != IDENT {
                return None;
            }
            self.at += 1;
            self.take(OP, b":=")?;
            let from = self.expr(1, 0)?;
            self.take(KW, b"TO")?;
            let to = self.expr(1, 0)?;
            let by = if self.take(KW, b"BY").is_some() {
                self.expr(1, 0)?.id
            } else {
                0
            };
            self.take(KW, b"DO")?;
            let body = self.body(depth)?;
            self.take(KW, b"END_FOR")?;
            self.node(Kind::For, start, &[from.id, to.id, by, body])
        } else if self.take(KW, b"CASE").is_some() {
            let selector = self.expr(1, 0)?;
            self.take(KW, b"OF")?;
            let mark = self.lists.len();
            while !self.kw(b"ELSE") && !self.kw(b"END_CASE") {
                let labels = self.lists.len();
                loop {
                    self.lists.push((self.at - self.start) as u32);
                    if matches!(self.kind(self.at), IDENT | QUALIFIED) {
                        self.at += 1;
                    } else {
                        let lo = self.case_integer()?;
                        if self.take(OP, b"..").is_some() && self.case_integer()? < lo {
                            crate::diagnostics::record_tok(
                                self.tokens,
                                self.at.saturating_sub(1),
                                false,
                                || "CASE range must be ascending".into(),
                            );
                            return None;
                        }
                    }
                    if self.take(OP, b",").is_none() {
                        break;
                    }
                }
                self.take(OP, b":")?;
                let labels = self.list(labels);
                self.arm(labels, depth)?;
            }
            if self.take(KW, b"ELSE").is_some() {
                self.arm(0, depth)?;
            }
            self.take(KW, b"END_CASE")?;
            let arms = self.list(mark);
            self.node(Kind::Case, start, &[arms, selector.id])
        } else {
            return None;
        };
        self.take(OP, b";");
        Some(id)
    }

    fn arm(&mut self, condition: Id, depth: usize) -> Option<()> {
        let start = self.at;
        let body = self.body(depth)?;
        self.lists.extend([
            condition,
            body,
            (start - self.start) as u32,
            (self.at - self.start) as u32,
        ]);
        Some(())
    }

    fn body(&mut self, depth: usize) -> Option<Id> {
        let mark = self.lists.len();
        loop {
            if self.take(OP, b";").is_some() {
                continue;
            }
            if self.kw(b"ELSE")
                || self.kw(b"ELSIF")
                || self.kw(b"END_IF")
                || self.kw(b"END_FOR")
                || self.kw(b"END_WHILE")
                || self.kw(b"UNTIL")
                || self.kw(b"END_CASE")
                || matches!(self.kind(self.at), NUM | QUALIFIED)
                || self.matches(self.at, OP, b"-")
                || self.matches(self.at, OP, b"+")
                || (self.kind(self.at) == IDENT
                    && (self.matches(self.at + 1, OP, b":") || self.matches(self.at + 1, OP, b",")))
            {
                return Some(self.list(mark));
            }
            let stmt = self.statement(depth + 1)?;
            self.lists.push(stmt);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{incremental::Document, lexer};

    #[test]
    fn shifted_statement_records_match_a_clean_parse() {
        let mut doc = Document::default();
        let mut cache = Cache::default();
        let mut full = Vec::new();
        let mut edited = Vec::new();
        let side =
            "IF run THEN arr[i] := f(input := 4); ELSE motor(Q => done); END_IF;\r\n".repeat(80);
        for (index, edit) in [
            "x := 1;",
            "x := 1 + 2;\ny := 3;",
            "x := ;",
            "IF ready THEN\n x := 3; END_IF",
            "(* a comment with ; *) x := 1;",
            "",
        ]
        .iter()
        .enumerate()
        {
            let source: Vec<_> = format!("{side}{edit}\n{side}").encode_utf16().collect();
            let (tokens, ranges) = doc.read(&source);
            let (prefix, suffix) = ranges.unwrap();
            let hits = parse(
                &source,
                tokens,
                &mut edited,
                Some((&mut cache, prefix, suffix)),
            );
            parse(&source, tokens, &mut full, None);
            assert_eq!(edited, full, "edit {edit}");
            if index == 0 {
                assert_eq!(hits, 0);
            } else {
                assert!(
                    hits >= 156,
                    "only {hits} of the 160 unchanged IFs were reused"
                );
            }
        }
    }

    #[test]
    fn unfinished_and_deep_trees_discard_tentative_nodes() {
        for text in ["x := a + ;", "IF a THEN x := b;", "x := (", "z := a.2;"] {
            let source: Vec<_> = text.encode_utf16().collect();
            let mut tokens = Vec::new();
            lexer::lex(&source, &mut tokens);
            let mut result = Vec::new();
            parse(&source, &tokens, &mut result, None);
            assert_eq!(result, vec![0; tokens.len() / STRIDE]);
        }
        let source: Vec<_> = "IF a THEN ".repeat(10_000).encode_utf16().collect();
        let mut tokens = Vec::new();
        lexer::lex(&source, &mut tokens);
        let mut result = Vec::new();
        parse(&source, &tokens, &mut result, None);
        assert_eq!(result, vec![0; tokens.len() / STRIDE]);
    }
}
