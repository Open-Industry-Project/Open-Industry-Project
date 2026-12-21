use crate::{Renderer, drag::Drag, motion::Motion, open_device, scene::Upload};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use wasm_bindgen::{JsCast, prelude::*};
use web_sys::{
    HtmlCanvasElement,
    js_sys::{
        Array, Float32Array, Float64Array, Function, Promise, Uint8Array, Uint16Array, Uint32Array,
    },
};

// WebGL fence status advances on a later browser task. A paused view
// may never submit another frame to process a pending camera read.
#[cfg(feature = "webgl")]
pub(super) async fn wait_for_map(
    device: &wgpu::Device,
    mut done: futures_channel::oneshot::Receiver<Result<(), wgpu::BufferAsyncError>>,
) -> Result<(), String> {
    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_name = setTimeout)]
        fn defer(callback: &Function, delay: u32);
    }
    loop {
        if let Some(result) = done.try_recv().map_err(|e| e.to_string())? {
            return result.map_err(|e| e.to_string());
        }
        let later = Promise::new(&mut |resolve, _| defer(&resolve, 4));
        wasm_bindgen_futures::JsFuture::from(later)
            .await
            .map_err(|_| "Could not schedule camera read")?;
        device
            .poll(wgpu::PollType::Poll)
            .map_err(|e| e.to_string())?;
    }
}

// One listener per Wasm module. GPU callbacks run on the browser thread that
// owns the device, while wgpu requires a Send + Sync callback on all targets.
thread_local! {
    static REPORT: std::cell::RefCell<Option<Function>> = const { std::cell::RefCell::new(None) };
}

#[wasm_bindgen]
pub fn gpu_errors(handler: Function) {
    REPORT.set(Some(handler));
}

fn report_error(error: wgpu::Error) {
    REPORT.with_borrow(|listener| {
        if let Some(f) = listener {
            let _ = f.call1(&JsValue::UNDEFINED, &error.to_string().into());
        }
    });
}

#[wasm_bindgen]
pub struct Viewer {
    renderer: Renderer,
    settings: crate::Settings,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    presented: Option<[u32; 16]>,
    culled: bool,
    motion: Option<Motion>,
    drag: Drag,
    lost: Arc<AtomicBool>,
}

#[wasm_bindgen]
impl Viewer {
    pub async fn create(
        canvas: HtmlCanvasElement,
        bytes: Vec<u8>,
        copies: Option<u32>,
        resolution: Option<u32>,
        shadow_size: Option<u32>,
        reflections: Option<bool>,
        ambient_occlusion: Option<bool>,
    ) -> Result<Viewer, JsValue> {
        let mut scene = Upload::parse(&bytes)?.tiled(copies.unwrap_or(1))?;
        if let Some(size) = resolution {
            scene = scene.with_resolution(size)?;
        }
        let instance = wgpu::Instance::default();
        let (width, height) = (canvas.width().max(1), canvas.height().max(1));
        let surface = instance
            .create_surface(wgpu::SurfaceTarget::Canvas(canvas))
            .map_err(|e| e.to_string())?;
        let (adapter, device, queue) = open_device(&instance, Some(&surface)).await?;
        if REPORT.with_borrow(Option::is_some) {
            device.on_uncaptured_error(Arc::new(report_error));
        }
        let lost = Arc::new(AtomicBool::new(false));
        let signal = lost.clone();
        device.set_device_lost_callback(move |_, _| signal.store(true, Ordering::Relaxed));
        let config = surface
            .get_default_config(&adapter, width, height)
            .ok_or("Unsupported WebGPU canvas")?;
        surface.configure(&device, &config);
        let settings = crate::Settings {
            shadow_size: shadow_size.unwrap_or(2048),
            reflections: reflections.unwrap_or(false),
            ambient_occlusion: ambient_occlusion.unwrap_or(false),
        };
        let renderer =
            Renderer::configured(device, queue, config.format, scene, width, height, settings)
                .await?;
        Ok(Self {
            renderer,
            settings,
            surface,
            config,
            presented: None,
            culled: true,
            motion: None,
            drag: Drag::default(),
            lost,
        })
    }

