//! Attach Chromium's CrAppControlProtocol methods to winit's NSApplication class
//! so CEF's macOS initialization check passes without replacing winit's delegate.
use objc2::{
    ffi::{self, objc_getProtocol},
    msg_send,
    runtime::{AnyClass, AnyObject, Bool, Sel},
    sel,
};
use std::{
    ffi::{CStr, c_char},
    sync::atomic::{AtomicBool, Ordering},
};

static HANDLING_SEND_EVENT: AtomicBool = AtomicBool::new(false);

unsafe extern "C-unwind" fn is_handling_send_event(_this: *mut AnyObject, _cmd: Sel) -> Bool {
    Bool::new(HANDLING_SEND_EVENT.load(Ordering::Relaxed))
}

unsafe extern "C-unwind" fn set_handling_send_event(_this: *mut AnyObject, _cmd: Sel, value: Bool) {
    HANDLING_SEND_EVENT.store(value.as_bool(), Ordering::Relaxed);
}

/// Call after `winit::event_loop::EventLoop::build()` creates `[NSApplication sharedApplication]`
/// and before `cef::initialize()`.
pub(super) fn install_cr_app_protocol() {
    let Some(ns_app_cls) = AnyClass::get(c"NSApplication") else {
        return;
    };
    // SAFETY: Objective-C runtime calls on the main thread after NSApplication exists.
    unsafe {
        let app: *mut AnyObject = msg_send![ns_app_cls, sharedApplication];
        if app.is_null() {
            return;
        }
        let cls = ffi::object_getClass(app.cast()) as *mut AnyClass;
        if cls.is_null() {
            return;
        }
        let _ = ffi::class_addMethod(
            cls,
            sel!(isHandlingSendEvent),
            std::mem::transmute::<
                unsafe extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool,
                unsafe extern "C-unwind" fn(),
            >(is_handling_send_event),
            c"B@:".as_ptr() as *const c_char,
        );
        let _ = ffi::class_addMethod(
            cls,
            sel!(setHandlingSendEvent:),
            std::mem::transmute::<
                unsafe extern "C-unwind" fn(*mut AnyObject, Sel, Bool),
                unsafe extern "C-unwind" fn(),
            >(set_handling_send_event),
            c"v@:B".as_ptr() as *const c_char,
        );
        for name in [c"CrAppProtocol", c"CrAppControlProtocol", c"CefAppProtocol"] {
            attach_protocol(cls, name);
        }
    }
}

unsafe fn attach_protocol(cls: *mut AnyClass, name: &CStr) {
    let proto = unsafe { objc_getProtocol(name.as_ptr() as *const c_char) };
    if !proto.is_null() {
        let _ = unsafe { ffi::class_addProtocol(cls, proto) };
    }
}
