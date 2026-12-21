//! The page's side of the host. CEF's renderer process receives a capability
//! only for the main editor. A panel gets page.js and nothing that reaches us.
//! Ordinary updates and asynchronous previews use the shared HTTP port.
//! An exact pointer query needs a result in the current JS call. Its reply
//! goes straight from the native viewport into the caller's shared mapping.
use crate::host::{Host, MAX_BATCH};
use cef::*;
use std::{
    cell::{Cell, RefCell}, collections::HashMap, ptr,
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};

// Status, length, sequence, then the host's receive and reply times in
// performance counter ticks. Only the benchmark reads the times.
const HEADER: usize = 32;
const FAILED: u32 = 1 << 31;
const REPLY: usize = 1024 * 1024;
/// Ceiling for async binary IPC batches; larger uploads stream as HTTP Blobs.
const MAX_SUBMIT: usize = 64 * 1024;
const PAGE: &str = include_str!("page.js");

struct Grant {
    app: String,
    token: String,
    bench: bool,
}

thread_local! {
    // CEF creates and releases JS contexts on its render thread.
    static GRANTS: RefCell<HashMap<i32, Grant>> = RefCell::default();
    // Keyed by frame identifier so overlapping RenderDocument main frames on reload never collide.
    static REPLIES: RefCell<HashMap<String, (V8Context, V8Value)>> = RefCell::default();
    static MOUSE3D: RefCell<HashMap<String, (V8Context, V8Value)>> = RefCell::default();
    // Milliseconds the last query spent reaching the host, in the
    // render queue, and waiting for this thread to notice the reply.
    static TIMES: Cell<[f64; 3]> = const { Cell::new([0.; 3]) };
}

pub fn grant(host: &Host, bench: bool) -> Option<DictionaryValue> {
    let extra = dictionary_value_create()?;
    extra.set_string(Some(&"app".into()), Some(&format!("{}/app/", host.origin).as_str().into()));
    extra.set_string(Some(&"token".into()), Some(&host.token.as_str().into()));
    extra.set_bool(Some(&"bench".into()), i32::from(bench));
    Some(extra)
}

pub fn allowed(url: &str, app: &str) -> bool {
    url.split(['?', '#']).next() == Some(app)
}

pub fn text(value: CefStringUserfree) -> String {
    CefString::from(&value).to_string()
}

