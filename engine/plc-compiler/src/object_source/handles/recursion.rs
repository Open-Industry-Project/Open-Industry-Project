//! A single recursive call site has one continuation. Save the caller's
//! typed slots on descent and restore them before evaluating that continuation.
//! This keeps both compiler and Wasm control stacks independent of call depth.
use super::*;

const MAX_CALL_DEPTH: usize = 64;

struct Stack {
    push: String,
    pop: String,
}

impl Context<'_> {
    fn stack(&mut self, depth: &str, slots: &[(String, String, String)]) -> Option<Stack> {
        let mut push = format!("CASE {depth} OF\n");
        let mut pop = push.clone();
        for n in 1..MAX_CALL_DEPTH {
            let label = format!("{n}: ");
            push.push_str(&label);
            pop.push_str(&label);
            for (ty, name, _) in slots {
                let saved = self.scratch(ty)?;
                push.push_str(&format!("{saved}:={name}; "));
                pop.push_str(&format!("{name}:={saved}; "));
            }
            push.push('\n');
            pop.push('\n');
        }
        push.push_str("END_CASE;\n");
        pop.push_str("END_CASE;\n");
        Some(Stack { push, pop })
    }

    pub fn routine_body(&mut self, scope: &mut Scope, r: &Routine) -> Option<()> {
        let d = self.d;
        let method = d.key(r.name);
        let mut sites = r.body.clone().filter(|&n| {
            d.key(n) == method
                && d.key(n + 1) == "("
                && (d.key(n - 1) != "." || d.key(n - 2) == "THIS")
        });
        let Some(site) = sites.next() else {
            return self.statements(scope, r.body.clone());
        };
        // A recursive activation must resolve to this exact implementation.
        // Separate entry points or multiple call sites need different
        // continuations. A recursive FUNCTION has different language rules.
        let receiver = scope.receiver?;
        if self.active.len() != 1
            || sites.next().is_some()
            || self.p.lookup(&self.cells[receiver].ty, method)?.name != r.name
            || r.args.len() > 32
            || r.args.iter().any(|f| !matches!(f.mode, Input | Local))
            || r.body
                .clone()
                .any(|i| i != site && d.kinds[i] == lexer::IDENT && d.key(i + 1) == "(")
        {
            return None;
        }
        let plain = |name: &str| {
            source::scalar(name)
                .is_some_and(|ty| !matches!(ty, crate::Scalar::String | crate::Scalar::Wstring))
        };
        let result_ty = r.result.as_deref()?;
        if !plain(result_ty) || r.args.iter().any(|v| !plain(&v.ty)) {
            return None;
        }
        let head = if d.key(site - 1) == "." {
            site - 2
        } else {
            site
        };
        let statement = (r.body.start..head)
            .rev()
            .find(|&n| d.key(n) == ";")
            .map_or(r.body.start, |n| n + 1);
        if statement + 2 > head
            || d.key(statement + 1) != ":="
            || d.kinds[statement] != lexer::IDENT
        {
            return None;
        }
        // An operand preceding the call is recomputed after restoring the
        // caller. Only frame-local reads and infallible arithmetic are safe.
        for k in statement + 2..head {
            if !scope.vars.contains_key(d.key(k))
                && d.kinds[k] != lexer::NUM
                && !matches!(d.key(k), "(" | ")" | "+" | "-" | "*")
            {
                return None;
            }
        }
        let returned = if let Some(flag) = &scope.returned {
            flag.clone()
        } else {
            let flag = self.scratch("BOOL")?;
            self.body.push_str(&format!("{flag}:=FALSE;\n"));
            flag
        };
        let depth = self.scratch("INT")?;
        self.body
            .push_str(&format!("{depth}:=1; WHILE NOT {returned} DO\n"));
        self.statements(scope, r.body.start..statement)?;
        self.body.push_str(&format!("IF NOT {returned} THEN\n"));
        let mut end = site + 1;
        let args = self.arguments(scope, &mut end, 0)?;
        let mut actuals = self.bind(&r.args, &args, false)?;
        let mut slots = Vec::new();
        // Stage all arguments before replacing the caller's inputs. A call
        // such as f(b,a) must evaluate both against the old frame.
        for f in &r.args {
            let key = d.key(f.name);
            let next = self.allocate(&f.ty, None, Some(f), true, 0)?;
            let to = self.place(next);
            if let Some(value) = actuals.remove(key) {
                self.write(&to, value)?;
            }
            slots.push((
                f.ty.clone(),
                self.read(scope.vars.get(key)?)?,
                self.read(&to)?,
            ));
        }
        let current = self.read(scope.vars.get(method)?)?;
        let initial = self.allocate(result_ty, None, None, true, 0)?;
        slots.push((
            result_ty.to_owned(),
            current.clone(),
            self.read(&self.place(initial))?,
        ));
        let stack = self.stack(&depth, &slots)?;
        // Arguments are evaluated even on an attempted call beyond the limit.
        self.body.push_str(&format!(
            "IF {depth}={MAX_CALL_DEPTH} THEN OIP_FN_METHOD_DEPTH(); END_IF;\n"
        ));
        self.body.push_str(&stack.push);
        for (_, name, value) in slots {
            self.body.push_str(&format!("{name}:={value};\n"));
        }
        self.body
            .push_str(&format!("{depth}:={depth}+1; END_IF; END_WHILE;\n"));
        let returned_value = self.allocate(result_ty, None, None, true, 0)?;
        let child = self.place(returned_value);
        let result = self.read(&child)?;
        self.body.push_str(&format!(
            "WHILE {depth}>1 DO {result}:={current}; {depth}:={depth}-1;\n"
        ));
        self.body.push_str(&stack.pop);
        self.body.push_str(&format!("{returned}:=FALSE;\n"));
        scope.resume = Some((head..end, child));
        self.statements(scope, statement..r.body.end)?;
        self.body.push_str("END_WHILE;\n");
        self.limit()
    }
}
