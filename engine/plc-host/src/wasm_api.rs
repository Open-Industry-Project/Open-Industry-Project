//! Unified Wasm interface combining `oip-plc-compiler` queries/compilation
//! with `oip-plc-host` standalone controller execution.
use crate::controller::HostedController;
use oip_plc_compiler::{Compiler, Image, emit, plan as layout_plan, specialize_functions};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Default)]
struct Worker {
    compiler: Compiler,
    source: Vec<u16>,
    target: Vec<u16>,
    records: Vec<u32>,
    input: Vec<u8>,
    output: Vec<u8>,
    next_id: u32,
    controllers: HashMap<u32, HostedController>,
    last_image: Option<(Vec<u16>, Option<Arc<Image>>)>,
}

thread_local! {
    static WORKER: RefCell<Worker> = RefCell::default();
}

// ---- Existing oip-plc-compiler Wasm exports ----

#[unsafe(no_mangle)]
pub extern "C" fn source(len: usize) -> *mut u16 {
    WORKER.with_borrow_mut(|w| {
        w.source.resize(len, 0);
        w.source.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn build() -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        w.output = w.compiler.build(&w.source);
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn held(apply: u32, input: u32, wide: u32) -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        w.output = w.compiler.held(&w.source, [apply, input, wide]);
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn issues() -> *const u32 {
    WORKER.with_borrow_mut(|w| {
        w.records = w.compiler.issues(&w.source);
        w.records.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn target(len: usize) -> *mut u16 {
    WORKER.with_borrow_mut(|w| {
        w.target.resize(len, 0);
        w.target.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn specialize() -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        let types = String::from_utf16_lossy(&w.target);
        let (status, text) = match specialize_functions(&w.source, &types) {
            Ok(st) => (0, st),
            Err(message) => (1, message),
        };
        w.output.clear();
        w.output.push(status);
        w.output.extend_from_slice(text.as_bytes());
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn outline() -> *const u32 {
    WORKER.with_borrow_mut(|w| {
        w.records = w.compiler.outline(&w.source);
        w.records.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn text_refs() -> *const u32 {
    WORKER.with_borrow_mut(|w| {
        w.records = w.compiler.text_refs(&w.source, &w.target);
        w.records.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn sections() -> *const u32 {
    WORKER.with_borrow_mut(|w| {
        w.records = w.compiler.sections(&w.source);
        w.records.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn located() -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        w.output = w.compiler.located(&w.source);
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn source_words() -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        w.output = w.compiler.source_words(&w.source);
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn value_refs() -> *const u32 {
    WORKER.with_borrow_mut(|w| {
        w.records = w.compiler.value_refs(&w.source);
        w.records.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn surface() -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        w.output = w.compiler.surface_json(&w.source, &w.target);
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn query_json(op: u32) -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        w.output = w.compiler.query_json(op, &w.source, &w.input);
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn read() -> *const u32 {
    WORKER.with_borrow_mut(|w| {
        w.records = Vec::new();
        w.records = w.compiler.read(&w.source);
        w.records.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn edit(base: u32, from: u32, to: u32) -> *const u32 {
    WORKER.with_borrow_mut(|w| {
        w.records = Vec::new();
        w.records = w.compiler.edit(base, from, to, &w.source);
        w.records.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn words() -> usize {
    WORKER.with_borrow(|w| w.records.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn body(len: usize) -> *mut u32 {
    WORKER.with_borrow_mut(|w| {
        w.records.resize(len, 0);
        w.records.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn plan() -> *const u32 {
    WORKER.with_borrow_mut(|w| {
        w.records = layout_plan(&w.records);
        w.records.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn input(len: usize) -> *mut u8 {
    WORKER.with_borrow_mut(|w| {
        w.input.resize(len, 0);
        w.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn assemble() -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        emit(&w.input, &mut w.output);
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bytes() -> usize {
    WORKER.with_borrow(|w| w.output.len())
}

// ---- Standalone PLC runtime host exports ----

#[unsafe(no_mangle)]
pub extern "C" fn host_compile() -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        let cached = w
            .last_image
            .as_ref()
            .filter(|(src, _)| src == &w.source)
            .map(|(_, img)| img.clone());
        let (image, reused, checked, moved) = if let Some(hit) = cached {
            let Some(img) = hit else {
                w.output.clear();
                return w.output.as_ptr();
            };
            (img, 0, 0, 0)
        } else {
            let compiled = w.compiler.compile(&w.source).map(Arc::new);
            if w.source.len() <= 4 * 1024 * 1024 {
                w.last_image = Some((w.source.clone(), compiled.clone()));
            }
            let Some(img) = compiled else {
                w.output.clear();
                return w.output.as_ptr();
            };
            let checked = (img.blocks.len() as u32).saturating_sub(img.reused);
            let reused = img.reused;
            let moved = img.moved;
            (img, reused, checked, moved)
        };
        w.next_id = w.next_id.wrapping_add(1).max(1);
        let id = w.next_id;
        match HostedController::new(id, image, w.source.clone(), reused, checked, moved) {
            Ok((ctrl, header)) => {
                w.controllers.insert(id, ctrl);
                w.output = header;
            }
            Err(_) => {
                w.output.clear();
            }
        }
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn host_dispose(id: u32) {
    WORKER.with_borrow_mut(|w| {
        w.controllers.remove(&id);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn host_scan(id: u32, dt: f64) -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        w.output.clear();
        if let Some(ctrl) = w.controllers.get_mut(&id)
            && let Err(err) = ctrl.scan(dt)
        {
            w.output = err;
        }
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn host_scan_task(id: u32, index: u32, dt: f64, release: u32) -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        w.output.clear();
        if let Some(ctrl) = w.controllers.get_mut(&id)
            && let Err(err) = ctrl.scan_task(index as usize, dt, release)
        {
            w.output = err;
        }
        w.output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn host_task_ran(id: u32, index: u32) -> i32 {
    WORKER.with_borrow(|w| {
        w.controllers
            .get(&id)
            .map_or(1, |c| i32::from(c.task_ran(index as usize)))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn host_apply_held(id: u32) {
    WORKER.with_borrow(|w| {
        if let Some(ctrl) = w.controllers.get(&id) {
            ctrl.apply_held();
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn host_stage(id: u32) -> u32 {
    WORKER.with_borrow_mut(|w| {
        let Worker {
            compiler,
            source,
            controllers,
            ..
        } = &mut *w;
        controllers
            .get_mut(&id)
            .map_or(0, |ctrl| ctrl.stage(compiler, source))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn host_commit_stage(id: u32, token: u32) -> i32 {
    WORKER.with_borrow_mut(|w| {
        w.controllers
            .get_mut(&id)
            .map_or(0, |ctrl| i32::from(ctrl.commit_stage(token)))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn host_call(id: u32, op: u32) -> *const u8 {
    WORKER.with_borrow_mut(|w| {
        let Worker {
            compiler,
            input,
            output,
            controllers,
            ..
        } = &mut *w;
        output.clear();
        let Some(ctrl) = controllers.get_mut(&id) else {
            return output.as_ptr();
        };
        match op {
            1 => *output = ctrl.watch_plan_bytes(),
            2 => *output = ctrl.memory_plan_bytes(),
            3 => *output = ctrl.deep_plan_bytes(),
            4 => *output = ctrl.memory_types_bytes(false),
            5 => *output = ctrl.memory_types_bytes(true),
            6 => *output = ctrl.block_state_bytes(),
            7 => {
                if let Ok(name) = std::str::from_utf8(input) {
                    *output = ctrl.port_descriptor_bytes(name);
                }
            }
            8 => {
                if let Ok(name) = std::str::from_utf8(input) {
                    *output = ctrl.var_info_bytes(name);
                }
            }
            9 => {
                if let Ok(name) = std::str::from_utf8(input) {
                    *output = ctrl.held_pin_info_bytes(name);
                }
            }
            10 => *output = ctrl.shared_watch_keys_bytes(),
            11 => {
                let ok = std::str::from_utf8(input).is_ok_and(|n| ctrl.instance_declares(n));
                *output = vec![u8::from(ok)];
            }
            12 => *output = ctrl.poke(input),
            13 => match ctrl.hold(compiler, input) {
                Ok(bytes) => *output = bytes,
                Err(msg) => {
                    output.push(0);
                    output.extend_from_slice(msg.as_bytes());
                }
            },
            14 => {
                let warm = input.first().copied().unwrap_or(0) != 0;
                ctrl.restart(warm);
            }
            15 => *output = ctrl.state_layout_bytes(),
            16 => *output = ctrl.clocks_bytes(),
            17 => {
                if let Err(msg) = ctrl.restore_clocks(input) {
                    *output = msg.into_bytes();
                }
            }
            20 => *output = ctrl.capture_motion(),
            21 => {
                *output = vec![u8::from(ctrl.restore_motion(input))];
            }
            _ => {}
        }
        output.as_ptr()
    })
}
