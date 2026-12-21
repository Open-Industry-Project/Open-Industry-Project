//! Tolerant structural reader over lexed Structured Text for editor queries
//! (watch scopes, tags, UDTs, controller extraction, machine portability).
use super::{canonical_addr_token, eq_ident, is_single};
use crate::lexer::{ADDR, EOF, ERROR, IDENT, KW, NUM, OP, STRIDE, eq_ascii, lex};

pub const SCALAR_TYPES: &[&str] = &[
    "BOOL", "SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT", "BYTE", "WORD",
    "DWORD", "LWORD", "REAL", "LREAL", "TIME", "DATE", "TOD", "DT", "LTIME", "LDATE", "LTOD",
    "LDT", "STRING", "WSTRING", "USTRING", "CHAR", "WCHAR", "UCHAR",
];

pub const USER_FB_TYPES: &[&str] = &[
    "TON",
    "TOF",
    "TP",
    "RTC",
    "R_TRIG",
    "F_TRIG",
    "CTU",
    "CTD",
    "CTUD",
    "SR",
    "RS",
    "SEMA",
    "CTU_DINT",
    "CTU_LINT",
    "CTU_UDINT",
    "CTU_ULINT",
    "CTD_DINT",
    "CTD_LINT",
    "CTD_UDINT",
    "CTD_ULINT",
    "CTUD_DINT",
    "CTUD_LINT",
    "CTUD_UDINT",
    "CTUD_ULINT",
    "MUTEX",
];

pub const ALL_FB_TYPES: &[&str] = &[
    "TON",
    "TOF",
    "TP",
    "RTC",
    "R_TRIG",
    "F_TRIG",
    "CTU",
    "CTD",
    "CTUD",
    "SR",
    "RS",
    "SEMA",
    "CTU_DINT",
    "CTU_LINT",
    "CTU_UDINT",
    "CTU_ULINT",
    "CTD_DINT",
    "CTD_LINT",
    "CTD_UDINT",
    "CTD_ULINT",
    "CTUD_DINT",
    "CTUD_LINT",
    "CTUD_UDINT",
    "CTUD_ULINT",
    "AXIS_KERNEL",
    "MUTEX",
];

pub const MOTION_LIBRARY_NAMES: &[&str] = &[
    "AXIS_REF",
    "AXIS_STATE",
    "MC_DIRECTION",
    "MC_BUFFER_MODE",
    "MC_POWER",
    "MC_MOVEABSOLUTE",
    "MC_MOVERELATIVE",
    "MC_MOVEVELOCITY",
    "MC_HALT",
    "MC_STOP",
    "MC_RESET",
    "MC_HOME",
    "MC_READACTUALPOSITION",
    "MC_READACTUALVELOCITY",
    "MC_READSTATUS",
];

pub fn calendar_canonical(upper: &str) -> Option<&'static str> {
    match upper {
        "DATE" => Some("DATE"),
        "TOD" | "TIME_OF_DAY" => Some("TOD"),
        "DT" | "DATE_AND_TIME" => Some("DT"),
        "LDATE" => Some("LDATE"),
        "LTOD" | "LTIME_OF_DAY" => Some("LTOD"),
        "LDT" | "LDATE_AND_TIME" => Some("LDT"),
        _ => None,
    }
}

pub fn is_scalar_type(upper: &str) -> bool {
    SCALAR_TYPES.contains(&upper)
}

pub fn is_64bit_scalar(upper: &str) -> bool {
    matches!(upper, "LINT" | "ULINT" | "LWORD")
}

pub fn is_keyword_upper(upper: &str) -> bool {
    matches!(
        upper,
        "VAR"
            | "VAR_INPUT"
            | "VAR_OUTPUT"
            | "VAR_IN_OUT"
            | "VAR_TEMP"
            | "VAR_GLOBAL"
            | "VAR_EXTERNAL"
            | "END_VAR"
            | "CONSTANT"
            | "IF"
            | "THEN"
            | "ELSIF"
            | "ELSE"
            | "END_IF"
            | "CASE"
            | "OF"
            | "END_CASE"
            | "FOR"
            | "TO"
            | "BY"
            | "DO"
            | "END_FOR"
            | "WHILE"
            | "END_WHILE"
            | "REPEAT"
            | "UNTIL"
            | "END_REPEAT"
            | "EXIT"
            | "CONTINUE"
            | "RETURN"
            | "FUNCTION_BLOCK"
            | "END_FUNCTION_BLOCK"
            | "FUNCTION"
            | "END_FUNCTION"
            | "ARRAY"
            | "TYPE"
            | "END_TYPE"
            | "STRUCT"
            | "END_STRUCT"
            | "AND"
            | "OR"
            | "XOR"
            | "NOT"
            | "MOD"
            | "TRUE"
            | "FALSE"
            | "BOOL"
            | "SINT"
            | "INT"
            | "DINT"
            | "LINT"
            | "USINT"
            | "UINT"
            | "UDINT"
            | "ULINT"
            | "BYTE"
            | "WORD"
            | "DWORD"
            | "LWORD"
            | "REAL"
            | "LREAL"
            | "TIME"
            | "LTIME"
            | "STRING"
            | "WSTRING"
            | "USTRING"
            | "CHAR"
            | "WCHAR"
            | "UCHAR"
    )
}

