//! Faults override one side of the connection. A held signal captures the
//! live value at the start of the fault, before any other overrides.
use crate::{Tags, World};
use oip_observations::Observer;
use serde_json::{Value, json};

struct Fault {
    from: f64,
    until: f64,
    active: bool,
    to_plc: Tags,
    to_part: Tags,
    hold_inputs: bool,
    hold_outputs: bool,
    status: Option<String>,
}

fn retain_live<'a>(values: &mut Tags, live: impl Fn(&str) -> Option<&'a Value>, overlay: &Tags) {
    for (key, value) in values {
        if let Some(v) = overlay.get(key).or_else(|| live(key)) {
            value.clone_from(v);
        }
    }
}

impl Fault {
    fn bind(spec: &Value, fields: &[Value], plc: &Value) -> Result<Self, String> {
        let kind = spec["kind"].as_str().ok_or("invalid fault kind")?;
        let mut to_plc = Tags::new();
        let mut to_part = Tags::new();
        for field in fields {
            if spec.get("part").is_some_and(|id| *id != field["part"])
                || spec.get("param").is_some_and(|p| *p != field["param"])
            {
                continue;
            }
            let tag = field["tag"].as_str().ok_or("expected a fault tag")?;
            let boolean = field["stType"] == "BOOL";
            let off = if boolean {
                Value::Bool(false)
            } else {
                0.into()
            };
            match (kind, field["dir"].as_str()) {
                ("sensorStuck", Some("out")) if boolean => {
                    to_plc.insert(
                        tag.into(),
                        spec["value"]
                            .as_bool()
                            .ok_or("invalid stuck sensor value")?
                            .into(),
                    );
                }
                ("commsLoss", Some("out")) => {
                    to_plc.insert(tag.into(), off);
                }
                ("actuatorDead" | "commsLoss", Some("in")) => {
                    to_part.insert(tag.into(), off);
                }
                _ => (),
            }
        }
        if to_plc.is_empty() && to_part.is_empty() {
            return Err(format!("no matching wired tags for {kind}"));
        }
        let status = if let Some(tag) = spec["statusTag"].as_str() {
            if plc.is_null() {
                Some(tag.to_owned())
            } else {
                let name = std::iter::once(plc)
                    .chain(plc["members"].as_array().into_iter().flatten())
                    .flat_map(|p| p["inputs"].as_array().into_iter().flatten())
                    .filter_map(Value::as_str)
                    .find(|name| name.eq_ignore_ascii_case(tag))
                    .ok_or_else(|| format!("{tag} is not a PLC input"))?;
                Some(name.into())
            }
        } else {
            None
        };
        Ok(Self {
            from: spec["at"].as_f64().ok_or("missing fault time")?,
            until: spec["until"].as_f64().unwrap_or(f64::INFINITY),
            active: false,
            to_plc,
            to_part,
            hold_inputs: spec["inputs"] == "hold",
            hold_outputs: spec["outputs"] == "hold",
            status,
        })
    }
}

pub(super) struct Bus {
    faults: Vec<Fault>,
    pub inputs: Tags,
}

impl Bus {
    pub(super) fn active(&self) -> impl Iterator<Item = bool> + '_ {
        self.faults.iter().map(|fault| fault.active)
    }

    pub fn bind(plan: &Value, plc: &Value, events: &[Value]) -> Result<Self, String> {
        if events.iter().all(|event| event["kind"] == "jam") {
            return Ok(Self {
                faults: Vec::new(),
                inputs: Tags::new(),
            });
        }
        let resolved;
        let fields = match plan.get("testFields") {
            Some(fields) => fields,
            None => {
                resolved = super::bind_fields(plan, &plan["binding"]["scene"]);
                &resolved
            }
        };
        let fields = fields.as_array().ok_or("missing test fields")?;
        let faults = events
            .iter()
            .filter(|f| f["kind"] != "jam")
            .map(|f| Fault::bind(f, fields, plc))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            faults,
            inputs: Tags::new(),
        })
    }

    pub fn advance(
        &mut self,
        world: &mut World,
        schedule: &mut Observer,
        time: f64,
        overlay: &Tags,
        touched: bool,
    ) -> Result<bool, String> {
        let mut changed = touched || (time == 0. && !self.faults.is_empty());
        for f in &mut self.faults {
            let active = schedule.active(time, f.from, f.until);
            if f.active == active {
                continue;
            }
            f.active = active;
            changed = true;
            if active && f.hold_inputs {
                for (_, frame) in world.frames() {
                    retain_live(&mut f.to_plc, |key| frame.tags.get(key), overlay);
                }
            }
            if active && f.hold_outputs {
                retain_live(&mut f.to_part, |key| world.commands.get(key), overlay);
            }
        }
        if !changed {
            return Ok(false);
        }
        self.inputs.clone_from(overlay);
        let mut outputs = overlay.clone();
        for f in &self.faults {
            if let Some(tag) = &f.status {
                self.inputs.insert(tag.clone(), false.into());
            }
        }
        for f in self.faults.iter().filter(|f| f.active) {
            self.inputs.extend(f.to_plc.clone());
            outputs.extend(f.to_part.clone());
            if let Some(tag) = &f.status {
                self.inputs.insert(tag.clone(), true.into());
            }
        }
        world.inputs.clone_from(&self.inputs);
        world.bus.overrides(&world.inputs);
        world.control(&json!({"type":"setTags","tags":outputs}))?;
        Ok(true)
    }
}
