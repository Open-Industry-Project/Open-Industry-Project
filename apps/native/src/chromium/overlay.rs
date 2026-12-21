//! Chromium's editor texture, shown above the native viewport.
//!
//! On Windows, the viewport owns the lower DirectComposition target of the window
//! and this module owns the upper one. On macOS and Linux, CEF paints premultiplied
//! BGRA frames into `overlay_unix`, which the wgpu viewport composites over the 3D scene.
use std::time::Duration;

/// How one paint went, and the time it held the thread at each wait.
#[derive(Default)]
pub(super) struct Paint {
    pub shown: bool,
    pub open: Duration,
    pub wait: Duration,
}

#[cfg(unix)]
pub(super) use super::overlay_unix::Overlay;

#[cfg(windows)]
mod imp {
use super::Paint;
use cef::{AcceleratedPaintInfo, Rect};
use std::{
    mem::ManuallyDrop,
    os::windows::io::{AsRawHandle, BorrowedHandle, OwnedHandle},
    ptr::{copy_nonoverlapping, null_mut},
    time::Instant,
};
use windows::{
    Win32::{
        Foundation::{CompareObjectHandles, E_INVALIDARG, E_POINTER, HANDLE, HWND},
        Graphics::{
            Direct3D::D3D_FEATURE_LEVEL_11_0, Direct3D12::*, DirectComposition::*,
            Dxgi::{Common::*, *},
        },
    },
    core::{Interface, Result},
};

/// A command queue and the fence that says how far it has run.
struct Queue {
    queue: ID3D12CommandQueue,
    fence: ID3D12Fence,
    serial: u64,
}

impl Queue {
    fn new(device: &ID3D12Device, kind: D3D12_COMMAND_LIST_TYPE) -> Result<Self> {
        let desc = D3D12_COMMAND_QUEUE_DESC { Type: kind, ..Default::default() };
        // SAFETY: both calls only read their arguments.
        unsafe {
            Ok(Self { queue: device.CreateCommandQueue(&desc)?, fence: device.CreateFence(0, D3D12_FENCE_FLAG_NONE)?, serial: 0 })
        }
    }

    fn submit(&mut self, commands: &ID3D12GraphicsCommandList) -> Result<u64> {
        // SAFETY: the caller keeps the recorded resources and the list alive
        // until finished() reaches the serial returned here.
        unsafe {
            commands.Close()?;
            self.queue.ExecuteCommandLists(&[Some(commands.cast()?)]);
            self.serial += 1;
            self.queue.Signal(&self.fence, self.serial)?;
        }
        Ok(self.serial)
    }

    fn finished(&self) -> Result<u64> {
        // A removed device completes every fence with the highest value.
        match unsafe { self.fence.GetCompletedValue() } {
            u64::MAX => Err(DXGI_ERROR_DEVICE_REMOVED.into()),
            serial => Ok(serial),
        }
    }

    fn wait(&self) -> Result<()> {
        if self.finished()? < self.serial {
            // SAFETY: without an event this blocks until the fence arrives.
            unsafe { self.fence.SetEventOnCompletion(self.serial, HANDLE::default())? };
            self.finished()?;
        }
        Ok(())
    }
}

/// One command list. Begin again only after the GPU finished the last one.
struct Recorder {
    allocator: ID3D12CommandAllocator,
    commands: ID3D12GraphicsCommandList,
}

impl Recorder {
    fn new(device: &ID3D12Device, kind: D3D12_COMMAND_LIST_TYPE) -> Result<Self> {
        unsafe {
            let allocator: ID3D12CommandAllocator = device.CreateCommandAllocator(kind)?;
            let commands: ID3D12GraphicsCommandList = device.CreateCommandList(0, kind, &allocator, None)?;
            commands.Close()?;
            Ok(Self { allocator, commands })
        }
    }

