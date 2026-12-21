//! The main window's restore bounds are in physical pixels, including on mixed-DPI desktops.
use serde_json::{Value, json};
use std::{fs, path::PathBuf};
use winit::{
    dpi::{PhysicalPosition, PhysicalSize},
    event_loop::ActiveEventLoop,
    window::Window,
};

pub const DEFAULT_SIZE: PhysicalSize<u32> = PhysicalSize::new(1440, 900);

pub struct Placement {
    pub size: PhysicalSize<u32>,
    pub position: Option<PhysicalPosition<i32>>,
    pub maximized: bool,
    file: Option<PathBuf>,
}

impl Placement {
    pub fn load(bench: bool, requested: Option<PhysicalSize<u32>>) -> crate::Result<Self> {
        if bench || requested.is_some() {
            return Ok(Self {
                size: requested.unwrap_or(DEFAULT_SIZE),
                position: None,
                maximized: false,
                file: None,
            });
        }
        let file = crate::platform::app_data_dir()?.join("Native/window-state.json");
        Ok(Self::restore(file))
    }

    fn restore(file: PathBuf) -> Self {
        let mut placement = Self {
            size: DEFAULT_SIZE,
            position: None,
            maximized: true,
            file: Some(file.clone()),
        };
        if let Ok(bytes) = fs::read(file) {
            placement.read(&bytes);
        }
        placement
    }

    fn read(&mut self, bytes: &[u8]) -> Option<()> {
        let data: Value = serde_json::from_slice(bytes).ok()?;
        let width = u32::try_from(data["width"].as_u64()?).ok()?;
        let height = u32::try_from(data["height"].as_u64()?).ok()?;
        if width == 0 || height == 0 || width > i32::MAX as u32 || height > i32::MAX as u32 {
            return None;
        }
        let position = match &data["position"] {
            Value::Null => None,
            p => Some(PhysicalPosition::new(
                i32::try_from(p["x"].as_i64()?).ok()?,
                i32::try_from(p["y"].as_i64()?).ok()?,
            )),
        };
        self.maximized = data["maximized"].as_bool()?;
        self.size = PhysicalSize::new(width, height);
        self.position = position;
        Some(())
    }

    pub fn fit(&mut self, events: &ActiveEventLoop) {
        if self.file.is_none() {
            return;
        }
        let monitor = self.position.and_then(|at| {
            events
                .available_monitors()
                .find(|m| reachable(at, m.position(), m.size()))
        });
        if monitor.is_none() {
            self.position = None;
        }
        if let Some(screen) = monitor.or_else(|| events.primary_monitor()) {
            self.size.width = self.size.width.min(screen.size().width);
            self.size.height = self.size.height.min(screen.size().height);
        }
    }

    pub fn observe(&mut self, window: &Window) {
        if self.file.is_none()
            || window.fullscreen().is_some()
            || window.is_minimized() == Some(true)
        {
            return;
        }
        // WM_MOVE can arrive before WM_SIZE updates winit's maximized flag.
        #[cfg(windows)]
        // SAFETY: the live window owns the handle for the duration of the call.
        let maximized = unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::IsZoomed(crate::handle(window) as _) != 0
        };
        #[cfg(unix)]
        let maximized = window.is_maximized();
        self.maximized = maximized;
        if !self.maximized {
            self.position = window.outer_position().ok();
            self.size = window.inner_size();
        }
    }

    pub fn save(&self) -> std::io::Result<()> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        let data = json!({
            "maximized": self.maximized,
            "position": self.position.map(|p| json!({"x":p.x, "y":p.y})),
            "width": self.size.width,
            "height": self.size.height,
        });
        fs::create_dir_all(file.parent().unwrap())?;
        crate::project_files::replace_file(file, data.to_string().as_bytes())
    }
}

// Leave a grip on the title bar after a monitor is unplugged.
pub fn reachable(
    at: PhysicalPosition<i32>,
    origin: PhysicalPosition<i32>,
    screen: PhysicalSize<u32>,
) -> bool {
    let x = i64::from(at.x) + 60 - i64::from(origin.x);
    let y = i64::from(at.y) + 15 - i64::from(origin.y);
    (0..i64::from(screen.width)).contains(&x) && (0..i64::from(screen.height)).contains(&y)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_launch_and_invalid_settings_start_maximized() {
        let file = std::env::temp_dir().join(crate::platform::random_hex::<16>().unwrap());
        let mut placement = Placement::restore(file);
        for bytes in [
            &b"{"[..],
            br#"{"maximized":false,"width":0,"height":700}"#,
            br#"{"maximized":false,"width":1000,"height":700,"position":{"x":22}}"#,
        ] {
            assert!(placement.read(bytes).is_none());
            assert!(placement.maximized);
            assert_eq!(placement.size, DEFAULT_SIZE);
            assert_eq!(placement.position, None);
        }
    }

    #[test]
    fn restore_bounds_survive_a_maximized_restart() {
        let file = std::env::temp_dir().join(crate::platform::random_hex::<16>().unwrap());
        let mut placement = Placement::restore(file.clone());
        let at = Some(PhysicalPosition::new(-1450, 50));
        let size = PhysicalSize::new(1080, 720);
        placement.position = at;
        placement.size = size;
        for maximized in [false, true] {
            placement.maximized = maximized;
            placement.save().unwrap();
            placement = Placement::restore(file.clone());
            assert_eq!(placement.maximized, maximized);
            assert_eq!(placement.position, at);
            assert_eq!(placement.size, size);
        }
        fs::remove_file(file).unwrap();
    }

    #[test]
    fn explicit_sizes_and_benchmarks_leave_preferences_alone() {
        let size = PhysicalSize::new(1200, 800);
        for (bench, requested) in [(true, None), (true, Some(size)), (false, Some(size))] {
            let placement = Placement::load(bench, requested).unwrap();
            assert!(!placement.maximized);
            assert_eq!(placement.size, requested.unwrap_or(DEFAULT_SIZE));
            assert!(placement.file.is_none());
        }
    }

    #[test]
    fn title_bar_must_be_on_a_connected_monitor() {
        let screen = PhysicalSize::new(1920, 1080);
        let at = PhysicalPosition::new(-1450, 50);
        assert!(reachable(at, PhysicalPosition::new(-1920, 0), screen));
        assert!(!reachable(at, PhysicalPosition::new(0, 0), screen));
        assert!(!reachable(PhysicalPosition::new(i32::MAX, 0), at, screen));
    }
}