pub fn is_valid_ident(s: &str) -> bool {
    let mut bytes = s.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// UTF-16 slice to String.
pub fn u16_str(source: &[u16], start: usize, end: usize) -> String {
    let s = start.min(source.len());
    let e = end.min(source.len()).max(s);
    String::from_utf16_lossy(&source[s..e])
}

/// Skip comments (`(* ... *)`, `// ...`), pragmas (`{ ... }`), and string literals (`'...'`, `"..."`).
/// Returns the new UTF-16 index (or `at` if not at text/trivia).
pub fn skip_text_u16(source: &[u16], at: usize) -> usize {
    let n = source.len();
    if at >= n {
        return at;
    }
    let ch = source[at];
    if ch == b'/' as u16 && source.get(at + 1) == Some(&(b'/' as u16)) {
        let mut i = at + 2;
        while i < n && source[i] != b'\n' as u16 {
            i += 1;
        }
        return i;
    }
    if ch == b'(' as u16 && source.get(at + 1) == Some(&(b'*' as u16)) {
        let mut i = at + 2;
        while i + 1 < n {
            if source[i] == b'*' as u16 && source[i + 1] == b')' as u16 {
                return i + 2;
            }
            i += 1;
        }
        return n;
    }
    if ch == b'{' as u16 {
        let mut i = at + 1;
        while i < n {
            if source[i] == b'}' as u16 {
                return i + 1;
            }
            i += 1;
        }
        return n;
    }
    if ch == b'\'' as u16 || ch == b'"' as u16 {
        let mut i = at + 1;
        while i < n && source[i] != b'\n' as u16 {
            if source[i] == b'$' as u16 {
                i = (i + 2).min(n);
                continue;
            }
            if source[i] == ch {
                return i + 1;
            }
            i += 1;
        }
        return i;
    }
    at
}

pub fn find_in_code_u16(
    source: &[u16],
    from: usize,
    to: usize,
    depth0: bool,
    pred: impl Fn(&[u16], usize) -> bool,
) -> Option<usize> {
    let limit = to.min(source.len());
    let mut depth: i32 = 0;
    let mut i = from;
    while i < limit {
        let past = skip_text_u16(source, i);
        if past != i {
            i = past;
            continue;
        }
        let ch = source[i];
        if (!depth0 || depth == 0) && pred(source, i) {
            return Some(i);
        }
        if ch == b'(' as u16 || ch == b'[' as u16 {
            depth += 1;
        } else if ch == b')' as u16 || ch == b']' as u16 {
            depth = (depth - 1).max(0);
        }
        i += 1;
    }
    None
}

/// Strip comments and pragmas from a UTF-16 slice (keeping string literals) and normalize whitespace.
pub fn strip_code_text(source: &[u16], from: usize, to: usize) -> String {
    let slice = &source[from.min(source.len())..to.min(source.len())];
    let mut raw: Vec<u16> = Vec::with_capacity(slice.len());
    let mut i = 0;
    while i < slice.len() {
        let past = skip_text_u16(slice, i);
        if past == i {
            raw.push(slice[i]);
            i += 1;
        } else {
            if slice[i] == b'\'' as u16 || slice[i] == b'"' as u16 {
                raw.extend_from_slice(&slice[i..past]);
            }
            i = past;
        }
    }
    let s = String::from_utf16_lossy(&raw);
    let mut out = String::with_capacity(s.len());
    let mut in_ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out.trim().to_owned()
}

/// Trailing comment on the same line after `semi_offset`, matching `tags.ts` / `udt.ts`.
pub fn trailing_description(source: &[u16], semi_offset: usize) -> (String, usize, usize) {
    let after = semi_offset + 1;
    let eol = source[after.min(source.len())..]
        .iter()
        .position(|&c| c == b'\n' as u16)
        .map_or(source.len(), |d| after + d);
    let rest = u16_str(source, after, eol);
    let trimmed_start = rest.len() - rest.trim_start_matches([' ', '\t']).len();
    let trimmed = &rest[trimmed_start..];
    if let Some(body) = trimmed.strip_prefix("(*")
        && let Some(close) = body.find("*)")
    {
        let desc = body[..close].trim().to_owned();
        let comment_len_u16: usize = rest[..trimmed_start + 2 + close + 2]
            .encode_utf16()
            .count();
        return (desc, after, after + comment_len_u16);
    }
    if let Some(body) = trimmed.strip_prefix("//") {
        let desc = body.trim().to_owned();
        // Match JS `/^[ \t]*(?:\(\*.*?\*\)|\/\/.*)/`: regex `.` excludes `\r`.
        let raw_comment = rest.trim_end_matches('\r');
        let comment_len_u16: usize = raw_comment.encode_utf16().count();
        return (desc, after, after + comment_len_u16);
    }
    (String::new(), after, after)
}

pub fn line_start_u16(source: &[u16], at: usize) -> usize {
    let end = at.min(source.len());
    source[..end]
        .iter()
        .rposition(|&c| c == b'\n' as u16)
        .map_or(0, |p| p + 1)
}

pub fn is_blank_u16(slice: &[u16]) -> bool {
    slice.iter().all(|&c| {
        c == b' ' as u16 || c == b'\t' as u16 || c == b'\r' as u16 || c == b'\n' as u16
    })
}

/// Token stream guaranteed free of lexical errors and malformed addresses.
pub struct CleanTokens {
    pub rows: Vec<[u32; STRIDE]>,
}

impl CleanTokens {
    pub fn lex(source: &[u16]) -> Option<Self> {
        let mut raw = Vec::new();
        lex(source, &mut raw);
        let chunks = raw.as_chunks::<STRIDE>().0;
        let mut rows = Vec::with_capacity(chunks.len());
        for &row in chunks {
            let [kind, start, end, ..] = row;
            if kind == ERROR {
                return None;
            }
            if kind == EOF {
                rows.push(row);
                break;
            }
            if kind == ADDR {
                let text = u16_str(source, start as usize, end as usize);
                canonical_addr_token(&text)?;
            }
            rows.push(row);
        }
        Some(Self { rows })
    }

    pub fn len(&self) -> usize {
        self.rows.len().saturating_sub(1) // exclude EOF
    }

    pub fn token_at(&self, offset: u32) -> Option<usize> {
        let slice = &self.rows[..self.len()];
        let idx = slice.partition_point(|r| r[1] < offset);
        (idx < slice.len() && slice[idx][1] == offset).then_some(idx)
    }

    pub fn word<'a>(&self, source: &'a [u16], i: usize) -> &'a [u16] {
        if i >= self.len() {
            return &[];
        }
        let [_, s, e, ..] = self.rows[i];
        &source[s as usize..e as usize]
    }

    pub fn text(&self, source: &[u16], i: usize) -> String {
        if i >= self.len() {
            return String::new();
        }
        u16_str(source, self.rows[i][1] as usize, self.rows[i][2] as usize)
    }

    pub fn upper(&self, source: &[u16], i: usize) -> String {
        self.text(source, i).to_ascii_uppercase()
    }

    pub fn is_word(&self, source: &[u16], i: usize, target: &[u8]) -> bool {
        if i >= self.len() {
            return false;
        }
        let k = self.rows[i][0];
        (k == KW || k == IDENT) && eq_ascii(self.word(source, i), target)
    }

    pub fn is_kw(&self, source: &[u16], i: usize, target: &[u8]) -> bool {
        i < self.len() && self.rows[i][0] == KW && eq_ascii(self.word(source, i), target)
    }

    pub fn is_op(&self, source: &[u16], i: usize, ch: u8) -> bool {
        i < self.len() && self.rows[i][0] == OP && is_single(source, self.rows[i], ch)
    }

    pub fn is_op2(&self, source: &[u16], i: usize, a: u8, b: u8) -> bool {
        if i >= self.len() || self.rows[i][0] != OP {
            return false;
        }
        let w = self.word(source, i);
        w.len() == 2 && w[0] == a as u16 && w[1] == b as u16
    }

    pub fn offset(&self, i: usize, source_len: usize) -> u32 {
        self.rows
            .get(i)
            .map_or(source_len as u32, |r| r[1])
    }
}

#[derive(Debug, Clone)]
pub enum TypeInfo {
    Scalar(String),
    Named(String),
    Array {
        dims: Vec<ArrayDim>,
        variable: bool,
        elem: Box<TypeInfo>,
    },
    Ref(Box<TypeInfo>),
    InlineEnum(Vec<(String, u32)>),
    Unknown,
}

#[derive(Debug, Clone)]
pub struct ArrayDim {
    pub lo: Option<i64>,
    pub hi: Option<i64>,
}

impl TypeInfo {
    pub fn named_type(&self) -> Option<&str> {
        match self {
            TypeInfo::Named(n) => Some(n),
            _ => None,
        }
    }

    pub fn collect_named(&self, out: &mut Vec<String>) {
        match self {
            TypeInfo::Named(n) => out.push(n.clone()),
            TypeInfo::Array { elem, .. } | TypeInfo::Ref(elem) => elem.collect_named(out),
            _ => {}
        }
    }
}

#[derive(Debug, Clone)]
pub struct VarDecl {
    pub name: String,
    pub offset: u32,
    pub section: String,
    pub constant: bool,
    pub location: Option<String>,
    pub type_text: String,
    pub type_info: TypeInfo,
    pub init_text: String,
    pub description: String,
    pub shared: bool,
    pub type_start: u32,
    pub type_end: u32,
    pub semi_offset: u32,
    pub comment_start: u32,
    pub comment_end: u32,
}

#[derive(Debug, Clone)]
pub struct FieldDecl {
    pub name: String,
    pub offset: u32,
    pub type_text: String,
    pub type_info: TypeInfo,
    pub description: String,
}

#[derive(Debug, Clone)]
pub struct StructDef {
    pub name: String,
    pub offset: u32,
    pub fields: Vec<FieldDecl>,
}

#[derive(Debug, Clone)]
pub struct EnumDef {
    pub name: String,
    pub offset: u32,
    pub members: Vec<(String, u32)>,
    pub inline: bool,
}

#[derive(Debug, Clone)]
pub struct SubrangeDef {
    pub name: String,
    pub offset: u32,
    pub base: String,
}

