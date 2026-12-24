//! Unified Windows 11 title bar frame for the native editor and popped-out panels.
//!
//! Keeps WS_CAPTION and WS_THICKFRAME so Windows 11 preserves rounded corners,
//! drop shadow, resize borders, Aero Snap, and the Snap Layouts flyout on
//! Maximize hover, while WM_NCCALCSIZE drops the OS caption bar so the editor's
//! toolbar starts at the top edge.
use super::client;
use cef::Browser;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicI32, AtomicU8, AtomicU64, Ordering},
};
#[cfg(windows)]
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::{
        Dwm::{DWMWA_USE_IMMERSIVE_DARK_MODE, DwmExtendFrameIntoClientArea, DwmSetWindowAttribute},
        Gdi::ScreenToClient,
    },
    UI::{
        Controls::MARGINS,
        HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
        Input::KeyboardAndMouse::{TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT, TrackMouseEvent},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            EnumThreadWindows, GWL_STYLE, GetClassNameW, GetClientRect, GetWindowLongW, GetWindowRect, HTBOTTOM, HTBOTTOMLEFT, HTBOTTOMRIGHT,
            HTCAPTION, HTCLIENT, HTCLOSE, HTLEFT, HTMAXBUTTON, HTMINBUTTON, HTRIGHT, HTTOP, HTTOPLEFT, HTTOPRIGHT,
            IsZoomed, NCCALCSIZE_PARAMS, PostMessageW, SC_MAXIMIZE, SC_MINIMIZE, SC_RESTORE, SM_CXPADDEDBORDER,
            SM_CXSIZEFRAME, SM_CYSIZEFRAME, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOZORDER, SetWindowPos,
            WA_INACTIVE, WM_ACTIVATE, WM_CANCELMODE, WM_CAPTURECHANGED, WM_CLOSE,
            WM_DISPLAYCHANGE, WM_DWMCOMPOSITIONCHANGED,
            WM_LBUTTONUP, WM_MOUSEMOVE, WM_NCCALCSIZE, WM_NCHITTEST, WM_NCLBUTTONDBLCLK, WM_NCLBUTTONDOWN,
            WM_NCLBUTTONUP, WM_NCMOUSELEAVE, WM_NCMOUSEMOVE, WM_SIZE, WM_SYSCOMMAND, WS_CAPTION,
        },
    },
};
#[cfg(windows)]
use windows::core::BOOL;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use winit::{dpi::PhysicalSize, window::Window};
#[cfg(windows)]
use winit::window::Theme;

/// Main toolbar caption height in DIPs: 1px less than .toolbar (48px) so the bottom separator stays visible.
pub(crate) const MAIN_BAR_HEIGHT: i32 = 47;
/// Popped-out panel header height in DIPs (matches .popout-titlebar [data-titlebar]).
pub(crate) const POPOUT_BAR_HEIGHT: i32 = 32;
/// Standard Windows 11 caption button width in DIPs (3 buttons = 138 DIPs).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) const BUTTON_WIDTH: i32 = 46;
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) const CONTROLS_WIDTH: i32 = BUTTON_WIDTH * 3;
/// Top resize grip in DIPs when restored (toolbar buttons start at y = 10px).
#[cfg(windows)]
const TOP_RESIZE_DIPS: i32 = 5;
#[cfg(windows)]
const SUBCLASS_ID: usize = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DragRegion {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub draggable: bool,
}

/// Evaluate Chromium's ordered draggable/non-draggable regions at a point in DIPs.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn is_draggable(regions: &[DragRegion], x: i32, y: i32) -> bool {
    let mut inside = false;
    for r in regions {
        if x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height {
            inside = r.draggable;
        }
    }
    inside
}

/// Map a client-area point in DIPs to a caption button (0=none, 1=min, 2=max, 3=close).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn hit_caption_button(dx: i32, dy: i32, client_width_dips: i32, bar_height: i32) -> u8 {
    if bar_height <= 0 || dy < 0 || dy >= bar_height || dx < client_width_dips - CONTROLS_WIDTH || dx >= client_width_dips {
        return 0;
    }
    let from_right = client_width_dips - dx;
    if from_right <= BUTTON_WIDTH {
        3
    } else if from_right <= BUTTON_WIDTH * 2 {
        2
    } else {
        1
    }
}

