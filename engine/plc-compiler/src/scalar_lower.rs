//! Lower a checked scalar tree. A rejected tree needs the general emitter
//! for conversions, traps or imports. Nothing is published until the whole
//! body has been read.
use super::*;
use crate::check::literals::integer_fits;
use crate::rules::{Scalar, TYPES};
use crate::source_body::{builtin as function, calendar};

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Boolean,
    Signed,
    Unsigned,
    Float,
    Long,
    ULong,
}

impl Kind {
    fn wide(self) -> bool {
        matches!(self, Self::Long | Self::ULong)
    }
}

fn integer64(t: Scalar) -> bool {
    matches!(t, Scalar::Lint | Scalar::Ulint | Scalar::Lword)
        || crate::source_body::long_calendar::long(t)
}

fn storage(t: Scalar) -> Option<u8> {
    use Scalar::*;
    Some(match t {
        Bool => BOOL,
        Sint => SINT,
        Usint | Byte => USINT,
        Int => INT,
        Uint | Word => UINT,
        Dint => DINT,
        Udint | Dword => UDINT,
        Real => REAL,
        Lreal | Time | Date | Tod | Dt => LREAL,
        Lint | Ltime | Ldate | Ltod | Ldt => LINT,
        Ulint | Lword => ULINT,
        _ => return None,
    })
}

fn kind(t: u8) -> Kind {
    match t {
        BOOL => Kind::Boolean,
        UDINT => Kind::Unsigned,
        REAL | LREAL => Kind::Float,
        LINT => Kind::Long,
        ULINT => Kind::ULong,
        _ => Kind::Signed,
    }
}

fn convert(out: &mut Vec<u8>, source: Kind) {
    if source != Kind::Float {
        let cast = match source {
            Kind::Unsigned => 1,
            Kind::Long => 2,
            Kind::ULong => 3,
            _ => 0,
        };
        out.extend([TO_REAL, cast]);
    }
}

fn number(out: &mut Vec<u8>, n: f64, dest: Option<Scalar>) -> Option<Kind> {
    let negative_zero = n.to_bits() == (-0.0f64).to_bits();
    let integer = n.fract() == 0.0 && !negative_zero;
    let mut float = false;
    if let Some(t) = dest {
        // Literal stores must already be canonical. The general lowering
        // preserves a conversion that changes the stored value.
        if negative_zero {
            return None;
        }
        match t {
            Scalar::Real if f64::from(n as f32) != n => return None,
            Scalar::Real
            | Scalar::Lreal
            | Scalar::Time
            | Scalar::Date
            | Scalar::Tod
            | Scalar::Dt => float = true,
            _ if !integer || !integer_fits(n as i128, t) => return None,
            _ => {}
        }
    }
    let result = if !float && integer && (i32::MIN as f64..=u32::MAX as f64).contains(&n) {
        if n > i32::MAX as f64 {
            Kind::Unsigned
        } else {
            Kind::Signed
        }
    } else {
        Kind::Float
    };
    out.push(if result == Kind::Float {
        FLOAT
    } else {
        INTEGER
    });
    out.extend(n.to_le_bytes());
    Some(result)
}

// Input uses one numeric node for all widths and a separate Boolean node.
const BOOLEAN_LITERAL: u8 = 27;

/// Arithmetic arguments are exact in f64 for every supported integer
/// width. Reduce to the result width only after the final operation.
pub(super) fn builtin(part: &mut Part, op: u8, ty: u8) -> Option<()> {
    use function::*;
    match op {
        MIN => part.code.push(0xa4),
        MAX => part.code.push(0xa5),
        ABS => part.code.push(0x99),
        SQRT => part.code.push(0x9f),
        MOVE => {}
        SEL => {
            // All three arguments have finished, even for nested calls.
            // Stack order is gate, IN0, IN1. Select IN1 on a true gate.
            let kind = if ty >= REAL { F64 } else { I32 };
            let y = part.scratch(kind, 0) as u8;
            let x = part.scratch(kind, 1) as u8;
            let gate = part.scratch(I32, 2) as u8;
            part.code.extend([
                0x21, y, 0x21, x, 0x21, gate, 0x20, y, 0x20, x, 0x20, gate, 0x1b,
            ]);
            return Some(());
        }
        _ => return numeric_emit::builtin(part, op, ty),
    }
    if ty < REAL {
        // i64.trunc_sat_f64_s followed by i32.wrap_i64 keeps ABS(INT_MIN)
        // and positive unsigned results exact before narrowing.
        part.code.extend([0xfc, 6, 0xa7]);
    }
    part.narrow(ty)
}

