//! Count allocations on the current test thread only.
use oip_world::World;
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

thread_local! {
    pub(crate) static ALLOCATIONS: Cell<Option<usize>> = const { Cell::new(None) };
}

struct Counter;
#[global_allocator]
static ALLOCATOR: Counter = Counter;

// The counter has no heap storage. Every allocation goes back to System.
unsafe impl GlobalAlloc for Counter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.with(|n| n.set(n.get().map(|value| value + 1)));
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

pub(crate) fn steady(world: &mut World) {
    for _ in 0..5 {
        world.step().unwrap();
    }
    ALLOCATIONS.with(|n| n.set(Some(0)));
    for _ in 0..10 {
        world.step().unwrap();
    }
    let count = ALLOCATIONS.with(|n| n.take().unwrap());
    assert_eq!(count, 0, "steady PLC and part steps allocated");
}
