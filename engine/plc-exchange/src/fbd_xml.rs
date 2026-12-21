//! PLCopen TC6 `<FBD>` reader and writer, matching `src/plc/fbd/fbdXml.ts`.
use crate::connections::connected_diagram;
use crate::fbd_feedback::{encode_pin_id, feedback_plan, order_of, pins};
use crate::xml::{XmlNode, esc};
use oip_plc_compiler::diagram_source::formals as builtin_formals;
use oip_plc_compiler::lexer::{ADDR, EOF, IDENT, NUM, QUALIFIED, STR};
use oip_plc_compiler::query::structure::CleanTokens;
use std::collections::{HashMap, HashSet};

// ── Writing FBD sections as <FBD> XML ──────────────────────────────────────

pub struct FbdPinXml {
    pub name: String,
    pub text: String,
    pub inout: bool,
}

pub struct FbdBlockXml {
    pub name: String,
    pub instance: Option<String>,
    pub inputs: Vec<FbdPinXml>,
    pub outputs: Vec<FbdPinXml>,
    pub comment: String,
}

pub fn fbd_body_xml(blocks: &[FbdBlockXml], indent: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let put = |lines: &mut Vec<String>, s: String| {
        lines.push(format!("{indent}{s}"));
    };
    let mut id = 0i32;
    let mut top = 32i32;
    let mut order = 0i32;

    for block in blocks {
        let mut sources = Vec::with_capacity(block.inputs.len());
        for (i, pin) in block.inputs.iter().enumerate() {
            id += 1;
            put(
                &mut lines,
                format!("<inVariable localId=\"{id}\" width=\"140\" height=\"20\">"),
            );
            put(
                &mut lines,
                format!("  <position x=\"16\" y=\"{}\"/>", top + 24 * i as i32 + 14),
            );
            put(
                &mut lines,
                "  <connectionPointOut><relPosition x=\"140\" y=\"10\"/></connectionPointOut>"
                    .to_owned(),
            );
            put(&mut lines, format!("  <expression>{}</expression>", esc(&pin.text)));
            put(&mut lines, "</inVariable>".to_owned());
            sources.push(id);
        }
        let instance = match &block.instance {
            Some(inst) if !inst.is_empty() => format!(" instanceName=\"{}\"", esc(inst)),
            _ => String::new(),
        };
        let height = 24 * (1 + block.inputs.len().max(block.outputs.len()).max(1) as i32);
        id += 1;
        let box_id = id;
        order += 1;
        put(
            &mut lines,
            format!(
                "<block localId=\"{box_id}\" typeName=\"{}\"{instance} executionOrderId=\"{order}\" width=\"144\" height=\"{height}\">",
                esc(&block.name)
            ),
        );
        put(&mut lines, format!("  <position x=\"192\" y=\"{top}\"/>"));
        for group in ["inputVariables", "inOutVariables"] {
            let want_io = group == "inOutVariables";
            put(&mut lines, format!("  <{group}>"));
            for (i, p) in block.inputs.iter().enumerate() {
                if p.inout != want_io {
                    continue;
                }
                put(
                    &mut lines,
                    format!("    <variable formalParameter=\"{}\">", esc(&p.name)),
                );
                put(
                    &mut lines,
                    format!(
                        "      <connectionPointIn><relPosition x=\"0\" y=\"{}\"/><connection refLocalId=\"{}\"/></connectionPointIn>",
                        24 * (i + 1),
                        sources[i]
                    ),
                );
                put(&mut lines, "    </variable>".to_owned());
            }
            put(&mut lines, format!("  </{group}>"));
        }
        put(&mut lines, "  <outputVariables>".to_owned());
        for (i, p) in block.outputs.iter().enumerate() {
            let bound = if block.instance.is_some() || i > 0 {
                format!("<expression>{}</expression>", esc(&p.text))
            } else {
                String::new()
            };
            put(
                &mut lines,
                format!("    <variable formalParameter=\"{}\">", esc(&p.name)),
            );
            put(
                &mut lines,
                format!(
                    "      <connectionPointOut><relPosition x=\"144\" y=\"{}\"/>{bound}</connectionPointOut>",
                    24 * (i + 1)
                ),
            );
            put(&mut lines, "    </variable>".to_owned());
        }
        put(&mut lines, "  </outputVariables>".to_owned());
        if !block.comment.is_empty() {
            put(
                &mut lines,
                format!("  <documentation><xhtml:p>{}</xhtml:p></documentation>", esc(&block.comment)),
            );
        }
        put(&mut lines, "</block>".to_owned());
        if block.instance.is_none() {
            id += 1;
            order += 1;
            put(
                &mut lines,
                format!(
                    "<outVariable localId=\"{id}\" executionOrderId=\"{order}\" width=\"140\" height=\"20\">"
                ),
            );
            put(
                &mut lines,
                format!("  <position x=\"372\" y=\"{}\"/>", top + 14),
            );
            put(
                &mut lines,
                format!(
                    "  <connectionPointIn><relPosition x=\"0\" y=\"10\"/><connection refLocalId=\"{box_id}\" formalParameter=\"OUT\"/></connectionPointIn>"
                ),
            );
            put(
                &mut lines,
                format!(
                    "  <expression>{}</expression>",
                    esc(block.outputs.first().map_or("", |p| p.text.as_str()))
                ),
            );
            put(&mut lines, "</outVariable>".to_owned());
        }
        top += height + 32;
    }
    lines.join("\n")
}

