//! Compile one bounded loop per array assignment. Only storage and bound
//! port names scale with the number of elements.
use super::{
    Code, Compiler, HashMap, Register, Result, SLOTS, Value, array_length, literal, object,
};

#[derive(Clone, Copy)]
pub(super) struct Span {
    pub base: usize,
    pub len: usize,
    pub bit: bool,
}

#[derive(Default)]
pub(super) struct Arrays {
    pub state: HashMap<String, Span>,
    pub index: Option<Register>,
    pub loads: Vec<usize>,
    inputs: HashMap<(usize, usize), Span>,
}

pub(super) fn width(port: &Value) -> usize {
    port["length"].as_u64().unwrap_or(1) as usize
}

impl Compiler<'_, '_> {
    pub(super) fn array_state(&mut self, name: &str, spec: &Value) -> Result<()> {
        object(spec, "array state", &["length", "initial"])?;
        let len = array_length(&spec["length"])?;
        let (value, bit) = literal(&spec["initial"])?;
        let base = self.fields.len();
        if base + len > SLOTS {
            return Err("Logic exceeds the stored field budget".into());
        }
        let ty = if bit { "boolean" } else { "number" };
        for i in 0..len {
            // A scalar named x[0] must not inherit an array cell on reload.
            self.field(format!("array:{ty}:{name}[{i}]"), value, bit)?;
        }
        self.arrays
            .state
            .insert(name.to_owned(), Span { base, len, bit });
        Ok(())
    }

    fn scratch(&mut self, len: usize) -> Result<usize> {
        let base = self.registers.len();
        if base + len > SLOTS {
            return Err("Logic exceeds the register budget".into());
        }
        self.registers.resize(base + len, 0.);
        Ok(base)
    }

    pub(super) fn input_range(&mut self, offset: usize, len: usize, mode: usize) -> Result<Span> {
        if let Some(&span) = self.arrays.inputs.get(&(offset, mode)) {
            return Ok(span);
        }
        // Input and driven share the same ports but read different values.
        // Load each view once before the scan, even when first used inside each.
        let base = self.scratch(len)?;
        self.spend(len)?;
        self.arrays
            .loads
            .extend([Code::InputRange as usize, base, offset, len, mode]);
        let span = Span {
            base,
            len,
            bit: mode != 0,
        };
        self.arrays.inputs.insert((offset, mode), span);
        Ok(span)
    }

    pub(super) fn gather(&mut self, span: Span, at: &Value) -> Result<Register> {
        let index = self.expr(at)?.check(false, "array index")?;
        self.calc(Code::Gather, span.bit, span.base, index.slot, span.len)
    }

    // Body expressions cannot contain another assignment. Their instructions
    // are scalar, so the length of the body gives its cost per iteration.
    fn each(
        &mut self,
        len: usize,
        body: impl FnOnce(&mut Self, Register) -> Result<()>,
    ) -> Result<()> {
        let index = self.register(0., false);
        self.emit(Code::Loop, index.slot, [0, len, 0])?;
        let start = self.code.len();
        self.arrays.index = Some(index);
        body(self, index)?;
        self.arrays.index = None;
        let count = (self.code.len() - start) / 5;
        self.code[start - 1] = count;
        // emit already counted the header and one copy of the body.
        self.spend((len - 1).saturating_mul(count).saturating_add(len))
    }

    pub(super) fn array_update(
        &mut self,
        target: Span,
        value: &Value,
        prior: Option<usize>,
        key: &str,
    ) -> Result<usize> {
        let len = target.len;
        let base = self.scratch(len)?;
        match value.as_array().map(Vec::as_slice) {
            Some([op, expr]) if op == "each" => {
                self.each(len, |c, index| {
                    let v = c.expr(expr)?.check(target.bit, key)?;
                    c.emit(Code::Scatter, base, [index.slot, v.slot, len])
                })?;
            }
            Some([op, at, expr]) if op == "setAt" => {
                // Sparse writes retain prior state. Output scratch must be
                // cleared each step, including when the index is out of range.
                self.each(len, |c, index| {
                    let v = match prior {
                        Some(src) => c.calc(Code::Gather, target.bit, src, index.slot, len)?,
                        None => c.register(0., target.bit),
                    };
                    c.emit(Code::Scatter, base, [index.slot, v.slot, len])
                })?;
                let index = self.expr(at)?.check(false, "array index")?;
                let v = self.expr(expr)?.check(target.bit, key)?;
                self.emit(Code::Scatter, base, [index.slot, v.slot, len])?;
            }
            _ => return Err(format!("Expected each or setAt for logic array {key}")),
        }
        Ok(base)
    }
}
