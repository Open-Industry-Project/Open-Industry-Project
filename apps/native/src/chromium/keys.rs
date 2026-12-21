//! winit keys as Chromium writes them: the physical key, its meaning and the
//! Windows code that text editing and older shortcuts go by.
use cef::sys::cef_dom_key_t::{self, *};
#[cfg(windows)]
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
#[cfg(windows)]
use winit::platform::scancode::PhysicalKeyExtScancode;
use winit::{
    event::KeyEvent,
    keyboard::{Key, KeyCode, KeyLocation, NamedKey, PhysicalKey},
};

#[cfg(not(windows))]
#[allow(dead_code, non_camel_case_types)]
mod vk {
    pub type VIRTUAL_KEY = u16;
    pub const VK_BACK: u16 = 0x08;
    pub const VK_TAB: u16 = 0x09;
    pub const VK_CLEAR: u16 = 0x0C;
    pub const VK_RETURN: u16 = 0x0D;
    pub const VK_SHIFT: u16 = 0x10;
    pub const VK_CONTROL: u16 = 0x11;
    pub const VK_MENU: u16 = 0x12;
    pub const VK_PAUSE: u16 = 0x13;
    pub const VK_CAPITAL: u16 = 0x14;
    pub const VK_ESCAPE: u16 = 0x1B;
    pub const VK_SPACE: u16 = 0x20;
    pub const VK_PRIOR: u16 = 0x21;
    pub const VK_NEXT: u16 = 0x22;
    pub const VK_END: u16 = 0x23;
    pub const VK_HOME: u16 = 0x24;
    pub const VK_LEFT: u16 = 0x25;
    pub const VK_UP: u16 = 0x26;
    pub const VK_RIGHT: u16 = 0x27;
    pub const VK_DOWN: u16 = 0x28;
    pub const VK_SNAPSHOT: u16 = 0x2C;
    pub const VK_INSERT: u16 = 0x2D;
    pub const VK_DELETE: u16 = 0x2E;
    pub const VK_LWIN: u16 = 0x5B;
    pub const VK_APPS: u16 = 0x5D;
    pub const VK_NUMPAD0: u16 = 0x60;
    pub const VK_MULTIPLY: u16 = 0x6A;
    pub const VK_ADD: u16 = 0x6B;
    pub const VK_SUBTRACT: u16 = 0x6D;
    pub const VK_DECIMAL: u16 = 0x6E;
    pub const VK_DIVIDE: u16 = 0x6F;
    pub const VK_F1: u16 = 0x70;
    pub const VK_F24: u16 = 0x87;
    pub const VK_NUMLOCK: u16 = 0x90;
    pub const VK_SCROLL: u16 = 0x91;
    pub const VK_OEM_NEC_EQUAL: u16 = 0x92;
    pub const VK_OEM_1: u16 = 0xBA;
    pub const VK_OEM_PLUS: u16 = 0xBB;
    pub const VK_OEM_COMMA: u16 = 0xBC;
    pub const VK_OEM_MINUS: u16 = 0xBD;
    pub const VK_OEM_PERIOD: u16 = 0xBE;
    pub const VK_OEM_2: u16 = 0xBF;
    pub const VK_OEM_3: u16 = 0xC0;
    pub const VK_ABNT_C2: u16 = 0xC2;
    pub const VK_OEM_4: u16 = 0xDB;
    pub const VK_OEM_5: u16 = 0xDC;
    pub const VK_OEM_6: u16 = 0xDD;
    pub const VK_OEM_7: u16 = 0xDE;
    pub const VK_PROCESSKEY: u16 = 0xE5;
}
#[cfg(not(windows))]
use vk::*;

