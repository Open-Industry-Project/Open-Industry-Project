//! Group complete parser records into a compilation unit. A missing record
//! needs the general parser, which also owns recovery for invalid syntax.
use crate::check::literals::integer_fits;
use crate::lexer::{EOF, IDENT, KW, NUM, OP, STRIDE, eq_ascii};
use crate::parser::{DECL, FLAGS, Kind, SHIFT, STMT};
use crate::rules::Scalar;
use crate::source_build::word;

pub(crate) struct Unit {
    pub globals: Vec<Var>,
    pub blocks: Vec<Pou>,
    pub main: Pou,
    pub others: Vec<Pou>,
    pub config: Option<Config>,
}

pub(crate) struct Config {
    pub name: usize,
    pub resources: Vec<(usize, usize)>,
    pub tasks: Vec<Task>,
    pub instances: Vec<Instance>,
}

pub(crate) struct Instance {
    pub name: usize,
    pub retain: bool,
    pub ty: Option<usize>,
    pub program: usize,
    pub task: Option<usize>,
    pub task_ref: Option<usize>,
    pub resource: Option<usize>,
    pub connections: Vec<Connection>,
    pub blocks: Vec<(usize, usize, usize)>,
}

pub(crate) struct Connection {
    pub pin: usize,
    pub output: bool,
    pub alias: Option<(Scalar, u16)>,
    pub value: Endpoint,
}

pub(crate) enum Endpoint {
    Path(usize, Option<usize>),
    Literal(f64),
}

pub(crate) struct Task {
    pub name: usize,
    pub interval_ms: f64,
    pub priority: u32,
    pub resource: Option<usize>,
    pub trigger: Option<Endpoint>,
}

#[derive(Default)]
pub(crate) struct Pou {
    pub name: Option<usize>,
    pub vars: Vec<Var>,
    pub body: Vec<usize>,
}

pub(crate) struct Var {
    pub members: Option<usize>,
    pub capacity: u16,
    pub text: Option<std::sync::Arc<[u16]>>,
    pub name: usize,
    pub ty: Ty,
    pub section: u8,
    pub retain: Option<bool>,
    pub init: Option<f64>,
    pub wide: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) enum Ty {
    Scalar(Scalar),
    Block(usize),
}

pub(crate) const LOCAL: u8 = 0;
const INPUT: u8 = 1;
const OUTPUT: u8 = 2;
pub(crate) const GLOBAL: u8 = 3;
// Top-level tags beside a configuration live with globals, while their
// original section determines which ports the editor can bind.
pub(crate) const TAG: u8 = 4;
pub(crate) const EXTERNAL: u8 = 7;
pub(crate) const INOUT: u8 = 8;
pub(crate) const PROGRAM_ALIAS: u8 = 9;
pub(crate) const TEMP: u8 = 10;

struct Reader<'a> {
    source: &'a [u16],
    tokens: &'a [u32],
    tree: &'a [u32],
    at: usize,
}

pub(crate) fn parse(source: &[u16], tokens: &[u32], tree: &[u32]) -> Option<Unit> {
    // Lexical errors have no EOF. Pragmas follow EOF and may carry metadata.
    let (rows, tail) = tokens.as_chunks::<STRIDE>();
    if !tail.is_empty() || rows.last()?[0] != EOF {
        return None;
    }
    // An explicit user block shadows the corresponding motion library name.
    let mut local_blocks = None;
    for (i, &[kind, from, to, ..]) in rows.iter().enumerate() {
        if kind == IDENT && to - from >= 6 {
            let name = &source[from as usize..to as usize];
            if eq_ascii(&name[..3], b"MC_") || eq_ascii(&name[..5], b"AXIS_") {
                let defined = local_blocks.get_or_insert_with(|| {
                    rows.windows(2)
                        .enumerate()
                        .filter_map(|(at, pair)| {
                            let &[_, start, end, ..] = &pair[0];
                            (pair[0][0] == KW
                                && eq_ascii(
                                    &source[start as usize..end as usize],
                                    b"FUNCTION_BLOCK",
                                ))
                            .then(|| word(source, tokens, at + 1))
                            .flatten()
                        })
                        .collect::<std::collections::HashSet<_>>()
                });
                if !defined.contains(&word(source, tokens, i)?) {
                    return None;
                }
            }
        }
    }
    let mut r = Reader {
        source,
        tokens,
        tree,
        at: 0,
    };
    let mut globals = Vec::new();
    let mut blocks = Vec::new();
    let mut main = None;
    let mut others = Vec::new();
    loop {
        if r.take(KW, b"VAR_GLOBAL") {
            r.section(GLOBAL, &mut globals)?;
        } else if r.take(KW, b"FUNCTION_BLOCK") {
            // A modifier followed by another name belongs to the class grammar.
            let key = word(source, tokens, r.at)?;
            if r.kind(r.at + 1) == IDENT
                && matches!(
                    key.as_str(),
                    "PUBLIC"
                        | "PRIVATE"
                        | "PROTECTED"
                        | "INTERNAL"
                        | "ABSTRACT"
                        | "FINAL"
                        | "OVERRIDE"
                )
            {
                return None;
            }
            let name = r.name()?;
            blocks.push(r.pou(Some(name), KW, b"END_FUNCTION_BLOCK")?);
        } else if r.kind(r.at + 1) == IDENT && r.take(IDENT, b"PROGRAM") {
            if standard_block(&word(source, tokens, r.at)?) {
                return None;
            }
            let name = r.name()?;
            let pou = r.pou(Some(name), IDENT, b"END_PROGRAM")?;
            if main.is_some() {
                others.push(pou);
            } else {
                main = Some(pou);
            }
        } else {
            break;
        }
    }
    let (main, config) = match main {
        Some(pou) => {
            let first_tag = globals.len();
            while let Some(section) = r.storage_section() {
                r.section(TAG + section, &mut globals)?;
            }
            let mut top = Pou::default();
            while r.tree.get(r.at).is_some_and(|key| key & FLAGS == STMT) {
                top.body.push(r.at);
                r.record(STMT)?;
            }
            if !top.body.is_empty() {
                others.push(top);
            }
            let config = if r.take(IDENT, b"CONFIGURATION") {
                let tags = globals.split_off(first_tag);
                let name = r.name()?;
                while r.take(KW, b"VAR_GLOBAL") {
                    r.section(GLOBAL, &mut globals)?;
                }
                globals.extend(tags);
                Some(r.configuration(name, &pou, &mut others, &mut globals)?)
            } else {
                None
            };
            if r.kind(r.at) != EOF
                || (config.is_none() && (first_tag != globals.len() || !others.is_empty()))
            {
                return None;
            }
            (pou, config)
        }
        None if rows.windows(2).any(|p| {
            p[0][0] == IDENT
                && p[1][0] == IDENT
                && eq_ascii(
                    &source[p[0][1] as usize..p[0][2] as usize],
                    b"CONFIGURATION",
                )
        }) =>
        {
            let mut tags = Vec::new();
            while let Some(section) = r.storage_section() {
                r.section(TAG + section, &mut tags)?;
            }
            let mut top = Pou::default();
            while r.tree.get(r.at).is_some_and(|key| key & FLAGS == STMT) {
                top.body.push(r.at);
                r.record(STMT)?;
            }
            r.require(IDENT, b"CONFIGURATION")?;
            let name = r.name()?;
            while r.take(KW, b"VAR_GLOBAL") {
                r.section(GLOBAL, &mut globals)?;
            }
            globals.extend(tags);
            let config = r.configuration(name, &top, &mut others, &mut globals)?;
            if r.kind(r.at) != EOF {
                return None;
            }
            (top, Some(config))
        }
        None => (r.pou(None, EOF, b"")?, None),
    };
    Some(Unit {
        globals,
        blocks,
        main,
        others,
        config,
    })
}

