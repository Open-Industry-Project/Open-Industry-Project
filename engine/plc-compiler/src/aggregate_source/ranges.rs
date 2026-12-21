//! Keep subrange bounds exact until storage and validate each transfer
//! before overwriting a visible slot.
use super::*;
use crate::{Scalar, check::literals::integer_fits, source_body::numeric::case_label};

#[derive(Clone)]
pub(crate) struct Interval {
    pub(crate) name: String,
    pub(super) ty: Scalar,
    pub(super) lo: i128,
    pub(super) hi: i128,
    default: i128,
    scratch: Option<usize>,
    pub(super) input_at: Option<u32>,
}

fn read_integer(d: &Document, i: &mut usize) -> Option<i128> {
    let negative = d.words.get(*i)? == "-";
    *i += usize::from(negative || d.words[*i] == "+");
    if d.kinds.get(*i) != Some(&lexer::NUM) {
        return None;
    }
    let n = case_label(&d.key(*i), negative)?;
    *i += 1;
    Some(n)
}

impl Interval {
    // Methods are parsed before aggregate expansion. Reuse the declaration
    // checker here so their input pins have the same defaults and bounds.
    pub(crate) fn method_type(words: &[String], name: usize, i: &mut usize) -> Option<Self> {
        let end = (*i..words.len())
            .find(|&at| words[at] == ";" || words[at].eq_ignore_ascii_case("END_TYPE"))?;
        let d = Document::new(&format!("TYPE {}; END_TYPE", words[name..end].join(" ")))?;
        let (range, next) = Self::read(&d, 1)?;
        if d.key(next) != "END_TYPE"
            || !matches!(range.ty, Scalar::Int | Scalar::Lint | Scalar::Ulint)
        {
            return None;
        }
        *i = end;
        Some(range)
    }

    pub(crate) fn parameter(&self) -> (String, String) {
        (
            format!("{:?}", self.ty).to_ascii_uppercase(),
            self.default.to_string(),
        )
    }

    pub(crate) fn checked_argument(
        &self,
        n: usize,
        offset: u32,
        input: &str,
    ) -> (String, String, String) {
        let (ty, _) = self.parameter();
        let slot = format!("OIP_PAD_RANGE_{n}");
        let declaration = format!("VAR {slot}:{ty}; OIP_PAD_DELTA_{n}:DINT; END_VAR\n");
        let check = format!("{slot}:={input}; {}\n", self.guard(n, offset));
        let metadata = format!("#{slot}:{}:{}:{}", self.name, self.lo, self.hi);
        (declaration, check, metadata)
    }

    fn guard(&self, n: usize, offset: u32) -> String {
        let Self {
            name, ty, lo, hi, ..
        } = self;
        let ty = format!("{ty:?}").to_ascii_uppercase();
        let src = format!("OIP_PAD_RANGE_{n}");
        format!(
            "IF {src} < {ty}#{lo} OR {src} > {ty}#{hi} THEN OIP_FN_RANGE_AT_{offset}__{name}({src}, {lo}, {hi}); END_IF; "
        )
    }

