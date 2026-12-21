//! Evaluate computed subscripts once, in expression order. Each arm uses
//! statically checked leaf addresses, so even a bad index cannot address a
//! neighbour in the arena. Bound expansion across nested selections.
use super::*;

#[test]
fn wide_subscripts_lower_to_checked_addresses() {
    for src in [
        "VAR_INPUT Eyes: ARRAY[0..9999] OF BOOL; END_VAR VAR_OUTPUT Lamps: ARRAY[0..9999] OF BOOL; END_VAR
         VAR i:DINT; END_VAR FOR i:=0 TO 9999 DO Lamps[i]:=NOT Eyes[i]; END_FOR;",
        "TYPE Cell:STRUCT Ready:BOOL; Pressure:REAL; END_STRUCT; END_TYPE
         VAR Cells: ARRAY[1..10000] OF Cell; i:DINT; sample:REAL; END_VAR
         i:=10000; Cells[i].Ready:=TRUE; Cells[i].Pressure:=17.25; sample:=Cells[i].Pressure;",
        "VAR before:DINT:=7; Counts: ARRAY[-10..9989] OF DINT; after:DINT:=9; i,j,result:DINT; END_VAR
         Counts[i]:=712; result:=Counts[j];",
    ] {
        let (flat, _) = super::expand(src).expect(src);
        let body = flat.rsplit_once("END_VAR").unwrap().1;
        assert!(body.len() < 4096 && body.matches("OIP_FN_INDEX_").count() >= 2, "{src}");
        assert!(body.contains("OIP_FN_ARRAY_BOUND_AT_"));
        assert!(crate::Compiler::default().compile(&src.encode_utf16().collect::<Vec<_>>()).is_some(), "{body}");
    }
}

#[test]
fn unsigned_index_cannot_alias_a_negative_element() {
    let src = "VAR a:ARRAY[-2..2] OF INT; i:ULINT:=18446744073709551615; x:INT; END_VAR x:=a[i];";
    let (flat, _) = super::expand(src).unwrap();
    assert!(flat.contains("OIP_PAD_RANGE_0:ULINT;"));
    assert!(flat.contains("OIP_PAD_RANGE_0 = 0 THEN"));
    assert!(!flat.contains("OIP_PAD_RANGE_0 = -1 THEN"));
    assert!(
        crate::Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .is_some()
    );
}

#[test]
fn computed_indices_preserve_reads_and_call_counts() {
    let src = "VAR_GLOBAL value:STRING[20]; END_VAR
      FUNCTION Pick:INT VAR_INPUT i:INT; END_VAR VAR_EXTERNAL value:STRING[20]; END_VAR
      value:=CONCAT(value,'x'); Pick:=i; END_FUNCTION
      PROGRAM Main VAR_EXTERNAL value:STRING[20]; END_VAR
      VAR i:INT; a:ARRAY[0..3] OF STRING[7]; END_VAR a[Pick(i)]:=value; END_PROGRAM";
    let (flat, _) = super::expand(src).unwrap();
    assert!(flat.find("OIP_PAD_VALUE_1:=").unwrap() < flat.rfind("Pick").unwrap());
    let lowered = crate::function_source::expand(&flat).unwrap();
    assert_eq!(lowered.matches("OIP_FN_Call0(").count(), 1);
    assert!(
        crate::Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .is_some()
    );
}

struct Selection {
    expr: Range<usize>,
    lo: i32,
    hi: i32,
    bad_literal: bool,
    unsigned: bool,
    origin: u32,
}

