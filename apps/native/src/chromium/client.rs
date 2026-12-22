//! Chromium's callbacks. Its UI thread runs all of them, and a pick waits in
//! the same queue, so each draws, answers or tells the window thread.
use super::{Notice, Page, bridge, drag, overlay::{self, Overlay}};
use crate::host::Host;
use base64::{Engine, prelude::BASE64_STANDARD};
use cef::*;
use std::{
    cell::RefCell,
    collections::{HashMap, hash_map::Entry},
    fs::File,
    io::{BufWriter, Write},
    path::PathBuf,
    sync::{Arc, Mutex, atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering}},
    time::{Duration, Instant},
};
use winit::{
    dpi::PhysicalPosition,
    event_loop::EventLoopProxy,
    window::Window as NativeWindow,
};

pub(super) struct View {
    pub host: Arc<Host>,
    pub events: EventLoopProxy<Notice>,
    pub bounds: Mutex<Bounds>,
    pub panel: Option<PopupFeatures>,
    pub panel_name: Option<String>,
    pub bench: Option<PathBuf>,
    /// What the page would do with a drop at the last drag position, or zero.
    pub drop: AtomicI32,
    /// How often it has said so. Every entry and every move of a drag gets an answer.
    pub answers: AtomicU32,
    /// Chromium's own menu is open.
    pub menu: AtomicBool,
    tip: Mutex<String>,
}

impl View {
    pub fn new(host: Arc<Host>, events: EventLoopProxy<Notice>, bounds: Bounds, panel: Option<PopupFeatures>,
        panel_name: Option<String>, bench: Option<PathBuf>) -> Arc<Self> {
        Arc::new(Self { host, events, bounds: Mutex::new(bounds), panel, panel_name, bench,
            drop: AtomicI32::new(0), answers: AtomicU32::new(0), menu: AtomicBool::default(), tip: Mutex::default() })
    }

    fn tell(&self, notice: Notice) {
        let _ = self.events.send_event(notice);
    }

    fn page(&self, browser: Option<&mut Browser>, page: Page) {
        if let Some(browser) = browser { self.tell(Notice::Page(browser.identifier(), page)); }
    }

    // A stationary scene can keep its last image through a monitor change.
    pub fn send_refresh(&self, browser: &Browser) {
        if self.panel.is_some() { return; }
        let ms = self.bounds.lock().unwrap().refresh_ms;
        run(browser, &format!("if (window.__oipNative) window.__oipNative.refreshMs = {ms}"));
    }

    /// A page on the web opens in the person's own browser.
    fn link(&self, browser: Option<&mut Browser>, url: &str, gesture: i32) -> bool {
        let web = url.starts_with("https://") && gesture != 0;
        if web { self.page(browser, Page::Link(url.into())); }
        web
    }
}

/// A rectangle on the desktop, in physical pixels.
#[derive(Clone, Copy, Default, PartialEq)]
pub(super) struct Area {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// The page, the corner of the frame around it and the monitor they are on.
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Bounds {
    pub hwnd: isize,
    pub scale: f64,
    pub page: Area,
    pub frame: PhysicalPosition<i32>,
    pub screen: Area,
    pub hertz: i32,
    pub refresh_ms: f64,
}

impl Bounds {
    pub fn of(window: &NativeWindow, bench: bool) -> crate::Result<Self> {
        let hwnd = crate::handle(window);
        if hwnd == 0 {
            return Err("Missing native editor window handle".into());
        }
        let area = |at: PhysicalPosition<i32>, size: winit::dpi::PhysicalSize<u32>|
            Area { x: at.x, y: at.y, width: size.width, height: size.height };
        let page = area(window.inner_position().unwrap_or_default(), window.inner_size());
        let monitor = window.current_monitor();
        let rate = monitor.as_ref().and_then(|m| m.refresh_rate_millihertz())
            .filter(|rate| (10_000..=1_000_000).contains(rate)).unwrap_or(60_000);
        let scale = if bench {
            std::env::var("OIP_CEF_SCALE").ok().and_then(|s| s.parse::<f64>().ok())
                .filter(|s| (0.5..=4.0).contains(s))
        } else { None }.unwrap_or_else(|| window.scale_factor());
        let nominal_ms = 1_000_000. / f64::from(rate);
        let refresh_ms = crate::viewport::exact_refresh_ms(nominal_ms);
        Ok(Self {
            hwnd, scale, page,
            frame: window.outer_position().unwrap_or_default(),
            screen: monitor.as_ref().map_or(page, |m| area(m.position(), m.size())),
            // Chromium needs whole Hz. Keep the monitor's full precision for the frame budget.
            hertz: (1000. / refresh_ms).ceil().clamp(30., 1000.) as i32,
            refresh_ms,
        })
    }

