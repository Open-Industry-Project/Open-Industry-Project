//! Replay uses a private solver. Stop at the check following the requested
//! sample. A failed check never exposes unverified poses to the editor.
mod analysis;
use crate::{SceneEdits, World, presentation::ReviewMotion, scene::compile_review_scene};
use analysis::Analysis;
use oip_recording::plan::{Advance, Host, Outcome, Plan, Position, ScanCheck};
use serde_json::{Value, json};
use std::sync::Arc;

fn initial_program(inputs: &[Value]) -> Option<&Value> {
    inputs
        .iter()
        .take_while(|row| row["step"] == 0 && row["input"]["type"] != "stopProgram")
        .map(|row| &row["input"])
        .find(|input| input["type"] == "runProgram")
}

struct Cursor {
    world: World,
    initial_controller: Option<Arc<Value>>,
    edits: Option<SceneEdits>,
    inputs: Vec<Value>,
    motion: ReviewMotion,
    sample: Option<(Value, Vec<f32>)>,
    failed: bool,
    hash: Option<i32>,
}

impl Cursor {
    fn apply(&mut self, i: usize, scene: &Value, catalog: &[u8]) -> Result<bool, String> {
        let input = &self.inputs[i]["input"];
        let op = input["type"].as_str().unwrap_or("");
        if self.world.inactive_plc_input(op, false) {
            return Ok(true);
        }
        match op {
            "runProgram" => {
                if let Some(config) = self.initial_controller.take() {
                    self.world
                        .attach_bound_program(&config, scene, catalog, &mut self.edits)
                } else {
                    self.world
                        .attach_program_scene(input, None, scene, catalog, &mut self.edits)
                }
            }
            "reloadPackage" => self.world.reload_package(&input["pkg"]),
            "stopProgram" => {
                self.world.stop_program();
                Ok(true)
            }
            "applyProgram" => self.world.apply_program(
                input["source"].as_str().ok_or("Missing PLC source")?,
                input["warm"] == true,
            ),
            "setForces" | "forceTag" | "writePlcVars" | "setScanPeriod" | "controlMachinePlc" => {
                self.world.plc_command(input).map(|_| true)
            }
            "update" | "updatePatch" => {
                if let Some(edits) = &mut self.edits {
                    edits.apply(&mut self.world, input, catalog)
                } else {
                    self.edits = self.world.apply_guided_edit(scene, input, catalog)?;
                    Ok(self.edits.is_some())
                }
            }
            _ => self
                .world
                .control_scene(input, scene, catalog, &mut self.edits),
        }
    }
    fn capture(&mut self, variables: &[String]) -> Result<(), String> {
        // Verification can advance beyond this step. Read unlisted cells here.
        let (mut sample, poses) = self.motion.sample(&self.world, variables);
        sample["checkpoint"] = self.world.checkpoint()?;
        self.sample = Some((sample, poses));
        Ok(())
    }
}

struct Playback<'a> {
    cursor: &'a mut Cursor,
    scene: &'a Value,
    catalog: &'a [u8],
    variables: &'a [String],
    analysis: Option<&'a mut Analysis>,
}

impl Host for Playback<'_> {
    fn input(&mut self, i: usize) {
        self.cursor.hash = None;
        if !self.cursor.failed
            && !self
                .cursor
                .apply(i, self.scene, self.catalog)
                .unwrap_or(false)
        {
            self.cursor.failed = true;
        }
    }
    fn tick(&mut self, check: Option<ScanCheck>) -> Advance {
        self.cursor.hash = None;
        if self.cursor.failed
            || self
                .cursor
                .world
                .step_scene(self.scene, self.catalog, &mut self.cursor.edits)
                .is_err()
            || self.cursor.world.guided_exit()
        {
            self.cursor.failed = true;
            return Advance::Rejected;
        }
        if self.analysis.is_none() {
            self.cursor.motion.track(&self.cursor.world);
        }
        if let Some(check) = check {
            let Ok((digest, plc)) = self.cursor.world.hashes() else {
                self.cursor.failed = true;
                return Advance::Rejected;
            };
            self.cursor.hash = Some(digest);
            check.verify(plc.map(f64::from))
        } else {
            Advance::Matched
        }
    }
    fn world_hash(&mut self) -> f64 {
        if let Some(hash) = self.cursor.hash.take() {
            return f64::from(hash);
        }
        match self.cursor.world.hashes() {
            Ok((hash, _)) => f64::from(hash),
            Err(_) => {
                self.cursor.failed = true;
                f64::NAN
            }
        }
    }
    fn probe(&mut self, _: f64) {
        if let Some(analysis) = &mut self.analysis {
            analysis.sample(self.cursor, self.variables);
        } else if self.cursor.capture(self.variables).is_err() {
            self.cursor.failed = true
        }
    }
    fn checkpoint(&mut self, _: Position) {}
    fn difference(&mut self, step: f64, plc: bool) {
        if let Some(analysis) = &mut self.analysis {
            analysis.difference(step as u64, plc);
        } else {
            self.cursor.failed = true;
        }
    }
}

