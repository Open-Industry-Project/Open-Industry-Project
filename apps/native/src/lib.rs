//! Rust owns the window, project services, workers and the native swapchain.
//! The editor in Chromium receives only the UI origin and the command port.
mod chromium;
mod host;
mod http;
mod legacy;
mod link;
mod network_path;
mod placement;
mod platform;
mod project_files;
mod ring;
mod services;
mod simulation;
mod update;
mod viewport;

use std::{env, net::SocketAddr, path::PathBuf, sync::Arc};
#[cfg(windows)]
use windows::Win32::{
    Foundation::{COLORREF, HWND},
    Graphics::Gdi::{CreateSolidBrush, DeleteObject, HGDIOBJ, InvalidateRect},
    UI::WindowsAndMessaging::{GCLP_HBRBACKGROUND, SetClassLongPtrW},
};
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::*;
#[cfg(windows)]
use winit::{
    dpi::PhysicalSize,
    platform::windows::{IconExtWindows, WindowAttributesExtWindows, WindowExtWindows},
    raw_window_handle::{HasWindowHandle, RawWindowHandle},
    window::{Icon, Theme},
};
use winit::{
    dpi::{LogicalSize, PhysicalPosition},
    event_loop::ActiveEventLoop,
    window::Window,
};

#[cfg(unix)]
pub use chromium::run_main;

type Result<T> = std::result::Result<T, String>;

struct Options {
    bench: Option<PathBuf>,
    project: Option<PathBuf>,
    open_targets: Vec<PathBuf>,
    link: Option<link::Link>,
    dev: Option<SocketAddr>,
    placement: placement::Placement,
    dist: Option<PathBuf>,
}

impl Options {
    fn read() -> Result<Self> {
        let mut size = None;
        let mut bench = None;
        let mut project = None;
        let mut open_targets = Vec::new();
        let mut link = None;
        let mut dev_url = env::var("OIP_DEV_URL").ok();
        let mut args = env::args().skip(1);
        while let Some(flag) = args.next() {
            if link::is_link(&flag) {
                link = link::Link::parse(&flag);
                continue;
            }
            if !flag.starts_with('-') {
                let raw = PathBuf::from(&flag);
                let resolved = if raw.is_absolute() {
                    raw
                } else {
                    env::current_dir().map(|d| d.join(&raw)).unwrap_or(raw)
                };
                open_targets.push(resolved);
                continue;
            }
            // The AppImage adds this where the system refuses Chromium's sandbox.
            if flag == "--no-sandbox" {
                return Err("This system does not let the AppImage protect itself with Chromium's sandbox. Install the .deb package instead, from https://www.openindustryproject.org/#desktop".into());
            }
            // The Windows installer starts the app with this after an update. It has no value.
            if flag == "--updated" { continue; }
            let value = args
                .next()
                .ok_or_else(|| format!("Missing {flag} argument"))?;
            match flag.as_str() {
                "--bench" => bench = Some(PathBuf::from(value)),
                "--dev" => dev_url = Some(value),
                "--project" if project.is_none() && !value.is_empty() => {
                    let path = PathBuf::from(value);
                    // The starter moves to its own folder before this runs.
                    if !path.is_absolute() {
                        return Err(format!("--project needs the full path, not {}", path.display()));
                    }
                    project = Some(path);
                }
                "--project" => return Err("Expected one --project folder or file".into()),
                "--width" => {
                    size.get_or_insert(placement::DEFAULT_SIZE).width = value.parse().map_err(|_| "Invalid width")?;
                }
                "--height" => {
                    size.get_or_insert(placement::DEFAULT_SIZE).height = value.parse().map_err(|_| "Invalid height")?;
                }
                _ => return Err(format!("Unknown flag {flag}")),
            }
        }
        let exe = env::current_exe().map_err(|e| e.to_string())?;
        let bundled = exe.parent().unwrap().join("dist");
        let packaged = bundled.exists();
        let dev = host::dev_upstream(dev_url.as_deref(), bench.is_some(), packaged)?;
        let candidate = if packaged {
            bundled
        } else {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../dist")
        };
        let dist = if candidate.join("app/index.html").is_file() {
            Some(candidate.canonicalize().map_err(|e| e.to_string())?)
        } else if dev.is_some() {
            None
        } else {
            return Err(
                "Editor not found. Run npm run native:build from the repository root.".into(),
            );
        };
        Ok(Self {
            placement: placement::Placement::load(bench.is_some(), size)?,
            bench,
            project,
            open_targets,
            link,
            dev,
            dist,
        })
    }
}

