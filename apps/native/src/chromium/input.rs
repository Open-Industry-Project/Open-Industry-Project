//! Window events as Chromium takes them. The pointer belongs to the page, to a
//! drag, or to nobody while the page holds it in place.
use super::{client::{self, View}, drag::{self, Drag}, hooks::{self, Hooks}, keys};
use cef::{
    Browser, BrowserHost, DragData, DragOperationsMask, GestureScrollUnits, ImplBrowserHost,
    KeyEventType, KeyboardInputEvent, MouseButtonType, MouseInputEvent, MouseInputEventType, PointerType, Range,
    WheelInputEvent, sys::cef_event_flags_t as Flags,
};
use std::{sync::Arc, time::{Duration, Instant}};
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::POINT,
    UI::{
        Input::KeyboardAndMouse::GetDoubleClickTime,
        WindowsAndMessaging::{
            GetCursorPos, SPI_GETWHEELSCROLLCHARS, SPI_GETWHEELSCROLLLINES, SystemParametersInfoW,
        },
    },
};
use winit::{
    dpi::PhysicalPosition,
    event::{ElementState, Ime, KeyEvent, MouseButton, MouseScrollDelta, TouchPhase, WindowEvent},
    keyboard::{Key, KeyLocation, ModifiersState, NamedKey},
    window::{CursorGrabMode, Window},
};

type Point = PhysicalPosition<f64>;

/// Windows' number of lines for "one screen at a time".
const WHEEL_PAGESCROLL: u32 = u32::MAX;

/// The last press, to tell a double click.
struct Click {
    button: MouseButton,
    at: Point,
    time: Instant,
    count: i32,
}

/// The page holds the pointer. It stays at `start` for the page, which only
/// hears how far the real one moved. That one is put back in the middle of the
/// window before it can reach an edge.
struct Hold {
    start: Point,
    last: Point,
    centering: bool,
    raw: bool,
    rest: (f64, f64),
}

pub(super) struct Input {
    // Both belong to the window and go before it does.
    hooks: Hooks,
    _files: Option<drag::Target>,
    window: Arc<Window>,
    browser: Browser,
    host: BrowserHost,
    view: Arc<View>,
    modifiers: u32,
    buttons: u32,
    at: Point,
    /// The part of a page the wheel has turned, where Windows scrolls by pages.
    pages: f32,
    cursor: isize,
    click: Option<Click>,
    hold: Option<Hold>,
    drag: Option<Drag>,
    #[cfg(unix)]
    file_drag: Option<Drag>,
    /// Whether an input method has text in the page. Nothing until it starts
    /// again after something else ended that.
    composing: Option<bool>,
}

fn flag(flag: Flags) -> u32 {
    flag.0 as u32
}

fn modifiers(state: ModifiersState) -> u32 {
    [
        (state.control_key(), Flags::CEF_EVENTFLAG_CONTROL_DOWN),
        (state.shift_key(), Flags::CEF_EVENTFLAG_SHIFT_DOWN),
        (state.alt_key(), Flags::CEF_EVENTFLAG_ALT_DOWN),
        (state.super_key(), Flags::CEF_EVENTFLAG_COMMAND_DOWN),
    ].into_iter().filter(|(down, _)| *down).fold(0, |all, (_, one)| all | flag(one))
}

const BUTTONS: [(MouseButton, MouseButtonType, Flags); 5] = [
    (MouseButton::Left, MouseButtonType::LEFT, Flags::CEF_EVENTFLAG_LEFT_MOUSE_BUTTON),
    (MouseButton::Right, MouseButtonType::RIGHT, Flags::CEF_EVENTFLAG_RIGHT_MOUSE_BUTTON),
    (MouseButton::Middle, MouseButtonType::MIDDLE, Flags::CEF_EVENTFLAG_MIDDLE_MOUSE_BUTTON),
    (MouseButton::Back, MouseButtonType::BACK, Flags::CEF_EVENTFLAG_BACK_MOUSE_BUTTON),
    (MouseButton::Forward, MouseButtonType::FORWARD, Flags::CEF_EVENTFLAG_FORWARD_MOUSE_BUTTON),
];