pub(super) fn calendar_value(part: &mut Part, input: &mut Packet<'_>) -> Option<()> {
    use calendar::*;
    let op = input.byte()?;
    let temp = part.scratch(F64, 0);
    let out = &mut part.code;
    let get = |out: &mut Vec<u8>| {
        out.push(0x20);
        uint(out, temp);
    };
    out.push(0x21);
    uint(out, temp);
    match op {
        DATE_PART | TOD_PART => {
            if op == TOD_PART {
                get(out);
            }
            get(out);
            out.push(0x44);
            out.extend(DAY.to_le_bytes());
            out.extend([0xa3, 0x9c, 0x44]); // floor(ms / day)
            out.extend(DAY.to_le_bytes());
            out.push(0xa2);
            if op == TOD_PART {
                out.push(0xa1);
            }
        }
        CHECK_TOD | CHECK_DT | CHECK_RTC => {
            let slot = u16::try_from(input.uint()?).ok()?;
            let delta = input.uint()?;
            let tod = op == CHECK_TOD;
            // The clock reports a runtime error. Calendar operators report a source error.
            let kind = match op {
                CHECK_TOD => 7,
                CHECK_RTC => 18,
                _ => 9,
            };
            // A NaN fails the lower bound as well.
            for (limit, cmp, fault) in [
                (0., 0x66, kind),
                (
                    if tod { DAY } else { LAST },
                    if tod { 0x63 } else { 0x65 },
                    kind + 1,
                ),
            ] {
                get(out);
                out.push(0x44);
                out.extend(limit.to_le_bytes());
                out.extend([cmp, 0x45, 0x04, 0x40]);
                loop_emit::fault(out, fault, slot, delta);
                out.push(0x0b);
            }
            get(out);
        }
        _ => return None,
    }
    Some(())
}

struct Tree<'a> {
    input: Packet<'a>,
    code: Vec<u8>,
    // Host-supplied trees keep byte identity with the source-aware emitter.
    direct: bool,
}

impl<'a> Tree<'a> {
    fn widen(&mut self, k: Kind) -> Option<()> {
        if k.wide() {
            return Some(());
        }
        if !matches!(k, Kind::Signed | Kind::Unsigned) {
            return None;
        }
        self.code.extend([WIDEN, u8::from(k == Kind::Unsigned)]);
        Some(())
    }

    fn divide(
        &mut self,
        depth: usize,
        tag: u8,
        ty: u8,
        left: Kind,
        position: (usize, usize),
    ) -> Option<()> {
        let (slot, delta) = position;
        self.widen(left)?;
        let right = self.expr(depth + 1, None)?;
        self.widen(right)?;
        self.code.extend([tag, ty]);
        uint(&mut self.code, slot);
        uint(&mut self.code, delta);
        Some(())
    }

    fn time_division(&mut self, fault: u8, (slot, delta): (usize, usize)) {
        self.code.extend([TIME_DIV, fault]);
        uint(&mut self.code, slot);
        uint(&mut self.code, delta);
    }

    fn unary(&mut self, depth: usize, op: u8, ty: u8) -> Option<()> {
        use function::*;
        let arg = self.expr(depth + 1, None)?;
        match op {
            PACK | UNPACK | VALID_BCD => self.widen(arg)?,
            WEEKDAY | VALID if arg == Kind::Float => {}
            CONVERT | ROUND | TRUNC if ty >= LINT => {
                if arg == Kind::Boolean {
                    self.code.extend([WIDEN, 0]);
                    return Some(());
                }
                if arg != Kind::Float {
                    return self.widen(arg);
                }
            }
            _ => return None,
        }
        self.code.extend([NUMERIC_UNARY, op, ty]);
        Some(())
    }

