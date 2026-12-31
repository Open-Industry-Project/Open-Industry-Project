//! Native presentation of the editor's resident factory. The window stays
//! alive through the surface, including while the page loads again.
mod beams;
mod commands;
#[cfg(unix)]
pub(crate) mod composite;
mod drag;
mod follow;
mod place;
mod rollers;
mod textures;
mod timing;
pub(crate) use textures::Images;
pub(crate) use timing::exact_refresh_ms;

use crate::ring::Ring;
use commands::Batch;
use oip_renderer::{Renderer, Settings, acquire_surface_texture, scene::Upload};
use place::Place;
use pollster::block_on;
use std::{
    io::BufWriter,
    path::Path,
    sync::{Arc, OnceLock, atomic::AtomicU64},
    time::{Duration, Instant},
};
#[cfg(windows)]
use windows::{
    Win32::{
        Foundation::HWND,
        Graphics::{Direct2D::Common::D2D_RECT_F, Direct3D12::ID3D12Device5, DirectComposition::*},
    },
    core::Interface,
};
use winit::window::Window;

#[derive(Default)]
struct Meter {
    frames: u64,
    cpu: Duration,
    last: Option<Instant>,
    interval: Duration,
    autonomous: u64,
    direct: u64,
    cargo: u64,
    rigs: u64,
    shared_rigs: u64,
}

impl Meter {
    fn present(&mut self, cpu: Duration) {
        self.cpu += cpu;
        self.frames += 1;
        let now = Instant::now();
        if let Some(previous) = self.last.replace(now) {
            self.interval = now - previous;
        }
    }
}

pub type Readback = Box<dyn FnOnce() -> Result<Vec<u8>, String> + Send>;

pub enum Outcome {
    Ready(Vec<u8>),
    Deferred(Readback),
}

pub struct Viewport {
    pending_retry: Option<u32>,
    place: Option<Place>,
    picture: Picture,
    behind: Option<Picture>,
    /// When the pictures change again: the one across the window makes way for
    /// the viewport's own, or the last one goes.
    until: Option<Instant>,
    marks: Vec<u32>,
    marked: bool,
    marks_shift: follow::GizmoShift,
    layer: Layer,
    #[cfg(unix)]
    hwnd: isize,
    #[cfg(unix)]
    overlay: composite::OverlayPass,
    #[cfg(unix)]
    surface_config: wgpu::SurfaceConfiguration,
    #[cfg(windows)]
    instance: wgpu::Instance,
    config: wgpu::SurfaceConfiguration,
    device: wgpu::Device,
    queue: wgpu::Queue,
    error: Arc<OnceLock<String>>,
    lost: Arc<OnceLock<String>>,
    settings: Settings,
    renderer: Option<Renderer>,
    camera: Option<([f32; 16], bool)>,
    redraw_pending: bool,
    meter: Meter,
    refresh: timing::Refresh,
    trace: timing::Trace,
    follow: follow::Follow,
    drag: drag::Drag,
    bench: bool,
    first_present: Option<std::path::PathBuf>,
}

#[derive(Clone)]
pub struct Target {
    window: Arc<Window>,
    pub hwnd: isize,
    pub refresh_ns: Arc<AtomicU64>,
    #[cfg(unix)]
    pub page_size: Arc<AtomicU64>,
}

impl Target {
    // winit exposes the native handle and monitor info on its event loop thread.
    pub fn new(window: Arc<Window>) -> Result<Self, String> {
        let hwnd = crate::handle(&window);
        if hwnd == 0 {
            return Err("Missing native viewport window handle".into());
        }
        let nominal_ns = window
            .current_monitor()
            .and_then(|m| m.refresh_rate_millihertz())
            .filter(|rate| (10_000..=1_000_000).contains(rate))
            .map_or(0, |rate| (1_000_000_000_000. / f64::from(rate)).round() as u64);
        #[cfg(unix)]
        let page_size = {
            let size = window.inner_size();
            let packed = (u64::from(size.width.max(1)) << 32) | u64::from(size.height.max(1));
            Arc::new(AtomicU64::new(packed))
        };
        Ok(Self {
            hwnd,
            window,
            refresh_ns: Arc::new(AtomicU64::new(nominal_ns)),
            #[cfg(unix)]
            page_size,
        })
    }
}

/// The lower one of the window's two composition targets on Windows. The upper
/// one shows the editor and belongs to chromium/overlay.rs.
#[cfg(windows)]
struct Layer {
    device: IDCompositionDevice,
    root: IDCompositionVisual,
    _target: IDCompositionTarget,
    _window: Arc<Window>,
}

/// The scene in images of one size. Another size takes another swapchain, which
/// is blank until its first frame, so each has a visual of its own.
#[cfg(windows)]
struct Picture {
    // wgpu refers to the visual without holding it.
    surface: wgpu::Surface<'static>,
    visual: IDCompositionVisual,
    shown: bool,
    /// The device pixels it spans from the window's corner. Without this it
    /// has only the viewport.
    cover: Option<[u32; 2]>,
}

#[cfg(unix)]
struct Layer {
    _window: Arc<Window>,
    page: Arc<AtomicU64>,
    rect: std::sync::Mutex<([u32; 2], [u32; 2])>,
}

#[cfg(unix)]
struct Picture {
    surface: wgpu::Surface<'static>,
    shown: bool,
    cover: Option<[u32; 2]>,
}

/// How long the editor's layout rests before the scene has only its viewport.
const STILL: Duration = Duration::from_millis(500);

/// How long the last picture stays below a new one, whose first frame may
/// reach the screen later than its visual.
const SETTLE: Duration = Duration::from_millis(100);