fn character(text: char, event: KeyboardInputEvent) -> KeyboardInputEvent {
    let mut units = [0; 4];
    text.encode_utf16(&mut units);
    KeyboardInputEvent {
        type_: KeyEventType::CHAR, windows_key_code: text as i32, text: units, unmodified_text: units, ..event
    }
}

/// A character that came with no key press.
#[cfg(windows)]
pub(super) fn typed(host: &BrowserHost, unit: u16) {
    if let Some(text) = char::from_u32(unit.into()) {
        host.send_keyboard_event(Some(&character(text, KeyboardInputEvent::default())));
    }
}

/// A finger that will not come up.
#[cfg(windows)]
pub(super) fn lost(host: &BrowserHost, id: i32) {
    host.send_touch_event(Some(&cef::TouchEvent {
        id, type_: cef::TouchEventType::CANCELLED, pointer_type: PointerType::TOUCH, ..Default::default()
    }));
}

/// Where the pointer is now. winit only tells when it moves over the page. A
/// benchmark window goes by the moves it is sent.
#[cfg(windows)]
fn pointer(view: &View) -> Option<Point> {
    let mut at = POINT::default();
    // SAFETY: the call fills in the one point.
    let known = view.bench.is_none() && unsafe { GetCursorPos(&mut at) } != 0;
    let page = view.bounds.lock().unwrap().page;
    known.then(|| Point::new((at.x - page.x).into(), (at.y - page.y).into()))
}

#[cfg(not(windows))]
fn pointer(_view: &View) -> Option<Point> {
    None
}

fn double_click_interval() -> Duration {
    #[cfg(windows)]
    {
        Duration::from_millis(unsafe { GetDoubleClickTime() }.into())
    }
    #[cfg(not(windows))]
    {
        Duration::from_millis(500)
    }
}

fn wheel_settings() -> (u32, u32) {
    #[cfg(windows)]
    {
        let setting = |name, usual: u32| {
            let mut value = usual;
            // SAFETY: the call fills in the one number.
            unsafe { SystemParametersInfoW(name, 0, (&raw mut value).cast(), 0) };
            value
        };
        (setting(SPI_GETWHEELSCROLLCHARS, 1), setting(SPI_GETWHEELSCROLLLINES, 3))
    }
    #[cfg(not(windows))]
    {
        (1, 3)
    }
}

/// How far a turn of the wheel scrolls. Chromium scrolls a whole page for
/// every event in pages, so the parts of one add up first.
fn scroll(notches: f32, lines: u32, pages: &mut f32) -> Option<(f32, GestureScrollUnits)> {
    if notches == 0. || lines != WHEEL_PAGESCROLL {
        return Some((notches * lines as f32 * 100. / 3., GestureScrollUnits::PIXEL));
    }
    *pages += notches;
    let whole = pages.trunc();
    *pages -= whole;
    (whole != 0.).then_some((whole, GestureScrollUnits::PAGE))
}

impl Input {
    /// Call on the thread that owns the window.
    pub fn new(window: Arc<Window>, hwnd: isize, browser: Browser, host: BrowserHost, view: Arc<View>) -> Self {
        Self {
            hooks: Hooks::new(hwnd, browser.clone(), host.clone(), view.clone()),
            _files: drag::Target::new(hwnd, host.clone(), view.clone())
                .inspect_err(|error| eprintln!("No file drops: {error}")).ok(),
            at: pointer(&view).unwrap_or_default(),
            window, browser, host, view,
            modifiers: 0, buttons: 0, pages: 0., cursor: hooks::standard(true),
            click: None, hold: None, drag: None,
            #[cfg(unix)]
            file_drag: None,
            composing: None,
        }
    }

