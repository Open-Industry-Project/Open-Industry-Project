//! Keep control flow around an indexed access. Each subscript is evaluated
//! once, at the point the containing expression is reached.
use super::*;

impl<'a> Node<'a> {
    fn items(self, n: usize) -> &'a [u32] {
        let i = self.r[self.id + n] as usize;
        &self.r[i + 1..i + 1 + self.r[i] as usize]
    }

    /// The variable a member or an element belongs to.
    fn root(mut self) -> Self {
        while (self.is(Kind::Member) || self.is(Kind::Index))
            && let Some(base) = self.child(1)
        {
            self = base;
        }
        self
    }

    fn literal_index(self, d: &Document, lo: i32, hi: i32) -> Option<i32> {
        (self.is(Kind::Atom)
            || (self.is(Kind::Unary)
                && self.child(1)?.is(Kind::Atom)
                && self.child(1)?.token() == self.token() + 1))
            .then(|| d.index(&mut self.token(), crate::Scalar::Dint))
            .flatten()
            .filter(|x| (lo..=hi).contains(x))
    }
}

impl Shape<'_> {
    /// The type of the one slot this value takes.
    fn slot_type(&self) -> Option<&str> {
        match &self.kind {
            Form::Atom(raw) => Some(raw),
            Form::Enum(_) => Some("INT"),
            _ => None,
        }
    }
}

fn partial_type(member: &str) -> Option<&'static str> {
    if member.starts_with("OIP_FN_BIT_") {
        return Some("BOOL");
    }
    match member.strip_prefix("OIP_FN_SLICE_")?.as_bytes().first()? {
        b'B' => Some("BYTE"),
        b'W' => Some("WORD"),
        b'D' => Some("DWORD"),
        _ => None,
    }
}

struct Access<'a> {
    group: Option<(Type<'a>, Vec<String>)>,
    ty: String,
    choices: Vec<String>,
    selector: String,
    range: Option<Rc<Interval>>,
}
impl Access<'_> {
    fn unbounded(&self, d: &Document, at: usize) -> Option<()> {
        let Some(range) = &self.range else {
            return Some(());
        };
        d.error(at, || {
            let ty = range.scalar();
            format!("VAR_IN_OUT needs exactly {ty}, got {}", range.name)
        });
        None
    }
    fn write(&self, out: &mut String, f: impl Fn(&str) -> String) {
        if self.choices.len() == 1 {
            out.push_str(&f(&self.choices[0]));
            return;
        }
        out.push_str(&format!("CASE {} OF ", self.selector));
        for (i, name) in self.choices.iter().enumerate() {
            out.push_str(&format!("{i}: {} ", f(name)));
        }
        out.push_str("END_CASE;\n");
    }
}

impl<'a> Emit<'a> {
    fn temporary(&mut self, ty: &str) -> Option<String> {
        source::scalar(ty.split('[').next()?)?;
        let name = format!("OIP_PAD_VALUE_{}", self.pads);
        self.pads += 1;
        self.private_slot(&format!("VAR {name}:{ty}; END_VAR\n"))?;
        Some(name)
    }

    fn checked_index(
        &mut self,
        env: &Environment<'_, 'a>,
        arg: Node<'a>,
        out: &mut String,
        root: usize,
        lo: i32,
        hi: i32,
    ) -> Option<String> {
        let value = self.read_expr(env, arg, out)?;
        let at = self.pads;
        self.pads += 1;
        let slot = format!("OIP_PAD_RANGE_{at}");
        self.private_slot(&format!(
            "VAR {slot}:LINT; OIP_PAD_DELTA_{at}:DINT; END_VAR\n"
        ))?;
        let offset = self.doc.offsets[root];
        out.push_str(&format!("{slot}:={value}; IF ({slot} < {lo}) OR ({slot} > {hi}) THEN OIP_FN_ARRAY_BOUND_AT_{offset}({slot},{lo},{hi}); END_IF;\n"));
        Some(format!("({slot} - ({lo}))"))
    }

