//! Inline pure functions. Small fixed loops can reuse register references.
//! Wider scans store changing locals in private registers across iterations.
use super::{
    Compiler, Result, Token, Tokens, code, limits, spatial,
    values::{Ty, Val},
};
use std::collections::BTreeMap;

struct Function<'a> {
    name: Token<'a>,
    args: Vec<(Token<'a>, Ty)>,
    result: Ty,
    body: Tokens<'a>,
    checked: bool,
}

struct Local<'a> {
    name: &'a str,
    value: Val,
    index: Option<Index>,
}

#[derive(Clone, Copy)]
enum Index {
    Constant(usize),
    Runtime,
}

struct Frame<'a> {
    function: &'a str,
    locals: Vec<Local<'a>>,
}

#[derive(Default)]
pub(super) struct Functions<'a> {
    declarations: BTreeMap<&'a str, Function<'a>>,
    stack: Vec<Frame<'a>>,
}

// Check both declarations and calls. An invalid call should not retain an
// entire register file for every argument before the type check.
#[derive(Default)]
pub(super) struct ArgumentBudget {
    count: usize,
    slots: usize,
}

impl ArgumentBudget {
    pub fn add(&mut self, at: Token, slots: usize) -> Result<()> {
        self.count += 1;
        self.slots += slots;
        if self.count > limits::ARGUMENTS {
            let message = format!("At most {} function arguments", limits::ARGUMENTS);
            return Err(at.error(code::LIMIT, message));
        }
        if self.slots > limits::REGISTERS {
            return Err(at.error(code::LIMIT, "Function arguments exceed the register budget"));
        }
        Ok(())
    }
}

pub(super) fn check_name(id: Token) -> Result<()> {
    if spatial::builtin(id.text)
        || super::draw::builtin(id.text)
        || matches!(
            id.text,
            "number"
                | "bool"
                | "dt"
                | "in"
                | "previous"
                | "driven"
                | "sqrt"
                | "sin"
                | "cos"
                | "abs"
                | "clamp"
                | "min"
                | "max"
                | "approach"
                | "len"
                | "rising"
                | "falling"
                | "after"
        )
    {
        return Err(id.error(
            code::RESERVED_NAME,
            "This name is a built-in type or function",
        ));
    }
    Ok(())
}

impl<'a> Functions<'a> {
    pub fn active(&self) -> bool {
        !self.stack.is_empty()
    }

    pub fn declared(&self, name: &str) -> bool {
        self.declarations.contains_key(name)
    }

    fn local(&self, name: &str) -> Option<&Local<'a>> {
        self.stack.last()?.locals.iter().find(|v| v.name == name)
    }

    pub fn static_index(&self, name: &str) -> Option<usize> {
        match self.local(name)?.index? {
            Index::Constant(n) => Some(n),
            Index::Runtime => None,
        }
    }

    pub fn value(&self, at: Token) -> Result<&Val> {
        self.local(at.text).map(|v| &v.value).ok_or_else(|| {
            at.error(
                code::UNKNOWN_NAME,
                format!(
                    "Unknown local '{}'. Pass external values as arguments",
                    at.text
                ),
            )
        })
    }

    fn locals(&mut self) -> &mut Vec<Local<'a>> {
        &mut self.stack.last_mut().unwrap().locals
    }

    fn declare(&mut self, id: Token<'a>, value: Val, index: Option<Index>) -> Result<()> {
        if self.local(id.text).is_some() {
            return Err(id.error(code::DUPLICATE, format!("Duplicate local '{}'", id.text)));
        }
        if self.locals().len() >= limits::FUNCTION_LOCALS {
            return Err(id.error(
                code::LIMIT,
                format!(
                    "At most {} local names in scope per function, including arguments and loop indices",
                    limits::FUNCTION_LOCALS
                ),
            ));
        }
        self.locals().push(Local {
            name: id.text,
            value,
            index,
        });
        Ok(())
    }
}

