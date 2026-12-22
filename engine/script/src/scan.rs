//! Scan loops have literal bounds or a declared array length. Updates read
//! the old state. Writes run separately, after all updates have committed.
use super::{Compiler, Reg, Result, Symbol, Token, Tokens, code, limits};
use std::collections::BTreeMap;

pub(super) const GATHER: usize = 31;
pub(super) const SCATTER: usize = 32;
const LOOP: usize = 33;
pub(super) const INPUT_RANGE: usize = 34;
pub(super) const OUTPUT_RANGE: usize = 35;
pub(super) const COMMIT_RANGE: usize = 36;
pub(super) const INDEX: usize = 37;
pub(super) const FLOOR: usize = 38;
pub(super) const ATAN2: usize = 39;

#[derive(Clone, Copy)]
enum Bound<'a> {
    Literal(usize),
    Length(Token<'a>),
}

impl<'a> Bound<'a> {
    fn parse(tokens: &mut Tokens<'a>) -> Result<Self> {
        let at = tokens.next();
        if at.text == "len" {
            tokens.expect("(")?;
            let id = tokens.name()?;
            tokens.expect(")")?;
            return Ok(Self::Length(id));
        }
        at.text.parse().map(Self::Literal).map_err(|_| {
            at.error(
                code::INVALID_VALUE,
                "Use a nonnegative integer or len(array) as a bound",
            )
        })
    }

    fn resolve(self, c: &Compiler) -> Result<usize> {
        match self {
            Self::Literal(n) => Ok(n),
            Self::Length(id) => {
                let ty =
                    c.io.arrays
                        .get(id.text)
                        .copied()
                        .or_else(|| match c.symbols.get(id.text) {
                            Some(Symbol::State(i)) => Some(c.states[*i].ty),
                            _ => None,
                        })
                        .ok_or_else(|| {
                            id.error(code::TYPE_MISMATCH, "Expected an array port or state")
                        })?;
                Ok(c.types.elements(ty, id)?.1)
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Iteration<'a> {
    id: Token<'a>,
    start: Bound<'a>,
    end: Bound<'a>,
}

pub(super) struct Assignment<'a> {
    pub id: Token<'a>,
    pub write: bool,
    loops: Vec<Iteration<'a>>,
    tokens: Tokens<'a>,
}

impl<'a> Assignment<'a> {
    pub fn new(
        keyword: Token,
        id: Token<'a>,
        tokens: &mut Tokens<'a>,
        loops: &[Iteration<'a>],
    ) -> Result<Self> {
        if !matches!(tokens.peek().text, "[" | ".") {
            return Err(id.error(
                code::INVALID_TARGET,
                "A loop must target an array element or a record field",
            ));
        }
        Ok(Self {
            id,
            write: keyword.text == "write",
            loops: loops.to_vec(),
            tokens: tokens.body()?,
        })
    }
}

pub(super) fn parse_loop<'a>(
    tokens: &mut Tokens<'a>,
    loops: &mut Vec<Iteration<'a>>,
    assignments: &mut Vec<Assignment<'a>>,
) -> Result<()> {
    let id = tokens.name()?;
    if loops.len() >= limits::LOOP_DEPTH {
        return Err(id.error(code::LIMIT, "Scan loops exceed eight levels"));
    }
    tokens.expect("in")?;
    let start = Bound::parse(tokens)?;
    tokens.expect("..")?;
    let end = Bound::parse(tokens)?;
    tokens.expect("{")?;
    loops.push(Iteration { id, start, end });
    let first = assignments.len();
    while !tokens.take("}") {
        let at = tokens.next();
        match at.text {
            "next" | "write" => {
                assignments.push(Assignment::new(at, tokens.name()?, tokens, loops)?)
            }
            "for" => parse_loop(tokens, loops, assignments)?,
            _ => {
                return Err(at.error(
                    code::SYNTAX,
                    "Expected indexed next, write or for in a scan loop",
                ));
            }
        }
    }
    if assignments.len() == first {
        return Err(id.error(code::INVALID_TARGET, "Expected a loop body"));
    }
    loops.pop();
    Ok(())
}

type Range<'a> = (Token<'a>, usize, usize, usize);

impl<'a> Compiler<'a> {
    pub(super) fn reserve(&mut self, at: Token, n: usize) -> Result<usize> {
        let base = self.registers.len();
        if base + n > limits::REGISTERS {
            return Err(at.error(code::LIMIT, "Logic exceeds the register limit"));
        }
        self.registers.resize(base + n, 0.);
        Ok(base)
    }

    pub(super) fn extra(
        &mut self,
        at: Token,
        op: usize,
        dst: usize,
        a: usize,
        b: usize,
        c: usize,
    ) -> Result<()> {
        if self.code.len() >= limits::INSTRUCTIONS * 5 {
            return Err(at.error(code::LIMIT, "Logic exceeds the instruction budget"));
        }
        self.code.extend([op, dst, a, b, c]);
        Ok(())
    }

    pub(super) fn begin_loop(
        &mut self,
        id: Token,
        start: usize,
        end: usize,
    ) -> Result<(usize, Reg)> {
        if start >= end {
            return Err(id.error(
                code::INVALID_VALUE,
                "Loop range must be nonempty and increasing",
            ));
        }
        if end > limits::ITERATIONS {
            return Err(id.error(code::LIMIT, "Loop bound exceeds the scan budget"));
        }
        let index = self.register(false, 0.);
        self.extra(id, LOOP, index.slot, start, end, 0)?;
        Ok((self.code.len() - 1, index))
    }

