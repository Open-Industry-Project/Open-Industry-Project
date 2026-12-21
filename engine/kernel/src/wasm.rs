use core::arch::wasm32;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    wasm32::unreachable()
}

unsafe extern "C" {
    static __heap_base: u8;
}

// The linker places this after the stack and all constant data. Each world
// owns an instance. The host grows memory only between ticks.
#[unsafe(no_mangle)]
pub extern "C" fn oip_base() -> usize {
    core::ptr::addr_of!(__heap_base) as usize
}

#[unsafe(no_mangle)]
pub extern "C" fn oip_tick(
    words: usize,
    inputs: u32,
    motion: u32,
    rows: u32,
    drives: u32,
    strokes_due: u32,
    drives_due: u32,
    dt: f64,
) -> i32 {
    let base = oip_base();
    let available = wasm32::memory_size(0).saturating_mul(65536);
    if words > isize::MAX as usize / 8 || words >= available.saturating_sub(base) / 8 {
        return -1;
    }
    // SAFETY: no allocator, imports, threads or re-entry. The caller initializes
    // the aligned linear memory following the result word and before its end.
    let data = unsafe { core::slice::from_raw_parts_mut((base + 8) as *mut u64, words) };
    match super::advance(
        data,
        [inputs, motion, rows, drives, strokes_due, drives_due],
        dt,
    ) {
        Ok((a, b)) => {
            // SAFETY: the first aligned word is reserved for these two counts.
            unsafe {
                (base as *mut [u32; 2]).write([a, b]);
            }
            0
        }
        Err(_) => -1,
    }
}
