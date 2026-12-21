//! A structure result is a group of output bindings. Expose each method's
//! signature to aggregate_source as a block, then restore the method on its
//! original receiver so that nested calls update the same instance.
use super::*;

struct Signature {
    owner: String,
    name: String,
    ty: String,
}

struct Calls<'a> {
    d: &'a Tokens,
    methods: Vec<Signature>,
    instances: HashMap<String, String>,
    bindings: Vec<(String, usize)>,
    temps: Vec<String>,
    statements: String,
}

impl Calls<'_> {
    fn expression(
        &mut self,
        i: &mut usize,
        destination: Option<String>,
        depth: usize,
    ) -> Option<String> {
        if depth >= 12 || self.bindings.len() >= 1024 {
            return None;
        }
        let d = self.d;
        let receiver = d.name(i)?;
        d.require(i, ".")?;
        let method = d.name(i)?;
        d.require(i, "(")?;
        let owner = self.instances.get(d.key(receiver))?;
        let id = self
            .methods
            .iter()
            .position(|m| m.owner == *owner && m.name.eq_ignore_ascii_case(d.key(method)))?;
        let output = if let Some(place) = destination {
            place
        } else {
            let name = format!("OIP_OB_TEMP_{}", self.temps.len());
            self.temps
                .push(format!("VAR {name}:{}; END_VAR\n", self.methods[id].ty));
            name
        };
        let mut args = Vec::new();
        while d.key(*i) != ")" {
            let pin = d.name(i)?;
            d.require(i, ":=")?;
            let value = if d.key(*i + 1) == "." && d.key(*i + 3) == "(" {
                self.expression(i, None, depth + 1)?
            } else {
                let start = *i;
                while !matches!(d.key(*i), "" | "," | ")") {
                    // A nested method may change a receiver before an earlier
                    // argument is transferred to the outer method.
                    if matches!(d.key(*i), "(" | ";" | ":=" | "=>")
                        || self.instances.contains_key(d.key(*i))
                    {
                        return None;
                    }
                    *i += 1;
                }
                if start == *i {
                    return None;
                }
                d.text[start..*i].join(" ")
            };
            args.push(format!("{} := {value}", d.text[pin]));
            if !d.take(i, ",") {
                break;
            }
            if d.key(*i) == ")" {
                return None;
            }
        }
        d.require(i, ")")?;
        args.push(format!("{} => {output}", self.methods[id].name));
        self.statements.push_str(&format!(
            "OIP_OB_CALL_{}({});\n",
            self.bindings.len(),
            args.join(", ")
        ));
        if self.statements.len() > MAX_DOCUMENT {
            return None;
        }
        self.bindings.push((d.text[receiver].clone(), id));
        Some(output)
    }

    fn restore(self, flat: &str, names: &[String]) -> Option<String> {
        let d = Tokens::read(flat)?;
        let mut methods: HashMap<&str, String> = HashMap::new();
        let mut out = String::new();
        let mut i = 0;
        while i + 1 < d.text.len() {
            if d.take(&mut i, "FUNCTION_BLOCK") {
                let owner = d.name(&mut i)?;
                let range = d.until(&mut i, "END_FUNCTION_BLOCK")?;
                if let Some(n) = d.key(owner).strip_prefix("OIP_OB_METHOD_") {
                    let signature = self.methods.get(n.parse::<usize>().ok()?)?;
                    methods
                        .entry(&signature.owner)
                        .or_default()
                        .push_str(&format!(
                            "METHOD OIP_OB_EXEC_{n} {} END_METHOD\n",
                            d.text[range].join(" ")
                        ));
                } else {
                    out.push_str(&format!(
                        "FUNCTION_BLOCK {} {}\n",
                        d.text[owner],
                        d.text[range].join(" ")
                    ));
                    if let Some(bodies) = methods.remove(d.key(owner)) {
                        out.push_str(&bodies);
                    }
                    out.push_str("END_FUNCTION_BLOCK\n");
                }
            } else if d.key(i) == "VAR" && d.key(i + 1).starts_with("OIP_OB_CALL_") {
                i += 1;
                d.until(&mut i, "END_VAR")?;
            } else {
                if let Some(index) = d.key(i).strip_prefix("OIP_OB_CALL_") {
                    let (receiver, method) = self.bindings.get(index.parse::<usize>().ok()?)?;
                    out.push_str(&format!("{receiver}.OIP_OB_EXEC_{method}"));
                } else if let Some(index) = d.key(i).strip_prefix("OIP_DATA_")
                    && names
                        .get(index.parse::<usize>().ok()?)?
                        .starts_with("OIP_OB_TEMP_")
                {
                    out.push_str(&format!("OIP_PAD_RESULT_{index}"));
                } else {
                    out.push_str(&d.text[i]);
                }
                out.push(' ');
                i += 1;
            }
        }
        if !methods.is_empty() || out.len() > MAX_DOCUMENT {
            return None;
        }
        Some(out)
    }
}

