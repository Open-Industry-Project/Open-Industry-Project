//! Evaluate the same condition rules as the browser, at physics boundaries.
//! Only selected PLC cells are sampled. Publishing a full watch is independent.
use crate::{
    World,
    plc::{BoundWatch, Group},
};
use oip_observations::Observer;
use serde_json::{Value, json};
use std::collections::HashMap;
mod events;
mod updates;
mod zones;
pub(super) use events::Body;

#[derive(Clone, Default)]
pub(super) struct Monitors {
    conditions: Conditions,
    zones: zones::Zones,
    events: events::Events,
    event_hit: Option<Value>,
    logs: Vec<Value>,
}

impl Monitors {
    pub(super) fn note_lost(&mut self, lost: Vec<(u32, [f32; 3], Option<String>, String)>) {
        self.events.note_lost(lost);
    }
    pub(super) fn note_failed(&mut self, part: &str, pos: [f64; 3], message: String) {
        self.events.note_failed(part, pos, message);
    }
    pub(super) fn rebind_plc(&mut self, plc: Option<&Group>) {
        self.conditions.rebind_plc(plc);
    }
}

#[derive(Clone)]
struct Rule {
    config: Value,
    keys: Vec<usize>,
}

#[derive(Clone, Default)]
struct Conditions {
    observer: Observer,
    rules: Vec<Rule>,
    slots: Vec<Slot>,
}

#[derive(Clone)]
struct Slot {
    name: String,
    reader: Option<BoundWatch>,
    value: Value,
}

pub(super) fn write(observer: &mut Observer, i: usize, value: &Value) {
    match value {
        Value::Bool(b) => observer.write(i, 1, u8::from(*b) as f64),
        Value::Number(n) => observer.write(i, 2, n.as_f64().unwrap_or(0.)),
        Value::String(s) => observer.write_str(i, s),
        _ => observer.write(i, 0, 0.),
    }
}

struct Bindings<'a> {
    group: Option<&'a Group>,
    index: HashMap<String, usize>,
    slots: Vec<Slot>,
}

impl Bindings<'_> {
    fn key(&mut self, name: &Value, rule: &mut Rule) -> Result<usize, String> {
        let key = name.as_str().ok_or("missing condition key")?;
        let index = *self.index.entry(key.to_owned()).or_insert_with(|| {
            let i = self.slots.len();
            let reader = self.group.and_then(|g| g.bind_watch(key));
            self.slots.push(Slot {
                name: key.to_owned(),
                reader,
                value: Value::Null,
            });
            i
        });
        if !rule.keys.contains(&index) {
            rule.keys.push(index);
        }
        Ok(index)
    }

    fn predicate(
        &mut self,
        node: &Value,
        observer: &mut Observer,
        rule: &mut Rule,
    ) -> Result<(), String> {
        let op = node["op"].as_str().ok_or("missing condition operator")?;
        match op {
            "key" => observer.instruction(0, self.key(&node["key"], rule)?),
            "literal" => {
                observer.instruction(0, self.slots.len());
                self.slots.push(Slot {
                    name: String::new(),
                    reader: None,
                    value: node["value"].clone(),
                });
            }
            "NOT" => {
                self.predicate(&node["arg"], observer, rule)?;
                observer.instruction(1, 0);
            }
            _ => {
                let code = ["=", "<>", ">", "<", ">=", "<=", "AND", "OR", "XOR"]
                    .iter()
                    .position(|&s| s == op)
                    .ok_or("invalid condition operator")?;
                self.predicate(&node["left"], observer, rule)?;
                self.predicate(&node["right"], observer, rule)?;
                observer.instruction(code as u32 + 2, 0);
            }
        }
        Ok(())
    }
}