    pub(super) fn read(d: &Document, at: usize) -> Option<(Self, usize)> {
        if d.kinds[at] != lexer::IDENT || d.words.get(at + 1)? != ":" || d.words.get(at + 3)? != "("
        {
            return None;
        }
        let ty = source::scalar(&d.key(at + 2))?;
        if !ty.number() || ty.real() {
            return None;
        }
        let mut i = at + 4;
        let lo = read_integer(d, &mut i)?;
        if d.words.get(i)? != ".." {
            return None;
        }
        i += 1;
        let hi = read_integer(d, &mut i)?;
        if !integer_fits(lo, ty) || !integer_fits(hi, ty) {
            let ty_name = format!("{ty:?}").to_ascii_uppercase();
            let bad = if !integer_fits(lo, ty) { lo } else { hi };
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                format!("{bad} does not fit in {ty_name}")
            });
            return None;
        }
        if lo > hi {
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                format!("subrange bounds {lo}..{hi} must be ascending")
            });
            return None;
        }
        if d.words.get(i)? != ")" {
            return None;
        }
        i += 1;
        let default = if d.words.get(i)? == ":=" {
            i += 1;
            read_integer(d, &mut i)?
        } else if lo <= 0 && hi >= 0 {
            0
        } else {
            lo
        };
        if !(lo..=hi).contains(&default) {
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                format!("{default} is outside {lo}..{hi}")
            });
            return None;
        }
        if d.words.get(i)? == ";" {
            i += 1;
        } else if d.key(i) != "END_TYPE" {
            return None;
        }
        Some((
            Self {
                name: d.words[at].clone(),
                ty,
                lo,
                hi,
                default,
                scratch: None,
                input_at: None,
            },
            i,
        ))
    }

    pub(super) fn function_result(
        &self,
        emit: &mut Emit,
        scope: &mut Scope,
        at: usize,
    ) -> Option<()> {
        if !matches!(self.ty, Scalar::Int | Scalar::Lint | Scalar::Ulint) {
            return None;
        }
        let name = &emit.doc.words[at];
        let ty = format!("{:?}", self.ty).to_ascii_uppercase();
        let n = emit.pads;
        emit.pads += 1;
        let mut range = self.clone();
        range.scratch = Some(n);
        let key = emit.doc.key(at);
        scope.roots.insert(key.clone(), ty.clone());
        scope.intervals.insert(key, range);
        emit.text.push_str(&format!(
            "FUNCTION {name} : {ty} VAR OIP_PAD_RANGE_{n}: {ty}; OIP_PAD_DELTA_{n}:DINT; END_VAR "
        ));
        if self.default != 0 {
            // Initialise paths without an explicit result assignment.
            if emit
                .doc
                .words
                .get(at + 3)?
                .to_ascii_uppercase()
                .starts_with("VAR")
            {
                return None;
            }
            emit.text.push_str(&format!("{name} := {}; ", self.default));
        }
        Some(())
    }

    pub(super) fn declare(&self, emit: &mut Emit, scope: &mut Scope, decl: Node) -> Option<()> {
        let d = emit.doc;
        let i = decl.r[2] as usize;
        if !decl.is(Kind::Declaration)
            || !matches!(
                emit.section.as_str(),
                "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_GLOBAL"
            )
        {
            return None;
        }
        let mut pos = decl.token() + 1;
        let initial = if decl.child(1).is_some() {
            if d.words.get(pos)? != ":=" {
                return None;
            }
            pos += 1;
            let mut val = read_integer(d, &mut pos)?;
            while let Some(op) = d.words.get(pos).map(String::as_str)
                && matches!(op, "+" | "-")
            {
                pos += 1;
                let rhs = read_integer(d, &mut pos)?;
                val = if op == "+" {
                    val.checked_add(rhs)?
                } else {
                    val.checked_sub(rhs)?
                };
            }
            val
        } else {
            self.default
        };
        if pos + 1 != decl.next() || !(self.lo..=self.hi).contains(&initial) {
            if pos + 1 == decl.next() {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!(
                        "{initial} is outside {} ({}..{})",
                        self.name, self.lo, self.hi
                    )
                });
            }
            return None;
        }
        let ty = format!("{:?}", self.ty).to_ascii_uppercase();
        let width = layout::plan(&[1, self.ty as u32, 0]).first().copied()?;
        for at in (i..decl.token()).step_by(2) {
            let name = &d.words[at];
            let key = d.key(at);
            if scope.roots.insert(key.clone(), ty.clone()).is_some() {
                return None;
            }
            if emit.section == "VAR_INPUT" {
                scope.inputs.push(key.clone());
            }
            emit.budget = emit
                .budget
                .checked_sub(emit.owner.len() + self.name.len() + name.len() + 128)?;
            emit.names.push(format!(
                "#{}{name}:{}:{}:{}",
                emit.owner, self.name, self.lo, self.hi
            ));
            emit.text.push_str(&format!("{name} : {ty} := {initial}; "));
            scope.size = scope
                .size
                .checked_next_multiple_of(width)?
                .checked_add(width)?;
            scope.align = scope.align.max(width);
            let mut range = self.clone();
            if (width == 8 || self.ty == Scalar::Int) && emit.section == "VAR_INPUT" {
                range.input_at = Some(d.offsets[at]);
            }
            if width == 8 && range.input_at.is_none() && emit.range_writes.contains(&key) {
                if !matches!(emit.section.as_str(), "VAR" | "VAR_GLOBAL") {
                    return None;
                }
                // A fault reports both the original value and the relative
                // source offset. Neither fits in the eight-byte loop guard.
                let n = emit.pads;
                emit.pads += 1;
                emit.text.push_str(&format!(
                    "OIP_PAD_RANGE_{n}: {ty}; OIP_PAD_DELTA_{n}:DINT; "
                ));
                scope.size = scope.size.checked_add(12)?;
                range.scratch = Some(n);
            }
            scope.intervals.insert(key, range);
        }
        Some(())
    }
}