    /// In the pixels of the page. A partly covered one at the edge counts, or
    /// a fractional scale would leave a gap there.
    fn dips(&self, area: Area) -> Rect {
        let least = |n: i32| (f64::from(n) / self.scale).floor() as i32;
        let most = |n: u32| (f64::from(n) / self.scale).ceil().max(1.0) as i32;
        Rect { x: least(area.x), y: least(area.y), width: most(area.width), height: most(area.height) }
    }

    /// A point of the window for a drag, which has none outside the page.
    pub fn event(&self, x: f64, y: f64, modifiers: u32) -> Option<MouseEvent> {
        let inside = x >= 0. && y >= 0. && x < f64::from(self.page.width) && y < f64::from(self.page.height);
        inside.then(|| MouseEvent { x: (x / self.scale) as i32, y: (y / self.scale) as i32, modifiers })
    }
}

#[cfg(windows)]
pub(super) fn window_info(hwnd: isize) -> WindowInfo {
    WindowInfo {
        shared_texture_enabled: 1,
        external_begin_frame_enabled: 1,
        ..WindowInfo::default().set_as_windowless(cef::sys::HWND(hwnd as _))
    }
}

#[cfg(target_os = "macos")]
pub(super) fn window_info(_hwnd: isize) -> WindowInfo {
    WindowInfo {
        windowless_rendering_enabled: 1,
        shared_texture_enabled: 0,
        external_begin_frame_enabled: 1,
        ..WindowInfo::default()
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn window_info(_hwnd: isize) -> WindowInfo {
    WindowInfo {
        windowless_rendering_enabled: 1,
        shared_texture_enabled: 0,
        external_begin_frame_enabled: 1,
        ..WindowInfo::default()
    }
}

pub(super) fn settings(hertz: i32) -> BrowserSettings {
    BrowserSettings { windowless_frame_rate: hertz, background_color: 0, ..Default::default() }
}

pub(super) fn run(browser: &Browser, script: &str) {
    if let Some(frame) = browser.main_frame() { frame.execute_java_script(Some(&script.into()), None, 0); }
}

/// A folder for the page to import. Chromium's own dialog asks about an upload to
/// a site afterwards, in a window that can go behind the editor.
fn pick(browser: Browser, view: Arc<View>) {
    std::thread::spawn(move || {
        let hwnd = view.bounds.lock().unwrap().hwnd;
        let folder = match &view.bench {
            Some(dir) => Some(dir.join("import")).filter(|dir| dir.is_dir()),
            None => crate::project_files::pick(hwnd).unwrap_or_else(|error| { eprintln!("{error}"); None }),
        };
        let taken = folder.zip(browser.host()).is_some_and(|(folder, host)| drag::hand(&host, &view, &folder));
        if !taken { run(&browser, "window.__oipPage.folder()"); }
    });
}

/// File dialogs open in the folder that was used last, whatever path comes with a
/// download. Until there is one, Chromium would take the person's home folder.
fn first_folder(browser: &Browser) {
    let Some(settings) = browser.host().and_then(|host| host.request_context()) else { return };
    let used = settings.all_preferences(0).and_then(|all| all.dictionary(Some(&"selectfile".into())));
    let (None, Ok(folder), Some(mut value)) = (used, crate::project_files::downloads(), value_create()) else { return };
    value.set_string(Some(&folder.to_string_lossy().as_ref().into()));
    // CEF does nothing without a place for its error text.
    let mut error = CefString::from(" ");
    settings.set_preference(Some(&"selectfile.last_directory".into()), Some(&mut value), Some(&mut error));
}

const QUIET: &[&str] = &[
    "disable-background-networking", "disable-component-update", "disable-sync",
    "disable-domain-reliability", "disable-client-side-phishing-detection", "disable-default-apps",
    "disable-component-extensions-with-background-pages", "no-first-run",
    "no-default-browser-check", "no-pings",
];
const QUIET_FEATURES: &[&str] = &[
    "AutofillServerCommunication", "NetworkTimeServiceQuerying", "AimServerEligibilityEnabled",
    "AimServerRequestOnStartupEnabled", "SearchEnginePreconnect", "PreconnectToSearch", "OptimizationHints",
    "MediaRouter", "Translate", "SpareRendererForSitePerProcess", "EyeDropper",
];
// The on-device translator downloads its models through the component
// updater, which is off. Hide the API so the editor does not offer it.
// The eyedropper would need a window of its own, so page.js has another. The
// feature above is the one in Chromium's own colour picker.
const HIDDEN_APIS: &str = "TranslationAPI,LanguageDetectionAPI,EyeDropperAPI";

wrap_app! {
    pub(super) struct Application { events: Option<EventLoopProxy<Notice>> }
    impl App {
        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            self.events.clone().map(Process::new)
        }
        fn render_process_handler(&self) -> Option<RenderProcessHandler> {
            Some(bridge::Renderer::new())
        }
        // Every process has to know the scheme, or the old projects have another origin.
        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            if let Some(registrar) = registrar {
                registrar.add_custom_scheme(Some(&super::legacy::SCHEME.into()), super::legacy::OPTIONS);
            }
        }
        fn on_before_command_line_processing(&self, process: Option<&CefString>, cmd: Option<&mut CommandLine>) {
            let Some(cmd) = cmd else { return };
            // Child processes inherit the browser process's choices.
            if process.is_some_and(|name| !name.to_string().is_empty()) { return; }
            // The editor loads only from this computer. Left on, Chromium's
            // own services fetch component updates and trial settings from
            // Google and start an extension process.
            for name in QUIET {
                cmd.append_switch(Some(&(*name).into()));
            }
            cmd.append_switch_with_value(Some(&"disable-blink-features".into()), Some(&HIDDEN_APIS.into()));
            // Three minutes in, a process would measure whether the GPU can run
            // a language model. 8 says that this one may not be used for it.
            cmd.append_switch_with_value(Some(&"optimization-guide-performance-class".into()), Some(&"8".into()));
            // Started as administrator, Chromium would end here and start the
            // program again without those rights and with switches of its own.
            cmd.append_switch(Some(&"do-not-de-elevate".into()));
            // Two fingers on a touch screen would enlarge the page and leave
            // the viewport under it as it is.
            cmd.append_switch(Some(&"disable-pinch".into()));
            // A later value replaces an earlier one, so extend CEF's own list.
            let name = CefString::from("disable-features");
            let theirs = bridge::text(cmd.switch_value(Some(&name)));
            let mut features: Vec<_> = theirs.split(',').filter(|one| !one.is_empty()).chain(QUIET_FEATURES.iter().copied()).collect();
            if std::env::args().any(|a| a == "--bench") {
                cmd.append_switch(Some(&"disable-renderer-backgrounding".into()));
                cmd.append_switch(Some(&"disable-backgrounding-occluded-windows".into()));
                features.push("CalculateNativeWinOcclusion");
                // verify-native-quiet.mjs reads every connection from this log.
                if let Ok(path) = std::env::var("OIP_CEF_NETLOG") {
                    cmd.append_switch_with_value(Some(&"log-net-log".into()), Some(&path.as_str().into()));
                }
                if std::env::var_os("OIP_CEF_SOFTWARE").is_some() {
                    cmd.append_switch(Some(&"disable-gpu".into()));
                    cmd.append_switch(Some(&"disable-gpu-compositing".into()));
                }
            }
            cmd.append_switch_with_value(Some(&name), Some(&features.join(",").as_str().into()));
        }
    }
}

wrap_browser_process_handler! {
    struct Process { events: EventLoopProxy<Notice> }
    impl BrowserProcessHandler {
        // Left alone, Chromium opens a window of its own for the second start.
        fn on_already_running_app_relaunch(&self, command: Option<&mut CommandLine>, directory: Option<&CefString>) -> i32 {
            let mut paths = Vec::new();
            let mut link = None;
            let base = directory.map(|d| PathBuf::from(d.to_string())).filter(|p| !p.as_os_str().is_empty());
            let resolve = |raw: String| {
                let path = PathBuf::from(raw);
                if path.is_absolute() {
                    path
                } else if let Some(dir) = &base {
                    dir.join(path)
                } else {
                    path
                }
            };
            if let Some(cmd) = command {
                let project = bridge::text(cmd.switch_value(Some(&"project".into())));
                if !project.is_empty() {
                    paths.push(resolve(project));
                }
                let mut list = CefStringList::new();
                cmd.arguments(Some(&mut list));
                for arg in list {
                    if crate::link::is_link(&arg) {
                        link = crate::link::Link::parse(&arg);
                    } else if !arg.is_empty() {
                        paths.push(resolve(arg));
                    }
                }
            }
            let _ = self.events.send_event(Notice::Relaunched(paths, link));
            1
        }
        fn on_schedule_message_pump_work(&self, delay_ms: i64) {
            if cfg!(target_os = "macos") {
                let _ = self.events.send_event(Notice::Pump(delay_ms));
            }
        }
    }
}

wrap_client! {
    pub(super) struct Ui { view: Arc<View> }
    impl Client {
        fn render_handler(&self) -> Option<RenderHandler> { Some(Paint::new(self.view.clone())) }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> { Some(Life::new(self.view.clone())) }
        fn request_handler(&self) -> Option<RequestHandler> { Some(Guard::new(self.view.clone())) }
        fn display_handler(&self) -> Option<DisplayHandler> { Some(Display::new(self.view.clone())) }
        fn drag_handler(&self) -> Option<DragHandler> { Some(DragRegions::new(self.view.clone())) }
        fn context_menu_handler(&self) -> Option<ContextMenuHandler> { Some(Menus::new(self.view.clone())) }
        fn download_handler(&self) -> Option<DownloadHandler> { Some(Downloads::new(self.view.clone())) }
        fn jsdialog_handler(&self) -> Option<JsdialogHandler> { Some(Questions::new(self.view.clone())) }
        fn permission_handler(&self) -> Option<PermissionHandler> { Some(Permissions::new(self.view.clone())) }
        fn on_process_message_received(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>,
            source: ProcessId, message: Option<&mut ProcessMessage>) -> i32 {
            let (Some(frame), Some(message)) = (frame, message) else { return 0 };
            if source != ProcessId::RENDERER || frame.is_main() == 0 { return 0; }
            // A panel may only report whether text is being edited in it.
            let editor = self.view.panel.is_none()
                && bridge::allowed(&bridge::text(frame.url()), &format!("{}/app/", self.view.host.origin));
            match bridge::receive(frame, message, editor.then_some(&*self.view.host)) {
                Some(bridge::Told::Closed { serial, saved }) => self.view.tell(Notice::Flushed { serial, saved }),
                Some(bridge::Told::Hold(on)) => self.view.page(browser, Page::Hold(on)),
                Some(bridge::Told::Colour(x, y)) => self.view.page(browser, Page::Colour(x, y)),
                Some(bridge::Told::Folder) => if let Some(browser) = browser { pick(browser.clone(), self.view.clone()); },
                Some(bridge::Told::Mouse3dReady) => self.view.page(browser, Page::Mouse3dReady),
                Some(bridge::Told::Editing(on)) => self.view.page(browser, Page::Editing(on)),
                Some(bridge::Told::Window { action, panel }) => self.view.tell(Notice::Window { action, panel }),
                None => {}
            }
            1
        }
    }
}

wrap_request_handler! {
    struct Guard { view: Arc<View> }
    impl RequestHandler {
        fn on_document_available_in_main_frame(&self, browser: Option<&mut Browser>) {
            if let Some(browser) = browser { self.view.send_refresh(browser); }
        }
        fn on_before_browse(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>,
            request: Option<&mut Request>, _gesture: i32, _redirect: i32) -> i32 {
            let Some(request) = request else { return 1 };
            let url = bridge::text(request.url());
            let ok = if self.view.panel.is_some() {
                url == "about:blank"
            } else {
                bridge::allowed(&url, &format!("{}/app/", self.view.host.origin))
            };
            i32::from(!ok)
        }
        // A link clicked with Ctrl or the middle button. Left alone, the editor
        // would go there itself, and dock its panels before it is refused.
        fn on_open_urlfrom_tab(&self, browser: Option<&mut Browser>, _frame: Option<&mut Frame>, url: Option<&CefString>,
            _disposition: WindowOpenDisposition, gesture: i32) -> i32 {
            self.view.link(browser, &url.map(CefString::to_string).unwrap_or_default(), gesture);
            1
        }
        fn on_render_process_terminated(&self, browser: Option<&mut Browser>, status: TerminationStatus,
            error_code: i32, _error_string: Option<&CefString>) {
            self.view.page(browser, Page::Crashed(format!("The editor page stopped ({status:?}, {error_code})")));
        }
    }
}

wrap_context_menu_handler! {
    struct Menus { view: Arc<View> }
    impl ContextMenuHandler {
        // Chromium's menu for text has what the editor leaves to it, such as Paste and the
        // right spelling. The one for the rest of a page has Back and Print.
        fn on_before_context_menu(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>,
            params: Option<&mut ContextMenuParams>, model: Option<&mut MenuModel>) {
            let text = params.is_some_and(|p| p.is_editable() != 0 || !bridge::text(p.selection_text()).is_empty());
            let shown = text && self.view.bench.is_none();
            if let Some(model) = model && !shown { model.clear(); }
            self.view.menu.store(shown, Ordering::Relaxed);
        }
        fn on_context_menu_dismissed(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>) {
            self.view.menu.store(false, Ordering::Relaxed);
        }
    }
}

wrap_download_handler! {
    struct Downloads { view: Arc<View> }
    impl DownloadHandler {
        fn can_download(&self, _browser: Option<&mut Browser>, _url: Option<&CefString>, _method: Option<&CefString>) -> i32 { 1 }
        fn on_before_download(&self, _browser: Option<&mut Browser>, _item: Option<&mut DownloadItem>,
            name: Option<&CefString>, callback: Option<&mut BeforeDownloadCallback>) -> i32 {
            let (Some(name), Some(callback)) = (name, callback) else { return 0 };
            // Nobody answers a dialog in a benchmark, which saves next to its results.
            let folder = self.view.bench.as_ref().map(|dir| dir.join("downloads"))
                .filter(|dir| std::fs::create_dir_all(dir).is_ok());
            let path = folder.map(|dir| dir.join(name.to_string()).to_string_lossy().as_ref().into());
            callback.cont(path.as_ref(), i32::from(self.view.bench.is_none()));
            1
        }
    }
}

wrap_jsdialog_handler! {
    struct Questions { view: Arc<View> }
    impl JsdialogHandler {
        // Chromium's own box has the address of the page as its title and cuts a long text.
        fn on_jsdialog(&self, browser: Option<&mut Browser>, _origin: Option<&CefString>, kind: JsdialogType,
            text: Option<&CefString>, _default: Option<&CefString>, answer: Option<&mut JsdialogCallback>,
            _suppress: Option<&mut i32>) -> i32 {
            let Some(answer) = answer.filter(|_| kind != JsdialogType::PROMPT) else { return 0 };
            let text = text.map(CefString::to_string).unwrap_or_default();
            self.view.page(browser, Page::Ask { text, choice: kind == JsdialogType::CONFIRM, answer: answer.clone() });
            1
        }
        fn on_before_unload_dialog(&self, browser: Option<&mut Browser>, _text: Option<&CefString>, _reload: i32,
            answer: Option<&mut JsdialogCallback>) -> i32 {
            let Some(answer) = answer else { return 0 };
            let text = "Some changes are not saved yet. Reload anyway?".into();
            self.view.page(browser, Page::Ask { text, choice: true, answer: answer.clone() });
            1
        }
    }
}

wrap_permission_handler! {
    struct Permissions { view: Arc<View> }
    impl PermissionHandler {
        fn on_show_permission_prompt(&self, _browser: Option<&mut Browser>, _id: u64, origin: Option<&CefString>,
            asked: u32, callback: Option<&mut PermissionPromptCallback>) -> i32 {
            let Some(callback) = callback else { return 0 };
            // Paste in the editor's own menus, and an export of several files.
            let known = PermissionRequestTypes::CLIPBOARD.get_raw() | PermissionRequestTypes::MULTIPLE_DOWNLOADS.get_raw();
            let ours = origin.is_some_and(|o| o.to_string().trim_end_matches('/') == self.view.host.origin);
            callback.cont(if ours && asked & !(known as u32) == 0 { PermissionRequestResult::ACCEPT }
                else { PermissionRequestResult::DENY });
            1
        }
    }
}

wrap_life_span_handler! {
    struct Life { view: Arc<View> }
    impl LifeSpanHandler {
        fn on_before_popup(&self, browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _popup_id: i32,
            url: Option<&CefString>, name: Option<&CefString>, _disposition: WindowOpenDisposition, gesture: i32,
            features: Option<&PopupFeatures>, info: Option<&mut WindowInfo>, client: Option<&mut Option<Client>>,
            options: Option<&mut BrowserSettings>, extra: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut i32>) -> i32 {
            let (Some(info), Some(client), Some(options)) = (info, client, options) else { return 1 };
            let url = url.map(CefString::to_string).unwrap_or_default();
            if self.view.link(browser, &url, gesture) { return 1; }
            let popup_name = name.map(CefString::to_string).unwrap_or_default();
            if self.view.panel.is_some() || !matches!(url.as_str(), "" | "about:blank")
                || !popup_name.starts_with("oip-popout-") { return 1; }
            let parent = *self.view.bounds.lock().unwrap();
            let panel = features.cloned().unwrap_or_default();
            *info = window_info(parent.hwnd);
            *options = settings(parent.hertz);
            if let Some(extra) = extra { *extra = None; }
            let pixels = |dips: i32| (f64::from(dips) * parent.scale) as u32;
            let page = Area { width: pixels(panel.width.max(240)), height: pixels(panel.height.max(180)), ..parent.page };
            // The blank document keeps window.opener so React can mount its
            // portal. Only the root editor receives a native capability.
            *client = Some(Ui::new(View::new(self.view.host.clone(), self.view.events.clone(),
                Bounds { hwnd: 0, page, ..parent }, Some(panel), Some(popup_name), self.view.bench.clone())));
            0
        }
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(browser) = browser else { return };
            first_folder(browser);
            self.view.tell(Notice::Opened(browser.clone(), self.view.clone()));
        }
        fn on_before_close(&self, browser: Option<&mut Browser>) {
            if let Some(browser) = browser {
                let id = browser.identifier();
                LAYERS.with_borrow_mut(|layers| layers.remove(&id));
                self.view.tell(Notice::Closed(id));
            }
        }
    }
}