    /// A structural edit needs new mesh buffers, but can keep the device and canvas.
    pub async fn replace(&mut self, bytes: Vec<u8>) -> Result<(), JsValue> {
        let scene = Upload::parse(&bytes)?;
        self.presented = None;
        self.renderer = Renderer::from_device(
            self.renderer.device.clone(),
            self.renderer.queue.clone(),
            self.config.format,
            scene,
            (self.config.width, self.config.height),
            self.settings,
            Some(self.renderer.assets.surface_passes.shader.clone()),
        )
        .await?;
        self.motion = None;
        self.drag.clear();
        Ok(())
    }

    pub fn geometry(
        &mut self,
        bytes: &[u8],
        clear: bool,
        pages: Option<Box<[u32]>>,
    ) -> Result<(), JsValue> {
        self.edit()
            .geometry_bytes(bytes, clear, pages.as_deref().unwrap_or_default())?;
        self.motion = None;
        self.drag.clear();
        Ok(())
    }

    pub fn materials(&mut self, rows: &[u32], words: &[u32]) -> Result<(), JsValue> {
        Ok(self.edit().materials(rows, words)?)
    }

    pub fn release_texture_pages(&mut self) -> u32 {
        self.renderer.release_texture_pages()
    }

    pub fn texture_layer(
        &mut self,
        dimension: u32,
        layer: u32,
        pixels: &[u8],
    ) -> Result<(), JsValue> {
        Ok(self.edit().texture_layer(dimension, layer, pixels)?)
    }

    pub fn sunlight(&mut self, vp: &[f32]) -> Result<(), JsValue> {
        Ok(self
            .edit()
            .sunlight(vp.try_into().map_err(|_| "Expected a 4x4 matrix")?)?)
    }

    pub fn device_lost(&self) -> bool {
        self.lost.load(Ordering::Relaxed)
    }

    pub fn texture_bytes(&self) -> f64 {
        self.renderer.texture_bytes() as f64
    }

    pub fn draw_calls(&self) -> usize {
        self.renderer.draw_calls()
    }

    /// Sample the indexed colour commands and timestamps without blocking the next frame.
    pub fn frame_stats(&mut self) -> Promise {
        if crate::DIRECT {
            // Direct draws use recorded ranges. No command buffer readback is needed.
            let n = self.renderer.tables.spans.triangles(self.renderer.scene());
            return Promise::resolve::<JsValue>(&Float64Array::from([n as f64].as_slice()));
        }
        let pending = self.renderer.queued_stats(true);
        wasm_bindgen_futures::future_to_promise(async move {
            let stats = pending.await?;
            let total = stats.triangles;
            let mut values = Vec::with_capacity(stats.gpu_ms.len() + 1);
            values.push(total as f64);
            values.extend(stats.gpu_ms);
            Ok(Float64Array::from(values.as_slice()).into())
        })
    }

    pub fn buffer_bytes(&self) -> f64 {
        self.renderer.buffer_bytes() as f64
    }

    pub fn capture(&mut self, camera: &[f32], width: u32, height: u32) -> Result<Promise, JsValue> {
        self.preview(camera, width, height, &[])
    }

