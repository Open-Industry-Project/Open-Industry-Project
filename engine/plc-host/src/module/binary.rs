//! Read a module's sections before any engine compiles it. Its memory and table
//! are rewritten to fixed sizes, as src/plc/moduleManifest.ts `cappedModule` does.
use super::Stop;

pub const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_MEMORY_BYTES: usize = 64 * 1024 * 1024;
const PAGE: u64 = 65536;
const MAX_TABLE: u64 = 65536;
/// Added exports that let a snapshot read the module's own globals.
const GLOBAL_PREFIX: &str = "oip:global:";
const MAX_GLOBALS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Number {
    I32,
    I64,
    F32,
    F64,
}

/// A checked module, ready to compile.
#[derive(Debug)]
pub struct Binary {
    pub(crate) wasm: Vec<u8>,
    /// The memory it asks for. Its variables must be inside this.
    pub memory_bytes: u64,
    pub holds: bool,
    /// The mutable globals that complete a copy of its memory, or why a copy
    /// cannot be shown to be complete.
    pub(crate) globals: Result<Vec<Number>, &'static str>,
}

fn refused(what: impl std::fmt::Display) -> Stop {
    Stop::Refused(format!("the module {what}"))
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn byte(&mut self) -> Result<u8, Stop> {
        let b = *self
            .bytes
            .get(self.at)
            .ok_or_else(|| refused("ends early"))?;
        self.at += 1;
        Ok(b)
    }

    fn u32(&mut self) -> Result<u32, Stop> {
        let mut v = 0u64;
        for shift in (0..35).step_by(7) {
            let b = self.byte()?;
            v += u64::from(b & 127) << shift;
            if b < 128 {
                return u32::try_from(v).map_err(|_| refused("holds a number that is too large"));
            }
        }
        Err(refused("holds a number that is too long"))
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], Stop> {
        let end = self
            .at
            .checked_add(n)
            .filter(|&e| e <= self.bytes.len())
            .ok_or_else(|| refused("ends early"))?;
        let out = &self.bytes[self.at..end];
        self.at = end;
        Ok(out)
    }

    /// A signed or an unsigned number this reader has no use for.
    fn skip_leb(&mut self) -> Option<()> {
        for _ in 0..10 {
            if self.byte().ok()? < 128 {
                return Some(());
            }
        }
        None
    }

    fn skip(&mut self, n: usize) -> Option<()> {
        self.take(n).ok().map(|_| ())
    }

    fn done(&self) -> bool {
        self.at >= self.bytes.len()
    }
}

fn leb(mut n: u64, out: &mut Vec<u8>) {
    loop {
        let low = (n & 127) as u8;
        n >>= 7;
        out.push(if n > 0 { low | 128 } else { low });
        if n == 0 {
            return;
        }
    }
}

fn value_type(r: &mut Reader) -> Result<(), Stop> {
    match r.byte()? {
        0x7b..=0x7f | 0x70 | 0x6f => Ok(()),
        _ => Err(refused("uses a type this app does not run")),
    }
}

