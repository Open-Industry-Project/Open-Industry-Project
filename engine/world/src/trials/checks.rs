//! Bind only the part and PLC names used by assertions. A scan updates
//! its own slots and leaves world probes at the previous completed pose.
use super::probes::{Layout, Probe};
use super::{Jam, cargo::Cargo, faults, trace::Trace};
use crate::{Tags, World, breakpoints, bus::Physical, plc::BoundWatch};
use oip_observations::Observer;
use serde_json::{Value, json};
use std::collections::HashMap;

type FrameSlot = (usize, usize);

/// Physical tags can first appear on detection. Resolve them together
/// on a change of membership, retaining last-writer order across parts.
struct FrameIndex<'a> {
    world: &'a World,
    slots: Option<HashMap<&'a str, FrameSlot>>,
}

impl<'a> FrameIndex<'a> {
    fn new(world: &'a World, requests: usize) -> Self {
        let parts = &world.parts;
        // A single wide panel already has an index. Build a shared index
        // only when walking the placements per request would cost more.
        let slots = (requests > 1
            && parts.len() > 1
            && requests.saturating_mul(parts.len())
                > parts.iter().map(|p| p.frame.tags.len()).sum::<usize>())
        .then(|| {
            parts
                .iter()
                .enumerate()
                .flat_map(|(i, p)| {
                    p.frame
                        .tags
                        .keys()
                        .enumerate()
                        .map(move |(slot, key)| (key.as_str(), (i, slot)))
                })
                .collect()
        });
        Self { world, slots }
    }

    fn slot(&self, name: &str) -> Option<FrameSlot> {
        if let Some(slots) = &self.slots {
            return slots.get(name).copied();
        }
        self.world
            .parts
            .iter()
            .enumerate()
            .rev()
            .find_map(|(i, p)| p.frame.tags.get_index_of(name).map(|slot| (i, slot)))
    }
}

pub(super) enum Source {
    Tag {
        name: String,
        pin: Physical,
        frame: Option<FrameSlot>,
        overlay: Option<Value>,
        held: Value,
        watch: Option<BoundWatch>,
    },
    Probe(Probe),
    Literal,
}
pub(super) struct Checks {
    observer: Observer,
    sources: Vec<Source>,
    current: Vec<Value>,
    evidence: Vec<[Value; 2]>,
    layout: Layout,
    tag_revision: Option<u64>,
    trace: Option<Trace>,
    cargo: Option<Cargo>,
}

fn source(world: &World, spec: &Value) -> Result<(Source, Value), String> {
    Ok(if let Some(name) = spec["tag"].as_str() {
        (Source::tag(world, name, None), Value::Null)
    } else if let Some(probe) = spec.get("probe") {
        (Source::Probe(Probe::bind(probe)?), Value::Null)
    } else if let Some(text) = spec["text"].as_str() {
        (Source::Literal, text.into())
    } else if spec.is_boolean()
        || spec.is_number()
        || spec.as_str().is_some_and(|s| s.parse::<i128>().is_ok())
    {
        (Source::Literal, spec.clone())
    } else {
        return Err(format!("unsupported check operand {spec}"));
    })
}

impl Source {
    pub(super) fn tag(world: &World, name: &str, overlay: Option<Value>) -> Self {
        Self::Tag {
            name: name.into(),
            pin: Physical::Open,
            frame: None,
            overlay,
            held: Value::Null,
            watch: world.plc.as_ref().and_then(|plc| plc.bind_watch(name)),
        }
    }

    fn bind_frame(&mut self, index: &FrameIndex<'_>) {
        if let Self::Tag {
            name,
            pin,
            frame,
            watch,
            ..
        } = self
        {
            *pin = index.world.bus.physical(name);
            *frame = if watch.is_none() || index.world.scans() == 0 {
                index.slot(name)
            } else {
                None
            };
        }
    }