pub(crate) struct FrameState {
    bar_height: AtomicI32,
    fullscreen: AtomicBool,
    scale_bits: AtomicU64,
    regions: Mutex<Option<Vec<DragRegion>>>,
    browser: Mutex<Option<Browser>>,
    hover: AtomicU8,
    active: AtomicU8,
    #[cfg_attr(not(windows), allow(dead_code))]
    tracking: AtomicBool,
    maximized: AtomicBool,
    focused: AtomicBool,
    #[cfg_attr(not(windows), allow(dead_code))]
    on_display_change: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl FrameState {
    fn new(bar_height: i32, scale: f64, maximized: bool, focused: bool) -> Self {
        Self {
            bar_height: AtomicI32::new(bar_height),
            fullscreen: AtomicBool::new(false),
            scale_bits: AtomicU64::new(scale.to_bits()),
            regions: Mutex::new(None),
            browser: Mutex::new(None),
            hover: AtomicU8::new(0),
            active: AtomicU8::new(0),
            tracking: AtomicBool::new(false),
            maximized: AtomicBool::new(maximized),
            focused: AtomicBool::new(focused),
            on_display_change: Mutex::new(None),
        }
    }

    pub(crate) fn on_display_change(&self, notify: impl Fn() + Send + Sync + 'static) {
        *self.on_display_change.lock().unwrap() = Some(Box::new(notify));
    }

    pub(crate) fn set_scale(&self, scale: f64) {
        self.scale_bits.store(scale.to_bits(), Ordering::Relaxed);
    }

    pub(crate) fn set_regions(&self, regions: Vec<DragRegion>) {
        *self.regions.lock().unwrap() = Some(regions);
    }

    pub(crate) fn set_fullscreen(&self, on: bool) {
        if self.fullscreen.swap(on, Ordering::Relaxed) != on {
            if on {
                self.hover.store(0, Ordering::Relaxed);
                self.active.store(0, Ordering::Relaxed);
                self.push_caption();
            }
            self.push_window_state();
        }
    }

    pub(crate) fn attach(&self, browser: Browser) {
        *self.browser.lock().unwrap() = Some(browser);
        if self.bar_height.load(Ordering::Relaxed) > 0 {
            self.push_window_state();
            self.push_caption();
        }
    }

    fn push_caption(&self) {
        let Some(browser) = self.browser.lock().unwrap().clone() else { return };
        let hover = self.hover.load(Ordering::Relaxed);
        let active = self.active.load(Ordering::Relaxed);
        client::run(&browser, &format!("window.__oipPage?.caption?.({hover},{active})"));
    }

    fn push_window_state(&self) {
        let Some(browser) = self.browser.lock().unwrap().clone() else { return };
        let maximized = self.maximized.load(Ordering::Relaxed);
        let focused = self.focused.load(Ordering::Relaxed);
        let fullscreen = self.fullscreen.load(Ordering::Relaxed);
        client::run(
            &browser,
            &format!("window.__oipPage?.windowState?.({maximized},{focused},{fullscreen})"),
        );
    }
}

#[cfg(windows)]
pub(crate) struct Frame {
    hwnd: HWND,
    state: Arc<FrameState>,
}

#[cfg(windows)]
impl Frame {
    /// Attach the custom-frame subclass to `window` before showing it.
    /// When `bar_height > 0`, drops the OS caption bar and sizes the outer window
    /// so the client area matches `client_size` in physical pixels.
    pub(crate) fn new(window: &Arc<Window>, bar_height: i32, client_size: Option<PhysicalSize<u32>>) -> Self {
        let hwnd = HWND(crate::handle(window) as _);
        let maximized = window.is_maximized();
        let focused = window.has_focus();
        let state = Arc::new(FrameState::new(bar_height, window.scale_factor(), maximized, focused));
        let ptr = Arc::as_ptr(&state) as usize;
        // SAFETY: `self.state` keeps the allocation alive until Drop removes the subclass.
        unsafe {
            let _ = SetWindowSubclass(hwnd, Some(message), SUBCLASS_ID, ptr);
        }
        if bar_height > 0 {
            apply_dwm(hwnd, window.theme() != Some(Theme::Light));
            apply_frame_size(hwnd, client_size);
        }
        Self { hwnd, state }
    }