#[cfg(windows)]
impl Layer {
    fn new(target: Target) -> Result<Self, String> {
        // SAFETY: the retained window owns the HWND. All composition calls
        // run on this thread, including the commit after swapchain replacement.
        unsafe {
            let device: IDCompositionDevice = DCompositionCreateDevice2(None).map_err(|e| e.to_string())?;
            let composition = device.CreateTargetForHwnd(HWND(target.hwnd as _), false).map_err(|e| e.to_string())?;
            let root = device.CreateVisual().map_err(|e| e.to_string())?;
            composition.SetRoot(&root).map_err(|e| e.to_string())?;
            Ok(Self {
                device,
                root,
                _target: composition,
                _window: target.window,
            })
        }
    }

    fn picture(&self, instance: &wgpu::Instance) -> Result<Picture, String> {
        // SAFETY: the picture drops the surface before its visual.
        unsafe {
            let visual = self.device.CreateVisual().map_err(|e| e.to_string())?;
            let target = wgpu::SurfaceTargetUnsafe::CompositionVisual(visual.as_raw());
            let surface = instance.create_surface_unsafe(target).map_err(|e| e.to_string())?;
            Ok(Picture { surface, visual, shown: false, cover: None })
        }
    }

    /// Spread a picture's images over this part of the window.
    fn position(&self, picture: &Picture, at: [u32; 2], size: [u32; 2], images: [u32; 2]) -> Result<(), String> {
        // SAFETY: the device and the visual remain live through Commit.
        unsafe {
            picture.visual.SetOffsetX2(at[0] as f32).map_err(|e| e.to_string())?;
            picture.visual.SetOffsetY2(at[1] as f32).map_err(|e| e.to_string())?;
            let scale = self.device.CreateScaleTransform().map_err(|e| e.to_string())?;
            scale.SetScaleX2(size[0] as f32 / images[0] as f32).map_err(|e| e.to_string())?;
            scale.SetScaleY2(size[1] as f32 / images[1] as f32).map_err(|e| e.to_string())?;
            picture.visual.SetTransform(&scale).map_err(|e| e.to_string())?;
            self.device.Commit().map_err(|e| e.to_string())
        }
    }

    /// A growing window shows its background past the editor's page, and not
    /// the scene.
    fn clip(&self, page: [u32; 2]) -> Result<(), String> {
        let page = D2D_RECT_F { left: 0., top: 0., right: page[0] as f32, bottom: page[1] as f32 };
        // SAFETY: as above.
        unsafe {
            self.root.SetClip2(&page).map_err(|e| e.to_string())?;
            self.device.Commit().map_err(|e| e.to_string())
        }
    }

    /// Put a picture above the ones there are. Its first frame was presented.
    fn show(&self, picture: &mut Picture) -> Result<(), String> {
        // SAFETY: as above. Below no other visual is above all of them.
        unsafe {
            self.root.AddVisual(&picture.visual, false, None).map_err(|e| e.to_string())?;
            self.device.Commit().map_err(|e| e.to_string())?;
        }
        picture.shown = true;
        Ok(())
    }

    fn remove(&self, picture: Picture) {
        // SAFETY: as above. The compositor lets go of the visual on its own.
        unsafe {
            let _ = self.root.RemoveVisual(&picture.visual);
            let _ = self.device.Commit();
        }
    }
}

#[cfg(unix)]
impl Layer {
    fn new(target: Target) -> Result<Self, String> {
        let packed = target.page_size.load(std::sync::atomic::Ordering::Relaxed);
        let width = ((packed >> 32) as u32).max(1);
        let height = (packed as u32).max(1);
        Ok(Self {
            _window: target.window,
            page: target.page_size,
            rect: std::sync::Mutex::new(([0, 0], [width, height])),
        })
    }

    fn picture(&self, instance: &wgpu::Instance) -> Result<Picture, String> {
        let surface = instance
            .create_surface(self._window.clone())
            .map_err(|e| e.to_string())?;
        Ok(Picture { surface, shown: false, cover: None })
    }

    fn position(&self, _picture: &Picture, at: [u32; 2], size: [u32; 2], _images: [u32; 2]) -> Result<(), String> {
        *self.rect.lock().unwrap() = (at, size);
        Ok(())
    }