    fn compact_access(
        &mut self,
        env: &Environment<'_, 'a>,
        array: &CompactArray<'a>,
        path: &[Node<'a>],
        root: usize,
        out: &mut String,
    ) -> Option<Access<'a>> {
        let d = self.doc;
        let Some((step, selectors)) = path.split_last() else {
            d.error(root, || format!("index '{}' by element. A whole-array operation exceeds the {MAX_LEAVES} field expansion budget", d.words[root]));
            return None;
        };
        if !step.is(Kind::Index) {
            return None;
        }
        let &[id] = step.items(2) else { return None };
        let Form::Array { element, .. } = &array.shape.kind else {
            return None;
        };
        let mut row = element.clone();
        let mut offset = 0u32;
        let mut selectors = selectors.iter().rev();
        while let Form::Row(_, fields) = &row.kind {
            let Some(member) = selectors.next() else {
                break;
            };
            if !member.is(Kind::Member) {
                return None;
            }
            let name = &d.words[member.token()];
            let Some(field) = fields.iter().find(|f| f.name.eq_ignore_ascii_case(name)) else {
                d.error(member.token(), || {
                    format!("{} has no field '{name}'", row.describe())
                });
                return None;
            };
            offset = offset.checked_add(field.offset)?;
            row = field.ty.clone();
        }

        // Compute a dynamic subscript once, including when copying a whole record.
        let lo = array.lo;
        let hi = i32::try_from(i64::from(lo) + i64::from(array.count) - 1).ok()?;
        let arg = step.at(id);
        let literal = arg.literal_index(d, lo, hi).map(|n| n - lo);
        let index = if literal.is_none() {
            let delta = self.checked_index(env, arg, out, root, lo, hi)?;
            let temp = self.temporary("LINT")?;
            out.push_str(&format!("{temp}:={delta};\n"));
            temp
        } else {
            String::new()
        };
        let place = |off, raw: &str| {
            let column;
            let marker = if matches!(element.kind, Form::Row(..)) {
                column = format!("OIP_COLUMN_{off}_{}_{raw}__{}", element.size, array.marker);
                &column
            } else {
                &array.marker
            };
            if let Some(n) = literal {
                format!("OIP_CELL_{n}_{marker}")
            } else {
                format!("{marker}.OIP_FN_INDEX_{}_1_{index}", array.count)
            }
        };
        let (ty, name, group) = if let Form::Atom(raw) = &row.kind {
            let mut ty = raw.clone();
            let mut name = place(offset, raw);
            for selector in selectors {
                if !selector.is(Kind::Member) || literal.is_none() {
                    return None;
                }
                let member = d.key(selector.token());
                ty = partial_type(&member)?.to_owned();
                name.push('.');
                name.push_str(&member);
            }
            (ty, name, None)
        } else {
            let mut paths = Vec::new();
            let mut types = Vec::new();
            self.budget = self.budget.checked_sub(row.leaves().checked_mul(64)?)?;
            row.visit_fields(offset, &mut |off, raw| {
                paths.push(place(off, raw));
                types.push(raw.to_owned());
            })?;
            (String::new(), paths.join(","), Some((row, types)))
        };
        Some(Access {
            group,
            ty,
            choices: vec![name],
            selector: String::new(),
            range: None,
        })
    }

