//! Assign a stable nonzero identity to every addressable declaration.
//! A dynamic place carries the guards for its possible destinations.
//! No source value is interpreted as a byte offset into the arena.
use super::*;

#[derive(Clone)]
pub(super) struct Place {
    pub readonly: bool,
    pub ty: String,
    pub targets: Vec<(String, usize)>,
}
#[derive(Clone)]
pub(super) enum Value {
    Enumerator(String),
    Place(Place),
    Scalar(String),
    Setter {
        receiver: Place,
        name: String,
        parent: Option<String>,
    },
    Handle {
        ty: String,
        code: String,
        borrowed: bool,
    },
    Null,
    Void,
}
pub(super) struct Cell {
    pub pulse: Option<(usize, usize)>,
    pub ty: String,
    text: String,
    children: Vec<(String, usize)>,
    pub temporary: bool,
    pub borrowed: bool,
    pub addressable: bool,
    output: bool,
    pub mode: Mode,
}
pub(super) fn guard(a: &str, b: &str) -> String {
    if a.is_empty() {
        b.to_owned()
    } else if b.is_empty() {
        a.to_owned()
    } else {
        format!("({a}) AND ({b})")
    }
}
impl Context<'_> {
    pub fn place(&self, id: usize) -> Place {
        Place {
            readonly: false,
            ty: self.cells[id].ty.clone(),
            targets: vec![(String::new(), id)],
        }
    }
    pub fn child(&self, place: &Place, field: &str) -> Option<Place> {
        let mut targets = Vec::new();
        for (test, id) in &place.targets {
            let (_, child) = self.cells[*id]
                .children
                .iter()
                .find(|(key, _)| key == field)?;
            targets.push((test.clone(), *child));
        }
        Some(Place {
            readonly: place.readonly,
            ty: self.cells[targets.first()?.1].ty.clone(),
            targets,
        })
    }
    pub fn children(&self, id: usize) -> Vec<(String, usize)> {
        self.cells[id].children.clone()
    }
    pub fn begin(&mut self, test: &str) {
        if !test.is_empty() {
            self.body.push_str(&format!("IF {test} THEN\n"));
        }
    }
    pub fn end(&mut self, test: &str) {
        if !test.is_empty() {
            self.body.push_str("END_IF;\n");
        }
    }
    pub fn scratch(&mut self, ty: &str) -> Option<String> {
        self.counter += 1;
        let name = format!("OIP_FN_TMP_{}", self.counter);
        self.declarations
            .push_str(&format!("VAR {name}:{ty}; END_VAR\n"));
        self.limit()?;
        Some(name)
    }
    pub fn allocate(
        &mut self,
        ty: &str,
        name: Option<String>,
        field: Option<&FieldDef>,
        temporary: bool,
        depth: usize,
    ) -> Option<usize> {
        let id = self.cells.len();
        if id >= 2048 || depth >= 14 || ty.len() > 256 {
            return None;
        }
        self.limit()?;
        let mut cell = Cell {
            pulse: None,
            ty: ty.to_owned(),
            text: String::new(),
            children: vec![],
            temporary,
            borrowed: false,
            addressable: !temporary,
            output: false,
            mode: field.map_or(Local, |f| f.mode),
        };
        let init = field.and_then(|f| f.init.as_deref());
        let handle = self.handle(ty);
        let scalar = self.p.scalar(ty);
        let enumeration = self.p.enums.get(ty);
        if enumeration.is_some() && init.is_some() {
            return None;
        }
        if scalar || handle || enumeration.is_some() {
            let declared = if handle {
                "DINT"
            } else if enumeration.is_some() {
                "INT"
            } else {
                ty
            };
            let visible = name.is_some() && !handle;
            let text = if visible {
                let path = name?;
                if let Some((spelling, _)) = enumeration {
                    let alias = format!("OIP_ENUM_{}", self.names.len());
                    self.names.push(format!("{path}:{spelling}:0"));
                    alias
                } else if path.contains(['.', '[']) {
                    let alias = format!("OIP_DATA_{}", self.names.len());
                    self.names.push(path);
                    alias
                } else {
                    path
                }
            } else {
                format!("OIP_FN_CELL_{id}")
            };
            let section = if depth == 0 && visible && !temporary {
                match cell.mode {
                    Input => "VAR_INPUT",
                    Output => "VAR_OUTPUT",
                    _ => "VAR",
                }
            } else {
                "VAR"
            };
            let retain = if !handle && !temporary && field.is_some_and(|f| f.retain) {
                " RETAIN"
            } else {
                ""
            };
            self.declarations
                .push_str(&format!("{section}{retain} {text}:{declared}"));
            if temporary {
                let default = match ty {
                    "BOOL" => "FALSE",
                    "REAL" | "LREAL" => "0.0",
                    "TIME" => "T#0ms",
                    _ if ty.starts_with("STRING") => "''",
                    _ if ty.starts_with("WSTRING") => "\"\"",
                    _ if ty.starts_with("USTRING") => "USTRING#''",
                    _ => "0",
                };
                self.body
                    .push_str(&format!("{text}:={};\n", init.unwrap_or(default)));
            } else if let Some(value) = init {
                if handle {
                    return None;
                }
                self.declarations.push_str(&format!(":={value}"));
            } else if enumeration.is_some() {
                self.declarations.push_str(":=0");
            }
            self.declarations.push_str("; END_VAR\n");
            cell.text = text;
            self.cells.push(cell);
            return Some(id);
        }
        self.cells.push(cell);
        if let Some((lo, hi, item)) = self.p.arrays.get(ty).cloned() {
            let values = if let Some(list) = init {
                list.strip_prefix('[')?
                    .strip_suffix(']')?
                    .split(',')
                    .collect::<Vec<_>>()
            } else {
                vec![]
            };
            if values.len() > (i32::from(hi) - i32::from(lo) + 1) as usize {
                return None;
            }
            for (k, n) in (lo..=hi).enumerate() {
                let init = values.get(k).map(|v| FieldDef {
                    name: 0,
                    mode: Local,
                    ty: item.clone(),
                    init: Some(v.to_string()),
                    retain: false,
                });
                let path = name.as_ref().map(|s| format!("{s}[{n}]"));
                let child = self.allocate(&item, path, init.as_ref(), temporary, depth + 1)?;
                self.cells[id].children.push((n.to_string(), child));
            }
        } else {
            if init.is_some() {
                return None;
            }
            let object = self.p.objects.get(ty);
            let record = self.p.records.get(ty);
            if object.is_some_and(|b| b.abstracted) || temporary && object.is_some() {
                if temporary && object.is_some() {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        "cannot bind a temporary instance".into()
                    });
                }
                return None;
            }
            let fields = object.map(|b| &b.fields).or(record)?.clone();
            let mut keys = HashSet::new();
            for f in fields {
                if f.mode == InOut {
                    continue;
                }
                let key = self.d.key(f.name);
                if !keys.insert(key) {
                    return None;
                }
                let path = name
                    .as_ref()
                    .map(|s| format!("{s}.{}", self.d.text[f.name]));
                let start = self.names.len();
                let child = self.allocate(&f.ty, path, Some(&f), temporary, depth + 1)?;
                self.cells[child].output = object.is_some() && f.mode == Output;
                if self.p.edges.contains_key(&f.name) {
                    let state = |suffix: &str| {
                        name.as_ref()
                            .map(|s| format!("{s}.{}#{suffix}", self.d.text[f.name]))
                    };
                    let edge = self.allocate("BOOL", state("edge"), None, false, depth + 1)?;
                    let was = self.allocate("BOOL", state("was"), None, false, depth + 1)?;
                    self.cells[child].pulse = Some((edge, was));
                }
                // A flattened block keeps all its cells in deep memory, but
                // only a direct scalar output is listed in the watch table.
                if object.is_some() {
                    let mode = match f.mode {
                        Output if depth == 0 && self.p.scalar(&f.ty) => "out",
                        Input if self.p.scalar(&f.ty) => "in",
                        _ => "local",
                    };
                    for path in &mut self.names[start..] {
                        if !path.contains(":!") {
                            path.push_str(&format!(":!{ty}:{mode}"));
                        }
                    }
                }
                self.cells[id].children.push((key.to_owned(), child));
            }
        }
        Some(id)
    }

    pub fn pulse(&self, mut p: Place) -> Place {
        for (_, id) in &mut p.targets {
            if let Some((edge, _)) = self.cells[*id].pulse {
                *id = edge;
                p.readonly = true;
            }
        }
        p
    }

    pub fn read(&mut self, p: &Place) -> Option<String> {
        if let [(guard, id)] = p.targets.as_slice()
            && guard.is_empty()
        {
            let text = &self.cells[*id].text;
            return (!text.is_empty()).then(|| text.clone());
        }
        let ty = if self.handle(&p.ty) {
            "DINT"
        } else if self.p.enums.contains_key(&p.ty) {
            "INT"
        } else {
            &p.ty
        };
        let value = self.scratch(ty)?;
        for (test, id) in &p.targets {
            let from = &self.cells[*id].text;
            if from.is_empty() {
                return None;
            }
            self.body
                .push_str(&format!("IF {test} THEN {value}:={from}; END_IF;\n"));
            self.limit()?;
        }
        Some(value)
    }
    pub fn handle(&self, ty: &str) -> bool {
        ty.starts_with('^') || self.p.interface(ty)
    }
    pub fn scalar(&mut self, v: Value) -> Option<String> {
        match v {
            Value::Place(p) if self.p.scalar(&p.ty) => self.read(&p),
            Value::Scalar(s) => Some(s),
            _ => None,
        }
    }
    pub fn address(&mut self, p: &Place) -> Option<(String, bool)> {
        if p.readonly {
            crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                "cannot take REF() of a CONSTANT or read-only value".into()
            });
            return None;
        }
        let mut borrowed = false;
        let mut result = None;
        for (test, id) in &p.targets {
            if self.cells[*id].output {
                return None;
            }
            self.cells[*id].addressable = true;
            borrowed |= self.cells[*id].temporary;
            if test.is_empty() {
                return Some(((id + 1).to_string(), borrowed));
            }
            if result.is_none() {
                result = Some(self.scratch("DINT")?);
            }
            self.body.push_str(&format!(
                "IF {test} THEN {}:={}; END_IF;\n",
                result.as_ref()?,
                id + 1
            ));
        }
        Some((result?, borrowed))
    }
    pub fn handle_value(&mut self, v: &Value, to: &str) -> Option<(String, bool)> {
        match v {
            Value::Null => Some(("0".into(), false)),
            Value::Scalar(s) if s == "0" && self.p.interface(to) => Some(("0".into(), false)),
            Value::Handle { ty, code, borrowed } if ty == to => Some((code.clone(), *borrowed)),
            Value::Handle { ty, code, borrowed }
                if ty.starts_with('^')
                    && to.starts_with('^')
                    && !self.p.interface(&to[1..])
                    && self.p.subtype(&ty[1..], &to[1..]) =>
            {
                Some((code.clone(), *borrowed))
            }
            Value::Place(p) if self.p.subtype(&p.ty, to) => {
                if self.handle(&p.ty) {
                    let short = p.targets.iter().any(|(_, id)| self.cells[*id].borrowed);
                    Some((self.read(p)?, short))
                } else if self.p.interface(to) {
                    self.address(p)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    pub fn indirect(&mut self, p: &Place, interface: bool) -> Option<Place> {
        let target = if interface {
            p.ty.clone()
        } else {
            p.ty.strip_prefix('^')?.to_owned()
        };
        let source = self.read(p)?;
        let slot = self.scratch("DINT")?;
        let fault = if interface { "INTERFACE" } else { "REF" };
        self.body.push_str(&format!(
            "{slot}:={source}; IF {slot}=0 THEN OIP_FN_NULL_{fault}(); END_IF;\n"
        ));
        let mut targets = Vec::new();
        for (id, c) in self.cells.iter().enumerate() {
            if !c.addressable
                || (interface && self.p.interface(&c.ty))
                || (!interface && self.p.interface(&target) && c.ty != target)
                || !self.p.subtype(&c.ty, &target)
            {
                continue;
            }
            targets.push((format!("{slot}={}", id + 1), id));
        }
        if targets.is_empty() && !interface && self.p.scalar(&target) {
            // A NULL-only pointer still needs a typed, unreachable lvalue.
            let dummy = self.allocate(&target, None, None, true, 0)?;
            targets.push(("FALSE".into(), dummy));
        }
        if targets.len() > 64 {
            return None;
        }
        Some(Place {
            readonly: false,
            ty: target,
            targets,
        })
    }

    pub fn write(&mut self, p: &Place, value: Value) -> Option<()> {
        if p.readonly {
            return None;
        }
        self.limit()?;
        let (code, borrowed) = if self.handle(&p.ty) {
            let Some(val) = self.handle_value(&value, &p.ty) else {
                crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                    "reference does not refer to exactly the expected type".into()
                });
                return None;
            };
            val
        } else if let Some((_, members)) = self.p.enums.get(&p.ty) {
            let code = match value {
                Value::Enumerator(key) => members.get(&key)?.to_string(),
                Value::Place(source) if source.ty == p.ty => self.read(&source)?,
                _ => return None,
            };
            (code, false)
        } else if self.p.scalar(&p.ty) {
            (self.scalar(value)?, false)
        } else {
            let Value::Place(ref other) = value else {
                return None;
            };
            if other.ty != p.ty || self.p.objects.contains_key(&p.ty) {
                return None;
            }
            for (key, _) in self.children(p.targets.first()?.1) {
                let field = self.child(p, &key)?;
                let source = self.child(other, &key)?;
                self.write(&field, Value::Place(source))?;
            }
            return Some(());
        };
        for (test, id) in &p.targets {
            if borrowed {
                // A frame-local reference may only be saved in another
                // local. A formal can escape even if this call omits it.
                if !self.cells[*id].temporary || self.cells[*id].mode != Local {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        "cannot bind a temporary instance to persistent storage".into()
                    });
                    return None;
                }
                self.cells[*id].borrowed = true;
            }
            self.begin(test);
            self.body
                .push_str(&format!("{}:={code};\n", self.cells[*id].text));
            self.end(test);
            self.limit()?;
        }
        Some(())
    }
}
