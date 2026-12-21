//! Resolve all arguments of one generic family together. The parser supplies
//! the family's elementary members as a mask. Larger type ids are local names.
use crate::check::literals::fits;
use crate::rules::{Scalar, Scalar::*, TYPES};

#[cfg(test)]
const FIXED: u32 = 0;
const EXACT: u32 = 1;
const TEXT: u32 = 2;
const NUMBER: u32 = 3;
const ZERO_OR_ONE: u32 = 4;

struct Argument<'a> {
    id: u32,
    kind: u32,
    capacity: u32,
    code: &'a [u32],
}

fn integer(t: Scalar) -> bool {
    t.bits() || (t.number() && !matches!(t, Real | Lreal))
}

fn mask(t: Scalar) -> u32 {
    1 << t as u32
}

impl Argument<'_> {
    fn accepts(&self, target: Scalar) -> Option<bool> {
        let Some(&source) = TYPES.get(self.id as usize) else {
            return Some(false);
        };
        if self.kind == EXACT {
            return Some(source == target);
        }
        if source.assignable(target) {
            return Some(true);
        }
        match self.kind {
            TEXT => Some(matches!(target, Char | Wchar | Uchar)),
            NUMBER | ZERO_OR_ONE if target == Bool => Some(self.kind == ZERO_OR_ONE),
            NUMBER | ZERO_OR_ONE if integer(source) && integer(target) => fits(self.code, target),
            _ => Some(false),
        }
    }
}

fn choose(input: &[u32]) -> Option<Vec<u32>> {
    let (&members, mut words) = input.split_first()?;
    let mut args = Vec::new();
    while let &[id, kind, capacity, length, ref tail @ ..] = words {
        let (code, rest) = tail.split_at_checked(length as usize)?;
        if kind > ZERO_OR_ONE || (kind >= NUMBER) == code.is_empty() {
            return None;
        }
        args.push(Argument {
            id,
            kind,
            capacity,
            code,
        });
        words = rest;
    }
    if !words.is_empty() {
        return None;
    }
    let Some(first) = args.first() else {
        return Some(vec![4]);
    };
    if first.id >= TYPES.len() as u32 && args.iter().all(|a| a.id == first.id) {
        return Some(vec![2]);
    }

    // A typed operand constrains the family even if a wider supplied
    // candidate could accept it. Try fixed types first in argument order.
    let mut seen = 0;
    let mut candidates = Vec::new();
    let mut add = |t| {
        if members & mask(t) != 0 && seen & mask(t) == 0 {
            seen |= mask(t);
            candidates.push(t);
        }
    };
    for (i, arg) in args.iter().enumerate().filter(|(_, a)| a.kind <= EXACT) {
        match TYPES.get(arg.id as usize) {
            Some(&t) if members & mask(t) != 0 => add(t),
            _ => return Some(vec![3, i as u32]),
        }
    }
    let bare = args.iter().all(|a| a.kind > EXACT);
    for arg in &args {
        if let Some(&t) = TYPES.get(arg.id as usize) {
            add(t);
        }
    }
    // Only a group of untyped literals can select a type absent from
    // the arguments. Do not widen mixed signed and unsigned inputs to REAL.
    if bare {
        if members == mask(Real) | mask(Lreal) {
            add(Real);
        } else if members == mask(Char) | mask(Wchar) | mask(Uchar) {
            add(if first.id == Wstring as u32 {
                Wchar
            } else {
                Char
            });
        } else if members == mask(Usint) | mask(Uint) | mask(Udint) | mask(Ulint)
            || members == mask(Bool) | mask(Byte) | mask(Word) | mask(Dword) | mask(Lword)
        {
            for t in [Usint, Uint, Udint, Ulint, Byte, Word, Dword, Lword] {
                add(t);
            }
        }
    }
    'next: for target in candidates {
        for arg in &args {
            if !arg.accepts(target)? {
                continue 'next;
            }
        }
        let capacity = match target {
            Char | Wchar => 1,
            Uchar => 4,
            String | Wstring | Ustring => args
                .iter()
                .find(|a| a.kind == EXACT)
                .map(|a| a.capacity)
                .or_else(|| args.iter().map(|a| a.capacity).max())?,
            _ => 0,
        };
        return Some(vec![1, target as u32, capacity]);
    }
    Some(vec![3, args.len() as u32 - 1])
}

pub fn plan(input: &[u32]) -> Vec<u32> {
    choose(input).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_binding_and_literal_width() {
        let unsigned = mask(Usint) | mask(Uint) | mask(Udint) | mask(Ulint);
        let mut args = vec![unsigned, Int as u32, NUMBER, 0, 1, 0x80000100];
        assert_eq!(plan(&args), [1, Uint as u32, 0]);
        args.extend([Usint as u32, EXACT, 0, 0]);
        assert_eq!(plan(&args), [3, 1]);
        args[5] -= 1;
        assert_eq!(plan(&args), [1, Usint as u32, 0]);
        args[2] = FIXED;
        args[4] = 0;
        args.remove(5);
        assert_eq!(plan(&args), [3, 0]);
    }

    #[test]
    fn first_exact_string_controls_capacity() {
        let mut args = [
            mask(String),
            String as u32,
            FIXED,
            80,
            0,
            String as u32,
            EXACT,
            12,
            0,
        ];
        assert_eq!(plan(&args), [1, String as u32, 12]);
        args[6] = FIXED;
        assert_eq!(plan(&args), [1, String as u32, 80]);
        assert_eq!(plan(&args[..8]), []);
        assert_eq!(plan(&[0, 50, FIXED, 0, 0, 50, EXACT, 0, 0]), [2]);
    }
}
