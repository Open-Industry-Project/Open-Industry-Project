//! A task release is one entry in the same arena as its programs. The
//! scheduler supplies the task index and clock. No pin values cross the host.
use super::{ENTRY, Module, PART, Part, int};
use crate::{Image, Scalar, source_build::Connection};

fn constant(code: &mut Vec<u8>, n: u32) {
    code.push(0x41);
    int(code, i64::from(n as i32));
}

fn call(code: &mut Vec<u8>, slot: usize, base: u32) {
    constant(code, base);
    code.extend([0x20, 1, 0x20, 2]); // clock and task index
    constant(code, slot as u32);
    code.extend([0x11, 0, 0]); // indirect call with ENTRY signature
}

fn compare_wide(code: &mut Vec<u8>, src: u32, bound: u64, upper: bool, unsigned: bool) {
    constant(code, src);
    code.extend([0x29, 0, 0, 0x42]); // i64.load, i64.const
    int(code, bound as i64);
    code.push(if upper { 0x55 } else { 0x53 } + u8::from(unsigned));
}

fn check_range(code: &mut Vec<u8>, wire: &Connection, src: u32) {
    let Some((ty, lo, hi, _)) = wire.range else {
        return;
    };
    // Compare at the original width, including unsigned values above i64::MAX.
    for (bound, upper) in [(lo, false), (hi, true)] {
        if ty == Scalar::Int {
            constant(code, src);
            code.extend([0x2e, 0, 0]); // i32.load16_s
            constant(code, bound as u32);
            code.push(if upper { 0x4a } else { 0x48 });
        } else {
            compare_wide(code, src, bound as u64, upper, ty == Scalar::Ulint);
        }
    }
    code.extend([0x72, 0x04, 0x40]); // outside either bound
    for (address, value) in [(0, 0x577c_0000), (4, wire.position())] {
        constant(code, address);
        constant(code, value);
        code.extend([0x36, 2, 0]);
    }
    code.extend([0, 0x0b]); // trap before changing the destination
}

fn transfer(code: &mut Vec<u8>, wire: &Connection) {
    if let Some(endpoint) = &wire.endpoint {
        let (src, dst) = if wire.output {
            (wire.pin, endpoint.offset)
        } else {
            (endpoint.offset, wire.pin)
        };
        check_range(code, wire, src);
        copy(code, dst, src, wire.size as u32);
    } else {
        literal(code, wire.pin, &wire.bytes[..wire.size]);
    }
}

fn copy(code: &mut Vec<u8>, dst: u32, src: u32, len: u32) {
    constant(code, dst);
    constant(code, src);
    constant(code, len);
    code.extend([0xfc, 10, 0, 0]); // memory.copy preserves text and wide integers
}

fn literal(code: &mut Vec<u8>, mut dst: u32, mut data: &[u8]) {
    for (width, op) in [(8, 0x37), (4, 0x3e), (2, 0x3d), (1, 0x3c)] {
        while data.len() >= width {
            let mut bits = [0; 8];
            bits[..width].copy_from_slice(&data[..width]);
            constant(code, dst);
            code.push(0x42);
            int(code, i64::from_le_bytes(bits));
            code.extend([op, 0, 0]);
            dst += width as u32;
            data = &data[width..];
        }
    }
}

#[derive(Clone)]
struct Binding {
    dst: u32,
    src: u32,
    size: u32,
    kind: u32,
    arg: u32,
    wide: Option<[u64; 2]>,
    data: Box<[u8]>,
}

/// Same-controller output links and fixed parameters are bound after the
/// program loads. Each row contains destination, source and width. A zero
/// source denotes a literal. The two high size bits select a plain copy,
/// integer bounds, or text capacities measured in code units or UTF-8 bytes.
/// For a wide integer the argument selects signed (0) or unsigned (1)
/// comparison and two little-endian bounds follow.
#[derive(Clone)]
pub struct PortBindings {
    rows: Vec<Binding>,
    end: u32,
}

