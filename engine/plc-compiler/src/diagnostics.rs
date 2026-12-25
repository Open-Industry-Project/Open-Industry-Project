//! Source positions count UTF-16 code units in both hosts.
#[derive(Debug, PartialEq)]
pub struct Diagnostic {
    pub offset: u32,
    pub line: u32,
    pub column: u32,
    pub length: u32,
    pub message: String,
}

use crate::{
    check,
    lexer::{self, STRIDE},
    parser::{self, FLAGS, Kind, SHIFT},
    rules::{Scalar, TYPES},
    source::{self, Ty},
    source_build::word,
};
use std::cell::RefCell;
use std::collections::HashMap;

thread_local! {
    static CAPTURE: RefCell<Option<Option<Diagnostic>>> = const { RefCell::new(None) };
}

pub(crate) fn capturing() -> bool {
    CAPTURE.with_borrow(|c| c.is_some())
}

pub(crate) fn record_span(
    from: u32,
    to: u32,
    line: u32,
    column: u32,
    config: bool,
    message: impl FnOnce() -> String,
) {
    CAPTURE.with_borrow_mut(|slot| {
        if let Some(err) = slot
            && err.is_none()
        {
            let mut length = (to.saturating_sub(from)).max(1);
            if config {
                length |= CONFIGURATION;
            }
            *err = Some(Diagnostic {
                offset: from,
                line,
                column,
                length,
                message: message(),
            });
        }
    });
}

pub(crate) fn record_tok(tokens: &[u32], at: usize, config: bool, message: impl FnOnce() -> String) {
    if !capturing() {
        return;
    }
    let rows = tokens.as_chunks::<STRIDE>().0;
    let idx = at.min(rows.len().saturating_sub(1));
    if let Some(&[_, from, to, line, column]) = rows.get(idx) {
        record_span(from, to, line, column, config, message);
    } else {
        record_span(0, 1, 1, 1, config, message);
    }
}

fn capture<F: FnOnce()>(f: F) -> Option<Diagnostic> {
    CAPTURE.with_borrow_mut(|slot| *slot = Some(None));
    f();
    CAPTURE.with_borrow_mut(|slot| slot.take().flatten())
}

#[path = "call_diagnostics.rs"]
mod calls;
#[path = "declaration_diagnostics.rs"]
mod declarations;
#[path = "literal_diagnostics.rs"]
mod literals;
#[path = "scalar_diagnostics.rs"]
mod scalars;
#[path = "sfc_diagnostics.rs"]
mod sfc_diag;

struct Reader<'a> {
    source: &'a [u16],
    tokens: &'a [u32],
    tree: &'a [u32],
    errors: Vec<Diagnostic>,
    checker: check::Checker,
    outputs: HashMap<String, HashMap<String, Scalar>>,
    instances: HashMap<usize, String>,
}
// A declaration with a rejected type still owns its name. Later uses
// must not add an undeclared-variable error.
type Symbols = HashMap<String, (Option<Scalar>, usize)>;

fn list(record: &[u32], id: u32) -> Option<&[u32]> {
    let (&len, words) = record.get(id as usize..)?.split_first()?;
    words.get(..len as usize)
}

fn ty_name(ty: Scalar) -> String {
    format!("{ty:?}").to_ascii_uppercase()
}

fn result(code: &[u32]) -> Option<Scalar> {
    // The arithmetic checker accepts numeric operands. A single expression
    // can also be a text or calendar value with a fully resolved type.
    if let [tag] = code
        && let Some(t) = TYPES.get(*tag as usize)
    {
        return Some(*t);
    }
    TYPES.get(*check::value(code)?.last()? as usize).copied()
}

fn text_type(t: Scalar) -> bool {
    matches!(t, Scalar::String | Scalar::Wstring | Scalar::Ustring) || source::character(t)
}

fn clock_type(t: Scalar) -> bool {
    matches!(t, Scalar::Time | Scalar::Date | Scalar::Tod | Scalar::Dt)
        || crate::source_body::long_calendar::long(t)
}

fn text_conversion(a: Scalar, b: Scalar) -> String {
    let (x, y) = (ty_name(a), ty_name(b));
    if [a, b]
        .iter()
        .all(|t| matches!(t, Scalar::String | Scalar::Wstring))
    {
        format!(
            "a STRING and a WSTRING do not mix (convert one side: {x}_TO_{y}(...) or {y}_TO_{x}(...))"
        )
    } else {
        format!("{x} and {y} need an explicit text conversion")
    }
}

fn mixed_arguments(name: &str, types: &[Scalar]) -> Option<String> {
    if let Some(&clock) = types.iter().find(|&&t| clock_type(t)) {
        let other = ty_name(*types.iter().find(|&&t| t != clock)?);
        let expected = ty_name(clock);
        return Some(format!(
            "'{name}' mixes {expected} with {other}; every argument must be {expected}"
        ));
    }
    let &first = types.iter().find(|&&t| text_type(t))?;
    if types.iter().any(|&t| !text_type(t)) {
        return Some(format!("'{name}' mixes STRING and non-STRING arguments"));
    }
    let other = *types.iter().find(|&&t| first != t)?;
    Some(format!("'{name}': {}", text_conversion(other, first)))
}

fn bit_mismatch(op: &str, ty: Scalar) -> String {
    let t = ty_name(ty);
    format!(
        "{op} is a bit-string operation; '{t}' is a number (convert it: {t}_TO_WORD(...), or declare the variable BYTE/WORD/DWORD)"
    )
}

fn arithmetic_mismatch(op: &str, ty: Scalar) -> Option<String> {
    let t = ty_name(ty);
    let n = match ty {
        Scalar::Byte => "USINT",
        Scalar::Word => "UINT",
        Scalar::Dword => "UDINT",
        Scalar::Lword => "ULINT",
        _ => return None,
    };
    Some(format!(
        "{op} is arithmetic; '{t}' is a bit string, which IEC does not do arithmetic on (convert it: {t}_TO_{n}(...))"
    ))
}

