//! Lower a FUNCTION to one block per concrete signature. Each call has
//! its own temporary result so sibling calls cannot overwrite each other.
//! The ordinary body checker still checks every input transfer and return.
use crate::{
    check, generics,
    incremental::MAX_DOCUMENT,
    lexer,
    parser::{self, FLAGS, Kind, SHIFT},
    rules::{Scalar, TYPES},
    source::{self, Pou, Ty, Var},
};
use std::collections::{HashMap, HashSet};

// Private numeric references selected by a checked CASE. The source
// scanner rejects this namespace before the structure pass emits it.
pub(crate) const SELECTED_PIN: &str = "OIP_FN_SELECTED_PIN_";

// Standard functions take precedence over a user function of the same name.
pub fn reserved(name: &str) -> bool {
    name.contains("_TO_")
        || name.starts_with("TO_")
        || name.starts_with("CONCAT_")
        || name.starts_with("ADD_")
        || name.starts_with("SUB_")
        || name.starts_with("MUL_")
        || name.starts_with("DIV_")
        || name.contains("TRUNC_")
        || matches!(
            name,
            "ABS"
                | "MIN"
                | "MAX"
                | "LIMIT"
                | "SEL"
                | "MUX"
                | "SQRT"
                | "LN"
                | "LOG"
                | "EXP"
                | "EXPT"
                | "SIN"
                | "COS"
                | "TAN"
                | "ASIN"
                | "ACOS"
                | "ATAN"
                | "TRUNC"
                | "SHL"
                | "SHR"
                | "ROL"
                | "ROR"
                | "ADD"
                | "SUB"
                | "MUL"
                | "DIV"
                | "MOVE"
                | "GT"
                | "GE"
                | "EQ"
                | "LE"
                | "LT"
                | "NE"
                | "LEN"
                | "LEN_MAX"
                | "LEN_CODE_UNIT"
                | "LEFT"
                | "RIGHT"
                | "MID"
                | "CONCAT"
                | "INSERT"
                | "DELETE"
                | "REPLACE"
                | "FIND"
                | "MULTIME"
                | "DIVTIME"
                | "LOWER_BOUND"
                | "UPPER_BOUND"
                | "DAY_OF_WEEK"
                | "IS_VALID"
                | "IS_VALID_BCD"
                | "__ISVALIDREF"
        )
}

pub fn members(name: &str) -> Option<u32> {
    use Scalar::*;
    let mut mask = 0;
    for t in TYPES {
        let family = match name {
            "ANY_NUM" => t.number(),
            "ANY_INT" => t.number() && !matches!(t, Real | Lreal),
            "ANY_SIGNED" => matches!(t, Sint | Int | Dint | Lint),
            "ANY_UNSIGNED" => matches!(t, Usint | Uint | Udint | Ulint),
            "ANY_REAL" => matches!(t, Real | Lreal),
            "ANY_BIT" => t.bits() || t == Bool,
            "ANY_DURATION" => matches!(t, Time | Ltime),
            "ANY_STRING" => matches!(t, String | Wstring | Ustring),
            "ANY_CHAR" => matches!(t, Char | Wchar | Uchar),
            "ANY_CHARS" => matches!(t, String | Wstring | Ustring | Char | Wchar | Uchar),
            "ANY_DATE" => matches!(t, Date | Tod | Dt | Ldate | Ltod | Ldt),
            "ANY_MAGNITUDE" => t.number() || matches!(t, Time | Ltime),
            "ANY" | "ANY_ELEMENTARY" => true,
            _ => return None,
        };
        if family {
            mask |= 1 << t as u32;
        }
    }
    Some(mask)
}

// Expose each declaration to the same parser as the eventual specialization.
// Unresolved type names are family parameters only inside these templates.
struct Prepared {
    words: Vec<String>,
    spans: Vec<[u32; 4]>,
    defs: HashSet<usize>,
    defaults: HashMap<usize, String>,
}

fn prepare(src: &str) -> Option<Prepared> {
    let source: Vec<_> = src.encode_utf16().collect();
    let mut tokens = Vec::new();
    lexer::lex(&source, &mut tokens);
    let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
    if rows.last()?[0] != lexer::EOF {
        return None;
    }
    let text = |i: usize| {
        let &[_, a, b, ..] = rows.get(i)?;
        String::from_utf16(&source[a as usize..b as usize]).ok()
    };
    let span = |i: usize| -> [u32; 4] {
        rows.get(i)
            .map_or([0, 1, 1, 1], |r| [r[1], r[2], r[3], r[4]])
    };
    let mut words = Vec::new();
    let mut spans: Vec<[u32; 4]> = Vec::new();
    let mut defs = HashSet::new();
    let mut defaults = HashMap::new();
    let mut init = Vec::new();
    let mut init_spans: Vec<[u32; 4]> = Vec::new();
    let mut section = String::new();
    let mut active = false;
    let mut i = 0;
    while i + 1 < rows.len() {
        let raw = text(i)?;
        if active {
            let upper = raw.to_ascii_uppercase();
            if matches!(
                upper.as_str(),
                "VAR" | "VAR_TEMP" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT"
            ) {
                section = upper;
            } else if upper == "END_VAR" {
                section.clear();
            } else if !section.is_empty()
                && rows[i][0] == lexer::IDENT
                && text(i + 1)? == ":"
                && text(i + 3)? == ":="
                && (members(&text(i + 2)?.to_ascii_uppercase()).is_some()
                    || matches!(section.as_str(), "VAR" | "VAR_TEMP")
                        && source::scalar(&text(i + 2)?.to_ascii_uppercase()).is_some()
                        && rows.get(i + 4)?[0] == lexer::IDENT
                        && text(i + 5)? == "(")
            {
                if i == 0 || text(i - 1)? == "," {
                    return None;
                }
                let mut end = i + 4;
                while text(end)? != ";" {
                    end += 1;
                }
                if section == "VAR_INPUT" {
                    if end != i + 5 || rows[i + 4][0] != lexer::NUM {
                        return None;
                    }
                    defaults.insert(words.len(), text(i + 4)?);
                } else if matches!(section.as_str(), "VAR" | "VAR_TEMP") {
                    init.push(raw.clone());
                    init_spans.push(span(i));
                    for n in i + 3..=end {
                        init.push(text(n)?);
                        init_spans.push(span(n));
                    }
                } else {
                    return None;
                }
                words.extend([raw, text(i + 1)?, text(i + 2)?, ";".into()]);
                spans.extend([span(i), span(i + 1), span(i + 2), span(end)]);
                i = end + 1;
                continue;
            } else if section.is_empty() && !init.is_empty() {
                words.append(&mut init);
                spans.append(&mut init_spans);
            }
        }
        match raw.to_ascii_uppercase().as_str() {
            "FUNCTION" if !active => {
                let name = text(i + 1)?;
                if rows[i + 1][0] != lexer::IDENT
                    || text(i + 2)? != ":"
                    || reserved(&name.to_ascii_uppercase())
                {
                    return None;
                }
                active = true;
                defs.insert(words.len() + 1);
                words.extend([
                    "FUNCTION_BLOCK".into(),
                    name.clone(),
                    "VAR_OUTPUT".into(),
                    name,
                    ":".into(),
                    text(i + 3)?,
                    ";".into(),
                    "END_VAR".into(),
                ]);
                spans.extend([
                    span(i),
                    span(i + 1),
                    span(i),
                    span(i + 1),
                    span(i + 2),
                    span(i + 3),
                    span(i + 3),
                    span(i + 3),
                ]);
                i += 4;
                if (words[words.len() - 3].eq_ignore_ascii_case("STRING")
                    || words[words.len() - 3].eq_ignore_ascii_case("WSTRING")
                    || words[words.len() - 3].eq_ignore_ascii_case("USTRING"))
                    && matches!(text(i)?.as_str(), "[" | "(")
                {
                    let suffix = words.split_off(words.len() - 2);
                    let suffix_spans = spans.split_off(spans.len() - 2);
                    words.extend([text(i)?, text(i + 1)?, text(i + 2)?]);
                    spans.extend([span(i), span(i + 1), span(i + 2)]);
                    words.extend(suffix);
                    spans.extend(suffix_spans);
                    i += 3;
                }
                continue;
            }
            "END_FUNCTION" if active => {
                active = false;
                words.push("END_FUNCTION_BLOCK".into());
                spans.push(span(i));
            }
            "FUNCTION" | "END_FUNCTION" => return None,
            "END_FUNCTION_BLOCK" | "FUNCTION_BLOCK" if active => return None,
            "VAR_TEMP" if active => {
                words.push("VAR".into());
                spans.push(span(i));
            }
            _ => {
                words.push(raw);
                spans.push(span(i));
            }
        }
        i += 1;
    }
    if active
        || words.iter().any(|w| {
            w.to_ascii_uppercase().starts_with("OIP_FN_")
                && w != "OIP_FN_ARRAY_BOUND"
                && !w.starts_with("OIP_FN_ARRAY_BOUND_AT_")
                && w != "OIP_FN_ARRAY_DIMENSION"
                && !w.starts_with("OIP_FN_BIT_")
                && !w.starts_with("OIP_FN_SLICE_")
                && !w.starts_with("OIP_FN_INDEX_")
                && !w.starts_with(SELECTED_PIN)
                && !w.starts_with("OIP_FN_OBJ_REF")
                && !w.starts_with("OIP_FN_RANGE_")
                && !w.starts_with("OIP_FN_BYTE_")
                && !w.starts_with("OIP_FN_BYTES_")
        })
    {
        return None;
    }
    Some(Prepared {
        words,
        spans,
        defs,
        defaults,
    })
}

