//! Native 3D mouse HID capture via Win32 Raw Input, forwarded to the editor
//! over CEF binary IPC. Uses public HID multi-axis controller usage (0x01:0x08)
//! so no vendor SDK or driver is required and 3DxWare can stay running.
use cef::{
    Browser, ImplBrowser, ImplFrame, ImplListValue, ImplProcessMessage, ImplTask, ProcessId, Task,
    ThreadId, WrapTask, binary_value_create, process_message_create, rc::Rc, wrap_task,
};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

pub const MULTI_AXIS_USAGE_PAGE: u16 = 0x01;
pub const MULTI_AXIS_USAGE: u16 = 0x08;
/// Native Raw Input capture is wired on Windows; Unix shells fall back to browser paths.
pub const SUPPORTED: bool = cfg!(windows);

const MAX_QUEUE: usize = 64;
const MAX_REPORT_BYTES: usize = 1024;
const MAX_REPORTS_PER_PACKET: usize = 64;

/// True for 3Dconnexion vendor 0x256f or Logitech-era 3D mice in 0x046d:0xc600..=0xc6ff.
pub fn is_three_d_mouse(vendor_id: u16, product_id: u16) -> bool {
    vendor_id == 0x256f || (vendor_id == 0x046d && (0xc600..=0xc6ff).contains(&product_id))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Connect {
        id: u32,
        vendor_id: u16,
        product_id: u16,
        name: String,
    },
    Disconnect {
        id: u32,
    },
    Report {
        id: u32,
        report_id: u8,
        data: Vec<u8>,
    },
}

/// Split a Win32 RAWHID payload buffer into (report_id, payload) slices.
/// Each report begins with its 1-byte report id followed by payload bytes.
pub fn split_hid_reports(raw_data: &[u8], size_hid: usize, count: usize) -> Vec<(u8, &[u8])> {
    if size_hid < 2 || size_hid > MAX_REPORT_BYTES || count == 0 || count > MAX_REPORTS_PER_PACKET {
        return Vec::new();
    }
    let Some(total) = size_hid.checked_mul(count) else {
        return Vec::new();
    };
    if total > raw_data.len() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(count);
    for chunk in raw_data[..total].chunks_exact(size_hid) {
        out.push((chunk[0], &chunk[1..]));
    }
    out
}

/// Bounded queue bridging the window thread and CEF's UI thread.
/// Consecutive motion reports (id 1 or 2) for the same device coalesce to the
/// newest payload so a busy UI thread never builds input lag; button reports
/// and connect/disconnect edges stay ordered and lossless.
#[derive(Default)]
struct QueueState {
    events: VecDeque<Event>,
    scheduled: bool,
}

impl QueueState {
    fn push(&mut self, event: Event) -> bool {
        if let Event::Report { id, report_id: r @ (1 | 2), data } = event {
            if let Some(Event::Report { data: prev, .. }) = self.events.iter_mut().rev().find(|e| {
                matches!(e, Event::Report { id: eid, report_id: er, .. } if *eid == id && *er == r)
            }) {
                *prev = data;
                return !std::mem::replace(&mut self.scheduled, true);
            }
            if self.events.len() >= MAX_QUEUE {
                return false;
            }
            self.events.push_back(Event::Report { id, report_id: r, data });
        } else {
            if self.events.len() >= MAX_QUEUE {
                // Drop the oldest motion report first so button edges and hotplug survive.
                if let Some(pos) = self
                    .events
                    .iter()
                    .position(|e| matches!(e, Event::Report { report_id: 1 | 2, .. }))
                {
                    self.events.remove(pos);
                } else {
                    self.events.pop_front();
                }
            }
            self.events.push_back(event);
        }
        !std::mem::replace(&mut self.scheduled, true)
    }

    fn drain(&mut self) -> Vec<Event> {
        self.scheduled = false;
        self.events.drain(..).collect()
    }
}

#[derive(Clone)]
struct Dispatcher {
    browser: Browser,
    queue: Arc<Mutex<QueueState>>,
}

impl Dispatcher {
    fn new(browser: Browser) -> Self {
        Self { browser, queue: Arc::default() }
    }