impl<'a> Reader<'a> {
    fn kind(&self, at: usize) -> u32 {
        self.tokens.get(at * STRIDE).copied().unwrap_or(EOF)
    }

    fn take(&mut self, kind: u32, text: &[u8]) -> bool {
        let Some(row) = self.tokens.as_chunks::<STRIDE>().0.get(self.at) else {
            return false;
        };
        if row[0] != kind || !eq_ascii(&self.source[row[1] as usize..row[2] as usize], text) {
            return false;
        }
        self.at += 1;
        true
    }

    fn name(&mut self) -> Option<usize> {
        let at = self.at;
        if self.kind(at) != IDENT {
            return None;
        }
        self.at += 1;
        Some(at)
    }

    fn require(&mut self, kind: u32, text: &[u8]) -> Option<()> {
        self.take(kind, text).then_some(())
    }

    // Program types are shared. Instance names and storage belong to one
    // resource, and task membership is resolved before any code is emitted.
    fn configuration(
        &mut self,
        name: usize,
        first: &Pou,
        others: &mut Vec<Pou>,
        globals: &mut Vec<Var>,
    ) -> Option<Config> {
        use std::collections::{HashMap, HashSet};
        let (source, tokens) = (self.source, self.tokens);
        let key = |i| word(source, tokens, i);
        let mut types = HashMap::new();
        let mut anonymous = None;
        for (i, program) in std::iter::once(first).chain(others.iter()).enumerate() {
            if let Some(at) = program.name {
                if types.insert(key(at)?, i).is_some() {
                    return None;
                }
            } else {
                anonymous = Some(i);
            }
        }
        let mut synthetic_used = anonymous.is_some();
        let spelling = |i: usize| {
            let r = tokens.as_chunks::<STRIDE>().0.get(i);
            r.map(|&[_, s, e, _, _]| String::from_utf16_lossy(&source[s as usize..e as usize]))
                .unwrap_or_default()
        };
        let mut resources = Vec::new();
        let mut tasks = Vec::new();
        let mut instances = Vec::new();
        let mut used = HashSet::new();
        let mut resource_names = HashSet::new();
        for v in globals.iter() {
            if !used.insert(key(v.name)?) {
                return None;
            }
        }
        loop {
            let resource = if self.take(IDENT, b"RESOURCE") {
                let id = self.name()?;
                if !resource_names.insert(key(id)?) {
                    crate::diagnostics::record_tok(tokens, id, true, || {
                        format!("duplicate resource '{}'", spelling(id))
                    });
                    return None;
                }
                self.require(IDENT, b"ON")?;
                let on = self.name()?;
                resources.push((id, on));
                while self.take(KW, b"VAR_GLOBAL") {
                    let start = globals.len();
                    self.section(GLOBAL, globals)?;
                    for v in &globals[start..] {
                        if !used.insert(key(v.name)?) {
                            return None;
                        }
                    }
                }
                Some(resources.len() - 1)
            } else if resources.is_empty() {
                None
            } else {
                break;
            };
            let mut ids = HashMap::new();
            while self.take(IDENT, b"TASK") {
                let task = self.task(resource)?;
                if ids.insert(key(task.name)?, tasks.len()).is_some() {
                    return None;
                }
                tasks.push(task);
            }
            let first_instance = instances.len();
            while self.take(IDENT, b"PROGRAM") {
                let retain = self.retention().unwrap_or(false);
                let instance = self.name()?;
                let instance_name = key(instance)?;
                if matches!(
                    instance_name.as_str(),
                    "RETAIN" | "NON_RETAIN" | "PERSISTENT"
                ) || !used.insert(instance_name)
                {
                    let raw = spelling(instance);
                    crate::diagnostics::record_tok(tokens, instance, true, || {
                        format!("'{raw}' has the name of '{raw}', a VAR_GLOBAL or top-level variable")
                    });
                    return None;
                }
                let (task_ref, task) = if self.take(IDENT, b"WITH") {
                    let at = self.name()?;
                    (Some(at), Some(*ids.get(&key(at)?)?))
                } else {
                    (None, None)
                };
                let (ty, program) = if self.take(OP, b":") {
                    let ty = self.name()?;
                    (Some(ty), *types.get(&key(ty)?)?)
                } else if let Some(idx) = anonymous.take() {
                    (None, idx)
                } else if !synthetic_used {
                    synthetic_used = true;
                    others.push(Pou::default());
                    (None, others.len())
                } else {
                    return None;
                };
                let mut connections = Vec::new();
                let mut blocks = Vec::new();
                if ty.is_some() && self.take(OP, b"(") {
                    let def = if program == 0 {
                        first
                    } else {
                        others.get(program - 1)?
                    };
                    let mut pins = HashSet::new();
                    while !self.take(OP, b")") {
                        let pin = self.name()?;
                        let name = key(pin)?;
                        if !pins.insert(name.clone()) {
                            let with_task = self.take(IDENT, b"WITH");
                            crate::diagnostics::record_tok(self.tokens, pin, true, || {
                                if with_task {
                                    format!("'{name}' already has a task")
                                } else {
                                    format!("'{name}' is connected twice")
                                }
                            });
                            return None;
                        }
                        if self.take(IDENT, b"WITH") {
                            let task_name = self.name()?;
                            let task_key = key(task_name)?;
                            let Some(&task) = ids.get(&task_key) else {
                                let later_task = (self.at..self.tokens.len() / STRIDE)
                                    .any(|idx| key(idx).as_deref() == Some("TASK"));
                                crate::diagnostics::record_tok(self.tokens, task_name, true, || {
                                    if later_task {
                                        "TASK is declared before the PROGRAM instances".into()
                                    } else {
                                        format!("unknown TASK '{task_key}'")
                                    }
                                });
                                return None;
                            };
                            let field = def
                                .vars
                                .iter()
                                .find(|v| key(v.name).as_ref() == Some(&name))?;
                            if field.section != LOCAL || !matches!(field.ty, Ty::Block(_)) {
                                crate::diagnostics::record_tok(self.tokens, pin, true, || {
                                    format!("'{name}' must be a function block")
                                });
                                return None;
                            }
                            blocks.push((pin, task_name, task));
                            if self.take(OP, b",") {
                                continue;
                            }
                            self.require(OP, b")")?;
                            break;
                        }
                        let output = self.take(OP, b"=>");
                        if !output {
                            self.require(OP, b":=")?;
                        }
                        let d = def
                            .vars
                            .iter()
                            .find(|v| key(v.name).as_ref() == Some(&name))?;
                        let alias = if !output && d.section == PROGRAM_ALIAS {
                            let Ty::Scalar(ty) = d.ty else {
                                return None;
                            };
                            Some((ty, d.capacity))
                        } else {
                            None
                        };
                        if alias.is_none() && d.section != if output { OUTPUT } else { INPUT } {
                            crate::diagnostics::record_tok(self.tokens, pin, true, || {
                                if output {
                                    format!("'{name}' is not a VAR_OUTPUT")
                                } else {
                                    format!("'{name}' must be a VAR_INPUT")
                                }
                            });
                            return None;
                        }
                        let value = if output
                            || alias.is_some()
                            || matches!(self.kind(self.at), IDENT | crate::lexer::ADDR)
                        {
                            if let Some(ep) = self.endpoint() {
                                ep
                            } else {
                                crate::diagnostics::record_tok(self.tokens, self.at, true, || {
                                    if alias.is_some() {
                                        "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                                    } else {
                                        "configuration input takes a literal or endpoint".into()
                                    }
                                });
                                return None;
                            }
                        } else {
                            let Ty::Scalar(target) = d.ty else {
                                return None;
                            };
                            let Some(lit) = self.literal(target) else {
                                crate::diagnostics::record_tok(self.tokens, self.at, true, || {
                                    "configuration input takes a literal or endpoint".into()
                                });
                                return None;
                            };
                            Endpoint::Literal(lit)
                        };
                        connections.push(Connection {
                            pin,
                            output,
                            value,
                            alias,
                        });
                        if !self.take(OP, b",") {
                            if !self.take(OP, b")") {
                                crate::diagnostics::record_tok(self.tokens, self.at, true, || {
                                    "configuration input takes a literal or endpoint".into()
                                });
                                return None;
                            }
                            break;
                        }
                    }
                }
                self.require(OP, b";")?;
                instances.push(Instance {
                    name: instance,
                    retain,
                    ty,
                    program,
                    task,
                    task_ref,
                    resource,
                    connections,
                    blocks,
                });
            }
            if instances.len() == first_instance {
                crate::diagnostics::record_tok(tokens, self.at, true, || {
                    "a RESOURCE runs at least one PROGRAM instance".into()
                });
                return None;
            }
            if resource.is_none() {
                break;
            }
            self.require(IDENT, b"END_RESOURCE")?;
            self.take(OP, b";");
        }
        if anonymous.is_some() {
            return None;
        }
        self.require(IDENT, b"END_CONFIGURATION")?;
        self.take(OP, b";");
        Some(Config {
            name,
            resources,
            tasks,
            instances,
        })
    }

