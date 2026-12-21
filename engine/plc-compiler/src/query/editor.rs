//! Editor queries that replace the remaining TS parser/lexer call sites:
//! - op 15: breakpointExpression (read-only predicate lowering)
//! - op 16: stCompletions (declared functions + named type examples)
//! - op 17: branchSource (IF/CASE arms, conditions, enum values, and write sites)

use super::json::JsonVal;
use super::structure::{CleanTokens, PouKind, TypeInfo, parse_structure, u16_str};
use crate::lexer::{ADDR, EOF, ERROR, IDENT, KW, NUM, OP, QUALIFIED, STR, STRIDE, eq_ascii, lex};
use std::collections::HashMap;
use std::fmt::Write as _;

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

// ---------------------------------------------------------------------------
// Shared token helpers
// ---------------------------------------------------------------------------

struct TokStream<'a> {
    source: &'a [u16],
    rows: Vec<[u32; STRIDE]>,
    p: usize,
}

impl<'a> TokStream<'a> {
    fn new(source: &'a [u16]) -> Option<Self> {
        let mut raw = Vec::new();
        lex(source, &mut raw);
        let all = raw.as_chunks::<STRIDE>().0;
        let mut rows = Vec::with_capacity(all.len());
        for &r in all {
            if r[0] == ERROR {
                return None;
            }
            if r[0] == EOF {
                rows.push(r);
                break;
            }
            rows.push(r);
        }
        if rows.last().is_none_or(|r| r[0] != EOF) {
            let end = source.len() as u32;
            rows.push([EOF, end, end, 1, 1]);
        }
        Some(Self {
            source,
            rows,
            p: 0,
        })
    }

    fn peek(&self, delta: usize) -> [u32; STRIDE] {
        self.rows
            .get(self.p + delta)
            .copied()
            .unwrap_or_else(|| *self.rows.last().unwrap())
    }

    fn at_eof(&self) -> bool {
        self.peek(0)[0] == EOF
    }

    fn kind(&self, delta: usize) -> u32 {
        self.peek(delta)[0]
    }

    fn span(&self, delta: usize) -> &'a [u16] {
        let r = self.peek(delta);
        &self.source[r[1] as usize..r[2] as usize]
    }

    fn text(&self, delta: usize) -> String {
        let r = self.peek(delta);
        u16_str(self.source, r[1] as usize, r[2] as usize)
    }

    fn offset(&self, delta: usize) -> u32 {
        self.peek(delta)[1]
    }

    fn next(&mut self) -> [u32; STRIDE] {
        let r = self.peek(0);
        if self.p + 1 < self.rows.len() {
            self.p += 1;
        }
        r
    }

    fn is_kw(&self, delta: usize, kw: &[u8]) -> bool {
        let k = self.kind(delta);
        if k == KW {
            if kw == b"AND" && self.span(delta) == [b'&' as u16] {
                return true;
            }
            eq_ascii(self.span(delta), kw)
        } else {
            false
        }
    }

    fn is_word(&self, delta: usize, word: &[u8]) -> bool {
        let k = self.kind(delta);
        (k == IDENT || k == KW) && eq_ascii(self.span(delta), word)
    }

    fn is_op(&self, delta: usize, op: &[u8]) -> bool {
        self.kind(delta) == OP && eq_ascii(self.span(delta), op)
    }

    fn eat_op(&mut self, op: &[u8]) -> bool {
        if self.is_op(0, op) {
            self.next();
            true
        } else {
            false
        }
    }

    fn eat_kw(&mut self, kw: &[u8]) -> bool {
        if self.is_kw(0, kw) {
            self.next();
            true
        } else {
            false
        }
    }

    fn row_text(&self, row: [u32; STRIDE]) -> String {
        u16_str(self.source, row[1] as usize, row[2] as usize)
    }
}

/// Parse an IEC numeric/duration/date literal into `(f64 value, is_big_int, exact_int_string)`.
/// Mirrors `lexer.ts` literal decoding for `breakpointExpression` and `stBranches`.
fn decode_num_literal(raw: &str) -> Option<(f64, bool, Option<String>)> {
    // Strip optional type prefix (`INT#...`, `T#...`, `TIME#...`, `LINT#...`, etc.)
    let upper = raw.to_ascii_uppercase();
    if let Some(hash) = upper.find('#') {
        let prefix = &upper[..hash];
        let body = &raw[hash + 1..];
        // Based literal: 2#..., 8#..., 16#...
        let cleaned_prefix: String = prefix.chars().filter(|&c| c != '_').collect();
        if let Ok(base) = cleaned_prefix.parse::<u32>()
            && matches!(base, 2 | 8 | 16)
        {
            let digits: String = body.chars().filter(|&c| c != '_').collect();
            if digits.is_empty() {
                return None;
            }
            let n = u128::from_str_radix(&digits, base).ok()?;
            let val = n as f64;
            let big = n > 9_007_199_254_740_991;
            return Some((val, big, Some(n.to_string())));
        }
        // Duration literal: T#..., TIME#..., LT#..., LTIME#...
        if matches!(prefix, "T" | "TIME" | "LT" | "LTIME") {
            let ms = crate::source::duration(&upper)?;
            return Some((ms, false, None));
        }
        // Calendar literals (D#, DATE#, TOD#, DT#, ...)
        let cal_kind = match prefix {
            "D" | "DATE" => Some(1u8),
            "TOD" | "TIME_OF_DAY" => Some(2u8),
            "DT" | "DATE_AND_TIME" => Some(3u8),
            "LD" | "LDATE" => Some(5u8),
            "LTOD" | "LTIME_OF_DAY" => Some(6u8),
            "LDT" | "LDATE_AND_TIME" => Some(7u8),
            _ => None,
        };
        if let Some(kind) = cal_kind {
            let bits = crate::source_body::calendar::parse_time_text(kind, &upper);
            if kind <= 3 {
                let v = f64::from_bits(bits as u64);
                return Some((v, false, None));
            } else {
                let big = bits.unsigned_abs() > 9_007_199_254_740_991;
                return Some((bits as f64, big, Some(bits.to_string())));
            }
        }
        // Typed numeric literal: INT#5, REAL#1.5, UINT#16#FF, INT#-3
        if let Some((sign, rest)) = body
            .strip_prefix('-')
            .map(|r| (-1i128, r))
            .or_else(|| body.strip_prefix('+').map(|r| (1i128, r)))
        {
            let (v, big, exact) = decode_num_literal(rest)?;
            let signed_exact = exact.and_then(|s| {
                s.parse::<i128>()
                    .ok()
                    .and_then(|n| n.checked_mul(sign))
                    .map(|n| n.to_string())
            });
            return Some((if sign < 0 { -v } else { v }, big, signed_exact));
        }
        return decode_num_literal(body);
    }

    let clean: String = raw.chars().filter(|&c| c != '_').collect();
    let is_real = clean.contains('.') || clean.contains('e') || clean.contains('E');
    if !is_real {
        if let Ok(n) = clean.parse::<u128>() {
            let val = n as f64;
            let big = n > 9_007_199_254_740_991;
            return Some((val, big, Some(n.to_string())));
        }
        if let Ok(n) = clean.parse::<i128>() {
            let val = n as f64;
            let big = n.unsigned_abs() > 9_007_199_254_740_991;
            return Some((val, big, Some(n.to_string())));
        }
    }
    let val = clean.parse::<f64>().ok()?;
    Some((val, false, None))
}

/// Decode an IEC string literal (`'...'`, `"..."`, `STRING#'...'`, etc.).
fn decode_str_literal(raw: &str) -> Option<String> {
    let s = if let Some(hash) = raw.find('#') {
        &raw[hash + 1..]
    } else {
        raw
    };
    let bytes = s.as_bytes();
    if bytes.len() < 2 {
        return None;
    }
    let quote = bytes[0];
    if (quote != b'\'' && quote != b'"') || *bytes.last()? != quote {
        return None;
    }
    let inner = &s[1..s.len() - 1];
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        let Some(esc) = chars.next() else {
            return None;
        };
        match esc {
            '$' => out.push('$'),
            '\'' => out.push('\''),
            '"' => out.push('"'),
            'L' | 'l' | 'N' | 'n' => out.push('\n'),
            'P' | 'p' => out.push('\x0C'),
            'R' | 'r' => out.push('\r'),
            'T' | 't' => out.push('\t'),
            h1 if h1.is_ascii_hexdigit() => {
                let Some(h2) = chars.next().filter(|c| c.is_ascii_hexdigit()) else {
                    return None;
                };
                if quote == b'"' {
                    let Some(h3) = chars.next().filter(|c| c.is_ascii_hexdigit()) else {
                        return None;
                    };
                    let Some(h4) = chars.next().filter(|c| c.is_ascii_hexdigit()) else {
                        return None;
                    };
                    let hex = format!("{h1}{h2}{h3}{h4}");
                    let code = u32::from_str_radix(&hex, 16).ok()?;
                    out.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
                } else {
                    let hex = format!("{h1}{h2}");
                    let code = u8::from_str_radix(&hex, 16).ok()?;
                    out.push(code as char);
                }
            }
            _ => return None,
        }
    }
    Some(out)
}

