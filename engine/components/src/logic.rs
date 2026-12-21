//! Compile the SDK's declarative state, timers and transitions to the same
//! five-word instructions as OIP Script. JavaScript callbacks never cross
//! the part sandbox. Preserve declaration order for state and mode indices.
use super::{Placement, Result, SLOTS, Value, array_length, json, name};
use std::collections::HashMap;
mod arrays;
use arrays::{Arrays, Span};

#[derive(Clone, Copy, PartialEq)]
#[repr(usize)]
enum Code {
    Input,
    Driven,
    Copy,
    Not,
    Add,
    Sub,
    Mul,
    Div,
    Lt,
    Le,
    Gt,
    Ge,
    Eq,
    Ne,
    And,
    Or,
    Select,
    Rising,
    Falling,
    Timer,
    Set,
    Output,
    Gather = 31,
    Scatter,
    Loop,
    InputRange,
    OutputRange,
    SetRange,
}

fn binary(kind: &str) -> Option<Code> {
    use Code::*;
    Some(match kind {
        "+" => Add,
        "-" => Sub,
        "*" => Mul,
        "/" => Div,
        "<" => Lt,
        "<=" => Le,
        ">" => Gt,
        ">=" => Ge,
        "==" => Eq,
        "!=" => Ne,
        "and" => And,
        "or" => Or,
        _ => return None,
    })
}

#[derive(Clone, Copy)]
struct Register {
    slot: usize,
    bit: bool,
}

impl Register {
    fn check(self, bit: bool, label: &str) -> Result<Self> {
        if self.bit != bit {
            return Err(format!(
                "Expected a {} for {label}",
                if bit { "boolean" } else { "number" }
            ));
        }
        Ok(self)
    }
}

fn checked_name(value: &Value) -> Result<&str> {
    name(value).ok_or_else(|| "Invalid logic name".into())
}

fn object<'a>(
    value: &'a Value,
    label: &str,
    keys: &[&str],
) -> Result<&'a serde_json::Map<String, Value>> {
    let obj = value
        .as_object()
        .ok_or_else(|| format!("Expected a logic {label} object"))?;
    for key in obj.keys() {
        if keys.is_empty() {
            if key.is_empty() || super::reserved(key) {
                return Err("Invalid logic name".into());
            }
        } else if !keys.contains(&key.as_str()) {
            return Err(format!("Unknown logic {label} field {key}"));
        }
    }
    Ok(obj)
}

fn entries<'a>(
    value: Option<&'a Value>,
    label: &str,
) -> Result<impl Iterator<Item = (&'a String, &'a Value)>> {
    let map = value.map(|v| object(v, label, &[])).transpose()?;
    Ok(map.into_iter().flatten())
}

fn literal(v: &Value) -> Result<(f64, bool)> {
    if let Some(b) = v.as_bool() {
        return Ok((f64::from(b), true));
    }
    Ok((
        v.as_f64()
            .ok_or("Expected a finite number or boolean in logic")?,
        false,
    ))
}

struct Compiler<'a, 'b> {
    placement: &'a Placement<'b>,
    fields: Vec<String>,
    field_bytes: usize,
    modes: Vec<String>,
    registers: Vec<f64>,
    code: Vec<usize>,
    inputs: Vec<Value>,
    outputs: Vec<Value>,
    refs: HashMap<(String, String), Register>,
    sources: HashMap<(bool, String), (usize, usize)>,
    input_width: usize,
    arrays: Arrays,
    work: usize,
    machine: Option<Register>,
}

