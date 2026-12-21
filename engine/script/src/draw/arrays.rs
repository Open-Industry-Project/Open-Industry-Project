//! An index computed at placement reads and writes a run of consecutive registers.
//! Other values are lists of registers in any order, shared wherever possible.
use super::{Scope, Ty, Val};
use crate::{Compiler, Op, Reg, Result, Token, Tokens, code};
use std::ops::Range;

/// Part of a value: the first register and an offset computed at placement.
struct Slice {
    ty: Ty,
    start: usize,
    offset: Option<usize>,
}

impl Scope<'_> {
    /// The locals that the code being compiled sees, from the innermost out.
    pub(super) fn visible(&self) -> impl Iterator<Item = usize> + use<> {
        (0..self.shared).chain(self.frame..self.locals.len()).rev()
    }

    /// Whether a statement here can assign this register.
    fn changes(&self, slot: usize) -> bool {
        let seen = |&&i: &&usize| i < self.shared || i >= self.frame;
        let owner = self.mutable.get(&slot).filter(seen);
        // Another local can have the position by now.
        owner.and_then(|&i| self.locals.get(i)).is_some_and(|v| {
            let first = v.value.regs[0].slot;
            v.mutable && (first..first + v.value.regs.len()).contains(&slot)
        })
    }
}

impl<'a> Compiler<'a> {
    /// Give a name its value. It shares registers that nothing changes.
    pub(super) fn bind(&mut self, id: Token<'a>, mut value: Val) -> Result<()> {
        let scope = self.scope();
        let assigned = scope.assigned.contains(id.text);
        let indexed = scope.indexed.contains(id.text);
        if assigned {
            value.regs = value
                .regs
                .iter()
                .map(|&reg| self.variable(id, reg))
                .collect::<Result<_>>()?;
            let scope = self.scope();
            let owner = scope.locals.len();
            let slots = value.regs.iter().map(|r| (r.slot, owner));
            scope.mutable.extend(slots);
        } else if indexed && self.types.has_array(value.ty) {
            value.regs = self.list(id, &value.regs, true)?;
        } else {
            for reg in &mut value.regs {
                if self.scope().changes(reg.slot) {
                    *reg = self.calc(id, Op::Copy, reg.bit, reg.slot, 0, 0)?;
                }
            }
        }
        self.declare_draw(id, value, true)
    }

    /// Put values in consecutive registers. Constants need no instructions. A
    /// `snapshot` does not follow later assignments to the same values.
    pub(super) fn list(&mut self, at: Token, regs: &[Reg], snapshot: bool) -> Result<Vec<Reg>> {
        let placed = regs.windows(2).all(|w| w[1].slot == w[0].slot + 1)
            && !(snapshot && regs.iter().any(|r| self.scope().changes(r.slot)));
        if placed {
            return Ok(regs.to_vec());
        }
        let known: Vec<_> = regs.iter().map(|r| self.known(r.slot)).collect();
        let copies: Vec<_> = regs
            .iter()
            .zip(&known)
            .map(|(r, value)| self.register(r.bit, value.unwrap_or(0.)))
            .collect();
        for ((to, from), value) in copies.iter().zip(regs).zip(known) {
            if value.is_none() {
                self.emit(at, Op::Copy, to.slot, from.slot, 0, 0)?;
            }
        }
        Ok(copies)
    }

    /// Read one element of a list. `first` is the range of the element at offset zero.
    pub(super) fn load(
        &mut self,
        at: Token,
        list: &[Reg],
        first: Range<usize>,
        offset: usize,
    ) -> Result<Vec<Reg>> {
        first
            .map(|i| {
                let reach = list.len() - i;
                self.calc(at, Op::Load, list[i].bit, list[i].slot, offset, reach)
            })
            .collect()
    }

