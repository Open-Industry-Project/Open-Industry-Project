//! Standard function calls. The host owns names, literal nodes and diagnostics.
//! Signatures use the scalar indices of rules.rs and the groups in builtins.ts.
use crate::rules::{self, Op, Scalar, Scalar::*, TYPES};

const NONE: u32 = u32::MAX;

// Ordinary formal names are interned with the high bit set. For extensible
// inputs the lower half of the range encodes IN0, IN1, ... as 1, 2, ...
fn order(mode: u32, count: u32, names: &[u32]) -> Option<Vec<u32>> {
    let (formal, actual) = names.split_at_checked(count as usize)?;
    let mut slots = vec![0; if mode == 2 { 2 } else { formal.len() }];
    for (i, &name) in actual.iter().enumerate() {
        let target = if matches!(mode, 1 | 2) && name < 1 << 31 {
            if mode == 2 {
                name as usize
            } else {
                name.checked_sub(2)? as usize
            }
        } else {
            formal.iter().position(|&f| f == name)?
        };
        if target >= slots.len() {
            // Reject sparse requests before allocating any synthetic slots.
            if target >= actual.len() + 256 {
                return None;
            }
            slots.resize(target + 1, 0);
        }
        if slots[target] != 0 {
            return None;
        }
        slots[target] = i as u32 + 1;
    }
    if slots.len() > actual.len() + 256 || (mode == 3 && slots.len() != actual.len()) {
        return None;
    }
    Some(slots)
}

fn scalar(id: u32) -> Option<Scalar> {
    TYPES.get(id as usize).copied()
}

fn duration(t: Scalar) -> bool {
    matches!(t, Time | Ltime)
}
fn calendar(t: Scalar) -> bool {
    matches!(t, Date | Tod | Dt | Ldate | Ltod | Ldt)
}
fn long(t: Scalar) -> bool {
    matches!(t, Ltime | Ldate | Ltod | Ldt)
}
fn timed(t: Scalar) -> bool {
    duration(t) || calendar(t)
}
fn string(t: Scalar) -> bool {
    matches!(t, String | Wstring | Ustring)
}
fn character(t: Scalar) -> bool {
    matches!(t, Char | Wchar | Uchar)
}
fn text(t: Scalar) -> bool {
    string(t) || character(t)
}
fn real(t: Scalar) -> bool {
    matches!(t, Real | Lreal)
}
fn integer(t: Scalar) -> bool {
    t.bits() || (t.number() && !real(t))
}
fn rank(t: Scalar) -> u8 {
    match t {
        Time | Ltime => 15,
        Date | Ldate => 16,
        Tod | Ltod => 17,
        Dt | Ldt => 18,
        String | Char => 19,
        Wstring | Wchar => 20,
        Ustring | Uchar => 21,
        _ => t.rank(),
    }
}
fn wider(a: Scalar, b: Scalar) -> Scalar {
    if rank(a) >= rank(b) { a } else { b }
}

const MOVE: u32 = 1;
const ABS: u32 = 2;
const ORDERED: u32 = 3;
const LIMIT: u32 = 4;
const SEL: u32 = 5;
const MUX: u32 = 6;
const MATH: u32 = 7;
const EXPT: u32 = 8;
const TRUNC: u32 = 9;
const SHIFT: u32 = 10;
const FROM_BCD: u32 = 11;
const TO_BCD: u32 = 12;
const LEN: u32 = 13;
const CAPACITY: u32 = 14;
const FIND: u32 = 15;
const SIDE: u32 = 16;
const MID: u32 = 17;
const INSERT: u32 = 18;
const REPLACE: u32 = 19;
const CONCAT: u32 = 20;
const ADD: u32 = 21;
const SUB: u32 = 22;
const MUL: u32 = 23;
const DIV: u32 = 24;
const COMPARE: u32 = 25;
const BUILDER: u32 = 26;
const TIME_FN: u32 = 27;
const CONVERSION: u32 = 28;
const UNARY: u32 = 29;