impl Compiler<'_, '_> {
    fn register(&mut self, n: f64, bit: bool) -> Register {
        let slot = self.registers.len();
        self.registers.push(n);
        Register { slot, bit }
    }
    fn field(&mut self, name: String, n: f64, bit: bool) -> Result<Register> {
        self.field_bytes = self.field_bytes.saturating_add(name.len());
        if self.fields.len() >= SLOTS || self.field_bytes > 32 << 20 {
            return Err("Logic exceeds the stored field budget".into());
        }
        self.fields.push(name);
        Ok(self.register(n, bit))
    }
    fn spend(&mut self, cost: usize) -> Result<()> {
        self.work = self.work.saturating_add(cost);
        if self.work > 1 << 24 {
            return Err("Logic exceeds the scan work budget".into());
        }
        Ok(())
    }
    fn emit(&mut self, op: Code, dst: usize, inputs: [usize; 3]) -> Result<()> {
        if self.code.len() + self.arrays.loads.len() >= SLOTS * 5 || self.registers.len() > SLOTS {
            return Err("Logic exceeds the scan program budget".into());
        }
        self.spend(match op {
            Code::OutputRange | Code::SetRange => inputs[1],
            _ => 1,
        })?;
        self.code
            .extend([op as usize, dst, inputs[0], inputs[1], inputs[2]]);
        Ok(())
    }
    fn calc(&mut self, op: Code, bit: bool, a: usize, b: usize, c: usize) -> Result<Register> {
        let value = self.register(0., bit);
        self.emit(op, value.slot, [a, b, c])?;
        Ok(value)
    }
    fn mode(&self, key: &str) -> Result<usize> {
        self.modes
            .iter()
            .position(|n| n == key)
            .ok_or_else(|| format!("Unknown machine state {key}"))
    }
    fn active(&mut self, key: &str, machine: Register) -> Result<Register> {
        let mode = self.mode(key)?;
        let r = self.register(mode as f64, false);
        self.calc(Code::Eq, true, machine.slot, r.slot, 0)
    }
    fn port(&self, key: &str, dir: &str) -> Result<Value> {
        let ty = self.placement.def["params"][key]["stType"]
            .as_str()
            .filter(|t| matches!(*t, "BOOL" | "REAL" | "INT" | "DINT"))
            .ok_or_else(|| format!("Expected a boolean or numeric logic tag for {key}"))?;
        self.placement.tag_value(&json!(key), dir, ty)?;
        let mut port = json!({"type":ty,"tag":key});
        if let Some(length) = self.placement.def["params"][key].get("length") {
            port["length"] = array_length(length)?.into();
        }
        Ok(port)
    }
    fn source(&mut self, kind: &str, key: &str, subscript: Option<&Value>) -> Result<Register> {
        let previous = kind == "previous";
        let id = (previous, key.to_owned());
        let (port_id, index) = if let Some(&offset) = self.sources.get(&id) {
            offset
        } else {
            let mut port = self.port(key, if previous { "out" } else { "in" })?;
            if previous {
                port["previous"] = true.into();
            }
            let offset = (self.inputs.len(), self.input_width);
            self.input_width += arrays::width(&port);
            if self.input_width > SLOTS {
                return Err("Logic exceeds the input budget".into());
            }
            self.inputs.push(port);
            self.sources.insert(id, offset);
            offset
        };
        let port = &self.inputs[port_id];
        let bit = port["type"] == "BOOL";
        if let Some(n) = port["length"].as_u64() {
            let at = subscript.ok_or_else(|| {
                format!("Expected a scalar tag for {key}, use an index for an array")
            })?;
            let mode = if kind == "driven" {
                2
            } else {
                usize::from(bit)
            };
            let range = self.input_range(index, n as usize, mode)?;
            return self.gather(range, at);
        }
        if subscript.is_some() {
            return Err(format!("Expected an array tag for {key}"));
        }
        if kind == "driven" {
            self.calc(Code::Driven, true, index, 0, 0)
        } else {
            self.calc(Code::Input, bit, index, usize::from(bit), 0)
        }
    }
    fn expr(&mut self, value: &Value) -> Result<Register> {
        if value.is_number() || value.is_boolean() {
            let (n, bit) = literal(value)?;
            return Ok(self.register(n, bit));
        }
        let x = value.as_array().ok_or("Invalid logic expression")?;
        let kind = x
            .first()
            .and_then(Value::as_str)
            .ok_or("Invalid logic expression")?;
        if x.len() == 1 && kind == "index" {
            return self
                .arrays
                .index
                .ok_or_else(|| "Logic index requires an each expression".into());
        }
        if x.len() == 3 && kind == "state" {
            let key = checked_name(&x[1])?;
            let span = *self
                .arrays
                .state
                .get(key)
                .ok_or_else(|| format!("Expected an array state for {key}"))?;
            return self.gather(span, &x[2]);
        }
        if matches!(x.len(), 2 | 3) && matches!(kind, "input" | "driven" | "previous") {
            return self.source(kind, checked_name(&x[1])?, x.get(2));
        }
        if x.len() == 2 && binary(kind).is_none() && kind != "if" {
            if kind == "not" {
                let a = self.expr(&x[1])?.check(true, kind)?;
                return self.calc(Code::Not, true, a.slot, 0, 0);
            }
            let key = checked_name(&x[1])?;
            if kind == "param" {
                let ty = self.placement.def["params"][key]["type"]
                    .as_str()
                    .filter(|t| matches!(*t, "boolean" | "number"))
                    .ok_or_else(|| format!("Expected a boolean or number parameter for {key}"))?;
                let (n, bit) = literal(self.placement.param(&x[1], ty)?)?;
                return Ok(self.register(n, bit));
            }
            if kind == "in"
                && let Some(machine) = self.machine
            {
                return self.active(key, machine);
            }
            return self
                .refs
                .get(&(kind.to_owned(), key.to_owned()))
                .copied()
                .ok_or_else(|| format!("Unknown logic reference {kind} {key}"));
        }
        if x.len() == 3
            && let Some(code) = binary(kind)
        {
            let lhs = self.expr(&x[1])?;
            let bit = match code {
                Code::Eq | Code::Ne => lhs.bit,
                Code::And | Code::Or => true,
                _ => false,
            };
            let a = lhs.check(bit, kind)?;
            let b = self.expr(&x[2])?.check(bit, kind)?;
            return self.calc(code, code as usize >= Code::Lt as usize, a.slot, b.slot, 0);
        }
        if x.len() == 4 && kind == "if" {
            let cond = self.expr(&x[1])?.check(true, kind)?;
            let yes = self.expr(&x[2])?;
            let no = self.expr(&x[3])?.check(yes.bit, kind)?;
            return self.calc(Code::Select, yes.bit, cond.slot, yes.slot, no.slot);
        }
        Err(format!(
            "Invalid logic operator or argument count for {kind}"
        ))
    }

