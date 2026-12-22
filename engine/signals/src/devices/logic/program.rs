//! Check every operand and the maximum work of a scan before allocating an
//! instance. Loop bodies occupy a contiguous span of instructions.
use std::{
    cell::RefCell,
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Arc, Weak},
};

pub(super) const SLOTS: usize = 1 << 20;
const WORK: usize = 1 << 24;
const DEPTH: usize = 8;
pub(super) type Instruction = [u32; 5];

#[derive(Hash, PartialEq, Eq)]
pub(super) struct Program {
    pub fields: usize,
    pub inputs: usize,
    pub outputs: usize,
    registers: usize,
    pub code: Box<[Instruction]>,
}

#[derive(Default)]
struct Pool {
    entries: HashMap<u64, Weak<Program>>,
    additions: usize,
}

thread_local! {
    // A project may create a separate Plan per device. Share the immutable
    // instructions across those plans, but never keep a released program alive.
    static PROGRAMS: RefCell<Pool> = RefCell::default();
}

impl Pool {
    fn intern(&mut self, program: Program) -> Option<Arc<Program>> {
        let mut hasher = DefaultHasher::new();
        program.hash(&mut hasher);
        let key = hasher.finish();
        if let Some(old) = self.entries.get(&key).and_then(Weak::upgrade)
            && *old == program
        {
            return Some(old);
        }
        program.check(&program.code, 0)?;
        let program = Arc::new(program);
        if self.additions >= (self.entries.len() / 2).max(128) {
            self.entries.retain(|_, weak| weak.strong_count() != 0);
            self.additions = 0;
        }
        self.additions += 1;
        self.entries.insert(key, Arc::downgrade(&program));
        Some(program)
    }
}

fn range(base: usize, count: usize, limit: usize) -> bool {
    count > 0 && base <= limit && count <= limit - base
}

impl Program {
    pub fn bind(
        words: &[f64],
        fields: usize,
        registers: usize,
        inputs: usize,
        outputs: usize,
    ) -> Option<Arc<Self>> {
        let (instructions, tail) = words.as_chunks::<5>();
        if !tail.is_empty()
            || instructions.is_empty()
            || instructions.len() > SLOTS
            || inputs > SLOTS
            || outputs > SLOTS
            || registers > SLOTS
            || fields > registers
        {
            return None;
        }
        let mut code = Vec::with_capacity(instructions.len());
        for raw in instructions {
            let inst = raw.map(|word| word as u32);
            if inst.map(f64::from) != *raw {
                return None;
            }
            code.push(inst);
        }
        let program = Self {
            fields,
            inputs,
            outputs,
            registers,
            code: code.into_boxed_slice(),
        };
        PROGRAMS.with_borrow_mut(|pool| pool.intern(program))
    }

    fn check(&self, mut code: &[Instruction], depth: usize) -> Option<usize> {
        if depth > DEPTH {
            return None;
        }
        let n = self.registers;
        let mut work = 0usize;
        while let Some((head, rest)) = code.split_first() {
            code = rest;
            let [op, dst, a, b, c] = head.map(|w| w as usize);
            let mut cost = 1;
            let valid = match op {
                0 | 1 => dst < n && a < self.inputs && b <= 1,
                2..=16 | 22..=30 | 38 | 39 => dst < n && a < n && b < n && c < n,
                17..=19 => dst < n && a < n && b < self.fields && c < n,
                20 => dst < self.fields && a < n,
                21 => dst < self.outputs && a < n,
                31 => dst < n && b < n && range(a, c, n),
                32 => a < n && b < n && range(dst, c, n),
                33 => {
                    let trips = b.checked_sub(a)?;
                    if trips > SLOTS {
                        return None;
                    }
                    let (body, tail) = code.split_at_checked(c)?;
                    let units = self.check(body, depth + 1)?.checked_add(1)?;
                    cost = trips.checked_mul(units)?.checked_add(1)?;
                    code = tail;
                    dst < n
                }
                34 => {
                    cost = b;
                    c <= 2 && range(dst, b, n) && range(a, b, self.inputs)
                }
                35 => {
                    cost = b;
                    range(dst, b, self.outputs) && range(a, b, n)
                }
                36 => {
                    cost = b;
                    range(dst, b, self.fields) && range(a, b, n)
                }
                37 => dst < n && a < n && b > 0 && c > 0 && b.checked_mul(c)? <= SLOTS,
                _ => false,
            };
            work = work.checked_add(cost)?;
            if !valid || work > WORK {
                return None;
            }
        }
        Some(work)
    }
}
