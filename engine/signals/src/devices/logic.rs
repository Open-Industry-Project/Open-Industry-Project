//! One immutable program per distinct instruction stream, one register file
//! and a contiguous input and output image per placement. A scan borrows all three.
mod program;
mod vector;
use super::{AGAIN, LOGIC, PLAN, Plan, SELECTED};
use program::{Instruction, Program, SLOTS};
use std::sync::Arc;

#[derive(Clone)]
pub(super) struct Logic {
    program: Arc<Program>,
    registers: Box<[f64]>,
    io: Box<[f64]>,
}

/// Checked code plus the initial values for one placement. A project plan
/// can start another run without decoding instruction operands again.
#[derive(Clone)]
pub struct LogicImage {
    program: Arc<Program>,
    registers: Box<[f64]>,
}

impl LogicImage {
    pub const SLOTS: usize = program::SLOTS;

    pub fn new(
        fields: usize,
        registers: Box<[f64]>,
        words: &[f64],
        inputs: usize,
        outputs: usize,
    ) -> Option<Self> {
        if !registers.iter().all(|v| v.is_finite()) {
            return None;
        }
        let program = Program::bind(words, fields, registers.len(), inputs, outputs)?;
        Some(Self { program, registers })
    }

    fn start(self) -> Logic {
        let mut io = vec![0.; self.program.inputs + self.program.outputs].into_boxed_slice();
        io[..self.program.inputs].fill(f64::NAN);
        Logic {
            program: self.program,
            registers: self.registers,
            io,
        }
    }
}

impl Logic {
    fn compile(data: &[f64], inputs: usize, outputs: usize) -> Option<Self> {
        let fields = *data.first()? as usize;
        let count = *data.get(1)? as usize;
        if count > SLOTS || data[0] != fields as f64 || data[1] != count as f64 {
            return None;
        }
        let (registers, words) = data[2..].split_at_checked(count)?;
        Some(LogicImage::new(fields, registers.into(), words, inputs, outputs)?.start())
    }

    pub(super) fn fields(&self) -> &[f64] {
        &self.registers[..self.program.fields]
    }

    pub(super) fn restore(&mut self, values: &[f64]) {
        self.registers[..self.program.fields].copy_from_slice(values);
    }

    pub(super) fn step(&mut self, dt: f64) -> u32 {
        let (inputs, outputs) = self.io.split_at_mut(self.program.inputs);
        let again = scan(&self.program.code, &mut self.registers, inputs, outputs, dt);
        SELECTED | if again { AGAIN } else { 0 }
    }
}

#[inline]
fn subscript(value: f64, length: usize) -> Option<usize> {
    let index = value as usize;
    (index < length && value == index as f64).then_some(index)
}

#[inline]
fn input(value: f64, mode: usize) -> f64 {
    match mode {
        0 => {
            if value.is_finite() {
                value
            } else {
                0.
            }
        }
        1 => f64::from(value.is_finite() && value != 0.),
        _ => f64::from(value.is_finite()),
    }
}

fn scan(
    mut code: &[Instruction],
    r: &mut [f64],
    inputs: &[f64],
    outputs: &mut [f64],
    dt: f64,
) -> bool {
    let mut again = false;
    let bit = |v: bool| v as u8 as f64;
    while let Some((inst, rest)) = code.split_first() {
        code = rest;
        let [op, dst, a, b, c] = inst.map(|x| x as usize);
        let value = match op {
            0 => input(inputs[a], b),
            1 => input(inputs[a], 2),
            2 => r[a],
            3 => bit(r[a] == 0.),
            4 => r[a] + r[b],
            5 => r[a] - r[b],
            6 => r[a] * r[b],
            7 => r[a] / r[b],
            8 => bit(r[a] < r[b]),
            9 => bit(r[a] <= r[b]),
            10 => bit(r[a] > r[b]),
            11 => bit(r[a] >= r[b]),
            12 => bit(r[a] == r[b]),
            13 => bit(r[a] != r[b]),
            14 => bit(r[a] != 0. && r[b] != 0.),
            15 => bit(r[a] != 0. || r[b] != 0.),
            16 => {
                if r[a] != 0. {
                    r[b]
                } else {
                    r[c]
                }
            }
            17 | 18 => {
                let event = r[a] != r[b] && (r[a] != 0.) == (op == 17);
                r[b] = r[a];
                again |= event;
                bit(event)
            }
            19 => {
                let enabled = r[a] != 0.;
                let elapsed = if enabled { r[b] + dt } else { 0. };
                let done = enabled && elapsed + dt * 1e-9 >= r[c];
                r[b] = if done { r[c] } else { elapsed };
                again |= enabled && !done;
                bit(done)
            }
            20 => {
                // A later scan can publish a retained REAL's sign bit.
                again |= r[dst].to_bits() != r[a].to_bits();
                r[a]
            }
            21 => {
                outputs[dst] = r[a];
                continue;
            }
            22 => dt,
            23 => r[a].abs(),
            24 => r[a].min(r[b]),
            25 => r[a].max(r[b]),
            26 => crate::math::limit(r[a], r[b], r[c]),
            27 => crate::math::approach(r[a], r[b], r[c]),
            28 => r[a].sqrt(),
            29 => libm::sin(r[a]),
            30 => libm::cos(r[a]),

            31 => subscript(r[b], c).map_or(0., |i| r[a + i]),
            32 => {
                if let Some(i) = subscript(r[a], c) {
                    r[dst + i] = r[b];
                }
                continue;
            }
            33 => {
                let (body, tail) = code.split_at(c);
                code = tail;
                if vector::batch(r, dst, a..b, body) {
                    continue;
                }
                for i in a..b {
                    r[dst] = i as f64;
                    again |= scan(body, r, inputs, outputs, dt);
                }
                continue;
            }
            34 => {
                for (slot, &v) in r[dst..dst + b].iter_mut().zip(&inputs[a..a + b]) {
                    *slot = input(v, c);
                }
                continue;
            }
            35 => {
                outputs[dst..dst + b].copy_from_slice(&r[a..a + b]);
                continue;
            }
            36 => {
                if !again {
                    again = r[dst..dst + b]
                        .iter()
                        .zip(&r[a..a + b])
                        .any(|(x, y)| x.to_bits() != y.to_bits());
                }
                r.copy_within(a..a + b, dst);
                continue;
            }
            37 => (subscript(r[a], b).unwrap_or(b) * c) as f64,
            38 => r[a].floor(),
            39 => libm::atan2(r[a], r[b]),
            _ => unreachable!(),
        };
        r[dst] = if value.is_finite() { value } else { 0. };
    }
    again
}