    fn endpoint(&mut self) -> Option<Endpoint> {
        if self.kind(self.at) == crate::lexer::ADDR {
            self.at += 1;
            return Some(Endpoint::Path(self.at - 1, None));
        }
        let first = self.name()?;
        let pin = if self.take(OP, b".") {
            Some(self.name()?)
        } else {
            None
        };
        Some(Endpoint::Path(first, pin))
    }

    fn literal(&mut self, target: Scalar) -> Option<f64> {
        if target == Scalar::Bool {
            return if self.take(KW, b"TRUE") {
                Some(1.)
            } else if self.take(KW, b"FALSE") {
                Some(0.)
            } else {
                None
            };
        }
        let neg = self.take(OP, b"-");
        if self.kind(self.at) != NUM {
            return None;
        }
        let token = word(self.source, self.tokens, self.at)?;
        self.at += 1;
        if target == Scalar::Time && !neg {
            return duration(&token);
        }
        let (n, real) = number(&token)?;
        let value = if neg { -n } else { n };
        if target == Scalar::Real {
            return (value as f32)
                .is_finite()
                .then_some(f64::from(value as f32));
        }
        if target == Scalar::Lreal {
            return Some(value);
        }
        (!real && integer_fits(value as i128, target)).then_some(value)
    }

    fn task(&mut self, resource: Option<usize>) -> Option<Task> {
        let (source, tokens) = (self.source, self.tokens);
        let key = |i| word(source, tokens, i);
        let task = self.name()?;
        self.require(OP, b"(")?;
        let trigger = if self.take(IDENT, b"SINGLE") {
            self.require(OP, b":=")?;
            let endpoint = self.endpoint()?;
            self.require(OP, b",")?;
            Some(endpoint)
        } else {
            None
        };
        let ms = if self.take(IDENT, b"INTERVAL") {
            self.require(OP, b":=")?;
            let Some(ms) = duration(&key(self.at)?) else {
                crate::diagnostics::record_tok(tokens, self.at, true, || {
                    "INTERVAL must be a duration literal".into()
                });
                return None;
            };
            if self.kind(self.at) != NUM
                || !ms.is_finite()
                || ms <= 0.0
                || ms > f64::from(u32::MAX)
            {
                crate::diagnostics::record_tok(tokens, self.at, true, || {
                    "INTERVAL must be a positive duration literal".into()
                });
                return None;
            }
            self.at += 1;
            self.require(OP, b",")?;
            ms
        } else {
            trigger.as_ref()?;
            0.
        };
        self.require(IDENT, b"PRIORITY")?;
        self.require(OP, b":=")?;
        if self.kind(self.at) != NUM {
            crate::diagnostics::record_tok(tokens, self.at, true, || {
                "PRIORITY must be a whole number, 0 or more".into()
            });
            return None;
        }
        let Some((priority, false)) = number(&key(self.at)?) else {
            crate::diagnostics::record_tok(tokens, self.at, true, || {
                "PRIORITY must be a whole number, 0 or more".into()
            });
            return None;
        };
        self.at += 1;
        self.require(OP, b")")?;
        self.require(OP, b";")?;
        Some(Task {
            name: task,
            resource,
            trigger,
            interval_ms: ms,
            priority: priority as u32,
        })
    }

    fn storage_section(&mut self) -> Option<u8> {
        if self.take(KW, b"VAR") {
            Some(LOCAL)
        } else if self.take(KW, b"VAR_INPUT") {
            Some(INPUT)
        } else if self.take(KW, b"VAR_OUTPUT") {
            Some(OUTPUT)
        } else {
            None
        }
    }