struct Lower<'a> {
    words: &'a [String],
    spans: &'a [[u32; 4]],
    defaults: &'a HashMap<usize, String>,
    tree: &'a [u32],
    globals: HashMap<String, (Scalar, u16)>,
    functions: HashMap<String, &'a Pou>,
    active: HashSet<usize>,
    compiled: HashMap<(usize, Vec<u32>), String>,
    blocks: String,
    budget: usize,
    depth: u32,
}

#[derive(Default)]
struct Frame {
    types: HashMap<String, Scalar>,
    aliases: HashMap<String, String>,
    widths: HashMap<String, u16>,
    loop_vars: Vec<String>,
    effects: usize,
    instances: String,
    calls: usize,
    statements: String,
    pure: bool,
    context: Option<String>,
}

impl Frame {
    fn element_type(&self, root: &str) -> Option<Scalar> {
        if let Some(field) = crate::aggregate_source::column(root) {
            Some(field.scalar)
        } else {
            self.types.get(root).copied()
        }
    }

    fn resolved(&self, name: &str) -> String {
        self.aliases
            .get(&name.to_ascii_uppercase())
            .cloned()
            .unwrap_or_else(|| name.to_owned())
    }
}

fn initial(ty: Scalar, var: &Var) -> String {
    if crate::source_body::long_calendar::long(ty) {
        let ns = var.wide.unwrap_or(0) as i64;
        return match ty {
            Scalar::Ltime => format!("LT#{ns}ns"),
            Scalar::Ldt => format!("LDT#1970-01-01-00:00:00 + LT#{ns}ns"),
            Scalar::Ldate => format!("LDT_TO_LDATE(LDT#1970-01-01-00:00:00 + LT#{ns}ns)"),
            _ => format!("LTOD#00:00:00 + LT#{ns}ns"),
        };
    }
    if let Some(bits) = var.wide {
        return if ty == Scalar::Lint {
            (bits as i64).to_string()
        } else {
            bits.to_string()
        };
    }
    let n = var.init.unwrap_or(0.);
    match ty {
        Scalar::Bool => {
            if n == 0. {
                "FALSE".into()
            } else {
                "TRUE".into()
            }
        }
        Scalar::Real | Scalar::Lreal => format!("{n:?}"),
        Scalar::Time => format!("T#{n}ms"),
        Scalar::Date if n == 0. => "DATE#1970-01-01".into(),
        Scalar::Tod if n == 0. => "TOD#00:00:00".into(),
        Scalar::Dt if n == 0. => "DT#1970-01-01-00:00:00".into(),
        Scalar::Ustring | Scalar::Uchar => {
            let mut value = if ty == Scalar::Ustring {
                "USTRING#'"
            } else {
                "UCHAR#'"
            }
            .to_owned();
            for c in char::decode_utf16(var.text.as_deref().unwrap_or_default().iter().copied())
                .flatten()
            {
                value.push_str(&format!("${:06X}", c as u32));
            }
            if ty == Scalar::Uchar && var.text.is_none() {
                value.push_str("$000000");
            }
            value.push('\'');
            value
        }
        Scalar::Char | Scalar::Wchar => {
            let c = var
                .text
                .as_deref()
                .and_then(|s| s.first())
                .copied()
                .unwrap_or(0);
            if ty == Scalar::Char {
                format!("CHAR#'${c:02X}'")
            } else {
                format!("WCHAR#\"${c:04X}\"")
            }
        }
        Scalar::String | Scalar::Wstring => {
            let (q, width) = if ty == Scalar::String {
                ('\'', 2)
            } else {
                ('"', 4)
            };
            let mut value = q.to_string();
            for &c in var.text.as_deref().unwrap_or_default() {
                value.push('$');
                value.push_str(&format!("{c:0width$X}"));
            }
            value.push(q);
            value
        }
        _ => n.to_string(),
    }
}

struct Expr {
    text: String,
    code: Vec<u32>,
}

struct Argument {
    name: Option<String>,
    output: bool,
    value: Expr,
}

impl Expr {
    fn fixed(text: String, ty: Scalar) -> Self {
        Self {
            text,
            code: vec![ty as u32],
        }
    }

    fn constrain(&self, packet: &mut Vec<u32>, writable: bool, capacity: u16) -> Option<()> {
        // A single typed slot already has its exact type. Text and
        // calendar slots are outside the numeric expression checker.
        let ty = match self.code.as_slice() {
            [t] if *t < TYPES.len() as u32 => *t as u8,
            _ => *check::value(&self.code)?.last()?,
        };
        let literal = self.code.iter().all(|&op| op >= check::OP);
        let kind = if writable {
            if literal {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "VAR_IN_OUT needs a variable".into()
                });
                return None;
            }
            1
        } else if !literal {
            0
        } else if self.code == [check::LITERAL] || self.code == [check::LITERAL + 1] {
            4
        } else {
            3
        };
        let code = if literal { self.code.as_slice() } else { &[] };
        packet.extend([ty as u32, kind, capacity as u32, code.len() as u32]);
        packet.extend(code);
        Some(())
    }
}

fn node(r: &[u32], id: u32) -> (u32, usize) {
    let tag = r[id as usize];
    (tag >> SHIFT, (r[2] + (tag & ((1 << SHIFT) - 1))) as usize)
}

fn list(r: &[u32], id: u32) -> &[u32] {
    let i = id as usize;
    &r[i + 1..i + 1 + r[i] as usize]
}

impl<'a> Lower<'a> {
    fn body(&mut self, pou: &Pou, frame: &mut Frame) -> Option<()> {
        for &at in &pou.body {
            let offset = (self.tree[at] & !FLAGS) as usize;
            let r = &self.tree[offset..offset + self.tree[offset + 3] as usize];
            self.budget = self.budget.checked_sub(r[0] as usize - at)?;
            self.statement(frame, r, r[1])?;
        }
        Some(())
    }