// ── Lightweight ST operand parser / grouper for <FBD> import ───────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum ExprShape {
    Atom,
    Unary,
    Binary,
}

struct OpReader<'a> {
    source: &'a [u16],
    toks: &'a CleanTokens,
    p: usize,
}

impl<'a> OpReader<'a> {
    fn kind(&self) -> u32 {
        if self.p >= self.toks.len() {
            EOF
        } else {
            self.toks.rows[self.p][0]
        }
    }

    fn is_op(&self, c: u8) -> bool {
        self.p < self.toks.len() && self.toks.is_op(self.source, self.p, c)
    }

    fn is_op2(&self, a: u8, b: u8) -> bool {
        self.p < self.toks.len() && self.toks.is_op2(self.source, self.p, a, b)
    }

    fn is_kw(&self, w: &[u8]) -> bool {
        self.p < self.toks.len() && self.toks.is_kw(self.source, self.p, w)
    }

    fn eat_op(&mut self, c: u8) -> Result<(), String> {
        if self.is_op(c) {
            self.p += 1;
            Ok(())
        } else {
            Err(format!("expected '{}'", c as char))
        }
    }

    fn parse_access(&mut self) -> Result<(), String> {
        loop {
            if self.is_op(b'.') {
                self.p += 1;
                if matches!(self.kind(), IDENT | NUM | ADDR) {
                    self.p += 1;
                } else {
                    return Err("expected member name after '.'".to_owned());
                }
            } else if self.is_op(b'[') {
                self.p += 1;
                self.parse_expr()?;
                while self.is_op(b',') {
                    self.p += 1;
                    self.parse_expr()?;
                }
                self.eat_op(b']')?;
            } else if self.is_op(b'^') {
                self.p += 1;
            } else {
                break;
            }
        }
        Ok(())
    }

    fn parse_expr(&mut self) -> Result<ExprShape, String> {
        self.parse_or()
    }

    fn parse_or(&mut self) -> Result<ExprShape, String> {
        let mut s = self.parse_xor()?;
        while self.is_kw(b"OR") {
            self.p += 1;
            self.parse_xor()?;
            s = ExprShape::Binary;
        }
        Ok(s)
    }

    fn parse_xor(&mut self) -> Result<ExprShape, String> {
        let mut s = self.parse_and()?;
        while self.is_kw(b"XOR") {
            self.p += 1;
            self.parse_and()?;
            s = ExprShape::Binary;
        }
        Ok(s)
    }

    fn parse_and(&mut self) -> Result<ExprShape, String> {
        let mut s = self.parse_cmp()?;
        while self.is_kw(b"AND") {
            self.p += 1;
            self.parse_cmp()?;
            s = ExprShape::Binary;
        }
        Ok(s)
    }

    fn parse_cmp(&mut self) -> Result<ExprShape, String> {
        let mut s = self.parse_add()?;
        while self.is_op(b'=')
            || self.is_op(b'<')
            || self.is_op(b'>')
            || self.is_op2(b'<', b'>')
            || self.is_op2(b'<', b'=')
            || self.is_op2(b'>', b'=')
        {
            self.p += 1;
            self.parse_add()?;
            s = ExprShape::Binary;
        }
        Ok(s)
    }