    fn begin(&self) -> Result<&ID3D12GraphicsCommandList> {
        unsafe {
            self.allocator.Reset()?;
            self.commands.Reset(&self.allocator, None)?;
        }
        Ok(&self.commands)
    }
}

/// The editor image between the two engines, and the list that draws it.
struct Slot {
    image: ID3D12Resource,
    /// How the pixels lie in a buffer. An image of the GPU has none.
    rows: Option<D3D12_SUBRESOURCE_FOOTPRINT>,
    draw: Recorder,
    serial: u64,
}

/// A texture of Chromium's pool. Opening one can block for a whole frame
/// while the GPU is busy, so each is opened once. Chromium also reuses handle
/// values, so only the kernel object behind the handle identifies a texture.
struct Opened {
    handle: OwnedHandle,
    image: ID3D12Resource,
}

struct Surface {
    chain: IDXGISwapChain3,
    targets: [ID3D12Resource; 3],
    slots: [Slot; 2],
    opened: Vec<Opened>,
    size: (u32, u32),
    format: DXGI_FORMAT,
    software: bool,
    attached: bool,
}

impl Surface {
    /// The latest texture stays last. Chromium rarely has more than two in use.
    fn find(&mut self, handle: HANDLE) -> Option<ID3D12Resource> {
        // SAFETY: both handles are open. One is ours and CEF lends the other.
        let at = self.opened.iter().position(|o| unsafe {
            CompareObjectHandles(HANDLE(o.handle.as_raw_handle()), handle).as_bool()
        })?;
        self.opened[at..].rotate_left(1);
        self.opened.last().map(|o| o.image.clone())
    }

    fn keep(&mut self, handle: HANDLE, image: &ID3D12Resource) {
        // SAFETY: the handle is open until the paint callback returns.
        let Ok(handle) = unsafe { BorrowedHandle::borrow_raw(handle.0) }.try_clone_to_owned() else { return };
        if self.opened.len() == 4 { self.opened.remove(0); }
        self.opened.push(Opened { handle, image: image.clone() });
    }
}

struct Plane {
    visual: IDCompositionVisual,
    surface: Option<Surface>,
}

struct Graphics {
    device: ID3D12Device,
    factory: IDXGIFactory2,
    reads: Queue,
    read: Recorder,
    draws: Queue,
    // Replaced by a resize while the GPU could still be drawing into them.
    retired: Vec<(u64, Surface)>,
}

fn transition(commands: &ID3D12GraphicsCommandList, resource: &ID3D12Resource, before: D3D12_RESOURCE_STATES, after: D3D12_RESOURCE_STATES) {
    let mut barrier = D3D12_RESOURCE_BARRIER {
        Type: D3D12_RESOURCE_BARRIER_TYPE_TRANSITION,
        Anonymous: D3D12_RESOURCE_BARRIER_0 {
            Transition: ManuallyDrop::new(D3D12_RESOURCE_TRANSITION_BARRIER {
                pResource: ManuallyDrop::new(Some(resource.clone())),
                Subresource: D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES, StateBefore: before, StateAfter: after,
            }),
        }, ..Default::default()
    };
    // SAFETY: the transition is the active union member. Release the
    // temporary COM reference once the list has recorded the barrier.
    unsafe {
        commands.ResourceBarrier(std::slice::from_ref(&barrier));
        ManuallyDrop::drop(&mut (*barrier.Anonymous.Transition).pResource);
    }
}

fn location(image: &ID3D12Resource, rows: Option<D3D12_SUBRESOURCE_FOOTPRINT>) -> D3D12_TEXTURE_COPY_LOCATION {
    let (kind, place) = match rows {
        None => (D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX, D3D12_TEXTURE_COPY_LOCATION_0 { SubresourceIndex: 0 }),
        Some(rows) => (D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT, D3D12_TEXTURE_COPY_LOCATION_0 {
            PlacedFootprint: D3D12_PLACED_SUBRESOURCE_FOOTPRINT { Offset: 0, Footprint: rows },
        }),
    };
    D3D12_TEXTURE_COPY_LOCATION { pResource: ManuallyDrop::new(Some(image.clone())), Type: kind, Anonymous: place }
}

fn copy(commands: &ID3D12GraphicsCommandList, mut src: D3D12_TEXTURE_COPY_LOCATION, target: &ID3D12Resource, area: &D3D12_BOX) {
    let mut dst = location(target, None);
    // SAFETY: the area was checked against the source and both locations live
    // through the call, which takes no reference of its own.
    unsafe {
        commands.CopyTextureRegion(&dst, 0, 0, 0, &src, Some(area));
        ManuallyDrop::drop(&mut src.pResource);
        ManuallyDrop::drop(&mut dst.pResource);
    }
}

impl Graphics {
    /// Chromium can use another GPU than the viewport on a hybrid machine.
    /// Only the adapter that made a texture can open it. Any will do for pixels.
    fn open(handle: Option<HANDLE>) -> Result<(Self, Option<ID3D12Resource>)> {
        unsafe {
            let factory: IDXGIFactory2 = CreateDXGIFactory1()?;
            let mut failure = DXGI_ERROR_UNSUPPORTED.into();
            for index in 0.. {
                let Ok(adapter) = factory.EnumAdapters1(index) else { break };
                let mut device: Option<ID3D12Device> = None;
                if let Err(error) = D3D12CreateDevice(&adapter, D3D_FEATURE_LEVEL_11_0, &mut device) {
                    failure = error;
                    continue;
                }
                let Some(device) = device else { continue };
                match handle.map(|handle| open(&device, handle)).transpose() {
                    Ok(source) => return Ok((Self {
                        reads: Queue::new(&device, D3D12_COMMAND_LIST_TYPE_COMPUTE)?,
                        read: Recorder::new(&device, D3D12_COMMAND_LIST_TYPE_COMPUTE)?,
                        draws: Queue::new(&device, D3D12_COMMAND_LIST_TYPE_DIRECT)?,
                        device, factory, retired: Vec::new(),
                    }, source)),
                    Err(error) => failure = error,
                }
            }
            Err(failure)
        }
    }

