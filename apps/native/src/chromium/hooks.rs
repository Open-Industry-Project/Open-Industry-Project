//! Window messages that winit answers itself or drops.
#[cfg(windows)]
mod imp {
    use super::super::{client::View, input, mouse3d::NativeMouse3d};
    use cef::{Browser, BrowserHost, ImplBrowserHost};
    use std::{cell::Cell, ptr::null_mut, sync::{Arc, atomic::Ordering}};
    use windows::{
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, WPARAM},
            System::SystemServices::MK_CONTROL,
            UI::{
                Input::Pointer::GetPointerType,
                Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
                WindowsAndMessaging::{
                    DefWindowProcW, EnumThreadWindows, GW_ENABLEDPOPUP, GetWindow, POINTER_INPUT_TYPE, PT_PEN, PostMessageW,
                },
            },
        },
        core::BOOL,
    };
    use windows_sys::Win32::{
        System::Threading::GetCurrentThreadId,
        UI::{
            Input::KeyboardAndMouse::{EnableWindow, VK_ESCAPE, VK_MENU},
            WindowsAndMessaging::{
                HTCLIENT, IDC_ARROW, IDC_NO, LoadCursorW, SetCursor, WM_CHAR, WM_DEADCHAR, WM_ENABLE, WM_INPUT,
                WM_INPUT_DEVICE_CHANGE, WM_KEYDOWN, WM_KEYUP, WM_MOUSEHWHEEL, WM_MOUSEWHEEL, WM_NCLBUTTONDOWN,
                WM_PAINT, WM_POINTERCAPTURECHANGED, WM_POINTERDOWN, WM_POINTERUP, WM_POINTERUPDATE, WM_SETCURSOR,
                WM_SYSCHAR, WM_SYSDEADCHAR, WM_SYSKEYDOWN, WM_SYSKEYUP,
            },
        },
    };

    struct State {
        /// Chromium's own cursor. winit has no open or closed hand on Windows.
        cursor: Cell<isize>,
        alt: Cell<bool>,
        pinch: Cell<bool>,
        /// The last key to go down was for Chromium's menu.
        taken: Cell<bool>,
        host: BrowserHost,
        view: Arc<View>,
        mouse3d: Option<NativeMouse3d>,
    }

    pub struct Hooks {
        hwnd: HWND,
        state: Box<State>,
    }

    impl Hooks {
        /// Call on the thread that owns the window.
        pub fn new(hwnd: isize, browser: Browser, host: BrowserHost, view: Arc<View>) -> Self {
            let mouse3d = (view.panel.is_none() && view.bench.is_none()).then(|| NativeMouse3d::new(hwnd, browser));
            let hwnd = HWND(hwnd as _);
            let state = Box::new(State {
                cursor: Cell::new(standard(true)), alt: Cell::default(), pinch: Cell::default(), taken: Cell::default(),
                host, view, mouse3d,
            });
            // SAFETY: the box keeps its address, and Drop removes the hook first.
            unsafe { let _ = SetWindowSubclass(hwnd, Some(message), 1, &raw const *state as usize); }
            Self { hwnd, state }
        }

        /// Re-announce attached 3D mice once the page installs its native listener.
        pub fn mouse3d_ready(&self) {
            if let Some(mouse3d) = &self.state.mouse3d {
                mouse3d.ready();
            }
        }

        /// Zero hides the pointer.
        pub fn cursor(&self, cursor: isize) {
            if self.state.cursor.replace(cursor) != cursor {
                // SAFETY: Chromium and Windows keep the cursors they hand out.
                unsafe { SetCursor(cursor as _) };
            }
        }

        /// Whether the wheel event being handled is a pinch or was turned with Ctrl.
        pub fn pinching(&self) -> bool {
            self.state.pinch.get()
        }
    }

    impl Drop for Hooks {
        fn drop(&mut self) {
            unsafe { let _ = RemoveWindowSubclass(self.hwnd, Some(message), 1); }
        }
    }

    fn is_pen(wparam: WPARAM) -> bool {
        let mut kind = POINTER_INPUT_TYPE::default();
        // SAFETY: the call only writes the kind.
        unsafe { GetPointerType(wparam.0 as u32 & 0xffff, &mut kind) }.is_ok() && kind == PT_PEN
    }

    /// The arrow, or the sign for a place that takes no drop.
    pub fn standard(allowed: bool) -> isize {
        unsafe { LoadCursorW(null_mut(), if allowed { IDC_ARROW } else { IDC_NO }) as isize }
    }

    /// Chromium's menu is a window that never has the focus, so this one gets its
    /// keys. It belongs to the main window, also when it opened over a panel.
    fn menu(state: &State) -> Option<HWND> {
        if !state.view.menu.load(Ordering::Relaxed) { return None; }
        let main = HWND(state.host.window_handle().0 as _);
        unsafe { GetWindow(main, GW_ENABLEDPOPUP) }.ok().filter(|menu| *menu != main)
    }

    unsafe extern "system" fn enable(hwnd: HWND, on: LPARAM) -> BOOL {
        // SAFETY: both calls only look at a window that Windows just named.
        unsafe { if GetWindowSubclass(hwnd, Some(message), 1, None).as_bool() { EnableWindow(hwnd.0, on.0 as i32); } }
        true.into()
    }

    unsafe extern "system" fn message(hwnd: HWND, kind: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, state: usize) -> LRESULT {
        // SAFETY: Hooks removes this procedure before it frees the state.
        let state = unsafe { &*(state as *const State) };
        let menu = menu(state);
        match kind {
            WM_KEYDOWN | WM_SYSKEYDOWN => state.taken.set(menu.is_some()),
            // What the key types is not for the page. At a dead key that it did not
            // see go down, winit ends the program.
            WM_CHAR | WM_DEADCHAR | WM_SYSCHAR | WM_SYSDEADCHAR if state.taken.get() => return LRESULT(0),
            _ => {}
        }
        if let Some(menu) = menu {
            let post = |kind, wparam, lparam| { let _ = unsafe { PostMessageW(Some(menu), kind, wparam, lparam) }; };
            match kind {
                WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP => {
                    post(kind, wparam, lparam);
                    return LRESULT(0);
                }
                // The page hears nothing of a click on the title bar.
                WM_NCLBUTTONDOWN => post(WM_KEYDOWN, WPARAM(usize::from(VK_ESCAPE)), LPARAM(0)),
                _ => {}
            }
        }
        match kind {
            // A box or a dialog blocks only the window it belongs to. The others would
            // keep the clicks for after a box, and Chromium shows one dialog at a time.
            WM_ENABLE => unsafe { let _ = EnumThreadWindows(GetCurrentThreadId(), Some(enable), LPARAM(wparam.0 as isize)); },
            WM_SETCURSOR if lparam.0 as u32 & 0xffff == HTCLIENT => {
                unsafe { SetCursor(state.cursor.get() as _) };
                return LRESULT(1);
            }
            // winit answers with a request for the next one while a box is open, and
            // Windows shows a box only once nothing is left to paint.
            WM_PAINT => return unsafe { DefWindowProcW(hwnd, kind, wparam, lparam) },
            // A touchpad reports a pinch as a wheel with Ctrl, though no key is down.
            WM_MOUSEWHEEL | WM_MOUSEHWHEEL => state.pinch.set(wparam.0 as u32 & MK_CONTROL.0 != 0),
            // winit takes a pen for a finger. Windows makes a mouse of it here,
            // and the editor works the same with one.
            WM_POINTERDOWN | WM_POINTERUPDATE | WM_POINTERUP if is_pen(wparam) => {
                return unsafe { DefWindowProcW(hwnd, kind, wparam, lparam) };
            }
            // Windows took a finger away for a gesture of its own.
            WM_POINTERCAPTURECHANGED => input::lost(&state.host, wparam.0 as i32 & 0xffff),
            WM_INPUT => if state.mouse3d.as_ref().is_some_and(|m| m.on_input(lparam.0)) {
                return LRESULT(0);
            },
            WM_INPUT_DEVICE_CHANGE => if let Some(m) = &state.mouse3d {
                m.on_device_change(wparam.0, lparam.0);
            },
            WM_KEYDOWN | WM_SYSKEYDOWN => state.alt.set(false),
            WM_KEYUP | WM_SYSKEYUP => state.alt.set(wparam.0 == usize::from(VK_MENU)),
            // Alt and digits on the keypad type a character as Alt comes up. It
            // belongs to no key press, so winit has no event for it.
            WM_CHAR if state.alt.take() => {
                input::typed(&state.host, wparam.0 as u16);
                return LRESULT(0);
            }
            _ => {}
        }
        unsafe { DefSubclassProc(hwnd, kind, wparam, lparam) }
    }
}

#[cfg(unix)]
mod imp {
    use super::super::client::View;
    use cef::{Browser, BrowserHost};
    use std::sync::Arc;

    pub struct Hooks;

    impl Hooks {
        pub fn new(_hwnd: isize, _browser: Browser, _host: BrowserHost, _view: Arc<View>) -> Self {
            Self
        }

        pub fn mouse3d_ready(&self) {}

        #[allow(dead_code)]
        pub fn cursor(&self, _cursor: isize) {}

        pub fn pinching(&self) -> bool {
            false
        }
    }

    pub fn standard(_allowed: bool) -> isize {
        0
    }
}

pub(super) use imp::{Hooks, standard};