struct Branch {
    world: World,
    motion: ReviewMotion,
    variables: Vec<String>,
}

struct Recording {
    plan: Value,
    initial_controller: Option<Arc<Value>>,
    scene: Value,
    log: Value,
    cursor: Option<(Cursor, Position)>,
    verified: Option<(u64, f64, Option<f64>)>,
    branch: Option<Branch>,
}

impl Recording {
    fn fresh_cursor(&self, inputs: Vec<Value>) -> Result<Cursor, String> {
        let mut plan = self.plan.clone();
        let edits = SceneEdits::new(&mut plan, &self.scene);
        let world = World::from_plan(plan)?;
        if world.is_guided() != (self.log["physics"] == "industrial") {
            return Err("Different solver".into());
        }
        let mut motion = ReviewMotion::default();
        motion.track(&world);
        Ok(Cursor {
            initial_controller: self.initial_controller.clone(),
            world,
            edits,
            motion,
            inputs,
            sample: None,
            failed: false,
            hash: None,
        })
    }

    fn seek(
        &mut self,
        step: u64,
        catalog: &[u8],
        variables: &[String],
    ) -> Result<(Value, Vec<f32>), String> {
        let target = step as f64;
        let end = self.log["end"].as_f64().ok_or("Missing duration")?;
        if self
            .cursor
            .as_ref()
            .is_none_or(|(_, p)| p.step > target || p.step == end)
        {
            let inputs = self.log["inputs"]
                .as_array()
                .ok_or("Missing inputs")?
                .clone();
            let cursor = self.fresh_cursor(inputs)?;
            self.cursor = Some((
                cursor,
                Position {
                    step: 0.,
                    next: 0,
                    checked: 0,
                },
            ));
        }
        let (cursor, pos) = self.cursor.as_mut().unwrap();
        let mut checks = Vec::new();
        let mut stop = end;
        for c in self.log["checks"]
            .as_array()
            .ok_or("Missing checks")?
            .iter()
            .skip(pos.checked)
        {
            let t = c["step"].as_f64().ok_or("Missing step")?;
            checks.push([
                t,
                c["plc"].as_f64().unwrap_or(f64::NAN),
                c["world"].as_f64().ok_or("Missing hash")?,
            ]);
            if t >= target {
                stop = t;
                break;
            }
        }
        let inputs: Vec<_> = cursor
            .inputs
            .iter()
            .skip(pos.next)
            .map(|row| row["step"].as_f64().unwrap_or(f64::NAN))
            .take_while(|&step| step <= stop)
            .collect();
        let plan = Plan {
            inputs: &inputs,
            checks: &checks,
            probes: &[target],
            stop,
            end,
            final_world: self.log["finalWorld"]
                .as_f64()
                .ok_or("Missing final hash")?,
        };
        if !matches!(
            plan.run(
                &mut Playback {
                    cursor,
                    scene: &self.scene,
                    variables,
                    catalog,
                    analysis: None,
                },
                pos,
                false
            ),
            Outcome::Finished | Outcome::Stopped
        ) || cursor.failed
        {
            self.verified = None;
            return Err("Review requires the recording host".into());
        }
        let (sample, poses) = cursor
            .sample
            .take()
            .ok_or_else(|| "No review sample".to_owned())?;
        if let Some(w) = sample["checkpoint"]["world"].as_f64() {
            self.verified = Some((step, w, sample["checkpoint"]["plc"].as_f64()));
        }
        Ok((sample, poses))
    }