    fn parse_add(&mut self) -> Result<ExprShape, String> {
        let mut s = self.parse_mul()?;
        while self.is_op(b'+') || self.is_op(b'-') {
            self.p += 1;
            self.parse_mul()?;
            s = ExprShape::Binary;
        }
        Ok(s)
    }

    fn parse_mul(&mut self) -> Result<ExprShape, String> {
        let mut s = self.parse_pow()?;
        while self.is_op(b'*') || self.is_op(b'/') || self.is_kw(b"MOD") {
            self.p += 1;
            self.parse_pow()?;
            s = ExprShape::Binary;
        }
        Ok(s)
    }

    fn parse_pow(&mut self) -> Result<ExprShape, String> {
        let mut s = self.parse_unary()?;
        while self.is_op2(b'*', b'*') {
            self.p += 1;
            self.parse_unary()?;
            s = ExprShape::Atom; // `**` parses as a call in ExprParser
        }
        Ok(s)
    }

    fn parse_unary(&mut self) -> Result<ExprShape, String> {
        if self.is_kw(b"NOT") || self.is_op(b'-') || self.is_op(b'+') {
            self.p += 1;
            self.parse_unary()?;
            return Ok(ExprShape::Unary);
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<ExprShape, String> {
        if self.is_op(b'(') {
            self.p += 1;
            let s = self.parse_expr()?;
            self.eat_op(b')')?;
            return Ok(s);
        }
        if matches!(self.kind(), NUM | STR | ADDR | QUALIFIED)
            || self.is_kw(b"TRUE")
            || self.is_kw(b"FALSE")
        {
            self.p += 1;
            return Ok(ExprShape::Atom);
        }
        if self.kind() == IDENT {
            self.p += 1;
            loop {
                if self.is_op(b'(') {
                    self.p += 1;
                    if !self.is_op(b')') {
                        loop {
                            if self.kind() == IDENT
                                && self.p + 1 < self.toks.len()
                                && (self.toks.is_op2(self.source, self.p + 1, b':', b'=')
                                    || self.toks.is_op2(self.source, self.p + 1, b'=', b'>'))
                            {
                                self.p += 2;
                            }
                            self.parse_expr()?;
                            if self.is_op(b',') {
                                self.p += 1;
                            } else {
                                break;
                            }
                        }
                    }
                    self.eat_op(b')')?;
                    self.parse_access()?;
                    break;
                }
                if self.is_op(b'.') {
                    self.p += 1;
                    if matches!(self.kind(), IDENT | NUM | ADDR) {
                        self.p += 1;
                    } else {
                        return Err("expected member name after '.'".to_owned());
                    }
                } else if self.is_op(b'[') {
                    self.p += 1;
                    self.parse_expr()?;
                    while self.is_op(b',') {
                        self.p += 1;
                        self.parse_expr()?;
                    }
                    self.eat_op(b']')?;
                } else if self.is_op(b'^') {
                    self.p += 1;
                } else {
                    break;
                }
            }
            return Ok(ExprShape::Atom);
        }
        Err("expected expression".to_owned())
    }
}

fn validate_operand(node: &XmlNode, place: bool) -> Result<String, String> {
    let text = node
        .kid("expression")
        .map_or("", |e| e.text.trim())
        .to_owned();
    if text.is_empty() {
        return Err("a missing variable or expression".to_owned());
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let Some(toks) = CleanTokens::lex(&units) else {
        return Err("invalid expression".to_owned());
    };
    let mut r = OpReader {
        source: &units,
        toks: &toks,
        p: 0,
    };
    if place {
        if r.kind() != IDENT {
            return Err("expected a variable on the FBD output".to_owned());
        }
        r.p += 1;
        r.parse_access()?;
    } else {
        r.parse_expr()?;
    }
    if r.p != toks.len() {
        return Err("more than one expression on a pin".to_owned());
    }
    Ok(text)
}

fn grouped(text: &str) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let Some(toks) = CleanTokens::lex(&units) else {
        return text.to_owned();
    };
    let mut r = OpReader {
        source: &units,
        toks: &toks,
        p: 0,
    };
    let Ok(shape) = r.parse_expr() else {
        return text.to_owned();
    };
    if !matches!(shape, ExprShape::Binary | ExprShape::Unary) {
        return text.to_owned();
    }
    let end = r.p;
    if toks.len() >= 2
        && toks.is_op(&units, 0, b'(')
        && end >= 1
        && toks.is_op(&units, end - 1, b')')
    {
        let mut r2 = OpReader {
            source: &units,
            toks: &toks,
            p: 1,
        };
        if r2.parse_expr().is_ok() && r2.p == toks.len() - 1 {
            return text.to_owned();
        }
    }
    format!("({text})")
}

fn identifier(name: Option<&str>) -> Result<String, String> {
    let raw = name.unwrap_or("");
    let bytes = raw.as_bytes();
    let ok = !bytes.is_empty()
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'_');
    if !ok {
        return Err(format!("an invalid block or pin name '{raw}'"));
    }
    Ok(raw.to_owned())
}

fn check_modifiers(node: &XmlNode) -> Result<(), String> {
    let negated = matches!(node.attr("negated"), Some("true" | "1"));
    let edge = node.attr("edge").is_some_and(|e| !e.is_empty() && e != "none");
    let storage = node
        .attr("storage")
        .is_some_and(|s| !s.is_empty() && s != "none");
    if negated || edge || storage {
        return Err("negation, edge or storage modifiers on a connection".to_owned());
    }
    Ok(())
}

fn infix_op(name: &str) -> Option<&'static str> {
    Some(match name {
        "ADD" => "+",
        "SUB" => "-",
        "MUL" => "*",
        "DIV" => "/",
        "MOD" => "MOD",
        "EQ" => "=",
        "NE" => "<>",
        "LT" => "<",
        "GT" => ">",
        "LE" => "<=",
        "GE" => ">=",
        "AND" => "AND",
        "OR" => "OR",
        "XOR" => "XOR",
        _ => return None,
    })
}

