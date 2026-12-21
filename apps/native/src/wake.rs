//! Wait for commands and, when running, a motion event or an absolute deadline.
//! Events coalesce. The queue and the ring hold the authoritative work.
#[cfg(windows)]
mod imp {
    use std::{
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr::{null, null_mut},
        sync::{Arc, mpsc},
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::*,
    };

    #[derive(Clone)]
    pub struct Event(pub(crate) Arc<OwnedHandle>);

    impl Event {
        pub fn new(name: Option<&str>) -> Result<Self, String> {
            let name = name.map(|s| s.encode_utf16().chain([0]).collect::<Vec<_>>());
            // SAFETY: the optional UTF-16 name outlives CreateEventW. Each
            // successful open transfers one auto-reset event handle to us.
            let raw = unsafe {
                CreateEventW(null(), 0, 0, name.as_ref().map_or(null(), |s| s.as_ptr()))
            };
            if raw.is_null() {
                return Err(std::io::Error::last_os_error().to_string());
            }
            Ok(Self(Arc::new(unsafe { OwnedHandle::from_raw_handle(raw) })))
        }

        pub fn notify(&self) {
            // SAFETY: the shared handle stays open for this call.
            unsafe { SetEvent(self.0.as_raw_handle()) };
        }
    }

    pub struct Wait {
        pub commands: Event,
        timer: Option<OwnedHandle>,
    }

    impl Wait {
        pub fn new() -> Result<Self, String> {
            // A normal Windows timeout can round a short sleep to a whole
            // system tick. Keep high resolution local to this waiting thread.
            let raw = unsafe {
                CreateWaitableTimerExW(
                    null(),
                    null(),
                    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                    TIMER_ALL_ACCESS,
                )
            };
            Ok(Self {
                commands: Event::new(None)?,
                timer: (!raw.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(raw) }),
            })
        }

        pub fn receive<T>(
            &self,
            rx: &mpsc::Receiver<T>,
            timeout: Duration,
            motion: Option<&Event>,
        ) -> Result<T, mpsc::RecvTimeoutError> {
            use mpsc::{RecvTimeoutError::*, TryRecvError};
            let deadline = Instant::now() + timeout;
            let mut handles: [HANDLE; 3] = [self.commands.0.as_raw_handle(), null_mut(), null_mut()];
            let mut count = 1;
            if let Some(event) = motion {
                handles[count] = event.0.as_raw_handle();
                count += 1;
            }
            loop {
                match rx.try_recv() {
                    Ok(job) => return Ok(job),
                    Err(TryRecvError::Disconnected) => return Err(Disconnected),
                    Err(TryRecvError::Empty) => {}
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(Timeout);
                }
                let mut n = count;
                if remaining < Duration::from_millis(100)
                    && let Some(timer) = &self.timer
                {
                    let due = -(remaining.as_nanos().div_ceil(100) as i64);
                    // SAFETY: a negative relative due time arms one event.
                    // The timer belongs to this receiver. No callback can outlive it.
                    let raw = timer.as_raw_handle();
                    if unsafe { SetWaitableTimer(raw, &due, 0, None, null(), 0) } != 0 {
                        handles[n] = raw;
                        n += 1;
                    }
                }
                // SAFETY: all n handles stay open across the wait. Commands have
                // priority, including when the timer and motion signal coincide.
                let ms = remaining
                    .as_millis()
                    .saturating_add(1)
                    .min(u32::MAX as u128 - 1) as u32;
                match unsafe { WaitForMultipleObjects(n as u32, handles.as_ptr(), 0, ms) } {
                    WAIT_OBJECT_0 => continue,
                    WAIT_TIMEOUT | 1 | 2 => return rx.recv_timeout(Duration::ZERO),
                    _ => return rx.recv_timeout(remaining),
                }
            }
        }
    }
}

#[cfg(unix)]
mod imp {
    use std::{
        ffi::CString,
        os::fd::{AsRawFd, FromRawFd, OwnedFd},
        sync::{Arc, mpsc},
        time::{Duration, Instant},
    };

    fn sanitize(name: &str) -> String {
        name.chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect()
    }

