//! LD, SFC, and FBD diagram queries, validation, and user POU catalog extraction.
use super::json::{JsonOut, JsonVal};
use super::structure::{
    CleanTokens, ParsedStructure, PouDef, PouKind, TypeInfo, eq_str_ci, parse_structure, u16_str,
};
use crate::diagram_source::{formals as builtin_formals, validation as builtin_validation};
use crate::lexer::{ADDR, EOF, IDENT, KW, NUM, OP, QUALIFIED, STR, eq_ascii};
use crate::{Scalar, standard_records};
use std::collections::HashSet;

// ── Shared helpers ─────────────────────────────────────────────────────────

#[derive(Clone, Copy)]
struct Pos {
    offset: u32,
    line: u32,
    col: u32,
}

impl Pos {
    fn from_row(row: [u32; 5]) -> Self {
        Self {
            offset: row[1],
            line: row[3],
            col: row[4],
        }
    }

    fn write_json(self, out: &mut JsonOut) {
        out.raw("{\"offset\":");
        out.u32(self.offset);
        out.raw(",\"line\":");
        out.u32(self.line);
        out.raw(",\"col\":");
        out.u32(self.col);
        out.ch('}');
    }
}

struct Diag {
    pos: Pos,
    length: u32,
    message: String,
}

impl Diag {
    fn write_json(&self, out: &mut JsonOut) {
        out.raw("{\"pos\":");
        self.pos.write_json(out);
        out.raw(",\"length\":");
        out.u32(self.length);
        out.raw(",\"message\":");
        out.str(&self.message);
        out.ch('}');
    }
}

/// Extract comment lines between two positions, matching `ladderPrint.ts` `commentText`.
fn comment_text(trivia: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let bytes = trivia.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'/') {
            i += 2;
            let start = i;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            lines.push(trivia[start..i].trim().to_owned());
            continue;
        }
        if bytes[i] == b'(' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            let start = i;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b')') {
                i += 1;
            }
            let body = &trivia[start..i];
            for l in body.split('\n') {
                lines.push(l.trim().to_owned());
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            let start = i;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            let body = &trivia[start..i];
            for l in body.split('\n') {
                lines.push(l.trim().to_owned());
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        i += 1;
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    while lines.first().is_some_and(|l| l.is_empty()) {
        lines.remove(0);
    }
    lines.join("\n")
}

struct FreshTemps {
    spelled: HashSet<String>,
}

impl FreshTemps {
    fn new(source: &[u16], toks: &CleanTokens) -> Self {
        let mut spelled = HashSet::new();
        for i in 0..toks.len() {
            if toks.rows[i][0] == IDENT {
                spelled.insert(toks.upper(source, i));
            }
        }
        Self { spelled }
    }

    fn next(&mut self, stem: &str) -> String {
        for n in 1usize.. {
            let name = format!("{stem}{n}");
            if self.spelled.insert(name.to_ascii_uppercase()) {
                return name;
            }
        }
        unreachable!()
    }
}

fn type_info_name(t: &TypeInfo) -> String {
    match t {
        TypeInfo::Scalar(s) => s.clone(),
        TypeInfo::Named(n) => n.clone(),
        TypeInfo::Array { elem, .. } => format!("ARRAY OF {}", type_info_name(elem)),
        TypeInfo::Ref(inner) => format!("REF_TO {}", type_info_name(inner)),
        TypeInfo::InlineEnum(_) | TypeInfo::Unknown => String::new(),
    }
}

fn is_generic_bool_family(upper: &str) -> bool {
    matches!(upper, "ANY" | "ANY_ELEMENTARY" | "ANY_BIT")
}

// ── Lightweight ST expression/place/statement validators ───────────────────

struct TokCursor<'a> {
    source: &'a [u16],
    toks: &'a CleanTokens,
    p: usize,
    end: usize,
}

impl<'a> TokCursor<'a> {
    fn new(source: &'a [u16], toks: &'a CleanTokens, p: usize, end: usize) -> Self {
        Self {
            source,
            toks,
            p,
            end: end.min(toks.len()),
        }
    }

    fn at_end(&self) -> bool {
        self.p >= self.end
    }

    fn kind(&self, off: usize) -> u32 {
        let i = self.p + off;
        if i >= self.end {
            EOF
        } else {
            self.toks.rows[i][0]
        }
    }

    fn pos(&self, off: usize) -> Pos {
        let i = (self.p + off).min(self.toks.rows.len().saturating_sub(1));
        Pos::from_row(self.toks.rows[i])
    }

    fn text(&self, off: usize) -> String {
        let i = self.p + off;
        if i >= self.end {
            String::new()
        } else {
            self.toks.text(self.source, i)
        }
    }

    fn upper(&self, off: usize) -> String {
        self.text(off).to_ascii_uppercase()
    }

    fn is_word(&self, off: usize, w: &[u8]) -> bool {
        let i = self.p + off;
        i < self.end && self.toks.is_word(self.source, i, w)
    }

    fn is_kw(&self, off: usize, w: &[u8]) -> bool {
        let i = self.p + off;
        i < self.end && self.toks.is_kw(self.source, i, w)
    }

    fn is_op(&self, off: usize, c: u8) -> bool {
        let i = self.p + off;
        i < self.end && self.toks.is_op(self.source, i, c)
    }

    fn is_op2(&self, off: usize, a: u8, b: u8) -> bool {
        let i = self.p + off;
        i < self.end && self.toks.is_op2(self.source, i, a, b)
    }

    fn token_end(&self, idx: usize) -> u32 {
        self.toks.rows[idx][2]
    }

    fn err(&self, msg: String) -> Diag {
        let pos = self.pos(0);
        let len = if self.p < self.end {
            (self.toks.rows[self.p][2] - self.toks.rows[self.p][1]).max(1)
        } else {
            1
        };
        Diag {
            pos,
            length: len,
            message: msg,
        }
    }

    fn eat_op(&mut self, c: u8) -> Result<Pos, Diag> {
        if self.is_op(0, c) {
            let p = self.pos(0);
            self.p += 1;
            Ok(p)
        } else {
            Err(self.err(format!("expected '{}'", c as char)))
        }
    }

    fn eat_op2(&mut self, a: u8, b: u8) -> Result<Pos, Diag> {
        if self.is_op2(0, a, b) {
            let p = self.pos(0);
            self.p += 1;
            Ok(p)
        } else {
            Err(self.err(format!("expected '{}{}'", a as char, b as char)))
        }
    }

    fn eat_word(&mut self, w: &[u8]) -> Result<(Pos, u32), Diag> {
        if self.is_word(0, w) {
            let p = self.pos(0);
            let e = self.token_end(self.p);
            self.p += 1;
            Ok((p, e))
        } else {
            Err(self.err(format!("expected '{}'", String::from_utf8_lossy(w))))
        }
    }

    fn eat_ident(&mut self, expected: &str) -> Result<(String, Pos), Diag> {
        if self.kind(0) == IDENT {
            let s = self.text(0);
            let p = self.pos(0);
            self.p += 1;
            Ok((s, p))
        } else {
            Err(self.err(format!("expected {expected}")))
        }
    }

    /// Parse an access chain after the initial identifier (`a.b[i, j].0^`).
    fn parse_access_tail(&mut self, last_name: &mut Option<String>) -> Result<(), Diag> {
        loop {
            if self.is_op(0, b'.') {
                self.p += 1;
                if self.kind(0) == IDENT {
                    *last_name = Some(self.text(0));
                    self.p += 1;
                } else if self.kind(0) == NUM {
                    // Bit selector like `Word.0`
                    self.p += 1;
                } else if self.kind(0) == ADDR {
                    // Partial access like `Word.%X0`
                    self.p += 1;
                } else {
                    return Err(self.err("expected member name after '.'".to_owned()));
                }
            } else if self.is_op(0, b'[') {
                self.p += 1;
                self.parse_expr()?;
                while self.is_op(0, b',') {
                    self.p += 1;
                    self.parse_expr()?;
                }
                self.eat_op(b']')?;
            } else if self.is_op(0, b'^') {
                self.p += 1;
            } else {
                break;
            }
        }
        Ok(())
    }

    fn parse_expr(&mut self) -> Result<(), Diag> {
        self.parse_or()
    }

    fn parse_or(&mut self) -> Result<(), Diag> {
        self.parse_xor()?;
        while self.is_kw(0, b"OR") {
            self.p += 1;
            self.parse_xor()?;
        }
        Ok(())
    }

    fn parse_xor(&mut self) -> Result<(), Diag> {
        self.parse_and()?;
        while self.is_kw(0, b"XOR") {
            self.p += 1;
            self.parse_and()?;
        }
        Ok(())
    }

    fn parse_and(&mut self) -> Result<(), Diag> {
        self.parse_cmp()?;
        while self.is_kw(0, b"AND") || self.is_op(0, b'&') {
            self.p += 1;
            self.parse_cmp()?;
        }
        Ok(())
    }

    fn parse_cmp(&mut self) -> Result<(), Diag> {
        self.parse_add()?;
        while self.is_op(0, b'=')
            || self.is_op(0, b'<')
            || self.is_op(0, b'>')
            || self.is_op2(0, b'<', b'>')
            || self.is_op2(0, b'<', b'=')
            || self.is_op2(0, b'>', b'=')
        {
            self.p += 1;
            self.parse_add()?;
        }
        Ok(())
    }

    fn parse_add(&mut self) -> Result<(), Diag> {
        self.parse_mul()?;
        while self.is_op(0, b'+') || self.is_op(0, b'-') {
            self.p += 1;
            self.parse_mul()?;
        }
        Ok(())
    }

    fn parse_mul(&mut self) -> Result<(), Diag> {
        self.parse_pow()?;
        while self.is_op(0, b'*') || self.is_op(0, b'/') || self.is_kw(0, b"MOD") {
            self.p += 1;
            self.parse_pow()?;
        }
        Ok(())
    }

    fn parse_pow(&mut self) -> Result<(), Diag> {
        self.parse_unary()?;
        while self.is_op2(0, b'*', b'*') {
            self.p += 1;
            self.parse_unary()?;
        }
        Ok(())
    }