#[derive(Debug, Clone)]
pub struct AliasDef {
    pub name: String,
    pub offset: u32,
    pub target: TypeInfo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PropKind {
    Get,
    Set,
}

#[derive(Debug, Clone)]
pub struct MethodDef {
    pub name: String,
    pub property: Option<PropKind>,
    pub bodyless: bool,
    pub name_offset: u32,
    pub start: u32,
    pub end: u32,
    pub ret: Option<TypeInfo>,
    pub decls: Vec<VarDecl>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PouKind {
    Program,
    FunctionBlock,
    Class,
    Function,
    Interface,
}

#[derive(Debug, Clone)]
pub struct PouDef {
    pub kind: PouKind,
    pub name: String,
    pub kw_offset: u32,
    pub name_offset: u32,
    pub end_kw_offset: u32,
    pub end_offset: u32,
    pub body_start: u32,
    pub extends: Vec<String>,
    pub implements: Vec<String>,
    pub ret: Option<TypeInfo>,
    pub decls: Vec<VarDecl>,
    pub methods: Vec<MethodDef>,
    pub usings: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct TaskArg {
    pub name: String,
    pub val_start_tok: usize,
    pub val_end_tok: usize,
}

#[derive(Debug, Clone)]
pub struct ConfigTask {
    pub name: String,
    pub args: Vec<TaskArg>,
}

#[derive(Debug, Clone)]
pub struct ConfigConn {
    pub pin: String,
    pub pin_offset: u32,
    pub val_start_tok: usize,
    pub val_end_tok: usize,
}

#[derive(Debug, Clone)]
pub struct ConfigProgram {
    pub name: String,
    pub type_name: Option<String>,
    pub task: Option<String>,
    pub retain: bool,
    pub connections: Vec<ConfigConn>,
    pub block_tasks: Vec<(String, u32)>,
}

#[derive(Debug, Clone)]
pub struct ConfigPathEntry {
    pub start_tok: usize,
    pub has_alias: bool,
    pub init_tok: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct ConfigDef {
    pub offset: u32,
    pub resources: Vec<String>,
    pub tasks: Vec<ConfigTask>,
    pub programs: Vec<ConfigProgram>,
    pub has_access: bool,
    pub has_initials: bool,
    pub access_entries: Vec<ConfigPathEntry>,
    pub initial_entries: Vec<ConfigPathEntry>,
}

#[derive(Debug, Clone)]
pub struct ParsedStructure {
    pub has_namespaces: bool,
    pub usings: Vec<String>,
    pub type_defs: Vec<StructDef>,
    pub enum_defs: Vec<EnumDef>,
    pub subrange_defs: Vec<SubrangeDef>,
    pub alias_defs: Vec<AliasDef>,
    pub pous: Vec<PouDef>,
    pub globals: Vec<VarDecl>,
    pub decls: Vec<VarDecl>,
    pub body_start: u32,
    pub has_body: bool,
    pub configuration: Option<ConfigDef>,
    pub ladder_pous: Vec<String>,
    pub notes: bool,
}

fn is_pou_modifier(word: &[u16]) -> bool {
    eq_ascii(word, b"ABSTRACT")
        || eq_ascii(word, b"FINAL")
        || eq_ascii(word, b"PUBLIC")
        || eq_ascii(word, b"PRIVATE")
        || eq_ascii(word, b"PROTECTED")
        || eq_ascii(word, b"INTERNAL")
        || eq_ascii(word, b"OVERRIDE")
}

fn is_var_section_kw(word: &[u16]) -> bool {
    eq_ascii(word, b"VAR")
        || eq_ascii(word, b"VAR_INPUT")
        || eq_ascii(word, b"VAR_OUTPUT")
        || eq_ascii(word, b"VAR_IN_OUT")
        || eq_ascii(word, b"VAR_TEMP")
        || eq_ascii(word, b"VAR_GLOBAL")
        || eq_ascii(word, b"VAR_EXTERNAL")
}

fn is_storage_word(word: &[u16]) -> bool {
    eq_ascii(word, b"CONSTANT")
        || eq_ascii(word, b"RETAIN")
        || eq_ascii(word, b"NON_RETAIN")
        || eq_ascii(word, b"PERSISTENT")
        || eq_ascii(word, b"PUBLIC")
        || eq_ascii(word, b"PRIVATE")
        || eq_ascii(word, b"PROTECTED")
        || eq_ascii(word, b"INTERNAL")
}

struct StructReader<'a> {
    source: &'a [u16],
    toks: &'a CleanTokens,
    i: usize,
    ns: Vec<String>,
    has_namespaces: bool,
    usings: Vec<String>,
    type_defs: Vec<StructDef>,
    enum_defs: Vec<EnumDef>,
    subrange_defs: Vec<SubrangeDef>,
    alias_defs: Vec<AliasDef>,
    pous: Vec<PouDef>,
    globals: Vec<VarDecl>,
    decls: Vec<VarDecl>,
    ladder_pous: Vec<String>,
    notes: bool,
}

impl<'a> StructReader<'a> {
    fn at_eof(&self) -> bool {
        self.i >= self.toks.len()
    }

    fn kind(&self, off: usize) -> u32 {
        let idx = self.i + off;
        if idx >= self.toks.len() {
            EOF
        } else {
            self.toks.rows[idx][0]
        }
    }

    fn is_word(&self, off: usize, w: &[u8]) -> bool {
        self.toks.is_word(self.source, self.i + off, w)
    }

    fn is_kw(&self, off: usize, w: &[u8]) -> bool {
        self.toks.is_kw(self.source, self.i + off, w)
    }

    fn is_op(&self, off: usize, c: u8) -> bool {
        self.toks.is_op(self.source, self.i + off, c)
    }

    fn is_op2(&self, off: usize, a: u8, b: u8) -> bool {
        self.toks.is_op2(self.source, self.i + off, a, b)
    }

    fn cur_offset(&self) -> u32 {
        self.toks.offset(self.i, self.source.len())
    }

    fn qualify(&self, local: &str) -> String {
        if self.ns.is_empty() {
            local.to_owned()
        } else {
            format!("{}.{local}", self.ns.join("."))
        }
    }

    fn read_dotted_name(&mut self) -> Option<(String, u32)> {
        if self.kind(0) != IDENT {
            return None;
        }
        let off = self.toks.rows[self.i][1];
        let mut name = self.toks.text(self.source, self.i);
        self.i += 1;
        while self.is_op(0, b'.') && self.kind(1) == IDENT {
            self.i += 1;
            name.push('.');
            name.push_str(&self.toks.text(self.source, self.i));
            self.i += 1;
        }
        Some((name, off))
    }

    fn parse_signed_int(&mut self) -> Option<i64> {
        let mut neg = false;
        if self.is_op(0, b'-') {
            neg = true;
            self.i += 1;
        } else if self.is_op(0, b'+') {
            self.i += 1;
        }
        if self.kind(0) != NUM {
            return None;
        }
        let raw = self.toks.text(self.source, self.i).replace('_', "");
        let body = raw.split('#').next_back().unwrap_or(&raw);
        let v = body.parse::<i64>().ok()?;
        self.i += 1;
        Some(if neg { -v } else { v })
    }

