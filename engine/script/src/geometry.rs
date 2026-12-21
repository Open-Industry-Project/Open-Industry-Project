//! Emit each link once. The rig resolves parameter bindings and expands arrays per placement.
use super::{Compiler, Result, Tokens, code, limits, location, physical::rig_name};
use serde_json::{Value, json};
use std::collections::BTreeSet;
mod surface;

impl Compiler<'_> {
    pub(super) fn geometry(&self, source: &str, rows: &[Tokens]) -> Result<Option<Value>> {
        if rows.is_empty() {
            return Ok(None);
        }
        let mut names = BTreeSet::new();
        let mut links = Vec::with_capacity(rows.len());
        let mut locations = Vec::with_capacity(rows.len());
        for mut tokens in rows.iter().copied() {
            let kind = tokens.next();
            let dimensions = match kind.text {
                "frame" => 0,
                "box" => 3,
                "cylinder" => 2,
                "extrude" | "sweep" | "mesh" => 0,
                _ => {
                    return Err(kind.error(
                        code::SYNTAX,
                        "Expected box, cylinder, frame, extrude, sweep or mesh",
                    ));
                }
            };
            let label = tokens.next();
            let name = rig_name(label)?;
            if !names.insert(name.clone()) {
                return Err(label.error(code::DUPLICATE, format!("Duplicate link '{name}'")));
            }
            let surface = dimensions == 0 && kind.text != "frame";
            let mut shape = json!({"kind": kind.text});
            if surface {
                shape = json!({"kind": "surface", "recipe": self.surface(kind, &mut tokens)?});
            } else if dimensions > 0 {
                self.vector(&mut tokens, &mut shape, "size", dimensions)?;
            }
            let mut link = json!({"name": name, "shape": shape, "offset": [0, 0, 0]});
            if surface {
                link["collision"] = json!("none");
            }
            let mut seen = BTreeSet::new();
            while !tokens.take(";") {
                let at = tokens.next();
                if !seen.insert(at.text) {
                    return Err(at.error(
                        code::DUPLICATE,
                        format!("Duplicate link option '{}'", at.text),
                    ));
                }
                match at.text {
                    "at" => self.vector(&mut tokens, &mut link, "offset", 3)?,
                    "rotate" => self.vector(&mut tokens, &mut link, "rotation", 3)?,
                    "parent" => link["parent"] = json!(rig_name(tokens.next())?),
                    _ if kind.text == "frame" => {
                        return Err(at.error(
                            code::INVALID_TARGET,
                            "Frames support only at, rotate and parent",
                        ));
                    }
                    "throughDeck" if surface => {
                        return Err(at.error(
                            code::INVALID_TARGET,
                            "A surface is visual. Use a box or cylinder link for collision.",
                        ));
                    }
                    "conveys" if kind.text != "box" => {
                        return Err(at.error(code::INVALID_TARGET, "Only a box can convey cargo"));
                    }
                    "visual" | "throughDeck" | "conveys"
                        if ["visual", "throughDeck", "conveys"]
                            .iter()
                            .filter(|option| seen.contains(**option))
                            .count()
                            > 1 =>
                    {
                        return Err(at.error(
                            code::INVALID_TARGET,
                            "Choose only one of visual, throughDeck and conveys",
                        ));
                    }
                    "conveys" => link["conveys"] = json!(true),
                    "throughDeck" => link["throughDeck"] = json!(true),
                    "visual" => link["collision"] = json!("none"),
                    "repeat" => link["array"] = self.array(&mut tokens)?,
                    "metalness" | "roughness" => link[at.text] = json!(unit(&mut tokens)?),
                    "color" => {
                        tokens.expect("(")?;
                        let r = unit(&mut tokens)?;
                        tokens.expect(",")?;
                        let g = unit(&mut tokens)?;
                        tokens.expect(",")?;
                        let b = unit(&mut tokens)?;
                        tokens.expect(")")?;
                        link["color"] = json!([r, g, b]);
                    }
                    _ => {
                        return Err(
                            at.error(code::SYNTAX, format!("Unknown link option '{}'", at.text))
                        );
                    }
                }
            }
            locations.push(location(source, label.offset));
            links.push(link);
        }
        Ok(Some(json!({"links": links, "locations": locations})))
    }

    fn array(&self, tokens: &mut Tokens) -> Result<Value> {
        let at = tokens.next();
        let n = if at.is_name() {
            self.numeric(at)?
        } else {
            at.number()?
        };
        if n.fract() != 0. || !(1.0..=limits::COPIES as f64).contains(&n) {
            return Err(at.error(
                code::INVALID_VALUE,
                "Repeat count must be an integer from 1 to 256",
            ));
        }
        let mut array = if at.is_name() {
            json!({"count": at.text})
        } else {
            json!({"copies": n as usize})
        };
        tokens.expect("by")?;
        self.vector(tokens, &mut array, "step", 3)?;
        if tokens.take("centered") {
            array["centered"] = json!(true);
        }
        Ok(array)
    }

    fn vector(
        &self,
        tokens: &mut Tokens,
        target: &mut Value,
        key: &str,
        size: usize,
    ) -> Result<()> {
        tokens.expect("(")?;
        let mut values = Vec::with_capacity(size);
        let mut refs = Vec::new();
        for axis in 0..size {
            if axis > 0 {
                tokens.expect(",")?;
            }
            let at = tokens.peek();
            let (value, binding) = self.coordinate(tokens)?;
            if let Some(mut r) = binding {
                r["axis"] = json!(axis);
                refs.push(r);
            }
            if key == "size" && value <= 0. {
                return Err(at.error(code::INVALID_VALUE, "Expected a positive dimension"));
            }
            values.push(value);
        }
        tokens.expect(")")?;
        if size == 2 {
            target["radius"] = json!(values[0]);
            target["height"] = json!(values[1]);
        } else {
            target[key] = json!(values);
        }
        if !refs.is_empty() {
            target[format!("{key}Params")] = json!(refs);
        }
        Ok(())
    }

    // A SizeParamRef holds one parameter scaled and shifted. Keep that reference
    // alongside the default value needed by callers without placement parameters.
    fn coordinate(&self, tokens: &mut Tokens) -> Result<(f64, Option<Value>)> {
        let start = tokens.peek();
        let mut binding = None;
        let mut add = 0.;
        let mut sign = 1.;
        loop {
            let mut factor = sign;
            let mut param = None;
            let mut divide = false;
            loop {
                if tokens.take("-") {
                    factor = -factor;
                }
                let term = tokens.next();
                if term.is_name() {
                    if divide || param.is_some() || binding.is_some() {
                        return Err(term.error(
                            code::INVALID_VALUE,
                            "Use one number parameter per axis with a constant scale and offset",
                        ));
                    }
                    param = Some((term.text, self.numeric(term)?));
                } else if divide {
                    factor /= term.number()?;
                } else {
                    factor *= term.number()?;
                }
                if !factor.is_finite() {
                    return Err(term.error(code::INVALID_VALUE, "Expected a finite scale"));
                }
                divide = tokens.take("/");
                if !divide && !tokens.take("*") {
                    break;
                }
            }
            if let Some((key, value)) = param {
                binding = Some((key, value, factor));
            } else {
                add += factor;
            }
            sign = match tokens.peek().text {
                "+" => 1.,
                "-" => -1.,
                _ => break,
            };
            tokens.next();
        }
        let mut value = add;
        let reference = binding.map(|(param, default, scale)| {
            value += default * scale;
            json!({"param": param, "scale": scale, "add": add})
        });
        if !value.is_finite() {
            return Err(start.error(code::INVALID_VALUE, "Expected a finite geometry value"));
        }
        Ok((value, reference))
    }
}

fn unit(tokens: &mut Tokens) -> Result<f64> {
    let at = tokens.next();
    let value = at.number()?;
    if !(0.0..=1.0).contains(&value) {
        return Err(at.error(code::INVALID_VALUE, "Expected a value from 0 to 1"));
    }
    Ok(value)
}