impl Options {
    fn open(&mut self, event_loop: &ActiveEventLoop) -> Result<(Arc<Window>, chromium::frame::Frame, host::Host)> {
        let bench = self.bench.is_some();
        self.placement.fit(event_loop);
        let mut attributes = Window::default_attributes()
            .with_title("Open Industry Project · Native")
            .with_inner_size(self.placement.size)
            .with_min_inner_size(LogicalSize::new(600, 400))
            .with_visible(false)
            .with_active(!bench);
        #[cfg(windows)]
        {
            attributes = attributes
                .with_clip_children(false)
                .with_drag_and_drop(false);
        }
        if bench {
            attributes = attributes.with_position(PhysicalPosition::new(-18000, -18000));
        } else if let Some(position) = self.placement.position {
            attributes = attributes.with_position(position);
        }
        let window = event_loop
            .create_window(attributes)
            .map_err(|e| e.to_string())?;
        let window = Arc::new(window);
        let frame = chromium::frame::Frame::new(&window, chromium::frame::MAIN_BAR_HEIGHT, Some(self.placement.size));
        backdrop(&window);
        set_icon(&window);
        if self.placement.maximized {
            window.set_maximized(true);
        }
        window.set_visible(true);
        let target = viewport::Target::new(window.clone())?;
        let host = host::Host::start(
            target,
            self.dist.clone(),
            self.dev,
            self.bench.clone(),
            self.project.as_deref(),
            &self.open_targets,
            self.profile()?,
        )?;
        Ok((window, frame, host))
    }

    /// Chromium's folder, with the projects that the editor keeps itself.
    fn profile(&self) -> Result<PathBuf> {
        let path = match &self.bench {
            // A test starts the app a second time on the profile of the first.
            Some(dir) => dir.join(env::var("OIP_BENCH_PROFILE").unwrap_or_else(|_| format!("profile-{}", std::process::id()))),
            None => platform::app_data_dir()?.join("NativeCEF"),
        };
        let path = std::path::absolute(path).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        Ok(path)
    }

    /// A person's own start of a staged build, not a test or a development server.
    #[cfg(all(unix, not(target_os = "macos")))]
    fn installed(&self) -> bool {
        self.bench.is_none() && self.dev.is_none()
            && env::current_exe().is_ok_and(|exe| exe.with_file_name("dist").is_dir())
    }

    fn url(&self, app: &str) -> String {
        let scene = if self.project.is_some() { "scene=native" } else { "scene=demo" };
        let opens = self.link.as_ref().map(|link| link.query.as_str()).filter(|query| !query.is_empty()).unwrap_or(scene);
        format!("{app}?{opens}&webgpu{}", if self.bench.is_some() { "&hook&gfx=high" } else { "" })
    }
}

fn handle(window: &Window) -> isize {
    #[cfg(windows)]
    {
        match window.window_handle().map(|h| h.as_raw()) {
            Ok(RawWindowHandle::Win32(handle)) => handle.hwnd.get(),
            _ => 0,
        }
    }
    #[cfg(unix)]
    {
        (u64::from(window.id()) | 1) as isize
    }
}

/// The colour of the window where neither the viewport nor the editor has
/// drawn yet. Windows would leave it white, with black where it grew. All
/// windows of the program share it.
#[cfg(windows)]
fn backdrop(window: &Window) {
    let hwnd = HWND(handle(window) as _);
    // The viewport's own background in viewport.css, as blue, green and red.
    let colour = COLORREF(if window.theme() == Some(Theme::Dark) { 0x131110 } else { 0xffffff });
    // SAFETY: the class keeps the brush, and gives back the one before it.
    unsafe {
        let last = SetClassLongPtrW(hwnd, GCLP_HBRBACKGROUND, CreateSolidBrush(colour).0 as _);
        if last != 0 { let _ = DeleteObject(HGDIOBJ(last as _)); }
        let _ = InvalidateRect(Some(hwnd), None, true);
    }
}

#[cfg(unix)]
fn backdrop(_window: &Window) {}

/// Show the program's own icon. scripts/lib/nativeCef.mjs puts it there.
#[cfg(windows)]
fn set_icon(window: &Window) {
    let icon = |size: f64| {
        let size = (size * window.scale_factor()).round() as u32;
        Icon::from_resource(32512, Some(PhysicalSize::new(size, size))).ok()
    };
    window.set_window_icon(icon(16.));
    window.set_taskbar_icon(icon(32.));
}

#[cfg(unix)]
fn set_icon(_window: &Window) {}

/// The box belongs to the window, which takes no input until the answer.
fn ask(window: &Window, text: &str, choice: bool, warning: bool) -> bool {
    #[cfg(windows)]
    {
        let mut style = if choice { MB_OKCANCEL } else { MB_OK };
        if warning {
            style |= MB_ICONWARNING | MB_DEFBUTTON2;
        }
        let text: Vec<_> = text.encode_utf16().chain([0]).collect();
        // SAFETY: both strings are terminated and live for the modal prompt.
        unsafe { MessageBoxW(handle(window) as _, text.as_ptr(), windows_sys::w!("Open Industry Project"), style) == IDOK }
    }
    #[cfg(unix)]
    {
        let _ = (window, warning);
        if choice {
            platform::confirm_dialog(text)
        } else {
            platform::report_error(text);
            true
        }
    }
}

fn report(error: &str) {
    if !env::args().any(|a| a == "--bench") {
        platform::report_error(error);
    } else {
        eprintln!("{error}");
    }
}
