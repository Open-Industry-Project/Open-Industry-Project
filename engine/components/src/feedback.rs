use super::{Placement, Result, SLOTS, Value, reserved, schema};
use std::collections::{HashMap, HashSet};

fn field_type(fields: &[schema::Field], owner: &str, key: &str) -> Result<schema::Type> {
    fields
        .iter()
        .find(|f| f.name == key)
        .map(|f| f.ty)
        .ok_or_else(|| format!("Unknown {owner} field '{key}'"))
}

fn nested_options(fields: &[schema::Field], owner: &str, value: &Value) -> Result<()> {
    for key in value
        .as_object()
        .ok_or_else(|| format!("Expected a {owner} object"))?
        .keys()
    {
        field_type(fields, owner, key)?;
    }
    Ok(())
}

/// A live edit can change which parameters feed timers. Recheck the actual
/// placement values even when all port bindings are retained.
pub fn bind_parameters(
    def: &Value,
    params: &Value,
    mut set: impl FnMut(usize, f64) -> Option<()>,
) -> Result<()> {
    for binding in def["bindings"].as_array().into_iter().flatten() {
        let key = binding["key"].as_str().ok_or("Missing binding name")?;
        let ty = def["params"][key]["type"]
            .as_str()
            .ok_or("Missing binding type")?;
        let value = &params[key];
        let n = match ty {
            "number" => value.as_f64(),
            "boolean" => value.as_bool().map(f64::from),
            _ => None,
        }
        .ok_or_else(|| format!("Expected a {ty} for {key}"))?;
        if binding["positive"] == true && n <= 0. {
            return Err(format!("Expected positive seconds for {key}"));
        }
        let slot = binding["slot"].as_u64().ok_or("Invalid binding slot")? as usize;
        set(slot, n).ok_or("Invalid binding slot")?;
    }
    Ok(())
}