    fn surface(&self, (width, height): (u32, u32), format: DXGI_FORMAT, software: bool) -> Result<Surface> {
        let texture = D3D12_RESOURCE_DESC {
            Dimension: D3D12_RESOURCE_DIMENSION_TEXTURE2D,
            Width: width as u64, Height: height, DepthOrArraySize: 1, MipLevels: 1, Format: format,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            ..Default::default()
        };
        // Both engines find an image of ours and Chromium's texture in the
        // common state. A read needs no barrier from there.
        let (heap, desc, state, rows) = if software {
            let pitch = (width * 4).next_multiple_of(D3D12_TEXTURE_DATA_PITCH_ALIGNMENT);
            (D3D12_HEAP_TYPE_UPLOAD, D3D12_RESOURCE_DESC {
                Dimension: D3D12_RESOURCE_DIMENSION_BUFFER, Layout: D3D12_TEXTURE_LAYOUT_ROW_MAJOR,
                Width: u64::from(pitch) * u64::from(height), Height: 1, Format: DXGI_FORMAT_UNKNOWN, ..texture
            }, D3D12_RESOURCE_STATE_GENERIC_READ,
                Some(D3D12_SUBRESOURCE_FOOTPRINT { Format: format, Width: width, Height: height, Depth: 1, RowPitch: pitch }))
        } else { (D3D12_HEAP_TYPE_DEFAULT, texture, D3D12_RESOURCE_STATE_COMMON, None) };
        let slot = || -> Result<Slot> {
            let heap = D3D12_HEAP_PROPERTIES { Type: heap, ..Default::default() };
            let mut image: Option<ID3D12Resource> = None;
            unsafe { self.device.CreateCommittedResource(&heap, D3D12_HEAP_FLAG_NONE, &desc, state, None, &mut image)? };
            Ok(Slot { image: image.ok_or(E_POINTER)?, rows, draw: Recorder::new(&self.device, D3D12_COMMAND_LIST_TYPE_DIRECT)?, serial: 0 })
        };
        unsafe {
            let chain: IDXGISwapChain3 = self.factory.CreateSwapChainForComposition(&self.draws.queue,
                &DXGI_SWAP_CHAIN_DESC1 {
                    Width: width, Height: height, Format: format,
                    SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                    BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                    BufferCount: 3, Scaling: DXGI_SCALING_STRETCH,
                    SwapEffect: DXGI_SWAP_EFFECT_FLIP_DISCARD,
                    AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
                    ..Default::default()
                }, None)?.cast()?;
            let targets = [chain.GetBuffer(0)?, chain.GetBuffer(1)?, chain.GetBuffer(2)?];
            Ok(Surface {
                chain, targets, slots: [slot()?, slot()?], opened: Vec::new(),
                size: (width, height), format, software, attached: false,
            })
        }
    }