impl<'a> Compiler<'a> {
    pub(super) fn arguments(&mut self, tokens: &mut Tokens<'a>) -> Result<Vec<(Token<'a>, Ty)>> {
        let mut args = vec![];
        let mut budget = ArgumentBudget::default();
        tokens.expect("(")?;
        while !tokens.take(")") {
            let arg = tokens.name()?;
            if args.iter().any(|(id, _): &(Token, Ty)| id.text == arg.text) {
                return Err(arg.error(code::DUPLICATE, "Duplicate argument name"));
            }
            tokens.expect(":")?;
            let ty = self.types.read(tokens)?;
            budget.add(arg, self.types.width(ty))?;
            args.push((arg, ty));
            if !tokens.take(",") {
                tokens.expect(")")?;
                break;
            }
        }
        Ok(args)
    }

    pub(super) fn function(&mut self, name: Token<'a>, tokens: &mut Tokens<'a>) -> Result<()> {
        check_name(name)?;
        let args = self.arguments(tokens)?;
        let next = tokens.peek();
        if !tokens.take("->") {
            let message = "A function outside draw needs a result, as in -> number. Declare one that draws inside draw";
            return Err(next.error(code::SYNTAX, message));
        }
        let result = self.types.read(tokens)?;
        let body = tokens.block()?;
        if !body.0.iter().any(|token| token.text == "return") {
            return Err(name.error(code::SYNTAX, "A function must end with return"));
        }
        self.functions.declarations.insert(
            name.text,
            Function {
                name,
                args,
                result,
                body,
                checked: false,
            },
        );
        Ok(())
    }

    // Validate unused bodies too, without keeping any scratch registers in the device.
    pub(super) fn check_functions(&mut self) -> Result<()> {
        let names: Vec<_> = self
            .functions
            .declarations
            .values()
            .filter(|f| !f.checked)
            .map(|f| f.name.text)
            .collect();
        for name in names {
            self.code.clear();
            self.registers.clear();
            self.constants.clear();
            let f = &self.functions.declarations[name];
            if f.checked {
                continue;
            }
            let at = f.name;
            let width: usize = f.args.iter().map(|(_, ty)| self.types.width(*ty)).sum();
            self.spend(at, width)?;
            let args = self.functions.declarations[name]
                .args
                .iter()
                .map(|(_, ty)| self.types.placeholder(*ty))
                .collect();
            self.call(at, args, 0)?;
            self.check_scan(at)?;
        }
        Ok(())
    }

    // Count work even when an expression only copies register references.
    pub(super) fn spend(&mut self, at: Token, cost: usize) -> Result<()> {
        self.expansion += cost;
        if self.expansion > limits::EXPANSION {
            return Err(at.error(
                code::LIMIT,
                "Function and loop expansion exceeds the compile budget",
            ));
        }
        Ok(())
    }

    pub(super) fn call(&mut self, at: Token<'a>, args: Vec<Val>, depth: u8) -> Result<Val> {
        // Logic takes two of a drawing's functions.
        if super::draw::builtin(at.text)
            && (self.draw.is_some() || matches!(at.text, "floor" | "atan2"))
        {
            return self.draw_builtin(at, &args);
        }
        if self.draws() && self.draw_declared(at.text) {
            return self.draw_result(at, args, depth);
        }
        if spatial::builtin(at.text) {
            return self.spatial(at, &args);
        }
        let Some(f) = self.functions.declarations.get_mut(at.text) else {
            return Err(at.error(
                code::UNKNOWN_NAME,
                if matches!(at.text, "arc" | "fillet" | "sweptPath") && self.draw.is_some() {
                    format!("Write {}(...) as the path of a sweep or loft", at.text)
                } else if self.draws() {
                    format!("Unknown function '{}'. Declare it above this line", at.text)
                } else {
                    format!("Unknown function '{}'", at.text)
                },
            ));
        };
        let stack = &mut self.functions.stack;
        if stack.iter().any(|frame| frame.function == at.text) {
            return Err(at.error(code::INVALID_TARGET, "Functions cannot recurse"));
        }
        if stack.len() >= limits::CALL_DEPTH {
            return Err(at.error(code::LIMIT, "Function calls exceed eight levels"));
        }
        if f.args.len() != args.len() {
            return Err(at.error(
                code::TYPE_MISMATCH,
                format!("Expected {} arguments for {}", f.args.len(), at.text),
            ));
        }
        let mut locals = Vec::with_capacity(args.len());
        for ((id, ty), value) in f.args.iter().zip(args) {
            self.types.argument(at, id.text, value.ty, *ty)?;
            locals.push(Local {
                name: id.text,
                value,
                index: None,
            });
        }
        let (name, body, result) = (f.name, f.body, f.result);
        f.checked = true;
        stack.push(Frame {
            function: at.text,
            locals,
        });
        let value = self.statements(body, depth, 0, false)?;
        self.functions.stack.pop();
        let Some((statement, value)) = value else {
            return Err(name.error(code::SYNTAX, "A function must end with return"));
        };
        self.types.require(statement, value.ty, result)?;
        Ok(value)
    }

