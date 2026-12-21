//! Contextual expression rules for the general checker. Each host fetches
//! these once. Even a rejected operation specifies which diagnostic applies.
use crate::rules::{self, Op, Scalar, Scalar::*, TYPES};

// The low byte gives the result type. A typed operand must belong to the
// operator's family. A still-untyped literal tree may cross that boundary.
const LEFT_LITERAL: u32 = 1 << 8;
const RIGHT_LITERAL: u32 = 1 << 9;
const BITWISE: u32 = 1 << 10;
const CALENDAR: u32 = 1 << 12;
const DURATION: u32 = 2 << 12;
const TEXT: u32 = 3 << 12;
const MIXED_BOOL: u32 = 4 << 12;
const ARITH_BOOL: u32 = 5 << 12;
const MOD_REAL: u32 = 6 << 12;

fn calendar(t: Scalar) -> bool {
    matches!(t, Date | Tod | Dt | Ldate | Ltod | Ldt)
}

fn text(t: Scalar) -> bool {
    matches!(t, String | Wstring | Ustring | Char | Wchar | Uchar)
}

fn context(t: Scalar) -> u32 {
    let bits = match t {
        Sint | Usint | Byte => 8,
        Int | Uint | Word => 16,
        Dint | Udint | Dword => 32,
        Lint | Ulint | Lword | Ltime | Ldate | Ltod | Ldt => 64,
        _ => 0,
    };
    u32::from(t.number() || t.bits())
        | (u32::from(t == Lreal) << 1)
        | (u32::from(matches!(t, Char | Wchar | Uchar)) << 2)
        | (u32::from(t.bits() || matches!(t, Usint | Uint | Udint | Ulint)) << 3)
        | (bits << 8)
}

fn unary(not: bool, t: Scalar) -> u32 {
    if calendar(t) {
        return CALENDAR;
    }
    if t == Bool {
        return if not { Bool as u32 } else { ARITH_BOOL };
    }
    let needs_literal = t.bits() != not;
    t as u32 | if needs_literal { LEFT_LITERAL } else { 0 }
}

fn binary(op: Op, left: Scalar, right: Scalar) -> u32 {
    if let Some(ty) = rules::binary(op, left, right) {
        return ty as u32;
    }
    if calendar(left) || calendar(right) {
        return CALENDAR;
    }
    if matches!(left, Time | Ltime) || matches!(right, Time | Ltime) {
        return DURATION;
    }
    if text(left) || text(right) {
        return TEXT;
    }
    let logical = op == Op::Logical;
    if left == Bool || right == Bool {
        return if logical { MIXED_BOOL } else { ARITH_BOOL };
    }
    let mut rule = if logical { BITWISE } else { 0 };
    if left.bits() != logical {
        rule |= LEFT_LITERAL;
    }
    if right.bits() != logical {
        rule |= RIGHT_LITERAL;
    }
    if op == Op::Mod && (matches!(left, Real | Lreal) || matches!(right, Real | Lreal)) {
        return rule | MOD_REAL;
    }
    let result = if left.rank() >= right.rank() {
        left
    } else {
        right
    };
    rule | result as u32
}

/// The second word gives the storage type of an enumeration operand. Its
/// identity remains on the declaration and expression for CASE and assignment.
pub(crate) fn plan(packet: &[u32]) -> Vec<u32> {
    use Op::*;
    if !packet.is_empty() {
        return Vec::new();
    }
    let width = TYPES.len();
    let mut table = Vec::with_capacity(12 + 3 * width + 7 * width * width);
    // Untyped literals take the first fitting width. The two largest
    // magnitudes share the same low word and stay exact in the host.
    table.extend([
        width as u32,
        Int as u32,
        Real as u32,
        Int as u32,
        i16::MAX as u32,
        Dint as u32,
        i32::MAX as u32,
        Dword as u32,
        u32::MAX,
        Lint as u32,
        (i64::MAX >> 32) as u32,
        Ulint as u32,
    ]);
    table.extend(TYPES.map(context));
    for not in [false, true] {
        table.extend(TYPES.map(|t| unary(not, t)));
    }
    for op in [Compare, Logical, Add, Sub, Mul, Div, Mod] {
        for left in TYPES {
            table.extend(TYPES.map(|right| binary(op, left, right)));
        }
    }
    table
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contextual_literals_and_diagnostic_precedence() {
        assert_eq!(unary(true, Int), LEFT_LITERAL | Int as u32);
        assert_eq!(
            binary(Op::Logical, Lword, Int),
            BITWISE | RIGHT_LITERAL | Lword as u32
        );
        assert_eq!(binary(Op::Add, Dword, Lint), LEFT_LITERAL | Lint as u32);
        assert_eq!(binary(Op::Mod, Real, Word), RIGHT_LITERAL | MOD_REAL);
        assert_eq!(binary(Op::Logical, Bool, Word), MIXED_BOOL);
        assert_eq!(binary(Op::Add, String, Time), DURATION);
        assert_eq!(binary(Op::Compare, Time, Date), CALENDAR);
        assert_eq!(binary(Op::Sub, Ldt, Ldt), Ltime as u32);
    }

    #[test]
    fn every_concrete_result_agrees_with_the_scalar_compiler() {
        use Op::*;
        for op in [Compare, Logical, Add, Sub, Mul, Div, Mod] {
            for left in TYPES {
                for right in TYPES {
                    let rule = binary(op, left, right);
                    let concrete = (rule < 256).then_some(rule);
                    assert_eq!(concrete, rules::binary(op, left, right).map(|ty| ty as u32));
                }
            }
        }
    }
}
