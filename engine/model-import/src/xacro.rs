//! Xacro robot description expander (`core/xacro.ts`), zero Wasm host imports.
use crate::json::JsonVal;
use crate::xacro_expr::{BuiltinFn, ExprErr, HostCall, XVal, eval_xacro_expr, python_builtins};
use crate::xml::{XmlNode, parse_xml, xml_to_json};
use std::collections::{HashMap, HashSet};

const MAX_DEPTH: usize = 100;

#[derive(Clone)]
struct Param {
    name: String,
    kind: ParamKind,
    def: Option<String>,
    from_caller: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ParamKind {
    Value,
    Block,
    Content,
}

#[derive(Clone)]
struct Macro {
    params: Vec<Param>,
    body: Vec<XmlNode>,
}

struct Scope {
    vars: HashMap<String, XVal>,
    blocks: HashMap<String, Vec<XmlNode>>,
    macros: HashMap<String, Macro>,
    parent: Option<usize>,
}

impl Scope {
    fn new(parent: Option<usize>) -> Self {
        Self {
            vars: HashMap::new(),
            blocks: HashMap::new(),
            macros: HashMap::new(),
            parent,
        }
    }
}

pub enum ExpandStep {
    Done {
        robot: XmlNode,
        args: Vec<(String, String)>,
    },
    NeedFile(String),
    NeedYaml(String),
    Error {
        code: &'static str,
        message: String,
        path: Option<String>,
        arg: Option<String>,
        args: Vec<(String, String)>,
    },
}

enum Stop {
    NeedFile(String),
    NeedYaml(String),
    Err {
        code: &'static str,
        message: String,
        path: Option<String>,
        arg: Option<String>,
    },
}

pub fn is_xacro_entry(text: &str) -> bool {
    let Ok(root) = parse_xml(text, "xacro") else {
        return false;
    };
    if root.name != "robot" {
        return false;
    }
    fn builds(nodes: &[XmlNode]) -> bool {
        nodes.iter().any(|n| {
            if n.prefix.as_deref() == Some("xacro") {
                if n.name == "if" || n.name == "unless" {
                    builds(&n.children)
                } else {
                    !matches!(n.name.as_str(), "macro" | "property" | "arg" | "include")
                }
            } else {
                n.name == "link" || n.name == "joint"
            }
        })
    }
    builds(&root.children)
}

fn dir_of(p: &str) -> String {
    match p.rsplit_once('/') {
        Some((d, _)) => d.to_string(),
        None => String::new(),
    }
}

fn collapse(path: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for s in path.split('/') {
        if s.is_empty() || s == "." {
            continue;
        }
        if s == ".." {
            out.pop();
        } else {
            out.push(s);
        }
    }
    out.join("/")
}

fn parse_params(src: &str) -> Vec<Param> {
    let mut out = Vec::new();
    let bytes = src.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let mut stars = 0usize;
        while i < bytes.len() && bytes[i] == b'*' && stars < 2 {
            stars += 1;
            i += 1;
        }
        let name_start = i;
        if i < bytes.len() && (bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let name = src[name_start..i].to_string();
        if stars > 0 {
            out.push(Param {
                name,
                kind: if stars == 2 { ParamKind::Content } else { ParamKind::Block },
                def: None,
                from_caller: false,
            });
            continue;
        }
        let raw = if src[i..].starts_with(":=") || src[i..].starts_with('=') {
            i += if src[i..].starts_with(":=") { 2 } else { 1 };
            if i < bytes.len() && (bytes[i] == b'\'' || bytes[i] == b'"') {
                let q = bytes[i];
                i += 1;
                let s = i;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                let val = src[s..i].to_string();
                if i < bytes.len() {
                    i += 1;
                }
                Some(val)
            } else {
                let s = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                Some(src[s..i].to_string())
            }
        } else {
            None
        };
        match raw {
            None => out.push(Param { name, kind: ParamKind::Value, def: None, from_caller: false }),
            Some(r) if r.starts_with('^') => {
                let def = r.find('|').map(|bar| r[bar + 1..].to_string());
                out.push(Param { name, kind: ParamKind::Value, def, from_caller: true });
            }
            Some(r) => out.push(Param { name, kind: ParamKind::Value, def: Some(r), from_caller: false }),
        }
    }
    out
}

pub enum CachedFile {
    Present(String),
    Missing,
}

pub enum CachedYaml {
    Value(XVal),
    Error(String),
    Missing,
}

struct Expander<'a> {
    paths: &'a [String],
    packages: HashMap<String, String>,
    files: &'a HashMap<String, CachedFile>,
    yamls: &'a HashMap<String, CachedYaml>,
    arg_values: Vec<(String, String)>,
    declared: HashSet<String>,
    scopes: Vec<Scope>,
    dirs: Vec<String>,
    depth: usize,
    builtins: HashMap<String, XVal>,
}

