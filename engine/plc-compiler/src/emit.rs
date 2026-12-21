//! A packet is one checked POU. Scalar packets carry postfix expressions with
//! resolved addresses. Other bodies carry lowered instructions, import names,
//! signatures and statement boundaries. Both use the same scan entry and module writer.

#[path = "instructions.rs"]
mod instructions;
#[path = "task_emit.rs"]
mod task_emit;
pub use task_emit::PortBindings;
#[path = "long_time_emit.rs"]
mod long_time_emit;
#[path = "loop_emit.rs"]
mod loop_emit;
#[path = "numeric_emit.rs"]
mod numeric_emit;
#[path = "scalar_lower.rs"]
mod scalar_lower;
#[path = "standard_blocks.rs"]
mod standard_blocks;
#[path = "standard_math.rs"]
mod standard_math;
#[path = "sync_emit.rs"]
mod sync_emit;
#[path = "temporaries.rs"]
mod temporaries;
#[path = "text_emit.rs"]
mod text_emit;

const I32: u8 = 0x7f;
const I64: u8 = 0x7e;
const F64: u8 = 0x7c;
const PART_LIMIT: usize = 6000;
const ENTRY: &[u8] = &[0x60, 3, I32, F64, I32, 0];
const PART: &[u8] = &[0x60, 3, I32, F64, I32, 1, I32];

struct Packet<'a>(&'a [u8]);

impl<'a> Packet<'a> {
    fn byte(&mut self) -> Option<u8> {
        let (&first, rest) = self.0.split_first()?;
        self.0 = rest;
        Some(first)
    }

    fn uint(&mut self) -> Option<usize> {
        let mut value = 0;
        for shift in (0..32).step_by(7) {
            let byte = self.byte()?;
            if shift == 28 && byte > 15 {
                return None;
            }
            value |= usize::from(byte & 127) << shift;
            if byte < 128 {
                return Some(value);
            }
        }
        None
    }

    fn bytes(&mut self) -> Option<&'a [u8]> {
        let len = self.uint()?;
        let (data, rest) = self.0.split_at_checked(len)?;
        self.0 = rest;
        Some(data)
    }

    fn number(&mut self) -> Option<f64> {
        let (data, rest) = self.0.split_at_checked(8)?;
        self.0 = rest;
        Some(f64::from_le_bytes(data.try_into().ok()?))
    }
}

pub(crate) fn uint(out: &mut Vec<u8>, mut n: usize) {
    while n >= 128 {
        out.push((n as u8) | 128);
        n >>= 7;
    }
    out.push(n as u8);
}

fn int(out: &mut Vec<u8>, mut n: i64) {
    loop {
        let part = (n & 127) as u8;
        n >>= 7;
        if (n == 0 && part < 64) || (n == -1 && part >= 64) {
            out.push(part);
            break;
        }
        out.push(part | 128);
    }
}

fn bytes(out: &mut Vec<u8>, data: &[u8]) {
    uint(out, data.len());
    out.extend(data);
}

fn section(out: &mut Vec<u8>, id: u8, data: &[u8]) {
    out.push(id);
    bytes(out, data);
}

#[derive(Default)]
struct Module<'a> {
    types: Vec<&'a [u8]>,
    imports: Vec<(&'a [u8], usize)>,
    parts: Vec<Part>,
}

impl<'a> Module<'a> {
    fn lowered(packet: &mut Packet<'a>) -> Option<Self> {
        let mut module = Self::default();
        for _ in 0..packet.uint()? {
            module.types.push(packet.bytes()?);
        }
        if !module.types.starts_with(&[ENTRY, PART]) {
            return None;
        }
        for _ in 0..packet.uint()? {
            let name = packet.bytes()?;
            let ty = packet.uint()?;
            if ty >= module.types.len() {
                return None;
            }
            module.imports.push((name, ty));
        }
        module.parts = instructions::lower(packet.bytes()?)?;
        packet.0.is_empty().then_some(module)
    }

    fn write(&self, out: &mut Vec<u8>) {
        self.write_body(out, false)
    }

