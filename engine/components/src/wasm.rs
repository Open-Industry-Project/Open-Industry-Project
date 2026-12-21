//! The worker owns the cache slots. Replacing a slot drops that declaration
//! and no placement can mutate another one's instructions or register values.
use serde_json::Value;
use std::cell::RefCell;

#[derive(Default)]
struct Registry {
    declarations: Vec<Value>,
    bytes: Vec<u8>,
}

thread_local! {
    static REGISTRY: RefCell<Registry> = RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn component_buffer(n: usize) -> *mut u8 {
    REGISTRY.with_borrow_mut(|r| {
        r.bytes.resize(n, 0);
        r.bytes.as_mut_ptr()
    })
}

impl Registry {
    fn bind(&mut self, slot: usize) -> Result<Vec<Value>, String> {
        if slot >= 64 {
            return Err("Invalid component cache slot".into());
        }
        let mut message: Value = serde_json::from_slice(&self.bytes).map_err(|e| e.to_string())?;
        // A single SDK logic component can use the same port binder as OIP
        // Script. Compile it before the host compares ordered port layouts.
        if let Some(c) = message.get("logic") {
            if slot != 0 || c["kind"] != "logic" {
                return Err("Expected an SDK logic component".into());
            }
            let mut p = super::Placement::new(&message["definition"], &message["params"]);
            return Ok(vec![super::logic::compile(&mut p, c)?]);
        }
        if message["definition"].is_object() {
            if slot >= self.declarations.len() {
                self.declarations.resize(slot + 1, Value::Null);
            }
            self.declarations[slot] = message["definition"].take();
        }
        let def = self
            .declarations
            .get(slot)
            .filter(|d| d.is_object())
            .ok_or("Missing component declaration")?;
        super::bind(def, &message["params"])
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn component_bind(slot: usize) -> usize {
    REGISTRY.with_borrow_mut(|r| {
        let answer = r.bind(slot);
        r.bytes.clear();
        match answer {
            Ok(rows) => serde_json::to_writer(&mut r.bytes, &rows),
            Err(reason) => serde_json::to_writer(&mut r.bytes, &reason),
        }
        .expect("JSON reply");
        r.bytes.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn component_result() -> *const u8 {
    REGISTRY.with_borrow(|r| r.bytes.as_ptr())
}
