//! One worker owns a WebAssembly instance. Borrow the input until the next
//! command, and let the host copy a reply before returning from publish.
use crate::{
    Project, ProjectPlan, World, compile_scene,
    presentation::{Presentation, ReviewMotion},
    review::Review,
    session::{Output, Session},
};
use serde_json::{Value, json};
use std::cell::RefCell;
mod instances;

const MAX_BYTES: usize = 256 * 1024 * 1024;

#[repr(C)]
struct Slice {
    ptr: *const u8,
    len: usize,
}

#[link(wasm_import_module = "world")]
unsafe extern "C" {
    fn publish(slices: *const Slice, n: usize, size: usize);
}

#[derive(Default)]
struct Browser {
    catalog: Vec<u8>,
    presentation: Presentation,
    revision: Option<u64>,
    layout: u32,
    links: usize,
}

impl Output for Browser {
    const NATIVE: bool = false;

    fn catalog(&self) -> &[u8] {
        &self.catalog
    }

    fn send(header: &Value, poses: &[f32], arenas: &[&[u8]]) -> Result<(), String> {
        let bytes = serde_json::to_vec(header).map_err(|e| e.to_string())?;
        let data = [bytes.as_slice(), bytemuck::cast_slice(poses)];
        let mut size = 4usize;
        let mut slices = Vec::with_capacity(data.len() + arenas.len());
        for slice in data.iter().chain(arenas) {
            size = size.saturating_add(slice.len());
            if size > MAX_BYTES {
                return Err("World reply exceeds the transport limit".into());
            }
            slices.push(Slice {
                ptr: slice.as_ptr(),
                len: slice.len(),
            });
        }
        // The host copies synchronously. None of the borrowed data escapes.
        unsafe { publish(slices.as_ptr(), slices.len(), size) }
        Ok(())
    }

    fn stop(&mut self) {}

    fn compact_io(&mut self) {
        self.presentation.compact_io();
    }

    fn track_drives(&mut self, world: &World) {
        self.presentation.track(world);
    }

    fn drives(&self) -> ReviewMotion {
        self.presentation.drives()
    }

    fn rewind(&mut self, drives: ReviewMotion) {
        self.presentation.rewind(drives);
        self.revision = None;
    }

    fn sample(&mut self, world: &World, _live: bool) -> Result<u32, String> {
        self.track_drives(world);
        Ok(0)
    }

    fn tick(
        &mut self,
        world: &World,
        _live: bool,
        ui: bool,
    ) -> Result<Option<(Value, Vec<f32>)>, String> {
        self.track_drives(world);
        if !ui {
            return Ok(None);
        }
        let links = world.motion_links().map(|(_, poses)| poses.len()).sum();
        if self.revision != Some(world.layout_revision()) || links != self.links {
            self.revision = Some(world.layout_revision());
            self.layout = self.layout.wrapping_add(1).max(1);
            self.links = links;
        }
        let mut header = json!({ "count": world.products() });
        let poses = self.presentation.emit(world, self.layout, &mut header);
        Ok(Some((header, poses)))
    }
}

#[derive(Default)]
struct Worker {
    input: Vec<u8>,
    browser: Browser,
    scene: Value,
    project: Option<ProjectPlan>,
    instances: instances::Instances,
    session: Option<Session<Browser>>,
    review: Option<Review>,
}

impl Worker {
    fn open_project(&mut self) -> Result<(), String> {
        self.instances.ensure_idle()?;
        if self.session.is_some() || self.review.is_some() {
            return Err("Open a project in a fresh world".into());
        }
        self.scene = Value::Null;
        self.project = None;
        let document = Project::from_bytes(
            self.browser.catalog(),
            std::mem::take(&mut self.input),
            MAX_BYTES,
        )?;
        let summary = document.summary();
        self.project = Some(document.bind(None)?);
        Browser::post(json!({"type":"project","summary":summary}))
    }

    fn project_command(&mut self, msg: Value) -> Result<(), String> {
        match msg["type"].as_str() {
            Some("instance") => {
                let plan = self.project.as_ref().ok_or("Missing project plan")?;
                self.instances.command(plan, msg)
            }
            Some("projectExperiment") => {
                let plan = self.project.as_ref().ok_or("Missing project plan")?;
                let result = plan.experiment(&msg["spec"], &msg["observations"])?;
                Browser::post(json!({"type":"projectExperiment","result":result}))
            }
            Some("projectTest") => {
                let index = msg["case"]
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or("Missing project test number")?;
                let plan = self.project.as_ref().ok_or("Missing project plan")?;
                let test = plan.case(index)?;
                let result = match msg.get("variant") {
                    Some(variant) => {
                        plan.observe(&plan.variant(test, variant)?, &msg["observations"])?
                    }
                    None => plan.observe(test, &msg["observations"])?,
                };
                Browser::post(json!({"type":"projectTest","case":index,"result":result}))
            }
            Some("startProject") => {
                self.instances.ensure_idle()?;
                let plan = self.project.take().ok_or("Missing project plan")?;
                let mut start =
                    json!({"type":"init","recordInputs":msg["recordInputs"]==true,"commands":[]});
                start["plan"] = plan.into_plan();
                if msg["paused"] == true {
                    start["commands"] = json!([{"type":"setPaused","paused":true}]);
                }
                self.start(start, true)
            }
            _ => Err("Expected projectTest, projectExperiment, instance or startProject".into()),
        }
    }

