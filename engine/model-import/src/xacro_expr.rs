//! Python-subset expression evaluator for xacro `${...}` (`core/xacroExpr.ts`).
use crate::json::JsonVal;
use std::collections::HashMap;
use std::f64::consts::{E, PI, TAU};

#[derive(Clone, Debug)]
pub enum XVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(Vec<XVal>),
    Dict(Vec<(String, XVal)>),
    Builtin(BuiltinFn),
    StrMethod { target: String, method: &'static str },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BuiltinFn {
    Sin, Cos, Tan, Asin, Acos, Atan, Atan2,
    Sqrt, Exp, Log, Fabs, Floor, Ceil, Pow, Radians, Degrees,
    Abs, Min, Max, Round, Float, Int, Str, Bool, Len,
    LoadYaml, XacroArg, NoopNull, Dotify,
}

#[derive(Clone, Debug)]
pub enum ExprErr {
    Expr(String),
    /// Signal upward from `load_yaml` / `xacro.arg` to the xacro expander.
    Host(HostCall),
}

#[derive(Clone, Debug)]
pub enum HostCall {
    LoadYaml(String),
    Arg(String),
}

impl XVal {
    pub fn from_json(v: &JsonVal) -> Self {
        match v {
            JsonVal::Null => XVal::Null,
            JsonVal::Bool(b) => XVal::Bool(*b),
            JsonVal::Num(n) => XVal::Num(*n),
            JsonVal::Str(s) => XVal::Str(s.clone()),
            JsonVal::Arr(a) => XVal::List(a.iter().map(XVal::from_json).collect()),
            JsonVal::Obj(o) => XVal::Dict(o.iter().map(|(k, v)| (k.clone(), XVal::from_json(v))).collect()),
        }
    }

    pub fn to_json(&self) -> JsonVal {
        match self {
            XVal::Null | XVal::Builtin(_) | XVal::StrMethod { .. } => JsonVal::Null,
            XVal::Bool(b) => JsonVal::Bool(*b),
            XVal::Num(n) => JsonVal::Num(*n),
            XVal::Str(s) => JsonVal::Str(s.clone()),
            XVal::List(a) => JsonVal::Arr(a.iter().map(XVal::to_json).collect()),
            XVal::Dict(o) => JsonVal::Obj(o.iter().map(|(k, v)| (k.clone(), v.to_json())).collect()),
        }
    }

    pub fn truthy(&self) -> bool {
        match self {
            XVal::Null => false,
            XVal::Bool(b) => *b,
            XVal::Num(n) => *n != 0.0 && !n.is_nan(),
            XVal::Str(s) => !s.is_empty(),
            XVal::List(a) => !a.is_empty(),
            XVal::Dict(o) => !o.is_empty(),
            XVal::Builtin(_) | XVal::StrMethod { .. } => true,
        }
    }

    pub fn display(&self) -> String {
        match self {
            XVal::Bool(true) => "True".into(),
            XVal::Bool(false) => "False".into(),
            XVal::Null => "None".into(),
            XVal::Num(n) => {
                if *n == 0.0 {
                    "0".into()
                } else if n.is_infinite() {
                    if n.is_sign_positive() { "Infinity".into() } else { "-Infinity".into() }
                } else {
                    format!("{n}")
                }
            }
            XVal::Str(s) => s.clone(),
            XVal::Builtin(_) | XVal::StrMethod { .. } => "<function>".into(),
            XVal::List(items) => {
                let inner: Vec<String> = items.iter().map(XVal::repr).collect();
                format!("[{}]", inner.join(", "))
            }
            XVal::Dict(entries) => {
                let inner: Vec<String> = entries
                    .iter()
                    .map(|(k, v)| format!("'{k}': {}", v.repr()))
                    .collect();
                format!("{{{}}}", inner.join(", "))
            }
        }
    }

    pub fn repr(&self) -> String {
        match self {
            XVal::Str(s) => format!("'{s}'"),
            _ => self.display(),
        }
    }

    pub fn as_num(&self) -> Result<f64, ExprErr> {
        match self {
            XVal::Num(n) => Ok(*n),
            XVal::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
            XVal::Str(s) => {
                let t = s.trim();
                if !t.is_empty()
                    && let Ok(n) = t.parse::<f64>()
                    && n.is_finite()
                {
                    return Ok(n);
                }
                Err(ExprErr::Expr(format!("{} is not a number", self.repr())))
            }
            _ => Err(ExprErr::Expr(format!("{} is not a number", self.repr()))),
        }
    }