wrap_render_process_handler! {
    pub(super) struct Renderer;
    impl RenderProcessHandler {
        fn on_browser_created(&self, browser: Option<&mut Browser>, extra: Option<&mut DictionaryValue>) {
            let (Some(browser), Some(extra)) = (browser, extra) else { return };
            let token = text(extra.string(Some(&"token".into())));
            if browser.is_popup() != 0 || token.is_empty() { return; }
            let app = text(extra.string(Some(&"app".into())));
            let bench = extra.bool(Some(&"bench".into())) != 0;
            GRANTS.with_borrow_mut(|all| all.insert(browser.identifier(), Grant { app, token, bench }));
        }
        fn on_browser_destroyed(&self, browser: Option<&mut Browser>) {
            if let Some(browser) = browser {
                let id = browser.identifier();
                GRANTS.with_borrow_mut(|all| all.remove(&id));
            }
        }
        fn on_context_created(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            let (Some(browser), Some(frame), Some(context)) = (browser, frame, context) else { return };
            // DevTools adds script worlds of its own to a page. They share its events, and get nothing.
            let own = frame.v8_context().is_some_and(|own| own.is_same(Some(context)) != 0);
            if frame.is_main() == 0 || !own { return; }
            if browser.is_popup() != 0 { return evaluate(context, &format!("({PAGE})()")); }
            GRANTS.with_borrow(|all| {
                let Some(grant) = all.get(&browser.identifier()) else { return };
                if !allowed(&text(frame.url()), &grant.app) { return; }
                install(context, frame, grant);
            });
        }
        fn on_context_released(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            let (Some(frame), Some(context)) = (frame, context) else { return };
            let fid = text(frame.identifier());
            REPLIES.with_borrow_mut(|all| {
                if all.get(&fid).is_some_and(|(ctx, _)| ctx.is_same(Some(context)) != 0) {
                    all.remove(&fid);
                }
            });
            MOUSE3D.with_borrow_mut(|all| {
                if all.get(&fid).is_some_and(|(ctx, _)| ctx.is_same(Some(context)) != 0) {
                    all.remove(&fid);
                }
            });
        }
        fn on_process_message_received(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>,
            source: ProcessId, message: Option<&mut ProcessMessage>) -> i32 {
            let (Some(frame), Some(message)) = (frame, message) else { return 0 };
            if source != ProcessId::BROWSER { return 0; }
            let name = text(message.name());
            if name == "oip-mouse3d" {
                let Some(list) = message.argument_list() else { return 1 };
                let fid = text(frame.identifier());
                let entry = MOUSE3D.with_borrow(|all| all.get(&fid).cloned());
                let Some((context, callback)) = entry else { return 1 };
                if context.enter() == 0 { return 1; }
                let kind = list.int(0);
                let id = list.double(1);
                match kind {
                    1 => {
                        let vid = list.int(2);
                        let pid = list.int(3);
                        let name = text(list.string(4));
                        let args = [
                            v8_value_create_int(1),
                            v8_value_create_double(id),
                            v8_value_create_int(vid),
                            v8_value_create_int(pid),
                            v8_value_create_string(Some(&name.as_str().into())),
                        ];
                        let _ = callback.execute_function(None, Some(&args));
                    }
                    2 => {
                        let args = [v8_value_create_int(2), v8_value_create_double(id)];
                        let _ = callback.execute_function(None, Some(&args));
                    }
                    3 => {
                        let report_id = list.int(2);
                        let mut empty = 0u8;
                        let payload = match list.binary(3) {
                            Some(bin) if bin.size() > 0 && !bin.raw_data().is_null() =>
                                v8_value_create_array_buffer_with_copy(bin.raw_data() as *mut u8, bin.size()),
                            _ => v8_value_create_array_buffer_with_copy(&raw mut empty, 0),
                        };
                        let args = [
                            v8_value_create_int(3),
                            v8_value_create_double(id),
                            v8_value_create_int(report_id),
                            payload,
                        ];
                        let _ = callback.execute_function(None, Some(&args));
                    }
                    _ => {}
                }
                context.exit();
                return 1;
            }
            if name != "oip-reply" { return 0; }
            let Some(list) = message.argument_list() else { return 0 };
            let id = list.double(0);
            let ok = list.bool(1) != 0;
            let fid = text(frame.identifier());
            let entry = REPLIES.with_borrow(|all| all.get(&fid).cloned());
            let Some((context, callback)) = entry else { return 1 };
            if context.enter() == 0 { return 1; }
            let mut empty = 0u8;
            let payload = if ok {
                match list.binary(2) {
                    Some(bin) if bin.size() > 0 && !bin.raw_data().is_null() =>
                        v8_value_create_array_buffer_with_copy(bin.raw_data() as *mut u8, bin.size()),
                    _ => v8_value_create_array_buffer_with_copy(&raw mut empty, 0),
                }
            } else {
                let message = text(list.string(2));
                v8_value_create_string(Some(&message.as_str().into()))
            };
            let args = [v8_value_create_double(id), v8_value_create_bool(i32::from(ok)), payload];
            let _ = callback.execute_function(None, Some(&args));
            context.exit();
            1
        }
        fn on_focused_node_changed(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, node: Option<&mut Domnode>) {
            let Some(frame) = frame else { return };
            // A password gets the letters that were typed, not what an input method makes of them.
            let editing = node.is_some_and(|node| node.is_editable() != 0
                && node.form_control_element_type() != DomFormControlType::INPUT_PASSWORD);
            tell(frame, "oip-editing", |list| list.set_bool(0, i32::from(editing)));
        }
    }
}

fn evaluate(context: &V8Context, source: &str) {
    context.eval(Some(&source.into()), None, 1, Some(&mut None), Some(&mut None));
}

fn tell(frame: &Frame, name: &str, fill: impl FnOnce(&ListValue) -> i32) {
    let Some(mut message) = process_message_create(Some(&name.into())) else { return };
    let Some(list) = message.argument_list() else { return };
    fill(&list);
    frame.send_process_message(ProcessId::BROWSER, Some(&mut message));
}

