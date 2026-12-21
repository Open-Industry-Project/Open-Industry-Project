//! Portability and target-difference warnings emitted by `exportProgram`.
//! Exact wording mirrors `src/plc/exchange/export.ts`, `exportAddData.ts`, and `ladder.ts`.

use crate::export_ast::{
    Ast, ConfigurationDef, DataType, Decl, Expr, Initializer, Stmt, StructDef, ident_key,
};
use crate::ladder_xml::{LdElemXml, LdRungXml};
use std::collections::{BTreeSet, HashMap, HashSet};

const OPENPLC_V4: &str = "OpenPLC v4 (its compiler, STruC++ 0.6.2)";

const IL_OPERATOR_NAMES: &[&str] = &[
    "ADD", "SUB", "MUL", "DIV", "GT", "GE", "EQ", "LE", "LT", "NE", "S", "R",
];

const SFC_KEYWORD_NAMES: &[&str] = &["STEP", "INITIAL_STEP", "TRANSITION", "ACTION", "FROM"];

const CALENDAR_TYPE_WORDS: &[&str] = &[
    "DATE",
    "TOD",
    "TIME_OF_DAY",
    "DT",
    "DATE_AND_TIME",
    "LDATE",
    "LTOD",
    "LTIME_OF_DAY",
    "LDT",
    "LDATE_AND_TIME",
];

const STANDARD_FUNCTION_NAMES: &[&str] = &[
    "ABS", "SQRT", "LN", "LOG", "EXP", "EXPT", "SIN", "COS", "TAN", "ASIN", "ACOS", "ATAN",
    "TRUNC", "SHL", "SHR", "ROL", "ROR", "MOVE", "SEL", "MAX", "MIN", "LIMIT", "MUX", "LEN",
    "LEFT", "RIGHT", "MID", "CONCAT", "INSERT", "DELETE", "REPLACE", "FIND",
];

const INTEGER_TYPES: &[&str] = &[
    "SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT", "BYTE", "WORD", "DWORD",
    "LWORD",
];

const STRUCPP_MISSING_CALENDAR: &[&str] = &[
    "ADD_TOD_TIME",
    "ADD_DT_TIME",
    "SUB_TOD_TIME",
    "SUB_DT_TIME",
    "SUB_DATE_DATE",
    "SUB_TOD_TOD",
    "SUB_DT_DT",
];

const COMPARISON_FUNCTIONS: &[&str] = &["GT", "GE", "EQ", "LE", "LT", "NE"];

pub fn has_accessors(ast: &Ast) -> bool {
    ast.interface_defs
        .iter()
        .any(|d| d.methods.iter().any(|m| m.property.is_some()))
        || ast
            .fb_defs
            .iter()
            .any(|d| d.methods.iter().any(|m| m.property.is_some()))
}

pub fn motion_library_warning(ast: &Ast) -> Vec<String> {
    if ast.fb_defs.iter().any(|d| d.library) {
        vec![
            "Uses the PLCopen motion blocks (MC_Power, MC_MoveAbsolute, ...), which the file names but does not define: the target needs its own PLCopen motion library, with each axis set up there as that library asks and named as the axis variable in the program. Then drop the AXIS_REF variables from the program: on the target the axes are devices.".to_owned(),
        ]
    } else {
        Vec::new()
    }
}

pub fn add_data_warnings(ast: &Ast, warnings: &mut Vec<String>) {
    if has_accessors(ast) {
        warnings.push("PLCopen XML 2.01 keeps property accessors in project addData. Use IEC text for readers that skip these entries.".to_owned());
    }
    if ast.has_namespaces || ast.fb_defs.iter().any(|d| d.is_class) {
        warnings.push("CLASS, NAMESPACE and USING declarations use Open Industry Project addData. Other XML readers may omit these declarations. Export IEC text to keep them as source.".to_owned());
    }
    if let Some(cfg) = &ast.configuration {
        if cfg
            .programs
            .iter()
            .any(|p| p.retain || !p.connections.is_empty())
        {
            warnings.push("PROGRAM connections and instance retention use PLCopen addData. Readers that skip these extensions lose them. IEC text preserves both directly.".to_owned());
        }
        if cfg.programs.iter().any(|p| !p.block_tasks.is_empty()) {
            warnings.push("Function block task associations use PLCopen addData. Readers that skip this extension omit those calls. IEC text preserves the associations directly.".to_owned());
        }
    }
    if ast
        .fb_defs
        .iter()
        .any(|fb| !fb.is_class && fb.decls.iter().any(|d| d.class_field.is_some()))
    {
        warnings.push("Explicit function block field access uses PLCopen addData. A reader that skips it loses the access modifiers. Use IEC text to preserve them directly.".to_owned());
    }
    let edged: Vec<String> = ast
        .fb_defs
        .iter()
        .flat_map(|fb| {
            fb.decls
                .iter()
                .filter(|d| d.edge.is_some())
                .map(move |d| format!("{}.{}", fb.name, d.name))
        })
        .collect();
    if !edged.is_empty() {
        warnings.push(format!(
            "{}: an R_EDGE or F_EDGE input. PLCopen XML has no place for the qualifier on a variable, so it travels in addData. Readers that ignore it see a plain BOOL and read its level on every call. IEC text keeps the qualifier.",
            edged.join(", ")
        ));
    }
}

fn holds_coil(els: &[LdElemXml]) -> bool {
    els.iter().any(|el| match el {
        LdElemXml::Coil { .. } => true,
        LdElemXml::Branch { paths } => paths.iter().any(|p| holds_coil(p)),
        _ => false,
    })
}

pub fn ladder_export_caveats(rungs: &[LdRungXml]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |msg: String| {
        if seen.insert(msg.clone()) {
            out.push(msg);
        }
    };
    fn walk(els: &[LdElemXml], in_branch: bool, push: &mut dyn FnMut(String)) {
        for (i, el) in els.iter().enumerate() {
            match el {
                LdElemXml::Coil { mode, operand } if mode == "rising" || mode == "falling" => {
                    push(format!(
                        "A transition-sensing coil, ({} {operand}): some targets have no such coil. Put {} contact before a plain coil instead, which means the same.",
                        if mode == "rising" { "P" } else { "N" },
                        if mode == "rising" { "a P" } else { "an N" }
                    ));
                }
                LdElemXml::Branch { paths } => {
                    for p in paths {
                        walk(p, true, push);
                    }
                }
                LdElemXml::Box {
                    head,
                    func,
                    pins,
                    resolved,
                } => {
                    if in_branch && *func && resolved.as_ref().is_some_and(|r| r.input.is_none()) {
                        push(format!(
                            "A function starting a path of a branch, {head}(..., OUT): some targets accept one only at the start of a rung, not on a branch. Give it a rung of its own that writes a BOOL, and examine that on the branch."
                        ));
                    }
                    if *func
                        && COMPARISON_FUNCTIONS.contains(&ident_key(head).as_str())
                        && pins.iter().filter(|p| !p.out && p.value.is_some()).count() > 2
                    {
                        push(format!(
                            "A comparison of more than two values, {head}(...): IEC chains them (GT(a, b, c) is a > b AND b > c), but some targets take exactly two. Compare two at a time."
                        ));
                    }
                }
                _ => {}
            }
            let rest = &els[i + 1..];
            let trailing_coils = matches!(el, LdElemXml::Coil { .. })
                && rest.iter().all(|e| matches!(e, LdElemXml::Coil { .. }));
            if holds_coil(std::slice::from_ref(el)) && !rest.is_empty() && !trailing_coils {
                let what = match el {
                    LdElemXml::Coil { operand, .. } => format!("({operand})"),
                    _ => "a branch holding a coil".to_owned(),
                };
                push(format!(
                    "Something follows a coil on a rung (after {what}): some targets accept coils only at the right end of a rung. End the rung at its coils and carry on in the next rung."
                ));
            }
        }
    }
    for r in rungs {
        walk(&r.elements, false, &mut push);
    }
    out
}

