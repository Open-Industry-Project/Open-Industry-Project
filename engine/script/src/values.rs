//! Composite values exist only in the compiler. Each leaf is an ordinary logic register.
use super::{Body, Compiler, Reg, Result, Token, Tokens, Value, code, initial, json, kind, limits};
use std::collections::BTreeMap;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Ty {
    Num,
    Bool,
    Vec3,
    Mat3,
    Quat,
    Record(usize),
    Array(usize),
    /// The number of a mesh. Only a drawing has these.
    Mesh,
}

impl Ty {
    fn builtin(name: &str) -> Option<Self> {
        Some(match name {
            "number" => Self::Num,
            "bool" => Self::Bool,
            "vec3" => Self::Vec3,
            "mat3" => Self::Mat3,
            "quat" => Self::Quat,
            _ => return None,
        })
    }
}

#[derive(Clone)]
pub(super) struct Val {
    pub ty: Ty,
    pub regs: Vec<Reg>,
}

impl From<Reg> for Val {
    fn from(reg: Reg) -> Self {
        Self {
            ty: if reg.bit { Ty::Bool } else { Ty::Num },
            regs: vec![reg],
        }
    }
}

impl Val {
    pub fn scalar(&self, at: Token) -> Result<Reg> {
        if !matches!(self.ty, Ty::Bool | Ty::Num) {
            return Err(at.error(
                code::TYPE_MISMATCH,
                match self.ty {
                    Ty::Vec3 => {
                        "Expected a number, found a vec3. Combine vectors with add, sub and scale"
                    }
                    Ty::Quat => "Expected a number, found a quat. Combine rotations with mul",
                    Ty::Mat3 => "Expected a number, found a mat3. Combine matrices with mul",
                    Ty::Array(_) => {
                        "Expected a number or boolean, found an array. Take an element, as in list[0]"
                    }
                    _ => "Expected a number or boolean",
                },
            ));
        }
        Ok(self.regs[0])
    }

    pub fn check(&self, at: Token, bit: bool) -> Result<Reg> {
        self.scalar(at)?.check(at, bit)
    }
}

struct Record<'a> {
    name: &'a str,
    fields: Vec<(&'a str, Ty)>,
    offsets: BTreeMap<&'a str, (Ty, usize)>,
    width: usize,
    depth: usize,
}

#[derive(Default)]
pub(super) struct Types<'a> {
    records: Vec<Record<'a>>,
    names: BTreeMap<&'a str, Ty>,
    arrays: Vec<(Ty, usize)>,
    array_ids: BTreeMap<(Ty, usize), usize>,
    /// A drawing can name meshes, and a list there can hold the 64 points of an outline.
    pub drawing: bool,
}

impl<'a> Types<'a> {
    // A record and a vector can have the same scalar field names. Keep each
    // reachable record once and describe arrays without expanding their cells.
    pub(super) fn state_layout(&self, body: &Body, modes: &[&str]) -> Value {
        let mut records = BTreeMap::new();
        let states: Vec<_> = body
            .locals
            .iter()
            .map(|(id, ty, _)| (id.text, self.state_type(*ty, &mut records)))
            .collect();
        let history: Vec<_> = body
            .edges
            .iter()
            .chain(&body.timers)
            .map(|(id, _, kind, _)| (id.text, kind))
            .collect();
        json!({"states":states,"records":records,"modes":modes,"history":history})
    }