fn node(record: &[u32], i: usize) -> Option<(u32, usize)> {
    let header = *record.get(i)?;
    Some((
        header >> SHIFT,
        (record[2] + (header & ((1 << SHIFT) - 1))) as usize,
    ))
}
impl Reader<'_> {
    fn name(&self, i: usize) -> Option<String> {
        let row = self.tokens.as_chunks::<STRIDE>().0.get(i)?;
        String::from_utf16(&self.source[row[1] as usize..row[2] as usize]).ok()
    }

    fn report(&mut self, i: usize, length: u32, message: String) -> Option<()> {
        let &[_, offset, end, line, column] = self.tokens.as_chunks::<STRIDE>().0.get(i)?;
        if self.errors.len() < 100 {
            self.errors.push(Diagnostic {
                offset,
                line,
                column,
                length: if length == 0 { end - offset } else { length },
                message,
            });
        }
        Some(())
    }

    fn symbols(&mut self, vars: &[source::Var], standalone: bool) -> Option<Symbols> {
        let mut symbols = Symbols::new();
        for d in vars {
            if matches!(
                d.section,
                source::EXTERNAL | source::INOUT | source::PROGRAM_ALIAS
            ) {
                return None;
            }
            let key = word(self.source, self.tokens, d.name)?;
            if let Some(&(_, prev)) = symbols.get(&key) {
                let declared = self.name(d.name)?;
                let first = self.name(prev)?;
                let mut message = format!("duplicate declaration '{declared}'");
                if first != declared {
                    message.push_str(&format!(
                        " ('{first}' is already declared; identifiers are case-insensitive)"
                    ));
                }
                self.report(d.name, 0, message)?;
                continue;
            }
            let ty = match d.ty {
                Ty::Scalar(t) => Some(t),
                Ty::Block(at) if standalone => {
                    let name = word(self.source, self.tokens, at)?;
                    if let Some(kind) = crate::standard_records::kind(&name) {
                        if !self.outputs.contains_key(&name)
                            && let Some(pins) = crate::standard_records::pins(kind)
                        {
                            let fields = pins
                                .iter()
                                .filter(|&&(_, _, dir)| dir == 2)
                                .map(|&(pin, scalar, _)| (pin.to_string(), scalar))
                                .collect();
                            self.outputs.insert(name.clone(), fields);
                        }
                        self.instances.insert(d.name, name);
                        None
                    } else if name.starts_with("ANY")
                        || matches!(
                            name.as_str(),
                            "RTC"
                                | "MUTEX"
                                | "LTIME"
                                | "LDATE"
                                | "LTOD"
                                | "LDT"
                                | "LTIME_OF_DAY"
                                | "LDATE_AND_TIME"
                                | "CHAR"
                                | "WCHAR"
                                | "UCHAR"
                                | "USTRING"
                        )
                    {
                        return None;
                    } else {
                        self.report(d.name, 0, format!("unknown type '{}'", self.name(at)?))?;
                        None
                    }
                }
                Ty::Block(at) => {
                    let name = word(self.source, self.tokens, at)?;
                    self.outputs.get(&name)?;
                    self.instances.insert(d.name, name);
                    None
                }
            };
            symbols.insert(key, (ty, d.name));
        }
        Some(symbols)
    }
    fn lookup(
        &mut self,
        at: usize,
        symbols: &Symbols,
        globals: &Symbols,
    ) -> Option<Option<(Scalar, usize)>> {
        let key = word(self.source, self.tokens, at)?;
        if let Some(&(ty, decl)) = symbols.get(&key).or_else(|| globals.get(&key)) {
            return Some(ty.map(|t| (t, decl)));
        }
        self.report(at, 0, format!("undeclared variable '{}'", self.name(at)?))?;
        Some(None)
    }

    // Only a bare literal can adopt the character type of its destination
    // or the other operand in a comparison.
    fn character_literal(&mut self, r: &[u32], child: u32, dest: Scalar) -> Option<bool> {
        if !source::character(dest) {
            return None;
        }
        let (kind, token) = node(r, child as usize)?;
        let &[tag, start, ..] = self.tokens.as_chunks::<STRIDE>().0.get(token)?;
        if kind != Kind::Atom as u32
            || tag != lexer::STR
            || !matches!(self.source.get(start as usize), Some(34 | 39))
        {
            return None;
        }
        let valid = source::quoted_as(self.source, self.tokens, token, dest).is_some();
        if !valid {
            self.report(
                token,
                1,
                format!("{} requires one character in range", ty_name(dest)),
            )?;
        }
        Some(valid)
    }

    fn expr(
        &mut self,
        r: &[u32],
        i: usize,
        symbols: &Symbols,
        globals: &Symbols,
        code: &mut Vec<u32>,
        depth: usize,
    ) -> Option<bool> {
        if depth > 64 {
            return None;
        }
        let (kind, at) = node(r, i)?;
        let text = word(self.source, self.tokens, at)?;
        if kind == Kind::Atom as u32 {
            if text == "NULL" && !symbols.contains_key(&text) && !globals.contains_key(&text) {
                if depth != 0 {
                    return None;
                }
                self.report(at, 0, "NULL is the reference to nothing: give it to a REF_TO (r := NULL;) or compare one with it (r <> NULL)".into())?;
                return Some(false);
            }
            code.push(match self.tokens[at * STRIDE] {
                lexer::IDENT => {
                    let Some((ty, _)) = self.lookup(at, symbols, globals)? else {
                        return Some(false);
                    };
                    ty as u32
                }
                lexer::KW if matches!(text.as_str(), "TRUE" | "FALSE") => Scalar::Bool as u32,
                lexer::STR => source::quoted(self.source, self.tokens, at)?.0 as u32,
                lexer::NUM => {
                    if let Some(Ok((ty, _))) = crate::source_body::long_calendar::literal(&text) {
                        ty as u32
                    } else if let Some((ty, _)) = crate::source_body::numeric::typed(&text) {
                        ty as u32
                    } else if source::duration(&text).is_some() {
                        Scalar::Time as u32
                    } else if let Some((ty, _)) = crate::source_body::calendar::literal(&text) {
                        ty as u32
                    } else {
                        let (number, real) = source::number(&text)?;
                        if real && (number as f32).is_finite() {
                            check::REAL_LITERAL
                        } else if !real && number <= i32::MAX as f64 {
                            check::LITERAL | number as u32
                        } else {
                            return None;
                        }
                    }
                }
                _ => return None,
            });
            return Some(true);
        }
        if kind == Kind::Member as u32 {
            let (base, owner) = node(r, r[i + 1] as usize)?;
            if base != Kind::Atom as u32 || self.tokens[owner * STRIDE] != lexer::IDENT {
                return None;
            }
            let key = word(self.source, self.tokens, owner)?;
            let Some(&(_, decl)) = symbols.get(&key).or_else(|| globals.get(&key)) else {
                self.lookup(owner, symbols, globals)?;
                return Some(false);
            };
            let name = self.instances.get(&decl)?;
            let fields = self.outputs.get(name)?;
            let Some(&ty) = fields.get(&text) else {
                let member = self.name(at)?;
                self.report(at, 0, format!("'{name}' has no readable output '{member}'"))?;
                return Some(false);
            };
            code.push(ty as u32);
            return Some(true);
        }
        if kind == Kind::Call as u32 {
            if matches!(
                text.as_str(),
                "REF"
                    | "LOCK"
                    | "TRYLOCK"
                    | "UNLOCK"
                    | "LOWER_BOUND"
                    | "UPPER_BOUND"
                    | "__ISVALIDREF"
            ) {
                return None;
            }
            if r[i + 2] != 0 {
                let mut pins = Vec::new();
                for &[pin, child] in list(r, r[i + 1])?.as_chunks::<2>().0 {
                    if pin >> 31 != 0 {
                        return None;
                    }
                    let pin_name = self.name((r[2] + pin) as usize)?;
                    let first = code.len();
                    if !self.expr(r, child as usize, symbols, globals, code, depth + 1)? {
                        return Some(false);
                    }
                    let ty = result(&code[first..])?;
                    code.truncate(first);
                    pins.push((pin_name, ty));
                }
                if let Some(Err(message)) = calls::formal_standard_call(&text, &pins) {
                    self.report(at, 0, message)?;
                    return Some(false);
                }
                return None;
            }
            let mut args = Vec::new();
            let mut untyped_nonneg = Vec::new();
            for &[_, child] in list(r, r[i + 1])?.as_chunks::<2>().0 {
                let first = code.len();
                if !self.expr(r, child as usize, symbols, globals, code, depth + 1)? {
                    return Some(false);
                }
                untyped_nonneg.push(calls::is_untyped_nonneg_int(&code[first..]));
                args.push(result(&code[first..])?);
                code.truncate(first);
            }
            if let Some(message) = literals::call_error(&text, &args) {
                self.report(at, 0, message)?;
                return Some(false);
            }
            if let Some(res) = calls::unary_builtin(&text, &args, &untyped_nonneg)
                .or_else(|| calls::text_conv(&text, &args))
                .or_else(|| calls::string_fn(&text, &args))
            {
                match res {
                    Ok(ty) => {
                        code.push(ty as u32);
                        return Some(true);
                    }
                    Err(message) => {
                        self.report(at, 0, message)?;
                        return Some(false);
                    }
                }
            }
            if text == "LEN_MAX"
                && args.len() == 1
                && text_type(args[0])
                && !source::character(args[0])
            {
                let child = list(r, r[i + 1])?[1] as usize;
                let (k, token) = node(r, child)?;
                if k == Kind::Atom as u32 && self.tokens[token * STRIDE] == lexer::STR {
                    self.report(
                        token,
                        1,
                        "LEN_MAX needs a string with a declared capacity".into(),
                    )?;
                    return Some(false);
                }
                return None;
            }
            let issue = match (text.as_str(), args.as_slice()) {
                ("CONCAT", _) if args.len() >= 2 => mixed_arguments(&text, &args),
                ("BCD_TO_INT", [ty]) if ty.number() => {
                    let t = ty_name(*ty);
                    Some(format!(
                        "'{text}' shifts a bit string; '{t}' is a number (convert it: {t}_TO_WORD(...))"
                    ))
                }
                (_, [_]) => scalars::conversion(&text),
                _ => None,
            };
            if let Some(message) = issue {
                self.report(at, 0, message)?;
                return Some(false);
            }
            let (group, n, variadic) = match text.as_str() {
                "MOVE" => (1, 1, false),
                "ABS" => (2, 1, false),
                "MIN" | "MAX" => (3, 2, true),
                "LIMIT" => (4, 3, false),
                "SEL" => (5, 3, false),
                "MUX" => (6, 2, true),
                "SQRT" | "SIN" | "COS" | "TAN" | "ASIN" | "ACOS" | "ATAN" | "EXP" | "LN"
                | "LOG" => (7, 1, false),
                "EXPT" => (8, 2, false),
                "TRUNC" => (9, 1, false),
                "SHL" | "SHR" | "ROL" | "ROR" => (10, 2, false),
                "LEN" | "LEN_MAX" | "LEN_CODE_UNIT" => (13, 1, false),
                "ADD" => (21, 2, true),
                "SUB" => (22, 2, false),
                "MUL" => (23, 2, true),
                "DIV" => (24, 2, false),
                "LT" | "LE" | "GT" | "GE" | "EQ" | "NE" => (25, 2, text != "NE"),
                "CONCAT" | "MID" | "LEFT" | "RIGHT" | "INSERT" | "DELETE" | "REPLACE" | "FIND"
                | "MULTIME" | "DIVTIME" => return None,
                _ if text.contains('_') => return None,
                _ => {
                    self.report(at, 0, format!("unknown function '{}'", self.name(at)?))?;
                    return Some(false);
                }
            };
            let count = args.len();
            if count < n || (!variadic && count != n) {
                let want = if variadic {
                    format!("at least {n}")
                } else {
                    n.to_string()
                };
                self.report(
                    at,
                    0,
                    format!("'{text}' expects {want} argument(s), got {count}"),
                )?;
                return Some(false);
            }
            let mut signature = vec![2, group, 0, 0, 0];
            signature.extend(args.iter().map(|t| *t as u32));
            if let [ty] = crate::standard::plan(&signature)[..] {
                code.push(ty);
                return Some(true);
            }
            let first = ty_name(args[0]);
            let message = match group {
                2 | 7..=9 => format!("'{text}' needs a numeric argument"),
                3 | 4 if args.contains(&Scalar::Bool) => {
                    format!("'{text}' needs ordered (numeric, TIME or STRING) arguments")
                }
                3 | 4 => mixed_arguments(&text, &args)?,
                25 if args.iter().any(|&t| clock_type(t)) || args.iter().all(|&t| text_type(t)) => {
                    mixed_arguments(&text, &args)?
                }
                5 if args[0] != Scalar::Bool => "'SEL' selector (1st arg) must be BOOL".into(),
                6 if matches!(
                    args[0],
                    Scalar::Bool | Scalar::Real | Scalar::Lreal | Scalar::Time
                ) =>
                {
                    "'MUX' needs an integer argument".into()
                }
                5 | 6 if args[1..].contains(&Scalar::Bool) => {
                    format!("'{text}' branches must be the same kind")
                }
                5 | 6 => mixed_arguments(&text, &args[1..])?,
                10 if !args[0].bits() => format!(
                    "'{text}' shifts a bit string; '{first}' is a number (convert it: {first}_TO_WORD(...))"
                ),
                10 => format!("'{text}' needs an integer argument"),
                13 if source::character(args[0]) => format!(
                    "'{text}' takes a string. Convert {first} to {} first",
                    first.replace("CHAR", "STRING")
                ),
                13 if !text_type(args[0]) => {
                    format!("'{text}' needs a STRING argument (write {first}_TO_STRING(...))")
                }
                _ => return None,
            };
            self.report(at, 0, message)?;
            return Some(false);
        }
        if kind == Kind::Unary as u32 {
            let first = code.len();
            let child = r[i + 1] as usize;
            if !self.expr(r, child, symbols, globals, code, depth + 1)? {
                return Some(false);
            }
            let ty = result(&code[first..])?;
            if text_type(ty) || clock_type(ty) && ty != Scalar::Time {
                return None;
            }
            let sign = match text.as_str() {
                "-" => "unary -",
                "+" => "unary +",
                "NOT" => "NOT",
                _ => return None,
            };
            if sign != "NOT" && ty == Scalar::Bool {
                self.report(at, 1, format!("{sign} on BOOL"))?;
                return Some(false);
            }
            if sign != "NOT" && ty.bits() {
                self.report(node(r, child)?.1, 1, arithmetic_mismatch(sign, ty)?)?;
                return Some(false);
            }
            if sign == "NOT"
                && ty != Scalar::Bool
                && !ty.bits()
                && code[first] & check::LITERAL == 0
                && code[first] != check::REAL_LITERAL
            {
                self.report(node(r, child)?.1, 1, bit_mismatch(sign, ty))?;
                return Some(false);
            }
            match sign {
                "NOT" => code.push(check::NOT),
                "unary -" => code.push(check::NEG),
                _ => {}
            }
            check::value(&code[first..])?;
            return Some(true);
        }
        if kind == Kind::Binary as u32 {
            if matches!(text.as_str(), "=" | "<>")
                && !symbols.contains_key("NULL")
                && !globals.contains_key("NULL")
            {
                for &child in &r[i + 1..=i + 2] {
                    let (k, token) = node(r, child as usize)?;
                    if k == Kind::Atom as u32 && word(self.source, self.tokens, token)? == "NULL" {
                        self.report(
                            at,
                            1,
                            "NULL is compared only with a REF_TO (or an interface): r <> NULL"
                                .into(),
                        )?;
                        return Some(false);
                    }
                }
            }
            let first = code.len();
            if !self.expr(r, r[i + 1] as usize, symbols, globals, code, depth + 1)? {
                return Some(false);
            }
            let second = code.len();
            if !self.expr(r, r[i + 2] as usize, symbols, globals, code, depth + 1)? {
                return Some(false);
            }
            if text == "**" {
                let left = result(&code[first..second])?;
                let right = result(&code[second..])?;
                if !left.number() || !right.number() {
                    self.report(at, 0, "'EXPT' needs a numeric argument".into())?;
                    return Some(false);
                }
                code.truncate(first);
                code.push(if left == Scalar::Lreal {
                    Scalar::Lreal as u32
                } else {
                    Scalar::Real as u32
                });
                return Some(true);
            }
            let op = match text.as_str() {
                "=" | "<>" | "<" | ">" | "<=" | ">=" => 0,
                "AND" | "OR" | "XOR" => 1,
                "+" => 2,
                "-" => 3,
                "*" => 4,
                "/" => 5,
                "MOD" => 6,
                _ => return None,
            };
            code.push(check::OP + op);
            if check::value(&code[first..]).is_none() {
                let left = result(&code[first..second])?;
                let right = result(&code[second..code.len() - 1])?;
                let mut pos = at;
                let message = match (op, left == Scalar::Bool, right == Scalar::Bool) {
                    _ if crate::source_body::long_calendar::long(left)
                        || crate::source_body::long_calendar::long(right) =>
                    {
                        literals::clock_error(&text, left, right, op == 0)?
                    }
                    _ if [left, right]
                        .iter()
                        .any(|&t| clock_type(t) && t != Scalar::Time) =>
                    {
                        return None;
                    }
                    _ if left == Scalar::Time || right == Scalar::Time => {
                        let (l, r) = (ty_name(left), ty_name(right));
                        match op {
                            0 if left != right => {
                                format!("cannot compare {l} with {r}; both sides must be TIME")
                            }
                            2 | 3 if left != right => format!(
                                "{text} on TIME needs both operands to be TIME (got {})",
                                if left == Scalar::Time { r } else { l }
                            ),
                            1 | 4..=6 => format!("{text} is not defined on TIME operands"),
                            _ => return None,
                        }
                    }
                    _ if text_type(left) || text_type(right) => {
                        if op == 0 && left != right {
                            for (target, other) in [(left, r[i + 2]), (right, r[i + 1])] {
                                if let Some(valid) = self.character_literal(r, other, target) {
                                    code.truncate(first);
                                    code.push(Scalar::Bool as u32);
                                    return Some(valid);
                                }
                            }
                        }
                        if left == right && op == 0 {
                            code.truncate(first);
                            code.push(Scalar::Bool as u32);
                            return Some(true);
                        }
                        let (l, r) = (ty_name(left), ty_name(right));
                        if left == right {
                            let fix = if text == "+" {
                                "; use CONCAT(a, b) to join strings"
                            } else {
                                ""
                            };
                            format!("{text} is not defined on {l} operands{fix}")
                        } else {
                            let action = if op == 0 { "compare" } else { "combine" };
                            let fix = if text_type(left) && text_type(right) {
                                text_conversion(left, right)
                            } else {
                                format!(
                                    "both sides must be {}",
                                    if text_type(left) { &l } else { &r }
                                )
                            };
                            format!("cannot {action} {l} with {r}; {fix}")
                        }
                    }
                    (1, true, false) | (1, false, true) => {
                        format!("{text} mixes BOOL and non-BOOL operands")
                    }
                    (2..=6, true, _) | (2..=6, _, true) => "arithmetic on BOOL operand".into(),
                    (1, _, _) => {
                        let (id, ty) = if !left.bits()
                            && code[first] & check::LITERAL == 0
                            && code[first] != check::REAL_LITERAL
                        {
                            (r[i + 1], left)
                        } else if !right.bits()
                            && code[second] & check::LITERAL == 0
                            && code[second] != check::REAL_LITERAL
                        {
                            (r[i + 2], right)
                        } else {
                            return None;
                        };
                        pos = node(r, id as usize)?.1;
                        bit_mismatch(&text, ty)
                    }
                    (2..=6, _, _) if left.bits() || right.bits() => {
                        let (id, ty) = if left.bits() {
                            (r[i + 1], left)
                        } else {
                            (r[i + 2], right)
                        };
                        pos = node(r, id as usize)?.1;
                        arithmetic_mismatch(&text, ty)?
                    }
                    (6, _, _)
                        if [left, right]
                            .iter()
                            .any(|t| matches!(t, Scalar::Real | Scalar::Lreal)) =>
                    {
                        "MOD is defined for integers only; for reals use x - TRUNC(x / y) * y"
                            .into()
                    }
                    _ => return None,
                };
                self.report(pos, 1, message)?;
                return Some(false);
            }
            return Some(true);
        }
        None
    }

    fn statement(
        &mut self,
        r: &[u32],
        i: usize,
        scope: (&Symbols, &Symbols),
        depth: usize,
        in_loop: bool,
    ) -> Option<()> {
        if depth > 64 {
            return None;
        }
        let (locals, globals) = scope;
        let (kind, at) = node(r, i)?;
        if kind == Kind::Assign as u32 {
            let (lhs, at) = node(r, r[i + 1] as usize)?;
            if lhs != Kind::Atom as u32 || self.tokens[at * STRIDE] != lexer::IDENT {
                return None;
            }
            let Some((dest, decl)) = self.lookup(at, locals, globals)? else {
                return Some(());
            };
            let mut code = Vec::new();
            if !self.expr(r, r[i + 2] as usize, locals, globals, &mut code, 0)? {
                return Some(());
            }
            code.push(check::STORE + dest as u32);
            if self.checker.check(&code).len() == code.len() {
                return Some(());
            }
            code.pop();
            let from = result(&code)?;
            if self.character_literal(r, r[i + 2], dest).is_some() {
                return Some(());
            }
            if from.assignable(dest) {
                return (text_type(from) || clock_type(from)).then_some(());
            }
            let a = format!("{from:?}").to_uppercase();
            let b = format!("{dest:?}").to_uppercase();
            let fix = if !text_type(from)
                && !text_type(dest)
                && [from, dest]
                    .iter()
                    .any(|&t| clock_type(t) || t == Scalar::Bool)
            {
                String::new()
            } else {
                format!(" (write {a}_TO_{b}(...))")
            };
            self.report(
                at,
                1,
                format!(
                    "cannot assign {a} to '{}' of type {b}{fix}",
                    self.name(decl)?
                ),
            )?;
        } else if kind == Kind::Block as u32 {
            if node(r, r[i + 3] as usize)?.0 != Kind::Atom as u32
                || self.tokens[at * STRIDE] != lexer::IDENT
            {
                return None;
            }
            let name = self.name(at)?;
            let key = word(self.source, self.tokens, at)?;
            if let Some(&(ty, decl)) = locals.get(&key).or_else(|| globals.get(&key)) {
                if ty.is_some() {
                    self.report(at, 0, format!("'{name}' is not a function block"))?;
                } else if let Some(block_name) = self.instances.get(&decl).cloned()
                    && let Some(block_kind) = crate::standard_records::kind(&block_name)
                    && let Some(pins) = crate::standard_records::pins(block_kind)
                    && r[i + 2] != 0
                {
                    for &[arg, value] in list(r, r[i + 1])?.as_chunks::<2>().0 {
                        if arg >> 31 != 0 {
                            continue;
                        }
                        let pin_tok = (r[2] + arg) as usize;
                        let pin_key = word(self.source, self.tokens, pin_tok)?;
                        let pin_name = self.name(pin_tok)?;
                        let Some(&(_, expected, _)) =
                            pins.iter().find(|&&(p, _, dir)| dir == 1 && p == pin_key)
                        else {
                            continue;
                        };
                        let mut code = Vec::new();
                        if self.expr(r, value as usize, locals, globals, &mut code, 0)? {
                            let from = result(&code)?;
                            if !from.assignable(expected) {
                                let a = ty_name(from);
                                let b = ty_name(expected);
                                self.report(
                                    pin_tok,
                                    1,
                                    format!(
                                        "cannot assign {a} to {block_name} input '{pin_name}' of type {b}"
                                    ),
                                )?;
                            }
                        }
                    }
                }
            } else if key == "ASSERT" {
                let args = list(r, r[i + 1])?.as_chunks::<2>().0;
                if let &[[arg, value]] = args
                    && arg >> 31 == 0
                    && (r[i + 2] == 0
                        || word(self.source, self.tokens, (r[2] + arg) as usize)? == "IN")
                {
                    let mut code = Vec::new();
                    if self.expr(r, value as usize, locals, globals, &mut code, 0)?
                        && result(&code)? != Scalar::Bool
                    {
                        self.report(
                            (r[2] + arg) as usize,
                            1,
                            "ASSERT requires a BOOL condition".into(),
                        )?;
                    }
                } else {
                    self.report(at, 0, "ASSERT takes one BOOL input named IN".into())?;
                }
            } else if matches!(
                key.as_str(),
                "LOCK" | "TRYLOCK" | "UNLOCK" | "THIS" | "SUPER"
            ) {
                return None;
            } else {
                self.report(at, 0, format!("call to undeclared instance '{name}'"))?;
            }
        } else if kind == Kind::If as u32 {
            // ST permits scalar guards. A guard error ends this IF, but
            // errors in individual child statements do not end its arm.
            for &[guard, body, _, _] in list(r, r[i + 1])?.as_chunks::<4>().0 {
                if guard != 0
                    && !self.expr(r, guard as usize, locals, globals, &mut Vec::new(), 0)?
                {
                    break;
                }
                self.children(r, body, scope, depth, in_loop)?;
            }
        } else if kind == Kind::For as u32 {
            let key = word(self.source, self.tokens, at + 1)?;
            if locals.contains_key(&key) || globals.contains_key(&key) {
                // Checking the bounds also needs the counter's declared width.
                return None;
            }
            let name = self.name(at + 1)?;
            self.report(
                at,
                name.encode_utf16().count() as u32,
                format!("undeclared loop variable '{name}'"),
            )?;
        } else if kind == Kind::While as u32 || kind == Kind::Repeat as u32 {
            if self.expr(r, r[i + 1] as usize, locals, globals, &mut Vec::new(), 0)? {
                self.children(r, r[i + 2], scope, depth, true)?;
            }
        } else if kind == Kind::Case as u32 {
            let mut code = Vec::new();
            if self.expr(r, r[i + 2] as usize, locals, globals, &mut code, 0)? {
                if matches!(
                    result(&code)?,
                    Scalar::Real | Scalar::Lreal | Scalar::Time | Scalar::Bool
                ) {
                    self.report(at, 1, "CASE selector must be an integer".into())?;
                } else {
                    // A valid selector still needs label resolution.
                    return None;
                }
            }
        } else if kind == Kind::Jump as u32 {
            let op = word(self.source, self.tokens, at)?;
            if !in_loop && matches!(op.as_str(), "EXIT" | "CONTINUE") {
                self.report(at, 1, format!("{op} is only valid inside a loop"))?;
            }
        } else {
            return None;
        }
        Some(())
    }

    fn children(
        &mut self,
        r: &[u32],
        list_id: u32,
        scope: (&Symbols, &Symbols),
        depth: usize,
        in_loop: bool,
    ) -> Option<()> {
        for &child in list(r, list_id)? {
            self.statement(r, child as usize, scope, depth + 1, in_loop)?;
        }
        Some(())
    }

    fn statements(&mut self, p: &source::Pou, globals: &Symbols, standalone: bool) -> Option<()> {
        let locals = self.symbols(&p.vars, standalone)?;
        for &start in &p.body {
            let r = &self.tree[(self.tree[start] & !FLAGS) as usize..];
            self.statement(r, r[1] as usize, (&locals, globals), 0, false)?;
        }
        Some(())
    }

    fn collect(&mut self) -> Option<()> {
        let unit = source::parse(self.source, self.tokens, self.tree)?;
        if unit.config.as_ref().is_some_and(|c| {
            c.tasks.iter().any(|t| t.trigger.is_some())
                || c.instances.iter().any(|p| !p.connections.is_empty())
        }) {
            return None;
        }
        let standalone =
            unit.blocks.is_empty() && unit.main.name.is_none() && unit.config.is_none();
        // A caller can be well typed even though its callee has a bad
        // expression. Resolve output names before checking either body.
        for block in &unit.blocks {
            let name = word(self.source, self.tokens, block.name?)?;
            let mut fields = HashMap::new();
            for pin in block.vars.iter().filter(|v| v.section == 2) {
                let Ty::Scalar(ty) = pin.ty else { return None };
                fields.insert(word(self.source, self.tokens, pin.name)?, ty);
            }
            if self.outputs.insert(name, fields).is_some() {
                return None;
            }
        }
        let globals = self.symbols(&unit.globals, standalone)?;
        for p in unit
            .blocks
            .iter()
            .chain(std::iter::once(&unit.main))
            .chain(&unit.others)
        {
            self.statements(p, &globals, standalone)?;
        }
        Some(())
    }
}