    fn clip(&self, page: [u32; 2]) -> Result<(), String> {
        let packed = (u64::from(page[0].max(1)) << 32) | u64::from(page[1].max(1));
        self.page.store(packed, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    fn page_size(&self) -> [u32; 2] {
        let packed = self.page.load(std::sync::atomic::Ordering::Relaxed);
        [((packed >> 32) as u32).max(1), (packed as u32).max(1)]
    }

    fn scene_rect_norm(&self, surface_size: [u32; 2]) -> [f32; 4] {
        let (at, size) = *self.rect.lock().unwrap();
        let sw = surface_size[0].max(1) as f32;
        let sh = surface_size[1].max(1) as f32;
        [at[0] as f32 / sw, at[1] as f32 / sh, size[0] as f32 / sw, size[1] as f32 / sh]
    }

    fn show(&self, picture: &mut Picture) -> Result<(), String> {
        picture.shown = true;
        Ok(())
    }

    fn remove(&self, _picture: Picture) {}
}

#[cfg(windows)]
const BACKEND: wgpu::Backend = wgpu::Backend::Dx12;
#[cfg(target_os = "macos")]
const BACKEND: wgpu::Backend = wgpu::Backend::Metal;
#[cfg(all(unix, not(target_os = "macos")))]
const BACKEND: wgpu::Backend = wgpu::Backend::Vulkan;

/// The graphics API's name, for the stats overlay.
pub fn graphics() -> &'static str {
    match BACKEND {
        wgpu::Backend::Dx12 => "DX12",
        wgpu::Backend::Metal => "Metal",
        wgpu::Backend::Vulkan => "Vulkan",
        _ => "Native",
    }
}

impl Viewport {
    /// Windows always offers an adapter that draws in software. `software`
    /// says whether that one will do.
    pub fn new(target: Target, bench: Option<&Path>, software: bool) -> Result<Self, String> {
        let refresh_ns = Arc::clone(&target.refresh_ns);
        #[cfg(unix)]
        let hwnd = target.hwnd;
        let layer = Layer::new(target)?;
        let mut options = wgpu::InstanceDescriptor::new_without_display_handle();
        options.backends = BACKEND.into();
        // The compiler would otherwise depend on which DLL Chromium loaded.
        #[cfg(windows)]
        {
            options.backend_options.dx12.shader_compiler = wgpu::Dx12Compiler::Fxc;
        }
        let instance = wgpu::Instance::new(options);
        let picture = layer.picture(&instance)?;
        let surface = &picture.surface;
        // DX12 allocates separate heaps for uploads and render resources.
        // Smaller initial blocks keep unused capacity down beside Chromium.
        let adapter = block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: Some(surface),
            ..Default::default()
        }))
        .map_err(|e| e.to_string())?;
        let info = adapter.get_info();
        if info.device_type == wgpu::DeviceType::Cpu && !software {
            return Err("The GPU is not available".into());
        }
        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("Factory"),
            required_features: adapter.features() & wgpu::Features::TIMESTAMP_QUERY,
            memory_hints: wgpu::MemoryHints::MemoryUsage,
            ..Default::default()
        }))
        .map_err(|e| e.to_string())?;
        let mut config = surface
            .get_default_config(&adapter, 1, 1)
            .ok_or("No presentation format available")?;
        let caps = surface.get_capabilities(&adapter);
        // Match the browser's explicit sRGB conversion and blending.
        config.format = caps
            .formats
            .into_iter()
            .find(|f| {
                matches!(
                    f,
                    wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Rgba8Unorm
                )
            })
            .ok_or("The native surface needs an 8-bit unorm color format")?;
        // Prefer Mailbox on DWM-composited surfaces so the newest camera draw
        // replaces an unpresented frame instead of blocking acquire on VBlank.
        config.present_mode = if caps.present_modes.contains(&wgpu::PresentMode::Mailbox) {
            wgpu::PresentMode::Mailbox
        } else {
            wgpu::PresentMode::Fifo
        };
        let description = format!("{} ({:?}, {:?})", info.name, info.backend, config.format);
        eprintln!("Native viewport {description}");
        if let Some(dir) = bench {
            std::fs::write(dir.join("device.txt"), description).map_err(|e| e.to_string())?;
        }

        let error = Arc::new(OnceLock::new());
        let report = error.clone();
        device.on_uncaptured_error(Arc::new(move |e: wgpu::Error| {
            let _ = report.set(e.to_string());
        }));
        let lost = Arc::new(OnceLock::new());
        let report = lost.clone();
        device.set_device_lost_callback(move |reason, message| {
            let _ = report.set(format!("GPU device lost ({reason:?}) {message}"));
        });
        #[cfg(unix)]
        let overlay = composite::OverlayPass::new(&device, config.format);
        #[cfg(unix)]
        let surface_config = {
            let page = layer.page_size();
            let mut sc = config.clone();
            sc.width = page[0];
            sc.height = page[1];
            picture.surface.configure(&device, &sc);
            sc
        };
        Ok(Self {
            pending_retry: None,
            place: None,
            picture,
            behind: None,
            until: None,
            marks: Vec::new(),
            marked: true,
            marks_shift: follow::GizmoShift::Zero,
            layer,
            #[cfg(unix)]
            hwnd,
            #[cfg(unix)]
            overlay,
            #[cfg(unix)]
            surface_config,
            #[cfg(windows)]
            instance,
            config,
            device,
            queue,
            error,
            lost,
            settings: Settings::default(),
            renderer: None,
            camera: None,
            redraw_pending: false,
            meter: Meter::default(),
            refresh: timing::Refresh::new(refresh_ns),
            trace: timing::Trace::default(),
            follow: follow::Follow::default(),
            drag: drag::Drag::default(),
            bench: bench.is_some(),
            first_present: bench.map(|dir| dir.join(format!("present-{}", std::process::id()))),
        })
    }

    /// wgpu reports a loss only once it polls the device again.
    pub fn device_lost(&self) -> bool {
        #[cfg(windows)]
        if self.lost.get().is_none() {
            // SAFETY: the query leaves the device that wgpu owns as it is.
            let reason = unsafe { self.device.as_hal::<wgpu::hal::api::Dx12>() }
                .and_then(|device| unsafe { device.raw_device().GetDeviceRemovedReason() }.err());
            if let Some(reason) = reason {
                let _ = self.lost.set(format!("GPU device lost ({reason})"));
            }
        }
        self.lost.get().is_some()
    }

    /// Nothing draws the scene again before the page starts over.
    pub fn failed(&self) -> bool {
        self.device_lost() || self.error.get().is_some()
    }

    /// The page starts over when it reads that the device is gone. Any call
    /// can be the first to fail, each with a message of its own. Without memory
    /// that is about a texture nobody made, so name the first error instead.
    pub fn fault(&self, error: String) -> String {
        let first = if self.device_lost() { &self.lost } else { &self.error };
        first.get().cloned().unwrap_or(error)
    }

    pub fn timings(&mut self, ring: &mut Ring) -> Result<Vec<u8>, String> {
        self.trace.drain(ring)
    }

    fn check(&self) -> Result<(), String> {
        match self.lost.get().or_else(|| self.error.get()) {
            Some(message) => Err(message.clone()),
            None => Ok(()),
        }
    }

    fn renderer(&mut self) -> Result<&mut Renderer, String> {
        self.renderer
            .as_mut()
            .ok_or_else(|| "No native scene".into())
    }

    /// Take images of another size. The last ones stay until these have a frame
    /// to show.
    fn resize(&mut self, [width, height]: [u32; 2], cover: Option<[u32; 2]>) -> Result<(), String> {
        let max = self.device.limits().max_texture_dimension_2d;
        if !(1..=max).contains(&width) || !(1..=max).contains(&height) {
            return Err("Invalid native render dimensions".into());
        }
        self.config.width = width;
        self.config.height = height;
        #[cfg(windows)]
        {
            let next = Picture { cover, ..self.layer.picture(&self.instance)? };
            next.surface.configure(&self.device, &self.config);
            self.check()?;
            let last = std::mem::replace(&mut self.picture, next);
            if last.shown {
                self.uncover();
                self.behind = Some(last);
            }
        }
        #[cfg(unix)]
        {
            self.picture.cover = cover;
            self.sync_unix_surface();
            self.check()?;
        }
        self.until = None;
        self.marked = false;
        if let Some(r) = &mut self.renderer {
            r.resize(width, height);
        }
        Ok(())
    }

    fn uncover(&mut self) {
        if let Some(last) = self.behind.take() {
            self.layer.remove(last);
        }
    }

    #[cfg(unix)]
    fn sync_unix_surface(&mut self) {
        let [w, h] = self.layer.page_size();
        if self.surface_config.width != w || self.surface_config.height != h {
            self.surface_config.width = w;
            self.surface_config.height = h;
            self.picture.surface.configure(&self.device, &self.surface_config);
        }
    }

    /// The editor gave its viewport another place. While the layout changes, the
    /// scene is drawn across the whole window: what a dock uncovers is already
    /// there, and the steps of a drag need no images of their own.
    fn arrange(&mut self, place: Place) -> Result<(), String> {
        let last = self.place.replace(place);
        if last.is_none_or(|last| last.page != place.page) {
            self.layer.clip(place.page).map_err(|e| e.to_string())?;
        }
        let moved = last.is_some_and(|last| (last.at, last.size) != (place.at, place.size));
        let cover = match self.picture.cover {
            None if (moved || place.held) && self.picture.shown => place.page,
            None => return self.exact(),
            // The window is growing. Leave room for its next steps.
            Some(cover) if cover[0] < place.page[0] || cover[1] < place.page[1] => {
                place.page.map(|n| n.next_multiple_of(256))
            }
            Some(cover) => cover,
        };
        if self.picture.cover != Some(cover) {
            let images = place.images(cover);
            if images.iter().any(|&n| n > self.device.limits().max_texture_dimension_2d) {
                return self.exact();
            }
            self.resize(images, Some(cover))?;
            self.layer
                .position(&self.picture, [0; 2], cover, images)
                .map_err(|e| e.to_string())?;
        }
        self.until = (!place.held).then(|| Instant::now() + STILL);
        self.marked = false;
        Ok(())
    }

    /// The editor is about to paint a layout that uncovers more of the window.
    /// Have the scene there first, or the gap shows for a frame.
    fn spread(&mut self, ring: &mut Ring) -> Result<(), String> {
        let (Some(place), Some((camera, cull))) = (self.place, self.camera) else {
            return Ok(());
        };
        if !self.picture.shown || self.pending_retry.is_some() {
            return Ok(());
        }
        if self.picture.cover.is_none() {
            // A held splitter gets the wide picture before the place changes, too.
            self.arrange(Place { held: true, ..place })?;
            self.place = Some(place);
            self.draw(camera, cull, Duration::ZERO, self.follow.stamp(), false, ring)?;
            // The editor's picture is less work for the GPU and could overtake this one.
            let drawn = wgpu::PollType::Wait { submission_index: None, timeout: Some(SETTLE) };
            let _ = self.device.poll(drawn);
        }
        if !place.held {
            self.until = Some(Instant::now() + STILL);
        }
        Ok(())
    }

    /// Draw only the viewport, in images of its own size.
    fn exact(&mut self) -> Result<(), String> {
        let Some(place) = self.place else {
            return Ok(());
        };
        if self.picture.cover.is_some() || place.pixels != [self.config.width, self.config.height] {
            self.resize(place.pixels, None)?;
        }
        self.layer
            .position(&self.picture, place.at, place.size, place.pixels)
            .map_err(|e| e.to_string())
    }

    /// The editor's camera and marks are for its viewport. Fit both to the
    /// picture, shifting the transform gizmo onto its displayed pose.
    fn fit(&mut self, editor_vp: [f32; 16]) -> Result<[f32; 16], String> {
        let display_vp = self.follow.camera(editor_vp);
        let inset = self.place.zip(self.picture.cover).map(|(place, cover)| place.within(cover));
        let shift = self.follow.gizmo_shift(&editor_vp, &display_vp);
        if !self.marked || self.marks_shift != shift {
            let renderer = self.renderer.as_mut().ok_or("No native scene")?;
            let shifted = self.follow.shift_marks(&self.marks, shift);
            let marks = shifted.as_deref().unwrap_or(&self.marks);
            match &inset {
                Some(inset) => renderer.overlay(&inset.marks(marks))?,
                None => renderer.overlay(marks)?,
            }
            self.marked = true;
            self.marks_shift = shift;
        }
        Ok(inset.map_or(display_vp, |inset| inset.camera(&display_vp)))
    }

    fn replace(&mut self, bytes: &[u8]) -> Result<(), String> {
        let scene = Upload::parse(bytes)?;
        self.renderer = Some(block_on(Renderer::configured(
            self.device.clone(),
            self.queue.clone(),
            self.config.format,
            scene,
            self.config.width,
            self.config.height,
            self.settings,
        ))?);
        self.camera = None;
        self.marks.clear();
        self.marked = true;
        self.marks_shift = follow::GizmoShift::Zero;
        self.redraw_pending = false;
        self.refresh.pending = None;
        self.follow = follow::Follow::default();
        self.drag = drag::Drag::default();
        Ok(())
    }

    fn draw(
        &mut self,
        vp: [f32; 16],
        cull: bool,
        edits: Duration,
        mut stamp: timing::Stamp,
        autonomous: bool,
        ring: &mut Ring,
    ) -> Result<(), String> {
        if self.renderer.is_none() || !vp.iter().all(|v| v.is_finite()) {
            return Err("Invalid native draw".into());
        }
        let camera_changed = self.camera.is_some_and(|previous| previous != (vp, cull));
        self.camera = Some((vp, cull));
        let edits = edits + self.refresh.pending.take().map_or(Duration::ZERO, |(_, cost)| cost);
        let prepare = Instant::now();
        let display_qpc = self.refresh.display_qpc(crate::ring::ticks());
        if autonomous && !self.redraw_pending && !self.follow.prepare_at(ring, display_qpc) {
            return Ok(());
        }
        let edits = edits + prepare.elapsed();
        let before_acquire = Instant::now();
        #[cfg(unix)]
        let present_config = {
            self.sync_unix_surface();
            &self.surface_config
        };
        #[cfg(windows)]
        let present_config = &self.config;
        let Some(frame) = acquire_surface_texture(&self.picture.surface, &self.device, present_config)?
        else {
            // The editor retains a still camera, so retry a missed frame once.
            self.redraw_pending = !self.redraw_pending;
            self.refresh.next = Instant::now() + Duration::from_millis(50);
            self.trace.misses += 1;
            return Ok(());
        };
        // Count only command processing, encoding and submission. Acquiring
        // the next swap image and presenting it may wait on the display.
        let start = Instant::now();
        let acquire = start - before_acquire;
        // Sample after the FIFO wait, including when the editor submitted
        // an older baseline. No publication lock spans a driver call.
        let live = self.follow.armed();
        let display_qpc = self.refresh.display_qpc(crate::ring::ticks());
        let changes = if live {
            self.follow.advance(
                ring,
                self.renderer.as_mut().unwrap(),
                self.refresh.period.as_secs_f64() * 1000.,
                display_qpc,
                &mut stamp,
            )?
        } else {
            None
        };
        // Draw even when the scene changed layout during the wait and has nothing
        // new to show. Vulkan never gets back an image that is dropped here, and
        // once all are gone every later acquire times out and the window freezes.
        let view = frame.texture.create_view(&Default::default());
        let vp = self.fit(vp)?;
        #[cfg(windows)]
        self.renderer()?.draw(&view, vp, cull);
        #[cfg(unix)]
        {
            let scene_size = (self.config.width.max(1), self.config.height.max(1));
            let scene_view = self.overlay.scene_target(&self.device, scene_size, self.config.format);
            self.renderer
                .as_mut()
                .ok_or_else(|| "No native scene".to_string())?
                .draw(scene_view, vp, cull);
            let surf_size = [self.surface_config.width, self.surface_config.height];
            let scene_rect = self.layer.scene_rect_norm(surf_size);
            self.overlay.sync(&self.device, &self.queue, self.hwnd);
            self.overlay.composite(&self.device, &self.queue, &view, Some(scene_rect));
        }
        let cpu = edits + start.elapsed();
        self.check()?;
        let present = Instant::now();
        self.queue.present(frame);
        self.follow.presented(if live { stamp } else { timing::Stamp::default() });
        if !self.picture.shown {
            self.layer.show(&mut self.picture).map_err(|e| e.to_string())?;
            if self.picture.cover.is_none() && self.behind.is_some() {
                self.until = Some(Instant::now() + SETTLE);
            }
        }
        self.redraw_pending = false;
        self.meter.present(cpu);
        let presented_at = Instant::now();
        let present = presented_at - present;
        self.refresh.submitted(
            before_acquire,
            start,
            presented_at,
            live && camera_changed,
            self.config.present_mode == wgpu::PresentMode::Fifo,
        );
        if let (true, Some((cargo, rigs))) = (autonomous, changes) {
            self.meter.autonomous += 1;
            self.meter.direct += u64::from(self.follow.direct);
            self.meter.cargo += u64::from(cargo);
            self.meter.rigs += u64::from(rigs);
        }
        if self.bench {
            self.trace
                .record(&self.picture.surface, stamp, autonomous, acquire, cpu, present);
        }
        if let Some(marker) = self.first_present.take() {
            std::fs::write(marker, []).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn pick_bounds_pending(&self) -> bool {
        self.camera.is_some()
            && self.follow.at_editor_pose()
            && self.pending_retry.is_none()
            && self
                .renderer
                .as_ref()
                .is_some_and(Renderer::pick_bounds_pending)
    }

    pub fn prepare_pick_bounds(&mut self) {
        if let Some(renderer) = &mut self.renderer {
            renderer.prepare_pick_bounds();
        }
    }

    pub fn motion_wait(&self, ring: &Ring) -> Option<Duration> {
        if self.pending_retry.is_some() {
            return None;
        }
        // An error stops the scene, not the editor, whose next paint names it.
        #[cfg(unix)]
        if self.overlay.dirty(self.hwnd) || crate::chromium::overlay_unix::capture_pending(self.hwnd) {
            return Some(Duration::ZERO);
        }
        if self.error.get().is_some() {
            return None;
        }
        let now = Instant::now();
        let next_wait = || {
            let remaining = self.refresh.next.saturating_duration_since(now);
            if remaining <= self.refresh.early_wake() {
                Duration::ZERO
            } else {
                remaining
            }
        };
        let pictures = self.until.map(|at| at.saturating_duration_since(now));
        if self.redraw_pending {
            return pictures.into_iter().chain([next_wait()]).min();
        }
        let motion = (self.refresh.pending.is_some() || self.follow.armed()).then(|| {
            if self.refresh.pending.is_some() || self.follow.pending(ring) {
                next_wait()
            } else {
                Duration::from_secs(5)
            }
        });
        motion.into_iter().chain(pictures).min()
    }

    /// True while the scene has a retried, queued or interpolating frame to draw
    /// at `refresh.next`. After an error none is drawn, and a paint must not wait for one.
    pub fn frame_due(&self, ring: &Ring) -> bool {
        self.error.get().is_none()
            && (self.redraw_pending || self.refresh.pending.is_some() || self.follow.pending(ring))
    }

    /// True when `ring.ready` can bring a new frame to draw.
    pub fn follows_motion(&self) -> bool {
        self.error.get().is_none() && self.pending_retry.is_none() && self.follow.armed()
    }

    #[cfg(unix)]
    fn composite_ui(&mut self) -> Result<bool, String> {
        if !self.overlay.has_scene() {
            return Ok(false);
        }
        self.sync_unix_surface();
        let Some(frame) =
            acquire_surface_texture(&self.picture.surface, &self.device, &self.surface_config)?
        else {
            return Ok(true);
        };
        let view = frame.texture.create_view(&Default::default());
        let surf_size = [self.surface_config.width, self.surface_config.height];
        let scene_rect = self.layer.scene_rect_norm(surf_size);
        self.overlay.sync(&self.device, &self.queue, self.hwnd);
        self.overlay.composite(&self.device, &self.queue, &view, Some(scene_rect));
        self.check()?;
        self.queue.present(frame);
        Ok(true)
    }

    pub fn present_motion(&mut self, ring: &mut Ring) {
        self.trace.wakes += 1;
        let due = self.until.is_some_and(|at| at <= Instant::now());
        let back = due && self.picture.cover.is_some();
        if due {
            self.until = None;
            if !back {
                self.uncover();
            } else if let Err(error) = self.exact() {
                let _ = self.error.set(error);
                return;
            }
        }
        let Some((camera, cull)) = self.camera.filter(|_| self.error.get().is_none()) else {
            #[cfg(unix)]
            {
                let surf_size = {
                    self.sync_unix_surface();
                    [self.surface_config.width, self.surface_config.height]
                };
                if self.overlay.dirty(self.hwnd) {
                    match acquire_surface_texture(&self.picture.surface, &self.device, &self.surface_config) {
                        Ok(Some(frame)) => {
                            let view = frame.texture.create_view(&Default::default());
                            self.overlay.sync(&self.device, &self.queue, self.hwnd);
                            self.overlay.composite(&self.device, &self.queue, &view, None);
                            self.queue.present(frame);
                        }
                        Ok(None) => {}
                        // Take the paint anyway. The next one tries again, and
                        // this loop does not spin on a surface that is gone.
                        Err(_) => self.overlay.sync(&self.device, &self.queue, self.hwnd),
                    }
                }
                let captures = crate::chromium::overlay_unix::take_captures(self.hwnd);
                if !captures.is_empty() {
                    self.overlay.sync(&self.device, &self.queue, self.hwnd);
                    let image = self.overlay.readback(&self.device, &self.queue, surf_size, None);
                    for tx in captures {
                        let _ = tx.try_send(image.clone());
                    }
                }
            }
            return;
        };
        #[cfg(unix)]
        let ui_dirty = self.overlay.dirty(self.hwnd);
        #[cfg(not(unix))]
        let ui_dirty = false;
        #[cfg(unix)]
        let captures = crate::chromium::overlay_unix::take_captures(self.hwnd);
        #[cfg(unix)]
        let want_capture = !captures.is_empty();
        #[cfg(not(unix))]
        let want_capture = false;
        let now = Instant::now();
        let ready = now + self.refresh.early_wake() >= self.refresh.next;
        let retry = self.redraw_pending && ready;
        let queued = self.refresh.pending;
        let due = (queued.is_some() || self.follow.pending(ring)) && ready;
        if !back && !ui_dirty && !want_capture && !retry && !due {
            return;
        }
        #[cfg(unix)]
        let need_scene_draw = if back || retry || due {
            true
        } else if ui_dirty {
            match self.composite_ui() {
                Ok(true) => false,
                Ok(false) => true,
                Err(error) => {
                    let _ = self.error.set(error);
                    return;
                }
            }
        } else {
            false
        };
        #[cfg(not(unix))]
        let need_scene_draw = back || retry || due;
        if need_scene_draw {
            if let Err(error) = self.draw(
                camera,
                cull,
                Duration::ZERO,
                queued.map_or(self.follow.stamp(), |(stamp, _)| stamp),
                !back && !ui_dirty && queued.is_none(),
                ring,
            ) {
                let _ = self.error.set(error);
            }
        }
        #[cfg(unix)]
        if !captures.is_empty() {
            self.sync_unix_surface();
            let surf_size = [self.surface_config.width, self.surface_config.height];
            let scene_rect = self.layer.scene_rect_norm(surf_size);
            self.overlay.sync(&self.device, &self.queue, self.hwnd);
            let image = self
                .overlay
                .readback(&self.device, &self.queue, surf_size, Some(scene_rect));
            for tx in captures {
                let _ = tx.try_send(image.clone());
            }
        }
    }

    /// Only casts can bypass a display request. A live pose must first
    /// return to the editor baseline on the ordered path.
    pub fn read(&mut self, bytes: &[u8]) -> Result<Vec<u8>, String> {
        self.check()?;
        if self.pending_retry.is_some() || !self.follow.at_editor_pose() {
            return Err("Ordered pick required".into());
        }
        let mut batch = Batch(bytes);
        let op = batch.word()?;
        batch.rays(op, self.renderer()?)
    }

    /// Edits precede a draw or query. A pick sees every previous edit even
    /// if the next camera submission has not reached the surface yet.
    pub fn process(
        &mut self,
        bytes: &[u8],
        motion: &mut Ring,
        images: &Images,
    ) -> Result<Outcome, String> {
        if self.bench && bytes == 41u32.to_le_bytes() {
            #[cfg(windows)]
            // What a driver reset does to every user of the device in this process.
            // SAFETY: wgpu and Chromium's layers both expect a removed device.
            unsafe {
                let device = self.device.as_hal::<wgpu::hal::api::Dx12>().ok_or("No DX12 device")?;
                device.raw_device().cast::<ID3D12Device5>().map_err(|e| e.to_string())?.RemoveDevice();
            }
            return Err("Removed for a test".into());
        }
        self.check()?;
        let mut batch = Batch(bytes);
        let mut start = Instant::now();
        let mut follow = None;
        let mut motion_only = true;
        // Claim the publication before any edits. An expired publication can
        // then be resubmitted as ordinary columns without duplicating edits.
        let op = Batch(bytes).word()?;
        if matches!(op, 24 | 37) && self.pending_retry.is_none() && self.follow.at_editor_pose() {
            batch.word()?;
            return batch.rays(op, self.renderer()?).map(Outcome::Ready);
        }
        if op == 46 {
            return self.spread(motion).map(|()| Outcome::Ready(Vec::new()));
        }
        if op == 1 {
            self.pending_retry = None;
        } else if op == 29 {
            batch.word()?;
            if Some(batch.word()?) != self.pending_retry {
                return Err("Unexpected native retry".into());
            }
            self.pending_retry = None;
        } else if self.pending_retry.is_some() {
            return Err("Pending native retry".into());
        }
        let keep_live = self.renderer.is_some()
            && batch
                .display_only_follow()
                .is_some_and(|(id, bodies)| self.follow.can_keep_live(id, bodies));
        if !keep_live && let Some(renderer) = &mut self.renderer {
            self.follow.restore(renderer)?;
        }
        let mut publication = None;
        let mut stamp = timing::Stamp::default();
        if op == 28 {
            batch.word()?;
            let id = batch.word()?;
            let Some(guard) = motion.read(id) else {
                self.pending_retry = Some(id);
                return Err("Stale native publication".into());
            };
            stamp = timing::Stamp::from(&*guard.data);
            publication = Some(guard);
        }
        while !batch.0.is_empty() {
            let op = batch.word()?;
            motion_only &= matches!(op, 4 | 5 | 12 | 13 | 16..=21 | 23 | 27 | 30..=36 | 48 | 49 | 51);
            if op == 32 {
                let guard = publication.as_ref().ok_or("Missing native rig motion")?;
                let count = batch.word()? as usize;
                let rows = batch.column()?;
                let other = batch.column()?;
                let adjustments = batch.column::<[f64; 4]>()?;
                let poses = self
                    .follow
                    .bindings
                    .resolve(guard.data, count, &rows, &other)?;
                self.renderer
                    .as_mut()
                    .ok_or("No native scene")?
                    .link_poses(&rows, poses, &adjustments)?;
                self.follow
                    .bindings
                    .record_adjustments(&rows, count, &adjustments);
                self.meter.shared_rigs += 1;
                continue;
            }
            if op == 20 {
                let rows = batch.column()?;
                let poses = batch.column()?;
                let adjustments = batch.column::<[f64; 4]>()?;
                self.renderer
                    .as_mut()
                    .ok_or("No native scene")?
                    .link_poses(&rows, &poses, &adjustments)?;
                self.follow
                    .bindings
                    .record_adjustments(&rows, poses.len(), &adjustments);
                continue;
            }
            if op == 27 {
                let guard = publication.as_ref().ok_or("Missing native motion")?;
                batch.shared(self.renderer.as_mut().ok_or("No native scene")?, guard.data)?;
                continue;
            }
            // The ring is only borrowed while applying the preceding edits.
            if matches!(op, 23 | 24 | 37 | 47 | 50) {
                drop(publication.take());
            }
            match op {
                1 => {
                    self.renderer = None;
                    self.meter = Meter::default();
                    self.resize([batch.word()?, batch.word()?], None)?;
                    self.settings = Settings {
                        shadow_size: batch.word()?,
                        reflections: batch.flag()?,
                        ambient_occlusion: batch.flag()?,
                    };
                    self.replace(batch.bytes()?)?;
                }
                8 => {
                    let pages = self.renderer()?.release_texture_pages();
                    if batch.0.is_empty() {
                        return Ok(Outcome::Ready(pages.to_le_bytes().to_vec()));
                    }
                }
                12 => {
                    let time = batch.float()?;
                    self.follow.fabric_time = time;
                    self.renderer()?.set_motion_time(time);
                }
                13 => {
                    self.marks.clear();
                    self.marks.extend_from_slice(&batch.column()?);
                    self.marked = false;
                }
                22 => {
                    let [at, size, pixels, page] = batch.pairs()?;
                    let place = Place { at, size, pixels, page, held: batch.flag()? };
                    if [place.size, place.pixels, place.page].as_flattened().contains(&0)
                        || [place.at, place.size, place.page].as_flattened().iter().any(|&n| n > 65535)
                    {
                        return Err("Invalid native viewport bounds".into());
                    }
                    self.arrange(place)?;
                }
                23 => {
                    drop(publication);
                    publication = None;
                    if let Some((id, bodies, direct)) = follow.take() {
                        if keep_live {
                            self.follow.continue_live(bodies, direct);
                            stamp = self.follow.stamp();
                        } else {
                            if stamp.id != id {
                                stamp = motion
                                    .read(id)
                                    .map(|g| timing::Stamp::from(&*g.data))
                                    .unwrap_or_default();
                            }
                            self.follow.arm(id, bodies, direct);
                        }
                    }
                    let camera = batch.fixed()?;
                    let cull = batch.flag()?;
                    // Keep input and layout synchronous. Live updates of a
                    // stationary view can share the next autonomous frame.
                    let queued = motion_only && self.follow.armed() && self.picture.shown
                        && !self.redraw_pending && batch.0.is_empty()
                        && self.camera == Some((camera, cull))
                        && self.refresh.defer(Instant::now(), stamp, start.elapsed());
                    if !queued {
                        self.draw(camera, cull, start.elapsed(), stamp, false, motion)?;
                    }
                    start = Instant::now();
                }
                24 | 37 => return batch.rays(op, self.renderer()?).map(Outcome::Ready),
                47 => {
                    let width = batch.word()?;
                    let height = batch.word()?;
                    let vp = batch.fixed()?;
                    let rows = batch.column()?;
                    if !batch.0.is_empty() {
                        return Err("Trailing commands after native preview".into());
                    }
                    let pending = self.renderer()?.preview(vp, width, height, &rows)?;
                    self.check()?;
                    return Ok(Outcome::Deferred(Box::new(move || block_on(pending))));
                }
                50 => {
                    let width = batch.word()?;
                    let height = batch.word()?;
                    let far = batch.float()?;
                    let noise = batch.float()?;
                    let seed = batch.word()?;
                    let vp = batch.fixed()?;
                    if !batch.0.is_empty() {
                        return Err("Trailing commands after native depth capture".into());
                    }
                    let pending = self
                        .renderer()?
                        .capture_depth(vp, width, height, far, noise, seed)?;
                    self.check()?;
                    return Ok(Outcome::Deferred(Box::new(move || {
                        block_on(pending)
                            .map(|mm| mm.into_iter().flat_map(u16::to_le_bytes).collect())
                    })));
                }
                26 => {
                    self.renderer()?;
                    self.replace(batch.bytes()?)?;
                }
                30 | 34 => follow = Some((batch.word()?, batch.word()?, op == 34)),
                31 => self.follow.bindings.bind(&batch.column()?)?,
                33 => {
                    let time = batch.fixed()?;
                    let drives = batch.column()?;
                    if drives.is_empty() {
                        self.follow.rollers.clear();
                    } else {
                        self.follow.rollers.bind(&drives, time)?;
                    }
                }
                35 => self.follow.beams.bind(&batch.column()?)?,
                48 => {
                    let count = batch.word()?;
                    self.follow.anchor(count, &batch.column()?)?;
                }
                51 => self.follow.films.bind(&batch.column()?),
                49 => {
                    let start = batch.word()?;
                    let end = batch.word()?;
                    let center = [batch.float()?, batch.float()?, batch.float()?];
                    let count = batch.word()?;
                    if self
                        .follow
                        .gizmo(start, end, center, count, &batch.column()?)?
                    {
                        self.marked = false;
                    }
                }
                45 => {
                    let image = images.take(batch.word()?).ok_or("Missing native texture")?;
                    for &[size, layer] in batch.column::<[u32; 2]>()?.iter() {
                        self.renderer()?.texture_layer(
                            size,
                            layer,
                            textures::level(&image, size)?,
                        )?;
                    }
                }
                38..=40 => self.drag.apply(
                    op,
                    &mut batch,
                    self.renderer.as_mut().ok_or("No native scene")?,
                )?,
                2 | 3 => {
                    // Geometry replacement and growth can reassign numeric rows.
                    self.drag = drag::Drag::default();
                    batch.edit(op, self.renderer()?)?;
                }
                op => batch.edit(op, self.renderer()?)?,
            }
        }
        self.check()?;
        let mut reply = self.counters()?;
        let meter = &self.meter;
        if self.bench {
            reply.extend(
                [
                    meter.autonomous,
                    meter.cargo,
                    meter.rigs,
                    meter.shared_rigs,
                    meter.direct,
                ]
                .map(|n| n as f64),
            );
        }
        Ok(Outcome::Ready(bytemuck::cast_slice(&reply).to_vec()))
    }

    fn counters(&self) -> Result<Vec<f64>, String> {
        let r = self.renderer.as_ref().ok_or("No native scene")?;
        Ok(vec![
            r.draw_calls() as f64,
            r.buffer_bytes() as f64,
            r.texture_bytes() as f64,
            self.meter.frames as f64,
            self.meter.cpu.as_secs_f64() * 1000.,
            self.meter.interval.as_secs_f64() * 1000.,
        ])
    }

    pub fn stats(&mut self) -> Result<impl FnOnce() -> Result<Vec<u8>, String> + use<>, String> {
        self.check()?;
        let mut reply = self.counters()?;
        let pending = self.renderer()?.queued_stats(true);
        Ok(move || {
            let stats = block_on(pending)?;
            reply.push(stats.triangles as f64);
            reply.extend(stats.gpu_ms);
            Ok(bytemuck::cast_slice(&reply).to_vec())
        })
    }

    /// One diagnostic still, written by the host outside the measurement loop.
    pub fn capture(&mut self, path: &Path) -> Result<(), String> {
        let (vp, cull) = self.camera.ok_or("No native frame to capture")?;
        if self.picture.cover.is_some() {
            self.exact()?;
            self.redraw_pending = true;
        }
        let vp = self.fit(vp)?;
        let (width, height) = (self.config.width, self.config.height);
        let image = oip_renderer::texture(&self.device, self.config.format, width, height);
        let renderer = self.renderer()?;
        renderer.draw(&image.create_view(&Default::default()), vp, cull);
        let pixels = block_on(renderer.pixels(&image))?;
        self.check()?;
        let file = std::fs::File::create(path).map_err(|e| e.to_string())?;
        let mut encoder = png::Encoder::new(BufWriter::new(file), width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer
            .write_image_data(&pixels)
            .map_err(|e| e.to_string())?;
        writer.finish().map_err(|e| e.to_string())
    }
}
