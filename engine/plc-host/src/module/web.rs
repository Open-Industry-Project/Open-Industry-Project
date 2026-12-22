//! A module runs on a thread of its own in the browser, which the host ends
//! when it does not answer in time (src/plc/moduleHost.ts).
use super::{Binary, Calls, Span, Stop};
use std::sync::{Arc, Weak};

type Result<T> = std::result::Result<T, Stop>;

#[link(wasm_import_module = "controller")]
unsafe extern "C" {
    fn module_new(bytes: *const u8, len: usize) -> u32;
    fn module_free(key: u32);
    fn module_start(
        key: u32,
        spans: *const u32,
        count: usize,
        window: *mut u8,
        len: usize,
        resume: bool,
    ) -> u32;
    fn module_run(
        id: u32,
        task: i32,
        now: u64,
        calls: *const u32,
        words: usize,
        window: *mut u8,
        len: usize,
    ) -> bool;
    fn module_error(bytes: *mut u8, capacity: usize) -> usize;
    fn module_capture(id: u32, head: *mut u8, capacity: usize) -> i32;
    fn module_pages(id: u32, pages: *const u32, count: usize, bytes: *mut u8) -> bool;
    fn module_restore(id: u32, head: *const u8, len: usize) -> bool;
    fn module_put(id: u32, pages: *const u32, count: usize, bytes: *const u8) -> bool;
    fn module_drop(id: u32);
}

const PAGE: usize = 65536;
/// Pages that cross in one request.
const CHUNK: usize = 16;

/// The last request's reason: a kind, then its text.
fn failed() -> Stop {
    let mut bytes = [0; 4097];
    let len = unsafe { module_error(bytes.as_mut_ptr(), bytes.len()) };
    let text = String::from_utf8_lossy(&bytes[1..len.clamp(1, bytes.len())]).into_owned();
    match bytes[0] {
        1 => Stop::Refused(text),
        2 => Stop::Fault(text),
        4 => Stop::Unsupported(text),
        _ => Stop::Host(text),
    }
}

pub struct Compiled {
    binary: Binary,
    key: u32,
}

impl Compiled {
    /// The module's own thread compiles it when it starts, within that limit.
    pub fn new(binary: Binary) -> Result<Self> {
        let key = unsafe { module_new(binary.wasm.as_ptr(), binary.wasm.len()) };
        if key == 0 {
            return Err(failed());
        }
        Ok(Self { binary, key })
    }

    pub fn binary(&self) -> &Binary {
        &self.binary
    }
}

impl Drop for Compiled {
    fn drop(&mut self) {
        unsafe { module_free(self.key) }
    }
}

pub struct Instance {
    id: u32,
    spans: Vec<Span>,
    compiled: Arc<Compiled>,
    /// The pages of the last copy, reused by the next one where they still match.
    last: Vec<Option<Weak<[u8]>>>,
}

/// Everything a module can change: its memory, its globals and the random
/// numbers it has drawn. Binary::copy_refusal says when this would not be all.
#[derive(Clone)]
pub struct State {
    pages: Vec<(u32, Arc<[u8]>)>,
    /// The random numbers and the globals, as the module's thread wrote them.
    head: Vec<u8>,
    fresh: usize,
}

impl State {
    /// The bytes this copy added to the ones before it.
    pub fn bytes(&self) -> usize {
        self.fresh * PAGE + self.head.len()
    }
}

impl Instance {
    /// A new instance, set up and ready for its first scan.
    pub fn start(compiled: &Arc<Compiled>, spans: Vec<Span>, window: &mut [u8]) -> Result<Self> {
        Self::open(compiled, spans, window, false)
    }

    /// Continue from a copy. Nothing of the module's start runs again, except a
    /// start section, whose effects the copy replaces.
    pub fn resume(
        compiled: &Arc<Compiled>,
        spans: Vec<Span>,
        state: &State,
        window: &mut [u8],
    ) -> Result<Self> {
        let mut instance = Self::open(compiled, spans, window, true)?;
        instance.put(state, window)?;
        Ok(instance)
    }

