use super::values::{Ty, Val};
use super::{Compiler, Op, Reg, Result, Symbol, Token, Tokens, code, limits};

// Groups run from lowest to highest precedence.
pub(super) const BINARY: &[&[(&str, Op)]] = &[
    &[("||", Op::Or)],
    &[("&&", Op::And)],
    &[("==", Op::Eq), ("!=", Op::Ne)],
    &[("<", Op::Lt), (">", Op::Gt), ("<=", Op::Le), (">=", Op::Ge)],
    &[("+", Op::Add), ("-", Op::Sub)],
    &[("*", Op::Mul), ("/", Op::Div)],
];
const UNARY: u8 = BINARY.len() as u8 + 1;

fn binary(text: &str) -> Option<(Op, u8)> {
    BINARY.iter().enumerate().find_map(|(i, group)| {
        group
            .iter()
            .find(|(name, _)| *name == text)
            .map(|&(_, op)| (op, i as u8 + 1))
    })
}

impl<'a> Compiler<'a> {
    pub(super) fn in_mode(&mut self, at: Token, mode: usize) -> Result<Reg> {
        let target = self.literal(false, mode as f64);
        self.calc(at, Op::Eq, true, 0, target.slot, 0)
    }

    pub(super) fn expression(&mut self, mut body: Tokens<'a>, bit: bool) -> Result<Reg> {
        let at = body.peek();
        let value = self.expr(&mut body, 0, 0)?.check(at, bit)?;
        body.expect(";")?;
        Ok(value)
    }

    pub(super) fn expr(&mut self, tokens: &mut Tokens<'a>, min: u8, depth: u8) -> Result<Val> {
        let at = tokens.next();
        if depth >= limits::DEPTH {
            return Err(at.error(code::LIMIT, "Expression nesting exceeds 32 levels"));
        }
        self.spend(at, 1)?;
        let mut left = self.primary(at, tokens, depth + 1)?;
        if matches!(tokens.peek().text, "[" | ".") && self.draws() {
            left = self.select(at, left, tokens, depth + 1)?;
        } else if self.draw.is_some() && matches!(tokens.peek().text, "[" | ".") {
            let (ty, offset) = self.projection(left.ty, tokens)?;
            left = Val {
                ty,
                regs: left.regs[offset..offset + self.types.width(ty)].to_vec(),
            };
        } else if matches!(tokens.peek().text, "[" | ".") {
            left = self.project(at, left, tokens, depth + 1)?;
        }
        while let Some((op, prec)) = binary(tokens.peek().text) {
            if prec < min {
                break;
            }
            let operator = tokens.next();
            let first = left.scalar(operator)?;
            let bit = match op {
                Op::Eq | Op::Ne => first.bit,
                Op::And | Op::Or => true,
                _ => false,
            };
            first.check(operator, bit)?;
            let test = matches!(op, Op::And | Op::Or).then_some((first, op == Op::And));
            let second = self
                .side(operator, test, tokens, prec + 1, depth + 1)?
                .check(operator, bit)?;
            let comparison = !matches!(op, Op::Add | Op::Sub | Op::Mul | Op::Div);
            left = self
                .calc(operator, op, comparison, first.slot, second.slot, 0)?
                .into();
        }
        if min == 0 && tokens.take("?") {
            let cond = left.check(at, true)?;
            let mut yes = self.side(at, Some((cond, true)), tokens, 0, depth + 1)?;
            tokens.expect(":")?;
            let other = tokens.peek();
            let no = self.side(at, Some((cond, false)), tokens, 0, depth + 1)?;
            self.types.require(other, no.ty, yes.ty)?;
            for (a, b) in yes.regs.iter_mut().zip(no.regs) {
                *a = self.calc(at, Op::Select, a.bit, cond.slot, a.slot, b.slot)?;
            }
            return Ok(yes);
        }
        Ok(left)
    }

    // The other operand of an operator. With a test it counts only when the test has that value.
    fn side(
        &mut self,
        at: Token,
        test: Option<(Reg, bool)>,
        tokens: &mut Tokens<'a>,
        min: u8,
        depth: u8,
    ) -> Result<Val> {
        match test.filter(|_| self.draw.is_some()) {
            Some((test, when)) => self.choice(at, test, when, |c| c.expr(tokens, min, depth)),
            None => self.expr(tokens, min, depth),
        }
    }