fn selectors(d: &Document, env: &Environment, start: usize, end: usize) -> Option<Vec<Selection>> {
    let mut stack = Vec::<Vec<usize>>::new();
    let mut found = vec![];
    for i in start..end {
        match d.words[i].as_str() {
            "[" => stack.push(vec![i]),
            "(" => stack.push(vec![]),
            ")" => {
                if !stack.pop()?.is_empty() {
                    return None;
                }
            }
            "," => {
                if let Some(s) = stack.last_mut()
                    && !s.is_empty()
                {
                    s.push(i)
                }
            }
            "]" => {
                let mut positions = stack.pop()?;
                let bracket = *positions.first()?;
                let key = d.key(bracket.checked_sub(1)?);
                let Some(parent) = env.scope(&key).places.get(&key) else {
                    continue;
                };
                let Form::Array { dims, .. } = &parent.ty.kind else {
                    continue;
                };
                if positions.len() != dims.len() {
                    return None;
                }
                positions.push(i);
                for (bounds, &(lo, n)) in positions.windows(2).zip(dims) {
                    let hi = lo.checked_add(i32::try_from(n).ok()?.checked_sub(1)?)?;
                    let expr = bounds[0] + 1..bounds[1];
                    if expr.is_empty() {
                        return None;
                    }
                    let mut at = expr.start;
                    let value = d
                        .index(&mut at, crate::Scalar::Dint)
                        .filter(|_| at == expr.end);
                    if value.is_some_and(|x| (lo..=hi).contains(&x)) {
                        continue;
                    }
                    let key = d.key(expr.start);
                    let unsigned = expr.len() == 1
                        && (env
                            .scope(&key)
                            .roots
                            .get(&key)
                            .is_some_and(|t| t == "ULINT")
                            || key.starts_with("ULINT#")
                            || crate::source::whole(&key).is_some_and(|n| n > i64::MAX as u64));
                    found.push(Selection {
                        expr,
                        lo,
                        hi,
                        bad_literal: value.is_some(),
                        unsigned,
                        origin: d.offsets[bracket - 1],
                    });
                }
            }
            _ => {}
        }
    }
    if !stack.is_empty() || found.len() > 12 {
        return None;
    }
    Some(found)
}

