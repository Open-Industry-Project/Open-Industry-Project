//! Attach Chromium's CrAppControlProtocol methods to winit's NSApplication class
//! so CEF's macOS initialization check passes without replacing winit's delegate.
//! Open requests from Finder and links from a browser reach that delegate through a method added to its class.
use crate::link::Link;
use objc2::{
    ffi::{self, objc_getProtocol},
    msg_send,
    runtime::{AnyClass, AnyObject, Bool, Sel},
    sel,
};
use std::{
    cell::RefCell,
    ffi::{CStr, OsStr, c_char},
    os::unix::ffi::OsStrExt,
    path::PathBuf,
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

type Open = Box<dyn Fn(Vec<PathBuf>, Option<Link>)>;

thread_local! {
    // AppKit calls the delegate on the main thread only.
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
}

unsafe extern "C-unwind" fn open_urls(_this: *mut AnyObject, _cmd: Sel, _app: *mut AnyObject, urls: *mut AnyObject) {
    let mut paths = Vec::new();
    let mut link = None;
    // SAFETY: AppKit passes an NSArray of NSURL that lives through the call.
    unsafe {
        let count: usize = msg_send![urls, count];
        for at in 0..count {
            let url: *mut AnyObject = msg_send![urls, objectAtIndex: at];
            let file: bool = msg_send![url, isFileURL];
            if !file {
                let address: *mut AnyObject = msg_send![url, absoluteString];
                if !address.is_null() {
                    let text: *const c_char = msg_send![address, UTF8String];
                    if !text.is_null() {
                        link = CStr::from_ptr(text).to_str().ok().and_then(Link::parse).or(link);
                    }
                }
                continue;
            }
            let path: *const c_char = msg_send![url, fileSystemRepresentation];
            if !path.is_null() {
                paths.push(PathBuf::from(OsStr::from_bytes(CStr::from_ptr(path).to_bytes())));
            }
        }
    }
    if !paths.is_empty() || link.is_some() {
        OPEN.with_borrow(|open| {
            if let Some(open) = open {
                open(paths, link);
            }
        });
    }
}

/// Report the files and folders that Finder asks the app to open, and the links a browser hands it.
/// Call after the event loop is built and before it runs, since the request that
/// started the app arrives while AppKit finishes launching.
pub(super) fn on_open(open: impl Fn(Vec<PathBuf>, Option<Link>) + 'static) {
    OPEN.set(Some(Box::new(open)));
    let (Some(app_class), Some(defaults_class), Some(string_class), Some(dictionary_class)) = (
        AnyClass::get(c"NSApplication"),
        AnyClass::get(c"NSUserDefaults"),
        AnyClass::get(c"NSString"),
        AnyClass::get(c"NSDictionary"),
    ) else {
        return;
    };
    // SAFETY: Objective-C runtime calls on the main thread after winit set its delegate.
    unsafe {
        let app: *mut AnyObject = msg_send![app_class, sharedApplication];
        let delegate: *mut AnyObject = msg_send![app, delegate];
        if delegate.is_null() {
            return;
        }
        // Options::read already opens the paths on the command line. AppKit would report them again.
        let key: *mut AnyObject = msg_send![string_class, stringWithUTF8String: c"NSTreatUnknownArgumentsAsOpen".as_ptr()];
        let no: *mut AnyObject = msg_send![string_class, stringWithUTF8String: c"NO".as_ptr()];
        let values: *mut AnyObject = msg_send![dictionary_class, dictionaryWithObject: no, forKey: key];
        let defaults: *mut AnyObject = msg_send![defaults_class, standardUserDefaults];
        let _: () = msg_send![defaults, registerDefaults: values];
        let _ = ffi::class_addMethod(
            ffi::object_getClass(delegate.cast()) as *mut AnyClass,
            sel!(application:openURLs:),
            std::mem::transmute::<
                unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject),
                unsafe extern "C-unwind" fn(),
            >(open_urls),
            c"v@:@@".as_ptr() as *const c_char,
        );
    }
}

unsafe fn attach_protocol(cls: *mut AnyClass, name: &CStr) {
    let proto = unsafe { objc_getProtocol(name.as_ptr() as *const c_char) };
    if !proto.is_null() {
        let _ = unsafe { ffi::class_addProtocol(cls, proto) };
    }
}