    pub fn cursor(&mut self, cursor: isize) {
        self.cursor = cursor;
        self.show_cursor();
    }

    pub fn mouse3d_ready(&self) {
        self.hooks.mouse3d_ready();
    }

    pub fn show_cursor(&self) {
        #[cfg(windows)]
        self.hooks.cursor(match (&self.hold, &self.drag) {
            (Some(_), _) => 0,
            (_, Some(_)) => hooks::standard(drag::accepted(&self.view)),
            _ => self.cursor,
        });
        #[cfg(unix)]
        {
            use winit::window::CursorIcon;
            if self.hold.is_some() || self.cursor == 37 {
                self.window.set_cursor_visible(false);
                return;
            }
            self.window.set_cursor_visible(true);
            let icon = if self.drag.is_some() || self.file_drag.is_some() {
                if drag::accepted(&self.view) { CursorIcon::Copy } else { CursorIcon::NoDrop }
            } else {
                match self.cursor {
                    1 => CursorIcon::Crosshair,
                    2 => CursorIcon::Pointer,
                    3 => CursorIcon::Text,
                    4 => CursorIcon::Wait,
                    5 => CursorIcon::Help,
                    6 => CursorIcon::EResize,
                    7 => CursorIcon::NResize,
                    8 => CursorIcon::NeResize,
                    9 => CursorIcon::NwResize,
                    10 => CursorIcon::SResize,
                    11 => CursorIcon::SeResize,
                    12 => CursorIcon::SwResize,
                    13 => CursorIcon::WResize,
                    14 => CursorIcon::NsResize,
                    15 => CursorIcon::EwResize,
                    16 => CursorIcon::NeswResize,
                    17 => CursorIcon::NwseResize,
                    18 => CursorIcon::ColResize,
                    19 => CursorIcon::RowResize,
                    29 => CursorIcon::Move,
                    30 => CursorIcon::VerticalText,
                    31 => CursorIcon::Cell,
                    32 => CursorIcon::ContextMenu,
                    33 => CursorIcon::Alias,
                    34 => CursorIcon::Progress,
                    35 => CursorIcon::NoDrop,
                    36 => CursorIcon::Copy,
                    38 => CursorIcon::NotAllowed,
                    39 => CursorIcon::ZoomIn,
                    40 => CursorIcon::ZoomOut,
                    41 => CursorIcon::Grab,
                    42 => CursorIcon::Grabbing,
                    _ => CursorIcon::Default,
                }
            };
            self.window.set_cursor(icon);
        }
    }

    pub fn hold(&mut self, on: bool) {
        if on == self.hold.is_some() { return; }
        // A benchmark window must not take the pointer from the person.
        let real = self.view.bench.is_none();
        if let Some(hold) = self.hold.take() {
            if real {
                let _ = self.window.set_cursor_grab(CursorGrabMode::None);
                let _ = self.window.set_cursor_position(hold.start);
            }
        } else {
            // The pointer can be outside the page, which this ends. That is no movement.
            if real { let _ = self.window.set_cursor_grab(CursorGrabMode::Confined); }
            self.at = pointer(&self.view).unwrap_or(self.at);
            self.hold = Some(Hold { start: self.at, last: self.at, centering: false, raw: false, rest: (0., 0.) });
        }
        self.show_cursor();
    }

    pub fn drag(&mut self, data: DragData, allowed: DragOperationsMask) {
        // The press that began it is not the first half of a double click.
        self.click = None;
        self.drag = Some(Drag::new(data, allowed));
        self.move_drag();
        // The button can come up before the page gets around to its drag.
        if self.buttons & flag(Flags::CEF_EVENTFLAG_LEFT_MOUSE_BUTTON) == 0 { self.end_drag(false); }
    }

