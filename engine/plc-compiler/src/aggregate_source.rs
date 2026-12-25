//! Resolve fixed aggregates into typed scalar slots. Layout is computed on
//! the original structure before naming its leaves so array strides include
//! record tail padding and following variables keep their addresses.
use crate::{
    incremental::MAX_DOCUMENT,
    layout, lexer,
    parser::{self, DECL, FLAGS, Kind, SHIFT, STMT},
    source,
    source_build::ARENA_BYTES,
    standard_records,
};
use std::{
    collections::{HashMap, HashSet},
    ops::Range,
    rc::Rc,
};

// Limit each declaration independently. The document budget covers the
// combined cost of paths, field metadata and expanded statements.
const MAX_LEAVES: usize = 32_768;
// The structured pass also uses direct indexed addressing at this size.
const INDEXED_MIN: u32 = 4096;

// A constant subscript denotes a scalar variable. Keep its identity through
// function specialization, including when two in-out pins share a cell.
pub(crate) fn literal_cell(name: &str) -> Option<(&str, u32)> {
    let (index, root) = name.strip_prefix("OIP_CELL_")?.split_once('_')?;
    (root.starts_with("OIP_BULK_") || root.starts_with("OIP_COLUMN_"))
        .then_some((root, index.parse().ok()?))
}
mod aliases;
mod bytes;
mod columns;
pub(crate) use columns::column;
mod connections;
mod defaults;
mod derived;
mod enumeration;
mod indexed;
mod open;
mod structured;
pub(crate) use open::reference;
mod result;

struct Document {
    inline: Vec<String>,
    offsets: Vec<u32>,
    positions: Vec<(u32, u32)>,
    words: Vec<String>,
    kinds: Vec<u32>,
    tree: Vec<u32>,
}

#[derive(Clone, Copy)]
struct Node<'a> {
    r: &'a [u32],
    id: usize,
}

impl<'a> Node<'a> {
    fn is(self, kind: Kind) -> bool {
        self.r[self.id] >> SHIFT == kind as u32
    }
    fn token(self) -> usize {
        self.index(self.r[self.id] & ((1 << SHIFT) - 1))
    }
    fn index(self, offset: u32) -> usize {
        (self.r[2] + offset) as usize
    }
    fn at(self, id: u32) -> Self {
        Self {
            r: self.r,
            id: id as usize,
        }
    }
    fn child(self, n: usize) -> Option<Self> {
        let id = self.r[self.id + n];
        (id != 0).then(|| self.at(id))
    }
    fn pairs(self) -> &'a [[u32; 2]] {
        let i = self.r[self.id + 1] as usize;
        self.r[i + 1..i + 1 + self.r[i] as usize].as_chunks::<2>().0
    }
    fn next(self) -> usize {
        self.r[0] as usize
    }
}

impl Document {
    fn new(src: &str) -> Option<Self> {
        Self::read(src, None)
    }

    fn read(src: &str, inline: Option<Vec<String>>) -> Option<Self> {
        let source: Vec<_> = src.encode_utf16().collect();
        let mut tokens = Vec::new();
        lexer::lex(&source, &mut tokens);
        let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
        if rows.last()?[0] != lexer::EOF {
            return None;
        }
        let mut words = Vec::new();
        for &[kind, a, b, ..] in rows {
            let raw = String::from_utf16(&source[a as usize..b as usize]).ok()?;
            if kind == lexer::IDENT {
                let key = raw.to_ascii_uppercase();
                if inline.is_none() && key.starts_with("OIP_ANON_") {
                    return None;
                }
                if [
                    "OIP_DATA_",
                    "OIP_PAD_",
                    "OIP_ENUM_",
                    "OIP_BULK_",
                    "OIP_CELL_",
                    "OIP_COLUMN_",
                    "MC_",
                    "AXIS_",
                ]
                .iter()
                .any(|s| key.starts_with(s))
                {
                    return None;
                }
            }
            words.push(raw);
        }
        let kinds = rows.iter().map(|r| r[0]).collect::<Vec<_>>();
        if inline.is_none()
            && let Some(normal) = enumeration::normalize(&words, &kinds)?
        {
            let mut doc = Self::read(&normal.text, Some(normal.inline))?;
            // Each word keeps its position in the source.
            let from = |at: u32| {
                let n = normal.origins.partition_point(|o| o.0 <= at);
                rows[n.checked_sub(1).map_or(0, |n| normal.origins[n].1)]
            };
            for (at, position) in doc.offsets.iter_mut().enumerate() {
                let row = from(*position);
                *position = row[1];
                if let Some(place) = doc.positions.get_mut(at) {
                    *place = (row[3], row[4]);
                }
            }
            return Some(doc);
        }
        let mut tree = Vec::new();
        parser::parse(&source, &tokens, &mut tree, None);
        Some(Self {
            inline: inline.unwrap_or_default(),
            offsets: rows.iter().map(|row| row[1]).collect(),
            positions: if crate::diagnostics::capturing() {
                rows.iter().map(|row| (row[3], row[4])).collect()
            } else {
                Vec::new()
            },
            words,
            tree,
            kinds,
        })
    }

    fn key(&self, at: usize) -> String {
        self.words[at].to_ascii_uppercase()
    }

    fn error(&self, at: usize, message: impl FnOnce() -> String) {
        if let Some(&(line, col)) = self.positions.get(at) {
            let offset = self.offsets[at];
            let end = offset + self.words[at].encode_utf16().count() as u32;
            crate::diagnostics::record_span(offset, end, line, col, false, message);
        }
    }

    fn expansion_limit(&self, at: usize) {
        self.error(at, || format!(
            "this declaration would expand to more than {MAX_LEAVES} scalar fields. Use separate declarations or a one-dimensional scalar array without an initializer"
        ));
    }

    fn root(&self, at: usize, flag: u32) -> Option<Node<'_>> {
        let slot = *self.tree.get(at)?;
        if slot & FLAGS != flag {
            return None;
        }
        let r = &self.tree[(slot & !FLAGS) as usize..];
        Some(Node {
            r: &r[..r[3] as usize],
            id: r[1] as usize,
        })
    }

    fn integer(&self, at: &mut usize) -> Option<i32> {
        let negative = self.words.get(*at)? == "-";
        *at += usize::from(negative);
        let word = self.words.get(*at)?;
        if !word.starts_with(|c: char| c.is_ascii_digit()) {
            return None;
        }
        let n = word.replace('_', "").parse::<i64>().ok()?;
        *at += 1;
        i32::try_from(if negative { -n } else { n }).ok()
    }

    fn bound(&self, node: Node) -> Option<i32> {
        if !node.is(Kind::Bound) {
            return None;
        }
        self.integer(&mut node.token())
    }

    // Bounds have DINT type even after a static dimension is resolved.
    fn index(&self, at: &mut usize, target: crate::Scalar) -> Option<i32> {
        if let Some((ty, bits)) = crate::source_body::numeric::typed(&self.key(*at)) {
            if ty != crate::Scalar::Dint || !ty.assignable(target) {
                return None;
            }
            *at += 1;
            return Some(f64::from_le_bytes(bits) as i32);
        }
        self.integer(at)
    }

    fn literal(&self, value: Node) -> Option<String> {
        if value.is(Kind::Atom) {
            return Some(self.words[value.token()].clone());
        }
        if value.is(Kind::Unary) && matches!(self.words[value.token()].as_str(), "+" | "-") {
            let atom = value.child(1)?;
            if atom.is(Kind::Atom) {
                return Some(format!(
                    "{}{}",
                    self.words[value.token()],
                    self.words[atom.token()]
                ));
            }
        }
        None
    }
}

type Type<'a> = Rc<Shape<'a>>;
struct Shape<'a> {
    kind: Form<'a>,
    size: u32,
    align: u32,
    depth: usize,
    named_array: Option<String>,
    /// The bounds of an atom declared with a subrange type.
    range: Option<Rc<Interval>>,
}
struct Field<'a> {
    name: String,
    offset: u32,
    ty: Type<'a>,
    init: Option<Node<'a>>,
}
enum Form<'a> {
    Atom(String),
    Enum(Rc<enumeration::Definition>),
    Row(String, Vec<Field<'a>>),
    Array {
        dims: Vec<(i32, u32)>,
        count: usize,
        element: Type<'a>,
        initial: Option<Node<'a>>,
    },
}

impl Shape<'_> {
    fn leaves(&self) -> usize {
        match &self.kind {
            Form::Enum(_) | Form::Atom(_) => 1,
            Form::Row(_, fields) => fields
                .iter()
                .fold(0usize, |acc, f| acc.saturating_add(f.ty.leaves())),
            Form::Array { count, element, .. } => count.saturating_mul(element.leaves()),
        }
    }

    fn descriptor(&self) -> Option<String> {
        // A compact region has no bounds to check a write against.
        if self.range.is_some() {
            return None;
        }
        match &self.kind {
            Form::Atom(raw) => {
                source::scalar(raw.split('[').next().unwrap_or_default())?;
                Some(raw.clone())
            }
            Form::Enum(_) => None,
            Form::Row(name, fields) => {
                let mut parts = Vec::with_capacity(fields.len());
                for f in fields {
                    if f.init.is_some() {
                        return None;
                    }
                    parts.push(format!("{}:{}", f.name, f.ty.descriptor()?));
                }
                Some(format!("S|{name}|({})", parts.join(",")))
            }
            Form::Array {
                initial: Some(_), ..
            } => None,
            Form::Array { dims, element, .. } => {
                let bounds = dims
                    .iter()
                    .map(|&(lo, n)| format!("{lo}..{}", i64::from(lo) + i64::from(n) - 1))
                    .collect::<Vec<_>>()
                    .join(",");
                Some(format!("A|[{bounds}]|{}", element.descriptor()?))
            }
        }
    }

    fn holds_block(&self) -> bool {
        match &self.kind {
            Form::Enum(_) => false,
            Form::Atom(raw) => source::scalar(raw.split('[').next().unwrap_or_default()).is_none(),
            Form::Row(_, fields) => fields.iter().any(|f| f.ty.holds_block()),
            Form::Array { element, .. } => element.holds_block(),
        }
    }

    fn describe(&self) -> String {
        if let Some(name) = &self.named_array {
            return name.clone();
        }
        if let Some(range) = &self.range {
            return range.name.clone();
        }
        match &self.kind {
            Form::Enum(def) => def.name.clone(),
            Form::Atom(raw) => raw.clone(),
            Form::Row(name, _) => name.clone(),
            Form::Array { dims, element, .. } => {
                let bounds = dims
                    .iter()
                    .map(|&(lo, n)| format!("{lo}..{}", i64::from(lo) + i64::from(n) - 1))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!("ARRAY[{bounds}] OF {}", element.describe())
            }
        }
    }

    fn same(&self, other: &Self) -> bool {
        // Only anonymous arrays are structurally typed. A named array must
        // resolve to the very same declaration, including across FB pins.
        if self.named_array.is_some() || other.named_array.is_some() {
            return std::ptr::eq(self, other);
        }
        let bounds = |ty: &Self| ty.range.as_ref().map(|r| (r.ty, r.lo, r.hi));
        if bounds(self) != bounds(other) {
            return false;
        }
        match (&self.kind, &other.kind) {
            (Form::Enum(a), Form::Enum(b)) => Rc::ptr_eq(a, b),
            (Form::Atom(a), Form::Atom(b)) | (Form::Row(a, _), Form::Row(b, _)) => a == b,
            (
                Form::Array {
                    dims: a,
                    element: x,
                    ..
                },
                Form::Array {
                    dims: b,
                    element: y,
                    ..
                },
            ) => a == b && x.same(y),
            _ => false,
        }
    }
}

struct Types<'a> {
    doc: &'a Document,
    named: HashMap<String, Type<'a>>,
    defaults: String,
    initials: HashMap<String, Node<'a>>,
    enums: enumeration::Table,
    intervals: HashMap<String, Interval>,
}