    fn write_body(&self, out: &mut Vec<u8>, reset_copy_budget: bool) {
        out.extend(b"\0asm\x01\0\0\0");
        let mut section_data = Vec::new();
        let data = &mut section_data;
        uint(data, self.types.len());
        for signature in &self.types {
            data.extend(*signature);
        }
        section(out, 1, data);

        data.clear();
        uint(data, self.imports.len() + 3);
        data.extend(b"\x01e\x03mem\x02\x00\x01");
        data.extend(b"\x01e\x03tbl\x01\x70\x00\x00");
        data.extend(b"\x01e\x03clk\x03\x7c\x01");
        for &(name, ty) in &self.imports {
            data.extend(b"\x01e");
            bytes(data, name);
            data.push(0);
            uint(data, ty);
        }
        section(out, 2, data);

        data.clear();
        uint(data, self.parts.len() + 1);
        data.push(0);
        data.resize(data.len() + self.parts.len(), 1);
        section(out, 3, data);

        data.clear();
        data.extend(b"\x01\x04body\x00");
        uint(data, self.imports.len());
        section(out, 7, data);

        data.clear();
        uint(data, self.parts.len() + 1);
        // Read the global clock once. A RETURN in any part ends the whole scan.
        let mut function = vec![0, 0x23, 0, 0x21, 1];
        // Each program owns the fault guard across its parts and nested calls.
        // A successful early RETURN must also leave an empty guard for replay.
        const CLEAR_GUARD: [u8; 7] = [0x41, 0, 0x42, 0, 0x37, 3, 0];
        if reset_copy_budget {
            function.extend(CLEAR_GUARD);
            function.extend([0x02, 0x40]);
        }
        for i in 0..self.parts.len() {
            function.extend([0x20, 0, 0x20, 1, 0x20, 2, 0x10]);
            uint(&mut function, self.imports.len() + 1 + i);
            if reset_copy_budget {
                function.extend([0x0d, 0]);
            } else {
                function.extend([0x04, 0x40, 0x0f, 0x0b]);
            }
        }
        if reset_copy_budget {
            function.push(0x0b);
            function.extend(CLEAR_GUARD);
        }
        function.push(0x0b);
        bytes(data, &function);
        for part in &self.parts {
            function.clear();
            let runs = || part.locals.chunk_by(|a, b| a == b);
            uint(&mut function, runs().count());
            for run in runs() {
                uint(&mut function, run.len());
                function.push(run[0]);
            }
            function.extend_from_slice(&part.code);
            function.extend([0x41, 0, 0x0b]);
            bytes(data, &function);
        }
        section(out, 10, data);
    }
}

// Scalar packet tags and storage kinds are shared with emitRust.ts.
const BOOL: u8 = 1;
const SINT: u8 = 2;
const USINT: u8 = 3;
const INT: u8 = 4;
const UINT: u8 = 5;
const DINT: u8 = 6;
const UDINT: u8 = 7;
const REAL: u8 = 8;
const LREAL: u8 = 9;
const LINT: u8 = 10;
const ULINT: u8 = 11;