    pub(super) fn end_loop(&mut self, offset: usize) {
        self.code[offset] = (self.code.len() - offset - 1) / 5;
    }

    /// Prepare private scratch for a partial assignment. An untouched state
    /// element holds its value. An untouched output is zero for this scan.
    pub(super) fn scratch(
        &mut self,
        id: Token,
        source: Option<usize>,
        width: usize,
    ) -> Result<usize> {
        let base = self.reserve(id, width)?;
        let (start, index) = self.begin_loop(id, 0, width)?;
        let value = if let Some(src) = source {
            let tmp = self.register(false, 0.);
            self.extra(id, GATHER, tmp.slot, src, index.slot, width)?;
            tmp
        } else {
            self.literal(false, 0.)
        };
        self.extra(id, SCATTER, base, index.slot, value.slot, width)?;
        self.end_loop(start);
        Ok(base)
    }

    pub(super) fn indexed(
        &mut self,
        items: &[Assignment<'a>],
        write: bool,
    ) -> Result<Vec<Range<'a>>> {
        let mut scratch = BTreeMap::new();
        let mut ranges = Vec::new();
        for item in items.iter().filter(|item| item.write == write) {
            let id = item.id;
            let (ty, dest) =
                match (write, self.symbols.get(id.text)) {
                    (false, Some(Symbol::State(i))) => {
                        (self.states[*i].ty, self.states[*i].regs[0].slot)
                    }
                    (true, Some(Symbol::Output(i, _))) => (
                        *self.io.arrays.get(id.text).ok_or_else(|| {
                            id.error(code::TYPE_MISMATCH, "Expected an array output")
                        })?,
                        *i,
                    ),
                    _ => {
                        return Err(id.error(
                            code::INVALID_TARGET,
                            if write {
                                "Expected an output for write"
                            } else {
                                "Expected a state for next"
                            },
                        ));
                    }
                };
            let width = self.types.width(ty);
            if let std::collections::btree_map::Entry::Vacant(slot) = scratch.entry(id.text) {
                let base = self.scratch(id, (!write).then_some(dest), width)?;
                ranges.push((id, dest, base, width));
                slot.insert((ty, base));
            }
        }

        // Share loop headers within a phase. A later iteration can write a
        // cell that an earlier one touched through a different subscript.
        let mut active: Vec<(Token, usize)> = Vec::new();
        for item in items.iter().filter(|item| item.write == write) {
            let id = item.id;
            let (ty, base) = scratch[id.text];
            let common = active
                .iter()
                .zip(&item.loops)
                .take_while(|((at, _), iter)| at.offset == iter.id.offset)
                .count();
            for (index, offset) in active.drain(common..).rev() {
                self.end_loop(offset);
                self.indices.remove(index.text);
            }
            for iter in &item.loops[common..] {
                let key = iter.id.text;
                let (start, index) =
                    self.begin_loop(iter.id, iter.start.resolve(self)?, iter.end.resolve(self)?)?;
                if self.symbols.contains_key(key) || self.indices.insert(key, index).is_some() {
                    return Err(iter
                        .id
                        .error(code::DUPLICATE, format!("Duplicate loop index '{key}'")));
                }
                active.push((iter.id, start));
            }
            let mut tokens = item.tokens;
            let place = self.location(ty, &mut tokens, 0)?;
            tokens.expect("=")?;
            let value = self.expr(&mut tokens, 0, 0)?;
            self.types.require(id, value.ty, place.ty)?;
            tokens.expect(";")?;
            self.store_value(id, base, place, &value.regs)?;
        }
        for (_, offset) in active.into_iter().rev() {
            self.end_loop(offset);
        }
        self.indices.clear();
        if write {
            for &(id, dest, base, width) in &ranges {
                self.extra(id, OUTPUT_RANGE, dest, base, width, 0)?;
            }
        }
        Ok(ranges)
    }

    pub(super) fn check_scan(&self, at: Token) -> Result<()> {
        if self.code.len() / 5 > limits::INSTRUCTIONS {
            return Err(at.error(code::LIMIT, "Logic exceeds the instruction budget"));
        }
        fn work(words: &[usize], depth: usize) -> Option<usize> {
            if depth > limits::LOOP_DEPTH {
                return None;
            }
            let mut cost = 0usize;
            let mut pc = 0;
            while pc < words.len() {
                let op = words[pc];
                let (a, b, c) = (words[pc + 2], words[pc + 3], words[pc + 4]);
                pc += 5;
                cost = cost.checked_add(match op {
                    LOOP => {
                        let nested = work(&words[pc..pc + c * 5], depth + 1)?;
                        pc += c * 5;
                        (b - a).checked_mul(1 + nested)?.checked_add(1)?
                    }
                    INPUT_RANGE | OUTPUT_RANGE | COMMIT_RANGE => b,
                    _ => 1,
                })?;
                if cost > limits::SCAN_WORK {
                    return None;
                }
            }
            Some(cost)
        }
        work(&self.code, 0).ok_or_else(|| {
            at.error(
                code::LIMIT,
                "Logic exceeds the per-scan work or loop nesting budget",
            )
        })?;
        Ok(())
    }
}