    pub(crate) fn state(&self) -> &Arc<FrameState> {
        &self.state
    }

    /// Enable or disable the unified title bar on an existing window (used by pop-out panels).
    pub(crate) fn set_bar_height(&self, bar_height: i32, dark: bool) {
        let prev = self.state.bar_height.swap(bar_height, Ordering::Relaxed);
        if prev == bar_height {
            return;
        }
        let mut rect = RECT::default();
        let _ = unsafe { GetClientRect(self.hwnd, &mut rect) };
        let client = PhysicalSize::new(rect.right.max(1) as u32, rect.bottom.max(1) as u32);
        if bar_height > 0 {
            apply_dwm(self.hwnd, dark);
            apply_frame_size(self.hwnd, Some(client));
        } else {
            let _ = unsafe {
                SetWindowPos(
                    self.hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                )
            };
        }
        self.state.push_window_state();
    }

    pub(crate) fn set_theme(&self, dark: bool) {
        if self.state.bar_height.load(Ordering::Relaxed) > 0 {
            apply_dwm(self.hwnd, dark);
        }
    }

    pub(crate) fn minimize(&self) {
        let _ = unsafe { PostMessageW(Some(self.hwnd), WM_SYSCOMMAND, WPARAM(SC_MINIMIZE as usize), LPARAM(0)) };
    }

    pub(crate) fn toggle_maximize(&self) {
        let cmd = if unsafe { IsZoomed(self.hwnd).as_bool() } { SC_RESTORE } else { SC_MAXIMIZE };
        let _ = unsafe { PostMessageW(Some(self.hwnd), WM_SYSCOMMAND, WPARAM(cmd as usize), LPARAM(0)) };
    }

    pub(crate) fn close(&self) {
        let _ = unsafe { PostMessageW(Some(self.hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) };
    }
}

/// winit receives its events through a window of its own, which is untitled and visible. While the editor is minimized,
/// other programs take that one for the main window. A close request would destroy it, and no notice would reach the
/// shell again, not even that the page has saved. Tell `asked` instead.
#[cfg(windows)]
pub(crate) fn guard_event_window(asked: impl Fn() + 'static) {
    unsafe extern "system" fn message(hwnd: HWND, kind: u32, w: WPARAM, l: LPARAM, _id: usize, asked: usize) -> LRESULT {
        if kind == WM_CLOSE {
            // SAFETY: guard_event_window leaked this for the life of the process.
            unsafe { (*(asked as *const Box<dyn Fn()>))() };
            return LRESULT(0);
        }
        unsafe { DefSubclassProc(hwnd, kind, w, l) }
    }
    unsafe extern "system" fn find(hwnd: HWND, found: LPARAM) -> BOOL {
        let mut name = [0; 32];
        let length = unsafe { GetClassNameW(hwnd, &mut name) } as usize;
        if String::from_utf16_lossy(&name[..length]) != "Winit Thread Event Target" { return true.into(); }
        unsafe { *(found.0 as *mut HWND) = hwnd };
        false.into()
    }
    let mut target = HWND::default();
    unsafe {
        let _ = EnumThreadWindows(GetCurrentThreadId(), Some(find), LPARAM(&raw mut target as isize));
        if target.is_invalid() { return eprintln!("Cannot find the window that receives events"); }
        let asked: Box<dyn Fn()> = Box::new(asked);
        let _ = SetWindowSubclass(target, Some(message), SUBCLASS_ID, Box::into_raw(Box::new(asked)) as usize);
    }
}

#[cfg(windows)]
impl Drop for Frame {
    fn drop(&mut self) {
        unsafe {
            let _ = RemoveWindowSubclass(self.hwnd, Some(message), SUBCLASS_ID);
        }
    }
}

#[cfg(unix)]
pub(crate) struct Frame {
    window: Arc<Window>,
    state: Arc<FrameState>,
}

#[cfg(unix)]
impl Frame {
    pub(crate) fn new(window: &Arc<Window>, _bar_height: i32, _client_size: Option<PhysicalSize<u32>>) -> Self {
        let state = Arc::new(FrameState::new(
            0,
            window.scale_factor(),
            window.is_maximized(),
            window.has_focus(),
        ));
        Self { window: Arc::clone(window), state }
    }

