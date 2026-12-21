//! Check local scalar assignments and aggregate literal initializers.
//! The host resolves names to slots. No name, address, or source position
//! is retained, so a reused plan cannot refer to an old declaration or value.
use crate::rules::{Op, Scalar, TYPES, binary};
use Scalar::*;
use std::collections::HashMap;

#[path = "literals.rs"]
pub(crate) mod literals;

#[derive(Default)]
pub struct Checker {
    plans: HashMap<Box<[u32]>, Box<[u8]>>,
    bytes: usize,
}

impl Checker {
    pub fn check(&mut self, program: &[u32]) -> Vec<u8> {
        if let [BODIES, input @ ..] = program {
            return self.bodies(input).unwrap_or_default();
        }
        self.cached(program)
    }

    // Each body has its own bindings. Cache after binding so the same
    // operations in different scopes can share a check. A failed body
    // never discards its siblings' types or publishes partial annotations.
    fn bodies(&mut self, mut input: &[u32]) -> Option<Vec<u8>> {
        let mut out = Vec::new();
        let mut locals = HashMap::new();
        let mut resolved = Vec::new();
        while !input.is_empty() {
            let &[n, len, ref rest @ ..] = input else {
                return None;
            };
            let (pairs, rest) = rest.split_at_checked((n as usize).checked_mul(2)?)?;
            let (code, tail) = rest.split_at_checked(len as usize)?;
            if code.is_empty() {
                return None;
            }
            input = tail;
            locals.clear();
            for &[name, ty] in pairs.as_chunks::<2>().0 {
                if ty >= TYPES.len() as u32 || locals.insert(name, ty).is_some() {
                    return None;
                }
            }
            resolved.clear();
            for &word in code {
                if word & LITERAL == 0 && word & SYMBOL != 0 {
                    let Some(&ty) = locals.get(&(word & (WRITE - 1))) else {
                        break;
                    };
                    resolved.push(if word & WRITE == 0 { ty } else { ty + STORE });
                } else {
                    resolved.push(word);
                }
            }
            if resolved.len() == code.len() {
                let result = self.cached(&resolved);
                if result.len() == code.len() {
                    out.extend(result);
                    continue;
                }
            }
            if input.is_empty() && out.is_empty() {
                return None;
            }
            out.resize(out.len() + code.len(), u8::MAX);
        }
        Some(out)
    }

    fn cached(&mut self, program: &[u32]) -> Vec<u8> {
        const BUDGET: usize = 1024 * 1024;
        if let Some(plan) = self.plans.get(program) {
            return plan.to_vec();
        }
        let Some(types) = check(program) else {
            return Vec::new();
        };
        let len = std::mem::size_of_val(program) + types.len();
        if len <= BUDGET && !types.is_empty() {
            if self.plans.len() >= 1024 || self.bytes + len > BUDGET {
                self.plans.clear();
                self.bytes = 0;
            }
            self.plans
                .insert(program.into(), types.clone().into_boxed_slice());
            self.bytes += len;
        }
        types
    }
}

// Matches checkScalar.ts and checkAssign.ts. Operators are postfix.
pub(crate) const LITERAL: u32 = 1 << 31;
const SYMBOL: u32 = 1 << 30;
const WRITE: u32 = 1 << 29;
const BODIES: u32 = 0x7fff_ff03;
pub(crate) const STORE: u32 = 64;
pub(crate) const OP: u32 = 32;
const POS: u32 = 39;
pub(crate) const NEG: u32 = 40;
pub(crate) const NOT: u32 = 41;
pub(crate) const REAL_LITERAL: u32 = 42;
pub(crate) const CONDITION: u32 = 43;
const OPS: [Op; 7] = [
    Op::Compare,
    Op::Logical,
    Op::Add,
    Op::Sub,
    Op::Mul,
    Op::Div,
    Op::Mod,
];

fn field_type(n: u32) -> Option<Scalar> {
    let t = *TYPES.get(n as usize)?;
    matches!(
        t,
        Bool | Sint | Int | Dint | Usint | Uint | Udint | Byte | Word | Dword
    )
    .then_some(t)
}

fn scalar(n: u32) -> Option<Scalar> {
    let t = *TYPES.get(n as usize)?;
    matches!(
        t,
        Bool | Sint
            | Int
            | Dint
            | Lint
            | Usint
            | Uint
            | Udint
            | Ulint
            | Byte
            | Word
            | Dword
            | Lword
            | Real
            | Lreal
            | Time
            | Ldate
            | Ltime
            | Ldt
            | Ltod
    )
    .then_some(t)
}