fn reserved_names(ast: &Ast, reserved: &[&str]) -> Vec<String> {
    let mut hits = Vec::new();
    let mut seen = HashSet::new();
    let mut scan = |decls: &[Decl]| {
        for d in decls {
            let up = ident_key(&d.name);
            if reserved.contains(&up.as_str()) && seen.insert(d.name.clone()) {
                hits.push(d.name.clone());
            }
        }
    };
    scan(&ast.decls);
    scan(&ast.globals);
    for fb in &ast.fb_defs {
        scan(&fb.decls);
    }
    for f in &ast.func_defs {
        scan(&f.decls);
    }
    for p in &ast.program_defs {
        scan(&p.decls);
    }
    hits
}

fn reads_of(e: &Expr, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    match e {
        Expr::Var { name, .. } => {
            let up = ident_key(name);
            if seen.insert(up.clone()) {
                out.push(up);
            }
        }
        Expr::Member { obj, .. }
        | Expr::Bit { obj, .. }
        | Expr::Unary { expr: obj, .. }
        | Expr::IsRef { obj, .. } => reads_of(obj, out, seen),
        Expr::Index { obj, indices, .. } => {
            reads_of(obj, out, seen);
            for ix in indices {
                reads_of(ix, out, seen);
            }
        }
        Expr::Binary { left, right, .. } => {
            reads_of(left, out, seen);
            reads_of(right, out, seen);
        }
        Expr::Call { args, .. } => {
            for a in args {
                reads_of(a, out, seen);
            }
        }
        Expr::MCall { obj, args, .. } => {
            reads_of(obj, out, seen);
            for a in args {
                reads_of(&a.value, out, seen);
            }
        }
        _ => {}
    }
}

fn writes_of(body: &[Stmt], out: &mut HashSet<String>) {
    for s in body {
        match s {
            Stmt::Assign { target, .. } => match target {
                Expr::Var { name, .. } => {
                    out.insert(ident_key(name));
                }
                Expr::Member { obj, .. } => {
                    if let Expr::Var { name, .. } = obj.as_ref() {
                        out.insert(ident_key(name));
                    }
                }
                _ => {}
            },
            Stmt::If {
                branches,
                else_body,
                ..
            } => {
                for b in branches {
                    writes_of(&b.body, out);
                }
                if let Some(eb) = else_body {
                    writes_of(eb, out);
                }
            }
            Stmt::Case {
                cases, else_body, ..
            } => {
                for c in cases {
                    writes_of(&c.body, out);
                }
                if let Some(eb) = else_body {
                    writes_of(eb, out);
                }
            }
            Stmt::For { body, .. } | Stmt::While { body, .. } | Stmt::Repeat { body, .. } => {
                writes_of(body, out);
            }
            _ => {}
        }
    }
}

fn loop_bound_warnings(body: &[Stmt], where_str: &str, out: &mut Vec<String>) {
    for s in body {
        match s {
            Stmt::For {
                var_name,
                to,
                by,
                body,
                ..
            } => {
                let mut bound = Vec::new();
                let mut seen = HashSet::new();
                reads_of(to, &mut bound, &mut seen);
                if let Some(b) = by {
                    reads_of(b, &mut bound, &mut seen);
                }
                let mut written = HashSet::new();
                writes_of(body, &mut written);
                let clash: Vec<String> = bound
                    .into_iter()
                    .filter(|n| written.contains(n))
                    .collect();
                if !clash.is_empty() {
                    out.push(format!(
                        "{where_str}: the FOR loop over '{var_name}' rewrites {}, which its own bound is read from. This engine fixes the bound when the loop starts; MATIEC and RuSTy re-read it every pass, so the loop runs a different number of times there. Hoist the bound into its own variable before the loop, or use WHILE.",
                        clash.join(", ")
                    ));
                }
                loop_bound_warnings(body, where_str, out);
            }
            Stmt::If {
                branches,
                else_body,
                ..
            } => {
                for b in branches {
                    loop_bound_warnings(&b.body, where_str, out);
                }
                if let Some(eb) = else_body {
                    loop_bound_warnings(eb, where_str, out);
                }
            }
            Stmt::Case {
                cases, else_body, ..
            } => {
                for c in cases {
                    loop_bound_warnings(&c.body, where_str, out);
                }
                if let Some(eb) = else_body {
                    loop_bound_warnings(eb, where_str, out);
                }
            }
            Stmt::While { body, .. } | Stmt::Repeat { body, .. } => {
                loop_bound_warnings(body, where_str, out);
            }
            _ => {}
        }
    }
}

fn holds_fb(t: &DataType, structs: &HashMap<String, &StructDef>) -> bool {
    if t.fb_type_name().is_some() {
        return true;
    }
    if let DataType::Array(a) = t {
        return holds_fb(&a.elem, structs);
    }
    if let DataType::Struct(s) = t {
        return structs
            .get(&ident_key(s))
            .is_some_and(|sd| sd.fields.iter().any(|f| holds_fb(&f.ty, structs)));
    }
    false
}

fn fb_inside_aggregate(ast: &Ast) -> bool {
    let structs: HashMap<String, &StructDef> = ast
        .type_defs
        .iter()
        .map(|s| (ident_key(&s.name), s))
        .collect();
    if ast
        .type_defs
        .iter()
        .any(|s| s.fields.iter().any(|f| holds_fb(&f.ty, &structs)))
    {
        return true;
    }
    let check_decls = |decls: &[Decl]| {
        decls
            .iter()
            .any(|d| matches!(&d.ty, DataType::Array(a) if holds_fb(&a.elem, &structs)))
    };
    check_decls(&ast.decls)
        || check_decls(&ast.globals)
        || ast.fb_defs.iter().any(|fb| check_decls(&fb.decls))
        || ast.program_defs.iter().any(|p| check_decls(&p.decls))
}