    fn send(&self, event: Event) {
        let should_schedule = self.queue.lock().unwrap().push(event);
        if should_schedule {
            cef::post_task(ThreadId::UI, Some(&mut Flush::new(self.browser.clone(), Arc::clone(&self.queue))));
        }
    }
}

wrap_task! {
    struct Flush {
        browser: Browser,
        queue: Arc<Mutex<QueueState>>,
    }
    impl Task {
        fn execute(&self) {
            let events = self.queue.lock().unwrap().drain();
            let Some(frame) = self.browser.main_frame() else { return };
            if frame.is_valid() == 0 {
                return;
            }
            for event in events {
                let Some(mut message) = process_message_create(Some(&"oip-mouse3d".into())) else {
                    continue;
                };
                let Some(list) = message.argument_list() else { continue };
                match event {
                    Event::Connect { id, vendor_id, product_id, name } => {
                        list.set_int(0, 1);
                        list.set_double(1, f64::from(id));
                        list.set_int(2, i32::from(vendor_id));
                        list.set_int(3, i32::from(product_id));
                        list.set_string(4, Some(&name.as_str().into()));
                    }
                    Event::Disconnect { id } => {
                        list.set_int(0, 2);
                        list.set_double(1, f64::from(id));
                    }
                    Event::Report { id, report_id, data } => {
                        list.set_int(0, 3);
                        list.set_double(1, f64::from(id));
                        list.set_int(2, i32::from(report_id));
                        let Some(mut bin) = binary_value_create(Some(&data)) else { continue };
                        list.set_binary(3, Some(&mut bin));
                    }
                }
                frame.send_process_message(ProcessId::RENDERER, Some(&mut message));
            }
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::{Dispatcher, Event, MULTI_AXIS_USAGE, MULTI_AXIS_USAGE_PAGE, is_three_d_mouse, split_hid_reports};
    use cef::Browser;
    use std::{
        cell::RefCell,
        collections::{HashMap, HashSet},
        mem::size_of,
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Devices::HumanInterfaceDevice::HidD_GetProductString,
        Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING},
        UI::{
            Input::{
                GetRawInputData, GetRawInputDeviceInfoW, GetRawInputDeviceList, HRAWINPUT,
                RAWINPUTDEVICE, RAWINPUTDEVICELIST, RAWINPUTHEADER, RID_DEVICE_INFO, RID_INPUT,
                RIDEV_DEVNOTIFY, RIDEV_REMOVE, RIDI_DEVICEINFO, RIDI_DEVICENAME, RIM_TYPEHID,
                RegisterRawInputDevices,
            },
            WindowsAndMessaging::{GIDC_ARRIVAL, GIDC_REMOVAL},
        },
    };

    #[derive(Clone)]
    struct Device {
        id: u32,
        vendor_id: u16,
        product_id: u16,
        name: String,
    }

    struct Inner {
        next_id: u32,
        devices: HashMap<isize, Device>,
        ignored: HashSet<isize>,
    }

    pub struct NativeMouse3d {
        registered: bool,
        dispatcher: Dispatcher,
        inner: RefCell<Inner>,
    }

    impl NativeMouse3d {
        /// Register Win32 Raw Input for multi-axis controllers on the main editor window.
        pub fn new(hwnd: isize, browser: Browser) -> Self {
            let rid = RAWINPUTDEVICE {
                usUsagePage: MULTI_AXIS_USAGE_PAGE,
                usUsage: MULTI_AXIS_USAGE,
                dwFlags: RIDEV_DEVNOTIFY,
                hwndTarget: hwnd as _,
            };
            // SAFETY: rid points to one valid RAWINPUTDEVICE for this HWND.
            let registered = unsafe { RegisterRawInputDevices(&rid, 1, size_of::<RAWINPUTDEVICE>() as u32) != 0 };
            let this = Self {
                registered,
                dispatcher: Dispatcher::new(browser),
                inner: RefCell::new(Inner {
                    next_id: 1,
                    devices: HashMap::new(),
                    ignored: HashSet::new(),
                }),
            };
            if registered {
                this.scan_connected(false);
            }
            this
        }

        /// Re-enumerate attached 3D mice and announce every live device to the newly loaded page.
        pub fn ready(&self) {
            if !self.registered {
                return;
            }
            self.scan_connected(true);
        }

        /// Handle WM_INPUT. Returns true if the message belonged to a matching 3D mouse.
        pub fn on_input(&self, lparam: isize) -> bool {
            if !self.registered {
                return false;
            }
            let hraw = lparam as HRAWINPUT;
            let header_size = size_of::<RAWINPUTHEADER>() as u32;
            let mut size = 0u32;
            // SAFETY: querying the required byte length writes only `size`.
            if unsafe { GetRawInputData(hraw, RID_INPUT, null_mut(), &mut size, header_size) } != 0 {
                return false;
            }
            let size = size as usize;
            if size < header_size as usize + 8 || size > 64 * 1024 {
                return false;
            }
            let mut stack = [0u8; 512];
            let mut heap = Vec::new();
            let buf = if size <= stack.len() {
                &mut stack[..size]
            } else {
                heap.resize(size, 0);
                heap.as_mut_slice()
            };
            let mut written = size as u32;
            // SAFETY: `buf` holds at least `written` bytes.
            if unsafe { GetRawInputData(hraw, RID_INPUT, buf.as_mut_ptr().cast(), &mut written, header_size) } != written {
                return false;
            }
            // SAFETY: size >= size_of::<RAWINPUTHEADER>().
            let header = unsafe { buf.as_ptr().cast::<RAWINPUTHEADER>().read_unaligned() };
            if header.dwType != RIM_TYPEHID {
                return false;
            }
            let h_device = header.hDevice as isize;
            let Some(device_id) = self.resolve_device(h_device) else {
                return false;
            };
            let hid_off = header_size as usize;
            // RAWHID starts with two u32 fields (dwSizeHid, dwCount) followed by bRawData.
            let size_hid = u32::from_ne_bytes(buf[hid_off..hid_off + 4].try_into().unwrap()) as usize;
            let count = u32::from_ne_bytes(buf[hid_off + 4..hid_off + 8].try_into().unwrap()) as usize;
            let raw_data = &buf[hid_off + 8..written as usize];
            for (report_id, payload) in split_hid_reports(raw_data, size_hid, count) {
                self.dispatcher.send(Event::Report {
                    id: device_id,
                    report_id,
                    data: payload.to_vec(),
                });
            }
            true
        }

        /// Handle WM_INPUT_DEVICE_CHANGE (arrival and removal).
        pub fn on_device_change(&self, wparam: usize, lparam: isize) {
            if !self.registered {
                return;
            }
            let h_device = lparam;
            match wparam as u32 {
                GIDC_ARRIVAL => {
                    self.inner.borrow_mut().ignored.remove(&h_device);
                    let _ = self.resolve_device(h_device);
                }
                GIDC_REMOVAL => {
                    let mut inner = self.inner.borrow_mut();
                    inner.ignored.remove(&h_device);
                    if let Some(removed) = inner.devices.remove(&h_device) {
                        drop(inner);
                        self.dispatcher.send(Event::Disconnect { id: removed.id });
                    }
                }
                _ => {}
            }
        }

        fn resolve_device(&self, h_device: isize) -> Option<u32> {
            {
                let inner = self.inner.borrow();
                if let Some(dev) = inner.devices.get(&h_device) {
                    return Some(dev.id);
                }
                if inner.ignored.contains(&h_device) {
                    return None;
                }
            }
            let Some((vendor_id, product_id, name)) = probe_device(h_device) else {
                self.inner.borrow_mut().ignored.insert(h_device);
                return None;
            };
            let device = {
                let mut inner = self.inner.borrow_mut();
                if let Some(existing) = inner.devices.get(&h_device) {
                    return Some(existing.id);
                }
                let id = inner.next_id;
                inner.next_id = inner.next_id.wrapping_add(1).max(1);
                let device = Device { id, vendor_id, product_id, name };
                inner.devices.insert(h_device, device.clone());
                device
            };
            self.dispatcher.send(Event::Connect {
                id: device.id,
                vendor_id: device.vendor_id,
                product_id: device.product_id,
                name: device.name,
            });
            Some(device.id)
        }

        fn scan_connected(&self, announce_existing: bool) {
            let mut count = 0u32;
            let elem = size_of::<RAWINPUTDEVICELIST>() as u32;
            // SAFETY: null pointer queries the number of attached raw input devices.
            if unsafe { GetRawInputDeviceList(null_mut(), &mut count, elem) } != 0 || count == 0 {
                return;
            }
            let mut list = vec![RAWINPUTDEVICELIST { hDevice: null_mut(), dwType: 0 }; count as usize];
            let mut actual = count;
            // SAFETY: list holds `actual` RAWINPUTDEVICELIST entries.
            if unsafe { GetRawInputDeviceList(list.as_mut_ptr(), &mut actual, elem) } == u32::MAX {
                return;
            }
            let mut live_handles = HashSet::new();
            for item in &list[..actual as usize] {
                if item.dwType != RIM_TYPEHID {
                    continue;
                }
                let h = item.hDevice as isize;
                live_handles.insert(h);
                let already = self.inner.borrow().devices.contains_key(&h);
                if !already {
                    let _ = self.resolve_device(h);
                } else if announce_existing && let Some(dev) = self.inner.borrow().devices.get(&h).cloned() {
                    self.dispatcher.send(Event::Connect {
                        id: dev.id,
                        vendor_id: dev.vendor_id,
                        product_id: dev.product_id,
                        name: dev.name,
                    });
                }
            }
            // Drop any device that disappeared before this rescan.
            let stale: Vec<Device> = {
                let mut inner = self.inner.borrow_mut();
                let gone: Vec<isize> = inner.devices.keys().copied().filter(|h| !live_handles.contains(h)).collect();
                gone.into_iter().filter_map(|h| inner.devices.remove(&h)).collect()
            };
            for dev in stale {
                self.dispatcher.send(Event::Disconnect { id: dev.id });
            }
        }
    }

    impl Drop for NativeMouse3d {
        fn drop(&mut self) {
            if !self.registered {
                return;
            }
            let rid = RAWINPUTDEVICE {
                usUsagePage: MULTI_AXIS_USAGE_PAGE,
                usUsage: MULTI_AXIS_USAGE,
                dwFlags: RIDEV_REMOVE,
                hwndTarget: null_mut(),
            };
            // SAFETY: removing our usage registration requires hwndTarget == null.
            unsafe {
                let _ = RegisterRawInputDevices(&rid, 1, size_of::<RAWINPUTDEVICE>() as u32);
            }
        }
    }

    fn probe_device(h_device: isize) -> Option<(u16, u16, String)> {
        let mut info: RID_DEVICE_INFO = unsafe { std::mem::zeroed() };
        info.cbSize = size_of::<RID_DEVICE_INFO>() as u32;
        let mut size = info.cbSize;
        // SAFETY: info is sized and zero-initialized with cbSize populated.
        let ok = unsafe {
            GetRawInputDeviceInfoW(h_device as HANDLE, RIDI_DEVICEINFO, (&raw mut info).cast(), &mut size)
        };
        if ok == u32::MAX || info.dwType != RIM_TYPEHID {
            return None;
        }
        // SAFETY: dwType == RIM_TYPEHID selects the `hid` union field.
        let hid = unsafe { info.Anonymous.hid };
        if hid.usUsagePage != MULTI_AXIS_USAGE_PAGE || hid.usUsage != MULTI_AXIS_USAGE {
            return None;
        }
        let vendor_id = hid.dwVendorId as u16;
        let product_id = hid.dwProductId as u16;
        if !is_three_d_mouse(vendor_id, product_id) {
            return None;
        }
        let name = read_product_name(h_device).unwrap_or_default();
        Some((vendor_id, product_id, name))
    }

    /// Query the USB HID product string with zero read/write access so it never
    /// conflicts with 3DxWare or exclusive device handles.
    fn read_product_name(h_device: isize) -> Option<String> {
        let mut chars = 0u32;
        // SAFETY: null buffer queries required UTF-16 code unit count.
        if unsafe { GetRawInputDeviceInfoW(h_device as HANDLE, RIDI_DEVICENAME, null_mut(), &mut chars) } != 0
            || chars == 0
            || chars > 4096
        {
            return None;
        }
        let mut path = vec![0u16; chars as usize + 1];
        let mut len = chars;
        // SAFETY: path has room for `chars` code units plus a trailing NUL.
        if unsafe { GetRawInputDeviceInfoW(h_device as HANDLE, RIDI_DEVICENAME, path.as_mut_ptr().cast(), &mut len) }
            == u32::MAX
        {
            return None;
        }
        // SAFETY: path is NUL-terminated; desired access 0 requests metadata only.
        let handle = unsafe {
            CreateFileW(
                path.as_ptr(),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                null(),
                OPEN_EXISTING,
                0,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return None;
        }
        let mut wide = [0u16; 128];
        // SAFETY: handle is open and wide is a valid writable UTF-16 buffer.
        let ok = unsafe { HidD_GetProductString(handle, wide.as_mut_ptr().cast(), (wide.len() * 2) as u32) };
        unsafe { CloseHandle(handle) };
        if ok == 0 {
            return None;
        }
        let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
        let text = String::from_utf16_lossy(&wide[..end]).trim().to_string();
        (!text.is_empty()).then_some(text)
    }
}

#[cfg(not(windows))]
mod imp {
    use cef::Browser;

    pub struct NativeMouse3d;

    impl NativeMouse3d {
        pub fn new(_hwnd: isize, _browser: Browser) -> Self {
            Self
        }

        pub fn ready(&self) {}
    }
}

pub(super) use imp::NativeMouse3d;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_expected_3d_mouse_vendor_and_product_ids() {
        assert!(is_three_d_mouse(0x256f, 0xc633));
        assert!(is_three_d_mouse(0x256f, 0x0001));
        assert!(is_three_d_mouse(0x046d, 0xc600));
        assert!(is_three_d_mouse(0x046d, 0xc626));
        assert!(is_three_d_mouse(0x046d, 0xc6ff));
        assert!(!is_three_d_mouse(0x046d, 0xc52b));
        assert!(!is_three_d_mouse(0x046d, 0xc700));
        assert!(!is_three_d_mouse(0x1234, 0xc633));
    }

    #[test]
    fn splits_single_and_batched_hid_reports_safely() {
        let mut packet = Vec::new();
        packet.push(1u8);
        packet.extend_from_slice(&[10, 0, 20, 0, 30, 0]);
        packet.push(2u8);
        packet.extend_from_slice(&[1, 0, 2, 0, 3, 0]);
        let reports = split_hid_reports(&packet, 7, 2);
        assert_eq!(reports.len(), 2);
        assert_eq!(reports[0], (1, &[10, 0, 20, 0, 30, 0][..]));
        assert_eq!(reports[1], (2, &[1, 0, 2, 0, 3, 0][..]));
        // Short, empty or overflowing packets return empty.
        assert!(split_hid_reports(&packet, 1, 1).is_empty());
        assert!(split_hid_reports(&packet, 7, 3).is_empty());
        assert!(split_hid_reports(&packet, 7, 0).is_empty());
        assert!(split_hid_reports(&packet, usize::MAX, 2).is_empty());
    }

    #[test]
    fn coalesces_motion_reports_without_dropping_buttons_or_split_axes() {
        let mut q = QueueState::default();
        assert!(q.push(Event::Report { id: 1, report_id: 1, data: vec![1, 0] }));
        assert!(!q.push(Event::Report { id: 1, report_id: 2, data: vec![2, 0] }));
        assert!(!q.push(Event::Report { id: 1, report_id: 1, data: vec![9, 0] }));
        assert!(!q.push(Event::Report { id: 1, report_id: 28, data: vec![3, 0] }));
        assert!(!q.push(Event::Report { id: 1, report_id: 28, data: vec![0, 0] }));
        let drained = q.drain();
        assert_eq!(
            drained,
            vec![
                Event::Report { id: 1, report_id: 1, data: vec![9, 0] },
                Event::Report { id: 1, report_id: 2, data: vec![2, 0] },
                Event::Report { id: 1, report_id: 28, data: vec![3, 0] },
                Event::Report { id: 1, report_id: 28, data: vec![0, 0] },
            ]
        );
    }
}