fn is_extensible_std(name: &str) -> bool {
    matches!(
        name,
        "ADD" | "MUL" | "AND" | "OR" | "XOR" | "MIN" | "MAX" | "CONCAT" | "MUX"
    )
}

/// Check standard function named arguments and whether any positional input is omitted.
fn order_standard_args(name: &str, given: &[String]) -> Result<Option<Vec<isize>>, String> {
    let Some(formals) = builtin_formals(name) else {
        return Ok(None);
    };
    let extensible = is_extensible_std(name);
    let mut slots: Vec<isize> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut max_slot: usize = 0;
    for (idx, pin) in given.iter().enumerate() {
        let up = pin.to_ascii_uppercase();
        if !seen.insert(up.clone()) {
            return Err(format!("{name}: input '{pin}' given twice"));
        }
        let pos = if let Some(p) = formals.iter().position(|&f| f == up) {
            p
        } else if extensible
            && let Some(num) = up.strip_prefix("IN").and_then(|s| s.parse::<usize>().ok())
            && ((name == "MUX" && num >= 2) || (name != "MUX" && num >= 3))
        {
            if name == "MUX" { num + 1 } else { num - 1 }
        } else {
            return Err(format!("{name} has no input '{pin}'"));
        };
        max_slot = max_slot.max(pos + 1);
        if slots.len() < max_slot {
            slots.resize(max_slot, -1);
        }
        slots[pos] = idx as isize;
    }
    Ok(Some(slots))
}

fn format_call(
    ty: &str,
    inputs: &[(String, String)],
    outputs: &[(String, String)],
) -> Result<String, String> {
    let key = ty.to_ascii_uppercase();
    let op = infix_op(&key);
    let is_builtin = builtin_formals(&key).is_some()
        || oip_plc_compiler::function_source::reserved(&key);
    if !outputs.is_empty() && (is_builtin || op.is_some() || key == "NOT") {
        return Err(format!("an unknown output on function {ty}"));
    }
    let pin_names: Vec<String> = inputs.iter().map(|(n, _)| n.clone()).collect();
    let order = if is_builtin {
        order_standard_args(&key, &pin_names)?
    } else {
        None
    };
    if (key == "MOVE" || key == "NOT")
        && inputs.len() == 1
        && inputs[0].0.eq_ignore_ascii_case("IN")
    {
        return Ok(if key == "MOVE" {
            inputs[0].1.clone()
        } else {
            format!("NOT {}", grouped(&inputs[0].1))
        });
    }
    let has_gap = order.as_ref().is_some_and(|s| s.contains(&-1));
    if let Some(op_str) = op
        && !has_gap
        && (inputs.len() == 2 || matches!(op_str, "AND" | "OR" | "XOR"))
    {
        let mut by_pin: HashMap<String, &str> = HashMap::new();
        for (n, v) in inputs {
            by_pin.insert(n.to_ascii_uppercase(), v.as_str());
        }
        let mut vals = Vec::with_capacity(inputs.len());
        for i in 0..inputs.len() {
            let Some(&v) = by_pin.get(&format!("IN{}", i + 1)) else {
                return Err(format!("{ty} needs inputs named IN1, IN2, ..."));
            };
            vals.push(grouped(v));
        }
        if vals.len() < 2 {
            return Err(format!("{ty} needs inputs named IN1, IN2, ..."));
        }
        return Ok(vals.join(&format!(" {op_str} ")));
    }
    let mut args = Vec::with_capacity(inputs.len() + outputs.len());
    for (n, v) in inputs {
        args.push(format!("{n} := {v}"));
    }
    for (n, v) in outputs {
        args.push(format!("{} => {v}", identifier(Some(n))?));
    }
    Ok(format!("{ty}({})", args.join(", ")))
}