    fn branch_frame(&mut self, accepted: Option<bool>) -> Result<(Value, Vec<f32>), String> {
        let branch = self.branch.as_mut().ok_or("No active replay branch")?;
        let (mut header, poses) = branch.motion.sample(&branch.world, &branch.variables);
        header["type"] = "branchFrame".into();
        if let Some(ok) = accepted {
            header["accepted"] = ok.into();
        }
        Ok((header, poses))
    }

    fn branch_start(
        &mut self,
        step: u64,
        catalog: &[u8],
        variables: Vec<String>,
    ) -> Result<(Value, Vec<f32>), String> {
        let Some((vstep, vworld, vplc)) = self.verified else {
            return Err("Branch requires the currently verified replay step".into());
        };
        if vstep != step {
            return Err("Branch requires the currently verified replay step".into());
        }
        self.branch = None;
        let target = step as f64;
        let prefix_inputs: Vec<Value> = self.log["inputs"]
            .as_array()
            .ok_or("Missing inputs")?
            .iter()
            .filter(|row| row["step"].as_f64().is_some_and(|s| s < target))
            .cloned()
            .collect();
        let mut checks = Vec::new();
        for c in self.log["checks"].as_array().ok_or("Missing checks")? {
            let t = c["step"].as_f64().ok_or("Missing step")?;
            if t <= target {
                checks.push([
                    t,
                    c["plc"].as_f64().unwrap_or(f64::NAN),
                    c["world"].as_f64().ok_or("Missing hash")?,
                ]);
            }
        }
        let input_steps: Vec<f64> = prefix_inputs
            .iter()
            .map(|row| row["step"].as_f64().unwrap_or(f64::NAN))
            .collect();
        let mut cursor = self.fresh_cursor(prefix_inputs)?;
        let mut pos = Position {
            step: 0.,
            next: 0,
            checked: 0,
        };
        let plan = Plan {
            inputs: &input_steps,
            checks: &checks,
            probes: &[],
            stop: target,
            end: target,
            final_world: vworld,
        };
        if !matches!(
            plan.run(
                &mut Playback {
                    cursor: &mut cursor,
                    scene: &self.scene,
                    variables: &[],
                    catalog,
                    analysis: None,
                },
                &mut pos,
                false
            ),
            Outcome::Finished | Outcome::Stopped
        ) || cursor.failed
        {
            return Err("Branch differs from the verified replay step".into());
        }
        let check = cursor.world.checkpoint()?;
        if check["world"].as_f64() != Some(vworld) || check["plc"].as_f64() != vplc {
            return Err("Branch differs from the verified replay step".into());
        }
        self.branch = Some(Branch {
            world: cursor.world,
            motion: cursor.motion,
            variables,
        });
        self.branch_frame(None)
    }

    fn branch_advance(&mut self, steps: u64, catalog: &[u8]) -> Result<(Value, Vec<f32>), String> {
        let branch = self.branch.as_mut().ok_or("No active replay branch")?;
        if steps == 0 || steps > u64::from(branch.world.hz()) {
            return Err("Invalid branch step count".into());
        }
        for _ in 0..steps {
            branch.world.step_scene(&self.scene, catalog, &mut None)?;
            if branch.world.guided_exit() {
                self.branch = None;
                return Err("Guided branch requires contact host".into());
            }
            branch.motion.track(&branch.world);
        }
        self.branch_frame(None)
    }

    fn branch_source(&mut self, source: &str) -> Result<(Value, Vec<f32>), String> {
        let branch = self.branch.as_mut().ok_or("No active replay branch")?;
        let accepted = branch.world.apply_program(source, false)?;
        self.branch_frame(Some(accepted))
    }
}

struct Pending {
    analysis: Option<Analysis>,
    step: u64,
    scene: Value,
    log: Value,
    variables: Vec<String>,
}

/// One immutable recording per worker. The first request either provides a
/// plan, uses the catalog, or asks the sandbox to bind the saved definitions.
#[derive(Default)]
pub struct Review {
    pending: Option<Pending>,
    recording: Option<Recording>,
}

