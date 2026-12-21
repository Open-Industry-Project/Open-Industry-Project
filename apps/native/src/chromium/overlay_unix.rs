//! Shared CPU/GPU overlay buffer store for Unix (macOS Metal and Linux Vulkan).
//! CEF paints premultiplied BGRA frames here; the wgpu viewport composites them
//! over the 3D scene into a single tear-free swapchain present.
use super::overlay::Paint;
use cef::{AcceleratedPaintInfo, Rect};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
};

type CaptureReply = std::sync::mpsc::SyncSender<Option<(u32, u32, Vec<u8>)>>;

struct PlaneData {
    version: u64,
    view_size: (u32, u32),
    view_bgra: Vec<u8>,
    popup_pos: (i32, i32),
    popup_size: (u32, u32),
    popup_bgra: Vec<u8>,
    wake: Option<crate::ring::wake::Event>,
    captures: Vec<CaptureReply>,
}

impl Default for PlaneData {
    fn default() -> Self {
        Self {
            version: 0,
            view_size: (0, 0),
            view_bgra: Vec::new(),
            popup_pos: (0, 0),
            popup_size: (0, 0),
            popup_bgra: Vec::new(),
            wake: None,
            captures: Vec::new(),
        }
    }
}

fn registry() -> &'static Mutex<HashMap<isize, Arc<Mutex<PlaneData>>>> {
    static MAP: OnceLock<Mutex<HashMap<isize, Arc<Mutex<PlaneData>>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn entry(hwnd: isize) -> Arc<Mutex<PlaneData>> {
    let mut map = registry().lock().unwrap();
    Arc::clone(map.entry(hwnd).or_insert_with(|| Arc::new(Mutex::new(PlaneData::default()))))
}

pub(crate) fn register_wake(hwnd: isize, wake: crate::ring::wake::Event) {
    let data = entry(hwnd);
    let mut guard = data.lock().unwrap();
    guard.wake = Some(wake);
    if guard.version > 0
        && let Some(ev) = &guard.wake
    {
        ev.notify();
    }
}

pub(crate) fn version(hwnd: isize) -> u64 {
    registry()
        .lock()
        .unwrap()
        .get(&hwnd)
        .map_or(0, |d| d.lock().unwrap().version)
}

pub(crate) struct FrameSnapshot {
    pub version: u64,
    pub view_size: (u32, u32),
    pub view_bgra: Vec<u8>,
    pub popup: Option<((i32, i32), (u32, u32), Vec<u8>)>,
}

pub(crate) fn read_frame(hwnd: isize) -> Option<FrameSnapshot> {
    let data = registry().lock().unwrap().get(&hwnd).cloned()?;
    let guard = data.lock().unwrap();
    if guard.view_size.0 == 0 || guard.view_size.1 == 0 || guard.view_bgra.is_empty() {
        return None;
    }
    let popup = (guard.popup_size.0 > 0 && guard.popup_size.1 > 0 && !guard.popup_bgra.is_empty())
        .then(|| (guard.popup_pos, guard.popup_size, guard.popup_bgra.clone()));
    Some(FrameSnapshot {
        version: guard.version,
        view_size: guard.view_size,
        view_bgra: guard.view_bgra.clone(),
        popup,
    })
}

pub(crate) fn capture_pending(hwnd: isize) -> bool {
    registry()
        .lock()
        .unwrap()
        .get(&hwnd)
        .is_some_and(|d| !d.lock().unwrap().captures.is_empty())
}

pub(crate) fn take_captures(hwnd: isize) -> Vec<CaptureReply> {
    let Some(data) = registry().lock().unwrap().get(&hwnd).cloned() else {
        return Vec::new();
    };
    std::mem::take(&mut data.lock().unwrap().captures)
}

