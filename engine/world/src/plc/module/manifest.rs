//! A controller module's manifest, checked and indexed as
//! src/plc/moduleManifest.ts does. The manifest comes from a file or another
//! person's project, so every field is checked before it reaches memory.
use oip_plc_compiler::Scalar;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const MAX_VARS: u64 = 1_000_000;
const MAX_LISTED: u64 = 50_000;
/// Longer arrays are found by name and not listed one by one.
const WATCH_ARRAY_MAX: u64 = 512;
const MAX_SHOWN_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TEXT: u64 = 32767;
const MAX_MODULE_BYTES: u64 = 64 * 1024 * 1024;
const SAFE: f64 = 9_007_199_254_740_991.;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Form {
    None,
    Length,
    Zero,
    After,
}

/// One value in the module's memory.
#[derive(Clone, Copy, Debug)]
pub(super) struct Var {
    /// What the app shows it as.
    pub scalar: Scalar,
    pub at: u32,
    pub bit: Option<u8>,
    pub constant: bool,
    pub length: u16,
    pub form: Form,
    /// A time in milliseconds is its stored count times `times`, over `over`.
    pub time: Option<(f64, f64)>,
    pub size: u32,
    /// What a force names: its place in the manifest, in its array, and the bit
    /// of it that a name reached.
    pub index: u32,
    pub element: u32,
    pub word_bit: i32,
    pub hold: bool,
    hold_bits: bool,
    pub dir: Option<bool>,
}

impl Var {
    pub fn is_text(&self) -> bool {
        use Scalar::*;
        matches!(self.scalar, Char | Wchar | Ustring | Wstring)
    }

    pub fn is_wide(&self) -> bool {
        matches!(self.scalar, Scalar::Lint | Scalar::Ulint | Scalar::Lword)
    }

    fn is_word(&self) -> bool {
        !self.is_text()
            && self.time.is_none()
            && !matches!(self.scalar, Scalar::Bool | Scalar::Real | Scalar::Lreal)
    }

    /// Whether parts can be wired to it.
    pub fn is_free(&self) -> bool {
        !self.constant && !self.is_wide() && self.time.is_none() && !self.is_text()
    }

    pub fn unit(&self) -> u32 {
        if self.scalar == Scalar::Wstring { 2 } else { 1 }
    }

    pub fn after(&self) -> u32 {
        ((u32::from(self.length) + 1) * self.unit()).next_multiple_of(2)
    }

    pub fn bytes(&self) -> u32 {
        let units = u32::from(self.length);
        match self.form {
            Form::None => self.size,
            Form::Length => 2 + units * self.unit(),
            Form::Zero => (units + 1) * self.unit(),
            Form::After => self.after() + 2,
        }
    }

    fn align(&self) -> u32 {
        if self.form == Form::Zero {
            self.unit()
        } else {
            self.size
        }
    }

    /// The characters the app keeps of a text, in UTF-16 units.
    pub fn units(&self) -> u16 {
        self.length.max(1)
    }