pub(super) fn guard_ranges<'a>(
    emit: &mut Emit<'a>,
    env: &Environment<'_, 'a>,
    stmt: Node,
    i: usize,
) -> Option<bool> {
    let d = emit.doc;
    for at in i..stmt.next() {
        if d.words.get(at + 1).is_none_or(|s| s != "(") {
            continue;
        }
        let head = d.key(at);
        let Some(callee) = env.block(&head).or_else(|| env.functions.get(&head)) else {
            continue;
        };
        if !callee.intervals.values().any(|r| r.input_at.is_some()) {
            continue;
        }
        // A value already constrained to the formal's interval cannot fail
        // the input check. The callee also checks every result assignment.
        if stmt.is(Kind::Assign)
            && at == i + 2
            && stmt.next() == i + 7
            && d.words[i + 1] == ":="
            && d.kinds[i + 4] == lexer::IDENT
            && d.words[i + 5] == ")"
            && d.words[i + 6] == ";"
            && callee.inputs.len() == 1
            && env.functions.contains_key(&head)
            && let Some(formal) = callee.intervals.get(&callee.inputs[0])
            && let Some(result) = callee.intervals.get(&head)
            && let Some(input) = env.scope(&d.key(i + 4)).intervals.get(&d.key(i + 4))
            && let Some(output) = env.scope(&d.key(i)).intervals.get(&d.key(i))
            && formal.ty == input.ty
            && formal.lo <= input.lo
            && formal.hi >= input.hi
            && output.ty == result.ty
            && output.lo <= result.lo
            && output.hi >= result.hi
        {
            return Some(false);
        }
        // Check a scalar input before committing it to an instance. Calls
        // embedded in expressions need to preserve their evaluation order.
        if !env.rewrites.is_empty()
            || !(stmt.is(Kind::Block) && at == i
                || stmt.is(Kind::Assign)
                    && at == i + 2
                    && d.words[i + 1] == ":="
                    && !env.scope(&d.key(i)).intervals.contains_key(&d.key(i)))
        {
            return None;
        }
        let end = stmt.next();
        if d.words[end - 2] != ")" || d.words[end - 1] != ";" {
            return None;
        }
        let (pin, start) = if d.words.get(at + 3)? == ":=" {
            (d.key(at + 2), at + 4)
        } else {
            (callee.inputs.first()?.clone(), at + 2)
        };
        let range = callee.intervals.get(&pin)?;
        let site = range.input_at?;
        if start + 3 != end || !matches!(d.kinds[start], lexer::NUM | lexer::IDENT) {
            return None;
        }
        let n = emit.pads;
        emit.pads += 1;
        let ty = format!("{:?}", range.ty).to_ascii_uppercase();
        let decl = format!("VAR OIP_PAD_RANGE_{n}:{ty}; OIP_PAD_DELTA_{n}:DINT; END_VAR ");
        let check = format!(
            "OIP_PAD_RANGE_{n} := {}; {} {} OIP_PAD_RANGE_{n}); ",
            d.words[start],
            range.guard(n, site),
            d.words[i..start].join(" ")
        );
        emit.budget = emit.budget.checked_sub(decl.len() + check.len())?;
        emit.text.insert_str(emit.body_start?, &decl);
        emit.text.push_str(&check);
        return Some(true);
    }
    if env.local.intervals.is_empty() && env.globals.intervals.is_empty() {
        return Some(false);
    }
    if stmt.is(Kind::For) {
        let key = d.key(i + 1);
        if let Some(range) = env.scope(&key).intervals.get(&key) {
            let n = range.scratch?;
            let end = stmt.next();
            let body = (i + 3..end).find(|&p| d.key(p) == "DO")? + 1;
            if !env.rewrites.is_empty() || range.input_at.is_some() || d.words[i + 2] != ":=" {
                return None;
            }
            // A loop publishes its counter before the first test and after
            // the final step. Validate both before copying into visible storage.
            // Do not hide a write through an alias or a nested call.
            for p in i + 3..end {
                let k = d.key(p);
                if matches!(k.as_str(), "[" | "^" | "=>" | "(")
                    || env.scope(&k).intervals.contains_key(&k)
                        && (d.words.get(p + 1).is_some_and(|word| word == ":=") || k != key)
                {
                    return None;
                }
            }
            let transfer = format!(
                "{}{} := OIP_PAD_RANGE_{n}; ",
                range.guard(n, d.offsets[i]),
                d.words[i + 1]
            );
            let prefix = format!("FOR OIP_PAD_RANGE_{n} ");
            emit.budget = emit.budget.checked_sub(prefix.len() + 2 * transfer.len())?;
            emit.text.push_str(&prefix);
            emit.body(env, i + 2, body)?;
            emit.text.push_str(&transfer);
            emit.body(env, body, end)?;
            emit.text.push_str(&transfer);
            return Some(true);
        }
    }
    if stmt.is(Kind::Block)
        && stmt.next() == i + 7
        && d.words[i + 1] == "("
        && d.words[i + 3] == "=>"
        && d.words[i + 5] == ")"
        && d.words[i + 6] == ";"
        && env.rewrites.is_empty()
    {
        let dst = d.key(i + 4);
        if let Some(range) = env.scope(&dst).intervals.get(&dst) {
            let n = range.scratch?;
            let checked = format!(
                "{}({} => OIP_PAD_RANGE_{n}); {} {} := OIP_PAD_RANGE_{n}; ",
                d.words[i],
                d.words[i + 2],
                range.guard(n, d.offsets[i + 4]),
                d.words[i + 4]
            );
            emit.budget = emit.budget.checked_sub(checked.len())?;
            emit.text.push_str(&checked);
            return Some(true);
        }
    }
    // The result was checked at every write in the callee. A transfer
    // into a containing interval therefore needs no second check.
    if stmt.is(Kind::Assign)
        && stmt.next() == i + 6
        && d.words[i + 1] == ":="
        && d.words[i + 3] == "("
        && d.words[i + 4] == ")"
        && d.words[i + 5] == ";"
    {
        let target = d.key(i);
        let function = d.key(i + 2);
        if let Some(dst) = env.scope(&target).intervals.get(&target)
            && let Some(src) = env
                .functions
                .get(&function)
                .and_then(|s| s.intervals.get(&function))
            && src.ty == dst.ty
            && src.lo >= dst.lo
            && src.hi <= dst.hi
        {
            return Some(false);
        }
    }
    for at in i..stmt.next() {
        let key = d.key(at);
        let Some(range) = env.scope(&key).intervals.get(&key) else {
            continue;
        };
        // A call with an in-out or output parameter needs an independent
        // check at the write site. Do not erase its range in this pass.
        if !stmt.is(Kind::Assign)
            || at == i && d.words.get(i + 1)? != ":="
            || d.words[i..stmt.next()]
                .iter()
                .any(|s| s == "=>" || s == "(" || s == "^")
        {
            if stmt.is(Kind::Block) {
                let ty_name = format!("{:?}", range.ty).to_ascii_uppercase();
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!("VAR_IN_OUT needs exactly {ty_name}, got {}", range.name)
                });
            }
            return None;
        }
    }
    let key = d.key(i);
    let Some(range) = env.scope(&key).intervals.get(&key) else {
        return Some(false);
    };
    if d.words.get(stmt.next() - 1)? != ";" || !env.rewrites.is_empty() {
        return None;
    }
    let n = if let Some(n) = range.scratch {
        n
    } else if range.ty == Scalar::Int {
        let n = emit.pads;
        emit.pads += 1;
        emit.private_slot(&format!("VAR OIP_PAD_RANGE_{n}:INT; END_VAR "))?;
        n
    } else {
        return None;
    };
    let dst = &d.words[i];
    let prefix = format!("OIP_PAD_RANGE_{n} := ");
    let suffix = format!(
        "{}{} := OIP_PAD_RANGE_{n}; ",
        range.guard(n, d.offsets[i]),
        dst
    );
    emit.budget = emit.budget.checked_sub(prefix.len() + suffix.len())?;
    emit.text.push_str(&prefix);
    emit.body(env, i + 2, stmt.next())?;
    emit.text.push_str(&suffix);
    Some(true)
}