struct FbdReader<'a> {
    all: Vec<&'a XmlNode>,
    id_to_idx: HashMap<&'a str, usize>,
    comments: HashMap<usize, String>,
    feedback_pins: HashSet<usize>,
    stored: HashMap<usize, String>,
    lines: Vec<String>,
    done: HashSet<usize>,
    active: HashSet<usize>,
    results: HashMap<usize, String>,
    consumed: HashSet<usize>,
    calls: HashMap<String, usize>,
    captured: HashMap<usize, usize>,
}

impl<'a> FbdReader<'a> {
    fn emit(&mut self, idx: usize, stmt: String) {
        if let Some(text) = self.comments.get(&idx) {
            for s in text.split('\n') {
                self.lines.push(format!("  // {}", s.trim_end_matches('\r')));
            }
        }
        self.lines.push(format!("  {stmt};"));
    }

    fn input(
        &mut self,
        point: Option<&XmlNode>,
        consumer: usize,
        pin_id: usize,
    ) -> Result<String, String> {
        let Some(p) = point else {
            return Err("a missing input connection".to_owned());
        };
        let wires: Vec<&XmlNode> = p.kids("connection").collect();
        if wires.is_empty() {
            return validate_operand(p, false);
        }
        if wires.len() != 1 || p.kid("expression").is_some() {
            return Err("multiple connections to one input".to_owned());
        }
        let wire = wires[0];
        let ref_id = wire.attr("refLocalId").unwrap_or("");
        let Some(&s_idx) = self.id_to_idx.get(ref_id) else {
            return Err(format!("an invalid connection to localId {ref_id}"));
        };
        let source = self.all[s_idx];
        if source.name == "outVariable" {
            return Err(format!("an invalid connection to localId {ref_id}"));
        }
        let previous = self.feedback_pins.contains(&pin_id);
        let c_ord = order_of(self.all[consumer])?;
        let s_ord = order_of(source)?;
        if !previous && c_ord > 0 && s_ord > c_ord {
            return Err("a connection against execution order".to_owned());
        }
        if let Some(&cap_line) = self.captured.get(&s_idx)
            && cap_line != self.lines.len()
        {
            return Err("a value held across a write without a named wire".to_owned());
        }
        if source.name == "inVariable" {
            return validate_operand(source, false);
        }
        if !previous {
            self.visit(s_idx)?;
        }
        let outputs = pins(source, "outputVariables");
        let name = wire
            .attr("formalParameter")
            .filter(|s| !s.is_empty())
            .or_else(|| {
                if outputs.len() == 1 {
                    outputs[0].attr("formalParameter")
                } else {
                    None
                }
            });
        if let Some(inst) = source.attr("instanceName").filter(|s| !s.is_empty()) {
            if !previous && self.calls.get(&inst.to_ascii_uppercase()) != Some(&s_idx) {
                return Err("a connection to an earlier call of the same instance".to_owned());
            }
            if !outputs.iter().any(|p| {
                p.attr("formalParameter")
                    .zip(name)
                    .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
            }) {
                return Err("an unknown block output".to_owned());
            }
            return Ok(format!("{inst}.{}", identifier(name)?));
        }
        if outputs.len() > 1 && name.is_none() {
            return Err("a connection without a named function output".to_owned());
        }
        let result = if outputs.len() > 1 {
            Some("OUT")
        } else {
            outputs.first().and_then(|p| p.attr("formalParameter"))
        };
        if let Some(n) = name
            && !outputs.is_empty()
            && !result.is_some_and(|r| r.eq_ignore_ascii_case(n))
        {
            return Err("an unknown function output".to_owned());
        }
        if let Some(local) = self.stored.get(&s_idx) {
            return Ok(local.clone());
        }
        if !self.consumed.insert(s_idx) {
            return Err("a function result used more than once without a named wire".to_owned());
        }
        if let Some(text) = self.comments.get(&s_idx).cloned() {
            let next = match self.comments.get(&consumer) {
                Some(cur) if !cur.is_empty() => format!("{text}\n{cur}"),
                _ => text,
            };
            self.comments.insert(consumer, next);
        }
        Ok(self.results[&s_idx].clone())
    }