    /// What it takes in the app's own layout, and how that is aligned.
    pub fn room(&self) -> (u32, u32) {
        if self.is_text() {
            (2 + 2 * u32::from(self.units()), 2)
        } else {
            let size = if self.time.is_some() { 8 } else { self.size };
            (size, size)
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Dim {
    pub lo: i64,
    pub hi: i64,
    pub stride: u64,
}

impl Dim {
    pub fn count(&self) -> u64 {
        (self.hi - self.lo) as u64 + 1
    }
}

pub(super) struct Named {
    pub name: String,
    pub address: Option<String>,
    pub var: Var,
}

/// An array too long to list. Its variable is its first element.
pub(super) struct Array {
    pub name: String,
    pub var: Var,
    pub dims: Vec<Dim>,
    pub count: u64,
}

pub(super) struct Task {
    pub name: String,
    pub kind: &'static str,
    pub period: f64,
    pub priority: f64,
    pub programs: Vec<String>,
    pub trigger: Option<String>,
}

#[derive(Default)]
pub(super) struct Manifest {
    pub module: String,
    pub tasks: Vec<Task>,
    pub vars: Vec<Named>,
    pub arrays: Vec<Array>,
    folded: HashMap<String, usize>,
    columns: HashMap<String, usize>,
}

fn fold(name: &str) -> String {
    name.to_uppercase()
}

fn whole(v: &Value) -> Option<u64> {
    safe(v).and_then(|n| u64::try_from(n).ok())
}

/// JSON writes 10 and 10.0 for the same number.
fn safe(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    (n.fract() == 0. && n.abs() <= SAFE).then_some(n as i64)
}

fn scalar(name: &str) -> Option<(Scalar, u32)> {
    use Scalar::*;
    Some(match name {
        "BOOL" => (Bool, 1),
        "SINT" => (Sint, 1),
        "USINT" => (Usint, 1),
        "BYTE" => (Byte, 1),
        "INT" => (Int, 2),
        "UINT" => (Uint, 2),
        "WORD" => (Word, 2),
        "DINT" => (Dint, 4),
        "UDINT" => (Udint, 4),
        "DWORD" => (Dword, 4),
        "REAL" => (Real, 4),
        "LREAL" => (Lreal, 8),
        "LINT" => (Lint, 8),
        "ULINT" => (Ulint, 8),
        "LWORD" => (Lword, 8),
        // Each reads as a number of milliseconds, as a program's own TIME does.
        "TIME" | "LTIME" => (Time, 8),
        "DATE" | "LDATE" => (Date, 8),
        "TOD" | "LTOD" => (Tod, 8),
        "DT" | "LDT" => (Dt, 8),
        "CHAR" => (Char, 1),
        "WCHAR" => (Wchar, 2),
        // The app keeps UTF-16 units. A STRING counts UTF-8 bytes in the module.
        "STRING" => (Ustring, 2),
        "WSTRING" => (Wstring, 2),
        _ => return None,
    })
}

impl Manifest {
    pub fn read(json: &Value) -> Result<Self, String> {
        Self::checked(json).map_err(|what| format!("the manifest {what}"))
    }

    fn checked(json: &Value) -> Result<Self, String> {
        if !json.is_object() {
            return Err("is not an object".into());
        }
        if json["oip"].as_f64() != Some(1.) {
            let version = match &json["oip"] {
                Value::Null => "undefined".to_owned(),
                Value::String(s) => s.clone(),
                v => v.to_string(),
            };
            return Err(format!(
                "is for interface version {version}; this app runs version 1"
            ));
        }
        let hash = |v: &Value| {
            v.as_str()
                .filter(|s| {
                    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                })
                .map(str::to_owned)
        };
        let module =
            hash(&json["module"]).ok_or("does not say which module it describes (its SHA-256)")?;
        let (Some(tasks), Some(variables)) = (
            json["tasks"].as_array().filter(|t| !t.is_empty()),
            json["variables"].as_array(),
        ) else {
            return Err("lists no tasks or variables".into());
        };
        if variables.len() as u64 > MAX_VARS {
            return Err("lists too many variables".into());
        }
        let mut out = Self {
            module,
            tasks: tasks.iter().map(task).collect::<Result<_, _>>()?,
            vars: Vec::new(),
            arrays: Vec::new(),
            folded: HashMap::new(),
            columns: HashMap::new(),
        };
        out.variables(variables)?;
        for t in &out.tasks {
            let Some(trigger) = &t.trigger else { continue };
            let found = out.folded.get(&fold(trigger)).map(|&i| &out.vars[i]);
            if !found.is_some_and(|v| v.var.scalar == Scalar::Bool) {
                return Err(format!(
                    "has a task whose trigger is no BOOL it lists ({}, {trigger})",
                    t.name
                ));
            }
        }
        Ok(out)
    }

    fn variables(&mut self, rows: &[Value]) -> Result<(), String> {
        let mut names = HashSet::new();
        let mut take = |name: &str| {
            if names.insert(fold(name)) {
                Ok(())
            } else {
                Err(format!("has two variables called {name}"))
            }
        };
        let (mut listed, mut shown, mut elements) = (0u64, 0u64, 0u64);
        for (index, v) in rows.iter().enumerate() {
            let (Some(name), Some(kind), Some(at)) = (
                v["name"].as_str().filter(|s| !s.is_empty()),
                v["type"].as_str(),
                whole(&v["at"]),
            ) else {
                return Err("has a variable that cannot be read".into());
            };
            let Some((scalar, stored)) = scalar(kind) else {
                return Err(format!(
                    "has a variable of a type the interface does not have ({name}, {kind})"
                ));
            };
            take(name)?;
            let bad = |what: &str| Err(format!("{what} ({name})"));
            let address = match &v["address"] {
                Value::Null => None,
                Value::String(s) if ["%I", "%Q", "%M"].iter().any(|p| s.starts_with(p)) => {
                    Some(s.clone())
                }
                _ => return bad("has an address that cannot be read"),
            };
            if let Some(address) = &address {
                take(address)?;
            }
            let dir = match &v["dir"] {
                Value::Null => None,
                Value::String(s) if s == "in" => Some(false),
                Value::String(s) if s == "out" => Some(true),
                _ => return bad("has a direction that is not \"in\" or \"out\""),
            };
            let bit = match &v["bit"] {
                Value::Null => None,
                n => match whole(n) {
                    Some(n @ 0..=7) if scalar == Scalar::Bool => Some(n as u8),
                    _ => return bad("has a bit that cannot be read"),
                },
            };
            let string = matches!(scalar, Scalar::Ustring | Scalar::Wstring);
            let length = match whole(&v["length"]) {
                _ if !string => 0,
                Some(n) if (1..=MAX_TEXT).contains(&n) => n as u16,
                _ => {
                    return bad(&format!(
                        "does not say how long a text is, from 1 to {MAX_TEXT}"
                    ));
                }
            };
            let form = match (&v["form"], string) {
                (Value::Null, true) => Form::Length,
                (Value::Null, false) => Form::None,
                (Value::String(s), false) if s.is_empty() => Form::None,
                (Value::String(s), true) if s == "length" => Form::Length,
                (Value::String(s), true) if s == "zero" => Form::Zero,
                (Value::String(s), true) if s == "after" => Form::After,
                _ => return bad("has a text form that cannot be read"),
            };
            let timed = matches!(
                scalar,
                Scalar::Time | Scalar::Date | Scalar::Tod | Scalar::Dt
            );
            let time = match (&v["unit"], timed) {
                (Value::Null, false) => None,
                (Value::String(s), false) if s.is_empty() => None,
                (Value::Null, true) => Some((1., 1e6)),
                (Value::String(s), true) => match s.as_str() {
                    "ns" => Some((1., 1e6)),
                    "us" => Some((1., 1e3)),
                    "ms" => Some((1., 1.)),
                    "s" => Some((1e3, 1.)),
                    "d" => Some((864e5, 1.)),
                    _ => return bad("has a unit that cannot be read"),
                },
                _ => return bad("has a unit that cannot be read"),
            };
            let size = match v.get("size") {
                None => stored,
                Some(n) => match whole(n) {
                    Some(n @ (4 | 8)) if timed => n as u32,
                    _ => return bad("has a size that cannot be read"),
                },
            };
            let (hold, hold_bits) = match v.get("hold") {
                None => (true, true),
                Some(Value::Bool(on)) => (*on, true),
                Some(Value::String(s)) if s == "whole" => (true, false),
                _ => return bad("has a hold that cannot be read"),
            };
            // An address past any memory is refused with the others outside it.
            let var = Var {
                scalar,
                at: u32::try_from(at).unwrap_or(u32::MAX),
                bit,
                constant: v["constant"] == true,
                length,
                form,
                time,
                size,
                index: index as u32,
                element: 0,
                word_bit: -1,
                hold,
                hold_bits,
                dir,
            };
            let dims = v.get("dims");
            let inside = name.matches("[]").count();
            if inside > usize::from(dims.is_some()) {
                return bad("has a name that cannot be read");
            }
            let Some(dims) = dims else {
                self.list(name.to_owned(), address, var);
                continue;
            };
            let Some((bounds, count)) = bounds(dims) else {
                return bad("has an array whose bounds cannot be read");
            };
            let mut stride = u64::from(var.bytes().next_multiple_of(var.align()));
            let mut shape = Vec::with_capacity(bounds.len());
            for (&(lo, hi), row) in bounds.iter().zip(dims.as_array().unwrap()).rev() {
                if let Some(given) = row.get("stride") {
                    stride = match whole(given) {
                        Some(s)
                            if s > 0
                                && s <= MAX_MODULE_BYTES
                                && s.is_multiple_of(var.align().into()) =>
                        {
                            s
                        }
                        _ => return bad("has elements whose distance cannot be"),
                    };
                }
                let dim = Dim { lo, hi, stride };
                stride = stride.saturating_mul(dim.count());
                shape.push(dim);
            }
            shape.reverse();
            if bit.is_some() || address.is_some() {
                return bad("gives an array a bit or an address");
            }
            elements += count;
            if elements > MAX_VARS {
                return Err("lists too many variables".into());
            }
            let bytes = count * u64::from(var.room().0);
            if shown + bytes > MAX_SHOWN_BYTES || (inside > 0 && listed + count > MAX_LISTED) {
                continue;
            }
            shown += bytes;
            let array = Array {
                name: name.to_owned(),
                var,
                dims: shape,
                count,
            };
            if inside == 0 && (count > WATCH_ARRAY_MAX || listed + count > MAX_LISTED) {
                self.columns.insert(fold(name), self.arrays.len());
                self.arrays.push(array);
                continue;
            }
            listed += count;
            for (name, var) in array.elements() {
                take(&name)?;
                self.list(name, None, var);
            }
        }
        Ok(())
    }

    fn list(&mut self, name: String, address: Option<String>, var: Var) {
        let index = self.vars.len();
        self.folded.insert(fold(&name), index);
        if let Some(address) = &address {
            self.folded.insert(fold(address), index);
        }
        self.vars.push(Named { name, address, var });
    }

    /// Whether every variable is inside the memory the module asks for.
    pub fn check_memory(&self, bytes: u64) -> Result<(), String> {
        let last = |a: &Array| {
            a.dims.iter().fold(0u64, |n, d| {
                n.saturating_add(((d.hi - d.lo) as u64).saturating_mul(d.stride))
            })
        };
        let vars = self.vars.iter().map(|v| (&v.name, &v.var, 0));
        for (name, var, past) in vars.chain(self.arrays.iter().map(|a| (&a.name, &a.var, last(a))))
        {
            let end = u64::from(var.at)
                .saturating_add(past)
                .saturating_add(var.bytes().into());
            if end > bytes || !var.at.is_multiple_of(var.align()) {
                return Err(format!(
                    "the manifest puts {name} outside the module's memory, or where its type cannot be"
                ));
            }
        }
        Ok(())
    }

    /// The program instances its tasks run.
    pub fn instances(&self) -> impl Iterator<Item = &str> {
        self.tasks
            .iter()
            .flat_map(|t| &t.programs)
            .map(String::as_str)
    }

    /// The variable, array element or bit of a word that a name reaches.
    pub fn find(&self, name: &str) -> Option<Var> {
        self.word(name).or_else(|| {
            let (word, bit) = name.rsplit_once('.')?;
            if word.is_empty()
                || word.starts_with('%')
                || !(1..=2).contains(&bit.len())
                || !bit.bytes().all(|b| b.is_ascii_digit())
            {
                return None;
            }
            let bit: u32 = bit.parse().ok()?;
            let word = self.word(word)?;
            (word.is_word() && bit < word.size * 8).then(|| Var {
                scalar: Scalar::Bool,
                at: word.at + bit / 8,
                bit: Some((bit % 8) as u8),
                dir: None,
                word_bit: bit as i32,
                hold: word.hold && word.hold_bits,
                ..word
            })
        })
    }

    fn word(&self, name: &str) -> Option<Var> {
        self.folded
            .get(&fold(name))
            .map(|&i| self.vars[i].var)
            .or_else(|| self.element(name))
    }

    fn element(&self, name: &str) -> Option<Var> {
        let (root, index) = name.strip_suffix(']')?.rsplit_once('[')?;
        let array = &self.arrays[*self.columns.get(&fold(root))?];
        let index: Vec<_> = index.split(',').collect();
        if index.len() != array.dims.len() {
            return None;
        }
        let (mut at, mut element) = (u64::from(array.var.at), 0);
        for (text, d) in index.into_iter().zip(&array.dims) {
            let digits = text.strip_prefix('-').unwrap_or(text);
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let n = text.parse().ok().filter(|n| (d.lo..=d.hi).contains(n))?;
            at += (n - d.lo) as u64 * d.stride;
            element = element * d.count() + (n - d.lo) as u64;
        }
        Some(Var {
            at: at as u32,
            element: element as u32,
            ..array.var
        })
    }
}

impl Array {
    /// Every element, the last index moving fastest.
    pub fn elements(&self) -> impl Iterator<Item = (String, Var)> + '_ {
        (0..self.count).map(|n| {
            let mut index = vec![0; self.dims.len()];
            let (mut left, mut at) = (n, u64::from(self.var.at));
            for (k, d) in self.dims.iter().enumerate().rev() {
                let i = left % d.count();
                left /= d.count();
                index[k] = d.lo + i as i64;
                at = at.saturating_add(i.saturating_mul(d.stride));
            }
            let index: Vec<_> = index.iter().map(i64::to_string).collect();
            let index = format!("[{}]", index.join(","));
            let name = if self.name.contains("[]") {
                self.name.replacen("[]", &index, 1)
            } else {
                format!("{}{index}", self.name)
            };
            let var = Var {
                at: u32::try_from(at).unwrap_or(u32::MAX),
                element: n as u32,
                ..self.var
            };
            (name, var)
        })
    }
}

fn bounds(dims: &Value) -> Option<(Vec<(i64, i64)>, u64)> {
    let rows = dims.as_array().filter(|d| (1..=8).contains(&d.len()))?;
    let mut count = 1u64;
    let mut out = Vec::with_capacity(rows.len());
    for d in rows {
        let (lo, hi) = (safe(&d["lo"])?, safe(&d["hi"])?);
        if hi < lo {
            return None;
        }
        count = count
            .checked_mul((hi - lo) as u64 + 1)
            .filter(|n| *n <= MAX_VARS)?;
        out.push((lo, hi));
    }
    Some((out, count))
}

fn task(t: &Value) -> Result<Task, String> {
    let name = t["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("has a task that cannot be read")?;
    let bad = |what: &str| Err(format!("{what} ({name})"));
    let kind = match &t["kind"] {
        Value::Null => "periodic",
        Value::String(s) if s == "periodic" => "periodic",
        Value::String(s) if s == "event" => "event",
        Value::String(s) if s == "step" => "step",
        other => {
            let other = other
                .as_str()
                .map_or_else(|| other.to_string(), str::to_owned);
            return Err(format!(
                "has a task of a kind the interface does not have ({name}, \"{other}\")"
            ));
        }
    };
    let trigger = match (t.get("trigger"), kind == "event") {
        (Some(Value::String(s)), true) => Some(s.clone()),
        (None, false) => None,
        _ => return bad("has a task whose trigger cannot be read"),
    };
    let interval = whole(&t["intervalNs"]).filter(|&n| n > 0);
    if kind == "periodic" && interval.is_none() {
        return bad("has a task with no interval");
    }
    let programs = match &t["programs"] {
        Value::Null => Vec::new(),
        Value::Array(rows) => {
            let names: Option<Vec<_>> = rows
                .iter()
                .map(|p| {
                    p.as_str()
                        .filter(|p| !p.is_empty() && !p.contains('.'))
                        .map(str::to_owned)
                })
                .collect();
            match names {
                Some(names) => names,
                None => return bad("has a task whose programs cannot be read"),
            }
        }
        _ => return bad("has a task whose programs cannot be read"),
    };
    Ok(Task {
        name: name.to_owned(),
        kind,
        period: if kind == "periodic" {
            interval.unwrap() as f64 / 1e9
        } else {
            0.
        },
        priority: whole(&t["priority"]).unwrap_or(0) as f64,
        programs,
        trigger,
    })
}