fn type_named_variables(ast: &Ast) -> Vec<String> {
    let mut types = HashSet::new();
    for s in &ast.type_defs {
        types.insert(ident_key(&s.name));
    }
    for e in &ast.enum_defs {
        types.insert(ident_key(&e.name));
    }
    for r in &ast.subrange_defs {
        types.insert(ident_key(&r.name));
    }
    for a in &ast.alias_defs {
        types.insert(ident_key(&a.name));
    }
    for fb in &ast.fb_defs {
        types.insert(ident_key(&fb.name));
    }
    for f in &ast.func_defs {
        types.insert(ident_key(&f.name));
    }
    for p in &ast.program_defs {
        types.insert(ident_key(&p.name));
    }
    let mut hits = Vec::new();
    let mut seen = HashSet::new();
    let mut scan = |decls: &[Decl]| {
        for d in decls {
            if types.contains(&ident_key(&d.name)) && seen.insert(d.name.clone()) {
                hits.push(d.name.clone());
            }
        }
    };
    scan(&ast.decls);
    scan(&ast.globals);
    for fb in &ast.fb_defs {
        scan(&fb.decls);
    }
    for f in &ast.func_defs {
        scan(&f.decls);
    }
    for p in &ast.program_defs {
        scan(&p.decls);
    }
    hits
}

fn assigns_whole_array(body: &[Stmt]) -> bool {
    body.iter().any(|s| match s {
        Stmt::Assign {
            anonymous_array_copy,
            ..
        } => *anonymous_array_copy,
        Stmt::If {
            branches,
            else_body,
            ..
        } => {
            branches.iter().any(|b| assigns_whole_array(&b.body))
                || else_body.as_deref().is_some_and(assigns_whole_array)
        }
        Stmt::Case {
            cases, else_body, ..
        } => {
            cases.iter().any(|c| assigns_whole_array(&c.body))
                || else_body.as_deref().is_some_and(assigns_whole_array)
        }
        Stmt::For { body, .. } | Stmt::While { body, .. } | Stmt::Repeat { body, .. } => {
            assigns_whole_array(body)
        }
        _ => false,
    })
}

fn mixed_init_lists(ast: &Ast) -> bool {
    fn mixes(v: &Initializer, inside: Option<&str>) -> bool {
        match v {
            Initializer::StructInit { fields, .. } => {
                inside == Some("array")
                    || fields.iter().any(|f| mixes(&f.value, Some("struct")))
            }
            Initializer::ArrayInit(items) => {
                inside == Some("struct") || items.iter().any(|x| mixes(x, Some("array")))
            }
            Initializer::Expr(_) => false,
        }
    }
    let check = |decls: &[Decl]| {
        decls.iter().any(|d| {
            d.struct_init.as_ref().is_some_and(|si| mixes(si, None))
                || d.array_init
                    .as_deref()
                    .is_some_and(|ai| ai.iter().any(|x| mixes(x, Some("array"))))
        })
    };
    check(&ast.decls)
        || check(&ast.globals)
        || ast.fb_defs.iter().any(|fb| check(&fb.decls))
        || ast.func_defs.iter().any(|f| check(&f.decls))
        || ast.program_defs.iter().any(|p| check(&p.decls))
}

fn constant_bounds(ast: &Ast) -> bool {
    fn via_const(t: &DataType) -> bool {
        match t {
            DataType::Array(a) => {
                a.dims
                    .iter()
                    .any(|d| d.lo_expr.is_some() || d.hi_expr.is_some())
                    || via_const(&a.elem)
            }
            _ => false,
        }
    }
    let check = |decls: &[Decl]| decls.iter().any(|d| via_const(&d.ty));
    check(&ast.decls)
        || check(&ast.globals)
        || ast.fb_defs.iter().any(|fb| check(&fb.decls))
        || ast.func_defs.iter().any(|f| check(&f.decls))
        || ast.program_defs.iter().any(|p| check(&p.decls))
        || ast
            .type_defs
            .iter()
            .any(|s| s.fields.iter().any(|f| via_const(&f.ty)))
        || ast.alias_defs.iter().any(|a| via_const(&a.ty))
}

fn walk_exprs<'a>(e: &'a Expr, f: &mut dyn FnMut(&'a Expr)) {
    f(e);
    match e {
        Expr::Member { obj, .. }
        | Expr::Bit { obj, .. }
        | Expr::Unary { expr: obj, .. }
        | Expr::IsRef { obj, .. } => walk_exprs(obj, f),
        Expr::Index { obj, indices, .. } => {
            walk_exprs(obj, f);
            for ix in indices {
                walk_exprs(ix, f);
            }
        }
        Expr::Binary { left, right, .. } => {
            walk_exprs(left, f);
            walk_exprs(right, f);
        }
        Expr::Call { args, .. } => {
            for a in args {
                walk_exprs(a, f);
            }
        }
        Expr::MCall { obj, args, .. } => {
            walk_exprs(obj, f);
            for a in args {
                walk_exprs(&a.value, f);
            }
        }
        _ => {}
    }
}

fn walk_bodies<'a>(bodies: &[&'a [Stmt]], f: &mut dyn FnMut(&'a Expr)) {
    fn walk_stmts<'a>(stmts: &'a [Stmt], f: &mut dyn FnMut(&'a Expr)) {
        for s in stmts {
            match s {
                Stmt::Assign { target, value, .. } => {
                    walk_exprs(target, f);
                    walk_exprs(value, f);
                }
                Stmt::FbCall { target, args, .. } => {
                    walk_exprs(target, f);
                    for a in args {
                        walk_exprs(&a.value, f);
                    }
                }
                Stmt::Invoke { call, .. } => walk_exprs(call, f),
                Stmt::Assert { cond, .. } => walk_exprs(cond, f),
                Stmt::If {
                    branches,
                    else_body,
                    ..
                } => {
                    for b in branches {
                        walk_exprs(&b.cond, f);
                        walk_stmts(&b.body, f);
                    }
                    if let Some(eb) = else_body {
                        walk_stmts(eb, f);
                    }
                }
                Stmt::Case {
                    selector,
                    cases,
                    else_body,
                    ..
                } => {
                    walk_exprs(selector, f);
                    for c in cases {
                        walk_stmts(&c.body, f);
                    }
                    if let Some(eb) = else_body {
                        walk_stmts(eb, f);
                    }
                }
                Stmt::For {
                    from,
                    to,
                    by,
                    body,
                    ..
                } => {
                    walk_exprs(from, f);
                    walk_exprs(to, f);
                    if let Some(b) = by {
                        walk_exprs(b, f);
                    }
                    walk_stmts(body, f);
                }
                Stmt::While { cond, body, .. } | Stmt::Repeat { body, cond, .. } => {
                    walk_exprs(cond, f);
                    walk_stmts(body, f);
                }
                _ => {}
            }
        }
    }
    for b in bodies {
        walk_stmts(b, f);
    }
}