    fn pou(&mut self, name: Option<usize>, end_kind: u32, end: &[u8]) -> Option<Pou> {
        let mut vars = Vec::new();
        let mut body = Vec::new();
        loop {
            let section = if let Some(section) = self.storage_section() {
                section
            } else if name.is_some() && self.take(KW, b"VAR_TEMP") {
                TEMP
            } else if name.is_some() && self.take(KW, b"VAR_IN_OUT") {
                if end == b"END_FUNCTION_BLOCK" {
                    INOUT
                } else {
                    PROGRAM_ALIAS
                }
            } else if self.take(KW, b"VAR_EXTERNAL") {
                EXTERNAL
            } else {
                break;
            };
            self.section(section, &mut vars)?;
        }
        while !self.take(end_kind, end) {
            if !self.take(OP, b";") {
                body.push(self.at);
                self.record(STMT)?;
            }
        }
        self.take(OP, b";");
        Some(Pou { name, vars, body })
    }

    // The parser stores the next token separately from the relative node ids.
    fn record(&mut self, flag: u32) -> Option<&'a [u32]> {
        let key = *self.tree.get(self.at)?;
        if key & FLAGS != flag {
            return None;
        }
        let root = (key & !FLAGS) as usize;
        let words = self.tree.get(root..)?;
        let next = words[0] as usize;
        if words[2] as usize != self.at || next <= self.at {
            return None;
        }
        self.at = next;
        words.get(..words[3] as usize)
    }

    // RETAIN is also a valid variable name before a colon or comma.
    fn retention(&mut self) -> Option<bool> {
        if !matches!(self.kind(self.at + 1), IDENT | KW) {
            return None;
        }
        // Imported persistent declarations use the warm restart policy.
        if self.take(IDENT, b"RETAIN") || self.take(IDENT, b"PERSISTENT") {
            Some(true)
        } else {
            self.take(IDENT, b"NON_RETAIN").then_some(false)
        }
    }

    fn section(&mut self, section: u8, vars: &mut Vec<Var>) -> Option<()> {
        let retain = self.retention();
        if let Some(keep) = retain {
            while let Some(next) = self.retention() {
                if keep != next {
                    return None;
                }
            }
        }
        if retain.is_some() && matches!(section, EXTERNAL | INOUT | PROGRAM_ALIAS | TEMP) {
            return None;
        }
        while !self.take(KW, b"END_VAR") {
            let first = self.at;
            let record = self.record(DECL)?;
            let id = record[1] as usize;
            let header = record[id];
            if header >> SHIFT != Kind::Declaration as u32 {
                return None;
            }
            let at = first + (header & ((1 << SHIFT) - 1)) as usize;
            let init_id = record[id + 1] as usize;
            if matches!(section, EXTERNAL | INOUT | PROGRAM_ALIAS) && init_id != 0 {
                return None;
            }
            let ty = match self.kind(at) {
                KW => Ty::Scalar(scalar(&word(self.source, self.tokens, at)?)?),
                IDENT => match crate::source_body::calendar::type_name(&word(
                    self.source,
                    self.tokens,
                    at,
                )?) {
                    Some(ty) => Ty::Scalar(ty),
                    None => Ty::Block(at),
                },
                _ => return None,
            };
            let capacity = match ty {
                Ty::Scalar(Scalar::String | Scalar::Wstring | Scalar::Ustring) => {
                    match record[id + 2] {
                        0 => 80,
                        n => u16::try_from(n).ok()?,
                    }
                }
                Ty::Scalar(t) if character(t) && record[id + 2] == 0 && section != EXTERNAL => {
                    if t == Scalar::Uchar { 4 } else { 1 }
                }
                Ty::Scalar(t) if character(t) => return None,
                _ if record[id + 2] == 0 => 0,
                _ => return None,
            };
            let mut text: Option<std::sync::Arc<[u16]>> = if matches!(ty,Ty::Scalar(t) if character(t))
            {
                Some(std::sync::Arc::from([0u16]))
            } else {
                None
            };
            let mut wide = None;
            let mut members = None;
            let init = if init_id == 0 {
                None
            } else if matches!(ty, Ty::Block(_)) {
                if record[init_id] >> SHIFT != Kind::StructInit as u32
                    || !matches!(section, LOCAL | TAG | GLOBAL)
                {
                    crate::diagnostics::record_tok(self.tokens, first, false, || {
                        "function-block instance, which cannot take an initial value".into()
                    });
                    return None;
                }
                members = Some(first);
                None
            } else {
                let Ty::Scalar(target) = ty else { return None };
                if capacity != 0 {
                    let node = record[init_id];
                    if node >> SHIFT != Kind::Atom as u32 {
                        return None;
                    }
                    let index = first + (node & ((1 << SHIFT) - 1)) as usize;
                    let (literal, mut data) = quoted_as(self.source, self.tokens, index, target)?;
                    if !literal.assignable(target) {
                        return None;
                    }
                    if target == Scalar::Ustring {
                        let mut remaining = capacity as usize;
                        let mut units = 0;
                        for c in char::decode_utf16(data.iter().copied()) {
                            let c = c.ok()?;
                            let Some(left) = remaining.checked_sub(c.len_utf8()) else {
                                break;
                            };
                            units += c.len_utf16();
                            remaining = left;
                        }
                        data.truncate(units);
                    } else {
                        data.truncate(capacity as usize);
                    }
                    text = Some(std::sync::Arc::from(data));
                    None
                } else if matches!(target, Scalar::Lint | Scalar::Ulint | Scalar::Lword)
                    || crate::source_body::long_calendar::long(target)
                {
                    wide = Some(self.wide_initial(first, init_id, record, target)?);
                    None
                } else {
                    Some(self.initial(first, init_id, record, target)?)
                }
            };
            // The declaration parser already consumed a comma-separated list.
            for name in (first..at).step_by(2) {
                vars.push(Var {
                    members,
                    retain,
                    capacity,
                    text: text.clone(),
                    name,
                    ty,
                    section,
                    init,
                    wide,
                });
            }
        }
        self.take(OP, b";");
        Some(())
    }

    fn wide_initial(&self, first: usize, id: usize, record: &[u32], target: Scalar) -> Option<u64> {
        let token = |i: usize| first + (record[i] & ((1 << SHIFT) - 1)) as usize;
        let unary = record[id] >> SHIFT == Kind::Unary as u32;
        let (atom, minus) = if unary {
            let op = word(self.source, self.tokens, token(id))?;
            if op != "+" && op != "-" {
                return None;
            }
            (record[id + 1] as usize, op == "-")
        } else {
            (id, false)
        };
        if record[atom] >> SHIFT != Kind::Atom as u32 || self.kind(token(atom)) != NUM {
            return None;
        }
        let name = word(self.source, self.tokens, token(atom))?;
        if crate::source_body::long_calendar::long(target) {
            let (ty, value) = crate::source_body::long_calendar::literal(&name)?.ok()?;
            if ty != target || (unary && ty != Scalar::Ltime) {
                return None;
            }
            return Some(if minus { value.wrapping_neg() } else { value } as u64);
        }
        let value = match name.split_once('#') {
            Some((prefix, s)) if scalar(prefix) == Some(target) && !unary => s,
            _ => name.as_str(),
        };
        let negative = minus || value.starts_with('-');
        let magnitude = whole(value.strip_prefix(['-', '+']).unwrap_or(value))?;
        if negative {
            (target == Scalar::Lint && magnitude <= 1u64 << 63).then(|| magnitude.wrapping_neg())
        } else {
            (target != Scalar::Lint || magnitude <= i64::MAX as u64).then_some(magnitude)
        }
    }

    fn initial(&self, first: usize, id: usize, record: &[u32], target: Scalar) -> Option<f64> {
        let offset = |i: usize| first + (record[i] & ((1 << SHIFT) - 1)) as usize;
        let unary = record[id] >> SHIFT == Kind::Unary as u32;
        let (atom, negative) = if unary {
            let sign = word(self.source, self.tokens, offset(id))?;
            if target == Scalar::Bool || !matches!(sign.as_str(), "+" | "-") {
                return None;
            }
            (record[id + 1] as usize, sign == "-")
        } else {
            (id, false)
        };
        if record[atom] >> SHIFT != Kind::Atom as u32 {
            return None;
        }
        let token = offset(atom);
        let text = word(self.source, self.tokens, token)?;
        if self.kind(token) == KW && target == Scalar::Bool {
            return match text.as_str() {
                "TRUE" => Some(1.0),
                "FALSE" => Some(0.0),
                _ => None,
            };
        }
        if self.kind(token) != NUM {
            return None;
        }
        if matches!(target, Scalar::Date | Scalar::Tod | Scalar::Dt) {
            let (ty, value) = crate::source_body::calendar::literal(&text)?;
            return (!unary && ty == target).then_some(value);
        }
        if target == Scalar::Time {
            return if unary { None } else { duration(&text) };
        }
        let value = if !unary && let Some((ty, bits)) = crate::source_body::numeric::typed(&text) {
            if !ty.assignable(target) {
                return None;
            }
            match ty {
                Scalar::Lint => i64::from_le_bytes(bits) as f64,
                Scalar::Ulint | Scalar::Lword => u64::from_le_bytes(bits) as f64,
                _ => f64::from_le_bytes(bits),
            }
        } else {
            let (n, real) = number(&text)?;
            if real && !matches!(target, Scalar::Real | Scalar::Lreal) {
                return None;
            }
            if negative { -n } else { n }
        };
        let fits = match target {
            Scalar::Bool => value == 0.0 || value == 1.0,
            Scalar::Real => {
                let rounded = value as f32;
                return rounded.is_finite().then_some(f64::from(rounded));
            }
            Scalar::Lreal => true,
            _ => integer_fits(value as i128, target),
        };
        fits.then_some(value)
    }
}