    fn drag_event(&self) -> Option<cef::MouseEvent> {
        let bounds = *self.view.bounds.lock().unwrap();
        bounds.event(self.at.x, self.at.y, self.modifiers | self.buttons)
    }

    fn move_drag(&mut self) {
        let event = self.drag_event();
        if let Some(drag) = &mut self.drag { drag.over(&self.host, &self.view, event.as_ref()); }
        self.show_cursor();
    }

    fn end_drag(&mut self, drop: bool) {
        let event = self.drag_event().filter(|_| drop);
        let Some(drag) = self.drag.take() else { return };
        drag.finish(&self.host, &self.view, event.as_ref());
        client::run(&self.browser, "window.__oipPage?.drag()");
        self.show_cursor();
    }

    /// Give the pointer back, whatever the page was doing with it.
    pub fn release(&mut self) {
        self.hold(false);
        self.end_drag(false);
        (self.modifiers, self.buttons, self.click) = (0, 0, None);
    }

    fn event(&self, kind: MouseInputEventType, button: MouseButtonType) -> MouseInputEvent {
        let bounds = *self.view.bounds.lock().unwrap();
        let at = self.hold.as_ref().map_or(self.at, |hold| hold.start);
        let dips = |pixels: f64| (pixels / bounds.scale) as f32;
        MouseInputEvent {
            type_: kind, button, modifiers: self.modifiers | self.buttons,
            x: dips(at.x), y: dips(at.y),
            screen_x: dips(at.x + bounds.page.x as f64), screen_y: dips(at.y + bounds.page.y as f64),
            // Blink's own values for a mouse. NaN says that it reports no pressure.
            pointer_type: PointerType::MOUSE, pointer_id: i32::MAX, pressure: f32::NAN, device_id: -1,
            ..Default::default()
        }
    }

    fn moved(&self) -> MouseInputEvent {
        let held = BUTTONS.iter().find(|(_, _, mask)| self.buttons & flag(*mask) != 0);
        self.event(MouseInputEventType::MOVE, held.map_or(MouseButtonType::NONE, |(_, button, _)| *button))
    }

    pub fn holding(&self) -> bool {
        self.hold.is_some()
    }

    /// Relative hardware mouse motion from winit's raw input. Avoids cursor
    /// warping and edge clamping during freelook and walk mode.
    pub fn raw_motion(&mut self, dx: f64, dy: f64) {
        if self.view.bench.is_some() { return; }
        let scale = self.view.bounds.lock().unwrap().scale;
        let Some(hold) = &mut self.hold else { return };
        hold.raw = true;
        let (x, y) = (dx / scale + hold.rest.0, dy / scale + hold.rest.1);
        hold.rest = (x.fract(), y.fract());
        let (x, y) = (x.trunc() as i32, y.trunc() as i32);
        if (x, y) != (0, 0) {
            let event = MouseInputEvent { movement_x: x, movement_y: y, is_raw_movement_event: 1, ..self.moved() };
            self.host.send_mouse_event(Some(&event));
        }
    }

    fn move_held(&mut self, now: Point) {
        let bounds = *self.view.bounds.lock().unwrap();
        let Some(hold) = &mut self.hold else { return };
        if hold.raw {
            hold.last = now;
            return;
        }
        let (half_x, half_y) = ((bounds.page.width / 2) as f64, (bounds.page.height / 2) as f64);
        let centre = Point::new(half_x, half_y);
        let gap = |from: Point| (now.x - from.x).hypot(now.y - from.y);
        // Moves from before the pointer was put back can still arrive.
        if hold.centering && gap(centre) < gap(hold.last) {
            hold.last = centre;
            hold.centering = false;
        }
        let (x, y) = ((now.x - hold.last.x) / bounds.scale + hold.rest.0, (now.y - hold.last.y) / bounds.scale + hold.rest.1);
        hold.rest = (x.fract(), y.fract());
        hold.last = now;
        let far = (now.x - centre.x).abs() > half_x / 2. || (now.y - centre.y).abs() > half_y / 2.;
        if far && !hold.centering && self.view.bench.is_none() {
            hold.centering = self.window.set_cursor_position(centre).is_ok();
        }
        let (x, y) = (x.trunc() as i32, y.trunc() as i32);
        if (x, y) != (0, 0) {
            let event = MouseInputEvent { movement_x: x, movement_y: y, is_raw_movement_event: 1, ..self.moved() };
            self.host.send_mouse_event(Some(&event));
        }
    }