    pub fn capture_depth(
        &mut self,
        camera: &[f32],
        width: u32,
        height: u32,
        far: f32,
        noise: f32,
        seed: u32,
    ) -> Result<Promise, JsValue> {
        let vp: [f32; 16] = camera
            .try_into()
            .map_err(|_| "Expected a 4x4 camera matrix")?;
        let mm = self
            .renderer
            .capture_depth(vp, width, height, far, noise, seed)?;
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let values = mm.await?;
            Ok(Uint16Array::from(values.as_slice()).into())
        }))
    }

    pub fn preview(
        &mut self,
        camera: &[f32],
        width: u32,
        height: u32,
        rows: &[u32],
    ) -> Result<Promise, JsValue> {
        let vp: [f32; 16] = camera
            .try_into()
            .map_err(|_| "Expected a 4x4 camera matrix")?;
        let pixels = self.renderer.preview(vp, width, height, rows)?;
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let rgba = pixels.await?;
            Ok(Uint8Array::from(rgba.as_slice()).into())
        }))
    }

    pub fn set_environment(&mut self, brightness: f32, background: u32) {
        self.edit().set_environment(brightness, background);
    }

    pub fn set_motion_time(&mut self, seconds: f32) {
        if self.renderer.tables.scrolling != 0 && self.renderer.motion_time != seconds {
            self.presented = None;
        }
        self.renderer.set_motion_time(seconds);
    }

    pub fn set_grid(&mut self, interval: f32, size: f32) {
        self.edit().set_grid(interval, size);
    }

    pub fn overlay(&mut self, vertices: &[u32]) -> Result<(), JsValue> {
        Ok(self.edit().overlay(vertices)?)
    }

    pub fn highlight(&mut self, rows: &[u32]) -> Result<(), JsValue> {
        Ok(self.edit().highlight(rows)?)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn ray(
        &mut self,
        ox: f32,
        oy: f32,
        oz: f32,
        dx: f32,
        dy: f32,
        dz: f32,
        far: Option<f32>,
    ) -> Vec<f32> {
        self.renderer
            .ray_to([ox, oy, oz], [dx, dy, dz], far.unwrap_or(f32::INFINITY))
            .into_iter()
            .flat_map(|h| {
                [
                    h.row as f32,
                    h.distance,
                    h.normal[0],
                    h.normal[1],
                    h.normal[2],
                ]
            })
            .collect()
    }

    /// Group independent world-space casts in one Wasm call, preserving hit order per ray.
    pub fn rays(&mut self, rays: &[f32]) -> Result<Array, JsValue> {
        if !rays.len().is_multiple_of(7) {
            return Err("Invalid ray group".into());
        }
        let out = Array::new();
        for chunk in rays.chunks_exact(7) {
            let hits: Vec<f32> = self
                .renderer
                .ray_to(
                    [chunk[0], chunk[1], chunk[2]],
                    [chunk[3], chunk[4], chunk[5]],
                    chunk[6],
                )
                .into_iter()
                .flat_map(|h| {
                    [
                        h.row as f32,
                        h.distance,
                        h.normal[0],
                        h.normal[1],
                        h.normal[2],
                    ]
                })
                .collect();
            out.push(&Float32Array::from(hits.as_slice()));
        }
        Ok(out)
    }

    pub fn shells(&mut self, draws: &[u32], positions: &[f32]) -> Result<(), JsValue> {
        let points = bytemuck::try_cast_slice(positions).map_err(|_| "Invalid shell positions")?;
        Ok(self.edit().shells(draws, points)?)
    }

    pub fn deform(&mut self, draw: u32, vertices: &[f32], sphere: &[f32]) -> Result<(), JsValue> {
        Ok(self.edit().deform(
            draw,
            vertices,
            sphere
                .try_into()
                .map_err(|_| "Expected a bounding sphere")?,
        )?)
    }

    pub fn rollers(&mut self, words: &[u32]) -> Result<(), JsValue> {
        Ok(self.edit().rollers(words)?)
    }

    pub fn fabric(&mut self, rows: &[u32], offsets: &[u32]) -> Result<(), JsValue> {
        Ok(self.edit().fabric(rows, offsets)?)
    }

    pub fn state_key(&self) -> u32 {
        self.renderer.scene().layout_key()
    }

    pub fn load_motion(&mut self, bytes: &[u8]) -> Result<Vec<f32>, JsValue> {
        let motion = Motion::parse(bytes, self.renderer.scene())?;
        let times = motion.times();
        self.motion = Some(motion);
        Ok(times)
    }

    pub fn seek(&mut self, time: f32) -> Result<(), JsValue> {
        let motion = self.motion.as_mut().ok_or("No motion loaded")?;
        self.presented = None;
        Ok(motion.seek(&mut self.renderer, time)?)
    }

    pub fn resize(&mut self, width: u32, height: u32) -> Result<(), JsValue> {
        let limit = self.renderer.device.limits().max_texture_dimension_2d;
        if width == 0 || height == 0 || width > limit || height > limit {
            return Err("Invalid canvas size".into());
        }
        if width != self.config.width || height != self.config.height {
            self.config.width = width;
            self.config.height = height;
            self.surface.configure(&self.renderer.device, &self.config);
            self.edit().resize(width, height);
        }
        Ok(())
    }

    pub fn refine(&mut self, size: u32, layer: u32, data: &[u8]) -> Result<bool, JsValue> {
        Ok(self.edit().refine(size, layer, data)?)
    }

    pub fn grow(&mut self, inserts: &[u32]) -> Result<(), JsValue> {
        if self.motion.is_some() {
            return Err("Cannot resize a recording's instance table".into());
        }
        self.drag.clear();
        Ok(self.edit().grow(inserts)?)
    }

    /// Rigid editor placements shared with the native viewport: bind once, then send
    /// updated root matrices (39) or an exact translation delta (40).
    pub fn drag_poses(
        &mut self,
        op: u32,
        a: &JsValue,
        b: Option<JsValue>,
        c: Option<JsValue>,
        d: Option<JsValue>,
        e: Option<JsValue>,
    ) -> Result<(), JsValue> {
        let (rows, poses) = match op {
            38 => {
                let rows = a
                    .dyn_ref::<Uint32Array>()
                    .ok_or("Expected drag row indices")?
                    .to_vec();
                let parents = b
                    .as_ref()
                    .and_then(JsCast::dyn_ref::<Uint32Array>)
                    .ok_or("Expected drag parent indices")?
                    .to_vec();
                let locals_raw = c
                    .as_ref()
                    .and_then(JsCast::dyn_ref::<Float64Array>)
                    .ok_or("Expected drag local matrices")?
                    .to_vec();
                let colors_raw = d
                    .as_ref()
                    .and_then(JsCast::dyn_ref::<Float32Array>)
                    .ok_or("Expected drag colors")?
                    .to_vec();
                let anchors_raw = e
                    .as_ref()
                    .and_then(JsCast::dyn_ref::<Float64Array>)
                    .ok_or("Expected drag root anchors")?
                    .to_vec();
                let locals: &[[f64; 16]] = bytemuck::try_cast_slice(&locals_raw)
                    .map_err(|_| "Invalid drag local matrices")?;
                let colors: &[[f32; 4]] = bytemuck::try_cast_slice(&colors_raw)
                    .map_err(|_| "Invalid drag colors")?;
                let anchors: &[[f64; 16]] = bytemuck::try_cast_slice(&anchors_raw)
                    .map_err(|_| "Invalid drag root anchors")?;
                self.drag.bind(&rows, &parents, locals, colors, anchors)?
            }
            39 => {
                let roots_raw = a
                    .dyn_ref::<Float64Array>()
                    .ok_or("Expected drag root matrices")?
                    .to_vec();
                let roots: &[[f64; 16]] = bytemuck::try_cast_slice(&roots_raw)
                    .map_err(|_| "Invalid drag root matrices")?;
                self.drag.roots(roots)?
            }
            40 => {
                let delta_raw = a
                    .dyn_ref::<Float64Array>()
                    .ok_or("Expected drag translation")?
                    .to_vec();
                let delta: [f64; 3] = delta_raw
                    .try_into()
                    .map_err(|_| "Expected 3-element drag translation")?;
                self.drag.shift(delta)?
            }
            _ => return Err("Unknown drag command".into()),
        };
        self.presented = None;
        Ok(self.renderer.update(rows, poses)?)
    }

    pub fn bind_motion(
        &mut self,
        links: bool,
        ends: &[u32],
        slots: &[u32],
        local: &[f64],
    ) -> Result<(), JsValue> {
        Ok(self.renderer.bind_motion(links, ends, slots, local)?)
    }
    pub fn link_poses(
        &mut self,
        rows: &[u32],
        poses: &[f64],
        adjustments: &[f64],
    ) -> Result<(), JsValue> {
        let links = bytemuck::try_cast_slice(poses).map_err(|_| "Invalid link poses")?;
        let visual =
            bytemuck::try_cast_slice(adjustments).map_err(|_| "Invalid link adjustments")?;
        Ok(self.edit().link_poses(rows, links, visual)?)
    }
    pub fn body_poses(
        &mut self,
        rows: &[u32],
        positions: &[f32],
        rotations: &[f32],
    ) -> Result<(), JsValue> {
        let columns = oip_motion::Columns {
            positions: bytemuck::try_cast_slice(positions).map_err(|_| "Invalid positions")?,
            rotations: bytemuck::try_cast_slice(rotations).map_err(|_| "Invalid rotations")?,
        };
        Ok(self.edit().body_poses(rows, columns)?)
    }
    pub fn update(&mut self, rows: &[u32], values: &[f32]) -> Result<(), JsValue> {
        Ok(self.edit().update(rows, values)?)
    }

    /// A canvas can retain its image between editor ticks. Other callers can request a fresh draw.
    pub fn draw(
        &mut self,
        camera: &[f32],
        cull: bool,
        retain: Option<bool>,
    ) -> Result<bool, JsValue> {
        if self.device_lost() {
            return Err("WebGPU device lost".into());
        }
        let vp: [f32; 16] = camera
            .try_into()
            .map_err(|_| "Expected a 4x4 camera matrix")?;
        if !camera.iter().all(|v| v.is_finite()) {
            return Err("Invalid camera matrix".into());
        }
        let key = vp.map(f32::to_bits);
        if retain == Some(true) && self.culled == cull && self.presented == Some(key) {
            if self.renderer.pick_bounds_pending() {
                self.renderer.prepare_pick_bounds();
            }
            return Ok(false);
        }
        let Some(output) = self.acquire()? else {
            return Ok(false);
        };
        self.culled = cull;
        let view = output.texture.create_view(&Default::default());
        self.renderer.draw(&view, vp, cull);
        self.renderer.queue.present(output);
        self.presented = Some(key);
        Ok(true)
    }

    pub fn draw_eyes(&mut self, eyes: &[f32]) -> Result<(), JsValue> {
        if self.device_lost() {
            return Err("Graphics device lost".into());
        }
        let Some(output) = self.acquire()? else {
            return Ok(());
        };
        self.culled = true;
        let view = output.texture.create_view(&Default::default());
        self.edit().draw_eyes(&view, eyes)?;
        self.renderer.queue.present(output);
        Ok(())
    }

    // Every visible edit invalidates the last presentation, including changes flushed by a pick.
    fn edit(&mut self) -> &mut Renderer {
        self.presented = None;
        &mut self.renderer
    }

    fn acquire(&self) -> Result<Option<wgpu::SurfaceTexture>, JsValue> {
        crate::acquire_surface_texture(&self.surface, &self.renderer.device, &self.config)
            .map_err(Into::into)
    }

    /// Drain the frame timestamps without holding a borrow across the GPU wait.
    pub fn timings(&mut self) -> Option<Promise> {
        self.renderer.timestamps.as_ref()?;
        let pending = self.renderer.queued_stats(false);
        Some(wasm_bindgen_futures::future_to_promise(async move {
            let stats = pending.await?;
            Ok(Float64Array::from(stats.gpu_ms.as_slice()).into())
        }))
    }

    /// Verify the GPU counters outside the timed loop. The first two values are
    /// the submitted and visible instance counts. GPU milliseconds follow.
    pub async fn stats(&mut self) -> Result<Vec<f64>, JsValue> {
        let stats = self.renderer.stats().await?;
        let total = self.renderer.scene().instances.len();
        let visible = self.renderer.check_counts(&stats.counts, self.culled)?;
        let mut result = vec![total as f64, visible as f64];
        result.extend(stats.gpu_ms);
        Ok(result)
    }
}