    fn read_into(&mut self, world: &World, first: bool, layout: &mut Layout, dst: &mut Value) {
        match self {
            Source::Literal => unreachable!(),
            Source::Probe(probe) => *dst = probe.read(world, layout),
            Source::Tag {
                pin,
                frame,
                held,
                watch,
                overlay,
                ..
            } => {
                // Before scan one, a physical input takes priority over
                // the controller initializer. After it, read the PLC cell.
                if first || watch.is_none() {
                    match *pin {
                        Physical::Scalar(i) if world.bus.samples[i].kind != 0 => {
                            *held = world.bus.samples[i].json();
                        }
                        Physical::Text(i) => {
                            if let Some(v) = world.bus.text(i) {
                                copy_sample(held, &v);
                            }
                        }
                        _ => {
                            if let Some((part, slot)) = *frame {
                                let (_, v) = world.parts[part].frame.tags.get_index(slot).unwrap();
                                copy_sample(held, v);
                            }
                        }
                    }
                }
                if let Some(value) = overlay {
                    copy_sample(dst, value)
                } else if first && !held.is_null() {
                    copy_sample(dst, held)
                } else if let (Some(plc), Some(reader)) = (&world.plc, watch) {
                    plc.read_watch_into(reader, dst)
                } else {
                    copy_sample(dst, held)
                }
            }
        }
    }
}

fn copy_sample(dst: &mut Value, value: &Value) {
    if let (Value::String(to), Value::String(from)) = (&mut *dst, value) {
        to.clone_from(from);
    } else {
        *dst = value.clone();
    }
}

impl World {
    /// Resolve only requested names, with the same scan boundary as test assertions.
    pub fn read_tags(&self, names: &[&str]) -> Tags {
        let mut values = Tags::new();
        let mut layout = Layout::default();
        let first = self.scans() == 0;
        let index = FrameIndex::new(self, names.len());
        for name in names {
            let mut tag = Source::tag(self, name, self.inputs.get(*name).cloned());
            tag.bind_frame(&index);
            let mut value = Value::Null;
            tag.read_into(self, first, &mut layout, &mut value);
            if !value.is_null() {
                values.insert((*name).into(), value);
            }
        }
        values
    }
}

impl Checks {
    pub(super) fn bind(
        world: &mut World,
        checks: &[Value],
        duration: f64,
        spec: &Value,
        request: &Value,
    ) -> Result<Self, String> {
        let mut observer = Observer::default();
        observer.init(checks.len() * 2);
        let mut sources = Vec::new();
        let mut current = Vec::new();
        for (i, c) in checks.iter().enumerate() {
            let mode = ["at", "always", "eventually", "lasts", "every"]
                .iter()
                .position(|k| c.get(*k).is_some())
                .ok_or("missing timing mode")?;
            let range = c["min"].is_number() && c["max"].is_number();
            let predicates = ["equals", "notEquals", "min", "max", "near"];
            let op = predicates
                .iter()
                .position(|k| c.get(*k).is_some())
                .ok_or("missing check predicate")?;
            let right = &c[predicates[op]];
            for v in [c, right] {
                let (src, initial) = source(world, v)?;
                sources.push(src);
                current.push(initial);
            }
            let tags = u32::from(c["tag"].is_string()) + 2 * u32::from(right["tag"].is_string());
            let from = c["at"]
                .as_f64()
                .or_else(|| c["from"].as_f64())
                .unwrap_or_default();
            let to = c["at"]
                .as_f64()
                .or_else(|| c["until"].as_f64())
                .unwrap_or_else(|| {
                    if mode == 2 {
                        c["within"].as_f64().unwrap_or(duration)
                    } else {
                        f64::INFINITY
                    }
                });
            let bounds = &c[if mode == 3 { "lasts" } else { "every" }];
            observer.check(
                mode as u32,
                if range { 5 } else { op as u32 },
                2 * i,
                2 * i + 1,
                tags,
                c["max"].as_f64().unwrap_or_default(),
                c["tolerance"].as_f64().unwrap_or_default(),
                from,
                to,
                bounds["min"].as_f64().unwrap_or_default(),
                bounds["max"].as_f64().unwrap_or(f64::INFINITY),
            );
        }
        let trace = Trace::bind(request, spec, world, &mut sources)?;
        let cargo = Cargo::bind(request)?;
        // With a full trace only the checked tags are watched between steps.
        let scan_slots = if trace.as_ref().is_some_and(|t| t.all) {
            current.len()
        } else {
            sources.len()
        };
        current.resize(sources.len(), Value::Null);
        if let Some(plc) = &mut world.plc {
            plc.observe_trial(
                sources[..scan_slots]
                    .iter()
                    .enumerate()
                    .filter_map(|(slot, s)| match s {
                        Source::Tag {
                            watch: Some(watch), ..
                        } => Some((slot, watch)),
                        _ => None,
                    }),
            );
        }
        Ok(Self {
            observer,
            sources,
            current,
            layout: Layout::default(),
            tag_revision: None,
            trace,
            cargo,
            evidence: vec![[Value::Null, Value::Null]; checks.len()],
        })
    }

