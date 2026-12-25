//! Full IEC 61131-3 ST/LD/SFC/FBD export AST, parser, namespace binder, edge-input
//! lowerer, and motion-library prelude loader for `plc-exchange`.
//!
//! All token offsets are UTF-16 code units matching `oip_plc_compiler::lexer::lex`.

use oip_plc_compiler::lexer::{
    ADDR, EOF, ERROR, IDENT, KW, NUM, OP, QUALIFIED, STR, STRIDE, lex as rust_lex,
};
use oip_plc_compiler::query::structure::{
    ALL_FB_TYPES, MOTION_LIBRARY_NAMES, SCALAR_TYPES, calendar_canonical,
};
use std::collections::{HashMap, HashSet};

pub const DEFAULT_STRING_LEN: u32 = 80;

pub fn ident_key(s: &str) -> String {
    s.to_ascii_uppercase()
}

pub fn is_scalar_name(upper: &str) -> bool {
    SCALAR_TYPES.contains(&upper)
}

pub fn is_fb_builtin_name(upper: &str) -> bool {
    ALL_FB_TYPES.contains(&upper)
}

pub fn is_string_scalar(upper: &str) -> bool {
    matches!(upper, "STRING" | "WSTRING" | "USTRING" | "CHAR" | "WCHAR" | "UCHAR")
}

pub fn is_char_scalar(upper: &str) -> bool {
    matches!(upper, "CHAR" | "WCHAR" | "UCHAR")
}

// ---------------------------------------------------------------------------
// Source positions and tokens
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SourcePos {
    pub offset: usize,
    pub line: u32,
    pub col: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokKind {
    Ident,
    Kw,
    Num,
    Str,
    Op,
    Addr,
    Eof,
}

#[derive(Debug, Clone)]
pub struct ExpTok {
    pub kind: TokKind,
    pub value: String,
    pub raw: String,
    pub qualifier: Option<String>,
    pub num: f64,
    pub real: bool,
    pub big: Option<String>,
    pub declared: Option<String>,
    pub wide: bool,
    pub pos: SourcePos,
    pub end: usize,
}

pub fn u16_slice(units: &[u16], start: usize, end: usize) -> String {
    let s = start.min(units.len());
    let e = end.min(units.len()).max(s);
    String::from_utf16_lossy(&units[s..e])
}

/// Decode numeric/based/typed/duration/calendar literal.
fn decode_num(raw: &str) -> (f64, bool, Option<String>, Option<String>) {
    let upper = raw.to_ascii_uppercase();
    if let Some(hash) = upper.find('#') {
        let prefix = &upper[..hash];
        let body = &raw[hash + 1..];
        let clean_prefix: String = prefix.chars().filter(|&c| c != '_').collect();
        if let Ok(base) = clean_prefix.parse::<u32>()
            && matches!(base, 2 | 8 | 16)
        {
            let digits: String = body.chars().filter(|&c| c != '_').collect();
            if let Ok(n) = u128::from_str_radix(&digits, base) {
                let val = n as f64;
                let big = (n > 9_007_199_254_740_991).then(|| n.to_string());
                return (val, false, big, None);
            }
            return (0.0, false, None, None);
        }
        if matches!(prefix, "T" | "TIME") {
            let ms = oip_plc_compiler::time_literal_ms(&upper).unwrap_or(0.0);
            return (ms, false, None, Some("TIME".to_owned()));
        }
        if matches!(prefix, "LT" | "LTIME") {
            let ns = oip_plc_compiler::parse_time_text(4, &upper);
            let big = (ns.unsigned_abs() > 9_007_199_254_740_991).then(|| ns.to_string());
            return (ns as f64, false, big, Some("LTIME".to_owned()));
        }
        let cal = match prefix {
            "D" | "DATE" => Some((1u8, "DATE")),
            "TOD" | "TIME_OF_DAY" => Some((2u8, "TOD")),
            "DT" | "DATE_AND_TIME" => Some((3u8, "DT")),
            "LD" | "LDATE" => Some((5u8, "LDATE")),
            "LTOD" | "LTIME_OF_DAY" => Some((6u8, "LTOD")),
            "LDT" | "LDATE_AND_TIME" => Some((7u8, "LDT")),
            _ => None,
        };
        if let Some((kind, ty_name)) = cal {
            let bits = oip_plc_compiler::parse_time_text(kind, &upper);
            if kind <= 3 {
                return (
                    f64::from_bits(bits as u64),
                    false,
                    None,
                    Some(ty_name.to_owned()),
                );
            } else {
                let big = (bits.unsigned_abs() > 9_007_199_254_740_991).then(|| bits.to_string());
                return (bits as f64, false, big, Some(ty_name.to_owned()));
            }
        }
        if is_scalar_name(prefix) {
            let (sign, rest) = if let Some(r) = body.strip_prefix('-') {
                (-1i128, r)
            } else if let Some(r) = body.strip_prefix('+') {
                (1i128, r)
            } else {
                (1i128, body)
            };
            let (v, real, big, _) = decode_num(rest);
            let val = if sign < 0 { -v } else { v };
            let signed_big = big.and_then(|s| {
                s.parse::<i128>()
                    .ok()
                    .and_then(|n| n.checked_mul(sign))
                    .map(|n| n.to_string())
            });
            return (val, real, signed_big, Some(prefix.to_owned()));
        }
    }

    let clean: String = raw.chars().filter(|&c| c != '_').collect();
    let real = clean.contains('.') || clean.contains('e') || clean.contains('E');
    if !real {
        if let Ok(n) = clean.parse::<u128>() {
            let val = n as f64;
            let big = (n > 9_007_199_254_740_991).then(|| n.to_string());
            return (val, false, big, None);
        }
        if let Ok(n) = clean.parse::<i128>() {
            let val = n as f64;
            let big = (n.unsigned_abs() > 9_007_199_254_740_991).then(|| n.to_string());
            return (val, false, big, None);
        }
    }
    let val = clean.parse::<f64>().unwrap_or(0.0);
    (val, real, None, None)
}

fn decode_str(raw: &str) -> (String, Option<String>, bool) {
    let (declared, quoted) = if let Some(hash) = raw.find('#') {
        let p = raw[..hash].to_ascii_uppercase();
        (Some(p), &raw[hash + 1..])
    } else {
        (None, raw)
    };
    let wide = quoted.starts_with('"')
        || matches!(declared.as_deref(), Some("WSTRING" | "WCHAR"));
    let inner = if quoted.len() >= 2 {
        &quoted[1..quoted.len() - 1]
    } else {
        ""
    };
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('$') => out.push('$'),
            Some('\'') => out.push('\''),
            Some('"') => out.push('"'),
            Some('L' | 'l' | 'N' | 'n') => out.push('\n'),
            Some('P' | 'p') => out.push('\x0C'),
            Some('R' | 'r') => out.push('\r'),
            Some('T' | 't') => out.push('\t'),
            Some(h1) if h1.is_ascii_hexdigit() => {
                if let Some(h2) = chars.next() {
                    if quoted.starts_with('"') {
                        if let (Some(h3), Some(h4)) = (chars.next(), chars.next()) {
                            let hex = format!("{h1}{h2}{h3}{h4}");
                            if let Ok(code) = u32::from_str_radix(&hex, 16) {
                                out.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
                            }
                        }
                    } else {
                        let hex = format!("{h1}{h2}");
                        if let Ok(code) = u8::from_str_radix(&hex, 16) {
                            out.push(code as char);
                        }
                    }
                }
            }
            Some(other) => out.push(other),
            None => break,
        }
    }
    (out, declared, wide)
}

pub fn lex_export(source: &str) -> Result<(Vec<u16>, Vec<ExpTok>), String> {
    let units: Vec<u16> = source.encode_utf16().collect();
    let mut raw_toks = Vec::new();
    rust_lex(&units, &mut raw_toks);
    let rows = raw_toks.as_chunks::<STRIDE>().0;
    let mut out = Vec::with_capacity(rows.len());
    for &[kind, start, end, line, col] in rows {
        let pos = SourcePos {
            offset: start as usize,
            line,
            col,
        };
        if kind == ERROR {
            return Err(format!("syntax error at {line}:{col}"));
        }
        if kind == EOF {
            out.push(ExpTok {
                kind: TokKind::Eof,
                value: String::new(),
                raw: String::new(),
                qualifier: None,
                num: 0.0,
                real: false,
                big: None,
                declared: None,
                wide: false,
                pos,
                end: end as usize,
            });
            break;
        }
        let raw = u16_slice(&units, start as usize, end as usize);
        match kind {
            IDENT => out.push(ExpTok {
                kind: TokKind::Ident,
                value: raw.clone(),
                raw,
                qualifier: None,
                num: 0.0,
                real: false,
                big: None,
                declared: None,
                wide: false,
                pos,
                end: end as usize,
            }),
            QUALIFIED => {
                let (q, m) = match raw.split_once('#') {
                    Some((q, m)) => (q.to_owned(), m.to_owned()),
                    None => (String::new(), raw.clone()),
                };
                out.push(ExpTok {
                    kind: TokKind::Ident,
                    value: m,
                    raw,
                    qualifier: Some(q),
                    num: 0.0,
                    real: false,
                    big: None,
                    declared: None,
                    wide: false,
                    pos,
                    end: end as usize,
                });
            }
            KW => {
                let up = if raw == "&" {
                    "AND".to_owned()
                } else {
                    raw.to_ascii_uppercase()
                };
                out.push(ExpTok {
                    kind: TokKind::Kw,
                    value: up,
                    raw,
                    qualifier: None,
                    num: 0.0,
                    real: false,
                    big: None,
                    declared: None,
                    wide: false,
                    pos,
                    end: end as usize,
                });
            }
            NUM => {
                // Partial access (`%X3`, `%B0`, `%W1`, `%D0`) after `.`
                if raw.starts_with('%') {
                    let n = raw[2..].parse::<f64>().unwrap_or(0.0);
                    out.push(ExpTok {
                        kind: TokKind::Num,
                        value: raw.clone(),
                        raw,
                        qualifier: None,
                        num: n,
                        real: false,
                        big: None,
                        declared: None,
                        wide: false,
                        pos,
                        end: end as usize,
                    });
                } else {
                    let (num, real, big, declared) = decode_num(&raw);
                    out.push(ExpTok {
                        kind: TokKind::Num,
                        value: raw.clone(),
                        raw,
                        qualifier: None,
                        num,
                        real,
                        big,
                        declared,
                        wide: false,
                        pos,
                        end: end as usize,
                    });
                }
            }
            STR => {
                let (val, declared, wide) = decode_str(&raw);
                out.push(ExpTok {
                    kind: TokKind::Str,
                    value: val,
                    raw,
                    qualifier: None,
                    num: 0.0,
                    real: false,
                    big: None,
                    declared,
                    wide,
                    pos,
                    end: end as usize,
                });
            }
            OP => out.push(ExpTok {
                kind: TokKind::Op,
                value: raw.clone(),
                raw,
                qualifier: None,
                num: 0.0,
                real: false,
                big: None,
                declared: None,
                wide: false,
                pos,
                end: end as usize,
            }),
            ADDR => {
                let canonical = oip_plc_compiler::canonical_address(&raw)
                    .unwrap_or_else(|| raw.to_ascii_uppercase());
                out.push(ExpTok {
                    kind: TokKind::Addr,
                    value: canonical,
                    raw,
                    qualifier: None,
                    num: 0.0,
                    real: false,
                    big: None,
                    declared: None,
                    wide: false,
                    pos,
                    end: end as usize,
                });
            }
            _ => {}
        }
    }
    if out.last().is_none_or(|t| t.kind != TokKind::Eof) {
        let len = units.len();
        out.push(ExpTok {
            kind: TokKind::Eof,
            value: String::new(),
            raw: String::new(),
            qualifier: None,
            num: 0.0,
            real: false,
            big: None,
            declared: None,
            wide: false,
            pos: SourcePos {
                offset: len,
                line: 1,
                col: 1,
            },
            end: len,
        });
    }
    Ok((units, out))
}

// ---------------------------------------------------------------------------
// AST data structures
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ArrayDim {
    pub lo: i64,
    pub hi: i64,
    pub lo_expr: Option<Expr>,
    pub hi_expr: Option<Expr>,
}

#[derive(Debug, Clone)]
pub struct ArrayType {
    pub dims: Vec<ArrayDim>,
    pub elem: Box<DataType>,
    pub elem_max_len: Option<u32>,
    pub elem_type_name: Option<String>,
    pub named: Option<String>,
    pub variable: bool,
}

#[derive(Debug, Clone)]
pub enum DataType {
    Scalar(String),
    Struct(String),
    Enum(String),
    UserFb(String),
    Interface(String),
    Array(ArrayType),
    Ref {
        target: Box<DataType>,
        max_len: Option<u32>,
    },
}