    fn parse_unary(&mut self) -> Result<(), Diag> {
        if self.is_kw(0, b"NOT") || self.is_op(0, b'-') || self.is_op(0, b'+') {
            self.p += 1;
            return self.parse_unary();
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<(), Diag> {
        if self.at_end() {
            return Err(self.err("expected expression".to_owned()));
        }
        if self.is_op(0, b'(') {
            self.p += 1;
            self.parse_expr()?;
            self.eat_op(b')')?;
            return Ok(());
        }
        match self.kind(0) {
            NUM | STR | ADDR | QUALIFIED => {
                self.p += 1;
                Ok(())
            }
            KW if self.is_kw(0, b"TRUE") || self.is_kw(0, b"FALSE") => {
                self.p += 1;
                Ok(())
            }
            IDENT => {
                self.p += 1;
                let mut dummy = None;
                self.parse_access_tail(&mut dummy)?;
                if self.is_op(0, b'(') {
                    self.parse_call_args()?;
                    self.parse_access_tail(&mut dummy)?;
                }
                Ok(())
            }
            _ => Err(self.err(format!("unexpected '{}'", self.text(0)))),
        }
    }

    fn parse_call_args(&mut self) -> Result<(), Diag> {
        self.eat_op(b'(')?;
        if !self.is_op(0, b')') {
            loop {
                if self.kind(0) == IDENT
                    && (self.is_op2(1, b':', b'=') || self.is_op2(1, b'=', b'>'))
                {
                    self.p += 2;
                    if !self.is_op(0, b',') && !self.is_op(0, b')') {
                        self.parse_expr()?;
                    }
                } else {
                    self.parse_expr()?;
                }
                if self.is_op(0, b',') {
                    self.p += 1;
                } else {
                    break;
                }
            }
        }
        self.eat_op(b')')?;
        Ok(())
    }

    fn parse_stmt_list(&mut self, stop: impl Fn(&Self) -> bool) -> Result<(), Diag> {
        while !self.at_end() && !stop(self) {
            self.parse_stmt()?;
        }
        Ok(())
    }

    fn parse_stmt(&mut self) -> Result<(), Diag> {
        if self.is_op(0, b';') {
            self.p += 1;
            return Ok(());
        }
        if self.is_kw(0, b"IF") {
            self.p += 1;
            self.parse_expr()?;
            self.eat_word(b"THEN")?;
            self.parse_stmt_list(|c| {
                c.is_kw(0, b"ELSIF") || c.is_kw(0, b"ELSE") || c.is_kw(0, b"END_IF")
            })?;
            while self.is_kw(0, b"ELSIF") {
                self.p += 1;
                self.parse_expr()?;
                self.eat_word(b"THEN")?;
                self.parse_stmt_list(|c| {
                    c.is_kw(0, b"ELSIF") || c.is_kw(0, b"ELSE") || c.is_kw(0, b"END_IF")
                })?;
            }
            if self.is_kw(0, b"ELSE") {
                self.p += 1;
                self.parse_stmt_list(|c| c.is_kw(0, b"END_IF"))?;
            }
            self.eat_word(b"END_IF")?;
            if self.is_op(0, b';') {
                self.p += 1;
            }
            return Ok(());
        }
        if self.is_kw(0, b"CASE") {
            self.p += 1;
            self.parse_expr()?;
            self.eat_word(b"OF")?;
            while !self.at_end() && !self.is_kw(0, b"ELSE") && !self.is_kw(0, b"END_CASE") {
                // Skip label list up to `:`
                while !self.at_end() && !self.is_op(0, b':') && !self.is_kw(0, b"END_CASE") {
                    self.p += 1;
                }
                self.eat_op(b':')?;
                self.parse_stmt_list(|c| {
                    if c.is_kw(0, b"ELSE") || c.is_kw(0, b"END_CASE") {
                        return true;
                    }
                    // Look ahead for next case label `val [.. val] [, ...] :`
                    let mut k = 0;
                    while c.p + k < c.end {
                        if c.is_op(k, b':') {
                            return true;
                        }
                        if c.is_op(k, b';') || c.is_op2(k, b':', b'=') {
                            return false;
                        }
                        k += 1;
                    }
                    false
                })?;
            }
            if self.is_kw(0, b"ELSE") {
                self.p += 1;
                self.parse_stmt_list(|c| c.is_kw(0, b"END_CASE"))?;
            }
            self.eat_word(b"END_CASE")?;
            if self.is_op(0, b';') {
                self.p += 1;
            }
            return Ok(());
        }
        if self.is_kw(0, b"FOR") {
            self.p += 1;
            self.eat_ident("loop variable")?;
            self.eat_op2(b':', b'=')?;
            self.parse_expr()?;
            self.eat_word(b"TO")?;
            self.parse_expr()?;
            if self.is_kw(0, b"BY") {
                self.p += 1;
                self.parse_expr()?;
            }
            self.eat_word(b"DO")?;
            self.parse_stmt_list(|c| c.is_kw(0, b"END_FOR"))?;
            self.eat_word(b"END_FOR")?;
            if self.is_op(0, b';') {
                self.p += 1;
            }
            return Ok(());
        }
        if self.is_kw(0, b"WHILE") {
            self.p += 1;
            self.parse_expr()?;
            self.eat_word(b"DO")?;
            self.parse_stmt_list(|c| c.is_kw(0, b"END_WHILE"))?;
            self.eat_word(b"END_WHILE")?;
            if self.is_op(0, b';') {
                self.p += 1;
            }
            return Ok(());
        }
        if self.is_kw(0, b"REPEAT") {
            self.p += 1;
            self.parse_stmt_list(|c| c.is_kw(0, b"UNTIL"))?;
            self.eat_word(b"UNTIL")?;
            self.parse_expr()?;
            self.eat_word(b"END_REPEAT")?;
            if self.is_op(0, b';') {
                self.p += 1;
            }
            return Ok(());
        }
        if self.is_kw(0, b"RETURN") || self.is_kw(0, b"EXIT") || self.is_kw(0, b"CONTINUE") {
            self.p += 1;
            self.eat_op(b';')?;
            return Ok(());
        }
        if self.is_word(0, b"LADDER") {
            return Err(self.err("an SFC action takes Structured Text statements".to_owned()));
        }
        if self.kind(0) == IDENT || self.kind(0) == ADDR {
            self.p += 1;
            let mut dummy = None;
            self.parse_access_tail(&mut dummy)?;
            if self.is_op(0, b'(') {
                self.parse_call_args()?;
                self.eat_op(b';')?;
                return Ok(());
            }
            if self.is_op2(0, b':', b'=') {
                self.p += 1;
                self.parse_expr()?;
                self.eat_op(b';')?;
                return Ok(());
            }
            return Err(self.err("expected ':=' or '('".to_owned()));
        }
        Err(self.err(format!("unexpected '{}'", self.text(0))))
    }
}

// ── Block / Function metadata lookup (shared by LD, FBD, and Catalog) ──────

struct BlockPin {
    name: String,
    bool_ty: bool,
    inout: bool,
}

struct BlockInfo {
    type_name: String,
    is_func: bool,
    inputs: Vec<BlockPin>,
    outputs: Vec<BlockPin>,
}

fn builtin_fb_info(upper: &str) -> Option<BlockInfo> {
    let kind = standard_records::kind(upper)?;
    let pins = standard_records::pins(kind)?;
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    for &(name, scalar, dir) in pins {
        if dir == 1 {
            inputs.push(BlockPin {
                name: name.to_owned(),
                bool_ty: scalar == Scalar::Bool,
                inout: false,
            });
        } else if dir == 2 {
            outputs.push(BlockPin {
                name: name.to_owned(),
                bool_ty: scalar == Scalar::Bool,
                inout: false,
            });
        }
    }
    Some(BlockInfo {
        type_name: upper.to_owned(),
        is_func: false,
        inputs,
        outputs,
    })
}

fn is_operator_fn(upper: &str) -> bool {
    matches!(upper, "AND" | "OR" | "XOR" | "NOT" | "MOD")
}

fn builtin_fn_info(upper: &str) -> Option<BlockInfo> {
    let formals = builtin_formals(upper)?;
    let out_bool = matches!(upper, "EQ" | "NE" | "GT" | "GE" | "LT" | "LE" | "TO_BOOL")
        || upper.ends_with("_TO_BOOL")
        || builtin_validation(upper);
    Some(BlockInfo {
        type_name: upper.to_owned(),
        is_func: true,
        inputs: formals
            .iter()
            .map(|&n| BlockPin {
                name: n.to_owned(),
                bool_ty: false,
                inout: false,
            })
            .collect(),
        outputs: vec![BlockPin {
            name: "OUT".to_owned(),
            bool_ty: out_bool,
            inout: false,
        }],
    })
}

fn user_block_info(st: &ParsedStructure, name: &str) -> Option<BlockInfo> {
    let fb = st.pous.iter().find(|p| {
        matches!(p.kind, PouKind::FunctionBlock | PouKind::Class) && eq_str_ci(&p.name, name)
    })?;
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    for d in &fb.decls {
        let bool_ty = matches!(&d.type_info, TypeInfo::Scalar(s) if s == "BOOL");
        if d.section == "VAR_INPUT" || d.section == "VAR_IN_OUT" {
            inputs.push(BlockPin {
                name: d.name.clone(),
                bool_ty,
                inout: d.section == "VAR_IN_OUT",
            });
        } else if d.section == "VAR_OUTPUT" {
            outputs.push(BlockPin {
                name: d.name.clone(),
                bool_ty,
                inout: false,
            });
        }
    }
    Some(BlockInfo {
        type_name: fb.name.clone(),
        is_func: false,
        inputs,
        outputs,
    })
}

fn user_fn_info(st: &ParsedStructure, name: &str) -> Option<BlockInfo> {
    let f = st
        .pous
        .iter()
        .find(|p| p.kind == PouKind::Function && eq_str_ci(&p.name, name))?;
    let mut inputs = Vec::new();
    let ret_bool = f.ret.as_ref().is_some_and(|t| match t {
        TypeInfo::Scalar(s) => s == "BOOL",
        TypeInfo::Named(n) => is_generic_bool_family(&n.to_ascii_uppercase()),
        _ => false,
    });
    let mut outputs = vec![BlockPin {
        name: "OUT".to_owned(),
        bool_ty: ret_bool,
        inout: false,
    }];
    for d in &f.decls {
        let bool_ty = matches!(&d.type_info, TypeInfo::Scalar(s) if s == "BOOL");
        if d.section == "VAR_INPUT" || d.section == "VAR_IN_OUT" {
            inputs.push(BlockPin {
                name: d.name.clone(),
                bool_ty,
                inout: d.section == "VAR_IN_OUT",
            });
        } else if d.section == "VAR_OUTPUT" {
            outputs.push(BlockPin {
                name: d.name.clone(),
                bool_ty,
                inout: false,
            });
        }
    }
    Some(BlockInfo {
        type_name: f.name.clone(),
        is_func: true,
        inputs,
        outputs,
    })
}

fn find_declared_type(st: &ParsedStructure, name: &str, pou_decls: Option<&[super::structure::VarDecl]>) -> Option<String> {
    let extract = |t: &TypeInfo| -> Option<String> {
        match t {
            TypeInfo::Named(n) => Some(n.clone()),
            TypeInfo::Array { elem, .. } => match elem.as_ref() {
                TypeInfo::Named(n) => Some(n.clone()),
                _ => None,
            },
            _ => None,
        }
    };
    if let Some(ds) = pou_decls
        && let Some(d) = ds.iter().find(|d| eq_str_ci(&d.name, name))
        && let Some(ty) = extract(&d.type_info)
    {
        return Some(ty);
    }
    for d in st.globals.iter().chain(&st.decls) {
        if eq_str_ci(&d.name, name)
            && let Some(ty) = extract(&d.type_info)
        {
            return Some(ty);
        }
    }
    for p in &st.pous {
        if let Some(d) = p.decls.iter().find(|d| eq_str_ci(&d.name, name))
            && let Some(ty) = extract(&d.type_info)
        {
            return Some(ty);
        }
    }
    for s in &st.type_defs {
        if let Some(f) = s.fields.iter().find(|f| eq_str_ci(&f.name, name))
            && let Some(ty) = extract(&f.type_info)
        {
            return Some(ty);
        }
    }
    None
}

fn find_var_type(
    st: &ParsedStructure,
    name: &str,
    pou_decls: Option<&[super::structure::VarDecl]>,
) -> Option<String> {
    let extract = |ti: &TypeInfo| -> Option<String> {
        match ti {
            TypeInfo::Named(n) => Some(n.clone()),
            TypeInfo::Array { elem, .. } => match elem.as_ref() {
                TypeInfo::Named(n) => Some(n.clone()),
                _ => None,
            },
            _ => None,
        }
    };
    if let Some(decls) = pou_decls {
        for d in decls {
            if eq_str_ci(&d.name, name) {
                return extract(&d.type_info).or_else(|| Some(type_info_name(&d.type_info)));
            }
        }
    }
    for d in st.decls.iter().chain(&st.globals) {
        if eq_str_ci(&d.name, name) {
            return extract(&d.type_info).or_else(|| Some(type_info_name(&d.type_info)));
        }
    }
    None
}

fn find_member_type(st: &ParsedStructure, owner_type: &str, field: &str) -> Option<String> {
    let extract = |ti: &TypeInfo| -> Option<String> {
        match ti {
            TypeInfo::Named(n) => Some(n.clone()),
            TypeInfo::Array { elem, .. } => match elem.as_ref() {
                TypeInfo::Named(n) => Some(n.clone()),
                _ => None,
            },
            _ => None,
        }
    };
    for p in &st.pous {
        if matches!(p.kind, PouKind::FunctionBlock | PouKind::Class)
            && eq_str_ci(&p.name, owner_type)
            && let Some(d) = p.decls.iter().find(|d| eq_str_ci(&d.name, field))
        {
            return extract(&d.type_info);
        }
    }
    for s in &st.type_defs {
        if eq_str_ci(&s.name, owner_type)
            && let Some(f) = s.fields.iter().find(|f| eq_str_ci(&f.name, field))
        {
            return extract(&f.type_info);
        }
    }
    None
}

fn resolve_user_fn(
    st: &ParsedStructure,
    dotted: &str,
    pou: &str,
    pou_usings: &[String],
) -> Option<BlockInfo> {
    if let Some(info) = user_fn_info(st, dotted) {
        return Some(info);
    }
    if !st.has_namespaces {
        return None;
    }
    let mut prefixes: Vec<&str> = Vec::new();
    let mut cur = pou;
    while let Some(dot) = cur.rfind('.') {
        cur = &cur[..dot];
        prefixes.push(cur);
    }
    for prefix in &prefixes {
        if let Some(info) = user_fn_info(st, &format!("{prefix}.{dotted}")) {
            return Some(info);
        }
    }
    for u in pou_usings.iter().chain(&st.usings) {
        if let Some(info) = user_fn_info(st, &format!("{u}.{dotted}")) {
            return Some(info);
        }
        for prefix in &prefixes {
            if let Some(info) = user_fn_info(st, &format!("{prefix}.{u}.{dotted}")) {
                return Some(info);
            }
        }
    }
    None
}

// ── LADDER section reader ──────────────────────────────────────────────────

struct LdResolved {
    type_name: String,
    input: Option<String>,
    output: String,
    inputs: Option<Vec<String>>,
    outputs: Option<Vec<String>>,
}

struct LdPinNode {
    name: String,
    value: Option<String>,
    value_pos: Option<Pos>,
    blank: bool,
    out: bool,
    inout: bool,
}

enum LdElem {
    Branch {
        paths: Vec<Vec<LdElem>>,
    },
    Contact {
        mode: &'static str,
        operand: String,
        blank: bool,
        pos: Pos,
        operand_pos: Pos,
        edge: Option<String>,
    },
    Coil {
        mode: &'static str,
        operand: String,
        blank: bool,
        pos: Pos,
        operand_pos: Pos,
    },
    Box {
        head: String,
        head_root: Option<String>,
        head_dotted: Option<String>,
        head_last: Option<String>,
        head_blank: bool,
        operator: bool,
        func: bool,
        pins: Vec<LdPinNode>,
        pos: Pos,
        head_pos: Pos,
        resolved: Option<LdResolved>,
        result: Option<String>,
    },
}

enum LdExit {
    Jump(String),
    Return,
}

struct LdRung {
    comment: String,
    label: Option<String>,
    elements: Vec<LdElem>,
    exit: Option<LdExit>,
    start: u32,
    end: u32,
}

struct LdSectionOut {
    pou: String,
    whole: bool,
    start: u32,
    end: u32,
    decl_end: u32,
    rungs: Vec<LdRung>,
}

fn starts_ladder(c: &TokCursor) -> bool {
    if !c.is_word(0, b"LADDER") || c.p + 1 >= c.end {
        return false;
    }
    let k1 = c.kind(1);
    if k1 == OP && (c.is_op(1, b'|') || c.is_op(1, b';')) {
        return true;
    }
    if k1 == IDENT && c.is_word(1, b"END_LADDER") {
        return true;
    }
    if k1 == IDENT && (c.is_op(2, b'(') || c.is_op(2, b'.')) {
        return true;
    }
    if k1 == OP && c.is_op(1, b'[') {
        if c.is_op(2, b'|') || c.is_op(2, b'[') || c.is_op(2, b',') {
            return true;
        }
    }
    c.pos(1).line > c.pos(0).line
}

fn parse_ladder_place(c: &mut TokCursor, what: &str) -> Result<(String, Option<String>, bool, Pos), Diag> {
    let start_pos = c.pos(0);
    if c.is_op(0, b'?') {
        c.p += 1;
        return Ok(("?".to_owned(), None, true, start_pos));
    }
    if c.kind(0) != IDENT {
        return Err(c.err(format!(
            "{what} needs a variable, found '{}'",
            c.text(0)
        )));
    }
    let first_name = c.text(0);
    let mut last_name = Some(first_name);
    let start_off = c.toks.rows[c.p][1] as usize;
    c.p += 1;
    c.parse_access_tail(&mut last_name)?;
    let end_off = c.toks.rows[c.p - 1][2] as usize;
    let text = u16_str(c.source, start_off, end_off).trim_end().to_owned();
    Ok((text, last_name, false, start_pos))
}

fn is_operator_box(c: &TokCursor) -> bool {
    if c.kind(0) != KW || !c.is_op(1, b'(') {
        return false;
    }
    let u = c.upper(0);
    if !is_operator_fn(&u) {
        return false;
    }
    // Reject `&` (which lexes as KW AND in lexer.rs).
    c.text(0).eq_ignore_ascii_case(&u)
}

fn parse_ladder_box(c: &mut TokCursor) -> Result<LdElem, Diag> {
    let box_pos = c.pos(0);
    let operator = c.kind(0) == KW;
    let (head, head_root, head_dotted, head_last, head_blank) = if c.is_op(0, b'?') {
        c.p += 1;
        ("?".to_owned(), None, None, None, true)
    } else if operator {
        let t = c.text(0);
        c.p += 1;
        (t.clone(), Some(t.clone()), Some(t.clone()), Some(t), false)
    } else {
        let first_idx = c.p;
        let first_name = c.text(0);
        let mut last_name = Some(first_name.clone());
        let start_off = c.toks.rows[c.p][1] as usize;
        c.p += 1;
        c.parse_access_tail(&mut last_name)?;
        let end_tok = c.p;
        let end_off = c.toks.rows[end_tok - 1][2] as usize;
        let text = u16_str(c.source, start_off, end_off).trim_end().to_owned();
        // Rebuild clean dotted path when head is purely `IDENT ('.' IDENT)*` (ignoring comments).
        let mut dotted = Some(first_name.clone());
        let mut idx = first_idx + 1;
        while idx < end_tok {
            if c.toks.is_op(c.source, idx, b'.')
                && idx + 1 < end_tok
                && c.toks.rows[idx + 1][0] == IDENT
            {
                if let Some(ref mut d) = dotted {
                    d.push('.');
                    d.push_str(&c.toks.text(c.source, idx + 1));
                }
                idx += 2;
            } else {
                dotted = None;
                break;
            }
        }
        (text, Some(first_name), dotted, last_name, false)
    };

    c.eat_op(b'(')?;
    let mut pins = Vec::new();
    while !c.at_end() && !c.is_op(0, b')') {
        let (pname, _) = c.eat_ident("a parameter name")?;
        if c.is_op2(0, b':', b'=') {
            c.p += 1;
            let vpos = c.pos(0);
            if c.is_op(0, b'?') {
                c.p += 1;
                pins.push(LdPinNode {
                    name: pname,
                    value: Some("?".to_owned()),
                    value_pos: Some(vpos),
                    blank: true,
                    out: false,
                    inout: false,
                });
            } else {
                let start_off = c.toks.rows[c.p][1] as usize;
                c.parse_expr()?;
                let end_off = c.toks.rows[c.p - 1][2] as usize;
                let text = u16_str(c.source, start_off, end_off).trim_end().to_owned();
                pins.push(LdPinNode {
                    name: pname,
                    value: Some(text),
                    value_pos: Some(vpos),
                    blank: false,
                    out: false,
                    inout: false,
                });
            }
        } else if c.is_op2(0, b'=', b'>') {
            c.p += 1;
            let (text, _, blank, vpos) = parse_ladder_place(c, &format!("{pname} =>"))?;
            pins.push(LdPinNode {
                name: pname,
                value: Some(text),
                value_pos: Some(vpos),
                blank,
                out: true,
                inout: false,
            });
        } else {
            pins.push(LdPinNode {
                name: pname,
                value: None,
                value_pos: None,
                blank: false,
                out: false,
                inout: false,
            });
        }
        if c.is_op(0, b',') {
            c.p += 1;
        } else {
            break;
        }
    }
    c.eat_op(b')')?;
    Ok(LdElem::Box {
        head,
        head_root,
        head_dotted,
        head_last,
        head_blank,
        operator,
        func: operator,
        pins,
        pos: box_pos,
        head_pos: box_pos,
        resolved: None,
        result: None,
    })
}

fn parse_ladder_elem(c: &mut TokCursor) -> Result<LdElem, Diag> {
    if c.is_kw(0, b"RETURN") || (c.is_op(0, b'>') && c.is_op(1, b'>')) {
        return Err(c.err(
            "a jump or a RETURN ends a rung, after everything on it; it cannot stand inside a branch"
                .to_owned(),
        ));
    }
    if c.is_op(0, b'[') {
        let pos = c.pos(0);
        c.p += 1;
        let mut paths = Vec::new();
        loop {
            paths.push(parse_ladder_series(c, |c| c.is_op(0, b',') || c.is_op(0, b']'))?);
            if c.is_op(0, b']') {
                break;
            }
            c.p += 1;
        }
        c.p += 1; // ]
        if paths.len() < 2 {
            return Err(Diag {
                pos,
                length: 1,
                message: "a branch has two paths or more, separated by commas: [|A|, |B|]"
                    .to_owned(),
            });
        }
        return Ok(LdElem::Branch { paths });
    }
    if c.is_op(0, b'|') {
        let pos = c.pos(0);
        c.p += 1;
        let mode = if c.is_op(0, b'/') {
            c.p += 1;
            "closed"
        } else if c.kind(0) == IDENT
            && matches!(c.upper(0).as_str(), "P" | "N")
            && (c.kind(1) == IDENT || c.is_op(1, b'?'))
        {
            let m = if c.upper(0) == "P" {
                "rising"
            } else {
                "falling"
            };
            c.p += 1;
            m
        } else {
            "open"
        };
        let (operand, _, blank, operand_pos) = parse_ladder_place(c, "a contact")?;
        c.eat_op(b'|')?;
        return Ok(LdElem::Contact {
            mode,
            operand,
            blank,
            pos,
            operand_pos,
            edge: None,
        });
    }
    if c.is_op(0, b'(') {
        let pos = c.pos(0);
        c.p += 1;
        let mode = if c.is_op(0, b'/') {
            c.p += 1;
            "negated"
        } else if c.kind(0) == IDENT
            && matches!(c.upper(0).as_str(), "S" | "R" | "P" | "N")
            && (c.kind(1) == IDENT || c.is_op(1, b'?'))
        {
            let m = match c.upper(0).as_str() {
                "S" => "set",
                "R" => "reset",
                "P" => "rising",
                _ => "falling",
            };
            c.p += 1;
            m
        } else {
            "normal"
        };
        let (operand, _, blank, operand_pos) = parse_ladder_place(c, "a coil")?;
        c.eat_op(b')')?;
        return Ok(LdElem::Coil {
            mode,
            operand,
            blank,
            pos,
            operand_pos,
        });
    }
    if c.kind(0) == IDENT
        || (c.is_op(0, b'?') && c.is_op(1, b'('))
        || is_operator_box(c)
    {
        return parse_ladder_box(c);
    }
    Err(c.err(format!(
        "expected a contact |x|, a coil (x), a branch [..., ...] or a block, found '{}'",
        c.text(0)
    )))
}

fn parse_ladder_series(
    c: &mut TokCursor,
    at_end: impl Fn(&TokCursor) -> bool,
) -> Result<Vec<LdElem>, Diag> {
    let mut out = Vec::new();
    while !at_end(c) {
        if c.at_end() || c.is_word(0, b"END_LADDER") {
            return Err(c.err("expected ';' to end the rung".to_owned()));
        }
        out.push(parse_ladder_elem(c)?);
    }
    Ok(out)
}

fn first_blank_diag(els: &[LdElem]) -> Option<Diag> {
    for el in els {
        match el {
            LdElem::Branch { paths } => {
                for p in paths {
                    if let Some(d) = first_blank_diag(p) {
                        return Some(d);
                    }
                }
            }
            LdElem::Contact {
                blank: true,
                operand_pos,
                ..
            } => {
                return Some(Diag {
                    pos: *operand_pos,
                    length: 1,
                    message: "This contact has no variable yet: the ? on this rung".to_owned(),
                });
            }
            LdElem::Coil {
                blank: true,
                operand_pos,
                ..
            } => {
                return Some(Diag {
                    pos: *operand_pos,
                    length: 1,
                    message: "This coil has no variable yet: the ? on this rung".to_owned(),
                });
            }
            LdElem::Box {
                head,
                head_blank,
                func,
                pins,
                head_pos,
                ..
            } => {
                if *head_blank {
                    let of = if *func { "function" } else { "instance name" };
                    return Some(Diag {
                        pos: *head_pos,
                        length: 1,
                        message: format!("This block has no {of} yet: the ? on this rung"),
                    });
                }
                for pin in pins {
                    if pin.blank
                        && let Some(pos) = pin.value_pos
                    {
                        let of = if pin.out {
                            "place to write to"
                        } else {
                            "value"
                        };
                        return Some(Diag {
                            pos,
                            length: 1,
                            message: format!(
                                "{head}'s {} has no {of} yet: the ? on this rung",
                                pin.name
                            ),
                        });
                    }
                }
            }
            _ => {}
        }
    }
    None
}

fn annotate_ladder_elems(
    els: &mut [LdElem],
    st: &ParsedStructure,
    pou: &str,
    pou_decls: Option<&[super::structure::VarDecl]>,
    pou_usings: &[String],
    temps: &mut FreshTemps,
    has_blank: bool,
    at_rail: bool,
) {
    for (idx, el) in els.iter_mut().enumerate() {
        let elem_at_rail = at_rail && idx == 0;
        match el {
            LdElem::Branch { paths } => {
                for p in paths {
                    annotate_ladder_elems(
                        p,
                        st,
                        pou,
                        pou_decls,
                        pou_usings,
                        temps,
                        has_blank,
                        elem_at_rail,
                    );
                }
            }
            LdElem::Contact { mode, edge, .. } => {
                if !has_blank && matches!(*mode, "rising" | "falling") {
                    *edge = Some(temps.next("LD_E"));
                    let _ = temps.next("LD_M");
                }
            }
            LdElem::Box {
                head_root,
                head_dotted,
                head_last,
                head_blank,
                operator,
                func,
                pins,
                resolved,
                result,
                ..
            } => {
                if *head_blank {
                    continue;
                }
                let root_var_ty = head_root
                    .as_deref()
                    .and_then(|r| find_var_type(st, r, pou_decls));
                let info = if *operator {
                    *func = true;
                    head_root
                        .as_deref()
                        .and_then(|n| builtin_fn_info(&n.to_ascii_uppercase()))
                } else if let Some(ref rty) = root_var_ty {
                    // Declared local/global variable takes precedence over any imported function.
                    *func = false;
                    let fb_ty = if let Some(dotted) = head_dotted.as_deref() {
                        let mut cur = Some(rty.clone());
                        for seg in dotted.split('.').skip(1) {
                            cur = cur.and_then(|t| find_member_type(st, &t, seg));
                        }
                        cur
                    } else {
                        head_last
                            .as_deref()
                            .and_then(|n| find_declared_type(st, n, pou_decls))
                    };
                    fb_ty.and_then(|ty| {
                        builtin_fb_info(&ty.to_ascii_uppercase())
                            .or_else(|| user_block_info(st, &ty))
                    })
                } else if let Some(dotted) = head_dotted.as_deref() {
                    if !dotted.contains('.')
                        && let Some(bi) = builtin_fn_info(&dotted.to_ascii_uppercase())
                    {
                        *func = true;
                        Some(bi)
                    } else if let Some(ui) = resolve_user_fn(st, dotted, pou, pou_usings) {
                        *func = true;
                        Some(ui)
                    } else {
                        *func = false;
                        head_last
                            .as_deref()
                            .and_then(|n| find_declared_type(st, n, pou_decls))
                            .and_then(|ty| {
                                builtin_fb_info(&ty.to_ascii_uppercase())
                                    .or_else(|| user_block_info(st, &ty))
                            })
                    }
                } else {
                    *func = false;
                    head_last
                        .as_deref()
                        .and_then(|n| find_declared_type(st, n, pou_decls))
                        .and_then(|ty| {
                            builtin_fb_info(&ty.to_ascii_uppercase())
                                .or_else(|| user_block_info(st, &ty))
                        })
                };
                let Some(info) = info else {
                    continue;
                };
                for pin in pins.iter_mut() {
                    if !pin.out
                        && info
                            .inputs
                            .iter()
                            .any(|ip| ip.inout && eq_str_ci(&ip.name, &pin.name))
                    {
                        pin.inout = true;
                    }
                }
                if !info.is_func {
                    let is_out = |name: &str| {
                        name.eq_ignore_ascii_case("ENO")
                            || info.outputs.iter().any(|o| eq_str_ci(&o.name, name))
                    };
                    let bare_in = pins
                        .iter()
                        .find(|p| p.value.is_none() && !is_out(&p.name))
                        .map(|p| p.name.clone())
                        .or_else(|| {
                            info.inputs
                                .iter()
                                .find(|p| p.bool_ty && !p.inout)
                                .map(|p| p.name.clone())
                        });
                    let bare_out = pins
                        .iter()
                        .find(|p| p.value.is_none() && is_out(&p.name))
                        .map(|p| p.name.clone())
                        .or_else(|| {
                            if bare_in.as_deref().is_some_and(|s| s.eq_ignore_ascii_case("EN")) {
                                Some("ENO".to_owned())
                            } else {
                                info.outputs
                                    .iter()
                                    .find(|p| p.bool_ty)
                                    .map(|p| p.name.clone())
                            }
                        });
                    if let (Some(inp), Some(outp)) = (bare_in, bare_out) {
                        *resolved = Some(LdResolved {
                            type_name: info.type_name,
                            input: Some(inp),
                            output: outp,
                            inputs: Some(info.inputs.iter().map(|p| p.name.clone()).collect()),
                            outputs: Some(info.outputs.iter().map(|p| p.name.clone()).collect()),
                        });
                    }
                } else if !has_blank {
                    let extra_outputs = (info.outputs.len() > 1)
                        .then(|| info.outputs.iter().map(|p| p.name.clone()).collect());
                    let has_bare_out = pins
                        .iter()
                        .any(|p| p.value.is_none() && p.name.eq_ignore_ascii_case("OUT"));
                    let has_en = pins.iter().any(|p| {
                        p.value.is_none()
                            && (p.name.eq_ignore_ascii_case("EN")
                                || p.name.eq_ignore_ascii_case("ENO"))
                    });
                    if has_bare_out && !has_en {
                        *resolved = Some(LdResolved {
                            type_name: info.type_name,
                            input: if elem_at_rail {
                                None
                            } else {
                                Some("EN".to_owned())
                            },
                            output: "OUT".to_owned(),
                            inputs: None,
                            outputs: extra_outputs,
                        });
                        *result = Some(temps.next("LD_R"));
                    } else {
                        *resolved = Some(LdResolved {
                            type_name: info.type_name,
                            input: Some("EN".to_owned()),
                            output: "ENO".to_owned(),
                            inputs: None,
                            outputs: extra_outputs,
                        });
                    }
                }
            }
            LdElem::Coil { .. } => {}
        }
    }
}

fn parse_ladder_section(
    c: &mut TokCursor,
    st: &ParsedStructure,
    pou: &str,
    decl_end: u32,
    pou_decls: Option<&[super::structure::VarDecl]>,
    pou_usings: &[String],
    temps: &mut FreshTemps,
    notes: &mut Vec<Diag>,
) -> Option<LdSectionOut> {
    let open_pos = c.pos(0);
    let open_end = c.token_end(c.p) as usize;
    c.p += 1; // LADDER
    let mut rungs = Vec::new();
    let mut after = open_end;

    while !c.is_word(0, b"END_LADDER") {
        if c.at_end() {
            notes.push(Diag {
                pos: open_pos,
                length: "LADDER".len() as u32,
                message: "expected END_LADDER".to_owned(),
            });
            return None;
        }
        let before = c.p;
        let rung_start = c.toks.rows[c.p][1];
        let res = (|| -> Result<LdRung, Diag> {
            let mut label = None;
            if c.kind(0) == IDENT && c.is_op(1, b':') {
                label = Some(c.text(0));
                c.p += 2;
            }
            let elements = parse_ladder_series(c, |c| {
                c.is_op(0, b';') || c.is_kw(0, b"RETURN") || (c.is_op(0, b'>') && c.is_op(1, b'>'))
            })?;
            let exit = if c.is_kw(0, b"RETURN") {
                c.p += 1;
                Some(LdExit::Return)
            } else if c.is_op(0, b'>') {
                let at = c.pos(0);
                c.p += 1;
                if c.at_end() || !c.is_op(0, b'>') || c.pos(0).offset != at.offset + 1 {
                    return Err(Diag {
                        pos: at,
                        length: 2,
                        message: "a jump is written >> with nothing between: >>Next".to_owned(),
                    });
                }
                c.p += 1;
                let (target, _) =
                    c.eat_ident("the label of the rung it goes to: >>Next")?;
                Some(LdExit::Jump(target))
            } else {
                None
            };
            if let Some(ref ex) = exit
                && !c.is_op(0, b';')
            {
                let what = match ex {
                    LdExit::Jump(_) => "jump",
                    LdExit::Return => "RETURN",
                };
                return Err(c.err(format!(
                    "a {what} ends the rung: nothing stands after it"
                )));
            }
            let semi = c.eat_op(b';')?;
            let trivia = u16_str(c.source, after, rung_start as usize);
            let comment = comment_text(&trivia);
            Ok(LdRung {
                comment,
                label,
                elements,
                exit,
                start: rung_start,
                end: semi.offset + 1,
            })
        })();
        match res {
            Ok(mut r) => {
                after = r.end as usize;
                let blank_diag = first_blank_diag(&r.elements);
                let has_blank = blank_diag.is_some();
                annotate_ladder_elems(
                    &mut r.elements,
                    st,
                    pou,
                    pou_decls,
                    pou_usings,
                    temps,
                    has_blank,
                    true,
                );
                if let Some(d) = blank_diag {
                    notes.push(d);
                }
                rungs.push(r);
            }
            Err(d) => {
                notes.push(d);
                if c.p == before {
                    c.p += 1;
                }
                while !c.at_end() && !c.is_word(0, b"END_LADDER") {
                    let is_semi = c.is_op(0, b';');
                    c.p += 1;
                    if is_semi {
                        break;
                    }
                }
                if c.p < c.end {
                    after = c.toks.rows[c.p][1] as usize;
                }
            }
        }
    }
    let mut end = c.token_end(c.p);
    c.p += 1; // END_LADDER
    if c.is_op(0, b';') {
        end = c.toks.rows[c.p][1] + 1;
        c.p += 1;
    }
    Some(LdSectionOut {
        pou: pou.to_owned(),
        whole: false,
        start: open_pos.offset,
        end,
        decl_end,
        rungs,
    })
}

fn write_ld_elem(el: &LdElem, out: &mut JsonOut) {
    match el {
        LdElem::Branch { paths } => {
            out.raw("{\"type\":\"branch\",\"paths\":[");
            for (i, path) in paths.iter().enumerate() {
                if i > 0 {
                    out.ch(',');
                }
                out.ch('[');
                for (j, item) in path.iter().enumerate() {
                    if j > 0 {
                        out.ch(',');
                    }
                    write_ld_elem(item, out);
                }
                out.ch(']');
            }
            out.raw("]}");
        }
        LdElem::Contact {
            mode,
            operand,
            pos,
            edge,
            ..
        } => {
            out.raw("{\"type\":\"contact\",\"mode\":");
            out.str(mode);
            out.raw(",\"operand\":");
            out.str(operand);
            out.raw(",\"offset\":");
            out.u32(pos.offset);
            if let Some(e) = edge {
                out.raw(",\"edge\":");
                out.str(e);
            }
            out.ch('}');
        }
        LdElem::Coil {
            mode, operand, pos, ..
        } => {
            out.raw("{\"type\":\"coil\",\"mode\":");
            out.str(mode);
            out.raw(",\"operand\":");
            out.str(operand);
            out.raw(",\"offset\":");
            out.u32(pos.offset);
            out.ch('}');
        }
        LdElem::Box {
            head,
            func,
            pins,
            pos,
            resolved,
            result,
            ..
        } => {
            out.raw("{\"type\":\"box\",\"head\":");
            out.str(head);
            out.raw(",\"func\":");
            out.bool(*func);
            out.raw(",\"offset\":");
            out.u32(pos.offset);
            out.raw(",\"pins\":[");
            for (i, p) in pins.iter().enumerate() {
                if i > 0 {
                    out.ch(',');
                }
                out.raw("{\"name\":");
                out.str(&p.name);
                out.raw(",\"value\":");
                out.opt_str(p.value.as_deref());
                out.raw(",\"out\":");
                out.bool(p.out);
                if p.inout {
                    out.raw(",\"inout\":true");
                }
                out.ch('}');
            }
            out.ch(']');
            if let Some(r) = resolved {
                out.raw(",\"resolved\":{\"type\":");
                out.str(&r.type_name);
                out.raw(",\"input\":");
                out.opt_str(r.input.as_deref());
                out.raw(",\"output\":");
                out.str(&r.output);
                if let Some(ins) = &r.inputs {
                    out.raw(",\"inputs\":");
                    out.str_list(ins);
                }
                if let Some(outs) = &r.outputs {
                    out.raw(",\"outputs\":");
                    out.str_list(outs);
                }
                out.ch('}');
            }
            if let Some(res) = result {
                out.raw(",\"result\":");
                out.str(res);
            }
            out.ch('}');
        }
    }
}

// ── SFC section reader ─────────────────────────────────────────────────────

const SFC_QUALIFIERS: &[&str] = &[
    "N", "S", "R", "L", "D", "P", "P0", "P1", "SD", "DS", "SL",
];

const DURATION_HINT: &str =
    "expected a non-negative TIME literal or TIME variable, such as T#500ms or DwellTime";

fn is_timed_qualifier(q: &str) -> bool {
    matches!(q, "L" | "D" | "SD" | "DS" | "SL")
}

fn starts_sfc(c: &TokCursor) -> bool {
    if c.kind(0) != IDENT || !matches!(c.kind(1), IDENT | KW) {
        return false;
    }
    matches!(
        c.upper(0).as_str(),
        "INITIAL_STEP" | "STEP" | "TRANSITION" | "ACTION"
    )
}

fn read_sfc_duration(c: &mut TokCursor) -> Result<(String, Option<Pos>), Diag> {
    if c.at_end() {
        return Err(c.err(DURATION_HINT.to_owned()));
    }
    let head_pos = c.pos(0);
    if c.kind(0) == NUM {
        let raw = c.text(0);
        let upper = raw.to_ascii_uppercase();
        if (upper.starts_with("T#") || upper.starts_with("TIME#"))
            && crate::source::duration(&upper).is_some_and(|ms| ms.is_finite() && ms >= 0.0)
        {
            c.p += 1;
            return Ok((raw, None));
        }
        return Err(Diag {
            pos: head_pos,
            length: (c.toks.rows[c.p][2] - c.toks.rows[c.p][1]).max(1),
            message: DURATION_HINT.to_owned(),
        });
    }
    if c.kind(0) != IDENT {
        return Err(Diag {
            pos: head_pos,
            length: 1,
            message: DURATION_HINT.to_owned(),
        });
    }
    let first = c.p;
    c.p += 1;
    while c.is_op(0, b'.') || c.is_op(0, b'[') {
        if c.is_op(0, b'.') {
            c.p += 1;
            if c.kind(0) != IDENT {
                return Err(c.err(DURATION_HINT.to_owned()));
            }
            c.p += 1;
            continue;
        }
        c.p += 1; // [
        loop {
            if c.is_op(0, b'+') || c.is_op(0, b'-') {
                c.p += 1;
            }
            let ok = c.kind(0) == IDENT
                || (c.kind(0) == NUM
                    && c.text(0)
                        .bytes()
                        .all(|b| b.is_ascii_digit() || b == b'_'));
            if !ok {
                return Err(c.err(DURATION_HINT.to_owned()));
            }
            c.p += 1;
            if !c.is_op(0, b',') {
                break;
            }
            c.p += 1;
        }
        if !c.is_op(0, b']') {
            return Err(c.err(DURATION_HINT.to_owned()));
        }
        c.p += 1;
    }
    let mut text = String::new();
    for idx in first..c.p {
        text.push_str(&c.toks.text(c.source, idx));
    }
    Ok((text, Some(head_pos)))
}

struct SfcEndpointOut {
    name: String,
    start: u32,
}

struct SfcAssocOut {
    name: String,
    start: u32,
    end: u32,
    requested: String,
    qualifier: String,
    duration: Option<String>,
    duration_pos: Option<Pos>,
}

struct SfcStepOut {
    pos: Pos,
    start: u32,
    end: u32,
    end_step_offset: u32,
    name: String,
    name_start: u32,
    initial: bool,
    associations: Vec<SfcAssocOut>,
    active: String,
    elapsed: String,
}

struct SfcTransOut {
    pos: Pos,
    start: u32,
    end: u32,
    sources: Vec<SfcEndpointOut>,
    destinations: Vec<SfcEndpointOut>,
    source_start: u32,
    source_end: u32,
    dest_start: u32,
    dest_end: u32,
    guard: String,
    guard_start: u32,
    evaluated: String,
    result: String,
    tok_range: (usize, usize),
}

struct SfcActionOut {
    pos: Pos,
    start: u32,
    end: u32,
    name: String,
    name_start: u32,
    body: String,
    body_start: u32,
    running: String,
    tok_range: (usize, usize),
}

struct SfcSectionOut {
    pos: Pos,
    start: u32,
    end: u32,
    decl_end: u32,
    pou: String,
    steps: Vec<SfcStepOut>,
    actions: Vec<SfcActionOut>,
    transitions: Vec<SfcTransOut>,
    property_refs: Vec<SfcEndpointOut>,
}

fn sfc_text_span(source: &[u16], start: usize, end: usize) -> (String, u32) {
    let raw = u16_str(source, start, end);
    let lead_trimmed = raw.trim_start();
    let lead_u16: usize = raw[..raw.len() - lead_trimmed.len()]
        .encode_utf16()
        .count();
    (raw.trim().to_owned(), (start + lead_u16) as u32)
}

fn parse_sfc_endpoints(
    c: &mut TokCursor,
    refs: &mut Vec<(String, Pos, bool)>,
) -> Result<(Vec<SfcEndpointOut>, u32, u32), Diag> {
    let start = c.pos(0).offset;
    let group = c.is_op(0, b'(');
    if group {
        c.p += 1;
    }
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    let mut end;
    loop {
        let (name, pos) = c.eat_ident("a step name")?;
        let key = name.to_ascii_uppercase();
        if !seen.insert(key) {
            return Err(Diag {
                pos,
                length: name.len() as u32,
                message: format!("duplicate transition step '{name}'"),
            });
        }
        end = pos.offset + name.encode_utf16().count() as u32;
        items.push(SfcEndpointOut {
            name: name.clone(),
            start: pos.offset,
        });
        refs.push((name, pos, true));
        if !group || !c.is_op(0, b',') {
            break;
        }
        c.p += 1;
    }
    if group {
        let close_pos = c.eat_op(b')')?;
        end = close_pos.offset + 1;
        if items.len() < 2 {
            return Err(Diag {
                pos: close_pos,
                length: 1,
                message: "a parallel group needs at least two steps".to_owned(),
            });
        }
    }
    Ok((items, start, end))
}

fn parse_sfc_section(
    c: &mut TokCursor,
    pou: &str,
    decl_end: u32,
    temps: &mut FreshTemps,
) -> Result<SfcSectionOut, Diag> {
    let section_pos = c.pos(0);
    let section_start = section_pos.offset;
    let mut steps = Vec::new();
    let mut actions = Vec::new();
    let mut transitions = Vec::new();
    let mut by_step: HashSet<String> = HashSet::new();
    let mut by_action: HashSet<String> = HashSet::new();
    let mut refs: Vec<(String, Pos, bool)> = Vec::new(); // (name, pos, is_step)

    while starts_sfc(c) {
        let open_pos = c.pos(0);
        let open_start = open_pos.offset;
        let kw = c.upper(0);
        c.p += 1;
        if kw == "TRANSITION" {
            if !c.is_word(0, b"FROM") {
                return Err(c.err(
                    "write TRANSITION FROM source TO destination, in priority order".to_owned(),
                ));
            }
            c.p += 1;
            let (sources, source_start, source_end) = parse_sfc_endpoints(c, &mut refs)?;
            c.eat_word(b"TO")?;
            let (destinations, dest_start, dest_end) = parse_sfc_endpoints(c, &mut refs)?;
            let assign_pos = c.eat_op2(b':', b'=')?;
            let first_tok = c.p;
            c.parse_expr()?;
            let end_tok = c.p;
            let semi_off = c.pos(0).offset as usize;
            let (guard, guard_start) =
                sfc_text_span(c.source, assign_pos.offset as usize + 2, semi_off);
            c.eat_op(b';')?;
            let (_, mut end) = c.eat_word(b"END_TRANSITION")?;
            if c.is_op(0, b';') {
                end = c.pos(0).offset + 1;
                c.p += 1;
            }
            let evaluated = temps.next("SFC_E");
            let result = temps.next("SFC_R");
            transitions.push(SfcTransOut {
                pos: open_pos,
                start: open_start,
                end,
                sources,
                destinations,
                source_start,
                source_end,
                dest_start,
                dest_end,
                guard,
                guard_start,
                evaluated,
                result,
                tok_range: (first_tok, end_tok),
            });
        } else {
            let (name, id_pos) = c.eat_ident(&format!("a name after {kw}"))?;
            let key = name.to_ascii_uppercase();
            let colon_pos = c.eat_op(b':')?;
            if kw == "ACTION" {
                if !by_action.insert(key) {
                    return Err(Diag {
                        pos: id_pos,
                        length: name.len() as u32,
                        message: format!("duplicate SFC action '{name}'"),
                    });
                }
                let first_tok = c.p;
                c.parse_stmt_list(|cur| cur.is_word(0, b"END_ACTION"))?;
                let end_tok = c.p;
                let end_action_off = c.pos(0).offset as usize;
                let (body, body_start) =
                    sfc_text_span(c.source, colon_pos.offset as usize + 1, end_action_off);
                let (_, mut end) = c.eat_word(b"END_ACTION")?;
                if c.is_op(0, b';') {
                    end = c.pos(0).offset + 1;
                    c.p += 1;
                }
                let running = temps.next("SFC_RUN");
                actions.push(SfcActionOut {
                    pos: open_pos,
                    start: open_start,
                    end,
                    name,
                    name_start: id_pos.offset,
                    body,
                    body_start,
                    running,
                    tok_range: (first_tok, end_tok),
                });
            } else {
                if !by_step.insert(key) {
                    return Err(Diag {
                        pos: id_pos,
                        length: name.len() as u32,
                        message: format!("duplicate SFC step '{name}'"),
                    });
                }
                let mut associations = Vec::new();
                let mut seen_assoc = HashSet::new();
                while !c.at_end() && !c.is_word(0, b"END_STEP") {
                    let (aname, apos) =
                        c.eat_ident("an action association such as Move(N); or END_STEP")?;
                    if !seen_assoc.insert(aname.to_ascii_uppercase()) {
                        return Err(Diag {
                            pos: apos,
                            length: aname.len() as u32,
                            message: format!("action '{aname}' appears twice on step '{name}'"),
                        });
                    }
                    c.eat_op(b'(')?;
                    let q_pos = c.pos(0);
                    let qualifier = if c.is_op(0, b')') {
                        "N".to_owned()
                    } else if c.kind(0) == IDENT {
                        let q = c.upper(0);
                        if !SFC_QUALIFIERS.contains(&q.as_str()) {
                            return Err(Diag {
                                pos: q_pos,
                                length: q.len() as u32,
                                message: format!("unknown SFC action qualifier '{}'", c.text(0)),
                            });
                        }
                        c.p += 1;
                        q
                    } else {
                        return Err(Diag {
                            pos: q_pos,
                            length: 1,
                            message: format!("unknown SFC action qualifier '{}'", c.text(0)),
                        });
                    };
                    let mut duration = None;
                    let mut duration_pos = None;
                    if is_timed_qualifier(&qualifier) {
                        if !c.is_op(0, b',') {
                            return Err(Diag {
                                pos: q_pos,
                                length: qualifier.len() as u32,
                                message: format!(
                                    "{qualifier} needs a TIME duration, such as T#500ms"
                                ),
                            });
                        }
                        c.p += 1;
                        let (dtext, dpos) = read_sfc_duration(c)?;
                        duration = Some(dtext);
                        duration_pos = dpos;
                    }
                    c.eat_op(b')')?;
                    let semi = c.eat_op(b';')?;
                    let requested = temps.next("SFC_REQ");
                    associations.push(SfcAssocOut {
                        name: aname.clone(),
                        start: apos.offset,
                        end: semi.offset + 1,
                        requested,
                        qualifier,
                        duration,
                        duration_pos,
                    });
                    refs.push((aname, apos, false));
                }
                let (end_step_pos, mut end) = c.eat_word(b"END_STEP")?;
                if c.is_op(0, b';') {
                    end = c.pos(0).offset + 1;
                    c.p += 1;
                }
                let active = temps.next("SFC_X");
                let elapsed = temps.next("SFC_T");
                steps.push(SfcStepOut {
                    pos: open_pos,
                    start: open_start,
                    end,
                    end_step_offset: end_step_pos.offset,
                    name,
                    name_start: id_pos.offset,
                    initial: kw == "INITIAL_STEP",
                    associations,
                    active,
                    elapsed,
                });
            }
        }
    }

    if !steps.iter().any(|s| s.initial) {
        return Err(Diag {
            pos: section_pos,
            length: 1,
            message: "an SFC needs at least one INITIAL_STEP".to_owned(),
        });
    }
    for (rname, rpos, is_step) in refs {
        let ok = if is_step {
            by_step.contains(&rname.to_ascii_uppercase())
        } else {
            by_action.contains(&rname.to_ascii_uppercase())
        };
        if !ok {
            let kind = if is_step { "step" } else { "action" };
            return Err(Diag {
                pos: rpos,
                length: rname.len() as u32,
                message: format!("unknown SFC {kind} '{rname}'"),
            });
        }
    }

    // Collect `Step.X` / `Step.T` property references across guards and action bodies.
    let mut property_refs = Vec::new();
    let ranges = transitions
        .iter()
        .map(|t| t.tok_range)
        .chain(actions.iter().map(|a| a.tok_range));
    for (from, to) in ranges {
        let mut idx = from;
        while idx < to {
            if c.toks.rows[idx][0] == IDENT
                && (idx == from || !c.toks.is_op(c.source, idx - 1, b'.'))
                && idx + 2 < to
                && c.toks.is_op(c.source, idx + 1, b'.')
                && c.toks.rows[idx + 2][0] == IDENT
            {
                let sname = c.toks.text(c.source, idx);
                let field = c.toks.upper(c.source, idx + 2);
                if by_step.contains(&sname.to_ascii_uppercase())
                    && (field == "X" || field == "T")
                {
                    if (idx + 3 < to && c.toks.is_op2(c.source, idx + 3, b':', b'='))
                        || (idx > from && c.toks.is_op2(c.source, idx - 1, b'=', b'>'))
                    {
                        return Err(Diag {
                            pos: Pos::from_row(c.toks.rows[idx]),
                            length: sname.len() as u32,
                            message: format!(
                                "SFC step property {sname}.{} is read-only",
                                c.toks.text(c.source, idx + 2)
                            ),
                        });
                    }
                    property_refs.push(SfcEndpointOut {
                        name: sname,
                        start: c.toks.rows[idx][1],
                    });
                    idx += 3;
                    continue;
                }
            }
            idx += 1;
        }
    }

    let section_end = c.toks.rows[c.p.saturating_sub(1)][2];
    Ok(SfcSectionOut {
        pos: section_pos,
        start: section_start,
        end: section_end,
        decl_end,
        pou: pou.to_owned(),
        steps,
        actions,
        transitions,
        property_refs,
    })
}

fn write_sfc_section(s: &SfcSectionOut, out: &mut JsonOut) {
    out.raw("{\"pos\":");
    s.pos.write_json(out);
    out.raw(",\"start\":");
    out.u32(s.start);
    out.raw(",\"end\":");
    out.u32(s.end);
    out.raw(",\"declEnd\":");
    out.u32(s.decl_end);
    out.raw(",\"pou\":");
    out.str(&s.pou);
    out.raw(",\"whole\":true,\"st\":\"\",\"temps\":[],\"steps\":[");
    for (i, step) in s.steps.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"pos\":");
        step.pos.write_json(out);
        out.raw(",\"start\":");
        out.u32(step.start);
        out.raw(",\"end\":");
        out.u32(step.end);
        out.raw(",\"endStepOffset\":");
        out.u32(step.end_step_offset);
        out.raw(",\"name\":");
        out.str(&step.name);
        out.raw(",\"nameStart\":");
        out.u32(step.name_start);
        out.raw(",\"initial\":");
        out.bool(step.initial);
        let action_names: Vec<&str> = step.associations.iter().map(|a| a.name.as_str()).collect();
        out.raw(",\"actions\":");
        out.str_list(&action_names);
        out.raw(",\"actionStarts\":[");
        for (ai, a) in step.associations.iter().enumerate() {
            if ai > 0 {
                out.ch(',');
            }
            out.u32(a.start);
        }
        out.raw("],\"associations\":[");
        for (ai, a) in step.associations.iter().enumerate() {
            if ai > 0 {
                out.ch(',');
            }
            out.raw("{\"name\":");
            out.str(&a.name);
            out.raw(",\"start\":");
            out.u32(a.start);
            out.raw(",\"end\":");
            out.u32(a.end);
            out.raw(",\"requested\":");
            out.str(&a.requested);
            out.raw(",\"qualifier\":");
            out.str(&a.qualifier);
            if let Some(dur) = &a.duration {
                out.raw(",\"duration\":");
                out.str(dur);
            }
            if let Some(dpos) = a.duration_pos {
                out.raw(",\"durationPos\":");
                dpos.write_json(out);
            }
            out.ch('}');
        }
        out.raw("],\"active\":");
        out.str(&step.active);
        out.raw(",\"elapsed\":");
        out.str(&step.elapsed);
        out.ch('}');
    }
    out.raw("],\"actions\":[");
    for (i, a) in s.actions.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"pos\":");
        a.pos.write_json(out);
        out.raw(",\"start\":");
        out.u32(a.start);
        out.raw(",\"end\":");
        out.u32(a.end);
        out.raw(",\"name\":");
        out.str(&a.name);
        out.raw(",\"nameStart\":");
        out.u32(a.name_start);
        out.raw(",\"body\":");
        out.str(&a.body);
        out.raw(",\"bodyStart\":");
        out.u32(a.body_start);
        out.raw(",\"running\":");
        out.str(&a.running);
        out.ch('}');
    }
    out.raw("],\"transitions\":[");
    for (i, t) in s.transitions.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"pos\":");
        t.pos.write_json(out);
        out.raw(",\"start\":");
        out.u32(t.start);
        out.raw(",\"end\":");
        out.u32(t.end);
        out.raw(",\"sources\":[");
        for (si, ep) in t.sources.iter().enumerate() {
            if si > 0 {
                out.ch(',');
            }
            out.raw("{\"name\":");
            out.str(&ep.name);
            out.raw(",\"start\":");
            out.u32(ep.start);
            out.ch('}');
        }
        out.raw("],\"destinations\":[");
        for (di, ep) in t.destinations.iter().enumerate() {
            if di > 0 {
                out.ch(',');
            }
            out.raw("{\"name\":");
            out.str(&ep.name);
            out.raw(",\"start\":");
            out.u32(ep.start);
            out.ch('}');
        }
        out.raw("],\"sourceStart\":");
        out.u32(t.source_start);
        out.raw(",\"sourceEnd\":");
        out.u32(t.source_end);
        out.raw(",\"destinationStart\":");
        out.u32(t.dest_start);
        out.raw(",\"destinationEnd\":");
        out.u32(t.dest_end);
        out.raw(",\"from\":");
        out.str(&t.sources[0].name);
        out.raw(",\"fromStart\":");
        out.u32(t.sources[0].start);
        out.raw(",\"to\":");
        out.str(&t.destinations[0].name);
        out.raw(",\"toStart\":");
        out.u32(t.destinations[0].start);
        out.raw(",\"guard\":");
        out.str(&t.guard);
        out.raw(",\"guardStart\":");
        out.u32(t.guard_start);
        out.raw(",\"evaluated\":");
        out.str(&t.evaluated);
        out.raw(",\"result\":");
        out.str(&t.result);
        out.ch('}');
    }
    out.raw("],\"propertyRefs\":[");
    for (i, ep) in s.property_refs.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"name\":");
        out.str(&ep.name);
        out.raw(",\"start\":");
        out.u32(ep.start);
        out.ch('}');
    }
    out.raw("]}");
}