struct Operand {
    ty: Scalar,
    end: usize,
    // A literal subtree is contiguous in the postfix stream.
    literal: Option<usize>,
}

impl Operand {
    fn adapt(&self, target: Scalar, code: &[u32], types: &mut [u8], store: bool) -> Option<Scalar> {
        let Some(first) = self.literal else {
            return Some(self.ty);
        };
        let tree = &code[first..=self.end];
        // An integer peer can type an integer literal, but a decimal
        // operand keeps its real width in mixed arithmetic.
        if !store && self.ty == Real && target.number() && !target.real() {
            return Some(Real);
        }
        let fits = if target == Bool {
            store && boolean(tree)
        } else {
            literals::fits(tree, target)?
        };
        if !fits {
            return None;
        }
        types[first..=self.end].fill(target as u8);
        Some(target)
    }
}

fn boolean(code: &[u32]) -> bool {
    matches!(code, [v] if v & LITERAL != 0 && v & !LITERAL <= 1)
}

fn literal(word: u32, dest: Scalar) -> Option<u8> {
    if word & LITERAL == 0 {
        return (word == Bool as u32 && dest == Bool).then_some(dest as u8);
    }
    literals::fits(&[word], dest)?.then_some(dest as u8)
}

// checkInit.ts sends the resolved field types followed by (slot, value)
// pairs, or zero followed by the array size, element type and values.
const AGGREGATE: u32 = 0x7fff_ff01;
const CONTEXT: u32 = 0x7fff_ff02;

fn aggregate(code: &[u32]) -> Option<Vec<u8>> {
    let (&fields, input) = code.split_first()?;
    if fields == 0 {
        let [size, elem, items @ ..] = input else {
            return None;
        };
        if *size as usize != items.len() {
            return None;
        }
        let t = field_type(*elem)?;
        return items.iter().map(|&v| literal(v, t)).collect();
    }
    let (types, values) = input.split_at_checked(fields as usize)?;
    let (pairs, rest) = values.as_chunks::<2>();
    if !rest.is_empty() || pairs.len() > types.len() {
        return None;
    }
    let mut seen = vec![false; types.len()];
    let mut result = Vec::with_capacity(pairs.len());
    for &[slot, value] in pairs {
        let slot = slot as usize;
        let dest = field_type(*types.get(slot)?)?;
        if std::mem::replace(&mut seen[slot], true) {
            return None;
        }
        result.push(literal(value, dest)?);
    }
    Some(result)
}

fn check(code: &[u32]) -> Option<Vec<u8>> {
    if let [AGGREGATE, input @ ..] = code {
        return aggregate(input);
    }
    if let [CONTEXT, target, input @ ..] = code {
        let target = *TYPES.get(*target as usize)?;
        let fits = match target {
            Bool => boolean(input),
            Char | Wchar | Uchar => {
                let [point, units] = input else { return None };
                literals::character(target, *point, *units)
            }
            _ => literals::fits(input, target)?,
        };
        return Some(vec![u8::from(fits)]);
    }
    stack_types(code, 0)
}

/// A positional argument has no target type until its function is bound.
pub(crate) fn value(code: &[u32]) -> Option<Vec<u8>> {
    stack_types(code, 1)
}