impl Review {
    pub fn command(&mut self, request: Value, catalog: &[u8]) -> (Value, Vec<f32>) {
        self.dispatch(request, catalog)
            .unwrap_or_else(|reason| (json!({"type":"unsupported", "reason":reason}), Vec::new()))
    }

    fn dispatch(
        &mut self,
        mut request: Value,
        catalog: &[u8],
    ) -> Result<(Value, Vec<f32>), String> {
        let variables = if request["variables"].is_null() {
            Vec::new()
        } else {
            serde_json::from_value(request["variables"].take())
                .map_err(|_| "Expected a list of PLC variable names")?
        };
        if let Some(recording) = self.recording.as_mut() {
            return match request["type"].as_str().unwrap_or("seek") {
                "seek" => recording.seek(
                    request["step"].as_u64().ok_or("Expected a replay step")?,
                    catalog,
                    &variables,
                ),
                "branchStart" => recording.branch_start(
                    request["step"].as_u64().ok_or("Expected a branch step")?,
                    catalog,
                    variables,
                ),
                "branchAdvance" => recording.branch_advance(
                    request["steps"].as_u64().ok_or("Expected branch steps")?,
                    catalog,
                ),
                "branchSource" => recording
                    .branch_source(request["source"].as_str().ok_or("Expected PLC source")?),
                other => Err(format!("Unsupported review command {other}")),
            };
        }
        let mut pending = if let Some(pending) = self.pending.take() {
            if request["type"] != "init" || !request["plan"].is_object() {
                return Err("Expected a bound review plan".into());
            }
            pending
        } else {
            if request["type"] != "review" {
                return Err("Missing review request".into());
            }
            let log = request["log"].take();
            let inputs = log["inputs"].as_array().ok_or("Missing commands")?;
            // Replay driven tags, external images and any replacements in
            // order. Only the initial controller belongs in the scene plan.
            let program = initial_program(inputs);
            // Saved recordings omit host port caches. Rebuild the initial
            // bindings from the recorded controllers before compiling the scene.
            if !request["plan"].is_object()
                && request["ports"].is_null()
                && let Some(program) = program
                && let Some(runs) = program["runs"].as_array()
                && let Ok(ports) = crate::scene::derive_ports(runs)
            {
                request["ports"] = ports.into();
            }
            request["commands"] = Value::Array(program.cloned().into_iter().collect());
            Pending {
                analysis: serde_json::from_value(request["analysis"].take())
                    .map_err(|_| "Invalid replay analysis request")?,
                step: request["step"].as_u64().ok_or("Expected a replay step")?,
                scene: request["scene"].take(),
                log,
                variables,
            }
        };
        let mut plan = if request["plan"].is_object() {
            request["plan"].take()
        } else {
            request["scene"] = pending.scene.take();
            let compiled = serde_json::from_slice(catalog)
                .map_err(|_| "Missing world catalog".to_string())
                .and_then(|factory| compile_review_scene(factory, &request, &pending.log));
            pending.scene = request["scene"].take();
            match compiled {
                Ok(plan) => plan,
                Err(reason) if request["rebind"] == true => {
                    self.pending = Some(pending);
                    return Ok((json!({"type":"needsPlan","reason":reason}), Vec::new()));
                }
                Err(reason) => return Err(reason),
            }
        };
        // A probe at zero precedes every input, including the first attachment.
        // Keep its binding until runProgram so a branch cut here starts without
        // a controller, driven signals or commands. A plan with no recorded
        // attachment owns its initial PLC directly.
        let initial_controller = if pending.log["inputs"]
            .as_array()
            .and_then(|rows| initial_program(rows))
            .is_some()
        {
            let mut config = plan["plc"].take();
            crate::scene::resolve_controller(&mut config)?;
            (!config.is_null()).then(|| Arc::new(config))
        } else {
            None
        };
        let mut recording = Recording {
            plan,
            initial_controller,
            scene: pending.scene,
            log: pending.log,
            cursor: None,
            verified: None,
            branch: None,
        };
        if let Some(analysis) = pending.analysis {
            let reply = recording.analyze(analysis, &pending.variables, catalog)?;
            return Ok((reply, Vec::new()));
        }
        self.recording
            .insert(recording)
            .seek(pending.step, catalog, &pending.variables)
    }
}