const STATEMENT: u8 = 0;
pub(crate) const STORE: u8 = 1;
pub(crate) const LOAD: u8 = 2;
pub(crate) const INTEGER: u8 = 3;
const FLOAT: u8 = 4;
pub(crate) const NOT: u8 = 5;
pub(crate) const IF: u8 = 6;
const ELSE: u8 = 7;
const END_IF: u8 = 8;
pub(crate) const RETURN: u8 = 9;
const AND: u8 = 10;
const XOR: u8 = 12;
const EQ: u8 = 13;
const GE: u8 = 18;
const ADD: u8 = 19;
const REAL_DIV: u8 = 22;
const INT_DIV: u8 = 23;
const MOD: u8 = 24;
const TO_REAL: u8 = 25;
pub(crate) const NEG: u8 = 26;
pub(crate) const CALL_BLOCK: u8 = 28;
pub(crate) const CALL_STANDARD: u8 = 29;
// The arena is bounded to 64 MiB. The top bit distinguishes an absolute
// address from a byte offset relative to the current instance.
pub(crate) const GLOBAL_INSTANCE: u32 = 1 << 31;
pub(crate) const CALL_BUILTIN: u8 = 30;
pub(crate) const FOR: u8 = 31;
pub(crate) const WHILE: u8 = 32;
pub(crate) const REPEAT: u8 = 33;
pub(crate) const EXIT: u8 = 34;
pub(crate) const CONTINUE: u8 = 35;
const WIDEN: u8 = 36;
const LOOP_TEST: u8 = 37;
const LOOP_END: u8 = 38;
pub(crate) const DIV_AT: u8 = 39;
pub(crate) const REM_AT: u8 = 40;
const DIV_CALL: u8 = 41;
const CONVERT_VALUE: u8 = 42;
const MULTIPLEX: u8 = 43;
const COMPARE_CHAIN: u8 = 44;
const MATH_CALL: u8 = 45;
const FOR_STEP: u8 = 46;
pub(crate) const EXACT: u8 = 47;
const LONG_OP: u8 = 48;
const LONG_CMP: u8 = 49;
const LONG_SHIFT: u8 = 50;
const LOW_BITS: u8 = 51;
pub(crate) const SOURCE_BODY: u8 = 3;
// An indirect scalar can select any byte of its checked reference. Apply
// the displacement after dereferencing, never to the stored pointer.
pub(crate) const INDIRECT: u8 = 3;
pub(crate) const INDIRECT_LAST: u8 = INDIRECT + 7;
pub(crate) const INDEXED: u8 = INDIRECT_LAST + 1;
pub(crate) const BIND_ADDRESS: u8 = 76;
pub(crate) const CLEAR_ADDRESS: u8 = 77;
pub(crate) const SYNC: u8 = 90;
pub(crate) const AXIS_CALL: u8 = 91;
const AXIS_ADDRESS: u8 = 92;
const FORMAT_REAL: u8 = 93;
const FORMAT_TIME: u8 = 94;
pub(crate) const PARSE_TIME: u8 = 95;
// Source packet only. Run a nested statement list before reading its result.
pub(crate) const EVAL: u8 = 108;
pub(crate) const INDEX_VALUE: u8 = 109;
pub(crate) const BULK_COPY: u8 = 110;
pub(crate) const COMPOSE_TIME: u8 = 96;
pub(crate) const TEXT_STORE: u8 = 64;
pub(crate) const TEXT_VALUE: u8 = 65;
pub(crate) const TEXT_FORMAT: u8 = 70;
const CALENDAR_VALUE: u8 = 66;
pub(crate) const SOURCE_FAULT: u8 = 67;
pub(crate) const LONG_TIME: u8 = 78;
const TIME_DIV: u8 = 68;
const NUMERIC_UNARY: u8 = 69;

#[derive(Default)]
struct Part {
    locals: Vec<u8>,
    code: Vec<u8>,
}

impl Part {
    // Scalar scratch slots are live only through one store or block call.
    fn scratch(&mut self, ty: u8, index: usize) -> usize {
        let mut n = index;
        for (i, &local) in self.locals.iter().enumerate() {
            if local == ty {
                if n == 0 {
                    return i + 3;
                }
                n -= 1;
            }
        }
        self.locals.extend(std::iter::repeat_n(ty, n + 1));
        self.locals.len() + 2
    }

    fn instance_address(&mut self, offset: usize) {
        if offset & GLOBAL_INSTANCE as usize != 0 {
            self.code.push(0x41);
            int(
                &mut self.code,
                (offset & !(GLOBAL_INSTANCE as usize)) as i64,
            );
            return;
        }
        self.code.extend([0x20, 0]);
        if offset != 0 {
            self.code.push(0x41);
            int(&mut self.code, offset as i32 as i64);
            self.code.push(0x6a);
        }
    }

    fn indexed_address(&mut self, off: usize, packet: &mut Packet) -> Option<()> {
        // The checked zero-based index fits i32. Both displacements
        // include the base selector for a global or an instance.
        self.instance_address(off);
        self.instance_address(packet.uint()?);
        self.code.extend([0x29, 3, 0, 0xa7]); // i64.load, i32.wrap_i64
        let stride = packet.uint()?;
        if stride != 1 {
            self.code.push(0x41);
            int(&mut self.code, stride as i64);
            self.code.push(0x6c);
        }
        self.code.push(0x6a);
        Some(())
    }

