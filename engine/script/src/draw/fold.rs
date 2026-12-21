//! Work out at compile time what does not depend on the placement. An inlined
//! function keeps only the branches and arithmetic that its arguments need.
use crate::{Compiler, Op, Reg};
use oip_drawing::{exact, stored};
use serde_json::{Value as Json, json};

// Visit every word that names a register.
fn operands(code: &mut [usize], commands: &mut [usize], mut visit: impl FnMut(&mut usize)) {
    for [op, dst, a, b, c] in code.as_chunks_mut::<5>().0 {
        match Op::decode(*op as u32).unwrap() {
            Op::Jump => {}
            Op::Unless | Op::Emit => visit(a),
            Op::GridCount | Op::GridPitch | Op::ButtHead | Op::ButtTail => visit(dst),
            Op::GridPoint | Op::Element => {
                visit(dst);
                visit(a);
            }
            Op::Load | Op::Store => [dst, a, b].into_iter().for_each(&mut visit),
            _ => [dst, a, b, c].into_iter().for_each(&mut visit),
        }
    }
    let mut rest = commands;
    while let [_, count, tail @ ..] = rest {
        let (args, next) = tail.split_at_mut(*count);
        args.iter_mut().for_each(&mut visit);
        rest = next;
    }
}

impl Compiler<'_> {
    /// The value of a shared literal. No instruction writes one.
    pub(crate) fn known(&self, slot: usize) -> Option<f64> {
        let value = *self.registers.get(slot)?;
        let shared = |bit| self.constants.get(&(bit, value.to_bits()));
        [false, true]
            .into_iter()
            .filter_map(shared)
            .any(|reg| reg.slot == slot)
            .then_some(value)
    }

    pub(crate) fn fold(&mut self, op: Op, bit: bool, a: usize, b: usize, c: usize) -> Option<Reg> {
        let reg = |slot| Some(Reg { slot, bit });
        match (op, self.known(a), self.known(b)) {
            (Op::Select, Some(test), _) => return reg(if test != 0. { b } else { c }),
            (Op::And | Op::Or, Some(test), _) => {
                return reg(if (test != 0.) == (op == Op::Or) { a } else { b });
            }
            (Op::And | Op::Or, None, Some(test)) => {
                return reg(if (test != 0.) == (op == Op::Or) { b } else { a });
            }
            _ => {}
        }
        // Unused operands are zero. In a scan slot zero can hold mutable state.
        let y = match op {
            Op::Not | Op::Abs | Op::Sqrt if self.constant_index => 0.,
            _ => self.known(b)?,
        };
        let z = match op {
            Op::Clamp | Op::Approach | Op::Select => self.known(c)?,
            _ if self.constant_index => 0.,
            _ => self.known(c)?,
        };
        let value = exact(op, self.known(a)?, y, z)?;
        Some(self.literal(bit, stored(value)))
    }

    /// Number the registers that instructions name, in order, and drop the
    /// others together with their parameters.
    pub(super) fn compact(mut self) -> Json {
        let mut scope = self.draw.take().unwrap();
        let mut used = vec![false; self.registers.len()];
        operands(&mut self.code, &mut scope.commands, |slot| {
            used[*slot] = true
        });
        // The last word of a Load or a Store says how many registers its index can reach.
        for &[op, dst, a, _, reach] in self.code.as_chunks::<5>().0 {
            match Op::decode(op as u32) {
                Some(Op::Load) => used[a..a + reach].fill(true),
                Some(Op::Store) => used[dst..dst + reach].fill(true),
                _ => {}
            }
        }
        // The host writes the turns of a parameter together.
        for binding in &self.bindings {
            let number = |key: &str| binding[key].as_u64().map(|n| n as usize);
            if let (Some(first), Some(length)) = (number("slot"), number("turns")) {
                let turns = &mut used[first..first + length];
                if turns.contains(&true) {
                    turns.fill(true);
                }
            }
        }
        let mut registers = Vec::new();
        let numbers: Vec<_> = self
            .registers
            .iter()
            .zip(&used)
            .map(|(value, used)| {
                if *used {
                    registers.push(*value);
                }
                registers.len().saturating_sub(1)
            })
            .collect();
        operands(&mut self.code, &mut scope.commands, |slot| {
            *slot = numbers[*slot]
        });
        self.bindings.retain_mut(|binding| {
            let slot = binding["slot"].as_u64().unwrap() as usize;
            binding["slot"] = json!(numbers[slot]);
            used[slot]
        });
        json!({
            "registers": registers, "bindings": self.bindings, "code": self.code,
            "commands": scope.commands, "meshes": scope.meshes.options
        })
    }
}