/// Resolve an instance's named defaults only for blocks that use them.
/// A comma-separated declaration repeats the list for each instance.
pub(crate) struct Defaults<'a> {
    reader: Reader<'a>,
    blocks: &'a [Pou],
    members: std::collections::HashMap<usize, std::collections::HashMap<String, (usize, Scalar)>>,
    remaining: usize,
}

impl<'a> Defaults<'a> {
    pub(crate) fn new(
        source: &'a [u16],
        tokens: &'a [u32],
        tree: &'a [u32],
        blocks: &'a [Pou],
    ) -> Self {
        Self {
            reader: Reader {
                source,
                tokens,
                tree,
                at: 0,
            },
            blocks,
            members: Default::default(),
            remaining: 1_000_000,
        }
    }

    pub(crate) fn read(&mut self, at: usize, block: usize) -> Option<Box<[(usize, f64)]>> {
        let reader = &mut self.reader;
        reader.at = at;
        let record = reader.record(DECL)?;
        let id = record[record[1] as usize + 1] as usize;
        let list = record[id + 1] as usize;
        let count = record[list] as usize;
        if count == 0 || !count.is_multiple_of(2) {
            return None;
        }
        self.remaining = self.remaining.checked_sub(count / 2)?;
        let members = self.members.entry(block).or_default();
        if members.is_empty() {
            // Stored field indices exclude aliases, including externals.
            let vars = &self.blocks.get(block)?.vars;
            for (slot, var) in vars
                .iter()
                .filter(|v| !matches!(v.section, EXTERNAL | PROGRAM_ALIAS))
                .enumerate()
            {
                let Ty::Scalar(ty) = var.ty else { continue };
                if var.section == INOUT
                    || var.capacity != 0
                    || matches!(ty, Scalar::Lint | Scalar::Ulint | Scalar::Lword)
                    || crate::source_body::long_calendar::long(ty)
                {
                    continue;
                }
                members.insert(word(reader.source, reader.tokens, var.name)?, (slot, ty));
            }
        }
        let block_name = self
            .blocks
            .get(block)
            .and_then(|b| b.name)
            .and_then(|i| {
                let row = reader.tokens.as_chunks::<STRIDE>().0.get(i)?;
                String::from_utf16(reader.source.get(row[1] as usize..row[2] as usize)?).ok()
            })
            .unwrap_or_default();
        let mut seen = std::collections::HashMap::<usize, String>::new();
        let mut result = Vec::with_capacity(count / 2);
        for &[key, value] in record.get(list + 1..list + 1 + count)?.as_chunks::<2>().0 {
            let key_tok = at + key as usize;
            let raw_name = reader
                .tokens
                .as_chunks::<STRIDE>()
                .0
                .get(key_tok)
                .and_then(|r| {
                    String::from_utf16(reader.source.get(r[1] as usize..r[2] as usize)?).ok()
                })
                .unwrap_or_default();
            let name = word(reader.source, reader.tokens, key_tok)?;
            let Some(&(slot, ty)) = members.get(&name) else {
                crate::diagnostics::record_tok(reader.tokens, key_tok, false, || {
                    format!(
                        "'{block_name}' has no input, output or local '{raw_name}' for an instance to start with a value of"
                    )
                });
                return None;
            };
            if let Some(prev) = seen.insert(slot, raw_name.clone()) {
                crate::diagnostics::record_tok(reader.tokens, key_tok, false, || {
                    format!("instance initial value gives '{prev}' twice")
                });
                return None;
            }
            let Some(val) = reader.initial(at, value as usize, record, ty) else {
                let is_str = record.get(value as usize).is_some_and(|&h| {
                    let tok = at + (h & ((1 << SHIFT) - 1)) as usize;
                    reader.tokens.as_chunks::<STRIDE>().0.get(tok).is_some_and(|r| r[0] == crate::lexer::STR)
                });
                let ty_name = format!("{ty:?}").to_ascii_uppercase();
                crate::diagnostics::record_tok(reader.tokens, key_tok, false, || {
                    if is_str {
                        format!("cannot assign STRING to {ty_name}")
                    } else {
                        format!("cannot assign initial value to {ty_name}")
                    }
                });
                return None;
            };
            result.push((slot, val));
        }
        Some(result.into_boxed_slice())
    }
}