impl DataType {
    pub fn is_array(&self) -> bool {
        matches!(self, DataType::Array(_))
    }
    pub fn is_struct(&self) -> bool {
        matches!(self, DataType::Struct(_))
    }
    pub fn is_enum(&self) -> bool {
        matches!(self, DataType::Enum(_))
    }
    pub fn is_user_fb(&self) -> bool {
        matches!(self, DataType::UserFb(_))
    }
    pub fn is_interface(&self) -> bool {
        matches!(self, DataType::Interface(_))
    }
    pub fn is_ref(&self) -> bool {
        matches!(self, DataType::Ref { .. })
    }
    pub fn scalar_name(&self) -> Option<&str> {
        match self {
            DataType::Scalar(s) => Some(s),
            _ => None,
        }
    }
    pub fn fb_type_name(&self) -> Option<&str> {
        match self {
            DataType::UserFb(n) => Some(n),
            DataType::Scalar(s) if is_fb_builtin_name(s) => Some(s),
            _ => None,
        }
    }
    pub fn type_name(&self) -> String {
        match self {
            DataType::Scalar(s) => s.clone(),
            DataType::Enum(e) => e.clone(),
            DataType::Struct(s) => s.clone(),
            DataType::UserFb(f) => f.clone(),
            DataType::Interface(i) => i.clone(),
            DataType::Ref { target, max_len } => {
                let inner = target.type_name();
                let cap = match (target.scalar_name(), max_len) {
                    (Some(s), Some(n)) if is_string_scalar(s) && !is_char_scalar(s) => {
                        format!("[{n}]")
                    }
                    _ => String::new(),
                };
                format!("REF_TO {inner}{cap}")
            }
            DataType::Array(a) => {
                if let Some(n) = &a.named {
                    return n.clone();
                }
                let cap = match (a.elem.scalar_name(), a.elem_max_len) {
                    (Some(s), Some(n)) if is_string_scalar(s) && !is_char_scalar(s) => {
                        format!("[{n}]")
                    }
                    _ => String::new(),
                };
                let dims: Vec<String> = a
                    .dims
                    .iter()
                    .map(|d| {
                        if a.variable {
                            "*".to_owned()
                        } else {
                            format!("{}..{}", d.lo, d.hi)
                        }
                    })
                    .collect();
                format!("ARRAY[{}] OF {}{}", dims.join(", "), a.elem.type_name(), cap)
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct FbArg {
    pub name: String,
    pub value: Expr,
    pub out: bool,
    pub positional: bool,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub enum Expr {
    Num {
        value: f64,
        real: bool,
        big: Option<String>,
        declared: Option<String>,
        t: Option<String>,
        pos: SourcePos,
    },
    Str {
        value: String,
        declared: Option<String>,
        wide: bool,
        t: Option<String>,
        pos: SourcePos,
    },
    Bool {
        value: bool,
        t: Option<String>,
        pos: SourcePos,
    },
    Var {
        name: String,
        qualifier: Option<String>,
        ref_count: u32,
        global: bool,
        const_value: bool,
        direct: bool,
        max_len: Option<u32>,
        range: Option<String>,
        enum_name: Option<String>,
        t: Option<String>,
        pos: SourcePos,
    },
    Member {
        obj: Box<Expr>,
        field: String,
        ref_count: u32,
        max_len: Option<u32>,
        range: Option<String>,
        t: Option<String>,
        pos: SourcePos,
    },
    Bit {
        obj: Box<Expr>,
        bit: u32,
        width: Option<u8>,
        t: Option<String>,
        pos: SourcePos,
    },
    Index {
        obj: Box<Expr>,
        indices: Vec<Expr>,
        ref_count: u32,
        max_len: Option<u32>,
        t: Option<String>,
        pos: SourcePos,
    },
    Unary {
        op: String, // "NOT" | "NEG" | "POS"
        expr: Box<Expr>,
        t: Option<String>,
        pos: SourcePos,
    },
    Binary {
        op: String,
        left: Box<Expr>,
        right: Box<Expr>,
        t: Option<String>,
        pos: SourcePos,
    },
    Call {
        name: String,
        args: Vec<Expr>,
        names: Option<Vec<String>>,
        outputs: Option<Vec<usize>>,
        slots: Option<Vec<isize>>,
        reordered: bool,
        max_len: Option<u32>,
        t: Option<String>,
        pos: SourcePos,
    },
    This {
        is_super: bool,
        pos: SourcePos,
    },
    MCall {
        obj: Box<Expr>,
        method: String,
        args: Vec<FbArg>,
        cls: Option<String>,
        sig_outputs: Option<Vec<String>>,
        t: Option<String>,
        pos: SourcePos,
    },
    IsRef {
        obj: Box<Expr>,
        null_first: bool,
        t: Option<String>,
        pos: SourcePos,
    },
}

impl Expr {
    pub fn pos(&self) -> SourcePos {
        match self {
            Expr::Num { pos, .. }
            | Expr::Str { pos, .. }
            | Expr::Bool { pos, .. }
            | Expr::Var { pos, .. }
            | Expr::Member { pos, .. }
            | Expr::Bit { pos, .. }
            | Expr::Index { pos, .. }
            | Expr::Unary { pos, .. }
            | Expr::Binary { pos, .. }
            | Expr::Call { pos, .. }
            | Expr::This { pos, .. }
            | Expr::MCall { pos, .. }
            | Expr::IsRef { pos, .. } => *pos,
        }
    }

    pub fn scalar_t(&self) -> Option<&str> {
        match self {
            Expr::Num { t, .. }
            | Expr::Str { t, .. }
            | Expr::Bool { t, .. }
            | Expr::Var { t, .. }
            | Expr::Member { t, .. }
            | Expr::Bit { t, .. }
            | Expr::Index { t, .. }
            | Expr::Unary { t, .. }
            | Expr::Binary { t, .. }
            | Expr::Call { t, .. }
            | Expr::MCall { t, .. }
            | Expr::IsRef { t, .. } => t.as_deref(),
            Expr::This { .. } => None,
        }
    }

    pub fn max_len(&self) -> Option<u32> {
        match self {
            Expr::Var { max_len, .. }
            | Expr::Member { max_len, .. }
            | Expr::Index { max_len, .. }
            | Expr::Call { max_len, .. } => *max_len,
            _ => None,
        }
    }

    pub fn range_name(&self) -> Option<&str> {
        match self {
            Expr::Var { range, .. } | Expr::Member { range, .. } => range.as_deref(),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct StructInitField {
    pub name: String,
    pub value: Initializer,
    pub implied: bool,
}

#[derive(Debug, Clone)]
pub enum Initializer {
    Expr(Expr),
    ArrayInit(Vec<Initializer>),
    StructInit {
        fields: Vec<StructInitField>,
        implied: bool,
    },
}

#[derive(Debug, Clone)]
pub enum CaseLabel {
    Single(String),
    Range(String, String),
    Name {
        name: String,
        qualifier: Option<String>,
        pos: SourcePos,
    },
}

#[derive(Debug, Clone)]
pub struct IfBranch {
    pub cond: Expr,
    pub body: Vec<Stmt>,
}

#[derive(Debug, Clone)]
pub struct CaseArm {
    pub labels: Vec<CaseLabel>,
    pub body: Vec<Stmt>,
}

#[derive(Debug, Clone)]
pub enum Stmt {
    Assign {
        target: Expr,
        value: Expr,
        anonymous_array_copy: bool,
        pos: SourcePos,
    },
    FbCall {
        target: Expr,
        args: Vec<FbArg>,
        pos: SourcePos,
    },
    Invoke {
        call: Expr,
        pos: SourcePos,
    },
    Assert {
        cond: Expr,
        pos: SourcePos,
    },
    If {
        branches: Vec<IfBranch>,
        else_body: Option<Vec<Stmt>>,
        pos: SourcePos,
    },
    Case {
        selector: Expr,
        cases: Vec<CaseArm>,
        else_body: Option<Vec<Stmt>>,
        pos: SourcePos,
    },
    For {
        var_name: String,
        v_global: bool,
        from: Expr,
        to: Expr,
        by: Option<Expr>,
        body: Vec<Stmt>,
        pos: SourcePos,
        var_pos: SourcePos,
    },
    While {
        cond: Expr,
        body: Vec<Stmt>,
        pos: SourcePos,
    },
    Repeat {
        body: Vec<Stmt>,
        cond: Expr,
        pos: SourcePos,
    },
    Exit {
        pos: SourcePos,
    },
    Continue {
        pos: SourcePos,
    },
    Return {
        pos: SourcePos,
    },
}

#[derive(Debug, Clone)]
pub struct Decl {
    pub name: String,
    pub ty: DataType,
    pub section: String,
    pub init: Option<Expr>,
    pub array_init: Option<Vec<Initializer>>,
    pub struct_init: Option<Initializer>,
    pub constant: bool,
    pub retain: bool,
    pub non_retain: bool,
    pub persistent: bool,
    pub max_len: Option<u32>,
    pub location: Option<String>,
    pub linked: Option<String>,
    pub edge: Option<char>, // 'R' | 'F'
    pub hidden: bool,
    pub class_field: Option<(String, String)>, // (owner, access)
    pub range: Option<SubrangeDef>,
    pub initial_type_name: Option<String>,
    pub block: Option<usize>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct StructField {
    pub name: String,
    pub ty: DataType,
    pub max_len: Option<u32>,
    pub init: Option<Initializer>,
    pub linked: Option<String>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct StructDef {
    pub name: String,
    pub fields: Vec<StructField>,
    pub library: bool,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct EnumMember {
    pub name: String,
    pub value: i64,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct EnumDef {
    pub name: String,
    pub members: Vec<EnumMember>,
    pub init: Option<Initializer>,
    pub inline: bool,
    pub library: bool,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct SubrangeDef {
    pub name: String,
    pub base: String,
    pub lo: String,
    pub hi: String,
    pub init: Option<Initializer>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct AliasDef {
    pub name: String,
    pub ty: DataType,
    pub max_len: Option<u32>,
    pub init: Option<Initializer>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct MethodDef {
    pub name: String,
    pub ret: Option<DataType>,
    pub ret_max_len: Option<u32>,
    pub decls: Vec<Decl>,
    pub body: Vec<Stmt>,
    pub property: Option<&'static str>, // "get" | "set"
    pub access: Option<String>,
    pub is_abstract: bool,
    pub is_final: bool,
    pub is_override: bool,
    pub bodyless: bool,
    pub start: usize,
    pub end: usize,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct NamedRef {
    pub name: String,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct FbDef {
    pub name: String,
    pub is_class: bool,
    pub decls: Vec<Decl>,
    pub body: Vec<Stmt>,
    pub extends: Option<NamedRef>,
    pub implements: Vec<NamedRef>,
    pub methods: Vec<MethodDef>,
    pub is_abstract: bool,
    pub is_final: bool,
    pub using: Vec<String>,
    pub library: bool,
    pub body_start: usize,
    pub end: usize,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct InterfaceDef {
    pub name: String,
    pub extends: Vec<NamedRef>,
    pub methods: Vec<MethodDef>,
    pub using: Vec<String>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct GenericCallSite {
    pub offset: usize,
    pub name: String,
}

#[derive(Debug, Clone)]
pub struct GenericInstanceMeta {
    pub short_name: String,
    pub types: HashMap<String, String>,
    pub calls: Vec<GenericCallSite>,
}

#[derive(Debug, Clone)]
pub struct FuncDef {
    pub name: String,
    pub ret: DataType,
    pub ret_max_len: Option<u32>,
    pub ret_range: Option<SubrangeDef>,
    pub ret_type_name: Option<String>,
    pub decls: Vec<Decl>,
    pub body: Vec<Stmt>,
    pub using: Vec<String>,
    pub library: bool,
    pub generic: Option<GenericInstanceMeta>,
    pub body_start: usize,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct ProgramDef {
    pub name: String,
    pub decls: Vec<Decl>,
    pub body: Vec<Stmt>,
    pub using: Vec<String>,
    pub body_start: usize,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct ResourceDef {
    pub name: String,
    pub on: String,
    pub global_names: Vec<String>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct TaskArg {
    pub name: String,
    pub value: Expr,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct TaskDef {
    pub name: String,
    pub resource: Option<String>,
    pub args: Vec<TaskArg>,
    pub period_ms: Option<f64>,
    pub priority: Option<u32>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct ProgramConnection {
    pub name: String,
    pub out: bool,
    pub inout: bool,
    pub path: Option<String>,
    pub value: Expr,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct BlockTask {
    pub name: String,
    pub task: String,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct ProgramInstanceDef {
    pub name: String,
    pub resource: Option<String>,
    pub task: Option<String>,
    pub ty: Option<String>,
    pub retain: bool,
    pub connections: Vec<ProgramConnection>,
    pub block_tasks: Vec<BlockTask>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct AccessEntry {
    pub alias: String,
    pub path: String,
    pub ty: DataType,
    pub max_len: Option<u32>,
    pub write: bool,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct ConfigInitEntry {
    pub path: String,
    pub ty: DataType,
    pub max_len: Option<u32>,
    pub location: Option<String>,
    pub init: Option<Initializer>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct ConfigurationDef {
    pub name: String,
    pub resources: Vec<ResourceDef>,
    pub tasks: Vec<TaskDef>,
    pub programs: Vec<ProgramInstanceDef>,
    pub access: Vec<AccessEntry>,
    pub initials: Vec<ConfigInitEntry>,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct DiagramSpan {
    pub kind: &'static str, // "ladder" | "sfc" | "fbd"
    pub pou: String,
    pub whole: bool,
    pub start: usize,
    pub end: usize,
    pub decl_end: usize,
}

#[derive(Debug, Clone)]
pub struct GenericTemplateMeta {
    pub name: String,
    pub pos: SourcePos,
}

#[derive(Debug, Clone)]
pub struct Ast {
    pub type_defs: Vec<StructDef>,
    pub enum_defs: Vec<EnumDef>,
    pub subrange_defs: Vec<SubrangeDef>,
    pub alias_defs: Vec<AliasDef>,
    pub fb_defs: Vec<FbDef>,
    pub interface_defs: Vec<InterfaceDef>,
    pub func_defs: Vec<FuncDef>,
    pub globals: Vec<Decl>,
    pub program_defs: Vec<ProgramDef>,
    pub configuration: Option<ConfigurationDef>,
    pub decls: Vec<Decl>,
    pub body: Vec<Stmt>,
    pub body_start: usize,
    pub diagrams: Vec<DiagramSpan>,
    pub uses_bits: bool,
    pub has_namespaces: bool,
    pub capacities: Vec<(usize, usize, Expr)>,
    pub generic_templates: Vec<GenericTemplateMeta>,
    pub generic_calls: Vec<GenericCallSite>,
}

impl Ast {
    pub fn controller_tags(&self) -> Vec<&Decl> {
        if self.configuration.is_some() {
            self.decls
                .iter()
                .filter(|d| d.section != "VAR_EXTERNAL")
                .collect()
        } else {
            Vec::new()
        }
    }
}

pub fn func_params(def: &FuncDef) -> Vec<&Decl> {
    def.decls
        .iter()
        .filter(|d| matches!(d.section.as_str(), "VAR_INPUT" | "VAR_IN_OUT" | "VAR_OUTPUT"))
        .collect()
}

// ---------------------------------------------------------------------------
// Expression / statement visitors
// ---------------------------------------------------------------------------

pub fn visit_expr_mut(e: &mut Expr, f: &mut dyn FnMut(&mut Expr)) {
    f(e);
    match e {
        Expr::Member { obj, .. }
        | Expr::Bit { obj, .. }
        | Expr::Unary { expr: obj, .. }
        | Expr::IsRef { obj, .. } => visit_expr_mut(obj, f),
        Expr::Index { obj, indices, .. } => {
            visit_expr_mut(obj, f);
            for ix in indices {
                visit_expr_mut(ix, f);
            }
        }
        Expr::Binary { left, right, .. } => {
            visit_expr_mut(left, f);
            visit_expr_mut(right, f);
        }
        Expr::Call { args, .. } => {
            for a in args {
                visit_expr_mut(a, f);
            }
        }
        Expr::MCall { obj, args, .. } => {
            visit_expr_mut(obj, f);
            for a in args {
                visit_expr_mut(&mut a.value, f);
            }
        }
        _ => {}
    }
}

pub fn visit_init_mut(init: &mut Initializer, f: &mut dyn FnMut(&mut Expr)) {
    match init {
        Initializer::Expr(e) => visit_expr_mut(e, f),
        Initializer::ArrayInit(items) => {
            for item in items {
                visit_init_mut(item, f);
            }
        }
        Initializer::StructInit { fields, .. } => {
            for fld in fields {
                visit_init_mut(&mut fld.value, f);
            }
        }
    }
}

pub fn visit_stmts_mut(
    stmts: &mut [Stmt],
    on_expr: &mut dyn FnMut(&mut Expr),
    on_label: &mut dyn FnMut(&mut CaseLabel),
    on_for: &mut dyn FnMut(&mut String, SourcePos),
) {
    for s in stmts {
        match s {
            Stmt::Assign { target, value, .. } => {
                visit_expr_mut(target, on_expr);
                visit_expr_mut(value, on_expr);
            }
            Stmt::FbCall { target, args, .. } => {
                visit_expr_mut(target, on_expr);
                for a in args {
                    visit_expr_mut(&mut a.value, on_expr);
                }
            }
            Stmt::Invoke { call, .. } => visit_expr_mut(call, on_expr),
            Stmt::Assert { cond, .. } => visit_expr_mut(cond, on_expr),
            Stmt::If {
                branches,
                else_body,
                ..
            } => {
                for b in branches {
                    visit_expr_mut(&mut b.cond, on_expr);
                    visit_stmts_mut(&mut b.body, on_expr, on_label, on_for);
                }
                if let Some(eb) = else_body {
                    visit_stmts_mut(eb, on_expr, on_label, on_for);
                }
            }
            Stmt::Case {
                selector,
                cases,
                else_body,
                ..
            } => {
                visit_expr_mut(selector, on_expr);
                for c in cases {
                    for l in &mut c.labels {
                        on_label(l);
                    }
                    visit_stmts_mut(&mut c.body, on_expr, on_label, on_for);
                }
                if let Some(eb) = else_body {
                    visit_stmts_mut(eb, on_expr, on_label, on_for);
                }
            }
            Stmt::For {
                var_name,
                from,
                to,
                by,
                body,
                var_pos,
                ..
            } => {
                on_for(var_name, *var_pos);
                visit_expr_mut(from, on_expr);
                visit_expr_mut(to, on_expr);
                if let Some(b) = by {
                    visit_expr_mut(b, on_expr);
                }
                visit_stmts_mut(body, on_expr, on_label, on_for);
            }
            Stmt::While { cond, body, .. } => {
                visit_expr_mut(cond, on_expr);
                visit_stmts_mut(body, on_expr, on_label, on_for);
            }
            Stmt::Repeat { body, cond, .. } => {
                visit_stmts_mut(body, on_expr, on_label, on_for);
                visit_expr_mut(cond, on_expr);
            }
            Stmt::Exit { .. } | Stmt::Continue { .. } | Stmt::Return { .. } => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Namespace binding (exact port of src/plc/namespaces.ts)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct NsScope {
    path: String,
    uses: Vec<NamedRef>,
    parent: Option<usize>,
}

fn ns_join(path: &str, name: &str) -> String {
    if path.is_empty() {
        name.to_owned()
    } else {
        format!("{path}.{name}")
    }
}

fn ns_prefixes(path: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = path;
    while !cur.is_empty() {
        out.push(cur.to_owned());
        cur = match cur.rfind('.') {
            Some(dot) => &cur[..dot],
            None => "",
        };
    }
    out.push(String::new());
    out
}

fn dotted_expr(e: &Expr, locals: &HashSet<String>) -> Option<String> {
    match e {
        Expr::Var {
            name,
            qualifier: None,
            ref_count: 0,
            ..
        } if !locals.contains(&ident_key(name)) => Some(name.clone()),
        Expr::Member {
            obj,
            field,
            ref_count: 0,
            ..
        } => dotted_expr(obj, locals).map(|b| ns_join(&b, field)),
        _ => None,
    }
}

struct Namespaces {
    scopes: Vec<NsScope>,
    current: usize,
    paths: HashMap<String, String>,
    symbols: HashMap<String, String>,
    members: HashMap<String, String>,
    functions: HashSet<String>,
    enums: HashSet<String>,
    /// Owner scope index by (kind, index-in-vec)
    struct_owners: Vec<usize>,
    enum_owners: Vec<usize>,
    subrange_owners: Vec<usize>,
    alias_owners: Vec<usize>,
    fb_owners: Vec<usize>,
    iface_owners: Vec<usize>,
    func_owners: Vec<usize>,
    prog_owners: Vec<usize>,
}

impl Namespaces {
    fn new() -> Self {
        Self {
            scopes: vec![NsScope {
                path: String::new(),
                uses: Vec::new(),
                parent: None,
            }],
            current: 0,
            paths: HashMap::new(),
            symbols: HashMap::new(),
            members: HashMap::new(),
            functions: HashSet::new(),
            enums: HashSet::new(),
            struct_owners: Vec::new(),
            enum_owners: Vec::new(),
            subrange_owners: Vec::new(),
            alias_owners: Vec::new(),
            fb_owners: Vec::new(),
            iface_owners: Vec::new(),
            func_owners: Vec::new(),
            prog_owners: Vec::new(),
        }
    }

    fn path(&self) -> &str {
        &self.scopes[self.current].path
    }

    fn enter(&mut self, name: &str) {
        let path = ns_join(self.path(), name);
        for part in ns_prefixes(&path) {
            if !part.is_empty() {
                self.paths.insert(ident_key(&part), part);
            }
        }
        let parent = self.current;
        self.scopes.push(NsScope {
            path,
            uses: Vec::new(),
            parent: Some(parent),
        });
        self.current = self.scopes.len() - 1;
    }

    fn leave(&mut self) {
        if let Some(p) = self.scopes[self.current].parent {
            self.current = p;
        }
    }

    fn use_ns(&mut self, names: Vec<NamedRef>) {
        self.scopes[self.current].uses.extend(names);
    }

    fn declare(&mut self, local_name: &str, uses: &[NamedRef]) -> (String, usize) {
        let owner = if !uses.is_empty() {
            let path = self.path().to_owned();
            let parent = self.current;
            self.scopes.push(NsScope {
                path,
                uses: uses.to_vec(),
                parent: Some(parent),
            });
            self.scopes.len() - 1
        } else {
            self.current
        };
        let full = ns_join(self.path(), local_name);
        self.symbols.insert(ident_key(&full), full.clone());
        (full, owner)
    }

    fn using_path(&self, path: &str, u: &NamedRef) -> Result<String, String> {
        for prefix in ns_prefixes(path) {
            let candidate = ns_join(&prefix, &u.name);
            if let Some(target) = self.paths.get(&ident_key(&candidate)) {
                return Ok(target.clone());
            }
        }
        Err(format!("unknown namespace '{}' in USING", u.name))
    }

    fn resolve(
        &self,
        scope_id: usize,
        name: &str,
        table: &HashMap<String, String>,
    ) -> Result<Option<String>, String> {
        let mut cur = Some(scope_id);
        while let Some(cid) = cur {
            let ctx = &self.scopes[cid];
            if let Some(own) = table.get(&ident_key(&ns_join(&ctx.path, name))) {
                return Ok(Some(own.clone()));
            }
            let mut found: Option<String> = None;
            for u in &ctx.uses {
                if let Some(imported) = table.get(&ident_key(&ns_join(&u.name, name))) {
                    if let Some(prev) = &found
                        && prev != imported
                    {
                        return Err(format!(
                            "ambiguous name '{name}' from USING: qualify it as '{prev}' or '{imported}'"
                        ));
                    }
                    found = Some(imported.clone());
                }
            }
            if found.is_some() {
                return Ok(found);
            }
            if let Some(pid) = ctx.parent
                && self.scopes[pid].path != ctx.path
            {
                let parent_path = &self.scopes[pid].path;
                for p in ns_prefixes(&ctx.path) {
                    if p == *parent_path {
                        break;
                    }
                    if p == ctx.path {
                        continue;
                    }
                    if let Some(full) = table.get(&ident_key(&ns_join(&p, name))) {
                        return Ok(Some(full.clone()));
                    }
                }
            }
            cur = ctx.parent;
        }
        Ok(None)
    }

    fn bind_type(&self, ctx: usize, t: &mut DataType) -> Result<(), String> {
        match t {
            DataType::Array(a) => self.bind_type(ctx, &mut a.elem),
            DataType::Ref { target, .. } => self.bind_type(ctx, target),
            DataType::Struct(s) => {
                if let Some(r) = self.resolve(ctx, s, &self.symbols)? {
                    *s = r;
                }
                Ok(())
            }
            DataType::UserFb(f) => {
                if let Some(r) = self.resolve(ctx, f, &self.symbols)? {
                    *f = r;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn bind_expressions(
        &self,
        ctx: usize,
        locals: &HashSet<String>,
        body: &mut [Stmt],
        inits: &mut [&mut Initializer],
        methods: &HashSet<String>,
        result: Option<&str>,
    ) -> Result<(), String> {
        let short = result.map(|r| ident_key(r.rsplit('.').next().unwrap_or(r)));
        let err: std::cell::RefCell<Option<String>> = std::cell::RefCell::new(None);

        let mut handle_expr = |e: &mut Expr| {
            if err.borrow().is_some() {
                return;
            }
            match e {
                Expr::Var {
                    name, qualifier, ..
                } => {
                    if let (Some(res), Some(sh)) = (result, &short)
                        && qualifier.is_none()
                        && ident_key(name) == *sh
                    {
                        *name = res.to_owned();
                        return;
                    }
                    if let Some(q) = qualifier {
                        match self.resolve(ctx, q, &self.symbols) {
                            Ok(Some(r)) => *q = r,
                            Ok(None) => {}
                            Err(msg) => *err.borrow_mut() = Some(msg),
                        }
                    } else if !locals.contains(&ident_key(name)) {
                        match self.resolve(ctx, name, &self.members) {
                            Ok(Some(r)) => *qualifier = Some(r),
                            Ok(None) => {}
                            Err(msg) => *err.borrow_mut() = Some(msg),
                        }
                    }
                }
                Expr::Call { name, .. } => {
                    if !methods.contains(&ident_key(name)) {
                        match self.resolve(ctx, name, &self.symbols) {
                            Ok(Some(r)) if self.functions.contains(&ident_key(&r)) => *name = r,
                            Ok(_) => {}
                            Err(msg) => *err.borrow_mut() = Some(msg),
                        }
                    }
                }
                Expr::Member { obj, field, pos, .. } => {
                    if let Some(prefix) = dotted_expr(obj, locals) {
                        match self.resolve(ctx, &prefix, &self.symbols) {
                            Ok(Some(ty)) if self.enums.contains(&ident_key(&ty)) => {
                                let fld = field.clone();
                                let p = *pos;
                                *e = Expr::Var {
                                    name: fld,
                                    qualifier: Some(ty),
                                    ref_count: 0,
                                    global: false,
                                    const_value: false,
                                    direct: false,
                                    max_len: None,
                                    range: None,
                                    enum_name: None,
                                    t: None,
                                    pos: p,
                                };
                            }
                            Ok(_) => {}
                            Err(msg) => *err.borrow_mut() = Some(msg),
                        }
                    }
                }
                Expr::MCall {
                    obj,
                    method,
                    args,
                    pos,
                    ..
                } => {
                    if let Some(prefix) = dotted_expr(obj, locals) {
                        let full = ns_join(&prefix, method);
                        match self.resolve(ctx, &full, &self.symbols) {
                            Ok(Some(name)) if self.functions.contains(&ident_key(&name)) => {
                                let outputs: Vec<usize> = args
                                    .iter()
                                    .enumerate()
                                    .filter_map(|(i, a)| a.out.then_some(i))
                                    .collect();
                                let formal = !args.is_empty() && !args[0].positional;
                                let names = formal.then(|| {
                                    args.iter().map(|a| a.name.clone()).collect::<Vec<_>>()
                                });
                                let expr_args: Vec<Expr> =
                                    args.iter().map(|a| a.value.clone()).collect();
                                let p = *pos;
                                *e = Expr::Call {
                                    name,
                                    args: expr_args,
                                    names,
                                    outputs: (!outputs.is_empty()).then_some(outputs),
                                    slots: None,
                                    reordered: false,
                                    max_len: None,
                                    t: None,
                                    pos: p,
                                };
                            }
                            Ok(_) => {}
                            Err(msg) => *err.borrow_mut() = Some(msg),
                        }
                    }
                }
                _ => {}
            }
        };

        let mut handle_label = |l: &mut CaseLabel| {
            if err.borrow().is_some() {
                return;
            }
            if let CaseLabel::Name {
                name, qualifier, ..
            } = l
            {
                if let Some(q) = qualifier {
                    match self.resolve(ctx, q, &self.symbols) {
                        Ok(Some(r)) => *q = r,
                        Ok(None) => {}
                        Err(msg) => *err.borrow_mut() = Some(msg),
                    }
                } else if !locals.contains(&ident_key(name)) {
                    match self.resolve(ctx, name, &self.members) {
                        Ok(Some(r)) => *qualifier = Some(r),
                        Ok(None) => {}
                        Err(msg) => *err.borrow_mut() = Some(msg),
                    }
                }
            }
        };

        let mut handle_for = |var_name: &mut String, _pos: SourcePos| {
            if let (Some(res), Some(sh)) = (result, &short)
                && ident_key(var_name) == *sh
            {
                *var_name = res.to_owned();
            }
        };

        visit_stmts_mut(body, &mut handle_expr, &mut handle_label, &mut handle_for);
        for init in inits {
            visit_init_mut(init, &mut handle_expr);
        }
        if let Some(msg) = err.into_inner() {
            return Err(msg);
        }
        Ok(())
    }

    fn bind(&mut self, ast: &mut Ast) -> Result<(), String> {
        // Resolve every USING path against known namespace paths.
        let resolved_uses: Vec<Vec<NamedRef>> = self
            .scopes
            .iter()
            .map(|sc| {
                sc.uses
                    .iter()
                    .map(|u| {
                        Ok(NamedRef {
                            name: self.using_path(&sc.path, u)?,
                            pos: u.pos,
                        })
                    })
                    .collect::<Result<Vec<_>, String>>()
            })
            .collect::<Result<Vec<_>, String>>()?;
        for (sc, uses) in self.scopes.iter_mut().zip(resolved_uses) {
            sc.uses = uses;
        }

        for f in &ast.func_defs {
            self.functions.insert(ident_key(&f.name));
        }
        for (idx, e) in ast.enum_defs.iter().enumerate() {
            self.enums.insert(ident_key(&e.name));
            let owner = self.enum_owners.get(idx).copied().unwrap_or(0);
            let path = &self.scopes[owner].path;
            if path.is_empty() {
                continue;
            }
            for m in &e.members {
                let k = ident_key(&ns_join(path, &m.name));
                if self.members.contains_key(&k) {
                    return Err(format!(
                        "enumeration member '{}' is already declared in '{path}'",
                        m.name
                    ));
                }
                self.members.insert(k, e.name.clone());
            }
        }

        let mut globals: HashSet<String> = ast.globals.iter().map(|d| ident_key(&d.name)).collect();
        if ast.configuration.is_some() {
            for d in &ast.decls {
                globals.insert(ident_key(&d.name));
            }
        }

        let empty_methods = HashSet::new();
        for (idx, a) in ast.alias_defs.iter_mut().enumerate() {
            let ctx = self.alias_owners.get(idx).copied().unwrap_or(0);
            self.bind_type(ctx, &mut a.ty)?;
            if let Some(init) = a.init.as_mut() {
                self.bind_expressions(ctx, &globals, &mut [], &mut [init], &empty_methods, None)?;
            }
        }
        for (idx, e) in ast.enum_defs.iter_mut().enumerate() {
            let ctx = self.enum_owners.get(idx).copied().unwrap_or(0);
            if let Some(init) = e.init.as_mut() {
                self.bind_expressions(ctx, &globals, &mut [], &mut [init], &empty_methods, None)?;
            }
        }
        for (idx, r) in ast.subrange_defs.iter_mut().enumerate() {
            let ctx = self.subrange_owners.get(idx).copied().unwrap_or(0);
            if let Some(init) = r.init.as_mut() {
                self.bind_expressions(ctx, &globals, &mut [], &mut [init], &empty_methods, None)?;
            }
        }
        for (idx, s) in ast.type_defs.iter_mut().enumerate() {
            let ctx = self.struct_owners.get(idx).copied().unwrap_or(0);
            for fld in &mut s.fields {
                self.bind_type(ctx, &mut fld.ty)?;
                if let Some(init) = fld.init.as_mut() {
                    self.bind_expressions(ctx, &globals, &mut [], &mut [init], &empty_methods, None)?;
                }
            }
        }
        for (idx, fb) in ast.fb_defs.iter_mut().enumerate() {
            let ctx = self.fb_owners.get(idx).copied().unwrap_or(0);
            if let Some(ext) = fb.extends.as_mut()
                && let Some(r) = self.resolve(ctx, &ext.name, &self.symbols)?
            {
                ext.name = r;
            }
            for imp in &mut fb.implements {
                if let Some(r) = self.resolve(ctx, &imp.name, &self.symbols)? {
                    imp.name = r;
                }
            }
            for d in &mut fb.decls {
                if let Some((owner, _)) = d.class_field.as_mut() {
                    *owner = fb.name.clone();
                }
            }
        }
        for (idx, iface) in ast.interface_defs.iter_mut().enumerate() {
            let ctx = self.iface_owners.get(idx).copied().unwrap_or(0);
            for ext in &mut iface.extends {
                if let Some(r) = self.resolve(ctx, &ext.name, &self.symbols)? {
                    ext.name = r;
                }
            }
        }

        // Snapshot FB inheritance chains for local/method sets.
        let fb_meta: HashMap<String, (Option<String>, Vec<String>, Vec<String>)> = ast
            .fb_defs
            .iter()
            .map(|fb| {
                (
                    ident_key(&fb.name),
                    (
                        fb.extends.as_ref().map(|e| ident_key(&e.name)),
                        fb.decls.iter().map(|d| ident_key(&d.name)).collect(),
                        fb.methods.iter().map(|m| ident_key(&m.name)).collect(),
                    ),
                )
            })
            .collect();

        let inherited = |cls_key: Option<&str>| -> (HashSet<String>, HashSet<String>) {
            let mut locals = globals.clone();
            let mut methods = HashSet::new();
            let mut cur = cls_key.map(str::to_owned);
            let mut seen = HashSet::new();
            while let Some(k) = cur {
                if !seen.insert(k.clone()) {
                    break;
                }
                if let Some((ext, decls, meths)) = fb_meta.get(&k) {
                    for d in decls {
                        locals.insert(d.clone());
                    }
                    for m in meths {
                        methods.insert(m.clone());
                    }
                    cur = ext.clone();
                } else {
                    break;
                }
            }
            (locals, methods)
        };

        let bind_body = |this: &Self,
                         ctx: usize,
                         decls: &mut [Decl],
                         stmts: &mut [Stmt],
                         result: Option<&str>,
                         cls_key: Option<&str>|
         -> Result<(), String> {
            let (mut locals, methods) = inherited(cls_key);
            for d in decls.iter_mut() {
                locals.insert(ident_key(&d.name));
                this.bind_type(ctx, &mut d.ty)?;
                if let Some(e) = d.init.as_mut() {
                    let mut tmp = Initializer::Expr(e.clone());
                    this.bind_expressions(ctx, &locals, &mut [], &mut [&mut tmp], &methods, result)?;
                    if let Initializer::Expr(updated) = tmp {
                        *e = updated;
                    }
                }
                if let Some(si) = d.struct_init.as_mut() {
                    this.bind_expressions(ctx, &locals, &mut [], &mut [si], &methods, result)?;
                }
                if let Some(ai) = d.array_init.as_mut() {
                    for item in ai.iter_mut() {
                        this.bind_expressions(ctx, &locals, &mut [], &mut [item], &methods, result)?;
                    }
                }
            }
            this.bind_expressions(ctx, &locals, stmts, &mut [], &methods, result)
        };

        for (idx, iface) in ast.interface_defs.iter_mut().enumerate() {
            let ctx = self.iface_owners.get(idx).copied().unwrap_or(0);
            for m in &mut iface.methods {
                if let Some(ret) = m.ret.as_mut() {
                    self.bind_type(ctx, ret)?;
                }
                let mname = m.name.clone();
                bind_body(self, ctx, &mut m.decls, &mut m.body, Some(&mname), None)?;
            }
        }
        for (idx, fb) in ast.fb_defs.iter_mut().enumerate() {
            let ctx = self.fb_owners.get(idx).copied().unwrap_or(0);
            let cls_key = ident_key(&fb.name);
            for m in &mut fb.methods {
                if let Some(ret) = m.ret.as_mut() {
                    self.bind_type(ctx, ret)?;
                }
                let mname = m.name.clone();
                bind_body(self, ctx, &mut m.decls, &mut m.body, Some(&mname), Some(&cls_key))?;
            }
            bind_body(self, ctx, &mut fb.decls, &mut fb.body, None, Some(&cls_key))?;
        }
        for (idx, f) in ast.func_defs.iter_mut().enumerate() {
            let ctx = self.func_owners.get(idx).copied().unwrap_or(0);
            self.bind_type(ctx, &mut f.ret)?;
            let fname = f.name.clone();
            bind_body(self, ctx, &mut f.decls, &mut f.body, Some(&fname), None)?;
        }
        for (idx, p) in ast.program_defs.iter_mut().enumerate() {
            let ctx = self.prog_owners.get(idx).copied().unwrap_or(0);
            bind_body(self, ctx, &mut p.decls, &mut p.body, None, None)?;
        }
        bind_body(self, 0, &mut ast.globals, &mut [], None, None)?;
        bind_body(self, 0, &mut ast.decls, &mut ast.body, None, None)?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Recursive-descent ExportParser
// ---------------------------------------------------------------------------

struct ExportParser<'a> {
    units: &'a [u16],
    toks: &'a [ExpTok],
    p: usize,
    blocks: usize,
    inline_enums: Vec<EnumDef>,
    inline_count: usize,
    uses_bits: bool,
    capacities: Vec<(usize, usize, Expr)>,
    diagrams: Vec<DiagramSpan>,
    decl_end: usize,
    plain: usize,
    ns: Option<Namespaces>,
}

impl<'a> ExportParser<'a> {
    fn peek(&self, d: usize) -> &'a ExpTok {
        self.toks
            .get(self.p + d)
            .unwrap_or_else(|| self.toks.last().unwrap())
    }

    fn next(&mut self) -> &'a ExpTok {
        let t = self.peek(0);
        if self.p + 1 < self.toks.len() {
            self.p += 1;
        }
        t
    }

    fn is_kw(&self, kw: &str) -> bool {
        self.peek(0).kind == TokKind::Kw && self.peek(0).value == kw
    }

    fn is_op(&self, op: &str) -> bool {
        self.peek(0).kind == TokKind::Op && self.peek(0).value == op
    }

    fn is_op_at(&self, d: usize, op: &str) -> bool {
        self.peek(d).kind == TokKind::Op && self.peek(d).value == op
    }

    fn is_word(&self, word: &str) -> bool {
        let t = self.peek(0);
        t.kind == TokKind::Ident && t.qualifier.is_none() && t.value.eq_ignore_ascii_case(word)
    }

    fn starts_decl(&self, word: &str) -> bool {
        self.is_word(word) && self.peek(1).kind == TokKind::Ident
    }

    fn eat_kw(&mut self, kw: &str) -> Result<&'a ExpTok, String> {
        if self.is_kw(kw) {
            Ok(self.next())
        } else {
            Err(format!("expected {kw}, got '{}'", self.peek(0).value))
        }
    }

    fn eat_op(&mut self, op: &str) -> Result<&'a ExpTok, String> {
        if self.is_op(op) {
            Ok(self.next())
        } else {
            Err(format!("expected '{op}', got '{}'", self.peek(0).value))
        }
    }

    fn eat_word(&mut self, word: &str) -> Result<&'a ExpTok, String> {
        if self.is_word(word) {
            Ok(self.next())
        } else {
            Err(format!("expected {word}, got '{}'", self.peek(0).value))
        }
    }

    fn ident(&mut self, what: &str) -> Result<&'a ExpTok, String> {
        if self.peek(0).kind == TokKind::Ident {
            Ok(self.next())
        } else {
            Err(format!("expected {what}, got '{}'", self.peek(0).value))
        }
    }

    fn dotted_name(&mut self) -> Result<NamedRef, String> {
        let first = self.ident("a name")?;
        let mut name = first.value.clone();
        let pos = first.pos;
        while self.is_op(".") && self.peek(1).kind == TokKind::Ident {
            self.next();
            name.push('.');
            name.push_str(&self.next().value);
        }
        Ok(NamedRef { name, pos })
    }

    fn type_name_tok(&mut self) -> Result<NamedRef, String> {
        if self.ns.is_some() {
            self.dotted_name()
        } else {
            // Without declared namespaces, strip external library qualifiers (`JsonLib.Parser` -> `Parser`).
            let mut t = self.ident("a type name")?;
            while self.is_op(".") && self.peek(1).kind == TokKind::Ident {
                self.next();
                t = self.next();
            }
            Ok(NamedRef {
                name: t.value.clone(),
                pos: t.pos,
            })
        }
    }

    fn name_list(&mut self, what: &str) -> Result<Vec<NamedRef>, String> {
        let mut out = Vec::new();
        loop {
            if self.peek(0).kind != TokKind::Ident {
                return Err(format!("expected {what}"));
            }
            out.push(self.type_name_tok()?);
            if !self.is_op(",") {
                break;
            }
            self.next();
        }
        Ok(out)
    }

    fn using_clauses(&mut self) -> Result<Vec<NamedRef>, String> {
        let mut uses = Vec::new();
        while self.starts_decl("USING") {
            self.next();
            uses.extend(self.name_list("a namespace name")?);
            self.eat_op(";")?;
        }
        Ok(uses)
    }

    fn int_literal(&mut self) -> Result<i64, String> {
        let s = self.integer_literal_str()?;
        s.parse::<i64>()
            .or_else(|_| s.parse::<f64>().map(|v| v as i64))
            .map_err(|_| format!("invalid integer literal '{s}'"))
    }

    fn integer_literal_str(&mut self) -> Result<String, String> {
        let neg = if self.is_op("-") {
            self.next();
            true
        } else {
            if self.is_op("+") {
                self.next();
            }
            false
        };
        let t = self.peek(0);
        if t.kind != TokKind::Num || t.real {
            return Err(format!("expected integer literal, got '{}'", t.value));
        }
        self.next();
        if let Some(big) = &t.big {
            if neg {
                if let Some(rest) = big.strip_prefix('-') {
                    Ok(rest.to_owned())
                } else if big == "0" {
                    Ok("0".to_owned())
                } else {
                    Ok(format!("-{big}"))
                }
            } else {
                Ok(big.clone())
            }
        } else {
            let n = t.num as i64;
            Ok(format!("{}", if neg { -n } else { n }))
        }
    }

    fn string_len(&mut self, scalar_upper: &str) -> Result<Option<u32>, String> {
        if is_char_scalar(scalar_upper) {
            return Ok(None);
        }
        if !self.is_op("[") && !self.is_op("(") {
            return Ok(None);
        }
        let open_tok = self.next();
        let close = if open_tok.value == "[" { "]" } else { ")" };
        let start = open_tok.pos.offset;
        if self.peek(0).kind == TokKind::Num
            && !self.peek(0).real
            && self.is_op_at(1, close)
        {
            let n = self.next().num as u32;
            self.eat_op(close)?;
            return Ok(Some(n));
        }
        let expr = self.expr()?;
        let close_tok = self.eat_op(close)?;
        self.capacities.push((start, close_tok.end, expr));
        Ok(Some(DEFAULT_STRING_LEN))
    }

    fn array_type(&mut self) -> Result<DataType, String> {
        self.eat_kw("ARRAY")?;
        self.eat_op("[")?;
        let mut dims = Vec::new();
        let mut variable = false;
        loop {
            if self.is_op("*") {
                self.next();
                variable = true;
                dims.push(ArrayDim {
                    lo: 0,
                    hi: 0,
                    lo_expr: None,
                    hi_expr: None,
                });
            } else {
                let lo_e = self.add_expr()?;
                self.eat_op("..")?;
                let hi_e = self.add_expr()?;
                let (lo, lo_expr) = match &lo_e {
                    Expr::Num { value, real: false, .. } => (*value as i64, None),
                    Expr::Unary { op, expr, .. } if op == "NEG" => match expr.as_ref() {
                        Expr::Num { value, real: false, .. } => (-(*value as i64), None),
                        _ => (0, Some(lo_e)),
                    },
                    _ => (0, Some(lo_e)),
                };
                let (hi, hi_expr) = match &hi_e {
                    Expr::Num { value, real: false, .. } => (*value as i64, None),
                    Expr::Unary { op, expr, .. } if op == "NEG" => match expr.as_ref() {
                        Expr::Num { value, real: false, .. } => (-(*value as i64), None),
                        _ => (0, Some(hi_e)),
                    },
                    _ => (0, Some(hi_e)),
                };
                dims.push(ArrayDim {
                    lo,
                    hi,
                    lo_expr,
                    hi_expr,
                });
            }
            if !self.is_op(",") {
                break;
            }
            self.next();
        }
        self.eat_op("]")?;
        self.eat_kw("OF")?;
        let (elem, elem_max_len) = self.data_type()?;
        Ok(DataType::Array(ArrayType {
            dims,
            elem: Box::new(elem),
            elem_max_len,
            elem_type_name: None,
            named: None,
            variable,
        }))
    }

    fn data_type(&mut self) -> Result<(DataType, Option<u32>), String> {
        if self.is_kw("ARRAY") {
            return Ok((self.array_type()?, None));
        }
        if self.is_word("REF_TO") {
            self.next();
            let (inner, max_len) = self.data_type()?;
            return Ok((
                DataType::Ref {
                    target: Box::new(inner),
                    max_len,
                },
                None,
            ));
        }
        if self.is_op("(") {
            let pos = self.peek(0).pos;
            let members = self.enum_members()?;
            if self.peek(0).kind == TokKind::Kw && is_scalar_name(&self.peek(0).value) {
                self.next();
            }
            self.inline_count += 1;
            let name = format!("__inline_enum_{}", self.inline_count);
            self.inline_enums.push(EnumDef {
                name: name.clone(),
                members,
                init: None,
                inline: true,
                library: false,
                pos,
            });
            return Ok((DataType::Enum(name), None));
        }
        let t = self.peek(0);
        if t.kind == TokKind::Kw && is_scalar_name(&t.value) {
            let scalar = self.next().value.clone();
            let max_len = if is_string_scalar(&scalar) {
                self.string_len(&scalar)?
            } else {
                None
            };
            return Ok((DataType::Scalar(scalar), max_len));
        }
        if t.kind == TokKind::Ident {
            let nr = self.type_name_tok()?;
            let up = ident_key(&nr.name);
            if !nr.name.contains('.') {
                if let Some(cal) = calendar_canonical(&up) {
                    return Ok((DataType::Scalar(cal.to_owned()), None));
                }
                if is_fb_builtin_name(&up) {
                    return Ok((DataType::Scalar(up), None));
                }
            }
            // Note: unresolved named type stored as UserFb so export_resolve resolves it.
            return Ok((DataType::UserFb(nr.name), None));
        }
        Err(format!("expected a type name, got '{}'", t.value))
    }

    fn init_value(&mut self) -> Result<Initializer, String> {
        if self.is_op("[") {
            self.next();
            let mut items = Vec::new();
            while !self.is_op("]") {
                let save = self.p;
                if self.peek(0).kind == TokKind::Num
                    && !self.peek(0).real
                    && self.is_op_at(1, "(")
                {
                    let count = self.next().num as usize;
                    self.next(); // (
                    let mut group = Vec::new();
                    while !self.is_op(")") {
                        group.push(self.init_value()?);
                        if self.is_op(",") {
                            self.next();
                        } else {
                            break;
                        }
                    }
                    self.eat_op(")")?;
                    for _ in 0..count.min(65536) {
                        items.extend(group.iter().cloned());
                    }
                } else {
                    self.p = save;
                    items.push(self.init_value()?);
                }
                if self.is_op(",") {
                    self.next();
                } else {
                    break;
                }
            }
            self.eat_op("]")?;
            return Ok(Initializer::ArrayInit(items));
        }
        if self.is_op("(") && self.peek(1).kind == TokKind::Ident && self.is_op_at(2, ":=") {
            self.next();
            let mut fields = Vec::new();
            while !self.is_op(")") {
                let fname = self.ident("a field name")?.value.clone();
                self.eat_op(":=")?;
                let value = self.init_value()?;
                fields.push(StructInitField {
                    name: fname,
                    value,
                    implied: false,
                });
                if self.is_op(",") {
                    self.next();
                } else {
                    break;
                }
            }
            self.eat_op(")")?;
            return Ok(Initializer::StructInit {
                fields,
                implied: false,
            });
        }
        Ok(Initializer::Expr(self.expr()?))
    }

    fn enum_members(&mut self) -> Result<Vec<EnumMember>, String> {
        self.eat_op("(")?;
        let mut members = Vec::new();
        let mut next_val = 0i64;
        while !self.is_op(")") {
            let m = self.ident("an enumeration member")?;
            if self.is_op(":=") {
                self.next();
                next_val = self.int_literal()?;
            }
            members.push(EnumMember {
                name: m.value.clone(),
                value: next_val,
                pos: m.pos,
            });
            next_val += 1;
            if self.is_op(",") {
                self.next();
            } else {
                break;
            }
        }
        self.eat_op(")")?;
        Ok(members)
    }

    fn type_end(&mut self) -> Result<(), String> {
        if self.is_kw("END_TYPE") {
            return Ok(());
        }
        self.eat_op(";")?;
        Ok(())
    }

    fn type_init(&mut self) -> Result<Option<Initializer>, String> {
        if self.is_op(":=") {
            self.next();
            Ok(Some(self.init_value()?))
        } else {
            Ok(None)
        }
    }

    fn type_block(
        &mut self,
    ) -> Result<(Vec<StructDef>, Vec<EnumDef>, Vec<SubrangeDef>, Vec<AliasDef>), String> {
        self.eat_kw("TYPE")?;
        let mut structs = Vec::new();
        let mut enums = Vec::new();
        let mut subranges = Vec::new();
        let mut aliases = Vec::new();
        while !self.is_kw("END_TYPE") && self.peek(0).kind != TokKind::Eof {
            let name_tok = self.ident("a type name")?;
            let name = name_tok.value.clone();
            let pos = name_tok.pos;
            self.eat_op(":")?;
            let next = self.peek(0);
            let paren_after = self.is_op_at(1, "(");
            if self.is_op("(") {
                let members = self.enum_members()?;
                if self.peek(0).kind == TokKind::Kw && is_scalar_name(&self.peek(0).value) {
                    self.next();
                }
                let init = self.type_init()?;
                self.type_end()?;
                enums.push(EnumDef {
                    name,
                    members,
                    init,
                    inline: false,
                    library: false,
                    pos,
                });
            } else if self.is_kw("STRUCT") {
                self.next();
                let mut fields = Vec::new();
                while !self.is_kw("END_STRUCT") && self.peek(0).kind != TokKind::Eof {
                    let fn_tok = self.ident("a field name")?;
                    let fname = fn_tok.value.clone();
                    let fpos = fn_tok.pos;
                    let mut linked = None;
                    if self.is_word("AT") && self.peek(1).kind == TokKind::Addr {
                        self.next();
                        linked = Some(self.next().value.clone());
                    }
                    self.eat_op(":")?;
                    let (fty, fmax) = self.data_type()?;
                    let finit = if self.is_op(":=") {
                        self.next();
                        Some(self.init_value()?)
                    } else {
                        None
                    };
                    self.eat_op(";")?;
                    fields.push(StructField {
                        name: fname,
                        ty: fty,
                        max_len: fmax,
                        init: finit,
                        linked,
                        pos: fpos,
                    });
                }
                self.eat_kw("END_STRUCT")?;
                self.type_end()?;
                structs.push(StructDef {
                    name,
                    fields,
                    library: false,
                    pos,
                });
            } else if next.kind == TokKind::Kw
                && is_scalar_name(&next.value)
                && !is_string_scalar(&next.value)
                && paren_after
            {
                let base = self.next().value.clone();
                if self.peek(1).kind == TokKind::Ident {
                    // Typed enum: `INT (A, B)`
                    let members = self.enum_members()?;
                    let init = self.type_init()?;
                    self.type_end()?;
                    enums.push(EnumDef {
                        name,
                        members,
                        init,
                        inline: false,
                        library: false,
                        pos,
                    });
                } else {
                    self.eat_op("(")?;
                    let lo = self.integer_literal_str()?;
                    self.eat_op("..")?;
                    let hi = self.integer_literal_str()?;
                    self.eat_op(")")?;
                    let init = self.type_init()?;
                    self.type_end()?;
                    subranges.push(SubrangeDef {
                        name,
                        base,
                        lo,
                        hi,
                        init,
                        pos,
                    });
                }
            } else {
                let (ty, max_len) = self.data_type()?;
                let init = self.type_init()?;
                self.type_end()?;
                aliases.push(AliasDef {
                    name,
                    ty,
                    max_len,
                    init,
                    pos,
                });
            }
        }
        self.eat_kw("END_TYPE")?;
        if self.is_op(";") {
            self.next();
        }
        Ok((structs, enums, subranges, aliases))
    }

    fn section_qualifiers(&mut self) -> (bool, bool, bool, bool) {
        let mut constant = false;
        let mut retain = false;
        let mut non_retain = false;
        let mut persistent = false;
        loop {
            if self.is_kw("CONSTANT") {
                self.next();
                constant = true;
            } else if self.is_word("RETAIN") {
                self.next();
                retain = true;
            } else if self.is_word("NON_RETAIN") {
                self.next();
                non_retain = true;
            } else if self.is_word("PERSISTENT") {
                self.next();
                persistent = true;
            } else {
                break;
            }
        }
        (constant, retain, non_retain, persistent)
    }

    fn is_incomplete_addr(s: &str) -> bool {
        s.ends_with('*') && s.starts_with('%')
    }

    fn decl_line(
        &mut self,
        section: &str,
        constant: bool,
        retain: bool,
        non_retain: bool,
        persistent: bool,
        block: usize,
        class_field: Option<&(String, String)>,
    ) -> Result<Vec<Decl>, String> {
        let mut names = Vec::new();
        loop {
            let t = self.ident("a variable name")?;
            names.push((t.value.clone(), t.pos));
            if self.is_op(",") {
                self.next();
            } else {
                break;
            }
        }
        let mut location = None;
        let mut linked = None;
        if self.is_word("AT") && self.peek(1).kind == TokKind::Addr {
            self.next();
            let addr = self.next().value.clone();
            if Self::is_incomplete_addr(&addr) {
                linked = Some(addr);
            } else {
                location = Some(addr);
            }
        }
        self.eat_op(":")?;
        let (ty, max_len) = self.data_type()?;
        let mut edge = None;
        if self.is_word("R_EDGE") {
            self.next();
            edge = Some('R');
        } else if self.is_word("F_EDGE") {
            self.next();
            edge = Some('F');
        }
        let mut init = None;
        let mut array_init = None;
        let mut struct_init = None;
        if self.is_op(":=") {
            self.next();
            match self.init_value()? {
                Initializer::ArrayInit(items) => array_init = Some(items),
                si @ Initializer::StructInit { .. } => struct_init = Some(si),
                Initializer::Expr(e) => init = Some(e),
            }
        }
        self.eat_op(";")?;
        Ok(names
            .into_iter()
            .map(|(name, pos)| Decl {
                name,
                ty: ty.clone(),
                section: section.to_owned(),
                init: init.clone(),
                array_init: array_init.clone(),
                struct_init: struct_init.clone(),
                constant,
                retain,
                non_retain,
                persistent,
                max_len,
                location: location.clone(),
                linked: linked.clone(),
                edge,
                hidden: false,
                class_field: class_field.cloned(),
                range: None,
                initial_type_name: None,
                block: Some(block),
                pos,
            })
            .collect())
    }

    fn global_section(&mut self) -> Result<Vec<Decl>, String> {
        self.eat_kw("VAR_GLOBAL")?;
        let (constant, retain, non_retain, persistent) = self.section_qualifiers();
        let block = self.blocks;
        self.blocks += 1;
        let mut decls = Vec::new();
        while !self.is_kw("END_VAR") && self.peek(0).kind != TokKind::Eof {
            decls.extend(self.decl_line(
                "VAR_GLOBAL",
                constant,
                retain,
                non_retain,
                persistent,
                block,
                None,
            )?);
        }
        self.eat_kw("END_VAR")?;
        if self.is_op(";") {
            self.next();
        }
        Ok(decls)
    }

    fn var_sections(&mut self, owner: Option<&str>, is_class: bool) -> Result<Vec<Decl>, String> {
        let mut decls = Vec::new();
        while self.peek(0).kind == TokKind::Kw
            && matches!(
                self.peek(0).value.as_str(),
                "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_TEMP" | "VAR_EXTERNAL"
            )
        {
            let section = self.next().value.clone();
            let mut access: Option<String> = if is_class {
                Some("PROTECTED".to_owned())
            } else {
                None
            };
            if owner.is_some()
                && section == "VAR"
                && self.peek(1).kind == TokKind::Ident
                && ["PUBLIC", "PRIVATE", "PROTECTED", "INTERNAL"]
                    .iter()
                    .any(|w| self.is_word(w))
            {
                access = Some(self.next().value.to_ascii_uppercase());
            }
            let (constant, retain, non_retain, persistent) = self.section_qualifiers();
            let block = self.blocks;
            self.blocks += 1;
            let cf = owner.and_then(|o| access.as_ref().map(|a| (o.to_owned(), a.clone())));
            while !self.is_kw("END_VAR") && self.peek(0).kind != TokKind::Eof {
                decls.extend(self.decl_line(
                    &section,
                    constant,
                    retain,
                    non_retain,
                    persistent,
                    block,
                    cf.as_ref(),
                )?);
            }
            self.eat_kw("END_VAR")?;
            if self.is_op(";") {
                self.next();
            }
        }
        Ok(decls)
    }

    // ---- Expressions ----

    fn block_args(&mut self) -> Result<Vec<FbArg>, String> {
        self.eat_op("(")?;
        let mut args = Vec::new();
        let formal = self.is_op(")")
            || (self.peek(0).kind == TokKind::Ident
                && (self.is_op_at(1, ":=") || self.is_op_at(1, "=>")));
        while !self.is_op(")") && self.peek(0).kind != TokKind::Eof {
            let arg_tok = self.peek(0);
            if !formal {
                let pos = arg_tok.pos;
                args.push(FbArg {
                    name: String::new(),
                    value: self.expr()?,
                    out: false,
                    positional: true,
                    pos,
                });
                if self.is_op(",") {
                    self.next();
                } else {
                    break;
                }
                continue;
            }
            let name = self.ident("parameter name")?.value.clone();
            let pos = arg_tok.pos;
            if (self.is_op("=>") || self.is_op(":="))
                && (self.is_op_at(1, ",") || self.is_op_at(1, ")"))
            {
                self.next();
                if self.is_op(",") {
                    self.next();
                }
                continue;
            }
            if self.is_op("=>") {
                self.next();
                let dest = self.peek(0);
                if dest.kind != TokKind::Ident && dest.kind != TokKind::Addr {
                    return Err("expected variable for =>".to_owned());
                }
                let direct = dest.kind == TokKind::Addr;
                let dname = self.next().value.clone();
                let place = self.access_chain(Expr::Var {
                    name: dname,
                    qualifier: None,
                    ref_count: 0,
                    global: false,
                    const_value: false,
                    direct,
                    max_len: None,
                    range: None,
                    enum_name: None,
                    t: None,
                    pos: dest.pos,
                })?;
                args.push(FbArg {
                    name,
                    value: place,
                    out: true,
                    positional: false,
                    pos,
                });
            } else {
                self.eat_op(":=")?;
                args.push(FbArg {
                    name,
                    value: self.expr()?,
                    out: false,
                    positional: false,
                    pos,
                });
            }
            if self.is_op(",") {
                self.next();
            } else {
                break;
            }
        }
        self.eat_op(")")?;
        Ok(args)
    }

    fn access_chain(&mut self, mut e: Expr) -> Result<Expr, String> {
        let base_pos = e.pos();
        let mut is_base = true;
        loop {
            if self.is_op("^") {
                if is_base
                    && let Expr::Var {
                        name,
                        ref_count: 0,
                        ..
                    } = &e
                    && name.eq_ignore_ascii_case("SUPER")
                {
                    self.next();
                    e = Expr::This {
                        is_super: true,
                        pos: base_pos,
                    };
                    is_base = false;
                    continue;
                }
                match &mut e {
                    Expr::Var { ref_count, .. }
                    | Expr::Index { ref_count, .. }
                    | Expr::Member { ref_count, .. } => {
                        self.next();
                        *ref_count += 1;
                        is_base = false;
                        continue;
                    }
                    _ => return Err("invalid ^ dereference".to_owned()),
                }
            }
            if self.is_op(".") {
                self.next();
                let m = self.peek(0);
                if m.kind == TokKind::Num && !m.real && m.declared.is_none() {
                    let raw = self.next().value.clone();
                    self.uses_bits = true;
                    let (width, bit) = if raw.starts_with('%') {
                        let u = raw.as_bytes().get(1).map(u8::to_ascii_uppercase);
                        let w = match u {
                            Some(b'B') => Some(8),
                            Some(b'W') => Some(16),
                            Some(b'D') => Some(32),
                            _ => None,
                        };
                        (w, raw[2..].parse::<u32>().unwrap_or(0))
                    } else {
                        (None, raw.parse::<u32>().unwrap_or(0))
                    };
                    return Ok(Expr::Bit {
                        obj: Box::new(e),
                        bit,
                        width,
                        t: None,
                        pos: base_pos,
                    });
                }
                if m.kind != TokKind::Ident && m.kind != TokKind::Kw {
                    return Err(format!("expected field name, got '{}'", m.value));
                }
                let mtok = self.next();
                if let Some(q) = &mtok.qualifier {
                    let mut prefix = q.clone();
                    let mut cur = e;
                    while let Expr::Member { obj, field, .. } = cur {
                        prefix = format!("{field}.{prefix}");
                        cur = *obj;
                    }
                    if let Expr::Var {
                        name,
                        ref_count: 0,
                        ..
                    } = cur
                    {
                        return Ok(Expr::Var {
                            name: mtok.value.clone(),
                            qualifier: Some(format!("{name}.{prefix}")),
                            ref_count: 0,
                            global: false,
                            const_value: false,
                            direct: false,
                            max_len: None,
                            range: None,
                            enum_name: None,
                            t: None,
                            pos: base_pos,
                        });
                    }
                    return Err("expected namespace before enumeration".to_owned());
                }
                e = Expr::Member {
                    obj: Box::new(e),
                    field: mtok.value.clone(),
                    ref_count: 0,
                    max_len: None,
                    range: None,
                    t: None,
                    pos: base_pos,
                };
                is_base = false;
            } else if self.is_op("[") {
                self.next();
                let mut indices = vec![self.expr()?];
                while self.is_op(",") {
                    self.next();
                    indices.push(self.expr()?);
                }
                self.eat_op("]")?;
                e = Expr::Index {
                    obj: Box::new(e),
                    indices,
                    ref_count: 0,
                    max_len: None,
                    t: None,
                    pos: base_pos,
                };
                is_base = false;
            } else {
                return Ok(e);
            }
        }
    }

    fn expr(&mut self) -> Result<Expr, String> {
        self.or_expr()
    }

    fn or_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.xor_expr()?;
        while self.is_kw("OR") {
            let pos = self.next().pos;
            let right = self.xor_expr()?;
            left = Expr::Binary {
                op: "OR".to_owned(),
                left: Box::new(left),
                right: Box::new(right),
                t: None,
                pos,
            };
        }
        Ok(left)
    }

    fn xor_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.and_expr()?;
        while self.is_kw("XOR") {
            let pos = self.next().pos;
            let right = self.and_expr()?;
            left = Expr::Binary {
                op: "XOR".to_owned(),
                left: Box::new(left),
                right: Box::new(right),
                t: None,
                pos,
            };
        }
        Ok(left)
    }

    fn and_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.not_expr()?;
        while self.is_kw("AND") {
            let pos = self.next().pos;
            let right = self.not_expr()?;
            left = Expr::Binary {
                op: "AND".to_owned(),
                left: Box::new(left),
                right: Box::new(right),
                t: None,
                pos,
            };
        }
        Ok(left)
    }

    fn not_expr(&mut self) -> Result<Expr, String> {
        if self.is_kw("NOT") {
            let pos = self.next().pos;
            return Ok(Expr::Unary {
                op: "NOT".to_owned(),
                expr: Box::new(self.not_expr()?),
                t: None,
                pos,
            });
        }
        self.cmp_expr()
    }

    fn cmp_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.add_expr()?;
        while self.peek(0).kind == TokKind::Op
            && matches!(
                self.peek(0).value.as_str(),
                "=" | "<>" | "<" | ">" | "<=" | ">="
            )
        {
            let t = self.next();
            let op = t.value.clone();
            let pos = t.pos;
            let right = self.add_expr()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
                t: None,
                pos,
            };
        }
        Ok(left)
    }

    fn add_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.mul_expr()?;
        while self.is_op("+") || self.is_op("-") {
            let t = self.next();
            let op = t.value.clone();
            let pos = t.pos;
            let right = self.mul_expr()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
                t: None,
                pos,
            };
        }
        Ok(left)
    }

    fn mul_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.pow_expr()?;
        while self.is_op("*") || self.is_op("/") || self.is_kw("MOD") {
            let t = self.next();
            let op = t.value.clone();
            let pos = t.pos;
            let right = self.pow_expr()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
                t: None,
                pos,
            };
        }
        Ok(left)
    }

    fn pow_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.unary_expr()?;
        while self.is_op("**") {
            let pos = self.next().pos;
            let right = self.unary_expr()?;
            left = Expr::Call {
                name: "EXPT".to_owned(),
                args: vec![left, right],
                names: None,
                outputs: None,
                slots: None,
                reordered: false,
                max_len: None,
                t: None,
                pos,
            };
        }
        Ok(left)
    }

    fn unary_expr(&mut self) -> Result<Expr, String> {
        if self.is_op("-") {
            let pos = self.next().pos;
            return Ok(Expr::Unary {
                op: "NEG".to_owned(),
                expr: Box::new(self.unary_expr()?),
                t: None,
                pos,
            });
        }
        if self.is_op("+") {
            let pos = self.next().pos;
            return Ok(Expr::Unary {
                op: "POS".to_owned(),
                expr: Box::new(self.unary_expr()?),
                t: None,
                pos,
            });
        }
        self.primary()
    }

    fn call_expr(&mut self, name_tok: &'a ExpTok) -> Result<Expr, String> {
        self.eat_op("(")?;
        let mut args = Vec::new();
        let mut names = Vec::new();
        let mut outputs = Vec::new();
        let formal = self.peek(0).kind == TokKind::Ident
            && (self.is_op_at(1, ":=") || self.is_op_at(1, "=>"));
        while !self.is_op(")") && self.peek(0).kind != TokKind::Eof {
            if formal {
                let param = self.ident("parameter name")?.value.clone();
                let out = self.is_op("=>");
                if out {
                    self.next();
                } else {
                    self.eat_op(":=")?;
                }
                if self.is_op(",") || self.is_op(")") {
                    if self.is_op(",") {
                        self.next();
                    }
                    continue;
                }
                names.push(param);
                if out {
                    outputs.push(args.len());
                }
            }
            args.push(self.expr()?);
            if self.is_op(",") {
                self.next();
            } else {
                break;
            }
        }
        self.eat_op(")")?;
        Ok(Expr::Call {
            name: name_tok.value.clone(),
            args,
            names: formal.then_some(names),
            outputs: (!outputs.is_empty()).then_some(outputs),
            slots: None,
            reordered: false,
            max_len: None,
            t: None,
            pos: name_tok.pos,
        })
    }

    fn primary(&mut self) -> Result<Expr, String> {
        let t = self.peek(0);
        match t.kind {
            TokKind::Addr => {
                let tok = self.next();
                self.access_chain(Expr::Var {
                    name: tok.value.clone(),
                    qualifier: None,
                    ref_count: 0,
                    global: false,
                    const_value: false,
                    direct: true,
                    max_len: None,
                    range: None,
                    enum_name: None,
                    t: None,
                    pos: tok.pos,
                })
            }
            TokKind::Num => {
                let tok = self.next();
                Ok(Expr::Num {
                    value: tok.num,
                    real: tok.real,
                    big: tok.big.clone(),
                    declared: tok.declared.clone(),
                    t: None,
                    pos: tok.pos,
                })
            }
            TokKind::Str => {
                let tok = self.next();
                Ok(Expr::Str {
                    value: tok.value.clone(),
                    declared: tok.declared.clone(),
                    wide: tok.wide,
                    t: None,
                    pos: tok.pos,
                })
            }
            TokKind::Kw if t.value == "TRUE" || t.value == "FALSE" => {
                let tok = self.next();
                Ok(Expr::Bool {
                    value: tok.value == "TRUE",
                    t: None,
                    pos: tok.pos,
                })
            }
            TokKind::Op if t.value == "(" => {
                self.next();
                let e = self.expr()?;
                self.eat_op(")")?;
                Ok(e)
            }
            TokKind::Ident => {
                let tok = self.next();
                if tok.qualifier.is_some() {
                    return Ok(Expr::Var {
                        name: tok.value.clone(),
                        qualifier: tok.qualifier.clone(),
                        ref_count: 0,
                        global: false,
                        const_value: false,
                        direct: false,
                        max_len: None,
                        range: None,
                        enum_name: None,
                        t: None,
                        pos: tok.pos,
                    });
                }
                if tok.value.eq_ignore_ascii_case("THIS") && !self.is_op("^") {
                    return self.access_chain(Expr::This {
                        is_super: false,
                        pos: tok.pos,
                    });
                }
                if self.is_op("(") {
                    return self.call_expr(tok);
                }
                let place = self.access_chain(Expr::Var {
                    name: tok.value.clone(),
                    qualifier: None,
                    ref_count: 0,
                    global: false,
                    const_value: false,
                    direct: false,
                    max_len: None,
                    range: None,
                    enum_name: None,
                    t: None,
                    pos: tok.pos,
                })?;
                if self.is_op("(")
                    && let Expr::Member {
                        obj,
                        field,
                        ref_count: 0,
                        ..
                    } = place
                {
                    let args = self.block_args()?;
                    return Ok(Expr::MCall {
                        obj,
                        method: field,
                        args,
                        cls: None,
                        sig_outputs: None,
                        t: None,
                        pos: tok.pos,
                    });
                }
                Ok(place)
            }
            _ => Err(format!("unexpected '{}' in expression", t.value)),
        }
    }

    // ---- Statements & diagram operand extraction ----

    fn is_case_clause_end(&self) -> bool {
        let t = self.peek(0);
        if t.kind == TokKind::Num || self.is_op("-") || self.is_op("+") {
            return true;
        }
        if t.kind == TokKind::Ident {
            if self.is_op_at(1, ":") || self.is_op_at(1, ",") || self.is_op_at(1, "..") {
                return true;
            }
            let mut k = 1;
            while self.is_op_at(k, ".") && self.peek(k + 1).kind == TokKind::Ident {
                k += 2;
            }
            if k > 1 && (self.is_op_at(k, ":") || self.is_op_at(k, ",") || self.is_op_at(k, "..")) {
                return true;
            }
        }
        self.is_kw("ELSE") || self.is_kw("END_CASE")
    }

    fn case_labels(&mut self) -> Result<Vec<CaseLabel>, String> {
        let mut labels = Vec::new();
        loop {
            if self.peek(0).kind == TokKind::Ident {
                let first = self.next();
                if self.is_op(".") {
                    let mut parts = vec![first.value.clone()];
                    let mut last_name = String::new();
                    while self.is_op(".") {
                        self.next();
                        let t = self.next();
                        if let Some(q) = &t.qualifier {
                            parts.push(q.clone());
                            last_name = t.value.clone();
                            break;
                        }
                        if self.is_op(".") {
                            parts.push(t.value.clone());
                        } else {
                            last_name = t.value.clone();
                        }
                    }
                    labels.push(CaseLabel::Name {
                        name: last_name,
                        qualifier: Some(parts.join(".")),
                        pos: first.pos,
                    });
                } else {
                    labels.push(CaseLabel::Name {
                        name: first.value.clone(),
                        qualifier: first.qualifier.clone(),
                        pos: first.pos,
                    });
                }
            } else {
                let lo = self.integer_literal_str()?;
                if self.is_op("..") && self.peek(1).kind != TokKind::Ident {
                    self.next();
                    let hi = self.integer_literal_str()?;
                    labels.push(CaseLabel::Range(lo, hi));
                } else {
                    labels.push(CaseLabel::Single(lo));
                }
            }
            // A constant can bound a range. Each end is a label here: only its name is resolved.
            if self.is_op("..") {
                self.next();
                continue;
            }
            if self.is_op(",") {
                self.next();
            } else {
                break;
            }
        }
        Ok(labels)
    }

    /// A contact's or coil's mark is followed by its operand. A variable can have a mark's name (`|p.start|`).
    fn starts_place_at(&self, n: usize) -> bool {
        matches!(self.peek(n).kind, TokKind::Ident | TokKind::Kw) || self.is_op_at(n, "?")
    }

    fn ladder_series(&mut self, out: &mut Vec<Stmt>) -> Result<(), String> {
        while !self.is_op(";")
            && !self.is_op(",")
            && !self.is_op("]")
            && !self.is_kw("RETURN")
            && !self.is_op(">")
            && !self.is_word("END_LADDER")
            && self.peek(0).kind != TokKind::Eof
        {
            if self.is_op("|") {
                let pos = self.next().pos;
                if self.is_op("/") {
                    self.next();
                } else if (self.is_word("P") || self.is_word("N")) && self.starts_place_at(1) {
                    self.next();
                }
                if self.is_op("?") {
                    self.next();
                } else {
                    let e = self.expr()?;
                    out.push(Stmt::Assert { cond: e, pos });
                }
                self.eat_op("|")?;
            } else if self.is_op("(") {
                let pos = self.next().pos;
                if self.is_op("/") {
                    self.next();
                } else if (self.is_word("S")
                    || self.is_word("R")
                    || self.is_word("P")
                    || self.is_word("N"))
                    && self.starts_place_at(1)
                {
                    self.next();
                }
                if self.is_op("?") {
                    self.next();
                } else {
                    let e = self.expr()?;
                    out.push(Stmt::Assign {
                        target: e,
                        value: Expr::Bool {
                            value: true,
                            t: Some("BOOL".to_owned()),
                            pos,
                        },
                        anonymous_array_copy: false,
                        pos,
                    });
                }
                self.eat_op(")")?;
            } else if self.is_op("[") {
                self.next();
                loop {
                    self.ladder_series(out)?;
                    if self.is_op(",") {
                        self.next();
                    } else {
                        break;
                    }
                }
                self.eat_op("]")?;
            } else if self.peek(0).kind == TokKind::Ident || self.peek(0).kind == TokKind::Kw {
                // Box: head(pin, pin := expr, pin => place)
                let head_tok = self.next();
                let head_pos = head_tok.pos;
                let base = Expr::Var {
                    name: head_tok.value.clone(),
                    qualifier: None,
                    ref_count: 0,
                    global: false,
                    const_value: false,
                    direct: false,
                    max_len: None,
                    range: None,
                    enum_name: None,
                    t: None,
                    pos: head_pos,
                };
                let head = self.access_chain(base)?;
                if self.is_op("(") {
                    self.next();
                    let mut args = Vec::new();
                    let mut out_dests = Vec::new();
                    while !self.is_op(")") && self.peek(0).kind != TokKind::Eof {
                        let ptok = self.peek(0);
                        let ppos = ptok.pos;
                        if (ptok.kind == TokKind::Ident || ptok.kind == TokKind::Kw)
                            && (self.is_op_at(1, ":=") || self.is_op_at(1, "=>"))
                        {
                            let pname = self.next().value.clone();
                            let is_out = self.is_op("=>");
                            self.next();
                            if self.is_op("?") {
                                self.next();
                            } else {
                                let val = self.expr()?;
                                if is_out && pname.eq_ignore_ascii_case("OUT") {
                                    out_dests.push(val);
                                } else {
                                    args.push(FbArg {
                                        name: pname,
                                        value: val,
                                        out: is_out,
                                        positional: false,
                                        pos: ppos,
                                    });
                                }
                            }
                        } else if (ptok.kind == TokKind::Ident || ptok.kind == TokKind::Kw)
                            && (self.is_op_at(1, ",") || self.is_op_at(1, ")"))
                        {
                            // Bare pin name (IN, Q, EN, ENO, OUT)
                            self.next();
                        } else {
                            let val = self.expr()?;
                            args.push(FbArg {
                                name: String::new(),
                                value: val,
                                out: false,
                                positional: true,
                                pos: ppos,
                            });
                        }
                        if self.is_op(",") {
                            self.next();
                        } else {
                            break;
                        }
                    }
                    self.eat_op(")")?;
                    // Represent box call so Namespaces::bind + generic specialization resolves both
                    // simple functions (`Twice(x := n, OUT => lo)`) and qualified functions
                    // (`MathLib.(* scale *)Twice(x := n, OUT => lo)`), plus FB calls!
                    match head {
                        Expr::Var { name, .. } => {
                            let formal = !args.is_empty() && !args[0].positional;
                            let call = Expr::Call {
                                name,
                                args: args.iter().map(|a| a.value.clone()).collect(),
                                names: formal
                                    .then(|| args.iter().map(|a| a.name.clone()).collect()),
                                outputs: {
                                    let o: Vec<usize> = args
                                        .iter()
                                        .enumerate()
                                        .filter_map(|(i, a)| a.out.then_some(i))
                                        .collect();
                                    (!o.is_empty()).then_some(o)
                                },
                                slots: None,
                                reordered: false,
                                max_len: None,
                                t: None,
                                pos: head_pos,
                            };
                            if let Some(dest) = out_dests.into_iter().next() {
                                out.push(Stmt::Assign {
                                    target: dest,
                                    value: call,
                                    anonymous_array_copy: false,
                                    pos: head_pos,
                                });
                            } else {
                                out.push(Stmt::Invoke {
                                    call,
                                    pos: head_pos,
                                });
                            }
                        }
                        Expr::Member { obj, field, .. } => {
                            let call = Expr::MCall {
                                obj,
                                method: field,
                                args,
                                cls: None,
                                sig_outputs: None,
                                t: None,
                                pos: head_pos,
                            };
                            if let Some(dest) = out_dests.into_iter().next() {
                                out.push(Stmt::Assign {
                                    target: dest,
                                    value: call,
                                    anonymous_array_copy: false,
                                    pos: head_pos,
                                });
                            } else {
                                out.push(Stmt::Invoke {
                                    call,
                                    pos: head_pos,
                                });
                            }
                        }
                        other => {
                            out.push(Stmt::FbCall {
                                target: other,
                                args,
                                pos: head_pos,
                            });
                        }
                    }
                }
            } else {
                self.next();
            }
        }
        Ok(())
    }

    fn ladder_section(&mut self, pou: &str) -> Result<Vec<Stmt>, String> {
        let start = self.eat_word("LADDER")?.pos.offset;
        let mut out = Vec::new();
        while !self.is_word("END_LADDER") && self.peek(0).kind != TokKind::Eof {
            if self.is_op(";") {
                self.next();
                continue;
            }
            // Optional rung label `Name:`
            if self.peek(0).kind == TokKind::Ident && self.is_op_at(1, ":") {
                self.next();
                self.next();
            }
            self.ladder_series(&mut out)?;
            if self.is_kw("RETURN") {
                self.next();
            } else if self.is_op(">") && self.is_op_at(1, ">") {
                self.next();
                self.next();
                if self.peek(0).kind == TokKind::Ident {
                    self.next();
                }
            }
            if self.is_op(";") {
                self.next();
            }
        }
        let end_tok = self.eat_word("END_LADDER")?;
        let mut end = end_tok.end;
        if self.is_op(";") {
            end = self.next().end;
        }
        self.diagrams.push(DiagramSpan {
            kind: "ladder",
            pou: pou.to_owned(),
            whole: false,
            start,
            end,
            decl_end: self.decl_end,
        });
        Ok(out)
    }

    fn starts_sfc(&self) -> bool {
        let t = self.peek(0);
        t.kind == TokKind::Ident
            && t.qualifier.is_none()
            && matches!(self.peek(1).kind, TokKind::Ident | TokKind::Kw)
            && matches!(
                t.value.to_ascii_uppercase().as_str(),
                "INITIAL_STEP" | "STEP" | "TRANSITION" | "ACTION"
            )
    }

    fn sfc_section(&mut self, pou: &str) -> Result<Vec<Stmt>, String> {
        let start = self.peek(0).pos.offset;
        let mut end = start;
        let mut out = Vec::new();
        while self.starts_sfc() {
            let head = self.peek(0).value.to_ascii_uppercase();
            if head == "INITIAL_STEP" || head == "STEP" {
                self.next();
                while !self.is_word("END_STEP") && self.peek(0).kind != TokKind::Eof {
                    self.next();
                }
                if self.is_word("END_STEP") {
                    end = self.next().end;
                }
                if self.is_op(";") {
                    end = self.next().end;
                }
            } else if head == "TRANSITION" {
                let pos = self.next().pos;
                while !self.is_op(":=")
                    && !self.is_word("END_TRANSITION")
                    && self.peek(0).kind != TokKind::Eof
                {
                    self.next();
                }
                if self.is_op(":=") {
                    self.next();
                    let guard = self.expr()?;
                    out.push(Stmt::Assert { cond: guard, pos });
                    if self.is_op(";") {
                        self.next();
                    }
                }
                while !self.is_word("END_TRANSITION") && self.peek(0).kind != TokKind::Eof {
                    self.next();
                }
                if self.is_word("END_TRANSITION") {
                    end = self.next().end;
                }
                if self.is_op(";") {
                    end = self.next().end;
                }
            } else if head == "ACTION" {
                self.next();
                if self.peek(0).kind == TokKind::Ident {
                    self.next();
                }
                if self.is_op(":") {
                    self.next();
                }
                let body = self.stmt_list(&|p| p.is_word("END_ACTION"), pou)?;
                out.extend(body);
                if self.is_word("END_ACTION") {
                    end = self.next().end;
                }
                if self.is_op(";") {
                    end = self.next().end;
                }
            } else {
                break;
            }
        }
        self.diagrams.push(DiagramSpan {
            kind: "sfc",
            pou: pou.to_owned(),
            whole: true,
            start,
            end,
            decl_end: self.decl_end,
        });
        Ok(out)
    }

    fn fbd_section(&mut self, pou: &str) -> Result<Vec<Stmt>, String> {
        let start = self.eat_word("FBD")?.pos.offset;
        let body = self.stmt_list(&|p| p.is_word("END_FBD"), pou)?;
        let end_tok = self.eat_word("END_FBD")?;
        let mut end = end_tok.end;
        if self.is_op(";") {
            end = self.next().end;
        }
        self.diagrams.push(DiagramSpan {
            kind: "fbd",
            pou: pou.to_owned(),
            whole: true,
            start,
            end,
            decl_end: self.decl_end,
        });
        Ok(body)
    }

    fn stmt(&mut self, pou: &str) -> Result<Stmt, String> {
        if self.is_kw("IF") {
            let pos = self.next().pos;
            let cond = self.expr()?;
            self.eat_kw("THEN")?;
            let at_end = |p: &Self| p.is_kw("ELSIF") || p.is_kw("ELSE") || p.is_kw("END_IF");
            let mut branches = vec![IfBranch {
                cond,
                body: self.stmt_list(&at_end, pou)?,
            }];
            while self.is_kw("ELSIF") {
                self.next();
                let c = self.expr()?;
                self.eat_kw("THEN")?;
                branches.push(IfBranch {
                    cond: c,
                    body: self.stmt_list(&at_end, pou)?,
                });
            }
            let else_body = if self.is_kw("ELSE") {
                self.next();
                Some(self.stmt_list(&at_end, pou)?)
            } else {
                None
            };
            self.eat_kw("END_IF")?;
            if self.is_op(";") {
                self.next();
            }
            return Ok(Stmt::If {
                branches,
                else_body,
                pos,
            });
        }
        if self.is_kw("CASE") {
            let pos = self.next().pos;
            let selector = self.expr()?;
            self.eat_kw("OF")?;
            let mut cases = Vec::new();
            while !self.is_kw("ELSE")
                && !self.is_kw("END_CASE")
                && self.peek(0).kind != TokKind::Eof
            {
                let labels = self.case_labels()?;
                self.eat_op(":")?;
                let body = self.stmt_list(&|p| p.is_case_clause_end(), pou)?;
                cases.push(CaseArm { labels, body });
            }
            let else_body = if self.is_kw("ELSE") {
                self.next();
                Some(self.stmt_list(&|p| p.is_kw("END_CASE"), pou)?)
            } else {
                None
            };
            self.eat_kw("END_CASE")?;
            if self.is_op(";") {
                self.next();
            }
            return Ok(Stmt::Case {
                selector,
                cases,
                else_body,
                pos,
            });
        }
        if self.is_kw("FOR") {
            let pos = self.next().pos;
            let var_tok = self.ident("loop variable")?;
            let var_name = var_tok.value.clone();
            let var_pos = var_tok.pos;
            self.eat_op(":=")?;
            let from = self.expr()?;
            self.eat_kw("TO")?;
            let to = self.expr()?;
            let by = if self.is_kw("BY") {
                self.next();
                Some(self.expr()?)
            } else {
                None
            };
            self.eat_kw("DO")?;
            let body = self.stmt_list(&|p| p.is_kw("END_FOR"), pou)?;
            self.eat_kw("END_FOR")?;
            if self.is_op(";") {
                self.next();
            }
            return Ok(Stmt::For {
                var_name,
                v_global: false,
                from,
                to,
                by,
                body,
                pos,
                var_pos,
            });
        }
        if self.is_kw("WHILE") {
            let pos = self.next().pos;
            let cond = self.expr()?;
            self.eat_kw("DO")?;
            let body = self.stmt_list(&|p| p.is_kw("END_WHILE"), pou)?;
            self.eat_kw("END_WHILE")?;
            if self.is_op(";") {
                self.next();
            }
            return Ok(Stmt::While { cond, body, pos });
        }
        if self.is_kw("REPEAT") {
            let pos = self.next().pos;
            let body = self.stmt_list(&|p| p.is_kw("UNTIL"), pou)?;
            self.eat_kw("UNTIL")?;
            let cond = self.expr()?;
            self.eat_kw("END_REPEAT")?;
            if self.is_op(";") {
                self.next();
            }
            return Ok(Stmt::Repeat { body, cond, pos });
        }
        if self.is_kw("EXIT") {
            let pos = self.next().pos;
            self.eat_op(";")?;
            return Ok(Stmt::Exit { pos });
        }
        if self.is_kw("CONTINUE") {
            let pos = self.next().pos;
            self.eat_op(";")?;
            return Ok(Stmt::Continue { pos });
        }
        if self.is_kw("RETURN") {
            let pos = self.next().pos;
            self.eat_op(";")?;
            return Ok(Stmt::Return { pos });
        }
        if self.is_word("ASSERT") && self.is_op_at(1, "(") {
            let pos = self.next().pos;
            self.eat_op("(")?;
            if self.peek(0).kind == TokKind::Ident && self.is_op_at(1, ":=") {
                self.next();
                self.next();
            }
            let cond = self.expr()?;
            self.eat_op(")")?;
            self.eat_op(";")?;
            return Ok(Stmt::Assert { cond, pos });
        }
        let head = self.peek(0);
        if head.kind == TokKind::Ident || head.kind == TokKind::Addr {
            let tok = self.next();
            let direct = tok.kind == TokKind::Addr;
            let base = if !direct && tok.value.eq_ignore_ascii_case("THIS") && !self.is_op("^") {
                Expr::This {
                    is_super: false,
                    pos: tok.pos,
                }
            } else {
                Expr::Var {
                    name: tok.value.clone(),
                    qualifier: None,
                    ref_count: 0,
                    global: false,
                    const_value: false,
                    direct,
                    max_len: None,
                    range: None,
                    enum_name: None,
                    t: None,
                    pos: tok.pos,
                }
            };
            let place = self.access_chain(base)?;
            if self.is_op("(") {
                let args = self.block_args()?;
                self.eat_op(";")?;
                return Ok(Stmt::FbCall {
                    target: place,
                    args,
                    pos: tok.pos,
                });
            }
            self.eat_op(":=")?;
            let value = self.expr()?;
            self.eat_op(";")?;
            return Ok(Stmt::Assign {
                target: place,
                value,
                anonymous_array_copy: false,
                pos: tok.pos,
            });
        }
        Err(format!("unsupported statement near '{}'", head.value))
    }

    fn stmt_list(
        &mut self,
        at_end: &dyn Fn(&Self) -> bool,
        pou: &str,
    ) -> Result<Vec<Stmt>, String> {
        let mut out = Vec::new();
        while self.peek(0).kind != TokKind::Eof && !at_end(self) {
            if self.is_op(";") {
                self.next();
                continue;
            }
            if self.is_word("LADDER") {
                out.extend(self.ladder_section(pou)?);
                continue;
            }
            self.plain += 1;
            out.push(self.stmt(pou)?);
        }
        Ok(out)
    }

    fn pou_body(
        &mut self,
        at_end: &dyn Fn(&Self) -> bool,
        local_name: &str,
    ) -> Result<Vec<Stmt>, String> {
        let pou = match &self.ns {
            Some(ns) if !ns.path().is_empty() => format!("{}.{local_name}", ns.path()),
            _ => local_name.to_owned(),
        };
        self.decl_end = self.peek(0).pos.offset;
        if self.starts_sfc() {
            return self.sfc_section(&pou);
        }
        if self.is_word("FBD") {
            return self.fbd_section(&pou);
        }
        let first = self.diagrams.len();
        self.plain = 0;
        let body = self.stmt_list(at_end, &pou)?;
        let mine = &mut self.diagrams[first..];
        if mine.len() == 1 && self.plain == 0 && mine[0].kind == "ladder" {
            mine[0].whole = true;
        }
        Ok(body)
    }

    // ---- POUs & Configuration ----

    fn starts_member(&self) -> bool {
        let named = matches!(self.peek(1).kind, TokKind::Ident | TokKind::Kw);
        named
            && (self.is_word("METHOD")
                || self.is_word("PROPERTY_GET")
                || self.is_word("PROPERTY_SET"))
    }

    fn modifiers(&mut self) -> (Vec<String>, Option<String>) {
        let mut words = Vec::new();
        let mut access = None;
        while self.peek(0).kind == TokKind::Ident
            && matches!(
                self.peek(0).value.to_ascii_uppercase().as_str(),
                "PUBLIC" | "PRIVATE" | "PROTECTED" | "INTERNAL" | "ABSTRACT" | "FINAL" | "OVERRIDE"
            )
            && self.peek(1).kind == TokKind::Ident
        {
            let w = self.next().value.to_ascii_uppercase();
            if matches!(w.as_str(), "PUBLIC" | "PRIVATE" | "PROTECTED" | "INTERNAL")
                && access.is_none()
            {
                access = Some(w.clone());
            }
            words.push(w);
        }
        (words, access)
    }

    fn method_def(&mut self, fb: &str, signature: bool) -> Result<MethodDef, String> {
        let property = if self.is_word("PROPERTY_GET") {
            Some("get")
        } else if self.is_word("PROPERTY_SET") {
            Some("set")
        } else {
            None
        };
        let end_word = if property.is_some() {
            "END_PROPERTY"
        } else {
            "END_METHOD"
        };
        let start = self.next().pos.offset;
        let (mods, mut access) = self.modifiers();
        let name_tok = self.ident("method name")?;
        let name = name_tok.value.clone();
        let pos = name_tok.pos;
        let mut ret: Option<(DataType, Option<u32>)> = None;
        if self.is_op(":") {
            self.next();
            ret = Some(self.data_type()?);
        }
        if self.is_op(";") {
            self.next();
        }
        let mut decls = self.var_sections(None, false)?;
        if property == Some("set") {
            if let Some((rty, rmax)) = ret.take() {
                decls.insert(
                    0,
                    Decl {
                        name: name.clone(),
                        ty: rty,
                        section: "VAR_INPUT".to_owned(),
                        init: None,
                        array_init: None,
                        struct_init: None,
                        constant: false,
                        retain: false,
                        non_retain: false,
                        persistent: false,
                        max_len: rmax,
                        location: None,
                        linked: None,
                        edge: None,
                        hidden: false,
                        class_field: None,
                        range: None,
                        initial_type_name: None,
                        block: None,
                        pos,
                    },
                );
            }
        }
        let is_abstract = mods.iter().any(|m| m == "ABSTRACT");
        let is_final = mods.iter().any(|m| m == "FINAL");
        let is_override = mods.iter().any(|m| m == "OVERRIDE");
        let bodyless = signature || is_abstract;
        let body = self.pou_body(&|p| p.is_word(end_word), &format!("{fb}.{name}"))?;
        let closing = self.eat_word(end_word)?;
        let end = closing.end;
        if self.is_op(";") {
            self.next();
        }
        if property.is_some() && access.is_none() {
            access = Some(if signature { "PUBLIC" } else { "PROTECTED" }.to_owned());
        }
        Ok(MethodDef {
            name,
            ret: ret.as_ref().map(|r| r.0.clone()),
            ret_max_len: ret.and_then(|r| r.1),
            decls,
            body,
            property,
            access,
            is_abstract,
            is_final,
            is_override,
            bodyless,
            start,
            end,
            pos,
        })
    }

    fn fb_def(&mut self, is_class: bool) -> Result<(FbDef, Vec<NamedRef>), String> {
        let pos = self.next().pos;
        let (mods, _) = self.modifiers();
        let name_tok = self.ident("function block name")?;
        let name = name_tok.value.clone();
        let mut extends = None;
        let mut implements = Vec::new();
        loop {
            if self.is_word("EXTENDS") && self.peek(1).kind == TokKind::Ident {
                self.next();
                extends = Some(self.type_name_tok()?);
            } else if self.is_word("IMPLEMENTS") && self.peek(1).kind == TokKind::Ident {
                self.next();
                implements.extend(self.name_list("interface name")?);
            } else {
                break;
            }
        }
        let uses = self.using_clauses()?;
        let mut decls = self.var_sections(Some(&name), is_class)?;
        let body_start = self.peek(0).pos.offset;
        let mut methods = Vec::new();
        while self.starts_member() {
            methods.push(self.method_def(&name, false)?);
        }
        let mut body = if is_class {
            Vec::new()
        } else {
            self.pou_body(
                &|p| p.is_kw("END_FUNCTION_BLOCK") || p.starts_member(),
                &name,
            )?
        };
        while self.starts_member() {
            methods.push(self.method_def(&name, false)?);
        }
        let end = if is_class {
            self.eat_word("END_CLASS")?.pos.offset
        } else {
            self.eat_kw("END_FUNCTION_BLOCK")?.pos.offset
        };
        if self.is_op(";") {
            self.next();
        }
        lower_edge_inputs(&mut decls, &mut body, &mut methods);
        Ok((
            FbDef {
                name,
                is_class,
                decls,
                body,
                extends,
                implements,
                methods,
                is_abstract: mods.iter().any(|m| m == "ABSTRACT"),
                is_final: mods.iter().any(|m| m == "FINAL"),
                using: uses.iter().map(|u| u.name.clone()).collect(),
                library: false,
                body_start,
                end,
                pos,
            },
            uses,
        ))
    }

    fn interface_def(&mut self) -> Result<(InterfaceDef, Vec<NamedRef>), String> {
        let pos = self.next().pos;
        let name = self.ident("interface name")?.value.clone();
        let mut extends = Vec::new();
        if self.is_word("EXTENDS") && self.peek(1).kind == TokKind::Ident {
            self.next();
            extends = self.name_list("interface name")?;
        }
        let uses = self.using_clauses()?;
        let mut methods = Vec::new();
        while !self.is_word("END_INTERFACE") && self.peek(0).kind != TokKind::Eof {
            methods.push(self.method_def(&name, true)?);
        }
        self.eat_word("END_INTERFACE")?;
        if self.is_op(";") {
            self.next();
        }
        Ok((
            InterfaceDef {
                name,
                extends,
                methods,
                using: uses.iter().map(|u| u.name.clone()).collect(),
                pos,
            },
            uses,
        ))
    }

    fn func_def(&mut self) -> Result<(FuncDef, Vec<NamedRef>), String> {
        let pos = self.next().pos;
        let name = self.ident("function name")?.value.clone();
        self.eat_op(":")?;
        let (ret, ret_max_len) = self.data_type()?;
        if self.is_op(";") {
            self.next();
        }
        let uses = self.using_clauses()?;
        let decls = self.var_sections(None, false)?;
        let body = self.pou_body(&|p| p.is_kw("END_FUNCTION"), &name)?;
        let body_start = self.decl_end;
        self.eat_kw("END_FUNCTION")?;
        if self.is_op(";") {
            self.next();
        }
        Ok((
            FuncDef {
                name,
                ret,
                ret_max_len,
                ret_range: None,
                ret_type_name: None,
                decls,
                body,
                using: uses.iter().map(|u| u.name.clone()).collect(),
                library: false,
                generic: None,
                body_start,
                pos,
            },
            uses,
        ))
    }

    fn program_def(&mut self) -> Result<(ProgramDef, Vec<NamedRef>), String> {
        let pos = self.next().pos;
        let name = self.ident("program name")?.value.clone();
        let uses = self.using_clauses()?;
        let decls = self.var_sections(None, false)?;
        let body = self.pou_body(&|p| p.is_word("END_PROGRAM"), &name)?;
        let body_start = self.decl_end;
        self.eat_word("END_PROGRAM")?;
        if self.is_op(";") {
            self.next();
        }
        Ok((
            ProgramDef {
                name,
                decls,
                body,
                using: uses.iter().map(|u| u.name.clone()).collect(),
                body_start,
                pos,
            },
            uses,
        ))
    }

    fn configuration_path(&mut self, access: bool) -> Result<String, String> {
        let mut parts = Vec::new();
        loop {
            if access && self.peek(0).kind == TokKind::Addr {
                parts.push(self.next().value.clone());
                break;
            }
            let mut name = self.ident("configuration path")?.value.clone();
            while self.is_op("[") {
                self.next();
                let mut indices = vec![self.int_literal()?.to_string()];
                while self.is_op(",") {
                    self.next();
                    indices.push(self.int_literal()?.to_string());
                }
                self.eat_op("]")?;
                name.push('[');
                name.push_str(&indices.join(", "));
                name.push(']');
            }
            parts.push(name);
            if !self.is_op(".") {
                break;
            }
            self.next();
        }
        Ok(parts.join("."))
    }

    fn task_def(&mut self, resource: Option<String>) -> Result<TaskDef, String> {
        self.next(); // TASK
        let name_tok = self.ident("task name")?;
        let name = name_tok.value.clone();
        let pos = name_tok.pos;
        let mut args = Vec::new();
        self.eat_op("(")?;
        while !self.is_op(")") && self.peek(0).kind != TokKind::Eof {
            let arg_tok = self.ident("task argument")?;
            let aname = arg_tok.value.to_ascii_uppercase();
            self.eat_op(":=")?;
            let value = self.expr()?;
            args.push(TaskArg {
                name: aname,
                value,
                pos: arg_tok.pos,
            });
            if !self.is_op(",") {
                break;
            }
            self.next();
        }
        self.eat_op(")")?;
        self.eat_op(";")?;
        Ok(TaskDef {
            name,
            resource,
            args,
            period_ms: None,
            priority: None,
            pos,
        })
    }

    fn program_instance(&mut self, resource: Option<String>) -> Result<ProgramInstanceDef, String> {
        self.next(); // PROGRAM
        let mut retain = false;
        if self.is_word("RETAIN") {
            self.next();
            retain = true;
        } else if self.is_word("NON_RETAIN") {
            self.next();
        }
        let name_tok = self.ident("program instance name")?;
        let name = name_tok.value.clone();
        let pos = name_tok.pos;
        let mut task = None;
        if self.is_word("WITH") {
            self.next();
            task = Some(self.ident("task name")?.value.clone());
        }
        if self.is_op(";") {
            self.next();
            return Ok(ProgramInstanceDef {
                name,
                resource,
                task,
                ty: None,
                retain,
                connections: Vec::new(),
                block_tasks: Vec::new(),
                pos,
            });
        }
        self.eat_op(":")?;
        let ty = Some(self.ident("PROGRAM type")?.value.clone());
        let mut connections = Vec::new();
        let mut block_tasks = Vec::new();
        if self.is_op("(") {
            self.next();
            while !self.is_op(")") && self.peek(0).kind != TokKind::Eof {
                let pin = self.ident("pin name")?;
                let pname = pin.value.clone();
                let ppos = pin.pos;
                if self.is_word("WITH") {
                    self.next();
                    let bt = self.ident("task name")?.value.clone();
                    block_tasks.push(BlockTask {
                        name: pname,
                        task: bt,
                        pos: ppos,
                    });
                } else {
                    let out = self.is_op("=>");
                    if out {
                        self.next();
                    } else {
                        self.eat_op(":=")?;
                    }
                    let value = self.expr()?;
                    connections.push(ProgramConnection {
                        name: pname,
                        out,
                        inout: false,
                        path: None,
                        value,
                        pos: ppos,
                    });
                }
                if !self.is_op(",") {
                    break;
                }
                self.next();
            }
            self.eat_op(")")?;
        }
        self.eat_op(";")?;
        Ok(ProgramInstanceDef {
            name,
            resource,
            task,
            ty,
            retain,
            connections,
            block_tasks,
            pos,
        })
    }

    fn resource_body(
        &mut self,
        tasks: &mut Vec<TaskDef>,
        programs: &mut Vec<ProgramInstanceDef>,
        resource: Option<String>,
    ) -> Result<(), String> {
        while self.is_word("TASK") {
            tasks.push(self.task_def(resource.clone())?);
        }
        while self.is_word("PROGRAM") {
            programs.push(self.program_instance(resource.clone())?);
        }
        Ok(())
    }

    fn configuration_def(&mut self, globals: &mut Vec<Decl>) -> Result<ConfigurationDef, String> {
        let pos = self.next().pos;
        let name = self.ident("configuration name")?.value.clone();
        while self.is_kw("VAR_GLOBAL") {
            globals.extend(self.global_section()?);
        }
        let mut resources = Vec::new();
        let mut tasks = Vec::new();
        let mut programs = Vec::new();
        if self.is_word("RESOURCE") {
            while self.is_word("RESOURCE") {
                self.next();
                let rtok = self.ident("resource name")?;
                let rname = rtok.value.clone();
                let rpos = rtok.pos;
                self.eat_word("ON")?;
                let on = self.ident("resource type")?.value.clone();
                let start = globals.len();
                while self.is_kw("VAR_GLOBAL") {
                    globals.extend(self.global_section()?);
                }
                let global_names: Vec<String> =
                    globals[start..].iter().map(|d| d.name.clone()).collect();
                resources.push(ResourceDef {
                    name: rname.clone(),
                    on,
                    global_names,
                    pos: rpos,
                });
                self.resource_body(&mut tasks, &mut programs, Some(rname))?;
                self.eat_word("END_RESOURCE")?;
                if self.is_op(";") {
                    self.next();
                }
            }
        } else {
            self.resource_body(&mut tasks, &mut programs, None)?;
        }
        let mut access = Vec::new();
        let mut initials = Vec::new();
        while self.is_word("VAR_ACCESS") || self.is_word("VAR_CONFIG") {
            let is_access = self.is_word("VAR_ACCESS");
            self.next();
            while !self.is_kw("END_VAR") && self.peek(0).kind != TokKind::Eof {
                let epos = self.peek(0).pos;
                if is_access {
                    let alias = self.ident("access name")?.value.clone();
                    self.eat_op(":")?;
                    let path = self.configuration_path(true)?;
                    self.eat_op(":")?;
                    let (ty, max_len) = self.data_type()?;
                    let write = self.is_word("READ_WRITE");
                    if write || self.is_word("READ_ONLY") {
                        self.next();
                    }
                    access.push(AccessEntry {
                        alias,
                        path,
                        ty,
                        max_len,
                        write,
                        pos: epos,
                    });
                } else {
                    let path = self.configuration_path(false)?;
                    let mut location = None;
                    if self.is_word("AT") {
                        self.next();
                        if self.peek(0).kind == TokKind::Addr {
                            location = Some(self.next().value.clone());
                        }
                    }
                    self.eat_op(":")?;
                    let (ty, max_len) = self.data_type()?;
                    let init = if self.is_op(":=") {
                        self.next();
                        Some(self.init_value()?)
                    } else {
                        None
                    };
                    initials.push(ConfigInitEntry {
                        path,
                        ty,
                        max_len,
                        location,
                        init,
                        pos: epos,
                    });
                }
                self.eat_op(";")?;
            }
            self.eat_kw("END_VAR")?;
            if self.is_op(";") {
                self.next();
            }
        }
        self.eat_word("END_CONFIGURATION")?;
        if self.is_op(";") {
            self.next();
        }
        Ok(ConfigurationDef {
            name,
            resources,
            tasks,
            programs,
            access,
            initials,
            pos,
        })
    }

    fn parse_program(mut self) -> Result<Ast, String> {
        let mut type_defs = Vec::new();
        let mut enum_defs = Vec::new();
        let mut subrange_defs = Vec::new();
        let mut alias_defs = Vec::new();
        let mut fb_defs = Vec::new();
        let mut interface_defs = Vec::new();
        let mut func_defs = Vec::new();
        let mut globals = Vec::new();
        let mut program_defs = Vec::new();
        let mut configuration = None;

        let has_ns = self.toks.windows(2).any(|w| {
            w[0].kind == TokKind::Ident
                && w[1].kind == TokKind::Ident
                && (w[0].value.eq_ignore_ascii_case("NAMESPACE")
                    || w[0].value.eq_ignore_ascii_case("USING"))
        });
        if has_ns {
            self.ns = Some(Namespaces::new());
        }

        loop {
            if self.starts_decl("NAMESPACE") {
                self.next();
                let nr = self.dotted_name()?;
                if let Some(ns) = self.ns.as_mut() {
                    ns.enter(&nr.name);
                }
                continue;
            }
            if self.ns.as_ref().is_some_and(|n| !n.path().is_empty()) && self.is_word("END_NAMESPACE")
            {
                self.next();
                if let Some(ns) = self.ns.as_mut() {
                    ns.leave();
                }
                if self.is_op(";") {
                    self.next();
                }
                continue;
            }
            if self.starts_decl("USING") {
                let uses = self.using_clauses()?;
                if let Some(ns) = self.ns.as_mut() {
                    ns.use_ns(uses);
                }
                continue;
            }
            if self.is_kw("TYPE") {
                let (mut ss, mut es, mut rs, mut als) = self.type_block()?;
                if let Some(ns) = self.ns.as_mut() {
                    for s in &mut ss {
                        let (full, o) = ns.declare(&s.name, &[]);
                        s.name = full;
                        ns.struct_owners.push(o);
                    }
                    for e in &mut es {
                        let (full, o) = ns.declare(&e.name, &[]);
                        e.name = full;
                        ns.enum_owners.push(o);
                    }
                    for r in &mut rs {
                        let (full, o) = ns.declare(&r.name, &[]);
                        r.name = full;
                        ns.subrange_owners.push(o);
                    }
                    for a in &mut als {
                        let (full, o) = ns.declare(&a.name, &[]);
                        a.name = full;
                        ns.alias_owners.push(o);
                    }
                }
                type_defs.extend(ss);
                enum_defs.extend(es);
                subrange_defs.extend(rs);
                alias_defs.extend(als);
            } else if self.is_kw("VAR_GLOBAL") {
                globals.extend(self.global_section()?);
            } else if self.is_kw("FUNCTION_BLOCK") {
                let (mut fb, uses) = self.fb_def(false)?;
                if let Some(ns) = self.ns.as_mut() {
                    let (full, o) = ns.declare(&fb.name, &uses);
                    fb.name = full;
                    ns.fb_owners.push(o);
                }
                fb_defs.push(fb);
            } else if self.starts_decl("CLASS") {
                let (mut fb, uses) = self.fb_def(true)?;
                if let Some(ns) = self.ns.as_mut() {
                    let (full, o) = ns.declare(&fb.name, &uses);
                    fb.name = full;
                    ns.fb_owners.push(o);
                }
                fb_defs.push(fb);
            } else if self.starts_decl("INTERFACE") {
                let (mut iface, uses) = self.interface_def()?;
                if let Some(ns) = self.ns.as_mut() {
                    let (full, o) = ns.declare(&iface.name, &uses);
                    iface.name = full;
                    ns.iface_owners.push(o);
                }
                interface_defs.push(iface);
            } else if self.is_kw("FUNCTION") {
                let (mut f, uses) = self.func_def()?;
                if let Some(ns) = self.ns.as_mut() {
                    let (full, o) = ns.declare(&f.name, &uses);
                    f.name = full;
                    ns.func_owners.push(o);
                }
                func_defs.push(f);
            } else if self.starts_decl("PROGRAM") {
                let (mut p, uses) = self.program_def()?;
                if let Some(ns) = self.ns.as_mut() {
                    let (full, o) = ns.declare(&p.name, &uses);
                    p.name = full;
                    ns.prog_owners.push(o);
                }
                program_defs.push(p);
            } else if self.starts_decl("CONFIGURATION") {
                configuration = Some(self.configuration_def(&mut globals)?);
            } else {
                break;
            }
        }

        let decls = self.var_sections(None, false)?;
        let body = self.pou_body(&|p| p.starts_decl("CONFIGURATION"), "")?;
        let body_start = self.decl_end;
        if self.starts_decl("CONFIGURATION") {
            configuration = Some(self.configuration_def(&mut globals)?);
        }
        for e in self.inline_enums {
            if let Some(ns) = self.ns.as_mut() {
                ns.enum_owners.push(0);
            }
            enum_defs.push(e);
        }

        let _ = self.units;
        let mut ast = Ast {
            type_defs,
            enum_defs,
            subrange_defs,
            alias_defs,
            fb_defs,
            interface_defs,
            func_defs,
            globals,
            program_defs,
            configuration,
            decls,
            body,
            body_start,
            diagrams: self.diagrams,
            uses_bits: self.uses_bits,
            has_namespaces: has_ns,
            capacities: self.capacities,
            generic_templates: Vec::new(),
            generic_calls: Vec::new(),
        };
        if let Some(mut ns) = self.ns {
            ns.bind(&mut ast)?;
        }
        Ok(ast)
    }
}

fn lower_edge_inputs(decls: &mut Vec<Decl>, body: &mut Vec<Stmt>, methods: &mut [MethodDef]) {
    let edged: Vec<(String, char, SourcePos)> = decls
        .iter()
        .filter_map(|d| d.edge.map(|e| (d.name.clone(), e, d.pos)))
        .collect();
    if edged.is_empty() {
        return;
    }
    let mut head = Vec::new();
    for (name, dir, pos) in edged {
        let key = ident_key(&name);
        let edge = format!("{name}#edge");
        let was = format!("{name}#was");
        let mut rename = |e: &mut Expr| {
            if let Expr::Var {
                name: n,
                qualifier: None,
                ..
            } = e
                && ident_key(n) == key
            {
                *n = edge.clone();
            }
        };
        visit_stmts_mut(body, &mut rename, &mut |_| {}, &mut |_, _| {});
        for m in methods.iter_mut() {
            if !m.decls.iter().any(|d| ident_key(&d.name) == key) {
                visit_stmts_mut(&mut m.body, &mut rename, &mut |_| {}, &mut |_, _| {});
            }
        }
        for hidden_name in [&edge, &was] {
            decls.push(Decl {
                name: hidden_name.clone(),
                ty: DataType::Scalar("BOOL".to_owned()),
                section: "VAR".to_owned(),
                init: None,
                array_init: None,
                struct_init: None,
                constant: false,
                retain: false,
                non_retain: false,
                persistent: false,
                max_len: None,
                location: None,
                linked: None,
                edge: None,
                hidden: true,
                class_field: None,
                range: None,
                initial_type_name: None,
                block: None,
                pos,
            });
        }
        let mk_var = |n: &str| Expr::Var {
            name: n.to_owned(),
            qualifier: None,
            ref_count: 0,
            global: false,
            const_value: false,
            direct: false,
            max_len: None,
            range: None,
            enum_name: None,
            t: None,
            pos,
        };
        let mk_not = |e: Expr| Expr::Unary {
            op: "NOT".to_owned(),
            expr: Box::new(e),
            t: None,
            pos,
        };
        let value = Expr::Binary {
            op: "AND".to_owned(),
            left: Box::new(if dir == 'R' {
                mk_var(&name)
            } else {
                mk_not(mk_var(&name))
            }),
            right: Box::new(if dir == 'R' {
                mk_not(mk_var(&was))
            } else {
                mk_var(&was)
            }),
            t: None,
            pos,
        };
        head.push(Stmt::Assign {
            target: mk_var(&edge),
            value,
            anonymous_array_copy: false,
            pos,
        });
        head.push(Stmt::Assign {
            target: mk_var(&was),
            value: mk_var(&name),
            anonymous_array_copy: false,
            pos,
        });
    }
    head.append(body);
    *body = head;
}

fn parse_raw(source: &str) -> Result<(Vec<u16>, Vec<ExpTok>, Ast), String> {
    let (units, toks) = lex_export(source)?;
    let parser = ExportParser {
        units: &units,
        toks: &toks,
        p: 0,
        blocks: 0,
        inline_enums: Vec::new(),
        inline_count: 0,
        uses_bits: false,
        capacities: Vec::new(),
        diagrams: Vec::new(),
        decl_end: 0,
        plain: 0,
        ns: None,
    };
    let ast = parser.parse_program()?;
    Ok((units, toks, ast))
}

/// Parse ST/LD/SFC/FBD source for export, merging the PLCopen motion prelude
/// (marked `library: true`) whenever the program names a motion type or block.
pub fn parse_export_ast(source: &str) -> Result<(Vec<u16>, Vec<ExpTok>, Ast), String> {
    let (units, toks, mut ast) = parse_raw(source)?;
    let uses_motion = toks.iter().any(|t| {
        t.kind == TokKind::Ident
            && MOTION_LIBRARY_NAMES
                .iter()
                .any(|&m| t.value.eq_ignore_ascii_case(m))
    });
    if uses_motion {
        let (_, _, mut motion) = parse_raw(oip_plc_compiler::MOTION_ST)?;
        let taken_types: HashSet<String> = ast.type_defs.iter().map(|d| ident_key(&d.name)).collect();
        let taken_enums: HashSet<String> = ast.enum_defs.iter().map(|d| ident_key(&d.name)).collect();
        let taken_fbs: HashSet<String> = ast.fb_defs.iter().map(|d| ident_key(&d.name)).collect();
        let taken_funcs: HashSet<String> = ast.func_defs.iter().map(|d| ident_key(&d.name)).collect();
        for mut s in motion.type_defs.drain(..) {
            if !taken_types.contains(&ident_key(&s.name)) {
                s.library = true;
                ast.type_defs.push(s);
            }
        }
        for mut e in motion.enum_defs.drain(..) {
            if !taken_enums.contains(&ident_key(&e.name)) {
                e.library = true;
                ast.enum_defs.push(e);
            }
        }
        for mut f in motion.fb_defs.drain(..) {
            if !taken_fbs.contains(&ident_key(&f.name)) {
                f.library = true;
                ast.fb_defs.push(f);
            }
        }
        for mut f in motion.func_defs.drain(..) {
            if !taken_funcs.contains(&ident_key(&f.name)) {
                f.library = true;
                ast.func_defs.push(f);
            }
        }
    }
    Ok((units, toks, ast))
}

pub fn program_only(ast: &mut Ast) {
    ast.type_defs.retain(|d| !d.library);
    ast.enum_defs.retain(|d| !d.library);
    ast.func_defs.retain(|d| !d.library);
    ast.fb_defs.retain(|d| !d.library);
}