    pub(crate) fn state(&self) -> &Arc<FrameState> {
        &self.state
    }

    pub(crate) fn set_bar_height(&self, bar_height: i32, _dark: bool) {
        self.state.bar_height.store(bar_height, Ordering::Relaxed);
        self.state.push_window_state();
    }

    pub(crate) fn set_theme(&self, _dark: bool) {}

    pub(crate) fn minimize(&self) {
        self.window.set_minimized(true);
    }

    pub(crate) fn toggle_maximize(&self) {
        let next = !self.window.is_maximized();
        self.window.set_maximized(next);
        self.state.maximized.store(next, Ordering::Relaxed);
        self.state.push_window_state();
    }

    #[allow(dead_code)]
    pub(crate) fn close(&self) {}
}

#[cfg(windows)]
fn frame_thickness(hwnd: HWND) -> (i32, i32) {
    unsafe {
        let dpi = GetDpiForWindow(hwnd).max(96);
        let pad = GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
        let x = GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) + pad;
        let y = GetSystemMetricsForDpi(SM_CYSIZEFRAME, dpi) + pad;
        (x, y)
    }
}

#[cfg(windows)]
fn apply_dwm(hwnd: HWND, dark: bool) {
    let margins = MARGINS { cxLeftWidth: 0, cxRightWidth: 0, cyTopHeight: 1, cyBottomHeight: 0 };
    let dark_val: i32 = i32::from(dark);
    unsafe {
        let _ = DwmExtendFrameIntoClientArea(hwnd, &margins);
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&raw const dark_val).cast(),
            size_of::<i32>() as u32,
        );
    }
}

#[cfg(windows)]
fn apply_frame_size(hwnd: HWND, client_size: Option<PhysicalSize<u32>>) {
    let mut flags = SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED;
    let (w, h) = match client_size {
        Some(size) if !unsafe { IsZoomed(hwnd).as_bool() } => {
            let (fx, fy) = frame_thickness(hwnd);
            (size.width as i32 + fx * 2, size.height as i32 + fy)
        }
        _ => {
            flags |= windows::Win32::UI::WindowsAndMessaging::SWP_NOSIZE;
            (0, 0)
        }
    };
    unsafe {
        let _ = SetWindowPos(hwnd, None, 0, 0, w, h, flags);
    }
}

#[cfg(windows)]
fn is_fullscreen(hwnd: HWND, state: &FrameState) -> bool {
    if state.fullscreen.load(Ordering::Relaxed) {
        return true;
    }
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
    style & WS_CAPTION.0 == 0
}

#[cfg(windows)]
fn unpack_point(lparam: LPARAM) -> (i32, i32) {
    let x = (lparam.0 & 0xffff) as i16 as i32;
    let y = ((lparam.0 >> 16) & 0xffff) as i16 as i32;
    (x, y)
}

#[cfg(windows)]
fn caption_of(ht: usize) -> u8 {
    match ht as u32 {
        HTMINBUTTON => 1,
        HTMAXBUTTON => 2,
        HTCLOSE => 3,
        _ => 0,
    }
}

