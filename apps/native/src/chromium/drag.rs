//! Chromium leaves dragging to the host. A drag that starts in the editor ends
//! in the same window, so the mouse events winit already delivers drive it.
//! Files come from other programs, and Windows hands those to a drop target.
use super::client::View;
use cef::{
    BrowserHost, DragData, DragOperationsMask, ImplBrowserHost, ImplDragData, MouseEvent, drag_data_create,
    sys::cef_drag_operations_mask_t as Operation,
};
use std::{path::Path, sync::{Arc, atomic::Ordering}, thread::sleep, time::{Duration, Instant}};
#[cfg(windows)]
use std::cell::RefCell;
#[cfg(windows)]
use windows::{
    Win32::{
        Foundation::{HWND, POINT, POINTL},
        Graphics::Gdi::ScreenToClient,
        System::{
            Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, DVASPECT_CONTENT, FORMATETC, IDataObject, TYMED_HGLOBAL},
            Ole::*,
            SystemServices::MODIFIERKEYS_FLAGS,
        },
        UI::Shell::{CLSID_DragDropHelper, DragQueryFileW, HDROP, IDropTargetHelper},
    },
    core::{Ref, Result, implement},
};

/// What the page under the drag would do with it, as it last answered.
pub(super) fn accepted(view: &View) -> bool {
    view.drop.load(Ordering::Relaxed) != 0
}

/// One drag as the page sees it.
pub(super) struct Drag {
    data: DragData,
    allowed: DragOperationsMask,
    inside: bool,
}

impl Drag {
    pub fn new(data: DragData, allowed: DragOperationsMask) -> Self {
        Self { data, allowed, inside: false }
    }

    /// Chromium reads past a missing view when a drag moves outside it, so the
    /// caller passes no event there.
    pub fn over(&mut self, host: &BrowserHost, view: &View, at: Option<&MouseEvent>) {
        if at.is_some() != self.inside {
            view.drop.store(0, Ordering::Relaxed);
            if at.is_some() {
                host.drag_target_drag_enter(Some(&mut self.data), at, self.allowed);
            } else {
                host.drag_target_drag_leave();
            }
            self.inside = at.is_some();
        }
        if at.is_some() { host.drag_target_drag_over(at, self.allowed); }
    }

    /// End a drag that came from the page itself. Without an event it is cancelled.
    pub fn finish(mut self, host: &BrowserHost, view: &View, at: Option<&MouseEvent>) {
        let operation = if at.is_some() { view.drop.load(Ordering::Relaxed) } else { 0 };
        self.release(host, view, at);
        let (x, y) = at.map_or((0, 0), |at| (at.x, at.y));
        host.drag_source_ended_at(x, y, Operation(operation as _).into());
        host.drag_source_system_drag_ended();
    }

    pub(super) fn release(&mut self, host: &BrowserHost, view: &View, at: Option<&MouseEvent>) {
        if self.inside && at.is_some() { host.drag_target_drop(at); } else { self.over(host, view, None); }
    }
}

/// Files as they come from another program.
pub(super) fn files(paths: &[String]) -> Option<Drag> {
    let data = drag_data_create()?;
    for path in paths {
        let name = path.rsplit(['\\', '/']).next().unwrap_or(path);
        data.add_file(Some(&path.as_str().into()), Some(&name.into()));
    }
    Some(Drag::new(data, Operation::DRAG_OPERATION_COPY.into()))
}

/// Drop a folder in the corner of the page, which may read it then. Chromium
/// passes on what the page said last with a drop, so wait until it has answered
/// the entry and the move. A busy page takes its time.
pub(super) fn hand(host: &BrowserHost, view: &View, folder: &Path) -> bool {
    let Some(mut drag) = files(&[folder.to_string_lossy().into()]) else { return false };
    let corner = MouseEvent::default();
    let (before, start) = (view.answers.load(Ordering::Relaxed), Instant::now());
    drag.over(host, view, Some(&corner));
    while view.answers.load(Ordering::Relaxed).wrapping_sub(before) < 2 {
        // A page that has stopped never answers.
        if start.elapsed() > Duration::from_secs(60) {
            drag.over(host, view, None);
            return false;
        }
        sleep(Duration::from_millis(10));
    }
    drag.release(host, view, Some(&corner));
    true
}

/// Files dragged in from another program.
#[cfg(windows)]
#[implement(IDropTarget)]
struct Files {
    hwnd: HWND,
    host: BrowserHost,
    view: Arc<View>,
    drag: RefCell<Option<Drag>>,
    /// Draws the picture that the other program drags along.
    picture: Option<IDropTargetHelper>,
}

/// Registers a window for dropped files until it is dropped itself.
#[cfg(windows)]
pub(super) struct Target(HWND);

#[cfg(windows)]
impl Target {
    /// Call on the thread that owns the window, after OleInitialize.
    pub fn new(hwnd: isize, host: BrowserHost, view: Arc<View>) -> Result<Self> {
        let hwnd = HWND(hwnd as _);
        // SAFETY: the window is ours and outlives the registration.
        unsafe {
            let picture = CoCreateInstance(&CLSID_DragDropHelper, None, CLSCTX_INPROC_SERVER).ok();
            let target: IDropTarget = Files { hwnd, host, view, drag: RefCell::default(), picture }.into();
            RegisterDragDrop(hwnd, &target)?;
        }
        Ok(Self(hwnd))
    }
}