    // The same field and index rules apply to reads and local updates.
    pub(super) fn projection(&self, mut ty: Ty, tokens: &mut Tokens) -> Result<(Ty, usize)> {
        let mut offset = 0;
        loop {
            if tokens.take(".") {
                let (child, start) = self.types.member(ty, tokens.name()?)?;
                offset += start;
                ty = child;
            } else if tokens.take("[") {
                let index = tokens.next();
                let (elem, length) = self.types.elements(ty, index)?;
                let n = index
                    .text
                    .parse::<usize>()
                    .ok()
                    .or_else(|| {
                        self.functions
                            .local(index.text)
                            .and_then(|local| local.index)
                            .map(|index| match index {
                                Index::Constant(n) if self.draw.is_some() => n,
                                // Only the type of a len() argument is needed.
                                _ => 0,
                            })
                    })
                    .ok_or_else(|| {
                        index.error(
                            code::INVALID_VALUE,
                            "Index must be an integer literal or a loop index",
                        )
                    })?;
                if n >= length {
                    return Err(index.error(
                        code::INVALID_VALUE,
                        format!("Index {n} outside length {length}"),
                    ));
                }
                tokens.expect("]")?;
                offset += self.types.width(elem) * n;
                ty = elem;
            } else {
                return Ok((ty, offset));
            }
        }
    }

    fn bound(&self, tokens: &mut Tokens) -> Result<usize> {
        let at = tokens.next();
        if at.text == "len" {
            tokens.expect("(")?;
            let name = tokens.name()?;
            let (ty, _) = self.projection(self.functions.value(name)?.ty, tokens)?;
            tokens.expect(")")?;
            Ok(self.types.elements(ty, at)?.1)
        } else {
            at.text.parse().map_err(|_| {
                at.error(
                    code::INVALID_VALUE,
                    "Use a nonnegative integer or len(local) as a bound",
                )
            })
        }
    }