#[cfg(test)]
mod tests {
    #[test]
    fn checks_wide_subrange_before_transferring_arguments() {
        for body in [
            "VAR n:High; END_VAR FOR n:=9007199254740992 TO 9007199254740993 DO EXIT; END_FOR;",
            "CLASS C METHOD M VAR_INPUT n:High; END_VAR END_METHOD END_CLASS VAR obj:C; END_VAR obj.M(9007199254740992);",
            "FUNCTION B : High B:=9007199254740992; END_FUNCTION VAR outVal:LINT; END_VAR outVal:=B();",
            "FUNCTION B : LINT VAR_INPUT a:High; END_VAR END_FUNCTION VAR outVal:LINT; END_VAR outVal:=B(9007199254740992);",
            "FUNCTION_BLOCK B VAR_INPUT a:High; END_VAR END_FUNCTION_BLOCK VAR inst:B; END_VAR inst(a:=9007199254740992);",
            "FUNCTION_BLOCK B VAR_OUTPUT a:LINT; END_VAR a:=9007199254740992; END_FUNCTION_BLOCK VAR inst:B; outVal:High; END_VAR inst(a=>outVal);",
        ] {
            let text =
                format!("TYPE High : LINT (9007199254740993..9007199254740994); END_TYPE {body}");
            let image =
                crate::Compiler::default().compile(&text.encode_utf16().collect::<Vec<_>>());
            assert!(image.is_some(), "{body}");
        }
    }
}