// ── FBD section reader ─────────────────────────────────────────────────────

struct FbdPinOut {
    name: String,
    text: String,
    start: u32,
    end: u32,
    inout: bool,
}

struct FbdBlockOut {
    kind: &'static str,
    name: String,
    instance: Option<String>,
    inputs: Vec<FbdPinOut>,
    outputs: Vec<FbdPinOut>,
    start: u32,
    end: u32,
    text: String,
    comment: String,
}

struct FbdSectionOut {
    pos: Pos,
    start: u32,
    end: u32,
    decl_end: u32,
    pou: String,
    st: String,
    blocks: Vec<FbdBlockOut>,
}

fn fbd_pin(source: &[u16], toks: &CleanTokens, name: String, from: usize, to: usize) -> FbdPinOut {
    let start = toks.rows[from][1];
    let end = toks.rows[to.saturating_sub(1)][2];
    FbdPinOut {
        name,
        text: u16_str(source, start as usize, end as usize),
        start,
        end,
        inout: false,
    }
}

fn strip_outer_parens(source: &[u16], toks: &CleanTokens, mut from: usize, mut to: usize) -> (usize, usize) {
    while from + 1 < to && toks.is_op(source, from, b'(') && toks.is_op(source, to - 1, b')') {
        let mut depth = 0i32;
        let mut closes_at_end = true;
        for idx in from..to - 1 {
            if toks.is_op(source, idx, b'(') {
                depth += 1;
            } else if toks.is_op(source, idx, b')') {
                depth -= 1;
                if depth == 0 {
                    closes_at_end = false;
                    break;
                }
            }
        }
        if closes_at_end && depth == 1 {
            from += 1;
            to -= 1;
        } else {
            break;
        }
    }
    (from, to)
}