/// The USB keyboard usage of a physical key, or zero. Chromium derives
/// KeyboardEvent.code from it and drops an event whose code it does not know.
pub fn code(key: PhysicalKey) -> u32 {
    use KeyCode::*;
    let PhysicalKey::Code(key) = key else { return 0 };
    // These keys follow each other in both lists.
    let runs = [(KeyA, 26, 0x04), (Digit1, 9, 0x1e), (F1, 12, 0x3a), (F13, 12, 0x68), (Numpad1, 9, 0x59)];
    let run = runs.into_iter().find_map(|(first, count, usage)| {
        let at = (key as u32).wrapping_sub(first as u32);
        (at < count).then(|| usage + at)
    });
    let usage = run.unwrap_or_else(|| match key {
        Digit0 => 0x27, Enter => 0x28, Escape => 0x29, Backspace => 0x2a, Tab => 0x2b, Space => 0x2c,
        Minus => 0x2d, Equal => 0x2e, BracketLeft => 0x2f, BracketRight => 0x30, Backslash => 0x31,
        Semicolon => 0x33, Quote => 0x34, Backquote => 0x35, Comma => 0x36, Period => 0x37, Slash => 0x38,
        CapsLock => 0x39, PrintScreen => 0x46, ScrollLock => 0x47, Pause => 0x48, Insert => 0x49, Home => 0x4a,
        PageUp => 0x4b, Delete => 0x4c, End => 0x4d, PageDown => 0x4e,
        ArrowRight => 0x4f, ArrowLeft => 0x50, ArrowDown => 0x51, ArrowUp => 0x52,
        NumLock => 0x53, NumpadDivide => 0x54, NumpadMultiply => 0x55, NumpadSubtract => 0x56, NumpadAdd => 0x57,
        NumpadEnter => 0x58, Numpad0 => 0x62, NumpadDecimal => 0x63, NumpadEqual => 0x67, NumpadComma => 0x85,
        IntlBackslash => 0x64, ContextMenu => 0x65, IntlRo => 0x87, KanaMode => 0x88, IntlYen => 0x89,
        Convert => 0x8a, NonConvert => 0x8b, Lang1 => 0x90, Lang2 => 0x91,
        ControlLeft => 0xe0, ShiftLeft => 0xe1, AltLeft => 0xe2, SuperLeft => 0xe3,
        ControlRight => 0xe4, ShiftRight => 0xe5, AltRight => 0xe6, SuperRight => 0xe7,
        _ => 0,
    });
    if usage == 0 { 0 } else { 0x07_0000 | usage }
}

fn named(key: NamedKey) -> Option<(cef_dom_key_t, VIRTUAL_KEY)> {
    use NamedKey as N;
    Some(match key {
        N::Backspace => (CEF_DOM_KEY_BACKSPACE, VK_BACK),
        N::Tab => (CEF_DOM_KEY_TAB, VK_TAB),
        N::Enter => (CEF_DOM_KEY_ENTER, VK_RETURN),
        N::Escape => (CEF_DOM_KEY_ESCAPE, VK_ESCAPE),
        N::Delete => (CEF_DOM_KEY_DEL, VK_DELETE),
        N::Insert => (CEF_DOM_KEY_INSERT, VK_INSERT),
        N::Home => (CEF_DOM_KEY_HOME, VK_HOME),
        N::End => (CEF_DOM_KEY_END, VK_END),
        N::PageUp => (CEF_DOM_KEY_PAGE_UP, VK_PRIOR),
        N::PageDown => (CEF_DOM_KEY_PAGE_DOWN, VK_NEXT),
        N::ArrowLeft => (CEF_DOM_KEY_ARROW_LEFT, VK_LEFT),
        N::ArrowRight => (CEF_DOM_KEY_ARROW_RIGHT, VK_RIGHT),
        N::ArrowUp => (CEF_DOM_KEY_ARROW_UP, VK_UP),
        N::ArrowDown => (CEF_DOM_KEY_ARROW_DOWN, VK_DOWN),
        N::Clear => (CEF_DOM_KEY_CLEAR, VK_CLEAR),
        N::Shift => (CEF_DOM_KEY_SHIFT, VK_SHIFT),
        N::Control => (CEF_DOM_KEY_CONTROL, VK_CONTROL),
        N::Alt => (CEF_DOM_KEY_ALT, VK_MENU),
        N::AltGraph => (CEF_DOM_KEY_ALT_GRAPH, VK_MENU),
        N::Super => (CEF_DOM_KEY_META, VK_LWIN),
        N::CapsLock => (CEF_DOM_KEY_CAPS_LOCK, VK_CAPITAL),
        N::NumLock => (CEF_DOM_KEY_NUM_LOCK, VK_NUMLOCK),
        N::ScrollLock => (CEF_DOM_KEY_SCROLL_LOCK, VK_SCROLL),
        N::Pause => (CEF_DOM_KEY_PAUSE, VK_PAUSE),
        N::PrintScreen => (CEF_DOM_KEY_PRINT_SCREEN, VK_SNAPSHOT),
        N::ContextMenu => (CEF_DOM_KEY_CONTEXT_MENU, VK_APPS),
        // An input method took the key and will send its text.
        N::Process => (CEF_DOM_KEY_PROCESS, VK_PROCESSKEY),
        _ => return None,
    })
}

/// KeyboardEvent.key in Chromium's encoding, and KeyboardEvent.keyCode.
pub fn meaning(event: &KeyEvent) -> (u32, i32) {
    let dom = match &event.logical_key {
        Key::Named(NamedKey::Space) => CEF_DOM_KEY_UNICODE_FLAG as u32 | 0x20,
        Key::Named(key) => {
            // F1 to F24 follow each other in all three lists.
            let f = (*key as u32).wrapping_sub(NamedKey::F1 as u32);
            if f < 24 { return (CEF_DOM_KEY_F1 as u32 + f, i32::from(VK_F1) + f as i32); }
            let Some((key, code)) = named(*key) else { return (CEF_DOM_KEY_UNIDENTIFIED as u32, 0) };
            return (key as u32, i32::from(code));
        }
        Key::Character(text) => text.chars().next().map_or(0, |c| CEF_DOM_KEY_UNICODE_FLAG as u32 | c as u32),
        Key::Dead(mark) => mark.map_or(0, |c| CEF_DOM_KEY_DEAD_FLAG as u32 | c as u32),
        Key::Unidentified(_) => 0,
    };
    (dom, typed(event))
}