fn push_f64(out: &mut String, v: f64) {
    if v == 0.0 {
        out.push('0');
    } else if v.fract() == 0.0 && v.abs() < 1e16 {
        let _ = write!(out, "{:.0}", v);
    } else {
        let _ = write!(out, "{v}");
    }
}

// ---------------------------------------------------------------------------
// Op 15: breakpointExpression
// ---------------------------------------------------------------------------

enum BpExpr {
    Bool(bool),
    Num(f64, bool),
    Str(String),
    Var { name: String, qualifier: bool, ref_count: u8 },
    Member { obj: Box<BpExpr>, field: String, ref_count: u8 },
    Index { obj: Box<BpExpr>, indices: Vec<BpExpr>, ref_count: u8 },
    Unary { op: &'static str, expr: Box<BpExpr> },
    Binary { op: &'static str, left: Box<BpExpr>, right: Box<BpExpr> },
    Other,
}

enum Pred {
    Key(String),
    LitBool(bool),
    LitNum(f64),
    LitStr(String),
    Not(Box<Pred>),
    Bin(&'static str, Box<Pred>, Box<Pred>),
}

impl Pred {
    fn is_literal(&self) -> bool {
        matches!(self, Pred::LitBool(_) | Pred::LitNum(_) | Pred::LitStr(_))
    }

    fn write_json(&self, out: &mut String) {
        match self {
            Pred::Key(k) => {
                out.push_str("{\"op\":\"key\",\"key\":");
                push_json_str(out, k);
                out.push('}');
            }
            Pred::LitBool(b) => {
                out.push_str("{\"op\":\"literal\",\"value\":");
                out.push_str(if *b { "true" } else { "false" });
                out.push('}');
            }
            Pred::LitNum(n) => {
                out.push_str("{\"op\":\"literal\",\"value\":");
                push_f64(out, *n);
                out.push('}');
            }
            Pred::LitStr(s) => {
                out.push_str("{\"op\":\"literal\",\"value\":");
                push_json_str(out, s);
                out.push('}');
            }
            Pred::Not(a) => {
                out.push_str("{\"op\":\"NOT\",\"arg\":");
                a.write_json(out);
                out.push('}');
            }
            Pred::Bin(op, l, r) => {
                out.push_str("{\"op\":\"");
                out.push_str(op);
                out.push_str("\",\"left\":");
                l.write_json(out);
                out.push_str(",\"right\":");
                r.write_json(out);
                out.push('}');
            }
        }
    }
}

fn bp_parse_expr(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    if depth > 48 {
        return None;
    }
    bp_or(ts, depth)
}

fn bp_or(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    let mut left = bp_xor(ts, depth)?;
    while ts.is_kw(0, b"OR") {
        ts.next();
        let right = bp_xor(ts, depth + 1)?;
        left = BpExpr::Binary { op: "OR", left: Box::new(left), right: Box::new(right) };
    }
    Some(left)
}

fn bp_xor(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    let mut left = bp_and(ts, depth)?;
    while ts.is_kw(0, b"XOR") {
        ts.next();
        let right = bp_and(ts, depth + 1)?;
        left = BpExpr::Binary { op: "XOR", left: Box::new(left), right: Box::new(right) };
    }
    Some(left)
}

fn bp_and(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    let mut left = bp_not(ts, depth)?;
    while ts.is_kw(0, b"AND") {
        ts.next();
        let right = bp_not(ts, depth + 1)?;
        left = BpExpr::Binary { op: "AND", left: Box::new(left), right: Box::new(right) };
    }
    Some(left)
}

fn bp_not(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    if depth > 48 {
        return None;
    }
    if ts.is_kw(0, b"NOT") {
        ts.next();
        return Some(BpExpr::Unary {
            op: "NOT",
            expr: Box::new(bp_not(ts, depth + 1)?),
        });
    }
    bp_cmp(ts, depth)
}

fn bp_cmp(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    let mut left = bp_add(ts, depth)?;
    loop {
        let op = if ts.is_op(0, b"=") {
            "="
        } else if ts.is_op(0, b"<>") {
            "<>"
        } else if ts.is_op(0, b"<=") {
            "<="
        } else if ts.is_op(0, b">=") {
            ">="
        } else if ts.is_op(0, b"<") {
            "<"
        } else if ts.is_op(0, b">") {
            ">"
        } else {
            break;
        };
        ts.next();
        let right = bp_add(ts, depth + 1)?;
        left = BpExpr::Binary { op, left: Box::new(left), right: Box::new(right) };
    }
    Some(left)
}

fn bp_add(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    let mut left = bp_mul(ts, depth)?;
    loop {
        let op = if ts.is_op(0, b"+") {
            "+"
        } else if ts.is_op(0, b"-") {
            "-"
        } else {
            break;
        };
        ts.next();
        let right = bp_mul(ts, depth + 1)?;
        left = BpExpr::Binary { op, left: Box::new(left), right: Box::new(right) };
    }
    Some(left)
}

fn bp_mul(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    let mut left = bp_pow(ts, depth)?;
    loop {
        let op = if ts.is_op(0, b"*") {
            "*"
        } else if ts.is_op(0, b"/") {
            "/"
        } else if ts.is_kw(0, b"MOD") {
            "MOD"
        } else {
            break;
        };
        ts.next();
        let right = bp_pow(ts, depth + 1)?;
        left = BpExpr::Binary { op, left: Box::new(left), right: Box::new(right) };
    }
    Some(left)
}

fn bp_pow(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    let mut left = bp_unary(ts, depth)?;
    while ts.is_op(0, b"**") {
        ts.next();
        let _right = bp_unary(ts, depth + 1)?;
        left = BpExpr::Other;
    }
    Some(left)
}

fn bp_unary(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    if depth > 48 {
        return None;
    }
    if ts.is_op(0, b"-") {
        ts.next();
        return Some(BpExpr::Unary {
            op: "NEG",
            expr: Box::new(bp_unary(ts, depth + 1)?),
        });
    }
    if ts.is_op(0, b"+") {
        ts.next();
        return Some(BpExpr::Unary {
            op: "POS",
            expr: Box::new(bp_unary(ts, depth + 1)?),
        });
    }
    bp_primary(ts, depth)
}

fn bp_access(ts: &mut TokStream<'_>, mut base: BpExpr, depth: usize) -> Option<BpExpr> {
    loop {
        if ts.eat_op(b"^") {
            match &mut base {
                BpExpr::Var { ref_count, .. }
                | BpExpr::Member { ref_count, .. }
                | BpExpr::Index { ref_count, .. } => {
                    *ref_count = ref_count.saturating_add(1);
                }
                _ => return None,
            }
            continue;
        }
        if ts.eat_op(b".") {
            let k = ts.kind(0);
            if k == NUM || k == ADDR {
                ts.next();
                return Some(BpExpr::Other);
            }
            if k != IDENT && k != KW && k != QUALIFIED {
                return None;
            }
            let field = ts.text(0);
            ts.next();
            if k == QUALIFIED {
                return Some(BpExpr::Other);
            }
            base = BpExpr::Member {
                obj: Box::new(base),
                field,
                ref_count: 0,
            };
        } else if ts.eat_op(b"[") {
            let mut indices = vec![bp_parse_expr(ts, depth + 1)?];
            while ts.eat_op(b",") {
                indices.push(bp_parse_expr(ts, depth + 1)?);
            }
            if !ts.eat_op(b"]") {
                return None;
            }
            base = BpExpr::Index {
                obj: Box::new(base),
                indices,
                ref_count: 0,
            };
        } else {
            return Some(base);
        }
    }
}

fn bp_primary(ts: &mut TokStream<'_>, depth: usize) -> Option<BpExpr> {
    let k = ts.kind(0);
    if k == ADDR {
        let raw = ts.text(0);
        ts.next();
        let name = super::canonical_addr_token(&raw).unwrap_or_else(|| raw.to_ascii_uppercase());
        return bp_access(
            ts,
            BpExpr::Var {
                name,
                qualifier: false,
                ref_count: 0,
            },
            depth,
        );
    }
    if k == NUM {
        let raw = ts.text(0);
        ts.next();
        let (val, big, _) = decode_num_literal(&raw)?;
        return Some(BpExpr::Num(val, big));
    }
    if k == STR {
        let raw = ts.text(0);
        ts.next();
        let val = decode_str_literal(&raw)?;
        return Some(BpExpr::Str(val));
    }
    if ts.eat_kw(b"TRUE") {
        return Some(BpExpr::Bool(true));
    }
    if ts.eat_kw(b"FALSE") {
        return Some(BpExpr::Bool(false));
    }
    if ts.eat_op(b"(") {
        let inner = bp_parse_expr(ts, depth + 1)?;
        if !ts.eat_op(b")") {
            return None;
        }
        return Some(inner);
    }
    if k == QUALIFIED {
        let name = ts.text(0);
        ts.next();
        return Some(BpExpr::Var {
            name,
            qualifier: true,
            ref_count: 0,
        });
    }
    if k == IDENT {
        let name = ts.text(0);
        ts.next();
        if ts.is_op(0, b"(") {
            return None; // Function calls are not lowered to predicates.
        }
        let place = bp_access(
            ts,
            BpExpr::Var {
                name,
                qualifier: false,
                ref_count: 0,
            },
            depth,
        )?;
        if ts.is_op(0, b"(") {
            return None; // Method calls are not lowered to predicates.
        }
        return Some(place);
    }
    None
}

fn bp_path(e: &BpExpr) -> Option<String> {
    match e {
        BpExpr::Var {
            name,
            qualifier: false,
            ref_count: 0,
        } => Some(name.clone()),
        BpExpr::Member {
            obj,
            field,
            ref_count: 0,
        } => {
            let parent = bp_path(obj)?;
            Some(format!("{parent}.{field}"))
        }
        BpExpr::Index {
            obj,
            indices,
            ref_count: 0,
        } => {
            let parent = bp_path(obj)?;
            let mut parts = Vec::with_capacity(indices.len());
            for ix in indices {
                let n = match ix {
                    BpExpr::Num(v, false) => *v,
                    BpExpr::Unary { op: "NEG", expr } => match expr.as_ref() {
                        BpExpr::Num(v, false) => -*v,
                        _ => return None,
                    },
                    _ => return None,
                };
                if !n.is_finite() || n.fract() != 0.0 || n.abs() > 9_007_199_254_740_991.0 {
                    return None;
                }
                parts.push(format!("{}", n as i64));
            }
            Some(format!("{parent}[{}]", parts.join(",")))
        }
        _ => None,
    }
}

fn bp_lower(e: &BpExpr) -> Option<Pred> {
    if let Some(key) = bp_path(e) {
        return Some(Pred::Key(key));
    }
    match e {
        BpExpr::Bool(b) => Some(Pred::LitBool(*b)),
        BpExpr::Str(s) => Some(Pred::LitStr(s.clone())),
        BpExpr::Num(v, false) if v.is_finite() => Some(Pred::LitNum(*v)),
        BpExpr::Unary { op, expr } => {
            let arg = bp_lower(expr)?;
            if *op == "NOT" {
                return Some(Pred::Not(Box::new(arg)));
            }
            if let Pred::LitNum(v) = arg {
                return Some(Pred::LitNum(if *op == "NEG" { -v } else { v }));
            }
            None
        }
        BpExpr::Binary { op, left, right } => {
            if matches!(*op, "+" | "-" | "*" | "/" | "MOD") {
                return None;
            }
            let l = bp_lower(left)?;
            let r = bp_lower(right)?;
            Some(Pred::Bin(op, Box::new(l), Box::new(r)))
        }
        _ => None,
    }
}

pub fn query_breakpoint_expr(source: &[u16]) -> Vec<u8> {
    if source.len() > 512 {
        return b"null".to_vec();
    }
    let Some(mut ts) = TokStream::new(source) else {
        return b"null".to_vec();
    };
    let Some(expr) = bp_parse_expr(&mut ts, 0) else {
        return b"null".to_vec();
    };
    if !ts.at_eof() {
        return b"null".to_vec();
    }
    let Some(pred) = bp_lower(&expr) else {
        return b"null".to_vec();
    };
    if pred.is_literal() {
        return b"null".to_vec();
    }
    let mut out = String::new();
    pred.write_json(&mut out);
    out.into_bytes()
}

// ---------------------------------------------------------------------------
// Op 16: stCompletions
// ---------------------------------------------------------------------------

fn extract_string_cap(type_text: &str) -> Option<u32> {
    let bytes = type_text.as_bytes();
    let open = bytes.iter().position(|&b| b == b'[' || b == b'(')?;
    let close = bytes[open + 1..].iter().position(|&b| b == b']' || b == b')')?;
    type_text[open + 1..open + 1 + close].trim().parse::<u32>().ok()
}

fn format_type_info(info: &TypeInfo) -> String {
    match info {
        TypeInfo::Scalar(name) => name.clone(),
        TypeInfo::Named(n) => n.clone(),
        TypeInfo::Ref(target) => format!("REF_TO {}", format_type_info(target)),
        TypeInfo::Array {
            dims,
            elem,
            variable,
        } => {
            let dim_str = if *variable {
                dims.iter().map(|_| "*").collect::<Vec<_>>().join(", ")
            } else {
                dims.iter()
                    .map(|d| format!("{}..{}", d.lo.unwrap_or(0), d.hi.unwrap_or(0)))
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            format!("ARRAY[{dim_str}] OF {}", format_type_info(elem))
        }
        TypeInfo::InlineEnum(_) => "INT".to_owned(),
        TypeInfo::Unknown => "INT".to_owned(),
    }
}

fn format_decl_type(info: &TypeInfo, type_text: &str) -> String {
    match info {
        TypeInfo::Scalar(name)
            if matches!(name.as_str(), "STRING" | "WSTRING" | "USTRING") =>
        {
            let cap = extract_string_cap(type_text).unwrap_or(80);
            format!("{name}[{cap}]")
        }
        _ => format_type_info(info),
    }
}

pub fn query_st_completions(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let prefix = args.get_str("prefix").unwrap_or("");
    let prefix_up = prefix.to_ascii_uppercase();
    let Some(toks) = CleanTokens::lex(source) else {
        return b"{\"functions\":[],\"namedTypes\":\"\"}".to_vec();
    };
    let doc = parse_structure(source, &toks);
    let mut funcs: Vec<(String, String)> = Vec::new();
    for pou in &doc.pous {
        if pou.kind != PouKind::Function {
            continue;
        }
        let up = pou.name.to_ascii_uppercase();
        if !up.starts_with(&prefix_up) {
            continue;
        }
        let label = pou.name[prefix.len().min(pou.name.len())..].to_owned();
        let mut pins = Vec::new();
        for d in &pou.decls {
            if matches!(
                d.section.as_str(),
                "VAR_INPUT" | "VAR_IN_OUT" | "VAR_OUTPUT"
            ) {
                let sec = if d.section == "VAR_INPUT" {
                    String::new()
                } else {
                    format!("{} ", d.section)
                };
                pins.push(format!(
                    "{sec}{} : {}",
                    d.name,
                    format_decl_type(&d.type_info, &d.type_text)
                ));
            }
        }
        let ret = pou
            .ret
            .as_ref()
            .map(format_type_info)
            .unwrap_or_else(|| "INT".to_owned());
        funcs.push((label, format!("({}) : {ret}", pins.join(", "))));
    }

    let mut examples: Vec<&str> = Vec::new();
    for t in &doc.type_defs {
        examples.push(&t.name);
    }
    for e in &doc.enum_defs {
        if !e.inline && !e.name.is_empty() {
            examples.push(&e.name);
        }
    }
    for a in &doc.alias_defs {
        if matches!(a.target, TypeInfo::Array { .. }) {
            examples.push(&a.name);
        }
    }
    for r in &doc.subrange_defs {
        examples.push(&r.name);
    }
    examples.truncate(8);

    let mut out = String::from("{\"functions\":[");
    for (i, (label, detail)) in funcs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"label\":");
        push_json_str(&mut out, label);
        out.push_str(",\"detail\":");
        push_json_str(&mut out, detail);
        out.push('}');
    }
    out.push_str("],\"namedTypes\":");
    push_json_str(&mut out, &examples.join(", "));
    out.push('}');
    out.into_bytes()
}

// ---------------------------------------------------------------------------
// Op 17: branchSource (for stBranches.ts)
// ---------------------------------------------------------------------------

enum BExpr {
    Bool(bool),
    Num(f64, bool),
    Var {
        name: String,
        offset: u32,
        qualifier: Option<String>,
        ref_count: u8,
    },
    Member {
        obj: Box<BExpr>,
        field: String,
        ref_count: u8,
    },
    Index {
        obj: Box<BExpr>,
        indices: Vec<BExpr>,
        ref_count: u8,
    },
    Bit {
        obj: Box<BExpr>,
        bit: u32,
    },
    Unary {
        op: &'static str,
        expr: Box<BExpr>,
    },
    Binary {
        op: &'static str,
        left: Box<BExpr>,
        right: Box<BExpr>,
    },
    Unknown,
}

impl BExpr {
    fn write_json(&self, out: &mut String) {
        match self {
            BExpr::Bool(b) => {
                out.push_str("{\"n\":\"b\",\"v\":");
                out.push_str(if *b { "true" } else { "false" });
                out.push('}');
            }
            BExpr::Num(v, big) => {
                out.push_str("{\"n\":\"num\",\"v\":");
                if v.is_finite() {
                    push_f64(out, *v);
                } else {
                    out.push('0');
                }
                if *big {
                    out.push_str(",\"big\":true");
                }
                out.push('}');
            }
            BExpr::Var {
                name,
                offset,
                qualifier,
                ref_count,
            } => {
                out.push_str("{\"n\":\"v\",\"name\":");
                push_json_str(out, name);
                let _ = write!(out, ",\"o\":{offset}");
                if let Some(q) = qualifier {
                    out.push_str(",\"q\":");
                    push_json_str(out, q);
                }
                if *ref_count > 0 {
                    let _ = write!(out, ",\"r\":{ref_count}");
                }
                out.push('}');
            }
            BExpr::Member {
                obj,
                field,
                ref_count,
            } => {
                out.push_str("{\"n\":\"m\",\"obj\":");
                obj.write_json(out);
                out.push_str(",\"f\":");
                push_json_str(out, field);
                if *ref_count > 0 {
                    let _ = write!(out, ",\"r\":{ref_count}");
                }
                out.push('}');
            }
            BExpr::Index {
                obj,
                indices,
                ref_count,
            } => {
                out.push_str("{\"n\":\"i\",\"obj\":");
                obj.write_json(out);
                out.push_str(",\"idx\":[");
                for (i, ix) in indices.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    ix.write_json(out);
                }
                out.push(']');
                if *ref_count > 0 {
                    let _ = write!(out, ",\"r\":{ref_count}");
                }
                out.push('}');
            }
            BExpr::Bit { obj, bit } => {
                out.push_str("{\"n\":\"bit\",\"obj\":");
                obj.write_json(out);
                let _ = write!(out, ",\"b\":{bit}}}");
            }
            BExpr::Unary { op, expr } => {
                out.push_str("{\"n\":\"u\",\"op\":\"");
                out.push_str(op);
                out.push_str("\",\"e\":");
                expr.write_json(out);
                out.push('}');
            }
            BExpr::Binary { op, left, right } => {
                out.push_str("{\"n\":\"bin\",\"op\":\"");
                out.push_str(op);
                out.push_str("\",\"l\":");
                left.write_json(out);
                out.push_str(",\"r\":");
                right.write_json(out);
                out.push('}');
            }
            BExpr::Unknown => out.push_str("{\"n\":\"x\"}"),
        }
    }
}

enum BCaseLabel {
    Single(String),
    Range(String, String),
    Name(String, Option<String>),
}

impl BCaseLabel {
    fn write_json(&self, out: &mut String) {
        match self {
            BCaseLabel::Single(v) => {
                out.push_str("{\"k\":\"s\",\"v\":");
                push_json_str(out, v);
                out.push('}');
            }
            BCaseLabel::Range(lo, hi) => {
                out.push_str("{\"k\":\"r\",\"lo\":");
                push_json_str(out, lo);
                out.push_str(",\"hi\":");
                push_json_str(out, hi);
                out.push('}');
            }
            BCaseLabel::Name(name, q) => {
                out.push_str("{\"k\":\"n\",\"name\":");
                push_json_str(out, name);
                if let Some(qual) = q {
                    out.push_str(",\"q\":");
                    push_json_str(out, qual);
                }
                out.push('}');
            }
        }
    }
}

struct BArm {
    from: u32,
    to: u32,
    stmts: Vec<BStmt>,
}

enum BStmt {
    If {
        offset: u32,
        branches: Vec<(BExpr, BArm)>,
        else_arm: Option<BArm>,
    },
    Case {
        offset: u32,
        selector: BExpr,
        cases: Vec<(Vec<BCaseLabel>, BArm)>,
        else_arm: Option<BArm>,
    },
    Write {
        offset: u32,
        places: Vec<BExpr>,
    },
}

impl BStmt {
    fn write_json(&self, out: &mut String) {
        match self {
            BStmt::If {
                offset,
                branches,
                else_arm,
            } => {
                let _ = write!(out, "{{\"k\":\"if\",\"o\":{offset},\"b\":[");
                for (i, (c, arm)) in branches.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str("{\"c\":");
                    c.write_json(out);
                    let _ = write!(out, ",\"f\":{},\"t\":{},\"s\":[", arm.from, arm.to);
                    for (j, st) in arm.stmts.iter().enumerate() {
                        if j > 0 {
                            out.push(',');
                        }
                        st.write_json(out);
                    }
                    out.push_str("]}");
                }
                out.push(']');
                if let Some(arm) = else_arm {
                    let _ = write!(out, ",\"e\":{{\"f\":{},\"t\":{},\"s\":[", arm.from, arm.to);
                    for (j, st) in arm.stmts.iter().enumerate() {
                        if j > 0 {
                            out.push(',');
                        }
                        st.write_json(out);
                    }
                    out.push_str("]}");
                }
                out.push('}');
            }
            BStmt::Case {
                offset,
                selector,
                cases,
                else_arm,
            } => {
                let _ = write!(out, "{{\"k\":\"case\",\"o\":{offset},\"x\":");
                selector.write_json(out);
                out.push_str(",\"c\":[");
                for (i, (labels, arm)) in cases.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str("{\"l\":[");
                    for (k, l) in labels.iter().enumerate() {
                        if k > 0 {
                            out.push(',');
                        }
                        l.write_json(out);
                    }
                    let _ = write!(out, "],\"f\":{},\"t\":{},\"s\":[", arm.from, arm.to);
                    for (j, st) in arm.stmts.iter().enumerate() {
                        if j > 0 {
                            out.push(',');
                        }
                        st.write_json(out);
                    }
                    out.push_str("]}");
                }
                out.push(']');
                if let Some(arm) = else_arm {
                    let _ = write!(out, ",\"e\":{{\"f\":{},\"t\":{},\"s\":[", arm.from, arm.to);
                    for (j, st) in arm.stmts.iter().enumerate() {
                        if j > 0 {
                            out.push(',');
                        }
                        st.write_json(out);
                    }
                    out.push_str("]}");
                }
                out.push('}');
            }
            BStmt::Write { offset, places } => {
                let _ = write!(out, "{{\"k\":\"w\",\"o\":{offset},\"p\":[");
                for (i, p) in places.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    p.write_json(out);
                }
                out.push_str("]}");
            }
        }
    }
}