fn converts_time_and_number(name: &str) -> bool {
    let up = ident_key(name);
    let Some((a, b)) = up.split_once("_TO_") else {
        return false;
    };
    if !a.bytes().all(|c| c.is_ascii_uppercase()) || !b.bytes().all(|c| c.is_ascii_uppercase()) {
        return false;
    }
    if (a == "TIME") == (b == "TIME") {
        return false;
    }
    let other = if a == "TIME" { b } else { a };
    !matches!(other, "BOOL" | "STRING" | "WSTRING" | "USTRING" | "LTIME")
}

fn wide_literal_bound(body: &[Stmt]) -> bool {
    fn is_wide(e: &Expr) -> bool {
        match e {
            Expr::Unary { expr, .. } => is_wide(expr),
            Expr::Num { big: Some(_), .. } => true,
            _ => false,
        }
    }
    body.iter().any(|s| match s {
        Stmt::For {
            from,
            to,
            by,
            body,
            ..
        } => {
            is_wide(from)
                || is_wide(to)
                || by.as_ref().is_some_and(is_wide)
                || wide_literal_bound(body)
        }
        Stmt::If {
            branches,
            else_body,
            ..
        } => {
            branches.iter().any(|b| wide_literal_bound(&b.body))
                || else_body.as_deref().is_some_and(wide_literal_bound)
        }
        Stmt::Case {
            cases, else_body, ..
        } => {
            cases.iter().any(|c| wide_literal_bound(&c.body))
                || else_body.as_deref().is_some_and(wide_literal_bound)
        }
        Stmt::While { body, .. } | Stmt::Repeat { body, .. } => wide_literal_bound(body),
        _ => false,
    })
}