    fn is_numeric(&self) -> bool {
        matches!(self, XVal::Num(_) | XVal::Bool(_))
    }
}

pub fn python_builtins() -> HashMap<String, XVal> {
    let mut math_entries: Vec<(String, XVal)> = vec![
        ("pi".into(), XVal::Num(PI)),
        ("e".into(), XVal::Num(E)),
        ("tau".into(), XVal::Num(TAU)),
        ("inf".into(), XVal::Num(f64::INFINITY)),
        ("sin".into(), XVal::Builtin(BuiltinFn::Sin)),
        ("cos".into(), XVal::Builtin(BuiltinFn::Cos)),
        ("tan".into(), XVal::Builtin(BuiltinFn::Tan)),
        ("asin".into(), XVal::Builtin(BuiltinFn::Asin)),
        ("acos".into(), XVal::Builtin(BuiltinFn::Acos)),
        ("atan".into(), XVal::Builtin(BuiltinFn::Atan)),
        ("atan2".into(), XVal::Builtin(BuiltinFn::Atan2)),
        ("sqrt".into(), XVal::Builtin(BuiltinFn::Sqrt)),
        ("exp".into(), XVal::Builtin(BuiltinFn::Exp)),
        ("log".into(), XVal::Builtin(BuiltinFn::Log)),
        ("fabs".into(), XVal::Builtin(BuiltinFn::Fabs)),
        ("floor".into(), XVal::Builtin(BuiltinFn::Floor)),
        ("ceil".into(), XVal::Builtin(BuiltinFn::Ceil)),
        ("pow".into(), XVal::Builtin(BuiltinFn::Pow)),
        ("radians".into(), XVal::Builtin(BuiltinFn::Radians)),
        ("degrees".into(), XVal::Builtin(BuiltinFn::Degrees)),
    ];
    let mut map: HashMap<String, XVal> = HashMap::new();
    for (k, v) in &math_entries {
        map.insert(k.clone(), v.clone());
    }
    map.insert("math".into(), XVal::Dict(std::mem::take(&mut math_entries)));
    map.insert("abs".into(), XVal::Builtin(BuiltinFn::Abs));
    map.insert("min".into(), XVal::Builtin(BuiltinFn::Min));
    map.insert("max".into(), XVal::Builtin(BuiltinFn::Max));
    map.insert("round".into(), XVal::Builtin(BuiltinFn::Round));
    map.insert("float".into(), XVal::Builtin(BuiltinFn::Float));
    map.insert("int".into(), XVal::Builtin(BuiltinFn::Int));
    map.insert("str".into(), XVal::Builtin(BuiltinFn::Str));
    map.insert("bool".into(), XVal::Builtin(BuiltinFn::Bool));
    map.insert("len".into(), XVal::Builtin(BuiltinFn::Len));
    map
}

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Name(String),
    Op(&'static str),
    End,
}

const OPS: &[&str] = &[
    "**", "//", "==", "!=", "<=", ">=", "+", "-", "*", "/", "%", "<", ">", "(", ")", "[", "]",
    "{", "}", ",", ".", ":",
];

fn lex(src: &str) -> Result<Vec<Tok>, ExprErr> {
    let mut out = Vec::new();
    let bytes = src.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Number: `(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`
        if b.is_ascii_digit() || (b == b'.' && bytes.get(i + 1).is_some_and(u8::is_ascii_digit)) {
            let start = i;
            if b == b'.' {
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
            } else {
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                if i < bytes.len() && bytes[i] == b'.' {
                    i += 1;
                    while i < bytes.len() && bytes[i].is_ascii_digit() {
                        i += 1;
                    }
                }
            }
            if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
                let save = i;
                i += 1;
                if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
                    i += 1;
                }
                let digits_start = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                if i == digits_start {
                    i = save;
                }
            }
            let n: f64 = src[start..i]
                .parse()
                .map_err(|_| ExprErr::Expr(format!("invalid number in {src}")))?;
            out.push(Tok::Num(n));
            continue;
        }
        if b == b'"' || b == b'\'' {
            let q = b;
            let mut s = String::new();
            let mut j = i + 1;
            while j < bytes.len() && bytes[j] != q {
                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                    j += 1;
                    let ch = src[j..].chars().next().unwrap();
                    match ch {
                        'n' => s.push('\n'),
                        't' => s.push('\t'),
                        other => s.push(other),
                    }
                    j += ch.len_utf8();
                } else {
                    let ch = src[j..].chars().next().unwrap();
                    s.push(ch);
                    j += ch.len_utf8();
                }
            }
            if j >= bytes.len() {
                return Err(ExprErr::Expr(format!("unterminated string in {src}")));
            }
            out.push(Tok::Str(s));
            i = j + 1;
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            out.push(Tok::Name(src[start..i].to_string()));
            continue;
        }
        if let Some(&op) = OPS.iter().find(|&&o| src[i..].starts_with(o)) {
            out.push(Tok::Op(op));
            i += op.len();
            continue;
        }
        let ch = src[i..].chars().next().unwrap();
        return Err(ExprErr::Expr(format!("unexpected '{ch}' in {src}")));
    }
    out.push(Tok::End);
    Ok(out)
}