#[cfg(windows)]
impl Drop for Target {
    fn drop(&mut self) {
        let _ = unsafe { RevokeDragDrop(self.0) };
    }
}

#[cfg(unix)]
pub(super) struct Target;

#[cfg(unix)]
impl Target {
    pub fn new(_hwnd: isize, _host: BrowserHost, _view: Arc<View>) -> std::result::Result<Self, String> {
        Ok(Self)
    }
}

#[cfg(windows)]
fn paths(data: &IDataObject) -> Vec<String> {
    let format = FORMATETC {
        cfFormat: CF_HDROP.0, dwAspect: DVASPECT_CONTENT.0, lindex: -1, tymed: TYMED_HGLOBAL.0 as u32,
        ..Default::default()
    };
    // SAFETY: the format asks for a drop list in global memory. The medium is
    // ours until it is released, and every buffer has the length passed on.
    unsafe {
        let Ok(mut medium) = data.GetData(&format) else { return Vec::new() };
        let list = HDROP(medium.u.hGlobal.0);
        let count = DragQueryFileW(list, u32::MAX, None);
        let paths = (0..count).map(|at| {
            let mut name = vec![0; DragQueryFileW(list, at, None) as usize + 1];
            let length = DragQueryFileW(list, at, Some(&mut name)) as usize;
            String::from_utf16_lossy(&name[..length])
        }).collect();
        ReleaseStgMedium(&mut medium);
        paths
    }
}

#[cfg(windows)]
impl Files_Impl {
    fn point(&self, at: &POINTL) -> (POINT, Option<MouseEvent>) {
        let screen = POINT { x: at.x, y: at.y };
        let mut client = screen;
        let _ = unsafe { ScreenToClient(self.hwnd, &mut client) };
        let bounds = *self.view.bounds.lock().unwrap();
        (screen, bounds.event(client.x as f64, client.y as f64, 0))
    }

    /// Files are only ever copied. Offering to move them could make the other
    /// program delete its own.
    fn effect(&self) -> DROPEFFECT {
        if self.drag.borrow().is_some() && accepted(&self.view) { DROPEFFECT_COPY } else { DROPEFFECT_NONE }
    }
}

#[cfg(windows)]
#[allow(non_snake_case)]
impl IDropTarget_Impl for Files_Impl {
    fn DragEnter(&self, data: Ref<IDataObject>, _: MODIFIERKEYS_FLAGS, at: &POINTL, effect: *mut DROPEFFECT) -> Result<()> {
        let (screen, event) = self.point(at);
        let source = data.ok()?;
        let paths = paths(source);
        if !paths.is_empty() && let Some(mut drag) = files(&paths) {
            drag.over(&self.host, &self.view, event.as_ref());
            *self.drag.borrow_mut() = Some(drag);
        }
        // SAFETY: Windows passes a valid effect and the point lives on this stack.
        unsafe {
            *effect = self.effect();
            if let Some(picture) = &self.picture { let _ = picture.DragEnter(self.hwnd, source, &screen, *effect); }
        }
        Ok(())
    }

    fn DragOver(&self, _: MODIFIERKEYS_FLAGS, at: &POINTL, effect: *mut DROPEFFECT) -> Result<()> {
        let (screen, event) = self.point(at);
        if let Some(drag) = self.drag.borrow_mut().as_mut() { drag.over(&self.host, &self.view, event.as_ref()); }
        // SAFETY: as in DragEnter.
        unsafe {
            *effect = self.effect();
            if let Some(picture) = &self.picture { let _ = picture.DragOver(&screen, *effect); }
        }
        Ok(())
    }

    fn DragLeave(&self) -> Result<()> {
        if let Some(mut drag) = self.drag.take() { drag.release(&self.host, &self.view, None); }
        if let Some(picture) = &self.picture { let _ = unsafe { picture.DragLeave() }; }
        Ok(())
    }

    fn Drop(&self, data: Ref<IDataObject>, _: MODIFIERKEYS_FLAGS, at: &POINTL, effect: *mut DROPEFFECT) -> Result<()> {
        let (screen, event) = self.point(at);
        // SAFETY: as in DragEnter.
        unsafe {
            *effect = self.effect();
            if let Some(picture) = &self.picture { let _ = picture.Drop(data.as_ref(), &screen, *effect); }
        }
        if let Some(mut drag) = self.drag.take() { drag.release(&self.host, &self.view, event.as_ref()); }
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use windows::{
        Win32::UI::Shell::{BHID_DataObject, IShellItem, SHCreateItemFromParsingName},
        core::HSTRING,
    };

    #[test]
    fn reads_the_files_of_a_shell_drag() {
        let file = std::env::temp_dir().join(format!("oip drop {} é.oip", std::process::id()));
        std::fs::write(&file, b"{}").unwrap();
        let file = file.canonicalize().unwrap();
        // The shell takes no verbatim prefix.
        let name = file.to_str().unwrap().trim_start_matches(r"\\?\").to_owned();
        let found = unsafe {
            OleInitialize(None).unwrap();
            let item: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(&name), None).unwrap();
            let data: IDataObject = item.BindToHandler(None, &BHID_DataObject).unwrap();
            paths(&data)
        };
        std::fs::remove_file(&file).unwrap();
        assert_eq!(found.len(), 1);
        assert!(found[0].eq_ignore_ascii_case(&name), "{} is not {name}", found[0]);
    }
}