fn stack_types(code: &[u32], expected: usize) -> Option<Vec<u8>> {
    let mut types = Vec::with_capacity(code.len());
    let mut stack: Vec<Operand> = Vec::new();
    for (i, &instruction) in code.iter().enumerate() {
        let mut literal = None;
        let t = if instruction & LITERAL != 0 {
            literal = Some(i);
            if instruction & !LITERAL <= 32767 {
                Int
            } else {
                Dint
            }
        } else if instruction == REAL_LITERAL {
            literal = Some(i);
            Real
        } else if instruction == CONDITION {
            if stack.pop()?.ty != Bool || !stack.is_empty() {
                return None;
            }
            types.push(Bool as u8);
            continue;
        } else if instruction >= STORE {
            let dest = scalar(instruction - STORE)?;
            let value = stack.pop()?;
            let ty = value.adapt(dest, code, &mut types, true)?;
            if !stack.is_empty() || !ty.assignable(dest) {
                return None;
            }
            types.push(dest as u8);
            continue;
        } else if matches!(instruction, POS | NEG | NOT) {
            let a = stack.pop()?;
            let bits = matches!(a.ty, Byte | Word | Dword | Lword);
            if instruction == NOT {
                if !bits && a.ty != Bool && a.literal.is_none() {
                    return None;
                }
                if matches!(a.ty, Real | Lreal) {
                    return None;
                }
            } else if bits || a.ty == Bool {
                return None;
            }
            literal = a.literal;
            a.ty
        } else if instruction >= OP {
            let op = *OPS.get((instruction - OP) as usize)?;
            let b = stack.pop()?;
            let a = stack.pop()?;
            if a.literal.is_some() && b.literal.is_some() {
                if op == Op::Logical {
                    return None;
                }
                if op != Op::Compare {
                    literal = a.literal;
                }
                binary(op, a.ty, b.ty)?
            } else if matches!(op, Op::Mul | Op::Div) && (a.ty == Time || b.ty == Time) {
                binary(op, a.ty, b.ty)?
            } else {
                let left = a.adapt(b.ty, code, &mut types, false)?;
                let right = b.adapt(left, code, &mut types, false)?;
                binary(op, left, right)?
            }
        } else {
            scalar(instruction)?
        };
        types.push(t as u8);
        stack.push(Operand {
            ty: t,
            end: i,
            literal,
        });
    }
    (stack.len() == expected).then_some(types)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn batched_symbols_are_local_and_refusal_is_per_body() {
        let mut checker = Checker::default();
        let mut packet = vec![BODIES];
        for t in [Int, Bool, Uint] {
            packet.extend([1, 2, 1, t as u32, LITERAL | 23, SYMBOL | WRITE | 1]);
        }
        packet.extend([0, 2, LITERAL, SYMBOL | WRITE | 1]);
        assert_eq!(checker.check(&packet), [2, 2, 255, 255, 6, 6, 255, 255]);
        assert!(checker.check(&[BODIES, u32::MAX, 1]).is_empty());
        assert!(checker.check(&[BODIES, 0, 1, BODIES]).is_empty());
        assert!(
            checker
                .check(&[BODIES, 0, 2, LITERAL | 1, SYMBOL | WRITE])
                .is_empty()
        );
    }
    #[test]
    fn aggregate_counts_slots_and_widths() {
        let mut checker = Checker::default();
        let mut array = [AGGREGATE, 0, 2, Byte as u32, LITERAL | 255, LITERAL];
        assert_eq!(checker.check(&array), [Byte as u8; 2]);
        array[2] = 1;
        assert!(checker.check(&array).is_empty());
        array[2] = 2;
        array[4] += 1;
        assert!(checker.check(&array).is_empty());

        let mut fields = [
            AGGREGATE,
            2,
            Int as u32,
            Bool as u32,
            1,
            Bool as u32,
            0,
            LITERAL,
        ];
        assert_eq!(checker.check(&fields), [Bool as u8, Int as u8]);
        fields[4] = 0;
        fields[5] = LITERAL;
        assert!(checker.check(&fields).is_empty());
        fields[4] = 2;
        assert!(checker.check(&fields).is_empty());
        assert!(checker.check(&[AGGREGATE, u32::MAX]).is_empty());
    }
    #[test]
    fn exact_type_dependencies_and_invalidation() {
        let mut checker = Checker::default();
        let mut code = [Dint as u32, LITERAL | 1, OP + 2, STORE + Dint as u32];
        for _ in 0..2 {
            assert_eq!(checker.check(&code), [Dint as u8; 4]);
        }
        assert_eq!(checker.plans.len(), 1);
        code[0] = Bool as u32;
        assert!(checker.check(&code).is_empty());
        code[0] = Int as u32;
        assert_eq!(
            checker.check(&code),
            [Int as u8, Int as u8, Int as u8, Dint as u8]
        );
        code[1] = LITERAL | 32768;
        assert!(checker.check(&code).is_empty());
        assert_eq!(checker.plans.len(), 2);
    }
    #[test]
    fn contextual_tree_and_control_flow() {
        let code = [
            Int as u32,
            LITERAL,
            OP,
            CONDITION,
            LITERAL | 128,
            NEG,
            STORE + Sint as u32,
        ];
        assert_eq!(
            check(&code).unwrap(),
            [
                Int as u8, Int as u8, Bool as u8, Bool as u8, Sint as u8, Sint as u8, Sint as u8
            ]
        );
        assert_eq!(
            check(&[LITERAL | 1, STORE]).unwrap(),
            [Bool as u8, Bool as u8]
        );
        assert!(check(&[LITERAL | 2, STORE]).is_none());
        assert!(check(&[LITERAL | 1, CONDITION]).is_none());
        assert_eq!(check(&[CONTEXT, Uchar as u32, 0x1f600, 2]), Some(vec![1]));
        assert_eq!(check(&[CONTEXT, Wchar as u32, 0x1f600, 2]), Some(vec![0]));
    }
}