impl<'a> Types<'a> {
    fn new(d: &'a Document) -> Self {
        Self {
            doc: d,
            named: HashMap::new(),
            defaults: String::new(),
            initials: HashMap::new(),
            enums: enumeration::Table::default(),
            intervals: HashMap::new(),
        }
    }

    fn section(&mut self, mut i: usize) -> Option<usize> {
        let d = self.doc;
        let start = i;
        i = self.aliases(i + 1)?;
        while !d.words.get(i)?.eq_ignore_ascii_case("END_TYPE") {
            if self.intervals.contains_key(&d.key(i)) {
                return None;
            }
            if d.words.get(i + 3).is_some_and(|s| s == "(")
                && matches!(
                    d.key(i + 2).as_str(),
                    "SINT" | "USINT" | "INT" | "UINT" | "DINT" | "UDINT" | "LINT" | "ULINT"
                )
            {
                if self.named.contains_key(&d.key(i))
                    || source::scalar(&d.key(i)).is_some()
                    || self.enums.contains(&d.key(i))
                {
                    return None;
                }
                let (item, next) = Interval::read(d, i)?;
                self.intervals.insert(d.key(i), item);
                i = next;
                continue;
            }
            if d.words.get(i + 2)?.as_str() == "(" {
                if self.named.contains_key(&d.key(i)) || source::scalar(&d.key(i)).is_some() {
                    return None;
                }
                i = self.enums.define(d, i)?;
                continue;
            }
            let decl = d.root(i, DECL)?;
            self.define(decl)?;
            i = decl.next();
        }
        if i == start + 1 {
            return None;
        }
        i += 1;
        if d.words.get(i)? == ";" {
            i += 1;
        }
        Some(i)
    }

    fn check_defaults(&self) -> Option<()> {
        if !self.defaults.is_empty() {
            let src: Vec<_> = format!("VAR {} END_VAR", self.defaults)
                .encode_utf16()
                .collect();
            let mut tokens = Vec::new();
            lexer::lex(&src, &mut tokens);
            let mut tree = Vec::new();
            parser::parse(&src, &tokens, &mut tree, None);
            source::parse(&src, &tokens, &tree)?;
        }
        Some(())
    }

    fn get(&self, at: usize) -> Option<Type<'a>> {
        let key = self.doc.key(at);
        if let Some(ty) = self.named.get(&key) {
            return Some(ty.clone());
        }
        if let Some(def) = self.enums.get(&key) {
            return Some(Rc::new(Shape {
                kind: Form::Enum(def),
                named_array: None,
                range: None,
                depth: 0,
                size: 2,
                align: 2,
            }));
        }
        if let Some(range) = self.intervals.get(&key) {
            return Some(range.shape());
        }
        let shape = if let Some(id) =
            source::scalar(&key).or_else(|| crate::source_body::calendar::type_name(&key))
        {
            layout::plan(&[1, id as u32, 80])
        } else {
            standard_records::shape(standard_records::kind(&key)?)?
        };
        Some(Rc::new(Shape {
            kind: Form::Atom(key),
            named_array: None,
            range: None,
            depth: 0,
            size: shape[0],
            align: shape[1],
        }))
    }

    fn element(&self, at: usize, capacity: u32) -> Option<Type<'a>> {
        if capacity == 0 {
            return self.get(at);
        }
        let key = self.doc.key(at);
        if !matches!(key.as_str(), "STRING" | "WSTRING" | "USTRING") || capacity > u16::MAX as u32 {
            return None;
        }
        let shape = layout::plan(&[1, source::scalar(&key)? as u32, capacity]);
        Some(Rc::new(Shape {
            kind: Form::Atom(format!("{key}[{capacity}]")),
            named_array: None,
            range: None,
            depth: 0,
            size: *shape.first()?,
            align: shape[1],
        }))
    }

    fn declaration(&self, node: Node<'a>) -> Option<Type<'a>> {
        if !node.is(Kind::Declaration) {
            return None;
        }
        // For strings the detail word holds the capacity, not a node id.
        if !self.doc.words[node.token()].eq_ignore_ascii_case("ARRAY") {
            return self.element(node.token(), node.r[node.id + 2]);
        }
        let array = node.child(2)?;
        if !array.is(Kind::Array) {
            return None;
        }
        let initial = self
            .initials
            .get(&self.doc.key(array.index(array.r[array.id + 2])))
            .copied();
        let element = self.element(array.index(array.r[array.id + 2]), array.r[array.id + 3])?;
        if element.depth >= 24 {
            return None;
        }
        let mut packet = vec![3, element.size, element.align];
        let mut dims = Vec::new();
        let mut count = 1usize;
        for &[a, b] in array.pairs() {
            if a == 0 || b == 0 || dims.len() >= 8 {
                return None;
            }
            let lo = self.doc.bound(array.at(a))?;
            let hi = self.doc.bound(array.at(b))?;
            let length = i64::from(hi) - i64::from(lo) + 1;
            if length <= 0 {
                self.doc.error(node.token(), || {
                    format!("array upper bound {hi} is below lower bound {lo}")
                });
                return None;
            }
            let extent = (count as u64).checked_mul(length as u64)?;
            if extent > u64::from(ARENA_BYTES) / u64::from(element.size.max(1)) {
                self.doc.error(node.token(), || {
                    "array storage exceeds the 64 MiB controller arena budget".into()
                });
                return None;
            }
            if extent > MAX_LEAVES as u64
                && (array.pairs().len() != 1
                    || (!element.numeric_record()
                        && !matches!(&element.kind, Form::Atom(raw) if source::scalar(raw.split('[').next()?).is_some())))
            {
                self.doc.expansion_limit(node.token());
                return None;
            }
            count = extent as usize;
            let length = length as u32;
            packet.push(length);
            dims.push((lo, length));
        }
        let plan = layout::plan(&packet);
        Some(Rc::new(Shape {
            size: *plan.first()?,
            align: plan[1],
            depth: element.depth + 1,
            named_array: None,
            range: None,
            kind: Form::Array {
                dims,
                count,
                element,
                initial,
            },
        }))
    }

    // Validate even defaults overridden by every instance, or on a type
    // that does not have an instance in this compilation.
    fn validate_default(&mut self, ty: &Type<'a>, value: Node<'a>) -> Option<()> {
        match &ty.kind {
            Form::Enum(def) => {
                if def.value(self.doc, Some(value)).is_none() {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        "enumeration default must be an enumeration value".into()
                    });
                    return None;
                }
            }
            Form::Atom(raw) => {
                if let Some(range) = &ty.range {
                    range.initial(self.doc, value)?;
                }
                source::scalar(raw.split('[').next()?)?;
                let literal = self.doc.literal(value)?;
                self.defaults.push_str(&format!("v : {raw} := {literal}; "));
                if self.defaults.len() > MAX_DOCUMENT {
                    return None;
                }
            }
            Form::Row(_, fields) if value.is(Kind::StructInit) => {
                let mut given = HashSet::new();
                for &[key, id] in value.pairs() {
                    let name = self.doc.key(value.index(key));
                    let field = fields.iter().find(|f| f.name.eq_ignore_ascii_case(&name))?;
                    if !given.insert(name) {
                        return None;
                    }
                    self.validate_default(&field.ty, value.at(id))?;
                }
            }
            Form::Array { element, count, .. } if value.is(Kind::ArrayInit) => {
                let mut left = *count;
                for &[repeats, id] in value.pairs() {
                    if repeats == 0 {
                        return None;
                    }
                    left = left.checked_sub(repeats as usize)?;
                    self.validate_default(element, value.at(id))?;
                }
                if left != 0 {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("array initializer needs {count} element(s)")
                    });
                    return None;
                }
            }
            _ => return None,
        }
        Some(())
    }

    fn define(&mut self, node: Node<'a>) -> Option<()> {
        let at = node.r[2] as usize;
        let name = self.doc.key(at);
        if node.token() != at + 2
            || self.named.contains_key(&name)
            || source::scalar(&name).is_some()
            || self.enums.contains(&name)
            || self.intervals.contains_key(&name)
        {
            return None;
        }
        let ty = if node.is(Kind::Structure) {
            let mut fields = Vec::new();
            let mut depth = 0;
            let mut names = HashSet::new();
            let mut shape = vec![2];
            for &[key, id] in node.pairs() {
                let name = self.doc.words[node.index(key)].clone();
                if !names.insert(name.to_ascii_uppercase()) {
                    return None;
                }
                let field = node.at(id);
                let ty = self.declaration(field)?;
                depth = depth.max(ty.depth + 1);
                if depth > 24 {
                    return None;
                }
                if let Some(default) = field.child(1) {
                    self.validate_default(&ty, default)?;
                }
                shape.extend([ty.size, ty.align]);
                fields.push(Field {
                    name,
                    offset: 0,
                    ty,
                    init: field
                        .child(1)
                        .or_else(|| self.initials.get(&self.doc.key(field.token())).copied()),
                });
            }
            if fields.is_empty() {
                return None;
            }
            let plan = layout::plan(&shape);
            for (field, &off) in fields.iter_mut().zip(plan.get(2..)?) {
                field.offset = off;
            }
            Rc::new(Shape {
                size: plan[0],
                align: plan[1],
                kind: Form::Row(name.clone(), fields),
                named_array: None,
                range: None,
                depth,
            })
        } else {
            let mut ty = self.declaration(node)?;
            if let Some(range) = &ty.range {
                let mut alias = Interval::clone(range);
                alias.name.clone_from(&self.doc.words[at]);
                if let Some(value) = node.child(1) {
                    alias.default = alias.initial(self.doc, value)?;
                }
                self.intervals.insert(name, alias);
                return Some(());
            }
            if let Form::Enum(def) = &ty.kind {
                if node.child(1).is_some() {
                    return None;
                }
                self.enums.alias(name, def)?;
                return Some(());
            }
            if let Some(value) = node.child(1) {
                self.validate_default(&ty, value)?;
                self.initials.insert(name.clone(), value);
            } else if let Some(init) = self.initials.get(&self.doc.key(node.token())).copied() {
                self.initials.insert(name.clone(), init);
            }
            if matches!(ty.kind, Form::Array { .. }) && ty.named_array.is_none() {
                Rc::get_mut(&mut ty)?.named_array = Some(self.doc.words[at].clone());
            }
            ty
        };
        self.named.insert(name, ty);
        Some(())
    }
}

pub(crate) struct ObjectAliases {
    pub names: HashSet<String>,
    pub scalars: HashMap<String, String>,
    pub defaults: HashMap<String, String>,
}

// Object call frames need scalar defaults from the same declared types
// as ordinary program variables. Validate the complete type library first.
pub(crate) fn object_aliases(words: &[String]) -> Option<ObjectAliases> {
    let doc = aliases::ordered(Document::new(&words.join(" "))?)?;
    let mut types = Types::new(&doc);
    let mut i = 0;
    while i + 1 < doc.words.len() {
        if doc.key(i) != "TYPE" {
            return None;
        }
        i = types.section(i)?;
    }
    types.check_defaults()?;
    let mut out = ObjectAliases {
        names: types
            .named
            .keys()
            .cloned()
            .chain(types.intervals.keys().cloned())
            .collect(),
        scalars: HashMap::new(),
        defaults: HashMap::new(),
    };
    for word in words {
        let name = word.to_ascii_uppercase();
        if types.enums.contains(&name) {
            out.names.insert(name);
        }
    }
    for (name, ty) in types.named {
        if let Form::Atom(raw) = &ty.kind
            && source::scalar(raw.split('[').next()?).is_some()
        {
            if let Some(node) = types.initials.get(&name) {
                out.defaults.insert(name.clone(), doc.literal(*node)?);
            }
            out.scalars.insert(name, raw.clone());
        }
    }
    Some(out)
}