impl Placement<'_> {
    /// The compiler assigns slots once. Each placement gets private registers
    /// and its own port names, including reads from the preceding step.
    pub(super) fn script(&mut self, mut program: Value) -> Result<()> {
        bind_parameters(self.def, self.params, |slot, value| {
            *program["registers"].get_mut(slot)? = value.into();
            Some(())
        })?;
        self.bind_ports(&mut program)?;
        self.rows.push(program);
        Ok(())
    }

    // Both compilers use one parameter per array. Expand names only when
    // binding a placement, in the instruction stream's slot order.
    pub(super) fn bind_ports(&self, program: &mut Value) -> Result<()> {
        for dir in ["inputs", "outputs"] {
            let ports = program[dir].as_array_mut().ok_or("Invalid logic ports")?;
            let mut bytes = 0usize;
            for mut port in std::mem::take(ports) {
                let key = port["tag"].as_str().ok_or("Invalid logic port")?;
                let tag = self.params[key]
                    .as_str()
                    .ok_or_else(|| format!("Expected a tag for {key}"))?;
                if reserved(tag) {
                    return Err(format!("Invalid tag for {key}"));
                }
                let array = port
                    .as_object_mut()
                    .ok_or("Invalid logic port")?
                    .remove("length");
                let count = array
                    .as_ref()
                    .map(super::array_length)
                    .transpose()?
                    .unwrap_or(1);
                // Include the longest index suffix in the cold binding budget.
                bytes = bytes.saturating_add(count.saturating_mul(tag.len().saturating_add(9)));
                if ports.len() + count > SLOTS || bytes > 32 * 1024 * 1024 {
                    return Err(format!("Logic {dir} exceed the port binding budget"));
                }
                if array.is_some() {
                    ports.reserve(count);
                    for i in 0..count {
                        let mut cell = port.clone();
                        cell["tag"] = if tag.is_empty() {
                            "".into()
                        } else {
                            format!("{tag}[{i}]").into()
                        };
                        ports.push(cell);
                    }
                } else {
                    port["tag"] = tag.into();
                    ports.push(port);
                }
            }
        }
        Ok(())
    }

    pub(super) fn validate<'a>(&'a self) -> Result<()> {
        let mut references = Vec::new();
        let mut types = HashMap::new();
        // An array port of a component is read element by element.
        let mut cells = Vec::new();
        for op in self.rows.iter().filter(|op| op["holding"][0] != "") {
            let Some(tag) = op["holding"][0].as_str() else {
                continue;
            };
            let n = super::array_length(&op["holding"][1])?;
            cells.extend((0..n).map(|i| Value::from(format!("{tag}[{i}]"))));
        }
        let mut outputs = HashMap::new();
        let mut output = |name: &Value, ty: &'a str| {
            if let Some(tag) = name.as_str().filter(|s| !s.is_empty()) {
                outputs
                    .entry(tag.to_owned())
                    .and_modify(|entry| *entry = None)
                    .or_insert(Some(ty));
            }
        };

        for tag in &cells {
            output(tag, "BOOL");
        }
        // Read physical ports from the declarations. The encoder's fields
        // have already been folded into the drive in the bound rows.
        for c in self.def["components"].as_array().into_iter().flatten() {
            let kind = c["kind"].as_str().ok_or("Unknown component kind")?;
            if kind == "logic" {
                continue;
            }
            let fields = schema::fields(kind).ok_or("Unknown component kind")?;
            for (key, value) in c.as_object().ok_or("Expected component fields")? {
                if key == "kind" {
                    continue;
                }
                match field_type(fields, kind, key)? {
                    schema::Type::Object(inner) => nested_options(inner, key, value)?,
                    schema::Type::Stroke if value.is_object() => {
                        nested_options(schema::EXTENT, key, value)?
                    }
                    field @ (schema::Type::Tag("out", ty) | schema::Type::From(ty)) => {
                        let param = value.as_str().ok_or("Invalid local feedback parameter")?;
                        let ty = if ty == schema::SCALAR {
                            self.def["params"][param]["stType"]
                                .as_str()
                                .ok_or("Missing tag type")?
                        } else {
                            ty
                        };
                        let slotted = matches!(key.as_str(), "targetFrom" | "angleFrom")
                            || kind.starts_with("zone")
                            || kind == "spawner"
                            || kind == "textSource";
                        if slotted
                            && matches!(field, schema::Type::From(_))
                            && self.params[param] == ""
                        {
                            // Placement::local has bound the script's output slot.
                            continue;
                        }
                        if matches!(field, schema::Type::From(_)) {
                            references.push((&self.params[param], ty));
                        } else {
                            output(&self.params[param], ty);
                        }
                    }
                    _ => {}
                }
            }
        }
        for op in self.rows.iter().filter(|op| op["kind"] == "logic") {
            let mut written = HashSet::new();
            for k in ["inputs", "outputs"] {
                for p in op[k].as_array().ok_or("Invalid logic ports")? {
                    let ty = p["type"].as_str().ok_or("Invalid logic port type")?;
                    if let Some(key) = p["tag"].as_str().filter(|s| !s.is_empty()) {
                        if types
                            .insert(key, &p["type"])
                            .is_some_and(|other| other != &p["type"])
                        {
                            return Err(format!("Conflicting types for logic tag {key}"));
                        }
                        if k == "outputs" && !written.insert(key) {
                            return Err(format!("Duplicate logic output {key}"));
                        }
                    }
                    if k == "outputs" {
                        output(&p["tag"], ty);
                    } else if p["previous"] == true {
                        references.push((&p["tag"], ty));
                    }
                }
            }
        }
        if !types.is_empty() {
            for (param, spec) in self.def["params"]
                .as_object()
                .ok_or("Missing logic parameters")?
            {
                if spec["type"] == "tag"
                    && let Some(tag) = self.params[param].as_str()
                    && let Some(expected) = types.get(tag)
                    && **expected != spec["stType"]
                {
                    return Err(format!("Conflicting types for logic tag {tag}"));
                }
            }
        }
        for (r, expected) in references {
            let tag = r.as_str().unwrap_or("");
            let Some(Some(actual)) = outputs.get(tag) else {
                return Err(format!(
                    "Local feedback requires one named output on this part for \"{tag}\""
                ));
            };
            if *actual != expected {
                return Err(format!(
                    "Local feedback for \"{tag}\" requires a {expected} output, found {actual}"
                ));
            }
        }
        Ok(())
    }
}
