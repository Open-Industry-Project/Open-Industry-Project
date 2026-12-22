//! OIP Script emits rig links, SDK component declarations and five-word logic instructions.
//! Keep expression slices until all fields and machine modes are known, then
//! emit each expression directly into the scan phase where it runs.

#[cfg(test)]
mod algorithms_test;
mod capabilities;
mod components;
mod controllers;
mod draw;
mod drawings;
mod expr;
mod functions;
mod geometry;
mod index;
mod io;
mod lex;
mod metadata;
mod physical;
mod scan;
#[cfg(test)]
mod scan_test;
mod spatial;
mod tables;
#[cfg(test)]
mod tests;
mod values;
mod wire;

pub use capabilities::capabilities;
pub use wire::compile_bytes;

use capabilities::{code, limits};
use lex::{Token, Tokens};
use oip_drawing::Op;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

struct Error {
    code: &'static str,
    offset: usize,
    message: String,
}
type Result<T> = std::result::Result<T, Error>;

pub fn compile(source: &str) -> String {
    compile_value(source).to_string()
}

/// The scene compiler consumes the declaration without a JSON round trip.
/// Diagnostics use editor columns in UTF-16 code units.
pub fn compile_value(source: &str) -> Value {
    compile_declaration(source, false).0
}

/// The second value describes the persistent registers for a live world.
/// Leave it out of the SDK declaration and return null when there is no logic.
pub fn compile_for_reload(source: &str) -> (Value, Value) {
    compile_declaration(source, true)
}

fn compile_declaration(source: &str, keep_layout: bool) -> (Value, Value) {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let (mut result, layout) = match lex::lex(source)
        .and_then(|tokens| Compiler::default().build(source, Tokens(&tokens), keep_layout))
    {
        Ok(script) => script,
        Err(error) => {
            let mut diagnostic = location(source, error.offset);
            diagnostic["code"] = json!(error.code);
            diagnostic["error"] = json!(error.message);
            (diagnostic, Value::Null)
        }
    };
    // Match the wire order when the host enables serde_json preserve_order.
    result.sort_all_objects();
    (result, layout)
}

fn location(source: &str, offset: usize) -> Value {
    let prefix = &source[..offset];
    let line = prefix.matches(['\r', '\n']).count() + 1 - prefix.matches("\r\n").count();
    let column = prefix
        .rsplit(['\r', '\n'])
        .next()
        .unwrap_or_default()
        .encode_utf16()
        .count()
        + 1;
    json!({"line": line, "column": column})
}

/// The line of each offset, counted as `location` does.
fn lines(source: &str, offsets: impl Iterator<Item = usize>) -> Vec<usize> {
    let breaks = source.match_indices(['\r', '\n']);
    let breaks = breaks.filter(|&(i, c)| c == "\n" || !source[i..].starts_with("\r\n"));
    let ends: Vec<_> = breaks.map(|(i, _)| i).collect();
    offsets
        .map(|offset| ends.partition_point(|&end| end < offset) + 1)
        .collect()
}

fn encode(mut result: Value) -> String {
    // Native dependencies can enable serde_json's preserve_order feature.
    result.sort_all_objects();
    result.to_string()
}

#[derive(Clone, Copy)]
struct Reg {
    slot: usize,
    bit: bool,
}

impl Reg {
    fn check(self, at: Token, bit: bool) -> Result<Self> {
        if self.bit != bit {
            return Err(at.error(
                code::TYPE_MISMATCH,
                if bit {
                    "Expected a boolean"
                } else {
                    "Expected a number"
                },
            ));
        }
        Ok(self)
    }
}

#[derive(Clone, Copy)]
enum Symbol {
    Input(usize, bool),
    Output(usize, bool),
    Param(Reg, usize),
    State(usize),
    Event(Reg),
}

