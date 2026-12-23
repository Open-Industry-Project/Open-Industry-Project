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

const DEGREES: f64 = 180. / std::f64::consts::PI;
const RPM: f64 = 30. / std::f64::consts::PI;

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
    magazines: HashSet<String>,
    cylinders: HashMap<String, usize>,
    grippers: HashSet<String>,
    logic: HashSet<String>,
    drive: Option<usize>,
    encoder: bool,
    surfaces: HashSet<String>,
    source: bool,
    sink: bool,
    changer: bool,
}

impl<'a> Placement<'a> {
    fn new(def: &'a Value, params: &'a Value) -> Self {
        Self {
            def,
            params,
            rows: Vec::new(),
            joints: HashSet::new(),
            magazines: HashSet::new(),
            cylinders: HashMap::new(),
            grippers: HashSet::new(),
            logic: HashSet::new(),
            drive: None,
            encoder: false,
            surfaces: HashSet::new(),
            source: false,
            sink: false,
            changer: false,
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

    /// `settings` holds what the person chose for the product in the
    /// Inspector. `params` holds what the part fixes, and wins.
    fn product_settings(&self, row: &mut Value, c: &Value) -> Result<()> {
        let chosen = c["productParam"]
            .as_str()
            .and_then(|key| self.def["params"][key]["settings"].as_str())
            .and_then(|key| self.params[key].as_str())
            .and_then(|text| serde_json::from_str::<serde_json::Map<String, Value>>(text).ok());
        if let Some(mut chosen) = chosen {
            chosen.retain(|_, v| v.is_number() || v.is_string() || v.is_boolean());
            if !chosen.is_empty() {
                row["settings"] = chosen.into();
            }
        }
        let Some(map) = c.get("productParams") else {
            return Ok(());
        };
        let map = map.as_object().ok_or("Expected a productParams object")?;
        let mut fixed = serde_json::Map::new();
        for (name, key) in map {
            let key = key.as_str().unwrap_or("");
            let value = &self.params[key];
            let ty = self.def["params"][key]["type"].as_str().unwrap_or("");
            if !schema::setting(ty)
                || !(value.is_number() || value.is_string() || value.is_boolean())
            {
                return Err(format!(
                    "productParams {name} needs a number, bool or string parameter: {key}"
                ));
            }
            fixed.insert(name.clone(), value.clone());
        }
        if !fixed.is_empty() {
            row["params"] = fixed.into();
        }
        Ok(())
    }

    /// A release of several products, over an area or at a random orientation.
    /// Absent when every option is at the value that changes nothing.
    fn batch(&self, row: &mut Value, c: &Value) -> Result<()> {
        let length = self.optional_number(&c["areaLengthParam"], 0.)?.max(0.);
        let width = self.optional_number(&c["areaWidthParam"], 0.)?.max(0.);
        let items = self.optional_number(&c["perReleaseParam"], 1.)?;
        let items = items.floor().clamp(1., 200.);
        let tumble = c.get("tumbleParam").is_some() && self.param(&c["tumbleParam"], "boolean")? == true;
        if length > 0. || width > 0. || items > 1. || tumble {
            let mut batch = json!({"length":length,"width":width,"items":items,
                "scatter":c["arrangement"] == "scattered","tumble":tumble});
            // The same settings give the same run in every host.
            let text = format!("{}{batch}", row["product"]);
            let seed = text.bytes().fold(0x811c_9dc5_u32, |h, b| {
                (h ^ u32::from(b)).wrapping_mul(0x0100_0193)
            });
            batch["seed"] = seed.into();
            row["batch"] = batch;
        }
        Ok(())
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
        schema::motion("positionDrive", c)?;
        let (min, max) = (number(&c["min"])?, number(&c["max"])?);
        // PLC units per joint unit. Only the bound tags and speedParam use them.
        let scale = if c["unit"] == "deg" { DEGREES } else { 1. };
        let speed = match c.get("travelTimeParam") {
            Some(key) => (max - min) / self.numeric(key)?,
            None => self.numeric(&c["speedParam"])? / scale,
        };
        if !(speed > 0. && speed.is_finite()) {
            return Err(format!("Expected a positive speed for {axis}"));
        }
        let command = c.get("commandTagParam").is_some();
        let tag = if command {
            self.tag(&c["commandTagParam"], "in", "BOOL")?
        } else {
            self.optional_tag(&c["targetTagParam"], "in", "REAL")?
        };
        let mut row = json!({
            "kind":"positionDrive", "axis":axis, "min":min, "max":max, "speed":speed, "tag":tag,
            "positionTag":self.optional_tag(&c["positionTagParam"], "out", "REAL")?,
            "inPositionTag":self.optional_tag(&c["inPositionTagParam"], "out", "BOOL")?
        });
        // Absent options keep the row of a plain drive small and unchanged.
        if command {
            row["command"] = true.into();
        }
        if scale != 1. {
            row["scale"] = scale.into();
        }
        for (field, key, dir, ty) in [
            ("speedTag", "speedTagParam", "in", "REAL"),
            ("atMinTag", "atMinTagParam", "out", "BOOL"),
            ("atMaxTag", "atMaxTagParam", "out", "BOOL"),
        ] {
            let tag = self.optional_tag(&c[key], dir, ty)?;
            if !tag.is_empty() {
                row[field] = tag.into();
            }
        }
        self.target(&mut row, c)?;
        Ok(row)
    }

    /// A local target follows its named signal. A target with an empty tag has
    /// no signal, so the drive reads the script's own output slot.
    fn target(&self, row: &mut Value, c: &Value) -> Result<()> {
        self.local(row, c, "target", "REAL")
    }

    /// Fills `<field>From` or `<field>Slot`.
    fn local(&self, row: &mut Value, c: &Value, field: &str, ty: &str) -> Result<()> {
        let from = format!("{field}From");
        let Some(key) = c.get(&from) else {
            return Ok(());
        };
        let tag = self.tag(key, "out", ty)?;
        if !tag.is_empty() {
            row[from] = tag.into();
            return Ok(());
        }
        let mut slot = 0;
        for port in self.def["program"]["outputs"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if port["tag"] == *key {
                row[format!("{field}Slot")] = slot.into();
                return Ok(());
            }
            slot += port
                .get("length")
                .map(array_length)
                .transpose()?
                .unwrap_or(1);
        }
        Err(format!(
            "{from} with an empty tag must be written by this script"
        ))
    }

    fn servo_drive(&mut self, c: &Value) -> Result<Value> {
        let servo = self.declared(&c["servo"], "servo")?;
        if !self.joints.insert(servo.to_owned()) {
            return Err(format!("Multiple components command servo {servo}"));
        }
        schema::motion("servoDrive", c)?;
        let scale = if c["unit"] == "deg" { DEGREES } else { 1. };
        let velocity = c.get("runTagParam").is_some();
        let mut row = json!({
            "kind":"servoDrive", "servo":servo, "velocity":velocity,
            "tag":if velocity {
                self.tag(&c["runTagParam"], "in", "BOOL")?
            } else {
                self.optional_tag(&c["targetTagParam"], "in", "REAL")?
            },
            "speed":self.numeric(&c["speedParam"])?, "speedParam":c["speedParam"],
            "speedTag":self.optional_tag(&c["speedTagParam"], "in", "REAL")?,
            "scale":scale, "speedScale":if c["speedUnit"] == "rpm" { RPM } else { scale },
            "atSpeedTag":self.optional_tag(&c["atSpeedTagParam"], "out", "BOOL")?,
            "positionTag":self.optional_tag(&c["positionTagParam"], "out", "REAL")?,
            "inPositionTag":self.optional_tag(&c["inPositionTagParam"], "out", "BOOL")?
        });
        self.target(&mut row, c)?;
        Ok(row)
    }

    fn magazine(&mut self, c: &Value) -> Result<Value> {
        let link = self.declared(&c["magazine"], "magazine")?;
        if !self.magazines.insert(link.to_owned()) {
            return Err(format!("Multiple components command magazine {link}"));
        }
        Ok(json!({
            "kind":"magazine", "magazine":link,
            "tag":self.tag(&c["dispenseTagParam"], "in", "BOOL")?,
            "countTag":self.optional_tag(&c["countTagParam"], "out", "INT")?,
            "emptyTag":self.optional_tag(&c["emptyTagParam"], "out", "BOOL")?
        }))
    }

    fn string(&self, c: &Value, key: &str) -> Result<&'a str> {
        match c.get(key) {
            Some(key) => Ok(self.param(key, "string")?.as_str().unwrap()),
            None => Ok(""),
        }
    }

    fn text(&self, kind: &str, c: &Value) -> Result<Value> {
        schema::text(kind, c)?;
        if kind == "textMatch" {
            return Ok(json!({
                "kind":kind, "tag":"", "source":self.tag(&c["tagParam"], "in", "STRING")?,
                "text":self.string(c, "textParam")?,
                "compare":c["compare"].as_str().unwrap_or("exact"),
                "matchTag":self.optional_tag(&c["matchTagParam"], "out", "BOOL")?,
                "indexTag":self.optional_tag(&c["indexTagParam"], "out", "INT")?,
                "lengthTag":self.optional_tag(&c["lengthTagParam"], "out", "INT")?
            }));
        }
        let digits = c.get("digits").map(number).transpose()?.unwrap_or(1.);
        if digits.fract() != 0. || !(1. ..=16.).contains(&digits) {
            return Err("digits must be a whole number from 1 to 16".into());
        }
        let switched = c.get("enableTagParam").is_some() || c.get("enableFrom").is_some();
        let mut row = json!({
            "kind":kind, "tag":self.optional_tag(&c["enableTagParam"], "in", "BOOL")?,
            "switched":switched, "target":self.tag(&c["tagParam"], "out", "STRING")?,
            "source":self.optional_tag(&c["textTagParam"], "in", "STRING")?,
            "text":self.string(c, "textParam")?, "listed":c.get("indexFrom").is_some(),
            "mark":self.string(c, "markParam")?,
            "numbered":c.get("numberFrom").is_some(), "digits":digits
        });
        if let Some(beam) = c.get("beam") {
            row["beam"] = name(beam).ok_or("Invalid text beam")?.into();
        }
        self.local(&mut row, c, "enable", "BOOL")?;
        self.local(&mut row, c, "index", "INT")?;
        self.local(&mut row, c, "number", "DINT")?;
        Ok(row)
    }

    /// The first of the script's output slots that hold a field, and the length of an array.
    fn written(&self, c: &Value, field: &str) -> Result<(usize, Option<usize>)> {
        let mut slot = 0;
        for port in self.def["program"]["outputs"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let length = port.get("length").map(array_length).transpose()?;
            if port["tag"] == c[field] {
                return Ok((slot, length));
            }
            slot += length.unwrap_or(1);
        }
        Err(format!("{field} must be written by this script"))
    }

    /// The slots of the script's outputs that hold each command, one per item.
    fn row_pose(&self, c: &Value) -> Result<Value> {
        schema::row(c)?;
        let cells = |field: &str| -> Result<Value> {
            if c.get(field).is_none() {
                return Ok(Value::Null);
            }
            let (slot, length) = self.written(c, field)?;
            let n = length.ok_or_else(|| format!("{field} needs an array output"))?;
            Ok(json!([slot, n]))
        };
        let axes = schema::AXES
            .iter()
            .map(|field| cells(field))
            .collect::<Result<Vec<_>>>()?;
        let mut row = json!({
            "kind":"rowPose", "row":name(&c["row"]).ok_or("Invalid row name")?, "tag":"",
            "axes":axes, "scale":if c["unit"] == "deg" { DEGREES } else { 1. }
        });
        for (key, field) in [("speed", "speedFrom"), ("grip", "gripFrom")] {
            if c.get(field).is_some() {
                row[key] = cells(field)?;
            }
        }
        if let Some(holding) = c.get("holdingTagParam") {
            let tag = self.tag_value(holding, "out", "BOOL")?;
            let length = &self.def["params"][holding.as_str().unwrap_or("")]["length"];
            row["holding"] = json!([tag, array_length(length)?]);
        }
        Ok(row)
    }

    fn vehicle(&self, c: &Value) -> Result<Value> {
        schema::vehicle(c)?;
        let steer = c.get("xFrom").is_some();
        let fields = if steer {
            ["xFrom", "zFrom"]
        } else {
            ["forwardFrom", "turnFrom"]
        };
        let mut commands = [0; 2];
        for (slot, field) in commands.iter_mut().zip(fields) {
            let (first, length) = self.written(c, field)?;
            if length.is_some() {
                return Err(format!("{field} needs an output of one value"));
            }
            *slot = first;
        }
        let scale = if c["unit"] == "deg" { DEGREES } else { 1. };
        Ok(json!({
            "kind":"vehicle", "tag":"", "steer":steer, "commands":commands, "scale":scale,
            "speed":self.optional_number(&c["speedParam"], 0.)?.abs(),
            "turnRate":self.optional_number(&c["turnRateParam"], 0.)?.abs() / scale,
            "xTag":self.optional_tag(&c["xTagParam"], "out", "REAL")?,
            "zTag":self.optional_tag(&c["zTagParam"], "out", "REAL")?,
            "headingTag":self.optional_tag(&c["headingTagParam"], "out", "REAL")?
        }))
    }

    /// Zone effects share one row shape: `tag` switches the effect and
    /// `setpoint` carries its value, or a local output supplies either.
    fn zone(&mut self, kind: &str, c: &Value) -> Result<Value> {
        schema::zone(kind, c)?;
        let zone = name(&c["zone"]).ok_or("Invalid component zone")?;
        let text = |key: &str| -> Result<&str> {
            match c.get(key) {
                Some(key) => Ok(self.param(key, "string")?.as_str().unwrap()),
                None => Ok(""),
            }
        };
        if kind == "zoneSensor" {
            return Ok(json!({
                "kind":kind, "zone":zone, "tag":"",
                "product":text("productParam")?, "cargo":c["cargo"].as_str().unwrap_or(""),
                "mark":text("markParam")?,
                "countTag":self.optional_tag(&c["countTagParam"], "out", "INT")?,
                "presentTag":self.optional_tag(&c["presentTagParam"], "out", "BOOL")?,
                "ageTag":self.optional_tag(&c["ageTagParam"], "out", "REAL")?
            }));
        }
        let mut row = json!({
            "kind":kind, "zone":zone,
            "tag":self.optional_tag(&c["enableTagParam"], "in", "BOOL")?, "setpoint":""
        });
        self.local(&mut row, c, "enable", "BOOL")?;
        match kind {
            "zoneMark" => {
                let mark = name(self.param(&c["markParam"], "string")?)
                    .filter(|key| !key.trim().is_empty())
                    .ok_or("Expected a nonempty cargo mark name")?;
                row["mark"] = mark.into();
                if c.get("textParam").is_some() {
                    row["text"] = text("textParam")?.into();
                }
                for (key, dir) in [("valueTagParam", "in"), ("valueFrom", "out")] {
                    let Some(port) = c.get(key) else { continue };
                    let ty = self.def["params"][port.as_str().unwrap_or("")]["stType"]
                        .as_str()
                        .filter(|s| schema::scalar(s))
                        .ok_or("Expected BOOL, INT, DINT or REAL for a cargo mark")?;
                    row["type"] = ty.into();
                    if dir == "in" {
                        row["setpoint"] = self.tag(port, dir, ty)?.into();
                    } else {
                        self.local(&mut row, c, "value", ty)?;
                    }
                }
            }
            "zoneDress" => {
                let material = name(&c["material"]).ok_or("Invalid dressing material")?;
                row["material"] = material.into();
                row["id"] = c
                    .get("id")
                    .map_or(Some(material), name)
                    .ok_or("Invalid dressing id")?
                    .into();
                row["opacity"] = self
                    .optional_number(&c["opacityParam"], 0.42)?
                    .clamp(0.01, 1.)
                    .into();
                row["limited"] =
                    (c.get("topTagParam").is_some() || c.get("topFrom").is_some()).into();
                row["setpoint"] = self.optional_tag(&c["topTagParam"], "in", "REAL")?.into();
                self.local(&mut row, c, "top", "REAL")?;
                if let Some(link) = c.get("rollLink") {
                    row["roll"] = json!({
                        "link":name(link).ok_or("Invalid roll link")?,
                        "height":number(&c["rollHeight"])?,
                        "offset":c.get("rollOffset").cloned().unwrap_or_else(|| json!([0, 0, 0]))
                    });
                }
            }
            "zoneProduct" => {
                if std::mem::replace(&mut self.changer, true) {
                    return Err("Only one zoneProduct per part".into());
                }
                row["product"] = self.param(&c["productParam"], "string")?.clone();
            }
            _ => (),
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
            "servoDrive" => self.servo_drive(c)?,
            "magazine" => self.magazine(c)?,
            "zoneSensor" | "zoneMark" | "zoneDress" | "zoneJoin" | "zoneProduct" => {
                self.zone(kind, c)?
            }
            "textMatch" | "textSource" => self.text(kind, c)?,
            "rowPose" => self.row_pose(c)?,
            "vehicle" => self.vehicle(c)?,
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
                let mut row = json!({"kind":kind, "interval":interval,"offset":offset, "product":self.param(&c["productParam"],"string")?,
                    "tag":self.optional_tag(&c["runTagParam"],"in","BOOL")?,"requires":self.dependency(c)?,
                    "count":self.optional_tag(&c["countTagParam"],"out","INT")?});
                if c.get("runTagParam").is_some() && c.get("runFrom").is_some() {
                    return Err("Choose either runTagParam or runFrom".into());
                }
                self.local(&mut row, c, "run", "BOOL")?;
                if c["offsetTo"] == "underside" {
                    row["base"] = true.into();
                }
                self.product_settings(&mut row, c)?;
                self.batch(&mut row, c)?;
                row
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
