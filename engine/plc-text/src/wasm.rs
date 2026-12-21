//! One scratch area per worker. Scan bodies only pass scalar arguments
//! and packed text, so no controller needs access to this module's memory.
use std::cell::RefCell;

#[derive(Default)]
struct Storage {
    source: Vec<u8>,
    packed: [i64; 4],
    error: String,
}

thread_local! {
    static STORAGE: RefCell<Storage> = RefCell::default();
}

fn packed(words: [i64; 4]) -> *const i64 {
    STORAGE.with_borrow_mut(|s| {
        s.packed = words;
        s.packed.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn format_real(value: f64) -> *const i64 {
    packed(super::format_real(value))
}

#[unsafe(no_mangle)]
pub extern "C" fn format_time(value: f64, chunk: u32) -> *const i64 {
    packed(super::format_time(value, chunk))
}

#[unsafe(no_mangle)]
pub extern "C" fn source(bytes: usize) -> *mut u8 {
    STORAGE.with_borrow_mut(|s| {
        if !(2..=131072).contains(&bytes) {
            return std::ptr::null_mut();
        }
        s.source.resize(bytes, 0);
        s.source.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn parse_time(kind: u32, capacity: u32) -> i64 {
    STORAGE.with_borrow(|s| super::parse_time(&s.source, kind, 0, capacity).unwrap_or(0))
}

#[unsafe(no_mangle)]
pub extern "C" fn compose_time(
    year: i32,
    month: i32,
    day: i32,
    hour: i32,
    minute: i32,
    second: i32,
    ms: i32,
    kind: u32,
) -> i64 {
    match super::compose_time(kind, [year, month, day, hour, minute, second, ms]) {
        Ok(bits) => bits,
        Err(message) => {
            STORAGE.with_borrow_mut(|s| s.error = message);
            // Calendar instants are nonnegative in both representations.
            -1
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn error() -> *const u8 {
    STORAGE.with_borrow(|s| s.error.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn error_size() -> usize {
    STORAGE.with_borrow(|s| s.error.len())
}