/// An empty answer means no source error was established.
pub fn diagnose(source: &[u16]) -> Vec<Diagnostic> {
    let mut issues = marked(source);
    for d in &mut issues {
        if d.length & UNSUPPORTED != 0 {
            d.message = format!("the PLC engine does not run {} yet", d.message);
        }
        d.length &= !(CONFIGURATION | UNSUPPORTED);
    }
    issues
}

// Both compiler hosts transport a configuration origin in the high bit
// of the span. The document limit keeps all actual lengths below it.
pub(crate) const CONFIGURATION: u32 = 1 << 31;
// A structurally valid declaration may still require a caller at run time.
// Send the construct name separately so hosts can preserve the error type.
const UNSUPPORTED: u32 = 1 << 30;

fn marked(source: &[u16]) -> Vec<Diagnostic> {
    let issues = established(source);
    if !issues.is_empty() || source.len() > crate::incremental::MAX_DOCUMENT {
        return issues;
    }
    let mut tokens = Vec::new();
    lexer::lex(source, &mut tokens);
    let Some(deep) = parser::too_deep(source, &tokens) else {
        return issues;
    };
    let [_, offset, end, line, column] = tokens.as_chunks::<STRIDE>().0[deep.at];
    vec![Diagnostic {
        offset,
        line,
        column,
        length: (end - offset).max(1),
        message: deep.message.into(),
    }]
}