    fn declarations(&mut self, c: &Value) -> Result<()> {
        if let Some(machine) = c.get("machine") {
            object(machine, "machine", &["initial", "states"])?;
            let states = object(&machine["states"], "machine states", &[])?;
            if states.len() > 64 {
                return Err("Logic supports at most 64 machine states".into());
            }
            self.modes = states.keys().cloned().collect();
            let id = self.mode(checked_name(&machine["initial"])?)?;
            self.machine = Some(self.field("machine".into(), id as f64, false)?);
        }
        for (name, initial) in entries(c.get("state"), "state")? {
            if initial.is_object() {
                self.array_state(name, initial)?;
                continue;
            }
            let (n, bit) = literal(initial)?;
            let ty = if bit { "boolean" } else { "number" };
            let r = self.field(format!("{ty}:{name}"), n, bit)?;
            self.refs.insert(("state".into(), name.clone()), r);
        }
        // All persistent fields precede the first temporary. This prefix
        // is the only state that survives a checkpoint or a script reload.
        let mut edges = Vec::new();
        for (key, edge) in entries(c.get("edges"), "edges")? {
            object(edge, &format!("edge {key}"), &["on", "when"])?;
            let on = edge["on"]
                .as_str()
                .filter(|s| matches!(*s, "rising" | "falling"))
                .ok_or_else(|| format!("Invalid edge direction for {key}"))?;
            let last = self.field(format!("{on}:{key}"), 0., true)?;
            edges.push((key, &edge["when"], on, last));
        }
        let mut timers = Vec::new();
        for (key, timer) in entries(c.get("timers"), "timers")? {
            object(timer, &format!("timer {key}"), &["seconds", "when"])?;
            let t = &timer["seconds"];
            let seconds = if t
                .as_array()
                .is_some_and(|a| a.len() == 2 && a[0] == "param")
            {
                checked_name(&t[1])?;
                self.placement.numeric(&t[1])?
            } else {
                t.as_f64().unwrap_or(0.)
            };
            if seconds <= 0. {
                return Err(format!("Expected positive seconds for timer {key}"));
            }
            let elapsed = self.field(format!("timer:{key}"), 0., false)?;
            timers.push((key, &timer["when"], seconds, elapsed));
        }
        for (key, when, on, last) in edges {
            let code = if on == "rising" {
                Code::Rising
            } else {
                Code::Falling
            };
            let cond = self.expr(when)?.check(true, key)?;
            let edge = self.calc(code, true, cond.slot, last.slot, 0)?;
            self.refs.insert(("edge".into(), key.clone()), edge);
        }
        for (key, when, seconds, elapsed) in timers {
            let cond = self.expr(when)?.check(true, key)?;
            let limit = self.register(seconds, false);
            let timer = self.calc(Code::Timer, true, cond.slot, elapsed.slot, limit.slot)?;
            self.refs.insert(("timer".into(), key.clone()), timer);
        }
        Ok(())
    }