impl<'a> Expander<'a> {
    fn get_arg(&self, name: &str) -> Option<&str> {
        self.arg_values
            .iter()
            .rev()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    fn set_arg(&mut self, name: String, value: String) {
        if let Some(entry) = self.arg_values.iter_mut().find(|(k, _)| k == &name) {
            entry.1 = value;
        } else {
            self.arg_values.push((name, value));
        }
    }

    fn read_file(&self, path: &str) -> Result<&str, Stop> {
        match self.files.get(path) {
            Some(CachedFile::Present(text)) => Ok(text.as_str()),
            Some(CachedFile::Missing) => Err(Stop::Err {
                code: "missing-file",
                message: format!("the file {path} is not in the folder"),
                path: Some(path.to_string()),
                arg: None,
            }),
            None => Err(Stop::NeedFile(path.to_string())),
        }
    }

    fn parse_file(&self, path: &str) -> Result<XmlNode, Stop> {
        let text = self.read_file(path)?;
        parse_xml(text, path).map_err(|msg| Stop::Err {
            code: "not-xml",
            message: msg,
            path: Some(path.to_string()),
            arg: None,
        })
    }

    fn find_package(&self, name: &str) -> Result<String, Stop> {
        if let Some(dir) = self.packages.get(name) {
            return Ok(dir.clone());
        }
        for p in self.paths {
            let d = dir_of(p);
            if d.rsplit('/').next() == Some(name) {
                return Ok(d);
            }
        }
        Err(Stop::Err {
            code: "missing-package",
            message: format!("the package {name} is not in the folder"),
            path: Some(name.to_string()),
            arg: None,
        })
    }

    fn arg_value(&self, name: &str) -> Result<String, Stop> {
        self.get_arg(name)
            .map(str::to_string)
            .ok_or_else(|| Stop::Err {
                code: "missing-arg",
                message: format!("the argument {name} has no value"),
                path: None,
                arg: Some(name.to_string()),
            })
    }

    fn resolve(&self, name: &str) -> String {
        let clean = if name.len() >= 7 && name[..7].eq_ignore_ascii_case("file://") {
            &name[7..]
        } else {
            name
        };
        if clean.starts_with('/') {
            collapse(clean)
        } else {
            let cur = self.dirs.last().map(String::as_str).unwrap_or("");
            collapse(&format!("{cur}/{clean}"))
        }
    }

    fn lookup_var(&self, scope: usize, name: &str) -> Option<XVal> {
        let mut s = Some(scope);
        while let Some(idx) = s {
            if let Some(v) = self.scopes[idx].vars.get(name) {
                if let XVal::Str(text) = v {
                    let t = text.trim();
                    if !t.is_empty()
                        && let Ok(n) = t.parse::<f64>()
                        && n.is_finite()
                    {
                        return Some(XVal::Num(n));
                    }
                }
                return Some(v.clone());
            }
            s = self.scopes[idx].parent;
        }
        self.builtins.get(name).cloned()
    }

    fn has_var_in_chain(&self, scope: usize, name: &str) -> bool {
        let mut s = Some(scope);
        while let Some(idx) = s {
            if self.scopes[idx].vars.contains_key(name) {
                return true;
            }
            s = self.scopes[idx].parent;
        }
        false
    }

    fn find_block(&self, scope: usize, name: &str) -> Option<Vec<XmlNode>> {
        let mut s = Some(scope);
        while let Some(idx) = s {
            if let Some(b) = self.scopes[idx].blocks.get(name) {
                return Some(b.clone());
            }
            s = self.scopes[idx].parent;
        }
        None
    }

    fn find_macro(&self, scope: usize, name: &str) -> Option<Macro> {
        let mut s = Some(scope);
        while let Some(idx) = s {
            if let Some(m) = self.scopes[idx].macros.get(name) {
                return Some(m.clone());
            }
            s = self.scopes[idx].parent;
        }
        None
    }

    fn handle_host_call(&mut self, call: HostCall, scope: usize) -> Result<XVal, Stop> {
        match call {
            HostCall::Arg(name) => Ok(XVal::Str(self.arg_value(&name)?)),
            HostCall::LoadYaml(raw_name) => {
                let sub = self.substitute(&raw_name, scope)?.display();
                let path = self.resolve(&sub);
                match self.yamls.get(&path) {
                    Some(CachedYaml::Value(v)) => Ok(v.clone()),
                    Some(CachedYaml::Missing) => Err(Stop::Err {
                        code: "missing-file",
                        message: format!("the file {path} is not in the folder"),
                        path: Some(path),
                        arg: None,
                    }),
                    Some(CachedYaml::Error(err)) => Err(Stop::Err {
                        code: "expression",
                        message: format!("could not read {path} as YAML: {err}"),
                        path: Some(path),
                        arg: None,
                    }),
                    None => Err(Stop::NeedYaml(path)),
                }
            }
        }
    }

    fn eval_expr(&mut self, src: &str, scope: usize, include_args: bool, ctx_prefix: &str) -> Result<XVal, Stop> {
        // Host calls can mutate nothing except requesting a file/yaml, so capture any Stop in a cell.
        let mut pending_stop: Option<Stop> = None;
        let res = {
            // Snapshot lookups via closure over &self isn't allowed alongside &mut self, so resolve host calls through an adapter.
            let lookup = |name: &str| -> Option<XVal> {
                if include_args
                    && let Some(a) = self.get_arg(name)
                {
                    return Some(XVal::Str(a.to_string()));
                }
                self.lookup_var(scope, name)
            };
            // Pre-evaluate pure expressions; on HostCall, handle immediately using a second pass only if needed,
            // OR evaluate directly by resolving LoadYaml/Arg without borrowing `self` mutably.
            let mut host = |call: HostCall| -> Result<XVal, ExprErr> {
                match call {
                    HostCall::Arg(name) => match self.arg_value(&name) {
                        Ok(v) => Ok(XVal::Str(v)),
                        Err(s) => {
                            pending_stop = Some(s);
                            Err(ExprErr::Expr(String::new()))
                        }
                    },
                    HostCall::LoadYaml(raw_name) => {
                        // Fast path: raw_name usually has no nested `$` (already substituted by caller or literal).
                        if raw_name.contains('$') {
                            // Signal back via pending_stop using NeedYaml? No, resolve inline only when simple;
                            // if it contains `$`, defer by returning Err(Host) — wait: we can resolve nested `$` cleanly!
                            pending_stop = Some(Stop::Err {
                                code: "expression",
                                message: format!("nested_yaml:{raw_name}"),
                                path: None,
                                arg: None,
                            });
                            return Err(ExprErr::Expr(String::new()));
                        }
                        let path = self.resolve(&raw_name);
                        match self.yamls.get(&path) {
                            Some(CachedYaml::Value(v)) => Ok(v.clone()),
                            Some(CachedYaml::Missing) => {
                                pending_stop = Some(Stop::Err {
                                    code: "missing-file",
                                    message: format!("the file {path} is not in the folder"),
                                    path: Some(path),
                                    arg: None,
                                });
                                Err(ExprErr::Expr(String::new()))
                            }
                            Some(CachedYaml::Error(err)) => {
                                pending_stop = Some(Stop::Err {
                                    code: "expression",
                                    message: format!("could not read {path} as YAML: {err}"),
                                    path: Some(path),
                                    arg: None,
                                });
                                Err(ExprErr::Expr(String::new()))
                            }
                            None => {
                                pending_stop = Some(Stop::NeedYaml(path));
                                Err(ExprErr::Expr(String::new()))
                            }
                        }
                    }
                }
            };
            eval_xacro_expr(src, &lookup, &mut host)
        };
        if let Some(stop) = pending_stop {
            if let Stop::Err { ref message, .. } = stop
                && let Some(raw_name) = message.strip_prefix("nested_yaml:")
            {
                return self.handle_host_call(HostCall::LoadYaml(raw_name.to_string()), scope);
            }
            return Err(stop);
        }
        res.map_err(|e| match e {
            ExprErr::Expr(msg) => Stop::Err {
                code: "expression",
                message: format!("in {ctx_prefix}: {msg}"),
                path: None,
                arg: None,
            },
            ExprErr::Host(_) => Stop::Err {
                code: "expression",
                message: format!("in {ctx_prefix}: host call failed"),
                path: None,
                arg: None,
            },
        })
    }

    fn extension(&mut self, inner: &str, scope: usize) -> Result<String, Stop> {
        let text = self.substitute(inner, scope)?.display();
        let trimmed = text.trim();
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        let cmd = parts.first().copied().unwrap_or("");
        match cmd {
            "arg" => self.arg_value(parts.get(1).copied().unwrap_or("")),
            "find" => Ok(format!("/{}", self.find_package(parts.get(1).copied().unwrap_or(""))?)),
            "eval" => {
                let src = trimmed.get(4..).unwrap_or("").trim();
                let v = self.eval_expr(src, scope, true, &format!("$(eval {src})"))?;
                Ok(v.display())
            }
            "optenv" => Ok(parts.get(2..).unwrap_or(&[]).join(" ")),
            "dirname" => Ok(self.dirs.last().cloned().unwrap_or_default()),
            "anon" => Ok(parts.get(1).copied().unwrap_or("").to_string()),
            _ => Err(Stop::Err {
                code: "unsupported",
                message: format!("$({cmd}) is not supported here (environment variables and commands are not read)"),
                path: None,
                arg: None,
            }),
        }
    }

    fn substitute(&mut self, text: &str, scope: usize) -> Result<XVal, Stop> {
        if !text.contains('$') {
            return Ok(XVal::Str(text.to_string()));
        }
        let mut parts: Vec<XVal> = Vec::new();
        let mut literal = String::new();
        let bytes = text.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            let rest = &text[i..];
            if rest.starts_with("$${") || rest.starts_with("$$(") {
                literal.push_str(&text[i + 1..i + 3]);
                i += 3;
            } else if rest.starts_with("${") {
                let Some(rel_end) = text[i + 2..].find('}') else {
                    return Err(Stop::Err {
                        code: "expression",
                        message: format!("unclosed ${{ in {text}"),
                        path: None,
                        arg: None,
                    });
                };
                if !literal.is_empty() {
                    parts.push(XVal::Str(std::mem::take(&mut literal)));
                }
                let inner = &text[i + 2..i + 2 + rel_end];
                let val = self.eval_expr(inner, scope, false, &format!("${{{inner}}}"))?;
                parts.push(val);
                i = i + 2 + rel_end + 1;
            } else if rest.starts_with("$(") {
                let mut d = 0usize;
                let mut end = None;
                for j in i + 1..bytes.len() {
                    if bytes[j] == b'(' {
                        d += 1;
                    } else if bytes[j] == b')' {
                        d -= 1;
                        if d == 0 {
                            end = Some(j);
                            break;
                        }
                    }
                }
                let Some(end) = end else {
                    return Err(Stop::Err {
                        code: "expression",
                        message: format!("unclosed $( in {text}"),
                        path: None,
                        arg: None,
                    });
                };
                let ext = self.extension(&text[i + 2..end], scope)?;
                literal.push_str(&ext);
                i = end + 1;
            } else {
                let ch = rest.chars().next().unwrap();
                literal.push(ch);
                i += ch.len_utf8();
            }
        }
        if !literal.is_empty() {
            parts.push(XVal::Str(literal));
        }
        if parts.len() == 1 {
            Ok(parts.into_iter().next().unwrap())
        } else {
            let joined: String = parts.iter().map(XVal::display).collect();
            Ok(XVal::Str(joined))
        }
    }