    /// Parse a type specification starting at `self.i`, stopping before `;`, `:=`, `END_VAR`, `END_STRUCT`, `END_TYPE`.
    fn parse_type_info(&mut self) -> TypeInfo {
        if self.at_eof() {
            return TypeInfo::Unknown;
        }
        if self.is_word(0, b"REF_TO") {
            self.i += 1;
            return TypeInfo::Ref(Box::new(self.parse_type_info()));
        }
        if self.is_kw(0, b"ARRAY") {
            self.i += 1;
            let mut dims = Vec::new();
            let mut variable = false;
            if self.is_op(0, b'[') {
                self.i += 1;
                loop {
                    if self.is_op(0, b'*') {
                        variable = true;
                        self.i += 1;
                    } else {
                        let save = self.i;
                        let lo = self.parse_signed_int();
                        let (lo_val, hi_val) = if lo.is_some() && self.is_op2(0, b'.', b'.') {
                            self.i += 1;
                            let hi_save = self.i;
                            let hi = self.parse_signed_int();
                            if hi.is_some() && (self.is_op(0, b',') || self.is_op(0, b']')) {
                                (lo, hi)
                            } else {
                                self.i = hi_save;
                                self.skip_until_bracket_or_comma();
                                (lo, None)
                            }
                        } else {
                            self.i = save;
                            // Skip expression up to `..` then up to `,` or `]`.
                            let mut d = 0i32;
                            while !self.at_eof() {
                                if d == 0
                                    && (self.is_op2(0, b'.', b'.')
                                        || self.is_op(0, b',')
                                        || self.is_op(0, b']'))
                                {
                                    break;
                                }
                                if self.is_op(0, b'(') || self.is_op(0, b'[') {
                                    d += 1;
                                } else if self.is_op(0, b')') || self.is_op(0, b']') {
                                    d -= 1;
                                }
                                self.i += 1;
                            }
                            if self.is_op2(0, b'.', b'.') {
                                self.i += 1;
                                self.skip_until_bracket_or_comma();
                            }
                            (None, None)
                        };
                        dims.push(ArrayDim {
                            lo: lo_val,
                            hi: hi_val,
                        });
                    }
                    if self.is_op(0, b',') {
                        self.i += 1;
                    } else {
                        break;
                    }
                }
                if self.is_op(0, b']') {
                    self.i += 1;
                }
            }
            if self.is_kw(0, b"OF") {
                self.i += 1;
            }
            let elem = Box::new(self.parse_type_info());
            return TypeInfo::Array {
                dims,
                variable,
                elem,
            };
        }
        if self.is_op(0, b'(') {
            let members = self.parse_enum_members();
            return TypeInfo::InlineEnum(members);
        }
        if self.kind(0) == KW || self.kind(0) == IDENT {
            let first = self.toks.text(self.source, self.i);
            let upper = first.to_ascii_uppercase();
            self.i += 1;
            // Dotted type name `Ns.MyType`
            let mut full = first;
            while self.is_op(0, b'.') && self.kind(1) == IDENT {
                self.i += 1;
                full.push('.');
                full.push_str(&self.toks.text(self.source, self.i));
                self.i += 1;
            }
            // Optional string capacity `[20]` or `(20)` or subrange `(0..10)`
            if self.is_op(0, b'[') || self.is_op(0, b'(') {
                let open = if self.is_op(0, b'[') { b'[' } else { b'(' };
                let close = if open == b'[' { b']' } else { b')' };
                self.skip_balanced(open, close);
            }
            if !full.contains('.') && is_scalar_type(&upper) {
                return TypeInfo::Scalar(upper);
            }
            return TypeInfo::Named(full);
        }
        TypeInfo::Unknown
    }

    fn skip_until_bracket_or_comma(&mut self) {
        let mut d = 0i32;
        while !self.at_eof() {
            if d == 0 && (self.is_op(0, b',') || self.is_op(0, b']')) {
                break;
            }
            if self.is_op(0, b'(') || self.is_op(0, b'[') {
                d += 1;
            } else if self.is_op(0, b')') || self.is_op(0, b']') {
                d -= 1;
            }
            self.i += 1;
        }
    }

    fn skip_balanced(&mut self, open: u8, close: u8) {
        if !self.is_op(0, open) {
            return;
        }
        let mut depth = 0i32;
        while !self.at_eof() {
            if self.is_op(0, open) {
                depth += 1;
            } else if self.is_op(0, close) {
                depth -= 1;
                self.i += 1;
                if depth <= 0 {
                    return;
                }
                continue;
            }
            self.i += 1;
        }
    }

    fn parse_enum_members(&mut self) -> Vec<(String, u32)> {
        let mut members = Vec::new();
        if !self.is_op(0, b'(') {
            return members;
        }
        self.i += 1;
        let mut depth = 1i32;
        let mut expect_member = true;
        while !self.at_eof() && depth > 0 {
            if self.is_op(0, b'(') {
                depth += 1;
                self.i += 1;
                continue;
            }
            if self.is_op(0, b')') {
                depth -= 1;
                self.i += 1;
                continue;
            }
            if depth == 1 && expect_member && self.kind(0) == IDENT {
                members.push((self.toks.text(self.source, self.i), self.toks.rows[self.i][1]));
                expect_member = false;
                self.i += 1;
                continue;
            }
            if depth == 1 && self.is_op(0, b',') {
                expect_member = true;
                self.i += 1;
                continue;
            }
            self.i += 1;
        }
        members
    }

    fn parse_var_section(&mut self, out: &mut Vec<VarDecl>) {
        let section = self.toks.upper(self.source, self.i);
        self.i += 1;
        let mut constant = false;
        while !self.at_eof() && (self.kind(0) == KW || self.kind(0) == IDENT) {
            let w = self.toks.word(self.source, self.i);
            if eq_ascii(w, b"CONSTANT") {
                constant = true;
                self.i += 1;
            } else if is_storage_word(w) {
                self.i += 1;
            } else {
                break;
            }
        }
        while !self.at_eof() && !self.is_kw(0, b"END_VAR") {
            let mut names: Vec<(String, u32)> = Vec::new();
            while !self.at_eof() && self.kind(0) == IDENT {
                names.push((self.toks.text(self.source, self.i), self.toks.rows[self.i][1]));
                self.i += 1;
                if self.is_op(0, b',') {
                    self.i += 1;
                } else {
                    break;
                }
            }
            if names.is_empty() {
                // Recovery: skip unexpected token inside VAR block.
                self.notes = true;
                if self.is_kw(0, b"END_PROGRAM")
                    || self.is_kw(0, b"END_FUNCTION_BLOCK")
                    || self.is_kw(0, b"END_FUNCTION")
                    || self.is_word(0, b"END_CLASS")
                    || self.is_word(0, b"END_METHOD")
                {
                    return;
                }
                self.i += 1;
                continue;
            }
            let mut location = None;
            if self.is_word(0, b"AT") && self.kind(1) == ADDR {
                let raw = self.toks.text(self.source, self.i + 1);
                location = canonical_addr_token(&raw).or(Some(raw));
                self.i += 2;
            }
            if !self.is_op(0, b':') {
                self.notes = true;
                // Skip to `;` or `END_VAR`
                while !self.at_eof() && !self.is_op(0, b';') && !self.is_kw(0, b"END_VAR") {
                    self.i += 1;
                }
                if self.is_op(0, b';') {
                    self.i += 1;
                }
                continue;
            }
            let colon_off = self.toks.rows[self.i][1] as usize;
            self.i += 1;
            let type_info = self.parse_type_info();
            // Advance to `;` at depth 0 (skipping initializer or remaining type syntax).
            let mut depth = 0i32;
            while !self.at_eof() {
                if depth == 0 && (self.is_op(0, b';') || self.is_kw(0, b"END_VAR")) {
                    break;
                }
                if self.is_op(0, b'(') || self.is_op(0, b'[') {
                    depth += 1;
                } else if self.is_op(0, b')') || self.is_op(0, b']') {
                    depth = (depth - 1).max(0);
                }
                self.i += 1;
            }
            let semi_off = if self.is_op(0, b';') {
                let o = self.toks.rows[self.i][1] as usize;
                self.i += 1;
                o
            } else {
                self.notes = true;
                self.cur_offset() as usize
            };

            // Compute exact type_text, init_text, comment span matching tags.ts
            let type_start = colon_off + 1;
            let assign = find_in_code_u16(self.source, type_start, semi_off, true, |s, idx| {
                s[idx] == b':' as u16 && s.get(idx + 1) == Some(&(b'=' as u16))
            });
            let type_end = assign.unwrap_or(semi_off);
            let type_text = strip_code_text(self.source, type_start, type_end);
            let init_raw = u16_str(self.source, type_end, semi_off);
            let init_trimmed = init_raw.trim();
            let init_text = init_trimmed
                .strip_prefix(":=")
                .map_or(init_trimmed, str::trim)
                .to_owned();
            let (description, comment_start, comment_end) = trailing_description(self.source, semi_off);
            let shared = names.len() > 1;

            if let TypeInfo::InlineEnum(ref members) = type_info {
                self.enum_defs.push(EnumDef {
                    name: String::new(),
                    offset: names[0].1,
                    members: members.clone(),
                    inline: true,
                });
            }

            for (name, offset) in names {
                out.push(VarDecl {
                    name,
                    offset,
                    section: section.clone(),
                    constant,
                    location: location.clone(),
                    type_text: type_text.clone(),
                    type_info: type_info.clone(),
                    init_text: init_text.clone(),
                    description: description.clone(),
                    shared,
                    type_start: type_start as u32,
                    type_end: type_end as u32,
                    semi_offset: semi_off as u32,
                    comment_start: comment_start as u32,
                    comment_end: comment_end as u32,
                });
            }
        }
        if self.is_kw(0, b"END_VAR") {
            self.i += 1;
            if self.is_op(0, b';') {
                self.i += 1;
            }
        } else {
            self.notes = true;
        }
    }