    fn statements(
        &mut self,
        mut tokens: Tokens<'a>,
        depth: u8,
        loops: usize,
        runtime: bool,
    ) -> Result<Option<(Token<'a>, Val)>> {
        while !tokens.take("}") {
            let at = tokens.peek();
            self.spend(at, 1)?;
            if tokens.take("return") {
                if loops > 0 {
                    return Err(at.error(code::INVALID_TARGET, "Return after the loop"));
                }
                let value = self.expr(&mut tokens, 0, depth)?;
                tokens.expect(";")?;
                tokens.expect("}")?;
                return Ok(Some((at, value)));
            }
            if tokens.take("for") {
                let id = tokens.name()?;
                tokens.expect("in")?;
                let start = self.bound(&mut tokens)?;
                tokens.expect("..")?;
                let end = self.bound(&mut tokens)?;
                if loops >= limits::LOOP_DEPTH
                    || end > limits::ITERATIONS
                    || (self.draw.is_some() && end > 64)
                {
                    return Err(id.error(
                        code::LIMIT,
                        "Function loop exceeds its bound or nesting budget",
                    ));
                }
                if start >= end {
                    return Err(id.error(
                        code::INVALID_VALUE,
                        "Loop range must be nonempty and increasing",
                    ));
                }
                let body = tokens.block()?;
                let first = self.functions.locals().len();
                if self.draw.is_none() && (runtime || end - start > 8 || loops >= 2) {
                    if !runtime {
                        let (assigned, _) = super::lex::uses(body);
                        for i in 0..first {
                            let local = &self.functions.locals()[i];
                            if local.index.is_some() {
                                continue;
                            }
                            // A contiguous read-only argument can be indexed
                            // directly. Mutated aliases get private registers.
                            if !assigned.contains(local.name) {
                                let width = local.value.regs.len();
                                self.spend(id, width)?;
                                if super::index::contiguous(&self.functions.locals()[i].value.regs)
                                {
                                    continue;
                                }
                            }
                            let value = self.functions.locals()[i].value.clone();
                            let owned = self.private_copy(id, value)?;
                            self.functions.locals()[i].value = owned;
                        }
                    }
                    let (header, index) = self.begin_loop(id, start, end)?;
                    self.functions
                        .declare(id, index.into(), Some(Index::Runtime))?;
                    self.statements(body, depth, loops + 1, true)?;
                    self.functions.locals().truncate(first);
                    self.end_loop(header);
                    continue;
                }
                for i in start..end {
                    self.spend(at, 1)?;
                    let index = self.literal(false, i as f64);
                    self.functions
                        .declare(id, index.into(), Some(Index::Constant(i)))?;
                    self.statements(body, depth, loops + 1, false)?;
                    self.functions.locals().truncate(first);
                }
            } else if tokens.take("let") {
                let id = tokens.name()?;
                let ty = if tokens.take(":") {
                    Some(self.types.read(&mut tokens)?)
                } else {
                    None
                };
                tokens.expect("=")?;
                let value = self.expr(&mut tokens, 0, depth)?;
                tokens.expect(";")?;
                if let Some(ty) = ty {
                    self.types.require(id, value.ty, ty)?;
                }
                let value = if runtime {
                    self.private_copy(id, value)?
                } else {
                    value
                };
                self.functions.declare(id, value, None)?;
            } else {
                let id = tokens.name()?;
                let Some(local) = self.functions.local(id.text) else {
                    return Err(id.error(
                        code::UNKNOWN_NAME,
                        if matches!(id.text, "if" | "while") {
                            "Only a function in draw can have if or while. Use test ? a : b".into()
                        } else {
                            format!("Declare '{}' with let before you assign it", id.text)
                        },
                    ));
                };
                if local.index.is_some() {
                    return Err(id.error(code::INVALID_TARGET, "Cannot assign a loop index"));
                }
                let target = local.value.ty;
                let (ty, offset) = if self.draw.is_some() {
                    self.projection(target, &mut tokens)?
                } else {
                    let place = self.location(target, &mut tokens, depth)?;
                    if runtime || place.index.is_some() {
                        tokens.expect("=")?;
                        let mut value = self.expr(&mut tokens, 0, depth)?;
                        tokens.expect(";")?;
                        self.types.require(id, value.ty, place.ty)?;
                        let dest = self.functions.value(id)?;
                        let width = dest.regs.len();
                        let base = if runtime {
                            dest.regs[0].slot
                        } else {
                            let owned = self.private_copy(id, dest.clone())?;
                            let base = owned.regs[0].slot;
                            self.functions
                                .locals()
                                .iter_mut()
                                .find(|v| v.name == id.text)
                                .unwrap()
                                .value = owned;
                            base
                        };
                        if value.regs.len() > 1
                            && value
                                .regs
                                .iter()
                                .any(|r| (base..base + width).contains(&r.slot))
                        {
                            value = self.private_copy(id, value)?;
                        }
                        self.store_value(id, base, place, &value.regs)?;
                        continue;
                    }
                    (place.ty, place.offset)
                };
                tokens.expect("=")?;
                let value = self.expr(&mut tokens, 0, depth)?;
                tokens.expect(";")?;
                self.types.require(id, value.ty, ty)?;
                let dest = self
                    .functions
                    .locals()
                    .iter_mut()
                    .find(|v| v.name == id.text)
                    .unwrap();
                dest.value.regs[offset..offset + value.regs.len()].copy_from_slice(&value.regs);
            }
        }
        Ok(None)
    }
}