fn fbd_binop_name(source: &[u16], toks: &CleanTokens, idx: usize) -> Option<(u8, &'static str)> {
    let kind = toks.rows[idx][0];
    let w = toks.word(source, idx);
    if kind == KW {
        return match () {
            _ if eq_ascii(w, b"OR") => Some((1, "OR")),
            _ if eq_ascii(w, b"XOR") => Some((2, "XOR")),
            _ if eq_ascii(w, b"AND") => Some((3, "AND")),
            _ if eq_ascii(w, b"MOD") => Some((6, "MOD")),
            _ => None,
        };
    }
    if kind == OP {
        return match () {
            _ if eq_ascii(w, b"&") => Some((3, "AND")),
            _ if eq_ascii(w, b"=") => Some((4, "EQ")),
            _ if eq_ascii(w, b"<>") => Some((4, "NE")),
            _ if eq_ascii(w, b"<") => Some((4, "LT")),
            _ if eq_ascii(w, b">") => Some((4, "GT")),
            _ if eq_ascii(w, b"<=") => Some((4, "LE")),
            _ if eq_ascii(w, b">=") => Some((4, "GE")),
            _ if eq_ascii(w, b"+") => Some((5, "ADD")),
            _ if eq_ascii(w, b"-") => Some((5, "SUB")),
            _ if eq_ascii(w, b"*") => Some((6, "MUL")),
            _ if eq_ascii(w, b"/") => Some((6, "DIV")),
            _ if eq_ascii(w, b"**") => Some((7, "EXPT")),
            _ => None,
        };
    }
    None
}