    fn parse_var_sections(&mut self, out: &mut Vec<VarDecl>) {
        while !self.at_eof()
            && self.kind(0) == KW
            && is_var_section_kw(self.toks.word(self.source, self.i))
        {
            self.parse_var_section(out);
        }
    }

    fn parse_usings(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        while self.is_word(0, b"USING") && self.kind(1) == IDENT {
            self.has_namespaces = true;
            self.i += 1;
            loop {
                if let Some((name, _)) = self.read_dotted_name() {
                    out.push(name);
                }
                if self.is_op(0, b',') {
                    self.i += 1;
                } else {
                    break;
                }
            }
            if self.is_op(0, b';') {
                self.i += 1;
            }
        }
        out
    }

    fn parse_type_block(&mut self) {
        self.i += 1; // TYPE
        while !self.at_eof() && !self.is_kw(0, b"END_TYPE") {
            if self.kind(0) != IDENT || !self.is_op(1, b':') {
                self.notes = true;
                self.i += 1;
                continue;
            }
            let local_name = self.toks.text(self.source, self.i);
            let name = self.qualify(&local_name);
            let offset = self.toks.rows[self.i][1];
            self.i += 2; // name :

            if self.is_kw(0, b"STRUCT") {
                self.i += 1;
                let mut fields = Vec::new();
                while !self.at_eof()
                    && !self.is_kw(0, b"END_STRUCT")
                    && !self.is_kw(0, b"END_TYPE")
                {
                    let mut fnames = Vec::new();
                    while !self.at_eof() && self.kind(0) == IDENT {
                        fnames.push((self.toks.text(self.source, self.i), self.toks.rows[self.i][1]));
                        self.i += 1;
                        if self.is_op(0, b',') {
                            self.i += 1;
                        } else {
                            break;
                        }
                    }
                    if fnames.is_empty() {
                        self.notes = true;
                        self.i += 1;
                        continue;
                    }
                    if self.is_word(0, b"AT") && self.kind(1) == ADDR {
                        self.i += 2;
                    }
                    if !self.is_op(0, b':') {
                        self.notes = true;
                        while !self.at_eof()
                            && !self.is_op(0, b';')
                            && !self.is_kw(0, b"END_STRUCT")
                        {
                            self.i += 1;
                        }
                        if self.is_op(0, b';') {
                            self.i += 1;
                        }
                        continue;
                    }
                    let colon_off = self.toks.rows[self.i][1] as usize;
                    self.i += 1;
                    let ftype = self.parse_type_info();
                    let mut depth = 0i32;
                    while !self.at_eof() {
                        if depth == 0
                            && (self.is_op(0, b';')
                                || self.is_kw(0, b"END_STRUCT")
                                || self.is_kw(0, b"END_TYPE"))
                        {
                            break;
                        }
                        if self.is_op(0, b'(') || self.is_op(0, b'[') {
                            depth += 1;
                        } else if self.is_op(0, b')') || self.is_op(0, b']') {
                            depth = (depth - 1).max(0);
                        }
                        self.i += 1;
                    }
                    let semi_off = if self.is_op(0, b';') {
                        let o = self.toks.rows[self.i][1] as usize;
                        self.i += 1;
                        o
                    } else {
                        self.notes = true;
                        self.cur_offset() as usize
                    };
                    let type_start = colon_off + 1;
                    let assign =
                        find_in_code_u16(self.source, type_start, semi_off, true, |s, idx| {
                            s[idx] == b':' as u16 && s.get(idx + 1) == Some(&(b'=' as u16))
                        });
                    let type_end = assign.unwrap_or(semi_off);
                    let type_text = u16_str(self.source, type_start, type_end).trim().to_owned();
                    let (description, _, _) = trailing_description(self.source, semi_off);
                    for (fname, foff) in fnames {
                        fields.push(FieldDecl {
                            name: fname,
                            offset: foff,
                            type_text: type_text.clone(),
                            type_info: ftype.clone(),
                            description: description.clone(),
                        });
                    }
                }
                if self.is_kw(0, b"END_STRUCT") {
                    self.i += 1;
                }
                self.skip_decl_tail(b"END_TYPE");
                self.type_defs.push(StructDef {
                    name,
                    offset,
                    fields,
                });
            } else if self.is_op(0, b'(') {
                let members = self.parse_enum_members();
                self.skip_decl_tail(b"END_TYPE");
                self.enum_defs.push(EnumDef {
                    name,
                    offset,
                    members,
                    inline: false,
                });
            } else {
                // Could be `BaseType (lo..hi)` subrange, `BaseType (A, B)` typed enum, or alias!
                let base_tok = self.i;
                let base_upper = self.toks.upper(self.source, base_tok);
                let is_typed_enum_or_subrange = (self.kind(0) == KW || self.kind(0) == IDENT)
                    && self.is_op(1, b'(');
                if is_typed_enum_or_subrange {
                    // Peek inside `(` to see if it has `..` (subrange) or ident list (typed enum)
                    let mut k = self.i + 2;
                    let mut depth = 1i32;
                    let mut has_dots = false;
                    while k < self.toks.len() && depth > 0 {
                        if self.toks.is_op(self.source, k, b'(') {
                            depth += 1;
                        } else if self.toks.is_op(self.source, k, b')') {
                            depth -= 1;
                        } else if depth == 1 && self.toks.is_op2(self.source, k, b'.', b'.') {
                            has_dots = true;
                        }
                        k += 1;
                    }
                    if has_dots {
                        self.i = k;
                        self.skip_decl_tail(b"END_TYPE");
                        self.subrange_defs.push(SubrangeDef {
                            name,
                            offset,
                            base: base_upper,
                        });
                        continue;
                    } else if !matches!(base_upper.as_str(), "STRING" | "WSTRING" | "USTRING")
                        && self.toks.rows.get(self.i + 2).is_some_and(|r| r[0] == IDENT)
                    {
                        self.i += 1; // base type
                        let members = self.parse_enum_members();
                        self.skip_decl_tail(b"END_TYPE");
                        self.enum_defs.push(EnumDef {
                            name,
                            offset,
                            members,
                            inline: false,
                        });
                        continue;
                    }
                }
                let target = self.parse_type_info();
                self.skip_decl_tail(b"END_TYPE");
                self.alias_defs.push(AliasDef {
                    name,
                    offset,
                    target,
                });
            }
        }
        if self.is_kw(0, b"END_TYPE") {
            self.i += 1;
            if self.is_op(0, b';') {
                self.i += 1;
            }
        } else {
            self.notes = true;
        }
    }