    fn statement(&mut self, frame: &mut Frame, r: &[u32], id: u32) -> Option<()> {
        self.depth += 1;
        if self.depth > 48 {
            return None;
        }
        let (kind, at) = node(r, id);
        let i = id as usize;
        if kind == Kind::Assign as u32 {
            let target = self.expression(frame, r, r[i + 1])?;
            let value = self.expression(frame, r, r[i + 2])?;
            frame
                .statements
                .push_str(&format!("{} := {};\n", target.text, value.text));
        } else if kind == Kind::If as u32 {
            // ELSIF conditions can have their own calls. Enter the next
            // condition's branch before executing any of those calls.
            let mut ends = 0;
            for &[cond, body, _, _] in list(r, r[i + 1]).as_chunks::<4>().0 {
                if ends != 0 {
                    frame.statements.push_str("ELSE\n");
                }
                if cond != 0 {
                    let condition = self.expression(frame, r, cond)?;
                    frame
                        .statements
                        .push_str(&format!("IF {} THEN\n", condition.text));
                    ends += 1;
                }
                for &child in list(r, body) {
                    self.statement(frame, r, child)?;
                }
            }
            frame.statements.push_str(&"END_IF;\n".repeat(ends));
        } else if kind == Kind::Jump as u32 {
            frame.statements.push_str(&format!("{};\n", self.words[at]));
        } else if kind == Kind::For as u32 {
            let counter = frame.resolved(&self.words[at + 1]);
            let from = self.expression(frame, r, r[i + 1])?;
            let to = self.expression(frame, r, r[i + 2])?;
            let by = if r[i + 3] == 0 {
                String::new()
            } else {
                format!(" BY {}", self.expression(frame, r, r[i + 3])?.text)
            };
            frame.statements.push_str(&format!(
                "FOR {counter} := {} TO {}{by} DO\n",
                from.text, to.text
            ));
            frame.loop_vars.push(counter.to_ascii_uppercase());
            for &child in list(r, r[i + 4]) {
                self.statement(frame, r, child)?;
            }
            frame.loop_vars.pop();
            frame.statements.push_str("END_FOR;\n");
        } else if kind == Kind::While as u32 || kind == Kind::Repeat as u32 {
            let before = frame.statements.len();
            let value = self.expression(frame, r, r[i + 1])?.text;
            if frame.statements.len() != before {
                return None;
            }
            let (head, end) = if kind == Kind::While as u32 {
                (format!("WHILE {value} DO\n"), String::from("END_WHILE;\n"))
            } else {
                (
                    String::from("REPEAT\n"),
                    format!("UNTIL {value} END_REPEAT;\n"),
                )
            };
            frame.statements.push_str(&head);
            for &child in list(r, r[i + 2]) {
                self.statement(frame, r, child)?;
            }
            frame.statements.push_str(&end);
        } else if kind == Kind::Case as u32 {
            let mut value = self.expression(frame, r, r[i + 2])?.text;
            if value.contains("OIP_FN_EVAL(") {
                let selector = format!("OIP_FN_Saved{}", frame.calls);
                frame.calls += 1;
                frame
                    .instances
                    .push_str(&format!("VAR {selector}:LINT; END_VAR\n"));
                frame
                    .statements
                    .push_str(&format!("{selector}:={value};\n"));
                value = selector;
            }
            frame.statements.push_str(&format!("CASE {value} OF\n"));
            for &[labels, body, _, _] in list(r, r[i + 1]).as_chunks::<4>().0 {
                if labels == 0 {
                    frame.statements.push_str("ELSE\n");
                } else {
                    let start = (r[2] + list(r, labels)[0]) as usize;
                    let end = start + self.words[start..].iter().position(|s| s == ":")?;
                    frame
                        .statements
                        .push_str(&self.words[start..=end].join(" "));
                }
                for &child in list(r, body) {
                    self.statement(frame, r, child)?;
                }
            }
            frame.statements.push_str("END_CASE;\n");
        } else if kind == Kind::Block as u32
            && (!frame.pure
                || self.key(at) == "OIP_FN_ARRAY_BOUND"
                || self.key(at).starts_with("OIP_FN_ARRAY_BOUND_AT_")
                || self.key(at) == "OIP_FN_ARRAY_DIMENSION"
                || self.key(at).starts_with("OIP_FN_RANGE_"))
        {
            let args = self.arguments(frame, r, i, true)?;
            frame
                .statements
                .push_str(&format!("{}({});\n", self.words[at], args.join(", ")));
        } else {
            return None;
        }
        self.depth -= 1;
        Some(())
    }

    fn arguments(
        &mut self,
        frame: &mut Frame,
        r: &[u32],
        i: usize,
        block: bool,
    ) -> Option<Vec<String>> {
        let formal = r[i + 2] != 0;
        let mut result = Vec::new();
        for &[arg, expr] in list(r, r[i + 1]).as_chunks::<2>().0 {
            let output = arg >> 31 != 0;
            if output && !block {
                return None;
            }
            let before = frame.effects;
            let value = self.expression(frame, r, expr)?;
            if frame.effects != before && !result.is_empty() {
                return None;
            }
            result.push(if formal {
                let pin = &self.words[(r[2] + (arg & 0x7fff_ffff)) as usize];
                let op = if output { "=>" } else { ":=" };
                format!("{pin} {op} {}", value.text)
            } else {
                value.text
            });
        }
        Some(result)
    }

