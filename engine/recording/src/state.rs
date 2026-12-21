//! Checkpoint fingerprints and the recording header. The host supplies JS
//! fields in enumeration order. The writer owns the byte representation.
use std::{cell::RefCell, collections::BTreeMap, io::Write};

fn mix(hash: u32, word: u32) -> u32 {
    (hash ^ word).wrapping_mul(16_777_619)
}

pub fn digest(hash: u32, bytes: &[u8]) -> u32 {
    bytes.iter().fold(hash, |h, &byte| mix(h, byte.into()))
}

/// Contact supplies ids, unit anchors and six velocity components per row.
/// Preserve the fingerprint order. Each unit contributes its first observed
/// product id at every member, then its velocity only at the first member.
pub fn motion(mut hash: u32, bytes: &[u8]) -> u32 {
    let n = bytes.len() / 32;
    let (ids, rest) = bytes.split_at(4 * n);
    let (anchors, speeds) = rest.split_at(4 * n);
    let ids = ids.as_chunks::<4>().0;
    let anchors = anchors.as_chunks::<4>().0;
    let mut first = BTreeMap::new();
    for (&id, &anchor) in ids.iter().zip(anchors) {
        let id = u32::from_le_bytes(id);
        hash = mix(hash, id);
        if anchor != [0; 4] {
            hash = mix(hash, *first.entry(anchor).or_insert(id));
        }
    }
    if first.is_empty() {
        return digest(hash, speeds);
    }
    for ((&id, &anchor), row) in ids.iter().zip(anchors).zip(speeds.as_chunks::<24>().0) {
        if anchor == [0; 4] || first[&anchor] == u32::from_le_bytes(id) {
            hash = digest(hash, row);
        }
    }
    hash
}

#[derive(Default)]
pub struct State {
    bytes: Vec<u8>,
    chars: Vec<u16>,
    comma: bool,
}

impl State {
    pub fn begin(&mut self) {
        self.comma = false;
        self.bytes.clear();
    }

    pub fn chars(&mut self, n: usize) -> &mut [u16] {
        self.chars.resize(n, 0);
        &mut self.chars
    }

    pub fn bytes(&self) -> Vec<u8> {
        self.bytes.clone()
    }
    pub fn size(&self) -> usize {
        self.bytes.len()
    }
    pub fn hash(&self, seed: u32) -> i32 {
        digest(seed, &self.bytes) as i32
    }

    fn separator(&mut self) {
        if self.comma {
            self.bytes.push(b',');
        }
        self.comma = true;
    }

    /// Native keys are already UTF-8. Only escaped strings need the full
    /// encoder shared with the UTF-16 recording interface.
    pub fn text(&mut self, text: &str, key: bool) {
        if text.bytes().any(|c| c < b' ' || c == b'"' || c == b'\\') {
            self.chars.clear();
            self.chars.extend(text.encode_utf16());
            self.string(key);
            return;
        }
        self.separator();
        self.bytes.push(b'"');
        self.bytes.extend_from_slice(text.as_bytes());
        self.end_string(key);
    }

    pub fn string(&mut self, key: bool) {
        self.string_chunk(key, true, true);
    }

    /// The host splits long strings between complete UTF-16 characters.
    /// Only the first and last chunks emit JSON punctuation.
    fn string_chunk(&mut self, key: bool, first: bool, last: bool) {
        if first {
            self.separator();
            self.bytes.push(b'"');
        }
        for c in char::decode_utf16(self.chars.iter().copied()) {
            match c {
                Ok('"' | '\\') => self.bytes.extend([b'\\', c.unwrap() as u8]),
                Ok('\u{08}') => self.bytes.extend_from_slice(br"\b"),
                Ok('\t') => self.bytes.extend_from_slice(br"\t"),
                Ok('\n') => self.bytes.extend_from_slice(br"\n"),
                Ok('\u{0c}') => self.bytes.extend_from_slice(br"\f"),
                Ok('\r') => self.bytes.extend_from_slice(br"\r"),
                Ok(c) if c >= ' ' => self
                    .bytes
                    .extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes()),
                Ok(c) => write!(self.bytes, "\\u{:04x}", c as u32).unwrap(),
                Err(e) => write!(self.bytes, "\\u{:04x}", e.unpaired_surrogate()).unwrap(),
            }
        }
        if last {
            self.end_string(key);
        }
    }

    fn end_string(&mut self, key: bool) {
        self.bytes.push(b'"');
        if key {
            self.bytes.push(b':');
            self.comma = false;
        }
    }

    pub fn token(&mut self, token: u8, number: f64) {
        match token {
            b']' | b'}' => self.comma = true,
            b'\n' => (),
            _ => self.separator(),
        }
        match token {
            b'[' | b'{' => {
                self.comma = false;
                self.bytes.push(token);
            }
            b't' => self.bytes.extend_from_slice(b"true"),
            b'f' => self.bytes.extend_from_slice(b"false"),
            // Checkpoint hashes use JSON.stringify spelling. Replayed REAL
            // writes must retain the sign bit even when the value is zero.
            b'r' if number == 0. && number.is_sign_negative() => {
                self.bytes.extend_from_slice(b"-0.0")
            }
            b'n' | b'r' if number == 0. => self.bytes.push(b'0'),
            b'n' | b'r' if number.is_finite() => self
                .bytes
                .extend_from_slice(ryu_js::Buffer::new().format_finite(number).as_bytes()),
            b'n' | b'r' | b'0' => self.bytes.extend_from_slice(b"null"),
            _ => self.bytes.push(token),
        }
    }
}