// TIME travels in milliseconds. As in iecDuration.ts, consume every part
// so an invalid suffix cannot shorten the duration of a timer.
pub(crate) fn duration(text: &str) -> Option<f64> {
    let body = text
        .strip_prefix("T#")
        .or_else(|| text.strip_prefix("TIME#"))?;
    let (sign, mut rest) = match body.as_bytes().first()? {
        b'-' => (-1., &body[1..]),
        b'+' => (1., &body[1..]),
        _ => (1., body),
    };
    let mut total = 0.;
    loop {
        let end = rest.find(|c: char| c.is_ascii_alphabetic())?;
        let (digits, units) = rest.split_at(end);
        let mut decimal = false;
        let mut digit = false;
        for c in digits.bytes() {
            match c {
                b'0'..=b'9' => digit = true,
                b'_' if digit => digit = false,
                b'.' if digit && !decimal => {
                    digit = false;
                    decimal = true;
                }
                _ => return None,
            }
        }
        if !digit {
            return None;
        }
        let (unit, tail) =
            units.split_at(units.bytes().take_while(u8::is_ascii_alphabetic).count());
        let scale = match unit {
            "D" => 86_400_000.,
            "H" => 3_600_000.,
            "M" => 60_000.,
            "S" => 1000.,
            "MS" => 1.,
            _ => return None,
        };
        total += digits.replace('_', "").parse::<f64>().ok()? * scale;
        if tail.is_empty() {
            return total.is_finite().then_some(sign * total);
        }
        rest = tail.strip_prefix('_').unwrap_or(tail);
    }
}

// The lexer keeps typed literals in one token. Leave those and integers
// wider than 32 bits to the full literal checker.
/// Integer tokens above 2^53 cannot pass through a floating point literal.
pub(crate) fn whole(text: &str) -> Option<u64> {
    let stripped = text.replace('_', "");
    let (radix, digits) = if let Some((r, d)) = stripped.split_once('#') {
        let radix = r.parse().ok()?;
        if !matches!(radix, 2 | 8 | 16) {
            return None;
        }
        (radix, d)
    } else {
        (10, stripped.as_str())
    };
    u64::from_str_radix(digits, radix).ok()
}

pub(crate) fn number(text: &str) -> Option<(f64, bool)> {
    let stripped;
    let text = if text.contains('_') {
        stripped = text.replace('_', "");
        &stripped
    } else {
        text
    };
    let integer = if let Some((prefix, digits)) = text.split_once('#') {
        let base = prefix.parse::<u32>().ok()?;
        if !matches!(base, 2 | 8 | 16) {
            return None;
        }
        u32::from_str_radix(digits, base).ok()?
    } else if text.contains(['.', 'E']) {
        let value = text.parse::<f64>().ok()?;
        return value.is_finite().then_some((value, true));
    } else {
        text.parse::<u32>().ok()?
    };
    Some((f64::from(integer), false))
}

pub(crate) fn character(t: Scalar) -> bool {
    matches!(t, Scalar::Char | Scalar::Wchar | Scalar::Uchar)
}

fn valid_character(t: Scalar, data: &[u16]) -> Option<()> {
    let mut chars = char::decode_utf16(data.iter().copied());
    let c = chars.next()?.ok()?;
    let max = match t {
        Scalar::Char => 255,
        Scalar::Wchar => 65535,
        Scalar::Uchar => 0x10ffff,
        _ => return None,
    };
    (chars.next().is_none() && c as u32 <= max).then_some(())
}

// A bare quoted literal takes its character type from its context.
pub(crate) fn quoted_as(
    source: &[u16],
    tokens: &[u32],
    index: usize,
    target: Scalar,
) -> Option<(Scalar, Vec<u16>)> {
    let (ty, data) = quoted(source, tokens, index)?;
    let start = tokens.as_chunks::<STRIDE>().0.get(index)?[1] as usize;
    if character(target) && matches!(*source.get(start)?, 39 | 34) {
        valid_character(target, &data)?;
        Some((target, data))
    } else {
        Some((ty, data))
    }
}

// IEC escape widths are measured in hex digits. USTRING stores UTF-16
// in the arena but counts its declared capacity in UTF-8 bytes.
pub(crate) fn quoted(source: &[u16], tokens: &[u32], index: usize) -> Option<(Scalar, Vec<u16>)> {
    let &[kind, from, to, ..] = tokens.as_chunks::<STRIDE>().0.get(index)?;
    if kind != crate::lexer::STR {
        return None;
    }
    let raw = source.get(from as usize..to as usize)?;
    let q = raw.iter().position(|c| matches!(*c, 39 | 34))?;
    if raw.len() <= q + 1 || raw.last() != Some(&raw[q]) {
        return None;
    }
    let prefix = &raw[..q];
    let (ty, digits) = match raw[q] {
        _ if eq_ascii(prefix, b"USTRING#") => (Scalar::Ustring, 6),
        _ if eq_ascii(prefix, b"UCHAR#") => (Scalar::Uchar, 6),
        39 if eq_ascii(prefix, b"CHAR#") => (Scalar::Char, 2),
        34 if eq_ascii(prefix, b"WCHAR#") => (Scalar::Wchar, 4),
        39 if q == 0 || eq_ascii(prefix, b"STRING#") => (Scalar::String, 2),
        34 if q == 0 || eq_ascii(prefix, b"WSTRING#") => (Scalar::Wstring, 4),
        _ => return None,
    };
    let mut data = Vec::new();
    let mut rest = raw.get(q + 1..raw.len() - 1)?;
    while let Some((&c, tail)) = rest.split_first() {
        rest = tail;
        if c != b'$' as u16 {
            data.push(c);
            continue;
        }
        let escape = u8::try_from(*rest.first()?).ok()?.to_ascii_uppercase();
        if escape.is_ascii_hexdigit() {
            let mut unit = 0;
            for &d in rest.get(..digits)? {
                unit = (unit << 4) | char::from_u32(d as u32)?.to_digit(16)?;
            }
            if digits == 6 {
                data.extend_from_slice(char::from_u32(unit)?.encode_utf16(&mut [0; 2]));
            } else {
                data.push(unit as u16);
            }
            rest = &rest[digits..];
        } else {
            data.push(match escape {
                b'$' | 39 | 34 => escape as u16,
                b'N' | b'L' => 10,
                b'R' => 13,
                b'T' => 9,
                b'P' => 12,
                _ => return None,
            });
            rest = &rest[1..];
        }
    }
    if character(ty) {
        valid_character(ty, &data)?;
    } else if ty == Scalar::Ustring && char::decode_utf16(data.iter().copied()).any(|c| c.is_err())
    {
        return None;
    }
    Some((ty, data))
}

