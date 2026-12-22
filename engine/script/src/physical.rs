//! Physical declarations and shorthand forms share one set of writer checks.
use super::{
    Body, Compiler, Result, Symbol, Token, Tokens, code, components, lex, limits, location,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(super) fn rig_name(token: Token) -> Result<String> {
    let name = token.string()?;
    if name.trim().is_empty() {
        return Err(token.error(code::INVALID_VALUE, "Expected a nonempty rig name"));
    }
    if lex::RESERVED.contains(&name.as_str()) {
        return Err(token.error(code::RESERVED_NAME, "Reserved rig name"));
    }
    Ok(name)
}

type Devices = (Vec<Value>, Value, Value);

impl<'a> Compiler<'a> {
    pub(super) fn physical(
        &mut self,
        source: &str,
        body: &mut Body<'a>,
    ) -> Result<Option<Devices>> {
        let mut rows = Vec::new();
        let mut locations = json!({});
        let mut targets = json!({});
        let mut positions = Vec::new();
        let mut written = BTreeSet::new();
        for (kind, args) in body.devices.drain(..) {
            rows.push((kind, self.component(kind, args)?));
        }
        for (joint, args) in body.joints.drain(..) {
            rows.push((joint, self.actuator(&rig_name(joint)?, args)?));
        }
        for (id, mut expr) in std::mem::take(&mut body.writes) {
            if !expr.0.get(1).is_some_and(|t| t.text == "(")
                || !matches!(expr.peek().text, "beam" | "position")
            {
                body.writes.push((id, expr));
                written.insert(id.text.to_owned());
                continue;
            }
            let op = expr.next();
            expr.expect("(")?;
            let target = expr.next();
            if op.text == "beam" {
                self.port_ref(id, "out", "BOOL")?;
                rows.push((target, self.presence(id, target, expr)?));
            } else {
                self.port_ref(id, "out", "REAL")?;
                let name = rig_name(target)?;
                expr.expect(")")?;
                expr.expect(";")?;
                positions.push((id, target, name));
            }
        }
        rows.sort_by_key(|(at, _)| at.offset);
        for (id, at, name) in positions {
            let mut joints = rows
                .iter_mut()
                .filter(|(_, c)| c["kind"] == "jointActuator" || c["kind"] == "positionDrive")
                .peekable();
            if joints.peek().is_none() {
                return Err(at.error(
                    code::INVALID_TARGET,
                    "Position requires a joint declaration",
                ));
            }
            let Some((_, joint)) = joints.find(|(_, c)| c["joint"] == name) else {
                return Err(at.error(code::UNKNOWN_NAME, format!("Unknown actuator '{name}'")));
            };
            if joint.get("positionTagParam").is_some() {
                return Err(at.error(code::DUPLICATE, "Duplicate position output"));
            }
            joint["positionTagParam"] = json!(id.text);
        }
        for (label, mut args) in body.lamps.drain(..) {
            let id = args.name()?;
            args.expect(";")?;
            let Some((_, sensor)) = rows
                .iter_mut()
                .find(|(_, c)| c["kind"] == "presence" && c["tagParam"] == id.text)
            else {
                return Err(id.error(code::INVALID_TARGET, "A lamp requires a presence output"));
            };
            if sensor.get("lamp").is_some() {
                return Err(label.error(code::DUPLICATE, "Duplicate lamp for beam"));
            }
            let lamp = rig_name(label)?;
            sensor["lamp"] = json!(lamp);
            locations["lamp"] = location(source, label.offset);
            targets["lamp"][&lamp] = locations["lamp"].clone();
        }
        for item in &body.indexed {
            if item.write {
                written.insert(item.id.text.to_owned());
            }
        }
        let mut claimed = BTreeSet::new();
        let mut cylinders = BTreeSet::new();
        for (i, (at, row)) in rows.iter().enumerate() {
            if i >= limits::COMPONENTS {
                return Err(at.error(code::LIMIT, "At most 64 physical components per part"));
            }
            let kind = row["kind"].as_str().unwrap();
            let mut claim = |key: &str, name: &str| -> Result<()> {
                if !claimed.insert((key.to_owned(), name.to_owned())) {
                    return Err(at.error(
                        code::DUPLICATE,
                        format!("Multiple components claim {key} '{name}'"),
                    ));
                }
                Ok(())
            };
            match kind {
                "surfaceDrive" | "transfer" => {
                    claim("surface", row["deck"].as_str().unwrap_or("deck"))?
                }
                "encoder" | "spawner" | "despawner" | "zoneProduct" | "vehicle" => {
                    claim("component", kind)?
                }
                _ => {}
            }
            if kind == "encoder" && !rows[..i].iter().any(|(_, c)| c["kind"] == "surfaceDrive") {
                return Err(at.error(
                    code::INVALID_TARGET,
                    "An encoder requires a preceding surfaceDrive",
                ));
            }
            if let Some(joint) = row["whenExtended"].as_str()
                && !cylinders.contains(joint)
            {
                return Err(at.error(
                    code::INVALID_TARGET,
                    "whenExtended needs a preceding cylinder joint",
                ));
            }
            if kind == "cylinder" {
                cylinders.insert(row["joint"].as_str().unwrap());
            }
            if let Some(colors) = row["colorsParam"].as_str() {
                self.params[colors]["list"] = json!(true);
            }
            if let Some(lamps) = row["lamps"].as_array() {
                for lamp in lamps {
                    let name = lamp.as_str().unwrap();
                    claim("lamp", name)?;
                    targets["lamp"][name] = location(source, at.offset);
                }
            }
            for field in components::output_fields(kind) {
                if let Some(id) = row[field].as_str()
                    && !written.insert(id.to_owned())
                {
                    return Err(at.error(
                        code::DUPLICATE,
                        format!("Multiple writers for output '{id}'"),
                    ));
                }
            }
            for key in [
                "deck",
                "row",
                "beam",
                "link",
                "zone",
                "joint",
                "servo",
                "magazine",
                "gripper",
                "rollLink",
                "lamp",
                "homeLamp",
                "awayLamp",
                "clearLamp",
                "stopLamp",
                "mutingLamp",
            ] {
                if let Some(name) = row[key].as_str() {
                    let class = match key {
                        "link" => "loadCell",
                        "rollLink" => "link",
                        _ if key.ends_with("Lamp") => "lamp",
                        _ => key,
                    };
                    if matches!(
                        class,
                        "row" | "joint" | "servo" | "magazine" | "gripper" | "lamp"
                    ) {
                        claim(class, name)?;
                    }
                    if targets[class][name].is_null() {
                        locations[class] = location(source, at.offset);
                        targets[class][name] = locations[class].clone();
                    }
                }
            }
        }
        for id in &body.ports {
            if self.params[id.text]["dir"] == "out" && !written.contains(id.text) {
                return Err(id.error(
                    code::MISSING_WRITE,
                    format!("Missing write for output '{}'", id.text),
                ));
            }
        }
        if rows.is_empty() {
            return Ok(None);
        }
        // A device publishes its own outputs. Only logic writes consume VM slots.
        let logic: BTreeSet<_> = body
            .writes
            .iter()
            .map(|(id, _)| id.text)
            .chain(
                body.indexed
                    .iter()
                    .filter(|item| item.write)
                    .map(|item| item.id.text),
            )
            .collect();
        self.outputs
            .retain(|p| logic.contains(p["tag"].as_str().unwrap()));
        let mut index = 0;
        for port in &self.outputs {
            if let Some(Symbol::Output(slot, _)) =
                self.symbols.get_mut(port["tag"].as_str().unwrap())
            {
                *slot = index;
            }
            index += super::io::width(port);
        }
        if let Some(at) = body.logic
            && self.outputs.is_empty()
        {
            return Err(at.error(code::INVALID_TARGET, "Logic needs an output of its own"));
        }
        Ok(Some((
            rows.into_iter().map(|(_, v)| v).collect(),
            locations,
            targets,
        )))
    }

    pub(super) fn parameter(&self, id: Token, kind: &str) -> Result<&Value> {
        let Some(p) = self.params.get(id.text) else {
            return Err(id.error(code::UNKNOWN_NAME, format!("Unknown name '{}'", id.text)));
        };
        if p["type"] != kind {
            return Err(id.error(
                code::TYPE_MISMATCH,
                format!("Expected a {kind} parameter for '{}'", id.text),
            ));
        }
        Ok(p)
    }

    pub(super) fn port_ref(&self, id: Token, direction: &str, st: &str) -> Result<()> {
        let port = self.parameter(id, "tag")?;
        if port["dir"] != direction || port["stType"] != st || port.get("length").is_some() {
            return Err(id.error(
                code::TYPE_MISMATCH,
                format!("Expected a {st} {direction} tag for '{}'", id.text),
            ));
        }
        Ok(())
    }

    pub(super) fn numeric(&self, id: Token) -> Result<f64> {
        self.parameter(id, "number")?["default"]
            .as_f64()
            .ok_or_else(|| id.error(code::INVALID_VALUE, "Expected a finite number"))
    }

    fn presence(&mut self, id: Token, beam: Token, mut args: Tokens) -> Result<Value> {
        let name = rig_name(beam)?;
        args.expect(",")?;
        let range = args.name()?;
        if self.numeric(range)? < 0. {
            return Err(range.error(code::INVALID_VALUE, "Beam range cannot be negative"));
        }
        let mut result = json!({
            "kind": "presence", "beam": name, "rangeParam": range.text, "tagParam": id.text
        });
        if args.take(",") {
            let option = args.name()?;
            let mark = if self
                .params
                .get(option.text)
                .is_some_and(|p| p["type"] == "string")
            {
                Some(option)
            } else {
                self.parameter(option, "boolean")?;
                result["normallyClosedParam"] = json!(option.text);
                if args.take(",") {
                    Some(args.name()?)
                } else {
                    None
                }
            };
            if let Some(mark) = mark {
                self.parameter(mark, "string")?;
                result["markParam"] = json!(mark.text);
                self.params[mark.text]["suggest"] = json!("marks");
            }
        }
        args.expect(")")?;
        args.expect(";")?;
        Ok(result)
    }

    fn actuator(&mut self, joint: &str, mut args: Tokens) -> Result<Value> {
        args.expect("move")?;
        args.expect("(")?;
        let input = args.name()?;
        self.port_ref(input, "in", "BOOL")?;
        args.expect(",")?;
        let stroke = self.stroke(&mut args)?;
        args.expect(",")?;
        let at = args.peek();
        let seconds = args.signed_number()?;
        if seconds <= 0. {
            return Err(at.error(code::INVALID_VALUE, "Expected positive travel seconds"));
        }
        let mut result = json!({
            "kind": "jointActuator", "joint": joint, "tagParam": input.text,
            "stroke": stroke, "travelSeconds": seconds
        });
        if args.take(",") {
            let hand = args.name()?;
            self.parameter(hand, "boolean")?;
            result["activeParam"] = json!(hand.text);
            self.params[input.text]["autoWhenDriven"] = json!(true);
        }
        args.expect(")")?;
        args.expect(";")?;
        Ok(result)
    }

    fn stroke(&self, args: &mut Tokens) -> Result<Value> {
        if !args.peek().is_name() {
            return Ok(json!(args.signed_number()?));
        }
        let at = args.name()?;
        if at.text != "stroke" || !args.take("(") {
            self.numeric(at)?;
            return Ok(json!({"endParam": at.text}));
        }
        let end = args.name()?;
        args.expect(",")?;
        let start = args.name()?;
        args.expect(",")?;
        let offset = args.signed_number()?;
        args.expect(")")?;
        if !(self.numeric(end)? - (self.numeric(start)? + offset)).is_finite() {
            return Err(at.error(code::INVALID_VALUE, "Invalid joint stroke"));
        }
        Ok(json!({"endParam": end.text, "startParam": start.text, "startOffset": offset}))
    }
}