    fn open(
        compiled: &Arc<Compiled>,
        spans: Vec<Span>,
        window: &mut [u8],
        resume: bool,
    ) -> Result<Self> {
        let words: Vec<u32> = spans
            .iter()
            .flat_map(|s| [s.from, s.to, s.window])
            .collect();
        let id = unsafe {
            module_start(
                compiled.key,
                words.as_ptr(),
                words.len(),
                window.as_mut_ptr(),
                window.len(),
                resume,
            )
        };
        if id == 0 {
            return Err(failed());
        }
        Ok(Self {
            id,
            spans,
            compiled: Arc::clone(compiled),
            last: Vec::new(),
        })
    }

    /// Make one scan at `now` nanoseconds, after `calls`, and read the variables.
    pub fn scan(&mut self, task: u32, now: u64, calls: &Calls, window: &mut [u8]) -> Result<()> {
        self.run(task as i32, now, calls, window)
    }

    /// Change the memory without a scan. `calls` must hold no force.
    pub fn write(&mut self, calls: &Calls) -> Result<()> {
        self.run(-1, 0, calls, &mut [])
    }

    fn run(&mut self, task: i32, now: u64, calls: &Calls, window: &mut [u8]) -> Result<()> {
        let words = calls.words();
        let ok = unsafe {
            module_run(
                self.id,
                task,
                now,
                words.as_ptr(),
                words.len(),
                window.as_mut_ptr(),
                window.len(),
            )
        };
        if ok { Ok(()) } else { Err(failed()) }
    }

    /// A complete copy of the module's state, or None when a copy cannot be
    /// shown to be complete.
    pub fn capture(&mut self) -> Option<State> {
        let globals = self.compiled.binary.globals.as_ref().ok()?.len();
        let fixed = 8 + globals * 8;
        let most = self.compiled.binary.memory_bytes as usize / PAGE;
        let mut head = vec![0; fixed + most.max(1024) * 4];
        let len = unsafe { module_capture(self.id, head.as_mut_ptr(), head.len()) };
        let len = usize::try_from(len).ok().filter(|&n| n >= fixed)?;
        let list: Vec<u32> = head[fixed..len]
            .as_chunks()
            .0
            .iter()
            .map(|b| u32::from_le_bytes(*b))
            .collect();
        head.truncate(fixed);
        let mut last = Vec::new();
        let mut pages = Vec::with_capacity(list.len());
        let mut fresh = 0;
        let mut bytes = vec![0; CHUNK * PAGE];
        for chunk in list.chunks(CHUNK) {
            if !unsafe { module_pages(self.id, chunk.as_ptr(), chunk.len(), bytes.as_mut_ptr()) } {
                return None;
            }
            for (&i, page) in chunk.iter().zip(bytes.chunks_exact(PAGE)) {
                let kept = self
                    .last
                    .get(i as usize)
                    .and_then(|p| p.as_ref()?.upgrade())
                    .filter(|old| **old == *page);
                let page = kept.unwrap_or_else(|| {
                    fresh += 1;
                    Arc::from(page)
                });
                last.resize(i as usize + 1, None);
                last[i as usize] = Some(Arc::downgrade(&page));
                pages.push((i, page));
            }
        }
        self.last = last;
        Some(State { pages, head, fresh })
    }

    pub fn restore(&mut self, state: &State, window: &mut [u8]) -> Result<()> {
        if self.put(state, window).is_ok() {
            return Ok(());
        }
        // Its thread was ended. The copy goes on in another one.
        let spans = std::mem::take(&mut self.spans);
        *self = Self::resume(&self.compiled, spans, state, window)?;
        Ok(())
    }

    fn put(&mut self, state: &State, window: &mut [u8]) -> Result<()> {
        if !unsafe { module_restore(self.id, state.head.as_ptr(), state.head.len()) } {
            return Err(failed());
        }
        let mut bytes = Vec::with_capacity(CHUNK * PAGE);
        for chunk in state.pages.chunks(CHUNK) {
            let list: Vec<u32> = chunk.iter().map(|(i, _)| *i).collect();
            bytes.clear();
            for (_, page) in chunk {
                bytes.extend_from_slice(page);
            }
            if !unsafe { module_put(self.id, list.as_ptr(), list.len(), bytes.as_ptr()) } {
                return Err(failed());
            }
        }
        self.run(-1, 0, &Calls::default(), window)
    }
}

impl Drop for Instance {
    fn drop(&mut self) {
        unsafe { module_drop(self.id) }
    }
}