    // A store evaluates the entire expression before taking the destination
    // address. Its scratch local is free again by the next statement.
    fn place(&mut self, packet: &mut Packet, store: bool) -> Option<()> {
        let ty = packet.byte()?;
        let base = packet.byte()?;
        let mut off = packet.uint()?;
        let (load_op, store_op, align) = match ty {
            BOOL | USINT => (0x2d, 0x3a, 0),
            SINT => (0x2c, 0x3a, 0),
            INT => (0x2e, 0x3b, 1),
            UINT => (0x2f, 0x3b, 1),
            DINT | UDINT => (0x28, 0x36, 2),
            REAL => (0x2a, 0x38, 2),
            LREAL => (0x2b, 0x39, 3),
            LINT | ULINT => (0x29, 0x37, 3),
            _ => return None,
        };
        let mut local = 0;
        if store {
            let kind = match ty {
                LINT | ULINT => I64,
                REAL | LREAL => F64,
                _ => I32,
            };
            local = self.scratch(kind, 0) as u8;
            self.code.extend([0x21, local]);
        }
        match base {
            INDEXED => {
                self.indexed_address(off, packet)?;
                off = 0;
            }
            INDIRECT..=INDIRECT_LAST => {
                self.code.extend([0x20, 0, 0x28, 2]);
                uint(&mut self.code, off);
                off = usize::from(base - INDIRECT);
            }
            0 | 2 => self.code.extend([0x20, base]),
            1 => {
                self.code.push(0x41);
                int(&mut self.code, off as i32 as i64);
                off = 0;
            }
            _ => return None,
        }
        if store {
            self.code.extend([0x20, local]);
            if ty == REAL {
                self.code.push(0xb6);
            }
        }
        self.code
            .extend([if store { store_op } else { load_op }, align]);
        uint(&mut self.code, off);
        if !store && ty == REAL {
            self.code.push(0xbb);
        }
        Some(())
    }

    fn narrow(&mut self, ty: u8) -> Option<()> {
        match ty {
            BOOL | DINT | UDINT | LREAL | LINT | ULINT => {}
            REAL => self.code.extend([0xb6, 0xbb]),
            SINT => self.code.push(0xc0),
            INT => self.code.push(0xc1),
            USINT | UINT => {
                self.code.push(0x41);
                int(&mut self.code, if ty == USINT { 255 } else { 65535 });
                self.code.push(0x71);
            }
            _ => return None,
        }
        Some(())
    }

    // Integer DIV and MOD with a known nonzero divisor. Widen to i64 so
    // (-2^31) / (-1) wraps to the destination width instead of trapping.
    fn divide(&mut self, packet: &mut Packet, modulo: bool) -> Option<()> {
        let ty = packet.byte()?;
        let unsigned = packet.byte()? != 0;
        let divisor = packet.number()? as i64;
        if divisor == 0 {
            return None;
        }
        self.code.extend([if unsigned { 0xad } else { 0xac }, 0x42]);
        int(&mut self.code, divisor);
        self.code.push(if modulo { 0x81 } else { 0x7f });
        match ty {
            SINT => self.code.push(0xc2),
            INT => self.code.push(0xc3),
            DINT => self.code.push(0xc4),
            USINT | UINT | UDINT => {
                self.code.push(0x42);
                int(
                    &mut self.code,
                    match ty {
                        USINT => 255,
                        UINT => 65535,
                        _ => 0xffffffff,
                    },
                );
                self.code.push(0x83);
            }
            _ => return None,
        }
        self.code.push(0xa7);
        Some(())
    }
}

fn reapply(out: &mut Vec<u8>, hold: Option<[u32; 3]>) {
    if let Some([slot, _, _]) = hold {
        out.push(0x41);
        int(out, i64::from(slot));
        out.extend([0x11, 2, 0]);
    }
}

