//! Bind an immutable part definition to one placement. Inputs are data from
//! the OIP compiler or the sandbox's checked declarations. No part runs here.
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

mod drive;
mod feedback;
pub use feedback::bind_parameters;
mod logic;
// The script compiler and SDK binder share physical fields and port types.
// The binder does not need the compiler's capability descriptions.
#[allow(dead_code)]
#[path = "../../script/src/components/schema.rs"]
mod schema;
#[cfg(test)]
mod tests;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;

type Result<T> = std::result::Result<T, String>;

// A ceiling on materialized storage. Port counts and operands use u32.
const SLOTS: usize = 1 << 20;

fn array_length(value: &Value) -> Result<usize> {
    value
        .as_u64()
        .filter(|n| (1..=SLOTS as u64).contains(n))
        .map(|n| n as usize)
        .ok_or_else(|| "Invalid logic array length".into())
}

fn reserved(s: &str) -> bool {
    matches!(
        s,
        "constructor"
            | "__proto__"
            | "toString"
            | "valueOf"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "__defineGetter__"
            | "__defineSetter__"
            | "__lookupGetter__"
            | "__lookupSetter__"
    )
}

fn name(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty() && !reserved(s))
}

fn number(v: &Value) -> Result<f64> {
    v.as_f64()
        .filter(|x| x.is_finite())
        .ok_or_else(|| "Expected a finite number".into())
}

struct Placement<'a> {
    def: &'a Value,
    params: &'a Value,
    rows: Vec<Value>,
    joints: HashSet<String>,
    cylinders: HashMap<String, usize>,
    grippers: HashSet<String>,
    logic: HashSet<String>,
    drive: Option<usize>,
    encoder: bool,
    surface: bool,
    source: bool,
    sink: bool,
}

impl<'a> Placement<'a> {
    fn new(def: &'a Value, params: &'a Value) -> Self {
        Self {
            def,
            params,
            rows: Vec::new(),
            joints: HashSet::new(),
            cylinders: HashMap::new(),
            grippers: HashSet::new(),
            logic: HashSet::new(),
            drive: None,
            encoder: false,
            surface: false,
            source: false,
            sink: false,
        }
    }