    pub fn send(&mut self, event: WindowEvent) {
        match event {
            WindowEvent::Focused(value) => {
                if !value {
                    self.finish_composing();
                    self.release();
                    self.host.send_capture_lost_event();
                }
                self.host.set_focus(i32::from(value));
            }
            WindowEvent::ModifiersChanged(keys) => self.modifiers = modifiers(keys.state()),
            WindowEvent::KeyboardInput { event, is_synthetic: false, .. } => self.key(&event),
            WindowEvent::Ime(event) => self.compose(event),
            WindowEvent::CursorMoved { position, .. } => {
                if self.hold.is_some() { return self.move_held(position); }
                self.at = position;
                if self.drag.is_some() { return self.move_drag(); }
                #[cfg(unix)]
                if self.file_drag.is_some() {
                    let event = self.drag_event();
                    if let Some(drag) = &mut self.file_drag {
                        drag.over(&self.host, &self.view, event.as_ref());
                    }
                    self.show_cursor();
                    return;
                }
                self.host.send_mouse_event(Some(&self.moved()));
            }
            #[cfg(unix)]
            WindowEvent::HoveredFile(path) => {
                let text = path.to_string_lossy().into_owned();
                if let Some(mut drag) = drag::files(&[text]) {
                    let event = self.drag_event();
                    drag.over(&self.host, &self.view, event.as_ref());
                    self.file_drag = Some(drag);
                    self.show_cursor();
                }
            }
            #[cfg(unix)]
            WindowEvent::HoveredFileCancelled => {
                if let Some(mut drag) = self.file_drag.take() {
                    drag.release(&self.host, &self.view, None);
                    self.show_cursor();
                }
            }
            #[cfg(unix)]
            WindowEvent::DroppedFile(path) => {
                let event = self.drag_event();
                if let Some(mut drag) = self.file_drag.take() {
                    drag.release(&self.host, &self.view, event.as_ref());
                    self.show_cursor();
                } else {
                    let host = self.host.clone();
                    let view = self.view.clone();
                    std::thread::spawn(move || { drag::hand(&host, &view, &path); });
                }
            }
            // winit keeps the pointer captured until the last button is up. A
            // benchmark window is out of sight, and Windows says after every
            // move posted to it that the pointer is somewhere else.
            WindowEvent::CursorLeft { .. } if self.buttons == 0 && self.hold.is_none() && self.view.bench.is_none() => {
                self.host.send_mouse_event(Some(&self.event(MouseInputEventType::LEAVE, MouseButtonType::NONE)));
            }
            WindowEvent::MouseInput { state, button, .. } => self.press(button, state == ElementState::Pressed),
            WindowEvent::MouseWheel { delta, .. } if self.drag.is_none() => self.wheel(delta),
            WindowEvent::Touch(touch) => {
                if touch.phase == TouchPhase::Started { self.finish_composing(); }
                let bounds = *self.view.bounds.lock().unwrap();
                let type_ = match touch.phase {
                    TouchPhase::Started => cef::TouchEventType::PRESSED,
                    TouchPhase::Moved => cef::TouchEventType::MOVED,
                    TouchPhase::Ended => cef::TouchEventType::RELEASED,
                    TouchPhase::Cancelled => cef::TouchEventType::CANCELLED,
                };
                self.host.send_touch_event(Some(&cef::TouchEvent {
                    id: (touch.id & 0x7fff_ffff) as i32,
                    type_, pointer_type: PointerType::TOUCH,
                    x: (touch.location.x / bounds.scale) as f32,
                    y: (touch.location.y / bounds.scale) as f32,
                    modifiers: self.modifiers,
                    pressure: touch.force.map_or(0., |f| f.normalized() as f32),
                    ..Default::default()
                }));
            }
            _ => {}
        }
    }