    fn skip_decl_tail(&mut self, stop_kw: &[u8]) {
        let mut depth = 0i32;
        while !self.at_eof() {
            if depth == 0 && (self.is_op(0, b';') || self.is_kw(0, stop_kw)) {
                break;
            }
            if self.is_op(0, b'(') || self.is_op(0, b'[') {
                depth += 1;
            } else if self.is_op(0, b')') || self.is_op(0, b']') {
                depth = (depth - 1).max(0);
            }
            self.i += 1;
        }
        if self.is_op(0, b';') {
            self.i += 1;
        }
    }

    fn starts_member(&self) -> bool {
        (self.is_word(0, b"METHOD")
            || self.is_word(0, b"PROPERTY_GET")
            || self.is_word(0, b"PROPERTY_SET"))
            && matches!(self.kind(1), IDENT | KW)
    }

    fn parse_method(&mut self, interface_only: bool) -> MethodDef {
        let property = if self.is_word(0, b"PROPERTY_GET") {
            Some(PropKind::Get)
        } else if self.is_word(0, b"PROPERTY_SET") {
            Some(PropKind::Set)
        } else {
            None
        };
        let kw_offset = self.toks.rows[self.i][1];
        let start = kw_offset;
        self.i += 1;
        while !self.at_eof()
            && matches!(self.kind(0), IDENT | KW)
            && is_pou_modifier(self.toks.word(self.source, self.i))
            && matches!(self.kind(1), IDENT | KW)
        {
            self.i += 1;
        }
        let name = self.toks.text(self.source, self.i);
        let name_offset = self.cur_offset();
        if !self.at_eof() {
            self.i += 1;
        }
        let ret = if self.is_op(0, b':') {
            self.i += 1;
            Some(self.parse_type_info())
        } else {
            None
        };
        let mut decls = Vec::new();
        self.parse_var_sections(&mut decls);
        let end_kw: &[u8] = if property.is_some() {
            b"END_PROPERTY"
        } else {
            b"END_METHOD"
        };
        let bodyless = interface_only || self.is_word(0, end_kw);
        while !self.at_eof()
            && !self.is_word(0, end_kw)
            && !self.is_kw(0, b"END_FUNCTION_BLOCK")
            && !self.is_word(0, b"END_CLASS")
            && !self.is_word(0, b"END_INTERFACE")
        {
            self.i += 1;
        }
        let end = if self.is_word(0, end_kw) {
            let e = self.toks.rows[self.i][2];
            self.i += 1;
            if self.is_op(0, b';') {
                self.i += 1;
            }
            e
        } else {
            self.notes = true;
            self.cur_offset()
        };
        MethodDef {
            name,
            property,
            bodyless,
            name_offset,
            start,
            end,
            ret,
            decls,
        }
    }

    fn parse_pou(&mut self, kind: PouKind) {
        let kw_offset = self.toks.rows[self.i][1];
        self.i += 1;
        // Skip modifiers on FUNCTION_BLOCK / CLASS
        if matches!(kind, PouKind::FunctionBlock | PouKind::Class) {
            while !self.at_eof()
                && matches!(self.kind(0), IDENT | KW)
                && is_pou_modifier(self.toks.word(self.source, self.i))
                && self.kind(1) == IDENT
            {
                self.i += 1;
            }
        }
        let local_name = self.toks.text(self.source, self.i);
        let name_offset = self.cur_offset();
        let name = self.qualify(&local_name);
        if !self.at_eof() {
            self.i += 1;
        }
        let mut ret = None;
        let mut extends = Vec::new();
        let mut implements = Vec::new();
        if kind == PouKind::Function && self.is_op(0, b':') {
            self.i += 1;
            ret = Some(self.parse_type_info());
        } else if matches!(kind, PouKind::FunctionBlock | PouKind::Class | PouKind::Interface) {
            loop {
                if self.is_word(0, b"EXTENDS") && self.kind(1) == IDENT {
                    self.i += 1;
                    loop {
                        if let Some((base, _)) = self.read_dotted_name() {
                            extends.push(base);
                        }
                        if self.is_op(0, b',') {
                            self.i += 1;
                        } else {
                            break;
                        }
                    }
                } else if self.is_word(0, b"IMPLEMENTS") && self.kind(1) == IDENT {
                    self.i += 1;
                    loop {
                        if let Some((iface, _)) = self.read_dotted_name() {
                            implements.push(iface);
                        }
                        if self.is_op(0, b',') {
                            self.i += 1;
                        } else {
                            break;
                        }
                    }
                } else {
                    break;
                }
            }
        }
        let usings = self.parse_usings();
        let mut decls = Vec::new();
        if kind != PouKind::Interface {
            self.parse_var_sections(&mut decls);
        }
        let body_start = self.cur_offset();
        let end_kw: &[u8] = match kind {
            PouKind::Program => b"END_PROGRAM",
            PouKind::FunctionBlock => b"END_FUNCTION_BLOCK",
            PouKind::Class => b"END_CLASS",
            PouKind::Function => b"END_FUNCTION",
            PouKind::Interface => b"END_INTERFACE",
        };
        let mut methods = Vec::new();
        let mut in_ladder = false;
        while !self.at_eof() && !self.is_word(0, end_kw) {
            if matches!(kind, PouKind::FunctionBlock | PouKind::Class | PouKind::Interface)
                && self.starts_member()
            {
                let m = self.parse_method(kind == PouKind::Interface);
                methods.push(m);
                continue;
            }
            if !in_ladder && self.is_word(0, b"LADDER") {
                in_ladder = true;
                self.ladder_pous.push(name.clone());
            } else if in_ladder && self.is_word(0, b"END_LADDER") {
                in_ladder = false;
            }
            self.i += 1;
        }
        let (end_kw_offset, end_offset) = if self.is_word(0, end_kw) {
            let s = self.toks.rows[self.i][1];
            let e = self.toks.rows[self.i][2];
            self.i += 1;
            if self.is_op(0, b';') {
                self.i += 1;
            }
            (s, e)
        } else {
            self.notes = true;
            let e = self.source.len() as u32;
            (e, e)
        };
        self.pous.push(PouDef {
            kind,
            name,
            kw_offset,
            name_offset,
            end_kw_offset,
            end_offset,
            body_start,
            extends,
            implements,
            ret,
            decls,
            methods,
            usings,
        });
    }

    fn parse_configuration(&mut self) -> ConfigDef {
        let offset = self.toks.rows[self.i][1];
        self.i += 1; // CONFIGURATION
        if self.kind(0) == IDENT {
            self.i += 1;
        }
        self.parse_configuration_body(offset)
    }