    fn access(
        &mut self,
        env: &Environment<'_, 'a>,
        node: Node<'a>,
        out: &mut String,
    ) -> Option<Access<'a>> {
        self.place(env, node, out, false)
    }

    fn place(
        &mut self,
        env: &Environment<'_, 'a>,
        mut node: Node<'a>,
        out: &mut String,
        function_inout: bool,
    ) -> Option<Access<'a>> {
        let d = self.doc;
        let mut path = vec![];
        while node.is(Kind::Member) || node.is(Kind::Index) {
            path.push(node);
            node = node.child(1)?;
        }
        if !node.is(Kind::Atom) {
            return None;
        }
        let root = node.token();
        let key = d.key(root);
        let mut scope = env.scope(&key);
        if let Some(array) = scope.compact.get(&key) {
            return self.compact_access(env, array, &path, root, out);
        }
        let mut names = vec![key.clone()];
        let mut prefix = String::new();
        let mut selector = String::new();
        let mut indexed = None;
        let mut suffix = String::new();
        let mut raw = scope.roots.get(&key).cloned().unwrap_or_default();
        for step in path.into_iter().rev() {
            let parent = scope.places.get(&names[0]);
            if let Some(Place { ty, .. }) = parent
                && let Form::Atom(s) = &ty.kind
            {
                raw = s.clone();
            }
            if step.is(Kind::Member) {
                let member = d.key(step.token());
                if let Some(ty) = partial_type(&member) {
                    suffix.push_str(&format!(".{member}"));
                    raw = ty.to_owned();
                } else if let Some(block) = env.blocks.get(&raw) {
                    if names.len() == 1 && parent.is_none() && block.places.contains_key(&member) {
                        prefix = format!("{}.", d.words[root]);
                        scope = block;
                        names[0] = member;
                        raw = String::new();
                    } else {
                        raw = block.roots.get(&member)?.clone();
                        suffix.push_str(&format!(".{member}"));
                    }
                } else if parent.is_none() {
                    suffix.push_str(&format!(".{member}"));
                } else if let Some(mut pins) =
                    standard_records::kind(&raw).and_then(crate::standard_pins)
                {
                    let pin = pins.find(|pin| pin.name == member)?;
                    raw = format!("{:?}", pin.scalar).to_ascii_uppercase();
                    suffix.push_str(&format!(".{member}"));
                } else {
                    for name in &mut names {
                        name.push('.');
                        name.push_str(&member);
                    }
                }
                continue;
            }
            let Form::Array { dims, element, .. } = &parent?.ty.kind else {
                return None;
            };
            let indices = step.items(2);
            if indices.len() != dims.len() {
                return None;
            }
            for (j, (&(lo, n), &id)) in dims.iter().zip(indices).enumerate() {
                let arg = step.at(id);
                let hi = i32::try_from(i64::from(lo) + i64::from(n) - 1).ok()?;
                let sep = if j == 0 { "[" } else { "," };
                if let Some(value) = arg.literal_index(d, lo, hi) {
                    for name in &mut names {
                        name.push_str(&format!("{sep}{value}"));
                    }
                } else {
                    let delta = self.checked_index(env, arg, out, root, lo, hi)?;
                    if !selector.is_empty() {
                        selector = format!("({selector}) * {n} + ");
                    }
                    selector.push_str(&delta);
                    // A computed numeric pin needs the actual address even
                    // in a short bank. Two arguments can select the same row.
                    let reference = function_inout
                        && n > 1
                        && (element.numeric_record()
                            || (matches!(element.kind, Form::Atom(_))
                                && element.size == element.align));
                    if (n >= INDEXED_MIN || reference)
                        && dims.len() == 1
                        && names.len() == 1
                        && indexed.is_none()
                        && prefix.is_empty()
                        && !element.holds_block()
                        && !scope.inouts.contains(&key)
                    {
                        // The same field of every record has the same stride. Keep just the
                        // first field's path. Binding verifies both ends after final layout.
                        let index = self.temporary("LINT")?;
                        out.push_str(&format!("{index}:={selector};\n"));
                        indexed = Some((n, element.leaves(), index));
                        names[0].push_str(&format!("{sep}{lo}"));
                        selector.clear();
                        continue;
                    }
                    let count = names.len().checked_mul(n as usize)?;
                    if count > 4096 {
                        return None;
                    }
                    self.budget = self
                        .budget
                        .checked_sub(count.checked_mul(names[0].len() + 24)?)?;
                    let mut expanded = Vec::with_capacity(count);
                    for name in names {
                        for k in lo..=hi {
                            expanded.push(format!("{name}{sep}{k}"));
                        }
                    }
                    names = expanded;
                }
            }
            for name in &mut names {
                name.push(']');
            }
        }
        let mut group = None;
        let mut choices = Vec::with_capacity(names.len());
        let mut range = (names[0] == key)
            .then(|| scope.intervals.get(&key).cloned().map(Rc::new))
            .flatten();
        let slots = &self.names;
        let leaf = |id: usize| {
            let stem = if slots.get(id).is_some_and(|name| name.contains(':')) {
                "OIP_ENUM_"
            } else {
                "OIP_DATA_"
            };
            if let Some((count, step, index)) = &indexed {
                format!("{prefix}{stem}{id}.OIP_FN_INDEX_{count}_{step}_{index}")
            } else {
                format!("{prefix}{stem}{id}")
            }
        };
        for name in names {
            let text = if let Some(place) = scope.places.get(&name) {
                range.clone_from(&place.ty.range);
                let Some(s) = place.ty.slot_type() else {
                    if !suffix.is_empty() {
                        return None;
                    }
                    if group.is_none() {
                        let mut types = vec![String::new(); place.leaves.len()];
                        for p in scope.places.values() {
                            if place.leaves.contains(&p.leaves.start)
                                && let Some(s) = p.ty.slot_type()
                            {
                                types[p.leaves.start - place.leaves.start] = s.to_owned();
                            }
                        }
                        group = Some((place.ty.clone(), types));
                    }
                    choices.push(place.leaves.clone().map(leaf).collect::<Vec<_>>().join(","));
                    continue;
                };
                if suffix.is_empty() {
                    raw = s.to_owned();
                }
                format!("{}{suffix}", leaf(place.leaves.start))
            } else if name == key {
                format!(
                    "{}{suffix}",
                    env.rewrites.get(&root).unwrap_or(&d.words[root])
                )
            } else {
                return None;
            };
            choices.push(text);
        }
        if choices.len() > 1 {
            let temp = self.temporary("LINT")?;
            out.push_str(&format!("{temp}:={selector};\n"));
            selector = temp;
        }
        Some(Access {
            ty: raw,
            choices,
            selector,
            group,
            range,
        })
    }

    fn read_expr(
        &mut self,
        env: &Environment<'_, 'a>,
        node: Node<'a>,
        out: &mut String,
    ) -> Option<String> {
        let d = self.doc;
        let word = &d.words[node.token()];
        if node.is(Kind::Binary) {
            let a = self.read_expr(env, node.child(1)?, out)?;
            let b = self.read_expr(env, node.child(2)?, out)?;
            return Some(format!("({a} {word} {b})"));
        }
        if node.is(Kind::Unary) {
            let a = self.read_expr(env, node.child(1)?, out)?;
            return Some(format!("({word} {a})"));
        }
        if node.is(Kind::Call) {
            let mut args = Vec::new();
            let mut after = String::new();
            let function = env.functions.get(&d.key(node.token()));
            for (i, &[arg, id]) in node.pairs().iter().enumerate() {
                let output = arg >> 31 != 0;
                let formal = node.r[node.id + 2] != 0;
                let label = node.index(arg & 0x7fff_ffff);
                let writable = output
                    || function.is_some_and(|f| {
                        if formal {
                            f.inouts.contains(&d.key(label))
                        } else {
                            f.inputs.get(i).is_some_and(|name| f.inouts.contains(name))
                        }
                    });
                let x = if writable {
                    // A function binds the place once. Its other arguments
                    // may change the subscript before the call returns.
                    let mut setup = String::new();
                    let arg = self.place(env, node.at(id), &mut setup, !output)?;
                    if arg.group.is_some() {
                        return None;
                    }
                    if !output {
                        arg.unbounded(self.doc, node.at(id).token())?;
                    }
                    out.push_str(&setup);
                    if let Some(range) = &arg.range {
                        let offset = self.doc.offsets[node.at(id).root().token()];
                        let (value, check) = self.guarded(range, offset)?;
                        after.push_str(&check);
                        arg.write(&mut after, |name| format!("{name}:={value};"));
                        args.push(format!("{}=>{value}", d.words[label]));
                        continue;
                    }
                    if setup.is_empty() || (!output && arg.choices.len() == 1) {
                        arg.choices.into_iter().next()?
                    } else if !output
                        && arg
                            .choices
                            .iter()
                            .all(|name| name.starts_with("OIP_DATA_") && !name.contains('.'))
                        && source::scalar(&arg.ty).is_some_and(|ty| {
                            !source::character(ty)
                                && !matches!(
                                    ty,
                                    crate::Scalar::String
                                        | crate::Scalar::Wstring
                                        | crate::Scalar::Ustring
                                )
                        })
                    {
                        // A nonuniform row or forwarded array needs a CASE.
                        // Bind the chosen address before evaluating later pins.
                        let temp = format!("{}{}", crate::function_source::SELECTED_PIN, self.pads);
                        self.pads += 1;
                        self.private_slot(&format!("VAR {temp}:{}; END_VAR\n", arg.ty))?;
                        arg.write(out, |name| format!("{temp}:={name};"));
                        after.push_str(&format!("{temp}:=0;"));
                        temp
                    } else {
                        let temp = self.temporary(&arg.ty)?;
                        if !output {
                            arg.write(out, |name| format!("{temp}:={name};"));
                        }
                        arg.write(&mut after, |name| format!("{name}:={temp};"));
                        temp
                    }
                } else {
                    self.read_expr(env, node.at(id), out)?
                };
                args.push(if formal {
                    let op = if output { "=>" } else { ":=" };
                    format!("{}{op}{x}", d.words[label])
                } else {
                    x
                });
            }
            let call = format!("{word}({})", args.join(","));
            // A following subscript can read a global written by this call.
            if let Some(ty) = function.and_then(|f| f.result_type.as_deref()) {
                let value = self.temporary(ty)?;
                out.push_str(&format!("{value}:={call};{after}"));
                return Some(value);
            }
            return after.is_empty().then_some(call);
        }
        // Bit and slice instructions need a scalar slot. Read an indexed
        // word once and select from the copy, leaving writes on the real cell.
        if node.is(Kind::Member) && partial_type(&d.key(node.token())).is_some() {
            let mut setup = String::new();
            let base = self.access(env, node.child(1)?, &mut setup)?;
            if !setup.is_empty() {
                let tmp = self.temporary(&base.ty)?;
                out.push_str(&setup);
                base.write(out, |name| format!("{tmp}:={name};"));
                return Some(format!("{tmp}.{word}"));
            }
        }
        let access = self.access(env, node, out)?;
        if access.group.is_some() {
            return None;
        }
        let mut root = node;
        while root.is(Kind::Index) || root.is(Kind::Member) {
            root = root.child(1)?;
        }
        let key = d.key(root.token());
        // A later call can write through a pin to a cell already read.
        let shared = !env.functions.is_empty()
            && (env.mutates_arguments
                || (env.globals.roots.contains_key(&key)
                    && std::ptr::eq(env.scope(&key), env.globals)))
            && source::scalar(access.ty.split('[').next()?).is_some();
        if access.choices.len() == 1 && !shared {
            return access.choices.into_iter().next();
        }
        let temp = self.temporary(&access.ty)?;
        access.write(out, |name| format!("{temp}:={name};"));
        Some(temp)
    }
    fn assign(
        &mut self,
        env: &Environment<'_, 'a>,
        node: Node<'a>,
        out: &mut String,
        rhs: String,
    ) -> Option<()> {
        let mut setup = String::new();
        let target = node.child(1)?;
        if target.is(Kind::Member) && self.doc.key(target.token()).starts_with("OIP_FN_BIT_") {
            // A bit assignment reads the original word, modifies that copy,
            // then resolves the write address, just like scalar copy-back.
            let base = target.child(1)?;
            let src = self.access(env, base, &mut setup)?;
            if let Some(range) = &src.range {
                self.doc.error(target.root().token(), || {
                    format!(
                        "a bit of {} cannot be written on its own. Assign the whole value",
                        range.name
                    )
                });
                return None;
            }
            if !setup.is_empty() {
                let bit = self.temporary("BOOL")?;
                let word = self.temporary(&src.ty)?;
                out.push_str(&format!("{bit}:={rhs};{setup}"));
                src.write(out, |name| format!("{word}:={name};"));
                out.push_str(&format!(
                    "{word}.{}:={bit};",
                    self.doc.words[target.token()]
                ));
                let dest = self.access(env, base, out)?;
                dest.write(out, |name| format!("{name}:={word};"));
                return Some(());
            }
        }
        let place = self.access(env, target, &mut setup)?;
        if let Some(range) = &place.range {
            let offset = self.doc.offsets[target.root().token()];
            let (value, check) = self.guarded(range, offset)?;
            out.push_str(&format!("{value}:={rhs};\n{setup}{check}\n"));
            place.write(out, |name| format!("{name}:={value};\n"));
            return Some(());
        }
        let value = if setup.is_empty() {
            rhs
        } else {
            // A call in the index can modify a source operand.
            let temp = self.temporary(&place.ty)?;
            out.push_str(&format!("{temp}:={rhs};\n{setup}"));
            temp
        };
        place.write(out, |name| format!("{name}:={value};\n"));

        Some(())
    }
    fn copy(
        &mut self,
        env: &Environment<'_, 'a>,
        node: Node<'a>,
        out: &mut String,
        source: Access<'a>,
    ) -> Option<()> {
        let (ty, fields) = source.group.as_ref()?;
        let mut setup = String::new();
        let target = self.access(env, node.child(1)?, &mut setup)?;
        if !ty.same(&target.group.as_ref()?.0) {
            return None;
        }
        self.budget = self.budget.checked_sub(
            fields
                .len()
                .checked_mul((source.choices.len() + target.choices.len()) * 48)?,
        )?;
        let mut temps = Vec::new();
        for raw in fields {
            temps.push(self.temporary(raw)?);
        }
        source.write(out, |name| {
            let mut statements = String::new();
            for (value, field) in temps.iter().zip(name.split(',')) {
                statements.push_str(&format!("{value}:={field};"));
            }
            statements
        });
        out.push_str(&setup);
        target.write(out, |name| {
            let mut statements = String::new();
            for (value, field) in temps.iter().zip(name.split(',')) {
                statements.push_str(&format!("{field}:={value};"));
            }
            statements
        });
        Some(())
    }

    fn block_call(
        &mut self,
        env: &Environment<'_, 'a>,
        node: Node<'a>,
        out: &mut String,
    ) -> Option<()> {
        let target = self.access(env, node.child(3)?, out)?;
        let block = env.blocks.get(&target.ty);
        let mut args = vec![];
        let mut after = String::new();
        let mut outputs = String::new();
        for (pos, &[arg, id]) in node.pairs().iter().enumerate() {
            let output = arg >> 31 != 0;
            let formal = node.r[node.id + 2] != 0;
            let pin = if formal {
                self.doc.key(node.index(arg & 0x7fff_ffff))
            } else {
                block
                    .and_then(|b| b.inputs.get(pos))
                    .cloned()
                    .unwrap_or_default()
            };
            // A whole record or array goes to its pin one slot at a time.
            if let Some(formal) = block.and_then(|b| b.places.get(&pin))
                && formal.ty.slot_type().is_none()
            {
                let mut setup = String::new();
                let whole = self.access(env, node.at(id), &mut setup)?;
                let (ty, _) = whole.group.as_ref()?;
                if !setup.is_empty() || whole.choices.len() != 1 || !ty.same(&formal.ty) {
                    return None;
                }
                let op = if output { "=>" } else { ":=" };
                let slots = whole.choices[0].split(',').zip(formal.leaves.clone());
                for (actual, slot) in slots {
                    args.push(format!("{}{op}{actual}", self.slot(slot)?));
                }
                continue;
            }
            let name = if output || block.is_some_and(|b| b.inouts.contains(&pin)) {
                let mut setup = String::new();
                let place = self.access(env, node.at(id), &mut setup)?;
                if !output {
                    place.unbounded(self.doc, node.at(id).token())?;
                }
                if let Some(range) = &place.range {
                    let offset = self.doc.offsets[node.at(id).root().token()];
                    let (value, check) = self.guarded(range, offset)?;
                    outputs.push_str(&setup);
                    outputs.push_str(&check);
                    place.write(&mut outputs, |name| format!("{name}:={value};"));
                    value
                } else if setup.is_empty() {
                    place.choices.into_iter().next()?
                } else {
                    let temp = self.temporary(&place.ty)?;
                    if output {
                        outputs.push_str(&setup);
                        place.write(&mut outputs, |name| format!("{name}:={temp};"));
                    } else {
                        out.push_str(&setup);
                        place.write(out, |name| format!("{temp}:={name};"));
                        // A scalar in-out reads the input before the call and
                        // resolves the destination again during copy-back.
                        after.push_str(&setup);
                        place.write(&mut after, |name| format!("{name}:={temp};"));
                    }
                    temp
                }
            } else {
                self.read_expr(env, node.at(id), out)?
            };
            let op = if output { "=>" } else { ":=" };
            args.push(if formal {
                format!("{pin}{op}{name}")
            } else {
                name
            });
        }
        let args = args.join(",");
        self.budget = self
            .budget
            .checked_sub(target.choices.len().checked_mul(args.len())?)?;
        target.write(out, |name| format!("{name}({args});"));
        out.push_str(&after);
        out.push_str(&outputs);
        Some(())
    }
    fn children(
        &mut self,
        env: &Environment<'_, 'a>,
        node: Node<'a>,
        items: &[u32],
        out: &mut String,
    ) -> Option<()> {
        for &id in items {
            self.structured_stmt(env, node.at(id), out)?;
        }
        Some(())
    }

    fn array_copy(
        &mut self,
        env: &Environment<'_, 'a>,
        dst: Node<'a>,
        src: Node<'a>,
        out: &mut String,
    ) -> Option<bool> {
        if !(dst.is(Kind::Atom) && src.is(Kind::Atom)) {
            return Some(false);
        }
        let d = self.doc;
        let left = d.key(dst.token());
        let right = d.key(src.token());
        if !env.scope(&left).compact.contains_key(&left)
            && !env.scope(&right).compact.contains_key(&right)
        {
            return Some(false);
        }
        let region = |key: &str| {
            let scope = env.scope(key);
            if let Some(array) = scope.compact.get(key) {
                return Some((array.marker.clone(), array.shape.clone()));
            }
            let place = scope.places.get(key)?;
            Some((format!("OIP_DATA_{}", place.leaves.start), place.ty.clone()))
        };
        let (target, ty) = region(&left)?;
        let (source, rhs) = region(&right)?;
        if !ty.same(&rhs) {
            d.error(dst.token(), || {
                format!("array copy needs {}, got {}", ty.describe(), rhs.describe())
            });
            return None;
        }
        let Form::Array { count, element, .. } = &ty.kind else {
            return None;
        };
        let count = if matches!(element.kind, Form::Row(..)) {
            // Compact records use byte-addressed regions. A scalar transfer
            // cannot treat padding as an extra declared field.
            if !env.scope(&left).compact.contains_key(&left)
                || !env.scope(&right).compact.contains_key(&right)
            {
                return None;
            }
            ty.size as usize
        } else {
            *count
        };
        self.copy_bytes = self.copy_bytes.checked_sub(ty.size).or_else(|| {
            d.error(dst.token(), || {
                "array copies exceed the 64 MiB controller work budget".into()
            });
            None
        })?;
        let offset = d.offsets[dst.token()];
        out.push_str(&format!(
            "{target}.OIP_FN_COPY_AT_{offset}__{count}:={source};\n"
        ));
        Some(true)
    }

    fn structured_stmt(
        &mut self,
        env: &Environment<'_, 'a>,
        node: Node<'a>,
        out: &mut String,
    ) -> Option<()> {
        if out.len() > MAX_DOCUMENT {
            return None;
        }
        let d = self.doc;
        if node.is(Kind::Assign) {
            let rhs = node.child(2)?;
            if self.array_copy(env, node.child(1)?, rhs, out)? {
                return Some(());
            }
            if rhs.is(Kind::Index)
                || (rhs.is(Kind::Member) && partial_type(&d.key(rhs.token())).is_none())
                || rhs.is(Kind::Atom)
            {
                let mut setup = String::new();
                let source = self.access(env, rhs, &mut setup)?;
                if source.group.is_some() {
                    out.push_str(&setup);
                    return self.copy(env, node, out, source);
                }
                out.push_str(&setup);
                let value = if source.choices.len() == 1 {
                    source.choices.into_iter().next()?
                } else {
                    let tmp = self.temporary(&source.ty)?;
                    source.write(out, |name| format!("{tmp}:={name};"));
                    tmp
                };
                return self.assign(env, node, out, value);
            }
            let rhs = self.read_expr(env, rhs, out)?;
            self.assign(env, node, out, rhs)?;
        } else if node.is(Kind::Block) {
            self.block_call(env, node, out)?;
        } else if node.is(Kind::Jump) {
            out.push_str(&format!("{};\n", d.words[node.token()]));
        } else if node.is(Kind::If) {
            let mut ends = 0;
            for &[cond, body, _, _] in node.items(1).as_chunks::<4>().0 {
                if ends > 0 {
                    out.push_str("ELSE\n");
                }
                if cond != 0 {
                    let x = self.read_expr(env, node.at(cond), out)?;
                    out.push_str(&format!("IF {x} THEN\n"));
                    ends += 1;
                }
                self.children(
                    env,
                    node,
                    &node.r[body as usize + 1..][..node.r[body as usize] as usize],
                    out,
                )?;
            }
            out.push_str(&"END_IF;\n".repeat(ends));
        } else if node.is(Kind::Case) {
            let x = self.read_expr(env, node.child(2)?, out)?;
            out.push_str(&format!("CASE {x} OF\n"));
            for &[labels, body, _, _] in node.items(1).as_chunks::<4>().0 {
                if labels == 0 {
                    out.push_str("ELSE\n");
                } else {
                    let start = node.index(node.r[labels as usize + 1]);
                    let end = start + d.words[start..].iter().position(|s| s == ":")?;
                    out.push_str(&d.words[start..=end].join(" "));
                }
                self.children(
                    env,
                    node,
                    &node.r[body as usize + 1..][..node.r[body as usize] as usize],
                    out,
                )?;
            }
            out.push_str("END_CASE;\n");
        } else if node.is(Kind::For) {
            let counter = &d.words[node.token() + 1];
            let to = self.read_expr(env, node.child(2)?, out)?;
            let by = if let Some(step) = node.child(3) {
                format!(" BY {}", self.read_expr(env, step, out)?)
            } else {
                String::new()
            };
            let from = self.read_expr(env, node.child(1)?, out)?;
            let key = counter.to_ascii_uppercase();
            let scope = env.scope(&key);
            if let Some(range) = scope.intervals.get(&key) {
                // The loop counts in a slot. Each value, and the one that ends
                // the loop, is checked before the variable takes it.
                let mut body = String::new();
                self.children(env, node, node.items(4), &mut body)?;
                let written = body.contains(&format!("{counter}:="));
                if written || std::ptr::eq(scope, env.globals) && body.contains('(') {
                    return None;
                }
                let offset = d.offsets[node.token()];
                let (value, check) = self.guarded(range, offset)?;
                let transfer = format!("{check} {counter}:={value};\n");
                out.push_str(&format!(
                    "FOR {value}:={from} TO {to}{by} DO\n{transfer}{body}END_FOR;\n{transfer}"
                ));
                return Some(());
            }
            out.push_str(&format!("FOR {counter}:={from} TO {to}{by} DO\n"));
            self.children(env, node, node.items(4), out)?;
            out.push_str("END_FOR;\n");
        } else if node.is(Kind::While) || node.is(Kind::Repeat) {
            let mut setup = String::new();
            let test = self.read_expr(env, node.child(1)?, &mut setup)?;
            if node.is(Kind::While) {
                out.push_str(&format!(
                    "WHILE TRUE DO {setup} IF NOT ({test}) THEN EXIT; END_IF;\n"
                ));
            } else {
                let first = self.temporary("BOOL")?;
                out.push_str(&format!("{first}:=TRUE; WHILE TRUE DO IF {first} THEN {first}:=FALSE; ELSE {setup} IF {test} THEN EXIT; END_IF; END_IF;\n"));
            }
            self.children(env, node, node.items(2), out)?;
            out.push_str("END_WHILE;\n");
        } else {
            return None;
        }
        Some(())
    }
    pub(super) fn structured(&mut self, env: &Environment<'_, 'a>, stmt: Node<'a>) -> Option<()> {
        let mut out = String::new();
        self.structured_stmt(env, stmt, &mut out)?;
        self.text.push_str(&out);
        Some(())
    }
}