fn install(context: &V8Context, frame: &Frame, grant: &Grant) {
    let Some(global) = context.global() else { return };
    let mut handler = Call::new(frame.clone(), grant.token.clone());
    for name in [
        "oipQuery", "oipSubmit", "oipOnReply", "oipClosed", "oipTimes", "oipHold", "oipColour",
        "oipFolder", "oipWindow", "oipOnMouse3d", "oipMouse3dReady",
    ] {
        let name = CefString::from(name);
        let Some(mut function) = v8_value_create_function(Some(&name), Some(&mut handler)) else { return };
        global.set_value_bykey(Some(&name), Some(&mut function), Default::default());
    }
    evaluate(context, &format!(
        r#"({PAGE})(window.oipHold, window.oipColour, window.oipFolder);
        (() => {{
            const closed = window.oipClosed;
            const winCmd = window.oipWindow;
            const postIpc = window.oipSubmit;
            const inflight = new Map();
            window.oipOnReply((id, ok, payload) => {{
                const entry = inflight.get(id);
                if (!entry) return;
                inflight.delete(id);
                if (ok) entry[0](payload);
                else entry[1](new Error(typeof payload === 'string' ? payload : 'Native submit failed'));
            }});
            const submit = (id, buffer, offset, length) => new Promise((resolve, reject) => {{
                inflight.set(id, [resolve, reject]);
                const error = postIpc(id, buffer, offset, length);
                if (typeof error === 'string') {{
                    inflight.delete(id);
                    reject(new Error(error));
                }}
            }});
            const customFrame = {};
            const hasNativeMouse3d = {};
            const mouse3dDevices = new Map();
            const mouse3dListeners = new Set();
            let mouse3dAsked = false;
            const mouse3dReady = window.oipMouse3dReady;
            if (hasNativeMouse3d) {{
                window.oipOnMouse3d((kind, id, a, b, c) => {{
                    let event;
                    if (kind === 1) {{
                        const dev = {{ id, vendorId: a, productId: b, name: c || '' }};
                        mouse3dDevices.set(id, dev);
                        event = {{ kind: 'connect', ...dev }};
                    }} else if (kind === 2) {{
                        mouse3dDevices.delete(id);
                        event = {{ kind: 'disconnect', id }};
                    }} else if (kind === 3) {{
                        event = {{ kind: 'report', id, reportId: a, data: new Uint8Array(b) }};
                    }} else return;
                    for (const fn of mouse3dListeners) fn(event);
                }});
            }}
            const markShell = () => {{ if (customFrame && document.documentElement) document.documentElement.dataset.nativeShell = ''; }};
            markShell();
            if (customFrame && !document.documentElement) document.addEventListener('readystatechange', markShell, {{ once: true }});
            const native = window.__oipNative = {{ token: '{}', bench: {}, graphics: '{}', query: window.oipQuery, submit,
                pickFolder: window.__oipPage.pickFolder,
                ...(hasNativeMouse3d ? {{
                    mouse3d: {{
                        devices: () => [...mouse3dDevices.values()],
                        subscribe(fn) {{
                            mouse3dListeners.add(fn);
                            if (!mouse3dAsked) {{ mouse3dAsked = true; mouse3dReady(); }}
                            return () => mouse3dListeners.delete(fn);
                        }},
                    }},
                }} : {{}}),
                ...(customFrame ? {{
                    window: {{
                        minimize: (panel = '') => winCmd('minimize', panel),
                        toggleMaximize: (panel = '') => winCmd('maximize', panel),
                        close: (panel = '') => winCmd('close', panel),
                        setPanelChrome: (panel, on) => winCmd(on ? 'chrome:on' : 'chrome:off', panel),
                    }},
                }} : {{}}),
                // The host asks before it closes the window.
                async close(serial) {{
                    let saved = false;
                    try {{ await native.flushProject?.(); saved = true; }} catch (error) {{ console.error(error); }}
                    closed(serial, saved);
                }},
            }};
            if (native.bench) native.times = window.oipTimes;
            for (const name of ['oipQuery', 'oipSubmit', 'oipOnReply', 'oipClosed', 'oipTimes', 'oipHold', 'oipColour', 'oipFolder', 'oipWindow', 'oipOnMouse3d', 'oipMouse3dReady']) delete window[name];
            if (native.bench) localStorage.setItem('oip-web/tutorial-done', '1');
        }})();
        {}"#,
        cfg!(windows), super::mouse3d::SUPPORTED && !grant.bench, grant.token, grant.bench, crate::viewport::graphics(), include_str!("../services/bridge.js")
    ));
}