#[derive(Default)]
struct Scope<'a> {
    roots: HashMap<String, String>,
    compact: HashMap<String, CompactArray<'a>>,
    external: HashSet<String>,
    places: HashMap<String, Place<'a>>,
    size: u32,
    align: u32,
    inputs: Vec<String>,
    result_type: Option<String>,
    inouts: HashSet<String>,
    /// The section being read is a VAR_IN_OUT. It names the caller's storage, so the
    /// initial values of its type do not apply.
    by_reference: bool,
    enums: HashMap<String, usize>,
    enum_result: Option<(String, String)>,
    intervals: HashMap<String, Interval>,
}

struct CompactArray<'a> {
    marker: String,
    shape: Type<'a>,
    ty: String,
    lo: i32,
    count: u32,
}

#[derive(Default)]
struct Usage {
    mentions: usize,
    indexed: usize,
    other: usize,
}

// Count names once, including their own declaration. A second declaration,
// a function argument or another whole-value use keeps the expanded layout.
// The structured pass checks each copy against the actual array types.
fn array_usage(d: &Document) -> HashMap<String, Usage> {
    let mut uses = HashMap::<String, Usage>::new();
    let w = &d.words;
    let copy = |i: usize| {
        d.kinds.get(i) == Some(&lexer::IDENT)
            && (i == 0 || w[i - 1] != ".")
            && w.get(i + 1).is_some_and(|s| s == ":=")
            && d.kinds.get(i + 2) == Some(&lexer::IDENT)
            && w.get(i + 3).is_some_and(|s| s == ";")
    };
    let mut brackets = Vec::new();
    for (i, word) in w.iter().enumerate() {
        if word == "[" {
            brackets.push(i);
        } else if word == "]" {
            if let Some(open) = brackets.pop()
                && open > 0
                && w.get(i + 1).is_some_and(|s| s == ".")
            {
                uses.entry(d.key(open - 1)).or_default().other += 1;
            }
        } else if d.kinds[i] == lexer::IDENT {
            let usage = uses.entry(d.key(i)).or_default();
            usage.mentions += 1;
            if w.get(i + 1).is_some_and(|s| s == "[") {
                usage.indexed += 1;
            } else if !copy(i) && !(i >= 2 && copy(i - 2)) {
                usage.other += 1;
            }
        }
    }
    uses
}

#[derive(Clone)]
struct Place<'a> {
    ty: Type<'a>,
    leaves: Range<usize>,
}

fn indices(mut index: usize, dims: &[(i32, u32)]) -> String {
    let mut result = Vec::new();
    for &(lo, count) in dims.iter().rev() {
        result.push((i64::from(lo) + (index % count as usize) as i64).to_string());
        index /= count as usize;
    }
    result.reverse();
    format!("[{}]", result.join(","))
}

struct Emit<'a> {
    usage: std::cell::OnceCell<HashMap<String, Usage>>,
    copy_bytes: u32,
    block_arrays: HashMap<String, HashMap<String, Range<usize>>>,
    block_intervals: HashMap<String, HashMap<String, Interval>>,
    body_start: Option<usize>,
    scratch: Option<usize>,
    doc: &'a Document,
    text: String,
    names: Vec<String>,
    /// Bounds of members and elements, listed after every slot's name.
    bounds: Vec<String>,
    leaves_left: usize,
    pads: usize,
    owner: String,
    range_writes: HashSet<String>,
    budget: usize,
    section: String,
}

impl<'a> Emit<'a> {
    /// The generated name of a slot. An enumeration's slot has a prefix of its own.
    fn slot(&self, id: usize) -> Option<String> {
        let stem = if self.names.get(id)?.contains(':') {
            "OIP_ENUM_"
        } else {
            "OIP_DATA_"
        };
        Some(format!("{stem}{id}"))
    }

    fn reserve_leaf(&mut self, extra: usize) -> Option<()> {
        self.leaves_left = self.leaves_left.checked_sub(1)?;
        self.budget = self.budget.checked_sub(extra + 32)?;
        Some(())
    }

    fn section(
        &mut self,
        types: &Types<'a>,
        scope: &mut Scope<'a>,
        globals: Option<&Scope<'a>>,
        mut i: usize,
        program: bool,
    ) -> Option<usize> {
        let d = self.doc;
        let section = d.key(i);
        self.section = section.clone();
        scope.by_reference = section == "VAR_IN_OUT";
        self.text.push_str(&section);
        self.text.push(' ');
        i += 1;
        if matches!(d.key(i).as_str(), "RETAIN" | "NON_RETAIN")
            && d.kinds.get(i + 1) == Some(&lexer::IDENT)
        {
            self.text.push_str(&d.words[i]);
            self.text.push(' ');
            i += 1;
        }
        while !d.words.get(i)?.eq_ignore_ascii_case("END_VAR") {
            let decl = d.root(i, DECL)?;
            self.leaves_left = MAX_LEAVES;
            if let Some(range) = types.intervals.get(&d.key(decl.token())) {
                range.declare(self, scope, decl)?;
                i = decl.next();
                continue;
            }
            if types.enums.contains(&d.key(decl.token())) {
                if !decl.is(Kind::Declaration)
                    || !matches!(
                        section.as_str(),
                        "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_GLOBAL"
                    )
                {
                    return None;
                }
                types.enums.declare(self, scope, decl)?;
                i = decl.next();
                continue;
            }
            let ty = types.declaration(decl)?;
            let inherited = types
                .initials
                .get(&d.key(decl.token()))
                .filter(|_| !scope.by_reference)
                .copied();
            for at in (i..decl.token()).step_by(2) {
                if self.text.len() > MAX_DOCUMENT {
                    return None;
                }
                let name = &d.words[at];
                if section == "VAR_INPUT" || section == "VAR_IN_OUT" {
                    scope.inputs.push(d.key(at));
                    if section == "VAR_IN_OUT" {
                        scope.inouts.insert(d.key(at));
                    }
                }
                if section == "VAR_EXTERNAL" {
                    scope.external.insert(d.key(at));
                }
                let root = match &ty.kind {
                    Form::Atom(raw) => raw.clone(),
                    _ => String::new(),
                };
                if scope.roots.insert(d.key(at), root).is_some() {
                    return None;
                }
                let off = scope.size.checked_next_multiple_of(ty.align)?;
                if let Form::Atom(raw) = &ty.kind {
                    self.text.push_str(&format!("{name} : {raw}"));
                    if let Some(init) = decl.child(1).or(inherited) {
                        self.text.push_str(" := ");
                        self.text.push_str(&self.initial(raw, init)?);
                    }
                    self.text.push_str("; ");
                    if section != "VAR_EXTERNAL" {
                        scope.size = off.checked_add(ty.size)?;
                    }
                } else {
                    if section == "VAR_EXTERNAL" {
                        // External members bind the same flattened slots as their global.
                        let globals = globals?;
                        if let Some(array) = globals.compact.get(&d.key(at)) {
                            if !ty.same(&array.shape) || decl.child(1).is_some() {
                                return None;
                            }
                            self.text
                                .push_str(&format!("{} : {}; ", array.marker, array.ty));
                            continue;
                        }
                        let global = globals.places.get(&d.key(at))?;
                        if !ty.same(&global.ty) || decl.child(1).is_some() {
                            return None;
                        }
                        for leaf in global.leaves.clone() {
                            let key = self.names.get(leaf)?.to_ascii_uppercase();
                            let member = globals.places.get(&key)?;
                            let Form::Atom(raw) = &member.ty.kind else {
                                return None;
                            };
                            self.text.push_str(&format!("OIP_DATA_{leaf} : {raw}; "));
                        }
                        continue;
                    }
                    let init = decl.child(1).or(inherited);
                    let usage = (init.is_none() && ty.leaves() > 256)
                        .then(|| self.usage.get_or_init(|| array_usage(d)).get(&d.key(at)))
                        .flatten();
                    let indexed = usage.is_some_and(|u| u.other == 1);
                    if program
                        && init.is_none()
                        && matches!(
                            section.as_str(),
                            "VAR" | "VAR_GLOBAL" | "VAR_INPUT" | "VAR_OUTPUT"
                        )
                        && let Form::Array {
                            dims,
                            element,
                            initial: None,
                            ..
                        } = &ty.kind
                        && let &[(lo, count)] = dims.as_slice()
                        && let Some(raw) = (match &element.kind {
                            Form::Atom(raw)
                                if element.size == element.align
                                    && (count as usize > MAX_LEAVES
                                        || (count >= INDEXED_MIN && indexed)) =>
                            {
                                Some(raw.as_str())
                            }
                            // Rows otherwise produce one declaration per member of every cell.
                            // Leave short arrays with whole-value uses on the ordinary copy path.
                            Form::Row(..)
                                if element.numeric_record()
                                    && (ty.leaves() > MAX_LEAVES
                                        || usage.is_some_and(|u| {
                                            u.mentions == 1 + u.indexed && u.indexed != 0
                                        })) =>
                            {
                                Some("BYTE")
                            }
                            _ => None,
                        })
                        && let Some(desc) = ty.descriptor()
                    {
                        let id = self.names.len();
                        let marker = format!("OIP_BULK_{id}_{}_{}", ty.size, ty.align);
                        self.budget = self.budget.checked_sub(name.len() + desc.len() + 64)?;
                        self.names
                            .push(format!("={name}:{}:{}:{desc}", ty.size, ty.align));
                        self.text.push_str(&format!("{marker} : {raw}; "));
                        scope.compact.insert(
                            d.key(at),
                            CompactArray {
                                marker,
                                shape: ty.clone(),
                                ty: raw.to_owned(),
                                lo,
                                count,
                            },
                        );
                        scope.size = off.checked_add(ty.size)?;
                    } else if init.is_none()
                        && matches!(section.as_str(), "VAR" | "VAR_GLOBAL")
                        && ty.leaves() > 256
                        && !ty.holds_block()
                        && usage.is_some_and(|u| u.mentions == 1)
                        && let Some(desc) = ty.descriptor()
                    {
                        let id = self.names.len();
                        self.names
                            .push(format!("={name}:{}:{}:{desc}", ty.size, ty.align));
                        self.text
                            .push_str(&format!("OIP_BULK_{id}_{}_{} : BYTE; ", ty.size, ty.align));
                        scope.size = off.checked_add(ty.size)?;
                    } else {
                        if ty.leaves() > self.leaves_left {
                            d.expansion_limit(at);
                            return None;
                        }
                        self.flatten(scope, name, &ty, off, init.as_slice(), 0)?;
                    }
                }
                if section != "VAR_EXTERNAL" {
                    scope.align = scope.align.max(ty.align);
                }
            }
            i = decl.next();
        }
        self.text.push_str("END_VAR\n");
        Some(i + 1)
    }

    // For a short fixed trip count, substitute only the index operands.
    // The counter remains an ordinary typed variable in the expressions
    // and after the loop. An unproven index needs runtime bounds checking.
    fn indexed_for(&mut self, env: &Environment<'_, 'a>, at: usize, end: usize) -> Option<usize> {
        use crate::check::literals::integer_fits;
        let d = self.doc;
        if env.indices.len() >= 4 {
            return None;
        }
        let variable = d.key(at + 1);
        if env.indices.contains_key(&variable) || env.local.external.contains(&variable) {
            return None;
        }
        let ty = source::scalar(env.local.roots.get(&variable)?)?;
        if !ty.number() || matches!(ty, crate::Scalar::Real | crate::Scalar::Lreal) {
            return None;
        }
        let mut i = at + 3;
        let mut counter = d.index(&mut i, ty)?;
        if d.key(i) != "TO" {
            return None;
        }
        i += 1;
        let bound = d.index(&mut i, ty)?;
        let step = if d.key(i) == "BY" {
            i += 1;
            d.integer(&mut i)?
        } else {
            1
        };
        if d.key(i) != "DO" || step == 0 || !integer_fits(bound.into(), ty) {
            return None;
        }
        let start = i + 1;
        let mut level = 1;
        let mut stop = start;
        while stop < end {
            let word = d.key(stop);
            if word == variable && (d.words[stop + 1] == ":=" || d.words[stop - 1] == "=>") {
                return None;
            }
            match word.as_str() {
                "FOR" => level += 1,
                "END_FOR" => {
                    level -= 1;
                    if level == 0 {
                        break;
                    }
                }
                "CONTINUE" | "EXIT" => return None,
                _ => (),
            }
            stop += 1;
        }
        if stop >= end {
            return None;
        }
        let mut nested = env.clone();
        for trip in 0..=64 {
            if !integer_fits(counter.into(), ty) {
                return None;
            }
            self.text
                .push_str(&format!("{} := {counter};\n", d.words[at + 1]));
            if (step > 0 && counter > bound) || (step < 0 && counter < bound) {
                return (trip > 0).then_some(stop + 1);
            }
            self.budget = self
                .budget
                .checked_sub(stop - start + variable.len() + 24)?;
            nested.indices.insert(variable.clone(), counter);
            self.body(&nested, start, stop)?;
            counter = counter.checked_add(step)?;
        }
        None
    }