/// Request a composited BGRA8 frame (3D viewport + CEF UI + popups) from the presenter thread.
/// Falls back to the CPU UI snapshot if no presenter is attached or it does not answer in time.
pub(crate) fn request_capture(hwnd: isize) -> Option<(u32, u32, Vec<u8>)> {
    let data = registry().lock().unwrap().get(&hwnd).cloned();
    if let Some(data) = data {
        let rx = {
            let mut guard = data.lock().unwrap();
            if let Some(wake) = guard.wake.clone() {
                let (tx, rx) = std::sync::mpsc::sync_channel(1);
                guard.captures.push(tx);
                wake.notify();
                Some(rx)
            } else {
                None
            }
        };
        if let Some(rx) = rx
            && let Ok(Some(frame)) = rx.recv_timeout(std::time::Duration::from_millis(500))
        {
            return Some(frame);
        }
    }
    snapshot(hwnd)
}

pub(crate) fn snapshot(hwnd: isize) -> Option<(u32, u32, Vec<u8>)> {
    let frame = read_frame(hwnd)?;
    let (w, h) = frame.view_size;
    let mut out = frame.view_bgra;
    if let Some(((px, py), (pw, ph), popup)) = frame.popup {
        let stride = w as usize * 4;
        let pstride = pw as usize * 4;
        for row in 0..ph as usize {
            let dy = py + row as i32;
            if dy < 0 || dy >= h as i32 {
                continue;
            }
            for col in 0..pw as usize {
                let dx = px + col as i32;
                if dx < 0 || dx >= w as i32 {
                    continue;
                }
                let si = row * pstride + col * 4;
                let di = dy as usize * stride + dx as usize * 4;
                let a = popup[si + 3] as u32;
                let inv = 255 - a;
                for c in 0..4 {
                    out[di + c] = (popup[si + c] as u32 + (out[di + c] as u32 * inv) / 255).min(255) as u8;
                }
            }
        }
    }
    Some((w, h, out))
}

pub(super) struct Overlay {
    hwnd: isize,
    data: Arc<Mutex<PlaneData>>,
}

impl Overlay {
    pub fn new(hwnd: isize) -> crate::Result<Self> {
        Ok(Self {
            hwnd,
            data: entry(hwnd),
        })
    }

    pub fn popup(&mut self, rect: Option<&Rect>, scale: f64) -> crate::Result<()> {
        let mut guard = self.data.lock().unwrap();
        if let Some(rect) = rect {
            guard.popup_pos = (
                (rect.x as f64 * scale).round() as i32,
                (rect.y as f64 * scale).round() as i32,
            );
        } else {
            guard.popup_size = (0, 0);
            guard.popup_bgra.clear();
        }
        guard.version = guard.version.wrapping_add(1);
        if let Some(wake) = &guard.wake {
            wake.notify();
        }
        Ok(())
    }

    pub fn release(&mut self) {}

    pub fn paint(&mut self, _info: &AcceleratedPaintInfo, _popup: bool) -> crate::Result<Paint> {
        Ok(Paint::default())
    }

    pub fn paint_pixels(&mut self, pixels: &[u8], size: (u32, u32), popup: bool) -> crate::Result<Paint> {
        let expected = size.0 as usize * size.1 as usize * 4;
        if expected == 0 || pixels.len() != expected {
            return Err("Invalid overlay frame dimensions".into());
        }
        let mut guard = self.data.lock().unwrap();
        if popup {
            guard.popup_size = size;
            guard.popup_bgra.clear();
            guard.popup_bgra.extend_from_slice(pixels);
        } else {
            guard.view_size = size;
            guard.view_bgra.clear();
            guard.view_bgra.extend_from_slice(pixels);
        }
        guard.version = guard.version.wrapping_add(1);
        if let Some(wake) = &guard.wake {
            wake.notify();
        }
        Ok(Paint { shown: true, ..Default::default() })
    }
}

impl Drop for Overlay {
    fn drop(&mut self) {
        registry().lock().unwrap().remove(&self.hwnd);
    }
}