fn classify_fbd_rhs(
    source: &[u16],
    toks: &CleanTokens,
    raw_from: usize,
    raw_to: usize,
    outputs: &mut Vec<FbdPinOut>,
    st: &ParsedStructure,
    pou_usings: &[String],
) -> Result<(String, Vec<FbdPinOut>), Diag> {
    let (from, to) = strip_outer_parens(source, toks, raw_from, raw_to);
    if from >= to {
        return Err(Diag {
            pos: Pos::from_row(toks.rows[raw_from.min(toks.len())]),
            length: 1,
            message: "expected expression".to_owned(),
        });
    }

    // Find lowest-precedence top-level binary operator (rightmost at same precedence for left-assoc).
    let mut depth = 0i32;
    let mut best: Option<(u8, usize, &'static str)> = None;
    for idx in from..to {
        if toks.is_op(source, idx, b'(') || toks.is_op(source, idx, b'[') {
            depth += 1;
            continue;
        }
        if toks.is_op(source, idx, b')') || toks.is_op(source, idx, b']') {
            depth -= 1;
            continue;
        }
        if depth != 0 || idx == from {
            continue;
        }
        // Skip unary +/- right after another operator or keyword.
        if (toks.is_op(source, idx, b'+') || toks.is_op(source, idx, b'-'))
            && (fbd_binop_name(source, toks, idx - 1).is_some()
                || toks.is_kw(source, idx - 1, b"NOT"))
        {
            continue;
        }
        if let Some((prec, name)) = fbd_binop_name(source, toks, idx) {
            let take = match best {
                None => true,
                Some((bp, _, _)) => prec <= bp,
            };
            if take {
                best = Some((prec, idx, name));
            }
        }
    }
    if let Some((_, op_idx, op_name)) = best {
        return Ok((
            op_name.to_owned(),
            vec![
                fbd_pin(source, toks, "IN1".to_owned(), from, op_idx),
                fbd_pin(source, toks, "IN2".to_owned(), op_idx + 1, to),
            ],
        ));
    }

    // Unary NOT
    if toks.is_kw(source, from, b"NOT") && from + 1 < to {
        return Ok((
            "NOT".to_owned(),
            vec![fbd_pin(source, toks, "IN".to_owned(), from + 1, to)],
        ));
    }

    // Function call `Fn(...)` or qualified `Ns.Fn(...)` (not `REF(...)` constructor and not instance method call `m.Method(...)`)
    if toks.rows[from][0] == IDENT && toks.is_op(source, to - 1, b')') {
        let mut k = from;
        let mut path = toks.text(source, k);
        while k + 2 < to && toks.is_op(source, k + 1, b'.') && toks.rows[k + 2][0] == IDENT {
            k += 2;
            path.push('.');
            path.push_str(&toks.text(source, k));
        }
        if k + 1 < to && toks.is_op(source, k + 1, b'(') {
            // Confirm `(` matches the final `)` at `to - 1`.
            let mut d = 0i32;
            let mut matches_end = true;
            for idx in k + 1..to - 1 {
                if toks.is_op(source, idx, b'(') {
                    d += 1;
                } else if toks.is_op(source, idx, b')') {
                    d -= 1;
                    if d == 0 {
                        matches_end = false;
                        break;
                    }
                }
            }
            if matches_end && d == 1 {
                let is_ref = path.eq_ignore_ascii_case("REF")
                    && !st
                        .pous
                        .iter()
                        .any(|p| p.kind == PouKind::Function && eq_str_ci(&p.name, "REF"));
                let is_method_call = path.contains('.')
                    && !st
                        .pous
                        .iter()
                        .any(|p| p.kind == PouKind::Function && eq_str_ci(&p.name, &path));
                if !is_ref && !is_method_call {
                    // Resolve unqualified USING namespace function name if applicable
                    let fn_name = if !path.contains('.') && st.has_namespaces {
                        pou_usings
                            .iter()
                            .chain(&st.usings)
                            .find_map(|u| {
                                let full = format!("{u}.{path}");
                                st.pous
                                    .iter()
                                    .find(|p| p.kind == PouKind::Function && eq_str_ci(&p.name, &full))
                                    .map(|p| p.name.clone())
                            })
                            .unwrap_or(path)
                    } else {
                        path
                    };
                    let mut inputs = Vec::new();
                    let mut idx = k + 2;
                    while idx < to - 1 {
                        let mut bd = 0i32;
                        let mut end = idx;
                        while end < to - 1 {
                            if toks.is_op(source, end, b'(') || toks.is_op(source, end, b'[') {
                                bd += 1;
                            } else if toks.is_op(source, end, b')') || toks.is_op(source, end, b']')
                            {
                                bd -= 1;
                            } else if bd == 0 && toks.is_op(source, end, b',') {
                                break;
                            }
                            end += 1;
                        }
                        let is_out = idx + 1 < end && toks.is_op2(source, idx + 1, b'=', b'>');
                        let named = is_out || (idx + 1 < end && toks.is_op2(source, idx + 1, b':', b'='));
                        let start = if named { idx + 2 } else { idx };
                        if start >= end {
                            return Err(Diag {
                                pos: Pos::from_row(toks.rows[idx]),
                                length: 1,
                                message: "an FBD input needs a value".to_owned(),
                            });
                        }
                        if is_out && toks.upper(source, idx) == "OUT" {
                            return Err(Diag {
                                pos: Pos::from_row(toks.rows[idx]),
                                length: 3,
                                message: "OUT is the function result in FBD. Use a distinct name for an additional output".to_owned(),
                            });
                        }
                        let pname = if named {
                            toks.text(source, idx)
                        } else {
                            String::new()
                        };
                        let pin = fbd_pin(source, toks, pname, start, end);
                        if is_out {
                            outputs.push(pin);
                        } else {
                            inputs.push(pin);
                        }
                        idx = end + 1;
                    }
                    return Ok((fn_name, inputs));
                }
            }
        }
    }

    // Fallback: MOVE
    Ok((
        "MOVE".to_owned(),
        vec![fbd_pin(source, toks, "IN".to_owned(), from, to)],
    ))
}

fn starts_fbd(c: &TokCursor) -> bool {
    c.is_word(0, b"FBD") && c.kind(1) != OP
}

fn parse_fbd_section(
    c: &mut TokCursor,
    st: &ParsedStructure,
    pou: &str,
    decl_end: u32,
    pou_decls: Option<&[super::structure::VarDecl]>,
    pou_usings: &[String],
    notes: &mut Vec<Diag>,
) -> Option<FbdSectionOut> {
    let open_pos = c.pos(0);
    let begin = c.token_end(c.p) as usize;
    c.p += 1; // FBD
    let mut blocks = Vec::new();
    let mut after = begin;

    let at_fbd_end = |c: &TokCursor| {
        c.at_end()
            || c.is_word(0, b"END_PROGRAM")
            || c.is_kw(0, b"END_FUNCTION")
            || c.is_kw(0, b"END_FUNCTION_BLOCK")
    };

    while !c.is_word(0, b"END_FBD") {
        if at_fbd_end(c) {
            notes.push(Diag {
                pos: open_pos,
                length: 3,
                message: "expected END_FBD".to_owned(),
            });
            return None;
        }
        let at = c.p;
        let start = c.toks.rows[at][1];
        let res = (|| -> Result<FbdBlockOut, Diag> {
            let (head_name, head_pos) = c.eat_ident("an FBD assignment or named block call")?;
            let mut dummy = None;
            c.parse_access_tail(&mut dummy)?;
            let target_end_tok = c.p;
            let mut outputs = Vec::new();
            let (kind, name, instance, inputs) = if c.is_op(0, b'(') {
                if target_end_tok != at + 1 {
                    return Err(Diag {
                        pos: head_pos,
                        length: head_name.len() as u32,
                        message: "an FBD call needs a block instance name".to_owned(),
                    });
                }
                c.p += 1; // (
                let mut inputs = Vec::new();
                while !c.at_end() && !c.is_op(0, b')') {
                    let (pname, ppos) = c.eat_ident("a named FBD pin, such as IN := Run")?;
                    let is_out = c.is_op2(0, b'=', b'>');
                    if !is_out && !c.is_op2(0, b':', b'=') {
                        return Err(Diag {
                            pos: ppos,
                            length: pname.len() as u32,
                            message: "name each FBD pin with := for an input or => for an output"
                                .to_owned(),
                        });
                    }
                    c.p += 1;
                    let op_start = c.p;
                    if is_out {
                        c.eat_ident("a variable to receive the FBD output")?;
                        c.parse_access_tail(&mut dummy)?;
                    } else {
                        c.parse_expr()?;
                    }
                    let op_end = c.p;
                    let pin = fbd_pin(c.source, c.toks, pname, op_start, op_end);
                    if is_out {
                        outputs.push(pin);
                    } else {
                        inputs.push(pin);
                    }
                    if c.is_op(0, b',') {
                        c.p += 1;
                    } else {
                        break;
                    }
                }
                c.eat_op(b')')?;
                let ty = find_declared_type(st, &head_name, pou_decls)
                    .unwrap_or_else(|| head_name.clone());
                ("call", ty, Some(head_name), inputs)
            } else {
                outputs.push(fbd_pin(c.source, c.toks, "OUT".to_owned(), at, target_end_tok));
                c.eat_op2(b':', b'=')?;
                let rhs_from = c.p;
                c.parse_expr()?;
                let rhs_to = c.p;
                let (fn_name, inputs) =
                    classify_fbd_rhs(c.source, c.toks, rhs_from, rhs_to, &mut outputs, st, pou_usings)?;
                ("assign", fn_name, None, inputs)
            };
            let semi = c.eat_op(b';')?;
            let end = semi.offset + 1;
            let comment = comment_text(&u16_str(c.source, after, start as usize));
            Ok(FbdBlockOut {
                kind,
                name,
                instance,
                inputs,
                outputs,
                start,
                end,
                text: u16_str(c.source, start as usize, end as usize),
                comment,
            })
        })();
        match res {
            Ok(mut block) => {
                // Resolve positional input pin names and VAR_IN_OUT flags.
                let info = if block.instance.is_some() {
                    user_block_info(st, &block.name)
                } else {
                    user_fn_info(st, &block.name)
                        .or_else(|| builtin_fn_info(&block.name.to_ascii_uppercase()))
                };
                if let Some(ref info) = info {
                    let inouts: HashSet<String> = info
                        .inputs
                        .iter()
                        .filter(|p| p.inout)
                        .map(|p| p.name.to_ascii_uppercase())
                        .collect();
                    let upper_name = block.name.to_ascii_uppercase();
                    for (idx, pin) in block.inputs.iter_mut().enumerate() {
                        if block.instance.is_none() && pin.name.is_empty() {
                            pin.name = info.inputs.get(idx).map_or_else(
                                || {
                                    format!(
                                        "IN{}",
                                        if upper_name == "MUX" {
                                            idx.saturating_sub(1)
                                        } else {
                                            idx + 1
                                        }
                                    )
                                },
                                |p| p.name.clone(),
                            );
                        }
                        if inouts.contains(&pin.name.to_ascii_uppercase()) {
                            pin.inout = true;
                        }
                    }
                } else if block.instance.is_none() {
                    let upper_name = block.name.to_ascii_uppercase();
                    for (idx, pin) in block.inputs.iter_mut().enumerate() {
                        if pin.name.is_empty() {
                            pin.name = format!(
                                "IN{}",
                                if upper_name == "MUX" {
                                    idx.saturating_sub(1)
                                } else {
                                    idx + 1
                                }
                            );
                        }
                    }
                }
                after = block.end as usize;
                blocks.push(block);
            }
            Err(d) => {
                notes.push(d);
                while !c.is_word(0, b"END_FBD") && !at_fbd_end(c) {
                    let is_semi = c.is_op(0, b';');
                    c.p += 1;
                    if is_semi {
                        break;
                    }
                }
                if !c.at_end() {
                    after = c.toks.rows[c.p][1] as usize;
                }
            }
        }
    }
    let close_off = c.pos(0).offset as usize;
    let mut end = c.token_end(c.p);
    c.p += 1; // END_FBD
    if c.is_op(0, b';') {
        end = c.pos(0).offset + 1;
        c.p += 1;
    }
    Some(FbdSectionOut {
        pos: open_pos,
        start: open_pos.offset,
        end,
        decl_end,
        pou: pou.to_owned(),
        st: u16_str(c.source, begin, close_off).trim().to_owned(),
        blocks,
    })
}

fn write_fbd_pin(p: &FbdPinOut, out: &mut JsonOut) {
    out.raw("{\"name\":");
    out.str(&p.name);
    out.raw(",\"text\":");
    out.str(&p.text);
    out.raw(",\"start\":");
    out.u32(p.start);
    out.raw(",\"end\":");
    out.u32(p.end);
    if p.inout {
        out.raw(",\"inout\":true");
    }
    out.ch('}');
}

fn write_fbd_section(s: &FbdSectionOut, out: &mut JsonOut) {
    out.raw("{\"pos\":");
    s.pos.write_json(out);
    out.raw(",\"start\":");
    out.u32(s.start);
    out.raw(",\"end\":");
    out.u32(s.end);
    out.raw(",\"declEnd\":");
    out.u32(s.decl_end);
    out.raw(",\"pou\":");
    out.str(&s.pou);
    out.raw(",\"whole\":true,\"st\":");
    out.str(&s.st);
    out.raw(",\"blocks\":[");
    for (i, b) in s.blocks.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"kind\":");
        out.str(b.kind);
        out.raw(",\"name\":");
        out.str(&b.name);
        if let Some(inst) = &b.instance {
            out.raw(",\"instance\":");
            out.str(inst);
        }
        out.raw(",\"inputs\":[");
        for (pi, p) in b.inputs.iter().enumerate() {
            if pi > 0 {
                out.ch(',');
            }
            write_fbd_pin(p, out);
        }
        out.raw("],\"outputs\":[");
        for (pi, p) in b.outputs.iter().enumerate() {
            if pi > 0 {
                out.ch(',');
            }
            write_fbd_pin(p, out);
        }
        out.raw("],\"start\":");
        out.u32(b.start);
        out.raw(",\"end\":");
        out.u32(b.end);
        out.raw(",\"text\":");
        out.str(&b.text);
        if !b.comment.is_empty() {
            out.raw(",\"comment\":");
            out.str(&b.comment);
        }
        out.ch('}');
    }
    out.raw("]}");
}