#[derive(Default)]
struct Compiler<'a> {
    symbols: BTreeMap<&'a str, Symbol>,
    types: values::Types<'a>,
    functions: functions::Functions<'a>,
    draw: Option<draw::Scope<'a>>,
    states: Vec<values::Val>,
    io: io::Ports<'a>,
    indices: BTreeMap<&'a str, Reg>,
    constant_index: bool,
    expansion: usize,
    params: serde_json::Map<String, Value>,
    inputs: Vec<Value>,
    outputs: Vec<Value>,
    bindings: Vec<Value>,
    fields: Vec<String>,
    field_bytes: usize,
    modes: Vec<&'a str>,
    registers: Vec<f64>,
    constants: BTreeMap<(bool, u64), Reg>,
    code: Vec<usize>,
}

type Event<'a> = (Token<'a>, Op, &'static str, Tokens<'a>);

// Allocate history in the original order, then evaluate each event once,
// after its dependencies. Prefer the original order for independent events.
fn event_order(events: &[(Token, Op, usize, Tokens)]) -> Result<Vec<usize>> {
    let names: BTreeMap<_, _> = events
        .iter()
        .enumerate()
        .map(|(i, e)| (e.0.text, i))
        .collect();
    let mut readers = vec![Vec::new(); events.len()];
    let mut pending = vec![0usize; events.len()];
    let mut ready = BTreeSet::new();
    for (i, (_, _, _, body)) in events.iter().enumerate() {
        for (j, token) in body.0.iter().enumerate() {
            if !token.is_name()
                || (j > 0 && body.0[j - 1].text == ".")
                || (j >= 2 && body.0[j - 2].text == "in" && body.0[j - 1].text == "(")
                || body.0.get(j + 1).is_some_and(|t| t.text == "(")
            {
                continue;
            }
            if let Some(&source) = names.get(token.text) {
                pending[i] += 1;
                readers[source].push(i);
            }
        }
        if pending[i] == 0 {
            ready.insert(i);
        }
    }
    let mut order = Vec::with_capacity(events.len());
    while let Some(i) = ready.pop_first() {
        order.push(i);
        for &j in &readers[i] {
            pending[j] -= 1;
            if pending[j] == 0 {
                ready.insert(j);
            }
        }
    }
    if let Some(i) = pending.iter().position(|&n| n != 0) {
        let id = events[i].0;
        return Err(id.error(
            code::INVALID_VALUE,
            format!(
                "Edge or timer '{}' depends on a cycle. Use state to delay feedback by one step",
                id.text
            ),
        ));
    }
    Ok(order)
}

