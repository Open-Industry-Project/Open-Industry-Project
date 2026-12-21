//! Scalar operators after contextual literal conversion.
use Scalar::*;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Scalar {
    Bool,
    Sint,
    Int,
    Dint,
    Lint,
    Usint,
    Uint,
    Udint,
    Ulint,
    Byte,
    Word,
    Dword,
    Lword,
    Real,
    Lreal,
    Time,
    Date,
    Tod,
    Dt,
    Ltime,
    Ldate,
    Ltod,
    Ldt,
    String,
    Wstring,
    Ustring,
    Char,
    Wchar,
    Uchar,
}

// Wire order is SCALAR_TYPES in types.ts. The conformance test checks every pair.
pub(crate) const TYPES: [Scalar; 29] = [
    Bool, Sint, Int, Dint, Lint, Usint, Uint, Udint, Ulint, Byte, Word, Dword, Lword, Real, Lreal,
    Time, Date, Tod, Dt, Ltime, Ldate, Ltod, Ldt, String, Wstring, Ustring, Char, Wchar, Uchar,
];

impl Scalar {
    /// These values may exceed the exact range of a numeric part signal.
    pub fn is_wide_integer(self) -> bool {
        matches!(self, Lint | Ulint | Lword | Ltime | Ldate | Ltod | Ldt)
    }

    pub(crate) fn bits(self) -> bool {
        matches!(self, Byte | Word | Dword | Lword)
    }

    pub(crate) fn number(self) -> bool {
        matches!(
            self,
            Sint | Int | Dint | Lint | Usint | Uint | Udint | Ulint | Real | Lreal
        )
    }

    pub(crate) fn real(self) -> bool {
        matches!(self, Real | Lreal)
    }

    fn family(self) -> Option<u8> {
        match self {
            Sint | Int | Dint | Lint => Some(1),
            Usint | Uint | Udint | Ulint => Some(2),
            Byte | Word | Dword | Lword => Some(3),
            _ => None,
        }
    }

    pub(crate) fn rank(self) -> u8 {
        match self {
            Sint => 1,
            Usint => 2,
            Byte => 3,
            Int => 4,
            Uint => 5,
            Word => 6,
            Dint => 7,
            Udint => 8,
            Dword => 9,
            Lint => 10,
            Ulint => 11,
            Lword => 12,
            Real => 13,
            Lreal => 14,
            _ => 0,
        }
    }

    pub(crate) fn assignable(self, target: Scalar) -> bool {
        self == target
            || matches!(
                (self, target),
                (String, Wstring) | (Char, Wchar | String) | (Wchar, Wstring) | (Uchar, Ustring)
            )
            || (self.family().is_some()
                && self.family() == target.family()
                && self.rank() < target.rank())
            || (target.real() && (self.family().is_some() || self == Real))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Op {
    Compare,
    Logical,
    Add,
    Sub,
    Mul,
    Div,
    Mod,
}

pub(crate) fn binary(op: Op, a: Scalar, b: Scalar) -> Option<Scalar> {
    use Op::*;
    if op == Compare {
        let plain = |t: Scalar| t == Bool || t.bits() || t.number();
        return (a == b || (plain(a) && plain(b))).then_some(Bool);
    }
    if op == Logical && a == Bool && b == Bool {
        return Some(Bool);
    }
    if (op == Logical && a.bits() && b.bits()) || (op != Logical && a.number() && b.number()) {
        if op == Mod && (a.real() || b.real()) {
            return None;
        }
        return Some(if a.rank() >= b.rank() { a } else { b });
    }
    match (op, a, b) {
        (Add | Sub, Time | Tod | Dt, Time) | (Add | Sub, Ltime | Ltod | Ldt, Ltime) => Some(a),
        (Sub, Date | Tod | Dt, _) if a == b => Some(Time),
        (Sub, Ldate | Ltod | Ldt, _) if a == b => Some(Ltime),
        (Mul | Div, Time | Ltime, _) if b.number() => Some(a),
        (Mul, _, Time | Ltime) if a.number() => Some(b),
        _ => None,
    }
}