#[derive(Clone, Debug)]
enum Ast {
    Num(f64),
    Str(String),
    Bool(bool),
    Null,
    Name(String),
    List(Vec<Ast>),
    Dict(Vec<(Ast, Ast)>),
    Ternary { then_e: Box<Ast>, cond: Box<Ast>, else_e: Box<Ast> },
    Or(Box<Ast>, Box<Ast>),
    And(Box<Ast>, Box<Ast>),
    Not(Box<Ast>),
    Compare { first: Box<Ast>, ops: Vec<&'static str>, rest: Vec<Ast> },
    Bin(&'static str, Box<Ast>, Box<Ast>),
    Unary(bool, Box<Ast>), // neg?
    Pow(Box<Ast>, Box<Ast>),
    Index(Box<Ast>, Box<Ast>),
    Attr(Box<Ast>, String),
    Call(Box<Ast>, Vec<Ast>),
}

struct ExprParser<'a> {
    src: &'a str,
    toks: Vec<Tok>,
    p: usize,
}

impl<'a> ExprParser<'a> {
    fn peek(&self) -> &Tok {
        &self.toks[self.p]
    }
    fn is_op(&self, v: &str) -> bool {
        matches!(self.peek(), Tok::Op(o) if *o == v)
    }
    fn is_word(&self, v: &str) -> bool {
        matches!(self.peek(), Tok::Name(n) if n == v)
    }
    fn expect_op(&mut self, v: &str) -> Result<(), ExprErr> {
        if !self.is_op(v) {
            return Err(ExprErr::Expr(format!("expected '{v}' in {}", self.src)));
        }
        self.p += 1;
        Ok(())
    }

    fn ternary(&mut self) -> Result<Ast, ExprErr> {
        let a = self.or_expr()?;
        if !self.is_word("if") {
            return Ok(a);
        }
        self.p += 1;
        let c = self.or_expr()?;
        if !self.is_word("else") {
            return Err(ExprErr::Expr(format!("expected 'else' in {}", self.src)));
        }
        self.p += 1;
        let b = self.ternary()?;
        Ok(Ast::Ternary {
            then_e: Box::new(a),
            cond: Box::new(c),
            else_e: Box::new(b),
        })
    }

    fn or_expr(&mut self) -> Result<Ast, ExprErr> {
        let mut a = self.and_expr()?;
        while self.is_word("or") {
            self.p += 1;
            let r = self.and_expr()?;
            a = Ast::Or(Box::new(a), Box::new(r));
        }
        Ok(a)
    }

    fn and_expr(&mut self) -> Result<Ast, ExprErr> {
        let mut a = self.not_expr()?;
        while self.is_word("and") {
            self.p += 1;
            let r = self.not_expr()?;
            a = Ast::And(Box::new(a), Box::new(r));
        }
        Ok(a)
    }

    fn not_expr(&mut self) -> Result<Ast, ExprErr> {
        if self.is_word("not") {
            self.p += 1;
            return Ok(Ast::Not(Box::new(self.not_expr()?)));
        }
        self.comparison()
    }