    fn visit(&mut self, idx: usize) -> Result<(), String> {
        if self.done.contains(&idx) {
            return Ok(());
        }
        let node = self.all[idx];
        if node.name == "inVariable" {
            if order_of(node)? > 0 {
                self.captured.insert(idx, self.lines.len());
            }
            return Ok(());
        }
        if self.active.contains(&idx) {
            return Err("a cycle of direct connections".to_owned());
        }
        if self.active.len() >= 256 {
            return Err("more than 256 nested connections".to_owned());
        }
        self.active.insert(idx);
        if node.name == "outVariable" {
            let lhs = validate_operand(node, true)?;
            let rhs = self.input(node.kid("connectionPointIn"), idx, encode_pin_id(idx, 0))?;
            self.emit(idx, format!("{lhs} := {rhs}"));
        } else {
            let raw_ty = node.attr("typeName").unwrap_or("");
            let mut ty_parts = Vec::new();
            for seg in raw_ty.split('.') {
                ty_parts.push(identifier(Some(seg))?);
            }
            let ty = ty_parts.join(".");
            let instance = node.attr("instanceName").filter(|s| !s.is_empty());
            let mut inputs: Vec<(String, String)> = Vec::new();
            let mut in_pins = pins(node, "inputVariables");
            in_pins.extend(pins(node, "inOutVariables"));
            for (p_idx, p) in in_pins.into_iter().enumerate() {
                check_modifiers(p)?;
                if p.kid("connectionPointOut")
                    .and_then(|pt| pt.kid("expression"))
                    .is_some()
                {
                    return Err("an in-out pin bound to another destination".to_owned());
                }
                let point = p.kid("connectionPointIn");
                if let Some(pt) = point
                    && pt.kid("connection").is_none()
                    && pt.kid("expression").is_none()
                {
                    continue;
                }
                let pname = identifier(p.attr("formalParameter"))?;
                let val = self.input(point, idx, encode_pin_id(idx, p_idx))?;
                inputs.push((pname, val));
            }
            let outputs = pins(node, "outputVariables");
            let mut bound: Vec<(String, String)> = Vec::new();
            for p in &outputs {
                check_modifiers(p)?;
                if let Some(pt) = p.kid("connectionPointOut")
                    && pt.kid("expression").is_some()
                {
                    bound.push((
                        p.attr("formalParameter").unwrap_or("").to_owned(),
                        validate_operand(pt, true)?,
                    ));
                }
            }
            if let Some(inst) = instance {
                let mut args = Vec::with_capacity(inputs.len() + bound.len());
                for (n, v) in &inputs {
                    args.push(format!("{n} := {v}"));
                }
                for (n, v) in &bound {
                    args.push(format!("{} => {v}", identifier(Some(n))?));
                }
                self.calls.insert(inst.to_ascii_uppercase(), idx);
                self.emit(idx, format!("{}({})", identifier(Some(inst))?, args.join(", ")));
            } else {
                let multi = outputs.len() > 1;
                if multi
                    && outputs
                        .iter()
                        .filter(|p| {
                            p.attr("formalParameter")
                                .is_some_and(|f| f.eq_ignore_ascii_case("OUT"))
                        })
                        .count()
                        != 1
                {
                    return Err(format!("a missing or repeated OUT result on function {ty}"));
                }
                let result_idx = if multi {
                    bound.iter().position(|(n, _)| n.eq_ignore_ascii_case("OUT"))
                } else if !bound.is_empty() {
                    Some(0)
                } else {
                    None
                };
                let extra_out: Vec<(String, String)> = bound
                    .iter()
                    .enumerate()
                    .filter_map(|(i, p)| (Some(i) != result_idx).then_some(p.clone()))
                    .collect();
                let expr = format_call(&ty, &inputs, &extra_out)?;
                let local = self.stored.get(&idx).cloned();
                if let Some(ref loc) = local {
                    self.emit(idx, format!("{loc} := {expr}"));
                    self.consumed.insert(idx);
                }
                if let Some(ri) = result_idx {
                    let target = &bound[ri].1;
                    if let Some(ref loc) = local {
                        self.lines.push(format!("  {target} := {loc};"));
                    } else {
                        self.emit(idx, format!("{target} := {expr}"));
                    }
                    self.consumed.insert(idx);
                } else if local.is_none() && order_of(node)? > 0 {
                    self.captured.insert(idx, self.lines.len());
                }
                self.results.insert(idx, expr);
            }
        }
        self.active.remove(&idx);
        self.done.insert(idx);
        Ok(())
    }
}