fn strucpp_warnings(ast: &Ast, program_bodies: &[&[Stmt]]) -> Vec<String> {
    let mut out = Vec::new();
    let mut bodies: Vec<&[Stmt]> = program_bodies.to_vec();
    for d in &ast.fb_defs {
        for m in &d.methods {
            bodies.push(&m.body);
        }
    }
    let mut all_decls: Vec<&Decl> = Vec::new();
    all_decls.extend(&ast.decls);
    all_decls.extend(&ast.globals);
    for d in &ast.fb_defs {
        all_decls.extend(&d.decls);
        for m in &d.methods {
            all_decls.extend(&m.decls);
        }
    }
    for p in &ast.program_defs {
        all_decls.extend(&p.decls);
    }
    for f in &ast.func_defs {
        all_decls.extend(&f.decls);
    }

    let user_functions: HashSet<String> = ast.func_defs.iter().map(|f| ident_key(&f.name)).collect();
    let mut calls: HashMap<String, Vec<&Expr>> = HashMap::new();
    let mut not_literal = false;
    let mut date_diff = false;
    let mut string_order = false;
    let mut null_first = false;
    let mut outputs_left: BTreeSet<String> = BTreeSet::new();
    let mut same_name: BTreeSet<String> = BTreeSet::new();

    walk_bodies(&bodies, &mut |x| match x {
        Expr::Call { name, .. } => {
            calls.entry(ident_key(name)).or_default().push(x);
        }
        Expr::Unary { op, expr, t, .. }
            if op == "NOT"
                && matches!(expr.as_ref(), Expr::Num { .. })
                && t.as_deref() != Some("BOOL") =>
        {
            not_literal = true;
        }
        Expr::Binary {
            op, left, right, ..
        } => {
            if op == "-"
                && left.scalar_t() == Some("DATE")
                && right.scalar_t() == Some("DATE")
            {
                date_diff = true;
            }
            if matches!(op.as_str(), "<" | "<=" | ">" | ">=")
                && left.scalar_t() == Some("STRING")
            {
                string_order = true;
            }
        }
        Expr::IsRef { null_first: true, .. } => {
            null_first = true;
        }
        Expr::MCall {
            obj,
            method,
            args,
            cls,
            sig_outputs,
            ..
        } => {
            if let (Expr::Var { name, .. }, Some(c)) = (obj.as_ref(), cls.as_deref())
                && ident_key(name) == ident_key(c)
            {
                same_name.insert(name.clone());
            }
            if let Some(outs) = sig_outputs {
                let bound: HashSet<String> = args
                    .iter()
                    .filter(|a| a.out)
                    .map(|a| ident_key(&a.name))
                    .collect();
                if outs.iter().any(|o| !bound.contains(o)) {
                    outputs_left.insert(method.clone());
                }
            }
        }
        _ => {}
    });

    let named = |pred: &dyn Fn(&str) -> bool| -> Vec<String> {
        let mut v: Vec<String> = calls
            .keys()
            .filter(|k| pred(k))
            .cloned()
            .collect();
        v.sort();
        v
    };

    let real_to_int = named(&|n| {
        n.split_once("_TO_")
            .is_some_and(|(a, b)| matches!(a, "REAL" | "LREAL") && INTEGER_TYPES.contains(&b))
    });
    if !real_to_int.is_empty() {
        out.push(format!(
            "{}: a REAL exactly halfway between two integers rounds to even here, as MATIEC rounds it (2.5 converts to 2), but {OPENPLC_V4} rounds it away from zero (2.5 to 3, -2.5 to -3); every other value converts the same. Where a tie can reach the conversion, decide it yourself, e.g. with TRUNC.",
            real_to_int.join(", ")
        ));
    }
    if not_literal {
        out.push(format!(
            "NOT of an integer literal (NOT 0) complements every bit here, but {OPENPLC_V4} generates it as a logical NOT, so NOT 0 stored into a WORD is 1 there instead of 16#FFFF. Write the value itself (16#FFFF), or NOT of a variable, which complements correctly there."
        ));
    }
    let down_counters: BTreeSet<String> = all_decls
        .iter()
        .filter(|d| {
            d.ty.fb_type_name()
                .is_some_and(|n| matches!(ident_key(n).as_str(), "CTD" | "CTUD"))
        })
        .map(|d| d.name.clone())
        .collect();
    if !down_counters.is_empty() {
        let list: Vec<&str> = down_counters.iter().map(String::as_str).collect();
        out.push(format!(
            "{}: a CTD or CTUD counts down on the RISING edge of CD here, as IEC says; {OPENPLC_V4}'s library detects CD with an F_TRIG, so there it counts down when CD falls - a scan or more later, and once per pulse all the same. A program that reads CV the scan CD rises sees the old count there.",
            list.join(", ")
        ));
    }
    let mut prog_decls: Vec<&Decl> = Vec::new();
    prog_decls.extend(&ast.decls);
    for p in &ast.program_defs {
        prog_decls.extend(&p.decls);
    }
    let array_starts: BTreeSet<String> = prog_decls
        .iter()
        .filter(|d| !d.hidden && d.array_init.as_ref().is_some_and(|a| !a.is_empty()))
        .map(|d| d.name.clone())
        .collect();
    if !array_starts.is_empty() {
        let list: Vec<&str> = array_starts.iter().map(String::as_str).collect();
        out.push(format!(
            "{}: a PROGRAM's array with a [...] starting value. {OPENPLC_V4} drops it, so the array starts at zero there (a function block's or a FUNCTION's array keeps its own); set its elements in the program on the first scan for that target.",
            list.join(", ")
        ));
    }
    let is_lit = |e: &Expr| -> bool {
        matches!(e, Expr::Num { .. } | Expr::Bool { .. } | Expr::Str { .. })
            || matches!(e, Expr::Unary { op, expr, .. } if op == "NEG" && matches!(expr.as_ref(), Expr::Num { .. }))
    };
    let constant_starts: BTreeSet<String> = prog_decls
        .iter()
        .filter(|d| d.constant && d.init.as_ref().is_some_and(|e| !is_lit(e)))
        .map(|d| d.name.clone())
        .collect();
    if !constant_starts.is_empty() {
        let list: Vec<&str> = constant_starts.iter().map(String::as_str).collect();
        out.push(format!(
            "{}: a PROGRAM's CONSTANT whose value is an expression (LAST : INT := ZONES - 1). {OPENPLC_V4} starts it at 0 (inside a function block it holds); write the number itself for that target.",
            list.join(", ")
        ));
    }
    if date_diff {
        out.push(format!(
            "A DATE is subtracted from a DATE. Here the result is the TIME between them, as IEC says; {OPENPLC_V4} stores the number of DAYS in the TIME, so two days apart reads as T#2ns there. Subtract two DTs instead (DT#... at midnight), which it gets right."
        ));
    }
    let calendar_text = named(&|n| {
        matches!(
            n,
            "DATE_TO_STRING"
                | "TOD_TO_STRING"
                | "DT_TO_STRING"
                | "TIME_OF_DAY_TO_STRING"
                | "DATE_AND_TIME_TO_STRING"
        )
    });
    if !calendar_text.is_empty() {
        out.push(format!(
            "{}: here a calendar value prints as its literal (D#2024-02-29); {OPENPLC_V4} prints the count it keeps (19782 days, or nanoseconds). Build the text from the parts you need, or keep the value in its own type.",
            calendar_text.join(", ")
        ));
    }
    if bodies.iter().any(|b| wide_literal_bound(b)) {
        out.push(format!(
            "A FOR loop's bound is written as a whole number past 2^53. Here it is exact; {OPENPLC_V4} reads it as the nearest number a double holds, so FOR i := 9007199254740992 TO 9007199254740995 runs one pass more there. Put the bound in a LINT variable first, which it reads exactly."
        ));
    }
    if let Some(cfg) = &ast.configuration {
        let taskless: Vec<&str> = cfg
            .programs
            .iter()
            .filter(|p| p.task.is_none() && p.ty.is_some())
            .map(|p| p.name.as_str())
            .collect();
        if !taskless.is_empty() && !cfg.tasks.is_empty() {
            out.push(format!(
                "{}: a PROGRAM line with no WITH. Here it runs after the periodic tasks, at the lowest priority, as IEC gives it; {OPENPLC_V4} puts it on the configuration's FIRST task, so it runs with that task, before a lower-priority task due on the same tick. Give it a task of its own for that target.",
                taskless.join(", ")
            ));
        }
    }

    let bcd = named(&|n| n.ends_with("_TO_BCD") || n.starts_with("BCD_TO_"));
    if !bcd.is_empty() {
        out.push(format!(
            "{}: {OPENPLC_V4} declares no BCD conversion, so the program does not build there although STruC++ reports compiling it. Pack the digits with arithmetic (tens * 16 + ones) for that target.",
            bcd.join(", ")
        ));
    }
    let calendar_fns = named(&|n| {
        STRUCPP_MISSING_CALENDAR.contains(&n)
            || n.ends_with("_TO_TIME_OF_DAY")
            || n.ends_with("_TO_DATE_AND_TIME")
    });
    if !calendar_fns.is_empty() {
        out.push(format!(
            "{}: {OPENPLC_V4} declares none of these, so the program does not build there although STruC++ reports compiling it. Write the operator (tod + t, dt1 - dt2) or the short name (DT_TO_TOD), which build.",
            calendar_fns.join(", ")
        ));
    }
    let literal_only = named(&|n| {
        !user_functions.contains(n)
            && calls.get(n).is_some_and(|cs| {
                cs.iter().any(|c| {
                    if let Expr::Call { args, .. } = c {
                        args.iter().any(|a| a.scalar_t() == Some("STRING"))
                            && args.iter().all(|a| {
                                a.scalar_t() != Some("STRING")
                                    || matches!(a, Expr::Str { .. })
                            })
                    } else {
                        false
                    }
                })
            })
    });
    if !literal_only.is_empty() {
        out.push(format!(
            "{}: a standard function whose STRING arguments are all literals ('ab'). {OPENPLC_V4} has no form of it that takes only literals, so the program does not build there although STruC++ reports compiling it. Put one of them in a variable, or write the result itself.",
            literal_only.join(", ")
        ));
    }
    if string_order {
        out.push(format!(
            "Two STRINGs are ordered with <, <=, > or >=. {OPENPLC_V4} has no such operator for a STRING variable, so the program does not build there although STruC++ reports compiling it (= and <> do build)."
        ));
    }
    let structs: HashMap<String, &StructDef> = ast
        .type_defs
        .iter()
        .map(|s| (ident_key(&s.name), s))
        .collect();
    let fb_structs: Vec<&str> = ast
        .type_defs
        .iter()
        .filter(|s| s.fields.iter().any(|f| holds_fb(&f.ty, &structs)))
        .map(|s| s.name.as_str())
        .collect();
    if !fb_structs.is_empty() {
        out.push(format!(
            "{}: a STRUCT that holds a function-block instance. {OPENPLC_V4} declares every struct before any function block, so the program does not build there although STruC++ reports compiling it. Keep the instance beside the struct, not in it, for that target.",
            fb_structs.join(", ")
        ));
    }
    let refs: BTreeSet<String> = all_decls
        .iter()
        .filter(|d| {
            matches!(&d.ty, DataType::Ref { target, .. } if target.is_struct() || target.fb_type_name().is_some())
        })
        .map(|d| d.name.clone())
        .collect();
    if !refs.is_empty() {
        let list: Vec<&str> = refs.iter().map(String::as_str).collect();
        out.push(format!(
            "{}: a REF_TO a STRUCT or a function block. {OPENPLC_V4} builds a REF_TO an elementary type (INT, REAL, ...), REF() of an array element or a struct's field included, but not REF() of a whole struct or block, although STruC++ reports compiling it (and it refuses a METHOD called through one, r^.M()). Pass the struct or block itself (VAR_IN_OUT) for that target.",
            list.join(", ")
        ));
    }
    if null_first {
        out.push(format!(
            "NULL is written on the left of a comparison (NULL <> r). {OPENPLC_V4} has no comparison that way round, so the program does not build there although STruC++ reports compiling it; write the reference first, r <> NULL."
        ));
    }
    if !outputs_left.is_empty() {
        let list: Vec<&str> = outputs_left.iter().map(String::as_str).collect();
        out.push(format!(
            "{}: a METHOD called without binding every one of its outputs (=>). Here an output left out is not read; {OPENPLC_V4} generates the call with that argument missing, so the program does not build there although STruC++ reports compiling it. Bind every output, to a scratch variable if it is not wanted.",
            list.join(", ")
        ));
    }
    if !same_name.is_empty() {
        let list: Vec<&str> = same_name.iter().map(String::as_str).collect();
        out.push(format!(
            "{}: a METHOD called on an instance named like its own block type (fast : Fast). {OPENPLC_V4} renames such an instance where it is declared but not in a method call, so the program does not build there although STruC++ reports compiling it (calling the block itself builds). Rename the instance for that target.",
            list.join(", ")
        ));
    }
    out
}