    fn body(&mut self, env: &Environment<'_, 'a>, mut i: usize, end: usize) -> Option<()> {
        let d = self.doc;
        let mut caller = None;
        let mut position = 0;
        let mut named = false;
        let mut depth = 0usize;
        let mut callers = Vec::new();
        while i < end {
            if self.text.len() > MAX_DOCUMENT {
                return None;
            }
            let word = &d.words[i];
            if word
                .get(..17)
                .is_some_and(|s| s.eq_ignore_ascii_case("ARRAY_OF_BYTE_TO_"))
                && d.words.get(i + 1)? == "("
            {
                i = self.decode_bytes(env, i)?;
                continue;
            }
            if let Some(value) = env.rewrites.get(&i) {
                self.text.push_str(value);
                self.text.push(' ');
                i += 1;
                continue;
            }
            if word.eq_ignore_ascii_case("FOR") && d.words[i..end].iter().any(|w| w == "[") {
                i = self.indexed_for(env, i, end)?;
                continue;
            }
            if word == "(" {
                callers.push((caller, position, named));
                if i > 0 {
                    let head = d.key(i - 1);
                    caller = env.block(&head).or_else(|| env.functions.get(&head));
                    named = d
                        .words
                        .get(i + 2)
                        .is_some_and(|s| matches!(s.as_str(), ":=" | "=>"));
                    position = 0;
                }
                depth += 1;
            } else if word == ")" {
                depth = depth.checked_sub(1)?;
                (caller, position, named) = callers.pop()?;
            } else if word == "," && depth > 0 {
                position += 1;
            }
            if depth > 0
                && !named
                && i > 0
                && matches!(d.words[i - 1].as_str(), "(" | ",")
                && let Some(pin_key) = caller.and_then(|scope| scope.inputs.get(position))
                && let Some(pin) = caller.and_then(|scope| scope.places.get(pin_key))
            {
                let (arg, prefix, next) = env.resolve(d, i)?;
                let is_inout = caller.is_some_and(|s| s.inouts.contains(pin_key));
                if !is_inout && pin.ty.holds_block() {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!(
                            "'{}' holds function-block instances, which cannot be passed by value",
                            d.words[i]
                        )
                    });
                    return None;
                }
                if !matches!(d.words.get(next)?.as_str(), "," | ")") || !pin.ty.same(&arg.ty) {
                    if !pin.ty.same(&arg.ty) {
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            format!(
                                "VAR_IN_OUT '{pin_key}' needs exactly {}, got {}",
                                pin.ty.describe(),
                                arg.ty.describe()
                            )
                        });
                    }
                    return None;
                }
                for (k, src) in arg.leaves.enumerate() {
                    if k > 0 {
                        self.text.push_str(", ");
                    }
                    self.budget = self.budget.checked_sub(prefix.len() + 24)?;
                    let src = self.slot(src)?;
                    self.text.push_str(&format!("{prefix}{src}"));
                }
                i = next;
                continue;
            }
            let formal = depth > 0 && matches!(d.words.get(i + 1)?.as_str(), ":=" | "=>");
            if formal && let Some(pin) = caller.and_then(|scope| scope.places.get(&d.key(i))) {
                let pin_key = d.key(i);
                let is_inout = caller.is_some_and(|s| s.inouts.contains(&pin_key));
                if !is_inout && d.words[i + 1] == ":=" && pin.ty.holds_block() {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!(
                            "'{}' holds function-block instances, which cannot be passed by value",
                            d.words[i]
                        )
                    });
                    return None;
                }
                let (arg, prefix, next) = env.resolve(d, i + 2)?;
                if !prefix.is_empty() && is_inout {
                    let member = d.words.get(i + 4).map(String::as_str).unwrap_or("");
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!(
                            "cannot pass function-block output '{member}' as VAR_IN_OUT '{}'",
                            d.words[i]
                        )
                    });
                    return None;
                }
                if !matches!(d.words.get(next)?.as_str(), "," | ")") || !pin.ty.same(&arg.ty) {
                    if !pin.ty.same(&arg.ty) {
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            format!(
                                "VAR_IN_OUT '{}' needs exactly {}, got {}",
                                d.words[i],
                                pin.ty.describe(),
                                arg.ty.describe()
                            )
                        });
                    }
                    return None;
                }
                for (k, (dst, src)) in pin.leaves.clone().zip(arg.leaves).enumerate() {
                    self.budget = self.budget.checked_sub(prefix.len() + 40)?;
                    if k > 0 {
                        self.text.push_str(", ");
                    }
                    let (dst, src) = (self.slot(dst)?, self.slot(src)?);
                    self.text
                        .push_str(&format!("{dst} {} {prefix}{src}", d.words[i + 1]));
                }
                i = next;
                continue;
            }
            if !formal && (i == 0 || d.words[i - 1] != ".") && env.aggregate(d, i) {
                let (place, prefix, next) = env.resolve(d, i)?;
                if matches!(place.ty.kind, Form::Atom(_)) {
                    if place.ty.holds_block()
                        && depth == 0
                        && !matches!(d.words.get(next).map(String::as_str), Some("." | "("))
                    {
                        let expr_text = d.words[i..next].join("");
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            format!("'{expr_text}' is a function block; read one of its outputs")
                        });
                        return None;
                    }
                    if !place.ty.holds_block() && d.words.get(next).is_some_and(|w| w == "(") {
                        let expr_text = d.words[i..next].join("");
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            format!("'{expr_text}' is not a function block")
                        });
                        return None;
                    }
                    self.text
                        .push_str(&format!("{prefix}OIP_DATA_{} ", place.leaves.start));
                    i = next;
                } else if matches!(place.ty.kind, Form::Enum(_)) {
                    self.text
                        .push_str(&format!("{prefix}OIP_ENUM_{} ", place.leaves.start));
                    i = next;
                } else {
                    if d.words.get(next)? != ":=" || depth != 0 || !prefix.is_empty() {
                        return None;
                    }
                    if place.ty.holds_block() {
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            format!(
                                "'{}' holds function-block instances, which are not values to copy",
                                d.words[i]
                            )
                        });
                        return None;
                    }
                    if d.words.get(next + 2)? == "("
                        && d.key(next + 1).ends_with("_TO_ARRAY_OF_BYTE")
                    {
                        i = self.encode_bytes(place, next + 1)?;
                        continue;
                    }
                    let (rhs, owner, after) = env.resolve(d, next + 1)?;
                    if d.words.get(after)? != ";" || !place.ty.same(&rhs.ty) {
                        return None;
                    }
                    for (dst, src) in place.leaves.zip(rhs.leaves) {
                        self.budget = self.budget.checked_sub(owner.len() + 32)?;
                        let (dst, src) = (self.slot(dst)?, self.slot(src)?);
                        self.text.push_str(&format!("{dst} := {owner}{src};\n"));
                    }
                    i = after + 1;
                }
            } else {
                self.text.push_str(word);
                self.text.push(' ');
                i += 1;
            }
        }
        (i == end && depth == 0).then_some(())
    }

    fn pad(&mut self, scope: &mut Scope, until: u32) -> Option<()> {
        if until.checked_sub(scope.size)? > 7 {
            return None;
        }
        // Padding is private, including between positional function inputs.
        let port = matches!(
            self.section.as_str(),
            "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT"
        ) && scope.size < until;
        if port {
            self.text.push_str("END_VAR VAR ");
        }
        while scope.size < until {
            self.text
                .push_str(&format!("OIP_PAD_{} : BYTE; ", self.pads));
            self.pads += 1;
            scope.size += 1;
        }
        if port {
            self.text.push_str(&format!("END_VAR {} ", self.section));
        }
        Some(())
    }

    fn flatten(
        &mut self,
        scope: &mut Scope<'a>,
        name: &str,
        ty: &Type<'a>,
        at: u32,
        init: &[Node<'a>],
        depth: usize,
    ) -> Option<()> {
        if depth > 24 || self.text.len() > MAX_DOCUMENT {
            return None;
        }
        self.budget = self.budget.checked_sub(name.len() + 16)?;
        let first = self.names.len();
        match &ty.kind {
            Form::Enum(def) => {
                self.reserve_leaf(def.name.len())?;
                if scope.size.checked_next_multiple_of(ty.align)? != at {
                    self.pad(scope, at)?;
                }
                let value = def.value(self.doc, init.first().copied())?;
                self.names
                    .push(format!("{name}:{}:{}", def.name, def.first));
                self.text.push_str(&if scope.by_reference {
                    format!("OIP_ENUM_{first} : INT; ")
                } else {
                    format!("OIP_ENUM_{first} : INT := {value}; ")
                });
                scope.size = at.checked_add(ty.size)?;
            }
            Form::Atom(raw) => {
                self.reserve_leaf(0)?;
                if scope.size.checked_next_multiple_of(ty.align)? != at {
                    self.pad(scope, at)?;
                }
                self.names.push(name.to_owned());
                self.text.push_str(&format!("OIP_DATA_{first} : {raw}"));
                if let Some(range) = &ty.range {
                    if !scope.by_reference {
                        let value = match init.first() {
                            Some(&node) => range.initial(self.doc, node)?,
                            None => range.default,
                        };
                        self.text.push_str(&format!(" := {value}"));
                        let bounds = range.metadata(&self.owner, name);
                        self.budget = self.budget.checked_sub(bounds.len())?;
                        self.bounds.push(bounds);
                    }
                } else if let Some(&node) = init.first() {
                    self.text.push_str(" := ");
                    self.text.push_str(&self.initial(raw, node)?);
                }
                self.text.push_str("; ");
                scope.size = at.checked_add(ty.size)?;
            }
            Form::Row(_, fields) => {
                // Instance fields take priority over the enclosing type's
                // initializer, which itself overrides the nested type.
                let mut values = HashMap::<String, Vec<Node>>::new();
                for node in init {
                    if !node.is(Kind::StructInit) {
                        return None;
                    }
                    let mut given = HashSet::new();
                    for &[key, id] in node.pairs() {
                        let key = self.doc.key(node.index(key));
                        if !given.insert(key.clone()) {
                            return None;
                        }
                        values.entry(key).or_default().push(node.at(id));
                    }
                }
                for field in fields {
                    let mut value = values
                        .remove(&field.name.to_ascii_uppercase())
                        .unwrap_or_default();
                    value.extend(field.init.filter(|_| !scope.by_reference));
                    self.flatten(
                        scope,
                        &format!("{name}.{}", field.name),
                        &field.ty,
                        at.checked_add(field.offset)?,
                        &value,
                        depth + 1,
                    )?;
                }
                if !values.is_empty() {
                    return None;
                }
            }
            Form::Array {
                element,
                count,
                dims,
                initial,
            } => {
                let mut values = Vec::new();
                if let Some(node) = init.first() {
                    if !node.is(Kind::ArrayInit) {
                        return None;
                    }
                    for &[n, id] in node.pairs() {
                        if n == 0 || (n as usize) > count.checked_sub(values.len())? {
                            return None;
                        }
                        values.extend(std::iter::repeat_n(node.at(id), n as usize));
                    }
                    if values.len() != *count {
                        return None;
                    }
                }
                for i in 0..*count {
                    self.flatten(
                        scope,
                        &format!("{name}{}", indices(i, dims)),
                        element,
                        at.checked_add(element.size.checked_mul(i as u32)?)?,
                        values
                            .get(i)
                            .copied()
                            .or(initial.filter(|_| !scope.by_reference))
                            .as_slice(),
                        depth + 1,
                    )?;
                }
            }
        }
        self.pad(scope, at.checked_add(ty.size)?)?;
        let place = Place {
            ty: ty.clone(),
            leaves: first..self.names.len(),
        };
        if scope
            .places
            .insert(name.to_ascii_uppercase(), place)
            .is_some()
        {
            return None;
        }
        Some(())
    }
}