fn established(source: &[u16]) -> Vec<Diagnostic> {
    if source.len() > crate::incremental::MAX_DOCUMENT {
        return Vec::new();
    }
    let mut tokens = Vec::new();
    lexer::lex(source, &mut tokens);
    if let Some(issue) = literals::diagnose(source, &tokens) {
        return vec![issue];
    }
    for &[kind, offset, end, line, column] in tokens.as_chunks::<STRIDE>().0 {
        if kind == lexer::NUM
            && let Ok(text) = String::from_utf16(&source[offset as usize..end as usize])
            && let Some((length, message)) = scalars::literal(&text)
        {
            return vec![Diagnostic {
                offset,
                line,
                column,
                length: if length == 0 { end - offset } else { length },
                message,
            }];
        }
    }
    if tokens
        .as_chunks::<STRIDE>()
        .0
        .last()
        .is_none_or(|t| t[0] != lexer::EOF)
    {
        return Vec::new();
    }
    if tokens
        .as_chunks::<STRIDE>()
        .0
        .iter()
        .any(|t| t[0] == lexer::ADDR)
        && let Some(issues) = crate::located_source::diagnose(source, &tokens)
    {
        return issues;
    }
    if let Some(issues) = sfc_diag::diagnose_sfc(source, &tokens) {
        return issues;
    }
    if let Some(issues) = crate::source_build::diagnose(source, &tokens) {
        return issues;
    }
    let rows = tokens.as_chunks::<STRIDE>().0;
    if rows.iter().enumerate().any(|(i, t)| {
        t[0] == lexer::IDENT
            && matches!(t[2] - t[1], 5 | 9)
            && (lexer::eq_ascii(&source[t[1] as usize..t[2] as usize], b"NAMESPACE")
                || lexer::eq_ascii(&source[t[1] as usize..t[2] as usize], b"USING")
                    && rows.get(i + 1).is_some_and(|r| r[0] == lexer::IDENT))
    }) {
        let mut expanded = None;
        if let Some(d) = capture(|| {
            expanded = crate::lower_source::namespaces::expand(source, &tokens).map(|e| e.0);
        }) {
            return vec![d];
        }
        if let Some(exp) = expanded {
            let mut fresh = Vec::new();
            lexer::lex(&exp, &mut fresh);
            if let Some(issues) = crate::object_source::diagnose(&exp, &fresh) {
                return issues;
            }
        }
    }
    if let Some(issues) = crate::object_source::diagnose(source, &tokens) {
        return issues;
    }
    if let Some(issues) = sfc_diag::diagnose_diagrams(source, &tokens) {
        return issues;
    }
    if let Some(issues) = calls::diagnose_byte_array_conversions(source, &tokens) {
        return issues;
    }
    let mut tree = Vec::new();
    parser::parse(source, &tokens, &mut tree, None);
    let mut reader = Reader {
        source,
        tokens: &tokens,
        tree: &tree,
        checker: check::Checker::default(),
        outputs: HashMap::new(),
        instances: HashMap::new(),
        errors: Vec::new(),
    };
    let mut built = false;
    if reader.collect().is_some() && !reader.errors.is_empty() {
        reader.errors.sort_by_key(|e| e.offset);
        reader.errors
    } else if let Some(errors) = declarations::diagnose(source, &tokens, &tree)
        && !errors.is_empty()
    {
        errors
    } else if let Some(mut d) = capture(|| {
        built = crate::source_build::Session::default()
            .compile(&mut check::Checker::default(), source)
            .is_some();
    }) {
        // What the compiler refused is often the consequence of a missing name.
        if !built {
            let names = declarations::unresolved(source, &tokens);
            if !names.is_empty() {
                return names;
            }
        }
        if d.offset == 0 && d.message.starts_with("rung ") {
            let rows = tokens.as_chunks::<STRIDE>().0;
            let mut in_ladder = false;
            let mut rung_start = true;
            let mut last_call = None;
            for (idx, row) in rows.iter().enumerate() {
                let w = word(source, &tokens, idx).unwrap_or_default();
                if w == "LADDER" {
                    in_ladder = true;
                    rung_start = true;
                    continue;
                }
                if w == "END_LADDER" {
                    in_ladder = false;
                    continue;
                }
                if in_ladder {
                    if w == ";" {
                        rung_start = true;
                        continue;
                    }
                    if rung_start
                        && row[0] == lexer::IDENT
                        && word(source, &tokens, idx + 1).as_deref() == Some("(")
                    {
                        last_call = Some(*row);
                    }
                    rung_start = false;
                }
            }
            if let Some(row) = last_call {
                d.offset = row[1];
                d.length = (row[2] - row[1]).max(1);
                d.line = row[3];
                d.column = row[4];
            }
        }
        if d.offset as usize > source.len() {
            d.offset = source.len().saturating_sub(1) as u32;
            d.length = (d.length & CONFIGURATION) | 1;
            d.line = 1;
            d.column = 1;
        }
        vec![d]
    } else if built {
        Vec::new()
    } else {
        declarations::unresolved(source, &tokens)
    }
}