wrap_display_handler! {
    struct Display { view: Arc<View> }
    impl DisplayHandler {
        #[cfg(windows)]
        fn on_cursor_change(&self, browser: Option<&mut Browser>, cursor: cef::sys::HCURSOR,
            _kind: CursorType, _details: Option<&CursorInfo>) -> i32 {
            self.view.page(browser, Page::Cursor(cursor as isize));
            1
        }
        #[cfg(target_os = "macos")]
        fn on_cursor_change(&self, browser: Option<&mut Browser>, _cursor: *mut u8,
            kind: CursorType, _details: Option<&CursorInfo>) -> i32 {
            self.view.page(browser, Page::Cursor(*kind.as_ref() as isize));
            1
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        fn on_cursor_change(&self, browser: Option<&mut Browser>, _cursor: ::std::os::raw::c_ulong,
            kind: CursorType, _details: Option<&CursorInfo>) -> i32 {
            self.view.page(browser, Page::Cursor(*kind.as_ref() as isize));
            1
        }
        fn on_title_change(&self, browser: Option<&mut Browser>, title: Option<&CefString>) {
            if let Some(title) = title { self.view.page(browser, Page::Title(title.to_string())); }
        }
        fn on_fullscreen_mode_change(&self, browser: Option<&mut Browser>, fullscreen: i32) {
            self.view.page(browser, Page::Fullscreen(fullscreen != 0));
        }
        fn on_tooltip(&self, browser: Option<&mut Browser>, text: Option<&mut CefString>) -> i32 {
            // Chromium repeats the text on every move of the pointer.
            let text = text.map(|text| text.to_string()).unwrap_or_default();
            let script = format!("window.__oipPage?.tip({})", serde_json::json!(text));
            if std::mem::replace(&mut *self.view.tip.lock().unwrap(), text.clone()) != text
                && let Some(browser) = browser { run(browser, &script); }
            1
        }
    }
}

wrap_drag_handler! {
    struct DragRegions { view: Arc<View> }
    impl DragHandler {
        fn on_draggable_regions_changed(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            regions: Option<&[DraggableRegion]>,
        ) {
            if frame.is_some_and(|f| f.is_main() == 0) { return; }
            let list = regions.unwrap_or(&[]).iter().map(|r| super::frame::DragRegion {
                x: r.bounds.x,
                y: r.bounds.y,
                width: r.bounds.width,
                height: r.bounds.height,
                draggable: r.draggable != 0,
            }).collect();
            self.view.page(browser, Page::Draggable(list));
        }
    }
}

// DirectComposition and its GPU queues stay on CEF's UI thread. Drop the
// target in on_before_close before winit destroys its HWND.
thread_local! {
    static LAYERS: RefCell<HashMap<i32, Layer>> = RefCell::default();
}

/// How long the GPU may fail before the program gives up on it.
const PATIENCE: Duration = Duration::from_secs(5);

struct Layer {
    overlay: Overlay,
    browser: Browser,
    log: Option<BufWriter<File>>,
    start: Instant,
    failing: Option<Instant>,
    asked: bool,
}

impl Layer {
    /// Have Chromium paint again a little later. A page that the processor
    /// draws paints within that call, so it must not come from a paint.
    fn repaint(&mut self) {
        if !std::mem::replace(&mut self.asked, true) {
            cef::post_delayed_task(ThreadId::UI, Some(&mut Repaint::new(self.browser.clone())), 4);
        }
    }
}

wrap_task! {
    struct Repaint { browser: Browser }
    impl Task {
        fn execute(&self) {
            let id = self.browser.identifier();
            LAYERS.with_borrow_mut(|layers| if let Some(layer) = layers.get_mut(&id) { layer.asked = false; });
            let Some(host) = self.browser.host() else { return };
            // Mark dirty for the next vsync-paced BeginFrame instead of firing one out of phase.
            for kind in [PaintElementType::VIEW, PaintElementType::POPUP] { host.invalidate(kind); }
        }
    }
}

wrap_task! {
    struct Release;
    impl Task {
        fn execute(&self) { LAYERS.with_borrow_mut(release_all); }
    }
}

/// Make every window let go of the GPU and draw again. Windows hands out no
/// new device while anything in the process holds a removed one, and these
/// windows and the viewport share theirs. Any thread may ask.
pub(crate) fn release() {
    cef::post_task(ThreadId::UI, Some(&mut Release::new()));
}

fn release_all(layers: &mut HashMap<i32, Layer>) {
    for layer in layers.values_mut() {
        layer.overlay.release();
        layer.repaint();
    }
}

impl View {
    fn open(&self, browser: &Browser) -> crate::Result<Layer> {
        let overlay = Overlay::new(self.bounds.lock().unwrap().hwnd)?;
        let log = self.bench.as_ref().and_then(|dir| {
            let path = dir.join(format!("paints-{}-{}.csv", std::process::id(), browser.identifier()));
            File::create(path).ok().map(BufWriter::new)
        });
        Ok(Layer { overlay, browser: browser.clone(), log, start: Instant::now(), failing: None, asked: false })
    }

    fn layer(&self, browser: &Browser, draw: impl FnOnce(&mut Layer) -> crate::Result<()>) {
        LAYERS.with_borrow_mut(|layers| {
            // A closing window hides its list after it gave up its layer.
            let Some(layer) = layers.get_mut(&browser.identifier()) else { return };
            let Err(error) = draw(layer) else {
                layer.failing = None;
                return;
            };
            // Most likely the GPU was reset, and the viewport lost it too.
            match layer.failing {
                None => self.tell(Notice::Lost),
                Some(since) if since.elapsed() > PATIENCE =>
                    return self.tell(Notice::Failed(format!("Cannot draw the editor: {error}"))),
                Some(_) => {}
            }
            layer.failing.get_or_insert_with(Instant::now);
            release_all(layers);
        });
    }

    fn popup(&self, browser: Option<&mut Browser>, rect: Option<&Rect>) {
        let scale = self.bounds.lock().unwrap().scale;
        if let Some(browser) = browser { self.layer(browser, |layer| layer.overlay.popup(rect, scale)); }
    }

    fn paint(&self, browser: &Browser, (width, height): (i32, i32),
        draw: impl FnOnce(&mut Overlay) -> crate::Result<overlay::Paint>) {
        // A panel paints before it has a window.
        if self.bounds.lock().unwrap().hwnd == 0 { return; }
        let opened = LAYERS.with_borrow_mut(|layers| match layers.entry(browser.identifier()) {
            Entry::Occupied(_) => Ok(()),
            Entry::Vacant(e) => self.open(browser).map(|layer| { e.insert(layer); }),
        });
        if let Err(error) = opened { return self.tell(Notice::Failed(format!("Cannot show the editor: {error}"))); }
        self.layer(browser, |layer| {
            let start = Instant::now();
            let paint = draw(&mut layer.overlay)?;
            if !paint.shown { layer.repaint(); }
            if let Some(log) = layer.log.as_mut() {
                let _ = writeln!(log, "{},{},{},{},{width},{height},{}", layer.start.elapsed().as_micros(),
                    start.elapsed().as_micros(), paint.open.as_micros(), paint.wait.as_micros(), u8::from(paint.shown));
                let _ = log.flush();
            }
            Ok(())
        });
    }
}

/// The picture Chromium made of what is being dragged, as a call that shows it.
fn picture(data: &DragData, scale: f64) -> Option<String> {
    let image = data.image()?;
    let png = image.as_png(scale as f32, 1, Some(&mut 0), Some(&mut 0))?;
    if png.raw_data().is_null() { return None; }
    // SAFETY: the value keeps this many bytes until it is dropped.
    let bytes = unsafe { std::slice::from_raw_parts(png.raw_data().cast::<u8>(), png.size()) };
    let held = data.image_hotspot();
    Some(format!("window.__oipPage?.drag('data:image/png;base64,{}',{},{},{})",
        BASE64_STANDARD.encode(bytes), image.width(), held.x, held.y))
}

wrap_render_handler! {
    struct Paint { view: Arc<View> }
    impl RenderHandler {
        fn root_screen_rect(&self, _browser: Option<&mut Browser>, rect: Option<&mut Rect>) -> i32 {
            let Some(rect) = rect else { return 0 };
            // A panel opens again at this corner, with a page of this size.
            let bounds = *self.view.bounds.lock().unwrap();
            *rect = bounds.dips(Area { x: bounds.frame.x, y: bounds.frame.y, ..bounds.page });
            1
        }
        fn view_rect(&self, _browser: Option<&mut Browser>, rect: Option<&mut Rect>) {
            let bounds = *self.view.bounds.lock().unwrap();
            if let Some(rect) = rect { *rect = bounds.dips(Area { x: 0, y: 0, ..bounds.page }); }
        }
        fn screen_info(&self, _browser: Option<&mut Browser>, info: Option<&mut ScreenInfo>) -> i32 {
            let Some(info) = info else { return 0 };
            let bounds = *self.view.bounds.lock().unwrap();
            info.device_scale_factor = bounds.scale as f32;
            info.rect = bounds.dips(bounds.screen);
            // A list or a colour picker opens where this leaves room for it,
            // and nothing shows outside the page.
            info.available_rect = bounds.dips(Area { x: 0, y: 0, ..bounds.page });
            1
        }
        fn screen_point(&self, _browser: Option<&mut Browser>, x: i32, y: i32,
            sx: Option<&mut i32>, sy: Option<&mut i32>) -> i32 {
            let (Some(sx), Some(sy)) = (sx, sy) else { return 0 };
            let b = *self.view.bounds.lock().unwrap();
            *sx = b.page.x + (x as f64 * b.scale).round() as i32;
            *sy = b.page.y + (y as f64 * b.scale).round() as i32;
            1
        }
        fn on_popup_size(&self, browser: Option<&mut Browser>, rect: Option<&Rect>) {
            self.view.popup(browser, rect);
        }
        fn on_popup_show(&self, browser: Option<&mut Browser>, show: i32) {
            if show == 0 { self.view.popup(browser, None); }
        }
        fn on_accelerated_paint(&self, browser: Option<&mut Browser>, kind: PaintElementType,
            _dirty: Option<&[Rect]>, info: Option<&AcceleratedPaintInfo>) {
            let (Some(browser), Some(info)) = (browser, info) else { return };
            let rect = &info.extra.visible_rect;
            self.view.paint(browser, (rect.width, rect.height),
                |overlay| overlay.paint(info, kind == PaintElementType::POPUP));
        }
        fn on_paint(&self, browser: Option<&mut Browser>, kind: PaintElementType,
            _dirty: Option<&[Rect]>, pixels: *const u8, width: i32, height: i32) {
            let Some(browser) = browser else { return };
            if pixels.is_null() || width <= 0 || height <= 0 { return; }
            // SAFETY: CEF lends this many bytes until the callback returns.
            let pixels = unsafe { std::slice::from_raw_parts(pixels, width as usize * height as usize * 4) };
            self.view.paint(browser, (width, height),
                |overlay| overlay.paint_pixels(pixels, (width as u32, height as u32), kind == PaintElementType::POPUP));
        }
        fn start_dragging(&self, browser: Option<&mut Browser>, data: Option<&mut DragData>,
            allowed: DragOperationsMask, _x: i32, _y: i32) -> i32 {
            let (Some(browser), Some(data)) = (browser, data) else { return 0 };
            // The original is read only, and a page takes no file contents from itself.
            let Some(copy) = ImplDragData::clone(data) else { return 0 };
            copy.reset_file_contents();
            let scale = self.view.bounds.lock().unwrap().scale;
            if let Some(script) = picture(data, scale) { run(browser, &script); }
            self.view.drop.store(0, Ordering::Relaxed);
            self.view.page(Some(browser), Page::Drag(copy, allowed));
            1
        }
        fn update_drag_cursor(&self, browser: Option<&mut Browser>, operation: DragOperationsMask) {
            let operation = operation.as_ref().0 as i32;
            if self.view.drop.swap(operation, Ordering::Relaxed) != operation { self.view.page(browser, Page::Drop); }
            self.view.answers.fetch_add(1, Ordering::Relaxed);
        }
        fn on_ime_composition_range_changed(&self, browser: Option<&mut Browser>, _range: Option<&Range>,
            characters: Option<&[Rect]>) {
            if let Some(last) = characters.and_then(|all| all.last()) { self.view.page(browser, Page::Caret(last.clone())); }
        }
    }
}
