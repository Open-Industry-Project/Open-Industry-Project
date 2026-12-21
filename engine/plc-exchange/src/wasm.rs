//! WebAssembly C-ABI entrypoints for `oip-plc-exchange`.
use std::cell::RefCell;

struct State {
    text: Vec<u8>,
    args: Vec<u8>,
    out: Vec<u8>,
}

thread_local! {
    static STATE: RefCell<State> = const {
        RefCell::new(State {
            text: Vec::new(),
            args: Vec::new(),
            out: Vec::new(),
        })
    };
}

#[unsafe(no_mangle)]
pub extern "C" fn text_buffer(bytes: usize) -> *mut u8 {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        s.text.resize(bytes, 0);
        s.text.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn args_buffer(bytes: usize) -> *mut u8 {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        s.args.resize(bytes, 0);
        s.args.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn exchange_json(op: u32) -> *const u8 {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        let text = std::str::from_utf8(&s.text).unwrap_or("");
        s.out = crate::exchange_json(op, text, &s.args);
        s.out.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    STATE.with(|s| s.borrow().out.len())
}