pub(super) fn encode(source: &[u16]) -> Vec<u32> {
    let mut words = Vec::new();
    for d in marked(source) {
        words.extend([
            d.offset,
            d.line,
            d.column,
            d.length,
            d.message.encode_utf16().count() as u32,
        ]);
        words.extend(d.message.encode_utf16().map(u32::from));
    }
    words
}

#[cfg(test)]
mod tests {
    use super::*;
    fn messages(text: &str) -> Vec<String> {
        diagnose(&text.encode_utf16().collect::<Vec<_>>())
            .into_iter()
            .map(|d| d.message)
            .collect()
    }

    #[test]
    fn ladder_box_pins_do_not_mask_errors_elsewhere() {
        let base = "PROGRAM Test VAR Edge : R_TRIG; flag : BOOL; END_VAR\nLADDER\n |flag| Edge(CLK);\nEND_LADDER\nEND_PROGRAM";
        let src = format!("{base}\nMotorZZZ := ;");
        let errors = diagnose(&src.encode_utf16().collect::<Vec<_>>());
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert_eq!(errors[0].message, "unexpected ';' in expression");
        assert_eq!(errors[0].offset, src.rfind(';').unwrap() as u32);
        assert_eq!(errors[0].length, 1);

        for (rung, name) in [
            ("|missing| Edge(CLK);", "missing"),
            ("|flag| Edge(CLK) (missing);", "missing"),
            ("|flag| Edge(CLK) (P);", "P"),
            ("|flag| Edge(CLK) (S missing);", "missing"),
        ] {
            let src = base.replace("|flag| Edge(CLK);", rung);
            assert_eq!(messages(&src), [format!("undeclared variable '{name}'")]);
        }
    }