/// The active layout names a key that types. The scan code of a keypad key
/// means an arrow there, whatever Num Lock says.
fn typed(event: &KeyEvent) -> i32 {
    if event.location == KeyLocation::Numpad && let PhysicalKey::Code(key) = event.physical_key {
        use KeyCode::*;
        let digit = (key as u32).wrapping_sub(Numpad0 as u32);
        return i32::from(match key {
            _ if digit < 10 => VK_NUMPAD0 + digit as u16,
            NumpadDecimal => VK_DECIMAL,
            NumpadDivide => VK_DIVIDE,
            NumpadMultiply => VK_MULTIPLY,
            NumpadSubtract => VK_SUBTRACT,
            NumpadAdd => VK_ADD,
            NumpadEqual => VK_OEM_NEC_EQUAL,
            NumpadComma => VK_ABNT_C2,
            _ => 0,
        });
    }
    #[cfg(windows)]
    {
        // SAFETY: a lookup in the layout of this thread, which owns the window.
        event.physical_key.to_scancode().map_or(0, |scan| unsafe { MapVirtualKeyW(scan, MAPVK_VSC_TO_VK) } as i32)
    }
    #[cfg(not(windows))]
    {
        if let Key::Character(text) = &event.logical_key
            && let Some(ch) = text.chars().next()
        {
            let upper = ch.to_ascii_uppercase();
            if upper.is_ascii_alphanumeric() {
                return upper as i32;
            }
        }
        let PhysicalKey::Code(key) = event.physical_key else { return 0 };
        use KeyCode::*;
        match key {
            Space => i32::from(VK_SPACE),
            Semicolon => i32::from(VK_OEM_1),
            Equal => i32::from(VK_OEM_PLUS),
            Comma => i32::from(VK_OEM_COMMA),
            Minus => i32::from(VK_OEM_MINUS),
            Period => i32::from(VK_OEM_PERIOD),
            Slash => i32::from(VK_OEM_2),
            Backquote => i32::from(VK_OEM_3),
            BracketLeft => i32::from(VK_OEM_4),
            Backslash => i32::from(VK_OEM_5),
            BracketRight => i32::from(VK_OEM_6),
            Quote => i32::from(VK_OEM_7),
            _ => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use winit::keyboard::NativeKeyCode;

    #[test]
    fn physical_keys_use_usb_codes() {
        use cef::sys::cef_dom_code_t::*;
        use KeyCode::*;
        for (key, expected) in [
            (KeyA, CEF_DOM_CODE_US_A), (KeyW, CEF_DOM_CODE_US_W), (KeyZ, CEF_DOM_CODE_US_Z),
            (Digit1, CEF_DOM_CODE_DIGIT1), (Digit9, CEF_DOM_CODE_DIGIT9), (Digit0, CEF_DOM_CODE_DIGIT0),
            (F1, CEF_DOM_CODE_F1), (F12, CEF_DOM_CODE_F12), (F13, CEF_DOM_CODE_F13), (F24, CEF_DOM_CODE_F24),
            (Numpad0, CEF_DOM_CODE_NUMPAD0), (Numpad1, CEF_DOM_CODE_NUMPAD1), (Numpad9, CEF_DOM_CODE_NUMPAD9),
            (NumpadDecimal, CEF_DOM_CODE_NUMPAD_DECIMAL), (NumpadAdd, CEF_DOM_CODE_NUMPAD_ADD),
            (Enter, CEF_DOM_CODE_ENTER), (Backquote, CEF_DOM_CODE_BACKQUOTE), (Slash, CEF_DOM_CODE_SLASH),
            (Delete, CEF_DOM_CODE_DEL), (ArrowUp, CEF_DOM_CODE_ARROW_UP), (ContextMenu, CEF_DOM_CODE_CONTEXT_MENU),
            (ShiftLeft, CEF_DOM_CODE_SHIFT_LEFT), (SuperRight, CEF_DOM_CODE_META_RIGHT),
        ] {
            assert_eq!(code(PhysicalKey::Code(key)), expected as u32, "{key:?}");
        }
        assert_eq!(code(PhysicalKey::Code(F25)), 0);
        assert_eq!(code(PhysicalKey::Unidentified(NativeKeyCode::Windows(0))), 0);
    }

    #[test]
    fn function_keys_stay_in_order() {
        assert_eq!(NamedKey::F24 as u32 - NamedKey::F1 as u32, 23);
        assert_eq!(CEF_DOM_KEY_F24 as u32 - CEF_DOM_KEY_F1 as u32, 23);
        assert_eq!(VK_F24 - VK_F1, 23);
    }
}