/// Dedicated wgpu presenter for popped-out panel windows (which have no 3D Viewport).
pub(crate) struct PanelPresenter {
    stop: std::sync::mpsc::SyncSender<()>,
    wake: crate::ring::wake::Event,
    size: Arc<std::sync::atomic::AtomicU64>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl PanelPresenter {
    pub fn start(hwnd: isize, window: Arc<winit::window::Window>) -> crate::Result<Self> {
        use oip_renderer::acquire_surface_texture;
        use pollster::block_on;
        use std::time::Duration;

        #[cfg(target_os = "macos")]
        let backend = wgpu::Backend::Metal;
        #[cfg(not(target_os = "macos"))]
        let backend = wgpu::Backend::Vulkan;

        let mut options = wgpu::InstanceDescriptor::new_without_display_handle();
        options.backends = backend.into();
        let instance = wgpu::Instance::new(options);
        let surface = instance.create_surface(window.clone()).map_err(|e| e.to_string())?;
        let adapter = block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::LowPower,
            compatible_surface: Some(&surface),
            ..Default::default()
        }))
        .map_err(|e| e.to_string())?;
        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("Panel"),
            memory_hints: wgpu::MemoryHints::MemoryUsage,
            ..Default::default()
        }))
        .map_err(|e| e.to_string())?;
        let mut config = surface
            .get_default_config(&adapter, 1, 1)
            .ok_or("No presentation format available for panel")?;
        let caps = surface.get_capabilities(&adapter);
        config.format = caps
            .formats
            .into_iter()
            .find(|f| matches!(f, wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Rgba8Unorm))
            .ok_or("Panel surface needs an 8-bit unorm color format")?;
        config.present_mode = if caps.present_modes.contains(&wgpu::PresentMode::Mailbox) {
            wgpu::PresentMode::Mailbox
        } else {
            wgpu::PresentMode::Fifo
        };
        let initial = window.inner_size();
        config.width = initial.width.max(1);
        config.height = initial.height.max(1);
        surface.configure(&device, &config);
        let packed = (u64::from(config.width) << 32) | u64::from(config.height);
        let size = Arc::new(std::sync::atomic::AtomicU64::new(packed));
        let thread_size = Arc::clone(&size);

        let wait = crate::ring::wake::Wait::new()?;
        let wake = wait.commands.clone();
        register_wake(hwnd, wake.clone());
        let (stop, stop_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let thread = std::thread::Builder::new()
            .name("panel-present".into())
            .spawn(move || {
                let _window = window;
                let mut pass = crate::viewport::composite::OverlayPass::new(&device, config.format);
                let mut config = config;
                loop {
                    let dims = thread_size.load(std::sync::atomic::Ordering::Relaxed);
                    let w = ((dims >> 32) as u32).max(1);
                    let h = (dims as u32).max(1);
                    let resized = w != config.width || h != config.height;
                    if resized {
                        config.width = w;
                        config.height = h;
                        surface.configure(&device, &config);
                    }
                    if pass.dirty(hwnd) || resized {
                        if let Ok(Some(frame)) = acquire_surface_texture(&surface, &device, &config) {
                            let view = frame.texture.create_view(&Default::default());
                            pass.sync(&device, &queue, hwnd, [config.width, config.height]);
                            pass.composite(&device, &queue, &view, None);
                            queue.present(frame);
                        }
                    }
                    let captures = take_captures(hwnd);
                    if !captures.is_empty() {
                        pass.sync(&device, &queue, hwnd, [config.width, config.height]);
                        let image = pass.readback(&device, &queue, [config.width, config.height], None);
                        for tx in captures {
                            let _ = tx.try_send(image.clone());
                        }
                    }
                    match wait.receive(&stop_rx, Duration::from_millis(500), None) {
                        Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self {
            stop,
            wake,
            size,
            thread: Some(thread),
        })
    }

    pub fn resize(&self, width: u32, height: u32) {
        let packed = (u64::from(width.max(1)) << 32) | u64::from(height.max(1));
        self.size.store(packed, std::sync::atomic::Ordering::Relaxed);
        self.wake.notify();
    }

    pub fn notify(&self) {
        self.wake.notify();
    }
}

impl Drop for PanelPresenter {
    fn drop(&mut self) {
        let _ = self.stop.try_send(());
        self.wake.notify();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
