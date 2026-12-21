//! Fixed-step instances have no publication clock. A saved branch retains
//! the input prefix and verifies both digests when rebuilding the solver.
use crate::{
    Factory, Plc, World,
    plc::ControllerImage,
    presentation::ReviewMotion,
    session::{CAPTURE_LIMIT, record_checkpoint, snapshot},
};
use oip_recording::inputs::Log;
mod playback;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) struct Prepared {
    cfg: Factory,
    images: Vec<ControllerImage>,
}

impl Prepared {
    pub(crate) fn decode(plan: &Value) -> Result<Self, String> {
        let mut cfg = Factory::deserialize(plan).map_err(|e| format!("invalid world: {e}"))?;
        crate::scene::resolve_controller(&mut cfg.plc)?;
        let images = if cfg.plc.is_null() {
            Vec::new()
        } else {
            Plc::compile(&cfg.plc)?
        };
        Ok(Self { cfg, images })
    }

    pub(crate) fn controller(&self) -> &Value {
        &self.cfg.plc
    }

    pub(crate) fn world(&self, period: Option<f64>) -> Result<World, String> {
        // A test's scan period changes the scheduler only.
        let mut overrides;
        let mut plc = self.controller();
        if let Some(seconds) = period
            && plc.is_object()
        {
            if plc["members"].is_array() {
                return Err("scanMs override requires a single controller".into());
            }
            overrides = plc.clone();
            overrides["periodSec"] = seconds.into();
            plc = &overrides;
        }
        World::instantiate(&self.cfg, plc, Some(&self.images))
    }
}

/// Only the plan and an immutable input prefix may be shared across runs.
pub struct Instance {
    plan: Arc<Prepared>,
    world: World,
    inputs: Arc<Vec<Value>>,
    history: Log,
    motion: Option<ReviewMotion>,
    failed: bool,
}

pub struct Checkpoint {
    plan: Arc<Prepared>,
    inputs: Arc<Vec<Value>>,
    capture: bool,
    step: u64,
    check: (i32, Option<i32>),
}

impl Instance {
    pub(crate) fn new(plan: Arc<Prepared>, capture: bool) -> Result<Self, String> {
        Ok(Self {
            world: plan.world(None)?,
            plan,
            inputs: Arc::default(),
            history: Log::default(),
            motion: capture.then(ReviewMotion::default),
            failed: false,
        })
    }

    /// Borrow motion rows or part frames without serializing the world.
    pub fn world(&self) -> &World {
        &self.world
    }

    fn ready(&self) -> Result<(), String> {
        if self.failed {
            return Err("Instance failed. Start a new run or restore a checkpoint.".into());
        }
        Ok(())
    }

    pub fn step(&mut self, steps: u64) -> Result<(), String> {
        self.ready()?;
        if steps == 0 || self.world.steps().saturating_add(steps) > 9_007_199_254_740_991 {
            return Err("Expected a positive step count within range".into());
        }
        self.failed = true;
        for _ in 0..steps {
            let step = self.world.steps() + 1;
            self.world.step().map_err(|e| format!("step {step}: {e}"))?;
            if self.world.guided_exit() {
                return Err(format!(
                    "step {step} requires a transfer to general contact physics"
                ));
            }
            if let Some(motion) = &mut self.motion {
                motion.track(&self.world);
                if !record_checkpoint(&self.world, &mut self.history)? {
                    return Err("Instance recording is full".into());
                }
            }
        }
        self.failed = false;
        Ok(())
    }