fn global_refs(body: &[Stmt], out: &mut Vec<String>, seen: &mut HashSet<String>) {
    fn walk_e(e: &Expr, out: &mut Vec<String>, seen: &mut HashSet<String>) {
        match e {
            Expr::Var {
                name,
                global: true,
                const_value: false,
                direct: false,
                ..
            } => {
                if seen.insert(name.clone()) {
                    out.push(name.clone());
                }
            }
            Expr::Member { obj, .. }
            | Expr::Bit { obj, .. }
            | Expr::Unary { expr: obj, .. } => walk_e(obj, out, seen),
            Expr::Index { obj, indices, .. } => {
                walk_e(obj, out, seen);
                for ix in indices {
                    walk_e(ix, out, seen);
                }
            }
            Expr::Binary { left, right, .. } => {
                walk_e(left, out, seen);
                walk_e(right, out, seen);
            }
            Expr::Call { args, .. } => {
                for a in args {
                    walk_e(a, out, seen);
                }
            }
            _ => {}
        }
    }
    for s in body {
        match s {
            Stmt::Assign { target, value, .. } => {
                walk_e(target, out, seen);
                walk_e(value, out, seen);
            }
            Stmt::Assert { cond, .. } => walk_e(cond, out, seen),
            Stmt::FbCall { target, args, .. } => {
                walk_e(target, out, seen);
                for a in args {
                    walk_e(&a.value, out, seen);
                }
            }
            Stmt::If {
                branches,
                else_body,
                ..
            } => {
                for b in branches {
                    walk_e(&b.cond, out, seen);
                    global_refs(&b.body, out, seen);
                }
                if let Some(eb) = else_body {
                    global_refs(eb, out, seen);
                }
            }
            Stmt::Case {
                selector,
                cases,
                else_body,
                ..
            } => {
                walk_e(selector, out, seen);
                for c in cases {
                    global_refs(&c.body, out, seen);
                }
                if let Some(eb) = else_body {
                    global_refs(eb, out, seen);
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
                if *v_global && seen.insert(var_name.clone()) {
                    out.push(var_name.clone());
                }
                walk_e(from, out, seen);
                walk_e(to, out, seen);
                if let Some(b) = by {
                    walk_e(b, out, seen);
                }
                global_refs(body, out, seen);
            }
            Stmt::While { cond, body, .. } | Stmt::Repeat { body, cond, .. } => {
                walk_e(cond, out, seen);
                global_refs(body, out, seen);
            }
            _ => {}
        }
    }
}

fn globals_without_external(ast: &Ast) -> Vec<String> {
    let mut out = Vec::new();
    let check = |where_str: &str,
                 decls: &[Decl],
                 body: &[Stmt],
                 exempt: &HashSet<String>,
                 out: &mut Vec<String>| {
        let declared: HashSet<String> = decls
            .iter()
            .filter(|d| d.section == "VAR_EXTERNAL")
            .map(|d| ident_key(&d.name))
            .collect();
        let mut used = Vec::new();
        let mut seen = HashSet::new();
        global_refs(body, &mut used, &mut seen);
        let missing: Vec<String> = used
            .into_iter()
            .filter(|n| {
                let k = ident_key(n);
                !declared.contains(&k) && !exempt.contains(&k)
            })
            .collect();
        if !missing.is_empty() {
            out.push(format!("{where_str} ({})", missing.join(", ")));
        }
    };
    let empty = HashSet::new();
    if ast.configuration.is_some() {
        let exempt: HashSet<String> = ast
            .controller_tags()
            .into_iter()
            .map(|d| ident_key(&d.name))
            .collect();
        check("the code outside every POU", &ast.decls, &ast.body, &exempt, &mut out);
    } else if ast.program_defs.is_empty() {
        check("the program", &ast.decls, &ast.body, &empty, &mut out);
    }
    for p in &ast.program_defs {
        check(&format!("PROGRAM {}", p.name), &p.decls, &p.body, &empty, &mut out);
    }
    for fb in &ast.fb_defs {
        check(&format!("FUNCTION_BLOCK {}", fb.name), &fb.decls, &fb.body, &empty, &mut out);
    }
    for f in &ast.func_defs {
        check(&format!("FUNCTION {}", f.name), &f.decls, &f.body, &empty, &mut out);
    }
    out
}

fn program_lines_in_priority_order(config: &ConfigurationDef) -> bool {
    let key = |res: Option<&str>, name: &str| format!("{}.{}", res.unwrap_or(""), ident_key(name));
    let priority: HashMap<String, u32> = config
        .tasks
        .iter()
        .map(|t| (key(t.resource.as_deref(), &t.name), t.priority.unwrap_or(0)))
        .collect();
    let ranks: Vec<u64> = config
        .programs
        .iter()
        .map(|p| match &p.task {
            None => u64::MAX,
            Some(t) => u64::from(priority.get(&key(p.resource.as_deref(), t)).copied().unwrap_or(0)),
        })
        .collect();
    ranks.windows(2).all(|w| w[0] <= w[1])
}

fn uses_wstring(ast: &Ast, bodies: &[&[Stmt]]) -> bool {
    fn wide(t: &DataType) -> bool {
        match t {
            DataType::Scalar(s) => s == "WSTRING",
            DataType::Array(a) => wide(&a.elem),
            DataType::Ref { target, .. } => wide(target),
            _ => false,
        }
    }
    let check_decls = |decls: &[Decl]| decls.iter().any(|d| wide(&d.ty));
    if check_decls(&ast.decls)
        || check_decls(&ast.globals)
        || ast
            .fb_defs
            .iter()
            .any(|d| check_decls(&d.decls) || d.methods.iter().any(|m| check_decls(&m.decls) || m.ret.as_ref().is_some_and(wide)))
        || ast.program_defs.iter().any(|p| check_decls(&p.decls))
        || ast.func_defs.iter().any(|f| check_decls(&f.decls) || wide(&f.ret))
        || ast.type_defs.iter().any(|s| s.fields.iter().any(|f| wide(&f.ty)))
    {
        return true;
    }
    let mut found = false;
    walk_bodies(bodies, &mut |x| {
        if x.scalar_t() == Some("WSTRING") {
            found = true;
        }
    });
    found
}

fn uses_references(ast: &Ast) -> bool {
    fn has_ref(t: &DataType) -> bool {
        match t {
            DataType::Ref { .. } => true,
            DataType::Array(a) => a.elem.is_ref(),
            _ => false,
        }
    }
    let check = |decls: &[Decl]| decls.iter().any(|d| has_ref(&d.ty));
    check(&ast.decls)
        || check(&ast.globals)
        || ast
            .fb_defs
            .iter()
            .any(|d| check(&d.decls) || d.methods.iter().any(|m| check(&m.decls)))
        || ast.program_defs.iter().any(|p| check(&p.decls))
        || ast
            .func_defs
            .iter()
            .any(|f| has_ref(&f.ret) || check(&f.decls))
        || ast
            .type_defs
            .iter()
            .any(|s| s.fields.iter().any(|f| has_ref(&f.ty)))
}

fn set_reset_names(ast: &Ast) -> Vec<String> {
    let mut out = Vec::new();
    let mut collect = |decls: &[Decl], where_str: &str| {
        for d in decls {
            if !d.hidden && (d.name.eq_ignore_ascii_case("S") || d.name.eq_ignore_ascii_case("R")) {
                if where_str.is_empty() {
                    out.push(d.name.clone());
                } else {
                    out.push(format!("{} in {where_str}", d.name));
                }
            }
        }
    };
    collect(&ast.globals, "");
    collect(&ast.decls, "");
    for p in &ast.program_defs {
        collect(&p.decls, &p.name);
    }
    for fb in &ast.fb_defs {
        collect(&fb.decls, &fb.name);
    }
    for f in &ast.func_defs {
        collect(&f.decls, &f.name);
    }
    out
}

fn mixed_located_blocks(ast: &Ast) -> Vec<String> {
    let mut out = Vec::new();
    let mut lists: Vec<&[Decl]> = vec![&ast.globals, &ast.decls];
    for p in &ast.program_defs {
        lists.push(&p.decls);
    }
    for decls in lists {
        let mut order = Vec::new();
        let mut by_block: HashMap<usize, Vec<&Decl>> = HashMap::new();
        for d in decls {
            if let Some(b) = d.block {
                if !by_block.contains_key(&b) {
                    order.push(b);
                }
                by_block.entry(b).or_default().push(d);
            }
        }
        for b in order {
            let block = &by_block[&b];
            if let Some(located) = block.iter().find(|d| d.location.is_some())
                && block.iter().any(|d| d.location.is_none())
            {
                out.push(located.name.clone());
            }
        }
    }
    out
}

pub fn export_warnings(ast: &Ast, ladder_rungs: &[Vec<LdRungXml>]) -> Vec<String> {
    let mut warnings = Vec::new();
    let mut bodies: Vec<&[Stmt]> = vec![ast.body.as_slice()];
    for p in &ast.program_defs {
        bodies.push(&p.body);
    }
    for fb in &ast.fb_defs {
        bodies.push(&fb.body);
    }
    for f in &ast.func_defs {
        bodies.push(&f.body);
    }

    if constant_bounds(ast) {
        warnings.push("An array bound is written as a named CONSTANT. A 3rd-edition compiler may build that, but an IEC 2nd-edition compiler such as MATIEC calls it non-standard and refuses it unless told to allow it.".to_owned());
    }
    if mixed_init_lists(ast) {
        warnings.push("A starting value puts a [...] list inside a (field := ...) list, or field lists inside a [...] list. The values are right here, but MATIEC refuses the two kinds of list mixed in one starting value; set those elements in the program instead for such a target.".to_owned());
    }
    if has_accessors(ast) {
        warnings.push("PROPERTY_GET and PROPERTY_SET require IEC 61131-3:2025 property support.".to_owned());
    }
    let oop = !ast.interface_defs.is_empty()
        || ast.fb_defs.iter().any(|d| {
            d.methods.iter().any(|m| m.property.is_none())
                || d.extends.is_some()
                || !d.implements.is_empty()
        })
        || uses_references(ast);
    if oop {
        warnings.push("The program uses IEC 3rd-edition object orientation or references (METHOD, EXTENDS, INTERFACE or REF_TO). The receiving compiler needs support for those features.".to_owned());
    }
    let first_iface = ast
        .decls
        .iter()
        .chain(&ast.globals)
        .chain(ast.fb_defs.iter().flat_map(|d| {
            d.decls
                .iter()
                .chain(d.methods.iter().flat_map(|m| m.decls.iter()))
        }))
        .chain(ast.program_defs.iter().flat_map(|p| p.decls.iter()))
        .find(|d| d.ty.is_interface());
    if let Some(iv) = first_iface {
        warnings.push(format!(
            "'{}' is a variable of an interface type. STruC++ 0.6.2, the compiler OpenPLC's editor uses, does not yet (an instance assigned to one is refused), so such a program does not build for OpenPLC.",
            iv.name
        ));
    }
    if ast.uses_bits {
        warnings.push("A bit of an integer is addressed (Status.3, exported as Status.%X3). That is IEC 3rd-edition partial access: STruC++ reads it, a 2nd-edition compiler such as MATIEC does not.".to_owned());
    }
    let mut reordered: BTreeSet<String> = BTreeSet::new();
    let mut time_unit: BTreeSet<String> = BTreeSet::new();
    walk_bodies(&bodies, &mut |x| {
        if let Expr::Call {
            name,
            reordered: r,
            ..
        } = x
        {
            if *r {
                reordered.insert(name.clone());
            }
            if converts_time_and_number(name) {
                time_unit.insert(ident_key(name));
            }
        }
    });
    if !reordered.is_empty() {
        let list: Vec<&str> = reordered.iter().map(String::as_str).collect();
        warnings.push(format!(
            "{}: a standard function is called with its arguments named out of IEC's order or with an input omitted. OpenPLC's compiler STruC++ binds standard function arguments by position and ignores the names. For example, it reads LIMIT(MX := 9, IN := x, MN := 0) as LIMIT(9, x, 0). Give all inputs in order before exporting to OpenPLC.",
            list.join(", ")
        ));
    }
    if !time_unit.is_empty() {
        let list: Vec<&str> = time_unit.iter().map(String::as_str).collect();
        warnings.push(format!(
            "{}: a conversion between a TIME and a number counts milliseconds here, as it does in STruC++ (OpenPLC v4), but MATIEC (OpenPLC v3) counts seconds, both ways: T#1500ms converts to 1 there, and 1500 to T#1500s. To run the same on every target, keep the value a TIME and compare it with a TIME literal: elapsed >= T#5s.",
            list.join(", ")
        ));
    }
    if uses_wstring(ast, &bodies) {
        warnings.push(format!(
            "The program uses WSTRING. MATIEC (OpenPLC v3) reads the type but stops on a double-quoted literal, and has no string function or comparison for a WSTRING. {OPENPLC_V4} builds a WSTRING declaration, a literal, an assignment and the conversions to and from STRING, but no string function or comparison on one, and no WSTRING[n]. Keep the text in a STRING for those targets."
        ));
    }
    warnings.extend(strucpp_warnings(ast, &bodies));
    let type_named = type_named_variables(ast);
    if !type_named.is_empty() {
        warnings.push(format!(
            "{}: a variable spelled like a declared type, function block or function (identifiers are case-insensitive). It is valid here, but a compiler that reads declared type names as keywords, as MATIEC does, refuses the declaration outright; rename it before exporting to such a target.",
            type_named.join(", ")
        ));
    }
    let array_inputs = ast.func_defs.iter().any(|f| {
        f.decls.iter().any(|d| {
            d.section == "VAR_INPUT"
                && matches!(&d.ty, DataType::Array(a) if a.named.is_none())
        })
    });
    if bodies.iter().any(|b| assigns_whole_array(b)) || array_inputs {
        warnings.push("A whole array is copied into another, or passed by value into a FUNCTION, with its ARRAY type written out in place. An IEC 2nd-edition compiler such as MATIEC gives every such declaration a type of its own and refuses both. Use the same named array type on both declarations.".to_owned());
    }
    if fb_inside_aggregate(ast) {
        warnings.push("A function-block instance is kept inside an array or a struct field. A 3rd-edition compiler may build that, but an IEC 2nd-edition compiler such as MATIEC has no arrays or struct fields of function blocks and will refuse the file.".to_owned());
    }
    loop_bound_warnings(&ast.body, "the program", &mut warnings);
    for p in &ast.program_defs {
        loop_bound_warnings(&p.body, &format!("PROGRAM {}", p.name), &mut warnings);
    }
    for fb in &ast.fb_defs {
        loop_bound_warnings(&fb.body, &format!("FUNCTION_BLOCK {}", fb.name), &mut warnings);
    }
    for f in &ast.func_defs {
        loop_bound_warnings(&f.body, &format!("FUNCTION {}", f.name), &mut warnings);
    }
    let il_names = reserved_names(ast, IL_OPERATOR_NAMES);
    if !il_names.is_empty() {
        warnings.push(format!(
            "{}: this name is an Instruction List operator, and a toolchain that reads both languages (MATIEC does) reserves it as a keyword even in ST. The program is valid here and will not build there - rename before exporting to such a target.",
            il_names.join(", ")
        ));
    }
    let sfc_names = reserved_names(ast, SFC_KEYWORD_NAMES);
    if !sfc_names.is_empty() {
        warnings.push(format!(
            "{}: this name is a Sequential Function Chart keyword, and a toolchain that also reads SFC (MATIEC does) reserves it even in ST. The program is valid here and will not build there; rename it before exporting to such a target.",
            sfc_names.join(", ")
        ));
    }
    let fn_names = reserved_names(ast, STANDARD_FUNCTION_NAMES);
    if !fn_names.is_empty() {
        warnings.push(format!(
            "{}: this name is an IEC standard function, which a strict toolchain (MATIEC) refuses as a variable name. The program is valid here and will not build there; rename it before exporting to such a target.",
            fn_names.join(", ")
        ));
    }
    let cal_names = reserved_names(ast, CALENDAR_TYPE_WORDS);
    if !cal_names.is_empty() {
        warnings.push(format!(
            "{}: this name is an IEC elementary type (DATE, TOD / TIME_OF_DAY, DT / DATE_AND_TIME), which every IEC compiler reserves; MATIEC refuses it as a variable name. It is allowed here so that older programs keep working; rename it before exporting to such a target.",
            cal_names.join(", ")
        ));
    }
    let undeclared = globals_without_external(ast);
    if !undeclared.is_empty() {
        warnings.push(format!(
            "{}: a POU uses a VAR_GLOBAL or a top-level variable without declaring it in VAR_EXTERNAL. This engine allows it; IEC wants the declaration, so add it before exporting to a target whose compiler is strict.",
            undeclared.join("; ")
        ));
    }
    if let Some(cfg) = &ast.configuration {
        let type_names: HashSet<String> = ast
            .program_defs
            .iter()
            .map(|p| ident_key(&p.name))
            .collect();
        let type_named_insts: Vec<&str> = cfg
            .programs
            .iter()
            .filter(|p| type_names.contains(&ident_key(&p.name)))
            .map(|p| p.name.as_str())
            .collect();
        if !type_named_insts.is_empty() {
            warnings.push(format!(
                "{}: a program instance spelled like a PROGRAM type. That is valid, but MATIEC refuses the CONFIGURATION (\"invalid program name\"); rename the instance before exporting to such a target.",
                type_named_insts.join(", ")
            ));
        }
        if !program_lines_in_priority_order(cfg) {
            warnings.push("The CONFIGURATION's PROGRAM lines are not in priority order. When tasks come due together this engine runs them by PRIORITY, but MATIEC ignores PRIORITY and runs the instances in the order their PROGRAM lines are written, so put higher-priority instances first (and any with no task last) for such a target.".to_owned());
        }
    }
    if !ladder_rungs.is_empty() {
        warnings.push("The ladder diagram goes out as the Structured Text it runs as here: IEC defines no text for LD, so a text file carries its logic, not its rungs. Its temporaries are declared in a VAR block of their own (LD_C for a rung condition held across a write, LD_E and LD_M for an edge and its memory, LD_R for the result of a function that starts a rung).".to_owned());
        let mut seen_gaps = HashSet::new();
        for rungs in ladder_rungs {
            for gap in ladder_export_caveats(rungs) {
                if seen_gaps.insert(gap.clone()) {
                    warnings.push(gap);
                }
            }
        }
    }
    let set_reset = set_reset_names(ast);
    if !set_reset.is_empty() {
        warnings.push(format!(
            "{}: a variable named S or R. Some targets reserve those two letters for set and reset (S=, R=), so the program may not build there as written; rename {} (Set, Reset, ...) before exporting to such a target.",
            set_reset.join(", "),
            if set_reset.len() == 1 { "it" } else { "them" }
        ));
    }
    if !ast.subrange_defs.is_empty() {
        warnings.push("Subrange bounds are exported, but not every target enforces them at run time the way the simulator does (it faults the scan on an out-of-range store).".to_owned());
    }
    let mixed = mixed_located_blocks(ast);
    if !mixed.is_empty() {
        warnings.push(format!(
            "{}: a VAR block holds both located (AT %...) and ordinary variables. STruC++ (the compiler OpenPLC ships) builds that, but an IEC 2nd-edition compiler such as MATIEC takes located declarations only in a VAR block of their own; split the block before exporting to such a target.",
            mixed.join(", ")
        ));
    }
    warnings
}