    fn primary(&mut self, at: Token<'a>, tokens: &mut Tokens<'a>, depth: u8) -> Result<Val> {
        if (self.functions.active() || self.draw.is_some())
            && matches!(at.text, "previous" | "in" | "driven" | "dt")
            && tokens.peek().text == "("
        {
            return Err(at.error(
                code::INVALID_TARGET,
                if self.draw.is_some() {
                    "A drawing cannot read simulation values"
                } else {
                    "Pass simulation values as function arguments"
                },
            ));
        }
        if self.draws()
            && let Some(value) = self.draw_primary(at, tokens)?
        {
            return Ok(value);
        }
        let reg = match at.text {
            "!" => {
                let arg = self.expr(tokens, UNARY, depth)?.check(at, true)?;
                self.calc(at, Op::Not, true, arg.slot, 0, 0)?
            }
            "-" => {
                let arg = self.expr(tokens, UNARY, depth)?.check(at, false)?;
                if self.draw.is_some() {
                    return self
                        .calc(at, Op::Neg, false, arg.slot, 0, 0)
                        .map(Into::into);
                }
                let zero = self.literal(false, 0.);
                self.calc(at, Op::Sub, false, zero.slot, arg.slot, 0)?
            }
            "(" => {
                let value = self.expr(tokens, 0, depth)?;
                tokens.expect(")")?;
                return Ok(value);
            }
            "[" => {
                let mut value = self.expr(tokens, 0, depth)?;
                if tokens.take(";") {
                    let (count, len) = tokens.length()?;
                    value.ty = self.types.array(count, value.ty, len)?;
                    self.spend(count, self.types.width(value.ty))?;
                    value.regs = value.regs.repeat(len);
                    return Ok(value);
                }
                let mut len = 1;
                while tokens.take(",") && tokens.peek().text != "]" {
                    let arg = tokens.peek();
                    let item = self.expr(tokens, 0, depth)?;
                    self.types.require(arg, item.ty, value.ty)?;
                    let most = self.types.slots();
                    if item.regs.len() + value.regs.len() > most {
                        let message = format!("Array exceeds {most} scalar values");
                        return Err(arg.error(code::LIMIT, message));
                    }
                    value.regs.extend(item.regs);
                    len += 1;
                }
                tokens.expect("]")?;
                value.ty = self.types.array(at, value.ty, len)?;
                return Ok(value);
            }
            "true" | "false" => self.literal(true, f64::from(at.text == "true")),
            "len" if tokens.take("(") => {
                // Array lengths are known even for write-only outputs.
                if self.draw.is_none()
                    && !self.functions.active()
                    && tokens.0.get(1).is_some_and(|t| t.text == ")")
                    && let Some(&ty) = self.io.arrays.get(tokens.peek().text)
                {
                    tokens.next();
                    tokens.expect(")")?;
                    return Ok(self.literal(false, self.types.width(ty) as f64).into());
                }
                let constant_index = self.constant_index;
                let value = self.expr(tokens, 0, depth)?;
                self.constant_index = constant_index;
                tokens.take(",");
                tokens.expect(")")?;
                let (_, n) = self.types.elements(value.ty, at)?;
                self.literal(false, n as f64)
            }
            "dt" | "abs" | "min" | "max" | "clamp" | "approach" | "sqrt" | "sin" | "cos"
                if tokens.take("(") =>
            {
                let (op, arity) = match at.text {
                    "dt" => (Op::DeltaTime, 0),
                    "abs" => (Op::Abs, 1),
                    "sqrt" => (Op::Sqrt, 1),
                    "sin" => (Op::Sin, 1),
                    "cos" => (Op::Cos, 1),
                    "min" => (Op::Min, 2),
                    "max" => (Op::Max, 2),
                    "clamp" => (Op::Clamp, 3),
                    "approach" => (Op::Approach, 3),
                    _ => unreachable!(),
                };
                let wrong = || {
                    let takes = ["no value", "one number", "two numbers", "three numbers"][arity];
                    at.error(code::SYNTAX, format!("{} takes {takes}", at.text))
                };
                let mut slots = [0; 3];
                for (i, slot) in slots[..arity].iter_mut().enumerate() {
                    if i > 0 && !tokens.take(",") {
                        return Err(wrong());
                    }
                    let arg = tokens.peek();
                    *slot = self.expr(tokens, 0, depth)?.check(arg, false)?.slot;
                }
                if arity > 0 {
                    tokens.take(",");
                }
                if !tokens.take(")") {
                    return Err(wrong());
                }
                self.calc(at, op, false, slots[0], slots[1], slots[2])?
            }
            "previous" if tokens.take("(") => {
                let id = tokens.name()?;
                tokens.expect(")")?;
                return self.previous_port(id, tokens, depth);
            }
            "in" | "driven" if tokens.take("(") => {
                let id = tokens.name()?;
                tokens.expect(")")?;
                if at.text == "in" {
                    let Some(mode) = self.modes.iter().position(|&m| m == id.text) else {
                        return Err(id.error(
                            code::UNKNOWN_NAME,
                            format!("Unknown machine state '{}'", id.text),
                        ));
                    };
                    self.in_mode(at, mode)?
                } else {
                    let Some(&Symbol::Input(index, bit)) = self.symbols.get(id.text) else {
                        return Err(id.error(
                            code::INVALID_TARGET,
                            format!("Expected an input for driven('{}')", id.text),
                        ));
                    };
                    return self.read_port(id, index, bit, true, tokens, depth);
                }
            }
            _ if at.is_name() && tokens.take("(") => {
                self.constant_index = false;
                if let Some(Ty::Record(index)) = self.types.named(at.text) {
                    return self.construct(at, index, tokens, depth);
                }
                let args = self.values(at, tokens, depth)?;
                return self.call(at, args, depth);
            }
            // A name that the script declares goes before the constant.
            _ if at.is_name() => match self.named(at, tokens, depth) {
                Err(e)
                    if at.text == "pi" && e.offset == at.offset && e.code == code::UNKNOWN_NAME =>
                {
                    self.literal(false, std::f64::consts::PI)
                }
                value => {
                    // An unrolled loop or an inlined argument can currently
                    // occupy a literal slot. Its index remains dynamic.
                    self.constant_index = false;
                    return value;
                }
            },
            text if text
                .trim_start_matches('.')
                .starts_with(|c: char| c.is_ascii_digit()) =>
            {
                self.literal(false, at.number()?)
            }
            text => {
                return Err(at.error(
                    code::SYNTAX,
                    format!("Expected an expression, found '{text}'"),
                ));
            }
        };
        Ok(reg.into())
    }

