//! Typed component records. The field table controls which literal or reference
//! the parser accepts, so a misspelled option cannot turn into a default.
mod schema;
#[cfg(test)]
mod tests;

use super::{Compiler, Result, Token, Tokens, code, limits, physical::rig_name};
use schema::{Field, Type};
use serde_json::{Map, Value, json};

pub(super) fn capabilities() -> Value {
    json!({
        "syntax": "component <kind> { field: value, ... };",
        "rules": [
            "Use unquoted field names. Double-quote all names, including parameter and port references. Reference the declared identifier, not its current PLC tag.",
            "Use one surfaceDrive or transfer. A drive defaults to linear. Only roller takes skewParam and requires it. Only arc takes innerRadiusParam and widthParam and requires both.",
            "Use runTagParam for a PLC command or runFrom for a local bool output from the previous step. A drive cannot use both.",
            "One encoder may follow a surfaceDrive. Supply distanceTagParam or pulseTagParam or both. Pulses require pitchParam. The default pitch unit is metres.",
            "A loadCell writes kilograms to a REAL output. A contact writes a BOOL for direct contact with loose cargo on any face. Both need a solid box link with loadCell enabled. Read the preceding sample with previous(output).",
            "cargoMark and cargoMass read the cargo hit by a beam before this part writes. validTagParam distinguishes a valid zero or false from an absent or incompatible value. For writes, use enableTagParam and valueTagParam or enableFrom and valueFrom. Match the value type to tagParam. cargoMass uses 0.01 to 2000 kg.",
            "Each joint and gripper has one writer. whenExtended names a preceding cylinder joint. Use at most one spawner and one despawner.",
            "positionDrive follows targetTagParam or targetFrom at speedParam in metres or radians per second. Its limits must include zero. A clipped target never reports in position.",
            "A gripper's holdingTagParam reports a load held at the end of the previous step.",
            "lampBank shows the driven INT or the rounded maskParam, limited to countParam lamps if given. With testSeconds, Use lights every enabled lamp briefly in hand mode.",
            "A jointActuator stroke object evaluates to endParam minus (startParam plus startOffset). Both start values default to zero."
        ],
        "kinds": schema::kinds(),
        "example": "oip Belt {\n  input run: bool = \"Run\";\n  param speed: number = 1;\n  output travel: real = \"Travel\";\n  component surfaceDrive { speedParam: \"speed\", runTagParam: \"run\" };\n  component encoder { distanceTagParam: \"travel\" };\n}"
    })
}

pub(super) fn unit_capabilities() -> Value {
    json!({
        "syntax": "unit { joinWhen: \"wrapped\", pieces: { pallet: \"oip.pallet\", case: \"oip.box\" } };",
        "rules": "A unit load is passive. Its children form the load. With no children, courses selects the number of case layers. dress names materials from the manifest.",
        "fields": schema::describe_fields(schema::UNIT)
    })
}

pub(super) fn output_fields(kind: &str) -> impl Iterator<Item = &'static str> {
    schema::fields(kind)
        .into_iter()
        .flatten()
        .filter(|field| matches!(field.ty, Type::Tag("out", _)))
        .map(|field| field.name)
}

pub(super) fn record<'a>(
    tokens: &mut Tokens<'a>,
    mut value: impl FnMut(Token<'a>, &mut Tokens<'a>) -> Result<Value>,
) -> Result<Value> {
    tokens.expect("{")?;
    let mut entries = Map::new();
    while !tokens.take("}") {
        let key = tokens.name()?;
        if entries.contains_key(key.text) {
            return Err(key.error(code::DUPLICATE, format!("Duplicate field '{}'", key.text)));
        }
        tokens.expect(":")?;
        entries.insert(key.text.into(), value(key, tokens)?);
        if tokens.take("}") {
            break;
        }
        tokens.expect(",")?;
    }
    Ok(Value::Object(entries))
}

pub(super) fn array(
    tokens: &mut Tokens,
    mut item: impl FnMut(&mut Tokens) -> Result<Value>,
) -> Result<Value> {
    let mut values = Vec::new();
    tokens.list(|tokens| {
        values.push(item(tokens)?);
        Ok(())
    })?;
    Ok(Value::Array(values))
}

