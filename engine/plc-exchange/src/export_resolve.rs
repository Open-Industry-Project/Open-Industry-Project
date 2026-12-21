//! Export-facing AST type resolver, constant folder, generic function
//! specializer, and source rewriter (`exportAst.ts` + `genericFunctions.ts`
//! + `genericInference.ts` + `exportGenerics.ts` + `foldedCapacities`).

use crate::export_ast::{
    AliasDef, Ast, DEFAULT_STRING_LEN, DataType, Decl, EnumDef, ExpTok, Expr, FbDef, FuncDef,
    GenericCallSite, GenericInstanceMeta, GenericTemplateMeta, Initializer, InterfaceDef,
    MethodDef, SourcePos, Stmt, StructDef, SubrangeDef, TokKind, func_params, ident_key,
    is_char_scalar, is_fb_builtin_name, is_scalar_name, is_string_scalar, lex_export,
    parse_export_ast, u16_slice, visit_expr_mut, visit_init_mut, visit_stmts_mut,
};
use oip_plc_compiler::diagram_source::formals as builtin_formals;
use oip_plc_compiler::function_source::{members as generic_family_mask, reserved as is_reserved_std};
use oip_plc_compiler::generics::plan as plan_generic;
use oip_plc_compiler::query::structure::{SCALAR_TYPES, calendar_canonical};
use std::collections::{HashMap, HashSet, VecDeque};

// ---------------------------------------------------------------------------
// Constant integer folding & foldedCapacities
// ---------------------------------------------------------------------------

pub fn fold_int(e: &Expr, env: &HashMap<String, i64>) -> Option<i64> {
    match e {
        Expr::Num {
            value,
            real: false,
            big,
            ..
        } => big
            .as_deref()
            .and_then(|s| s.parse::<i64>().ok())
            .or(Some(*value as i64)),
        Expr::Var {
            name,
            qualifier: None,
            ref_count: 0,
            ..
        } => env.get(&ident_key(name)).copied(),
        Expr::Unary { op, expr, .. } => {
            let v = fold_int(expr, env)?;
            match op.as_str() {
                "NEG" => Some(-v),
                "POS" => Some(v),
                _ => Some(!v),
            }
        }
        Expr::Binary {
            op, left, right, ..
        } => {
            let a = fold_int(left, env)?;
            let b = fold_int(right, env)?;
            match op.as_str() {
                "+" => a.checked_add(b),
                "-" => a.checked_sub(b),
                "*" => a.checked_mul(b),
                "/" if b != 0 => Some(a / b),
                "MOD" if b != 0 => Some(a % b),
                _ => None,
            }
        }
        _ => None,
    }
}

fn has_non_literal_string_capacity(source: &str) -> bool {
    let bytes = source.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    while i < n {
        if i + 6 <= n
            && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_'))
        {
            let rest = &bytes[i..];
            let slen = if rest.len() >= 7 && rest[..7].eq_ignore_ascii_case(b"WSTRING") {
                7
            } else if rest.len() >= 6 && rest[..6].eq_ignore_ascii_case(b"STRING") {
                6
            } else {
                0
            };
            if slen > 0 {
                let mut k = i + slen;
                while k < n && (bytes[k] == b' ' || bytes[k] == b'\t') {
                    k += 1;
                }
                if k < n && (bytes[k] == b'[' || bytes[k] == b'(') {
                    let close = if bytes[k] == b'[' { b']' } else { b')' };
                    let mut p = k + 1;
                    while p < n && (bytes[p] == b' ' || bytes[p] == b'\t') {
                        p += 1;
                    }
                    let d0 = p;
                    while p < n && bytes[p].is_ascii_digit() {
                        p += 1;
                    }
                    let d1 = p;
                    while p < n && (bytes[p] == b' ' || bytes[p] == b'\t') {
                        p += 1;
                    }
                    if d1 == d0 || bytes.get(p) != Some(&close) {
                        return true;
                    }
                }
            }
        }
        i += 1;
    }
    false
}

/// Replace `STRING(MAX_LEN)` / `STRING[MAX_LEN]` constant expressions with integer `[N]`.
pub fn folded_capacities(source: &str) -> String {
    if !has_non_literal_string_capacity(source) {
        return source.to_owned();
    }
    let Ok((units, _, ast)) = parse_export_ast(source) else {
        return source.to_owned();
    };
    if ast.capacities.is_empty() {
        return source.to_owned();
    }
    let mut env = HashMap::new();
    for g in &ast.globals {
        if !g.constant {
            continue;
        }
        if let Some(init) = &g.init
            && let Some(v) = fold_int(init, &env)
        {
            env.insert(ident_key(&g.name), v);
        }
    }
    let mut out = units;
    for &(start, end, ref expr) in ast.capacities.iter().rev() {
        if let Some(v) = fold_int(expr, &env)
            && start <= end
            && end <= out.len()
        {
            let rep: Vec<u16> = format!("[{v}]").encode_utf16().collect();
            out.splice(start..end, rep);
        }
    }
    String::from_utf16_lossy(&out)
}

// ---------------------------------------------------------------------------
// Type resolution & expression annotation
// ---------------------------------------------------------------------------

struct ExportEnv {
    structs: HashMap<String, StructDef>,
    enums: HashMap<String, EnumDef>,
    enum_members: HashMap<String, String>,
    subranges: HashMap<String, SubrangeDef>,
    aliases: HashMap<String, AliasDef>,
    ifaces: HashMap<String, InterfaceDef>,
    fbs: HashMap<String, FbDef>,
    funcs: HashMap<String, FuncDef>,
    globals: HashMap<String, Decl>,
    consts: HashMap<String, i64>,
}

fn fold_dims(t: &mut DataType, consts: &HashMap<String, i64>) {
    match t {
        DataType::Array(a) => {
            for d in &mut a.dims {
                if let Some(e) = &d.lo_expr
                    && let Some(v) = fold_int(e, consts)
                {
                    d.lo = v;
                }
                if let Some(e) = &d.hi_expr
                    && let Some(v) = fold_int(e, consts)
                {
                    d.hi = v;
                }
            }
            fold_dims(&mut a.elem, consts);
        }
        DataType::Ref { target, .. } => fold_dims(target, consts),
        _ => {}
    }
}

fn resolve_type(
    mut t: DataType,
    env: &ExportEnv,
    consts: &HashMap<String, i64>,
    out_range: &mut Option<SubrangeDef>,
    out_max_len: &mut Option<u32>,
    out_type_name: &mut Option<String>,
    depth: usize,
) -> DataType {
    if depth > 16 {
        return t;
    }
    match &mut t {
        DataType::Array(a) => {
            fold_dims(&mut DataType::Array(a.clone()), consts);
            for d in &mut a.dims {
                if let Some(e) = &d.lo_expr
                    && let Some(v) = fold_int(e, consts)
                {
                    d.lo = v;
                }
                if let Some(e) = &d.hi_expr
                    && let Some(v) = fold_int(e, consts)
                {
                    d.hi = v;
                }
            }
            let mut r = None;
            let mut em = a.elem_max_len;
            let mut etn = a.elem_type_name.clone();
            let elem = std::mem::replace(&mut *a.elem, DataType::Scalar("INT".to_owned()));
            *a.elem = resolve_type(elem, env, consts, &mut r, &mut em, &mut etn, depth + 1);
            if a.elem_max_len.is_none() {
                a.elem_max_len = em;
            }
            if a.elem_type_name.is_none() {
                a.elem_type_name = etn;
            }
            return t;
        }
        DataType::Ref { target, max_len } => {
            let mut r = None;
            let mut ml = *max_len;
            let mut tn = None;
            let inner = std::mem::replace(&mut **target, DataType::Scalar("INT".to_owned()));
            **target = resolve_type(inner, env, consts, &mut r, &mut ml, &mut tn, depth + 1);
            if max_len.is_none() {
                *max_len = ml;
            }
            return t;
        }
        _ => {}
    }
    let raw = match &t {
        DataType::UserFb(n) | DataType::Struct(n) => Some(n.as_str()),
        _ => None,
    };
    let Some(raw) = raw else {
        return t;
    };
    let key = ident_key(raw);
    if let Some(s) = env.structs.get(&key) {
        return DataType::Struct(s.name.clone());
    }
    if let Some(e) = env.enums.get(&key) {
        return DataType::Enum(e.name.clone());
    }
    if let Some(sr) = env.subranges.get(&key) {
        *out_range = Some(sr.clone());
        return DataType::Scalar(sr.base.clone());
    }
    if let Some(al) = env.aliases.get(&key) {
        if depth == 0 && out_type_name.is_none() {
            *out_type_name = Some(al.name.clone());
        }
        if let Some(ml) = al.max_len
            && out_max_len.is_none()
        {
            *out_max_len = Some(ml);
        }
        let mut ignored_name = None;
        let mut target = resolve_type(
            al.ty.clone(),
            env,
            consts,
            out_range,
            out_max_len,
            &mut ignored_name,
            depth + 1,
        );
        if let DataType::Array(ref mut arr) = target
            && arr.named.is_none()
        {
            arr.named = Some(al.name.clone());
        }
        return target;
    }
    if let Some(iface) = env.ifaces.get(&key) {
        return DataType::Interface(iface.name.clone());
    }
    if let Some(fb) = env.fbs.get(&key) {
        return DataType::UserFb(fb.name.clone());
    }
    if let Some(cal) = calendar_canonical(&key) {
        return DataType::Scalar(cal.to_owned());
    }
    if is_fb_builtin_name(&key) {
        return DataType::Scalar(key);
    }
    t
}

