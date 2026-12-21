//! One instance per worker. A caller copies each answer before the next operation.
use super::{Compiler, emit};
use std::cell::RefCell;

#[derive(Default)]
struct Worker {
    compiler: Compiler,
    source: Vec<u16>,
    target: Vec<u16>,
    records: Vec<u32>,
    input: Vec<u8>,
    output: Vec<u8>,
}

thread_local! {
    static WORKER: RefCell<Worker> = RefCell::default();
}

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
        let (status, text) = match super::specialize_functions(&w.source, &types) {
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
        w.records = super::plan(&w.records);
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