    fn comparison(&mut self) -> Result<Ast, ExprErr> {
        let first = self.sum()?;
        let mut ops = Vec::new();
        let mut rest = Vec::new();
        loop {
            let op: Option<&'static str> = match self.peek() {
                Tok::Op(o) if matches!(*o, "==" | "!=" | "<" | "<=" | ">" | ">=") => Some(*o),
                Tok::Name(n) if n == "in" => Some("in"),
                Tok::Name(n)
                    if n == "not"
                        && matches!(self.toks.get(self.p + 1), Some(Tok::Name(m)) if m == "in") =>
                {
                    self.p += 1;
                    Some("not in")
                }
                Tok::Name(n) if n == "is" => {
                    if matches!(self.toks.get(self.p + 1), Some(Tok::Name(m)) if m == "not") {
                        self.p += 1;
                        Some("is not")
                    } else {
                        Some("is")
                    }
                }
                _ => None,
            };
            let Some(op) = op else { break };
            self.p += 1;
            ops.push(op);
            rest.push(self.sum()?);
        }
        if ops.is_empty() {
            Ok(first)
        } else {
            Ok(Ast::Compare {
                first: Box::new(first),
                ops,
                rest,
            })
        }
    }

    fn sum(&mut self) -> Result<Ast, ExprErr> {
        let mut a = self.term()?;
        while let Tok::Op(op @ ("+" | "-")) = *self.peek() {
            self.p += 1;
            let r = self.term()?;
            a = Ast::Bin(op, Box::new(a), Box::new(r));
        }
        Ok(a)
    }

    fn term(&mut self) -> Result<Ast, ExprErr> {
        let mut a = self.factor()?;
        while let Tok::Op(op @ ("*" | "/" | "//" | "%")) = *self.peek() {
            self.p += 1;
            let r = self.factor()?;
            a = Ast::Bin(op, Box::new(a), Box::new(r));
        }
        Ok(a)
    }

    fn factor(&mut self) -> Result<Ast, ExprErr> {
        if let Tok::Op(op @ ("-" | "+")) = *self.peek() {
            self.p += 1;
            let a = self.factor()?;
            return Ok(Ast::Unary(op == "-", Box::new(a)));
        }
        self.power()
    }

    fn power(&mut self) -> Result<Ast, ExprErr> {
        let a = self.postfix()?;
        if !self.is_op("**") {
            return Ok(a);
        }
        self.p += 1;
        let b = self.factor()?;
        Ok(Ast::Pow(Box::new(a), Box::new(b)))
    }

    fn postfix(&mut self) -> Result<Ast, ExprErr> {
        let mut a = self.atom()?;
        loop {
            if self.is_op("[") {
                self.p += 1;
                let k = self.ternary()?;
                self.expect_op("]")?;
                a = Ast::Index(Box::new(a), Box::new(k));
            } else if self.is_op(".") {
                self.p += 1;
                let name = match self.peek().clone() {
                    Tok::Name(n) => {
                        self.p += 1;
                        n
                    }
                    _ => return Err(ExprErr::Expr(format!("expected a name after '.' in {}", self.src))),
                };
                a = Ast::Attr(Box::new(a), name);
            } else if self.is_op("(") {
                self.p += 1;
                let mut args = Vec::new();
                while !self.is_op(")") {
                    args.push(self.ternary()?);
                    if !self.is_op(")") {
                        self.expect_op(",")?;
                    }
                }
                self.p += 1;
                a = Ast::Call(Box::new(a), args);
            } else {
                return Ok(a);
            }
        }
    }

    fn atom(&mut self) -> Result<Ast, ExprErr> {
        let t = self.peek().clone();
        self.p += 1;
        match t {
            Tok::Num(v) => Ok(Ast::Num(v)),
            Tok::Str(v) => Ok(Ast::Str(v)),
            Tok::Name(n) => match n.as_str() {
                "True" => Ok(Ast::Bool(true)),
                "False" => Ok(Ast::Bool(false)),
                "None" => Ok(Ast::Null),
                _ => Ok(Ast::Name(n)),
            },
            Tok::Op(open @ ("(" | "[")) => {
                let close = if open == "(" { ")" } else { "]" };
                let mut items = Vec::new();
                let mut comma = false;
                while !self.is_op(close) {
                    items.push(self.ternary()?);
                    if !self.is_op(close) {
                        self.expect_op(",")?;
                        comma = true;
                    }
                }
                self.p += 1;
                if close == ")" && items.len() == 1 && !comma {
                    Ok(items.into_iter().next().unwrap())
                } else {
                    Ok(Ast::List(items))
                }
            }
            Tok::Op("{") => {
                let mut entries = Vec::new();
                while !self.is_op("}") {
                    let k = self.ternary()?;
                    self.expect_op(":")?;
                    let v = self.ternary()?;
                    entries.push((k, v));
                    if !self.is_op("}") {
                        self.expect_op(",")?;
                    }
                }
                self.p += 1;
                Ok(Ast::Dict(entries))
            }
            Tok::Op(o) => Err(ExprErr::Expr(format!("unexpected '{o}' in {}", self.src))),
            Tok::End => Err(ExprErr::Expr(format!("unexpected end in {}", self.src))),
        }
    }
}