#[cfg(windows)]
unsafe extern "system" fn message(
    hwnd: HWND,
    kind: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    data: usize,
) -> LRESULT {
    // SAFETY: Frame removes this subclass in Drop before dropping its Arc<FrameState>.
    let state = unsafe { &*(data as *const FrameState) };
    if kind == WM_DISPLAYCHANGE {
        if let Some(notify) = state.on_display_change.lock().unwrap().as_ref() {
            notify();
        }
        return unsafe { DefSubclassProc(hwnd, kind, wparam, lparam) };
    }
    let bar_h = state.bar_height.load(Ordering::Relaxed);
    if bar_h <= 0 {
        return unsafe { DefSubclassProc(hwnd, kind, wparam, lparam) };
    }

    match kind {
        WM_NCCALCSIZE if wparam.0 != 0 => {
            if is_fullscreen(hwnd, state) {
                return LRESULT(0);
            }
            let params = unsafe { &mut *(lparam.0 as *mut NCCALCSIZE_PARAMS) };
            let (frame_x, frame_y) = frame_thickness(hwnd);
            let maximized = unsafe { IsZoomed(hwnd).as_bool() };
            params.rgrc[0].left += frame_x;
            params.rgrc[0].right -= frame_x;
            params.rgrc[0].bottom -= frame_y;
            if maximized {
                params.rgrc[0].top += frame_y;
            }
            return LRESULT(0);
        }
        WM_NCHITTEST => {
            if is_fullscreen(hwnd, state) {
                return LRESULT(HTCLIENT as isize);
            }
            let default_hit = unsafe { DefSubclassProc(hwnd, kind, wparam, lparam) };
            let (sx, sy) = unpack_point(lparam);
            let maximized = unsafe { IsZoomed(hwnd).as_bool() };
            let (frame_x, frame_y) = frame_thickness(hwnd);
            let mut win_rect = RECT::default();
            let _ = unsafe { GetWindowRect(hwnd, &mut win_rect) };

            if !maximized && sy < win_rect.top + frame_y {
                if sx < win_rect.left + frame_x * 2 {
                    return LRESULT(HTTOPLEFT as isize);
                }
                if sx >= win_rect.right - frame_x * 2 {
                    return LRESULT(HTTOPRIGHT as isize);
                }
            }
            // Side and bottom resize borders are kept outside the client rect so Windows handles them.
            if matches!(
                default_hit.0 as u32,
                HTLEFT | HTRIGHT | HTBOTTOM | HTBOTTOMLEFT | HTBOTTOMRIGHT
            ) {
                return default_hit;
            }

            let mut client_rect = RECT::default();
            let _ = unsafe { GetClientRect(hwnd, &mut client_rect) };
            let mut pt = POINT { x: sx, y: sy };
            let _ = unsafe { ScreenToClient(hwnd, &mut pt) };
            let scale = f64::from_bits(state.scale_bits.load(Ordering::Relaxed)).max(0.5);
            let dx = (f64::from(pt.x) / scale).floor() as i32;
            let dy = (f64::from(pt.y) / scale).floor() as i32;
            let client_w_dips = (f64::from(client_rect.right) / scale).round() as i32;

            if !maximized && dy >= 0 && dy < TOP_RESIZE_DIPS {
                return LRESULT(HTTOP as isize);
            }
            match hit_caption_button(dx, dy, client_w_dips, bar_h) {
                1 => return LRESULT(HTMINBUTTON as isize),
                2 => return LRESULT(HTMAXBUTTON as isize),
                3 => return LRESULT(HTCLOSE as isize),
                _ => {}
            }
            let draggable = {
                let guard = state.regions.lock().unwrap();
                match guard.as_deref() {
                    Some(regions) => is_draggable(regions, dx, dy),
                    None => dy >= 0 && dy < bar_h,
                }
            };
            if draggable {
                return LRESULT(HTCAPTION as isize);
            }
            return LRESULT(HTCLIENT as isize);
        }
        WM_NCMOUSEMOVE => {
            let next = caption_of(wparam.0);
            if next != 0 && !state.tracking.swap(true, Ordering::Relaxed) {
                let mut tme = TRACKMOUSEEVENT {
                    cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE | TME_NONCLIENT,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                let _ = unsafe { TrackMouseEvent(&mut tme) };
            }
            if state.hover.swap(next, Ordering::Relaxed) != next {
                state.push_caption();
            }
        }
        WM_NCMOUSELEAVE => {
            state.tracking.store(false, Ordering::Relaxed);
            if state.hover.swap(0, Ordering::Relaxed) != 0 {
                state.push_caption();
            }
        }
        WM_MOUSEMOVE => {
            if state.hover.swap(0, Ordering::Relaxed) != 0 {
                state.push_caption();
            }
        }
        WM_NCLBUTTONDOWN => {
            let btn = caption_of(wparam.0);
            if btn != 0 {
                state.active.store(btn, Ordering::Relaxed);
                state.hover.store(btn, Ordering::Relaxed);
                state.push_caption();
                // Do not call DefWindowProcW, which paints legacy caption button bitmaps.
                return LRESULT(0);
            }
        }
        WM_NCLBUTTONDBLCLK => {
            if caption_of(wparam.0) != 0 {
                return LRESULT(0);
            }
        }
        WM_NCLBUTTONUP => {
            let btn = caption_of(wparam.0);
            let prev = state.active.swap(0, Ordering::Relaxed);
            if prev != 0 {
                state.push_caption();
                if btn == prev {
                    match btn {
                        1 => {
                            let _ = unsafe {
                                PostMessageW(Some(hwnd), WM_SYSCOMMAND, WPARAM(SC_MINIMIZE as usize), LPARAM(0))
                            };
                        }
                        2 => {
                            let cmd = if unsafe { IsZoomed(hwnd).as_bool() } {
                                SC_RESTORE
                            } else {
                                SC_MAXIMIZE
                            };
                            let _ = unsafe { PostMessageW(Some(hwnd), WM_SYSCOMMAND, WPARAM(cmd as usize), LPARAM(0)) };
                        }
                        3 => {
                            let _ = unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) };
                        }
                        _ => {}
                    }
                }
                return LRESULT(0);
            }
            if btn != 0 {
                return LRESULT(0);
            }
        }
        WM_LBUTTONUP | WM_CAPTURECHANGED | WM_CANCELMODE => {
            if state.active.swap(0, Ordering::Relaxed) != 0 {
                state.push_caption();
            }
        }
        WM_ACTIVATE => {
            let focused = (wparam.0 & 0xffff) != WA_INACTIVE as usize;
            if !focused {
                state.tracking.store(false, Ordering::Relaxed);
                let had_hover = state.hover.swap(0, Ordering::Relaxed) != 0;
                let had_active = state.active.swap(0, Ordering::Relaxed) != 0;
                if had_hover || had_active {
                    state.push_caption();
                }
            }
            if state.focused.swap(focused, Ordering::Relaxed) != focused {
                state.push_window_state();
            }
        }
        WM_SIZE => {
            let maximized = unsafe { IsZoomed(hwnd).as_bool() };
            if state.maximized.swap(maximized, Ordering::Relaxed) != maximized {
                state.push_window_state();
            }
        }
        WM_DWMCOMPOSITIONCHANGED => {
            let margins = MARGINS { cxLeftWidth: 0, cxRightWidth: 0, cyTopHeight: 1, cyBottomHeight: 0 };
            let _ = unsafe { DwmExtendFrameIntoClientArea(hwnd, &margins) };
        }
        _ => {}
    }

    unsafe { DefSubclassProc(hwnd, kind, wparam, lparam) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draggable_regions_apply_in_order() {
        let regions = [
            DragRegion { x: 0, y: 0, width: 1440, height: 48, draggable: true },
            DragRegion { x: 500, y: 10, width: 160, height: 28, draggable: false },
            DragRegion { x: 0, y: 0, width: 1440, height: 900, draggable: false },
        ];
        // A full-screen non-draggable overlay overrides the toolbar below it.
        assert!(!is_draggable(&regions, 200, 20));
        // Without the overlay, empty toolbar space drags and controls opt out.
        assert!(is_draggable(&regions[..2], 200, 20));
        assert!(!is_draggable(&regions[..2], 550, 20));
        assert!(!is_draggable(&regions[..2], 200, 60));
    }

    #[test]
    fn caption_button_strip_maps_top_right_buttons() {
        assert_eq!(hit_caption_button(1439, 20, 1440, 47), 3);
        assert_eq!(hit_caption_button(1395, 20, 1440, 47), 3);
        assert_eq!(hit_caption_button(1394, 20, 1440, 47), 3);
        assert_eq!(hit_caption_button(1393, 20, 1440, 47), 2);
        assert_eq!(hit_caption_button(1348, 20, 1440, 47), 2);
        assert_eq!(hit_caption_button(1347, 20, 1440, 47), 1);
        assert_eq!(hit_caption_button(1302, 20, 1440, 47), 1);
        assert_eq!(hit_caption_button(1301, 20, 1440, 47), 0);
        assert_eq!(hit_caption_button(1400, 47, 1440, 47), 0);
    }
}
