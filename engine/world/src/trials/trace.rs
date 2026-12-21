//! A named trace samples the same prebound values as the assertions.
//! A full trace adds the other visible names at the physics boundary.
use super::{Jam, checks::Source, faults};
use crate::World;
use serde_json::{Value, json};
use std::collections::HashMap;

struct Track {
    slot: usize,
    previous: Value,
}
struct Row {
    start: Value,
    changes: Vec<Value>,
}
struct Window {
    from: f64,
    to: f64,
    rows: Vec<Option<Row>>,
}

pub(super) struct Trace {
    pub all: bool,
    tracks: HashMap<String, Track>,
    windows: Vec<Window>,
    faults: Vec<(bool, Option<usize>)>,
}

fn label(f: &Value) -> String {
    let kind = f["kind"].as_str().unwrap_or_default();
    if kind == "jam" {
        let point = |k: &str| {
            f["zone"][k]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_f64)
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        };
        return format!("jam([{}]..[{}])", point("min"), point("max"));
    }
    let part = f["part"].as_str().unwrap_or("all");
    if kind != "commsLoss"
        && let Some(param) = f["param"].as_str()
    {
        return format!("{kind}({part}.{param})");
    }
    format!("{kind}({part})")
}

impl Trace {
    pub fn bind(
        request: &Value,
        spec: &Value,
        world: &World,
        sources: &mut Vec<Source>,
    ) -> Result<Option<Self>, String> {
        let Some(selection) = request.get("trace") else {
            return Ok(None);
        };
        let all = selection == "all";
        let mut windows = Vec::new();
        if let Some(ranges) = request.get("windows") {
            for r in ranges.as_array().ok_or("expected trace windows")? {
                let from = r["from"].as_f64().ok_or("missing trace window start")?;
                let to = r["to"]
                    .as_f64()
                    .filter(|t| *t >= from)
                    .ok_or("invalid trace window end")?;
                windows.push(Window {
                    from,
                    to,
                    rows: Vec::new(),
                });
            }
        } else {
            windows.push(Window {
                from: 0.,
                to: f64::INFINITY,
                rows: Vec::new(),
            });
        }
        let mut trace = Self {
            all,
            tracks: HashMap::new(),
            windows,
            faults: Vec::new(),
        };
        let mut slots = HashMap::new();
        for (i, source) in sources.iter().enumerate() {
            if let Source::Tag { name, .. } = source {
                slots.insert(name.clone(), i);
            }
        }
        let mut ensure = |name: &str| {
            if name.starts_with('\0') || trace.tracks.contains_key(name) {
                return;
            }
            let slot = slots.get(name).copied().unwrap_or_else(|| {
                sources.push(Source::tag(world, name, None));
                sources.len() - 1
            });
            trace.tracks.insert(
                name.into(),
                Track {
                    slot,
                    previous: Value::Null,
                },
            );
        };
        if all {
            if let Some(plc) = &world.plc {
                plc.trial_names(&mut ensure);
            }
            for key in world.bus.sensor_names() {
                ensure(key);
            }
            for input in super::list(spec, "inputs")? {
                if let Some(key) = input["tag"].as_str() {
                    ensure(key);
                }
            }
            for fault in super::list(spec, "faults")? {
                if let Some(key) = fault["statusTag"].as_str() {
                    ensure(key);
                }
            }
        } else {
            for key in selection.as_array().ok_or("expected trace names")? {
                ensure(key.as_str().ok_or("invalid trace name")?);
            }
        }
        // Faults with a shared label are active if any of their rows is active.
        let mut labels = HashMap::new();
        for fault in super::list(spec, "faults")? {
            let name = label(fault);
            let slot = (all || trace.tracks.contains_key(&name)).then(|| {
                *labels.entry(name.clone()).or_insert_with(|| {
                    sources.push(Source::Literal);
                    let slot = sources.len() - 1;
                    trace.tracks.insert(
                        name,
                        Track {
                            slot,
                            previous: Value::Null,
                        },
                    );
                    slot
                })
            });
            trace.faults.push((fault["kind"] == "jam", slot));
        }
        Ok(Some(trace))
    }

    pub fn discover(&mut self, world: &World, sources: &mut Vec<Source>, current: &mut Vec<Value>) {
        if self.all {
            // A reader may publish a name only after its first detection.
            for name in world.frames().flat_map(|(_, frame)| frame.tags.keys()) {
                if name.starts_with('\0') || self.tracks.contains_key(name) {
                    continue;
                }
                let slot = sources.len();
                sources.push(Source::tag(world, name, world.inputs.get(name).cloned()));
                current.push(Value::Null);
                self.tracks.insert(
                    name.clone(),
                    Track {
                        slot,
                        previous: Value::Null,
                    },
                );
            }
        }
    }

    pub fn prepare(&self, bus: &faults::Bus, jams: &[Jam], current: &mut [Value]) {
        for (_, slot) in &self.faults {
            if let Some(i) = slot {
                current[*i] = false.into();
            }
        }
        let mut faults = bus.active();
        let mut jammed = jams.iter().map(|j| j.body.is_some());
        for (jam, slot) in &self.faults {
            let active = if *jam { jammed.next() } else { faults.next() };
            if let Some(i) = slot
                && active == Some(true)
            {
                current[*i] = true.into();
            }
        }
    }

    pub fn sample(&mut self, time: f64, values: &[Value]) {
        for track in self.tracks.values_mut() {
            let value = &values[track.slot];
            if value.is_null() {
                continue;
            }
            let first = track.previous.is_null();
            let changed = &track.previous != value
                && (!value.is_number() || track.previous.as_f64() != value.as_f64());
            for window in &mut self.windows {
                if time < window.from - 1e-9 || time > window.to + 1e-9 {
                    continue;
                }
                if track.slot >= window.rows.len() {
                    window.rows.resize_with(values.len(), || None);
                }
                let row = window.rows[track.slot].get_or_insert_with(|| Row {
                    start: if first {
                        value.clone()
                    } else {
                        track.previous.clone()
                    },
                    changes: Vec::new(),
                });
                if !first && changed {
                    row.changes.push(json!({"t":time, "v":value}));
                }
            }
            if changed {
                track.previous.clone_from(value);
            }
        }
    }

    pub fn finish(self) -> Value {
        let mut tracks = self.tracks.into_iter().collect::<Vec<_>>();
        tracks.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        Value::Array(
            self.windows
                .into_iter()
                .map(|mut window| {
                    Value::Array(
                        tracks
                            .iter()
                            .filter_map(|(name, track)| {
                                let row = window.rows.get_mut(track.slot)?.take()?;
                                let mut item = json!({"tag":name,"start":row.start});
                                item["changes"] = Value::Array(row.changes);
                                Some(item)
                            })
                            .collect(),
                    )
                })
                .collect(),
        )
    }
}