    fn dispatch(&mut self) -> Result<(), String> {
        let mut msg: Value = serde_json::from_slice(&self.input).map_err(|e| e.to_string())?;
        if let Some(session) = &mut self.session {
            return session.command(msg);
        }
        if self.project.is_some() {
            return self.project_command(msg);
        }
        if self.review.is_some() || msg["type"] == "review" {
            let review = self.review.get_or_insert_default();
            let (header, poses) = review.command(msg, self.browser.catalog());
            return Browser::send(&header, &poses, &[]);
        }
        if msg["type"] == "componentSequence" {
            let Ok(project) = Project::from_document(self.browser.catalog(), msg["project"].take())
            else {
                return Browser::post(json!({"type":"needsPlan"}));
            };
            return match project.component_sequence(msg["checkpoints"].take())? {
                Some(result) => {
                    let mut reply = json!({"type":"componentSequence"});
                    reply["result"] = result;
                    Browser::post(reply)
                }
                None => Browser::post(json!({"type":"needsPlan"})),
            };
        }
        let compiled = msg["type"] == "compile";
        if compiled {
            let result = serde_json::from_slice(self.browser.catalog())
                .map_err(|_| "missing world catalog".to_string())
                .and_then(|plan| compile_scene(plan, &msg));
            match result {
                Ok(plan) => {
                    msg["plan"] = plan;
                    msg["type"] = "init".into();
                }
                Err(reason) => {
                    self.scene = msg["scene"].take();
                    return Browser::post(json!({"type":"needsPlan","reason":reason}));
                }
            }
        } else if !self.scene.is_null() {
            msg["scene"] = self.scene.take();
        }
        self.start(msg, compiled)
    }

    fn start(&mut self, msg: Value, compiled: bool) -> Result<(), String> {
        match Session::start(msg, compiled, std::mem::take(&mut self.browser)) {
            Ok(session) => self.session = Some(session),
            Err(reason) => Browser::post(json!({"type":"unsupported","reason":reason}))?,
        }
        Ok(())
    }
}

thread_local! {
    static WORKER: RefCell<Worker> = RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn world_reserve(len: usize) -> *mut u8 {
    if !(1..=MAX_BYTES).contains(&len) {
        return std::ptr::null_mut();
    }
    WORKER.with_borrow_mut(|worker| {
        worker.input.resize(len, 0);
        worker.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn world_catalog() {
    WORKER.with_borrow_mut(|worker| worker.browser.catalog = std::mem::take(&mut worker.input));
}

fn execute(f: impl FnOnce(&mut Worker) -> Result<(), String>) -> bool {
    match WORKER.with_borrow_mut(f) {
        Ok(()) => true,
        Err(message) => {
            let _ = Browser::post(json!({"type":"error", "message":message}));
            false
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn world_project() -> bool {
    execute(Worker::open_project)
}

#[unsafe(no_mangle)]
pub extern "C" fn world_command() -> bool {
    execute(Worker::dispatch)
}

#[unsafe(no_mangle)]
pub extern "C" fn world_instance_step(id: u32, steps: f64) -> bool {
    execute(|worker| worker.instances.step(id, steps))
}

#[unsafe(no_mangle)]
pub extern "C" fn world_instance_motion(id: u32) -> *const u32 {
    let mut result = std::ptr::null();
    execute(|worker| {
        result = worker.instances.motion(id)?;
        Ok(())
    });
    result
}

#[unsafe(no_mangle)]
pub extern "C" fn world_refresh(age_ms: f64, interval_ms: f64, coarse: u32) -> u32 {
    WORKER.with_borrow_mut(|w| {
        w.session
            .as_mut()
            .is_some_and(|session| session.refresh(age_ms, interval_ms, coarse != 0)) as u32
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn world_pump() -> f64 {
    match WORKER.with_borrow_mut(|w| w.session.as_mut().map(Session::pump)) {
        Some(Ok(delay)) => delay.as_secs_f64() * 1000.,
        Some(Err(message)) => {
            let _ = Browser::post(json!({"type":"error", "message":message}));
            -1.
        }
        None => -1.,
    }
}