struct BranchParser<'a> {
    ts: TokStream<'a>,
}

impl<'a> BranchParser<'a> {
    fn skip_parens(&mut self) {
        if !self.ts.eat_op(b"(") {
            return;
        }
        let mut depth = 1i32;
        while !self.ts.at_eof() && depth > 0 {
            if self.ts.is_op(0, b"(") {
                depth += 1;
            } else if self.ts.is_op(0, b")") {
                depth -= 1;
            }
            self.ts.next();
        }
    }

    fn parse_expr(&mut self, depth: usize) -> BExpr {
        if depth > 48 {
            return BExpr::Unknown;
        }
        self.parse_or(depth)
    }

    fn parse_or(&mut self, depth: usize) -> BExpr {
        let mut left = self.parse_xor(depth);
        while self.ts.is_kw(0, b"OR") {
            self.ts.next();
            let right = self.parse_xor(depth + 1);
            left = BExpr::Binary {
                op: "OR",
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        left
    }

    fn parse_xor(&mut self, depth: usize) -> BExpr {
        let mut left = self.parse_and(depth);
        while self.ts.is_kw(0, b"XOR") {
            self.ts.next();
            let right = self.parse_and(depth + 1);
            left = BExpr::Binary {
                op: "XOR",
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        left
    }

    fn parse_and(&mut self, depth: usize) -> BExpr {
        let mut left = self.parse_not(depth);
        while self.ts.is_kw(0, b"AND") {
            self.ts.next();
            let right = self.parse_not(depth + 1);
            left = BExpr::Binary {
                op: "AND",
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        left
    }

    fn parse_not(&mut self, depth: usize) -> BExpr {
        if depth > 48 {
            return BExpr::Unknown;
        }
        if self.ts.eat_kw(b"NOT") {
            return BExpr::Unary {
                op: "NOT",
                expr: Box::new(self.parse_not(depth + 1)),
            };
        }
        self.parse_cmp(depth)
    }

    fn parse_cmp(&mut self, depth: usize) -> BExpr {
        let mut left = self.parse_add(depth);
        loop {
            let op = if self.ts.is_op(0, b"=") {
                "="
            } else if self.ts.is_op(0, b"<>") {
                "<>"
            } else if self.ts.is_op(0, b"<=") {
                "<="
            } else if self.ts.is_op(0, b">=") {
                ">="
            } else if self.ts.is_op(0, b"<") {
                "<"
            } else if self.ts.is_op(0, b">") {
                ">"
            } else {
                break;
            };
            self.ts.next();
            let right = self.parse_add(depth + 1);
            left = BExpr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        left
    }

    fn parse_add(&mut self, depth: usize) -> BExpr {
        let mut left = self.parse_mul(depth);
        loop {
            let op = if self.ts.is_op(0, b"+") {
                "+"
            } else if self.ts.is_op(0, b"-") {
                "-"
            } else {
                break;
            };
            self.ts.next();
            let right = self.parse_mul(depth + 1);
            left = BExpr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        left
    }

    fn parse_mul(&mut self, depth: usize) -> BExpr {
        let mut left = self.parse_pow(depth);
        loop {
            let op = if self.ts.is_op(0, b"*") {
                "*"
            } else if self.ts.is_op(0, b"/") {
                "/"
            } else if self.ts.is_kw(0, b"MOD") {
                "MOD"
            } else {
                break;
            };
            self.ts.next();
            let right = self.parse_pow(depth + 1);
            left = BExpr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        left
    }

    fn parse_pow(&mut self, depth: usize) -> BExpr {
        let mut left = self.parse_unary(depth);
        while self.ts.eat_op(b"**") {
            let _right = self.parse_unary(depth + 1);
            left = BExpr::Unknown;
        }
        left
    }

    fn parse_unary(&mut self, depth: usize) -> BExpr {
        if depth > 48 {
            return BExpr::Unknown;
        }
        if self.ts.eat_op(b"-") {
            return BExpr::Unary {
                op: "NEG",
                expr: Box::new(self.parse_unary(depth + 1)),
            };
        }
        if self.ts.eat_op(b"+") {
            return BExpr::Unary {
                op: "POS",
                expr: Box::new(self.parse_unary(depth + 1)),
            };
        }
        self.parse_primary(depth)
    }

    fn parse_access(&mut self, mut base: BExpr, depth: usize) -> BExpr {
        loop {
            if self.ts.eat_op(b"^") {
                match &mut base {
                    BExpr::Var { ref_count, .. }
                    | BExpr::Member { ref_count, .. }
                    | BExpr::Index { ref_count, .. } => {
                        *ref_count = ref_count.saturating_add(1);
                    }
                    _ => {}
                }
                continue;
            }
            if self.ts.eat_op(b".") {
                let k = self.ts.kind(0);
                if k == NUM || k == ADDR {
                    let raw = self.ts.text(0);
                    self.ts.next();
                    let digits = raw
                        .strip_prefix("%X")
                        .or_else(|| raw.strip_prefix("%x"))
                        .or_else(|| raw.strip_prefix("%B"))
                        .or_else(|| raw.strip_prefix("%b"))
                        .or_else(|| raw.strip_prefix("%W"))
                        .or_else(|| raw.strip_prefix("%w"))
                        .or_else(|| raw.strip_prefix("%D"))
                        .or_else(|| raw.strip_prefix("%d"))
                        .unwrap_or(&raw);
                    if let Ok(bit) = digits.parse::<u32>() {
                        return BExpr::Bit {
                            obj: Box::new(base),
                            bit,
                        };
                    }
                    return BExpr::Unknown;
                }
                if k == QUALIFIED {
                    let raw = self.ts.text(0);
                    let off = self.ts.offset(0);
                    self.ts.next();
                    if let Some((q, m)) = raw.split_once('#') {
                        let mut parts = vec![q.to_owned()];
                        let mut cur = base;
                        while let BExpr::Member { obj, field, .. } = cur {
                            parts.push(field);
                            cur = *obj;
                        }
                        if let BExpr::Var { name, .. } = cur {
                            parts.push(name);
                            parts.reverse();
                            return BExpr::Var {
                                name: m.to_owned(),
                                offset: off,
                                qualifier: Some(parts.join(".")),
                                ref_count: 0,
                            };
                        }
                    }
                    return BExpr::Unknown;
                }
                if k == IDENT || k == KW {
                    let field = self.ts.text(0);
                    self.ts.next();
                    base = BExpr::Member {
                        obj: Box::new(base),
                        field,
                        ref_count: 0,
                    };
                } else {
                    return base;
                }
            } else if self.ts.eat_op(b"[") {
                let mut indices = vec![self.parse_expr(depth + 1)];
                while self.ts.eat_op(b",") {
                    indices.push(self.parse_expr(depth + 1));
                }
                self.ts.eat_op(b"]");
                base = BExpr::Index {
                    obj: Box::new(base),
                    indices,
                    ref_count: 0,
                };
            } else {
                return base;
            }
        }
    }

    fn parse_primary(&mut self, depth: usize) -> BExpr {
        let k = self.ts.kind(0);
        if k == ADDR {
            let row = self.ts.next();
            let raw = self.ts.row_text(row);
            let name = super::canonical_addr_token(&raw).unwrap_or_else(|| raw.to_ascii_uppercase());
            return self.parse_access(
                BExpr::Var {
                    name,
                    offset: row[1],
                    qualifier: None,
                    ref_count: 0,
                },
                depth,
            );
        }
        if k == NUM {
            let row = self.ts.next();
            let raw = self.ts.row_text(row);
            if let Some((val, big, _)) = decode_num_literal(&raw) {
                return BExpr::Num(val, big);
            }
            return BExpr::Unknown;
        }
        if k == STR {
            self.ts.next();
            return BExpr::Unknown;
        }
        if self.ts.eat_kw(b"TRUE") {
            return BExpr::Bool(true);
        }
        if self.ts.eat_kw(b"FALSE") {
            return BExpr::Bool(false);
        }
        if self.ts.eat_op(b"(") {
            let e = self.parse_expr(depth + 1);
            self.ts.eat_op(b")");
            return e;
        }
        if k == QUALIFIED {
            let row = self.ts.next();
            let raw = self.ts.row_text(row);
            if let Some((q, m)) = raw.split_once('#') {
                return BExpr::Var {
                    name: m.to_owned(),
                    offset: row[1],
                    qualifier: Some(q.to_owned()),
                    ref_count: 0,
                };
            }
            return BExpr::Unknown;
        }
        if k == IDENT {
            let row = self.ts.next();
            let name = self.ts.row_text(row);
            if self.ts.is_op(0, b"(") {
                self.skip_parens();
                return BExpr::Unknown;
            }
            let place = self.parse_access(
                BExpr::Var {
                    name,
                    offset: row[1],
                    qualifier: None,
                    ref_count: 0,
                },
                depth,
            );
            if self.ts.is_op(0, b"(") {
                self.skip_parens();
                return BExpr::Unknown;
            }
            return place;
        }
        BExpr::Unknown
    }

    fn is_case_clause_end(&self) -> bool {
        let k = self.ts.kind(0);
        if k == NUM {
            return true;
        }
        if self.ts.is_op(0, b"-") || self.ts.is_op(0, b"+") {
            return true;
        }
        if k == IDENT || k == QUALIFIED {
            if self.ts.is_op(1, b":") || self.ts.is_op(1, b",") {
                return true;
            }
            // Dotted label: A.B: or A.B,
            let mut d = 1usize;
            while self.ts.is_op(d, b".")
                && matches!(self.ts.kind(d + 1), IDENT | QUALIFIED)
            {
                d += 2;
            }
            if d > 1 && (self.ts.is_op(d, b":") || self.ts.is_op(d, b",")) {
                return true;
            }
        }
        self.ts.is_kw(0, b"ELSE") || self.ts.is_kw(0, b"END_CASE")
    }

    fn parse_int_label(&mut self) -> Option<String> {
        let neg = if self.ts.eat_op(b"-") {
            true
        } else {
            self.ts.eat_op(b"+");
            false
        };
        if self.ts.kind(0) != NUM {
            return None;
        }
        let raw = self.ts.text(0);
        self.ts.next();
        let (_, _, exact) = decode_num_literal(&raw)?;
        let s = exact?;
        if neg {
            if let Some(stripped) = s.strip_prefix('-') {
                Some(stripped.to_owned())
            } else if s == "0" {
                Some("0".to_owned())
            } else {
                Some(format!("-{s}"))
            }
        } else {
            Some(s)
        }
    }

    fn parse_case_labels(&mut self) -> Vec<BCaseLabel> {
        let mut labels = Vec::new();
        loop {
            let k = self.ts.kind(0);
            if k == QUALIFIED {
                let raw = self.ts.text(0);
                self.ts.next();
                if let Some((q, m)) = raw.split_once('#') {
                    labels.push(BCaseLabel::Name(m.to_owned(), Some(q.to_owned())));
                }
            } else if k == IDENT {
                let first = self.ts.text(0);
                self.ts.next();
                if self.ts.is_op(0, b".") {
                    let mut parts = vec![first];
                    let mut last_member = String::new();
                    while self.ts.eat_op(b".") {
                        let nk = self.ts.kind(0);
                        let t = self.ts.text(0);
                        self.ts.next();
                        if nk == QUALIFIED
                            && let Some((q, m)) = t.split_once('#')
                        {
                            parts.push(q.to_owned());
                            last_member = m.to_owned();
                            break;
                        }
                        if self.ts.is_op(0, b".") {
                            parts.push(t);
                        } else {
                            last_member = t;
                        }
                    }
                    labels.push(BCaseLabel::Name(last_member, Some(parts.join("."))));
                } else {
                    labels.push(BCaseLabel::Name(first, None));
                }
            } else if let Some(lo) = self.parse_int_label() {
                if self.ts.eat_op(b"..") {
                    if let Some(hi) = self.parse_int_label() {
                        labels.push(BCaseLabel::Range(lo, hi));
                    }
                } else {
                    labels.push(BCaseLabel::Single(lo));
                }
            } else {
                break;
            }
            if !self.ts.eat_op(b",") {
                break;
            }
        }
        labels
    }

    fn parse_fb_call_outs(&mut self, writes: &mut Vec<BExpr>) {
        if !self.ts.eat_op(b"(") {
            return;
        }
        while !self.ts.at_eof() && !self.ts.is_op(0, b")") {
            let before = self.ts.p;
            if self.ts.kind(0) == IDENT && self.ts.is_op(1, b"=>") {
                self.ts.p += 2;
                if self.ts.is_op(0, b",") || self.ts.is_op(0, b")") {
                    self.ts.eat_op(b",");
                    continue;
                }
                let k = self.ts.kind(0);
                if k == IDENT || k == ADDR {
                    let row = self.ts.next();
                    let raw = self.ts.row_text(row);
                    let name = if k == ADDR {
                        super::canonical_addr_token(&raw).unwrap_or_else(|| raw.to_ascii_uppercase())
                    } else {
                        raw
                    };
                    let place = self.parse_access(
                        BExpr::Var {
                            name,
                            offset: row[1],
                            qualifier: None,
                            ref_count: 0,
                        },
                        0,
                    );
                    writes.push(place);
                }
            } else if self.ts.kind(0) == IDENT && self.ts.is_op(1, b":=") {
                self.ts.p += 2;
                if !self.ts.is_op(0, b",") && !self.ts.is_op(0, b")") {
                    let _ = self.parse_expr(0);
                }
            } else {
                let _ = self.parse_expr(0);
            }
            if !self.ts.eat_op(b",") {
                if self.ts.p == before {
                    self.ts.next();
                } else {
                    break;
                }
            }
        }
        self.ts.eat_op(b")");
    }

    fn parse_arm(&mut self, end_fn: impl Fn(&TokStream<'_>) -> bool, allow_if_case: bool) -> BArm {
        let from = self.ts.offset(0);
        let stmts = self.parse_stmt_list(&end_fn, allow_if_case);
        let to = self.ts.offset(0);
        BArm { from, to, stmts }
    }

    fn flatten_writes(stmts: Vec<BStmt>, out: &mut Vec<BStmt>) {
        for s in stmts {
            match s {
                BStmt::Write { .. } => out.push(s),
                BStmt::If {
                    branches, else_arm, ..
                } => {
                    for (_, arm) in branches {
                        Self::flatten_writes(arm.stmts, out);
                    }
                    if let Some(arm) = else_arm {
                        Self::flatten_writes(arm.stmts, out);
                    }
                }
                BStmt::Case {
                    cases, else_arm, ..
                } => {
                    for (_, arm) in cases {
                        Self::flatten_writes(arm.stmts, out);
                    }
                    if let Some(arm) = else_arm {
                        Self::flatten_writes(arm.stmts, out);
                    }
                }
            }
        }
    }

    fn parse_stmt_list(
        &mut self,
        end_fn: &dyn Fn(&TokStream<'_>) -> bool,
        allow_if_case: bool,
    ) -> Vec<BStmt> {
        let mut out = Vec::new();
        while !self.ts.at_eof() && !end_fn(&self.ts) {
            if self.ts.eat_op(b";") {
                continue;
            }
            let before = self.ts.p;
            // Skip LADDER..END_LADDER and FBD..END_FBD sections cleanly.
            if self.ts.is_word(0, b"LADDER") {
                self.ts.next();
                while !self.ts.at_eof() && !self.ts.is_word(0, b"END_LADDER") {
                    self.ts.next();
                }
                if self.ts.is_word(0, b"END_LADDER") {
                    self.ts.next();
                    self.ts.eat_op(b";");
                }
                continue;
            }
            if self.ts.is_word(0, b"FBD") {
                self.ts.next();
                while !self.ts.at_eof() && !self.ts.is_word(0, b"END_FBD") {
                    self.ts.next();
                }
                if self.ts.is_word(0, b"END_FBD") {
                    self.ts.next();
                    self.ts.eat_op(b";");
                }
                continue;
            }
            if self.ts.is_kw(0, b"IF") {
                let offset = self.ts.next()[1];
                let mut branches = Vec::new();
                let cond = self.parse_expr(0);
                self.ts.eat_kw(b"THEN");
                let if_end = |ts: &TokStream<'_>| {
                    ts.is_kw(0, b"ELSIF") || ts.is_kw(0, b"ELSE") || ts.is_kw(0, b"END_IF")
                };
                branches.push((cond, self.parse_arm(if_end, allow_if_case)));
                while self.ts.eat_kw(b"ELSIF") {
                    let c = self.parse_expr(0);
                    self.ts.eat_kw(b"THEN");
                    branches.push((c, self.parse_arm(if_end, allow_if_case)));
                }
                let else_arm = if self.ts.eat_kw(b"ELSE") {
                    Some(self.parse_arm(if_end, allow_if_case))
                } else {
                    None
                };
                self.ts.eat_kw(b"END_IF");
                self.ts.eat_op(b";");
                let node = BStmt::If {
                    offset,
                    branches,
                    else_arm,
                };
                if allow_if_case {
                    out.push(node);
                } else {
                    Self::flatten_writes(vec![node], &mut out);
                }
                continue;
            }
            if self.ts.is_kw(0, b"CASE") {
                let offset = self.ts.next()[1];
                let selector = self.parse_expr(0);
                self.ts.eat_kw(b"OF");
                let mut cases = Vec::new();
                while !self.ts.at_eof()
                    && !self.ts.is_kw(0, b"ELSE")
                    && !self.ts.is_kw(0, b"END_CASE")
                {
                    let b0 = self.ts.p;
                    let labels = self.parse_case_labels();
                    self.ts.eat_op(b":");
                    let arm_from = self.ts.offset(0);
                    let mut arm_stmts = Vec::new();
                    while !self.ts.at_eof() && !self.is_case_clause_end() {
                        if self.ts.eat_op(b";") {
                            continue;
                        }
                        let inner = self.parse_stmt_list(
                            &|ts| {
                                let k = ts.kind(0);
                                if k == NUM || ts.is_op(0, b"-") || ts.is_op(0, b"+") {
                                    return true;
                                }
                                if (k == IDENT || k == QUALIFIED)
                                    && (ts.is_op(1, b":") || ts.is_op(1, b","))
                                {
                                    return true;
                                }
                                if k == IDENT || k == QUALIFIED {
                                    let mut d = 1usize;
                                    while ts.is_op(d, b".")
                                        && matches!(ts.kind(d + 1), IDENT | QUALIFIED)
                                    {
                                        d += 2;
                                    }
                                    if d > 1 && (ts.is_op(d, b":") || ts.is_op(d, b",")) {
                                        return true;
                                    }
                                }
                                ts.is_kw(0, b"ELSE") || ts.is_kw(0, b"END_CASE")
                            },
                            allow_if_case,
                        );
                        arm_stmts.extend(inner);
                        break;
                    }
                    let arm_to = self.ts.offset(0);
                    cases.push((
                        labels,
                        BArm {
                            from: arm_from,
                            to: arm_to,
                            stmts: arm_stmts,
                        },
                    ));
                    if self.ts.p == b0 {
                        self.ts.next();
                    }
                }
                let else_arm = if self.ts.eat_kw(b"ELSE") {
                    Some(self.parse_arm(|ts| ts.is_kw(0, b"END_CASE"), allow_if_case))
                } else {
                    None
                };
                self.ts.eat_kw(b"END_CASE");
                self.ts.eat_op(b";");
                let node = BStmt::Case {
                    offset,
                    selector,
                    cases,
                    else_arm,
                };
                if allow_if_case {
                    out.push(node);
                } else {
                    Self::flatten_writes(vec![node], &mut out);
                }
                continue;
            }
            if self.ts.is_kw(0, b"FOR") {
                let offset = self.ts.next()[1];
                if self.ts.kind(0) == IDENT {
                    let row = self.ts.next();
                    let var_name = self.ts.row_text(row);
                    out.push(BStmt::Write {
                        offset,
                        places: vec![BExpr::Var {
                            name: var_name,
                            offset,
                            qualifier: None,
                            ref_count: 0,
                        }],
                    });
                }
                self.ts.eat_op(b":=");
                let _ = self.parse_expr(0);
                if self.ts.eat_kw(b"TO") {
                    let _ = self.parse_expr(0);
                }
                if self.ts.eat_kw(b"BY") {
                    let _ = self.parse_expr(0);
                }
                self.ts.eat_kw(b"DO");
                let body = self.parse_stmt_list(&|ts| ts.is_kw(0, b"END_FOR"), false);
                out.extend(body);
                self.ts.eat_kw(b"END_FOR");
                self.ts.eat_op(b";");
                continue;
            }
            if self.ts.is_kw(0, b"WHILE") {
                self.ts.next();
                let _ = self.parse_expr(0);
                self.ts.eat_kw(b"DO");
                let body = self.parse_stmt_list(&|ts| ts.is_kw(0, b"END_WHILE"), false);
                out.extend(body);
                self.ts.eat_kw(b"END_WHILE");
                self.ts.eat_op(b";");
                continue;
            }
            if self.ts.is_kw(0, b"REPEAT") {
                self.ts.next();
                let body = self.parse_stmt_list(&|ts| ts.is_kw(0, b"UNTIL"), false);
                out.extend(body);
                if self.ts.eat_kw(b"UNTIL") {
                    let _ = self.parse_expr(0);
                }
                self.ts.eat_kw(b"END_REPEAT");
                self.ts.eat_op(b";");
                continue;
            }
            if self.ts.is_kw(0, b"EXIT")
                || self.ts.is_kw(0, b"CONTINUE")
                || self.ts.is_kw(0, b"RETURN")
            {
                self.ts.next();
                self.ts.eat_op(b";");
                continue;
            }
            let k = self.ts.kind(0);
            if k == IDENT || k == ADDR {
                let row = self.ts.next();
                let offset = row[1];
                let raw = self.ts.row_text(row);
                let name = if k == ADDR {
                    super::canonical_addr_token(&raw).unwrap_or_else(|| raw.to_ascii_uppercase())
                } else {
                    raw
                };
                let place = self.parse_access(
                    BExpr::Var {
                        name,
                        offset,
                        qualifier: None,
                        ref_count: 0,
                    },
                    0,
                );
                if self.ts.is_op(0, b"(") {
                    let mut places = vec![place];
                    self.parse_fb_call_outs(&mut places);
                    self.ts.eat_op(b";");
                    out.push(BStmt::Write { offset, places });
                    continue;
                }
                if self.ts.eat_op(b":=") {
                    let _ = self.parse_expr(0);
                    self.ts.eat_op(b";");
                    out.push(BStmt::Write {
                        offset,
                        places: vec![place],
                    });
                    continue;
                }
            }
            if self.ts.p == before {
                self.ts.next();
            }
        }
        out
    }

    fn skip_var_sections(&mut self) {
        while self.ts.kind(0) == KW
            && matches!(
                self.ts.text(0).to_ascii_uppercase().as_str(),
                "VAR"
                    | "VAR_INPUT"
                    | "VAR_OUTPUT"
                    | "VAR_IN_OUT"
                    | "VAR_TEMP"
                    | "VAR_GLOBAL"
                    | "VAR_EXTERNAL"
            )
        {
            self.ts.next();
            while !self.ts.at_eof() && !self.ts.is_kw(0, b"END_VAR") {
                self.ts.next();
            }
            self.ts.eat_kw(b"END_VAR");
            self.ts.eat_op(b";");
        }
    }

    fn skip_usings(&mut self) {
        while self.ts.is_word(0, b"USING") && self.ts.kind(1) == IDENT {
            self.ts.next();
            while !self.ts.at_eof() && !self.ts.is_op(0, b";") {
                self.ts.next();
            }
            self.ts.eat_op(b";");
        }
    }

    fn starts_member(&self) -> bool {
        (self.ts.is_word(0, b"METHOD")
            || self.ts.is_word(0, b"PROPERTY_GET")
            || self.ts.is_word(0, b"PROPERTY_SET"))
            && matches!(self.ts.kind(1), IDENT | KW)
    }

    fn skip_header_to_vars(&mut self) {
        while !self.ts.at_eof() {
            if self.ts.is_word(0, b"USING") && self.ts.kind(1) == IDENT {
                self.skip_usings();
                continue;
            }
            if self.ts.is_word(0, b"EXTENDS") || self.ts.is_word(0, b"IMPLEMENTS") {
                self.ts.next();
                while self.ts.kind(0) == IDENT || self.ts.is_op(0, b".") || self.ts.is_op(0, b",") {
                    self.ts.next();
                }
                continue;
            }
            break;
        }
    }

    fn skip_return_type(&mut self) {
        if !self.ts.eat_op(b":") {
            return;
        }
        // Skip REF_TO, ARRAY[...] OF, scalar/dotted type, optional [len] or (len)
        while self.ts.is_word(0, b"REF_TO") {
            self.ts.next();
        }
        if self.ts.eat_kw(b"ARRAY") {
            if self.ts.eat_op(b"[") {
                let mut d = 1i32;
                while !self.ts.at_eof() && d > 0 {
                    if self.ts.is_op(0, b"[") {
                        d += 1;
                    } else if self.ts.is_op(0, b"]") {
                        d -= 1;
                    }
                    self.ts.next();
                }
            }
            self.ts.eat_kw(b"OF");
            while self.ts.is_word(0, b"REF_TO") {
                self.ts.next();
            }
        }
        if matches!(self.ts.kind(0), IDENT | KW) {
            self.ts.next();
            while self.ts.eat_op(b".") && self.ts.kind(0) == IDENT {
                self.ts.next();
            }
            if self.ts.is_op(0, b"[") {
                let mut d = 0i32;
                loop {
                    if self.ts.is_op(0, b"[") {
                        d += 1;
                    } else if self.ts.is_op(0, b"]") {
                        d -= 1;
                    }
                    self.ts.next();
                    if d <= 0 || self.ts.at_eof() {
                        break;
                    }
                }
            } else if self.ts.is_op(0, b"(") {
                self.skip_parens();
            }
        }
        self.ts.eat_op(b";");
    }

    fn parse_method_writes(&mut self, others: &mut Vec<Vec<BExpr>>) {
        let is_prop = self.ts.is_word(0, b"PROPERTY_GET") || self.ts.is_word(0, b"PROPERTY_SET");
        let end_kw: &[u8] = if is_prop {
            b"END_PROPERTY"
        } else {
            b"END_METHOD"
        };
        self.ts.next();
        while !self.ts.at_eof()
            && matches!(self.ts.kind(0), IDENT | KW)
            && matches!(
                self.ts.text(0).to_ascii_uppercase().as_str(),
                "PUBLIC" | "PRIVATE" | "PROTECTED" | "INTERNAL" | "ABSTRACT" | "FINAL" | "OVERRIDE"
            )
            && matches!(self.ts.kind(1), IDENT | KW)
        {
            self.ts.next();
        }
        if !self.ts.at_eof() {
            self.ts.next(); // method name
        }
        self.skip_return_type();
        self.skip_var_sections();
        let stmts = self.parse_stmt_list(
            &|ts| {
                ts.is_word(0, end_kw)
                    || ts.is_kw(0, b"END_FUNCTION_BLOCK")
                    || ts.is_word(0, b"END_CLASS")
            },
            false,
        );
        let mut writes = Vec::new();
        for s in stmts {
            if let BStmt::Write { places, .. } = s {
                writes.extend(places);
            }
        }
        if !writes.is_empty() {
            others.push(writes);
        }
        if self.ts.is_word(0, end_kw) {
            self.ts.next();
            self.ts.eat_op(b";");
        }
    }

    fn parse_document(&mut self) -> (Vec<Vec<BStmt>>, Vec<Vec<BExpr>>) {
        let mut programs: Vec<Vec<BStmt>> = Vec::new();
        let mut others: Vec<Vec<BExpr>> = Vec::new();
        let mut top_stmts: Vec<BStmt> = Vec::new();
        let mut ns_depth = 0usize;

        while !self.ts.at_eof() {
            let before = self.ts.p;
            if self.ts.is_word(0, b"NAMESPACE") && self.ts.kind(1) == IDENT {
                ns_depth += 1;
                self.ts.next();
                self.ts.next();
                while self.ts.eat_op(b".") && self.ts.kind(0) == IDENT {
                    self.ts.next();
                }
                continue;
            }
            if ns_depth > 0 && self.ts.is_word(0, b"END_NAMESPACE") {
                ns_depth -= 1;
                self.ts.next();
                self.ts.eat_op(b";");
                continue;
            }
            if self.ts.is_word(0, b"USING") && self.ts.kind(1) == IDENT {
                self.skip_usings();
                continue;
            }
            if self.ts.is_kw(0, b"TYPE") {
                self.ts.next();
                while !self.ts.at_eof() && !self.ts.is_kw(0, b"END_TYPE") {
                    self.ts.next();
                }
                self.ts.eat_kw(b"END_TYPE");
                self.ts.eat_op(b";");
                continue;
            }
            if self.ts.kind(0) == KW
                && matches!(
                    self.ts.text(0).to_ascii_uppercase().as_str(),
                    "VAR"
                        | "VAR_INPUT"
                        | "VAR_OUTPUT"
                        | "VAR_IN_OUT"
                        | "VAR_TEMP"
                        | "VAR_GLOBAL"
                        | "VAR_EXTERNAL"
                )
            {
                self.skip_var_sections();
                continue;
            }
            if self.ts.is_word(0, b"CONFIGURATION") && self.ts.kind(1) == IDENT {
                self.ts.next();
                while !self.ts.at_eof() && !self.ts.is_word(0, b"END_CONFIGURATION") {
                    self.ts.next();
                }
                if self.ts.is_word(0, b"END_CONFIGURATION") {
                    self.ts.next();
                    self.ts.eat_op(b";");
                }
                continue;
            }
            if self.ts.is_word(0, b"INTERFACE") && self.ts.kind(1) == IDENT {
                self.ts.next();
                while !self.ts.at_eof() && !self.ts.is_word(0, b"END_INTERFACE") {
                    self.ts.next();
                }
                if self.ts.is_word(0, b"END_INTERFACE") {
                    self.ts.next();
                    self.ts.eat_op(b";");
                }
                continue;
            }
            if self.ts.is_word(0, b"PROGRAM") && self.ts.kind(1) == IDENT {
                self.ts.p += 2;
                self.skip_usings();
                self.skip_var_sections();
                // Skip SFC bodies if present
                let body = if self.ts.is_word(0, b"INITIAL_STEP") {
                    while !self.ts.at_eof() && !self.ts.is_word(0, b"END_PROGRAM") {
                        self.ts.next();
                    }
                    Vec::new()
                } else {
                    self.parse_stmt_list(&|ts| ts.is_word(0, b"END_PROGRAM"), true)
                };
                if self.ts.is_word(0, b"END_PROGRAM") {
                    self.ts.next();
                    self.ts.eat_op(b";");
                }
                programs.push(body);
                continue;
            }
            if self.ts.is_kw(0, b"FUNCTION_BLOCK")
                || (self.ts.is_word(0, b"CLASS") && self.ts.kind(1) == IDENT)
            {
                let is_class = self.ts.is_word(0, b"CLASS");
                let end_kw: &[u8] = if is_class {
                    b"END_CLASS"
                } else {
                    b"END_FUNCTION_BLOCK"
                };
                self.ts.next();
                while !self.ts.at_eof()
                    && matches!(self.ts.kind(0), IDENT | KW)
                    && matches!(
                        self.ts.text(0).to_ascii_uppercase().as_str(),
                        "PUBLIC" | "INTERNAL" | "ABSTRACT" | "FINAL"
                    )
                    && self.ts.kind(1) == IDENT
                {
                    self.ts.next();
                }
                if !self.ts.at_eof() {
                    self.ts.next(); // name
                }
                self.skip_header_to_vars();
                self.skip_var_sections();
                while self.starts_member() {
                    self.parse_method_writes(&mut others);
                }
                let mut fb_writes = Vec::new();
                if !is_class {
                    if self.ts.is_word(0, b"INITIAL_STEP") {
                        while !self.ts.at_eof() && !self.ts.is_word(0, end_kw) {
                            self.ts.next();
                        }
                    } else {
                        let stmts = self.parse_stmt_list(
                            &|ts| {
                                ts.is_word(0, end_kw)
                                    || ((ts.is_word(0, b"METHOD")
                                        || ts.is_word(0, b"PROPERTY_GET")
                                        || ts.is_word(0, b"PROPERTY_SET"))
                                        && matches!(ts.kind(1), IDENT | KW))
                            },
                            false,
                        );
                        for s in stmts {
                            if let BStmt::Write { places, .. } = s {
                                fb_writes.extend(places);
                            }
                        }
                    }
                }
                while self.starts_member() {
                    self.parse_method_writes(&mut others);
                }
                if self.ts.is_word(0, end_kw) {
                    self.ts.next();
                    self.ts.eat_op(b";");
                }
                if !fb_writes.is_empty() {
                    others.push(fb_writes);
                }
                continue;
            }
            if self.ts.is_kw(0, b"FUNCTION") {
                self.ts.next();
                if !self.ts.at_eof() {
                    self.ts.next(); // name
                }
                self.skip_return_type();
                self.skip_usings();
                self.skip_var_sections();
                let stmts = self.parse_stmt_list(&|ts| ts.is_kw(0, b"END_FUNCTION"), false);
                let mut fn_writes = Vec::new();
                for s in stmts {
                    if let BStmt::Write { places, .. } = s {
                        fn_writes.extend(places);
                    }
                }
                if self.ts.is_kw(0, b"END_FUNCTION") {
                    self.ts.next();
                    self.ts.eat_op(b";");
                }
                if !fn_writes.is_empty() {
                    others.push(fn_writes);
                }
                continue;
            }
            // Top-level statements outside every POU (stopping at CONFIGURATION).
            if self.ts.is_word(0, b"INITIAL_STEP") {
                while !self.ts.at_eof()
                    && !(self.ts.is_word(0, b"CONFIGURATION") && self.ts.kind(1) == IDENT)
                {
                    self.ts.next();
                }
                continue;
            }
            let stmts = self.parse_stmt_list(
                &|ts| ts.is_word(0, b"CONFIGURATION") && ts.kind(1) == IDENT,
                true,
            );
            top_stmts.extend(stmts);
            if self.ts.p == before {
                self.ts.next();
            }
        }

        let mut marked = Vec::with_capacity(1 + programs.len());
        marked.push(top_stmts);
        marked.extend(programs);
        (marked, others)
    }
}

fn collect_enum_members(
    source: &[u16],
    rows: &[[u32; STRIDE]],
) -> HashMap<String, i64> {
    let mut enums: HashMap<String, i64> = HashMap::new();
    let mut bare: HashMap<String, Option<i64>> = HashMap::new();
    let mut record = |def_name: &str, members: &[(String, i64)]| {
        let def_up = def_name.to_ascii_uppercase();
        for (mname, mval) in members {
            let m_up = mname.to_ascii_uppercase();
            if !def_up.is_empty() {
                enums.insert(format!("{def_up}#{m_up}"), *mval);
            }
            bare.entry(m_up)
                .and_modify(|v| *v = None)
                .or_insert(Some(*mval));
        }
    };
    let text = |idx: usize| -> String {
        let r = rows[idx];
        u16_str(source, r[1] as usize, r[2] as usize)
    };
    let is_kw = |idx: usize, kw: &[u8]| -> bool {
        idx < rows.len()
            && rows[idx][0] == KW
            && eq_ascii(&source[rows[idx][1] as usize..rows[idx][2] as usize], kw)
    };
    let is_word = |idx: usize, w: &[u8]| -> bool {
        idx < rows.len()
            && (rows[idx][0] == KW || rows[idx][0] == IDENT)
            && eq_ascii(&source[rows[idx][1] as usize..rows[idx][2] as usize], w)
    };
    let is_op = |idx: usize, op: &[u8]| -> bool {
        idx < rows.len()
            && rows[idx][0] == OP
            && eq_ascii(&source[rows[idx][1] as usize..rows[idx][2] as usize], op)
    };
    let parse_members = |mut k: usize| -> (Vec<(String, i64)>, usize) {
        let mut out = Vec::new();
        if !is_op(k, b"(") {
            return (out, k);
        }
        k += 1;
        let mut next_val = 0i64;
        while k < rows.len() && !is_op(k, b")") {
            if rows[k][0] != IDENT {
                break;
            }
            let mname = text(k);
            k += 1;
            if is_op(k, b":=") {
                k += 1;
                let neg = if is_op(k, b"-") {
                    k += 1;
                    true
                } else {
                    if is_op(k, b"+") {
                        k += 1;
                    }
                    false
                };
                if k < rows.len() && rows[k][0] == NUM {
                    if let Some((v, _, exact)) = decode_num_literal(&text(k)) {
                        let parsed = exact
                            .and_then(|s| s.parse::<i64>().ok())
                            .unwrap_or(v as i64);
                        next_val = if neg { -parsed } else { parsed };
                    }
                    k += 1;
                }
            }
            out.push((mname, next_val));
            next_val += 1;
            if is_op(k, b",") {
                k += 1;
            } else {
                break;
            }
        }
        if is_op(k, b")") {
            k += 1;
        }
        (out, k)
    };

    let mut ns_stack: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < rows.len() && rows[i][0] != EOF {
        if is_word(i, b"NAMESPACE") && i + 1 < rows.len() && rows[i + 1][0] == IDENT {
            i += 1;
            let mut seg = text(i);
            i += 1;
            while is_op(i, b".") && i + 1 < rows.len() && rows[i + 1][0] == IDENT {
                seg.push('.');
                seg.push_str(&text(i + 1));
                i += 2;
            }
            ns_stack.push(seg);
            continue;
        }
        if is_word(i, b"END_NAMESPACE") {
            ns_stack.pop();
            i += 1;
            continue;
        }
        if is_kw(i, b"TYPE") {
            i += 1;
            while i < rows.len() && !is_kw(i, b"END_TYPE") && rows[i][0] != EOF {
                if rows[i][0] == IDENT && is_op(i + 1, b":") {
                    let local = text(i);
                    let full = if ns_stack.is_empty() {
                        local
                    } else {
                        format!("{}.{}", ns_stack.join("."), local)
                    };
                    i += 2;
                    if is_kw(i, b"STRUCT") {
                        while i < rows.len() && !is_kw(i, b"END_STRUCT") && !is_kw(i, b"END_TYPE") {
                            i += 1;
                        }
                        if is_kw(i, b"END_STRUCT") {
                            i += 1;
                        }
                        continue;
                    }
                    if is_op(i, b"(") {
                        let (members, next) = parse_members(i);
                        if !members.is_empty() {
                            record(&full, &members);
                        }
                        i = next;
                        continue;
                    }
                    // Typed enum: `INT (A, B)` (not subrange `INT (0..10)`)
                    if (rows[i][0] == KW || rows[i][0] == IDENT)
                        && is_op(i + 1, b"(")
                        && i + 2 < rows.len()
                        && rows[i + 2][0] == IDENT
                    {
                        let (members, next) = parse_members(i + 1);
                        if !members.is_empty() {
                            record(&full, &members);
                        }
                        i = next;
                        continue;
                    }
                }
                i += 1;
            }
            if is_kw(i, b"END_TYPE") {
                i += 1;
            }
            continue;
        }
        // Inline enum inside VAR section: `x : (A, B);`
        if is_op(i, b":") && is_op(i + 1, b"(") && i + 2 < rows.len() && rows[i + 2][0] == IDENT {
            let (members, next) = parse_members(i + 1);
            if !members.is_empty() {
                record("", &members);
            }
            i = next;
            continue;
        }
        i += 1;
    }

    for (k, v) in bare {
        if let Some(val) = v {
            enums.insert(k, val);
        }
    }
    enums
}

pub fn query_branch_source(source: &[u16]) -> Vec<u8> {
    let Some(ts) = TokStream::new(source) else {
        return b"null".to_vec();
    };
    let enums = collect_enum_members(source, &ts.rows);

    let mut parser = BranchParser { ts };
    let (marked, others) = parser.parse_document();

    let mut out = String::from("{\"enums\":{");
    let mut enum_keys: Vec<(&String, &i64)> = enums.iter().collect();
    enum_keys.sort_by(|a, b| a.0.cmp(b.0));
    for (i, (k, v)) in enum_keys.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_json_str(&mut out, k);
        let _ = write!(out, ":{v}");
    }
    out.push_str("},\"marked\":[");
    for (i, body) in marked.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('[');
        for (j, st) in body.iter().enumerate() {
            if j > 0 {
                out.push(',');
            }
            st.write_json(&mut out);
        }
        out.push(']');
    }
    out.push_str("],\"others\":[");
    for (i, body) in others.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('[');
        for (j, p) in body.iter().enumerate() {
            if j > 0 {
                out.push(',');
            }
            p.write_json(&mut out);
        }
        out.push(']');
    }
    out.push_str("]}");
    out.into_bytes()
}
