//! The simulation and renderer map this same bounded array. A writer skips
//! a busy slot. A delayed reader verifies the generation before using any row.
#[path = "wake.rs"]
#[allow(dead_code)] // The simulation library only signals an event.
pub mod wake;
use std::{
    mem::size_of,
    sync::atomic::{AtomicU32, Ordering},
};

pub const ROWS: usize = 16384;
pub const LINKS: usize = 4096;
pub const BEAMS: usize = 4096;
const SLOTS: usize = 32;
const HISTORY: usize = 8192;

// Monotonic ticks with the same origin across processes (QPC on Windows,
// CLOCK_MONOTONIC nanoseconds on Unix).
#[cfg(windows)]
pub fn ticks() -> i64 {
    let mut value = 0;
    unsafe { windows_sys::Win32::System::Performance::QueryPerformanceCounter(&mut value) };
    value
}

#[cfg(unix)]
pub fn ticks() -> i64 {
    let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
    (ts.tv_sec as i64)
        .saturating_mul(1_000_000_000)
        .saturating_add(ts.tv_nsec as i64)
}

#[cfg(windows)]
#[allow(dead_code)] // Only the renderer and publisher convert wall time.
fn tick_scale() -> f64 {
    static SCALE: std::sync::OnceLock<f64> = std::sync::OnceLock::new();
    *SCALE.get_or_init(|| {
        let mut hz = 0;
        unsafe { windows_sys::Win32::System::Performance::QueryPerformanceFrequency(&mut hz) };
        1000. / hz as f64
    })
}

#[cfg(windows)]
#[allow(dead_code)] // Only the renderer needs wall time.
pub fn milliseconds(ticks: i64) -> f64 {
    ticks as f64 * tick_scale()
}

#[cfg(windows)]
#[allow(dead_code)]
pub fn ms_to_ticks(ms: f64) -> i64 {
    (ms / tick_scale()).round() as i64
}

#[cfg(unix)]
#[allow(dead_code)] // Only the renderer needs wall time.
pub fn milliseconds(ticks: i64) -> f64 {
    ticks as f64 / 1_000_000.
}

#[cfg(unix)]
#[allow(dead_code)]
pub fn ms_to_ticks(ms: f64) -> i64 {
    (ms * 1_000_000.).round() as i64
}

/// A miss is -1. A beam starting inside a body hits at distance zero.
pub fn valid_beam(distance: f64) -> bool {
    distance == -1. || (distance.is_finite() && distance >= 0.)
}

#[repr(C)]
struct Block {
    sequence: AtomicU32,
    latest: AtomicU32,
    tracing: AtomicU32,
    busy: AtomicU32,
    writes: AtomicU32,
    periods_us: [AtomicU32; HISTORY],
    slots: [Slot; SLOTS],
}

#[repr(C)]
struct Slot {
    taken: AtomicU32,
    data: Data,
}

#[repr(C)]
pub struct Data {
    pub id: u32,
    pub len: u32,
    pub layout: u32,
    pub link_count: u32,
    pub beam_count: u32,
    pub sim_time: f64,
    pub published: i64,
    pub previous: i64,
    pub scheduled: i64,
    pub prev_scheduled: i64,
    pub cadence_ms: f64,
    pub positions: [f32; ROWS * 3],
    pub rotations: [f32; ROWS * 4],
    pub links: [[f64; 7]; LINKS],
    pub beams: [f64; BEAMS],
    pub beam_tints: [u32; BEAMS],
}

#[cfg(windows)]
struct Mapping {
    view: windows_sys::Win32::System::Memory::MEMORY_MAPPED_VIEW_ADDRESS,
    section: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl Mapping {
    fn open(name: &str) -> Result<Self, String> {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
            System::Memory::{CreateFileMappingW, FILE_MAP_WRITE, MapViewOfFile, PAGE_READWRITE},
        };
        let name: Vec<_> = name.encode_utf16().chain([0]).collect();
        // SAFETY: the pagefile-backed section is zero-initialised and large
        // enough for Block. Retain the handle so a restarted peer can open it by name.
        unsafe {
            let section = CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                std::ptr::null(),
                PAGE_READWRITE,
                0,
                size_of::<Block>() as u32,
                name.as_ptr(),
            );
            if section.is_null() {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let view = MapViewOfFile(section, FILE_MAP_WRITE, 0, 0, size_of::<Block>());
            if view.Value.is_null() {
                let error = std::io::Error::last_os_error();
                CloseHandle(section);
                return Err(format!("Cannot map motion buffers: {error}"));
            }
            Ok(Self { view, section })
        }
    }