    fn function(&mut self, depth: usize, result: Scalar) -> Option<()> {
        use function::*;
        let ty = storage(result)?;
        let op = self.input.byte()?;
        let count = self.input.byte()?;
        match op {
            VALID..=WEEKDAY if self.direct && count == 1 => return self.unary(depth, op, ty),
            calendar::CHECK_TOD..=calendar::TOD_PART
                if self.direct && count == 1 && ty == LREAL =>
            {
                let position = if op <= calendar::CHECK_DT {
                    Some((self.input.uint()?, self.input.uint()?))
                } else {
                    None
                };
                if self.expr(depth + 1, None)? != Kind::Float {
                    return None;
                }
                self.code.extend([CALENDAR_VALUE, op]);
                if let Some((slot, delta)) = position {
                    uint(&mut self.code, slot);
                    uint(&mut self.code, delta);
                }
                return Some(());
            }
            MATH..=EXPT if count == 1 + u8::from(op == EXPT) && ty >= REAL => {
                for _ in 0..count {
                    let value = self.expr(depth + 1, None)?;
                    convert(&mut self.code, value);
                }
                self.code.extend([MATH_CALL, op, ty]);
                return Some(());
            }
            CONVERT | ROUND | TRUNC if count == 1 => {
                let arg = self.expr(depth + 1, None)?;
                if arg.wide() && ty < REAL {
                    self.code.extend([LOW_BITS, ty]);
                    return Some(());
                }
                if ty >= REAL {
                    convert(&mut self.code, arg);
                }
                let mode = if arg != Kind::Float {
                    0
                } else if self.direct && result == Scalar::Time && op == ROUND {
                    3
                } else if op == ROUND {
                    2
                } else {
                    1
                };
                self.code.extend([CONVERT_VALUE, ty, mode]);
                return Some(());
            }
            SHL..=ROR if count == 2 => {
                self.expr(depth + 1, None)?;
                let n = self.expr(depth + 1, None)?;
                if n.wide() {
                    return None;
                }
                let op = if n == Kind::Unsigned && matches!(op, SHL | SHR) {
                    op | numeric_emit::UNSIGNED_COUNT
                } else {
                    op
                };
                self.code.extend([CALL_BUILTIN, op, ty]);
                return Some(());
            }
            FROM_BCD | TO_BCD if count == 1 => {
                let arg = self.expr(depth + 1, None)?;
                if arg.wide() {
                    return None;
                }
                if op == TO_BCD && arg == Kind::Signed {
                    self.code.extend([CALL_BUILTIN, POSITIVE, DINT]);
                }
                self.code.extend([CALL_BUILTIN, op, ty]);
                return Some(());
            }
            MUX if (2..=64).contains(&count) => {
                if self.expr(depth + 1, None)?.wide() {
                    return None;
                }
                for _ in 1..count {
                    let value = self.expr(depth + 1, None)?;
                    if ty < REAL && value != kind(ty) {
                        return None;
                    }
                    convert(&mut self.code, value);
                }
                self.code.extend([MULTIPLEX, ty, count - 1]);
                return Some(());
            }
            EQUAL..=AT_LEAST if count >= 2 => {
                let mut bools = None;
                let mut args = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    let start = self.code.len();
                    let value = self.expr(depth + 1, None)?;
                    let b = value == Kind::Boolean;
                    if bools.replace(b).is_some_and(|first| first != b) {
                        return None;
                    }
                    args.push((value, self.code.split_off(start)));
                }
                let exact = args.iter().any(|(k, _)| k.wide())
                    && !args.iter().any(|(k, _)| *k == Kind::Float);
                if exact {
                    let mut flags = Vec::with_capacity(args.len());
                    for (value, code) in args {
                        self.code.extend(code);
                        self.widen(value)?;
                        flags.push(u8::from(matches!(value, Kind::Unsigned | Kind::ULong)));
                    }
                    self.code.extend([NUMERIC_UNARY, op, ty, count]);
                    self.code.extend(flags);
                    return Some(());
                }
                for (value, code) in args {
                    self.code.extend(code);
                    convert(&mut self.code, value);
                }
                self.code.extend([COMPARE_CHAIN, ty, op - EQUAL, count]);
                return Some(());
            }
            SUM..=DIV if count >= 2 => {
                let pos = if op == DIV {
                    Some((self.input.uint()?, self.input.uint()?))
                } else {
                    None
                };
                for i in 0..count {
                    let value = self.expr(depth + 1, None)?;
                    if ty >= REAL {
                        convert(&mut self.code, value);
                    } else if let Some(at) = pos {
                        return self.divide(depth, DIV_CALL, ty, value, at);
                    }
                    if i > 0 && result == Scalar::Time && op == DIV {
                        self.time_division(6, pos?);
                    } else if i > 0 {
                        self.code.extend([ADD + (op - SUM), ty]);
                    }
                }
                return Some(());
            }
            SEL if count == 3 => {
                if self.expr(depth + 1, None)? != Kind::Boolean {
                    return None;
                }
                for _ in 0..2 {
                    let value = self.expr(depth + 1, None)?;
                    if ty >= REAL {
                        convert(&mut self.code, value);
                    } else if value != kind(ty) {
                        return None;
                    }
                }
                self.code.extend([CALL_BUILTIN, SEL, ty]);
                return Some(());
            }
            MOVE if count == 1 && ty == BOOL => {
                return (self.expr(depth + 1, None)? == Kind::Boolean).then_some(());
            }
            MOVE | ABS | SQRT if count == 1 => {}
            MIN | MAX if count >= 2 => {}
            LIMIT if count == 3 => {}
            _ => return None,
        }
        for i in 0..count {
            let value = self.expr(depth + 1, None)?;
            convert(&mut self.code, value);
            if i > 0 || count == 1 {
                let step = match (op, i) {
                    (LIMIT, 1) => MAX,
                    (LIMIT, 2) => MIN,
                    _ => op,
                };
                let width = if i + 1 == count || (ty == REAL && op != LIMIT) {
                    ty
                } else {
                    LREAL
                };
                self.code.extend([CALL_BUILTIN, step, width]);
            }
        }
        Some(())
    }

    fn ty(&mut self) -> Option<Scalar> {
        let t = *TYPES.get(self.input.byte()? as usize)?;
        // Source-aware plans need their own range checks on calendar arithmetic.
        (self.direct || !matches!(t, Scalar::Date | Scalar::Tod | Scalar::Dt)).then_some(t)
    }

    fn long(&mut self, depth: usize, op: u8, ty: u8) -> Option<()> {
        use function::*;
        match op {
            TEXT_VALUE if self.direct => {
                self.code.push(TEXT_VALUE);
                bytes(&mut self.code, self.input.bytes()?);
            }
            EXACT => {
                self.code.push(EXACT);
                let (raw, tail) = self.input.0.split_at_checked(8)?;
                self.input.0 = tail;
                self.code.extend(raw);
            }
            INTEGER => {
                let n = self.input.number()?;
                if n.fract() != 0. || n.abs() > ((1u64 << 53) - 1) as f64 {
                    return None;
                }
                self.code.push(EXACT);
                self.code.extend((n as i64).to_le_bytes());
            }
            LOAD => {
                let address = self.memory_address()?;
                self.code.extend([LOAD, ty]);
                self.code.extend_from_slice(address);
            }
            AND..=XOR | ADD..=21 | NOT | NEG => {
                for _ in 0..if matches!(op, NOT | NEG) { 1 } else { 2 } {
                    let value = self.expr(depth + 1, None)?;
                    self.widen(value)?;
                }
                self.code.extend([LONG_OP, op]);
            }
            DIV_AT | REM_AT => {
                let pos = (self.input.uint()?, self.input.uint()?);
                let left = self.expr(depth + 1, None)?;
                self.divide(depth, op, ty, left, pos)?;
            }
            CALL_BUILTIN => {
                let op = self.input.byte()?;
                let n = self.input.byte()?;
                match op {
                    ABS if n == 1 => {
                        let k = self.expr(depth + 1, None)?;
                        self.widen(k)?;
                        if ty == LINT {
                            self.code.extend([NUMERIC_UNARY, ABS, ty]);
                        }
                    }
                    MIN | MAX | LIMIT if (op == LIMIT && n == 3) || (op != LIMIT && n >= 2) => {
                        for i in 0..n {
                            let k = self.expr(depth + 1, None)?;
                            self.widen(k)?;
                            if i != 0 {
                                let step = match (op, i) {
                                    (LIMIT, 1) => MAX,
                                    (LIMIT, 2) => MIN,
                                    _ => op,
                                };
                                self.code.extend([NUMERIC_UNARY, step, ty]);
                            }
                        }
                    }
                    SEL | MUX if (op == SEL && n == 3) || (op == MUX && (2..=64).contains(&n)) => {
                        let key = self.expr(depth + 1, None)?;
                        if op == MUX {
                            self.widen(key)?;
                        } else if key != Kind::Boolean {
                            return None;
                        }
                        for _ in 1..n {
                            let k = self.expr(depth + 1, None)?;
                            self.widen(k)?;
                        }
                        self.code.extend([NUMERIC_UNARY, op, ty]);
                        if op == MUX {
                            self.code.push(n - 1);
                        }
                    }
                    CONVERT | ROUND | TRUNC | PACK | UNPACK if n == 1 => {
                        return self.unary(depth, op, ty);
                    }
                    MOVE if n == 1 => {
                        let arg = self.expr(depth + 1, None)?;
                        if arg == Kind::Boolean {
                            self.code.extend([WIDEN, 0]);
                        } else {
                            self.widen(arg)?;
                        }
                    }
                    SHL..=ROR if n == 2 => {
                        if !self.expr(depth + 1, None)?.wide() {
                            return None;
                        }
                        let by = self.expr(depth + 1, None)?;
                        self.widen(by)?;
                        self.code
                            .extend([LONG_SHIFT, op, u8::from(by == Kind::ULong)]);
                    }
                    SUM..=MUL if n >= 2 => {
                        for i in 0..n {
                            let arg = self.expr(depth + 1, None)?;
                            self.widen(arg)?;
                            if i > 0 {
                                self.code.extend([LONG_OP, ADD + (op - SUM)]);
                            }
                        }
                    }
                    DIV if n == 2 => {
                        let pos = (self.input.uint()?, self.input.uint()?);
                        let left = self.expr(depth + 1, None)?;
                        self.divide(depth, DIV_CALL, ty, left, pos)?;
                    }
                    _ => return None,
                }
            }
            _ => return None,
        }
        Some(())
    }

    fn compare(&mut self, op: u8, left: Kind, right: Kind, mid: usize) -> Option<()> {
        if self.direct
            && matches!(
                (left, right),
                (Kind::Unsigned, Kind::Signed) | (Kind::Signed, Kind::Unsigned)
            )
        {
            // Both 32-bit ranges fit exactly in LREAL. Comparing their
            // raw i32 values would change the ordering at the sign bit.
            let mut cast = Vec::new();
            convert(&mut cast, left);
            self.code.splice(mid..mid, cast);
            convert(&mut self.code, right);
            self.code.extend([op, LREAL]);
        } else if left.wide() || right.wide() {
            if left == Kind::Float || right == Kind::Float {
                let mut cast = Vec::new();
                convert(&mut cast, left);
                self.code.splice(mid..mid, cast);
                convert(&mut self.code, right);
                self.code.extend([op, LREAL]);
            } else {
                if !left.wide() {
                    self.code
                        .splice(mid..mid, [WIDEN, u8::from(left == Kind::Unsigned)]);
                }
                self.widen(right)?;
                let flags = u8::from(left == Kind::ULong) | (u8::from(right == Kind::ULong) << 1);
                self.code.extend([LONG_CMP, op, flags]);
            }
        } else {
            if left != right {
                return None;
            }
            let cmp = match left {
                Kind::Float => LREAL,
                Kind::Unsigned => UDINT,
                _ => DINT,
            };
            self.code.extend([op, cmp]);
        }
        Some(())
    }

    fn address(&mut self) -> Option<(u8, usize)> {
        let base = self.input.byte()?;
        (base <= 2 || (self.direct && (INDIRECT..=INDIRECT_LAST).contains(&base)))
            .then_some((base, self.input.uint()?))
    }

    fn memory_address(&mut self) -> Option<&'a [u8]> {
        let start = self.input.0;
        if self.direct && start.first() == Some(&INDEXED) {
            self.input.byte()?;
            self.input.uint()?; // first element
            self.input.uint()?; // normalized subscript
            self.input.uint()?; // stride
        } else {
            self.address()?;
        }
        Some(&start[..start.len() - self.input.0.len()])
    }

    // A selection returns the chosen operand. Widen before choosing so
    // that a negative DINT beside a UDINT keeps its sign in real math.
    fn operand(&mut self, depth: usize, real: bool) -> Option<Kind> {
        if real
            && self.direct
            && let [CALL_BUILTIN, t, function::SEL, 3, ..] = self.input.0
            && matches!(TYPES.get(*t as usize), Some(Scalar::Udint | Scalar::Dint))
        {
            if depth > 64 {
                return None;
            }
            self.input.0 = &self.input.0[2..];
            self.function(depth, Scalar::Lreal)?;
            return Some(Kind::Float);
        }
        self.expr(depth, None)
    }

    fn expr(&mut self, depth: usize, dest: Option<Scalar>) -> Option<Kind> {
        if depth > 64 {
            return None;
        }
        let op = self.input.byte()?;
        let t = self.ty()?;
        let ty = storage(t)?;
        if !self.direct && (ty >= LINT || dest.is_some_and(integer64)) {
            return None;
        }
        if op == crate::emit::INDEX_VALUE && self.direct && t == Scalar::Lint {
            let index = self.expr(depth + 1, None)?;
            self.widen(index)?;
            return Some(Kind::Long);
        }
        if op == crate::emit::EVAL && self.direct {
            self.list(depth + 1)?;
            return self.expr(depth + 1, dest);
        }
        if op == COMPOSE_TIME && self.direct {
            let tag = self.input.byte()?;
            let slot = self.input.uint()?;
            let delta = self.input.uint()?;
            if dest.is_some_and(|d| d != t)
                || crate::source_body::calendar::TEXT_TYPES.get(tag as usize) != Some(&t)
            {
                return None;
            }
            for _ in 0..7 {
                if self.expr(depth + 1, None)? != Kind::Signed {
                    return None;
                }
            }
            self.code.extend([COMPOSE_TIME, tag]);
            uint(&mut self.code, slot);
            uint(&mut self.code, delta);
            return Some(kind(ty));
        }
        if op == PARSE_TIME && self.direct {
            let bytes_in = self.input.bytes()?;
            let types = crate::source_body::calendar::TEXT_TYPES;
            if dest.is_some_and(|d| d != t) || types.get(*bytes_in.first()? as usize) != Some(&t) {
                return None;
            }
            self.code.push(PARSE_TIME);
            bytes(&mut self.code, bytes_in);
            return Some(kind(ty));
        }
        if op == LONG_TIME && self.direct {
            use crate::source_body::long_calendar::{DIFF, SCALE, SUM, TO_NS};
            if dest.is_some_and(|d| d != t) {
                return None;
            }
            let op = self.input.byte()?;
            let slot = self.input.uint()?;
            let at = self.input.uint()?;
            let payload = if op == SCALE {
                let (raw, tail) = self.input.0.split_at_checked(16)?;
                self.input.0 = tail;
                raw
            } else {
                &[]
            };
            let arg = self.expr(depth + 1, None)?;
            if op == TO_NS && arg != Kind::Float || op != TO_NS && arg != Kind::Long {
                return None;
            }
            if matches!(op, SUM | DIFF) && self.expr(depth + 1, None)? != Kind::Long {
                return None;
            }
            self.code.extend([LONG_TIME, t as u8, op]);
            uint(&mut self.code, slot);
            uint(&mut self.code, at);
            self.code.extend(payload);
            return Some(kind(ty));
        }
        if ty >= LINT {
            if dest.is_some_and(|want| !t.assignable(want)) {
                return None;
            }
            self.long(depth, op, ty)?;
            if matches!(dest, Some(Scalar::Real | Scalar::Lreal)) {
                convert(&mut self.code, kind(ty));
                return Some(Kind::Float);
            }
            return Some(kind(ty));
        }
        if op == INTEGER {
            let n = self.input.number()?;
            if let Some(want) = dest
                && integer64(want)
            {
                if n.fract() != 0.
                    || n.abs() > ((1u64 << 53) - 1) as f64
                    || !integer_fits(n as i128, want)
                {
                    return None;
                }
                self.code.push(EXACT);
                self.code.extend((n as i64).to_le_bytes());
                return Some(kind(storage(want)?));
            }
            if (t == Scalar::Time || self.direct && ty >= REAL) && dest.is_none() {
                self.code.push(FLOAT);
                self.code.extend(n.to_le_bytes());
                return Some(Kind::Float);
            }
            if self.direct
                && n.to_bits() == (-0.0f64).to_bits()
                && matches!(dest, Some(Scalar::Real | Scalar::Lreal))
            {
                self.code.push(FLOAT);
                self.code.extend(n.to_le_bytes());
                return Some(Kind::Float);
            }
            let value = number(&mut self.code, n, dest)?;
            // Direct expressions have a checked width even when the value
            // fits in i32. Keep it for comparisons against unsigned loads.
            if self.direct && dest.is_none() && ty == UDINT {
                return (value != Kind::Float && n >= 0.).then_some(Kind::Unsigned);
            }
            return Some(value);
        }
        if dest.is_some_and(|want| !t.assignable(want) || (!self.direct && t != want)) {
            return None;
        }
        let finish = |out: &mut Vec<u8>| -> Option<Kind> {
            if let Some(want) = dest
                && integer64(want)
            {
                out.extend([WIDEN, u8::from(ty == UDINT)]);
                return Some(kind(storage(want)?));
            }
            if let Some(want) = dest
                && storage(want)? >= REAL
                && ty < REAL
            {
                convert(out, kind(ty));
                return Some(Kind::Float);
            }
            Some(kind(ty))
        };
        let position = if matches!(op, DIV_AT | REM_AT) {
            Some((self.input.uint()?, self.input.uint()?))
        } else {
            None
        };
        let op = match op {
            DIV_AT => REAL_DIV,
            REM_AT => MOD,
            _ => op,
        };
        match op {
            TEXT_VALUE
                if self.direct
                    && matches!(ty, BOOL | INT | DINT | LREAL | USINT | UINT | UDINT) =>
            {
                self.code.push(TEXT_VALUE);
                bytes(&mut self.code, self.input.bytes()?);
            }
            SYNC if self.direct && ty == BOOL => {
                sync_emit::lower(&mut self.input, &mut self.code, true)?
            }
            CALL_BUILTIN => self.function(depth, t)?,
            LOAD => {
                let address = self.memory_address()?;
                self.code.extend([LOAD, ty]);
                self.code.extend_from_slice(address);
            }
            BOOLEAN_LITERAL if ty == BOOL => {
                let n = self.input.byte()?;
                if n > 1 {
                    return None;
                }
                self.code.push(INTEGER);
                self.code.extend(f64::from(n).to_le_bytes());
            }
            NOT | NEG => {
                let arg = self.expr(depth + 1, None)?;
                if op == NOT {
                    if arg == Kind::Float || ty >= REAL || (ty == BOOL && arg != Kind::Boolean) {
                        return None;
                    }
                } else if ty >= REAL {
                    convert(&mut self.code, arg);
                } else if !self.direct || !matches!(arg, Kind::Signed | Kind::Unsigned) {
                    return None;
                }
                self.code.extend([op, ty]);
            }
            AND..=REAL_DIV | MOD => {
                let left = self.operand(depth + 1, ty >= REAL)?;
                if matches!(op, REAL_DIV | MOD) && (SINT..=UDINT).contains(&ty) {
                    // A zero divisor can occur in an untaken branch. Keep
                    // the positioned fault in the executed instruction.
                    let rhs = self.input.0;
                    let constant = if self.input.byte()? == INTEGER {
                        self.ty()?;
                        Some(self.input.number()?)
                    } else {
                        None
                    };
                    if let Some(at) = position
                        && constant.is_none_or(|n| n == 0.)
                    {
                        self.input = Packet(rhs);
                        self.divide(depth, if op == MOD { REM_AT } else { DIV_AT }, ty, left, at)?;
                        return finish(&mut self.code);
                    }
                    if left == Kind::Float {
                        return None;
                    }
                    let n = constant?;
                    if n == 0.0 || n.fract() != 0.0 || n.abs() > ((1u64 << 53) - 1) as f64 {
                        return None;
                    }
                    self.code.extend([
                        if op == MOD { MOD } else { INT_DIV },
                        ty,
                        u8::from(left == Kind::Unsigned),
                    ]);
                    self.code.extend(n.to_le_bytes());
                    return finish(&mut self.code);
                }
                if matches!(op, REAL_DIV | MOD)
                    && t == Scalar::Time
                    && !(self.direct && op == REAL_DIV && position.is_some())
                {
                    return None;
                }
                if ty >= REAL {
                    convert(&mut self.code, left);
                }
                let mid = self.code.len();
                let right = self.operand(depth + 1, ty >= REAL)?;
                if (EQ..=GE).contains(&op) {
                    if ty != BOOL {
                        return None;
                    }
                    self.compare(op, left, right, mid)?;
                    return Some(Kind::Boolean);
                }
                match kind(ty) {
                    Kind::Float if (ADD..=REAL_DIV).contains(&op) => convert(&mut self.code, right),
                    Kind::Boolean
                        if op <= XOR && left == Kind::Boolean && right == Kind::Boolean => {}
                    Kind::Signed | Kind::Unsigned
                        if left != Kind::Float && right != Kind::Float => {}
                    _ => return None,
                }
                if t == Scalar::Time && op == REAL_DIV {
                    self.time_division(4, position?);
                } else {
                    self.code.extend([op, ty]);
                }
            }
            _ => return None,
        }
        finish(&mut self.code)
    }

    fn list(&mut self, depth: usize) -> Option<()> {
        if depth > 64 {
            return None;
        }
        for _ in 0..self.input.uint()? {
            if depth == 0 {
                self.code.push(STATEMENT);
            }
            match self.input.byte()? {
                EVAL if self.direct => self.list(depth + 1)?,
                SYNC if self.direct => sync_emit::lower(&mut self.input, &mut self.code, false)?,
                AXIS_CALL if self.direct => {
                    self.code.push(AXIS_ADDRESS);
                    uint(&mut self.code, self.input.uint()?);
                    for (_, ty) in crate::standard_records::AXIS_INPUTS {
                        let k = self.expr(depth + 1, Some(ty))?;
                        match ty {
                            Scalar::Lreal if k != Kind::Boolean => convert(&mut self.code, k),
                            Scalar::Bool if k == Kind::Boolean => (),
                            Scalar::Int if k == Kind::Signed => (),
                            _ => return None,
                        }
                    }
                    self.code.push(AXIS_CALL);
                }
                BIND_ADDRESS if self.direct => {
                    self.code.push(BIND_ADDRESS);
                    uint(&mut self.code, self.input.uint()?);
                    let address = self.memory_address()?;
                    self.code.extend(address);
                }
                CLEAR_ADDRESS if self.direct => {
                    self.code.push(CLEAR_ADDRESS);
                    uint(&mut self.code, self.input.uint()?);
                }
                BULK_COPY if self.direct => {
                    self.code.push(BULK_COPY);
                    for _ in 0..5 {
                        uint(&mut self.code, self.input.uint()?);
                    }
                }
                TEXT_FORMAT if self.direct => {
                    let target = self.input.bytes()?;
                    let k = self.expr(depth + 1, None)?;
                    if matches!(target.first(), Some(5..=7 | 20))
                        && matches!(k, Kind::Signed | Kind::Unsigned)
                    {
                        convert(&mut self.code, k);
                        if target.first() == Some(&20) {
                            self.code.push(FORMAT_TIME);
                            bytes(&mut self.code, &target[1..]);
                        } else {
                            self.code.push(TEXT_STORE);
                            bytes(&mut self.code, target);
                        }
                        continue;
                    }
                    if target.first() == Some(&20) {
                        if k != Kind::Float {
                            return None;
                        }
                        self.code.push(FORMAT_TIME);
                        bytes(&mut self.code, &target[1..]);
                        continue;
                    }
                    if matches!(target.first(), Some(16..=19)) {
                        if k != Kind::Long {
                            return None;
                        }
                        self.code.push(TEXT_STORE);
                        bytes(&mut self.code, target);
                        continue;
                    }
                    let op = match k {
                        Kind::Boolean => 10,
                        Kind::Signed | Kind::Long => 8,
                        Kind::Unsigned | Kind::ULong => 9,
                        Kind::Float => {
                            self.code.push(FORMAT_REAL);
                            bytes(&mut self.code, target);
                            continue;
                        }
                    };
                    if k != Kind::Boolean {
                        self.widen(k)?;
                    }
                    self.code.push(TEXT_STORE);
                    uint(&mut self.code, target.len() + 1);
                    self.code.push(op);
                    self.code.extend(target);
                }
                TEXT_STORE if self.direct => {
                    self.code.push(TEXT_STORE);
                    bytes(&mut self.code, self.input.bytes()?);
                }
                STORE => {
                    let t = self.ty()?;
                    let ty = storage(t)?;
                    let address = self.memory_address()?;
                    self.expr(depth + 1, Some(t))?;
                    self.code.extend([STORE, ty]);
                    self.code.extend_from_slice(address);
                }
                IF => {
                    let branches = self.input.uint()?;
                    if branches == 0 {
                        return None;
                    }
                    for _ in 0..branches {
                        if self.expr(depth + 1, None)? != Kind::Boolean {
                            return None;
                        }
                        self.code.push(IF);
                        self.list(depth + 1)?;
                        self.code.push(ELSE);
                    }
                    self.list(depth + 1)?;
                    self.code.extend(std::iter::repeat_n(END_IF, branches));
                }
                SOURCE_FAULT if self.direct => {
                    let fault = self.input.byte()?;
                    let slot = self.input.uint()?;
                    let delta = self.input.uint()?;
                    if matches!(fault, 13 | 14)
                        && (delta > 65535 || self.expr(depth + 1, None)? != Kind::Signed)
                    {
                        return None;
                    }
                    self.code.extend([SOURCE_FAULT, fault]);
                    uint(&mut self.code, slot);
                    uint(&mut self.code, delta);
                    if matches!(fault, 36 | 37 | 40 | 41) {
                        uint(&mut self.code, self.input.uint()?);
                    }
                }
                RETURN => self.code.push(RETURN),
                jump @ (EXIT | CONTINUE) => self.code.push(jump),
                tag @ (FOR | WHILE | REPEAT) => {
                    let slot = self.input.uint()?;
                    let delta = self.input.uint()?;
                    if tag == FOR {
                        let ty = storage(self.ty()?)?;
                        if !(SINT..=UDINT).contains(&ty) && ty < LINT {
                            return None;
                        }
                        let (base, offset) = self.address()?;
                        for i in 0..3 {
                            let arg = self.expr(depth + 1, None)?;
                            if arg.wide() && ty < LINT {
                                return None;
                            }
                            self.widen(arg)?;
                            if i == 1 {
                                self.code.push(FOR_STEP);
                                uint(&mut self.code, slot);
                                uint(&mut self.code, delta);
                            }
                        }
                        self.code.push(FOR);
                        uint(&mut self.code, slot);
                        uint(&mut self.code, delta);
                        self.code.extend([ty, base]);
                        uint(&mut self.code, offset);
                    } else {
                        self.code.push(tag);
                        uint(&mut self.code, slot);
                        uint(&mut self.code, delta);
                    }
                    if tag == WHILE {
                        if self.expr(depth + 1, None)? != Kind::Boolean {
                            return None;
                        }
                        self.code.push(LOOP_TEST);
                    }
                    self.list(depth + 1)?;
                    if tag == REPEAT {
                        self.code.push(LOOP_TEST);
                        if self.expr(depth + 1, None)? != Kind::Boolean {
                            return None;
                        }
                    }
                    self.code.push(LOOP_END);
                }
                CALL_BLOCK => {
                    self.code.push(CALL_BLOCK);
                    uint(&mut self.code, self.input.uint()?);
                    uint(&mut self.code, self.input.uint()?);
                }
                CALL_STANDARD => {
                    let offset = self.input.uint()?;
                    let kind = self.input.uint()?;
                    let given = self.input.byte()?;
                    if given >> crate::standard_records::edges(kind).len() != 0 {
                        return None;
                    }
                    for _ in 0..given.count_ones() {
                        if self.expr(depth + 1, Some(Scalar::Bool))? != Kind::Boolean {
                            return None;
                        }
                    }
                    self.code.push(CALL_STANDARD);
                    uint(&mut self.code, offset);
                    uint(&mut self.code, kind);
                    self.code.push(given);
                    if kind == crate::standard_records::RTC {
                        if !self.direct {
                            return None;
                        }
                        self.code.push(calendar::CHECK_RTC);
                        uint(&mut self.code, self.input.uint()?);
                        uint(&mut self.code, self.input.uint()?);
                    }
                }
                _ => return None,
            }
        }
        Some(())
    }
}