fn equal(a: &XVal, b: &XVal) -> bool {
    if a.is_numeric() && b.is_numeric() {
        return a.as_num().ok() == b.as_num().ok();
    }
    match (a, b) {
        (XVal::Null, XVal::Null) => true,
        (XVal::Str(x), XVal::Str(y)) => x == y,
        (XVal::List(x), XVal::List(y)) => x.len() == y.len() && x.iter().zip(y).all(|(u, v)| equal(u, v)),
        _ => false,
    }
}

fn identical(a: &XVal, b: &XVal) -> bool {
    match (a, b) {
        (XVal::Null, XVal::Null) => true,
        (XVal::Bool(x), XVal::Bool(y)) => x == y,
        (XVal::Num(x), XVal::Num(y)) => x == y,
        (XVal::Str(x), XVal::Str(y)) => x == y,
        _ => false,
    }
}

fn arith(op: &str, a: XVal, b: XVal) -> Result<XVal, ExprErr> {
    if op == "+" {
        if let (XVal::Str(x), XVal::Str(y)) = (&a, &b) {
            return Ok(XVal::Str(format!("{x}{y}")));
        }
        if let (XVal::List(x), XVal::List(y)) = (&a, &b) {
            let mut out = x.clone();
            out.extend_from_slice(y);
            return Ok(XVal::List(out));
        }
    }
    if op == "*" {
        if let XVal::Str(x) = &a
            && b.is_numeric()
        {
            let count = b.as_num()?.max(0.0) as usize;
            return Ok(XVal::Str(x.repeat(count)));
        }
        if let XVal::List(x) = &a
            && b.is_numeric()
        {
            let count = b.as_num()?.max(0.0) as usize;
            let mut out = Vec::with_capacity(x.len().saturating_mul(count));
            for _ in 0..count {
                out.extend_from_slice(x);
            }
            return Ok(XVal::List(out));
        }
    }
    let x = a.as_num()?;
    let y = b.as_num()?;
    match op {
        "+" => Ok(XVal::Num(x + y)),
        "-" => Ok(XVal::Num(x - y)),
        "*" => Ok(XVal::Num(x * y)),
        "/" => {
            if y == 0.0 {
                return Err(ExprErr::Expr("division by zero".into()));
            }
            Ok(XVal::Num(x / y))
        }
        "//" => {
            if y == 0.0 {
                return Err(ExprErr::Expr("division by zero".into()));
            }
            Ok(XVal::Num((x / y).floor()))
        }
        "%" => {
            if y == 0.0 {
                return Err(ExprErr::Expr("division by zero".into()));
            }
            Ok(XVal::Num(x - y * (x / y).floor()))
        }
        _ => Err(ExprErr::Expr(format!("unknown operator {op}"))),
    }
}

fn compare(op: &str, a: &XVal, b: &XVal) -> Result<bool, ExprErr> {
    match op {
        "==" => return Ok(equal(a, b)),
        "!=" => return Ok(!equal(a, b)),
        "is" => return Ok(identical(a, b)),
        "is not" => return Ok(!identical(a, b)),
        "in" | "not in" => {
            let has = match b {
                XVal::Str(s) => s.contains(&a.display()),
                XVal::List(items) => items.iter().any(|x| equal(x, a)),
                XVal::Dict(entries) => {
                    let key = a.display();
                    entries.iter().any(|(k, _)| k == &key)
                }
                _ => {
                    return Err(ExprErr::Expr(format!(
                        "'in' needs a string, list or dict, not {}",
                        b.repr()
                    )));
                }
            };
            return Ok(if op == "in" { has } else { !has });
        }
        _ => {}
    }
    if let (XVal::Str(x), XVal::Str(y)) = (a, b) {
        return Ok(match op {
            "<" => x < y,
            "<=" => x <= y,
            ">" => x > y,
            _ => x >= y,
        });
    }
    let x = a.as_num()?;
    let y = b.as_num()?;
    Ok(match op {
        "<" => x < y,
        "<=" => x <= y,
        ">" => x > y,
        _ => x >= y,
    })
}