fn scalar(
    packet: &mut Packet,
    module: &mut Module<'static>,
    hold: Option<[u32; 3]>,
) -> Option<(Vec<Part>, bool)> {
    if hold.is_some() {
        module.types.extend_from_slice(&[
            &[0x60, 0, 0],
            &[0x60, 2, I32, F64, 1, F64],
            &[0x60, 2, I32, I64, 1, I64],
        ]);
    }
    let mut parts = Vec::new();
    let mut part = Part::default();
    let mut depth = 0usize;
    let mut loops = Vec::new();
    let mut may_copy = false;
    while !packet.0.is_empty() {
        let tag = packet.byte()?;
        match tag {
            // Only split at the start of a top-level statement. Large functions
            // are expensive to optimise in the browser.
            STATEMENT if depth == 0 && loops.is_empty() => {
                if part.code.len() > PART_LIMIT {
                    parts.push(std::mem::take(&mut part));
                }
            }
            SYNC => sync_emit::emit(&mut part, packet)?,
            AXIS_ADDRESS => part.instance_address(packet.uint()?),
            AXIS_CALL => {
                let name = b"blk_AXIS_KERNEL";
                let index = module
                    .imports
                    .iter()
                    .position(|entry| entry.0 == name)
                    .unwrap_or_else(|| {
                        let ty = module.types.len();
                        module.types.push(&[
                            0x60, 12, I32, I32, F64, F64, F64, F64, I32, I32, F64, F64, F64, F64, 0,
                        ]);
                        module.imports.push((name, ty));
                        module.imports.len() - 1
                    });
                // Every call samples the same clock, including calls inside a block.
                part.code.extend([0x23, 0, 0x10]);
                uint(&mut part.code, index);
            }
            STORE | LOAD => part.place(packet, tag == STORE)?,
            BULK_COPY => {
                may_copy = true;
                let dst = packet.uint()?;
                let src = packet.uint()?;
                let bytes = packet.uint()?;
                let slot = u16::try_from(packet.uint()?).ok()?;
                loop_emit::charge_copy(&mut part, bytes, slot, packet.uint()?)?;
                part.instance_address(dst);
                part.instance_address(src);
                part.code.push(0x41);
                int(&mut part.code, bytes as i64);
                part.code.extend([0xfc, 10, 0, 0]);
            }
            BIND_ADDRESS | CLEAR_ADDRESS => {
                let destination = packet.uint()?;
                part.code.extend([0x20, 0]);
                if tag == CLEAR_ADDRESS {
                    part.code.extend([0x41, 0]);
                } else {
                    let base = packet.byte()?;
                    let source = packet.uint()?;
                    match base {
                        0 => part.instance_address(source),
                        1 => part.instance_address(source | GLOBAL_INSTANCE as usize),
                        INDEXED => part.indexed_address(source, packet)?,
                        INDIRECT => {
                            part.code.extend([0x20, 0, 0x28, 2]);
                            uint(&mut part.code, source);
                        }
                        _ => return None,
                    }
                }
                part.code.extend([0x36, 2]);
                uint(&mut part.code, destination);
            }
            TEXT_STORE | TEXT_VALUE => text_emit::emit(tag, &mut part, packet)?,
            FORMAT_REAL | FORMAT_TIME => {
                text_emit::format_number(module, &mut part, packet, tag == FORMAT_TIME)?
            }
            PARSE_TIME => text_emit::parse_time(module, &mut part, packet)?,
            COMPOSE_TIME => long_time_emit::compose(module, &mut part, packet)?,
            NUMERIC_UNARY => numeric_emit::operation(&mut part, packet)?,
            INTEGER => {
                part.code.push(0x41);
                int(&mut part.code, packet.number()? as i64 as i32 as i64);
            }
            FLOAT => {
                part.code.push(0x44);
                part.code.extend(packet.number()?.to_le_bytes());
            }
            EXACT => {
                let (raw, tail) = packet.0.split_at_checked(8)?;
                packet.0 = tail;
                part.code.push(0x42);
                int(&mut part.code, i64::from_le_bytes(raw.try_into().ok()?));
            }
            LONG_OP | LONG_CMP | LONG_SHIFT | LOW_BITS => {
                numeric_emit::wide(tag, packet, &mut part)?;
            }
            NOT => {
                let ty = packet.byte()?;
                if ty == BOOL {
                    part.code.push(0x45);
                } else {
                    part.code.extend([0x41, 0x7f, 0x73]);
                    part.narrow(ty)?;
                }
            }
            IF => {
                part.code.extend([0x04, 0x40]);
                depth += 1;
            }
            ELSE if depth > 0 => part.code.push(0x05),
            END_IF if depth > 0 => {
                depth -= 1;
                part.code.push(0x0b);
            }
            TIME_DIV => {
                // TIME is stored in f64 milliseconds but division faults
                // on zero and truncates towards zero like integer division.
                let fault = packet.byte()?;
                let slot = u16::try_from(packet.uint()?).ok()?;
                let delta = packet.uint()?;
                let right = part.scratch(F64, 0);
                let out = &mut part.code;
                out.push(0x22);
                uint(out, right);
                out.push(0x44);
                out.extend(0f64.to_le_bytes());
                out.extend([0x61, 0x04, 0x40]);
                loop_emit::fault(out, fault, slot, delta);
                out.extend([0x0b, 0x20]);
                uint(out, right);
                out.extend([0xa3, 0x9d]);
            }
            SOURCE_FAULT => {
                let fault = packet.byte()?;
                let slot = u16::try_from(packet.uint()?).ok()?;
                let delta = packet.uint()?;
                if matches!(fault, 36 | 37 | 40 | 41) {
                    // A wide range store stages its value and the fault
                    // location in private fields adjacent to each other.
                    let offset = packet.uint()?;
                    part.instance_address(offset);
                    part.code.push(0x41);
                    int(&mut part.code, delta as i64);
                    part.code.extend([0x36, 2, 8, 0x41, 0, 0x41]);
                    int(
                        &mut part.code,
                        0x57500000 | (i64::from(fault) << 16) | i64::from(slot),
                    );
                    part.code.extend([0x36, 2, 0, 0x41, 0]);
                    part.instance_address(offset);
                    part.code.extend([0x36, 2, 4, 0]);
                } else if matches!(fault, 13 | 14) {
                    // Pack the offending INT above the relative source offset.
                    let local = part.scratch(I32, 0);
                    let out = &mut part.code;
                    out.push(0x21);
                    uint(out, local);
                    out.extend([0x41, 0, 0x41]);
                    int(out, 0x57500000 | (i64::from(fault) << 16) | i64::from(slot));
                    out.extend([0x36, 2, 0, 0x41, 0, 0x20]);
                    uint(out, local);
                    out.extend([0x41, 16, 0x74, 0x41]);
                    int(out, delta as i64);
                    out.extend([0x72, 0x36, 2, 4, 0]);
                } else {
                    loop_emit::fault(&mut part.code, fault, slot, delta);
                }
            }
            RETURN => part.code.extend([0x41, 1, 0x0f]),
            CALL_BLOCK => {
                may_copy = true;
                // A direct block inherits the caller's task index.
                let offset = packet.uint()?;
                let slot = packet.uint()?;
                part.instance_address(offset);
                part.code.extend([0x20, 1, 0x20, 2, 0x41]);
                int(&mut part.code, slot as i32 as i64);
                part.code.extend([0x11, 0, 0]);
            }
            CALL_STANDARD => standard_blocks::source(
                &mut part,
                packet.uint()?,
                packet.uint()?,
                packet.byte()?,
                hold,
                packet,
            )?,
            CALENDAR_VALUE => scalar_lower::calendar_value(&mut part, packet)?,
            LONG_TIME => long_time_emit::operation(&mut part, packet)?,
            CALL_BUILTIN => scalar_lower::builtin(&mut part, packet.byte()?, packet.byte()?)?,
            DIV_AT..=COMPARE_CHAIN => numeric_emit::emit(tag, packet, &mut part)?,
            MATH_CALL => {
                let import = numeric_emit::math(module, packet.byte()?)?;
                part.code.push(0x10);
                uint(&mut part.code, import);
                part.narrow(packet.byte()?)?;
            }
            WIDEN => part
                .code
                .push(if packet.byte()? == 0 { 0xac } else { 0xad }),
            FOR..=CONTINUE | LOOP_TEST | LOOP_END | FOR_STEP => {
                loop_emit::emit(tag, packet, &mut part, &mut loops, depth, hold)?
            }
            AND..=XOR => {
                part.code.push(0x71 + (tag - AND));
                part.narrow(packet.byte()?)?;
            }
            EQ..=GE => {
                let index = (tag - EQ) as usize;
                let ops = match packet.byte()? {
                    DINT => [0x46, 0x47, 0x48, 0x4a, 0x4c, 0x4e],
                    UDINT => [0x46, 0x47, 0x49, 0x4b, 0x4d, 0x4f],
                    LREAL => [0x61, 0x62, 0x63, 0x64, 0x65, 0x66],
                    _ => return None,
                };
                part.code.push(ops[index]);
            }
            ADD..=REAL_DIV => {
                let ty = packet.byte()?;
                let op = if ty >= REAL { 0xa0 } else { 0x6a };
                if tag == REAL_DIV && ty < REAL {
                    return None;
                }
                part.code.push(op + (tag - ADD));
                part.narrow(ty)?;
            }
            INT_DIV | MOD => part.divide(packet, tag == MOD)?,
            TO_REAL => {
                let op = packet.byte()?;
                if op > 3 {
                    return None;
                }
                part.code.push(0xb7 + op);
            }
            NEG => {
                let ty = packet.byte()?;
                if ty < REAL {
                    part.code.extend([0x41, 0x7f, 0x6c]);
                } else {
                    part.code.push(0x9a);
                }
                part.narrow(ty)?;
            }
            _ => return None,
        }
        if matches!(
            tag,
            STORE | BULK_COPY | TEXT_STORE | CALL_STANDARD | CALL_BLOCK
        ) {
            reapply(&mut part.code, hold);
        }
    }
    parts.push(part);
    (depth == 0 && loops.is_empty()).then_some((parts, may_copy))
}