// ── Whole-document diagram scan ────────────────────────────────────────────

struct DiagramsResult {
    ladder: Vec<LdSectionOut>,
    sfc: Vec<SfcSectionOut>,
    fbd: Vec<FbdSectionOut>,
    notes: Vec<Diag>,
}

fn scan_body_diagrams(
    source: &[u16],
    toks: &CleanTokens,
    st: &ParsedStructure,
    body_start: u32,
    body_end: u32,
    pou: &str,
    in_function: bool,
    pou_decls: Option<&[super::structure::VarDecl]>,
    pou_usings: &[String],
    out: &mut DiagramsResult,
) {
    let start_tok = toks.rows[..toks.len()].partition_point(|r| r[1] < body_start);
    let end_tok = toks.rows[..toks.len()].partition_point(|r| r[1] < body_end);
    if start_tok >= end_tok {
        return;
    }
    let mut temps = FreshTemps::new(source, toks);
    let mut c = TokCursor::new(source, toks, start_tok, end_tok);
    // Skip leading METHOD/PROPERTY blocks inside FUNCTION_BLOCK before body.
    while !c.at_end()
        && (c.is_word(0, b"METHOD")
            || c.is_word(0, b"PROPERTY_GET")
            || c.is_word(0, b"PROPERTY_SET"))
    {
        let close: &[u8] = if c.is_word(0, b"METHOD") {
            b"END_METHOD"
        } else {
            b"END_PROPERTY"
        };
        while !c.at_end() && !c.is_word(0, close) {
            c.p += 1;
        }
        if !c.at_end() {
            c.p += 1;
        }
        if c.is_op(0, b';') {
            c.p += 1;
        }
    }
    if c.at_end() {
        return;
    }
    if starts_sfc(&c) {
        if in_function {
            out.notes.push(Diag {
                pos: c.pos(0),
                length: 1,
                message: "A Sequential Function Chart needs a PROGRAM or FUNCTION_BLOCK to remember its active step.".to_owned(),
            });
            return;
        }
        match parse_sfc_section(&mut c, pou, body_start, &mut temps) {
            Ok(sec) => {
                if !c.at_end()
                    && !c.is_word(0, b"END_PROGRAM")
                    && !c.is_kw(0, b"END_FUNCTION_BLOCK")
                    && !c.is_word(0, b"METHOD")
                    && !c.is_word(0, b"PROPERTY_GET")
                    && !c.is_word(0, b"PROPERTY_SET")
                {
                    out.notes.push(c.err(format!("unexpected '{}'", c.text(0))));
                }
                out.sfc.push(sec);
            }
            Err(d) => out.notes.push(d),
        }
        return;
    }
    if starts_fbd(&c) {
        if let Some(sec) = parse_fbd_section(&mut c, st, pou, body_start, pou_decls, pou_usings, &mut out.notes) {
            out.fbd.push(sec);
        }
        return;
    }
    let first_ld = out.ladder.len();
    let mut plain = 0usize;
    while !c.at_end() {
        if c.is_word(0, b"METHOD")
            || c.is_word(0, b"PROPERTY_GET")
            || c.is_word(0, b"PROPERTY_SET")
        {
            break;
        }
        if starts_ladder(&c) {
            if let Some(sec) = parse_ladder_section(
                &mut c,
                st,
                pou,
                body_start,
                pou_decls,
                pou_usings,
                &mut temps,
                &mut out.notes,
            ) {
                out.ladder.push(sec);
            }
            continue;
        }
        if !c.is_op(0, b';') {
            plain += 1;
        }
        c.p += 1;
    }
    if out.ladder.len() == first_ld + 1 && plain == 0 {
        out.ladder[first_ld].whole = true;
    }
}

