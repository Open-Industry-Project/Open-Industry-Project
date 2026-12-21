//! Length-prefixed UTF-16 string slots shared across host targets.
use oip_plc_compiler::Scalar;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct TextSlot {
    pub offset: u32,
    pub scalar: Scalar,
    pub capacity: u16,
}

impl TextSlot {
    pub fn read(self, arena: &[u8]) -> String {
        let Some(data) = arena.get(self.offset as usize..) else {
            return String::new();
        };
        let Some(len_bytes) = data.get(..2) else {
            return String::new();
        };
        let n = u16::from_le_bytes([len_bytes[0], len_bytes[1]]).min(self.capacity) as usize;
        let Some(body) = data.get(2..2 + n * 2) else {
            return String::new();
        };
        let units = body
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]));
        char::decode_utf16(units)
            .map(|u| u.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect()
    }

    pub fn write(self, arena: &mut [u8], text: &str) -> usize {
        let Some(dst) = arena.get_mut(self.offset as usize..) else {
            return 0;
        };
        let capacity = usize::from(self.capacity);
        let mut single = [0u8; 4];
        let limited = match self.scalar {
            Scalar::Ustring => {
                // USTRING capacity counts UTF-8 bytes.
                let mut end = 0;
                for (i, ch) in text.char_indices() {
                    let next = i + ch.len_utf8();
                    if next > capacity {
                        break;
                    }
                    end = next;
                }
                &text[..end]
            }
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
        for unit in limited.encode_utf16().take(capacity) {
            let at = 2 + usize::from(n) * 2;
            if at + 2 > dst.len() {
                break;
            }
            dst[at..at + 2].copy_from_slice(&unit.to_le_bytes());
            n += 1;
        }
        if dst.len() >= 2 {
            dst[..2].copy_from_slice(&n.to_le_bytes());
        }
        2 + usize::from(n) * 2
    }
}