impl PortBindings {
    pub fn read(packet: &[u8]) -> Option<Self> {
        let (&4, mut data) = packet.split_first()? else {
            return None;
        };
        let mut end = 0;
        let mut rows = Vec::new();
        while !data.is_empty() {
            let (header, rest) = data.split_first_chunk::<12>()?;
            let [dst, src, format] = header
                .as_chunks::<4>()
                .0
                .first_chunk::<3>()?
                .map(u32::from_le_bytes);
            let kind = format >> 30;
            let size = format & 0x3fff_ffff;
            let (arg, rest) = if kind == 0 {
                (0, rest)
            } else {
                let (word, tail) = rest.split_first_chunk::<4>()?;
                (u32::from_le_bytes(*word), tail)
            };
            if dst < 8 || (1..8).contains(&src) || size == 0 {
                return None;
            }
            let (wide, rest) = if kind == 1 && size == 8 {
                if src == 0 || arg > 1 {
                    return None;
                }
                let (bounds, rest) = rest.split_first_chunk::<16>()?;
                let [lo, hi] = bounds
                    .as_chunks::<8>()
                    .0
                    .first_chunk::<2>()?
                    .map(u64::from_le_bytes);
                let ordered = if arg == 1 {
                    lo <= hi
                } else {
                    (lo as i64) <= hi as i64
                };
                if !ordered {
                    return None;
                }
                (Some([lo, hi]), rest)
            } else {
                (None, rest)
            };
            if kind >= 2 {
                if src == 0 || size > 65535 || !(1..=65535).contains(&arg) {
                    return None;
                }
                end = end
                    .max(src.checked_add(2 + 2 * size)?)
                    .max(dst.checked_add(2 + 2 * arg)?);
            } else {
                if kind == 1 && wide.is_none() && (size != 2 || arg as i16 > (arg >> 16) as i16) {
                    return None;
                }
                end = end.max(src.max(dst).checked_add(size)?);
            }
            if end > 64 * 1024 * 1024 {
                return None;
            }
            let (value, tail) = rest.split_at_checked(if src == 0 { size as usize } else { 0 })?;
            rows.push(Binding {
                kind,
                arg,
                wide,
                dst,
                src,
                size,
                data: value.into(),
            });
            data = tail;
        }
        Some(Self { rows, end })
    }

    /// Desktop binds once and borrows the live arena on each release.
    pub fn apply(&self, arena: &mut [u8]) -> Result<u32, &'static str> {
        if self.end as usize > arena.len() {
            return Err("PLC binding outside controller memory");
        }
        for (index, row) in self.rows.iter().enumerate() {
            let dst = row.dst as usize;
            let src = row.src as usize;
            let size = row.size as usize;
            if row.kind >= 2 {
                let n = u16::from_le_bytes([arena[src], arena[src + 1]]) as usize;
                if n > size {
                    return Err("Invalid PLC text length");
                }
                let mut units = n.min(row.arg as usize);
                if row.kind == 3 {
                    let mut left = row.arg as usize;
                    units = 0;
                    let chars = arena[src + 2..src + 2 + 2 * n]
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .copied()
                        .map(u16::from_le_bytes);
                    for c in char::decode_utf16(chars) {
                        let c = c.unwrap_or(char::REPLACEMENT_CHARACTER);
                        let Some(next) = left.checked_sub(c.len_utf8()) else {
                            break;
                        };
                        units += c.len_utf16();
                        left = next;
                    }
                }
                arena.copy_within(src + 2..src + 2 + 2 * units, dst + 2);
                arena[dst..dst + 2].copy_from_slice(&(units as u16).to_le_bytes());
                continue;
            }
            if let Some([lo, hi]) = row.wide {
                let bits = u64::from_le_bytes(arena[src..src + 8].try_into().unwrap());
                let within = if row.arg == 1 {
                    (lo..=hi).contains(&bits)
                } else {
                    (lo as i64..=hi as i64).contains(&(bits as i64))
                };
                if !within {
                    return Ok(index as u32 + 1);
                }
            } else if row.kind == 1 {
                let raw = if src == 0 {
                    &row.data[..]
                } else {
                    &arena[src..src + 2]
                };
                let v = i16::from_le_bytes([raw[0], raw[1]]);
                if !(row.arg as i16..=(row.arg >> 16) as i16).contains(&v) {
                    return Ok(index as u32 + 1);
                }
            }
            if src != 0 {
                arena.copy_within(src..src + size, dst);
            } else {
                arena[dst..dst + size].copy_from_slice(&row.data);
            }
        }
        Ok(0)
    }

    /// Browser bindings use the existing program memory directly.
    pub(super) fn write(&self, out: &mut Vec<u8>) {
        let mut part = Part::default();
        for (index, row) in self.rows.iter().enumerate() {
            if row.kind >= 2 {
                super::text_emit::bind_text(
                    &mut part,
                    row.src,
                    row.size,
                    row.dst,
                    row.arg,
                    row.kind == 3,
                );
                continue;
            }
            if row.kind == 1 {
                let code = &mut part.code;
                if let Some([lo, hi]) = row.wide {
                    compare_wide(code, row.src, lo, false, row.arg == 1);
                    compare_wide(code, row.src, hi, true, row.arg == 1);
                } else {
                    for (bound, op) in [(row.arg as i16, 0x48), ((row.arg >> 16) as i16, 0x4a)] {
                        if row.src == 0 {
                            constant(code, i16::from_le_bytes([row.data[0], row.data[1]]) as u32);
                        } else {
                            constant(code, row.src);
                            code.extend([0x2e, 0, 0]);
                        }
                        constant(code, bound as u32);
                        code.push(op);
                    }
                }
                // Report the offending row only on a fault. Its destination
                // still has the original value and source location.
                code.extend([0x72, 4, 0x40]);
                literal(code, 0, &(index as u32 + 1).to_le_bytes());
                code.extend([0, 11]);
            }
            if row.src != 0 {
                copy(&mut part.code, row.dst, row.src, row.size);
            } else {
                literal(&mut part.code, row.dst, &row.data);
            }
        }
        Module {
            types: vec![ENTRY, PART],
            imports: vec![],
            parts: vec![part],
        }
        .write(out);
    }
}