fn resolve_decl(d: &mut Decl, env: &ExportEnv, consts: &mut HashMap<String, i64>) {
    let mut range = d.range.clone();
    let mut max_len = d.max_len;
    let mut initial_type_name = d.initial_type_name.clone();
    let ty = std::mem::replace(&mut d.ty, DataType::Scalar("INT".to_owned()));
    d.ty = resolve_type(
        ty,
        env,
        consts,
        &mut range,
        &mut max_len,
        &mut initial_type_name,
        0,
    );
    d.range = range;
    if d.max_len.is_none() {
        d.max_len = max_len;
    }
    if d.initial_type_name.is_none() {
        d.initial_type_name = initial_type_name;
    }
    if d.constant
        && let Some(init) = &d.init
        && let Some(v) = fold_int(init, consts)
    {
        consts.insert(ident_key(&d.name), v);
    }
}

fn lookup_method<'a>(cls_name: &str, method_name: &str, env: &'a ExportEnv) -> Option<&'a MethodDef> {
    let mkey = ident_key(method_name);
    let mut queue = VecDeque::from([ident_key(cls_name)]);
    let mut seen = HashSet::new();
    while let Some(cur) = queue.pop_front() {
        if !seen.insert(cur.clone()) {
            continue;
        }
        if let Some(fb) = env.fbs.get(&cur) {
            if let Some(m) = fb.methods.iter().find(|x| ident_key(&x.name) == mkey) {
                return Some(m);
            }
            if let Some(ext) = &fb.extends {
                queue.push_back(ident_key(&ext.name));
            }
            continue;
        }
        if let Some(iface) = env.ifaces.get(&cur) {
            if let Some(m) = iface.methods.iter().find(|x| ident_key(&x.name) == mkey) {
                return Some(m);
            }
            for base in &iface.extends {
                queue.push_back(ident_key(&base.name));
            }
        }
    }
    None
}

fn resolve_field(
    container: &DataType,
    field_name: &str,
    env: &ExportEnv,
) -> Option<(DataType, Option<u32>, Option<String>)> {
    let fkey = ident_key(field_name);
    if let DataType::Struct(sname) = container {
        let s = env.structs.get(&ident_key(sname))?;
        let f = s.fields.iter().find(|x| ident_key(&x.name) == fkey)?;
        return Some((f.ty.clone(), f.max_len, None));
    }
    if let DataType::UserFb(fbname) = container {
        let mut cur = Some(ident_key(fbname));
        let mut seen = HashSet::new();
        while let Some(k) = cur {
            if !seen.insert(k.clone()) {
                break;
            }
            let Some(fb) = env.fbs.get(&k) else { break };
            if let Some(d) = fb.decls.iter().find(|x| ident_key(&x.name) == fkey) {
                return Some((
                    d.ty.clone(),
                    d.max_len,
                    d.range.as_ref().map(|r| r.name.clone()),
                ));
            }
            cur = fb.extends.as_ref().map(|e| ident_key(&e.name));
        }
    }
    None
}