    /// The value of a name that the script declares.
    fn named(&mut self, at: Token<'a>, tokens: &mut Tokens<'a>, depth: u8) -> Result<Val> {
        if self.functions.active() {
            if self.draw.is_none() && matches!(tokens.peek().text, "[" | ".") {
                let ty = self.functions.value(at)?.ty;
                let p = self.location(ty, tokens, depth)?;
                if p.index.is_none() {
                    let width = self.types.width(p.ty);
                    self.spend(at, width)?;
                    let regs = self.functions.value(at)?.regs[p.offset..p.offset + width].to_vec();
                    return self.load_value(at, p, regs);
                }
                self.spend(at, self.types.width(ty))?;
                return self.project_location(at, self.functions.value(at)?.clone(), p);
            }
            self.spend(at, self.functions.value(at)?.regs.len())?;
            return Ok(self.functions.value(at)?.clone());
        }
        if self.draw.is_some() {
            return self.draw_value(at);
        }
        if let Some(&index) = self.indices.get(at.text) {
            return Ok(index.into());
        }
        let reg = match self.symbols.get(at.text).copied() {
            Some(Symbol::State(index)) => {
                let p = self.location(self.states[index].ty, tokens, depth)?;
                let width = self.types.width(p.ty);
                self.spend(at, width)?;
                let regs = self.states[index].regs[p.offset..p.offset + width].to_vec();
                return self.load_value(at, p, regs);
            }
            Some(Symbol::Param(reg, _) | Symbol::Event(reg)) => reg,
            Some(Symbol::Input(i, bit)) => return self.read_port(at, i, bit, false, tokens, depth),
            Some(Symbol::Output(..)) => {
                let message = format!("Cannot read output '{}'", at.text);
                return Err(at.error(code::INVALID_TARGET, message));
            }
            None => {
                let message = format!("Unknown name '{}'", at.text);
                return Err(at.error(code::UNKNOWN_NAME, message));
            }
        };
        Ok(reg.into())
    }

    /// The arguments of a call, after its opening parenthesis.
    pub(super) fn values(
        &mut self,
        at: Token,
        tokens: &mut Tokens<'a>,
        depth: u8,
    ) -> Result<Vec<Val>> {
        let mut args = vec![];
        let mut budget = super::functions::ArgumentBudget::default();
        while !tokens.take(")") {
            let value = self.expr(tokens, 0, depth)?;
            budget.add(at, value.regs.len())?;
            args.push(value);
            if !tokens.take(",") {
                tokens.expect(")")?;
                break;
            }
        }
        Ok(args)
    }
}