    fn sample(&mut self, time: f64) {
        if let Some(trace) = &mut self.trace {
            trace.sample(time, &self.current);
        }
        for (slot, v) in self.current[..self.evidence.len() * 2].iter().enumerate() {
            breakpoints::write(&mut self.observer, slot, v);
        }
        for k in 0..self.observer.sample(time) {
            let i = self.observer.evidence(k);
            self.evidence[i] = [self.current[2 * i].clone(), self.current[2 * i + 1].clone()];
        }
    }

    /// Faults and test inputs change only at scheduled transitions.
    pub(super) fn overlay(&mut self, inputs: &Tags) {
        for src in &mut self.sources {
            if let Source::Tag { name, overlay, .. } = src {
                *overlay = inputs.get(name.as_str()).cloned();
            }
        }
    }

    pub(super) fn step(&mut self, world: &mut World, bus: &faults::Bus, jams: &[Jam]) {
        if self.tag_revision != Some(world.bus.tag_revision) {
            self.tag_revision = Some(world.bus.tag_revision);
            if let Some(trace) = &mut self.trace {
                trace.discover(world, &mut self.sources, &mut self.current);
            }
            let index = FrameIndex::new(world, self.sources.len());
            for source in &mut self.sources {
                source.bind_frame(&index);
            }
        }
        if let Some(trace) = &mut self.trace {
            trace.prepare(bus, jams, &mut self.current);
        }
        if let Some(cargo) = &mut self.cargo {
            cargo.step(world, &mut self.layout);
        }
        let step = world.steps();
        let time = step as f64 / world.hz() as f64;
        if let Some(plc) = &mut world.plc {
            let scans = plc.trial_scans();
            if !self.observer.needs_names() && step > 1 {
                for (behind, row) in scans {
                    let mut changed = false;
                    for (i, v) in row {
                        let i = *i;
                        if let Source::Tag { overlay: None, .. } = &self.sources[i]
                            && self.current[i] != *v
                        {
                            std::mem::swap(&mut self.current[i], v);
                            changed = true;
                        }
                    }
                    if changed {
                        self.sample(time - behind);
                    }
                }
            }
        }
        let first = world.scans() == 0;
        for (slot, src) in self.sources.iter_mut().enumerate() {
            if !matches!(src, Source::Literal) {
                src.read_into(world, first, &mut self.layout, &mut self.current[slot]);
            }
        }
        self.sample(time);
    }

    pub(super) fn observations(&mut self, result: &mut Value) {
        if let Some(trace) = self.trace.take() {
            result["traces"] = trace.finish();
        }
        if let Some(cargo) = self.cargo.take() {
            cargo.finish(result);
        }
    }