impl Plan {
    /// The caller has compared the typed layout and the ordered port declarations.
    /// Preserve the persistent prefix only. Constants and scratch slots belong
    /// to the replacement program and can change position.
    pub fn prepare_logic(
        &self,
        index: usize,
        registers: &[f64],
        code: &[f64],
    ) -> Option<LogicImage> {
        let old = self.rows.get(index)?.logic.as_ref()?;
        let mut image = LogicImage::new(
            old.fields().len(),
            registers.into(),
            code,
            old.program.inputs,
            old.program.outputs,
        )?;
        image.registers[..image.program.fields].copy_from_slice(old.fields());
        Some(image)
    }

    /// An online edit preserves the bound input and output buffers.
    pub fn install_logic(&mut self, index: usize, edit: LogicImage) {
        let logic = self.rows[index].logic.as_mut().expect("prepared logic row");
        logic.program = edit.program;
        logic.registers = edit.registers;
    }

    /// A new binding can change parameters and I/O. The caller must have
    /// matched the typed field layout and machine modes before copying state.
    pub fn copy_logic_fields(&mut self, index: usize, before: &Self) -> bool {
        let Some(old) = before.rows.get(index).and_then(|row| row.logic.as_ref()) else {
            return false;
        };
        let Some(new) = self.rows.get_mut(index).and_then(|row| row.logic.as_mut()) else {
            return false;
        };
        if new.fields().len() != old.fields().len() {
            return false;
        }
        new.restore(old.fields());
        true
    }

    /// A drive can read an output before the replacement program first runs.
    pub fn copy_logic_outputs(&mut self, index: usize, before: &Self) {
        let Some(old) = before.logic_outputs(index) else {
            return;
        };
        if let Some(new) = self.rows.get_mut(index).and_then(|row| row.logic.as_mut()) {
            let at = new.program.inputs;
            if new.io.len() - at == old.len() {
                new.io[at..].copy_from_slice(old);
            }
        }
    }

    pub fn bind_image(&mut self, index: usize, image: &LogicImage) -> bool {
        let Some(row) = self.rows.get_mut(index).filter(|r| r.kind == LOGIC) else {
            return false;
        };
        row.logic = Some(Box::new(image.clone().start()));
        true
    }

    pub fn bind_logic(
        &mut self,
        index: usize,
        data: &[f64],
        inputs: usize,
        outputs: usize,
    ) -> bool {
        let Some(row) = self.rows.get_mut(index).filter(|r| r.kind == LOGIC) else {
            return false;
        };
        let Some(logic) = Logic::compile(data, inputs, outputs) else {
            return false;
        };
        row.logic = Some(Box::new(logic));
        true
    }

    pub fn logic_inputs(&mut self, index: usize) -> Option<&mut [f64]> {
        let logic = self.rows.get_mut(index)?.logic.as_mut()?;
        Some(&mut logic.io[..logic.program.inputs])
    }

    pub fn logic_outputs(&self, index: usize) -> Option<&[f64]> {
        let logic = self.rows.get(index)?.logic.as_ref()?;
        Some(&logic.io[logic.program.inputs..])
    }

    pub fn logic_step(&mut self, index: usize, dt: f64) -> Option<u32> {
        Some(self.rows.get_mut(index)?.logic.as_mut()?.step(dt))
    }

    pub fn logic_state(&self, index: usize, out: &mut [f64]) -> bool {
        let Some(logic) = self.rows.get(index).and_then(|r| r.logic.as_ref()) else {
            return false;
        };
        if out.len() != logic.fields().len() {
            return false;
        }
        out.copy_from_slice(logic.fields());
        true
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn logic_bind(row: usize, inputs: usize, outputs: usize) -> bool {
    PLAN.with_borrow_mut(|plan| {
        let data = std::mem::take(&mut plan.image);
        let result = plan.bind_logic(row, &data, inputs, outputs);
        plan.image = data;
        result
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn logic_state(row: usize) -> bool {
    PLAN.with_borrow_mut(|plan| {
        let mut data = std::mem::take(&mut plan.image);
        let result = plan.logic_state(row, &mut data);
        plan.image = data;
        result
    })
}

// Stable until the row is released or rebound. Recreate the view after memory growth.
#[unsafe(no_mangle)]
pub extern "C" fn logic_io(row: usize) -> *mut f64 {
    PLAN.with_borrow_mut(|plan| {
        plan.rows
            .get_mut(row)
            .and_then(|r| r.logic.as_mut())
            .map_or(std::ptr::null_mut(), |logic| logic.io.as_mut_ptr())
    })
}

#[cfg(test)]
mod tests;