    fn scan(&mut self, c: &Value) -> Result<()> {
        let mut updates = Vec::new();
        let mut ranges = Vec::new();
        for (name, x) in entries(c.get("next"), "next")? {
            if let Some(&target) = self.arrays.state.get(name) {
                let source = self.array_update(target, x, Some(target.base), name)?;
                ranges.push((target, source));
                continue;
            }
            let target = *self
                .refs
                .get(&("state".into(), name.clone()))
                .ok_or_else(|| format!("Unknown logic state {name}"))?;
            let mut source = self.expr(x)?.check(target.bit, name)?;
            // Simultaneous assignments must all read the old values.
            if source.slot < self.fields.len() {
                source = self.calc(Code::Copy, source.bit, source.slot, 0, 0)?;
            }
            updates.push((target, source));
        }
        if let Some(machine) = self.machine {
            let mut source = machine;
            for (key, list) in entries(c["machine"].get("states"), "machine states")? {
                let transitions = list
                    .as_array()
                    .ok_or_else(|| format!("Expected transitions for {key}"))?;
                if transitions.is_empty() {
                    continue;
                }
                let active = self.active(key, machine)?;
                // First enabled transition wins, at most one per step.
                for t in transitions.iter().rev() {
                    object(t, &format!("transition from {key}"), &["when", "to"])?;
                    let cond = self.expr(&t["when"])?.check(true, key)?;
                    let guard = self.calc(Code::And, true, active.slot, cond.slot, 0)?;
                    let mode = self.mode(checked_name(&t["to"])?)?;
                    let next = self.register(mode as f64, false);
                    source = self.calc(Code::Select, false, guard.slot, next.slot, source.slot)?;
                }
            }
            updates.push((machine, source));
        }
        for (target, source) in updates {
            self.emit(Code::Set, target.slot, [source.slot, 0, 0])?;
        }
        for (target, source) in ranges {
            self.emit(Code::SetRange, target.base, [source, target.len, 0])?;
        }
        let outputs = object(&c["outputs"], "outputs", &[])?;
        if outputs.is_empty() {
            return Err("Logic requires at least one output".into());
        }
        let mut offset = 0;
        for (key, x) in outputs {
            let port = self.port(key, "out")?;
            let len = arrays::width(&port);
            if offset + len > SLOTS {
                return Err("Logic exceeds the output budget".into());
            }
            let bit = port["type"] == "BOOL";
            if port.get("length").is_some() {
                let target = Span {
                    base: offset,
                    len,
                    bit,
                };
                let source = self.array_update(target, x, None, key)?;
                self.emit(Code::OutputRange, offset, [source, len, 0])?;
            } else {
                let source = self.expr(x)?.check(bit, key)?;
                self.emit(Code::Output, offset, [source.slot, 0, 0])?;
            }
            offset += len;
            self.outputs.push(port);
        }
        Ok(())
    }
}

/// Keep array ports compact until the placement resolves their tag names.
pub(super) fn compile(p: &mut Placement<'_>, c: &Value) -> Result<Value> {
    let key = name(&c["name"]).ok_or("Invalid logic name")?;
    if !p.logic.insert(key.to_owned()) {
        return Err(format!("Duplicate logic component {key}"));
    }
    object(
        c,
        "component",
        &[
            "kind", "name", "state", "next", "edges", "timers", "machine", "outputs",
        ],
    )?;
    let mut compiler = Compiler {
        placement: p,
        fields: Vec::new(),
        field_bytes: 0,
        modes: Vec::new(),
        registers: Vec::new(),
        code: Vec::new(),
        inputs: Vec::new(),
        outputs: Vec::new(),
        refs: HashMap::new(),
        sources: HashMap::new(),
        input_width: 0,
        arrays: Arrays::default(),
        work: 0,
        machine: None,
    };
    compiler.declarations(c)?;
    compiler.scan(c)?;
    if !compiler.arrays.loads.is_empty() {
        compiler.arrays.loads.append(&mut compiler.code);
        compiler.code = compiler.arrays.loads;
    }
    Ok(json!({
        "kind":"logic", "name":c["name"], "fields":compiler.fields, "modes":compiler.modes,
        "registers":compiler.registers, "code":compiler.code,
        "inputs":compiler.inputs, "outputs":compiler.outputs
    }))
}