fn defaults([group, a, b, _]: [u32; 4], args: &[u32]) -> Option<Vec<u32>> {
    let selector = matches!(group, SEL | MUX);
    let values = args
        .iter()
        .skip(usize::from(selector))
        .filter_map(|&id| scalar(id));
    let common = values.clone().reduce(wider);
    let first = scalar(*args.first()?);
    let has_time = values.clone().any(duration);
    let kind = values.clone().find(|&t| text(t));
    let mut out = Vec::with_capacity(args.len());
    for (i, &id) in args.iter().enumerate() {
        let ty = if id != NONE {
            scalar(id)?
        } else {
            match group {
                TIME_FN => scalar(if i == 0 { a } else { b }).unwrap_or(Int),
                BUILDER => Int,
                SEL if i == 0 => Bool,
                MUX if i == 0 => Int,
                SHIFT | EXPT if i == 0 => return None,
                SHIFT | EXPT => Int,
                SIDE | MID if i > 0 => Int,
                INSERT | REPLACE if i > 1 => Int,
                SIDE | MID | INSERT | REPLACE | FIND => kind?,
                MUL | DIV if has_time => Int,
                ADD | SUB if i == 0 && has_time => return None,
                ADD | SUB if matches!(first, Some(Tod | Dt | Ltod | Ldt)) => {
                    if group == SUB {
                        return None;
                    }
                    if long(first?) { Ltime } else { Time }
                }
                _ => common?,
            }
        };
        out.push(ty as u32);
    }
    Some(out)
}

fn select(types: &[Scalar], allow_bool: bool) -> Option<Scalar> {
    let first = *types.first()?;
    if !allow_bool && first == Bool {
        return None;
    }
    if types.iter().all(|&t| t == first) {
        return Some(first);
    }
    types
        .iter()
        .all(|t| t.number() || t.bits())
        .then(|| types.iter().copied().reduce(wider))
        .flatten()
}

fn arithmetic(group: u32, types: &[Scalar]) -> Option<Scalar> {
    let n = types.len();
    if !types.iter().copied().any(timed) {
        if (n < 2 || (matches!(group, SUB | DIV) && n != 2))
            || !types.iter().all(|t| t.number() || t.bits())
        {
            return None;
        }
        return types.iter().copied().reduce(wider);
    }
    if matches!(group, MUL | DIV) {
        let time = types.iter().copied().find(|&t| duration(t))?;
        if group == DIV && (n != 2 || types[0] != time) {
            return None;
        }
        return (types.iter().filter(|t| t.number()).count() == n - 1).then_some(time);
    }
    if n < 2 || (group == SUB && n != 2) {
        return None;
    }
    types[1..].iter().try_fold(types[0], |acc, &t| {
        if !timed(acc) || !timed(t) {
            return None;
        }
        rules::binary(if group == ADD { Op::Add } else { Op::Sub }, acc, t)
    })
}

fn convertible(src: Scalar, dst: Scalar) -> bool {
    if character(src) || character(dst) {
        let code = if character(src) { dst } else { src };
        return (text(src) && text(dst))
            || matches!(code, Byte | Word | Dword | Usint | Uint | Udint);
    }
    if !(calendar(src) || calendar(dst)) || src == dst || text(src) || text(dst) {
        return true;
    }
    matches!(
        (src, dst),
        (Date, Ldate)
            | (Ldate, Date)
            | (Tod, Ltod)
            | (Ltod, Tod)
            | (Dt | Ldt, Dt | Ldt | Date | Ldate | Tod | Ltod)
    )
}

fn conversion(src: Scalar, dst: Scalar, arg: Scalar) -> Option<Scalar> {
    if !convertible(src, dst)
        || (character(src) && arg != src)
        || (character(dst) && !text(src) && !integer(arg))
        || (text(arg) && arg != src && (text(src) || arg != String || character(dst)))
        || ((long(src) || long(dst) || long(arg))
            && src != arg
            && (timed(src) || text(src) || timed(arg) || text(arg)))
    {
        return None;
    }
    Some(dst)
}

