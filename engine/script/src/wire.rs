//! One compile per edited source. Both hosts read the same JSON response.

pub fn compile_bytes(source: &[u8]) -> String {
    match std::str::from_utf8(source) {
        Ok(text) => crate::compile(text),
        Err(_) => crate::encode(serde_json::json!({
            "code": crate::code::ENCODING, "error": "Expected UTF-8 source", "line": 1, "column": 1
        })),
    }
}

#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm {
    use std::cell::RefCell;

    thread_local! {
        static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    // The buffer is not borrowed while `f` runs, so a panic in it does not stop the next compile.
    fn answer(f: impl FnOnce(&[u8]) -> String) -> usize {
        let result = f(&BUFFER.take()).into_bytes();
        let length = result.len();
        BUFFER.set(result);
        length
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn script_buffer(len: usize) -> *mut u8 {
        BUFFER.with_borrow_mut(|bytes| {
            bytes.resize(len, 0);
            bytes.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn script_compile() -> usize {
        answer(super::compile_bytes)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn script_capabilities() -> usize {
        answer(|_| crate::capabilities())
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn script_result() -> *const u8 {
        BUFFER.with_borrow(|bytes| bytes.as_ptr())
    }
}