#[derive(Default)]
struct Body<'a> {
    geometry: Vec<Tokens<'a>>,
    devices: Vec<(Token<'a>, Tokens<'a>)>,
    joints: Vec<(Token<'a>, Tokens<'a>)>,
    lamps: Vec<(Token<'a>, Tokens<'a>)>,
    passive: Option<Token<'a>>,
    controller: Option<(Token<'a>, Option<Value>)>,
    drawing: Option<Token<'a>>,
    draw: Option<(Token<'a>, Tokens<'a>)>,
    unit: Option<(Token<'a>, Tokens<'a>)>,
    order: Vec<&'a str>,
    ports: Vec<Token<'a>>,
    indexed: Vec<scan::Assignment<'a>>,
    logic: Option<Token<'a>>,
    string_param: Option<Token<'a>>,
    locals: Vec<(Token<'a>, values::Ty, Tokens<'a>)>,
    settings: Vec<(Token<'a>, bool, f64)>,
    edges: Vec<Event<'a>>,
    timers: Vec<Event<'a>>,
    transitions: Vec<(usize, usize, Tokens<'a>)>,
    updates: Vec<(Token<'a>, Tokens<'a>)>,
    writes: Vec<(Token<'a>, Tokens<'a>)>,
}

impl<'a> Compiler<'a> {
    fn parse(&mut self, mut tokens: Tokens<'a>) -> Result<Body<'a>> {
        tokens.expect("{")?;
        let mut body = Body::default();
        let mut names = BTreeMap::new();
        let mut assigned = BTreeSet::new();
        while !tokens.take("}") {
            let keyword = tokens.next();
            if keyword.text.is_empty() {
                return Err(keyword.error(code::SYNTAX, "Expected '}'"));
            }
            if keyword.text == "geometry" {
                if !body.geometry.is_empty() {
                    return Err(
                        keyword.error(code::DUPLICATE, "Only one geometry block is allowed")
                    );
                }
                tokens.expect("{")?;
                while !tokens.take("}") {
                    if body.geometry.len() == limits::LINKS {
                        return Err(tokens
                            .peek()
                            .error(code::LIMIT, "Geometry exceeds 64 links"));
                    }
                    body.geometry.push(tokens.body()?);
                }
                if body.geometry.is_empty() {
                    return Err(keyword.error(code::SYNTAX, "Expected a link in geometry"));
                }
                continue;
            }
            if keyword.text == "draw" {
                if body.drawing.is_some() || body.draw.is_some() {
                    return Err(keyword.error(code::DUPLICATE, "Only one drawing is allowed"));
                }
                body.draw = Some((keyword, tokens.block()?));
                continue;
            }
            if keyword.text == "drawing" {
                if body.draw.is_some() || body.drawing.replace(tokens.name()?).is_some() {
                    return Err(keyword.error(code::DUPLICATE, "Only one drawing is allowed"));
                }
                tokens.expect(";")?;
                continue;
            }
            if keyword.text == "controller" {
                let kind = tokens.name()?;
                let arm = if tokens.peek().text == "{" {
                    Some(controllers::arm(kind, &mut tokens)?)
                } else {
                    None
                };
                if body.controller.replace((kind, arm)).is_some() {
                    return Err(keyword.error(code::DUPLICATE, "Only one controller is allowed"));
                }
                tokens.expect(";")?;
                continue;
            }
            if keyword.text == "passive" {
                if body.passive.replace(keyword).is_some() {
                    return Err(keyword.error(code::DUPLICATE, "Duplicate passive declaration"));
                }
                tokens.expect(";")?;
                continue;
            }
            if keyword.text == "for" {
                body.logic.get_or_insert(keyword);
                scan::parse_loop(&mut tokens, &mut vec![], &mut body.indexed)?;
                continue;
            }
            if keyword.text == "component" {
                body.devices.push((tokens.name()?, tokens.body()?));
                continue;
            }
            if keyword.text == "unit" {
                if body.unit.is_some() {
                    return Err(keyword.error(code::DUPLICATE, "Duplicate unit declaration"));
                }
                body.unit = Some((keyword, tokens.body()?));
                continue;
            }
            if matches!(keyword.text, "joint" | "lamp") {
                let entry = if keyword.text == "joint" {
                    &mut body.joints
                } else {
                    &mut body.lamps
                };
                let label = tokens.next();
                tokens.expect("=")?;
                entry.push((label, tokens.body()?));
                continue;
            }
            if matches!(
                keyword.text,
                "machine" | "next" | "state" | "edge" | "timer"
            ) {
                body.logic.get_or_insert(keyword);
            }
            let id = tokens.name()?;
            if !matches!(keyword.text, "machine" | "next" | "write")
                && names.insert(id.text, id).is_some()
            {
                return Err(id.error(
                    code::DUPLICATE,
                    format!("Duplicate declaration of '{}'", id.text),
                ));
            }
            if matches!(keyword.text, "param" | "input" | "output") {
                body.order.push(id.text);
            }
            match keyword.text {
                "record" => self.types.record(id, &mut tokens)?,
                "fn" => self.function(id, &mut tokens)?,
                "machine" => {
                    if !self.modes.is_empty() {
                        return Err(keyword.error(code::LIMIT, "Only one machine is allowed"));
                    }
                    self.mode(id)?;
                    tokens.expect("{")?;
                    while !tokens.take("}") {
                        let from = self.mode(tokens.name()?)?;
                        tokens.expect("->")?;
                        let to = self.mode(tokens.name()?)?;
                        tokens.expect("when")?;
                        body.transitions.push((from, to, tokens.body()?));
                    }
                }
                "next" | "write" => {
                    if matches!(tokens.peek().text, "[" | ".") {
                        body.logic.get_or_insert(keyword);
                        body.indexed
                            .push(scan::Assignment::new(keyword, id, &mut tokens, &[])?);
                        continue;
                    }
                    if !assigned.insert(id.text) {
                        return Err(id.error(
                            code::DUPLICATE,
                            format!("Duplicate assignment to '{}'", id.text),
                        ));
                    }
                    tokens.expect("=")?;
                    let list = if keyword.text == "next" {
                        &mut body.updates
                    } else {
                        &mut body.writes
                    };
                    list.push((id, tokens.body()?));
                }
                "input" | "output" => {
                    body.ports.push(id);
                    self.port(id, keyword.text == "input", &mut tokens)?;
                }
                "state" => {
                    tokens.expect(":")?;
                    let ty = self.types.read(&mut tokens)?;
                    tokens.expect("=")?;
                    body.locals.push((id, ty, tokens.body()?));
                }
                "param" => {
                    tokens.expect(":")?;
                    let ty = tokens.next();
                    tokens.expect("=")?;
                    if matches!(
                        ty.text,
                        "string" | "enum" | "color" | "partRef" | "numberList"
                    ) {
                        let value = if ty.text == "numberList" {
                            tables::rows(&mut tokens)?
                        } else {
                            Value::String(tokens.next().string()?)
                        };
                        body.string_param.get_or_insert(id);
                        self.params
                            .insert(id.text.into(), json!({"type":ty.text, "default":value}));
                    } else {
                        let (bit, value) = initial(ty, &mut tokens)?;
                        let default = if bit {
                            json!(value != 0.)
                        } else {
                            json!(value)
                        };
                        self.params
                            .insert(id.text.into(), json!({"type":kind(bit), "default":default}));
                        body.settings.push((id, bit, value));
                    }
                    self.metadata(id, &mut tokens)?;
                    tokens.expect(";")?;
                }
                "edge" | "timer" => {
                    tokens.expect("=")?;
                    let call = tokens.next();
                    let (op, field) = match (keyword.text, call.text) {
                        ("edge", "rising") => (Op::Rising, "rising"),
                        ("edge", "falling") => (Op::Falling, "falling"),
                        ("timer", "after") => (Op::Timer, "timer"),
                        ("edge", _) => {
                            return Err(call.error(code::SYNTAX, "Expected rising or falling"));
                        }
                        _ => return Err(call.error(code::SYNTAX, "Expected after")),
                    };
                    tokens.expect("(")?;
                    let list = if keyword.text == "edge" {
                        &mut body.edges
                    } else {
                        &mut body.timers
                    };
                    list.push((id, op, field, tokens.body()?));
                }
                _ => {
                    return Err(
                        keyword.error(code::SYNTAX, "Expected a declaration, next or write")
                    );
                }
            }
        }
        if !tokens.peek().text.is_empty() {
            return Err(tokens
                .peek()
                .error(code::SYNTAX, "Unexpected text after script"));
        }
        for item in &body.indexed {
            if assigned.contains(item.id.text) {
                return Err(item
                    .id
                    .error(code::DUPLICATE, "Cannot mix whole and indexed assignments"));
            }
        }
        self.validate_cell_tags()?;
        // Row names, programs and handles can refer to later declarations.
        for key in &body.order {
            if self.params[*key]["type"] == "numberList" {
                tables::validate(names[key], &self.params)?;
            }
        }
        Ok(body)
    }

    fn build(
        mut self,
        source: &str,
        mut tokens: Tokens<'a>,
        keep_layout: bool,
    ) -> Result<(Value, Value)> {
        tokens.expect("oip")?;
        let name = tokens.name()?;
        let mut script = self.parse(tokens)?;
        let unit = if let Some((owner, args)) = script.unit {
            script.passive.get_or_insert(owner);
            Some(self.unit(owner, args)?)
        } else {
            None
        };
        let geometry = self.geometry(source, &script.geometry)?;
        let draw = script
            .draw
            .map(|(at, body)| self.draw_program(source, at, body))
            .transpose()?;
        let drawing = script.drawing.map(|at| self.drawing(at)).transpose()?;
        let order = std::mem::take(&mut script.order);
        let controller = script
            .controller
            .take()
            .map(|(at, arm)| self.controller(at, arm, &script))
            .transpose()?;
        let physical = if controller.is_some() {
            None
        } else {
            self.physical(source, &mut script)?
        };
        let logic = !script.writes.is_empty()
            || script.logic.is_some()
            || (physical.is_none() && !script.ports.is_empty());
        if let Some(at) = script.passive
            && (physical.is_some() || logic || !script.ports.is_empty())
        {
            return Err(at.error(
                code::INVALID_TARGET,
                "A passive part cannot declare ports, devices or logic",
            ));
        }
        let mut layout = Value::Null;
        let mut result = if controller.is_none()
            && (logic
                || (physical.is_none()
                    && geometry.is_none()
                    && draw.is_none()
                    && script.passive.is_none()))
        {
            if physical.is_some() || draw.is_some() || drawing.is_some() {
                script.string_param = None;
            }
            if keep_layout {
                layout = self.types.state_layout(&script, &self.modes);
            }
            self.logic(name, script)?
        } else {
            json!({"params": self.params})
        };
        if let Some((components, locations, targets)) = physical {
            result["components"] = Value::Array(components);
            result["locations"] = locations;
            result["targets"] = targets;
        }
        result["paramOrder"] = json!(order);
        if let Some((program, lines)) = draw {
            result["draw"] = program;
            result["drawLines"] = lines;
        }
        if let Some(drawing) = drawing {
            result["drawing"] = drawing;
        }
        if let Some(binding) = controller {
            result["controller"] = binding;
        }
        if let Some(unit) = unit {
            result["unit"] = unit;
        }
        if let Some(links) = geometry {
            result["geometry"] = links;
        }
        // Calls in the emitted program have already checked their bodies.
        self.check_functions()?;
        Ok((result, layout))
    }

    fn logic(&mut self, name: Token, script: Body<'a>) -> Result<Value> {
        if let Some(id) = script.string_param {
            return Err(id.error(
                code::TYPE_MISMATCH,
                "String parameters require a physical component",
            ));
        }
        if self.outputs.len() < limits::MIN_OUTPUTS {
            return Err(name.error(code::LIMIT, "Logic requires at least one output"));
        }

        // The device saves only a contiguous prefix of persistent registers.
        // Keep the SDK field names so a live edit can restore each by name.
        if !self.modes.is_empty() {
            self.field(name, "machine".into(), false, 0.)?;
        }
        for (id, ty, mut init) in script.locals {
            if self.fields.len() + self.types.width(ty) > limits::FIELDS {
                return Err(id.error(code::LIMIT, "Logic exceeds the stored field budget"));
            }
            let mut regs = vec![];
            self.initial_state(id, id.text, ty, &mut init, &mut regs)?;
            init.expect(";")?;
            self.symbols
                .insert(id.text, Symbol::State(self.states.len()));
            self.states.push(values::Val { ty, regs });
        }
        let mut events = Vec::new();
        for (id, op, kind, body) in script.edges.into_iter().chain(script.timers) {
            let history = self.field(id, format!("{kind}:{}", id.text), false, 0.)?;
            events.push((id, op, history.slot, body));
        }
        for (id, bit, value) in script.settings {
            let reg = self.register(bit, value);
            self.symbols
                .insert(id.text, Symbol::Param(reg, self.bindings.len()));
            self.bindings
                .push(json!({"key": id.text, "slot": reg.slot, "positive": false}));
        }
        for index in event_order(&events)? {
            let (id, op, history, mut body) = events[index];
            let seconds = if matches!(op, Op::Timer) {
                self.seconds(&mut body)?
            } else {
                0
            };
            let at = body.peek();
            let test = self.expr(&mut body, 0, 0)?.check(at, true)?;
            body.expect(")")?;
            body.expect(";")?;
            let event = self.calc(id, op, true, test.slot, history, seconds)?;
            self.symbols.insert(id.text, Symbol::Event(event));
        }

        let mut state_ranges = self.indexed(&script.indexed, false)?;
        let mut commit = Vec::new();
        for (id, body) in script.updates {
            let Some(&Symbol::State(target)) = self.symbols.get(id.text) else {
                return Err(id.error(
                    code::INVALID_TARGET,
                    format!("Expected a state for next '{}'", id.text),
                ));
            };
            let mut body = body;
            let at = body.peek();
            let value = self.expr(&mut body, 0, 0)?;
            body.expect(";")?;
            self.types.require(at, value.ty, self.states[target].ty)?;
            if value.regs.len() > 1 {
                let width = value.regs.len();
                let mut base = self.dense(id, &value.regs)?;
                if base < self.fields.len() {
                    base = self.scratch(id, Some(base), width)?;
                }
                state_ranges.push((id, self.states[target].regs[0].slot, base, width));
                continue;
            }
            for (i, mut source) in value.regs.into_iter().enumerate() {
                // A direct copy between locals must sample before the first Set.
                if source.slot < self.fields.len() {
                    source = self.calc(id, Op::Copy, source.bit, source.slot, 0, 0)?;
                }
                commit.push((id, self.states[target].regs[i].slot, source.slot));
            }
        }
        if !self.modes.is_empty() {
            let mut selected = 0; // machine field
            let mut active = vec![None; self.modes.len()];
            // The first enabled transition overrides all later choices.
            for (from, to, body) in script.transitions.into_iter().rev() {
                let at = body.peek();
                let condition = self.expression(body, true)?;
                let in_mode = match active[from] {
                    Some(slot) => slot,
                    None => {
                        let slot = self.in_mode(at, from)?.slot;
                        active[from] = Some(slot);
                        slot
                    }
                };
                let guard = self.calc(at, Op::And, true, in_mode, condition.slot, 0)?;
                let target = self.register(false, to as f64);
                selected = self
                    .calc(at, Op::Select, false, guard.slot, target.slot, selected)?
                    .slot;
            }
            commit.push((name, 0, selected));
        }
        for (at, dst, src) in commit {
            self.emit(at, Op::Set, dst, src, 0, 0)?;
        }
        for (at, target, base, width) in state_ranges {
            self.extra(at, scan::COMMIT_RANGE, target, base, width, 0)?;
        }
        self.indexed(&script.indexed, true)?;
        for (id, body) in script.writes {
            let Some(&Symbol::Output(index, bit)) = self.symbols.get(id.text) else {
                return Err(id.error(
                    code::INVALID_TARGET,
                    format!("Expected an output for write '{}'", id.text),
                ));
            };
            if self.params[id.text]["stType"] == "STRING" {
                return Err(id.error(code::TYPE_MISMATCH, io::TEXT_PORT));
            }
            if let Some(&ty) = self.io.arrays.get(id.text) {
                let mut tokens = body;
                let value = self.expr(&mut tokens, 0, 0)?;
                tokens.expect(";")?;
                self.types.require(id, value.ty, ty)?;
                let base = self.dense(id, &value.regs)?;
                self.extra(id, scan::OUTPUT_RANGE, index, base, value.regs.len(), 0)?;
                continue;
            }
            let value = self.expression(body, bit)?;
            self.emit(id, Op::Output, index, value.slot, 0, 0)?;
        }
        self.load_inputs();
        self.check_scan(name)?;
        if self.registers.len() > limits::REGISTERS {
            return Err(name.error(code::LIMIT, "Logic exceeds the register limit"));
        }
        Ok(json!({
            "params": self.params, "bindings": self.bindings,
            "program": {
                "kind": "logic", "name": name.text, "inputs": self.inputs, "outputs": self.outputs,
                "fields": self.fields, "modes": self.modes, "registers": self.registers, "code": self.code
            }
        }))
    }

    fn seconds(&mut self, tokens: &mut Tokens) -> Result<usize> {
        let at = tokens.next();
        let slot = if at.is_name() {
            let Some(&Symbol::Param(reg, index)) = self.symbols.get(at.text) else {
                return Err(at.error(
                    code::INVALID_TARGET,
                    format!(
                        "Expected a timer duration or number parameter, found '{}'",
                        at.text
                    ),
                ));
            };
            let slot = reg.check(at, false)?.slot;
            self.bindings[index]["positive"] = json!(true);
            slot
        } else if at.text == "-" {
            return Err(at.error(code::INVALID_VALUE, "Expected positive seconds for timer"));
        } else {
            self.register(false, at.number()?).slot
        };
        if self.registers[slot] <= 0. {
            return Err(at.error(code::INVALID_VALUE, "Expected positive seconds for timer"));
        }
        tokens.expect(",")?;
        Ok(slot)
    }

    fn mode(&mut self, id: Token<'a>) -> Result<usize> {
        if let Some(index) = self.modes.iter().position(|&s| s == id.text) {
            return Ok(index);
        }
        if self.modes.len() == limits::MODES {
            return Err(id.error(code::LIMIT, "Logic supports at most 64 machine states"));
        }
        self.modes.push(id.text);
        Ok(self.modes.len() - 1)
    }

    // Share literals across unrolled iterations. A parameter or a state field
    // must always keep its own slot, even if its default matches a literal.
    fn literal(&mut self, bit: bool, value: f64) -> Reg {
        let key = (bit, value.to_bits());
        if let Some(&reg) = self.constants.get(&key) {
            return reg;
        }
        let reg = self.register(bit, value);
        self.constants.insert(key, reg);
        reg
    }

    fn register(&mut self, bit: bool, value: f64) -> Reg {
        self.registers.push(value);
        Reg {
            slot: self.registers.len() - 1,
            bit,
        }
    }

    fn field(&mut self, at: Token, key: String, bit: bool, initial: f64) -> Result<Reg> {
        self.field_bytes += key.len();
        if self.fields.len() == limits::FIELDS || self.field_bytes > limits::FIELD_BYTES {
            return Err(at.error(code::LIMIT, "Logic exceeds the stored field budget"));
        }
        self.fields.push(key);
        Ok(self.register(bit, initial))
    }

    fn emit(&mut self, at: Token, op: Op, dst: usize, a: usize, b: usize, c: usize) -> Result<()> {
        if let Some(scope) = &mut self.draw {
            if self.code.len() == limits::DRAW_INSTRUCTIONS * 5 {
                return Err(at.error(code::LIMIT, "Drawing exceeds 4096 instructions"));
            }
            scope.offsets.push(at.offset);
        } else if self.code.len() == limits::INSTRUCTIONS * 5 {
            return Err(at.error(code::LIMIT, "Logic exceeds the instruction budget"));
        }
        // The scan has its own numbers for these. The enum's are taken there.
        let word = match op {
            Op::Floor if self.draw.is_none() => scan::FLOOR,
            Op::Atan2 if self.draw.is_none() => scan::ATAN2,
            _ => op as usize,
        };
        self.code.extend([word, dst, a, b, c]);
        Ok(())
    }

    fn calc(&mut self, at: Token, op: Op, bit: bool, a: usize, b: usize, c: usize) -> Result<Reg> {
        if (self.draw.is_some() || self.constant_index)
            && let Some(reg) = self.fold(op, bit, a, b, c)
        {
            return Ok(reg);
        }
        let reg = self.register(bit, 0.);
        self.emit(at, op, reg.slot, a, b, c)?;
        Ok(reg)
    }
}

fn kind(bit: bool) -> &'static str {
    if bit { "boolean" } else { "number" }
}

const BOOL: &str = "bool";
const NUMBER: &str = "number";
const PORT_TYPES: &[(&str, &str)] = &[
    (BOOL, "BOOL"),
    (NUMBER, "REAL"),
    ("real", "REAL"),
    ("int", "INT"),
    ("dint", "DINT"),
];

fn initial(ty: Token, tokens: &mut Tokens) -> Result<(bool, f64)> {
    let value = match ty.text {
        BOOL => {
            let t = tokens.next();
            match t.text {
                "true" => 1.,
                "false" => 0.,
                _ => return Err(t.error(code::TYPE_MISMATCH, "Expected true or false")),
            }
        }
        NUMBER => tokens.signed_number()?,
        _ => return Err(ty.error(code::TYPE_MISMATCH, "Expected bool or number")),
    };
    Ok((ty.text == BOOL, value))
}