pub(crate) fn scalar(name: &str) -> Option<Scalar> {
    use Scalar::*;
    Some(match name {
        "BOOL" => Bool,
        "STRING" => String,
        "WSTRING" => Wstring,
        "USTRING" => Ustring,
        "CHAR" => Char,
        "WCHAR" => Wchar,
        "UCHAR" => Uchar,
        "SINT" => Sint,
        "INT" => Int,
        "DINT" => Dint,
        "LINT" => Lint,
        "USINT" => Usint,
        "UINT" => Uint,
        "UDINT" => Udint,
        "ULINT" => Ulint,
        "BYTE" => Byte,
        "WORD" => Word,
        "DWORD" => Dword,
        "LWORD" => Lword,
        "REAL" => Real,
        "LREAL" => Lreal,
        "TIME" => Time,
        "LTIME" => Ltime,
        "LDATE" => Ldate,
        "LTOD" | "LTIME_OF_DAY" => Ltod,
        "LDT" | "LDATE_AND_TIME" => Ldt,
        _ => return None,
    })
}

fn standard_block(name: &str) -> bool {
    matches!(
        name,
        "TON"
            | "TOF"
            | "TP"
            | "RTC"
            | "R_TRIG"
            | "F_TRIG"
            | "SR"
            | "RS"
            | "SEMA"
            | "MUTEX"
            | "CTU"
            | "CTD"
            | "CTUD"
    ) || matches!(
        name.split_once('_'),
        Some(("CTU" | "CTD" | "CTUD", "DINT" | "LINT" | "UDINT" | "ULINT"))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_text(text: &str) -> Option<Unit> {
        let source = text.encode_utf16().collect::<Vec<_>>();
        let mut tokens = Vec::new();
        crate::lexer::lex(&source, &mut tokens);
        let mut tree = Vec::new();
        crate::parser::parse(&source, &tokens, &mut tree, None);
        parse(&source, &tokens, &tree)
    }

    #[test]
    fn anonymous_program_keeps_distinct_names_and_top_level_roots() {
        let unit = parse_text(
            "VAR a, b: int := -32_768; program: bool := 1; END_VAR;
            ;program := FALSE; IF program THEN a := b; b := 0; END_IF; ;",
        )
        .unwrap();
        assert_eq!(unit.main.name, None);
        assert_eq!(unit.main.vars.len(), 3);
        let [a, b, program] = &unit.main.vars[..] else {
            unreachable!()
        };
        assert_eq!((a.name, b.name), (1, 3));
        assert!(matches!(a.ty, Ty::Scalar(Scalar::Int)));
        assert_eq!(a.init, Some(-32_768.0));
        assert_eq!(b.init, a.init);
        assert_eq!(program.init, Some(1.0));
        assert_eq!(unit.main.body.len(), 2);
    }

    #[test]
    fn named_units_and_global_scope() {
        let unit = parse_text(
            "VAR_GLOBAL run: BOOL := TRUE; END_VAR
            function_block Add
              VAR_INPUT enable: BOOL; END_VAR
              VAR_OUTPUT count: DINT; END_VAR
              IF enable THEN count := count + 1; END_IF;
            end_function_block;
            PROGRAM Line
              VAR counter: Add; scale: LREAL := 1.6e-3; END_VAR
              counter(enable := run);
            END_PROGRAM;",
        )
        .unwrap();
        assert_eq!(unit.globals[0].section, GLOBAL);
        assert_eq!(unit.globals[0].init, Some(1.0));
        assert_eq!(unit.blocks.len(), 1);
        let fb = &unit.blocks[0];
        assert!(fb.name.is_some());
        assert_eq!((fb.vars[0].section, fb.vars[1].section), (INPUT, OUTPUT));
        assert_eq!(fb.body.len(), 1);
        assert!(unit.main.name.is_some());
        assert_eq!(unit.main.body.len(), 1);
        assert!(matches!(unit.main.vars[0].ty, Ty::Block(_)));
        assert_eq!(unit.main.vars[1].init, Some(0.0016));
    }

    #[test]
    fn explicit_initializers_round_at_the_source_width() {
        let unit =
            parse_text("VAR d:LREAL:=REAL#0.1; i:DINT:=INT#-42; w:DWORD:=WORD#16#FFFF; END_VAR")
                .unwrap();
        assert_eq!(unit.main.vars[0].init, Some(f64::from(0.1_f32)));
        assert_eq!(unit.main.vars[1].init, Some(-42.));
        assert_eq!(unit.main.vars[2].init, Some(65535.));
        assert!(parse_text("VAR x:DINT:=SINT#128; END_VAR").is_none());
        assert!(parse_text("VAR x:INT:=REAL#1.0; END_VAR").is_none());
    }

    #[test]
    fn initializer_literals_match_their_declared_width() {
        let unit = parse_text(
            "VAR a: DINT := -2147483648; b: DWORD := 16#FFFF_FFFF;
            c: BYTE := 2#0101_0110; d: REAL := 0.1; e: LREAL := -0.1; END_VAR",
        )
        .unwrap();
        let values = unit
            .main
            .vars
            .iter()
            .map(|d| d.init.unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            values,
            [-2147483648., 4294967295., 86., f64::from(0.1f32), -0.1]
        );
        for bad in [
            "2#2",
            "8#9",
            "16#",
            "16#100000000",
            "10#1",
            "INT#1",
            "1E1000",
        ] {
            assert!(number(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn time_literals_must_consume_every_component() {
        let unit =
            parse_text("VAR a: TIME := t#-1m30s_500ms; b: TIME; delay: TON; END_VAR").unwrap();
        assert_eq!(unit.main.vars[0].init, Some(-90_500.));
        assert!(matches!(unit.main.vars[1].ty, Ty::Scalar(Scalar::Time)));
        assert!(matches!(unit.main.vars[2].ty, Ty::Block(_)));
        assert_eq!(duration("TIME#+1D2H0.5M1_000.2_5MS"), Some(93_631_000.25));
        for bad in [
            "T#",
            "T#-",
            "T#1",
            "T#1.2.3S",
            "T#.1S",
            "T#1.S",
            "T#1__0S",
            "T#_1S",
            "T#1S_",
            "T#1S__5MS",
            "T#1S5NS",
            "T#1S_2US",
            "T#1SA",
            "LT#1MS",
        ] {
            assert_eq!(duration(bad), None, "{bad}");
        }
        assert!(parse_text("VAR t: TIME := 1; END_VAR").is_none());
    }

    const CONFIGURED: &str = "PROGRAM Conveyor
        VAR Run: BOOL; END_VAR Run := TRUE;
        END_PROGRAM
        CONFIGURATION Config0
          RESOURCE Res0 ON PLC
            TASK MainTask(INTERVAL := T#10ms, PRIORITY := 10);
            PROGRAM Main WITH maintask : conveyor;
          END_RESOURCE
        END_CONFIGURATION";

    #[test]
    fn resolves_one_periodic_instance_and_keeps_the_original_references() {
        let source = CONFIGURED.encode_utf16().collect::<Vec<_>>();
        let mut tokens = Vec::new();
        crate::lexer::lex(&source, &mut tokens);
        let c = parse_text(CONFIGURED).unwrap().config.unwrap();
        assert_eq!((c.tasks[0].interval_ms, c.tasks[0].priority), (10., 10));
        for (at, expected) in [
            (c.name, "Config0"),
            (c.resources[0].0, "Res0"),
            (c.resources[0].1, "PLC"),
            (c.tasks[0].name, "MainTask"),
            (c.instances[0].name, "Main"),
            (c.instances[0].task_ref.unwrap(), "maintask"),
            (c.instances[0].ty.unwrap(), "conveyor"),
        ] {
            let row = &tokens[at * STRIDE..];
            let span = &source[row[1] as usize..row[2] as usize];
            assert_eq!(String::from_utf16(span).unwrap(), expected);
        }
        let same_name = CONFIGURED
            .replace("Main WITH", "Conveyor WITH")
            .replace("T#10ms", "TIME#1s")
            .replace("PRIORITY := 10", "PRIORITY := 0");
        let c = parse_text(&same_name).unwrap().config.unwrap();
        assert_eq!((c.tasks[0].interval_ms, c.tasks[0].priority), (1000., 0));
        let implicit = CONFIGURED.replace(" : conveyor;", ";").replace("T#10ms", "T#0.5ms");
        let c = parse_text(&implicit).unwrap().config.unwrap();
        assert_eq!(c.tasks[0].interval_ms, 0.5);
        assert_eq!(c.instances[0].ty, None);
    }

    #[test]
    fn retained_instance_and_section_overrides_stay_distinct() {
        let src = CONFIGURED.replace("Main WITH", "RETAIN Main WITH").replace(
            "VAR Run: BOOL; END_VAR",
            "VAR NON_RETAIN Run: BOOL; END_VAR VAR RETAIN saved: INT; END_VAR VAR retain: UINT; END_VAR",
        );
        let unit = parse_text(&src).unwrap();
        assert!(unit.config.unwrap().instances[0].retain);
        assert_eq!(unit.main.vars[0].retain, Some(false));
        assert_eq!(unit.main.vars[1].retain, Some(true));
        assert_eq!(unit.main.vars[2].retain, None);
    }

    #[test]
    fn resolves_shared_definitions_and_separate_instance_releases() {
        let src = CONFIGURED
            .replace(
                "RESOURCE Res0",
                "VAR_GLOBAL flag:BOOL; END_VAR RESOURCE Res0",
            )
            .replace(
                "TASK MainTask",
                "TASK Fast(INTERVAL := T#1ms, PRIORITY := 0); TASK MainTask",
            )
            .replace(
                "END_RESOURCE",
                "PROGRAM Second WITH fast : Conveyor; PROGRAM Last : Conveyor; END_RESOURCE",
            );
        let unit = parse_text(&src).unwrap();
        assert_eq!(unit.globals.len(), 1);
        let config = unit.config.unwrap();
        assert_eq!(config.tasks.len(), 2);
        assert_eq!(
            config.instances.iter().map(|i| i.task).collect::<Vec<_>>(),
            [Some(1), Some(0), None]
        );
        assert!(config.instances.iter().all(|p| p.program == 0));
    }

    #[test]
    fn rejects_invalid_or_more_complex_schedules_without_dropping_them() {
        for (from, to) in [
            ("PROGRAM Conveyor", "PROGRAM Other"),
            ("WITH maintask", "WITH other"),
            ("WITH maintask", "WITH"),
            ("Main WITH", "RETAIN WITH"),
            ("Main WITH", "RETAIN NON_RETAIN Main WITH"),
            (" : conveyor;", "; PROGRAM Again WITH MainTask;"),
            (" : conveyor;", " : Conveyor(Run := TRUE);"),
            (
                " : conveyor;",
                " : Conveyor; PROGRAM MAIN WITH MainTask : Conveyor;",
            ),
            ("T#10ms", "T#0s"),
            ("T#10ms", "T#-1s"),
            ("T#10ms", "T#4294967296ms"),
            ("T#10ms", "10"),
            ("INTERVAL", "SINGLE"),
            ("PRIORITY := 10", "PRIORITY := -1"),
            ("PRIORITY := 10", "PRIORITY := 1.0"),
            ("PRIORITY := 10", "PRIORITY := 4294967296"),
            ("END_RESOURCE", ""),
            ("END_CONFIGURATION", "END_CONFIGURATION x := 2;"),
            (
                "RESOURCE Res0",
                "VAR_GLOBAL Main : INT; END_VAR RESOURCE Res0",
            ),
            (
                "TASK MainTask",
                "TASK maintask(INTERVAL := T#1ms, PRIORITY := 1); TASK MainTask",
            ),
        ] {
            let changed = CONFIGURED.replace(from, to);
            assert!(parse_text(&changed).is_none(), "{changed}");
        }
        assert!(parse_text(&format!("VAR_GLOBAL main: INT; END_VAR {CONFIGURED}")).is_none());
    }

    #[test]
    fn local_block_can_shadow_a_standard_counter() {
        let source =
            "FUNCTION_BLOCK ctud_lint VAR_OUTPUT seen:BOOL; END_VAR seen:=TRUE; END_FUNCTION_BLOCK
            VAR c:ctud_lint; yes:BOOL; END_VAR c(); yes:=c.seen;";
        let image = crate::Compiler::default()
            .compile(&source.encode_utf16().collect::<Vec<_>>())
            .unwrap();
        assert_eq!(image.main.fields[0].block, Some(0));
    }

    #[test]
    fn never_accept_a_prefix_or_discard_metadata() {
        for source in [
            "PROGRAM One END_PROGRAM PROGRAM Two END_PROGRAM",
            "PROGRAM TON VAR t : TON; END_VAR t(); END_PROGRAM",
            "PROGRAM One END_PROGRAM a := 2;",
            "PROGRAM One VAR x : INT; END_VAR x := 1;",
            "FUNCTION_BLOCK x END_FUNCTION_BLOCK y := 1; (*",
            "FUNCTION_BLOCK FINAL a := 1; END_FUNCTION_BLOCK",
            "VAR_INPUT x : BOOL R_EDGE; END_VAR",
            "VAR_GLOBAL x : BOOL; END_VAR VAR_TEMP y : INT; END_VAR",
            "VAR CONSTANT x : INT := 0; END_VAR",
            "VAR RETAIN NON_RETAIN x : INT; END_VAR",
            "VAR x : INT; END_VAR {metadata} x := 1;",
            "VAR x : INT; END_VAR x := 1; x := ;",
            "VAR x : INT; END_VAR x := 1; bad",
            "VAR x : BOOL := +1; END_VAR",
            "VAR x : BOOL := 1.0; END_VAR",
            "VAR x : DINT := TRUE; END_VAR",
            "VAR x : UINT := -1; END_VAR",
            "VAR x : SINT := 128; END_VAR",
            "VAR x : REAL := 1e+; END_VAR",
            "VAR x : INT := 1 + 2; END_VAR",
            "VAR x : Control := 1; END_VAR",
            "VAR x : ARRAY[1..2] OF INT; END_VAR",
            "VAR MC_Power : BOOL; END_VAR",
            "VAR a AT %IX0.0 : BOOL; END_VAR",
        ] {
            assert!(parse_text(source).is_none(), "{source}");
        }
    }
}
