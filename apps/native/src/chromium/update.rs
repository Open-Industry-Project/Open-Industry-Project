//! Fetches the update feed and the installer (crate::update). Chromium's network uses the proxy and the
//! certificates of the system, which a plain HTTP client would not.
use super::client;
use crate::update::{Download, INTERVAL, Update, current};
use cef::{rc::Rc as _, *};
use std::{
    sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}},
    time::{Duration, Instant},
};

const FEED_LIMIT: usize = 64 * 1024;
/// Always the server's copy, and none kept.
const NO_CACHE: i32 = (sys::cef_urlrequest_flags_t::UR_FLAG_SKIP_CACHE.0 | sys::cef_urlrequest_flags_t::UR_FLAG_DISABLE_CACHE.0) as i32;

enum Job {
    Feed(Vec<u8>),
    File(Box<Download>),
    /// The answer was too long or could not be stored.
    Broken(String),
}

struct Active {
    request: Option<Urlrequest>,
    editor: Option<Browser>,
}
static ACTIVE: Mutex<Active> = Mutex::new(Active { request: None, editor: None });
static STOPPING: AtomicBool = AtomicBool::new(false);

/// Look for updates while this editor is open.
pub(super) fn watch(editor: Browser) {
    ACTIVE.lock().unwrap().editor = Some(editor);
    if let Some(update) = current().filter(|u| u.quiet()) {
        post_delayed_task(ThreadId::UI, Some(&mut Check::new(true)), update.delay().as_millis() as i64);
    }
}

pub(crate) fn check_update() {
    post_task(ThreadId::UI, Some(&mut Check::new(false)));
}

/// End the request. Chromium cannot shut down before.
pub(super) fn stop() {
    STOPPING.store(true, Ordering::Release);
    ACTIVE.lock().unwrap().editor = None;
    post_task(ThreadId::UI, Some(&mut Cancel::new()));
    let deadline = Instant::now() + Duration::from_secs(5);
    while ACTIVE.lock().unwrap().request.is_some() && Instant::now() < deadline {
        #[cfg(target_os = "macos")]
        do_message_loop_work();
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Tell the page to read the state again.
fn tell() {
    let editor = ACTIVE.lock().unwrap().editor.clone();
    if let Some(editor) = editor { client::run(&editor, "window.dispatchEvent(new Event('oip-update'))"); }
}

fn fetch(update: &Arc<Update>, url: &str, job: Job) {
    if STOPPING.load(Ordering::Acquire) { return; }
    let Some(mut request) = request_create() else { return update.fail("Cannot create a request".into()) };
    request.set_url(Some(&url.into()));
    request.set_flags(NO_CACHE);
    let mut client = Answer::new(update.clone(), Arc::new(Mutex::new(job)));
    let made = urlrequest_create(Some(&mut request), Some(&mut client), None);
    if made.is_none() { update.fail("Cannot send a request".into()); }
    ACTIVE.lock().unwrap().request = made;
}

/// Check the file on a thread of its own, since it can take seconds.
fn verify(update: Arc<Update>, download: Download) {
    std::thread::spawn(move || {
        if let Err(error) = update.loaded(download) { update.fail(error); }
        tell();
    });
}

wrap_task! {
    struct Check { again: bool }
    impl Task {
        fn execute(&self) {
            let Some(update) = current().filter(|_| !STOPPING.load(Ordering::Acquire)) else { return };
            if let Some(url) = update.begin() { fetch(&update, &url, Job::Feed(Vec::new())); }
            tell();
            if self.again { post_delayed_task(ThreadId::UI, Some(&mut Check::new(true)), INTERVAL.as_millis() as i64); }
        }
    }
}

wrap_task! {
    struct Cancel;
    impl Task {
        fn execute(&self) {
            let request = ACTIVE.lock().unwrap().request.take();
            if let Some(request) = request { request.cancel(); }
        }
    }
}

wrap_urlrequest_client! {
    struct Answer { update: Arc<Update>, job: Arc<Mutex<Job>> }
    impl UrlrequestClient {
        fn on_download_data(&self, _request: Option<&mut Urlrequest>, data: *const u8, length: usize) {
            if data.is_null() || length == 0 { return; }
            // SAFETY: Chromium gives `length` bytes, which live through this call.
            let bytes = unsafe { std::slice::from_raw_parts(data, length) };
            let mut job = self.job.lock().unwrap();
            let error = match &mut *job {
                Job::Feed(text) if text.len() + length <= FEED_LIMIT => { text.extend_from_slice(bytes); None }
                Job::Feed(_) => Some("The update feed is too long".into()),
                Job::File(download) => download.write(bytes).err(),
                Job::Broken(_) => None,
            };
            if let Some(error) = error { *job = Job::Broken(error); }
        }
        fn on_request_complete(&self, request: Option<&mut Urlrequest>) {
            if STOPPING.load(Ordering::Acquire) { return; }
            let Some(request) = request else { return };
            ACTIVE.lock().unwrap().request = None;
            let status = request.response().map_or(0, |r| r.status());
            let done = request.request_status() == UrlrequestStatus::SUCCESS && status == 200;
            let job = std::mem::replace(&mut *self.job.lock().unwrap(), Job::Broken(String::new()));
            let result = match job {
                Job::Broken(error) => Err(error),
                _ if !done => Err(format!("The update server did not answer ({})", if status > 0 { status } else { request.request_error().get_raw() as i32 })),
                Job::File(download) => { verify(self.update.clone(), *download); return; }
                Job::Feed(text) => self.update.heard(&String::from_utf8_lossy(&text)).map(|next| match next {
                    Some(download) if download.here() => verify(self.update.clone(), download),
                    Some(download) => {
                        let url = download.url.clone();
                        fetch(&self.update, &url, Job::File(Box::new(download)));
                    }
                    None => {}
                }),
            };
            if let Err(error) = result { self.update.fail(error); }
            tell();
        }
    }
}