pub(super) fn lower_tree(input: &[u8], direct: bool) -> Option<Vec<u8>> {
    let mut tree = Tree {
        input: Packet(input),
        code: vec![1],
        direct,
    };
    tree.list(0)?;
    (tree.input.0.is_empty() && tree.code.len() > 1).then_some(tree.code)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lower(input: &[u8]) -> Option<Vec<u8>> {
        lower_tree(input, false)
    }

    #[test]
    fn standard_calls_reuse_scratch_slots_and_keep_duration_precision() {
        let t = Scalar::Time as u8;
        let mut tree = vec![15, STORE, t, 0, 40, INTEGER, t];
        tree.extend(12.125f64.to_le_bytes());
        for _ in 0..2 {
            for k in [0, 1, 2, 3, 7, 8, 9] {
                tree.extend([CALL_STANDARD, 0x80, 1, k]);
                if matches!(k, 0 | 1 | 9) {
                    tree.extend([1, BOOLEAN_LITERAL, Scalar::Bool as u8, 1]);
                } else {
                    tree.push(0);
                }
            }
        }
        let packet = lower(&tree).unwrap();
        assert_eq!(packet[2], FLOAT);
        assert_eq!(&packet[3..11], &12.125f64.to_le_bytes());
        let (parts, may_copy) =
            scalar(&mut Packet(&packet[1..]), &mut Module::default(), None).unwrap();
        assert!(!may_copy);
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].locals.len(), 6);
        assert!(lower(&tree[..tree.len() - 1]).is_none());
        assert!(lower(&[1, CALL_STANDARD, 0, 7, 1, BOOLEAN_LITERAL, 0, 1]).is_none());
        assert!(lower(&[1, CALL_STANDARD, 0, 0, 1, LOAD, Scalar::Dint as u8, 0, 0]).is_none());
    }

    #[test]
    fn direct_unsigned_comparisons_keep_the_literal_width() {
        let b = Scalar::Bool as u8;
        for ty in [Scalar::Udint as u8, Scalar::Dword as u8] {
            let mut tree = vec![1, STORE, b, 0, 8, EQ + 3, b, LOAD, ty, 0, 4, INTEGER, ty];
            tree.extend(2_147_483_647f64.to_le_bytes());
            assert!(lower_tree(&tree, false).is_none());
            let code = lower_tree(&tree, true).unwrap();
            assert!(code.windows(2).any(|p| p == [EQ + 3, UDINT]));
        }
    }

    #[test]
    fn canonical_store_and_literal_divisor() {
        let d = Scalar::Dint as u8;
        let mut code = vec![1, STORE, d, 0, 8, REAL_DIV, d, LOAD, d, 0, 8, INTEGER, d];
        code.extend(3f64.to_le_bytes());
        let lowered = lower(&code).unwrap();
        assert_eq!(lowered[6..9], [INT_DIV, DINT, 0]);
        for end in 0..code.len() {
            assert!(lower(&code[..end]).is_none());
        }
        code[13..].fill(0);
        assert!(lower(&code).is_none());
        let mut narrow = vec![1, STORE, Scalar::Sint as u8, 0, 0, INTEGER, d];
        narrow.extend(128f64.to_le_bytes());
        assert!(lower(&narrow).is_none());
    }
}