    fn expression(&mut self, frame: &mut Frame, r: &[u32], id: u32) -> Option<Expr> {
        self.depth += 1;
        if self.depth > 48 {
            return None;
        }
        let (kind, at) = node(r, id);
        let i = id as usize;
        let text = self.words[at].clone();
        let key = text.to_ascii_uppercase();
        let expr = if kind == Kind::Atom as u32 {
            if let Some((root, _)) = crate::aggregate_source::literal_cell(&key) {
                let ty = frame.element_type(root)?;
                frame.types.insert(key.clone(), ty);
            }
            if let Some(&ty) = frame.types.get(&key) {
                Expr::fixed(frame.resolved(&text), ty)
            } else if matches!(key.as_str(), "TRUE" | "FALSE") {
                Expr::fixed(text, Scalar::Bool)
            } else if key.starts_with('\'') {
                Expr::fixed(text, Scalar::String)
            } else if key.starts_with('"') {
                Expr::fixed(text, Scalar::Wstring)
            } else if let Some((head, raw)) = key.split_once('#')
                && raw.starts_with(['\'', '"'])
            {
                Expr::fixed(text, source::scalar(head)?)
            } else if let Some((ty, _)) = crate::source_body::calendar::literal(&key) {
                Expr::fixed(text, ty)
            } else if let Some(long) = crate::source_body::long_calendar::literal(&key) {
                Expr::fixed(text, long.ok()?.0)
            } else if let Some((ty, _)) = crate::source_body::numeric::typed(&key) {
                Expr::fixed(text, ty)
            } else if let Some(n) = source::whole(&key)
                && n >= u64::from(check::LITERAL)
            {
                Expr::fixed(
                    text,
                    if i64::try_from(n).is_ok() {
                        Scalar::Lint
                    } else {
                        Scalar::Ulint
                    },
                )
            } else if key.starts_with(|c: char| c.is_ascii_digit())
                && let Some((n, real)) = source::number(&key)
            {
                let tag = if real {
                    check::REAL_LITERAL
                } else if n < check::LITERAL as f64 {
                    check::LITERAL | n as u32
                } else {
                    return None;
                };
                Expr {
                    text,
                    code: vec![tag],
                }
            } else if source::duration(&key).is_some() {
                Expr::fixed(text, Scalar::Time)
            } else {
                return None;
            }
        } else if kind == Kind::Member as u32
            && (!frame.pure
                || key.starts_with("OIP_FN_BIT_")
                || key.starts_with("OIP_FN_SLICE_")
                || key.starts_with("OIP_FN_INDEX_"))
        {
            let (base, name) = node(r, r[i + 1]);
            let root = if base == Kind::Atom as u32 {
                frame.resolved(&self.words[name])
            } else {
                self.expression(frame, r, r[i + 1])?.text
            };
            let name = format!("{root}.{text}");
            if key.starts_with("OIP_FN_INDEX_") {
                let ty = frame.element_type(&root.to_ascii_uppercase())?;
                frame.types.insert(name.to_ascii_uppercase(), ty);
                Expr::fixed(name, ty)
            } else {
                Expr {
                    text: name,
                    code: Vec::new(),
                }
            }
        } else if kind == Kind::Call as u32 {
            if let Some(&pou) = self.functions.get(&key) {
                let formal = r[i + 2] != 0;
                let mut args = Vec::new();
                for &[arg, child] in list(r, r[i + 1]).as_chunks::<2>().0 {
                    let output = arg >> 31 != 0;
                    let name = formal.then(|| self.key((r[2] + (arg & 0x7fff_ffff)) as usize));
                    let before = frame.effects;
                    args.push(Argument {
                        name,
                        output,
                        value: self.expression(frame, r, child)?,
                    });
                    if args.len() > 1 && frame.effects != before {
                        return None;
                    }
                }
                self.invoke(pou, frame, args, formal, at)?
            } else {
                let args = self.arguments(frame, r, i, false)?;
                Expr {
                    text: format!("{text}({})", args.join(", ")),
                    code: Vec::new(),
                }
            }
        } else if kind == Kind::Unary as u32 {
            let mut a = self.expression(frame, r, r[i + 1])?;
            let op = match key.as_str() {
                "-" => check::NEG,
                "NOT" => {
                    if let Some(&ty) = frame.types.get(&a.text.to_ascii_uppercase())
                        && ty != Scalar::Bool
                        && !ty.bits()
                    {
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            if let Some(ctx) = &frame.context {
                                format!("NOT requires BOOL or bit-string ({ctx})")
                            } else {
                                "NOT requires BOOL or bit-string".into()
                            }
                        });
                        return None;
                    }
                    check::NOT
                }
                _ => return None,
            };
            if !a.code.is_empty() {
                a.code.push(op);
            }
            a.text = format!("({text} {})", a.text);
            a
        } else if kind == Kind::Binary as u32 {
            let mut a = self.expression(frame, r, r[i + 1])?;
            let checkpoint = frame.effects;
            let at_statement = frame.statements.len();
            let b = self.expression(frame, r, r[i + 2])?;
            // Read a left operand before a later call can mutate it.
            // A prior call already has an independent result slot.
            if checkpoint != frame.effects && !a.text.starts_with("OIP_FN_Call") {
                let key = a.text.to_ascii_uppercase();
                if let Some(t) = frame.types.get(&key) {
                    if frame.widths.get(&key).copied().unwrap_or(0) != 0 {
                        return None;
                    }
                    let save = format!("OIP_FN_Saved{}", frame.calls);
                    frame.calls += 1;
                    frame
                        .instances
                        .push_str(&format!("VAR {save}: {t:?}; END_VAR\n"));
                    frame
                        .statements
                        .insert_str(at_statement, &format!("{save} := {};\n", a.text));
                    a.text = save;
                } else if !a.code.iter().all(|&op| op >= check::OP) || a.code.is_empty() {
                    return None;
                }
            }
            let op = match key.as_str() {
                "=" | "<>" | "<" | "<=" | ">" | ">=" => 0,
                "AND" | "&" | "OR" | "XOR" => 1,
                "+" => 2,
                "-" => 3,
                "*" => 4,
                "/" => 5,
                "MOD" => {
                    let is_real = |expr: &Expr| {
                        frame
                            .types
                            .get(&expr.text.to_ascii_uppercase())
                            .is_some_and(|t| matches!(t, Scalar::Real | Scalar::Lreal))
                    };
                    if is_real(&a) || is_real(&b) {
                        let s = self.spans.get(at).copied().unwrap_or([0, 1, 1, 1]);
                        crate::diagnostics::record_span(s[0], s[1], s[2], s[3], false, || {
                            if let Some(ctx) = &frame.context {
                                format!(
                                    "MOD is defined for integers only; for reals use x - TRUNC(x / y) * y ({ctx})"
                                )
                            } else {
                                "MOD is defined for integers only; for reals use x - TRUNC(x / y) * y"
                                    .into()
                            }
                        });
                        return None;
                    }
                    6
                }
                _ => return None,
            };
            if a.code.is_empty() || b.code.is_empty() {
                a.code.clear();
            } else {
                a.code.extend(b.code);
                a.code.push(check::OP + op);
            }
            a.text = format!("({} {text} {})", a.text, b.text);
            a
        } else {
            return None;
        };
        self.depth -= 1;
        Some(expr)
    }
    fn key(&self, i: usize) -> String {
        self.words[i].to_ascii_uppercase()
    }

    fn specialize(
        &mut self,
        pou: &Pou,
        types: &[Scalar],
        widths: &[u16],
        aliases: &HashMap<usize, usize>,
    ) -> Option<String> {
        let at = pou.name?;
        let signature = (
            at,
            pou.vars
                .iter()
                .enumerate()
                .flat_map(|(i, v)| {
                    [
                        types[i] as u32,
                        widths[i] as u32,
                        *aliases.get(&v.name).unwrap_or(&v.name) as u32,
                    ]
                })
                .collect(),
        );
        if let Some(name) = self.compiled.get(&signature) {
            return Some(name.clone());
        }
        if self.active.len() >= 16 || !self.active.insert(at) {
            if self.active.contains(&at) {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    format!("recursive function '{}'", self.words[at])
                });
            }
            return None;
        }
        let mut bindings = Vec::new();
        for (v, &ty) in pou.vars.iter().zip(types) {
            if let Ty::Block(fam_at) = v.ty {
                let family = self.key(fam_at);
                let ty_name = format!("{ty:?}").to_ascii_uppercase();
                let entry = format!("{family} = {ty_name}");
                if !bindings.contains(&entry) {
                    bindings.push(entry);
                }
            }
        }
        let context = (!bindings.is_empty())
            .then(|| format!("in '{}' with {}", self.words[at], bindings.join(", ")));
        let mut frame = Frame {
            pure: true,
            context,
            ..Frame::default()
        };
        let mut fields = String::new();
        for ((v, &ty), &width) in pou.vars.iter().zip(types).zip(widths) {
            if v.retain.is_some() {
                return None;
            }
            if matches!(ty, Scalar::String | Scalar::Wstring | Scalar::Ustring)
                && (width == 0
                    || (ty == Scalar::String
                        && v.text
                            .as_deref()
                            .unwrap_or_default()
                            .iter()
                            .any(|&c| c > 255)))
            {
                return None;
            }
            let name = &self.words[v.name];
            if frame.types.insert(self.key(v.name), ty).is_some() {
                return None;
            }
            frame.widths.insert(self.key(v.name), width);
            if let Some(&target) = aliases.get(&v.name) {
                frame
                    .aliases
                    .insert(self.key(v.name), self.words[target].clone());
                continue;
            }
            let section = match v.section {
                0 => "VAR",
                1 => "VAR_INPUT",
                2 => "VAR_OUTPUT",
                source::INOUT => "VAR_IN_OUT",
                source::EXTERNAL if matches!(v.ty, Ty::Scalar(_)) => "VAR_EXTERNAL",
                _ => return None,
            };
            let mut scalar = format!("{ty:?}").to_ascii_uppercase();
            if width != 0 && !source::character(ty) {
                scalar.push_str(&format!("[{width}]"));
            }
            fields.push_str(&format!("{section} {name} : {scalar}; END_VAR\n"));
            if let Some(default) = self.defaults.get(&v.name) {
                // Validate defaults even at call sites supplying the pin.
                let (n, real) = source::number(&default.to_ascii_uppercase())?;
                if !matches!(ty, Scalar::Real | Scalar::Lreal)
                    && (real || !crate::check::literals::integer_fits(n as i128, ty))
                {
                    return None;
                }
            }
            // All inputs are supplied by the caller, including defaults. The
            // remaining storage must be fresh even on a path with RETURN.
            if !matches!(v.section, 1 | source::INOUT | source::EXTERNAL)
                && !name.starts_with(SELECTED_PIN)
            {
                frame
                    .statements
                    .push_str(&format!("{name} := {};\n", initial(ty, v)));
            }
        }
        for (key, &(ty, width)) in &self.globals {
            frame.types.entry(key.clone()).or_insert(ty);
            frame.widths.entry(key.clone()).or_insert(width);
        }
        self.body(pou, &mut frame)?;
        let name = format!("OIP_FN_Type{}", self.compiled.len());
        self.blocks.push_str(&format!(
            "FUNCTION_BLOCK {name}\n{fields}{}{}END_FUNCTION_BLOCK\n",
            frame.instances, frame.statements
        ));
        if self.blocks.len() > MAX_DOCUMENT {
            return None;
        }
        self.active.remove(&at);
        self.compiled.insert(signature, name.clone());
        Some(name)
    }

    fn invoke(
        &mut self,
        pou: &Pou,
        frame: &mut Frame,
        args: Vec<Argument>,
        formal: bool,
        call_at: usize,
    ) -> Option<Expr> {
        // Positional arguments follow input/in-out declaration order.
        // Explicit outputs are optional, and never consume a position.
        let mut pins: Vec<_> = pou
            .vars
            .iter()
            .filter(|v| matches!(v.section, 1 | source::INOUT))
            .collect();
        let arity = pins.len();
        pins.extend(pou.vars.iter().skip(1).filter(|v| v.section == 2));
        self.budget = self.budget.checked_sub(pou.vars.len())?;
        let mut binding = vec![1, formal as u32, pins.len() as u32];
        let mut labels = HashMap::new();
        for (i, v) in pins.iter().enumerate() {
            self.budget = self.budget.checked_sub(self.words[v.name].len())?;
            if labels.insert(self.key(v.name), i as u32).is_some() {
                return None;
            }
            binding.extend([
                i as u32,
                match v.section {
                    source::INOUT => 1,
                    2 => 2,
                    _ => 0,
                },
            ]);
        }
        let fn_name = pou
            .name
            .and_then(|n| self.words.get(n))
            .map(String::as_str)
            .unwrap_or("function");
        for arg in &args {
            let slot = if formal {
                let name = arg.name.as_ref()?;
                let Some(&idx) = labels.get(name) else {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("'{fn_name}' has no input '{name}'")
                    });
                    return None;
                };
                idx
            } else {
                0
            };
            binding.extend([slot, arg.output as u32]);
        }
        let plan = crate::plan::plan(&binding);
        if plan.first() != Some(&1) {
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                if formal {
                    let mut seen = HashSet::new();
                    for arg in &args {
                        if let Some(name) = &arg.name {
                            if arg.output
                                && let Some(v) = pins.iter().find(|v| self.key(v.name) == *name)
                                && v.section != 2
                            {
                                return format!(
                                    "'{fn_name}' has no output '{}'",
                                    self.words[v.name]
                                );
                            }
                            if !seen.insert(name.as_str()) {
                                let raw = pins
                                    .iter()
                                    .find(|v| self.key(v.name) == *name)
                                    .map(|v| self.words[v.name].as_str())
                                    .unwrap_or(name.as_str());
                                return format!("'{fn_name}' input '{raw}' is given twice");
                            }
                        }
                    }
                    for v in &pins {
                        if v.section == source::INOUT && !seen.contains(self.key(v.name).as_str()) {
                            return format!(
                                "'{fn_name}' requires VAR_IN_OUT '{}'",
                                self.words[v.name]
                            );
                        }
                    }
                }
                format!("invalid call to '{fn_name}'")
            });
            return None;
        }
        let mut order: Vec<_> = (0..pins.len())
            .map(|i| (!formal && i < arity).then_some(i))
            .collect();
        for &[slot, i] in plan[1..].as_chunks::<2>().0 {
            order[slot as usize] = Some(i as usize);
        }
        let mut families = HashMap::new();
        for (v, &i) in pins.iter().zip(&order) {
            if let (Ty::Block(type_name), Some(index)) = (v.ty, i) {
                let key = self.key(type_name);
                let mask = members(&key)?;
                args[index].value.constrain(
                    families.entry(key).or_insert_with(|| vec![mask]),
                    v.section != 1,
                    frame
                        .widths
                        .get(&args[index].value.text.to_ascii_uppercase())
                        .copied()
                        .unwrap_or(0),
                )?;
            }
        }
        let mut resolved = HashMap::new();
        let mut capacities = HashMap::new();
        for (family, packet) in families {
            let [1, t, capacity] = *generics::plan(&packet).as_slice() else {
                let arg_tok = if self.words.get(call_at + 1).map(String::as_str) == Some("(") {
                    if self.words.get(call_at + 3).map(String::as_str) == Some(":=") {
                        call_at + 4
                    } else {
                        call_at + 2
                    }
                } else {
                    call_at
                };
                let s = self.spans.get(arg_tok).copied().unwrap_or([0, 1, 1, 1]);
                crate::diagnostics::record_span(s[0], s[1], s[2], s[3], false, || {
                    format!("cannot resolve generic family '{family}'")
                });
                return None;
            };
            capacities.insert(family.clone(), u16::try_from(capacity).ok()?);
            resolved.insert(family, *TYPES.get(t as usize)?);
        }
        let resolve = |v: &Var| match v.ty {
            Ty::Scalar(t) => Some(t),
            Ty::Block(i) => {
                let family = self.key(i);
                resolved.get(&family).copied().or_else(|| {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("cannot infer {family}")
                    });
                    None
                })
            }
        };
        let types = pou.vars.iter().map(resolve).collect::<Option<Vec<_>>>()?;
        let widths: Vec<_> = pou
            .vars
            .iter()
            .map(|v| match v.ty {
                Ty::Scalar(_) => v.capacity,
                Ty::Block(i) => capacities[&self.key(i)],
            })
            .collect();
        let mut transfers = Vec::new();
        let mut written = HashMap::new();
        let mut aliases = HashMap::new();
        for (v, i) in pins.iter().zip(order) {
            let value = if let Some(i) = i {
                let value = &args[i].value.text;
                if matches!(v.section, 2 | source::INOUT) {
                    let key = value.to_ascii_uppercase();
                    if v.section == source::INOUT && frame.loop_vars.contains(&key) {
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            format!(
                                "cannot pass FOR control variable '{value}' to VAR_IN_OUT '{}'",
                                self.words[v.name]
                            )
                        });
                        return None;
                    }
                    let Some(&got) = frame.types.get(&key) else {
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            format!(
                                "VAR_IN_OUT '{}' needs a variable (cannot pass CONSTANT or expression)",
                                self.words[v.name]
                            )
                        });
                        return None;
                    };
                    let want = resolve(v)?;
                    if got != want
                        || (v.section == source::INOUT
                            && v.capacity != 0
                            && frame.widths.get(&key) != Some(&v.capacity))
                    {
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            let want_name = format!("{want:?}").to_ascii_uppercase();
                            let got_name = format!("{got:?}").to_ascii_uppercase();
                            format!(
                                "VAR_IN_OUT '{}' needs exactly {want_name}, got {got_name} (cannot assign {got_name} to '{}' of type {want_name})",
                                self.words[v.name], self.words[v.name]
                            )
                        });
                        return None;
                    }
                    if let Some(&(prior, mode)) = written.get(&key) {
                        if mode != source::INOUT || v.section != source::INOUT {
                            return None;
                        }
                        aliases.insert(v.name, prior);
                        continue;
                    }
                    written.insert(key, (v.name, v.section));
                    frame.effects += 1;
                }
                value.clone()
            } else if v.section == 2 {
                continue;
            } else {
                self.defaults
                    .get(&v.name)
                    .cloned()
                    .unwrap_or(initial(resolve(v)?, v))
            };
            let op = if v.section == 2 { "=>" } else { ":=" };
            transfers.push(format!("{} {op} {value}", self.words[v.name]));
        }
        let block = self.specialize(pou, &types, &widths, &aliases)?;

        self.budget = self.budget.checked_sub(self.words[pou.name?].len() + 64)?;
        let instance = format!("OIP_FN_Call{}", frame.calls);
        frame.calls += 1;
        frame
            .instances
            .push_str(&format!("VAR {instance} : {block}; END_VAR\n"));
        if !matches!(
            types[0],
            Scalar::String
                | Scalar::Wstring
                | Scalar::Ustring
                | Scalar::Date
                | Scalar::Dt
                | Scalar::Tod
        ) && !crate::source_body::long_calendar::long(types[0])
            && !source::character(types[0])
            && written.is_empty()
        {
            return Some(Expr::fixed(
                format!(
                    "OIP_FN_EVAL({instance}({}),{instance}.{})",
                    transfers.join(", "),
                    self.words[pou.name?]
                ),
                types[0],
            ));
        }
        if pou.vars.iter().any(|v| v.section == source::EXTERNAL) {
            frame.effects += 1;
        }
        frame
            .statements
            .push_str(&format!("{instance}({});\n", transfers.join(", ")));
        Some(Expr::fixed(
            format!("{instance}.{}", self.words[pou.name?]),
            types[0],
        ))
    }
}

