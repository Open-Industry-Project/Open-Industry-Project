use super::{contact::Constraint, queue::Block};
use core::arch::wasm32;
use core::marker::PhantomData;

// One lane at a time reuses the memory after the frame. It is scratch
// space. Subsequent spawns can overwrite it without migrating any state.
pub(super) struct Scratch {
    contacts: Rows<Constraint>,
    blocks: Rows<Block>,
}

// Only one of the two arrays can be borrowed. Reset its length on each
// borrow because the other solver may have reused the same storage.
impl Scratch {
    pub(super) fn contacts(&mut self) -> &mut Rows<Constraint> {
        self.contacts.clear();
        &mut self.contacts
    }

    pub(super) fn blocks(&mut self) -> &mut Rows<Block> {
        self.blocks.clear();
        &mut self.blocks
    }
}

pub(super) struct Rows<T> {
    kind: PhantomData<T>,
    start: usize,
    len: usize,
    capacity: usize,
}

impl<T: Copy> Rows<T> {
    fn new(start: usize) -> Self {
        Self {
            kind: PhantomData,
            start: start.next_multiple_of(align_of::<T>()),
            len: 0,
            capacity: 0,
        }
    }

    pub fn pop(&mut self) -> Option<T> {
        let value = self.as_mut_slice().last().copied()?;
        self.len -= 1;
        Some(value)
    }

    pub fn clear(&mut self) {
        self.len = 0
    }
    pub fn len(&self) -> usize {
        self.len
    }

    pub fn try_reserve(&mut self, additional: usize) -> Result<(), ()> {
        let words = self.len.checked_add(additional).ok_or(())?;
        if words > self.capacity {
            let bytes = words.checked_mul(size_of::<T>()).ok_or(())?;
            let end = self.start.checked_add(bytes).ok_or(())?;
            if bytes > isize::MAX as usize {
                return Err(());
            }
            let pages = wasm32::memory_size(0);
            let needed = end.div_ceil(65536);
            if pages < needed && wasm32::memory_grow(0, needed - pages) == usize::MAX {
                return Err(());
            }
            self.capacity =
                (wasm32::memory_size(0).saturating_mul(65536) - self.start) / size_of::<T>();
        }
        Ok(())
    }

    pub fn push(&mut self, row: T) {
        assert!(self.len < self.capacity);
        // SAFETY: capacity is in aligned elements after the output. The
        // only mutable borrower of this area is the current solver.
        unsafe { (self.start as *mut T).add(self.len).write(row) };
        self.len += 1;
    }

    pub fn as_mut_slice(&mut self) -> &mut [T] {
        // SAFETY: push initialized this prefix. No push or growth is
        // possible while the solver borrows the elements.
        unsafe { core::slice::from_raw_parts_mut(self.start as *mut T, self.len) }
    }
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    wasm32::unreachable()
}

unsafe extern "C" {
    static __heap_base: u8;
}

#[unsafe(no_mangle)]
pub extern "C" fn guided_base(lanes: usize) -> usize {
    (core::ptr::addr_of!(__heap_base) as usize).saturating_add(lanes.saturating_mul(8))
}

fn capacity() -> usize {
    wasm32::memory_size(0)
        .saturating_mul(65536)
        .saturating_sub(guided_base(0))
        .min(isize::MAX as usize)
}

#[unsafe(no_mangle)]
pub extern "C" fn guided_edit(
    lanes: usize,
    bodies: usize,
    count: usize,
    action: usize,
    arg: usize,
) -> i32 {
    // SAFETY: the heap is aligned and private to this instance. Edits
    // neither call the host nor allocate scratch beyond these words.
    let image =
        unsafe { core::slice::from_raw_parts_mut(guided_base(0) as *mut f64, capacity() / 8) };
    super::edit(image, lanes, bodies, count, action, arg)
        .and_then(|n| i32::try_from(n).ok())
        .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn guided_step(
    words: usize,
    lanes: usize,
    segments: usize,
    eyes: usize,
    count: usize,
    dt: f64,
    joins: usize,
    outlets: usize,
    mode: usize,
) -> i32 {
    let base = guided_base(0);
    let Some(size) = super::image::bytes(words, lanes, count, mode) else {
        return -1;
    };
    if size > capacity() {
        return -1;
    }
    // SAFETY: the image is in bounds. Contact scratch begins after it.
    let image = unsafe { core::slice::from_raw_parts_mut(base as *mut u8, size) };
    let mut scratch = Scratch {
        contacts: Rows::new(base + size),
        blocks: Rows::new(base + size),
    };
    match super::image::run(
        image,
        words,
        [lanes, segments, eyes, count, joins, outlets],
        dt,
        mode,
        &mut scratch,
    ) {
        Ok(true) => -2,
        Ok(false) => 0,
        Err(0) => -1,
        Err(id) => id as i32,
    }
}