#[derive(Clone)]
struct Environment<'s, 'a> {
    local: &'s Scope<'a>,
    globals: &'s Scope<'a>,
    blocks: &'s HashMap<String, Scope<'a>>,
    functions: &'s HashMap<String, Scope<'a>>,
    mutates_arguments: bool,
    indices: HashMap<String, i32>,
    selected: HashMap<usize, (usize, i32)>,
    rewrites: HashMap<usize, String>,
}

impl<'s, 'a> Environment<'s, 'a> {
    fn scope(&self, key: &str) -> &'s Scope<'a> {
        if self.local.roots.contains_key(key) && !self.local.external.contains(key) {
            self.local
        } else {
            self.globals
        }
    }

    fn block(&self, key: &str) -> Option<&'s Scope<'a>> {
        self.blocks.get(self.scope(key).roots.get(key)?)
    }

    fn aggregate(&self, d: &Document, at: usize) -> bool {
        let key = d.key(at);
        if self.scope(&key).places.contains_key(&key) {
            return true;
        }
        d.words.get(at + 1).is_some_and(|s| s == ".")
            && self.block(&key).is_some_and(|scope| {
                d.words
                    .get(at + 2)
                    .is_some_and(|pin| scope.places.contains_key(&pin.to_ascii_uppercase()))
            })
    }

    fn resolve(&self, d: &Document, at: usize) -> Option<(Place<'a>, String, usize)> {
        let key = d.key(at);
        let (scope, prefix, mut i) = if let Some(block) = self.block(&key) {
            if d.words.get(at + 1)? != "." {
                return None;
            }
            (block, format!("{}.", d.words[at]), at + 2)
        } else {
            (self.scope(&key), String::new(), at)
        };
        let mut name = d.words.get(i)?.to_ascii_uppercase();
        i += 1;
        loop {
            let place = scope.places.get(&name)?;
            if matches!(place.ty.kind, Form::Atom(_) | Form::Enum(_)) {
                return Some((place.clone(), prefix, i));
            }
            match d.words.get(i)?.as_str() {
                "." => {
                    name.push('.');
                    name.push_str(&d.words.get(i + 1)?.to_ascii_uppercase());
                    i += 2;
                }
                "[" => {
                    i += 1;
                    name.push('[');
                    loop {
                        let key = d.key(i);
                        let index = if let Some(&(next, value)) = self.selected.get(&i) {
                            i = next;
                            value
                        } else if let Some(&counter) = self.indices.get(&key) {
                            i += 1;
                            let ty = source::scalar(self.local.roots.get(&key)?)?;
                            let mut value = counter;
                            if matches!(d.words.get(i)?.as_str(), "+" | "-") {
                                let plus = d.words[i] == "+";
                                i += 1;
                                let offset = d.integer(&mut i)?;
                                if !crate::check::literals::integer_fits(offset.into(), ty) {
                                    return None;
                                }
                                value = if plus {
                                    counter.checked_add(offset)?
                                } else {
                                    counter.checked_sub(offset)?
                                };
                                if !crate::check::literals::integer_fits(value.into(), ty) {
                                    return None;
                                }
                            }
                            value
                        } else {
                            d.index(&mut i, crate::Scalar::Dint)?
                        };
                        name.push_str(&index.to_string());
                        match d.words.get(i)?.as_str() {
                            "," => {
                                i += 1;
                                name.push(',');
                            }
                            "]" => {
                                i += 1;
                                name.push(']');
                                break;
                            }
                            _ => return None,
                        }
                    }
                }
                _ => return Some((place.clone(), prefix, i)),
            }
        }
    }
}

mod instance_pins;
mod ranges;
pub(crate) use ranges::Interval;
use ranges::guard_ranges;

pub(crate) fn expand(src: &str) -> Option<(String, Vec<String>)> {
    expand_at(src, &[], None)
}

pub(crate) fn expand_at(
    src: &str,
    shifts: &[(u32, u32)],
    sheet: Option<&crate::lower_source::Expansion>,
) -> Option<(String, Vec<String>)> {
    expand_data(src, false, shifts, sheet)
        .or_else(|| {
            src.contains('[')
                .then(|| expand_data(src, true, shifts, sheet))?
        })
        .or_else(|| crate::object_source::storage_library(src))
}