// Binary selection keeps both nesting and the number of tests logarithmic.
fn select(code: &mut Vec<u8>, first: u32, tasks: &[Vec<u8>]) {
    match tasks {
        [] => {}
        [only] => code.extend(only),
        _ => {
            let mid = tasks.len() / 2;
            let pivot = first + mid as u32;
            code.extend([0x20, 2]);
            constant(code, pivot);
            code.extend([0x49, 0x04, 0x40]); // task < pivot
            select(code, first, &tasks[..mid]);
            code.push(0x05);
            select(code, pivot, &tasks[mid..]);
            code.push(0x0b);
        }
    }
}

impl Image {
    /// Return a task entry for configurations that need dispatch. The table
    /// holds block definitions, then main and the additional program bodies.
    /// A single unconditional scan can use the program entry directly.
    pub fn task_module(&self) -> Option<Vec<u8>> {
        let schedule = self.schedule.as_ref()?;
        if let [p] = schedule.instances.as_slice()
            && p.entry == 0
            && p.base == self.base
            && p.task == Some(0)
            && schedule.tasks.len() == 1
            && schedule.tasks[0].trigger.is_none()
            && p.blocks.is_empty()
            && p.connections.is_empty()
        {
            return None;
        }
        let step = schedule.tasks.len();
        let count = step + usize::from(schedule.instances.iter().any(|p| p.task.is_none()));
        let mut tasks = vec![vec![]; count];
        let first = self.blocks.len();
        for instance in &schedule.instances {
            let code = &mut tasks[instance.task.unwrap_or(step)];
            for wire in instance
                .connections
                .iter()
                .filter(|w| !w.alias && !w.output)
            {
                transfer(code, wire);
            }
            call(code, first + instance.entry, instance.base);
            for wire in instance.connections.iter().filter(|w| !w.alias && w.output) {
                transfer(code, wire);
            }
        }
        // Independently scheduled blocks see all program writes on this release.
        for instance in &schedule.instances {
            for block in &instance.blocks {
                call(&mut tasks[block.task], first + block.entry, instance.base);
            }
        }
        let mut part = Part::default();
        part.code.extend([0x20, 2]);
        constant(&mut part.code, count as u32);
        part.code.extend([0x4f, 0x04, 0x40, 0, 0x0b]); // reject an invalid task index
        select(&mut part.code, 0, &tasks);
        let module = Module {
            types: vec![ENTRY, PART],
            imports: vec![],
            parts: vec![part],
        };
        let mut bytes = Vec::new();
        module.write(&mut bytes);
        Some(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::PortBindings;

    #[test]
    fn local_links_use_exact_wide_bounds_before_storing() {
        for (unsigned, lo, hi) in [(0u32, (-4_i64) as u64, 2), (1, 2, u64::MAX - 1)] {
            let mut packet = vec![4];
            for word in [16u32, 8, 0x4000_0008, unsigned] {
                packet.extend(word.to_le_bytes());
            }
            packet.extend(lo.to_le_bytes());
            packet.extend(hi.to_le_bytes());
            let links = PortBindings::read(&packet).unwrap();
            let mut arena = [0; 24];
            for n in [lo, hi] {
                arena[8..16].copy_from_slice(&n.to_le_bytes());
                assert_eq!(links.apply(&mut arena), Ok(0));
                assert_eq!(arena[16..], n.to_le_bytes());
            }
            for n in [lo - 1, hi + 1] {
                arena[8..16].copy_from_slice(&n.to_le_bytes());
                assert_eq!(links.apply(&mut arena), Ok(1));
                assert_eq!(arena[16..], hi.to_le_bytes());
            }
            packet[17..].rotate_left(8);
            assert!(PortBindings::read(&packet).is_none());
            packet.pop();
            assert!(PortBindings::read(&packet).is_none());
        }
    }

    #[test]
    fn local_bindings_keep_full_width_and_validate_before_copying() {
        let mut packet = vec![4];
        for (dst, src, n) in [(16u32, 8u32, 8u32), (24, 0, 6)] {
            for value in [dst, src, n] {
                packet.extend(value.to_le_bytes());
            }
        }
        packet.extend([2, 0, 65, 0, 66, 0]);
        let links = PortBindings::read(&packet).unwrap();
        let mut arena = [0; 32];
        arena[8..16].copy_from_slice(&(u64::MAX - 1).to_le_bytes());
        assert!(links.apply(&mut arena[..29]).is_err());
        assert_eq!(&arena[16..], &[0; 16]);
        links.apply(&mut arena).unwrap();
        assert_eq!(&arena[16..24], &arena[8..16]);
        assert_eq!(&arena[24..30], &[2, 0, 65, 0, 66, 0]);
        packet.pop();
        assert!(PortBindings::read(&packet).is_none());
        packet[1..5].fill(255);
        assert!(PortBindings::read(&packet).is_none());
    }
}