/// A single read-only reference pin supplied as REF(variable) has the
/// same lifetime as the call. Bind its type from the variable itself.
pub(crate) fn read_refs(src: &str) -> Option<(String, Vec<String>)> {
    if let Some(text) = crate::aggregate_source::reference::read(src) {
        let (text, names) = crate::aggregate_source::expand(&text)?;
        return Some((expand(&text)?, names));
    }
    let source: Vec<_> = src.encode_utf16().collect();
    let mut tokens = Vec::new();
    lexer::lex(&source, &mut tokens);
    let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
    if rows.last()?[0] != lexer::EOF {
        return None;
    }
    let keys = (0..rows.len())
        .map(|i| crate::source_build::word(&source, &tokens, i))
        .collect::<Option<Vec<_>>>()?;
    let mut skip = HashSet::new();
    let mut defs = HashMap::new();
    for (i, w) in keys.windows(4).enumerate() {
        if w[2] != "REF_TO" {
            continue;
        }
        let width = if keys.get(i + 4)? == "[" && keys.get(i + 6)? == "]" {
            3
        } else {
            0
        };
        let first = i.checked_sub(5 + width)?;
        if keys[first] != "FUNCTION"
            || keys[first + 1] == w[0]
            || keys.get(first + 3..first + 4 + width)? != keys.get(i + 3..i + 4 + width)?
            || keys[i - 1] != "VAR_INPUT"
            || w[1] != ":"
            || members(&w[3]).is_none() && source::scalar(&w[3]).is_none()
            || keys.get(i + 4 + width)? != ";"
            || keys.get(i + 5 + width)? != "END_VAR"
        {
            return None;
        }
        if defs
            .insert(keys[first + 1].clone(), (i + 3, width))
            .is_some()
        {
            return None;
        }
        skip.insert(i + 2);
        let mut j = i + 6 + width;
        while keys.get(j)? != "END_FUNCTION" {
            if keys[j].starts_with("VAR") || matches!(keys[j].as_str(), "REF" | "REF_TO") {
                return None;
            }
            if keys[j] == w[0] {
                if keys.get(j + 1)? != "^"
                    || matches!(keys.get(j + 2)?.as_str(), ":=" | "." | "[")
                    || keys[j - 1] == "=>"
                {
                    return None;
                }
                skip.insert(j + 1);
            }
            j += 1;
        }
    }
    if defs.is_empty() {
        return None;
    }
    for (i, key) in keys.iter().enumerate() {
        if !defs.contains_key(key) || keys.get(i + 1)? != "(" {
            continue;
        }
        if keys.get(i + 2)? != "REF"
            || keys.get(i + 3)? != "("
            || rows.get(i + 4)?[0] != lexer::IDENT
            || keys.get(i + 5)? != ")"
            || keys.get(i + 6)? != ")"
        {
            return None;
        }
        let &(pin, width) = defs.get(key)?;
        if source::scalar(&keys[pin]).is_some() {
            // Dereferencing a concrete reference never performs a widening
            // conversion, including between different string capacities.
            let scope = keys[..i].iter().rposition(|w| {
                matches!(
                    w.as_str(),
                    "END_FUNCTION" | "END_FUNCTION_BLOCK" | "PROGRAM"
                )
            })?;
            let mut matches = keys[scope..i]
                .windows(2)
                .enumerate()
                .filter(|(_, w)| w[0] == keys[i + 4] && w[1] == ":");
            let actual = scope + matches.next()?.0 + 2;
            if matches.next().is_some()
                || keys.get(actual..actual + 1 + width)? != keys.get(pin..pin + 1 + width)?
                || keys.get(actual + 1 + width)? == "["
            {
                return None;
            }
        }
        skip.extend([i + 2, i + 3, i + 5]);
    }
    let mut result = String::new();
    for (i, &[_, a, b, ..]) in rows.iter().enumerate() {
        if !skip.contains(&i) {
            result.push_str(&String::from_utf16(&source[a as usize..b as usize]).ok()?);
            result.push(' ');
        }
    }
    if result.len() > MAX_DOCUMENT {
        return None;
    }
    let (st, names) = if keys.iter().any(|s| matches!(s.as_str(), "TYPE" | "ARRAY")) {
        crate::aggregate_source::expand(&result)?
    } else {
        (result, Vec::new())
    };
    Some((expand(&st)?, names))
}