/// Parameter metadata may contain lists and nested display options.
pub(super) fn object(tokens: &mut Tokens) -> Result<Value> {
    record(tokens, |_, tokens| literal(tokens, 1))
}

pub(super) fn literal(tokens: &mut Tokens, depth: u8) -> Result<Value> {
    let at = tokens.peek();
    if depth > limits::DEPTH {
        return Err(at.error(code::LIMIT, "Metadata nesting is too deep"));
    }
    match at.text {
        "{" => record(tokens, |_, tokens| literal(tokens, depth + 1)),
        "[" => array(tokens, |tokens| literal(tokens, depth + 1)),
        "true" | "false" => Ok(json!(tokens.next().text == "true")),
        t if t.starts_with('"') => Ok(json!(tokens.next().string()?)),
        _ if at.is_name() => Err(at.error(
            code::SYNTAX,
            format!(
                "Expected a number, true, false or text in double quotes, found {}",
                at.text
            ),
        )),
        _ => Ok(json!(tokens.signed_number()?)),
    }
}

impl Compiler<'_> {
    pub(super) fn unit(&self, owner: Token, mut args: Tokens) -> Result<Value> {
        let unit = self.record(owner, schema::UNIT, &mut args)?;
        args.expect(";")?;
        Ok(unit)
    }

    pub(super) fn component(&self, kind: Token, mut args: Tokens) -> Result<Value> {
        let Some(fields) = schema::fields(kind.text) else {
            return Err(kind.error(
                code::UNKNOWN_NAME,
                format!("Unknown component '{}'", kind.text),
            ));
        };
        let mut result = self.record(kind, fields, &mut args)?;
        args.expect(";")?;
        match kind.text {
            "cargoMark" | "cargoMass" => {
                schema::cargo_write(&result).map_err(|e| kind.error(code::INVALID_TARGET, e))?;
                let port = |key: &str| result[key].as_str().map(|id| &self.params[id]["stType"]);
                if let Some(value) = port("valueTagParam").or_else(|| port("valueFrom"))
                    && Some(value) != port("tagParam")
                {
                    return Err(kind.error(
                        code::TYPE_MISMATCH,
                        "The cargo write value must have the same type as tagParam",
                    ));
                }
            }
            "positionDrive" => {
                if result.get("targetFrom").is_some() == result.get("targetTagParam").is_some() {
                    return Err(kind.error(
                        code::INVALID_TARGET,
                        "Choose exactly one of targetFrom and targetTagParam",
                    ));
                }
                let lo = result["min"].as_f64().unwrap();
                let hi = result["max"].as_f64().unwrap();
                if lo > 0. || hi < 0. || lo >= hi {
                    return Err(kind.error(code::INVALID_VALUE, "Position limits must span zero"));
                }
            }
            "surfaceDrive" => {
                if result.get("runFrom").is_some() && result.get("runTagParam").is_some() {
                    return Err(kind.error(
                        code::INVALID_TARGET,
                        "Choose only one of runFrom and runTagParam",
                    ));
                }
                let surface = result["surface"].as_str().unwrap_or("linear");
                for (key, owner) in [
                    ("skewParam", "roller"),
                    ("innerRadiusParam", "arc"),
                    ("widthParam", "arc"),
                ] {
                    let present = result.get(key).is_some();
                    if (surface == owner) != present {
                        let rule = if present {
                            "does not accept"
                        } else {
                            "requires"
                        };
                        return Err(kind.error(
                            code::INVALID_TARGET,
                            format!("A {surface} drive {rule} '{key}'"),
                        ));
                    }
                }
            }
            "encoder" => {
                if result.get("pulseTagParam").is_some() {
                    if result.get("pitchParam").is_none() {
                        return Err(
                            kind.error(code::INVALID_TARGET, "Encoder pulses require pitchParam")
                        );
                    }
                } else if result.get("distanceTagParam").is_none() {
                    return Err(kind.error(
                        code::MISSING_WRITE,
                        "Encoder needs distanceTagParam or pulseTagParam",
                    ));
                }
            }
            _ => {}
        }
        result["kind"] = json!(kind.text);
        Ok(result)
    }

    fn record(&self, owner: Token, fields: &[Field], tokens: &mut Tokens) -> Result<Value> {
        let result = record(tokens, |key, tokens| {
            let Some(field) = fields.iter().find(|f| f.name == key.text) else {
                return Err(key.error(
                    code::UNKNOWN_NAME,
                    format!("Unknown {} field '{}'", owner.text, key.text),
                ));
            };
            self.field_value(key, field.ty, tokens)
        })?;
        for field in fields {
            if field.required && result.get(field.name).is_none() {
                return Err(owner.error(
                    code::INVALID_TARGET,
                    format!("{} requires '{}'", owner.text, field.name),
                ));
            }
        }
        Ok(result)
    }

    fn field_value(&self, key: Token, ty: Type, tokens: &mut Tokens) -> Result<Value> {
        use Type::*;
        let at = tokens.peek();
        match ty {
            Rig => Ok(json!(rig_name(tokens.next())?)),
            Name => {
                let value = tokens.next().string()?;
                if value.trim().is_empty() {
                    return Err(at.error(
                        code::INVALID_VALUE,
                        format!("Expected a nonempty {}", key.text),
                    ));
                }
                Ok(json!(value))
            }
            Lamps => {
                let names = array(tokens, |t| Ok(json!(rig_name(t.next())?)))?;
                if !(1..=16).contains(&names.as_array().unwrap().len()) {
                    return Err(at.error(code::INVALID_VALUE, "Expected 1 to 16 lamps"));
                }
                Ok(names)
            }
            Object(fields) => self.record(key, fields, tokens),
            List(fields) => array(tokens, |tokens| self.record(key, fields, tokens)),
            Offset => {
                let values = array(tokens, |t| Ok(json!(t.signed_number()?)))?;
                if values.as_array().is_none_or(|v| v.len() != 3) {
                    return Err(at.error(code::INVALID_VALUE, "Expected an offset [x, y, z]"));
                }
                Ok(values)
            }
            Stroke if at.text == "{" => {
                let extent = self.record(key, schema::EXTENT, tokens)?;
                let default = |field: &str| {
                    extent[field]
                        .as_str()
                        .and_then(|name| self.params[name]["default"].as_f64())
                        .unwrap_or_default()
                };
                let offset = extent["startOffset"].as_f64().unwrap_or_default();
                let stroke = default("endParam") - (default("startParam") + offset);
                if !stroke.is_finite() {
                    return Err(at.error(code::INVALID_VALUE, "Invalid joint stroke"));
                }
                Ok(extent)
            }
            Number | Positive | Stroke => {
                let number = tokens.signed_number()?;
                if matches!(ty, Positive) && number <= 0. {
                    return Err(at.error(
                        code::INVALID_VALUE,
                        format!("Expected positive {}", key.text),
                    ));
                }
                Ok(json!(number))
            }
            Choice(options) => {
                let value = tokens.next().string()?;
                if !options.contains(&value.as_str()) {
                    return Err(at.error(
                        code::INVALID_VALUE,
                        format!("Expected {} for '{}'", options.join(" or "), key.text),
                    ));
                }
                Ok(json!(value))
            }
            Tag(..) | From(_) | Param(_) | PositiveParam | RangeParam => {
                let name = tokens.next().string()?;
                let id = Token {
                    text: &name,
                    offset: at.offset,
                };
                match ty {
                    Tag(_, schema::SCALAR) | From(schema::SCALAR) => {
                        let st = self.parameter(id, "tag")?["stType"].as_str().unwrap_or("");
                        let dir = if matches!(ty, Tag("in", _)) {
                            "in"
                        } else {
                            "out"
                        };
                        self.port_ref(
                            id,
                            dir,
                            if schema::scalar(st) {
                                st
                            } else {
                                schema::SCALAR
                            },
                        )?;
                    }
                    Tag(dir, st) => self.port_ref(id, dir, st)?,
                    From(st) => self.port_ref(id, "out", st)?,
                    Param(kind) => {
                        self.parameter(id, kind)?;
                    }
                    PositiveParam if self.numeric(id)? <= 0. => {
                        return Err(at.error(
                            code::INVALID_VALUE,
                            format!("Expected a positive default for '{name}'"),
                        ));
                    }
                    RangeParam if self.numeric(id)? < 0. => {
                        return Err(at.error(code::INVALID_VALUE, "Beam range cannot be negative"));
                    }
                    _ => {}
                }
                Ok(json!(name))
            }
        }
    }
}