    fn state_type(
        &self,
        ty: Ty,
        records: &mut BTreeMap<&'a str, Vec<(&'a str, String)>>,
    ) -> String {
        let mut base = ty;
        while let Ty::Array(i) = base {
            base = self.arrays[i].0;
        }
        if let Ty::Record(i) = base {
            let record = &self.records[i];
            if !records.contains_key(record.name) {
                let fields = record
                    .fields
                    .iter()
                    .map(|&(key, t)| (key, self.state_type(t, records)))
                    .collect();
                records.insert(record.name, fields);
            }
        }
        self.describe(ty)
    }

    fn describe(&self, ty: Ty) -> String {
        match ty {
            Ty::Num => "number".into(),
            Ty::Bool => "bool".into(),
            Ty::Vec3 => "vec3".into(),
            Ty::Quat => "quat".into(),
            Ty::Mat3 => "mat3".into(),
            Ty::Mesh => "mesh".into(),
            Ty::Record(i) => self.records[i].name.into(),
            Ty::Array(i) => {
                let (element, n) = self.arrays[i];
                format!("[{}; {n}]", self.describe(element))
            }
        }
    }

    pub fn require(&self, at: Token, actual: Ty, expected: Ty) -> Result<()> {
        if actual != expected {
            return Err(at.error(
                code::TYPE_MISMATCH,
                format!(
                    "Expected {}, found {}",
                    self.describe(expected),
                    self.describe(actual)
                ),
            ));
        }
        Ok(())
    }

    /// Check an argument or a record field by its name.
    pub fn argument(&self, at: Token, name: &str, actual: Ty, expected: Ty) -> Result<()> {
        self.require(at, actual, expected).map_err(|e| {
            let message = format!("{} for '{name}' of {}", e.message, at.text);
            at.error(e.code, message)
        })
    }

    pub fn width(&self, ty: Ty) -> usize {
        match ty {
            Ty::Num | Ty::Bool | Ty::Mesh => 1,
            Ty::Vec3 => 3,
            Ty::Quat => 4,
            Ty::Mat3 => 9,
            Ty::Record(i) => self.records[i].width,
            Ty::Array(i) => self.width(self.arrays[i].0) * self.arrays[i].1,
        }
    }

    fn depth(&self, ty: Ty) -> usize {
        match ty {
            Ty::Record(i) => self.records[i].depth,
            Ty::Array(i) => self.depth(self.arrays[i].0) + 1,
            _ => 0,
        }
    }

    /// The scalars that one array can hold.
    pub fn slots(&self) -> usize {
        if self.drawing {
            limits::DRAW_VALUE_SLOTS
        } else {
            limits::VALUE_SLOTS
        }
    }

    // A drawing can use a record declared for a scan, including through an inferred local.
    fn check_width(&self, at: Token, ty: Ty) -> Result<()> {
        if self.drawing && self.width(ty) > self.slots() {
            return Err(at.error(code::LIMIT, "Record exceeds the drawing value budget"));
        }
        Ok(())
    }

    pub fn array(&mut self, at: Token, ty: Ty, length: usize) -> Result<Ty> {
        if length == 0
            || length > self.slots() / self.width(ty)
            || self.depth(ty) >= limits::TYPE_DEPTH
        {
            return Err(at.error(
                code::LIMIT,
                format!(
                    "Arrays need 1 to {} scalar values and at most eight levels",
                    self.slots()
                ),
            ));
        }
        let key = (ty, length);
        if let Some(&i) = self.array_ids.get(&key) {
            return Ok(Ty::Array(i));
        }
        let index = self.arrays.len();
        self.arrays.push(key);
        self.array_ids.insert(key, index);
        Ok(Ty::Array(index))
    }

    pub fn read(&mut self, tokens: &mut Tokens) -> Result<Ty> {
        // Parse dimensions iteratively so deeply nested input cannot overflow the stack.
        let at = tokens.peek();
        let mut dims = 0;
        while tokens.take("[") {
            dims += 1;
            if dims > limits::TYPE_DEPTH {
                return Err(at.error(code::LIMIT, "Types exceed eight levels"));
            }
        }
        let name = tokens.name()?;
        let mut ty = Ty::builtin(name.text)
            .or_else(|| self.named(name.text))
            .or((self.drawing && name.text == "mesh").then_some(Ty::Mesh))
            .ok_or_else(|| {
                name.error(
                    code::TYPE_MISMATCH,
                    if name.text == "mesh" {
                        "Declare a function that takes a mesh inside draw".into()
                    } else {
                        format!("Unknown type '{}'", name.text)
                    },
                )
            })?;
        self.check_width(name, ty)?;
        while dims > 0 && tokens.take(";") {
            let (at, length) = tokens.length()?;
            ty = self.array(at, ty, length)?;
            dims -= 1;
        }
        let next = tokens.peek();
        if dims > 0 || next.text == "[" {
            return Err(next.error(code::SYNTAX, "Write an array type as [number; 4]"));
        }
        Ok(ty)
    }

    pub fn named(&self, name: &str) -> Option<Ty> {
        self.names.get(name).copied()
    }

    pub fn record(&mut self, id: Token<'a>, tokens: &mut Tokens<'a>) -> Result<()> {
        super::functions::check_name(id)?;
        tokens.expect("{")?;
        let mut fields = Vec::new();
        let mut offsets = BTreeMap::new();
        let (mut width, mut depth) = (0, 0);
        loop {
            let field = tokens.name()?;
            tokens.expect(":")?;
            let ty = self.read(tokens)?;
            if offsets.insert(field.text, (ty, width)).is_some() {
                return Err(field.error(code::DUPLICATE, "Duplicate record field"));
            }
            width += self.width(ty);
            depth = depth.max(1 + self.depth(ty));
            if width > limits::VALUE_SLOTS || depth > limits::TYPE_DEPTH {
                return Err(field.error(
                    code::LIMIT,
                    "Record exceeds the scalar value or nesting budget",
                ));
            }
            fields.push((field.text, ty));
            if !tokens.take(",") || tokens.peek().text == "}" {
                break;
            }
        }
        tokens.expect("}")?;
        self.names.insert(id.text, Ty::Record(self.records.len()));
        self.records.push(Record {
            name: id.text,
            fields,
            offsets,
            width,
            depth,
        });
        Ok(())
    }

    pub fn member(&self, ty: Ty, field: Token) -> Result<(Ty, usize)> {
        if let Ty::Record(i) = ty {
            if let Some(&member) = self.records[i].offsets.get(field.text) {
                return Ok(member);
            }
        } else if matches!(ty, Ty::Vec3 | Ty::Quat)
            && let Some(i) = ["x", "y", "z", "w"][..self.width(ty)]
                .iter()
                .position(|&x| x == field.text)
        {
            return Ok((Ty::Num, i));
        }
        Err(field.error(
            code::UNKNOWN_NAME,
            format!("Unknown field '{}'", field.text),
        ))
    }

    pub fn elements(&self, ty: Ty, at: Token) -> Result<(Ty, usize)> {
        match ty {
            Ty::Array(i) => Ok(self.arrays[i]),
            Ty::Mat3 => Ok((Ty::Vec3, 3)),
            Ty::Vec3 | Ty::Quat => Ok((Ty::Num, self.width(ty))),
            _ => Err(at.error(
                code::TYPE_MISMATCH,
                "Expected an array, vector, matrix or quaternion",
            )),
        }
    }
    // Child names also form stable reload keys. Reordering a record preserves its fields.
    fn children(&self, ty: Ty) -> Vec<(String, Ty)> {
        match ty {
            Ty::Record(i) => self.records[i]
                .fields
                .iter()
                .map(|&(n, t)| (format!(".{n}"), t))
                .collect(),
            Ty::Array(i) => (0..self.arrays[i].1)
                .map(|j| (format!("[{j}]"), self.arrays[i].0))
                .collect(),
            Ty::Mat3 => (0..3).map(|i| (format!("[{i}]"), Ty::Vec3)).collect(),
            Ty::Vec3 | Ty::Quat => ["x", "y", "z", "w"][..self.width(ty)]
                .iter()
                .map(|n| (format!(".{n}"), Ty::Num))
                .collect(),
            Ty::Num | Ty::Bool | Ty::Mesh => vec![],
        }
    }

    pub fn has_array(&self, ty: Ty) -> bool {
        matches!(ty, Ty::Array(_)) || self.children(ty).iter().any(|&(_, t)| self.has_array(t))
    }

    pub fn holds_mesh(&self, ty: Ty) -> bool {
        ty == Ty::Mesh || self.children(ty).iter().any(|&(_, t)| self.holds_mesh(t))
    }

    // The checker emits a discarded scan. It needs types but no field names.
    pub fn placeholder(&self, ty: Ty) -> Val {
        let mut regs = Vec::with_capacity(self.width(ty));
        self.placeholder_regs(ty, &mut regs);
        Val { ty, regs }
    }

    fn placeholder_regs(&self, ty: Ty, regs: &mut Vec<Reg>) {
        match ty {
            Ty::Array(i) => {
                let (elem, n) = self.arrays[i];
                for _ in 0..n {
                    self.placeholder_regs(elem, regs);
                }
            }
            Ty::Record(i) => {
                for &(_, field) in &self.records[i].fields {
                    self.placeholder_regs(field, regs);
                }
            }
            _ => regs.resize(
                regs.len() + self.width(ty),
                Reg {
                    bit: ty == Ty::Bool,
                    slot: 0,
                },
            ),
        }
    }
}