    /// The plane's surface for pictures of this kind, and its slot that the GPU
    /// has drawn. There is none while both images still wait for the 3D engine.
    fn prepare<'a>(&mut self, plane: &'a mut Plane, size: (u32, u32), format: DXGI_FORMAT, software: bool)
        -> Result<(&'a mut Surface, Option<usize>)>
    {
        let drawn = self.draws.finished()?;
        self.retired.retain(|(serial, _)| *serial > drawn);
        if plane.surface.as_ref().is_none_or(|s| s.size != size || s.format != format || s.software != software) {
            let next = self.surface(size, format, software)?;
            self.retire(plane.surface.replace(next));
        }
        let surface = plane.surface.as_mut().unwrap();
        let free = surface.slots.iter().position(|s| s.serial <= drawn);
        Ok((surface, free))
    }

    fn retire(&mut self, surface: Option<Surface>) {
        if let Some(surface) = surface { self.retired.push((self.draws.serial, surface)); }
    }
}

impl Drop for Graphics {
    fn drop(&mut self) {
        // The viewport shares this device. Releasing a texture that the GPU
        // still uses would remove the device for both.
        let _ = self.reads.wait();
        let _ = self.draws.wait();
    }
}

fn open(device: &ID3D12Device, handle: HANDLE) -> Result<ID3D12Resource> {
    let mut resource = None;
    // SAFETY: CEF lends the handle for the paint callback that is running.
    unsafe { device.OpenSharedHandle(handle, &mut resource)? };
    resource.ok_or(E_POINTER.into())
}

pub struct Overlay {
    composition: IDCompositionDevice,
    _target: IDCompositionTarget,
    view: Plane,
    popup: Plane,
    graphics: Option<Graphics>,
}

impl Overlay {
    pub fn new(hwnd: isize) -> crate::Result<Self> {
        Self::new_inner(hwnd).map_err(|e| e.to_string())
    }

    fn new_inner(hwnd: isize) -> Result<Self> {
        // SAFETY: the owner of this overlay retains the winit window. CEF
        // invokes the OSR callbacks on the same thread that owns the tree.
        unsafe {
            let composition: IDCompositionDevice = DCompositionCreateDevice2(None)?;
            let target = composition.CreateTargetForHwnd(HWND(hwnd as _), true)?;
            let view = Plane { visual: composition.CreateVisual()?, surface: None };
            let popup = Plane { visual: composition.CreateVisual()?, surface: None };
            target.SetRoot(&view.visual)?;
            view.visual.AddVisual(&popup.visual, true, None)?;
            composition.Commit()?;
            Ok(Self { composition, _target: target, view, popup, graphics: None })
        }
    }

    pub fn popup(&mut self, rect: Option<&Rect>, scale: f64) -> crate::Result<()> {
        self.popup_inner(rect, scale).map_err(|e| e.to_string())
    }

    fn popup_inner(&mut self, rect: Option<&Rect>, scale: f64) -> Result<()> {
        // SAFETY: only the UI thread changes the popup visual.
        unsafe {
            if let Some(rect) = rect {
                self.popup.visual.SetOffsetX2((rect.x as f64 * scale).round() as f32)?;
                self.popup.visual.SetOffsetY2((rect.y as f64 * scale).round() as f32)?;
            } else {
                self.popup.visual.SetContent(None)?;
                let surface = self.popup.surface.take();
                if let Some(graphics) = &mut self.graphics { graphics.retire(surface); }
            }
            self.composition.Commit()
        }
    }

    /// Let go of the GPU. The next paint opens it again. Windows makes no new
    /// device on an adapter while anything still holds its removed one.
    pub fn release(&mut self) {
        for plane in [&mut self.view, &mut self.popup] {
            unsafe { let _ = plane.visual.SetContent(None); }
            let surface = plane.surface.take();
            if let Some(graphics) = &mut self.graphics { graphics.retire(surface); }
        }
        unsafe { let _ = self.composition.Commit(); }
        self.graphics = None;
    }

    pub fn paint(&mut self, info: &AcceleratedPaintInfo, popup: bool) -> crate::Result<Paint> {
        self.paint_inner(info, popup).map_err(|e| e.to_string())
    }