impl Binary {
    pub fn read(bytes: &[u8]) -> Result<Self, Stop> {
        if bytes.len() > MAX_FILE_BYTES {
            return Err(refused("is larger than 16 MB"));
        }
        if bytes.get(..8) != Some(b"\0asm\x01\0\0\0") {
            return Err(refused("is not WebAssembly version 1"));
        }
        let mut out = bytes[..8].to_vec();
        let mut r = Reader { bytes, at: 8 };
        let mut memory_bytes = 0;
        let mut memories = 0;
        let mut holds = false;
        let mut globals = Ok(());
        let mut mutable = Vec::new();
        let mut exported = false;
        while !r.done() {
            let from = r.at;
            let id = r.byte()?;
            let size = r.u32()? as usize;
            let body = r.take(size)?;
            let mut s = Reader { bytes: body, at: 0 };
            match id {
                1 => {
                    for _ in 0..s.u32()? {
                        if s.byte()? != 0x60 {
                            return Err(refused("uses a type this app does not run"));
                        }
                        for _ in 0..2 {
                            for _ in 0..s.u32()? {
                                value_type(&mut s)?;
                            }
                        }
                    }
                }
                4 | 5 => {
                    let count = s.u32()?;
                    let mut fixed = Vec::new();
                    leb(count.into(), &mut fixed);
                    let mut total = 0u64;
                    for _ in 0..count {
                        if id == 4 {
                            if s.byte()? != 0x70 {
                                return Err(refused("has a table this app does not run"));
                            }
                            fixed.push(0x70);
                        }
                        let flags = s.byte()?;
                        if flags > 1 {
                            return Err(refused(if id == 5 {
                                "has a shared or 64-bit memory"
                            } else {
                                "has a table this app does not run"
                            }));
                        }
                        let min = u64::from(s.u32()?);
                        if flags == 1 {
                            s.u32()?;
                        }
                        total += min;
                        let size = if id == 5 {
                            MAX_MEMORY_BYTES as u64 / PAGE
                        } else {
                            min
                        };
                        fixed.push(1);
                        leb(size, &mut fixed);
                        leb(size, &mut fixed);
                    }
                    if id == 5 {
                        if total * PAGE > MAX_MEMORY_BYTES as u64 {
                            return Err(refused(format_args!(
                                "asks for {} MB of memory; the most is 64 MB",
                                (total * PAGE).div_ceil(1 << 20)
                            )));
                        }
                        memory_bytes = total * PAGE;
                        memories = count;
                    } else if total > MAX_TABLE {
                        return Err(refused("asks for too large a table"));
                    }
                    if !s.done() {
                        return Err(refused("has a section of the wrong length"));
                    }
                    out.push(id);
                    leb(fixed.len() as u64, &mut out);
                    out.extend(fixed);
                    continue;
                }
                6 => match mutable_globals(&mut s) {
                    Some(found) => mutable = found,
                    None => globals = Err("its globals cannot be copied"),
                },
                7 => {
                    exported = true;
                    holds = exports_function(&mut s, "oip_force")?;
                    // A name this app adds must not already be there.
                    if body
                        .windows(GLOBAL_PREFIX.len())
                        .any(|w| w == GLOBAL_PREFIX.as_bytes())
                    {
                        globals = Err("its globals cannot be copied");
                    }
                    if globals.is_ok() && !mutable.is_empty() {
                        export_globals(body, &mutable, &mut out)?;
                        continue;
                    }
                }
                10 => {
                    if globals.is_ok()
                        && let Err(reason) = keeps_state_in_memory(&mut s)
                    {
                        globals = Err(reason);
                    }
                }
                _ => {}
            }
            out.extend_from_slice(&bytes[from..r.at]);
        }
        if memories > 1 && globals.is_ok() {
            globals = Err("it has more than one memory");
        }
        if !exported && !mutable.is_empty() && globals.is_ok() {
            globals = Err("its globals cannot be copied");
        }
        Ok(Self {
            wasm: out,
            memory_bytes,
            holds,
            globals: globals.map(|()| mutable.iter().map(|&(_, n)| n).collect()),
        })
    }

    /// Why a copy of its state cannot be shown to be complete.
    pub fn copy_refusal(&self) -> Option<&'static str> {
        self.globals.as_ref().err().copied()
    }
}

pub(crate) fn global_name(i: usize) -> String {
    format!("{GLOBAL_PREFIX}{i}")
}

fn export_globals(body: &[u8], mutable: &[(u32, Number)], out: &mut Vec<u8>) -> Result<(), Stop> {
    let mut s = Reader { bytes: body, at: 0 };
    let count = s.u32()? as u64;
    let mut section = Vec::new();
    leb(count + mutable.len() as u64, &mut section);
    section.extend_from_slice(&body[s.at..]);
    for (i, &(index, _)) in mutable.iter().enumerate() {
        let name = global_name(i);
        leb(name.len() as u64, &mut section);
        section.extend(name.as_bytes());
        section.push(3);
        leb(index.into(), &mut section);
    }
    out.push(7);
    leb(section.len() as u64, out);
    out.extend(section);
    Ok(())
}