    fn set_nonblock(fd: i32) {
        // SAFETY: valid open file descriptor.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags >= 0 {
                libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
        }
    }

    struct Inner {
        read_fd: OwnedFd,
        write_fd: Option<OwnedFd>,
    }

    impl Inner {
        fn write_raw(&self) -> i32 {
            self.write_fd
                .as_ref()
                .map_or(self.read_fd.as_raw_fd(), AsRawFd::as_raw_fd)
        }
    }

    #[derive(Clone)]
    pub struct Event(Arc<Inner>);

    impl Event {
        pub fn new(name: Option<&str>) -> Result<Self, String> {
            if let Some(name) = name {
                let path = std::env::temp_dir().join(format!("oip-wake-{}", sanitize(name)));
                let cpath = CString::new(path.to_string_lossy().as_bytes())
                    .map_err(|_| "Invalid wake event name")?;
                // SAFETY: valid C string; EEXIST means the peer already created the FIFO.
                unsafe {
                    if libc::mkfifo(cpath.as_ptr(), 0o600) != 0 {
                        let err = std::io::Error::last_os_error();
                        if err.raw_os_error() != Some(libc::EEXIST) {
                            return Err(err.to_string());
                        }
                    }
                    let fd = libc::open(cpath.as_ptr(), libc::O_RDWR | libc::O_NONBLOCK | libc::O_CLOEXEC);
                    if fd < 0 {
                        return Err(std::io::Error::last_os_error().to_string());
                    }
                    Ok(Self(Arc::new(Inner {
                        read_fd: OwnedFd::from_raw_fd(fd),
                        write_fd: None,
                    })))
                }
            } else {
                let mut fds = [0i32; 2];
                // SAFETY: fds has space for two descriptors.
                unsafe {
                    if libc::pipe(fds.as_mut_ptr()) != 0 {
                        return Err(std::io::Error::last_os_error().to_string());
                    }
                    for fd in fds {
                        set_nonblock(fd);
                        libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
                    }
                    Ok(Self(Arc::new(Inner {
                        read_fd: OwnedFd::from_raw_fd(fds[0]),
                        write_fd: Some(OwnedFd::from_raw_fd(fds[1])),
                    })))
                }
            }
        }

        pub fn notify(&self) {
            let b = 1u8;
            // SAFETY: non-blocking write of 1 byte; EAGAIN coalesces with pending wakeups.
            unsafe {
                let _ = libc::write(self.0.write_raw(), (&raw const b).cast(), 1);
            }
        }

        fn drain(&self) {
            let mut buf = [0u8; 64];
            let fd = self.0.read_fd.as_raw_fd();
            // SAFETY: non-blocking read drains all coalesced wakeup bytes.
            while unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) } > 0 {}
        }

        #[cfg(test)]
        pub(crate) fn as_raw_fd(&self) -> i32 {
            self.0.read_fd.as_raw_fd()
        }
    }

    pub struct Wait {
        pub commands: Event,
    }

    impl Wait {
        pub fn new() -> Result<Self, String> {
            Ok(Self { commands: Event::new(None)? })
        }

        pub fn receive<T>(
            &self,
            rx: &mpsc::Receiver<T>,
            timeout: Duration,
            motion: Option<&Event>,
        ) -> Result<T, mpsc::RecvTimeoutError> {
            use mpsc::{RecvTimeoutError::*, TryRecvError};
            let deadline = Instant::now() + timeout;
            loop {
                match rx.try_recv() {
                    Ok(job) => return Ok(job),
                    Err(TryRecvError::Disconnected) => return Err(Disconnected),
                    Err(TryRecvError::Empty) => {}
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(Timeout);
                }
                let mut fds = [
                    libc::pollfd {
                        fd: self.commands.0.read_fd.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    },
                    libc::pollfd {
                        fd: motion.map_or(-1, |m| m.0.read_fd.as_raw_fd()),
                        events: libc::POLLIN,
                        revents: 0,
                    },
                ];
                let count = if motion.is_some() { 2 } else { 1 };
                let ms = remaining.as_millis().saturating_add(1).min(i32::MAX as u128) as i32;
                // SAFETY: pollfd slice has `count` live entries.
                let rc = unsafe { libc::poll(fds.as_mut_ptr(), count, ms) };
                if fds[0].revents & libc::POLLIN != 0 {
                    self.commands.drain();
                    continue;
                }
                if count == 2 && fds[1].revents & libc::POLLIN != 0 {
                    if let Some(m) = motion {
                        m.drain();
                    }
                    return rx.recv_timeout(Duration::ZERO);
                }
                if rc == 0 {
                    return rx.recv_timeout(Duration::ZERO);
                }
            }
        }
    }
}

pub use imp::{Event, Wait};