/// Internal compiler input. Invalid packets return no module.
pub fn emit(input: &[u8], out: &mut Vec<u8>) {
    emit_with_hold(input, out, None, false)
}

pub(crate) fn emit_with_hold(
    input: &[u8],
    out: &mut Vec<u8>,
    hold: Option<[u32; 3]>,
    reset_copy_budget: bool,
) {
    out.clear();
    match input.split_first() {
        Some((&4, _)) => {
            if let Some(bindings) = PortBindings::read(input) {
                bindings.write(out);
            }
        }
        Some((&(2 | SOURCE_BODY), rest)) => {
            if let Some(packet) = scalar_lower::lower_tree(rest, input[0] == SOURCE_BODY) {
                emit_with_hold(&packet, out, hold, reset_copy_budget);
            }
        }
        Some((&0, rest)) => {
            if let Some(module) = Module::lowered(&mut Packet(rest)) {
                module.write(out);
            }
        }
        Some((&1, rest)) => {
            let mut module = Module {
                types: vec![ENTRY, PART],
                ..Default::default()
            };
            if let Some((parts, may_copy)) = scalar(&mut Packet(rest), &mut module, hold) {
                module.parts = parts;
                module.write_body(out, reset_copy_budget && may_copy);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scalar_and_lowered_store_use_the_same_abi() {
        let mut scalar = vec![1, STATEMENT, INTEGER];
        scalar.extend(42f64.to_le_bytes());
        scalar.extend([STORE, DINT, 0, 8]);
        let mut lowered = vec![0, 2];
        bytes(&mut lowered, ENTRY);
        bytes(&mut lowered, PART);
        lowered.push(0);
        bytes(
            &mut lowered,
            &[
                0xf2, 0xf4, I32, 0x41, 42, 0x21, 0xd0, 3, 0x20, 0xd0, 0, 0x20, 0xd0, 3, 0x36, 2, 8,
                0xf3,
            ],
        );
        let mut a = vec![];
        let mut b = vec![];
        emit(&scalar, &mut a);
        emit(&lowered, &mut b);
        assert!(a.starts_with(b"\0asm"));
        assert_eq!(a, b);
    }

    #[test]
    fn reject_truncated_packets_without_returning_stale_code() {
        for input in [
            &[0, 0x81][..],
            &[1, IF],
            &[1, LOAD, INT, 2],
            &[1, INTEGER, 0],
        ] {
            let mut out = vec![1];
            emit(input, &mut out);
            assert!(out.is_empty());
        }
    }
}