    fn paint_inner(&mut self, info: &AcceleratedPaintInfo, popup: bool) -> Result<Paint> {
        let handle = HANDLE(info.shared_texture_handle);
        let start = Instant::now();
        let plane = if popup { &mut self.popup } else { &mut self.view };
        let known = plane.surface.as_mut().and_then(|s| s.find(handle));
        let source = match (&known, &self.graphics) {
            (Some(image), _) => image.clone(),
            (None, Some(graphics)) => open(&graphics.device, handle)?,
            (None, None) => {
                let (graphics, source) = Graphics::open(Some(handle))?;
                self.graphics = Some(graphics);
                source.ok_or(E_POINTER)?
            }
        };
        let mut result = Paint { open: start.elapsed(), ..Default::default() };
        let graphics = self.graphics.as_mut().unwrap();
        let desc = unsafe { source.GetDesc() };
        let full = (desc.Width as u32, desc.Height);
        let crop = &info.extra.visible_rect;
        let (left, top, width, height) = if crop.width > 0 && crop.height > 0 {
            (crop.x as u32, crop.y as u32, crop.width as u32, crop.height as u32)
        } else { (0, 0, full.0, full.1) };
        if width > full.0 || height > full.1 || left > full.0 - width || top > full.1 - height
            || desc.SampleDesc.Count != 1 || desc.DepthOrArraySize != 1 || desc.MipLevels != 1
            || !matches!(desc.Format, DXGI_FORMAT_B8G8R8A8_UNORM | DXGI_FORMAT_R8G8B8A8_UNORM)
        {
            return Err(E_INVALIDARG.into());
        }
        let (surface, free) = graphics.prepare(plane, (width, height), desc.Format, false)?;
        if known.is_none() { surface.keep(handle, &source); }
        // Skip this paint and let the caller ask for a newer one.
        let Some(at) = free else { return Ok(result) };

        let commands = graphics.read.begin()?;
        let image = &surface.slots[at].image;
        copy(commands, location(&source, None), image,
            &D3D12_BOX { left, top, front: 0, right: left + width, bottom: top + height, back: 1 });
        transition(commands, image, D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_COMMON);
        graphics.reads.submit(commands)?;
        let wait = Instant::now();
        graphics.reads.wait()?;
        result.wait = wait.elapsed();
        result.shown = self.show(popup, at)?;
        Ok(result)
    }

    /// Chromium's own pixels, four bytes each, blue first.
    pub fn paint_pixels(&mut self, pixels: &[u8], size: (u32, u32), popup: bool) -> crate::Result<Paint> {
        self.paint_pixels_inner(pixels, size, popup).map_err(|e| e.to_string())
    }

    fn paint_pixels_inner(&mut self, pixels: &[u8], size: (u32, u32), popup: bool) -> Result<Paint> {
        if self.graphics.is_none() { self.graphics = Some(Graphics::open(None)?.0); }
        let graphics = self.graphics.as_mut().unwrap();
        let plane = if popup { &mut self.popup } else { &mut self.view };
        let line = size.0 as usize * 4;
        if line == 0 || pixels.len() != line * size.1 as usize { return Err(E_INVALIDARG.into()); }
        let (surface, free) = graphics.prepare(plane, size, DXGI_FORMAT_B8G8R8A8_UNORM, true)?;
        let Some(at) = free else { return Ok(Paint::default()) };
        let slot = &surface.slots[at];
        let pitch = slot.rows.ok_or(E_POINTER)?.RowPitch as usize;
        let mut memory = null_mut();
        // SAFETY: the buffer has a pitch for every line, and the GPU has
        // finished with it.
        unsafe {
            slot.image.Map(0, Some(&D3D12_RANGE::default()), Some(&mut memory))?;
            for (y, row) in pixels.chunks_exact(line).enumerate() {
                copy_nonoverlapping(row.as_ptr(), memory.cast::<u8>().add(y * pitch), line);
            }
            slot.image.Unmap(0, None);
        }
        Ok(Paint { shown: self.show(popup, at)?, ..Default::default() })
    }

    /// Draw a slot's picture into the swapchain.
    fn show(&mut self, popup: bool, at: usize) -> Result<bool> {
        let plane = if popup { &mut self.popup } else { &mut self.view };
        let (Some(graphics), Some(surface)) = (&mut self.graphics, &mut plane.surface) else { return Ok(false) };
        let (slot, (width, height)) = (&mut surface.slots[at], surface.size);
        // SAFETY: the surface keeps its images, buffers and lists alive until
        // the draw queue reaches the slot's serial.
        unsafe {
            let target = &surface.targets[surface.chain.GetCurrentBackBufferIndex() as usize];
            let commands = slot.draw.begin()?;
            transition(commands, target, D3D12_RESOURCE_STATE_PRESENT, D3D12_RESOURCE_STATE_COPY_DEST);
            copy(commands, location(&slot.image, slot.rows), target,
                &D3D12_BOX { left: 0, top: 0, front: 0, right: width, bottom: height, back: 1 });
            transition(commands, target, D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_PRESENT);
            slot.serial = graphics.draws.submit(commands)?;
            let status = surface.chain.Present(0, DXGI_PRESENT_DO_NOT_WAIT);
            if status == DXGI_ERROR_WAS_STILL_DRAWING { return Ok(false); }
            status.ok()?;
            if !surface.attached {
                plane.visual.SetContent(&surface.chain)?;
                self.composition.Commit()?;
                surface.attached = true;
            }
        }
        Ok(true)
    }
}

impl Drop for Overlay {
    fn drop(&mut self) { self.release(); }
}
}

#[cfg(windows)]
pub(super) use imp::Overlay;