fn read_all_diagrams(source: &[u16]) -> Option<DiagramsResult> {
    let toks = CleanTokens::lex(source)?;
    let st = parse_structure(source, &toks);
    let mut res = DiagramsResult {
        ladder: Vec::new(),
        sfc: Vec::new(),
        fbd: Vec::new(),
        notes: Vec::new(),
    };

    for p in &st.pous {
        if !matches!(
            p.kind,
            PouKind::Program | PouKind::FunctionBlock | PouKind::Function
        ) {
            continue;
        }
        let body_end = p.end_kw_offset;
        scan_body_diagrams(
            source,
            &toks,
            &st,
            p.body_start,
            body_end,
            &p.name,
            p.kind == PouKind::Function,
            Some(&p.decls),
            &p.usings,
            &mut res,
        );
    }

    let top_end = st
        .configuration
        .as_ref()
        .filter(|c| c.offset >= st.body_start)
        .map_or(source.len() as u32, |c| c.offset);
    scan_body_diagrams(
        source,
        &toks,
        &st,
        st.body_start,
        top_end,
        "",
        false,
        None,
        &[],
        &mut res,
    );

    Some(res)
}

// ── Public query entry points (ops 10..=14) ────────────────────────────────

pub fn query_read_diagrams(source: &[u16]) -> Vec<u8> {
    let mut out = JsonOut::with_capacity(1024);
    let Some(res) = read_all_diagrams(source) else {
        out.raw("{\"ok\":false,\"ladder\":[],\"sfc\":[],\"fbd\":[],\"notes\":[]}");
        return out.into_bytes();
    };
    out.raw("{\"ok\":true,\"ladder\":[");
    for (i, sec) in res.ladder.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"pou\":");
        out.str(&sec.pou);
        out.raw(",\"whole\":");
        out.bool(sec.whole);
        out.raw(",\"start\":");
        out.u32(sec.start);
        out.raw(",\"end\":");
        out.u32(sec.end);
        out.raw(",\"declEnd\":");
        out.u32(sec.decl_end);
        out.raw(",\"rungs\":[");
        for (ri, r) in sec.rungs.iter().enumerate() {
            if ri > 0 {
                out.ch(',');
            }
            out.raw("{\"comment\":");
            out.str(&r.comment);
            out.raw(",\"start\":");
            out.u32(r.start);
            out.raw(",\"end\":");
            out.u32(r.end);
            if let Some(lbl) = &r.label {
                out.raw(",\"label\":");
                out.str(lbl);
            }
            if let Some(ex) = &r.exit {
                out.raw(",\"exit\":");
                match ex {
                    LdExit::Return => out.raw("{\"kind\":\"return\"}"),
                    LdExit::Jump(lbl) => {
                        out.raw("{\"kind\":\"jump\",\"label\":");
                        out.str(lbl);
                        out.ch('}');
                    }
                }
            }
            out.raw(",\"elements\":[");
            for (ei, el) in r.elements.iter().enumerate() {
                if ei > 0 {
                    out.ch(',');
                }
                write_ld_elem(el, &mut out);
            }
            out.raw("]}");
        }
        out.raw("]}");
    }
    out.raw("],\"sfc\":[");
    for (i, sec) in res.sfc.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        write_sfc_section(sec, &mut out);
    }
    out.raw("],\"fbd\":[");
    for (i, sec) in res.fbd.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        write_fbd_section(sec, &mut out);
    }
    out.raw("],\"notes\":[");
    for (i, d) in res.notes.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        d.write_json(&mut out);
    }
    out.raw("]}");
    out.into_bytes()
}

