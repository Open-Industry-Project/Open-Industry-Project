//! The editor emits one classic ZIP with stored or DEFLATE entries. The directory is
//! indexed once. Only files named by the manifest are decoded, never extracted.

use crate::Result;
use flate2::read::DeflateDecoder;
use std::collections::HashMap;
use std::io::Read;

struct Entry {
    offset: usize,
    size: usize,
    packed: usize,
    method: u16,
    crc: u32,
}

pub(crate) struct Archive {
    bytes: Vec<u8>,
    entries: HashMap<String, Entry>,
}

const CORRUPT: &str = "invalid .oip archive";

fn word(header: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([header[at], header[at + 1]])
}

fn dword(header: &[u8], at: usize) -> u32 {
    u32::from(word(header, at)) | (u32::from(word(header, at + 2)) << 16)
}

impl Archive {
    pub fn open(mut bytes: Vec<u8>) -> Result<Self> {
        // The optional archive comment follows the 22-byte end record.
        let first = bytes.len().saturating_sub(22 + u16::MAX as usize);
        let (at, end) = bytes[first..]
            .windows(22)
            .enumerate()
            .rev()
            .find(|(i, h)| {
                h.starts_with(b"PK\x05\x06") && first + i + 22 + word(h, 20) as usize == bytes.len()
            })
            .ok_or(CORRUPT)?;
        let count = word(end, 10);
        if dword(end, 4) != 0 || word(end, 8) != count || count == u16::MAX {
            return Err("multi-disk and ZIP64 .oip archives are unsupported".into());
        }
        let start = dword(end, 16) as usize;
        let mut directory = bytes.get(start..first + at).ok_or(CORRUPT)?;
        if directory.len() != dword(end, 12) as usize {
            return Err(CORRUPT.into());
        }

        let mut entries = HashMap::new();
        for _ in 0..count {
            let h = directory.get(..46).ok_or(CORRUPT)?;
            if !h.starts_with(b"PK\x01\x02") || word(h, 34) != 0 || word(h, 8) & 1 != 0 {
                return Err("invalid or encrypted .oip entry".into());
            }
            let name_end = 46 + word(h, 28) as usize;
            let name = std::str::from_utf8(directory.get(46..name_end).ok_or(CORRUPT)?)
                .map_err(|_| "invalid .oip entry name")?;
            let next = name_end + word(h, 30) as usize + word(h, 32) as usize;
            directory = directory.get(next..).ok_or(CORRUPT)?;
            if name.ends_with('/') {
                continue;
            }
            let entry = Entry {
                offset: dword(h, 42) as usize,
                size: dword(h, 24) as usize,
                packed: dword(h, 20) as usize,
                method: word(h, 10),
                crc: dword(h, 16),
            };
            let key = crate::folder::normalize(name);
            if entries.insert(key, entry).is_some() {
                return Err(format!("duplicate .oip entry {name}"));
            }
        }
        if !directory.is_empty() {
            return Err(CORRUPT.into());
        }
        bytes.truncate(start);
        Ok(Self { bytes, entries })
    }

    pub fn contains(&self, path: &str) -> bool {
        self.entries.contains_key(path)
    }

    pub fn read(&self, path: &str, limit: usize) -> Result<Vec<u8>> {
        let entry = self.entries.get(path).ok_or("missing .oip entry")?;
        if entry.size > limit {
            return Err(crate::TOO_BIG.into());
        }
        let file = self.bytes.get(entry.offset..).ok_or(CORRUPT)?;
        let h = file.get(..30).ok_or(CORRUPT)?;
        if !h.starts_with(b"PK\x03\x04") || word(h, 6) & 1 != 0 || word(h, 8) != entry.method {
            return Err(CORRUPT.into());
        }
        let name_end = 30 + word(h, 26) as usize;
        let name =
            std::str::from_utf8(file.get(30..name_end).ok_or(CORRUPT)?).map_err(|_| CORRUPT)?;
        if crate::folder::normalize(name) != path {
            return Err(CORRUPT.into());
        }
        let payload = file
            .get(name_end + word(h, 28) as usize..)
            .and_then(|data| data.get(..entry.packed))
            .ok_or(CORRUPT)?;
        let mut out = Vec::new();
        match entry.method {
            0 if payload.len() == entry.size => out.extend_from_slice(payload),
            8 => {
                DeflateDecoder::new(payload)
                    .take(entry.size as u64 + 1)
                    .read_to_end(&mut out)
                    .map_err(|_| CORRUPT)?;
            }
            _ => return Err("unsupported .oip compression or invalid size".into()),
        }
        if out.len() != entry.size || crc32fast::hash(&out) != entry.crc {
            return Err("invalid .oip entry length or CRC".into());
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_truncation_bad_offsets_bad_crc_and_excess_output() {
        let bytes = include_bytes!("../../../examples/plc/Gantry-SFC.oip");
        assert!(Archive::open(bytes[..bytes.len() - 1].to_vec()).is_err());
        let mut archive = Archive::open(bytes.to_vec()).unwrap();
        let path = "project.json";
        assert_eq!(archive.read(path, 1).unwrap_err(), crate::TOO_BIG);
        archive.entries.get_mut(path).unwrap().crc ^= 1;
        assert!(archive
            .read(path, crate::MAX_BYTES)
            .unwrap_err()
            .contains("CRC"));
        archive.entries.get_mut(path).unwrap().offset = usize::MAX;
        assert!(archive.read(path, crate::MAX_BYTES).is_err());
    }
}