    fn ptr(&self) -> *mut Block {
        self.view.Value.cast::<Block>()
    }
}

#[cfg(windows)]
impl Drop for Mapping {
    fn drop(&mut self) {
        use windows_sys::Win32::{Foundation::CloseHandle, System::Memory::UnmapViewOfFile};
        // SAFETY: all guards borrow this mapping and have been released.
        unsafe {
            UnmapViewOfFile(self.view);
            CloseHandle(self.section);
        }
    }
}

#[cfg(unix)]
struct Mapping {
    ptr: *mut Block,
    fd: std::os::fd::RawFd,
    path: std::path::PathBuf,
}

#[cfg(unix)]
impl Mapping {
    fn open(name: &str) -> Result<Self, String> {
        use std::os::unix::ffi::OsStrExt;
        let sanitized: String = name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        let path = std::env::temp_dir().join(format!("oip-ring-{sanitized}.shm"));
        let cpath = std::ffi::CString::new(path.as_os_str().as_bytes())
            .map_err(|_| "Invalid motion buffer name".to_string())?;
        let size = size_of::<Block>();
        // Retry if a concurrently closing peer unlinked the inode before we locked it.
        for _ in 0..8 {
            // SAFETY: cpath is NUL-terminated; fd is checked and closed on any error path.
            let fd = unsafe {
                libc::open(
                    cpath.as_ptr(),
                    libc::O_RDWR | libc::O_CREAT | libc::O_CLOEXEC,
                    0o600 as libc::c_uint,
                )
            };
            if fd < 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            if unsafe { libc::flock(fd, libc::LOCK_SH) } != 0 {
                let err = std::io::Error::last_os_error();
                unsafe { libc::close(fd) };
                return Err(err.to_string());
            }
            let mut fstat_buf: libc::stat = unsafe { std::mem::zeroed() };
            let mut path_buf: libc::stat = unsafe { std::mem::zeroed() };
            let same = unsafe {
                libc::fstat(fd, &mut fstat_buf) == 0
                    && libc::stat(cpath.as_ptr(), &mut path_buf) == 0
                    && fstat_buf.st_dev == path_buf.st_dev
                    && fstat_buf.st_ino == path_buf.st_ino
            };
            if !same {
                unsafe { libc::close(fd) };
                continue;
            }
            if (fstat_buf.st_size as usize) < size
                && unsafe { libc::ftruncate(fd, size as libc::off_t) } != 0
            {
                let err = std::io::Error::last_os_error();
                unsafe { libc::close(fd) };
                return Err(format!("Cannot size motion buffers: {err}"));
            }
            let ptr = unsafe {
                libc::mmap(
                    std::ptr::null_mut(),
                    size,
                    libc::PROT_READ | libc::PROT_WRITE,
                    libc::MAP_SHARED,
                    fd,
                    0,
                )
            };
            if ptr == libc::MAP_FAILED {
                let err = std::io::Error::last_os_error();
                unsafe { libc::close(fd) };
                return Err(format!("Cannot map motion buffers: {err}"));
            }
            return Ok(Self {
                ptr: ptr.cast::<Block>(),
                fd,
                path,
            });
        }
        Err("Cannot open motion buffers".into())
    }

    fn ptr(&self) -> *mut Block {
        self.ptr
    }
}

#[cfg(unix)]
impl Drop for Mapping {
    fn drop(&mut self) {
        use std::os::unix::ffi::OsStrExt;
        // SAFETY: all guards borrow this mapping and have been released.
        unsafe {
            libc::munmap(self.ptr.cast::<libc::c_void>(), size_of::<Block>());
            if libc::flock(self.fd, libc::LOCK_EX | libc::LOCK_NB) == 0
                && let Ok(cpath) = std::ffi::CString::new(self.path.as_os_str().as_bytes())
            {
                let mut fstat_buf: libc::stat = std::mem::zeroed();
                let mut path_buf: libc::stat = std::mem::zeroed();
                if libc::fstat(self.fd, &mut fstat_buf) == 0
                    && libc::stat(cpath.as_ptr(), &mut path_buf) == 0
                    && fstat_buf.st_dev == path_buf.st_dev
                    && fstat_buf.st_ino == path_buf.st_ino
                {
                    let _ = std::fs::remove_file(&self.path);
                }
            }
            libc::close(self.fd);
        }
    }
}

pub struct Ring {
    pub ready: wake::Event,
    mapping: Mapping,
    previous: i64,
    prev_scheduled: i64,
    cursor: u32,
}

pub struct Guard<'a> {
    lock: &'a AtomicU32,
    pub data: &'a mut Data,
}