wrap_v8_handler! {
    struct Call { frame: Frame, token: String }
    impl V8Handler {
        fn execute(&self, name: Option<&CefString>, _object: Option<&mut V8Value>,
            args: Option<&[Option<V8Value>]>, result: Option<&mut Option<V8Value>>,
            _exception: Option<&mut CefString>) -> i32 {
            let Some(name) = name.map(CefString::to_string) else { return 0 };
            // A call without arguments arrives with no argument list.
            if name == "oipTimes" {
                let Some(result) = result else { return 0 };
                let mut times = TIMES.get();
                *result = v8_value_create_array_buffer_with_copy(times.as_mut_ptr().cast(), size_of_val(&times));
                return 1;
            }
            if name == "oipFolder" {
                tell(&self.frame, "oip-folder", |_| 1);
                return 1;
            }
            if name == "oipMouse3dReady" {
                tell(&self.frame, "oip-mouse3d-ready", |_| 1);
                return 1;
            }
            let Some(args) = args else { return 0 };
            if name == "oipOnReply" {
                let [Some(callback)] = args else { return 0 };
                if callback.is_function() != 0 && let Some(context) = v8_context_get_current_context() {
                    let fid = text(self.frame.identifier());
                    REPLIES.with_borrow_mut(|all| all.insert(fid, (context, callback.clone())));
                }
                return 1;
            }
            if name == "oipOnMouse3d" {
                let [Some(callback)] = args else { return 0 };
                if callback.is_function() != 0 && let Some(context) = v8_context_get_current_context() {
                    let fid = text(self.frame.identifier());
                    MOUSE3D.with_borrow_mut(|all| all.insert(fid, (context, callback.clone())));
                }
                return 1;
            }
            if name == "oipSubmit" {
                let Some(result) = result else { return 0 };
                if let Err(message) = submit(&self.frame, &self.token, args) {
                    *result = v8_value_create_string(Some(&message.as_str().into()));
                }
                return 1;
            }
            if name == "oipClosed" {
                let [Some(serial), Some(saved)] = args else { return 0 };
                tell(&self.frame, "oip-closed", |list| {
                    list.set_int(0, serial.int_value());
                    list.set_bool(1, saved.bool_value())
                });
                return 1;
            }
            if name == "oipHold" {
                let [Some(on)] = args else { return 0 };
                tell(&self.frame, "oip-hold", |list| list.set_bool(0, on.bool_value()));
                return 1;
            }
            if name == "oipColour" {
                let [Some(x), Some(y)] = args else { return 0 };
                tell(&self.frame, "oip-colour", |list| {
                    list.set_double(0, x.double_value());
                    list.set_double(1, y.double_value())
                });
                return 1;
            }
            if name == "oipWindow" {
                let [Some(action), Some(panel)] = args else { return 0 };
                let action = text(action.string_value());
                let panel = text(panel.string_value());
                tell(&self.frame, "oip-window", |list| {
                    list.set_string(0, Some(&action.as_str().into()));
                    list.set_string(1, Some(&panel.as_str().into()))
                });
                return 1;
            }
            let Some(result) = result else { return 0 };
            *result = match query(&self.frame, &self.token, args) {
                Ok(value) => Some(value),
                Err(message) => v8_value_create_string(Some(&message.as_str().into())),
            };
            1
        }
    }
}

fn submit(frame: &Frame, token: &str, args: &[Option<V8Value>]) -> crate::Result<()> {
    let [Some(id), Some(buffer), Some(offset), Some(length)] = args else {
        return Err("Invalid submit".into());
    };
    let id = id.double_value() as u64;
    let offset = offset.uint_value() as usize;
    let length = length.uint_value() as usize;
    if !(1..u64::MAX).contains(&id) || buffer.is_array_buffer() == 0 ||
        !(1..=MAX_SUBMIT).contains(&length) || offset.checked_add(length).is_none_or(|end| end > buffer.array_buffer_byte_length()) {
        return Err("Invalid native submit range".into());
    }
    let input = buffer.array_buffer_data().cast::<u8>();
    if input.is_null() { return Err("Missing submit storage".into()); }
    // SAFETY: validated offset + length lies within the non-detached V8 array buffer.
    let bytes = unsafe { std::slice::from_raw_parts(input.add(offset), length) };
    let mut binary = binary_value_create(Some(bytes)).ok_or("Cannot allocate native submit")?;
    let name = format!("{token}:submit");
    let mut message = process_message_create(Some(&name.as_str().into())).ok_or("Cannot create native submit")?;
    let list = message.argument_list().ok_or("Cannot fill native submit")?;
    list.set_double(0, id as f64);
    list.set_binary(1, Some(&mut binary));
    frame.send_process_message(ProcessId::BROWSER, Some(&mut message));
    Ok(())
}