impl<'a> Compiler<'a> {
    // Check each field before retaining it. Even a malformed constructor then
    // holds at most the declared record width plus one expression.
    pub(super) fn construct(
        &mut self,
        at: Token,
        index: usize,
        tokens: &mut Tokens<'a>,
        depth: u8,
    ) -> Result<Val> {
        let ty = Ty::Record(index);
        self.types.check_width(at, ty)?;
        let count = self.types.records[index].fields.len();
        let wrong_count = || {
            at.error(
                code::TYPE_MISMATCH,
                format!("Expected {count} fields for {}", at.text),
            )
        };
        let mut regs = Vec::new();
        for i in 0..count {
            if (i > 0 && !tokens.take(",")) || tokens.peek().text == ")" {
                return Err(wrong_count());
            }
            let (name, expected) = self.types.records[index].fields[i];
            let value = self.expr(tokens, 0, depth)?;
            self.types.argument(at, name, value.ty, expected)?;
            self.spend(at, value.regs.len())?;
            regs.extend(value.regs);
        }
        tokens.take(",");
        if !tokens.take(")") {
            return Err(wrong_count());
        }
        Ok(Val { ty, regs })
    }

    pub(super) fn initial_state(
        &mut self,
        id: Token,
        path: &str,
        ty: Ty,
        tokens: &mut Tokens,
        regs: &mut Vec<Reg>,
    ) -> Result<()> {
        let constructor = match ty {
            Ty::Num | Ty::Bool => {
                let name = if ty == Ty::Bool { "bool" } else { "number" };
                let (bit, value) = initial(
                    Token {
                        text: name,
                        offset: id.offset,
                    },
                    tokens,
                )?;
                regs.push(self.field(id, format!("{}:{path}", kind(bit)), bit, value)?);
                return Ok(());
            }
            Ty::Vec3 => "vec3",
            Ty::Quat => "quat",
            Ty::Mat3 => "mat3",
            Ty::Record(index) => self.types.records[index].name,
            Ty::Array(_) | Ty::Mesh => "",
        };
        if constructor.is_empty() {
            tokens.expect("[")?;
        } else {
            tokens.expect(constructor)?;
            tokens.expect("(")?;
        }
        if let Ty::Array(array) = ty {
            let (elem, n) = self.types.arrays[array];
            let first = regs.len();
            let root = format!("{path}[0]");
            self.initial_state(id, &root, elem, tokens, regs)?;
            if tokens.take(";") {
                let (at, count) = tokens.length()?;
                if count != n {
                    return Err(at.error(
                        code::TYPE_MISMATCH,
                        format!("Expected {n} elements, found {count}"),
                    ));
                }
                // Reuse the parsed element. A long decimal or record initializer
                // can otherwise be parsed once for every cell in a large array.
                let end = regs.len();
                for i in 1..n {
                    for j in first..end {
                        let Reg { bit, slot } = regs[j];
                        let prefix = kind(bit);
                        let suffix = &self.fields[slot][prefix.len() + 1 + root.len()..];
                        let key = format!("{prefix}:{path}[{i}]{suffix}");
                        regs.push(self.field(id, key, bit, self.registers[slot])?);
                    }
                }
                return Ok(());
            }
            for i in 1..n {
                tokens.expect(",")?;
                self.initial_state(id, &format!("{path}[{i}]"), elem, tokens, regs)?;
            }
            return tokens.expect("]");
        }
        for (i, (suffix, child)) in self.types.children(ty).into_iter().enumerate() {
            if i > 0 {
                tokens.expect(",")?;
            }
            self.initial_state(id, &format!("{path}{suffix}"), child, tokens, regs)?;
        }
        tokens.expect(if constructor.is_empty() { "]" } else { ")" })
    }
}