pub(super) fn methods(d: &Tokens) -> Option<(String, Vec<String>)> {
    let mut i = 0;
    let mut calls = Calls {
        d,
        methods: Vec::new(),
        instances: HashMap::new(),
        bindings: Vec::new(),
        temps: Vec::new(),
        statements: String::new(),
    };
    let mut text = String::new();
    while d.take(&mut i, "TYPE") {
        d.until(&mut i, "END_TYPE")?;
    }
    text.push_str(&d.text[..i].join(" "));
    text.push('\n');
    while d.take(&mut i, "FUNCTION_BLOCK") {
        let owner = d.name(&mut i)?;
        let start = i;
        while matches!(d.key(i), "VAR" | "VAR_INPUT" | "VAR_OUTPUT") {
            d.until(&mut i, "END_VAR")?;
        }
        let fields = d.text[start..i].join(" ");
        let field_names: HashSet<_> = (start..i)
            .filter(|&n| matches!(d.key(n + 1), ":" | ","))
            .map(|n| d.key(n))
            .collect();
        while d.take(&mut i, "METHOD") {
            d.take(&mut i, "PUBLIC");
            let name = d.name(&mut i)?;
            if crate::function_source::reserved(d.key(name))
                || field_names.contains(d.key(name))
                || calls.methods.len() >= MAX_METHODS
                || calls
                    .methods
                    .iter()
                    .any(|m| m.owner == d.key(owner) && m.name.eq_ignore_ascii_case(d.key(name)))
            {
                return None;
            }
            d.require(&mut i, ":")?;
            let ty = d.text.get(i)?.clone();
            if source::scalar(d.key(i)).is_none() && d.kinds[i] != lexer::IDENT {
                return None;
            }
            i += 1;
            let body = d.until(&mut i, "END_METHOD")?;
            if body
                .clone()
                .any(|n| matches!(d.key(n), "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_EXTERNAL"))
            {
                return None;
            }
            text.push_str(&format!("FUNCTION_BLOCK OIP_OB_METHOD_{} VAR_OUTPUT {} : {ty}; END_VAR {} END_FUNCTION_BLOCK\n",
                calls.methods.len(), d.text[name],d.text[body].join(" ")));
            calls.methods.push(Signature {
                owner: d.key(owner).to_owned(),
                name: d.text[name].clone(),
                ty,
            });
        }
        d.require(&mut i, "END_FUNCTION_BLOCK")?;
        d.take(&mut i, ";");
        text.push_str(&format!(
            "FUNCTION_BLOCK {} {fields} END_FUNCTION_BLOCK\n",
            d.text[owner]
        ));
    }
    let start = i;
    while matches!(d.key(i), "VAR" | "VAR_INPUT" | "VAR_OUTPUT") {
        let section = d.until(&mut i, "END_VAR")?;
        for n in section {
            if d.key(n + 1) == ":" && calls.methods.iter().any(|m| m.owner == d.key(n + 2)) {
                calls
                    .instances
                    .insert(d.key(n).to_owned(), d.key(n + 2).to_owned());
            }
        }
    }
    text.push_str(&d.text[start..i].join(" "));
    text.push('\n');
    while i + 1 < d.keys.len() {
        if d.key(i + 1) == ":=" && d.key(i + 3) == "." && d.key(i + 5) == "(" {
            let place = d.name(&mut i)?;
            i += 1;
            calls.expression(&mut i, Some(d.text[place].clone()), 0)?;
            d.require(&mut i, ";")?;
        } else {
            calls.statements.push_str(&d.text[i]);
            calls.statements.push(' ');
            i += 1;
        }
    }
    for temporary in &calls.temps {
        text.push_str(temporary);
    }
    for (index, (_, method)) in calls.bindings.iter().enumerate() {
        text.push_str(&format!(
            "VAR OIP_OB_CALL_{index}:OIP_OB_METHOD_{method}; END_VAR\n"
        ));
    }
    text.push_str(&calls.statements);
    if text.len() > MAX_DOCUMENT || calls.bindings.is_empty() {
        return None;
    }
    let (flat, names) = crate::aggregate_source::expand(&text)?;
    let restored = calls.restore(&flat, &names)?;
    Some((super::expand(&restored)?, names))
}