    fn text_of(&mut self, text: &str, scope: usize) -> Result<String, Stop> {
        Ok(self.substitute(text, scope)?.display())
    }

    fn condition(&mut self, node: &XmlNode, scope: usize) -> Result<bool, Stop> {
        let v = self.substitute(node.attr("value").unwrap_or(""), scope)?;
        match v {
            XVal::Bool(b) => Ok(b),
            XVal::Num(n) => Ok(n != 0.0),
            other => {
                let s = other.display();
                let t = s.trim();
                if t == "true" || t == "True" {
                    return Ok(true);
                }
                if t == "false" || t == "False" {
                    return Ok(false);
                }
                if !t.is_empty()
                    && let Ok(n) = t.parse::<f64>()
                    && n.is_finite()
                {
                    return Ok(n != 0.0);
                }
                Err(Stop::Err {
                    code: "expression",
                    message: format!("xacro:{} needs true or false, not '{t}'", node.name),
                    path: None,
                    arg: None,
                })
            }
        }
    }

    fn call_macro(
        &mut self,
        name: &str,
        node: &XmlNode,
        scope: usize,
        out: &mut Vec<XmlNode>,
        parent_attrs: Option<&mut Vec<(String, String)>>,
    ) -> Result<(), Stop> {
        let Some(m) = self.find_macro(scope, name) else {
            return Err(Stop::Err {
                code: "macro",
                message: format!("no macro named {name}"),
                path: None,
                arg: None,
            });
        };
        let inner = self.scopes.len();
        self.scopes.push(Scope::new(Some(scope)));
        let elements = &node.children;
        let mut next = 0usize;
        for p in &m.params {
            match p.kind {
                ParamKind::Block => {
                    let Some(el) = elements.get(next) else {
                        return Err(Stop::Err {
                            code: "macro",
                            message: format!("{name} needs a block for *{}", p.name),
                            path: None,
                            arg: None,
                        });
                    };
                    next += 1;
                    self.scopes[inner].blocks.insert(p.name.clone(), vec![el.clone()]);
                }
                ParamKind::Content => {
                    let rest = if next <= elements.len() {
                        elements[next..].to_vec()
                    } else {
                        Vec::new()
                    };
                    next = elements.len();
                    self.scopes[inner].blocks.insert(p.name.clone(), rest);
                }
                ParamKind::Value => {
                    if let Some(given) = node.attr(&p.name) {
                        let val = self.substitute(given, scope)?;
                        self.scopes[inner].vars.insert(p.name.clone(), val);
                    } else if p.from_caller
                        && let Some(val) = self.lookup_var(scope, &p.name)
                    {
                        self.scopes[inner].vars.insert(p.name.clone(), val);
                    } else if let Some(def) = &p.def {
                        let val = self.substitute(def, scope)?;
                        self.scopes[inner].vars.insert(p.name.clone(), val);
                    } else {
                        return Err(Stop::Err {
                            code: "macro",
                            message: format!("{name} needs {}", p.name),
                            path: None,
                            arg: None,
                        });
                    }
                }
            }
        }
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            self.depth -= 1;
            return Err(Stop::Err {
                code: "macro",
                message: format!("the macro {name} nests more than {MAX_DEPTH} deep: a macro or include calls itself"),
                path: None,
                arg: None,
            });
        }
        let res = self.run(&m.body, inner, out, parent_attrs);
        self.depth -= 1;
        res
    }

    fn xacro_element(
        &mut self,
        node: &XmlNode,
        scope: usize,
        out: &mut Vec<XmlNode>,
        parent_attrs: Option<&mut Vec<(String, String)>>,
    ) -> Result<(), Stop> {
        match node.name.as_str() {
            "property" => {
                let name = node.attr("name").unwrap_or("").to_string();
                let target = match node.attr("scope") {
                    Some("global") => 0,
                    Some("parent") => self.scopes[scope].parent.unwrap_or(scope),
                    _ => scope,
                };
                if let Some(val_str) = node.attr("value") {
                    let v = self.substitute(val_str, scope)?;
                    self.scopes[target].vars.insert(name, v);
                } else if let Some(def_str) = node.attr("default") {
                    if !self.has_var_in_chain(scope, &name) {
                        let v = self.substitute(def_str, scope)?;
                        self.scopes[target].vars.insert(name, v);
                    }
                } else {
                    self.scopes[target].blocks.insert(name, node.children.clone());
                }
                Ok(())
            }
            "arg" => {
                let name = node.attr("name").unwrap_or("").to_string();
                self.declared.insert(name.clone());
                if self.get_arg(&name).is_none()
                    && let Some(def) = node.attr("default")
                {
                    let val = self.text_of(def, scope)?;
                    self.set_arg(name, val);
                }
                Ok(())
            }
            "macro" => {
                let name = node.attr("name").unwrap_or("").to_string();
                let params = parse_params(node.attr("params").unwrap_or(""));
                self.scopes[scope].macros.insert(
                    name,
                    Macro {
                        params,
                        body: node.children.clone(),
                    },
                );
                Ok(())
            }
            "include" => {
                if let Some(ns) = node.attr("ns") {
                    return Err(Stop::Err {
                        code: "unsupported",
                        message: format!("xacro:include with a namespace (ns=\"{ns}\") is not supported"),
                        path: None,
                        arg: None,
                    });
                }
                let filename = self.text_of(node.attr("filename").unwrap_or(""), scope)?;
                let path = self.resolve(&filename);
                let doc = self.parse_file(&path)?;
                self.dirs.push(dir_of(&path));
                self.depth += 1;
                let res = if self.depth > MAX_DEPTH {
                    Err(Stop::Err {
                        code: "macro",
                        message: format!("the include of {path} nests more than {MAX_DEPTH} deep: a macro or include calls itself"),
                        path: None,
                        arg: None,
                    })
                } else {
                    self.run(&doc.children, scope, out, parent_attrs)
                };
                self.depth -= 1;
                self.dirs.pop();
                res
            }
            "if" | "unless" => {
                if self.condition(node, scope)? == (node.name == "if") {
                    self.run(&node.children, scope, out, parent_attrs)?;
                }
                Ok(())
            }
            "insert_block" => {
                let name = self.text_of(node.attr("name").unwrap_or(""), scope)?;
                let Some(block) = self.find_block(scope, &name) else {
                    return Err(Stop::Err {
                        code: "macro",
                        message: format!("no block named {name}"),
                        path: None,
                        arg: None,
                    });
                };
                self.depth += 1;
                let res = if self.depth > MAX_DEPTH {
                    Err(Stop::Err {
                        code: "macro",
                        message: format!("the block {name} nests more than {MAX_DEPTH} deep: a macro or include calls itself"),
                        path: None,
                        arg: None,
                    })
                } else {
                    self.run(&block, scope, out, parent_attrs)
                };
                self.depth -= 1;
                res
            }
            "element" => {
                let el_name = self.text_of(node.attr("name").unwrap_or(""), scope)?;
                let mut el = XmlNode::new(el_name, None);
                for (k, v) in &node.attrs {
                    if k != "name" {
                        let tv = self.text_of(v, scope)?;
                        el.set_attr(k.clone(), tv);
                    }
                }
                let mut el_attrs = std::mem::take(&mut el.attrs);
                let mut el_children = Vec::new();
                self.run(&node.children, scope, &mut el_children, Some(&mut el_attrs))?;
                el.attrs = el_attrs;
                el.children = el_children;
                out.push(el);
                Ok(())
            }
            "attribute" => {
                if let Some(pa) = parent_attrs {
                    let k = self.text_of(node.attr("name").unwrap_or(""), scope)?;
                    let v = self.text_of(node.attr("value").unwrap_or(""), scope)?;
                    if let Some(existing) = pa.iter_mut().find(|(ek, _)| ek == &k) {
                        existing.1 = v;
                    } else {
                        pa.push((k, v));
                    }
                }
                Ok(())
            }
            "call" => {
                let mname = self.text_of(node.attr("macro").unwrap_or(""), scope)?;
                self.call_macro(&mname, node, scope, out, parent_attrs)
            }
            _ => self.call_macro(&node.name, node, scope, out, parent_attrs),
        }
    }

    fn run(
        &mut self,
        nodes: &[XmlNode],
        scope: usize,
        out: &mut Vec<XmlNode>,
        mut parent_attrs: Option<&mut Vec<(String, String)>>,
    ) -> Result<(), Stop> {
        for node in nodes {
            if node.prefix.as_deref() == Some("xacro") {
                self.xacro_element(node, scope, out, parent_attrs.as_deref_mut())?;
                continue;
            }
            let mut el = XmlNode::new(node.name.clone(), node.prefix.clone());
            for (k, v) in &node.attrs {
                let tv = self.text_of(v, scope)?;
                el.set_attr(k.clone(), tv);
            }
            el.text = if !node.text.trim().is_empty() {
                self.text_of(&node.text, scope)?
            } else {
                node.text.clone()
            };
            let mut el_attrs = std::mem::take(&mut el.attrs);
            let mut el_children = Vec::new();
            self.run(&node.children, scope, &mut el_children, Some(&mut el_attrs))?;
            el.attrs = el_attrs;
            el.children = el_children;
            out.push(el);
        }
        Ok(())
    }
}