    fn press(&mut self, value: MouseButton, down: bool) {
        let Some((_, button, mask)) = BUTTONS.iter().find(|(name, ..)| *name == value) else { return };
        if down { self.buttons |= flag(*mask); } else { self.buttons &= !flag(*mask); }
        if self.drag.is_some() {
            if !down && value == MouseButton::Left { self.end_drag(true); }
            return;
        }
        if down {
            self.finish_composing();
            self.host.set_focus(1);
            let interval = double_click_interval();
            let again = self.click.as_ref().filter(|last| last.button == value && last.time.elapsed() <= interval
                && (last.at.x - self.at.x).abs() <= 4. && (last.at.y - self.at.y).abs() <= 4.);
            let count = again.map_or(1, |last| (last.count + 1).min(3));
            self.click = Some(Click { button: value, at: self.at, time: Instant::now(), count });
        }
        let count = self.click.as_ref().filter(|last| last.button == value).map_or(1, |last| last.count);
        let kind = if down { MouseInputEventType::DOWN } else { MouseInputEventType::UP };
        self.host.send_mouse_event(Some(&MouseInputEvent { click_count: count, ..self.event(kind, *button) }));
    }

    fn wheel(&mut self, delta: MouseScrollDelta) {
        let at = self.moved();
        let ctrl = flag(Flags::CEF_EVENTFLAG_CONTROL_DOWN);
        match delta {
            MouseScrollDelta::LineDelta(x, y) => {
                let (chars, lines) = wheel_settings();
                let event = WheelInputEvent {
                    modifiers: at.modifiers, x: at.x, y: at.y, screen_x: at.screen_x, screen_y: at.screen_y,
                    delta_x: x * chars as f32 * 100. / 3., delta_units: GestureScrollUnits::PIXEL,
                    ..Default::default()
                };
                if at.modifiers & ctrl != 0 || self.hooks.pinching() {
                    // Chromium zooms the whole page by the ticks of a wheel turned with
                    // Ctrl. Without any, the event only reaches the page's own zoom.
                    return self.host.send_wheel_event(Some(&WheelInputEvent {
                        modifiers: at.modifiers | ctrl, delta_y: y * 100., ..event
                    }));
                }
                let Some((delta_y, delta_units)) = scroll(y, lines, &mut self.pages) else { return };
                self.host.send_wheel_event(Some(&WheelInputEvent {
                    delta_y, delta_units, wheel_ticks_x: x, wheel_ticks_y: y, ..event
                }));
            }
            MouseScrollDelta::PixelDelta(pos) => {
                let scale = self.view.bounds.lock().unwrap().scale.max(0.5);
                let (dx, dy) = ((pos.x / scale) as f32, (pos.y / scale) as f32);
                self.host.send_wheel_event(Some(&WheelInputEvent {
                    modifiers: at.modifiers,
                    x: at.x,
                    y: at.y,
                    screen_x: at.screen_x,
                    screen_y: at.screen_y,
                    delta_x: dx,
                    delta_y: dy,
                    delta_units: GestureScrollUnits::PIXEL,
                    ..Default::default()
                }));
            }
        }
    }

