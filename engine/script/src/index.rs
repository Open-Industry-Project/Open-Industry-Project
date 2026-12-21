//! A projection has a static field offset plus an optional runtime index.
//! Invalid indices must miss the entire object, including a nested array.
use super::{
    Compiler, Op, Reg, Result, Token, Tokens, code,
    scan::{GATHER, INDEX, SCATTER},
    values::{Ty, Val},
};

pub(super) struct Location {
    pub ty: Ty,
    pub offset: usize,
    pub index: Option<usize>,
    span: usize,
}

enum Subscript {
    Constant(usize),
    Dynamic(usize),
}

pub(super) fn contiguous(regs: &[Reg]) -> bool {
    regs.iter()
        .enumerate()
        .all(|(i, r)| r.slot == regs[0].slot + i)
}

impl<'a> Compiler<'a> {
    /// A function argument can alias an input or a caller's local. Give it
    /// writable storage before a loop starts changing it in place.
    pub(super) fn private_copy(&mut self, at: Token, mut value: Val) -> Result<Val> {
        let regs = &mut value.regs;
        self.spend(at, regs.len())?;
        let start = regs[0].slot;
        let base = if regs.len() > 8 && contiguous(regs) {
            self.scratch(at, Some(start), regs.len())?
        } else if regs.len() > 8 && regs.iter().all(|r| r.slot == start) {
            self.dense(at, regs)?
        } else {
            let base = self.reserve(at, regs.len())?;
            for (i, r) in regs.iter().enumerate() {
                self.emit(at, Op::Copy, base + i, r.slot, 0, 0)?;
            }
            base
        };
        for (i, r) in regs.iter_mut().enumerate() {
            r.slot = base + i;
        }
        Ok(value)
    }

    pub(super) fn dense(&mut self, at: Token, regs: &[Reg]) -> Result<usize> {
        let start = regs[0].slot;
        if contiguous(regs) {
            return Ok(start);
        }
        let base = self.reserve(at, regs.len())?;
        if regs.len() > 8 && regs.iter().all(|r| r.slot == start) {
            let (header, index) = self.begin_loop(at, 0, regs.len())?;
            self.extra(at, SCATTER, base, index.slot, start, regs.len())?;
            self.end_loop(header);
        } else {
            for (i, r) in regs.iter().enumerate() {
                self.emit(at, Op::Copy, base + i, r.slot, 0, 0)?;
            }
        }
        Ok(base)
    }

    fn subscript(&mut self, tokens: &mut Tokens<'a>, depth: u8, n: usize) -> Result<Subscript> {
        let at = tokens.peek();
        let single = tokens.0.get(1).is_some_and(|t| t.text == "]");
        if single
            && let Some(i) = self.functions.static_index(at.text)
            && i < n
        {
            tokens.next();
            return Ok(Subscript::Constant(i));
        }
        let i = if single && !at.is_name() {
            tokens.next().number()?
        } else {
            let outer = std::mem::replace(&mut self.constant_index, true);
            let arg = self.expr(tokens, 0, depth)?.check(at, false)?;
            let constant = std::mem::replace(&mut self.constant_index, outer);
            let Some(i) = self.known(arg.slot).filter(|_| constant) else {
                return Ok(Subscript::Dynamic(arg.slot));
            };
            i
        };
        if i < 0. || i.fract() != 0. || i >= n as f64 {
            return Err(at.error(
                code::INVALID_VALUE,
                format!("Index {i} outside length {n} or fractional"),
            ));
        }
        Ok(Subscript::Constant(i as usize))
    }

    pub(super) fn location(
        &mut self,
        mut ty: Ty,
        tokens: &mut Tokens<'a>,
        depth: u8,
    ) -> Result<Location> {
        let total = self.types.width(ty);
        let mut offset = 0;
        let mut index = None;
        loop {
            if tokens.take(".") {
                let (elem, delta) = self.types.member(ty, tokens.name()?)?;
                offset += delta;
                ty = elem;
            } else if tokens.take("[") {
                let at = tokens.peek();
                let (elem, n) = self.types.elements(ty, at)?;
                let width = self.types.width(elem);
                match self.subscript(tokens, depth, n)? {
                    Subscript::Constant(i) => offset += i * width,
                    Subscript::Dynamic(arg) => {
                        let mut position = arg;
                        // In a singleton outer array, an unchecked negative inner
                        // index could cancel the invalid outer index sentinel.
                        if width != 1 || n != total || index.is_some() {
                            let slot = self.register(false, 0.).slot;
                            self.extra(at, INDEX, slot, arg, n, width)?;
                            position = slot;
                            if n * width < total {
                                let bound = self.literal(false, (n * width) as f64);
                                let invalid = self.literal(false, total as f64);
                                let valid = self.calc(at, Op::Lt, true, position, bound.slot, 0)?;
                                position = self
                                    .calc(
                                        at,
                                        Op::Select,
                                        false,
                                        valid.slot,
                                        position,
                                        invalid.slot,
                                    )?
                                    .slot;
                            }
                        }
                        index = Some(if let Some(old) = index {
                            self.calc(at, Op::Add, false, old, position, 0)?.slot
                        } else {
                            position
                        });
                    }
                }
                tokens.expect("]")?;
                ty = elem;
            } else {
                break;
            }
        }
        Ok(Location {
            ty,
            offset,
            index,
            span: total - offset - self.types.width(ty) + 1,
        })
    }

    pub(super) fn project(
        &mut self,
        at: Token,
        value: Val,
        tokens: &mut Tokens<'a>,
        depth: u8,
    ) -> Result<Val> {
        let p = self.location(value.ty, tokens, depth)?;
        self.project_location(at, value, p)
    }

    pub(super) fn project_location(&mut self, at: Token, value: Val, p: Location) -> Result<Val> {
        let width = self.types.width(p.ty);
        let mut regs = value.regs[p.offset..p.offset + width].to_vec();
        if p.index.is_some() {
            let base = self.dense(at, &value.regs)? + p.offset;
            for (i, reg) in regs.iter_mut().enumerate() {
                reg.slot = base + i;
            }
        }
        self.load_value(at, p, regs)
    }

    // Ports and state are contiguous. A single indexed read need only carry
    // the element's registers through the compiler, even in a wide array.
    pub(super) fn load_value(&mut self, at: Token, p: Location, mut regs: Vec<Reg>) -> Result<Val> {
        if let Some(index) = p.index {
            for reg in &mut regs {
                let dst = self.register(reg.bit, 0.);
                self.extra(at, GATHER, dst.slot, reg.slot, index, p.span)?;
                *reg = dst;
            }
        }
        Ok(Val { ty: p.ty, regs })
    }

    pub(super) fn store_value(
        &mut self,
        at: Token,
        base: usize,
        p: Location,
        regs: &[Reg],
    ) -> Result<()> {
        for (i, reg) in regs.iter().enumerate() {
            let dst = base + p.offset + i;
            if let Some(index) = p.index {
                self.extra(at, SCATTER, dst, index, reg.slot, p.span)?;
            } else {
                self.emit(at, Op::Copy, dst, reg.slot, 0, 0)?;
            }
        }
        Ok(())
    }
}