    fn apply(&mut self, input: &Value) -> Result<(), String> {
        match input["type"].as_str() {
            Some("reloadPackage") => {
                if self.world.reload_package(&input["pkg"])? {
                    Ok(())
                } else {
                    Err("Package change requires a different host".into())
                }
            }
            Some("rebindProgram") => {
                // A queued editor edit can outlive a controller. A fixed run
                // must reject the same request before settling a pending scan.
                let plc = self.world.plc.as_ref().ok_or("No attached PLC")?;
                let controller = match input.get("controller") {
                    None => None,
                    Some(value) => Some(value.as_str().ok_or("Invalid controller name")?),
                };
                if !plc.can_select_ports(controller) {
                    return Err("Unknown controller or fixed machine wiring".into());
                }
                // A rejected binding leaves the pending image in place.
                // A failed scan while committing it invalidates this branch.
                self.failed = true;
                let changed = self.world.control(input)?;
                self.failed = false;
                changed
                    .then_some(())
                    .ok_or_else(|| "Incompatible PLC port selection".into())
            }
            Some("fieldInput") => self.world.input(
                input["name"].as_str().ok_or("Missing PLC input name")?,
                input["value"].clone(),
            ),
            Some(
                "setForces" | "forceTag" | "writePlcVars" | "setScanPeriod" | "controlMachinePlc",
            ) => {
                let plc = self.world.plc.as_ref().ok_or("No attached PLC")?;
                if input["type"] == "setScanPeriod" {
                    if !plc.has_project_program() {
                        return Err("No project PLC program".into());
                    }
                    if !input["periodSec"].as_f64().is_some_and(|v| v > 0.) {
                        return Err("Invalid PLC period".into());
                    }
                }
                // A rejected write can follow a completed scan or another write.
                self.failed = true;
                self.world.plc_command(input)?;
                self.failed = false;
                Ok(())
            }
            Some(
                "usePart" | "dispense" | "setTags" | "setDrivenTags" | "moveBody" | "freezeBody",
            ) if self.world.control(input)? => Ok(()),
            _ => Err("Unsupported project input".into()),
        }
    }

    fn submit(&mut self, input: &Value) -> Result<(), String> {
        self.ready()?;
        let bytes = crate::input_bytes(input);
        if !self.history.fits(bytes, CAPTURE_LIMIT) {
            return Err("Instance input history is full".into());
        }
        self.apply(input)?;
        self.history.commit(self.world.steps() as f64, bytes, 0);
        Ok(())
    }

    /// Apply immediately at the current step boundary, in submission order.
    pub fn input(&mut self, input: Value) -> Result<(), String> {
        self.submit(&input)?;
        let mut entry = json!({"step":self.world.steps()});
        entry["input"] = input;
        Arc::make_mut(&mut self.inputs).push(entry);
        Ok(())
    }

    pub fn inspect(&self, tags: &[&str]) -> Result<Value, String> {
        self.ready()?;
        let (digest, plc) = self.world.hashes()?;
        Ok(json!({
            "step": self.world.steps(), "hz": self.world.hz(), "scans": self.world.scans(),
            "worldHash": digest, "plcHash": plc, "tags": self.world.read_tags(tags)
        }))
    }

    fn capture(&self) -> Result<&ReviewMotion, String> {
        self.ready()?;
        self.motion
            .as_ref()
            .ok_or_else(|| "Start a recorded instance to capture frames or export history".into())
    }

    pub fn frame(&self) -> Result<(Value, Vec<f32>), String> {
        Ok(self.capture()?.frame(&self.world))
    }

    pub fn recording(&self) -> Result<Value, String> {
        self.capture()?;
        let (mut log, plc) = snapshot(&self.world, &self.history, &self.inputs)?;
        log["hz"] = self.world.hz().into();
        log["finalPlc"] = plc;
        Ok(log)
    }

    pub fn checkpoint(&self) -> Result<Checkpoint, String> {
        self.ready()?;
        Ok(Checkpoint {
            plan: Arc::clone(&self.plan),
            inputs: Arc::clone(&self.inputs),
            capture: self.motion.is_some(),
            step: self.world.steps(),
            check: self.world.hashes()?,
        })
    }
}

impl Checkpoint {
    pub fn step(&self) -> u64 {
        self.step
    }

    pub fn restore(&self) -> Result<Instance, String> {
        let run = Instance::new(Arc::clone(&self.plan), self.capture)?;
        run.rebuild(Arc::clone(&self.inputs), &[], self.step, self.check)
    }
}