fn read_diagram(fbd: &XmlNode, owner: Option<&XmlNode>) -> Result<(String, String), String> {
    let mut all: Vec<&XmlNode> = Vec::new();
    let mut id_to_idx: HashMap<&str, usize> = HashMap::new();
    let mut comments: HashMap<usize, String> = HashMap::new();
    let mut comment = String::new();

    for node in &fbd.children {
        if matches!(
            node.name.as_str(),
            "documentation" | "addData" | "vendorElement"
        ) {
            continue;
        }
        if node.name == "comment" {
            comment.push_str(node.deep_text().trim());
            comment.push('\n');
            continue;
        }
        if !matches!(node.name.as_str(), "inVariable" | "outVariable" | "block") {
            return Err(format!("an unsupported {}", node.name));
        }
        check_modifiers(node)?;
        let Some(id) = node.attr("localId").filter(|s| !s.is_empty()) else {
            return Err("a missing or repeated localId".to_owned());
        };
        if id_to_idx.contains_key(id) {
            return Err("a missing or repeated localId".to_owned());
        }
        let idx = all.len();
        id_to_idx.insert(id, idx);
        all.push(node);
        if node.name != "inVariable" {
            let doc = node
                .kid("documentation")
                .map_or_else(String::new, XmlNode::deep_text);
            let combined = format!("{comment}{doc}").trim().to_owned();
            if !combined.is_empty() {
                comments.insert(idx, combined);
            }
            comment.clear();
        }
    }

    let plan = feedback_plan(&all, &id_to_idx, owner)?;
    let mut lines = Vec::new();
    if !plan.declarations.is_empty() {
        lines.push("VAR".to_owned());
        lines.extend(plan.declarations);
        lines.push("END_VAR".to_owned());
    }
    lines.push("FBD".to_owned());

    let ordered: Vec<usize> = match plan.proposed {
        Some(p) => p,
        None => {
            let mut idxs: Vec<usize> = (0..all.len()).collect();
            let mut ords: Vec<u64> = Vec::with_capacity(all.len());
            for &n in &all {
                let o = order_of(n)?;
                ords.push(if o == 0 { u64::MAX } else { o });
            }
            idxs.sort_by_key(|&i| ords[i]);
            idxs
        }
    };

    let mut reader = FbdReader {
        all,
        id_to_idx,
        comments,
        feedback_pins: plan.feedback_pins,
        stored: plan.wires,
        lines,
        done: HashSet::new(),
        active: HashSet::new(),
        results: HashMap::new(),
        consumed: HashSet::new(),
        calls: HashMap::new(),
        captured: HashMap::new(),
    };
    for idx in ordered {
        reader.visit(idx)?;
    }
    for &idx in reader.results.keys() {
        if !reader.consumed.contains(&idx) {
            return Err(format!(
                "a function {} with no destination",
                reader.all[idx].attr("typeName").unwrap_or("")
            ));
        }
    }
    reader.lines.push("END_FBD".to_owned());
    Ok((reader.lines.join("\n"), plan.review))
}

pub fn read_fbd_body(
    fbd: &XmlNode,
    pou: &str,
    notes: &mut impl FnMut(String, bool),
    owner: Option<&XmlNode>,
) -> Option<String> {
    let body = connected_diagram(fbd, pou, &mut |m| notes(m, false))?;
    match read_diagram(&body, owner) {
        Ok((source, review)) => {
            if !review.is_empty() {
                notes(
                    format!("POU '{pou}' has incomplete feedback order. {review}"),
                    true,
                );
            }
            Some(source)
        }
        Err(msg) => {
            notes(
                format!("POU '{pou}' has an FBD body with {msg}. The POU was left out."),
                false,
            );
            None
        }
    }
}