    #[test]
    fn typed_places_and_calls_report_the_authored_target() {
        for (src, target, message) in [
            (
                "VAR a:DWORD; END_VAR a.%W2:=0;",
                "a.%W2",
                "'a.%W2': DWORD has WORD indices 0..1",
            ),
            (
                "VAR t:TON; q:BOOL; END_VAR q:=t(IN:=TRUE, PT:=T#1s);",
                "t",
                "'t' is a function block. Call it as a statement and read its outputs separately",
            ),
            (
                "VAR s:STRING:='abc'; END_VAR s:=TO_UPPER(s);",
                "TO_UPPER",
                "unknown function 'TO_UPPER'",
            ),
            (
                "TYPE Pt:STRUCT n:INT; END_STRUCT; END_TYPE VAR p:Pt; END_VAR p:=0;",
                "p",
                "cannot assign INT to 'p' of type Pt",
            ),
        ] {
            let errors = diagnose(&src.encode_utf16().collect::<Vec<_>>());
            assert_eq!(errors.len(), 1, "{src}: {errors:?}");
            assert_eq!(errors[0].message, message);
            assert_eq!(errors[0].offset, src.rfind(target).unwrap() as u32);
            assert_eq!(errors[0].length, target.len() as u32);
        }
    }

    #[test]
    fn duplicate_names_refer_to_the_original_spelling_and_width() {
        let text =
            "FUNCTION_BLOCK Latch END_FUNCTION_BLOCK FUNCTION_BLOCK LATCH END_FUNCTION_BLOCK";
        let issues = diagnose(&text.encode_utf16().collect::<Vec<_>>());
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].length, 5);
        assert!(issues[0].message.contains("'Latch' is already declared"));
        assert_eq!(
            messages("TYPE Width:UINT; width:DINT; END_TYPE"),
            [
                "duplicate type 'width' ('Width' is already declared; identifiers are case-insensitive)"
            ]
        );
    }
    #[test]
    fn reports_block_edits_when_callers_read_the_output() {
        let src="FUNCTION_BLOCK Stepper VAR_OUTPUT x : DINT; END_VAR x := x + FALSE; END_FUNCTION_BLOCK
            VAR block : Stepper; END_VAR VAR_OUTPUT Count : DINT; END_VAR block(); Count := block.x;";
        let errors = diagnose(&src.encode_utf16().collect::<Vec<_>>());
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].message, "arithmetic on BOOL operand");
        assert_eq!(errors[0].offset, src.find('+').unwrap() as u32);
        assert!(messages(&src.replace("FALSE", "1")).is_empty());
    }

    #[test]
    fn text_and_clock_types_preserve_literal_context() {
        assert_eq!(
            messages(
                "VAR c:CHAR; b:BOOL; s:STRING; w:WSTRING; END_VAR c:='a'; b:='a'=c; b:=c='bad'; s:=w; s:=s+s;"
            ),
            [
                "CHAR requires one character in range",
                "cannot assign WSTRING to 's' of type STRING (write WSTRING_TO_STRING(...))",
                "+ is not defined on STRING operands; use CONCAT(a, b) to join strings"
            ]
        );
        assert_eq!(
            messages("VAR x:TIME; END_VAR x:=SEL(TRUE,T#1s,1);"),
            ["'SEL' mixes TIME with INT; every argument must be TIME"]
        );
    }

    #[test]
    fn declarations_keep_the_first_binding_and_suppress_consequences() {
        assert_eq!(
            messages("VAR Motor:INT; motor:BOOL; Motor:REAL; END_VAR motor:=TRUE;"),
            [
                "duplicate declaration 'motor' ('Motor' is already declared; identifiers are case-insensitive)",
                "duplicate declaration 'Motor'",
                "cannot assign BOOL to 'Motor' of type INT",
            ]
        );
        assert_eq!(
            messages("VAR x:Wibble; b:BOOL; END_VAR x:=1; b:=x; Missing:=7;"),
            ["unknown type 'Wibble'", "undeclared variable 'Missing'"]
        );
    }

    #[test]
    fn guard_recovery_and_call_positions() {
        let text = "VAR b:BOOL; n:INT; END_VAR IF n THEN bad:=1; ELSIF absent THEN nope:=2; END_IF; ASSERT(n); ASSERT(IN:=n); n(); Go(); n:=Go(1); n:=ABS(TRUE); n:=MAX(1); b:=SEL(1,b,b);";
        let errors = diagnose(&text.encode_utf16().collect::<Vec<_>>());
        assert_eq!(
            errors
                .iter()
                .map(|d| d.message.as_str())
                .collect::<Vec<_>>(),
            [
                "undeclared variable 'bad'",
                "undeclared variable 'absent'",
                "ASSERT requires a BOOL condition",
                "ASSERT requires a BOOL condition",
                "'n' is not a function block",
                "call to undeclared instance 'Go'",
                "unknown function 'Go'",
                "'ABS' needs a numeric argument",
                "'MAX' expects at least 2 argument(s), got 1",
                "'SEL' selector (1st arg) must be BOOL"
            ]
        );
        assert_eq!(errors[3].offset, text.find("IN:=").unwrap() as u32);
        assert_eq!(errors[7].length, 3);
    }

    #[test]
    fn diagnosed_expression_types() {
        assert_eq!(
            messages(
                "VAR n:INT; b:BOOL; f:REAL; w:WORD; END_VAR n:=-b; n:=f MOD n; n:=w+1; b:=n+1; n:=ABS(f);"
            ),
            [
                "unary - on BOOL",
                "MOD is defined for integers only; for reals use x - TRUNC(x / y) * y",
                "+ is arithmetic; 'WORD' is a bit string, which IEC does not do arithmetic on (convert it: WORD_TO_UINT(...))",
                "cannot assign INT to 'b' of type BOOL",
                "cannot assign REAL to 'n' of type INT (write REAL_TO_INT(...))"
            ]
        );
    }
    #[test]
    fn null_needs_a_reference_context() {
        let s = "VAR a: INT; ok: BOOL; END_VAR a := NULL; ok := a = NULL;";
        let d = diagnose(&s.encode_utf16().collect::<Vec<_>>());
        assert_eq!(d.len(), 2);
        assert_eq!(d[0].offset, s.find("NULL").unwrap() as u32);
        assert_eq!(d[1].offset, s.rfind('=').unwrap() as u32);
    }
    #[test]
    fn diagnostic_spans_are_relative_to_the_current_utf16_snapshot() {
        let s = "(* 📦 *)\r\nVAR b:BOOL; n:INT; END_VAR\r\nb:=n; n:=Missing; b:=n AND TRUE;";
        let d = diagnose(&s.encode_utf16().collect::<Vec<_>>());
        assert_eq!(d.len(), 3);
        assert_eq!(d[0].message, "cannot assign INT to 'b' of type BOOL");
        assert_eq!(d[1].length, 7);
        assert_eq!(d[1].line, 3);
        assert_eq!(
            d[1].offset,
            s.split_once("Missing").unwrap().0.encode_utf16().count() as u32
        );
        assert_eq!(d[2].message, "AND mixes BOOL and non-BOOL operands");
    }
    #[test]
    fn a_depth_limit_names_itself_and_its_place() {
        let head = "VAR x: DINT; b: BOOL; END_VAR\n";
        let chain = |n: usize| {
            let terms: Vec<_> = (0..n).map(|i| format!("(x >= {i} AND x < 9)")).collect();
            format!("{head}b := {};", terms.join("\n OR "))
        };
        let nots = |n: usize| format!("{head}b := {}b{};", "NOT (".repeat(n), ")".repeat(n));
        let ifs = |n: usize| {
            format!("{head}{}x := 1;{}", "IF b THEN\n".repeat(n), " END_IF;".repeat(n))
        };
        // The last size that compiles, and the line the next one is reported on.
        for (text, most, line, words) in [
            (&chain as &dyn Fn(usize) -> String, 62, 64, "too long"),
            (&nots, 24, 2, "nested too deep"),
            (&ifs, 48, 51, "statements are nested too deep"),
        ] {
            let units = |n| text(n).encode_utf16().collect::<Vec<_>>();
            assert!(crate::Compiler::default().compile(&units(most)).is_some());
            assert!(diagnose(&units(most)).is_empty());
            assert!(crate::Compiler::default().compile(&units(most + 1)).is_none());
            let found = diagnose(&units(most + 1));
            assert_eq!(found.len(), 1, "{found:?}");
            assert!(found[0].message.contains(words), "{found:?}");
            assert_eq!(found[0].line, line);
        }
        // A mistake that was found is reported alone.
        let wrong = messages(&chain(40).replace("x >= 3 ", "Missing >= 3 "));
        assert_eq!(wrong, ["undeclared variable 'Missing'"]);
    }
    #[test]
    fn an_undeclared_name_is_reported_in_a_program_with_types() {
        let program = |body: &str| {
            format!(
                "TYPE Mode:(Idle,Run); Cell: STRUCT a:DINT; END_STRUCT; END_TYPE
                FUNCTION_BLOCK Other VAR_INPUT mine:DINT; END_VAR END_FUNCTION_BLOCK
                PROGRAM Main VAR n:Cell; m:Mode; o:Other; row:ARRAY[0..2] OF DINT; END_VAR {body} END_PROGRAM"
            )
        };
        for (body, name) in [
            ("n.a:=Missing+1;", "Missing"),
            ("Missing:=n.a;", "Missing"),
            ("IF Missing THEN n.a:=1; END_IF;", "Missing"),
            ("n.a:=Missing.ID;", "Missing"),
            ("n.a:=ABS(Missing);", "Missing"),
            ("n.a:=Missing[2];", "Missing"),
            ("row[Missing]:=1;", "Missing"),
            ("m:=Missing;", "Missing"),
            ("n.a:=LIMIT(MN:=1,IN:=Missing,MX:=5);", "Missing"),
            ("o(mine:=Missing);", "Missing"),
            ("n.a:=mine;", "mine"),
        ] {
            let src = program(body);
            let units = src.encode_utf16().collect::<Vec<_>>();
            let errors = diagnose(&units);
            assert_eq!(errors.len(), 1, "{body}: {errors:?}");
            assert_eq!(errors[0].message, format!("undeclared variable '{name}'"));
            assert_eq!(errors[0].offset as usize, src.rfind(name).unwrap());
        }
        for body in ["n.a:=1; m:=Run;", "m:=Mode.Idle; o(mine:=n.a);"] {
            assert!(messages(&program(body)).is_empty());
        }
        // A refusal for another reason does not blame a declared name.
        assert_eq!(
            messages(&program("n:=5;")),
            ["cannot assign INT to 'n' of type Cell"]
        );
        // Nor does it take a function's return type for a variable.
        for src in [
            "FUNCTION Bad:REF_TO INT VAR n:INT; END_VAR Bad:=REF(n); END_FUNCTION
             VAR p:REF_TO INT; END_VAR p:=Bad();",
            "FUNCTION Twice:ANY_NUM VAR_INPUT x:ANY_NUM; END_VAR Twice:=x+x; END_FUNCTION
             VAR a:INT; END_VAR a:=Twice(TRUE);",
        ] {
            let errors = messages(src);
            assert!(errors.iter().all(|e| !e.contains("undeclared")), "{errors:?}");
        }
    }

    #[test]
    fn an_initial_value_of_the_wrong_kind_is_named() {
        let block = "FUNCTION_BLOCK F VAR_INPUT a:DINT; END_VAR END_FUNCTION_BLOCK ";
        for (src, message) in [
            ("VAR n:DINT:='A'; END_VAR n:=1;", "cannot assign STRING to 'n' of type DINT"),
            ("VAR n:REAL:=\"1\"; END_VAR n:=1.0;", "cannot assign WSTRING to 'n' of type REAL"),
            (
                "TYPE T: STRUCT a:DINT:='A'; END_STRUCT; END_TYPE VAR n:T; END_VAR n.a:=1;",
                "cannot assign STRING to the default of field 'a' of 'T' of type DINT",
            ),
            (
                "TYPE T: STRUCT a:DINT; END_STRUCT; END_TYPE VAR n:T:=(a:='A'); END_VAR n.a:=1;",
                "cannot assign STRING to 'n' field 'a' of type DINT",
            ),
            (
                &format!("{block}VAR f1:F:=5; END_VAR f1();"),
                "'f1' is a function-block instance, which cannot take an initial value other than (input := value)",
            ),
        ] {
            assert_eq!(messages(src), [message], "{src}");
        }
        for src in [
            "VAR s:STRING:='A'; END_VAR s:='B';",
            "TYPE T: STRUCT s:STRING; a:DINT:=2; END_STRUCT; END_TYPE VAR n:T:=(s:='A',a:=3); END_VAR n.a:=1;",
            &format!("{block}VAR f1:F:=(a:=5); END_VAR f1();"),
        ] {
            assert!(messages(src).is_empty(), "{src}");
        }
    }

    #[test]
    fn undeclared_qualified_enum_reports_diagnostic() {
        let s = "VAR b: BOOL; END_VAR b := Mode#Idle;";
        let d = diagnose(&s.encode_utf16().collect::<Vec<_>>());
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].message, "'Mode' is not an enumeration, so 'Mode#Idle' names nothing");
        assert_eq!(d[0].offset, s.find("Mode#Idle").unwrap() as u32);
        assert_eq!(d[0].length, "Mode#Idle".len() as u32);
    }
}