fn expr_path(e: &Expr) -> Option<String> {
    match e {
        Expr::Var { name, .. } => Some(name.clone()),
        Expr::Member { obj, field, .. } => expr_path(obj).map(|b| format!("{b}.{field}")),
        Expr::Index { obj, indices, .. } => {
            let base = expr_path(obj)?;
            let idxs: Vec<String> = indices
                .iter()
                .map(|i| match i {
                    Expr::Num { value, .. } => format!("{}", *value as i64),
                    _ => String::new(),
                })
                .collect();
            Some(format!("{base}[{}]", idxs.join(",")))
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Generic function specialization (exact port of genericFunctions.ts + genericInference.ts)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct GenericArg {
    expr: Expr,
    exact: bool,
    max_len: Option<u32>,
    scalar: Option<String>,
    named: Option<String>,
}

#[derive(Clone)]
struct Binding {
    name: String,
    scalar: Option<String>,
    max_len: Option<u32>,
}

fn scalar_id(s: &str) -> Option<u32> {
    SCALAR_TYPES.iter().position(|&t| t == s).map(|i| i as u32)
}

fn family_members_mask(family: &str) -> Option<u32> {
    if family == "ANY_DERIVED" {
        return Some(0);
    }
    generic_family_mask(family)
}

fn leaf_type(mut t: &DataType) -> &DataType {
    loop {
        match t {
            DataType::Array(a) => t = &a.elem,
            DataType::Ref { target, .. } => t = target,
            _ => return t,
        }
    }
}

fn unresolved_type_key(t: &DataType) -> Option<String> {
    match t {
        DataType::UserFb(n) | DataType::Struct(n) => Some(ident_key(n)),
        _ => None,
    }
}

fn is_literal_tree(e: &Expr) -> bool {
    match e {
        Expr::Num { declared: None, .. } => true,
        Expr::Unary { expr, .. } => is_literal_tree(expr),
        Expr::Binary { left, right, .. } => is_literal_tree(left) && is_literal_tree(right),
        _ => false,
    }
}

fn op_code(op: &str) -> Option<u32> {
    match op {
        "=" | "<>" | "<" | "<=" | ">" | ">=" => Some(1),
        "AND" | "OR" | "XOR" => Some(2),
        "+" => Some(3),
        "-" => Some(4),
        "*" => Some(5),
        "/" => Some(6),
        "MOD" => Some(7),
        _ => None,
    }
}

fn write_literal(words: &mut Vec<u32>, e: &Expr) -> bool {
    match e {
        Expr::Num {
            value, real, big, ..
        } => {
            if !*real
                && value.fract() == 0.0
                && *value >= 0.0
                && *value <= 0x7fff_ffffu32 as f64
                && big.is_none()
            {
                words.push(0x8000_0000 + *value as u32);
                return true;
            }
            if let Some(b) = big
                && let Ok(n) = b.parse::<u64>()
            {
                let lo = n as u32;
                let hi = (n >> 32) as u32;
                words.extend([50, lo, hi]);
                return true;
            }
            let bits = value.to_bits();
            words.extend([if *real { 49 } else { 48 }, bits as u32, (bits >> 32) as u32]);
            true
        }
        Expr::Unary { op, expr, .. } => {
            if !write_literal(words, expr) {
                return false;
            }
            words.push(match op.as_str() {
                "POS" => 39,
                "NEG" => 40,
                _ => 41,
            });
            true
        }
        Expr::Binary {
            op, left, right, ..
        } => {
            let Some(code) = op_code(op) else {
                return false;
            };
            if !write_literal(words, left) || !write_literal(words, right) {
                return false;
            }
            words.push(31 + code);
            true
        }
        _ => false,
    }
}

fn generic_argument(
    param: &Decl,
    expr: &Expr,
    actual: &DataType,
    family: &str,
    range: Option<&str>,
) -> Result<GenericArg, String> {
    let mut t = actual;
    let mut declared = &param.ty;
    let mut max_len = expr.max_len();
    let mut peeled = false;
    loop {
        match (declared, t) {
            (DataType::Array(da), DataType::Array(ta)) => {
                declared = &da.elem;
                max_len = ta.elem_max_len;
                t = &ta.elem;
                peeled = true;
            }
            (DataType::Ref { target: dr, .. }, DataType::Ref { target: tr, max_len: tm }) => {
                declared = dr;
                max_len = *tm;
                t = tr;
                peeled = true;
            }
            _ => break,
        }
    }
    let exact = param.section != "VAR_INPUT" || peeled;
    if !declared.is_array() && !declared.is_ref() {
        if family == "ANY" || family == "ANY_DERIVED" {
            let named = match t {
                DataType::Struct(s) => Some(s.clone()),
                DataType::Enum(e) => Some(e.clone()),
                DataType::Array(a) => a.named.clone(),
                _ => range.map(str::to_owned),
            };
            if let Some(n) = named {
                return Ok(GenericArg {
                    expr: expr.clone(),
                    exact,
                    max_len,
                    scalar: None,
                    named: Some(n),
                });
            }
        }
        if let DataType::Scalar(s) = t
            && is_scalar_name(s)
        {
            return Ok(GenericArg {
                expr: expr.clone(),
                exact,
                max_len,
                scalar: Some(s.clone()),
                named: None,
            });
        }
    }
    Err(format!(
        "parameter '{}' needs {family}, got {}",
        param.name,
        actual.type_name()
    ))
}

fn choose_family(family: &str, args: &[GenericArg], call_name: &str) -> Result<Binding, String> {
    if args.is_empty() {
        return Err(format!(
            "cannot infer {family} for '{call_name}'. Supply a {family} argument"
        ));
    }
    let members_mask = family_members_mask(family).unwrap_or(0);
    let mut words = vec![members_mask];
    let mut names: HashMap<String, u32> = HashMap::new();
    for arg in args {
        let max_len = arg.max_len.unwrap_or(DEFAULT_STRING_LEN);
        let id = if let Some(n) = &arg.named {
            let k = ident_key(n);
            let next_id = SCALAR_TYPES.len() as u32 + names.len() as u32;
            *names.entry(k).or_insert(next_id)
        } else if let Some(s) = &arg.scalar {
            scalar_id(s).ok_or_else(|| format!("unknown scalar '{s}'"))?
        } else {
            return Err(format!("'{call_name}' needs one {family} type"));
        };
        let kind: u32 = if arg.exact {
            1
        } else if matches!(&arg.expr, Expr::Str { declared: None, .. }) {
            2
        } else if !is_literal_tree(&arg.expr) {
            0
        } else if matches!(
            &arg.expr,
            Expr::Num { value, real: false, big: None, .. } if *value == 0.0 || *value == 1.0
        ) {
            4
        } else {
            3
        };
        let len_slot = words.len() + 3;
        words.extend([id, kind, max_len, 0]);
        if kind >= 3 {
            let before = words.len();
            if !write_literal(&mut words, &arg.expr) {
                return Err(format!("'{call_name}' needs one {family} type"));
            }
            words[len_slot] = (words.len() - before) as u32;
        }
    }
    let result = plan_generic(&words);
    match result.first().copied() {
        Some(2) => Ok(Binding {
            name: args[0].named.clone().unwrap_or_default(),
            scalar: None,
            max_len: None,
        }),
        Some(1) => {
            let sc = SCALAR_TYPES
                .get(result[1] as usize)
                .ok_or_else(|| format!("invalid inferred scalar for '{call_name}'"))?;
            let sc_str = (*sc).to_owned();
            if !is_string_scalar(&sc_str) {
                Ok(Binding {
                    name: sc_str.clone(),
                    scalar: Some(sc_str),
                    max_len: None,
                })
            } else {
                let cap = result[2];
                let name = if is_char_scalar(&sc_str) || cap == DEFAULT_STRING_LEN {
                    sc_str.clone()
                } else {
                    format!("{sc_str}[{cap}]")
                };
                Ok(Binding {
                    name,
                    scalar: Some(sc_str),
                    max_len: Some(cap),
                })
            }
        }
        _ => {
            let got: Vec<&str> = args
                .iter()
                .map(|a| {
                    a.named
                        .as_deref()
                        .or(a.scalar.as_deref())
                        .unwrap_or("unknown")
                })
                .collect();
            Err(format!(
                "'{call_name}' needs one {family} type for these arguments, got {}",
                got.join(", ")
            ))
        }
    }
}

fn substitute_type(
    t: &mut DataType,
    types: &HashMap<String, Binding>,
    out_cap: &mut Option<u32>,
) {
    match t {
        DataType::Array(a) => {
            let mut cap = None;
            substitute_type(&mut a.elem, types, &mut cap);
            if let Some(c) = cap {
                a.elem_max_len = Some(c);
            }
        }
        DataType::Ref { target, max_len } => {
            let mut cap = None;
            substitute_type(target, types, &mut cap);
            if let Some(c) = cap {
                *max_len = Some(c);
            }
        }
        _ => {
            if let Some(k) = unresolved_type_key(t)
                && let Some(b) = types.get(&k)
            {
                if let Some(c) = b.max_len {
                    *out_cap = Some(c);
                }
                *t = match &b.scalar {
                    Some(sc) => DataType::Scalar(sc.clone()),
                    None => DataType::UserFb(b.name.clone()),
                };
            }
        }
    }
}

fn instantiate_generic(
    def: &FuncDef,
    new_name: String,
    types: &HashMap<String, Binding>,
) -> FuncDef {
    let mut copy = def.clone();
    let short = def.name.rsplit('.').next().unwrap_or(&def.name).to_owned();
    let type_map: HashMap<String, String> = types
        .iter()
        .map(|(k, b)| (k.clone(), b.name.clone()))
        .collect();
    copy.generic = Some(GenericInstanceMeta {
        short_name: short.clone(),
        types: type_map,
        calls: Vec::new(),
    });
    copy.name = new_name.clone();
    let mut rcap = None;
    substitute_type(&mut copy.ret, types, &mut rcap);
    if let Some(c) = rcap {
        copy.ret_max_len = Some(c);
    }
    for d in &mut copy.decls {
        let mut cap = None;
        substitute_type(&mut d.ty, types, &mut cap);
        if let Some(c) = cap {
            d.max_len = Some(c);
        }
    }
    let old_key = ident_key(&def.name);
    let short_key = ident_key(&short);
    let mut rename_expr = |e: &mut Expr| {
        if let Expr::Var {
            name,
            qualifier: None,
            ..
        } = e
            && ident_key(name) == old_key
        {
            *name = new_name.clone();
        }
    };
    let mut rename_for = |vname: &mut String, _pos: SourcePos| {
        if ident_key(vname) == short_key {
            *vname = new_name.clone();
        }
    };
    visit_stmts_mut(&mut copy.body, &mut rename_expr, &mut |_| {}, &mut rename_for);
    for d in &mut copy.decls {
        if let Some(init) = d.init.as_mut() {
            visit_expr_mut(init, &mut rename_expr);
        }
        if let Some(si) = d.struct_init.as_mut() {
            visit_init_mut(si, &mut rename_expr);
        }
        if let Some(ai) = d.array_init.as_mut() {
            for item in ai {
                visit_init_mut(item, &mut rename_expr);
            }
        }
    }
    copy
}

struct GenericTemplate {
    def: FuncDef,
    families: Vec<String>,
    param_families: Vec<Option<String>>,
    instances: HashMap<String, String>, // key -> specialized func key
}

struct GenericState {
    templates: HashMap<String, GenericTemplate>,
    taken: HashSet<String>,
    remaining: usize,
}

impl GenericState {
    fn fresh(&mut self, stem: &str, env: &ExportEnv) -> String {
        let short = stem.rsplit('.').next().unwrap_or(stem);
        let prefix = &stem[..stem.len() - short.len()];
        let mut name = short.to_owned();
        let mut idx = 2usize;
        while self.taken.contains(&ident_key(&name))
            || is_defined_type(&name, env)
            || is_builtin_func(&ident_key(&name))
        {
            name = format!("{short}_{idx}");
            idx += 1;
        }
        self.taken.insert(ident_key(&name));
        format!("{prefix}{name}")
    }
}

fn is_defined_type(name: &str, env: &ExportEnv) -> bool {
    let k = ident_key(name);
    env.structs.contains_key(&k)
        || env.enums.contains_key(&k)
        || env.subranges.contains_key(&k)
        || env.aliases.contains_key(&k)
        || env.ifaces.contains_key(&k)
        || env.fbs.contains_key(&k)
}

fn is_builtin_func(upper: &str) -> bool {
    if is_reserved_std(upper) || builtin_formals(upper).is_some() {
        return true;
    }
    // Check `<src>_TO_<dst>` conversion family
    let norm = upper
        .replace("DATE_AND_TIME", "DT")
        .replace("TIME_OF_DAY", "TOD");
    if let Some((a, b)) = norm.split_once("_TO_") {
        return is_scalar_name(a) && is_scalar_name(b);
    }
    false
}

fn is_standard_args_reordered(upper: &str, names: &[String]) -> bool {
    let extensible = matches!(
        upper,
        "ADD" | "MUL" | "MAX" | "MIN" | "CONCAT" | "GT" | "GE" | "EQ" | "LE" | "LT" | "MUX"
    );
    let inputs: &[&str] = match upper {
        "MUX" => &["K", "IN0", "IN1"],
        "ADD" | "MUL" | "MAX" | "MIN" | "CONCAT" | "GT" | "GE" | "EQ" | "LE" | "LT" | "SUB"
        | "DIV" | "NE" | "EXPT" | "FIND" => &["IN1", "IN2"],
        "LOWER_BOUND" | "UPPER_BOUND" => &["ARR", "DIM"],
        "LIMIT" => &["MN", "IN", "MX"],
        "SEL" => &["G", "IN0", "IN1"],
        "SHL" | "SHR" | "ROL" | "ROR" => &["IN", "N"],
        "LEFT" | "RIGHT" => &["IN", "L"],
        "MID" | "DELETE" => &["IN", "L", "P"],
        "INSERT" => &["IN1", "IN2", "P"],
        "REPLACE" => &["IN1", "IN2", "L", "P"],
        "CONCAT_DATE" | "CONCAT_LDATE" => &["YEAR", "MONTH", "DAY"],
        "CONCAT_TOD" | "CONCAT_LTOD" => &["HOUR", "MINUTE", "SECOND", "MILLISECOND"],
        "CONCAT_DT" | "CONCAT_LDT" => &[
            "YEAR",
            "MONTH",
            "DAY",
            "HOUR",
            "MINUTE",
            "SECOND",
            "MILLISECOND",
        ],
        _ if upper.starts_with("ADD_")
            || upper.starts_with("SUB_")
            || upper.starts_with("MUL_")
            || upper.starts_with("DIV_")
            || matches!(upper, "MULTIME" | "DIVTIME" | "CONCAT_DATE_TOD" | "CONCAT_DATE_LTOD" | "CONCAT_LDATE_LTOD") =>
        {
            &["IN1", "IN2"]
        }
        _ => &["IN"],
    };
    let mut given: HashMap<usize, usize> = HashMap::new();
    let mut count = if upper == "MUX" { 2 } else { inputs.len() };
    for (k, raw) in names.iter().enumerate() {
        let pin = ident_key(raw);
        let idx = if extensible && let Some(rest) = pin.strip_prefix("IN") {
            if let Ok(n) = rest.parse::<usize>() {
                if upper == "MUX" {
                    Some(n + 1)
                } else {
                    n.checked_sub(1)
                }
            } else {
                inputs.iter().position(|&p| p == pin)
            }
        } else {
            inputs.iter().position(|&p| p == pin)
        };
        let Some(i) = idx else {
            return false;
        };
        given.insert(i, k);
        count = count.max(i + 1);
    }
    for i in 0..count {
        if given.get(&i).copied() != Some(i) {
            return true;
        }
    }
    false
}

fn prepare_func(f: &mut FuncDef, env: &ExportEnv) {
    let mut local_consts = env.consts.clone();
    let mut ret_range = f.ret_range.clone();
    let mut ret_max_len = f.ret_max_len;
    let mut ret_type_name = f.ret_type_name.clone();
    let ret = std::mem::replace(&mut f.ret, DataType::Scalar("INT".to_owned()));
    f.ret = resolve_type(
        ret,
        env,
        &local_consts,
        &mut ret_range,
        &mut ret_max_len,
        &mut ret_type_name,
        0,
    );
    f.ret_range = ret_range;
    if f.ret_max_len.is_none() {
        f.ret_max_len = ret_max_len;
    }
    if f.ret_type_name.is_none() {
        f.ret_type_name = ret_type_name;
    }
    for d in &mut f.decls {
        resolve_decl(d, env, &mut local_consts);
    }
}

fn build_scope(
    decls: &[Decl],
    fb: Option<&FbDef>,
    env: &ExportEnv,
    result: Option<(&str, &DataType, Option<u32>, Option<&SubrangeDef>)>,
) -> HashMap<String, Decl> {
    let mut locals = HashMap::new();
    if let Some(fb) = fb {
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut cur = fb.extends.as_ref().map(|e| ident_key(&e.name));
        while let Some(k) = cur {
            if !seen.insert(k.clone()) {
                break;
            }
            if let Some(base) = env.fbs.get(&k) {
                chain.push(base);
                cur = base.extends.as_ref().map(|e| ident_key(&e.name));
            } else {
                break;
            }
        }
        for base in chain.into_iter().rev() {
            for d in &base.decls {
                locals.insert(ident_key(&d.name), d.clone());
            }
        }
        for d in &fb.decls {
            locals.insert(ident_key(&d.name), d.clone());
        }
    }
    for d in decls {
        locals.insert(ident_key(&d.name), d.clone());
    }
    if let Some((rname, rty, rmax, rrange)) = result {
        locals.insert(
            ident_key(rname),
            Decl {
                name: rname.to_owned(),
                ty: rty.clone(),
                section: "VAR".to_owned(),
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
                range: rrange.cloned(),
                initial_type_name: None,
                block: None,
                pos: SourcePos::default(),
            },
        );
    }
    locals
}

fn unwrap_ref(
    mut cur: Option<DataType>,
    count: u32,
    out_max_len: &mut Option<u32>,
    out_t: &mut Option<String>,
) -> Option<DataType> {
    for _ in 0..count {
        match cur {
            Some(DataType::Ref { target, max_len }) => {
                if let Some(ml) = max_len {
                    *out_max_len = Some(ml);
                }
                cur = Some(*target);
            }
            _ => break,
        }
    }
    if let Some(DataType::Scalar(s)) = &cur
        && is_scalar_name(s)
    {
        *out_t = Some(s.clone());
    }
    cur
}

struct Resolver {
    env: ExportEnv,
    generics: Option<GenericState>,
    checked_funcs: HashSet<String>,
    new_func_order: Vec<String>,
    top_generic_calls: Vec<GenericCallSite>,
}

impl Resolver {
    fn infer_expr(
        &mut self,
        e: &mut Expr,
        locals: &HashMap<String, Decl>,
        owner: Option<&str>,
    ) -> Result<Option<DataType>, String> {
        match e {
            Expr::Bool { t, .. } => {
                *t = Some("BOOL".to_owned());
                Ok(Some(DataType::Scalar("BOOL".to_owned())))
            }
            Expr::Num {
                real,
                declared,
                t,
                ..
            } => {
                let sc = declared
                    .clone()
                    .unwrap_or_else(|| if *real { "REAL" } else { "INT" }.to_owned());
                *t = Some(sc.clone());
                Ok(Some(DataType::Scalar(sc)))
            }
            Expr::Str {
                declared,
                wide,
                t,
                ..
            } => {
                let sc = declared
                    .clone()
                    .unwrap_or_else(|| if *wide { "WSTRING" } else { "STRING" }.to_owned());
                *t = Some(sc.clone());
                Ok(Some(DataType::Scalar(sc)))
            }
            Expr::Var {
                name,
                qualifier,
                ref_count,
                global,
                const_value,
                max_len,
                range,
                enum_name,
                t,
                ..
            } => {
                if let Some(q) = qualifier
                    && let Some(en) = self.env.enums.get(&ident_key(q))
                {
                    *enum_name = Some(en.name.clone());
                    *t = Some("INT".to_owned());
                    return Ok(Some(DataType::Enum(en.name.clone())));
                }
                let key = ident_key(name);
                if let Some(local) = locals.get(&key) {
                    if let Some(r) = &local.range {
                        *range = Some(r.name.clone());
                    }
                    if let Some(ml) = local.max_len {
                        *max_len = Some(ml);
                    }
                    if let DataType::Enum(en) = &local.ty {
                        *enum_name = Some(en.clone());
                    }
                    return Ok(unwrap_ref(Some(local.ty.clone()), *ref_count, max_len, t));
                }
                if let Some(glob) = self.env.globals.get(&key) {
                    *global = true;
                    if glob.constant {
                        *const_value = true;
                    }
                    if let Some(r) = &glob.range {
                        *range = Some(r.name.clone());
                    }
                    if let Some(ml) = glob.max_len {
                        *max_len = Some(ml);
                    }
                    if let DataType::Enum(en) = &glob.ty {
                        *enum_name = Some(en.clone());
                    }
                    return Ok(unwrap_ref(Some(glob.ty.clone()), *ref_count, max_len, t));
                }
                if key == "NULL" {
                    return Ok(None);
                }
                if let Some(en_name) = self.env.enum_members.get(&key) {
                    *enum_name = Some(en_name.clone());
                    *t = Some("INT".to_owned());
                    return Ok(Some(DataType::Enum(en_name.clone())));
                }
                Ok(None)
            }
            Expr::Member {
                obj,
                field,
                ref_count,
                max_len,
                range,
                t,
                ..
            } => {
                let Some(obj_t) = self.infer_expr(obj, locals, owner)? else {
                    return Ok(None);
                };
                let Some((fty, fml, fr)) = resolve_field(&obj_t, field, &self.env) else {
                    return Ok(None);
                };
                if let Some(r) = fr {
                    *range = Some(r);
                }
                if let Some(ml) = fml {
                    *max_len = Some(ml);
                }
                Ok(unwrap_ref(Some(fty), *ref_count, max_len, t))
            }
            Expr::Bit { obj, t, .. } => {
                self.infer_expr(obj, locals, owner)?;
                *t = Some("BOOL".to_owned());
                Ok(Some(DataType::Scalar("BOOL".to_owned())))
            }
            Expr::Index {
                obj,
                indices,
                ref_count,
                max_len,
                t,
                ..
            } => {
                let obj_t = self.infer_expr(obj, locals, owner)?;
                for ix in indices {
                    self.infer_expr(ix, locals, owner)?;
                }
                if let Some(DataType::Array(a)) = obj_t {
                    if let Some(ml) = a.elem_max_len {
                        *max_len = Some(ml);
                    }
                    return Ok(unwrap_ref(Some(*a.elem), *ref_count, max_len, t));
                }
                Ok(None)
            }
            Expr::IsRef { obj, t, .. } => {
                self.infer_expr(obj, locals, owner)?;
                *t = Some("BOOL".to_owned());
                Ok(Some(DataType::Scalar("BOOL".to_owned())))
            }
            Expr::Unary { expr, t, .. } => {
                let inner = self.infer_expr(expr, locals, owner)?;
                if let Some(DataType::Scalar(s)) = &inner
                    && is_scalar_name(s)
                {
                    *t = Some(s.clone());
                }
                Ok(inner)
            }
            Expr::Binary {
                op,
                left,
                right,
                t,
                pos,
            } => {
                let is_null_var = |x: &Expr| -> bool {
                    matches!(x, Expr::Var { name, qualifier: None, ref_count: 0, .. }
                        if ident_key(name) == "NULL"
                        && !locals.contains_key("NULL")
                        && !self.env.globals.contains_key("NULL"))
                };
                let left_null = is_null_var(left);
                let right_null = is_null_var(right);
                if (op == "=" || op == "<>") && (left_null || right_null) {
                    let mut other = if left_null {
                        (**right).clone()
                    } else {
                        (**left).clone()
                    };
                    self.infer_expr(&mut other, locals, owner)?;
                    let p = *pos;
                    let is_eq = op == "=";
                    let isref = Expr::IsRef {
                        obj: Box::new(other),
                        null_first: left_null,
                        t: Some("BOOL".to_owned()),
                        pos: p,
                    };
                    *e = if is_eq {
                        Expr::Unary {
                            op: "NOT".to_owned(),
                            expr: Box::new(isref),
                            t: Some("BOOL".to_owned()),
                            pos: p,
                        }
                    } else {
                        isref
                    };
                    return Ok(Some(DataType::Scalar("BOOL".to_owned())));
                }
                let lt = self.infer_expr(left, locals, owner)?;
                let rt = self.infer_expr(right, locals, owner)?;
                if matches!(op.as_str(), "=" | "<>" | "<" | "<=" | ">" | ">=") {
                    *t = Some("BOOL".to_owned());
                    return Ok(Some(DataType::Scalar("BOOL".to_owned())));
                }
                if op == "-"
                    && lt.as_ref().and_then(DataType::scalar_name) == Some("DATE")
                    && rt.as_ref().and_then(DataType::scalar_name) == Some("DATE")
                {
                    *t = Some("TIME".to_owned());
                    return Ok(Some(DataType::Scalar("TIME".to_owned())));
                }
                let res = lt
                    .as_ref()
                    .and_then(DataType::scalar_name)
                    .filter(|s| is_scalar_name(s))
                    .or_else(|| {
                        rt.as_ref()
                            .and_then(DataType::scalar_name)
                            .filter(|s| is_scalar_name(s))
                    })
                    .map(str::to_owned);
                if let Some(r) = res {
                    *t = Some(r.clone());
                    return Ok(Some(DataType::Scalar(r)));
                }
                Ok(None)
            }
            Expr::Call {
                name,
                args,
                names,
                slots,
                reordered,
                max_len,
                t,
                pos,
                ..
            } => {
                let upper = ident_key(name);
                if upper == "REF" && args.len() == 1 {
                    let Some(target_t) = self.infer_expr(&mut args[0], locals, owner)? else {
                        return Ok(None);
                    };
                    let ml = args[0].max_len();
                    return Ok(Some(DataType::Ref {
                        target: Box::new(target_t),
                        max_len: ml,
                    }));
                }
                if self
                    .generics
                    .as_ref()
                    .is_some_and(|g| g.templates.contains_key(&upper))
                {
                    let (params, families, param_families, tmpl_def) = {
                        let tmpl = &self.generics.as_ref().unwrap().templates[&upper];
                        (
                            func_params(&tmpl.def).into_iter().cloned().collect::<Vec<_>>(),
                            tmpl.families.clone(),
                            tmpl.param_families.clone(),
                            tmpl.def.clone(),
                        )
                    };
                    let computed_slots: Option<Vec<isize>> = names.as_ref().map(|ns| {
                        ns.iter()
                            .map(|n| {
                                params
                                    .iter()
                                    .position(|p| ident_key(&p.name) == ident_key(n))
                                    .map_or(-1, |idx| idx as isize)
                            })
                            .collect()
                    });
                    *slots = computed_slots.clone();
                    let mut groups: HashMap<String, Vec<GenericArg>> = families
                        .iter()
                        .map(|f| (f.clone(), Vec::new()))
                        .collect();
                    for (i, arg) in args.iter_mut().enumerate() {
                        let slot = computed_slots
                            .as_ref()
                            .and_then(|s| s.get(i).copied())
                            .unwrap_or(i as isize);
                        let actual = self.infer_expr(arg, locals, owner)?;
                        if slot < 0 {
                            continue;
                        }
                        let slot = slot as usize;
                        let Some(Some(family)) = param_families.get(slot) else {
                            continue;
                        };
                        let Some(actual) = actual else {
                            continue; // NULL cannot select a referenced type
                        };
                        let param = &params[slot];
                        let range = match arg {
                            Expr::Call { name: cn, .. } => self
                                .env
                                .funcs
                                .get(&ident_key(cn))
                                .and_then(|f| f.ret_range.as_ref())
                                .map(|r| r.name.as_str()),
                            ref other => other.range_name(),
                        };
                        let garg = generic_argument(param, arg, &actual, family, range)?;
                        groups.get_mut(family).unwrap().push(garg);
                    }
                    let mut chosen: HashMap<String, Binding> = HashMap::new();
                    let mut key_parts = Vec::with_capacity(families.len());
                    for f in &families {
                        let b = choose_family(f, &groups[f], &tmpl_def.name)?;
                        key_parts.push(b.name.clone());
                        chosen.insert(f.clone(), b);
                    }
                    let spec_key = key_parts.join("|");
                    let existing = self.generics.as_ref().unwrap().templates[&upper]
                        .instances
                        .get(&spec_key)
                        .cloned();
                    let active_key = if let Some(ek) = existing {
                        ek
                    } else {
                        let mut g = self.generics.take().unwrap();
                        if g.remaining == 0 {
                            self.generics = Some(g);
                            return Err("Too many generic function instances in this program".to_owned());
                        }
                        g.remaining -= 1;
                        let suffix: String = spec_key
                            .replace(']', "")
                            .chars()
                            .map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '_' })
                            .collect();
                        let fresh_name = g.fresh(&format!("{}_{suffix}", tmpl_def.name), &self.env);
                        let mut inst = instantiate_generic(&tmpl_def, fresh_name, &chosen);
                        prepare_func(&mut inst, &self.env);
                        let ikey = ident_key(&inst.name);
                        g.templates
                            .get_mut(&upper)
                            .unwrap()
                            .instances
                            .insert(spec_key, ikey.clone());
                        self.generics = Some(g);
                        self.env.funcs.insert(ikey.clone(), inst);
                        self.new_func_order.push(ikey.clone());
                        ikey
                    };

                    let active_name = self.env.funcs[&active_key].name.clone();
                    *name = active_name.clone();
                    let site = GenericCallSite {
                        offset: pos.offset,
                        name: active_name.clone(),
                    };
                    if let Some(own) = owner
                        && let Some(own_fn) = self.env.funcs.get_mut(&ident_key(own))
                        && let Some(meta) = own_fn.generic.as_mut()
                    {
                        meta.calls.push(site);
                    } else {
                        self.top_generic_calls.push(site);
                    }

                    if self.checked_funcs.insert(active_key.clone()) {
                        let mut active = self.env.funcs.get(&active_key).unwrap().clone();
                        let fn_scope = build_scope(
                            &active.decls,
                            None,
                            &self.env,
                            Some((
                                &active.name,
                                &active.ret,
                                active.ret_max_len,
                                active.ret_range.as_ref(),
                            )),
                        );
                        for d in &mut active.decls {
                            if let Some(init) = d.init.as_mut() {
                                self.infer_expr(init, &fn_scope, Some(&active.name))?;
                            }
                        }
                        let aname = active.name.clone();
                        self.walk_body(&mut active.body, &fn_scope, Some(&aname))?;
                        // Preserve calls added into active.generic during recursive checking
                        if let Some(existing) = self.env.funcs.get_mut(&active_key) {
                            let recorded_calls = existing
                                .generic
                                .as_ref()
                                .map(|m| m.calls.clone())
                                .unwrap_or_default();
                            if let Some(meta) = active.generic.as_mut() {
                                meta.calls = recorded_calls;
                            }
                            *existing = active;
                        }
                    }

                    let active_ref = &self.env.funcs[&active_key];
                    if let Some(ml) = active_ref.ret_max_len {
                        *max_len = Some(ml);
                    }
                    if let DataType::Scalar(s) = &active_ref.ret
                        && is_scalar_name(s)
                    {
                        *t = Some(s.clone());
                    }
                    return Ok(Some(active_ref.ret.clone()));
                }

                if let Some(def) = self.env.funcs.get(&upper).cloned() {
                    let params = func_params(&def);
                    if let Some(ns) = names {
                        *slots = Some(
                            ns.iter()
                                .map(|n| {
                                    params
                                        .iter()
                                        .position(|p| ident_key(&p.name) == ident_key(n))
                                        .map_or(-1, |idx| idx as isize)
                                })
                                .collect(),
                        );
                    }
                    for arg in args.iter_mut() {
                        self.infer_expr(arg, locals, owner)?;
                    }
                    if let Some(ml) = def.ret_max_len {
                        *max_len = Some(ml);
                    }
                    if let DataType::Scalar(s) = &def.ret
                        && is_scalar_name(s)
                    {
                        *t = Some(s.clone());
                    }
                    return Ok(Some(def.ret));
                }

                if let Some(ns) = names
                    && is_builtin_func(&upper)
                    && is_standard_args_reordered(&upper, ns)
                {
                    *reordered = true;
                }
                for arg in args.iter_mut() {
                    self.infer_expr(arg, locals, owner)?;
                }
                if let Some(idx) = upper.find("_TO_") {
                    let dst = &upper[idx + 4..];
                    if is_scalar_name(dst) {
                        *t = Some(dst.to_owned());
                        return Ok(Some(DataType::Scalar(dst.to_owned())));
                    }
                }
                if matches!(
                    upper.as_str(),
                    "CONCAT" | "LEFT" | "RIGHT" | "MID" | "INSERT" | "DELETE" | "REPLACE"
                ) {
                    let first_w = args.first().and_then(Expr::scalar_t) == Some("WSTRING");
                    let sc = if first_w { "WSTRING" } else { "STRING" }.to_owned();
                    *t = Some(sc.clone());
                    return Ok(Some(DataType::Scalar(sc)));
                }
                Ok(None)
            }
            Expr::MCall {
                obj,
                method,
                args,
                cls,
                sig_outputs,
                t,
                ..
            } => {
                let obj_t = self.infer_expr(obj, locals, owner)?;
                let cls_name = match &obj_t {
                    Some(DataType::UserFb(n)) | Some(DataType::Interface(n)) => Some(n.clone()),
                    _ => None,
                };
                let mut ret = None;
                if let Some(cname) = cls_name {
                    *cls = Some(cname.clone());
                    if let Some(sig) = lookup_method(&cname, method, &self.env) {
                        let outs: Vec<String> = sig
                            .decls
                            .iter()
                            .filter(|d| d.section == "VAR_OUTPUT")
                            .map(|d| ident_key(&d.name))
                            .collect();
                        *sig_outputs = Some(outs);
                        if let Some(r) = &sig.ret {
                            if let DataType::Scalar(s) = r
                                && is_scalar_name(s)
                            {
                                *t = Some(s.clone());
                            }
                            ret = Some(r.clone());
                        }
                    }
                }
                for a in args {
                    self.infer_expr(&mut a.value, locals, owner)?;
                }
                Ok(ret)
            }
            Expr::This { .. } => Ok(None),
        }
    }

    fn walk_body(
        &mut self,
        stmts: &mut [Stmt],
        locals: &HashMap<String, Decl>,
        owner: Option<&str>,
    ) -> Result<(), String> {
        for s in stmts {
            match s {
                Stmt::Assign {
                    target,
                    value,
                    anonymous_array_copy,
                    ..
                } => {
                    let target_t = self.infer_expr(target, locals, owner)?;
                    self.infer_expr(value, locals, owner)?;
                    if let Some(DataType::Array(a)) = target_t
                        && a.named.is_none()
                    {
                        *anonymous_array_copy = true;
                    }
                }
                Stmt::FbCall { target, args, .. } => {
                    self.infer_expr(target, locals, owner)?;
                    for a in args {
                        self.infer_expr(&mut a.value, locals, owner)?;
                    }
                }
                Stmt::Invoke { call, .. } => {
                    self.infer_expr(call, locals, owner)?;
                }
                Stmt::Assert { cond, .. } => {
                    self.infer_expr(cond, locals, owner)?;
                }
                Stmt::If {
                    branches,
                    else_body,
                    ..
                } => {
                    for br in branches {
                        self.infer_expr(&mut br.cond, locals, owner)?;
                        self.walk_body(&mut br.body, locals, owner)?;
                    }
                    if let Some(eb) = else_body {
                        self.walk_body(eb, locals, owner)?;
                    }
                }
                Stmt::Case {
                    selector,
                    cases,
                    else_body,
                    ..
                } => {
                    self.infer_expr(selector, locals, owner)?;
                    for br in cases {
                        self.walk_body(&mut br.body, locals, owner)?;
                    }
                    if let Some(eb) = else_body {
                        self.walk_body(eb, locals, owner)?;
                    }
                }
                Stmt::For {
                    var_name,
                    v_global,
                    from,
                    to,
                    by,
                    body,
                    ..
                } => {
                    let vk = ident_key(var_name);
                    if !locals.contains_key(&vk) && self.env.globals.contains_key(&vk) {
                        *v_global = true;
                    }
                    self.infer_expr(from, locals, owner)?;
                    self.infer_expr(to, locals, owner)?;
                    if let Some(b) = by {
                        self.infer_expr(b, locals, owner)?;
                    }
                    self.walk_body(body, locals, owner)?;
                }
                Stmt::While { cond, body, .. } | Stmt::Repeat { body, cond, .. } => {
                    self.infer_expr(cond, locals, owner)?;
                    self.walk_body(body, locals, owner)?;
                }
                Stmt::Exit { .. } | Stmt::Continue { .. } | Stmt::Return { .. } => {}
            }
        }
        Ok(())
    }
}

pub fn checked_export_ast(source: &str) -> Result<(Vec<u16>, Vec<ExpTok>, Ast), String> {
    let (units, toks, mut ast) = parse_export_ast(source)?;

    let mut env = ExportEnv {
        structs: ast
            .type_defs
            .iter()
            .map(|s| (ident_key(&s.name), s.clone()))
            .collect(),
        enums: ast
            .enum_defs
            .iter()
            .map(|e| (ident_key(&e.name), e.clone()))
            .collect(),
        enum_members: HashMap::new(),
        subranges: ast
            .subrange_defs
            .iter()
            .map(|r| (ident_key(&r.name), r.clone()))
            .collect(),
        aliases: ast
            .alias_defs
            .iter()
            .map(|a| (ident_key(&a.name), a.clone()))
            .collect(),
        ifaces: ast
            .interface_defs
            .iter()
            .map(|i| (ident_key(&i.name), i.clone()))
            .collect(),
        fbs: ast
            .fb_defs
            .iter()
            .map(|f| (ident_key(&f.name), f.clone()))
            .collect(),
        funcs: ast
            .func_defs
            .iter()
            .map(|f| (ident_key(&f.name), f.clone()))
            .collect(),
        globals: HashMap::new(),
        consts: HashMap::new(),
    };
    for e in &ast.enum_defs {
        for m in &e.members {
            env.enum_members.insert(ident_key(&m.name), e.name.clone());
        }
    }
    for e in &mut ast.enum_defs {
        if let Some(Initializer::Expr(Expr::Var {
            name,
            qualifier,
            enum_name,
            t,
            ..
        })) = e.init.as_mut()
            && e.members.iter().any(|x| ident_key(&x.name) == ident_key(name))
        {
            *qualifier = Some(e.name.clone());
            *enum_name = Some(e.name.clone());
            *t = Some("INT".to_owned());
        }
    }

    let mut global_consts = HashMap::new();
    for g in &mut ast.globals {
        resolve_decl(g, &env, &mut global_consts);
        env.globals.insert(ident_key(&g.name), g.clone());
    }
    env.consts = global_consts;

    for s in &mut ast.type_defs {
        for f in &mut s.fields {
            let mut r = None;
            let mut ml = f.max_len;
            let mut tn = None;
            let ty = std::mem::replace(&mut f.ty, DataType::Scalar("INT".to_owned()));
            f.ty = resolve_type(ty, &env, &env.consts, &mut r, &mut ml, &mut tn, 0);
            if f.max_len.is_none() {
                f.max_len = ml;
            }
        }
        env.structs.insert(ident_key(&s.name), s.clone());
    }
    for al in &mut ast.alias_defs {
        fold_dims(&mut al.ty, &env.consts);
        if let DataType::Array(ref mut arr) = al.ty {
            let mut r = None;
            let mut em = arr.elem_max_len;
            let mut etn = arr.elem_type_name.clone();
            let elem = std::mem::replace(&mut *arr.elem, DataType::Scalar("INT".to_owned()));
            *arr.elem = resolve_type(elem, &env, &env.consts, &mut r, &mut em, &mut etn, 0);
            if arr.elem_max_len.is_none() {
                arr.elem_max_len = em;
            }
            if arr.elem_type_name.is_none() {
                arr.elem_type_name = etn;
            }
        }
        env.aliases.insert(ident_key(&al.name), al.clone());
    }

    // Identify generic function templates.
    let family_of = |t: &DataType, env: &ExportEnv| -> Option<String> {
        let key = unresolved_type_key(leaf_type(t))?;
        if family_members_mask(&key).is_some() && !is_defined_type(&key, env) {
            Some(key)
        } else {
            None
        }
    };

    let mut templates: HashMap<String, GenericTemplate> = HashMap::new();
    let mut template_keys: HashSet<String> = HashSet::new();
    for f in &ast.func_defs {
        let is_generic = family_of(&f.ret, &env).is_some()
            || f.decls.iter().any(|d| family_of(&d.ty, &env).is_some());
        if !is_generic {
            continue;
        }
        let params = func_params(f);
        let param_families: Vec<Option<String>> =
            params.iter().map(|d| family_of(&d.ty, &env)).collect();
        let mut families = Vec::new();
        for pf in param_families.iter().flatten() {
            if !families.contains(pf) {
                families.push(pf.clone());
            }
        }
        let key = ident_key(&f.name);
        ast.generic_templates.push(GenericTemplateMeta {
            name: f.name.clone(),
            pos: f.pos,
        });
        template_keys.insert(key.clone());
        templates.insert(
            key,
            GenericTemplate {
                def: f.clone(),
                families,
                param_families,
                instances: HashMap::new(),
            },
        );
    }

    let generics = if !templates.is_empty() {
        ast.func_defs
            .retain(|f| !template_keys.contains(&ident_key(&f.name)));
        let mut taken = HashSet::new();
        for tok in &toks {
            if tok.kind == TokKind::Ident {
                taken.insert(ident_key(&tok.value));
            }
        }
        Some(GenericState {
            templates,
            taken,
            remaining: 4096,
        })
    } else {
        None
    };

    for f in &mut ast.func_defs {
        prepare_func(f, &env);
        env.funcs.insert(ident_key(&f.name), f.clone());
    }
    for iface in &mut ast.interface_defs {
        let mut c = env.consts.clone();
        for m in &mut iface.methods {
            if let Some(r) = m.ret.take() {
                let mut sr = None;
                let mut ml = m.ret_max_len;
                let mut tn = None;
                m.ret = Some(resolve_type(r, &env, &c, &mut sr, &mut ml, &mut tn, 0));
            }
            for d in &mut m.decls {
                resolve_decl(d, &env, &mut c);
            }
        }
        env.ifaces.insert(ident_key(&iface.name), iface.clone());
    }
    for fb in &mut ast.fb_defs {
        let mut lc = env.consts.clone();
        for d in &mut fb.decls {
            resolve_decl(d, &env, &mut lc);
        }
        for m in &mut fb.methods {
            let mut mc = lc.clone();
            if let Some(r) = m.ret.take() {
                let mut sr = None;
                let mut ml = m.ret_max_len;
                let mut tn = None;
                m.ret = Some(resolve_type(r, &env, &mc, &mut sr, &mut ml, &mut tn, 0));
            }
            for d in &mut m.decls {
                resolve_decl(d, &env, &mut mc);
            }
        }
        env.fbs.insert(ident_key(&fb.name), fb.clone());
    }
    for p in &mut ast.program_defs {
        let mut lc = env.consts.clone();
        for d in &mut p.decls {
            resolve_decl(d, &env, &mut lc);
        }
    }
    let mut top_consts = env.consts.clone();
    for d in &mut ast.decls {
        resolve_decl(d, &env, &mut top_consts);
    }

    if let Some(cfg) = ast.configuration.as_mut() {
        let prog_map: HashMap<String, &crate::export_ast::ProgramDef> = ast
            .program_defs
            .iter()
            .map(|p| (ident_key(&p.name), p))
            .collect();
        let task_map: HashMap<String, String> = cfg
            .tasks
            .iter()
            .map(|t| (ident_key(&t.name), t.name.clone()))
            .collect();
        for t in &mut cfg.tasks {
            for a in &t.args {
                let k = ident_key(&a.name);
                if k == "INTERVAL"
                    && let Expr::Num { value, .. } = &a.value
                {
                    t.period_ms = Some(*value);
                }
                if k == "PRIORITY"
                    && let Expr::Num { value, .. } = &a.value
                {
                    t.priority = Some(*value as u32);
                }
            }
        }
        for p in &mut cfg.programs {
            let Some(ty) = &p.ty else { continue };
            let Some(def) = prog_map.get(&ident_key(ty)) else {
                continue;
            };
            let decls: HashMap<String, &Decl> =
                def.decls.iter().map(|d| (ident_key(&d.name), d)).collect();
            for c in &mut p.connections {
                let Some(d) = decls.get(&ident_key(&c.name)) else {
                    continue;
                };
                c.name = d.name.clone();
                if d.section == "VAR_IN_OUT"
                    && let Some(raw_path) = expr_path(&c.value)
                {
                    let path = if !raw_path.contains('.') && !raw_path.contains('[') {
                        env.globals
                            .get(&ident_key(&raw_path))
                            .map_or(raw_path.clone(), |g| g.name.clone())
                    } else {
                        raw_path
                    };
                    c.inout = true;
                    c.path = Some(path);
                }
            }
            for b in &mut p.block_tasks {
                if let Some(d) = decls.get(&ident_key(&b.name)) {
                    b.name = d.name.clone();
                }
                if let Some(tn) = task_map.get(&ident_key(&b.task)) {
                    b.task = tn.clone();
                }
            }
        }
    }

    let mut resolver = Resolver {
        env,
        generics,
        checked_funcs: HashSet::new(),
        new_func_order: Vec::new(),
        top_generic_calls: Vec::new(),
    };

    let top_scope = build_scope(&ast.decls, None, &resolver.env, None);
    resolver.walk_body(&mut ast.body, &top_scope, None)?;
    for p in &mut ast.program_defs {
        let sc = build_scope(&p.decls, None, &resolver.env, None);
        resolver.walk_body(&mut p.body, &sc, None)?;
    }
    for fb in &mut ast.fb_defs {
        let fb_clone = fb.clone();
        let sc = build_scope(&fb.decls, Some(&fb_clone), &resolver.env, None);
        resolver.walk_body(&mut fb.body, &sc, None)?;
        for m in &mut fb.methods {
            let msc = build_scope(
                &m.decls,
                Some(&fb_clone),
                &resolver.env,
                m.ret
                    .as_ref()
                    .map(|r| (m.name.as_str(), r, m.ret_max_len, None)),
            );
            resolver.walk_body(&mut m.body, &msc, None)?;
        }
    }
    for f in &mut ast.func_defs {
        let fkey = ident_key(&f.name);
        if resolver.checked_funcs.insert(fkey) {
            let sc = build_scope(
                &f.decls,
                None,
                &resolver.env,
                Some((&f.name, &f.ret, f.ret_max_len, f.ret_range.as_ref())),
            );
            let fname = f.name.clone();
            resolver.walk_body(&mut f.body, &sc, Some(&fname))?;
        }
    }
    for key in resolver.new_func_order {
        if let Some(inst) = resolver.env.funcs.remove(&key) {
            ast.func_defs.push(inst);
        }
    }
    ast.generic_calls = resolver.top_generic_calls;

    Ok((units, toks, ast))
}

// ---------------------------------------------------------------------------
// Generic function concrete source rewriting (exportGenerics.ts)
// ---------------------------------------------------------------------------

fn local_name(name: &str) -> &str {
    name.rsplit('.').next().unwrap_or(name)
}

fn declared_types(fn_def: &FuncDef) -> Vec<String> {
    fn name_of(t: &DataType) -> String {
        match t {
            DataType::Ref { target, .. } => name_of(target),
            DataType::Array(a) => a
                .named
                .clone()
                .or_else(|| a.elem_type_name.clone())
                .unwrap_or_else(|| name_of(&a.elem)),
            _ => t.type_name(),
        }
    }
    let mut out = vec![
        fn_def
            .ret_range
            .as_ref()
            .map_or_else(|| name_of(&fn_def.ret), |r| r.name.clone()),
    ];
    for d in &fn_def.decls {
        if !d.hidden {
            out.push(
                d.range
                    .as_ref()
                    .map_or_else(|| name_of(&d.ty), |r| r.name.clone()),
            );
        }
    }
    out
}

fn apply_u16_edits(
    units: &[u16],
    mut edits: Vec<(usize, usize, String)>,
    start: usize,
    end: usize,
) -> Result<String, String> {
    edits.sort_by_key(|e| e.0);
    let mut out = String::new();
    let mut cursor = start;
    for (es, ee, text) in edits {
        if es < cursor || ee > end {
            return Err("export: conflicting generic function source ranges".to_owned());
        }
        out.push_str(&u16_slice(units, cursor, es));
        out.push_str(&text);
        cursor = ee;
    }
    out.push_str(&u16_slice(units, cursor, end));
    Ok(out)
}

fn concrete_functions(units: &[u16], toks: &[ExpTok], ast: &Ast) -> Result<String, String> {
    let indices: HashMap<usize, usize> = toks
        .iter()
        .enumerate()
        .map(|(i, t)| (t.pos.offset, i))
        .collect();
    let at = |offset: usize| -> Result<usize, String> {
        indices
            .get(&offset)
            .copied()
            .ok_or_else(|| format!("export: no token for a generic function at {offset}"))
    };
    let rewrite_calls = |sites: &[GenericCallSite]| -> Result<Vec<(usize, usize, String)>, String> {
        let mut changes: HashMap<usize, (usize, usize, String)> = HashMap::new();
        for site in sites {
            let mut i = at(site.offset)?;
            while toks
                .get(i + 1)
                .is_some_and(|t| t.kind == TokKind::Op && t.value == ".")
            {
                i += 2;
            }
            let t = toks
                .get(i)
                .ok_or_else(|| format!("export: no source call for '{}'", site.name))?;
            if t.kind != TokKind::Ident
                || !toks
                    .get(i + 1)
                    .is_some_and(|n| n.kind == TokKind::Op && n.value == "(")
            {
                return Err(format!("export: no source call for '{}'", site.name));
            }
            let start = t.pos.offset;
            let text = local_name(&site.name).to_owned();
            if let Some(prev) = changes.get(&start)
                && prev.2 != text
            {
                return Err(format!("export: ambiguous specialization of '{}'", t.value));
            }
            changes.insert(start, (start, t.end, text));
        }
        Ok(changes.into_values().collect())
    };

    let mut copies: HashMap<usize, Vec<&FuncDef>> = HashMap::new();
    for f in &ast.func_defs {
        if f.generic.is_some() {
            copies.entry(f.pos.offset).or_default().push(f);
        }
    }

    let mut edits = rewrite_calls(&ast.generic_calls)?;
    for tmpl in &ast.generic_templates {
        let first = at(tmpl.pos.offset)?;
        let mut last = first;
        while last < toks.len()
            && !(toks[last].kind == TokKind::Kw && toks[last].value == "END_FUNCTION")
        {
            last += 1;
        }
        if last == toks.len() {
            return Err(format!("export: no end of generic function '{}'", tmpl.name));
        }
        if toks
            .get(last + 1)
            .is_some_and(|t| t.kind == TokKind::Op && t.value == ";")
        {
            last += 1;
        }
        let start = toks[first].pos.offset;
        let end = toks[last].end;
        let variants = copies.get(&tmpl.pos.offset).map(Vec::as_slice).unwrap_or(&[]);
        let mut rendered = Vec::with_capacity(variants.len());
        for f in variants {
            let generic = f.generic.as_ref().unwrap();
            let target = local_name(&f.name).to_owned();
            let mut changes = rewrite_calls(&generic.calls)?;
            let name_tok = &toks[first + 1];
            changes.push((name_tok.pos.offset, name_tok.end, target.clone()));

            // Contextual family replacement in declaration header/VARs.
            for i in (first + 2)..last {
                let t = &toks[i];
                if t.pos.offset >= f.body_start {
                    break;
                }
                if t.kind != TokKind::Ident
                    || t.qualifier.is_some()
                    || toks
                        .get(i + 1)
                        .is_some_and(|n| n.kind == TokKind::Op && n.value == ".")
                {
                    continue;
                }
                let prev = ident_key(&toks[i - 1].value);
                if prev != ":" && prev != "OF" && prev != "REF_TO" {
                    continue;
                }
                if let Some(ty_str) = generic.types.get(&ident_key(&t.value)) {
                    changes.push((t.pos.offset, t.end, ty_str.clone()));
                }
            }

            // Rewrite return-slot reads/writes inside the function body.
            let results: std::cell::RefCell<HashSet<usize>> =
                std::cell::RefCell::new(HashSet::new());
            let result_key = ident_key(&f.name);
            let mut f_copy = (*f).clone();
            let mut on_expr = |e: &mut Expr| {
                if let Expr::Var {
                    name,
                    qualifier: None,
                    pos,
                    ..
                } = e
                    && ident_key(name) == result_key
                    && let Ok(idx) = at(pos.offset)
                {
                    results.borrow_mut().insert(idx);
                }
            };
            let mut on_for = |vname: &mut String, vpos: SourcePos| {
                if ident_key(vname) == result_key
                    && let Ok(idx) = at(vpos.offset)
                {
                    results.borrow_mut().insert(idx);
                }
            };
            visit_stmts_mut(&mut f_copy.body, &mut on_expr, &mut |_| {}, &mut on_for);
            for d in &mut f_copy.decls {
                if let Some(init) = d.init.as_mut() {
                    visit_expr_mut(init, &mut on_expr);
                }
                if let Some(si) = d.struct_init.as_mut() {
                    visit_init_mut(si, &mut on_expr);
                }
                if let Some(ai) = d.array_init.as_mut() {
                    for item in ai {
                        visit_init_mut(item, &mut on_expr);
                    }
                }
            }
            let results = results.into_inner();
            for idx in results {
                let t = &toks[idx];
                changes.push((t.pos.offset, t.end, target.clone()));
            }
            rendered.push(apply_u16_edits(units, changes, start, end)?);
        }
        edits.push((start, end, rendered.join("\n\n")));
    }

    apply_u16_edits(units, edits, 0, units.len())
}

pub struct ConcreteResult {
    pub source: String,
    pub units: Vec<u16>,
    pub ast: Ast,
    pub generic: bool,
}

pub fn check_concrete_functions(source: &str) -> Result<ConcreteResult, String> {
    let (units, toks, ast) = checked_export_ast(source)?;
    if ast.generic_templates.is_empty() {
        return Ok(ConcreteResult {
            source: source.to_owned(),
            units,
            ast,
            generic: false,
        });
    }
    let concrete_src = concrete_functions(&units, &toks, &ast)?;
    let (c_units, _, c_ast) = checked_export_ast(&concrete_src)?;
    if !c_ast.generic_templates.is_empty() {
        return Err("export: unresolved generic function declaration".to_owned());
    }
    let c_funcs: HashMap<String, &FuncDef> = c_ast
        .func_defs
        .iter()
        .map(|f| (ident_key(&f.name), f))
        .collect();
    for f in &ast.func_defs {
        if f.generic.is_some() {
            let copy = c_funcs.get(&ident_key(&f.name));
            let expected = declared_types(f);
            let actual = copy.map(|c| declared_types(c));
            if actual.as_ref() != Some(&expected) {
                return Err(format!(
                    "export: '{}' would resolve to different types in its declaration scope",
                    f.name
                ));
            }
        }
    }
    Ok(ConcreteResult {
        source: concrete_src,
        units: c_units,
        ast: c_ast,
        generic: true,
    })
}

/// Helper for token text at a UTF-16 offset (`tokenText` in `export.ts`).
pub fn token_text_at(units: &[u16], offset: usize) -> String {
    let slice = u16_slice(units, offset, units.len());
    let Ok((_, toks)) = lex_export(&slice) else {
        return String::new();
    };
    let Some(t) = toks.first() else {
        return String::new();
    };
    if t.kind == TokKind::Str {
        t.raw.clone()
    } else {
        t.value.clone()
    }
}