fn index_val(base: XVal, k: XVal) -> Result<XVal, ExprErr> {
    match base {
        XVal::List(items) => {
            let i_f = k.as_num()?;
            if i_f.fract() != 0.0 {
                return Err(ExprErr::Expr(format!("index {i_f} is out of range")));
            }
            let i = i_f as isize;
            let at = if i < 0 { items.len() as isize + i } else { i };
            if at < 0 || (at as usize) >= items.len() {
                return Err(ExprErr::Expr(format!("index {i} is out of range")));
            }
            Ok(items[at as usize].clone())
        }
        XVal::Str(s) => {
            let i_f = k.as_num()?;
            if i_f.fract() != 0.0 {
                return Err(ExprErr::Expr(format!("index {i_f} is out of range")));
            }
            let chars: Vec<char> = s.chars().collect();
            let i = i_f as isize;
            let at = if i < 0 { chars.len() as isize + i } else { i };
            if at < 0 || (at as usize) >= chars.len() {
                return Err(ExprErr::Expr(format!("index {i} is out of range")));
            }
            Ok(XVal::Str(chars[at as usize].to_string()))
        }
        XVal::Dict(entries) => {
            let key = k.display();
            entries
                .into_iter()
                .rev()
                .find(|(ek, _)| ek == &key)
                .map(|(_, v)| v)
                .ok_or_else(|| ExprErr::Expr(format!("no key '{key}'")))
        }
        other => Err(ExprErr::Expr(format!("{} cannot be indexed", other.repr()))),
    }
}

fn attr_val(base: XVal, name: &str) -> Result<XVal, ExprErr> {
    match base {
        XVal::Str(s) => {
            let method: &'static str = match name {
                "lower" => "lower",
                "upper" => "upper",
                "strip" => "strip",
                "split" => "split",
                "startswith" => "startswith",
                "endswith" => "endswith",
                "replace" => "replace",
                _ => return Err(ExprErr::Expr(format!("text has no method '{name}'"))),
            };
            Ok(XVal::StrMethod { target: s, method })
        }
        XVal::Dict(entries) => entries
            .into_iter()
            .rev()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v)
            .ok_or_else(|| ExprErr::Expr(format!("no attribute '{name}'"))),
        other => Err(ExprErr::Expr(format!("{} has no attribute '{name}'", other.repr()))),
    }
}