    fn key(&mut self, event: &KeyEvent) {
        let down = event.state.is_pressed();
        if self.drag.is_some() {
            if down && event.logical_key == Key::Named(NamedKey::Escape) { self.end_drag(false); }
            return;
        }
        let held = |key| self.modifiers & flag(key) != 0;
        let (ctrl, alt) = (held(Flags::CEF_EVENTFLAG_CONTROL_DOWN), held(Flags::CEF_EVENTFLAG_ALT_DOWN));
        let side = match event.location {
            KeyLocation::Numpad => flag(Flags::CEF_EVENTFLAG_IS_KEY_PAD),
            KeyLocation::Right => flag(Flags::CEF_EVENTFLAG_IS_RIGHT),
            KeyLocation::Left => flag(Flags::CEF_EVENTFLAG_IS_LEFT),
            KeyLocation::Standard => 0,
        };
        let (dom_key, code) = keys::meaning(event);
        let repeat = if event.repeat { flag(Flags::CEF_EVENTFLAG_IS_REPEAT) } else { 0 };
        let data = KeyboardInputEvent {
            type_: if down { KeyEventType::RAWKEYDOWN } else { KeyEventType::KEYUP },
            modifiers: self.modifiers | side | repeat,
            dom_code: keys::code(event.physical_key), dom_key, windows_key_code: code,
            is_system_key: i32::from(alt && !ctrl),
            ..Default::default()
        };
        self.host.send_keyboard_event(Some(&data));
        // A shortcut types nothing. Ctrl and Alt together can be AltGr, which does.
        if !down || ctrl != alt || held(Flags::CEF_EVENTFLAG_COMMAND_DOWN) { return; }
        for text in event.text.iter().flat_map(|text| text.chars()) {
            self.host.send_keyboard_event(Some(&character(text, data.clone())));
        }
    }

    /// Leave the unfinished text in its field, after a click and when the window
    /// loses the keyboard. The input method can still send that text, which
    /// would go to the next field or stand there twice.
    fn finish_composing(&mut self) {
        if self.composing != Some(true) { return; }
        self.composing = None;
        self.host.ime_finish_composing_text(0);
        self.window.set_ime_allowed(false);
        self.window.set_ime_allowed(true);
    }

    fn compose(&mut self, event: Ime) {
        if event == Ime::Enabled { self.composing = Some(false); }
        if self.composing.is_none() { return; }
        // CEF drops a call without a range. This one means the current selection.
        let current = Range { from: u32::MAX, to: u32::MAX };
        match event {
            Ime::Commit(text) if !text.is_empty() => self.host.ime_commit_text(Some(&text.as_str().into()), Some(&current), 0),
            // With nothing composed, this would delete the selected text.
            Ime::Preedit(text, _) if text.is_empty() => if self.composing.replace(false) == Some(true) {
                self.host.ime_cancel_composition();
            },
            Ime::Preedit(text, caret) => {
                self.composing = Some(true);
                let units = |bytes| text.get(..bytes).unwrap_or(&text).encode_utf16().count() as u32;
                let (from, to) = caret.unwrap_or((text.len(), text.len()));
                let caret = Range { from: units(from), to: units(to) };
                self.host.ime_set_composition(Some(&text.as_str().into()), None, Some(&current), Some(&caret));
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_small_turn_of_the_wheel_is_not_lost() {
        let mut pages = 0.;
        assert_eq!(scroll(1., 3, &mut pages), Some((100., GestureScrollUnits::PIXEL)));
        assert!((scroll(-1. / 120., 3, &mut pages).unwrap().0 + 100. / 120.).abs() < 1e-5);
        // A sideways turn is no part of a page.
        assert!(scroll(0., WHEEL_PAGESCROLL, &mut pages).is_some());
        let turns: Vec<_> = [0.5, 0.25, 0.25, 1., -0.75, -0.25].into_iter()
            .map(|notches| scroll(notches, WHEEL_PAGESCROLL, &mut pages).map(|(by, _)| by)).collect();
        assert_eq!(turns, [None, None, Some(1.), Some(1.), None, Some(-1.)]);
        assert_eq!(scroll(1., WHEEL_PAGESCROLL, &mut pages).unwrap().1, GestureScrollUnits::PAGE);
    }
}