    pub(super) fn finish(
        self,
        world: &World,
        checks: &[Value],
        duration: f64,
    ) -> (Vec<Value>, Value) {
        let mut out = vec![0.; checks.len() * 11 + 2];
        self.observer.read_results(duration, &mut out);
        let results = checks
            .iter()
            .zip(out[2..].as_chunks::<11>().0)
            .enumerate()
            .map(|(i, (check, row))| {
                let code = row[0] as u32;
                let ok = matches!(code, 1 | 11);
                let detail = match code {
                    1 => "Check passed",
                    2 => "Source never appeared",
                    3 => "Right-hand operand never appeared",
                    4 => "Run ended before the requested instant",
                    5 => "Source missing at the requested instant",
                    6 => "Operand missing at the requested instant",
                    7 => "Predicate failed",
                    8 => "No matching samples in the window",
                    9 => "Stretch still open at the end",
                    10 => "Maximum duration exceeded",
                    11 => "Already true on the first sample",
                    _ => "Unknown verdict",
                };
                let mut result = json!({"check":check,"ok":ok,"detail":detail});
                if ok && check["eventually"] == true {
                    result["satisfiedAt"] = row[1].into();
                }
                if !ok && code > 4 {
                    result["failedAt"] = row[1].into();
                }
                if code == 11 {
                    result["warning"] = detail.into();
                }
                if !self.evidence[i][0].is_null() {
                    result["observed"] = self.evidence[i][0].clone();
                }
                result
            })
            .collect();
        // Send only the state needed to phrase the editor's verdict. Missing
        // names get a short list without materializing the PLC value table.
        let mut names = std::collections::BTreeSet::new();
        if out[2..]
            .as_chunks::<11>()
            .0
            .iter()
            .any(|r| matches!(r[0] as u32, 2 | 3))
        {
            names.extend(
                world
                    .frames()
                    .flat_map(|(_, f)| f.tags.keys().map(String::as_str)),
            );
            names.extend(world.inputs.keys().map(String::as_str));
            if let Some(plc) = &world.plc {
                names.extend(plc.listed_names());
            }
        }
        let more = names.len().saturating_sub(8);
        let tags: Vec<_> = names.into_iter().take(8).collect();
        let report = json!({"rows":out,"evidence":self.evidence,"tags":tags,"more":more});
        (results, report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trace_rebinds_after_a_same_length_replacement_and_keeps_writer_order() {
        let mut plan = crate::tests::factory();
        plan["parts"] = json!([{"id":"a", "kind":"passive"}, {"id":"b", "kind":"passive"}]);
        let mut world = World::from_plan(plan).unwrap();
        let bus = faults::Bus::bind(&Value::Null, &Value::Null, &[]).unwrap();
        let mut checks =
            Checks::bind(&mut world, &[], 1., &json!({}), &json!({"trace":"all"})).unwrap();
        world.parts[0].frame.tags.insert("Common".into(), 1.into());
        world.parts[1].frame.tags.insert("Common".into(), 2.into());
        world.parts[1].frame.tags.insert("Stable".into(), 3.into());
        world.step().unwrap();
        checks.step(&mut world, &bus, &[]);
        assert_eq!(world.read_tags(&["Common"])["Common"], 2);
        let tags = &mut world.parts[1].frame.tags;
        assert!(world.bus.remove_tag(tags, "Common"));
        tags.insert("Added".into(), 4.into());
        world.step().unwrap();
        checks.step(&mut world, &bus, &[]);
        let sample = world.read_tags(&["Added", "Common", "Missing", "Stable"]);
        assert_eq!(
            sample,
            serde_json::from_value::<Tags>(json!({"Common":1,"Stable":3,"Added":4})).unwrap()
        );
        let mut report = json!({});
        checks.observations(&mut report);
        let traces = &report["traces"][0];
        assert_eq!(traces[0], json!({"tag":"Added","start":4,"changes":[]}));
        assert_eq!(traces[1]["start"], 2);
        assert_eq!(traces[1]["changes"][0]["v"], 1);
        assert_eq!(traces[2], json!({"tag":"Stable","start":3,"changes":[]}));
    }
}