fn exports_function(s: &mut Reader, name: &str) -> Result<bool, Stop> {
    for _ in 0..s.u32()? {
        let len = s.u32()? as usize;
        let found = s.take(len)?;
        let kind = s.byte()?;
        s.u32()?;
        if found == name.as_bytes() {
            return Ok(kind == 0);
        }
    }
    Ok(false)
}

/// The defined globals that can change, or None when one cannot be copied.
/// Imported globals are refused, so a defined one's index is its place here.
fn mutable_globals(s: &mut Reader) -> Option<Vec<(u32, Number)>> {
    let mut out = Vec::new();
    for index in 0..s.u32().ok()? {
        let kind = match s.byte().ok()? {
            0x7f => Some(Number::I32),
            0x7e => Some(Number::I64),
            0x7d => Some(Number::F32),
            0x7c => Some(Number::F64),
            0x7b | 0x70 | 0x6f => None,
            _ => return None,
        };
        let changes = s.byte().ok()? != 0;
        constant(s)?;
        if changes {
            out.push((index, kind?));
        }
    }
    (out.len() <= MAX_GLOBALS).then_some(out)
}

fn constant(s: &mut Reader) -> Option<()> {
    loop {
        match s.byte().ok()? {
            0x0b => return Some(()),
            0x41 | 0x42 | 0x23 | 0xd2 | 0xd0 => s.skip_leb()?,
            0x43 => s.skip(4)?,
            0x44 => s.skip(8)?,
            0x6a..=0x6c | 0x7c..=0x7e => {}
            0xfd if s.u32().ok()? == 12 => s.skip(16)?,
            _ => return None,
        }
    }
}

/// Whether nothing the module runs changes a table or drops a segment. Then its
/// memory and mutable globals are all it can change. An instruction not known
/// here counts as one that might.
fn keeps_state_in_memory(s: &mut Reader) -> Result<(), &'static str> {
    const UNKNOWN: &str = "it uses an instruction whose effect on its state is not known";
    const TABLES: &str = "its code changes a table or drops a segment";
    let bodies = s.u32().map_err(|_| UNKNOWN)?;
    for _ in 0..bodies {
        let size = s.u32().map_err(|_| UNKNOWN)? as usize;
        let mut code = Reader {
            bytes: s.take(size).map_err(|_| UNKNOWN)?,
            at: 0,
        };
        for _ in 0..code.u32().map_err(|_| UNKNOWN)? {
            code.u32().map_err(|_| UNKNOWN)?;
            code.byte().map_err(|_| UNKNOWN)?;
        }
        while !code.done() {
            if !instruction(&mut code).ok_or(UNKNOWN)? {
                return Err(TABLES);
            }
        }
    }
    Ok(())
}

/// Step over one instruction. False for one that changes a table or a segment.
fn instruction(c: &mut Reader) -> Option<bool> {
    match c.byte().ok()? {
        0x00 | 0x01 | 0x05 | 0x0b | 0x0f | 0x1a | 0x1b | 0x45..=0xc4 | 0xd1 => {}
        0x02..=0x04 | 0x0c | 0x0d | 0x10 | 0x12 | 0x20..=0x25 => c.skip_leb()?,
        0x3f..=0x42 | 0xd0 | 0xd2 => c.skip_leb()?,
        0x11 | 0x13 => {
            c.skip_leb()?;
            c.skip_leb()?;
        }
        0x0e => {
            for _ in 0..=c.u32().ok()? {
                c.skip_leb()?;
            }
        }
        0x1c => {
            let n = c.u32().ok()? as usize;
            c.skip(n)?;
        }
        0x26 => return Some(false),
        0x28..=0x3e => memory_place(c)?,
        0x43 => c.skip(4)?,
        0x44 => c.skip(8)?,
        0xfc => match c.u32().ok()? {
            0..=7 => {}
            8 | 10 => {
                c.skip_leb()?;
                c.skip_leb()?;
            }
            11 | 16 => c.skip_leb()?,
            9 | 12..=15 | 17 => return Some(false),
            _ => return None,
        },
        0xfd => match c.u32().ok()? {
            0..=11 | 92 | 93 => memory_place(c)?,
            12 | 13 => c.skip(16)?,
            21..=34 => c.skip(1)?,
            84..=91 => {
                memory_place(c)?;
                c.skip(1)?;
            }
            14..=20 | 35..=83 | 94..=255 => {}
            _ => return None,
        },
        _ => return None,
    }
    Some(true)
}