fn expand_data(
    src: &str,
    structured: bool,
    shifts: &[(u32, u32)],
    sheet: Option<&crate::lower_source::Expansion>,
) -> Option<(String, Vec<String>)> {
    let source = aliases::ordered(connections::ordered_globals(Document::new(src)?)?)?;
    let source = aliases::globals_after_types(source)?;
    if source.words.iter().any(|s| {
        s.get(..11)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("OIP_RESULT_"))
    }) {
        return None;
    }
    let mut doc = result::lower(instance_pins::bind(open::specialize(derived::inline(
        source,
    )?)?)?)?;
    // Undo diagram lowering before bit selectors. Box outputs may
    // precede their inputs in the generated statement.
    if let Some(sheet) = sheet {
        for offset in &mut doc.offsets {
            *offset = sheet.operand_offset(*offset);
        }
    }
    if !shifts.is_empty() {
        for offset in &mut doc.offsets {
            let n = shifts.partition_point(|pair| pair.0 <= *offset);
            if n > 0 {
                *offset = offset.checked_sub(shifts[n - 1].1)?;
            }
        }
    }
    let d = &doc;
    let mut types = Types::new(d);
    let mut emit = Emit {
        usage: std::cell::OnceCell::new(),
        copy_bytes: ARENA_BYTES,
        block_arrays: HashMap::new(),
        block_intervals: HashMap::new(),
        body_start: None,
        scratch: None,
        doc: d,
        text: String::new(),
        names: Vec::new(),
        bounds: Vec::new(),
        leaves_left: 0,
        pads: 0,
        owner: String::new(),
        range_writes: d
            .words
            .windows(2)
            .filter_map(|w| {
                if w[1] == ":=" {
                    Some(w[0].to_ascii_uppercase())
                } else if w[0] == "=>" {
                    Some(w[1].to_ascii_uppercase())
                } else {
                    None
                }
            })
            .collect(),
        budget: MAX_DOCUMENT,
        section: String::new(),
    };
    let mut local = Scope::default();
    let mut globals = Scope::default();
    let mut blocks = HashMap::new();
    let mut functions = HashMap::new();
    let mut current = None;
    let mut return_default = None::<String>;
    let mut implicit = false;
    let mut programs = HashMap::new();
    let mut configured = false;
    let mut i = 0;
    while i + 1 < d.words.len() {
        if emit.text.len() > MAX_DOCUMENT {
            return None;
        }
        if (d.root(i, STMT).is_some() || d.key(i) == "END_FUNCTION")
            && let Some(init) = return_default.take()
        {
            emit.body_start.get_or_insert(emit.text.len());
            emit.text.push_str(&init);
        }
        if let Some(stmt) = d.root(i, STMT) {
            emit.body_start.get_or_insert(emit.text.len());
            let body = &d.words[i..stmt.next()];
            let mut env = Environment {
                local: &local,
                globals: &globals,
                blocks: &blocks,
                functions: &functions,
                mutates_arguments: !functions.is_empty()
                    && body.windows(2).any(|pair| {
                        pair[0] == "=>"
                            || (pair[1] == "("
                                && functions
                                    .get(&pair[0].to_ascii_uppercase())
                                    .is_some_and(|f| !f.inouts.is_empty()))
                    }),
                indices: HashMap::new(),
                selected: HashMap::new(),
                rewrites: HashMap::new(),
            };
            env.rewrites = types.enums.check(d, &env, stmt)?;
            if !types.intervals.is_empty() && guard_ranges(&mut emit, &env, stmt, i)? {
                if current.is_none() {
                    implicit = true;
                }
                i = stmt.next();
                continue;
            }
            let nested_call = !env.functions.is_empty()
                && body.iter().position(|w| w == ":=").is_some_and(|assign| {
                    body[assign + 1..].windows(2).any(|pair| {
                        pair[1] == "(" && env.functions.contains_key(&pair[0].to_ascii_uppercase())
                    })
                });
            let compact = (!local.compact.is_empty() || !globals.compact.is_empty())
                && body.iter().any(|word| {
                    let key = word.to_ascii_uppercase();
                    env.scope(&key).compact.contains_key(&key)
                });
            if compact || ((structured || nested_call) && body.iter().any(|s| s == "[")) {
                emit.structured(&env, stmt)?;
            } else if !(stmt.is(Kind::Assign) || stmt.is(Kind::Block))
                || !emit.indexed_statement(&mut env, i, stmt.next())?
            {
                emit.body(&env, i, stmt.next())?;
            }
            if current.is_none() {
                implicit = true;
            }
            i = stmt.next();
            continue;
        }
        match d.key(i).as_str() {
            "TYPE" if current.is_none() && !implicit => i = types.section(i)?,
            "FUNCTION_BLOCK" | "PROGRAM" if current.is_none() && !implicit => {
                emit.owner = format!("{}.", d.key(i + 1));
                current = Some((d.key(i), d.key(i + 1)));
                emit.text
                    .push_str(&format!("{} {}\n", d.words[i], d.words[i + 1]));
                i += 2;
            }
            "FUNCTION" if current.is_none() && !implicit => {
                if d.words.get(i + 2)? != ":" || i + 3 >= d.words.len() {
                    return None;
                }
                // Scalar families are inferred jointly from every actual by
                // the function pass, even in a file with named aggregates.
                let family = d.key(i + 3);
                if crate::function_source::members(&family).is_some()
                    && !types.named.contains_key(&family)
                {
                    let end = i
                        + d.words[i..]
                            .iter()
                            .position(|s| s.eq_ignore_ascii_case("END_FUNCTION"))?
                        + 1;
                    if !d.words[i..end]
                        .iter()
                        .any(|w| w.eq_ignore_ascii_case("ARRAY"))
                    {
                        emit.text.push_str(&d.words[i..end].join(" "));
                        emit.text.push(' ');
                        i = end;
                        continue;
                    }
                }
                emit.owner = format!("{}.", d.key(i + 1));
                let mut next = i + 4;
                let cap = if d.words.get(next).is_some_and(|s| s == "[" || s == "(") {
                    let close = if d.words[next] == "[" { "]" } else { ")" };
                    let width = d.words.get(next + 1)?.parse::<u32>().ok()?;
                    if d.words.get(next + 2)? != close || width == 0 {
                        return None;
                    }
                    next += 3;
                    width
                } else {
                    0
                };
                if cap == 0
                    && let Some(range) = types.intervals.get(&d.key(i + 3))
                {
                    range.function_result(&mut emit, &mut local, i + 1)?;
                    current = Some((d.key(i), d.key(i + 1)));
                    i = next;
                    continue;
                }
                let result = types.element(i + 3, cap)?;
                if let Form::Enum(def) = &result.kind {
                    let name = d.key(i + 1);
                    local.enum_result = Some((name.clone(), def.key.clone()));
                    emit.text
                        .push_str(&format!("FUNCTION {} : INT\n", d.words[i + 1]));
                    return_default = Some(format!("{} := {};\n", d.words[i + 1], def.initial));
                    current = Some((d.key(i), name));
                    i = next;
                    continue;
                }
                let Form::Atom(raw) = &result.kind else {
                    return None;
                };
                source::scalar(raw.split('[').next()?)?;
                local.result_type = Some(raw.clone());
                current = Some((d.key(i), d.key(i + 1)));
                emit.text
                    .push_str(&format!("FUNCTION {} : {raw}\n", d.words[i + 1]));
                if let Some(value) = types.initials.get(&d.key(i + 3)) {
                    let literal = d.literal(*value)?;
                    return_default = Some(format!("{} := {literal};\n", d.words[i + 1]));
                }
                i = next;
            }
            "END_FUNCTION_BLOCK" | "END_PROGRAM" | "END_FUNCTION" => {
                emit.owner.clear();
                emit.body_start = None;
                emit.scratch = None;
                let (kind, name) = current.take()?;
                if d.key(i) != format!("END_{kind}") {
                    return None;
                }
                if kind == "FUNCTION_BLOCK" {
                    let align = local.align.max(1);
                    let size = local.size.checked_next_multiple_of(align)?;
                    let shape = Shape {
                        size,
                        align,
                        depth: 0,
                        kind: Form::Atom(name.clone()),
                        named_array: None,
                        range: None,
                    };
                    if types.named.insert(name.clone(), Rc::new(shape)).is_some() {
                        return None;
                    }
                    emit.register_arrays(&name, &local);
                    emit.block_intervals
                        .insert(name.clone(), local.intervals.clone());
                    blocks.insert(name, std::mem::take(&mut local));
                } else if kind == "FUNCTION" {
                    if functions.insert(name, std::mem::take(&mut local)).is_some() {
                        return None;
                    }
                } else {
                    if programs.insert(name, std::mem::take(&mut local)).is_some() {
                        return None;
                    }
                    configured = true;
                }
                emit.text.push_str(&format!("{}\n", d.words[i]));
                i += 1;
            }
            "VAR_GLOBAL" if current.is_none() => {
                i = emit.section(&types, &mut globals, None, i, true)?;
            }
            "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_EXTERNAL" | "VAR_TEMP" | "VAR_IN_OUT" => {
                if current.is_none() && configured {
                    i = emit.section(&types, &mut globals, None, i, true)?;
                } else {
                    if current.is_none() {
                        implicit = true;
                    }
                    let program = current.as_ref().is_none_or(|(kind, _)| kind == "PROGRAM");
                    i = emit.section(&types, &mut local, Some(&globals), i, program)?;
                    if current.as_ref().is_some_and(|(kind, _)| kind == "FUNCTION")
                        && local.places.values().any(|p| p.ty.holds_block())
                    {
                        crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                            "a function cannot contain function-block instances".into()
                        });
                        return None;
                    }
                    if current.as_ref().is_some_and(|(kind, name)| {
                        kind != "PROGRAM"
                            && local.intervals.iter().any(|(key, range)| {
                                (kind != "FUNCTION" || name != key)
                                    && range.input_at.is_none()
                                    && (kind == "FUNCTION" || local.inputs.contains(key))
                            })
                    }) {
                        return None;
                    }
                }
            }
            "CONFIGURATION" if configured && current.is_none() => {
                emit.text
                    .push_str(&connections::connect(d, i, &programs, &globals)?);
                break;
            }
            ";" => {
                emit.text.push_str("; ");
                i += 1;
            }
            _ => return None,
        }
    }
    if current.is_some() || emit.text.len() > MAX_DOCUMENT {
        return None;
    }
    types.check_defaults()?;
    emit.names.append(&mut emit.bounds);
    Some((emit.text, emit.names))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compile(src: &str) -> (crate::Image, Vec<String>) {
        let (text, names) = expand(src).unwrap_or_else(|| panic!("lowering failed for {src}"));
        let image = crate::Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap_or_else(|| panic!("compilation failed for {text}"));
        (image, names)
    }

    #[test]
    fn aggregate_limits_cover_each_declaration_and_the_combined_document() {
        let row = "ARRAY[1..16385] OF INT";
        let compact = format!("VAR a: {row}; b: {row}; END_VAR");
        let (_, regions) = expand_data(&compact, false, &[], None).unwrap();
        assert_eq!(regions.len(), 2);
        assert!(regions[0].starts_with("=a:"));
        // Initializers need individual fields. One declaration shares the
        // leaf cap, separate declarations share only the document budget.
        let row = format!("{row} := [16385(3)]");
        let src = format!("VAR_INPUT a: {row}; b: {row}; END_VAR");
        let (_, names) = expand_data(&src, false, &[], None).unwrap();
        assert_eq!(names.len(), MAX_LEAVES + 2);
        assert_eq!(names[MAX_LEAVES], "b[16384]");

        for rejected in [
            format!("VAR_INPUT a,b: {row}; END_VAR"),
            "VAR a: ARRAY[1..32769] OF INT := [32769(1)]; END_VAR".to_owned(),
            "TYPE Pair: STRUCT x,y: INT := 3; END_STRUCT END_TYPE
                VAR_INPUT a: ARRAY[1..16385] OF Pair; END_VAR"
                .to_owned(),
            format!("VAR_INPUT a: {row}; b: {row}; c: {row}; d: {row}; e: {row}; END_VAR"),
        ] {
            assert!(
                expand_data(&rejected, false, &[], None).is_none(),
                "{rejected}"
            );
        }
    }

    #[test]
    fn compact_arrays_share_storage_with_indexed_reads_writes_and_bound_ports() {
        for hi in [4095, 9999, 32768, 65536, 1_048_575] {
            let source = format!(
                "VAR_INPUT Lamp : ARRAY[0..{hi}] OF BOOL; END_VAR
                 VAR_OUTPUT Echo : ARRAY[0..{hi}] OF BOOL; END_VAR
                 VAR j:DINT; Before:DINT; Counts: ARRAY[-2..{hi}] OF DINT; After:DINT; END_VAR
                 j:={hi}; Echo[j]:=NOT Lamp[j]; Counts[-2]:=7; Counts[j]:=Counts[-2]+1;
                 After:=Counts[{hi}];"
            );
            let (text, names) = expand(&source).unwrap();
            assert!(text.len() < 4096, "{text}");
            assert_eq!(names.len(), 3);
            let mut image = crate::Compiler::default()
                .compile(&source.encode_utf16().collect::<Vec<_>>())
                .unwrap();
            let ports = image.array_ports();
            assert!(ports.compact);
            assert_eq!(ports.columns.len(), 3);
            for (port, (name, dir, lo)) in
                ports
                    .columns
                    .iter()
                    .zip([("Lamp", 1, 0), ("Echo", 2, 0), ("Counts", 0, -2)])
            {
                assert_eq!(
                    (port.name.as_str(), port.direction, port.lo, port.hi),
                    (name, dir, lo, hi)
                );
            }
            let name = format!("Counts[{hi}]");
            image
                .bind_array_ports(["Counts[-2]", &name, "Lamp[0]"].into_iter(), [false; 2])
                .unwrap();
            let offset = |name: &str| {
                image
                    .main
                    .fields
                    .iter()
                    .find(|f| f.name == name)
                    .unwrap()
                    .offset
            };
            assert_eq!(offset(&name) - offset("Counts[-2]"), 4 * (hi + 2) as u32);
            assert_eq!(offset("After") - offset(&name), 4);
            assert_eq!(
                image
                    .main
                    .fields
                    .iter()
                    .filter(|f| f.name.starts_with("Counts["))
                    .count(),
                2
            );
        }
    }

    #[test]
    fn compact_array_limits_diagnose_before_expansion_or_allocation() {
        for (source, why) in [
            (
                "VAR a: ARRAY[0..65536] OF INT := [65537(1)]; END_VAR",
                "32768",
            ),
            ("VAR a: ARRAY[0..65536,1..3] OF BOOL; END_VAR", "32768"),
            (
                "VAR a: ARRAY[-2147483648..2147483647] OF BOOL; END_VAR",
                "64 MiB",
            ),
            ("VAR a: ARRAY[0..16777216] OF REAL; END_VAR", "64 MiB"),
            ("VAR a: ARRAY[1..0] OF INT; END_VAR", "bound"),
            (
                "VAR a: ARRAY[0..65536] OF INT; b: ARRAY[1..65537] OF INT; END_VAR a:=b;",
                "ARRAY[1..65537] OF INT",
            ),
            (
                "VAR a: ARRAY[0..65536] OF INT; b: ARRAY[0..65536] OF UINT; END_VAR a:=b;",
                "ARRAY[0..65536] OF UINT",
            ),
            (
                "VAR a,b: ARRAY[0..16777215] OF BOOL; END_VAR a:=b; a:=b; a:=b; a:=b; a:=b;",
                "work budget",
            ),
        ] {
            let text = source.encode_utf16().collect::<Vec<_>>();
            assert!(
                crate::Compiler::default().compile(&text).is_none(),
                "{source}"
            );
            let diagnostics = crate::diagnose(&text);
            assert!(
                diagnostics.iter().any(|d| d.message.contains(why)),
                "{source}: {diagnostics:?}"
            );
        }
    }

    #[test]
    fn indexed_function_pins_bind_checked_numeric_addresses() {
        for hi in [3, 65_536] {
            let src = format!(
                "TYPE Cell : STRUCT Ready : BOOL; Count : DINT; END_STRUCT; END_TYPE
                FUNCTION Pair : DINT VAR_IN_OUT x,y : DINT; END_VAR
                  x:=x+1; y:=y+2; Pair:=x;
                END_FUNCTION
                FUNCTION Forward : DINT VAR_IN_OUT a,b : DINT; END_VAR
                  Forward:=Pair(a,b);
                END_FUNCTION
                PROGRAM Main
                  VAR bank: ARRAY[-1..{hi}] OF Cell; i,j,both,mixed,literal:DINT; bit:BOOL; END_VAR
                  both:=Forward(bank[i].Count,bank[j].Count);
                  mixed:=Pair(bank[{hi}].Count,bank[i].Count);
                  literal:=Pair(bank[{hi}].Count,bank[{hi}].Count);
                END_PROGRAM"
            );
            let (image, names) = compile(&src);
            assert!(image.main.module.len() < 4096);
            let bits = src.replace("both:=", "bit:=bank[i].Count.1; both:=");
            assert!(
                crate::Compiler::default()
                    .compile(&bits.encode_utf16().collect::<Vec<_>>())
                    .is_some(),
                "{bits}"
            );
            if hi > 3 {
                assert_eq!(names.len(), 1);
            }
            for invalid in ["bank[j].Ready", "bank[j].Count+1"] {
                let bad = src.replace("bank[j].Count", invalid);
                assert!(
                    crate::Compiler::default()
                        .compile(&bad.encode_utf16().collect::<Vec<_>>())
                        .is_none(),
                    "{bad}"
                );
            }
        }
    }

    #[test]
    fn nonuniform_and_forwarded_elements_select_a_private_reference() {
        let src = "TYPE Cell: STRUCT title:STRING[8]; n:DINT:=2; END_STRUCT END_TYPE
            FUNCTION Pair:DINT VAR_IN_OUT x,y:DINT; END_VAR
              x:=x+1; y:=y+2; Pair:=x;
            END_FUNCTION
            FUNCTION Pass:DINT VAR_IN_OUT data:ARRAY[-1..1] OF DINT; END_VAR
              VAR_INPUT i,j:DINT; END_VAR Pass:=Pair(data[i],data[j]);
            END_FUNCTION
            PROGRAM Main VAR rows:ARRAY[-1..1] OF Cell; nums:ARRAY[-1..1] OF DINT;
              grid:ARRAY[-1..1,-1..1] OF DINT; i,j,r:DINT; END_VAR
              r:=Pair(rows[i].n,rows[j].n); r:=Pair(grid[i,0],grid[j,0]); r:=Pass(nums,i,j);
            END_PROGRAM";
        let (image, _) = compile(src);
        let pins = image
            .main
            .fields
            .iter()
            .chain(image.blocks.iter().flat_map(|b| &b.fields))
            .filter(|f| f.name.starts_with(crate::function_source::SELECTED_PIN))
            .collect::<Vec<_>>();
        assert_eq!(pins.len(), 6);
        assert!(
            pins.iter()
                .all(|f| f.hidden && f.scalar == Some(crate::Scalar::Udint))
        );
    }

    #[test]
    fn compact_literals_need_no_private_scratch_and_invalid_indices_still_fault() {
        let source = "VAR A: ARRAY[-1..65536] OF DINT; x:DINT; END_VAR
            A[-1]:=7; A[65536]:=A[-1]; x:=A[65536];";
        let (image, names) = compile(source);
        assert_eq!(names.len(), 1);
        assert_eq!(image.main.fields.len(), 2);
        let invalid = source.replace("x:=A[65536]", "x:=A[65537]");
        let (lowered, _) = expand(&invalid).unwrap();
        assert!(lowered.contains("OIP_FN_ARRAY_BOUND_AT_"));
        compile(&invalid);
    }

    #[test]
    fn compact_scalar_copies_use_one_checked_region_and_preserve_initializers() {
        let source = "VAR_INPUT Seen : ARRAY[0..9999] OF BOOL; END_VAR
                      VAR_OUTPUT Ready : ARRAY[0..9999] OF BOOL; END_VAR
                      VAR Backup : ARRAY[0..9999] OF BOOL := [9999(FALSE), TRUE]; END_VAR
                      Ready:=Backup; Seen:=Ready; Backup:=Seen;";
        let (image, names) = compile(source);
        assert_eq!(names.len(), 10002);
        assert!(image.main.module.len() < 1024);
        assert_eq!(
            image
                .main
                .module
                .windows(4)
                .filter(|op| *op == [0xfc, 10, 0, 0])
                .count(),
            3
        );
        assert_eq!(image.initial[image.base as usize + 29999], 1);
        let held = crate::Compiler::default()
            .compile_held(&source.encode_utf16().collect::<Vec<_>>(), [0, 1, 2])
            .unwrap();
        assert_eq!(held.initial, image.initial);
        assert_eq!(held.array_ports().columns, image.array_ports().columns);
        assert_eq!(
            held.main
                .module
                .windows(3)
                .filter(|op| *op == [0x11, 2, 0])
                .count(),
            3
        );
    }

    #[test]
    fn ordinary_array_operations_keep_their_declared_type_and_addressability() {
        let (_, small) = compile("VAR a,b : ARRAY[0..3] OF INT; END_VAR a:=b;");
        assert_eq!(small.len(), 8);
        let (_, named) = compile(
            "TYPE Bank : ARRAY[0..65536] OF BOOL; END_TYPE
            VAR a,b : Bank; END_VAR a:=b;",
        );
        assert_eq!(named.len(), 2);
        let source =
            "TYPE LeftBank : ARRAY[0..65536] OF BOOL; RightBank : ARRAY[0..65536] OF BOOL; END_TYPE
            VAR a : LeftBank; b : RightBank; END_VAR a:=b;";
        assert!(expand(source).is_none());
    }

    #[test]
    fn inherited_element_defaults_prevent_zero_filled_storage() {
        for source in [
            "TYPE Initial : DINT := 71; END_TYPE VAR values : ARRAY[0..299] OF Initial; END_VAR",
            "TYPE Cell : STRUCT Val : DINT := 71; END_STRUCT; END_TYPE VAR values : ARRAY[0..299] OF Cell; END_VAR",
        ] {
            let (image, names) = compile(source);
            assert_eq!(names.len(), 300);
            assert_eq!(image.initial[image.base as usize + 299 * 4], 71);
        }
    }

    #[test]
    fn compact_literals_bind_like_scalar_arguments_and_preserve_aliases() {
        for hi in [4095, 65536] {
            let source = format!(
                "FUNCTION Increment : DINT VAR_IN_OUT x,y : DINT; END_VAR
                    x:=x+1; y:=y+2; Increment:=x; END_FUNCTION
                FUNCTION Twice : DINT VAR_INPUT n:DINT; END_VAR Twice:=n*2; END_FUNCTION
                FUNCTION_BLOCK Raise VAR_IN_OUT v:DINT; END_VAR VAR_OUTPUT prior:DINT; END_VAR
                    prior:=v; v:=v+10; END_FUNCTION_BLOCK
                PROGRAM Main VAR A:ARRAY[0..{hi}] OF DINT; f:Raise; result:DINT; END_VAR
                    result:=Twice(Increment(A[{hi}],A[{hi}]));
                    f(v:=A[{hi}], prior=>A[1]); END_PROGRAM"
            );
            let (image, names) = compile(&source);
            assert_eq!(names.len(), 1);
            assert!(image.array_ports().compact);
            assert!(
                crate::Compiler::default()
                    .compile_held(&source.encode_utf16().collect::<Vec<_>>(), [0, 1, 2])
                    .is_some()
            );
        }
        let source = "VAR a:ARRAY[0..65536] OF BYTE; END_VAR a[65536].%X0:=TRUE;";
        assert!(
            crate::Compiler::default()
                .compile(&source.encode_utf16().collect::<Vec<_>>())
                .is_some()
        );
    }

    #[test]
    fn indexed_timer_calls_use_the_selected_block_and_check_bounds() {
        let src = "VAR d:ARRAY[1..2] OF TON; END_VAR VAR_INPUT i:INT; END_VAR
            d[i](IN:=TRUE, PT:=T#1s);";
        let (text, names) = expand(src).expect("array of timers");
        assert!(
            text.contains(&format!(
                "OIP_FN_ARRAY_BOUND_AT_{}(OIP_PAD_RANGE_0,1,2)",
                src.find("d[i]").unwrap()
            )),
            "{text}"
        );
        assert_eq!(names, ["d[1]", "d[2]"]);
        compile(src);
        compile(&src.replace("d[i]", "d[2]"));
    }

    #[test]
    fn a_referenced_structure_keeps_its_callers_values() {
        let src = "TYPE Mode: (Idle, Run) := Run; Level: STRUCT low:DINT:=4; END_STRUCT;
            Cell: STRUCT on:BOOL:=TRUE; n:DINT:=2; m:Mode; at:Level; row:ARRAY[0..1] OF Level; END_STRUCT; END_TYPE
            FUNCTION_BLOCK Raise VAR_IN_OUT c:Cell; END_VAR
            IF c.m = Run THEN c.n:=c.n+c.at.low; END_IF; END_FUNCTION_BLOCK
            PROGRAM Main VAR a:Cell:=(n:=7); b:Cell; r:Raise; END_VAR r(c:=a); r(c:=b); END_PROGRAM";
        let (image, _) = compile(src);
        let fields = image.main.fields.iter().filter(|f| f.name.ends_with(".n"));
        assert_eq!(
            fields.map(|f| f.init).collect::<Vec<_>>(),
            [Some(7.), Some(2.)]
        );
    }

    #[test]
    fn a_global_may_precede_the_type_or_block_it_names() {
        let ty = "TYPE Cell: STRUCT n:DINT; END_STRUCT; END_TYPE ";
        let block =
            "FUNCTION_BLOCK Raise VAR_IN_OUT c:Cell; END_VAR c.n:=c.n+1; END_FUNCTION_BLOCK ";
        let global = "VAR_GLOBAL g:Raise; spare:Cell; END_VAR ";
        let user =
            "PROGRAM Main VAR_EXTERNAL g:Raise; END_VAR VAR a:Cell; END_VAR g(c:=a); END_PROGRAM";
        for src in [
            format!("{global}{ty}{block}{user}"),
            format!("{ty}{global}{block}{user}"),
            format!("{ty}{block}{global}{user}"),
            format!("{global}{block}{user} {ty}"),
        ] {
            let (image, _) = compile(&src);
            assert_eq!(image.globals.fields.len(), 2, "{src}");
        }
    }

    #[test]
    fn a_standard_blocks_output_is_read_through_a_computed_index_inside_a_branch() {
        for src in [
            "VAR d:ARRAY[1..2] OF TON; c:ARRAY[1..2] OF CTU; i,n:INT; t:TIME; q:BOOL; END_VAR
            IF i>0 THEN t:=d[i].ET; n:=c[i].CV; END_IF; WHILE d[i].Q DO q:=d[i].Q; END_WHILE;",
            "TYPE Cell: STRUCT b:TON; END_STRUCT; END_TYPE VAR d:ARRAY[1..2] OF Cell; i:INT; t:TIME; END_VAR
            IF i>0 THEN t:=d[i].b.ET; END_IF;",
        ] {
            compile(src);
            let missing = src.replace(".ET", ".XX").encode_utf16().collect::<Vec<_>>();
            assert!(crate::Compiler::default().compile(&missing).is_none());
        }
    }

    #[test]
    fn nested_defaults_are_inherited_per_field() {
        let types =
            "TYPE Axis : STRUCT Speed : REAL := 1.5; Limit : INT := 100; END_STRUCT END_TYPE
            TYPE Cell : STRUCT A : Axis; B : Axis := (Limit := 7); END_STRUCT END_TYPE";
        let (image, _) = compile(&format!(
            "{types} VAR c : Cell; d : Cell := (B := (Speed := 2.0)); END_VAR"
        ));
        let data = &image.initial[image.base as usize..];
        assert_eq!(&data[4..6], &100i16.to_le_bytes());
        assert_eq!(&data[8..12], &1.5f32.to_le_bytes());
        assert_eq!(&data[12..14], &7i16.to_le_bytes());
        assert_eq!(&data[24..28], &2f32.to_le_bytes());
        assert_eq!(&data[28..30], &7i16.to_le_bytes());
        for bad in [
            "(Limit := 50000)",
            "(Missing := 1)",
            "(Limit := 7, Limit := 9)",
        ] {
            assert!(expand(&types.replace("(Limit := 7)", bad)).is_none());
        }
    }

    #[test]
    fn inline_enum_input_in_block() {
        compile(
            "FUNCTION_BLOCK Seq
            VAR state : (Waiting, Going, Finished); END_VAR
            VAR_OUTPUT atEnd : BOOL; END_VAR
            CASE state OF
              Waiting: state := Going;
              Going: state := Finished;
              Finished: atEnd := TRUE;
            END_CASE;
            END_FUNCTION_BLOCK
            VAR s : Seq; fin : BOOL; END_VAR
            s(); fin := s.atEnd;",
        );
    }

    #[test]
    fn dotted_and_inline_enum_members_keep_type_identity() {
        compile(
            "TYPE Mode:(Idle, Running) UINT; END_TYPE
            VAR m:Mode := Mode.Running; on:BOOL; i,n:INT; END_VAR
            FOR i:=1 TO 2 DO n:=n+1; END_FOR
            WHILE n<3 DO n:=n+1; END_WHILE
            REPEAT n:=n+1; UNTIL n>3 END_REPEAT
            CASE m OF Mode.Running: on:=TRUE; Mode.Idle: on:=FALSE; END_CASE",
        );
        let (_, names) = compile(
            "VAR x:(Waiting, Going, Finished); END_VAR
            CASE x OF Waiting: x:=Going; Going: x:=Finished; END_CASE;",
        );
        assert_eq!(names, ["x:(Waiting, Going, Finished):0"]);
        assert!(
            expand(
                "TYPE Mode:(A,B); END_TYPE TYPE Kind:(C,D); END_TYPE
            VAR m:Mode; END_VAR m:=Kind.C;"
            )
            .is_none()
        );
    }

    #[test]
    fn aliases_nested_initializers_and_struct_tail_padding() {
        let (image, names) = compile(
            "TYPE Id : DINT; END_TYPE
            TYPE Pkg : STRUCT id:Id; dest:INT := 5; fragile:BOOL; END_STRUCT; END_TYPE
            VAR lead:BOOL; lane:ARRAY[1..2] OF Pkg := [(id:=1, dest:=4),(id:=2, fragile:=TRUE)];
            tail:USINT; second:INT; END_VAR second:=lane[2].dest;",
        );
        assert_eq!(
            names,
            [
                "lane[1].id",
                "lane[1].dest",
                "lane[1].fragile",
                "lane[2].id",
                "lane[2].dest",
                "lane[2].fragile"
            ]
        );
        let data = &image.initial[image.base as usize..];
        assert_eq!(
            &data[4..20],
            &[1, 0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 5, 0, 1, 0]
        );
        assert_eq!(
            image
                .main
                .fields
                .iter()
                .find(|f| f.name == "tail")
                .unwrap()
                .offset,
            20
        );
    }

    #[test]
    fn whole_arrays_copy_their_elements_and_keep_distinct_storage() {
        let (image, names) = compile(
            "TYPE Count : INT; END_TYPE TYPE Row:ARRAY[-1..1] OF Count; END_TYPE
            VAR u,v:Row:=[1,2(9)]; END_VAR VAR_OUTPUT second:Count; END_VAR
            v:=u; u[0]:=20; second:=v[0];",
        );
        assert_eq!(names, ["u[-1]", "u[0]", "u[1]", "v[-1]", "v[0]", "v[1]"]);
        assert_eq!(image.main.fields[3].offset, 6);
        assert_eq!(image.main.fields[5].init, Some(9.));
    }

    #[test]
    fn records_nested_in_structs_and_arrays() {
        let (_, names) = compile(
            "TYPE Pt:STRUCT x:INT; y:INT; END_STRUCT; END_TYPE
            TYPE Zone:STRUCT origin:Pt; eyes:ARRAY[0..1] OF BOOL; END_STRUCT; END_TYPE
            VAR z:Zone := (origin:=(x:=5,y:=6),eyes:=[FALSE,TRUE]); p:Pt; oy:INT; a:BOOL; END_VAR
            p:=z.origin; oy:=p.Y; a:=Z.eyes[1];",
        );
        assert_eq!(
            names,
            [
                "z.origin.x",
                "z.origin.y",
                "z.eyes[0]",
                "z.eyes[1]",
                "p.x",
                "p.y"
            ]
        );
    }

    #[test]
    fn structured_input_and_output_transfers() {
        let (image, names) = compile(
            "TYPE Pkg : STRUCT id : DINT; dest : INT; END_STRUCT; END_TYPE
            FUNCTION_BLOCK Latch
            VAR_INPUT p : Pkg; take : BOOL; END_VAR VAR_OUTPUT held : Pkg; END_VAR
            IF take THEN held := p; END_IF; END_FUNCTION_BLOCK
            VAR l : Latch; box,got : Pkg; END_VAR VAR_OUTPUT heldId : DINT; boxId : DINT; END_VAR
            box.id := box.id + 1;
            l(p := box, take := box.id = 1, held => got);
            heldId := l.held.id; boxId := got.id;",
        );
        assert_eq!(image.blocks.len(), 1);
        assert_eq!(names[2], "held.id");
        assert_eq!(names[4], "box.id");
    }

    #[test]
    fn multidimensional_index_in_configured_program() {
        let (image, names) = compile(
            "PROGRAM Main VAR samples:ARRAY[1..2,-1..0] OF INT; n:INT; END_VAR
            samples[1,-1]:=7; n:=samples[1,-1]; END_PROGRAM
            CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM Run WITH T : Main; END_RESOURCE END_CONFIGURATION",
        );
        assert!(image.schedule.is_some());
        assert_eq!(
            names,
            [
                "samples[1,-1]",
                "samples[1,0]",
                "samples[2,-1]",
                "samples[2,0]"
            ]
        );
    }

    #[test]
    fn scalar_aliases_and_aggregate_inputs_to_a_pure_function() {
        let (image, names) = compile(
            "TYPE Count : INT; END_TYPE TYPE Row : ARRAY [1..2] OF Count; END_TYPE
            FUNCTION Total : Count VAR_INPUT p : Row; END_VAR
            Total := p[1] + p[2]; END_FUNCTION
            VAR samples : Row := [3, 30]; END_VAR VAR_OUTPUT sum,again: Count; END_VAR
            sum := Total(samples); again := Total(p := samples);",
        );
        assert_eq!(names, ["p[1]", "p[2]", "samples[1]", "samples[2]"]);
        assert_eq!(image.blocks.len(), 1);
        let (_, names) = compile(
            "TYPE Pkg : STRUCT id : DINT; dest : INT; END_STRUCT; END_TYPE
           FUNCTION DestOf : INT VAR_INPUT p : Pkg; END_VAR DestOf := p.dest; END_FUNCTION
           VAR box:Pkg := (id:=5,dest:=7); answer:INT; END_VAR answer:=DestOf(box);",
        );
        assert_eq!(names, ["p.id", "p.dest", "box.id", "box.dest"]);
    }

    #[test]
    fn fixed_bounds_indexed_loops_keep_the_typed_counter() {
        let (image, _) = compile(
            "VAR g : ARRAY [1..2, 0..2] OF INT; i : INT; j : INT; s : INT; END_VAR
            FOR i := 1 TO 2 DO FOR j := 0 TO 2 DO g[i,j] := i*10+j; END_FOR; END_FOR;
            s:=g[2,1]+g[1,2];",
        );
        assert_eq!(image.main.fields.len(), 9);
        let (image, _) = compile(
            "TYPE Pkg : STRUCT id : DINT; dest : INT; END_STRUCT; END_TYPE
            VAR_INPUT arriving : DINT; END_VAR VAR_OUTPUT at1,at3 : DINT; END_VAR
            VAR track : ARRAY [0..3] OF Pkg; i : INT; END_VAR
            FOR i := 3 TO 1 BY -1 DO track[i] := track[i-1]; END_FOR;
            track[0].id := arriving; at1 := track[1].id; at3 := track[3].id;",
        );
        assert_eq!(image.main.fields.last().unwrap().name, "i");
    }

    #[test]
    fn duplicate_enum_members_are_rejected_even_without_uses() {
        for src in [
            "TYPE A : (Red); B : (Red); END_TYPE VAR x : INT; END_VAR",
            "TYPE A : (Red); END_TYPE TYPE B : (rED := 7); END_TYPE VAR b1 : B := B#rED; END_VAR",
        ] {
            assert!(expand(src).is_none(), "{src}");
        }
    }

    #[test]
    fn enumeration_keeps_type_identity_defaults_and_explicit_values() {
        let (image, names) = compile(
            "TYPE Mode: (Idle := 4, Running, Faulted := 8); END_TYPE
            VAR_INPUT go: BOOL; END_VAR VAR m:Mode:=Mode#Faulted; previous:Mode; END_VAR
            VAR_OUTPUT code:INT; isRun:BOOL; END_VAR
            previous := m; IF go THEN m:=Mode#Running; END_IF;
            CASE m OF Mode#Idle: code:=0; Running: code:=1; Mode#Faulted: code:=2; END_CASE;
            isRun := m = Mode#Running;",
        );
        assert_eq!(names, ["m:Mode:4", "previous:Mode:4"]);
        assert_eq!(image.main.fields[1].init, Some(8.));
        assert_eq!(image.main.fields[2].init, Some(4.));
        let defs = "TYPE Mode:(Idle, Running); END_TYPE TYPE Door:(Open, Closed); END_TYPE";
        for usage in [
            "VAR m:Mode:=Door#Open; END_VAR",
            "VAR m:Mode:=Mode#Open; END_VAR",
            "VAR m:Mode; END_VAR m:=Door#Open;",
            "VAR m:Mode; END_VAR m:=1;",
            "VAR m:Mode; n:INT; END_VAR n:=m;",
            "VAR m:Mode; n:INT; END_VAR CASE m OF 0:n:=1; END_CASE;",
            "VAR m:Mode; END_VAR CASE m OF Door#Open:m:=Idle; END_CASE;",
            "VAR m:Mode; END_VAR CASE m OF Mode#Idle:m:=Idle; Idle:m:=Running; END_CASE;",
            "VAR m:Mode; END_VAR m:=m+1;",
            "VAR m:Mode; END_VAR m:=OIP_ENUM_0;",
        ] {
            let src = format!("{defs} {usage}");
            assert!(expand(&src).is_none(), "{usage}");
        }
    }

    #[test]
    fn a_named_array_requires_the_same_declaration() {
        let defs =
            "TYPE RowA : ARRAY [1..3] OF INT; END_TYPE TYPE RowB : ARRAY [1..3] OF INT; END_TYPE";
        for other in ["RowB", "ARRAY [1..3] OF INT"] {
            let src = format!("{defs} VAR a:RowA; b:{other}; END_VAR a:=b;");
            assert!(expand(&src).is_none(), "{src}");
            let src = format!(
                "{defs} FUNCTION Total:INT VAR_INPUT p:RowA; END_VAR Total:=p[1]; END_FUNCTION
                VAR b:{other}; n:INT; END_VAR n:=Total(b);"
            );
            assert!(expand(&src).is_none(), "{src}");
        }
        compile(&format!("{defs} VAR a:RowA; b:RowA; END_VAR a:=b;"));
    }

    #[test]
    fn dynamic_index_selects_one_element_or_faults() {
        let src = "VAR a:ARRAY[1..2] OF INT; i:INT; END_VAR a[i]:=1;";
        let (s, _) = expand(src).unwrap();
        assert!(s.contains(&format!(
            "OIP_FN_ARRAY_BOUND_AT_{}(OIP_PAD_RANGE_0,1,2)",
            src.find("a[i]").unwrap()
        )));
        assert!(s.contains("OIP_PAD_RANGE_0 = 1 THEN") && s.contains("OIP_PAD_RANGE_0 = 2 THEN"));
        compile(src);
        let out = "VAR a:ARRAY[1..2] OF INT; END_VAR a[3]:=1;";
        let (s, _) = expand(out).unwrap();
        assert!(s.find("OIP_FN_ARRAY_BOUND_AT_").unwrap() < s.rfind("OIP_DATA_").unwrap());
        compile(out);
        let invalid = src.replace("i:INT", "i:REAL");
        assert!(
            crate::Compiler::default()
                .compile(&invalid.encode_utf16().collect::<Vec<_>>())
                .is_none()
        );
    }

    #[test]
    fn never_drop_bounds_or_declared_type_identity() {
        for src in [
            "VAR a:ARRAY[0..1] OF INT; b:ARRAY[1..2] OF INT; END_VAR a:=b;",
            "TYPE A:STRUCT v:INT; END_STRUCT; END_TYPE TYPE B:STRUCT v:INT; END_STRUCT; END_TYPE
             VAR first:A; second:B; END_VAR first:=second;",
            "VAR a:ARRAY[0..2] OF INT := [1,2]; END_VAR",
            "VAR a:ARRAY[0..2] OF INT := [4294967295(1)]; END_VAR",
            "TYPE Pt:STRUCT x:INT; END_STRUCT; END_TYPE VAR p:Pt:=(x:=1,X:=2); END_VAR",
            "TYPE Pt:STRUCT x:INT; END_STRUCT; END_TYPE VAR p:Pt:=(y:=2); END_VAR",
            "VAR a:ARRAY[0..2] OF INT; OIP_data_1:INT; END_VAR",
            "TYPE A:STRUCT v:SINT:=128; END_STRUCT; END_TYPE VAR first:A:=(v:=1); END_VAR",
            "TYPE A:STRUCT v:INT; END_STRUCT; END_TYPE VAR first:A; END_VAR first.v:=OIP_PAD_0;",
        ] {
            assert!(expand(src).is_none(), "{src}");
        }
    }
}