fn call_builtin(f: BuiltinFn, args: Vec<XVal>) -> Result<XVal, ExprErr> {
    let arg0 = |a: &[XVal]| -> Result<f64, ExprErr> {
        a.first().unwrap_or(&XVal::Null).as_num()
    };
    match f {
        BuiltinFn::Sin => Ok(XVal::Num(arg0(&args)?.sin())),
        BuiltinFn::Cos => Ok(XVal::Num(arg0(&args)?.cos())),
        BuiltinFn::Tan => Ok(XVal::Num(arg0(&args)?.tan())),
        BuiltinFn::Asin => Ok(XVal::Num(arg0(&args)?.asin())),
        BuiltinFn::Acos => Ok(XVal::Num(arg0(&args)?.acos())),
        BuiltinFn::Atan => Ok(XVal::Num(arg0(&args)?.atan())),
        BuiltinFn::Atan2 => {
            let y = arg0(&args)?;
            let x = args.get(1).unwrap_or(&XVal::Null).as_num()?;
            Ok(XVal::Num(y.atan2(x)))
        }
        BuiltinFn::Sqrt => Ok(XVal::Num(arg0(&args)?.sqrt())),
        BuiltinFn::Exp => Ok(XVal::Num(arg0(&args)?.exp())),
        BuiltinFn::Log => {
            let x = arg0(&args)?;
            match args.get(1) {
                None => Ok(XVal::Num(x.ln())),
                Some(b) => Ok(XVal::Num(x.ln() / b.as_num()?.ln())),
            }
        }
        BuiltinFn::Fabs | BuiltinFn::Abs => Ok(XVal::Num(arg0(&args)?.abs())),
        BuiltinFn::Floor => Ok(XVal::Num(arg0(&args)?.floor())),
        BuiltinFn::Ceil => Ok(XVal::Num(arg0(&args)?.ceil())),
        BuiltinFn::Pow => {
            let x = arg0(&args)?;
            let y = args.get(1).unwrap_or(&XVal::Null).as_num()?;
            Ok(XVal::Num(x.powf(y)))
        }
        BuiltinFn::Radians => Ok(XVal::Num(arg0(&args)? * PI / 180.0)),
        BuiltinFn::Degrees => Ok(XVal::Num(arg0(&args)? * 180.0 / PI)),
        BuiltinFn::Min | BuiltinFn::Max => {
            let items: &[XVal] = if args.len() == 1 {
                if let XVal::List(l) = &args[0] {
                    l.as_slice()
                } else {
                    args.as_slice()
                }
            } else {
                args.as_slice()
            };
            let mut acc = if f == BuiltinFn::Min { f64::INFINITY } else { f64::NEG_INFINITY };
            for item in items {
                let v = item.as_num()?;
                acc = if f == BuiltinFn::Min { acc.min(v) } else { acc.max(v) };
            }
            Ok(XVal::Num(acc))
        }
        BuiltinFn::Round => {
            let x = arg0(&args)?;
            let n = match args.get(1) {
                None | Some(XVal::Null) => 0.0,
                Some(v) => v.as_num()?,
            };
            let k = 10.0_f64.powf(n);
            Ok(XVal::Num((x * k + 0.5).floor() / k))
        }
        BuiltinFn::Float => Ok(XVal::Num(arg0(&args)?)),
        BuiltinFn::Int => Ok(XVal::Num(arg0(&args)?.trunc())),
        BuiltinFn::Str => Ok(XVal::Str(args.first().unwrap_or(&XVal::Null).display())),
        BuiltinFn::Bool => Ok(XVal::Bool(args.first().unwrap_or(&XVal::Null).truthy())),
        BuiltinFn::Len => match args.first().unwrap_or(&XVal::Null) {
            XVal::Str(s) => Ok(XVal::Num(s.chars().count() as f64)),
            XVal::List(l) => Ok(XVal::Num(l.len() as f64)),
            XVal::Dict(d) => Ok(XVal::Num(d.len() as f64)),
            other => Err(ExprErr::Expr(format!("{} has no length", other.repr()))),
        },
        BuiltinFn::LoadYaml => Err(ExprErr::Host(HostCall::LoadYaml(
            args.first().unwrap_or(&XVal::Null).display(),
        ))),
        BuiltinFn::XacroArg => Err(ExprErr::Host(HostCall::Arg(
            args.first().unwrap_or(&XVal::Null).display(),
        ))),
        BuiltinFn::NoopNull => Ok(XVal::Null),
        BuiltinFn::Dotify => Ok(args.into_iter().next().unwrap_or(XVal::Null)),
    }
}

fn call_str_method(target: &str, method: &str, args: Vec<XVal>) -> XVal {
    match method {
        "lower" => XVal::Str(target.to_lowercase()),
        "upper" => XVal::Str(target.to_uppercase()),
        "strip" => XVal::Str(target.trim().to_string()),
        "split" => match args.first() {
            None | Some(XVal::Null) => XVal::List(
                target
                    .split_whitespace()
                    .map(|s| XVal::Str(s.to_string()))
                    .collect(),
            ),
            Some(sep) => XVal::List(
                target
                    .split(&sep.display())
                    .map(|s| XVal::Str(s.to_string()))
                    .collect(),
            ),
        },
        "startswith" => {
            let pref = args.first().map(XVal::display).unwrap_or_default();
            XVal::Bool(target.starts_with(&pref))
        }
        "endswith" => {
            let suf = args.first().map(XVal::display).unwrap_or_default();
            XVal::Bool(target.ends_with(&suf))
        }
        "replace" => {
            let a = args.first().map(XVal::display).unwrap_or_default();
            let b = args.get(1).map(XVal::display).unwrap_or_default();
            XVal::Str(target.replace(&a, &b))
        }
        _ => XVal::Null,
    }
}