fn query(frame: &Frame, token: &str, args: &[Option<V8Value>]) -> crate::Result<V8Value> {
    let [Some(id), Some(buffer), Some(offset), Some(length)] = args else {
        return Err("Invalid query".into());
    };
    let id = id.double_value() as u64;
    let offset = offset.uint_value() as usize;
    let length = length.uint_value() as usize;
    if !(2..u64::MAX).contains(&id) || buffer.is_array_buffer() == 0 ||
        !(1..=MAX_BATCH).contains(&length) || offset.checked_add(length).is_none_or(|end| end > buffer.array_buffer_byte_length()) {
        return Err("Invalid native query range".into());
    }
    let capacity = length.max(REPLY);
    let builder = shared_process_message_builder_create(Some(&token.into()), HEADER + capacity)
        .ok_or("Cannot allocate native query")?;
    let memory = builder.memory().cast::<u8>();
    let input = buffer.array_buffer_data().cast::<u8>();
    if memory.is_null() || input.is_null() { return Err("Missing query storage".into()); }
    // SAFETY: the builder owns this mapping until build. No JS runs while
    // copying the validated range from the non-detached V8 array buffer.
    unsafe {
        memory.cast::<u32>().write(0);
        memory.add(4).cast::<u32>().write(length as u32);
        memory.add(8).cast::<u64>().write(id);
        ptr::copy_nonoverlapping(input.add(offset), memory.add(HEADER), length);
    }
    let mut message = builder.build().ok_or("Cannot build native query")?;
    let reply = message.shared_memory_region().ok_or("Cannot map native reply")?;
    let memory = reply.memory().cast::<u8>();
    if memory.is_null() || reply.size() != HEADER + capacity { return Err("Invalid native mapping".into()); }
    let sent = crate::ring::ticks();
    frame.send_process_message(ProcessId::BROWSER, Some(&mut message));
    // The CEF mapping outlives the sent message. A release store on the
    // render queue publishes the byte count plus one, including empty replies.
    let status = unsafe { &*memory.cast::<AtomicU32>() };
    let start = Instant::now();
    let mut state = status.load(Ordering::Acquire);
    while state == 0 {
        if start.elapsed() > Duration::from_secs(15) { return Err("Native query timed out".into()); }
        // The shortest sleep is about half a millisecond, longer than most picks.
        match start.elapsed().as_micros() {
            ..300 => std::hint::spin_loop(),
            ..2000 => std::thread::yield_now(),
            _ => std::thread::sleep(Duration::from_micros(100)),
        }
        state = status.load(Ordering::Acquire);
    }
    // SAFETY: the host stored both times before publishing the status.
    let (received, done) = unsafe { (memory.add(16).cast::<i64>().read(), memory.add(24).cast::<i64>().read()) };
    let ms = crate::ring::milliseconds;
    TIMES.set([ms(received - sent), ms(done - received), ms(crate::ring::ticks() - done)]);
    let length = (state & !FAILED).wrapping_sub(1) as usize;
    if length > capacity { return Err("Invalid native reply".into()); }
    // SAFETY: the mapping remains live until V8 has made its copy.
    let output = unsafe { memory.add(HEADER) };
    if state & FAILED != 0 {
        return Err(String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(output, length) }).into_owned());
    }
    v8_value_create_array_buffer_with_copy(output, length).ok_or("Cannot create query result".into())
}

/// What a page reports to the window it is in.
pub enum Told {
    Closed { serial: i32, saved: bool },
    Hold(bool),
    Colour(f64, f64),
    Folder,
    Mouse3dReady,
    Editing(bool),
    Window { action: String, panel: String },
}

/// Only the editor comes with a host. Its queries go straight to the viewport.
pub fn receive(frame: &Frame, message: &ProcessMessage, host: Option<&Host>) -> Option<Told> {
    let name = text(message.name());
    if name == "oip-editing" { return Some(Told::Editing(message.argument_list()?.bool(0) != 0)); }
    let host = host?;
    if name == "oip-hold" { return Some(Told::Hold(message.argument_list()?.bool(0) != 0)); }
    if name == "oip-colour" {
        let list = message.argument_list()?;
        return Some(Told::Colour(list.double(0), list.double(1)));
    }
    if name == "oip-folder" { return Some(Told::Folder); }
    if name == "oip-mouse3d-ready" { return Some(Told::Mouse3dReady); }
    if name == "oip-window" {
        let list = message.argument_list()?;
        return Some(Told::Window { action: text(list.string(0)), panel: text(list.string(1)) });
    }
    if name == "oip-closed" {
        let list = message.argument_list()?;
        return Some(Told::Closed { serial: list.int(0), saved: list.bool(1) != 0 });
    }
    if name == host.token { query_viewport(host, message); }
    else if name.strip_prefix(&host.token) == Some(":submit") { submit_viewport(frame, host, message); }
    None
}