fn result([group, a, b, c]: [u32; 4], types: &[Scalar]) -> Option<Scalar> {
    let first = *types.first()?;
    let n = types.len();
    let all = |f: fn(Scalar) -> bool| types.iter().copied().all(f);
    let uniform = || types.iter().all(|&t| t == first);
    let real_result = if first == Lreal { Lreal } else { Real };
    match group {
        MOVE if n == 1 => Some(first),
        ABS if n == 1 && first != Bool && !text(first) && !calendar(first) => Some(first),
        ORDERED if n >= 2 => select(types, false),
        LIMIT if n == 3 => select(types, false),
        SEL if n == 3 && first == Bool => select(&types[1..], true),
        MUX if n >= 2 && integer(first) => select(&types[1..], true),
        MATH | EXPT | TRUNC if n == if group == EXPT { 2 } else { 1 } => all(|t| {
            t != Bool && !timed(t)
        })
        .then_some(if group == TRUNC { Dint } else { real_result }),
        SHIFT if n == 2 && first.bits() && integer(types[1]) => Some(first),
        FROM_BCD if n == 1 && first.bits() && first != Lword => Some(Int),
        TO_BCD if n == 1 && integer(first) => Some(Word),
        LEN if n == 1 && string(first) => Some(Int),
        CAPACITY if n == 1 && string(first) && b == 0 => Some(if a > 32767 { Dint } else { Int }),
        FIND if n == 2 && string(first) && uniform() => Some(Int),
        SIDE if n == 2 && string(first) && integer(types[1]) => Some(first),
        MID if n == 3 && string(first) && integer(types[1]) && integer(types[2]) => Some(first),
        INSERT | REPLACE if n == if group == INSERT { 3 } else { 4 } => {
            (string(first) && first == types[1] && types[2..].iter().copied().all(integer))
                .then_some(first)
        }
        CONCAT if n >= 2 && string(first) && uniform() => Some(first),
        ADD | SUB | MUL | DIV => arithmetic(group, types),
        COMPARE if n >= 2 => {
            if types.iter().copied().any(timed) && !uniform() {
                return None;
            }
            let mut strings = types.iter().copied().filter(|&t| text(t));
            if let Some(t) = strings.next()
                && strings.any(|other| other != t)
            {
                return None;
            }
            Some(Bool)
        }
        BUILDER if n == a as usize && all(|t| integer(t) && !t.bits()) => scalar(b),
        TIME_FN if n == 2 && first == scalar(a)? => {
            if (b == NONE && types[1].number()) || Some(types[1]) == scalar(b) {
                scalar(c)
            } else {
                None
            }
        }
        CONVERSION if n == 1 => conversion(scalar(a)?, scalar(b)?, first),
        UNARY if n == 1 => {
            let output = scalar(b)?;
            let ok = match c {
                0 => Some(first) == scalar(a),
                1 => real(first),
                2 => first.bits(),
                3 => (!output.number() || first.number()) && convertible(first, output),
                _ => false,
            };
            ok.then_some(output)
        }
        _ => None,
    }
}

fn check(packet: &[u32]) -> Option<Vec<u32>> {
    if let &[0, mode, n, ref names @ ..] = packet {
        return order(mode, n, names);
    }
    let (&op, rest) = packet.split_first()?;
    let (signature, args) = rest.split_first_chunk::<4>()?;
    if op == 1 {
        return defaults(*signature, args);
    }
    if op != 2 {
        return None;
    }
    let types = args
        .iter()
        .map(|&id| scalar(id))
        .collect::<Option<Vec<_>>>()?;
    Some(vec![result(*signature, &types)? as u32])
}

pub(crate) fn plan(packet: &[u32]) -> Vec<u32> {
    check(packet).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn omitted_and_variadic_pins() {
        assert_eq!(plan(&[0, 1, 2, 2, 3, 4, 2]), [2, 0, 1]);
        assert!(plan(&[0, 1, 2, 2, 3, 999999]).is_empty());
        assert_eq!(
            plan(&[1, MUX, 0, 0, 0, NONE, NONE, Real as u32]),
            [Int as u32, Real as u32, Real as u32]
        );
    }

    #[test]
    fn mixed_types_and_duration_operators() {
        assert!(arithmetic(ADD, &[Dt, Time, Time]) == Some(Dt));
        assert!(arithmetic(ADD, &[Time, Ltime]).is_none());
        assert_eq!(
            select(&[Dint, Uint, Lreal], true).unwrap() as u8,
            Lreal as u8
        );
        assert!(select(&[Wstring, String], true).is_none());
        assert!(conversion(Date, Real, Date).is_none());
    }
}