fn eval_ast<F, H>(node: &Ast, lookup: &F, host: &mut H) -> Result<XVal, ExprErr>
where
    F: Fn(&str) -> Option<XVal>,
    H: FnMut(HostCall) -> Result<XVal, ExprErr>,
{
    match node {
        Ast::Num(v) => Ok(XVal::Num(*v)),
        Ast::Str(s) => Ok(XVal::Str(s.clone())),
        Ast::Bool(b) => Ok(XVal::Bool(*b)),
        Ast::Null => Ok(XVal::Null),
        Ast::Name(n) => lookup(n).ok_or_else(|| ExprErr::Expr(format!("'{n}' is not defined"))),
        Ast::List(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(eval_ast(item, lookup, host)?);
            }
            Ok(XVal::List(out))
        }
        Ast::Dict(entries) => {
            let mut out = Vec::with_capacity(entries.len());
            for (k, v) in entries {
                let ks = eval_ast(k, lookup, host)?.display();
                let val = eval_ast(v, lookup, host)?;
                if let Some(existing) = out.iter_mut().find(|(ek, _): &&mut (String, XVal)| ek == &ks) {
                    existing.1 = val;
                } else {
                    out.push((ks, val));
                }
            }
            Ok(XVal::Dict(out))
        }
        Ast::Ternary { then_e, cond, else_e } => {
            if eval_ast(cond, lookup, host)?.truthy() {
                eval_ast(then_e, lookup, host)
            } else {
                eval_ast(else_e, lookup, host)
            }
        }
        Ast::Or(l, r) => {
            let v = eval_ast(l, lookup, host)?;
            if v.truthy() { Ok(v) } else { eval_ast(r, lookup, host) }
        }
        Ast::And(l, r) => {
            let v = eval_ast(l, lookup, host)?;
            if v.truthy() { eval_ast(r, lookup, host) } else { Ok(v) }
        }
        Ast::Not(a) => Ok(XVal::Bool(!eval_ast(a, lookup, host)?.truthy())),
        Ast::Compare { first, ops, rest } => {
            let mut l = eval_ast(first, lookup, host)?;
            for (op, rhs) in ops.iter().zip(rest) {
                let r = eval_ast(rhs, lookup, host)?;
                if !compare(op, &l, &r)? {
                    return Ok(XVal::Bool(false));
                }
                l = r;
            }
            Ok(XVal::Bool(true))
        }
        Ast::Bin(op, l, r) => {
            let lv = eval_ast(l, lookup, host)?;
            let rv = eval_ast(r, lookup, host)?;
            arith(op, lv, rv)
        }
        Ast::Unary(neg, a) => {
            let v = eval_ast(a, lookup, host)?.as_num()?;
            Ok(XVal::Num(if *neg { -v } else { v }))
        }
        Ast::Pow(a, b) => {
            let lv = eval_ast(a, lookup, host)?.as_num()?;
            let rv = eval_ast(b, lookup, host)?.as_num()?;
            Ok(XVal::Num(lv.powf(rv)))
        }
        Ast::Index(base, k) => {
            let bv = eval_ast(base, lookup, host)?;
            let kv = eval_ast(k, lookup, host)?;
            index_val(bv, kv)
        }
        Ast::Attr(base, name) => {
            let bv = eval_ast(base, lookup, host)?;
            attr_val(bv, name)
        }
        Ast::Call(callee, args) => {
            let fv = eval_ast(callee, lookup, host)?;
            let mut eval_args = Vec::with_capacity(args.len());
            for a in args {
                eval_args.push(eval_ast(a, lookup, host)?);
            }
            match fv {
                XVal::Builtin(b) => match call_builtin(b, eval_args) {
                    Ok(v) => Ok(v),
                    Err(ExprErr::Host(hc)) => host(hc),
                    Err(e) => Err(e),
                },
                XVal::StrMethod { target, method } => Ok(call_str_method(&target, method, eval_args)),
                other => Err(ExprErr::Expr(format!("{} is not a function", other.display()))),
            }
        }
    }
}

pub fn eval_xacro_expr<F, H>(src: &str, lookup: &F, host: &mut H) -> Result<XVal, ExprErr>
where
    F: Fn(&str) -> Option<XVal>,
    H: FnMut(HostCall) -> Result<XVal, ExprErr>,
{
    let toks = lex(src)?;
    let mut parser = ExprParser { src, toks, p: 0 };
    let ast = parser.ternary()?;
    if *parser.peek() != Tok::End {
        return Err(ExprErr::Expr(format!(
            "unexpected text after the expression in {src}"
        )));
    }
    eval_ast(&ast, lookup, host)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_chained_compare_and_math() {
        let builtins = python_builtins();
        let mut no_host = |_: HostCall| Err(ExprErr::Expr("no host".into()));
        let v = eval_xacro_expr("1 < 2 < 3 and round(sin(pi / 2), 4) == 1", &|n| builtins.get(n).cloned(), &mut no_host).unwrap();
        assert_eq!(v.display(), "True");
    }
}