thread_local! { static STATE: RefCell<State> = RefCell::default(); }

#[unsafe(no_mangle)]
pub extern "C" fn state_bytes(len: usize) -> *mut u8 {
    STATE.with_borrow_mut(|s| {
        s.bytes.resize(len, 0);
        s.bytes.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn state_digest(hash: u32) -> u32 {
    STATE.with_borrow(|s| digest(hash, &s.bytes))
}

#[unsafe(no_mangle)]
pub extern "C" fn state_motion(hash: u32) -> u32 {
    STATE.with_borrow(|s| motion(hash, &s.bytes))
}

#[unsafe(no_mangle)]
pub extern "C" fn state_begin() {
    STATE.with_borrow_mut(State::begin);
}

#[unsafe(no_mangle)]
pub extern "C" fn state_token(token: u8, number: f64) -> usize {
    STATE.with_borrow_mut(|s| {
        s.token(token, number);
        s.size()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn state_chars(len: usize) -> *mut u16 {
    STATE.with_borrow_mut(|s| s.chars(len).as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn state_string(key: bool, first: bool, last: bool) -> usize {
    STATE.with_borrow_mut(|s| {
        s.string_chunk(key, first, last);
        s.size()
    })
}

/// Release a copied header block without resetting the JSON separator.
#[unsafe(no_mangle)]
pub extern "C" fn state_clear_bytes() {
    STATE.with_borrow_mut(|s| s.bytes.clear());
}

#[unsafe(no_mangle)]
pub extern "C" fn state_size() -> usize {
    STATE.with_borrow(|s| s.bytes.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn digest_is_incremental_and_tracks_shared_bodies() {
        let a = digest(0x811c9dc5, b"hello");
        assert_eq!(a, 0x4f9f2cab);
        assert_eq!(a, digest(digest(0x811c9dc5, b"he"), b"llo"));
        let mut rows: Vec<u8> = [4u32, 5, 6, 6, 0, 6]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        rows.extend(0..72);
        let ids = [4, 4, 5, 6, 4].into_iter().fold(a, mix);
        assert_eq!(motion(a, &rows), digest(ids, &rows[24..72]));
        rows[12..24].fill(0);
        let ids = [4, 5, 6].into_iter().fold(a, mix);
        assert_eq!(motion(a, &rows), digest(ids, &rows[24..]));
        assert_eq!(motion(a, &[]), a);
    }

    #[test]
    fn header_preserves_utf16_and_has_one_line() {
        let mut s = State::default();
        s.token(b'{', 0.);
        s.chars = vec![b'x'.into()];
        s.string(true);
        s.token(b'[', 0.);
        s.chars = vec![10, 34, 92, 0xd800];
        s.string(false);
        s.token(b'n', -0.);
        s.token(b']', 0.);
        s.token(b'}', 0.);
        assert_eq!(s.bytes, br#"{"x":["\n\"\\\ud800",0]}"#);
    }

    #[test]
    fn header_blocks_keep_separators_and_escape_exactly_once() {
        let mut bytes = Vec::new();
        let mut flush = |size| {
            STATE.with_borrow(|s| {
                assert_eq!(s.size(), size);
                bytes.extend_from_slice(&s.bytes);
            });
            state_clear_bytes();
        };
        let text = |data: &[u16], key, first, last| {
            STATE.with_borrow_mut(|s| s.chars(data.len()).copy_from_slice(data));
            state_string(key, first, last)
        };
        state_begin();
        flush(state_token(b'{', 0.));
        flush(text(&[b'a' as u16], true, true, false));
        flush(text(&[10], true, false, true));
        flush(text(&[0xd800], false, true, false));
        flush(text(&[0xd83d, 0xdca1], false, false, true));
        flush(text(&[], true, true, true));
        flush(state_token(b't', 0.));
        flush(state_token(b'}', 0.));
        flush(state_token(b'\n', 0.));
        assert_eq!(bytes, "{\"a\\n\":\"\\ud800💡\",\"\":true}\n".as_bytes());
    }

    #[test]
    fn replay_numbers_keep_negative_zero() {
        let mut s = State::default();
        s.token(b'[', 0.);
        for value in [-0., 0., 0.25, f64::NAN] {
            s.token(b'r', value);
        }
        s.token(b']', 0.);
        assert_eq!(s.bytes, b"[-0.0,0,0.25,null]");
    }

    #[test]
    fn checkpoint_numbers_use_json_spelling() {
        let mut s = State::default();
        s.token(b'[', 0.);
        for value in [-0., 6.123233995736766e-17, 1e-6, 1e21, f64::NAN] {
            s.token(b'n', value);
        }
        s.token(b']', 0.);
        assert_eq!(s.bytes, b"[0,6.123233995736766e-17,0.000001,1e+21,null]");
    }

    #[test]
    fn borrowed_keys_and_values_match_utf16_recordings() {
        let mut borrowed = State::default();
        let mut original = State::default();
        for text in [
            "",
            "Lamp[9999]",
            "\u{1f4a1}\u{5f00}\u{5173}",
            "line\n\t\u{1}\"\\",
        ] {
            for key in [true, false] {
                borrowed.text(text, key);
                original.chars = text.encode_utf16().collect();
                original.string(key);
            }
        }
        assert_eq!(borrowed.bytes, original.bytes);
    }
}