pub fn query_check_sfc_duration(source: &[u16]) -> Vec<u8> {
    let mut out = JsonOut::with_capacity(128);
    let raw = String::from_utf16_lossy(source);
    let has_trivia = raw.contains("//")
        || raw.contains("(*")
        || raw.contains("/*")
        || raw.contains('{')
        || raw.contains('}');
    let Some(toks) = CleanTokens::lex(source) else {
        out.raw("{\"ok\":false,\"message\":");
        out.str(DURATION_HINT);
        out.raw(",\"pos\":{\"offset\":0,\"line\":1,\"col\":1}}");
        return out.into_bytes();
    };
    let mut c = TokCursor::new(source, &toks, 0, toks.len());
    match read_sfc_duration(&mut c) {
        Ok(_) if c.at_end() && !has_trivia => {
            out.raw("{\"ok\":true}");
        }
        Ok(_) => {
            out.raw("{\"ok\":false,\"message\":");
            out.str(DURATION_HINT);
            out.raw(",\"pos\":");
            c.pos(0).write_json(&mut out);
            out.ch('}');
        }
        Err(d) => {
            out.raw("{\"ok\":false,\"message\":");
            out.str(&d.message);
            out.raw(",\"pos\":");
            d.pos.write_json(&mut out);
            out.ch('}');
        }
    }
    out.into_bytes()
}

pub fn query_check_sfc_fragment(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let kind = args.get_str("kind").unwrap_or("guard");
    let mut out = JsonOut::with_capacity(128);
    let Some(toks) = CleanTokens::lex(source) else {
        out.raw("{\"ok\":false,\"message\":\"invalid syntax\",\"pos\":{\"offset\":0,\"line\":1,\"col\":1}}");
        return out.into_bytes();
    };
    let mut c = TokCursor::new(source, &toks, 0, toks.len());
    if kind == "fbdPin" {
        for i in 0..toks.len() {
            if toks.is_op(source, i, b';') {
                out.raw("{\"ok\":false,\"hasSemi\":true,\"message\":\"unexpected ';'\",\"pos\":");
                Pos::from_row(toks.rows[i]).write_json(&mut out);
                out.ch('}');
                return out.into_bytes();
            }
        }
        out.raw("{\"ok\":true}");
        return out.into_bytes();
    }
    let res = if kind == "action" {
        c.parse_stmt_list(|cur| cur.is_word(0, b"END_ACTION"))
    } else {
        c.parse_expr()
    };
    match res {
        Ok(()) if c.at_end() => out.raw("{\"ok\":true}"),
        Ok(()) => {
            out.raw("{\"ok\":false,\"message\":");
            out.str(&format!("unexpected text after SFC {kind}: '{}'", c.text(0)));
            out.raw(",\"pos\":");
            c.pos(0).write_json(&mut out);
            out.ch('}');
        }
        Err(d) => {
            out.raw("{\"ok\":false,\"message\":");
            out.str(&d.message);
            out.raw(",\"pos\":");
            d.pos.write_json(&mut out);
            out.ch('}');
        }
    }
    out.into_bytes()
}

pub fn query_own_catalog(source: &[u16], args: &JsonVal) -> Vec<u8> {
    let except = args.get_str("except").unwrap_or("");
    let mut out = JsonOut::with_capacity(512);
    out.ch('[');
    let Some(toks) = CleanTokens::lex(source) else {
        out.ch(']');
        return out.into_bytes();
    };
    let st = parse_structure(source, &toks);
    let mut first = true;
    let write_pins = |pins: &[(&str, String, bool)], out: &mut JsonOut| {
        out.ch('[');
        for (i, (name, ty, is_bool)) in pins.iter().enumerate() {
            if i > 0 {
                out.ch(',');
            }
            out.raw("{\"name\":");
            out.str(name);
            out.raw(",\"type\":");
            out.str(ty);
            out.raw(",\"bool\":");
            out.bool(*is_bool);
            out.ch('}');
        }
        out.ch(']');
    };

    for p in &st.pous {
        if p.kind != PouKind::FunctionBlock || eq_str_ci(&p.name, except) {
            continue;
        }
        if !first {
            out.ch(',');
        }
        first = false;
        let inputs: Vec<(&str, String, bool)> = p
            .decls
            .iter()
            .filter(|d| d.section == "VAR_INPUT" || d.section == "VAR_IN_OUT")
            .map(|d| {
                let tn = type_info_name(&d.type_info);
                let b = tn == "BOOL";
                (d.name.as_str(), tn, b)
            })
            .collect();
        let outputs: Vec<(&str, String, bool)> = p
            .decls
            .iter()
            .filter(|d| d.section == "VAR_OUTPUT")
            .map(|d| {
                let tn = type_info_name(&d.type_info);
                let b = tn == "BOOL";
                (d.name.as_str(), tn, b)
            })
            .collect();
        out.raw("{\"name\":");
        out.str(&p.name);
        out.raw(",\"kind\":\"block\",\"group\":\"Function blocks in this program\",\"own\":true,\"inputs\":");
        write_pins(&inputs, &mut out);
        out.raw(",\"outputs\":");
        write_pins(&outputs, &mut out);
        out.raw(",\"extensible\":false,\"summary\":");
        out.str(&format!(
            "A {} of its own on the rung, declared in this POU",
            p.name
        ));
        out.ch('}');
    }
    for p in &st.pous {
        if p.kind != PouKind::Function || eq_str_ci(&p.name, except) {
            continue;
        }
        if !first {
            out.ch(',');
        }
        first = false;
        let ret = p
            .ret
            .as_ref()
            .map(type_info_name)
            .unwrap_or_default();
        let is_bool = ret == "BOOL";
        let inputs: Vec<(&str, String, bool)> = p
            .decls
            .iter()
            .filter(|d| d.section == "VAR_INPUT" || d.section == "VAR_IN_OUT")
            .map(|d| {
                let tn = type_info_name(&d.type_info);
                let b = tn == "BOOL";
                (d.name.as_str(), tn, b)
            })
            .collect();
        let mut outputs: Vec<(&str, String, bool)> = vec![("OUT", ret.clone(), is_bool)];
        for d in &p.decls {
            if d.section == "VAR_OUTPUT" {
                let tn = type_info_name(&d.type_info);
                let b = tn == "BOOL";
                outputs.push((d.name.as_str(), tn, b));
            }
        }
        let summary = if is_bool {
            format!("Starts the rung with what {} returns", p.name)
        } else {
            format!(
                "Runs while the rung is on; its {ret} result goes where OUT points"
            )
        };
        out.raw("{\"name\":");
        out.str(&p.name);
        out.raw(",\"kind\":");
        out.str(if is_bool { "condition" } else { "function" });
        out.raw(",\"group\":\"Functions in this program\",\"own\":true,\"inputs\":");
        write_pins(&inputs, &mut out);
        out.raw(",\"outputs\":");
        write_pins(&outputs, &mut out);
        out.raw(",\"extensible\":false,\"summary\":");
        out.str(&summary);
        out.ch('}');
    }
    out.ch(']');
    out.into_bytes()
}

pub fn query_ladder_marks(source: &[u16]) -> Vec<u8> {
    let mut out = JsonOut::with_capacity(256);
    let Some(res) = read_all_diagrams(source) else {
        out.raw("{\"ladder\":[],\"sfc\":[],\"fbd\":[]}");
        return out.into_bytes();
    };
    out.raw("{\"ladder\":[");
    for (i, s) in res.ladder.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.raw("{\"start\":");
        out.u32(s.start);
        out.raw(",\"whole\":");
        out.bool(s.whole);
        out.ch('}');
    }
    out.raw("],\"sfc\":[");
    for (i, s) in res.sfc.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.u32(s.start);
    }
    out.raw("],\"fbd\":[");
    for (i, s) in res.fbd.iter().enumerate() {
        if i > 0 {
            out.ch(',');
        }
        out.u32(s.start);
    }
    out.raw("]}");
    out.into_bytes()
}

// Keep PouDef imported cleanly for readability
#[allow(dead_code)]
fn _pou_ref(_: &PouDef) {}