    fn parse_configuration_body(&mut self, offset: u32) -> ConfigDef {
        let mut resources = Vec::new();
        let mut tasks = Vec::new();
        let mut programs = Vec::new();
        let mut has_access = false;
        let mut has_initials = false;
        let mut access_entries = Vec::new();
        let mut initial_entries = Vec::new();

        while !self.at_eof() && !self.is_word(0, b"END_CONFIGURATION") {
            if self.is_kw(0, b"VAR_GLOBAL") {
                let mut g = Vec::new();
                self.parse_var_section(&mut g);
                self.globals.extend(g);
                continue;
            }
            if self.is_word(0, b"VAR_ACCESS") {
                has_access = true;
                self.i += 1;
                while !self.at_eof() && !self.is_kw(0, b"END_VAR") {
                    let start_tok = self.i;
                    if self.kind(0) == IDENT && self.is_op(1, b':') {
                        access_entries.push(ConfigPathEntry {
                            start_tok,
                            has_alias: true,
                            init_tok: None,
                        });
                    }
                    while !self.at_eof() && !self.is_op(0, b';') && !self.is_kw(0, b"END_VAR") {
                        self.i += 1;
                    }
                    if self.is_op(0, b';') {
                        self.i += 1;
                    }
                }
                if self.is_kw(0, b"END_VAR") {
                    self.i += 1;
                    if self.is_op(0, b';') {
                        self.i += 1;
                    }
                }
                continue;
            }
            if self.is_word(0, b"VAR_CONFIG") {
                has_initials = true;
                self.i += 1;
                while !self.at_eof() && !self.is_kw(0, b"END_VAR") {
                    let start_tok = self.i;
                    let mut init_tok = None;
                    let mut depth = 0i32;
                    while !self.at_eof() && !(depth == 0 && (self.is_op(0, b';') || self.is_kw(0, b"END_VAR"))) {
                        if depth == 0 && self.is_op2(0, b':', b'=') && init_tok.is_none() {
                            init_tok = Some(self.i + 1);
                        }
                        if self.is_op(0, b'(') || self.is_op(0, b'[') {
                            depth += 1;
                        } else if self.is_op(0, b')') || self.is_op(0, b']') {
                            depth = (depth - 1).max(0);
                        }
                        self.i += 1;
                    }
                    if self.toks.rows.get(start_tok).is_some_and(|r| r[0] == IDENT) {
                        initial_entries.push(ConfigPathEntry {
                            start_tok,
                            has_alias: false,
                            init_tok,
                        });
                    }
                    if self.is_op(0, b';') {
                        self.i += 1;
                    }
                }
                if self.is_kw(0, b"END_VAR") {
                    self.i += 1;
                    if self.is_op(0, b';') {
                        self.i += 1;
                    }
                }
                continue;
            }
            if self.is_word(0, b"RESOURCE") && self.kind(1) == IDENT {
                resources.push(self.toks.text(self.source, self.i + 1));
                self.i += 2;
                if self.is_word(0, b"ON") && self.kind(1) == IDENT {
                    self.i += 2;
                }
                continue;
            }
            if self.is_word(0, b"END_RESOURCE") {
                self.i += 1;
                if self.is_op(0, b';') {
                    self.i += 1;
                }
                continue;
            }
            if self.is_word(0, b"TASK") && self.kind(1) == IDENT {
                let name = self.toks.text(self.source, self.i + 1);
                self.i += 2;
                let mut args = Vec::new();
                if self.is_op(0, b'(') {
                    self.i += 1;
                    while !self.at_eof() && !self.is_op(0, b')') {
                        if self.kind(0) == IDENT && self.is_op2(1, b':', b'=') {
                            let arg_name = self.toks.upper(self.source, self.i);
                            self.i += 2;
                            let val_start = self.i;
                            let mut d = 0i32;
                            while !self.at_eof() {
                                if d == 0 && (self.is_op(0, b',') || self.is_op(0, b')')) {
                                    break;
                                }
                                if self.is_op(0, b'(') || self.is_op(0, b'[') {
                                    d += 1;
                                } else if self.is_op(0, b')') || self.is_op(0, b']') {
                                    d -= 1;
                                }
                                self.i += 1;
                            }
                            args.push(TaskArg {
                                name: arg_name,
                                val_start_tok: val_start,
                                val_end_tok: self.i,
                            });
                            if self.is_op(0, b',') {
                                self.i += 1;
                            }
                        } else {
                            self.i += 1;
                        }
                    }
                    if self.is_op(0, b')') {
                        self.i += 1;
                    }
                }
                if self.is_op(0, b';') {
                    self.i += 1;
                }
                tasks.push(ConfigTask { name, args });
                continue;
            }
            if self.is_word(0, b"PROGRAM") && self.kind(1) == IDENT {
                self.i += 1;
                let mut retain = false;
                if (self.is_word(0, b"RETAIN") || self.is_word(0, b"NON_RETAIN"))
                    && self.kind(1) == IDENT
                {
                    retain = self.is_word(0, b"RETAIN");
                    self.i += 1;
                }
                let inst_name = self.toks.text(self.source, self.i);
                self.i += 1;
                let mut task = None;
                if self.is_word(0, b"WITH") && self.kind(1) == IDENT {
                    task = Some(self.toks.text(self.source, self.i + 1));
                    self.i += 2;
                }
                let mut type_name = None;
                let mut connections = Vec::new();
                let mut block_tasks = Vec::new();
                if self.is_op(0, b':') {
                    self.i += 1;
                    if self.kind(0) == IDENT {
                        type_name = Some(self.toks.text(self.source, self.i));
                        self.i += 1;
                    }
                    if self.is_op(0, b'(') {
                        self.i += 1;
                        while !self.at_eof() && !self.is_op(0, b')') {
                            if self.kind(0) == IDENT {
                                let pin = self.toks.text(self.source, self.i);
                                let pin_off = self.toks.rows[self.i][1];
                                self.i += 1;
                                if self.is_word(0, b"WITH") && self.kind(1) == IDENT {
                                    block_tasks.push((pin, pin_off));
                                    self.i += 2;
                                } else if self.is_op2(0, b':', b'=') || self.is_op2(0, b'=', b'>') {
                                    self.i += 1;
                                    let val_start = self.i;
                                    let mut d = 0i32;
                                    while !self.at_eof() {
                                        if d == 0 && (self.is_op(0, b',') || self.is_op(0, b')')) {
                                            break;
                                        }
                                        if self.is_op(0, b'(') || self.is_op(0, b'[') {
                                            d += 1;
                                        } else if self.is_op(0, b')') || self.is_op(0, b']') {
                                            d -= 1;
                                        }
                                        self.i += 1;
                                    }
                                    connections.push(ConfigConn {
                                        pin,
                                        pin_offset: pin_off,
                                        val_start_tok: val_start,
                                        val_end_tok: self.i,
                                    });
                                }
                                if self.is_op(0, b',') {
                                    self.i += 1;
                                }
                            } else {
                                self.i += 1;
                            }
                        }
                        if self.is_op(0, b')') {
                            self.i += 1;
                        }
                    }
                }
                if self.is_op(0, b';') {
                    self.i += 1;
                }
                programs.push(ConfigProgram {
                    name: inst_name,
                    type_name,
                    task,
                    retain,
                    connections,
                    block_tasks,
                });
                continue;
            }
            self.i += 1;
        }
        if self.is_word(0, b"END_CONFIGURATION") {
            self.i += 1;
            if self.is_op(0, b';') {
                self.i += 1;
            }
        } else {
            self.notes = true;
        }
        ConfigDef {
            offset,
            resources,
            tasks,
            programs,
            has_access,
            has_initials,
            access_entries,
            initial_entries,
        }
    }
}

pub fn parse_structure(source: &[u16], toks: &CleanTokens) -> ParsedStructure {
    let mut r = StructReader {
        source,
        toks,
        i: 0,
        ns: Vec::new(),
        has_namespaces: false,
        usings: Vec::new(),
        type_defs: Vec::new(),
        enum_defs: Vec::new(),
        subrange_defs: Vec::new(),
        alias_defs: Vec::new(),
        pous: Vec::new(),
        globals: Vec::new(),
        decls: Vec::new(),
        ladder_pous: Vec::new(),
        notes: false,
    };
    let mut configuration: Option<ConfigDef> = None;

    // Leading declarations: NAMESPACE, USING, TYPE, VAR_GLOBAL, FUNCTION_BLOCK, CLASS, INTERFACE, FUNCTION, PROGRAM, CONFIGURATION
    while !r.at_eof() {
        if r.is_word(0, b"NAMESPACE") && r.kind(1) == IDENT {
            r.has_namespaces = true;
            r.i += 1;
            if let Some((path, _)) = r.read_dotted_name() {
                r.ns.push(path);
            }
            continue;
        }
        if !r.ns.is_empty() && r.is_word(0, b"END_NAMESPACE") {
            r.ns.pop();
            r.i += 1;
            if r.is_op(0, b';') {
                r.i += 1;
            }
            continue;
        }
        if r.is_word(0, b"USING") && r.kind(1) == IDENT {
            let u = r.parse_usings();
            r.usings.extend(u);
            continue;
        }
        if r.is_kw(0, b"TYPE") {
            r.parse_type_block();
            continue;
        }
        if r.is_kw(0, b"VAR_GLOBAL") {
            let mut g = Vec::new();
            r.parse_var_section(&mut g);
            r.globals.extend(g);
            continue;
        }
        if r.is_kw(0, b"FUNCTION_BLOCK") {
            r.parse_pou(PouKind::FunctionBlock);
            continue;
        }
        if r.is_word(0, b"CLASS") && r.kind(1) == IDENT {
            r.parse_pou(PouKind::Class);
            continue;
        }
        if r.is_word(0, b"INTERFACE") && r.kind(1) == IDENT {
            r.parse_pou(PouKind::Interface);
            continue;
        }
        if r.is_kw(0, b"FUNCTION") {
            r.parse_pou(PouKind::Function);
            continue;
        }
        if r.is_word(0, b"PROGRAM") && r.kind(1) == IDENT {
            r.parse_pou(PouKind::Program);
            continue;
        }
        if r.ns.is_empty() && r.is_word(0, b"CONFIGURATION") && r.kind(1) == IDENT {
            let cfg = r.parse_configuration();
            if configuration.is_none() {
                configuration = Some(cfg);
            } else {
                r.notes = true;
            }
            continue;
        }
        if !r.ns.is_empty() {
            r.notes = true;
            r.i += 1;
            continue;
        }
        break;
    }

    // Top-level VAR sections (controller tags / implicit program variables)
    let mut top_decls = Vec::new();
    r.parse_var_sections(&mut top_decls);
    r.decls.extend(top_decls);
    let body_start = r.cur_offset();

    // Top-level statements up to trailing CONFIGURATION or EOF
    let mut has_body = false;
    let mut in_ladder = false;
    while !r.at_eof() {
        if r.is_word(0, b"CONFIGURATION") && r.kind(1) == IDENT {
            let cfg = r.parse_configuration();
            if configuration.is_none() {
                configuration = Some(cfg);
            } else {
                r.notes = true;
            }
            break;
        }
        if !in_ladder && r.is_word(0, b"LADDER") {
            in_ladder = true;
            r.ladder_pous.push(String::new());
            has_body = true;
        } else if in_ladder && r.is_word(0, b"END_LADDER") {
            in_ladder = false;
        } else if !r.is_op(0, b';') {
            has_body = true;
        }
        r.i += 1;
    }

    if !r.at_eof() {
        r.notes = true;
    }

    ParsedStructure {
        has_namespaces: r.has_namespaces,
        usings: r.usings,
        type_defs: r.type_defs,
        enum_defs: r.enum_defs,
        subrange_defs: r.subrange_defs,
        alias_defs: r.alias_defs,
        pous: r.pous,
        globals: r.globals,
        decls: r.decls,
        body_start,
        has_body,
        configuration,
        ladder_pous: r.ladder_pous,
        notes: r.notes,
    }
}

/// Top-level POU/TYPE/CONFIGURATION spans from tokens, matching `tags.ts` `topLevelSpans`.
#[derive(Debug, Clone)]
pub struct TopSpan {
    pub kind: TopSpanKind,
    pub name: String,
    pub start: u32,
    pub end: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TopSpanKind {
    Pou,
    Type,
    Configuration,
}

pub fn pou_name_index(source: &[u16], toks: &CleanTokens, start: usize) -> usize {
    let mut i = start + 1;
    if toks.is_word(source, start, b"FUNCTION_BLOCK") || toks.is_word(source, start, b"CLASS") {
        while i + 1 < toks.len()
            && matches!(toks.rows[i][0], IDENT | KW)
            && is_pou_modifier(toks.word(source, i))
            && toks.rows[i + 1][0] == IDENT
        {
            i += 1;
        }
    }
    i
}

pub fn top_level_spans(source: &[u16], toks: &CleanTokens) -> Vec<TopSpan> {
    let mut out = Vec::new();
    let n = toks.len();
    let mut i = 0;
    while i < n {
        let [kind, start, ..] = toks.rows[i];
        let w = toks.word(source, i);
        let named = i + 1 < n && toks.rows[i + 1][0] == IDENT;
        let close: Option<(&[u8], TopSpanKind)> = if kind == KW && eq_ascii(w, b"FUNCTION_BLOCK") {
            Some((b"END_FUNCTION_BLOCK", TopSpanKind::Pou))
        } else if kind == KW && eq_ascii(w, b"FUNCTION") {
            Some((b"END_FUNCTION", TopSpanKind::Pou))
        } else if kind == KW && eq_ascii(w, b"TYPE") {
            Some((b"END_TYPE", TopSpanKind::Type))
        } else if kind == IDENT && eq_ascii(w, b"CLASS") && named {
            Some((b"END_CLASS", TopSpanKind::Pou))
        } else if kind == IDENT && eq_ascii(w, b"INTERFACE") && named {
            Some((b"END_INTERFACE", TopSpanKind::Pou))
        } else if kind == IDENT && eq_ascii(w, b"PROGRAM") && named {
            Some((b"END_PROGRAM", TopSpanKind::Pou))
        } else if kind == IDENT && eq_ascii(w, b"CONFIGURATION") && named {
            Some((b"END_CONFIGURATION", TopSpanKind::Configuration))
        } else {
            None
        };
        let Some((end_kw, span_kind)) = close else {
            i += 1;
            continue;
        };
        let mut j = i + 1;
        while j < n && !toks.is_word(source, j, end_kw) {
            j += 1;
        }
        let end = if j < n {
            toks.rows[j][2]
        } else {
            u32::MAX
        };
        let name = if span_kind == TopSpanKind::Type {
            String::new()
        } else {
            let ni = pou_name_index(source, toks, i);
            toks.text(source, ni)
        };
        out.push(TopSpan {
            kind: span_kind,
            name,
            start,
            end,
        });
        i = j + 1;
    }
    out
}

/// Rename every identifier token matching `from` (ASCII case-insensitive) to `to`.
pub fn rename_ident_tokens(source: &[u16], from: &str, to: &str) -> String {
    let Some(toks) = CleanTokens::lex(source) else {
        return String::from_utf16_lossy(source);
    };
    let from_u16: Vec<u16> = from.encode_utf16().collect();
    let to_u16: Vec<u16> = to.encode_utf16().collect();
    let mut out: Vec<u16> = Vec::with_capacity(source.len());
    let mut cursor = 0usize;
    for &[kind, start, end, ..] in &toks.rows[..toks.len()] {
        if kind == IDENT && eq_ident(&source[start as usize..end as usize], &from_u16) {
            out.extend_from_slice(&source[cursor..start as usize]);
            out.extend_from_slice(&to_u16);
            cursor = end as usize;
        }
    }
    out.extend_from_slice(&source[cursor..]);
    String::from_utf16_lossy(&out)
}

/// Case-insensitive ASCII check for whether a UTF-16 token matches a string.
pub fn eq_str_ci(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}
