//! Drawing functions are compiled again at each call, so a call costs no
//! instructions of its own and constant arguments remove the branches they rule out.
use super::{STATEMENTS, Ty, Val, mesh};
use crate::{Compiler, Result, Token, Tokens, code, functions::check_name, limits};
use std::rc::Rc;

pub(super) struct Function<'a> {
    args: Vec<(Token<'a>, Ty)>,
    result: Option<Ty>,
    body: Tokens<'a>,
    // The number of locals and of functions declared above it.
    shared: usize,
    above: usize,
}

impl<'a> Compiler<'a> {
    pub(super) fn declare_function(&mut self, t: &mut Tokens<'a>) -> Result<()> {
        let name = t.name()?;
        check_name(name)?;
        if STATEMENTS.contains(&name.text) || mesh::command(name.text).is_some() {
            return Err(name.error(code::RESERVED_NAME, "This name is a drawing statement"));
        }
        if self.scope().functions.contains_key(name.text)
            || self.functions.declared(name.text)
            || self.types.named(name.text).is_some()
        {
            return Err(name.error(
                code::DUPLICATE,
                format!("Duplicate function or record '{}'", name.text),
            ));
        }
        let args = self.arguments(t)?;
        let result = if t.take("->") {
            Some(self.types.read(t)?)
        } else {
            None
        };
        let function = Rc::new(Function {
            args,
            result,
            body: t.block()?,
            shared: self.scope().locals.len(),
            above: self.scope().functions.len(),
        });
        // Check the body once even if nothing calls it. Its arguments are unknown here.
        let mut values = Vec::new();
        for &(_, ty) in &function.args {
            let mut value = self.types.placeholder(ty);
            for reg in &mut value.regs {
                *reg = self.register(reg.bit, 0.);
            }
            values.push(value);
        }
        self.discard(false, |c| c.run_function(name, &function, values, None))?;
        self.scope().functions.insert(name.text, function);
        Ok(())
    }

    // A body keeps its meaning when a function with the name of a drawing function follows it.
    fn draw_function(&self, name: &str) -> Option<&Rc<Function<'a>>> {
        let scope = self.draw.as_ref()?;
        let function = scope.functions.get(name)?;
        let seen = scope.above.is_none_or(|n| function.above < n);
        seen.then_some(function)
    }

    pub(crate) fn draw_declared(&self, name: &str) -> bool {
        self.draw_function(name).is_some()
    }

    pub(super) fn draw_call(&mut self, at: Token<'a>, t: &mut Tokens<'a>) -> Result<()> {
        let level = self.scope().level;
        let function = self.draw_function(at.text).cloned();
        let function = match function.filter(|f| f.result.is_none()) {
            Some(function) => function,
            None if self.scripted(at.text) || check_name(at).is_err() => {
                return Err(at.error(
                    code::INVALID_TARGET,
                    format!("'{}' returns a value. Use it in an expression", at.text),
                ));
            }
            None => {
                return Err(at.error(
                    code::UNKNOWN_NAME,
                    if mesh::command(at.text).is_some() {
                        format!("Name a mesh after '{0}', as in {0} rail(...)", at.text)
                    } else {
                        format!("Declare a drawing function '{}' above this line", at.text)
                    },
                ));
            }
        };
        self.impure(at)?;
        t.expect("(")?;
        let args = self.values(at, t, level)?;
        t.expect(";")?;
        self.run_function(at, &function, args, Some(level + 1))?;
        Ok(())
    }

    /// Call a function of the drawing in an expression.
    pub(crate) fn draw_result(&mut self, at: Token<'a>, args: Vec<Val>, level: u8) -> Result<Val> {
        let function = self.draw_function(at.text).unwrap().clone();
        self.run_function(at, &function, args, Some(level))?
            .ok_or_else(|| {
                at.error(
                    code::TYPE_MISMATCH,
                    format!("'{}' draws and returns no value", at.text),
                )
            })
    }

    pub(super) fn impure(&mut self, at: Token) -> Result<()> {
        if self.scope().pure {
            return Err(at.error(code::INVALID_TARGET, "A function with a result cannot draw"));
        }
        Ok(())
    }

    // A call gives its expression nesting. A declaration has none.
    fn run_function(
        &mut self,
        at: Token<'a>,
        function: &Function<'a>,
        args: Vec<Val>,
        level: Option<u8>,
    ) -> Result<Option<Val>> {
        if self.scope().calls >= limits::CALL_DEPTH {
            return Err(at.error(code::LIMIT, "Function calls exceed eight levels"));
        }
        if args.len() != function.args.len() {
            return Err(at.error(
                code::TYPE_MISMATCH,
                format!("Expected {} arguments for {}", function.args.len(), at.text),
            ));
        }
        for (&(name, ty), value) in function.args.iter().zip(&args) {
            self.types.argument(at, name.text, value.ty, ty)?;
        }
        let scope = self.scope();
        let caller = (
            scope.shared,
            scope.frame,
            scope.above,
            scope.level,
            scope.inlined,
            scope.pure,
        );
        scope.shared = function.shared;
        scope.above = Some(function.above);
        scope.frame = scope.locals.len();
        scope.level = level.unwrap_or(0);
        scope.inlined = level.is_some();
        scope.pure = function.result.is_some();
        scope.calls += 1;
        for (&(id, _), value) in function.args.iter().zip(args) {
            self.bind(id, value)?;
        }
        let result = self.function_body(at, function)?;
        let scope = self.scope();
        scope.locals.truncate(scope.frame);
        scope.calls -= 1;
        (
            scope.shared,
            scope.frame,
            scope.above,
            scope.level,
            scope.inlined,
            scope.pure,
        ) = caller;
        Ok(result)
    }

    fn function_body(&mut self, name: Token, function: &Function<'a>) -> Result<Option<Val>> {
        let mut t = function.body;
        let missing = || {
            let message = "A function with a result must end with return";
            name.error(code::SYNTAX, message)
        };
        if function.result.is_some() && !t.0.iter().any(|token| token.text == "return") {
            return Err(missing());
        }
        while !t.take("}") {
            let at = t.peek();
            if at.text != "return" {
                // Meshes and functions need the top level, so a body is one level deep.
                self.draw_statement(&mut t, 1)?;
                continue;
            }
            t.next();
            let Some(ty) = function.result else {
                return Err(at.error(
                    code::INVALID_TARGET,
                    "Only a function with a result type can return",
                ));
            };
            let value = self.draw_expr(&mut t)?;
            t.expect(";")?;
            let after = t.next();
            if after.text != "}" {
                return Err(after.error(code::SYNTAX, "return must be the last statement"));
            }
            self.types.require(at, value.ty, ty)?;
            return Ok(Some(value));
        }
        if function.result.is_some() {
            return Err(missing());
        }
        Ok(None)
    }
}
