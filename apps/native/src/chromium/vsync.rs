//! Display-synced BeginFrame clock for windowless Chromium browsers.
//!
//! CEF's built-in OSR frame timer runs at an integer Hz without phase lock to
//! the compositor, causing beat-frequency judder against the native swapchain.
//! Waiting on DWM VBlank keeps Chromium's requestAnimationFrame in step with
//! the monitor, including fractional refresh rates like 59.94 and 119.88 Hz.
use cef::{BrowserHost, ImplBrowserHost};
use std::{
    collections::HashMap,
    sync::{Arc, Condvar, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
#[cfg(windows)]
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::null,
};
#[cfg(windows)]
use windows::Win32::Graphics::Dwm::DwmFlush;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, CreateWaitableTimerExW, INFINITE, SetWaitableTimer,
    TIMER_ALL_ACCESS, WaitForSingleObject,
};

struct State {
    stop: bool,
    hosts: HashMap<i32, (BrowserHost, Duration)>,
}

pub(super) struct Vsync {
    state: Arc<(Mutex<State>, Condvar)>,
    thread: Option<JoinHandle<()>>,
}

fn clamp_period(period: Duration) -> Duration {
    period.clamp(Duration::from_millis(1), Duration::from_millis(100))
}

#[cfg(windows)]
fn create_timer() -> Option<OwnedHandle> {
    // SAFETY: creates a local anonymous waitable timer owned by the vsync thread.
    let raw = unsafe {
        CreateWaitableTimerExW(
            null(),
            null(),
            CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
            TIMER_ALL_ACCESS,
        )
    };
    (!raw.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(raw) })
}

#[cfg(windows)]
fn sleep_fallback(timer: Option<&OwnedHandle>, fallback: Duration, next: &mut Option<Instant>) {
    let now = Instant::now();
    let target = match *next {
        Some(t) if t > now && t.duration_since(now) <= fallback * 2 => t,
        _ => now + fallback,
    };
    if let Some(wait) = target.checked_duration_since(now) {
        let slept = timer.is_some_and(|handle| {
            let due = -(wait.as_nanos().div_ceil(100) as i64);
            let raw = handle.as_raw_handle();
            // SAFETY: handle stays open for the duration of SetWaitableTimer and WaitForSingleObject.
            unsafe {
                SetWaitableTimer(raw, &due, 0, None, null(), 0) != 0
                    && WaitForSingleObject(raw, INFINITE) == 0
            }
        });
        if !slept {
            thread::sleep(wait);
        }
    }
    *next = Some(target + fallback);
}

/// Wait for the next compositor VBlank. Falls back to a high-resolution timer
/// if DWM is unavailable or returns immediately twice in a row (such as a
/// disconnected RDP session) without skipping a VBlank right after the last tick.
#[cfg(windows)]
fn wait_vblank(
    timer: Option<&OwnedHandle>,
    fallback: Duration,
    fast_streak: &mut u8,
    next: &mut Option<Instant>,
) {
    let start = Instant::now();
    // SAFETY: DwmFlush takes no pointers and is safe to call from a dedicated thread.
    let ok = unsafe { DwmFlush() }.is_ok();
    if !ok {
        *fast_streak = 0;
        sleep_fallback(timer, fallback, next);
        return;
    }
    if start.elapsed() < Duration::from_micros(500) {
        *fast_streak = fast_streak.saturating_add(1);
        if *fast_streak >= 2 {
            sleep_fallback(timer, fallback, next);
        }
    } else {
        *fast_streak = 0;
        *next = Some(Instant::now() + fallback);
    }
}

#[cfg(unix)]
fn wait_vblank(
    _timer: Option<&()>,
    fallback: Duration,
    _fast_streak: &mut u8,
    next: &mut Option<Instant>,
) {
    let now = Instant::now();
    let target = match *next {
        Some(t) if t > now && t.duration_since(now) <= fallback * 2 => t,
        _ => now + fallback,
    };
    if let Some(wait) = target.checked_duration_since(now) {
        thread::sleep(wait);
    }
    *next = Some(target + fallback);
}

impl Vsync {
    pub fn new() -> Self {
        let state = Arc::new((
            Mutex::new(State {
                stop: false,
                hosts: HashMap::new(),
            }),
            Condvar::new(),
        ));
        let shared = Arc::clone(&state);
        let thread = thread::Builder::new()
            .name("cef-vsync".into())
            .spawn(move || {
                crate::platform::boost_thread_priority();
                #[cfg(windows)]
                let timer = create_timer();
                #[cfg(unix)]
                let timer: Option<()> = None;
                let mut fast_streak = 0u8;
                let mut next = None;
                loop {
                    let fallback = {
                        let (lock, wake) = &*shared;
                        let mut guard = lock.lock().unwrap();
                        while !guard.stop && guard.hosts.is_empty() {
                            guard = wake.wait(guard).unwrap();
                            fast_streak = 0;
                            next = None;
                        }
                        if guard.stop {
                            break;
                        }
                        guard
                            .hosts
                            .values()
                            .map(|(_, step)| *step)
                            .min()
                            .unwrap_or(Duration::from_millis(16))
                    };
                    wait_vblank(timer.as_ref(), fallback, &mut fast_streak, &mut next);
                    let hosts: Vec<BrowserHost> = {
                        let (lock, _) = &*shared;
                        let guard = lock.lock().unwrap();
                        if guard.stop {
                            break;
                        }
                        guard.hosts.values().map(|(host, _)| host.clone()).collect()
                    };
                    for host in hosts {
                        host.send_external_begin_frame();
                    }
                }
            })
            .ok();
        Self { state, thread }
    }

    pub fn set(&self, id: i32, host: BrowserHost, period: Duration, active: bool) {
        let (lock, wake) = &*self.state;
        let mut guard = lock.lock().unwrap();
        if active {
            let empty = guard.hosts.is_empty();
            guard.hosts.insert(id, (host, clamp_period(period)));
            if empty {
                wake.notify_all();
            }
        } else {
            guard.hosts.remove(&id);
        }
    }

    pub fn remove(&self, id: i32) {
        self.state.0.lock().unwrap().hosts.remove(&id);
    }

    pub fn clear(&self) {
        self.state.0.lock().unwrap().hosts.clear();
    }
}

impl Drop for Vsync {
    fn drop(&mut self) {
        {
            let (lock, wake) = &*self.state;
            let mut guard = lock.lock().unwrap();
            guard.stop = true;
            guard.hosts.clear();
            wake.notify_all();
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