fn memory_place(c: &mut Reader) -> Option<()> {
    // Bit 6 of the alignment says that a memory index follows it.
    if c.u32().ok()? & 64 != 0 {
        c.skip_leb()?;
    }
    c.skip_leb()
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub(in crate::module) fn section(id: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![id];
        leb(body.len() as u64, &mut out);
        out.extend(body);
        out
    }

    fn module(sections: &[Vec<u8>]) -> Vec<u8> {
        let mut out = b"\0asm\x01\0\0\0".to_vec();
        for s in sections {
            out.extend(s);
        }
        out
    }

    fn with_code(code: &[u8]) -> Vec<u8> {
        let mut body = vec![1, code.len() as u8 + 2, 0];
        body.extend(code);
        body.push(0x0b);
        module(&[
            section(1, &[1, 0x60, 0, 0]),
            section(3, &[1, 0]),
            section(5, &[1, 0, 2]),
            // One constant global, then a mutable i64.
            section(6, &[2, 0x7f, 0, 0x41, 1, 0x0b, 0x7e, 1, 0x42, 5, 0x0b]),
            section(7, &[1, 1, b'm', 2, 0]),
            section(10, &body),
        ])
    }

    #[test]
    fn memory_is_fixed_and_mutable_globals_are_exported() {
        let b = Binary::read(&with_code(&[0x01])).unwrap();
        assert_eq!(b.memory_bytes, 131072);
        assert_eq!(b.globals, Ok(vec![Number::I64]));
        // 1024 pages, as both the start and the most.
        assert!(
            b.wasm
                .windows(8)
                .any(|w| w == [5, 6, 1, 1, 0x80, 8, 0x80, 8])
        );
        assert!(b.wasm.windows(14).any(|w| w == b"\x0coip:global:0\x03"));
        assert!(!b.holds);
    }

    #[test]
    fn a_copy_is_not_complete_when_code_changes_a_table_or_segment() {
        let refusal = |code: &[u8]| Binary::read(&with_code(code)).unwrap().copy_refusal();
        assert_eq!(refusal(&[0x41, 0x80, 1, 0x1a]), None);
        for code in [
            &[0x26, 0][..],
            &[0xfc, 9, 0],
            &[0xfc, 13, 0],
            &[0xfc, 17, 0],
        ] {
            assert!(refusal(code).unwrap().contains("table"), "{code:?}");
        }
        // Exceptions, atomics and relaxed SIMD are not read here.
        for code in [&[0x08, 0][..], &[0xfe, 0, 0, 0], &[0xfd, 0x80, 2]] {
            assert!(refusal(code).unwrap().contains("not known"), "{code:?}");
        }
    }

    #[test]
    fn limits_match_the_documented_ones() {
        let text = |sections: &[Vec<u8>]| match Binary::read(&module(sections)) {
            Err(Stop::Refused(s)) => s,
            other => panic!("{other:?}"),
        };
        assert!(text(&[section(5, &[1, 0, 0x81, 8])]).contains("asks for 65 MB"));
        assert!(text(&[section(5, &[1, 3, 1, 1])]).contains("shared or 64-bit"));
        assert!(text(&[section(4, &[1, 0x70, 0, 0x81, 0x80, 4])]).contains("too large a table"));
        assert!(text(&[section(4, &[1, 0x6f, 0, 1])]).contains("a table this app"));
        assert!(text(&[section(1, &[1, 0x5f, 0])]).contains("a type this app"));
        assert!(text(&[vec![5, 9, 1]]).contains("ends early"));
        assert!(matches!(
            Binary::read(b"\0asm\x0d\0\x01\0"),
            Err(Stop::Refused(_))
        ));
    }
}