impl<'a> Emit<'a> {
    pub(super) fn private_slot(&mut self, declaration: &str) -> Option<()> {
        let i = self.body_start.as_mut()?;
        self.budget = self.budget.checked_sub(declaration.len())?;
        self.text.insert_str(*i, declaration);
        *i += declaration.len();
        Some(())
    }
    pub(super) fn indexed_statement(
        &mut self,
        env: &mut Environment<'_, 'a>,
        start: usize,
        end: usize,
    ) -> Option<bool> {
        let d = self.doc;
        if !d.words[start..end].iter().any(|s| s == "[") {
            return Some(false);
        }
        let mut items = selectors(d, env, start, end)?;
        if items.is_empty() {
            return Some(false);
        }
        // The structured pass emits a checked address for wide numeric arrays.
        // Do not first generate thousands of arms that cannot fit this tree.
        if items
            .iter()
            .any(|s| s.lo.abs_diff(s.hi) >= INDEXED_MIN - 1 && !s.bad_literal)
        {
            self.structured(env, d.root(start, STMT)?)?;
            return Some(true);
        }
        let mut slots = [self.scratch, None];
        for item in &items {
            let index = usize::from(item.unsigned);
            if slots[index].is_some() {
                continue;
            }
            let n = self.pads;
            self.pads += 1;
            let ty = if item.unsigned { "ULINT" } else { "LINT" };
            self.private_slot(&format!(
                "VAR OIP_PAD_RANGE_{n}:{ty}; OIP_PAD_DELTA_{n}:DINT; END_VAR\n"
            ))?;
            slots[index] = Some(n);
        }
        self.scratch = slots[0];
        // An assignment reads its value before resolving the destination.
        // Save a scalar source if the destination itself invokes a function.
        if let Some(assign) = (start..end).find(|&i| d.words[i] == ":=")
            && d.root(start, STMT)?.is(Kind::Assign)
        {
            let effect = items.iter().any(|item| {
                item.expr.end <= assign && d.words[item.expr.clone()].iter().any(|s| s == "(")
            });
            if effect {
                if assign + 3 != end {
                    return None;
                }
                let src = d.key(assign + 1);
                let ty = env.scope(&src).roots.get(&src)?;
                source::scalar(ty.split('[').next()?)?;
                let n = self.pads;
                self.pads += 1;
                let temp = format!("OIP_PAD_VALUE_{n}");
                self.private_slot(&format!("VAR {temp}:{ty}; END_VAR\n"))?;
                self.text.push_str(&format!("{temp}:={src}; "));
                env.rewrites.insert(assign + 1, temp);
            }
            items.sort_by_key(|s| s.expr.start < assign);
        }
        let mut remaining = 4096;
        self.select(env, start..end, &items, slots, &mut remaining)?;
        Some(true)
    }
    fn select(
        &mut self,
        env: &mut Environment<'_, 'a>,
        statement: Range<usize>,
        items: &[Selection],
        slots: [Option<usize>; 2],
        remaining: &mut usize,
    ) -> Option<()> {
        let d = self.doc;
        *remaining = remaining.checked_sub(1)?;
        let Some((first, later)) = items.split_first() else {
            return self.body(env, statement.start, statement.end);
        };
        let Selection {
            expr,
            lo,
            hi,
            bad_literal,
            unsigned,
            origin,
        } = first;
        // Loading a plain index again cannot change it in a side-effect-free
        // statement. Reuse the selected arm for repeated reads of that index.
        if expr.len() == 1
            && d.kinds[expr.start] == lexer::IDENT
            && !d.words[statement.clone()].iter().any(|s| s == "(")
            && let Some(index) = env.selected.iter().find_map(|(&i, &(end, n))| {
                (i + 1 == end && d.words[i].eq_ignore_ascii_case(&d.words[expr.start])).then_some(n)
            })
            && (*lo..=*hi).contains(&index)
        {
            env.selected.insert(expr.start, (expr.end, index));
            self.select(env, statement, later, slots, remaining)?;
            env.selected.remove(&expr.start);
            return Some(());
        }
        // Keep all 64 bits until the unsigned check has succeeded. A high
        // index reinterpreted as signed could alias a negative lower bound.
        let index_slot = slots[usize::from(*unsigned)]?;
        let slot = format!("OIP_PAD_RANGE_{index_slot}");
        self.text.push_str(&format!("{slot} := "));
        self.body(env, expr.start, expr.end)?;
        self.text.push_str("; ");
        let fault = format!("OIP_FN_ARRAY_BOUND_AT_{origin}({slot},{lo},{hi}); ");
        if *bad_literal || *unsigned && *hi < 0 {
            // Keep the unreachable statement for type checking.
            self.text.push_str(&fault);
            env.selected.insert(expr.start, (expr.end, *lo));
            self.select(env, statement, later, slots, remaining)?;
        } else {
            // Bound statement growth before emitting the first arm. A balanced
            // split keeps both the parser depth and executed comparisons small.
            if hi.abs_diff(*lo) as usize >= *remaining {
                return None;
            }
            let lower = if *unsigned { (*lo).max(0) } else { *lo };
            self.arms(lower, *hi, &slot, &fault, &mut |emit, n| {
                env.selected.insert(expr.start, (expr.end, n));
                emit.select(env, statement.clone(), later, slots, remaining)
            })?;
        }
        env.selected.remove(&expr.start);
        Some(())
    }

    fn arms(
        &mut self,
        lo: i32,
        hi: i32,
        slot: &str,
        fault: &str,
        arm: &mut impl FnMut(&mut Self, i32) -> Option<()>,
    ) -> Option<()> {
        if lo.abs_diff(hi) >= 8 {
            let mid = lo.midpoint(hi);
            self.text.push_str(&format!("IF {slot} <= {mid} THEN "));
            self.arms(lo, mid, slot, fault, arm)?;
            self.text.push_str("ELSE ");
            self.arms(mid + 1, hi, slot, fault, arm)?;
        } else {
            for n in lo..=hi {
                let branch = if n == lo { "IF" } else { "ELSIF" };
                self.text.push_str(&format!("{branch} {slot} = {n} THEN "));
                arm(self, n)?;
            }
            self.text.push_str(&format!("ELSE {fault} "));
        }
        self.text.push_str("END_IF;\n");
        Some(())
    }
}
