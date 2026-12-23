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
            "Use one surfaceDrive or transfer without a deck. In a rig with several conveying links, a surfaceDrive with deck: \"link\" drives that link alone, along the link's own length. angleTagParam or angleFrom turns that drive's direction while it runs, in degrees counterclockwise seen from above, as a pop-up wheel sorter does. The drive without a deck covers the links that have none of their own. A drive defaults to linear. Only roller takes skewParam and requires it. Only arc takes innerRadiusParam and widthParam and requires both.",
            "Use runTagParam for a PLC command or runFrom for a local bool output from the previous step. A drive cannot use both.",
            "One encoder may follow a surfaceDrive and measures the nearest one above it. Supply distanceTagParam or pulseTagParam or both. Pulses require pitchParam. The default pitch unit is metres.",
            "A loadCell writes kilograms to a REAL output. A contact writes a BOOL for direct contact with loose cargo on any face. Both need a solid box link with loadCell enabled. Read the preceding sample with previous(output).",
            "cargoMark and cargoMass read the cargo hit by a beam before this part writes. validTagParam distinguishes a valid zero or false from an absent or incompatible value. For writes, use enableTagParam and valueTagParam or enableFrom and valueFrom. Match the value type to tagParam. cargoMass uses 0.01 to 2000 kg.",
            "Each joint and gripper has one writer. whenExtended names a preceding cylinder joint. Use at most one spawner and one despawner.",
            "A spawner makes one product when it is enabled, then one per interval. runTagParam takes a PLC command. runFrom takes a local bool output from the previous step, so the script chooses the moment: turn it false and true again for each product. Use at most one of them. productParams sets the product's own parameters from this part's, for example productParams: { length: \"caseLength\", mass: \"caseMass\" }. The product must have every parameter it names. offset is where the product's centre goes, or its underside with offsetTo: \"underside\", which keeps a product of any height on the same surface.",
            "A spawner can release a layer or a loose pile. perReleaseParam is the number of products in each release, 1 to 200. areaLengthParam and areaWidthParam are the size in metres of the rectangle they appear over, centred on offset. arrangement is \"grid\" (default) or \"scattered\". tumbleParam true gives each product a random orientation. With any of these in use, a product waits until no other cargo is in its space, a release that has begun finishes even if the command turns off, and a new release is skipped while products of the last one still wait. countTagParam counts products.",
            "positionDrive moves a joint between min and max. Choose one target: targetTagParam, targetFrom (a local real output, which can have an empty tag) or commandTagParam (true moves to max, false or undriven to min). It starts at zero or the nearest limit and holds while a targetTagParam is undriven. A clipped target never reports in position.",
            "positionDrive speed is speedParam in metres or radians per second, or the full travel in travelTimeParam seconds. A named speedTagParam replaces it. unit: \"deg\" gives the target, speed and position in degrees. min and max stay in joint units.",
            "servoDrive runs a joint that has a servo in the manifest. runTagParam turns a wrapping servo at the signed speed. targetTagParam or targetFrom sends it to a position, the shortest way round if it wraps. Speeds are in radians or metres per second, or rpm with speedUnit: \"rpm\". unit: \"deg\" applies to the target, the position and the speed unless speedUnit is given.",
            "magazine names a rig link with a magazine. Each rising edge of dispenseTagParam lets one item out. countTagParam and emptyTagParam report the stock.",
            "zoneSensor counts the cargo in a rig zone. Narrow it with one of productParam (a product or a unit load, which counts once), cargo (\"box\", \"pallet\" or \"tote\") and markParam (cargo with that mark set). ageTagParam is the summed age in seconds, without markParam. An empty productParam or markParam counts everything.",
            "zoneMark, zoneDress, zoneJoin and zoneProduct act on the cargo in a zone on every step their switch is true: enableTagParam, or enableFrom for a local bool output of the preceding step. They act after every zoneSensor has read, in source order, with zoneProduct last.",
            "zoneMark sets a mark on every item: true, or valueTagParam, valueFrom or textParam. A joined load shares its marks. zoneJoin makes the lowest pallet and what rests on it one body, and leaves a joined load as it is.",
            "zoneDress covers the load with a material of the manifest. topTagParam or topFrom, in metres above the part's origin, limits its height, and it only grows. id names the dressing and defaults to the material. rollLink, rollHeight and rollOffset draw the sheet from a roll on that link.",
            "zoneProduct turns each loose item into the product named by productParam. It keeps its pose, speed, marks and age. Use one per part.",
            "textMatch reads a string input. matchTagParam reports whether it equals textParam, or starts with or contains it with compare: \"prefix\" or \"contains\". indexTagParam takes textParam as a comma-separated list and reports the first entry that matches, counted from 0, or -1. lengthTagParam counts characters. Empty text matches only an empty tag.",
            "textSource writes a string output, up to 1024 characters, from these in order: textParam, the string input textTagParam, the text a mark holds on the cargo at a beam, and numberFrom padded with zeros to digits. indexFrom picks one entry of a comma-separated textParam. The output is empty while enableTagParam or enableFrom is false. The script's logic cannot hold text.",
            "rowPose moves each item of a posable array on its own. Each field names an array output of the script: element i places item i, in metres and radians (degrees with unit: \"deg\"), in the frame of the link's parent. Rotations are about X, then Y, then Z. An axis left out keeps the item's place in the row, and an item past the end of every array stays at rest. The items move on the step the script writes them.",
            "A rowPose can also run a belt on each item and close a gripper on it. speedFrom gives the belt speed of item i in metres per second along the item's own X axis, on a link with conveys: true. gripFrom closes the gripper of item i, on a link with a grip. holdingTagParam names a bool array output that reports which items held a load at the end of the previous step.",
            "vehicle drives the whole part over the floor. forwardFrom (metres per second) and turnFrom (radians per second, counterclockwise from above) name outputs of the script. Or name a point with xFrom and zFrom, in scene metres, and it turns to face the point at up to turnRateParam and drives there at up to speedParam. The speeds apply on the step the script writes them. xTagParam, zTagParam and headingTagParam report where it stands after the step, from the first step on. Zones and snap points stay where the part was placed.",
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
        .filter(|field| matches!(field.ty, Type::Tag("out", _) | Type::Cells(_)))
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
        if result.get("runFrom").is_some() && result.get("runTagParam").is_some() {
            return Err(kind.error(
                code::INVALID_TARGET,
                "Choose only one of runFrom and runTagParam",
            ));
        }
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
            "positionDrive" | "servoDrive" => {
                schema::motion(kind.text, &result)
                    .map_err(|e| kind.error(code::INVALID_TARGET, e))?;
            }
            "zoneSensor" | "zoneMark" | "zoneDress" | "zoneJoin" | "zoneProduct" => {
                schema::zone(kind.text, &result)
                    .map_err(|e| kind.error(code::INVALID_TARGET, e))?;
            }
            "textMatch" | "textSource" => {
                schema::text(kind.text, &result)
                    .map_err(|e| kind.error(code::INVALID_TARGET, e))?;
            }
            "rowPose" => {
                schema::row(&result).map_err(|e| kind.error(code::INVALID_TARGET, e))?;
            }
            "vehicle" => {
                schema::vehicle(&result).map_err(|e| kind.error(code::INVALID_TARGET, e))?;
            }
            "surfaceDrive" => {
                let surface = result["surface"].as_str().unwrap_or("linear");
                schema::deck(&result).map_err(|e| kind.error(code::INVALID_TARGET, e))?;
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
            Settings => record(tokens, |_, tokens| {
                let at = tokens.peek();
                let name = tokens.next().string()?;
                let ty = self.params[&name]["type"].as_str().unwrap_or("");
                if !schema::setting(ty) {
                    return Err(at.error(
                        code::TYPE_MISMATCH,
                        format!("Expected a number, bool or string parameter, not '{name}'"),
                    ));
                }
                Ok(json!(name))
            }),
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
            Row(st) | Cells(st) => {
                let name = tokens.next().string()?;
                let id = Token {
                    text: &name,
                    offset: at.offset,
                };
                let port = self.parameter(id, "tag")?;
                if port["dir"] != "out" || port["stType"] != st || port.get("length").is_none() {
                    return Err(at.error(
                        code::TYPE_MISMATCH,
                        format!("Expected a {st} array output for '{}'", key.text),
                    ));
                }
                Ok(json!(name))
            }
            Tag(..) | From(_) | Now(_) | Param(_) | PositiveParam | RangeParam => {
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
                    From(st) | Now(st) => self.port_ref(id, "out", st)?,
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