impl Drop for Guard<'_> {
    fn drop(&mut self) {
        self.lock.store(0, Ordering::Release);
    }
}

impl Ring {
    pub fn open(name: &str) -> Result<Self, String> {
        let ready = wake::Event::new(Some(&format!("{name}-ready")))?;
        let mapping = Mapping::open(name)?;
        Ok(Self {
            ready,
            mapping,
            previous: 0,
            prev_scheduled: 0,
            cursor: 0,
        })
    }

    pub fn lock(&mut self, id: u32) -> Option<Guard<'_>> {
        let block = self.mapping.ptr();
        // SAFETY: a live Ring owns the mapping. Never borrow an entire slot
        // before acquiring its lock. Only the holder may access the data.
        unsafe {
            let slot = &raw mut (*block).slots[id as usize % SLOTS];
            let lock = &(*slot).taken;
            lock.compare_exchange(0, 1, Ordering::Acquire, Ordering::Relaxed)
                .ok()?;
            Some(Guard {
                lock,
                data: &mut (*slot).data,
            })
        }
    }

    /// The slot may already hold a later publication by the time the draw arrives.
    #[allow(dead_code)] // Only the renderer reads by ID.
    pub fn read(&mut self, id: u32) -> Option<Guard<'_>> {
        if id == 0 {
            return None;
        }
        self.lock(id).filter(|g| g.data.id == id)
    }

    #[allow(dead_code)] // Only the simulation allocates IDs.
    pub fn next(&self) -> u32 {
        // SAFETY: the counter is aligned and only accessed atomically.
        let sequence = unsafe { &(*self.mapping.ptr()).sequence };
        loop {
            let id = sequence.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
            if id != 0 {
                return id;
            }
        }
    }

    fn committed(&self) -> &AtomicU32 {
        // SAFETY: this aligned atomic lives as long as the mapped view.
        unsafe { &(*self.mapping.ptr()).latest }
    }

    /// A reader still needs read(id) because a later frame can reuse the slot.
    #[allow(dead_code)] // Only the renderer follows live motion.
    pub fn latest(&self) -> u32 {
        self.committed().load(Ordering::Acquire)
    }

    // Record every live publication, including those between two draws.
    // Read only atomic fields. A pose guard can be live in another process.
    #[allow(dead_code)]
    pub fn timings(&mut self) -> (Vec<f64>, u32, usize) {
        let block = self.mapping.ptr();
        unsafe {
            (*block).tracing.store(1, Ordering::Relaxed);
            let end = (*block).writes.load(Ordering::Acquire);
            let n = end.wrapping_sub(self.cursor) as usize;
            self.cursor = end;
            let periods = (1..=n.min(HISTORY))
                .rev()
                .map(|i| {
                    let index = end.wrapping_sub(i as u32) as usize % HISTORY;
                    f64::from((*block).periods_us[index].load(Ordering::Relaxed)) / 1000.
                })
                .collect();
            (
                periods,
                (*block).busy.swap(0, Ordering::Relaxed),
                n.saturating_sub(HISTORY),
            )
        }
    }

    #[allow(dead_code)] // Only the simulation controls live motion.
    pub fn stop(&self) {
        if self.committed().swap(0, Ordering::Release) != 0 {
            self.ready.notify();
        }
    }

    /// The first successful publication names the layout for later frames.
    /// Paused frames remain addressable by ID but never trigger a redraw.
    #[allow(dead_code)] // Only the simulation publishes motion.
    pub fn publish(
        &mut self,
        layout: u32,
        live: bool,
        fill: impl FnOnce(&mut Data),
    ) -> Option<u32> {
        self.try_publish(layout, live, |frame| {
            fill(frame);
            true
        })
    }

    /// Leave a partially written slot unnamed if its input was invalid.
    #[allow(dead_code)]
    pub fn try_publish(
        &mut self,
        layout: u32,
        live: bool,
        fill: impl FnOnce(&mut Data) -> bool,
    ) -> Option<u32> {
        self.try_publish_timed(layout, live, 0, 0., fill)
    }

    /// Write a quiet predecessor slot in a newly started layout so interpolation
    /// can span a cargo layout change without advancing `previous` or tracing.
    #[allow(dead_code)]
    pub fn try_publish_bridge(
        &mut self,
        cadence_ms: f64,
        fill: impl FnOnce(&mut Data) -> bool,
    ) -> Option<u32> {
        let previous = self.previous;
        if previous == 0 {
            return None;
        }
        let prev_scheduled = self.prev_scheduled;
        let id = self.next();
        let guard = self.lock(id)?;
        guard.data.id = 0;
        if !fill(guard.data) {
            return None;
        }
        guard.data.layout = id;
        guard.data.published = previous;
        guard.data.previous = 0;
        guard.data.scheduled = prev_scheduled;
        guard.data.prev_scheduled = 0;
        guard.data.cadence_ms = cadence_ms;
        guard.data.id = id;
        Some(id)
    }

    /// Leave a partially written slot unnamed if its input was invalid.
    #[allow(dead_code)]
    pub fn try_publish_timed(
        &mut self,
        layout: u32,
        live: bool,
        scheduled: i64,
        cadence_ms: f64,
        fill: impl FnOnce(&mut Data) -> bool,
    ) -> Option<u32> {
        if !live || layout == 0 {
            self.stop();
        }
        let id = self.next();
        let previous = self.previous;
        let prev_scheduled = self.prev_scheduled;
        let published;
        let stamped_scheduled;
        let block = self.mapping.ptr();
        {
            let Some(guard) = self.lock(id) else {
                unsafe { (*block).busy.fetch_add(1, Ordering::Relaxed) };
                return None;
            };
            guard.data.id = 0;
            if !fill(guard.data) {
                drop(guard);
                self.stop();
                return None;
            }
            guard.data.layout = if layout == 0 { id } else { layout };
            published = ticks();
            stamped_scheduled = if live && scheduled > 0 {
                scheduled.max(prev_scheduled)
            } else {
                0
            };
            guard.data.published = published;
            guard.data.previous = previous;
            guard.data.scheduled = stamped_scheduled;
            guard.data.prev_scheduled = if stamped_scheduled > 0 { prev_scheduled } else { 0 };
            guard.data.cadence_ms = if live { cadence_ms } else { 0. };
            guard.data.id = id;
        }
        self.previous = if live { published } else { 0 };
        self.prev_scheduled = if live { stamped_scheduled } else { 0 };
        if live {
            // SAFETY: one writer per run. Release the period before the
            // count so a bench reader never waits for the producer.
            unsafe {
                if (*block).tracing.load(Ordering::Relaxed) != 0 {
                    let n = (*block).writes.load(Ordering::Relaxed);
                    let us = if previous == 0 {
                        0
                    } else {
                        (1000. * milliseconds(published - previous)).round() as u32
                    };
                    (*block).periods_us[n as usize % HISTORY].store(us, Ordering::Relaxed);
                    (*block).writes.store(n.wrapping_add(1), Ordering::Release);
                }
            }
            self.committed().store(id, Ordering::Release);
            self.ready.notify();
        }
        Some(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(case: &str) -> Ring {
        Ring::open(&format!(
            r"Local\OIP-Ring-Test-{}-{case}",
            std::process::id()
        ))
        .unwrap()
    }

    fn pair(case: &str) -> (Ring, Ring) {
        let writer = open(case);
        let reader = open(case);
        assert_ne!(writer.mapping.ptr(), reader.mapping.ptr());
        (writer, reader)
    }

    #[test]
    fn notification_coalesces_and_queued_edits_have_priority() {
        use std::{sync::mpsc, time::Duration};
        let (mut writer, reader) = pair("event");
        let wait = wake::Wait::new().unwrap();
        let (tx, rx) = mpsc::channel();
        let first = writer.publish(0, true, |_| {}).unwrap();
        let latest = writer.publish(first, true, |_| {}).unwrap();
        tx.send(1).unwrap();
        wait.commands.notify();
        let next = || wait.receive(&rx, Duration::from_secs(1), Some(&reader.ready));
        assert_eq!(next(), Ok(1));
        assert_eq!(next(), Err(mpsc::RecvTimeoutError::Timeout));
        assert_eq!(reader.latest(), latest);
        // The auto-reset event has no backlog after the latest sample.
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::{
                Foundation::WAIT_TIMEOUT, System::Threading::WaitForSingleObject,
            };
            assert_eq!(
                unsafe { WaitForSingleObject(reader.ready.0.as_raw_handle(), 0) },
                WAIT_TIMEOUT
            );
        }
        #[cfg(unix)]
        {
            let mut pfd = libc::pollfd {
                fd: reader.ready.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            assert_eq!(unsafe { libc::poll(&mut pfd, 1, 0) }, 0);
        }
        writer.stop();
        assert_eq!(next(), Err(mpsc::RecvTimeoutError::Timeout));
        assert_eq!(reader.latest(), 0);
    }

    #[test]
    fn restarting_the_writer_keeps_the_sequence_until_the_last_handle_closes() {
        let (writer, reader) = pair("restart");
        assert_eq!(writer.next(), 1);
        drop(writer);
        let replacement = open("restart");
        assert_eq!(replacement.next(), 2);
        drop(reader);
        drop(replacement);
        assert_eq!(open("restart").next(), 1);
    }

    #[test]
    fn separate_views_share_complete_pose_columns_after_unlock() {
        let (mut writer, mut reader) = pair("columns");
        let id = writer.next();
        assert_eq!(id, 1);
        assert!(reader.read(0).is_none());
        assert!(reader.read(id).is_none());
        let p = [1.5, -4., 3.25];
        let q = [0.5, -0.5, 0.5, 0.5];
        {
            let write = writer.lock(id).unwrap();
            write.data.id = id;
            write.data.len = ROWS as u32;
            write.data.positions[..3].copy_from_slice(&p);
            write.data.rotations[..4].copy_from_slice(&q);
            assert!(reader.read(id).is_none());
            write.data.positions[(ROWS - 1) * 3..].copy_from_slice(&q[..3]);
            write.data.rotations[(ROWS - 1) * 4..].copy_from_slice(&[0., 1., 0., 0.]);
        }
        drop(writer);
        let read = reader.read(id).unwrap();
        assert_eq!(read.data.id, id);
        assert_eq!(read.data.len as usize, ROWS);
        assert_eq!(&read.data.positions[..3], &p);
        assert_eq!(&read.data.rotations[..4], &q);
        assert_eq!(&read.data.positions[(ROWS - 1) * 3..], &q[..3]);
        assert_eq!(&read.data.rotations[(ROWS - 1) * 4..], &[0., 1., 0., 0.]);
    }

    #[test]
    fn only_committed_live_frames_advance_the_reader() {
        let (mut writer, mut reader) = pair("commit");
        assert_eq!(reader.latest(), 0);
        let pose = [1., -2., 3., 0., 0., 0., 1.];
        let first = writer
            .publish(0, true, |data| {
                data.len = 0;
                data.sim_time = 0.5;
                data.link_count = LINKS as u32;
                data.links[LINKS - 1] = pose;
                assert_eq!(reader.latest(), 0);
            })
            .unwrap();
        assert_eq!(reader.latest(), first);
        {
            let frame = reader.read(first).unwrap();
            assert_eq!(frame.data.layout, first);
            assert_eq!(frame.data.sim_time, 0.5);
            assert_eq!(frame.data.link_count as usize, LINKS);
            assert_eq!(frame.data.links[LINKS - 1], pose);
        }
        let second = writer
            .publish(first, true, |data| {
                data.sim_time = 1.;
                assert_eq!(reader.latest(), first);
            })
            .unwrap();
        assert_eq!(reader.latest(), second);
        assert_eq!(reader.read(second).unwrap().data.layout, first);
        writer.stop();
        assert_eq!(reader.latest(), 0);
        assert!(reader.read(second).is_some());
    }

    #[test]
    fn paused_frames_clear_live_motion_and_new_layouts_have_distinct_ids() {
        let (mut writer, mut reader) = pair("pause");
        let active = writer.publish(0, true, |_| {}).unwrap();
        let paused = writer.publish(active, false, |_| {}).unwrap();
        assert_eq!(reader.latest(), 0);
        assert_eq!(reader.read(paused).unwrap().data.layout, active);
        let resumed = writer.publish(0, true, |_| {}).unwrap();
        assert_ne!(resumed, active);
        assert_eq!(reader.latest(), resumed);
        assert_eq!(reader.read(resumed).unwrap().data.layout, resumed);
        let busy = reader.lock(resumed + 1).unwrap();
        let skipped = writer.publish(resumed, true, |_| panic!("busy slot"));
        assert!(skipped.is_none());
        drop(busy);
        assert_eq!(reader.latest(), resumed);
    }

    #[test]
    fn wrap_skips_a_busy_slot_and_expires_only_replaced_ids() {
        let (mut writer, mut reader) = pair("wrap");
        let first = writer.next();
        writer.lock(first).unwrap().data.id = first;
        let held = reader.read(first).unwrap();
        for _ in 1..SLOTS {
            let id = writer.next();
            writer.lock(id).unwrap().data.id = id;
        }
        let skipped = writer.next();
        assert_eq!(skipped, first + SLOTS as u32);
        assert!(writer.lock(skipped).is_none());
        let next = writer.next();
        writer.lock(next).unwrap().data.id = next;
        assert_eq!(held.data.id, first);
        drop(held);

        assert!(reader.read(skipped).is_none());
        assert!(reader.read(first).is_some());
        assert!(reader.read(first + 1).is_none());
        assert!(reader.read(next).is_some());
        assert_eq!(reader.next(), next + 1);
    }
}
