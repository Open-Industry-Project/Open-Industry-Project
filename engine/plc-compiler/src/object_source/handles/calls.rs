//! Resolve method signatures against the static type. Choose the concrete
//! implementation at the call site and run it in that receiver's storage.
use super::*;

pub(super) struct Actual {
    pub label: Option<String>,
    pub output: bool,
    pub value: Value,
}

impl Context<'_> {
    pub fn arguments(&mut self, s: &Scope, i: &mut usize, depth: usize) -> Option<Vec<Actual>> {
        let d = self.d;
        d.require(i, "(")?;
        let mut args = Vec::new();
        if d.take(i, ")") {
            return Some(args);
        }
        let named = matches!(d.key(*i + 1), ":=" | "=>");
        loop {
            let mut label = None;
            let mut output = false;
            if named {
                label = Some(d.key(d.name(i)?).to_owned());
                output = d.take(i, "=>");
                if !output {
                    d.require(i, ":=")?;
                }
            }
            let mut value = self.expr(s, i, 1, depth + 1)?;
            if let Value::Place(p) = &value {
                if p.targets.iter().any(|(_, id)| self.cells[*id].borrowed) {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        "reference cannot outlive a temporary local".into()
                    });
                    return None;
                }
            } else if matches!(value, Value::Handle { borrowed: true, .. }) {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "reference cannot outlive a temporary local".into()
                });
                return None;
            }
            if !output
                && let Value::Place(p) = &value
                && p.targets.is_empty()
            {
                return None;
            }
            if output && !matches!(value, Value::Place(_)) {
                return None;
            }
            if let Value::Scalar(text) = &mut value
                && text.is_empty()
            {
                return None;
            }
            args.push(Actual {
                label,
                output,
                value,
            });
            if args.len() > 128 {
                return None;
            }
            if !d.take(i, ",") {
                break;
            }
        }
        d.require(i, ")")?;
        Some(args)
    }

    pub(super) fn bind(
        &mut self,
        fields: &[FieldDef],
        args: &[Actual],
        block: bool,
    ) -> Option<HashMap<String, Value>> {
        let d = self.d;
        let mut all = HashMap::new();
        let mut positional = fields.iter().filter(|f| matches!(f.mode, Input | InOut));
        for arg in args {
            let field = if let Some(name) = &arg.label {
                fields.iter().find(|f| d.key(f.name) == name)?
            } else {
                positional.next()?
            };
            if field.mode == Local || arg.output != (field.mode == Output) {
                return None;
            }
            if matches!(field.mode, InOut | Output) {
                let Value::Place(p) = &arg.value else {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("VAR_IN_OUT '{}' needs a variable", d.text[field.name])
                    });
                    return None;
                };
                if p.readonly {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!(
                            "cannot pass read-only, CONSTANT, or FOR control variable to VAR_IN_OUT '{}'",
                            d.text[field.name]
                        )
                    });
                    return None;
                }
                let open = field.ty.strip_prefix("[*]").is_some_and(|item| {
                    self.p
                        .arrays
                        .get(&p.ty)
                        .is_some_and(|(_, _, ty)| ty == item)
                });
                if p.ty != field.ty && !(open && field.mode == InOut) {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        if field.ty.starts_with("[*]") {
                            format!("VAR_IN_OUT '{}' needs ARRAY", d.text[field.name])
                        } else {
                            format!(
                                "VAR_IN_OUT '{}' needs exactly {}, got {}",
                                d.text[field.name], field.ty, p.ty
                            )
                        }
                    });
                    return None;
                }
            }
            if all
                .insert(d.key(field.name).to_owned(), arg.value.clone())
                .is_some()
            {
                return None;
            }
        }
        if !block && !args.is_empty() && args[0].label.is_none() && positional.next().is_some() {
            return None;
        }
        Some(all)
    }

    pub fn run(
        &mut self,
        routine: &Routine,
        receiver: Option<usize>,
        actuals: &[Actual],
        owner: Option<&str>,
    ) -> Option<Value> {
        let d = self.d;
        if self.active.len() >= 12 || !self.active.insert(routine.name) {
            return None;
        }
        self.checked.insert(routine.name);
        let mut scope = Scope {
            receiver,
            owner: owner.map(String::from),
            ..Scope::default()
        };
        let mut args = self.bind(&routine.args, actuals, false)?;
        // A typed place (including a method result) fixes a homogeneous
        // generic input family. Keep the concrete type in the result cell.
        let mut families = HashMap::new();
        for item in &routine.args {
            let Some(mask) = crate::function_source::members(&item.ty) else {
                continue;
            };
            if item.mode != Input || item.init.is_some() || receiver.is_some() {
                return None;
            }
            let ty = match args.get(d.key(item.name))? {
                Value::Place(p) => p.ty.clone(),
                Value::Scalar(text) if text.parse::<i16>().is_ok() => "INT".to_owned(),
                Value::Scalar(text)
                    if text.eq_ignore_ascii_case("TRUE") || text.eq_ignore_ascii_case("FALSE") =>
                {
                    "BOOL".to_owned()
                }
                Value::Scalar(text)
                    if text.contains(['.', 'e', 'E'])
                        && text.parse::<f32>().is_ok_and(|v| v.is_finite()) =>
                {
                    "REAL".to_owned()
                }
                Value::Scalar(text) => {
                    let (t, _) = crate::source_body::numeric::typed(&text.to_ascii_uppercase())?;
                    format!("{t:?}").to_ascii_uppercase()
                }
                _ => return None,
            };
            let t = source::scalar(ty.split('[').next()?)?;
            if mask & (1u32 << t as u32) == 0
                || families
                    .insert(item.ty.as_str(), ty.clone())
                    .is_some_and(|prev| prev != ty)
            {
                return None;
            }
        }
        let concrete = |ty: &String| {
            families
                .get(ty.as_str())
                .cloned()
                .unwrap_or_else(|| ty.clone())
        };
        let mut transfers = vec![];
        for item in &routine.args {
            let key = d.key(item.name);
            let value = args.remove(key);
            let p = if item.mode == InOut {
                let Some(Value::Place(target)) = value else {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("call requires VAR_IN_OUT '{}'", d.text[item.name])
                    });
                    return None;
                };
                target
            } else {
                let id = self.allocate(&concrete(&item.ty), None, Some(item), true, 0)?;
                let mut p = self.place(id);
                if let Some(arg) = value {
                    if item.mode == Input {
                        if self.write(&p, arg).is_none() {
                            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                                "reference does not refer to exactly the expected type".into()
                            });
                            return None;
                        }
                    } else if let Value::Place(target) = arg {
                        transfers.push((target, p.clone()));
                    }
                }
                if let Some(interval) = self.p.input_checks.get(&item.name) {
                    let input = self.read(&p)?;
                    let (declaration, check, metadata) =
                        interval.checked_argument(self.names.len(), d.offsets[item.name], &input);
                    self.declarations.push_str(&declaration);
                    self.body.push_str(&check);
                    self.names.push(metadata);
                    p.readonly = true;
                }
                p
            };
            scope.vars.insert(key.to_owned(), p);
        }
        let result = if let Some(ty) = &routine.result {
            let initial = routine.result_init.as_ref().map(|value| FieldDef {
                name: routine.name,
                ty: ty.clone(),
                mode: Local,
                init: Some(value.clone()),
                retain: false,
            });
            let id = self.allocate(&concrete(ty), None, initial.as_ref(), true, 0)?;
            let p = self.place(id);
            scope.vars.insert(d.key(routine.name).to_owned(), p.clone());
            Value::Place(p)
        } else {
            Value::Void
        };
        if d.keys[routine.body.clone()]
            .iter()
            .any(|word| word == "RETURN")
        {
            let flag = self.scratch("BOOL")?;
            self.body.push_str(&format!("{flag}:=FALSE;\n"));
            scope.returned = Some(flag);
        }
        self.routine_body(&mut scope, routine)?;
        // Aggregate parameters may contain reference slots below the root.
        // Check every formal even when this call has no output bindings.
        for formal in &routine.args {
            if formal.mode != Local && self.escapes(scope.vars.get(d.key(formal.name))?) {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "reference cannot outlive a temporary local".into()
                });
                return None;
            }
        }
        if let Value::Place(result) = &result
            && self.escapes(result)
        {
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                "function or method result cannot outlive a temporary local".into()
            });
            return None;
        }
        for (target, from) in transfers {
            if self.escapes(&from) {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "output reference cannot outlive a temporary local".into()
                });
                return None;
            }
            self.write(&target, Value::Place(from))?;
        }
        self.active.remove(&routine.name);
        Some(result)
    }

    fn escapes(&self, p: &Place) -> bool {
        p.targets.iter().any(|(_, id)| {
            self.cells[*id].borrowed
                || self
                    .children(*id)
                    .iter()
                    .any(|(_, child)| self.escapes(&self.place(*child)))
        })
    }

    pub fn method(
        &mut self,
        scope: &Scope,
        mut receiver: Place,
        name: &str,
        args: &[Actual],
        parent: Option<&str>,
    ) -> Option<Value> {
        let interface = self.p.interface(&receiver.ty);
        let (declaring, signature) = self.p.owner(parent.unwrap_or(&receiver.ty), name)?;
        let visible = match signature.access {
            declarations::Access::Public => true,
            declarations::Access::Private => scope.owner.as_deref() == Some(declaring),
            declarations::Access::Protected => scope
                .owner
                .as_deref()
                .is_some_and(|caller| self.p.subtype(caller, declaring)),
        };
        if !visible {
            return None;
        }
        let signature = signature.clone();
        self.bind(&signature.args, args, false)?;
        if interface {
            receiver = self.indirect(&receiver, true)?;
        }
        let output = if let Some(ty) = &signature.result {
            let id = self.allocate(ty, None, None, true, 0)?;
            Some(self.place(id))
        } else {
            None
        };
        for (test, id) in receiver.targets {
            let mut owner = parent.unwrap_or(&self.cells[id].ty).to_owned();
            let routine = loop {
                let class = self.p.objects.get(&owner)?;
                if let Some(r) = class.methods.get(name) {
                    break r.clone();
                }
                owner = class.parent.clone()?;
            };
            self.begin(&test);
            let result = self.run(&routine, Some(id), args, Some(&owner))?;
            if let Some(p) = &output {
                self.write(p, result)?;
            }
            self.end(&test);
        }
        Some(output.map_or(Value::Void, |mut p| {
            p.readonly = true;
            Value::Place(p)
        }))
    }

    // Methods can read the last open-array binding even on a scan in
    // which the block itself did not run. The arena's zero value means
    // that no call has supplied an array since the last restart.
    fn bind_array(&mut self, key: (usize, String), target: &Place) -> Option<()> {
        let (address, borrowed) = self.address(target)?;
        if borrowed {
            return None;
        }
        let slot = if let Some(slot) = self.array_slots.get(&key) {
            if self.bindings.get(&key)?.ty != target.ty {
                return None;
            }
            slot.clone()
        } else {
            let slot = self.scratch("DINT")?;
            let targets = self
                .cells
                .iter()
                .enumerate()
                .filter(|(_, cell)| cell.ty == target.ty && !cell.temporary)
                .map(|(id, _)| (format!("{slot}={}", id + 1), id))
                .collect::<Vec<_>>();
            if targets.is_empty() || targets.len() > 256 {
                return None;
            }
            self.bindings.insert(
                key.clone(),
                Place {
                    ty: target.ty.clone(),
                    targets,
                    readonly: false,
                },
            );
            self.array_slots.insert(key, slot.clone());
            slot
        };
        self.body.push_str(&format!("{slot}:={address};\n"));
        Some(())
    }

    pub fn block(&mut self, p: &Place, args: &[Actual]) -> Option<()> {
        let d = self.d;
        let class = self.p.objects.get(&p.ty)?;
        if !class.block || self.active.len() >= 12 || !self.active.insert(class.body.start) {
            return None;
        }
        let mut arguments = self.bind(&class.fields, args, true)?;
        self.checked.insert(class.body.start);
        let [(test, id)] = p.targets.as_slice() else {
            return None;
        };
        self.begin(test);
        let mut scope = Scope {
            receiver: Some(*id),
            owner: Some(p.ty.clone()),
            ..Scope::default()
        };
        let mut transfers = vec![];
        let mut restore = vec![];
        for f in &class.fields {
            let name = d.key(f.name);
            let arg = arguments.remove(name);
            if f.mode == InOut {
                let Value::Place(target) = arg? else {
                    return None;
                };
                let key = (*id, name.to_owned());
                let borrowed = target
                    .targets
                    .iter()
                    .any(|(_, id)| self.cells[*id].temporary);
                if !borrowed && f.ty.starts_with("[*]") {
                    self.bind_array(key, &target)?;
                    scope.vars.insert(name.to_owned(), target);
                    continue;
                }
                let previous = self.bindings.insert(key.clone(), target.clone());
                // A call borrowing local storage must restore the persistent
                // block binding before its caller's stack frame disappears.
                if borrowed {
                    restore.push((key, previous));
                } else if self.conditional > 0 || self.active.len() > 1 {
                    // A later method may only use a binding established
                    // on every path to that call.
                    return None;
                }
                scope.vars.insert(name.to_owned(), target);
            } else if f.mode == Input {
                if let Some(value) = arg {
                    let child = self.child(p, name)?;
                    self.write(&child, value)?;
                }
            } else if let Some(Value::Place(target)) = arg {
                let child = self.child(p, name)?;
                transfers.push((target, child));
            }
        }
        // Only a block invocation samples an edge. Method calls read the last
        // pulse without advancing the input's history.
        for field in &class.fields {
            let Some(&rising) = self.p.edges.get(&field.name) else {
                continue;
            };
            let raw = self.child(p, d.key(field.name))?;
            let (pulse, was) = self.cells[raw.targets.first()?.1].pulse?;
            let level = self.read(&raw)?;
            let previous = self.read(&self.place(was))?;
            let expr = if rising {
                format!("{level} AND NOT {previous}")
            } else {
                format!("NOT {level} AND {previous}")
            };
            self.write(&self.place(pulse), Value::Scalar(expr))?;
            self.write(&self.place(was), Value::Scalar(level))?;
        }
        self.statements(&scope, class.body.clone())?;
        for (key, old) in restore {
            if let Some(p) = old {
                self.bindings.insert(key, p);
            } else {
                self.bindings.remove(&key);
            }
        }
        for (to, from) in transfers {
            self.write(&to, Value::Place(from))?;
        }
        self.end(test);
        self.active.remove(&class.body.start);
        Some(())
    }
}
