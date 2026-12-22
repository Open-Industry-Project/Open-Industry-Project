//! The hidden page that reads a copy of the Electron app's profile (crate::legacy).
//! It has the old app's origin and no other access: no grant, no window and no network.
use super::client;
use cef::*;
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub(crate) const SCHEME: &str = "oip";
/// Standard, secure, CORS and fetch, as the old app registered it. The stored origin depends on the first.
pub(super) const OPTIONS: i32 = 1 | 8 | 16 | 64;
const PAGE: &[u8] = include_bytes!("legacy.html");

/// Takes the kind, the id and the bytes of a record. False stops the page.
pub(crate) type Sink = Arc<dyn Fn(&str, &str, &[u8]) -> bool + Send + Sync>;

#[derive(Default)]
struct Reader {
    context: Option<RequestContext>,
    browser: Option<Browser>,
    stopping: bool,
}
static READER: Mutex<Reader> = Mutex::new(Reader { context: None, browser: None, stopping: false });

pub(crate) fn read_legacy(cache: &Path, sink: Sink) -> crate::Result<()> {
    let settings = RequestContextSettings { cache_path: cache.to_string_lossy().as_ref().into(), ..Default::default() };
    let context = request_context_create_context(Some(&settings), Some(&mut Ready::new(sink)))
        .ok_or("Cannot open the copied profile")?;
    READER.lock().unwrap().context = Some(context);
    Ok(())
}

/// End the page. Chromium cannot shut down while it is open.
pub(super) fn stop() {
    let browser = {
        let mut reader = READER.lock().unwrap();
        reader.stopping = true;
        reader.browser.clone()
    };
    if let Some(host) = browser.and_then(|b| b.host()) { host.close_browser(1); }
    let deadline = Instant::now() + Duration::from_secs(5);
    while READER.lock().unwrap().browser.is_some() && Instant::now() < deadline {
        #[cfg(target_os = "macos")]
        do_message_loop_work();
        std::thread::sleep(Duration::from_millis(5));
    }
    let context = READER.lock().unwrap().context.take();
    drop(context);
}

wrap_request_context_handler! {
    struct Ready { sink: Sink }
    impl RequestContextHandler {
        fn on_request_context_initialized(&self, context: Option<&mut RequestContext>) {
            let Some(context) = context else { return };
            if READER.lock().unwrap().stopping { return; }
            context.register_scheme_handler_factory(Some(&SCHEME.into()), Some(&"app".into()),
                Some(&mut Factory::new(self.sink.clone())));
            let made = browser_host_create_browser(Some(&client::window_info(0)), Some(&mut Hidden::new()),
                Some(&"oip://app/app/".into()), Some(&client::settings(30)), None, Some(context));
            if made == 0 { (self.sink)("fail", "", b"Cannot open the import page"); }
        }
    }
}

wrap_client! {
    struct Hidden;
    impl Client {
        fn render_handler(&self) -> Option<RenderHandler> { Some(NoPaint::new()) }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> { Some(Span::new()) }
    }
}

wrap_render_handler! {
    struct NoPaint;
    impl RenderHandler {
        fn view_rect(&self, _browser: Option<&mut Browser>, rect: Option<&mut Rect>) {
            if let Some(rect) = rect { *rect = Rect { x: 0, y: 0, width: 16, height: 16 }; }
        }
    }
}

wrap_life_span_handler! {
    struct Span;
    impl LifeSpanHandler {
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(browser) = browser else { return };
            let mut reader = READER.lock().unwrap();
            reader.browser = Some(browser.clone());
            let stopping = reader.stopping;
            drop(reader);
            if stopping && let Some(host) = browser.host() { host.close_browser(1); }
        }
        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            let browser = READER.lock().unwrap().browser.take();
            drop(browser);
        }
    }
}

wrap_scheme_handler_factory! {
    struct Factory { sink: Sink }
    impl SchemeHandlerFactory {
        fn create(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _scheme: Option<&CefString>,
            _request: Option<&mut Request>) -> Option<ResourceHandler> {
            Some(Answer::new(self.sink.clone(), Arc::default()))
        }
    }
}

#[derive(Default)]
struct Reply {
    status: i32,
    body: &'static [u8],
}

fn posted(request: &Request) -> Vec<u8> {
    let Some(data) = request.post_data() else { return Vec::new() };
    let mut elements = vec![None; data.element_count()];
    data.elements(Some(&mut elements));
    let mut out = Vec::new();
    for element in elements.into_iter().flatten() {
        let start = out.len();
        out.resize(start + element.bytes_count(), 0);
        let read = element.bytes(out.len() - start, out[start..].as_mut_ptr());
        out.truncate(start + read);
    }
    out
}

/// `kind` and `id` of a `/put` address. Ids are hashes and `doc-` names, which a URL holds as they are.
fn record(url: &str) -> Option<(&str, &str)> {
    url.strip_prefix("oip://app/put?kind=")?.split_once("&id=")
}

wrap_resource_handler! {
    struct Answer { sink: Sink, reply: Arc<Mutex<Reply>> }
    impl ResourceHandler {
        fn open(&self, request: Option<&mut Request>, handled: Option<&mut i32>, _callback: Option<&mut Callback>) -> i32 {
            if let Some(handled) = handled { *handled = 1; }
            let Some(request) = request else { return 0 };
            let url = super::bridge::text(request.url());
            *self.reply.lock().unwrap() = if url == "oip://app/app/" {
                Reply { status: 200, body: PAGE }
            } else if let Some((kind, id)) = record(&url) {
                let taken = (self.sink)(kind, id, &posted(request));
                // The page has nothing more to do. Its browser would keep the copy open.
                if matches!(kind, "done" | "fail")
                    && let Some(host) = READER.lock().unwrap().browser.clone().and_then(|b| b.host()) {
                    host.close_browser(1);
                }
                Reply { status: if taken { 200 } else { 409 }, body: b"" }
            } else {
                Reply { status: 404, body: b"" }
            };
            1
        }
        fn response_headers(&self, response: Option<&mut Response>, length: Option<&mut i64>, _redirect: Option<&mut CefString>) {
            let reply = self.reply.lock().unwrap();
            if let Some(response) = response {
                response.set_status(reply.status);
                response.set_mime_type(Some(&"text/html".into()));
            }
            if let Some(length) = length { *length = reply.body.len() as i64; }
        }
        fn read(&self, out: *mut u8, room: i32, read: Option<&mut i32>, _callback: Option<&mut ResourceReadCallback>) -> i32 {
            let mut reply = self.reply.lock().unwrap();
            let n = reply.body.len().min(room.max(0) as usize);
            // SAFETY: Chromium gives a buffer of `room` bytes, and the static body does not overlap it.
            unsafe { std::ptr::copy_nonoverlapping(reply.body.as_ptr(), out, n); }
            reply.body = &reply.body[n..];
            if let Some(read) = read { *read = n as i32; }
            i32::from(n > 0)
        }
    }
}