pub fn expand_xacro_step(
    root: &str,
    paths: &[String],
    packages: HashMap<String, String>,
    args: Vec<(String, String)>,
    files: &HashMap<String, CachedFile>,
    yamls: &HashMap<String, CachedYaml>,
) -> ExpandStep {
    let mut builtins = python_builtins();
    builtins.insert("load_yaml".into(), XVal::Builtin(BuiltinFn::LoadYaml));
    builtins.insert(
        "xacro".into(),
        XVal::Dict(vec![
            ("load_yaml".into(), XVal::Builtin(BuiltinFn::LoadYaml)),
            ("arg".into(), XVal::Builtin(BuiltinFn::XacroArg)),
            ("print_location".into(), XVal::Builtin(BuiltinFn::NoopNull)),
            ("message".into(), XVal::Builtin(BuiltinFn::NoopNull)),
            ("warning".into(), XVal::Builtin(BuiltinFn::NoopNull)),
            ("dotify".into(), XVal::Builtin(BuiltinFn::Dotify)),
        ]),
    );

    let mut exp = Expander {
        paths,
        packages,
        files,
        yamls,
        arg_values: args,
        declared: HashSet::new(),
        scopes: vec![Scope::new(None)],
        dirs: vec![dir_of(root)],
        depth: 0,
        builtins,
    };

    let mut robot = XmlNode::new("robot", None);
    let step_res = (|| -> Result<(), Stop> {
        let doc = exp.parse_file(root)?;
        if doc.name != "robot" {
            return Err(Stop::Err {
                code: "not-xml",
                message: format!("the root element of {root} is <{}>, not <robot>", doc.name),
                path: None,
                arg: None,
            });
        }
        let mut r_attrs = Vec::new();
        let mut r_children = Vec::new();
        exp.run(&doc.children, 0, &mut r_children, Some(&mut r_attrs))?;
        for (k, v) in &doc.attrs {
            if k != "xacro" {
                let tv = exp.text_of(v, 0)?;
                if let Some(existing) = r_attrs.iter_mut().find(|(ek, _)| ek == k) {
                    existing.1 = tv;
                } else {
                    r_attrs.push((k.clone(), tv));
                }
            }
        }
        robot.attrs = r_attrs;
        robot.children = r_children;
        Ok(())
    })();

    match step_res {
        Ok(()) => {
            let used: Vec<(String, String)> = exp
                .arg_values
                .into_iter()
                .filter(|(k, _)| exp.declared.contains(k))
                .collect();
            ExpandStep::Done { robot, args: used }
        }
        Err(Stop::NeedFile(p)) => ExpandStep::NeedFile(p),
        Err(Stop::NeedYaml(p)) => ExpandStep::NeedYaml(p),
        Err(Stop::Err { code, message, path, arg }) => ExpandStep::Error {
            code,
            message,
            path,
            arg,
            args: exp.arg_values,
        },
    }
}