    fn param(&self, key: &Value, ty: &str) -> Result<&'a Value> {
        let k = key.as_str().unwrap_or("");
        let v = &self.params[k];
        let valid = self.def["params"][k]["type"] == ty
            && match ty {
                "tag" | "string" | "color" => v.is_string(),
                "number" => v.as_f64().is_some_and(f64::is_finite),
                "boolean" => v.is_boolean(),
                _ => false,
            };
        if !valid {
            return Err(format!(
                "Expected a {ty} parameter for component {}: {k}",
                self.rows.len()
            ));
        }
        Ok(v)
    }

    fn numeric(&self, key: &Value) -> Result<f64> {
        number(self.param(key, "number")?)
    }

    fn optional_number(&self, key: &Value, fallback: f64) -> Result<f64> {
        if key.is_null() {
            Ok(fallback)
        } else {
            self.numeric(key)
        }
    }

    fn switch(&self, key: &Value) -> Result<bool> {
        Ok(!key.is_null() && *self.param(key, "boolean")? == true)
    }

    fn tag(&self, key: &Value, direction: &str, ty: &str) -> Result<&'a str> {
        let name = key.as_str().ok_or("Missing component tag name")?;
        if !self.def["params"][name]["length"].is_null() {
            return Err(format!("Expected a scalar tag for {name}"));
        }
        self.tag_value(key, direction, ty)
    }

    fn tag_value(&self, key: &Value, direction: &str, ty: &str) -> Result<&'a str> {
        let value = self.param(key, "tag")?.as_str().unwrap();
        let key = key.as_str().ok_or("Missing component tag name")?;
        let spec = &self.def["params"][key];
        if reserved(value) || spec["dir"] != direction || spec["stType"] != ty {
            return Err(format!(
                "Expected a {ty} {} tag for {key}",
                if direction == "in" { "input" } else { "output" }
            ));
        }
        Ok(value)
    }

    fn optional_tag(&self, key: &Value, dir: &str, ty: &str) -> Result<&'a str> {
        if key.is_null() {
            Ok("")
        } else {
            self.tag(key, dir, ty)
        }
    }

    fn declared<'b>(&self, item: &'b Value, kind: &str) -> Result<&'b str> {
        let k = format!("{kind}s");
        if let Some(s) = name(item)
            && self.def[&k].as_array().is_some_and(|a| a.contains(item))
        {
            return Ok(s);
        }
        Err(format!("Component {kind} must be declared in {k}"))
    }

    fn lamp(&self, row: &mut Value, c: &Value, key: &str) -> Result<()> {
        if let Some(s) = c.get(key) {
            row[key] = self.declared(s, "lamp")?.into();
        }
        Ok(())
    }

    fn command<'b>(&mut self, c: &'b Value) -> Result<&'b str> {
        let joint = self.declared(&c["joint"], "joint")?;
        if !self.joints.insert(joint.to_owned()) {
            return Err(format!("Multiple actuators command joint {joint}"));
        }
        Ok(joint)
    }

    fn dependency(&self, c: &Value) -> Result<i64> {
        let Some(key) = c.get("whenExtended") else {
            return Ok(-1);
        };
        self.cylinders
            .get(key.as_str().unwrap_or(""))
            .map(|v| *v as i64)
            .ok_or_else(|| "whenExtended must name a preceding cylinder".into())
    }

    fn sensor(&self, kind: &str, c: &Value) -> Result<Value> {
        let beam = name(&c["beam"]).ok_or("Invalid component beam")?;
        let range = self.numeric(&c["rangeParam"])?;
        if range < 0. {
            return Err(format!("Invalid component range on beam {beam}"));
        }
        let ty = match kind {
            "distance" => "REAL",
            "color" => "INT",
            _ => "BOOL",
        };
        let tag = self.tag(&c["tagParam"], "out", ty)?;
        let mut row = json!({"kind":kind,"beam":beam,"range":range,"tag":tag});
        match kind {
            "curtain" => {
                row["muting"] = self.tag(&c["mutingTagParam"], "in", "BOOL")?.into();
                for key in ["clearLamp", "stopLamp", "mutingLamp"] {
                    row[key] = self.declared(&c[key], "lamp")?.into();
                }
            }
            "color" => {
                let colors = self
                    .param(&c["colorsParam"], "color")?
                    .as_str()
                    .unwrap()
                    .split(',')
                    .filter_map(|s| {
                        let hex = s.trim().strip_prefix('#').unwrap_or(s.trim());
                        if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                            return None;
                        }
                        u32::from_str_radix(hex, 16).ok()
                    })
                    .collect::<Vec<_>>();
                row["colors"] = json!(colors);
                row["tolerance"] = self.numeric(&c["toleranceParam"])?.into();
                row["lamp"] = self.declared(&c["lamp"], "lamp")?.into();
            }
            _ => {
                row["nc"] = (kind == "presence" && self.switch(&c["normallyClosedParam"])?).into();
                row["mark"] = if kind == "presence" && c.get("markParam").is_some() {
                    self.param(&c["markParam"], "string")?.clone()
                } else {
                    "".into()
                };
                self.lamp(&mut row, c, "lamp")?;
            }
        }
        Ok(row)
    }

    fn cargo(&self, kind: &str, c: &Value) -> Result<Value> {
        schema::cargo_write(c)?;
        let ty = if kind == "cargoMass" {
            "REAL"
        } else {
            let key = c["tagParam"].as_str().ok_or("Missing cargo tag")?;
            self.def["params"][key]["stType"]
                .as_str()
                .filter(|s| schema::scalar(s))
                .ok_or("Expected BOOL, INT, DINT or REAL for a cargo mark")?
        };
        let mut row = json!({
            "kind":kind,
            "beam":name(&c["beam"]).ok_or("Invalid cargo beam")?,
            "tag":self.tag(&c["tagParam"],"out",ty)?,
            "type":ty,
            "valid":self.optional_tag(&c["validTagParam"],"out","BOOL")?,
            "enable":self.optional_tag(&c["enableTagParam"],"in","BOOL")?,
            "value":self.optional_tag(&c["valueTagParam"],"in",ty)?,
        });
        if c.get("valueFrom").is_some() {
            row["valueFrom"] = self.tag(&c["valueFrom"], "out", ty)?.into();
            row["enableFrom"] = self.tag(&c["enableFrom"], "out", "BOOL")?.into();
        }
        if kind == "cargoMark" {
            let key = name(self.param(&c["markParam"], "string")?)
                .filter(|key| !key.trim().is_empty())
                .ok_or("Expected a nonempty cargo mark name")?;
            row["mark"] = key.into();
        }
        Ok(row)
    }

    fn bank(&self, c: &Value) -> Result<Value> {
        let lamps = c["lamps"]
            .as_array()
            .ok_or("A lamp bank requires 1 to 16 distinct lamps")?;
        let mut seen = HashSet::new();
        if !(1..=16).contains(&lamps.len()) || lamps.iter().any(|v| !seen.insert(v.as_str())) {
            return Err("A lamp bank requires 1 to 16 distinct lamps".into());
        }
        for lamp in lamps {
            self.declared(lamp, "lamp")?;
        }
        let duration = match c.get("testSeconds") {
            Some(v) => v
                .as_f64()
                .filter(|n| *n > 0.)
                .ok_or("Lamp test duration must be positive")?,
            None => 0.,
        };
        let count = self.optional_number(&c["countParam"], lamps.len() as f64)?;
        let mask = (1u32 << count.round().clamp(1., lamps.len() as f64) as u32) - 1;
        let value = self.numeric(&c["maskParam"])?;
        let rounded = if value - value.floor() < 0.5 {
            value.floor()
        } else {
            value.ceil()
        };
        Ok(
            json!({"kind":"lampBank","lamps":lamps,"tag":self.tag(&c["tagParam"],"in","INT")?,
            "mask":mask,"value":rounded,"maskParam":c["maskParam"],"testSeconds":duration}),
        )
    }

    fn actuator(&mut self, kind: &str, c: &Value) -> Result<Value> {
        let joint = self.command(c)?;
        let initial = self.switch(&c["activeParam"])?;
        let tag = self.tag(&c["tagParam"], "in", "BOOL")?;
        let mut row = json!({"kind":kind,"joint":joint,"tag":tag,"initial":initial});
        if let Some(key) = c.get("activeParam") {
            row["hand"] = key.clone();
        }
        if kind == "cylinder" {
            let stroke = self.numeric(&c["strokeParam"])?;
            let seconds = self.numeric(&c["extendTimeParam"])?;
            let retract = self.optional_number(&c["retractTimeParam"], seconds)?;
            if stroke <= 0. || seconds <= 0. || retract <= 0. {
                return Err("Cylinder stroke and travel times must be positive".into());
            }
            self.cylinders.insert(joint.to_owned(), self.rows.len());
            row["stroke"] = stroke.into();
            row["seconds"] = seconds.into();
            row["retract"] = retract.into();
            self.lamp(&mut row, c, "homeLamp")?;
            self.lamp(&mut row, c, "awayLamp")?;
        } else {
            let seconds = c["travelSeconds"]
                .as_f64()
                .filter(|n| *n > 0.)
                .ok_or_else(|| format!("Expected positive travelSeconds for {joint}"))?;
            let extent = &c["stroke"];
            let stroke = if let Some(v) = extent.as_f64() {
                v
            } else if extent.is_object() {
                let start = self.optional_number(&extent["startParam"], 0.)?;
                let offset = extent
                    .get("startOffset")
                    .map(number)
                    .transpose()?
                    .unwrap_or(0.);
                self.numeric(&extent["endParam"])? - (start + offset)
            } else {
                return Err(format!("Invalid stroke for {joint}"));
            };
            if !stroke.is_finite() {
                return Err(format!("Invalid stroke for {joint}"));
            }
            row["stroke"] = stroke.into();
            row["seconds"] = seconds.into();
            let tag = self.optional_tag(&c["positionTagParam"], "out", "REAL")?;
            if !tag.is_empty() {
                row["positionTag"] = tag.into();
            }
        }
        Ok(row)
    }

    fn position_drive(&mut self, c: &Value) -> Result<Value> {
        let axis = self.command(c)?;
        let speed = self.numeric(&c["speedParam"])?;
        let (min, max) = (number(&c["min"])?, number(&c["max"])?);
        if speed <= 0. || min > 0. || max < 0. || min >= max {
            return Err(format!(
                "Expected positive speed and limits spanning zero for {axis}"
            ));
        }
        if c.get("targetTagParam").is_some() == c.get("targetFrom").is_some() {
            return Err("Choose exactly one of targetFrom and targetTagParam".into());
        }
        let mut row = json!({
            "kind":"positionDrive", "axis":axis, "min":min, "max":max, "speed":speed,
            "tag":self.optional_tag(&c["targetTagParam"], "in", "REAL")?,
            "positionTag":self.optional_tag(&c["positionTagParam"], "out", "REAL")?,
            "inPositionTag":self.optional_tag(&c["inPositionTagParam"], "out", "BOOL")?
        });
        if let Some(key) = c.get("targetFrom") {
            row["targetFrom"] = self.tag(key, "out", "REAL")?.into();
        }
        Ok(row)
    }

    fn instruction(&mut self, c: &Value) -> Result<()> {
        let kind = c["kind"].as_str().ok_or("Unknown component kind")?;
        let op = match kind {
            "logic" => {
                let mut program = logic::compile(self, c)?;
                self.bind_ports(&mut program)?;
                program
            }
            "surfaceDrive" => self.drive(c)?,
            "encoder" => return self.encoder(c),
            "gate" | "transfer" => self.link_motion(kind, c)?,
            "loadCell" | "contact" => {
                let ty = if kind == "contact" { "BOOL" } else { "REAL" };
                json!({"kind":kind, "link":name(&c["link"]).ok_or("Invalid load cell link")?,
                "tag":self.tag(&c["tagParam"],"out",ty)?})
            }
            "presence" | "distance" | "color" | "curtain" => self.sensor(kind, c)?,
            "cargoMark" | "cargoMass" => self.cargo(kind, c)?,
            "indicator" => json!({"kind":kind, "lamp":self.declared(&c["lamp"], "lamp")?,
                "tag":self.tag(&c["tagParam"],"in","BOOL")?,"requires":self.dependency(c)?}),
            "lampBank" => self.bank(c)?,
            "jointActuator" | "cylinder" => self.actuator(kind, c)?,
            "positionDrive" => self.position_drive(c)?,
            "gripper" => {
                let key = self.declared(&c["gripper"], "gripper")?;
                if !self.grippers.insert(key.to_owned()) {
                    return Err(format!("Multiple components command gripper {key}"));
                }
                let mut row = json!({"kind":kind,"gripper":key,"tag":self.tag(&c["tagParam"],"in","BOOL")?,
                    "requires":self.dependency(c)?});
                if let Some(holding) = c.get("holdingTagParam") {
                    row["holdingTag"] = self.tag(holding, "out", "BOOL")?.into();
                }
                self.lamp(&mut row, c, "lamp")?;
                row
            }
            "spawner" => {
                if std::mem::replace(&mut self.source, true) {
                    return Err("Only one spawner per part".into());
                }
                let interval = self.numeric(&c["intervalParam"])?;
                if interval <= 0. {
                    return Err("Spawner interval must be positive".into());
                }
                let offset = c["offset"]
                    .as_array()
                    .filter(|a| a.len() == 3 && a.iter().all(Value::is_number))
                    .ok_or("Invalid spawn offset")?;
                json!({"kind":kind, "interval":interval,"offset":offset, "product":self.param(&c["productParam"],"string")?,
                    "tag":self.optional_tag(&c["runTagParam"],"in","BOOL")?,"requires":self.dependency(c)?,
                    "count":self.optional_tag(&c["countTagParam"],"out","INT")?})
            }
            "despawner" => {
                if std::mem::replace(&mut self.sink, true) {
                    return Err("Only one despawner per part".into());
                }
                let only = if let Some(key) = c.get("countOnlyParam") {
                    self.param(key, "string")?.as_str().unwrap()
                } else {
                    ""
                };
                json!({"kind":kind,"zone":name(&c["zone"]).ok_or("Invalid component zone")?,"only":only,
                    "tag":self.optional_tag(&c["blockTagParam"],"in","BOOL")?,
                    "count":self.optional_tag(&c["countTagParam"],"out","INT")?,
                    "rate":self.optional_tag(&c["rateTagParam"],"out","REAL")?,
                    "cycle":self.optional_tag(&c["cycleTagParam"],"out","REAL")?})
            }
            _ => return Err("Unknown component kind".into()),
        };
        self.rows.push(op);
        Ok(())
    }
}

/// Only OIP compiler output supplies a program. SDK logic is compiled here.
pub fn bind(def: &Value, params: &Value) -> Result<Vec<Value>> {
    let mut p = Placement::new(def, params);
    if let Some(components) = def.get("components") {
        let list = components
            .as_array()
            .filter(|a| !a.is_empty())
            .ok_or("components must be a nonempty array")?;
        for c in list {
            p.instruction(c)?;
        }
    }
    if let Some(program) = def.get("program") {
        p.script(program.clone())?;
    }
    p.validate()?;
    Ok(p.rows)
}
