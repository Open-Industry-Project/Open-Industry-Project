//! Text ports and Watch writes share the compiler's length-prefixed UTF-16 slots.
use oip_plc_compiler::{Field, Scalar};
use serde_json::Value;

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Slot {
    pub offset: u32,
    pub scalar: Scalar,
    pub capacity: u16,
}

impl Slot {
    pub fn new(offset: u32, field: &Field) -> Self {
        Self {
            offset,
            scalar: field.scalar.unwrap(),
            capacity: field.capacity,
        }
    }

    fn characters(self, arena: &[u8]) -> impl Iterator<Item = char> + '_ {
        let data = &arena[self.offset as usize..];
        let n = u16::from_le_bytes(data[..2].try_into().unwrap()).min(self.capacity);
        let units = data[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .take(n as usize)
            .map(|a| u16::from_le_bytes([a[0], a[1]]));
        char::decode_utf16(units).map(|u| u.unwrap_or(char::REPLACEMENT_CHARACTER))
    }

    pub fn read(self, arena: &[u8]) -> String {
        self.characters(arena).collect()
    }

    pub fn matches(self, arena: &[u8], text: &str) -> bool {
        self.characters(arena).eq(text.chars())
    }

    pub fn publish(self, arena: &[u8], dst: &mut Value) -> bool {
        if let Value::String(text) = dst {
            if self.matches(arena, text) {
                return false;
            }
            text.clear();
            text.extend(self.characters(arena));
        } else {
            *dst = Value::String(self.read(arena));
        }
        true
    }

    pub fn store(self, arena: &mut [u8], value: &Value) {
        let mut number = ryu_js::Buffer::new();
        let text = match value {
            Value::String(s) => s,
            Value::Bool(true) => "true",
            Value::Bool(false) => "false",
            _ => number.format_finite(value.as_f64().unwrap()),
        };
        self.write(arena, text);
    }

    pub fn write(self, arena: &mut [u8], text: &str) -> usize {
        let dst = &mut arena[self.offset as usize..];
        let capacity = usize::from(self.capacity);
        let mut single = [0; 4];
        let text = match self.scalar {
            // USTRING capacity counts UTF-8 bytes. Its stored length counts UTF-16 units.
            Scalar::Ustring => &text[..text.floor_char_boundary(capacity)],
            Scalar::Char | Scalar::Wchar | Scalar::Uchar => {
                let ch = text.chars().next().unwrap_or('\0');
                let ch = match self.scalar {
                    Scalar::Char if ch as u32 > 255 => '?',
                    Scalar::Wchar if ch as u32 > 65535 => '?',
                    _ => ch,
                };
                ch.encode_utf8(&mut single)
            }
            _ => text,
        };
        let mut n = 0u16;
        for unit in text.encode_utf16().take(capacity) {
            n += 1;
            let at = usize::from(n) * 2;
            dst[at..at + 2].copy_from_slice(&unit.to_le_bytes());
        }
        dst[..2].copy_from_slice(&n.to_le_bytes());
        2 + usize::from(n) * 2
    }
}