fn submit_viewport(frame: &Frame, host: &Host, message: &ProcessMessage) {
    let Some(list) = message.argument_list() else { return };
    let id = list.double(0) as u64;
    let Some(binary) = list.binary(1) else { return };
    let length = binary.size();
    let raw = binary.raw_data().cast::<u8>();
    if !(1..u64::MAX).contains(&id) || !(1..=MAX_SUBMIT).contains(&length) || raw.is_null() { return; }
    // SAFETY: CEF keeps the binary value alive through this callback.
    let data = unsafe { std::slice::from_raw_parts(raw, length) }.to_vec();
    let frame = frame.clone();
    host.query(id, data, move |result| {
        let payload = std::sync::Arc::new(std::sync::Mutex::new(Some(result)));
        cef::post_task(ThreadId::UI, Some(&mut SendReply::new(frame.clone(), id, payload)));
    });
}

wrap_task! {
    struct SendReply {
        frame: Frame,
        id: u64,
        result: std::sync::Arc<std::sync::Mutex<Option<crate::Result<Vec<u8>>>>>,
    }
    impl Task {
        fn execute(&self) {
            let Some(result) = self.result.lock().unwrap().take() else { return };
            reply_submit(&self.frame, self.id, result);
        }
    }
}

fn reply_submit(frame: &Frame, id: u64, result: crate::Result<Vec<u8>>) {
    if frame.is_valid() == 0 { return; }
    let Some(mut message) = process_message_create(Some(&"oip-reply".into())) else { return };
    let Some(list) = message.argument_list() else { return };
    list.set_double(0, id as f64);
    match result {
        Ok(bytes) => {
            list.set_bool(1, 1);
            if let Some(mut bin) = binary_value_create(Some(&bytes)) {
                list.set_binary(2, Some(&mut bin));
            }
        }
        Err(error) => {
            list.set_bool(1, 0);
            list.set_string(2, Some(&error.as_str().into()));
        }
    }
    frame.send_process_message(ProcessId::RENDERER, Some(&mut message));
}

fn query_viewport(host: &Host, message: &ProcessMessage) {
    let Some(region) = message.shared_memory_region() else { return };
    let memory = region.memory().cast::<u8>();
    let size = region.size();
    if !(HEADER + REPLY..=HEADER + MAX_BATCH).contains(&size) || memory.is_null() { return; }
    // SAFETY: the region is page aligned. Snapshot the header once and
    // copy only bounded bytes before interpreting any command data.
    let length = unsafe { memory.add(4).cast::<u32>().read() } as usize;
    let id = unsafe { memory.add(8).cast::<u64>().read() };
    if !(2..u64::MAX).contains(&id) || length == 0 || length > size - HEADER { return; }
    let mut data = vec![0; length];
    unsafe {
        ptr::copy_nonoverlapping(memory.add(HEADER), data.as_mut_ptr(), length);
        memory.add(16).cast::<i64>().write(crate::ring::ticks());
    }
    host.query(id, data, move |result| finish(region, result));
}

fn finish(region: SharedMemoryRegion, result: crate::Result<Vec<u8>>) {
    let (bytes, flag) = match &result {
        Ok(data) if data.len() <= region.size() - HEADER => (data.as_slice(), 0),
        Err(message) if message.len() <= region.size() - HEADER => (message.as_bytes(), FAILED),
        _ => ("Oversized native query result".as_bytes(), FAILED),
    };
    // SAFETY: receive checked the mapping. The host writes exactly once
    // and does not touch the payload after publishing the result.
    unsafe {
        let memory = region.memory().cast::<u8>();
        ptr::copy_nonoverlapping(bytes.as_ptr(), memory.add(HEADER), bytes.len());
        memory.add(24).cast::<i64>().write(crate::ring::ticks());
        (*memory.cast::<AtomicU32>()).store((bytes.len() as u32 + 1) | flag, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::allowed;
    #[test]
    fn grant_requires_the_exact_main_editor() {
        let app = "http://127.0.0.1:28173/app/";
        for tail in ["", "?scene=demo", "#anchor"] { assert!(allowed(&format!("{app}{tail}"), app)); }
        for url in ["about:blank", "http://127.0.0.1:28174/app/", "http://127.0.0.1:28173/app/sub", "https://example.org/app/"] {
            assert!(!allowed(url, app));
        }
    }
}