impl Conditions {
    fn configure(&mut self, group: Option<&Group>, config: &Value) -> Result<(), String> {
        let mut active = serde_json::Map::new();
        for rule in config
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| r["disabled"] != true)
        {
            let id = rule["id"].as_str().ok_or("missing condition id")?;
            active.insert(id.to_owned(), rule.clone());
        }
        let previous: HashMap<_, _> = self
            .rules
            .iter()
            .enumerate()
            .map(|(i, r)| (r.config["id"].as_str().unwrap(), i))
            .collect();
        let mut bindings = Bindings {
            group,
            index: HashMap::new(),
            slots: Vec::new(),
        };
        let mut rules = Vec::new();
        let o = &mut self.observer;
        o.begin_rules();
        for (id, row) in active {
            let mut rule = Rule {
                config: row.clone(),
                keys: Vec::new(),
            };
            let test = &row["test"];
            let kind = match test["type"].as_str() {
                Some("time") => 0,
                Some("expression") => 1,
                Some("change") => 2,
                Some("rise") => 3,
                Some("fall") => 4,
                _ => return Err("unrecognized breakpoint test".into()),
            };
            let slot = if kind < 2 {
                0
            } else {
                bindings.key(&test["key"], &mut rule)?
            };
            o.add_rule(
                previous.get(id.as_str()).copied().unwrap_or(usize::MAX),
                kind,
                slot,
                test["seconds"].as_f64().unwrap_or(0.),
                row["hold"].as_f64().unwrap_or(0.),
                row["logOnly"] == true,
                row["once"] == true,
            );
            if kind == 1 {
                bindings.predicate(&test["predicate"], o, &mut rule)?;
            }
            rules.push(rule);
        }
        self.rules = rules;
        self.slots = bindings.slots;
        o.init(self.slots.len());
        for (i, slot) in self.slots.iter().enumerate() {
            write(o, i, &slot.value);
        }
        Ok(())
    }

    fn rebind_plc(&mut self, plc: Option<&Group>) {
        for slot in &mut self.slots {
            slot.reader = plc.and_then(|g| g.bind_watch(&slot.name));
        }
    }

    fn check(&mut self, group: Option<&Group>, t: f64, logs: &mut Vec<Value>) -> Option<Value> {
        if self.rules.is_empty() {
            return None;
        }
        let o = &mut self.observer;
        for (i, slot) in self.slots.iter_mut().enumerate() {
            if let (Some(group), Some(reader)) = (group, &slot.reader) {
                group.read_watch_into(reader, &mut slot.value);
                write(o, i, &slot.value);
            }
        }
        let mut pause = None;
        for i in 0..o.monitor(t) {
            let r = &self.rules[o.hit_rule(i)];
            let mut hit = json!({"kind":"condition","rule":r.config,"t":o.hit_time(i)});
            if r.config["test"].get("key").is_some() {
                let n = o.before_value(i);
                hit["before"] = match o.before_kind(i) {
                    1 => (n != 0.).into(),
                    2 => n.into(),
                    3 => {
                        let mut units = vec![0; n as usize];
                        o.read_text(i, &mut units);
                        String::from_utf16_lossy(&units).into()
                    }
                    _ => Value::Null,
                };
                hit["after"] = self.slots[r.keys[0]].value.clone();
            } else {
                hit["values"] = Value::Array(
                    r.keys
                        .iter()
                        .map(|&key| &self.slots[key])
                        .filter(|s| !s.value.is_null())
                        .map(|s| json!([s.name, s.value]))
                        .collect(),
                );
            }
            if r.config["logOnly"] == true {
                logs.push(json!({"hit":hit,"time":t}));
            } else {
                pause = Some(hit);
            }
        }
        pause
    }
}

impl World {
    pub fn configure_breakpoints(&mut self, config: &Value) -> Result<(), String> {
        self.watch_zones(&config["zones"])?;
        self.monitors.events.configure(config)?;
        self.monitors
            .conditions
            .configure(self.plc.as_ref(), &config["conditions"])
    }

    pub fn check_breakpoints(&mut self) -> Option<Value> {
        let t = self.steps as f64 / self.hz as f64;
        let zone = self.check_zones();
        let event = self.monitors.event_hit.take();
        self.monitors
            .conditions
            .check(self.plc.as_ref(), t, &mut self.monitors.logs)
            .or(event)
            .or(zone)
    }

    pub fn drain_logged_hits(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.monitors.logs)
    }
}