pub(crate) fn expand(src: &str) -> Option<String> {
    let Prepared {
        words,
        spans,
        defs,
        defaults,
    } = prepare(src)?;
    if defs.is_empty() {
        // Whole aggregate results already use a typed output block.
        return Some(src.to_owned());
    }
    let source: Vec<_> = words.join(" ").encode_utf16().collect();
    if source.len() > MAX_DOCUMENT {
        return None;
    }
    let mut tokens = Vec::new();
    lexer::lex(&source, &mut tokens);
    if tokens.len() != (words.len() + 1) * lexer::STRIDE {
        return None;
    }
    let mut tree = Vec::new();
    parser::parse(&source, &tokens, &mut tree, None);
    let unit = source::parse(&source, &tokens, &tree)?;
    let mut lower = Lower {
        defaults: &defaults,
        words: &words,
        spans: &spans,
        tree: &tree,
        globals: unit
            .globals
            .iter()
            .filter_map(|v| {
                if let Ty::Scalar(t) = v.ty {
                    Some((words[v.name].to_ascii_uppercase(), (t, v.capacity)))
                } else {
                    None
                }
            })
            .collect(),
        functions: HashMap::new(),
        active: HashSet::new(),
        compiled: HashMap::new(),
        blocks: String::new(),
        budget: MAX_DOCUMENT,
        depth: 0,
    };
    let mut skip = HashMap::new();
    let mut names = HashSet::new();
    let mut frames = Vec::new();
    for b in &unit.blocks {
        let at = b.name?;
        let name = lower.key(at);
        if !names.insert(name.clone()) {
            return None;
        }
        if defs.contains(&at) {
            let mut end = at + 1;
            while !words.get(end)?.eq_ignore_ascii_case("END_FUNCTION_BLOCK") {
                end += 1;
            }
            end += 1;
            if words.get(end).is_some_and(|s| s == ";") {
                end += 1;
            }
            skip.insert(at - 1, end);
            lower.functions.insert(name, b);
        } else {
            frames.push(b);
        }
    }
    if defs.len() != lower.functions.len() {
        return None;
    }
    for program in std::iter::once(&unit.main).chain(&unit.others) {
        if program.name.is_some_and(|at| !names.insert(lower.key(at))) {
            return None;
        }
        frames.push(program);
    }
    let mut replacements = HashMap::new();
    for pou in frames {
        let Some(&start) = pou.body.first() else {
            continue;
        };
        let end = tree[(tree[*pou.body.last()?] & !FLAGS) as usize] as usize;
        // Only a caller needs a frame for the lowered function instances.
        if !words.get(start..end)?.windows(2).any(|pair| {
            pair[1] == "(" && lower.functions.contains_key(&pair[0].to_ascii_uppercase())
        }) {
            continue;
        }
        let mut frame = Frame::default();
        for var in unit.globals.iter().chain(&pou.vars) {
            let key = lower.key(var.name);
            if let Ty::Scalar(ty) = var.ty {
                frame.widths.insert(key.clone(), var.capacity);
                frame.types.insert(key, ty);
            } else {
                frame.types.remove(&key);
            }
        }
        lower.body(pou, &mut frame)?;
        frame.instances.push_str(&frame.statements);
        replacements.insert(start, frame.instances);
        skip.insert(start, end);
    }
    // Never erase an unchecked ordinary function, even if it was unused.
    for pou in &unit.blocks {
        if !defs.contains(&pou.name?) {
            continue;
        }
        if let Some(types) = pou
            .vars
            .iter()
            .map(|v| match v.ty {
                Ty::Scalar(t) => Some(t),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()
        {
            if !lower.compiled.keys().any(|(at, _)| Some(*at) == pou.name) {
                let widths: Vec<_> = pou.vars.iter().map(|v| v.capacity).collect();
                lower.specialize(pou, &types, &widths, &HashMap::new())?;
            }
        } else if !lower.compiled.keys().any(|(at, _)| Some(*at) == pou.name) {
            // Uncalled derived-type templates have no elementary member.
            // Copies can be verified without assigning an artificial type.
            if pou
                .vars
                .iter()
                .all(|v| matches!(v.ty,Ty::Block(at) if lower.key(at)=="ANY_DERIVED"))
                && pou
                    .vars
                    .iter()
                    .any(|v| matches!(v.section, 1 | source::INOUT))
            {
                let names = pou
                    .vars
                    .iter()
                    .map(|v| lower.key(v.name))
                    .collect::<HashSet<_>>();
                if names.len() != pou.vars.len()
                    || pou
                        .vars
                        .iter()
                        .any(|v| lower.defaults.contains_key(&v.name) || v.retain.is_some())
                {
                    return None;
                }
                for &start in &pou.body {
                    let offset = (tree[start] & !FLAGS) as usize;
                    let r = &tree[offset..offset + tree[offset + 3] as usize];
                    let root = r[1] as usize;
                    if node(r, r[1]).0 != Kind::Assign as u32 {
                        return None;
                    }
                    for &id in &r[root + 1..=root + 2] {
                        let (kind, at) = node(r, id);
                        if kind != Kind::Atom as u32 || !names.contains(&lower.key(at)) {
                            return None;
                        }
                    }
                }
                continue;
            }
            // No call supplies a type. Check the template in an uninstantiated
            // block, with one consistent member per inferable family. Actual
            // calls always specialize afresh from the supplied arguments.
            let mut inferred = HashMap::new();
            for var in &pou.vars {
                if matches!(var.section, 1 | source::INOUT)
                    && let Ty::Block(at) = var.ty
                {
                    let family = lower.key(at);
                    let mask = members(&family)?;
                    let ty = [
                        Scalar::Int,
                        Scalar::Byte,
                        Scalar::Real,
                        Scalar::Time,
                        Scalar::String,
                    ]
                    .into_iter()
                    .chain(TYPES.iter().copied())
                    .find(|&t| mask & (1u32 << t as u32) != 0)?;
                    inferred.insert(family, ty);
                }
            }
            let mut types = Vec::new();
            let mut widths = Vec::new();
            for var in &pou.vars {
                let (ty, width) = match var.ty {
                    Ty::Scalar(t) => (t, var.capacity),
                    Ty::Block(at) => {
                        let family = lower.key(at);
                        let Some(&ty) = inferred.get(&family) else {
                            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                                format!("no input parameter to infer {family}")
                            });
                            return None;
                        };
                        let width =
                            if matches!(ty, Scalar::String | Scalar::Wstring | Scalar::Ustring) {
                                80
                            } else {
                                0
                            };
                        (ty, width)
                    }
                };
                types.push(ty);
                widths.push(width);
            }
            lower.specialize(pou, &types, &widths, &HashMap::new())?;
        }
    }
    let mut output = lower.blocks;
    let mut at = 0;
    while at < words.len() {
        if let Some(&end) = skip.get(&at) {
            if let Some(body) = replacements.get(&at) {
                output.push_str(body);
            }
            at = end;
        } else {
            output.push_str(&words[at]);
            output.push(' ');
            at += 1;
        }
    }
    (output.len() <= MAX_DOCUMENT).then_some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compile(src: &str) -> (String, crate::Image) {
        let text = expand(src).expect("lower FUNCTION declarations");
        let image = crate::Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap_or_else(|| panic!("failed to compile {text}"));
        (text, image)
    }

    #[test]
    fn unused_templates_need_an_inference_pin_and_a_nonrecursive_body() {
        let src =
            "FUNCTION Twice:ANY_NUM VAR_INPUT x:any_num; END_VAR VAR_TEMP sum:ANY_NUM; END_VAR
            sum:=x+x; Twice:=sum; END_FUNCTION";
        compile(src);
        compile(
            "FUNCTION Invert:ANY_BIT VAR_INPUT bits:ANY_BIT; END_VAR Invert:=NOT bits; END_FUNCTION",
        );
        assert!(expand(&src.replace("x:any_num", "x:INT")).is_none());
        assert!(expand(&src.replace("x+x", "Twice(x)")).is_none());
    }

    #[test]
    fn generic_example_binds_literal_arguments_to_the_supplied_type() {
        let (_, image) = compile(include_str!("../../../examples/plc/generic-functions.st"));
        assert_eq!(image.blocks.len(), 2);
        assert_eq!(image.blocks[0].fields[1].scalar, Some(Scalar::Uint));
        assert_eq!(image.blocks[1].fields[1].scalar, Some(Scalar::Lreal));
        assert_eq!(image.main.fields[2].name, "countOK");
    }

    #[test]
    fn nested_calls_share_code_and_keep_each_result_until_consumed() {
        let (text, image) = compile(
            "FUNCTION Dbl : INT VAR_INPUT v : INT; END_VAR Dbl := v * 2; END_FUNCTION
            FUNCTION Quad : INT VAR_INPUT v : INT; END_VAR Quad := Dbl(Dbl(v)); END_FUNCTION
            VAR_INPUT n : INT; END_VAR VAR_OUTPUT r : INT; END_VAR
            r := Quad(n) + dbl(n);",
        );
        assert_eq!(image.blocks.len(), 2);
        assert_eq!(
            image.blocks[1]
                .fields
                .iter()
                .filter(|f| f.block == Some(0))
                .count(),
            2
        );
        assert_eq!(text.matches("Dbl := 0;").count(), 1);
    }

    #[test]
    fn default_inputs_and_initial_locals_are_set_for_every_call() {
        let (text, image) = compile(
            "FUNCTION Scale : INT
            VAR_INPUT v : INT; gain : INT := 2; END_VAR VAR tmp : INT := 10; END_VAR
            tmp := tmp + v * gain; Scale := tmp; END_FUNCTION
            VAR_OUTPUT a, b : INT; END_VAR a := Scale(v := 5); b := Scale(gain := 3, v := 2);",
        );
        assert_eq!(image.blocks.len(), 1);
        assert!(text.contains("tmp := 10;"));
        assert!(text.contains("OIP_FN_EVAL(OIP_FN_Call0(v := 5, gain := 2),OIP_FN_Call0.Scale)"));
        assert!(text.contains("OIP_FN_EVAL(OIP_FN_Call1(v := 2, gain := 3),OIP_FN_Call1.Scale)"));
    }

    #[test]
    fn writable_pins_follow_declaration_order_and_allow_unconnected_outputs() {
        let (text, image) = compile(
            "FUNCTION Adjust:INT
            VAR_IN_OUT n:INT; END_VAR VAR_OUTPUT twice:INT; END_VAR
            VAR_INPUT amount:INT:=3; END_VAR
            n:=n+amount; twice:=n*2; Adjust:=n; END_FUNCTION
            VAR count,first,second,doubled:INT; END_VAR
            first:=Adjust(twice=>doubled,n:=count);
            second:=Adjust(count,4);",
        );
        assert_eq!(image.blocks.len(), 1);
        assert!(text.contains("n := count, amount := 3, twice => doubled"));
        assert!(text.contains("n := count, amount := 4)"));
        assert!(text.contains("twice := 0;"));
        assert!(!text.contains("n := 0;"));
        compile(
            "FUNCTION F:INT VAR_IN_OUT n:INT; END_VAR n:=n+1; F:=n*2; END_FUNCTION
                 VAR x,y:INT; END_VAR y:=F(x);",
        );
        compile(
            "FUNCTION Twice:INT VAR_INPUT x:INT; END_VAR VAR_OUTPUT shifted:INT; END_VAR
                 shifted:=x+1; Twice:=x*2; END_FUNCTION VAR x,y,z:INT; END_VAR
                 x:=Twice(x:=3,shifted=>y); z:=Twice(2);",
        );
    }

    #[test]
    fn generic_inouts_and_outputs_require_a_single_exact_type_per_family() {
        let src = "FUNCTION Accumulate:ANY_INT VAR_IN_OUT total:ANY_INT; END_VAR
          VAR_INPUT flag:ANY_BIT; delta:ANY_INT; END_VAR VAR_OUTPUT flipped:ANY_BIT; END_VAR
          flipped:=NOT flag; total:=total+delta; Accumulate:=total; END_FUNCTION
          VAR n:DINT:=8; b:BYTE; result:DINT; END_VAR
          result:=Accumulate(flag:=BYTE#1,flipped=>b,total:=n,delta:=4);";
        compile(src);
        assert!(expand(&src.replace("b:BYTE", "b:BOOL")).is_none());
        assert!(expand(&src.replace("total:=n", "total:=1")).is_none());
    }

    #[test]
    fn mutable_arguments_preserve_aliases_and_require_exact_places() {
        let prefix = "FUNCTION F:INT VAR_IN_OUT a,b:INT; END_VAR VAR_OUTPUT v:INT; END_VAR
          a:=b; v:=b; F:=a; END_FUNCTION VAR x,y,z:INT; w:DINT; END_VAR ";
        for bad in [
            "z:=F(x,w);",
            "z:=F(x,2);",
            "z:=F(x,y+1);",
            "z:=F(a:=x);",
            "z:=F(a:=x,b:=y,v=>x);",
            "z:=F(a:=x,b:=y,v:=z);",
        ] {
            assert!(expand(&format!("{prefix}{bad}")).is_none(), "{bad}");
        }
        for valid in [
            "z:=F(x,X);",
            "z:=F(z,x);",
            "z:=x+F(x,y);",
            "z:=F(x,y)+F(y,x);",
        ] {
            compile(&format!("{prefix}{valid}"));
        }
    }

    #[test]
    fn defaults_and_initializers_are_checked_after_family_resolution() {
        compile(
            "FUNCTION Plus:ANY_NUM VAR_INPUT x:ANY_NUM; y:ANY_NUM:=1; END_VAR
            Plus:=x+y; END_FUNCTION VAR u:USINT; END_VAR u:=Plus(x:=USINT#4);",
        );
        compile(
            "FUNCTION Twice:ANY_NUM VAR_INPUT a:ANY_NUM; END_VAR Twice:=a+a; END_FUNCTION
            FUNCTION Four:ANY_NUM VAR_INPUT x:ANY_NUM; END_VAR
            VAR mid:ANY_NUM:=Twice(0); END_VAR mid:=Twice(x)+mid; Four:=Twice(mid); END_FUNCTION
            VAR y:LREAL; END_VAR y:=Four(LREAL#0.125);",
        );
    }
    #[test]
    fn generic_temporaries_and_conditionally_evaluated_calls() {
        let (text, image) = compile(
            "FUNCTION Twice : ANY_NUM VAR_INPUT x : any_num; END_VAR
            VAR_TEMP sum : ANY_NUM; END_VAR sum := x + x; Twice := sum; END_FUNCTION
            PROGRAM P VAR a : UINT; b : REAL; END_VAR
            IF a > 1 THEN a := Twice(a); ELSIF Twice(b) > b THEN b := Twice(0.25); END_IF;
            END_PROGRAM",
        );
        assert_eq!(image.blocks.len(), 2);
        assert!(text.find("ELSE").unwrap() < text.find("(x := b)").unwrap());
    }

    #[test]
    fn unsafe_or_invalid_functions_are_never_erased() {
        let prefix = "FUNCTION F : INT VAR_INPUT x : INT; END_VAR F := x; END_FUNCTION ";
        for suffix in [
            "VAR n : INT; END_VAR n := F();",
            "VAR n : INT; END_VAR n := F(x := 1, x := 2);",
            "VAR n : INT; END_VAR n := F(y := 1);",
            "VAR n : INT; END_VAR n := F(x => n);",
            "VAR oip_fn_call0 : INT; END_VAR oip_fn_call0 := F(1);",
        ] {
            assert!(expand(&format!("{prefix}{suffix}")).is_none(), "{suffix}");
        }
        for src in [
            "FUNCTION F : INT F := F(); END_FUNCTION VAR n:INT; END_VAR n:=F();",
            "FUNCTION F : INT x := 2; F := 1; END_FUNCTION VAR_GLOBAL y:INT; END_VAR y := F();",
            "FUNCTION F : INT VAR x:TON; END_VAR F := 1; END_FUNCTION VAR n:INT; END_VAR n:=F();",
            "FUNCTION F : ANY_INT VAR_INPUT a,b:ANY_INT; END_VAR F:=a+b; END_FUNCTION
             VAR n:SINT; END_VAR n:=F(n,128);",
            "FUNCTION F : ANY_INT VAR_INPUT a,b:ANY_INT; END_VAR F:=a+b; END_FUNCTION
             VAR n:UINT; x:INT; END_VAR n:=F(n,x);",
        ] {
            assert!(
                expand(src)
                    .and_then(|s| crate::Compiler::default()
                        .compile(&s.encode_utf16().collect::<Vec<_>>()))
                    .is_none(),
                "{src}"
            );
        }
    }
}