pub fn expand_step_to_json(step: ExpandStep) -> JsonVal {
    match step {
        ExpandStep::Done { robot, args } => JsonVal::obj(vec![
            ("status", JsonVal::Str("ok".into())),
            ("robot", xml_to_json(&robot)),
            (
                "args",
                JsonVal::Obj(args.into_iter().map(|(k, v)| (k, JsonVal::Str(v))).collect()),
            ),
        ]),
        ExpandStep::NeedFile(path) => JsonVal::obj(vec![
            ("status", JsonVal::Str("need-file".into())),
            ("path", JsonVal::Str(path)),
        ]),
        ExpandStep::NeedYaml(path) => JsonVal::obj(vec![
            ("status", JsonVal::Str("need-yaml".into())),
            ("path", JsonVal::Str(path)),
        ]),
        ExpandStep::Error { code, message, path, arg, args } => {
            let mut entries = vec![
                ("status", JsonVal::Str("error".into())),
                ("code", JsonVal::Str(code.into())),
                ("message", JsonVal::Str(message)),
                (
                    "args",
                    JsonVal::Obj(args.into_iter().map(|(k, v)| (k, JsonVal::Str(v))).collect()),
                ),
            ];
            if let Some(p) = path {
                entries.push(("path", JsonVal::Str(p)));
            }
            if let Some(a) = arg {
                entries.push(("arg", JsonVal::Str(a)));
            }
            JsonVal::obj(entries)
        }
    }
}
