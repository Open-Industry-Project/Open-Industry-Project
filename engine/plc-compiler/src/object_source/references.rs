//! Bind local references to known objects. The selector is private and
//! records only a choice among statically checked declarations.
use super::*;

#[derive(Clone, Copy)]
pub(super) struct Binding {
    pub first: usize,
    pub second: Option<usize>,
    pub nullable: bool,
}
impl Binding {
    pub(super) fn direct(self) -> Option<usize> {
        (!self.nullable && self.second.is_none()).then_some(self.first)
    }
}
pub(super) fn flag(field: Field) -> String {
    format!("OIP_FN_OBJ_REF{}", field.name)
}

fn indirect_ports(class: &Class) -> Option<(Field, Field)> {
    let [a, b] = class.fields.as_slice() else {
        return None;
    };
    let (input, output) = if a.reference { (*a, *b) } else { (*b, *a) };
    (input.mode == Input
        && input.reference
        && output.mode == Output
        && !output.reference
        && class.parent.is_none()
        && class.methods.is_empty())
    .then_some((input, output))
}

impl Program<'_> {
    pub(super) fn is_interface(&self, i: usize) -> bool {
        self.receiver(i)
            .is_some_and(|id| self.classes[id].interface)
    }

    pub(super) fn choice(&self, start: usize, out: &mut String) -> Option<(Binding, usize)> {
        let d = self.d;
        let var = start + 3;
        let name = d.key(var);
        let selector = flag(*self.locals.get(name)?);
        let mut i = var + 1;
        let read = |i: &mut usize| {
            d.require(i, ":=")?;
            let receiver = d.name(i)?;
            self.target(var, receiver)?;
            d.require(i, ";")?;
            Some(receiver)
        };
        let first = read(&mut i)?;
        d.require(&mut i, "ELSE")?;
        d.require(&mut i, name)?;
        let second = read(&mut i)?;
        d.require(&mut i, "END_IF")?;
        d.require(&mut i, ";")?;
        out.push_str(&format!(
            "IF {} THEN {selector} := 1; ELSE {selector} := 2; END_IF;\n",
            d.text[start + 1]
        ));
        Some((
            Binding {
                first,
                second: Some(second),
                nullable: false,
            },
            i,
        ))
    }

    pub(super) fn dispatch(
        &self,
        target: usize,
        binding: Binding,
        method: usize,
        place: usize,
        out: &mut String,
    ) -> Option<usize> {
        let d = self.d;
        let class = &self.classes[self.receiver(target)?];
        if !class.interface || binding.nullable || !class.by_name.contains_key(d.key(method)) {
            return None;
        }
        if let Some(other) = binding.second {
            let selector = flag(*self.locals.get(d.key(target))?);
            out.push_str(&format!("IF {selector}=1 THEN\n"));
            self.call(binding.first, method, Some(place), out)?;
            out.push_str("ELSE\n");
            let end = self.call(other, method, Some(place), out)?;
            out.push_str("END_IF;\n");
            Some(end)
        } else {
            self.call(binding.first, method, Some(place), out)
        }
    }

    // A block with just a reference input and a scalar output can run its
    // body at the call site, where the target is visible. The output still
    // lives on the block and retains its value when the block isn't called.
    pub(super) fn indirect_class(&self, class: &Class, out: &mut String) -> Option<()> {
        let (input, output) = indirect_ports(class)?;
        let d = self.d;
        if class.body.is_empty() {
            return None;
        }
        output.write(d, out)?;
        out.push_str(&format!(
            "VAR_INPUT {} : {}; END_VAR\n{} := {};\nEND_FUNCTION_BLOCK\n",
            slot(&input),
            d.text[output.ty],
            d.text[output.name],
            slot(&input)
        ));
        Some(())
    }

    pub(super) fn indirect_call(
        &self,
        class: &Class,
        instance: usize,
        refs: &HashMap<&str, Binding>,
        out: &mut String,
    ) -> Option<usize> {
        let d = self.d;
        let (input, output) = indirect_ports(class)?;
        let arg = d.key(input.name);
        let result = d.key(output.name);
        let mut next = instance + 2;
        d.require(&mut next, arg)?;
        d.require(&mut next, ":=")?;
        let reference = d.name(&mut next)?;
        let binding = *refs.get(d.key(reference))?;
        let field = *self.locals.get(d.key(reference))?;
        if !field.reference || d.key(input.ty) != d.key(field.ty) {
            return None;
        }
        d.require(&mut next, ",")?;
        d.require(&mut next, result)?;
        d.require(&mut next, "=>")?;
        let place = d.name(&mut next)?;
        self.writable(place, output.ty)?;
        if d.key(binding.first) == d.key(place) {
            return None;
        }
        d.require(&mut next, ")")?;
        d.require(&mut next, ";")?;
        let instance = &d.text[instance];
        let destination = &d.text[place];
        let pin = &d.text[output.name];
        out.push_str(&format!("{destination}:={instance}.{pin};\n"));
        let mut i = class.body.start;
        let mut guarded = false;
        let mut reports_present = false;
        while i < class.body.end {
            if out.len() > MAX_DOCUMENT {
                return None;
            }
            let token = d.key(i);
            if token == "IF" {
                if guarded {
                    return None;
                }
                i += 1;
                if d.key(i) == result && reports_present {
                    out.push_str(&format!("IF {destination} THEN "));
                    i += 1;
                } else {
                    d.require(&mut i, arg)?;
                    d.require(&mut i, "<>")?;
                    if !d.take(&mut i, "NULL")
                        && !(self.is_interface(reference) && d.take(&mut i, "0"))
                    {
                        return None;
                    }
                    out.push_str(&format!("IF {} <> 0 THEN ", flag(field)));
                }
                d.require(&mut i, "THEN")?;
                guarded = true;
                continue;
            }
            if token == "END_IF" {
                if !guarded {
                    return None;
                }
                guarded = false;
                reports_present = false;
            }
            if token == result && d.key(i + 1) == ":=" {
                if d.key(i + 2) == arg && d.key(i + 3) == "." {
                    if !self.is_interface(reference) {
                        return None;
                    }
                    let mut pos = i + 6;
                    while !matches!(d.key(pos), "" | ")" | ";") {
                        // Argument expressions are independent of caller state.
                        if d.kinds[pos] == lexer::IDENT && d.key(pos + 1) != ":=" {
                            return None;
                        }
                        pos += 1;
                    }
                    i = self.dispatch(reference, binding, i + 4, place, out)?;
                    reports_present = false;
                    continue;
                }
                reports_present = d.key(i + 2) == arg
                    && d.key(i + 3) == "<>"
                    && d.key(i + 4) == "NULL"
                    && d.key(i + 5) == ";";
            }
            if token == arg && d.key(i + 1) == "^" {
                if (binding.nullable && !guarded)
                    || binding.second.is_some()
                    || self.is_interface(reference)
                {
                    return None;
                }
                out.push_str(&d.text[binding.first]);
                i += 2;
            } else if token == arg && matches!(d.key(i + 1), "<>" | "=") && d.key(i + 2) == "NULL" {
                out.push_str(&format!("{} {} 0", flag(field), d.key(i + 1)));
                i += 3;
            } else if token == result {
                out.push_str(destination);
                i += 1;
            } else {
                if d.kinds[i] == lexer::IDENT
                    || matches!(
                        token,
                        "ELSE" | "ELSIF" | "RETURN" | "FOR" | "WHILE" | "REPEAT" | "CASE"
                    )
                {
                    return None;
                }
                out.push_str(&d.text[i]);
                i += 1;
            }
            out.push(' ');
        }
        if guarded || i != class.body.end {
            return None;
        }
        out.push_str(&format!(
            "{instance}({}:={destination}, {pin}=>{destination});\n",
            slot(&input)
        ));
        Some(next)
    }
}
