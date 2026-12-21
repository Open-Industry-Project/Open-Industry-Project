//! Handles are local to one Wasm module. Retired ids never refer to a new run.
use super::{Browser, Output};
use crate::{Checkpoint, Instance, ProjectPlan};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Instances {
    next: u32,
    runs: HashMap<u32, Instance>,
    saved: HashMap<u32, Checkpoint>,
    poses: Vec<u32>,
}

impl Instances {
    pub(super) fn ensure_idle(&self) -> Result<(), String> {
        if self.runs.is_empty() && self.saved.is_empty() {
            Ok(())
        } else {
            Err("Dispose active project instances and checkpoints first".into())
        }
    }

    fn id(&mut self) -> Result<u32, String> {
        self.next = self.next.checked_add(1).ok_or("Project handle limit")?;
        Ok(self.next)
    }

    pub(super) fn step(&mut self, id: u32, count: f64) -> Result<(), String> {
        if !(1.0..=9_007_199_254_740_991.0).contains(&count) || count.fract() != 0. {
            return Err("Expected a positive integer step count".into());
        }
        self.runs
            .get_mut(&id)
            .ok_or("Unknown project instance")?
            .step(count as u64)
    }

    /// A single aligned allocation holds count, ids and seven floats per
    /// body. The caller copies this borrowed image before the next command.
    pub(super) fn motion(&mut self, id: u32) -> Result<*const u32, String> {
        let world = self
            .runs
            .get(&id)
            .ok_or("Unknown project instance")?
            .world();
        let count = world.products();
        if count > (super::MAX_BYTES - 4) / 32 {
            return Err("Motion image exceeds the transport limit".into());
        }
        self.poses.resize(1 + count * 8, 0);
        self.poses[0] = count as u32;
        let (ids, poses) = self.poses[1..].split_at_mut(count);
        let rows = bytemuck::cast_slice_mut::<u32, [f32; 7]>(poses);
        for ((key, pose), (id, sample)) in ids.iter_mut().zip(rows).zip(world.motion()) {
            *key = id;
            *pose = *sample;
        }
        Ok(self.poses.as_ptr())
    }

    pub(super) fn command(&mut self, plan: &ProjectPlan, mut msg: Value) -> Result<(), String> {
        let op = msg["op"].as_str().ok_or("Missing instance operation")?;
        let mut reply = json!({"type":"instance"});
        let id = msg["id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .unwrap_or(0);
        match op {
            "start" | "restore" | "replay" => {
                let run = match op {
                    "restore" => self.saved.get(&id).ok_or("Unknown checkpoint")?.restore()?,
                    "replay" => plan.replay(msg["log"].take())?,
                    _ if msg["recordInputs"] == true => plan.start_recorded()?,
                    _ => plan.start()?,
                };
                let id = self.id()?;
                self.runs.insert(id, run);
                reply["id"] = id.into();
            }
            "dispose" => {
                if self.runs.remove(&id).is_none() && self.saved.remove(&id).is_none() {
                    return Err("Unknown project handle".into());
                }
            }
            _ => {
                let run = self.runs.get_mut(&id).ok_or("Unknown project instance")?;
                match op {
                    "input" => run.input(msg["input"].take())?,
                    "restoreStep" => {
                        let step = msg["step"].as_u64().ok_or("Expected a step number")?;
                        let earlier = run.restore(step)?;
                        let id = self.id()?;
                        self.runs.insert(id, earlier);
                        reply["id"] = id.into();
                    }
                    "recording" => reply["log"] = run.recording()?,
                    "frame" => {
                        let (frame, poses) = run.frame()?;
                        reply["frame"] = frame;
                        return Browser::send(&reply, &poses, &[]);
                    }
                    "metrics" => {
                        let world = run.world();
                        let (physics, plc) = world.timings();
                        // Timing and work counters stay out of deterministic inspections.
                        reply["metrics"] = json!({
                            "step":world.steps(), "scans":world.scans(), "products":world.products(),
                            "physicsMs":physics.as_secs_f64()*1000., "plcMs":plc.as_secs_f64()*1000.
                        });
                        if let Some(contact) = &world.contact {
                            use oip_contact::bridge;
                            reply["metrics"]["solver"] = bridge::work_counts(contact.0).into();
                            reply["metrics"]["transported"] = bridge::transported(contact.0).into();
                        }
                    }
                    "inspect" => {
                        let tags = Vec::<&str>::deserialize(&msg["tags"])
                            .map_err(|_| "Expected tag names")?;
                        reply["state"] = run.inspect(&tags)?;
                    }
                    "checkpoint" => {
                        let saved = run.checkpoint()?;
                        let id = self.id()?;
                        reply["id"] = id.into();
                        reply["step"] = saved.step().into();
                        reply["method"] = if saved.copied() { "copy" } else { "replay" }.into();
                        self.saved.insert(id, saved);
                    }
                    _ => return Err("Unknown instance operation".into()),
                }
            }
        }
        Browser::post(reply)
    }
}