    fn slice(&mut self, mut ty: Ty, t: &mut Tokens<'a>, depth: u8) -> Result<Slice> {
        let mut start = 0;
        let mut offset: Option<usize> = None;
        loop {
            if t.take(".") {
                let (child, n) = self.types.member(ty, t.name()?)?;
                start += n;
                ty = child;
            } else if t.take("[") {
                let at = t.peek();
                let (elem, length) = self.types.elements(ty, at)?;
                let index = self.expr(t, 0, depth)?.check(at, false)?;
                t.expect("]")?;
                let width = self.types.width(elem);
                let known = self.known(index.slot);
                let inside = known.filter(|n| (0. ..length as f64).contains(n) && n.fract() == 0.);
                if let Some(n) = inside {
                    start += n as usize * width;
                } else {
                    // A call can pass an index outside the array. It reads zero, like an
                    // index computed at placement.
                    let scope = self.scope();
                    if let Some(n) = known
                        && scope.dead == 0
                        && !scope.inlined
                    {
                        return Err(at.error(
                            code::INVALID_VALUE,
                            format!("Index {n} outside length {length}"),
                        ));
                    }
                    let step = self.calc(at, Op::Element, false, index.slot, length, width)?;
                    offset = Some(match offset {
                        Some(outer) => self.calc(at, Op::Add, false, outer, step.slot, 0)?.slot,
                        None => step.slot,
                    });
                }
                ty = elem;
            } else {
                return Ok(Slice { ty, start, offset });
            }
        }
    }

    /// Follow the fields and indexes after a value.
    pub(crate) fn select(
        &mut self,
        at: Token,
        value: Val,
        t: &mut Tokens<'a>,
        depth: u8,
    ) -> Result<Val> {
        let Slice { ty, start, offset } = self.slice(value.ty, t, depth)?;
        let range = start..start + self.types.width(ty);
        let Some(offset) = offset else {
            let regs = value.regs[range].to_vec();
            return Ok(Val { ty, regs });
        };
        let list = self.list(at, &value.regs, false)?;
        let mut regs = self.load(at, &list, range, offset)?;
        if self.types.holds_mesh(ty) {
            // Zero is a mesh. An index outside the list must not draw on it.
            let zero = self.literal(false, 0.).slot;
            let outside = self.calc(at, Op::Lt, true, offset, zero, 0)?;
            for reg in &mut regs {
                *reg = self.calc(at, Op::Select, false, outside.slot, offset, reg.slot)?;
            }
        }
        Ok(Val { ty, regs })
    }

    pub(super) fn draw_assignment(&mut self, id: Token<'a>, t: &mut Tokens<'a>) -> Result<()> {
        let Some(index) = self.draw_local(id.text) else {
            let message = if self.params.contains_key(id.text) {
                format!("A drawing cannot change '{}'. Assign a local", id.text)
            } else if self.mesh_value(id)?.is_some() {
                format!(
                    "Write the command before the mesh, as in box {}(...)",
                    id.text
                )
            } else {
                format!("Declare '{}' with let before you assign it", id.text)
            };
            return Err(id.error(code::INVALID_TARGET, message));
        };
        let scope = self.scope();
        if !scope.locals[index].mutable {
            let message = format!("The loop sets '{}'. Assign another local", id.text);
            return Err(id.error(code::INVALID_TARGET, message));
        }
        if scope.pure && index < scope.frame {
            return Err(id.error(
                code::INVALID_TARGET,
                "A function with a result cannot change a value declared outside it",
            ));
        }
        let (local, level) = (scope.locals[index].value.clone(), scope.level);
        let Slice { ty, start, offset } = self.slice(local.ty, t, level)?;
        let next = t.peek();
        if matches!(next.text, "+" | "-" | "*" | "/") {
            let message = format!("Write the sum in full, as in {0} = {0} + 1", id.text);
            return Err(next.error(code::SYNTAX, message));
        }
        t.expect("=")?;
        let mut value = self.draw_expr(t)?;
        t.expect(";")?;
        self.types.require(id, value.ty, ty)?;
        // A constructor can reorder fields of the destination, e.g. swapping axes.
        for (i, reg) in value.regs.iter_mut().enumerate().skip(1) {
            let written = match offset {
                Some(_) => &local.regs[..],
                None => &local.regs[start..start + i],
            };
            if written.iter().any(|r| r.slot == reg.slot) {
                *reg = self.calc(id, Op::Copy, reg.bit, reg.slot, 0, 0)?;
            }
        }
        for (i, from) in (start..).zip(value.regs) {
            let to = local.regs[i].slot;
            match offset {
                Some(offset) => {
                    let reach = local.regs.len() - i;
                    self.emit(id, Op::Store, to, offset, from.slot, reach)?;
                }
                None => self.emit(id, Op::Copy, to, from.slot, 0, 0)?,
            }
        }
        Ok(())
    }
}
