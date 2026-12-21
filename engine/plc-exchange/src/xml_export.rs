//! PLCopen TC6 XML 2.01 & IEC 61131-3 text exporter (`export.ts` + `exportAddData.ts`
//! + case-preserving diagram lowering for `expandDiagrams`).

use crate::export_ast::{
    Ast, ConfigurationDef, DEFAULT_STRING_LEN, DataType, Decl, EnumDef, Expr, FbDef, Initializer,
    InterfaceDef, MethodDef, TokKind, ident_key, lex_export, program_only, u16_slice,
};
use crate::export_resolve::{
    check_concrete_functions, checked_export_ast, folded_capacities, token_text_at,
};
use crate::export_warnings::{
    add_data_warnings, export_warnings, ladder_export_caveats, motion_library_warning,
};
use crate::fbd_xml::{FbdBlockXml, FbdPinXml, fbd_body_xml};
use crate::ladder_xml::{
    LdElemXml, LdExitXml, LdPinXml, LdResolvedXml, LdRungXml, OIP_XML, ladder_body_xml,
};
use crate::sfc_xml::{
    SfcActionXml, SfcAssocXml, SfcSectionXml, SfcStepXml, SfcTransXml, sfc_actions_xml,
    sfc_body_xml,
};
use crate::text_export::{
    IecTextOptions, canonical_syntax, controller_body, declared_library_name, expand_bits,
    render_iec_text, split_library,
};
use crate::xml::esc;
use oip_plc_compiler::query::diagrams::query_read_diagrams;
use oip_plc_compiler::query::json::{JsonVal, parse_json};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

// ---------------------------------------------------------------------------
// Options & output
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ExportOptions {
    pub program_name: String,
    pub project_name: String,
    pub company_name: String,
    pub timestamp: String,
    pub scan_ms: f64,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            program_name: "Main".to_owned(),
            project_name: "Untitled".to_owned(),
            company_name: "Open Industry Project".to_owned(),
            timestamp: "1970-01-01T00:00:00".to_owned(),
            scan_ms: 100.0,
        }
    }
}

pub struct ExportOutput {
    pub content: String,
    pub filename: String,
    pub warnings: Vec<String>,
}

// ---------------------------------------------------------------------------
// Diagram reader bridge over `oip_plc_compiler::query::diagrams`
// ---------------------------------------------------------------------------

struct ParsedLadder {
    pou: String,
    whole: bool,
    start: usize,
    end: usize,
    decl_end: usize,
    rungs: Vec<LdRungXml>,
}

struct ParsedSfcAssoc {
    name: String,
    qualifier: String,
    duration: Option<String>,
    has_duration_var: bool,
    requested: String,
}

struct ParsedSfcStep {
    name: String,
    initial: bool,
    active: String,
    elapsed: String,
    associations: Vec<ParsedSfcAssoc>,
}

struct ParsedSfcTrans {
    sources: Vec<String>,
    destinations: Vec<String>,
    guard: String,
    evaluated: String,
    result: String,
}

struct ParsedSfcAction {
    name: String,
    body: String,
    running: String,
}

struct ParsedSfc {
    pou: String,
    start: usize,
    end: usize,
    decl_end: usize,
    steps: Vec<ParsedSfcStep>,
    transitions: Vec<ParsedSfcTrans>,
    actions: Vec<ParsedSfcAction>,
}

struct ParsedFbd {
    pou: String,
    start: usize,
    end: usize,
    blocks: Vec<FbdBlockXml>,
}

struct ParsedDiagrams {
    ladder: Vec<ParsedLadder>,
    sfc: Vec<ParsedSfc>,
    fbd: Vec<ParsedFbd>,
}

fn parse_ld_elem_json(v: &JsonVal) -> Option<LdElemXml> {
    let kind = v.get_str("type").or_else(|| v.get_str("kind"))?;
    match kind {
        "contact" => Some(LdElemXml::Contact {
            mode: v.get_str("mode").unwrap_or("open").to_owned(),
            operand: v.get_str("operand").unwrap_or("").to_owned(),
        }),
        "coil" => Some(LdElemXml::Coil {
            mode: v.get_str("mode").unwrap_or("normal").to_owned(),
            operand: v.get_str("operand").unwrap_or("").to_owned(),
        }),
        "branch" => {
            let paths = v
                .get("paths")
                .and_then(JsonVal::as_arr)?
                .iter()
                .map(|p| {
                    p.as_arr()
                        .map(|arr| arr.iter().filter_map(parse_ld_elem_json).collect())
                        .unwrap_or_default()
                })
                .collect();
            Some(LdElemXml::Branch { paths })
        }
        "box" => {
            let head = v.get_str("head").unwrap_or("").to_owned();
            let func = v.get_bool("func").unwrap_or(false);
            let pins = v
                .get("pins")
                .and_then(JsonVal::as_arr)
                .map(|arr| {
                    arr.iter()
                        .map(|p| LdPinXml {
                            name: p.get_str("name").unwrap_or("").to_owned(),
                            value: p.get_str("value").map(str::to_owned),
                            out: p.get_bool("out").unwrap_or(false),
                            inout: p.get_bool("inout").unwrap_or(false),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let resolved = v.get("resolved").and_then(|r| {
                if matches!(r, JsonVal::Null) {
                    return None;
                }
                Some(LdResolvedXml {
                    type_name: r.get_str("type").unwrap_or("").to_owned(),
                    input: r.get_str("input").map(str::to_owned),
                    output: r.get_str("output").unwrap_or("").to_owned(),
                })
            });
            Some(LdElemXml::Box {
                head,
                func,
                pins,
                resolved,
            })
        }
        _ => None,
    }
}

fn read_diagrams_from_compiler(units: &[u16]) -> ParsedDiagrams {
    let bytes = query_read_diagrams(units);
    let Some(val) = parse_json(&bytes) else {
        return ParsedDiagrams {
            ladder: Vec::new(),
            sfc: Vec::new(),
            fbd: Vec::new(),
        };
    };

    let ladder = val
        .get("ladder")
        .and_then(JsonVal::as_arr)
        .map(|arr| {
            arr.iter()
                .map(|sec| {
                    let rungs = sec
                        .get("rungs")
                        .and_then(JsonVal::as_arr)
                        .map(|rs| {
                            rs.iter()
                                .map(|r| {
                                    let exit = r.get("exit").and_then(|ex| match ex.get_str("kind")
                                    {
                                        Some("return") => Some(LdExitXml::Return),
                                        Some("jump") => Some(LdExitXml::Jump(
                                            ex.get_str("label").unwrap_or("").to_owned(),
                                        )),
                                        _ => None,
                                    });
                                    let elements = r
                                        .get("elements")
                                        .and_then(JsonVal::as_arr)
                                        .map(|els| {
                                            els.iter().filter_map(parse_ld_elem_json).collect()
                                        })
                                        .unwrap_or_default();
                                    LdRungXml {
                                        comment: r.get_str("comment").unwrap_or("").to_owned(),
                                        label: r.get_str("label").map(str::to_owned),
                                        elements,
                                        exit,
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    ParsedLadder {
                        pou: sec.get_str("pou").unwrap_or("").to_owned(),
                        whole: sec.get_bool("whole").unwrap_or(false),
                        start: sec.get("start").and_then(JsonVal::as_usize).unwrap_or(0),
                        end: sec.get("end").and_then(JsonVal::as_usize).unwrap_or(0),
                        decl_end: sec.get("declEnd").and_then(JsonVal::as_usize).unwrap_or(0),
                        rungs,
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    let sfc = val
        .get("sfc")
        .and_then(JsonVal::as_arr)
        .map(|arr| {
            arr.iter()
                .map(|sec| {
                    let steps = sec
                        .get("steps")
                        .and_then(JsonVal::as_arr)
                        .map(|ss| {
                            ss.iter()
                                .map(|s| {
                                    let associations = s
                                        .get("associations")
                                        .and_then(JsonVal::as_arr)
                                        .map(|as_arr| {
                                            as_arr
                                                .iter()
                                                .map(|a| {
                                                    let duration =
                                                        a.get_str("duration").map(str::to_owned);
                                                    let has_duration_var =
                                                        a.get("durationPos").is_some_and(|v| {
                                                            !matches!(v, JsonVal::Null)
                                                        });
                                                    ParsedSfcAssoc {
                                                        name: a
                                                            .get_str("name")
                                                            .unwrap_or("")
                                                            .to_owned(),
                                                        qualifier: a
                                                            .get_str("qualifier")
                                                            .unwrap_or("N")
                                                            .to_owned(),
                                                        duration,
                                                        has_duration_var,
                                                        requested: a
                                                            .get_str("requested")
                                                            .unwrap_or("")
                                                            .to_owned(),
                                                    }
                                                })
                                                .collect()
                                        })
                                        .unwrap_or_default();
                                    ParsedSfcStep {
                                        name: s.get_str("name").unwrap_or("").to_owned(),
                                        initial: s.get_bool("initial").unwrap_or(false),
                                        active: s.get_str("active").unwrap_or("").to_owned(),
                                        elapsed: s.get_str("elapsed").unwrap_or("").to_owned(),
                                        associations,
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let transitions = sec
                        .get("transitions")
                        .and_then(JsonVal::as_arr)
                        .map(|ts| {
                            ts.iter()
                                .map(|t| {
                                    let read_eps = |key: &str| -> Vec<String> {
                                        t.get(key)
                                            .and_then(JsonVal::as_arr)
                                            .map(|ep| {
                                                ep.iter()
                                                    .filter_map(|e| {
                                                        e.get_str("name").map(str::to_owned)
                                                    })
                                                    .collect()
                                            })
                                            .unwrap_or_default()
                                    };
                                    ParsedSfcTrans {
                                        sources: read_eps("sources"),
                                        destinations: read_eps("destinations"),
                                        guard: t.get_str("guard").unwrap_or("").to_owned(),
                                        evaluated: t.get_str("evaluated").unwrap_or("").to_owned(),
                                        result: t.get_str("result").unwrap_or("").to_owned(),
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let actions = sec
                        .get("actions")
                        .and_then(JsonVal::as_arr)
                        .map(|acts| {
                            acts.iter()
                                .map(|a| ParsedSfcAction {
                                    name: a.get_str("name").unwrap_or("").to_owned(),
                                    body: a.get_str("body").unwrap_or("").to_owned(),
                                    running: a.get_str("running").unwrap_or("").to_owned(),
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    ParsedSfc {
                        pou: sec.get_str("pou").unwrap_or("").to_owned(),
                        start: sec.get("start").and_then(JsonVal::as_usize).unwrap_or(0),
                        end: sec.get("end").and_then(JsonVal::as_usize).unwrap_or(0),
                        decl_end: sec.get("declEnd").and_then(JsonVal::as_usize).unwrap_or(0),
                        steps,
                        transitions,
                        actions,
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    let fbd = val
        .get("fbd")
        .and_then(JsonVal::as_arr)
        .map(|arr| {
            arr.iter()
                .map(|sec| {
                    let blocks = sec
                        .get("blocks")
                        .and_then(JsonVal::as_arr)
                        .map(|bs| {
                            bs.iter()
                                .map(|b| {
                                    let read_pins = |key: &str| -> Vec<FbdPinXml> {
                                        b.get(key)
                                            .and_then(JsonVal::as_arr)
                                            .map(|ps| {
                                                ps.iter()
                                                    .map(|p| FbdPinXml {
                                                        name: p
                                                            .get_str("name")
                                                            .unwrap_or("")
                                                            .to_owned(),
                                                        text: p
                                                            .get_str("text")
                                                            .unwrap_or("")
                                                            .to_owned(),
                                                        inout: p
                                                            .get_bool("inout")
                                                            .unwrap_or(false),
                                                    })
                                                    .collect()
                                            })
                                            .unwrap_or_default()
                                    };
                                    FbdBlockXml {
                                        name: b.get_str("name").unwrap_or("").to_owned(),
                                        instance: b.get_str("instance").map(str::to_owned),
                                        inputs: read_pins("inputs"),
                                        outputs: read_pins("outputs"),
                                        comment: b.get_str("comment").unwrap_or("").to_owned(),
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    ParsedFbd {
                        pou: sec.get_str("pou").unwrap_or("").to_owned(),
                        start: sec.get("start").and_then(JsonVal::as_usize).unwrap_or(0),
                        end: sec.get("end").and_then(JsonVal::as_usize).unwrap_or(0),
                        blocks,
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    ParsedDiagrams { ladder, sfc, fbd }
}

// ---------------------------------------------------------------------------
// Case-preserving diagram lowering (for `expandDiagrams`)
// ---------------------------------------------------------------------------

struct FreshNames {
    used: HashSet<String>,
}

impl FreshNames {
    fn from_source(source: &str) -> Self {
        let mut used = HashSet::new();
        if let Ok((_, toks)) = lex_export(source) {
            for t in toks {
                if t.kind == TokKind::Ident {
                    used.insert(ident_key(&t.value));
                }
            }
        }
        Self { used }
    }

    fn next(&mut self, stem: &str) -> String {
        for n in 1usize.. {
            let name = format!("{stem}{n}");
            if self.used.insert(ident_key(&name)) {
                return name;
            }
        }
        unreachable!()
    }
}

fn operand_reads(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let Ok((_, toks)) = lex_export(text) else {
        return out;
    };
    for (i, t) in toks.iter().enumerate() {
        if t.kind == TokKind::Ident
            && t.qualifier.is_none()
            && !toks
                .get(i.wrapping_sub(1))
                .is_some_and(|p| p.kind == TokKind::Op && p.value == ".")
        {
            out.insert(ident_key(&t.value));
        }
    }
    out
}

fn operand_root(text: &str) -> Option<String> {
    let Ok((_, toks)) = lex_export(text) else {
        return None;
    };
    toks.first()
        .filter(|t| t.kind == TokKind::Ident || t.kind == TokKind::Addr)
        .map(|t| ident_key(&t.value))
}

#[derive(Clone)]
struct LdCond {
    expr: String,
    is_true: bool,
    is_temp: bool,
    prec: u8, // 3=atom, 2=not, 1=and, 0=or
    reads: HashSet<String>,
}

impl LdCond {
    fn rail() -> Self {
        Self {
            expr: "TRUE".to_owned(),
            is_true: true,
            is_temp: false,
            prec: 3,
            reads: HashSet::new(),
        }
    }

    fn atom(text: &str, temp: bool) -> Self {
        Self {
            expr: text.to_owned(),
            is_true: false,
            is_temp: temp,
            prec: 3,
            reads: operand_reads(text),
        }
    }

    fn wrap(&self, min_prec: u8) -> String {
        if self.prec < min_prec {
            format!("({})", self.expr)
        } else {
            self.expr.clone()
        }
    }

    fn not(self) -> Self {
        if self.is_true {
            return Self {
                expr: "FALSE".to_owned(),
                is_true: false,
                is_temp: false,
                prec: 3,
                reads: HashSet::new(),
            };
        }
        Self {
            expr: format!("NOT {}", self.wrap(2)),
            is_true: false,
            is_temp: false,
            prec: 2,
            reads: self.reads,
        }
    }

    fn and(self, rhs: Self) -> Self {
        if self.is_true {
            return rhs;
        }
        if rhs.is_true {
            return self;
        }
        let expr = format!("{} AND {}", self.wrap(1), rhs.wrap(1));
        let mut reads = self.reads;
        reads.extend(rhs.reads);
        Self {
            expr,
            is_true: false,
            is_temp: false,
            prec: 1,
            reads,
        }
    }

    fn or(items: Vec<Self>) -> Self {
        if items.is_empty() {
            return Self {
                expr: "FALSE".to_owned(),
                is_true: false,
                is_temp: false,
                prec: 3,
                reads: HashSet::new(),
            };
        }
        if items.iter().any(|c| c.is_true) {
            return Self::rail();
        }
        if items.len() == 1 {
            return items.into_iter().next().unwrap();
        }
        let mut reads = HashSet::new();
        let mut parts = Vec::with_capacity(items.len());
        for c in items {
            reads.extend(c.reads);
            parts.push(c.expr);
        }
        Self {
            expr: parts.join(" OR "),
            is_true: false,
            is_temp: false,
            prec: 0,
            reads,
        }
    }
}

struct LdLowerer<'a> {
    fresh: &'a mut FreshNames,
    temps: Vec<(String, String)>,
    st: String,
    live: Vec<LdCond>,
}

impl<'a> LdLowerer<'a> {
    fn temp(&mut self, stem: &str, ty: &str) -> String {
        let name = self.fresh.next(stem);
        self.temps.push((name.clone(), ty.to_owned()));
        name
    }

    fn capture(&mut self, c: &LdCond) -> LdCond {
        if c.is_true || c.is_temp {
            return c.clone();
        }
        let name = self.temp("LD_C", "BOOL");
        let _ = writeln!(self.st, "{name} := {};", c.expr);
        LdCond::atom(&name, true)
    }

    fn before_write(&mut self, roots: &HashSet<String>) {
        if roots.is_empty() {
            return;
        }
        for i in 0..self.live.len() {
            if self.live[i].reads.iter().any(|r| roots.contains(r)) {
                let c = self.live[i].clone();
                self.live[i] = self.capture(&c);
            }
        }
    }

    fn write_coil(&mut self, op: &str, c: &LdCond, set_val: Option<bool>, negate: bool) {
        let mut roots = HashSet::new();
        if let Some(r) = operand_root(op) {
            roots.insert(r);
        }
        self.before_write(&roots);
        // Re-read the slot if `before_write` captured our condition in place, otherwise use `c`.
        let effective = if self.live.last().is_some_and(|top| top.is_temp) && !c.is_temp && !c.is_true {
            self.live.last().unwrap().clone()
        } else {
            c.clone()
        };
        let rhs = if negate { effective.not() } else { effective };
        match set_val {
            None => {
                let _ = writeln!(self.st, "{op} := {};", rhs.expr);
            }
            Some(val) => {
                let vstr = if val { "TRUE" } else { "FALSE" };
                if rhs.is_true {
                    let _ = writeln!(self.st, "{op} := {vstr};");
                } else {
                    let _ = writeln!(self.st, "IF {} THEN {op} := {vstr}; END_IF;", rhs.expr);
                }
            }
        }
    }

    fn elem_is_coil_only(els: &[LdElemXml]) -> bool {
        !els.is_empty()
            && els.iter().all(|el| match el {
                LdElemXml::Coil { .. } => true,
                LdElemXml::Branch { paths } => paths.iter().all(|p| Self::elem_is_coil_only(p)),
                _ => false,
            })
    }

    fn series(&mut self, els: &[LdElemXml], cur: LdCond, used: bool) -> LdCond {
        let slot = self.live.len();
        self.live.push(cur);
        for (i, el) in els.iter().enumerate() {
            let last = i + 1 == els.len();
            let keep_live = !last || used;
            let cur_val = if keep_live {
                self.live[slot].clone()
            } else {
                std::mem::replace(&mut self.live[slot], LdCond::rail())
            };
            let next_cur = self.element(el, cur_val, keep_live, slot);
            self.live[slot] = next_cur;
        }
        self.live.pop().unwrap_or_else(LdCond::rail)
    }

    fn element(&mut self, el: &LdElemXml, cur: LdCond, used: bool, slot: usize) -> LdCond {
        match el {
            LdElemXml::Contact { mode, operand } => match mode.as_str() {
                "open" => cur.and(LdCond::atom(operand, false)),
                "closed" => cur.and(LdCond::atom(operand, false).not()),
                "rising" | "falling" => {
                    let edge = self.temp("LD_E", "BOOL");
                    let mem = self.temp("LD_M", "BOOL");
                    if mode == "rising" {
                        let _ = writeln!(self.st, "{edge} := {operand} AND NOT {mem};");
                    } else {
                        let _ = writeln!(self.st, "{edge} := NOT {operand} AND {mem};");
                    }
                    let _ = writeln!(self.st, "{mem} := {operand};");
                    cur.and(LdCond::atom(&edge, true))
                }
                _ => cur,
            },
            LdElemXml::Coil { mode, operand } => match mode.as_str() {
                "normal" => {
                    self.write_coil(operand, &cur, None, false);
                    if used { self.live[slot].clone() } else { cur }
                }
                "negated" => {
                    self.write_coil(operand, &cur, None, true);
                    if used { self.live[slot].clone() } else { cur }
                }
                "set" => {
                    self.write_coil(operand, &cur, Some(true), false);
                    if used { self.live[slot].clone() } else { cur }
                }
                "reset" => {
                    self.write_coil(operand, &cur, Some(false), false);
                    if used { self.live[slot].clone() } else { cur }
                }
                "rising" | "falling" => {
                    let held = self.capture(&cur);
                    if used {
                        self.live[slot] = held.clone();
                    }
                    let mem = self.temp("LD_M", "BOOL");
                    let edge_cond = if mode == "rising" {
                        held.clone().and(LdCond::atom(&mem, true).not())
                    } else {
                        held.clone().not().and(LdCond::atom(&mem, true))
                    };
                    self.write_coil(operand, &edge_cond, None, false);
                    let _ = writeln!(self.st, "{mem} := {};", held.expr);
                    held
                }
                _ => cur,
            },
            LdElemXml::Branch { paths } => {
                let entry = self.capture(&cur);
                let mut order: Vec<usize> = (0..paths.len()).collect();
                order.sort_by_key(|&i| usize::from(Self::elem_is_coil_only(&paths[i])));
                let mut outs = Vec::new();
                for idx in order {
                    let p = &paths[idx];
                    let out = self.series(p, entry.clone(), used);
                    if !Self::elem_is_coil_only(p) {
                        outs.push(out);
                    }
                }
                if outs.is_empty() {
                    entry
                } else {
                    LdCond::or(outs)
                }
            }
            LdElemXml::Box {
                head,
                func,
                pins,
                resolved,
            } => {
                let mut writes = HashSet::new();
                for p in pins {
                    if (p.out || p.inout)
                        && let Some(v) = &p.value
                        && let Some(r) = operand_root(v)
                    {
                        writes.insert(r);
                    }
                }
                if !*func
                    && let Some(r) = operand_root(head)
                {
                    writes.insert(r);
                }
                self.before_write(&writes);
                let cur = if used { self.live[slot].clone() } else { cur };

                let res_in = resolved.as_ref().and_then(|r| r.input.as_deref());
                let res_out = resolved.as_ref().map(|r| r.output.as_str()).unwrap_or("ENO");

                if *func {
                    let head_up = ident_key(head);
                    // Build the function call expression (operators, comparisons, std/user functions)
                    let expr = self.func_call_expr(head, &head_up, pins);
                    if res_in.is_none() || res_out.eq_ignore_ascii_case("OUT") {
                        // Function carries the rung result (bare OUT).
                        let tmp = self.temp("LD_R", "BOOL");
                        if cur.is_true {
                            let _ = writeln!(self.st, "{tmp} := {expr};");
                        } else {
                            let _ = writeln!(
                                self.st,
                                "IF {} THEN {tmp} := {expr}; ELSE {tmp} := FALSE; END_IF;",
                                cur.expr
                            );
                        }
                        return LdCond::atom(&tmp, true);
                    }
                    let out_pin = pins
                        .iter()
                        .find(|p| p.out && p.name.eq_ignore_ascii_case("OUT"));
                    let stmt = if let Some(dest) = out_pin.and_then(|p| p.value.as_deref()) {
                        format!("{dest} := {expr};")
                    } else {
                        format!("{expr};")
                    };
                    if cur.is_true {
                        let _ = writeln!(self.st, "{stmt}");
                    } else {
                        let _ = writeln!(self.st, "IF {} THEN {stmt} END_IF;", cur.expr);
                    }
                    cur
                } else {
                    let mut args = Vec::new();
                    let enabled = res_in.is_some_and(|n| n.eq_ignore_ascii_case("EN"));
                    if !enabled && let Some(inp) = res_in {
                        args.push(format!("{inp} := {}", cur.expr));
                    }
                    for p in pins {
                        if let Some(val) = &p.value {
                            if p.out {
                                args.push(format!("{} => {val}", p.name));
                            } else {
                                args.push(format!("{} := {val}", p.name));
                            }
                        }
                    }
                    let call = format!("{head}({});", args.join(", "));
                    if enabled {
                        if cur.is_true {
                            let _ = writeln!(self.st, "{call}");
                        } else {
                            let _ = writeln!(self.st, "IF {} THEN {call} END_IF;", cur.expr);
                        }
                        if res_out.eq_ignore_ascii_case("ENO") {
                            cur
                        } else {
                            LdCond::atom(&format!("{head}.{res_out}"), false)
                        }
                    } else {
                        let _ = writeln!(self.st, "{call}");
                        if res_out.eq_ignore_ascii_case("ENO") {
                            cur
                        } else {
                            LdCond::atom(&format!("{head}.{res_out}"), false)
                        }
                    }
                }
            }
        }
    }

    fn func_call_expr(&self, head: &str, head_up: &str, pins: &[LdPinXml]) -> String {
        let in_pins: Vec<&LdPinXml> = pins
            .iter()
            .filter(|p| !p.out && p.value.is_some())
            .collect();
        let ordered_vals = |formals: Option<&[&str]>| -> Vec<&str> {
            if let Some(f) = formals
                && f.len() == in_pins.len()
            {
                let mut out = Vec::with_capacity(f.len());
                for &fname in f {
                    if let Some(p) = in_pins.iter().find(|p| p.name.eq_ignore_ascii_case(fname)) {
                        out.push(p.value.as_deref().unwrap_or(""));
                    }
                }
                if out.len() == in_pins.len() {
                    return out;
                }
            }
            in_pins
                .iter()
                .filter_map(|p| p.value.as_deref())
                .collect()
        };
        let formals = oip_plc_compiler::diagram_source::formals(head_up);
        let in_vals = ordered_vals(formals);
        match head_up {
            "MOVE" if in_vals.len() == 1 => in_vals[0].to_owned(),
            "NOT" if in_vals.len() == 1 => format!("(NOT {})", in_vals[0]),
            "AND" | "OR" | "XOR" | "MOD" if in_vals.len() >= 2 => {
                format!("({})", in_vals.join(&format!(" {head_up} ")))
            }
            _ => {
                let is_std = oip_plc_compiler::function_source::reserved(head_up)
                    || formals.is_some()
                    || head_up.contains("_TO_");
                if is_std {
                    format!("{head}({})", in_vals.join(", "))
                } else {
                    let args: Vec<String> = pins
                        .iter()
                        .filter(|p| {
                            p.value.is_some()
                                && !(p.out && p.name.eq_ignore_ascii_case("OUT"))
                        })
                        .map(|p| {
                            let v = p.value.as_deref().unwrap_or("");
                            if p.out {
                                format!("{} => {v}", p.name)
                            } else {
                                format!("{} := {v}", p.name)
                            }
                        })
                        .collect();
                    format!("{head}({})", args.join(", "))
                }
            }
        }
    }
}

fn lower_ladder_section(sec: &ParsedLadder, fresh: &mut FreshNames) -> (Vec<(String, String)>, String) {
    let mut lowerer = LdLowerer {
        fresh,
        temps: Vec::new(),
        st: String::new(),
        live: Vec::new(),
    };
    let mut labels: HashMap<String, usize> = HashMap::new();
    for (idx, r) in sec.rungs.iter().enumerate() {
        if let Some(l) = &r.label {
            labels.insert(ident_key(l), idx);
        }
    }
    let mut jump_flags: HashMap<String, String> = HashMap::new();
    let mut flag_order: Vec<String> = Vec::new();
    let mut rung_bodies: Vec<(usize, Option<String>, bool, String)> = Vec::new();

    for (idx, r) in sec.rungs.iter().enumerate() {
        lowerer.st.clear();
        let jump_lbl = match &r.exit {
            Some(LdExitXml::Jump(lbl)) => {
                let k = ident_key(lbl);
                if !jump_flags.contains_key(&k) {
                    let flag = lowerer.temp("LD_J", "BOOL");
                    flag_order.push(flag.clone());
                    jump_flags.insert(k.clone(), flag);
                }
                Some(k)
            }
            _ => None,
        };
        let used = r.exit.is_some();
        let out = lowerer.series(&r.elements, LdCond::rail(), used);
        match &r.exit {
            Some(LdExitXml::Return) => {
                if out.is_true {
                    lowerer.st.push_str("RETURN;\n");
                } else {
                    let _ = writeln!(lowerer.st, "IF {} THEN RETURN; END_IF;", out.expr);
                }
            }
            Some(LdExitXml::Jump(lbl)) => {
                let flag = &jump_flags[&ident_key(lbl)];
                let _ = writeln!(lowerer.st, "{flag} := {};", out.expr);
            }
            None => {}
        }
        rung_bodies.push((idx, jump_lbl, r.label.is_some(), lowerer.st.clone()));
    }

    if flag_order.is_empty() {
        let mut all = String::new();
        for (_, _, _, body) in rung_bodies {
            all.push_str(&body);
        }
        return (lowerer.temps, all);
    }

    // Use Rust ladder jump scheduler (`oip_plc_compiler::ladder::lower`).
    let mut schedule = vec![1u32];
    let mut targets: HashMap<u32, String> = HashMap::new();
    for (_, jump_lbl, labeled, _) in &rung_bodies {
        let target = if let Some(lbl) = jump_lbl {
            let to = labels.get(lbl).copied().unwrap_or(0) as u32 + 1;
            targets.insert(to, jump_flags[lbl].clone());
            to
        } else {
            0
        };
        schedule.push(target);
        schedule.push(u32::from(*labeled));
    }
    let plan = oip_plc_compiler::ladder::lower(&schedule);
    let mut st = String::new();
    for f in &flag_order {
        let _ = writeln!(st, "{f} := FALSE;");
    }
    if plan.first() == Some(&0) {
        let mut cursor = 1;
        for (_, _, _, body) in rung_bodies {
            let count = plan.get(cursor).copied().unwrap_or(0) as usize;
            cursor += 1;
            if count == 0 || body.is_empty() {
                st.push_str(&body);
            } else {
                let active: Vec<&str> = plan[cursor..cursor + count]
                    .iter()
                    .filter_map(|t| targets.get(t).map(String::as_str))
                    .collect();
                let _ = writeln!(st, "IF NOT ({}) THEN\n{body}END_IF;", active.join(" OR "));
            }
            cursor += count;
        }
    } else {
        let pc = lowerer.temp("LD_PC", "DINT");
        let _ = writeln!(st, "{pc} := 0;\nWHILE {pc} < {} DO\nCASE {pc} OF", rung_bodies.len());
        for (n, jump_lbl, _, body) in rung_bodies {
            if n == 0 || plan.get(n).copied().unwrap_or(0) != 0 {
                let _ = writeln!(st, "{n}:");
            }
            st.push_str(&body);
            let next = n + 1;
            if let Some(lbl) = jump_lbl {
                let dest = labels.get(&lbl).copied().unwrap_or(next);
                let flag = &jump_flags[&lbl];
                let _ = writeln!(st, "IF {flag} THEN {pc} := {dest}; ELSE {pc} := {next}; END_IF;");
            } else if plan.get(next).copied().unwrap_or(0) != 0 {
                let _ = writeln!(st, "{pc} := {next};");
            }
        }
        st.push_str("END_CASE;\nEND_WHILE;\n");
    }
    (lowerer.temps, st)
}

fn rewrite_sfc_fragment(text: &str, by_step: &HashMap<String, (&str, &str)>) -> String {
    let Ok((units, toks)) = lex_export(text) else {
        return text.to_owned();
    };
    let mut out = String::new();
    let mut cursor = 0usize;
    let mut i = 0usize;
    while i < toks.len() {
        let t = &toks[i];
        if t.kind == TokKind::Ident
            && t.qualifier.is_none()
            && !toks
                .get(i.wrapping_sub(1))
                .is_some_and(|p| p.kind == TokKind::Op && p.value == ".")
            && toks
                .get(i + 1)
                .is_some_and(|p| p.kind == TokKind::Op && p.value == ".")
            && let Some(field) = toks.get(i + 2)
            && field.kind == TokKind::Ident
            && let Some(&(active, elapsed)) = by_step.get(&ident_key(&t.value))
        {
            let prop = ident_key(&field.value);
            if prop == "X" || prop == "T" {
                out.push_str(&u16_slice(&units, cursor, t.pos.offset));
                if prop == "X" {
                    let _ = write!(out, "({active} = TRUE)");
                } else {
                    let _ = write!(out, "({elapsed} + T#0ms)");
                }
                cursor = field.end;
                i += 3;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&u16_slice(&units, cursor, units.len()));
    out
}

fn lower_sfc_section(sec: &ParsedSfc, fresh: &mut FreshNames) -> (Vec<(String, String)>, String) {
    let mut temps: Vec<(String, String)> = Vec::new();
    fn add_temp(temps: &mut Vec<(String, String)>, name: String, ty: &str) -> String {
        temps.push((name.clone(), ty.to_owned()));
        name
    }
    fn make_temp(
        temps: &mut Vec<(String, String)>,
        fresh: &mut FreshNames,
        stem: &str,
        ty: &str,
    ) -> String {
        let name = fresh.next(stem);
        temps.push((name.clone(), ty.to_owned()));
        name
    }

    let mut by_step: HashMap<String, (&str, &str)> = HashMap::new();
    let mut step_states: Vec<(String, String, String, String, String, bool)> = Vec::new();
    let mut by_step_idx: HashMap<String, usize> = HashMap::new();

    for (idx, s) in sec.steps.iter().enumerate() {
        let active = add_temp(&mut temps, s.active.clone(), "BOOL");
        let elapsed = add_temp(&mut temps, s.elapsed.clone(), "TIME");
        for a in &s.associations {
            add_temp(&mut temps, a.requested.clone(), "BOOL");
        }
        by_step.insert(ident_key(&s.name), (s.active.as_str(), s.elapsed.as_str()));
        by_step_idx.insert(ident_key(&s.name), idx);
        let entering = make_temp(&mut temps, fresh, "SFC_ENTER", "BOOL");
        let leaving = make_temp(&mut temps, fresh, "SFC_LEAVE", "BOOL");
        let timer = make_temp(&mut temps, fresh, "SFC_CLOCK", "TON");
        step_states.push((active, elapsed, entering, leaving, timer, s.initial));
    }
    for t in &sec.transitions {
        add_temp(&mut temps, t.evaluated.clone(), "BOOL");
        add_temp(&mut temps, t.result.clone(), "BOOL");
    }
    for a in &sec.actions {
        add_temp(&mut temps, a.running.clone(), "BOOL");
    }

    let started = make_temp(&mut temps, fresh, "SFC_INIT", "BOOL");
    let mut st = String::new();
    let clock = |timer: &str, run: bool| -> String {
        format!("{timer}(IN := {}, PT := T#106751d);", if run { "TRUE" } else { "FALSE" })
    };

    for (active, elapsed, entering, leaving, timer, initial) in &step_states {
        let init_expr = if *initial {
            format!("NOT {started}")
        } else {
            "FALSE".to_owned()
        };
        let _ = writeln!(st, "{entering} := {init_expr};\n{leaving} := FALSE;");
        let _ = writeln!(
            st,
            "IF {active} THEN\n  {}\n  {elapsed} := {timer}.ET;\nEND_IF;",
            clock(timer, true)
        );
    }
    let _ = writeln!(st, "{started} := TRUE;");

    for t in &sec.transitions {
        let _ = writeln!(st, "{} := FALSE;", t.result);
        let enabled: Vec<String> = t
            .sources
            .iter()
            .filter_map(|name| by_step_idx.get(&ident_key(name)).copied())
            .map(|idx| format!("{} AND NOT {}", step_states[idx].0, step_states[idx].3))
            .collect();
        let _ = writeln!(
            st,
            "{} := {};\nIF {} THEN\n  IF",
            t.evaluated,
            enabled.join(" AND "),
            t.evaluated
        );
        let guard_st = rewrite_sfc_fragment(&t.guard, &by_step);
        let _ = writeln!(st, "{guard_st}");
        let _ = writeln!(st, "  THEN\n    {} := TRUE;", t.result);
        for name in &t.sources {
            if let Some(&idx) = by_step_idx.get(&ident_key(name)) {
                let _ = writeln!(st, "    {} := TRUE;", step_states[idx].3);
            }
        }
        for name in &t.destinations {
            if let Some(&idx) = by_step_idx.get(&ident_key(name)) {
                let _ = writeln!(st, "    {} := TRUE;", step_states[idx].2);
            }
        }
        st.push_str("  END_IF;\nEND_IF;\n");
    }

    for (active, elapsed, entering, leaving, timer, _) in &step_states {
        let _ = writeln!(st, "{entering} := {entering} AND (NOT {active} OR {leaving});");
        let _ = writeln!(
            st,
            "IF {leaving} THEN\n  {active} := FALSE;\n  {}\nEND_IF;",
            clock(timer, false)
        );
        let _ = writeln!(
            st,
            "IF {entering} THEN\n  {active} := TRUE;\n  {}\n  {elapsed} := T#0ms;\nEND_IF;",
            clock(timer, true)
        );
    }

    let mut owners: HashMap<String, Vec<(usize, &ParsedSfcAssoc)>> = HashMap::new();
    for (idx, s) in sec.steps.iter().enumerate() {
        for link in &s.associations {
            owners
                .entry(ident_key(&link.name))
                .or_default()
                .push((idx, link));
        }
    }

    let any = |vs: &[String]| -> String {
        if vs.is_empty() {
            "FALSE".to_owned()
        } else {
            vs.join(" OR ")
        }
    };

    let mut action_conds: Vec<(&ParsedSfcAction, String)> = Vec::new();
    for a in &sec.actions {
        let _ = writeln!(st, "{} := FALSE;", a.running);
        let links = owners
            .get(&ident_key(&a.name))
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let resets: Vec<String> = links
            .iter()
            .filter(|(_, l)| l.qualifier == "R")
            .map(|(idx, _)| step_states[*idx].0.clone())
            .collect();
        let reset = any(&resets);
        let mut run = Vec::new();
        for &(idx, link) in links {
            if link.qualifier == "R" {
                continue;
            }
            let (ref active, ref elapsed, ref entering, ref leaving, _, _) = step_states[idx];
            let held = if matches!(link.qualifier.as_str(), "SD" | "SL") {
                Some(make_temp(&mut temps, fresh, "SFC_HELD", "BOOL"))
            } else {
                None
            };
            let mut duration = link.duration.clone().unwrap_or_default();
            if link.has_duration_var {
                let preset = make_temp(&mut temps, fresh, "SFC_PRESET", "TIME");
                let begin = match &held {
                    Some(h) => format!("{entering} AND NOT {h} AND NOT ({reset})"),
                    None => entering.clone(),
                };
                let _ = writeln!(
                    st,
                    "IF {begin} THEN\n  {preset} := {duration};\n  IF {preset} < T#0ms THEN {preset} := T#0ms; END_IF;\nEND_IF;"
                );
                duration = preset;
            }
            let mut cond = match link.qualifier.as_str() {
                "N" => active.clone(),
                "P" | "P1" => entering.clone(),
                "P0" => leaving.clone(),
                "L" => format!("{active} AND {elapsed} < {duration}"),
                "D" => format!("{active} AND {elapsed} >= {duration}"),
                "S" => format!("{} OR {active}", link.requested),
                "DS" => format!("{} OR ({active} AND {elapsed} >= {duration})", link.requested),
                "SD" | "SL" => {
                    let h = held.as_ref().unwrap();
                    let timer = make_temp(&mut temps, fresh, "SFC_WAIT", "TON");
                    let _ = writeln!(
                        st,
                        "{h} := ({h} OR {entering}) AND NOT ({reset});\n{timer}(IN := {h}, PT := {duration});"
                    );
                    if link.qualifier == "SD" {
                        format!("{h} AND {timer}.ET >= {duration}")
                    } else {
                        let _ = writeln!(
                            st,
                            "IF {h} AND {timer}.ET >= {duration} THEN\n  {h} := FALSE;\n  {timer}(IN := FALSE, PT := {duration});\nEND_IF;"
                        );
                        h.clone()
                    }
                }
                _ => active.clone(),
            };
            if reset != "FALSE" {
                cond = format!("({cond}) AND NOT ({reset})");
            }
            let _ = writeln!(st, "{} := {cond};", link.requested);
            run.push(link.requested.clone());
        }
        action_conds.push((a, any(&run)));
    }
    for (a, cond) in action_conds {
        let _ = writeln!(st, "IF {cond} THEN\n  {} := TRUE;", a.running);
        let body_st = rewrite_sfc_fragment(&a.body, &by_step);
        let _ = writeln!(st, "{body_st}");
        st.push_str("END_IF;\n");
    }

    (temps, st)
}

fn lower_fbd_body(units: &[u16], sec: &ParsedFbd) -> String {
    let raw = u16_slice(units, sec.start, sec.end);
    let trimmed = raw.trim();
    let without_open = if trimmed.len() >= 3 && trimmed[..3].eq_ignore_ascii_case("FBD") {
        &trimmed[3..]
    } else {
        trimmed
    };
    let mut end_str = without_open.trim_end();
    if let Some(s) = end_str.strip_suffix(';') {
        end_str = s.trim_end();
    }
    if end_str.len() >= 7 && end_str[end_str.len() - 7..].eq_ignore_ascii_case("END_FBD") {
        end_str = &end_str[..end_str.len() - 7];
    }
    end_str.trim().to_owned()
}

fn apply_diagram_expansions(
    units: &[u16],
    source: &str,
    diagrams: &ParsedDiagrams,
    only_mixed_ladder: bool,
) -> String {
    let mut fresh = FreshNames::from_source(source);
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    let mut by_pou: HashMap<usize, Vec<(String, String)>> = HashMap::new();

    for ld in &diagrams.ladder {
        if only_mixed_ladder && ld.whole {
            continue;
        }
        let (temps, st) = lower_ladder_section(ld, &mut fresh);
        edits.push((ld.start, ld.end, st.trim_end().to_owned()));
        if !temps.is_empty() {
            by_pou.entry(ld.decl_end).or_default().extend(temps);
        }
    }
    if !only_mixed_ladder {
        for sfc in &diagrams.sfc {
            let (temps, st) = lower_sfc_section(sfc, &mut fresh);
            edits.push((sfc.start, sfc.end, st.trim_end().to_owned()));
            if !temps.is_empty() {
                by_pou.entry(sfc.decl_end).or_default().extend(temps);
            }
        }
        for fbd in &diagrams.fbd {
            let st = lower_fbd_body(units, fbd);
            edits.push((fbd.start, fbd.end, st));
        }
    }
    if edits.is_empty() {
        return source.to_owned();
    }
    for (at, temps) in by_pou {
        let mut block = String::from("VAR\n");
        for (name, ty) in temps {
            let _ = writeln!(block, "  {name} : {ty};");
        }
        block.push_str("END_VAR\n");
        edits.push((at, at, block));
    }
    edits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| (b.1 - b.0).cmp(&(a.1 - a.0))));
    let mut out = units.to_vec();
    for (at, end, text) in edits {
        if at <= end && end <= out.len() {
            let rep: Vec<u16> = text.encode_utf16().collect();
            out.splice(at..end, rep);
        }
    }
    String::from_utf16_lossy(&out)
}

pub fn expand_diagrams_all(source: &str) -> String {
    let units: Vec<u16> = source.encode_utf16().collect();
    let diagrams = read_diagrams_from_compiler(&units);
    apply_diagram_expansions(&units, source, &diagrams, false)
}

pub fn ladder_caveats_for_source(source: &str) -> Vec<String> {
    let units: Vec<u16> = source.encode_utf16().collect();
    let diagrams = read_diagrams_from_compiler(&units);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for ld in &diagrams.ladder {
        for c in ladder_export_caveats(&ld.rungs) {
            if seen.insert(c.clone()) {
                out.push(c);
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Portable text normalization
// ---------------------------------------------------------------------------

pub fn portable_text(source: &str) -> String {
    let s = folded_capacities(source);
    let s = canonical_syntax(&s, false);
    if has_dot_digit(&s) {
        expand_bits(&s)
    } else {
        s
    }
}

fn has_dot_digit(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'.' {
            let mut k = i + 1;
            while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if bytes.get(k).is_some_and(u8::is_ascii_digit) {
                return true;
            }
        }
        i += 1;
    }
    false
}

// ---------------------------------------------------------------------------
// bodyOf + withoutMembers + addData helpers
// ---------------------------------------------------------------------------

pub fn body_of(block_text: &str, end_keyword: Option<&str>, header_length: Option<usize>) -> String {
    let Ok((units, toks)) = lex_export(block_text) else {
        return block_text.trim().to_owned();
    };
    let mut start = 0usize;
    let first_stmt = header_length.map_or(0, |hl| toks.first().map_or(0, |t| t.pos.offset) + hl);
    let mut i = 0usize;
    while i < toks.len() {
        let t = &toks[i];
        if t.kind == TokKind::Eof {
            break;
        }
        if t.pos.offset < first_stmt {
            start = t.end;
        }
        if end_keyword.is_some()
            && t.kind == TokKind::Ident
            && t.value.eq_ignore_ascii_case("USING")
            && toks.get(i + 1).is_some_and(|n| n.kind == TokKind::Ident)
        {
            while i < toks.len() && !(toks[i].kind == TokKind::Op && toks[i].value == ";") {
                i += 1;
            }
            if i < toks.len() {
                start = toks[i].end;
            }
            i += 1;
            continue;
        }
        if t.kind == TokKind::Kw && t.value == "END_VAR" {
            start = t.end;
        }
        i += 1;
    }
    let slice = u16_slice(&units, start, units.len());
    let mut out = slice.as_str().trim_end();
    if let Some(kw) = end_keyword {
        let mut s = out;
        if let Some(st) = s.strip_suffix(';') {
            s = st.trim_end();
        }
        if s.len() >= kw.len() && s[s.len() - kw.len()..].eq_ignore_ascii_case(kw) {
            out = &s[..s.len() - kw.len()];
        }
    }
    out.trim().to_owned()
}

fn program_body(name: &str, program_texts: &HashMap<String, String>) -> Result<String, String> {
    let text = program_texts.get(&ident_key(name)).ok_or_else(|| {
        format!(
            "export: no source block found for PROGRAM '{name}'. The parser and the source peeler disagree about this program, which is a bug in the exporter - please report the program that produced it."
        )
    })?;
    let Ok((units, toks)) = lex_export(text) else {
        return Ok(body_of(text, Some("END_PROGRAM"), None));
    };
    let mut after_off = 0usize;
    for k in 0..toks.len().saturating_sub(1) {
        if toks[k].kind == TokKind::Ident
            && toks[k].value.eq_ignore_ascii_case("PROGRAM")
            && toks[k + 1].kind == TokKind::Ident
        {
            after_off = toks[k + 1].end;
            break;
        }
    }
    let after = u16_slice(&units, after_off, units.len());
    Ok(body_of(&after, Some("END_PROGRAM"), None))
}

fn declared_pou_name(text: &str) -> String {
    let Ok((_, toks)) = lex_export(text) else {
        return String::new();
    };
    for i in 0..toks.len() {
        let t = &toks[i];
        if t.kind == TokKind::Kw && (t.value == "FUNCTION_BLOCK" || t.value == "FUNCTION") {
            let mut k = i + 1;
            if t.value == "FUNCTION_BLOCK" {
                while toks.get(k).is_some_and(|m| {
                    m.kind == TokKind::Ident
                        && matches!(
                            m.value.to_ascii_uppercase().as_str(),
                            "ABSTRACT" | "FINAL" | "PUBLIC" | "INTERNAL"
                        )
                }) && toks.get(k + 1).is_some_and(|n| n.kind == TokKind::Ident)
                {
                    k += 1;
                }
            }
            if let Some(nt) = toks.get(k)
                && nt.kind == TokKind::Ident
            {
                return nt.value.clone();
            }
            break;
        }
    }
    String::new()
}

fn without_members(units: &[u16], from: usize, to: usize, members: &[MethodDef]) -> String {
    let mut spans: Vec<(usize, usize)> = members
        .iter()
        .filter(|m| m.start >= from && m.end <= to)
        .map(|m| (m.start, m.end))
        .collect();
    spans.sort_by_key(|s| s.0);
    let mut text = String::new();
    let mut at = from;
    for (s, e) in spans {
        if s >= at {
            text.push_str(&u16_slice(units, at, s));
        }
        at = e;
        while at < to
            && matches!(
                units.get(at).copied(),
                Some(0x20 | 0x09 | 0x0A | 0x0D)
            )
        {
            at += 1;
        }
        if units.get(at) == Some(&(b';' as u16)) {
            at += 1;
        }
    }
    text.push_str(&u16_slice(units, at, to));
    text.trim().to_owned()
}

fn oip_kind_desc(kind: &str) -> &'static str {
    match kind {
        "edge" => "A rising or falling edge qualifier on a function block input.",
        "fieldaccess" => "An explicit access modifier on a function block variable.",
        "declaration" => "A CLASS, NAMESPACE or USING declaration in Structured Text.",
        "using" => "The namespaces imported by this POU.",
        "programinstance" => {
            "A PROGRAM instance’s RETAIN qualifier and named input and output connections."
        }
        "resource" => "The resource type specified by RESOURCE ... ON.",
        "functionblock" => {
            "What a FUNCTION_BLOCK derives from (extends), the INTERFACEs it implements, and whether it is ABSTRACT or FINAL."
        }
        "method" => "One METHOD, PROPERTY_GET or PROPERTY_SET of a FUNCTION_BLOCK, as Structured Text.",
        "interface" => "One INTERFACE, as its Structured Text, INTERFACE to END_INTERFACE.",
        _ => "",
    }
}

fn oip_data(kind: &str, inner: &str, indent: &str) -> Vec<String> {
    vec![
        format!("{indent}<data name=\"{OIP_XML}/{kind}\" handleUnknown=\"implementation\">"),
        format!("{indent}  {inner}"),
        format!("{indent}</data>"),
    ]
}

fn add_data_info_xml(used: &[&'static str], indent: &str) -> Vec<String> {
    if used.is_empty() {
        return Vec::new();
    }
    let mut out = vec![format!("{indent}<addDataInfo>")];
    for &k in used {
        out.push(format!(
            "{indent}  <info name=\"{OIP_XML}/{k}\" version=\"1.0\" vendor=\"http://www.openindustryproject.org\">"
        ));
        out.push(format!(
            "{indent}    <description><xhtml:p>{}</xhtml:p></description>",
            esc(oip_kind_desc(k))
        ));
        out.push(format!("{indent}  </info>"));
    }
    out.push(format!("{indent}</addDataInfo>"));
    out
}

fn mark_used(used: &mut Vec<&'static str>, kind: &'static str) {
    if !used.contains(&kind) {
        used.push(kind);
    }
}

fn block_oop_xml(
    def: &FbDef,
    units: &[u16],
    indent: &str,
    used: &mut Vec<&'static str>,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut attrs = Vec::new();
    if let Some(ext) = &def.extends {
        attrs.push(format!("extends=\"{}\"", esc(&ext.name)));
    }
    if !def.implements.is_empty() {
        let names: Vec<&str> = def.implements.iter().map(|i| i.name.as_str()).collect();
        attrs.push(format!("implements=\"{}\"", esc(&names.join(","))));
    }
    if def.is_abstract {
        attrs.push("abstract=\"true\"".to_owned());
    }
    if def.is_final {
        attrs.push("final=\"true\"".to_owned());
    }
    if !attrs.is_empty() {
        mark_used(used, "functionblock");
        out.extend(oip_data(
            "functionblock",
            &format!("<functionBlock xmlns=\"{OIP_XML}\" {}/>", attrs.join(" ")),
            indent,
        ));
    }
    for m in &def.methods {
        mark_used(used, "method");
        let src = u16_slice(units, m.start, m.end);
        out.extend(oip_data(
            "method",
            &format!(
                "<method xmlns=\"{OIP_XML}\" name=\"{}\">{}</method>",
                esc(&m.name),
                esc(&src)
            ),
            indent,
        ));
    }
    out
}

fn interface_xml(def: &InterfaceDef, units: &[u16], indent: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let ext = if def.extends.is_empty() {
        String::new()
    } else {
        let names: Vec<&str> = def.extends.iter().map(|x| x.name.as_str()).collect();
        format!(" EXTENDS {}", names.join(", "))
    };
    lines.push(format!("INTERFACE {}{ext}", def.name));
    for u in &def.using {
        lines.push(format!("USING {u};"));
    }
    for m in &def.methods {
        lines.push(u16_slice(units, m.start, m.end));
    }
    lines.push("END_INTERFACE".to_owned());
    let text = lines.join("\n");
    oip_data(
        "interface",
        &format!(
            "<interface xmlns=\"{OIP_XML}\" name=\"{}\">{}</interface>",
            esc(&def.name),
            esc(&text)
        ),
        indent,
    )
}

// ---------------------------------------------------------------------------
// TC6 XML type/value/POU/configuration writers
// ---------------------------------------------------------------------------

fn type_tag(t: &str) -> String {
    if t == "STRING" {
        "string".to_owned()
    } else if t == "WSTRING" {
        "wstring".to_owned()
    } else {
        t.to_ascii_uppercase()
    }
}

fn enum_values_xml(e: &EnumDef, indent: &str) -> Vec<String> {
    let mut out = vec![format!("{indent}<enum>"), format!("{indent}  <values>")];
    for m in &e.members {
        out.push(format!(
            "{indent}    <value name=\"{}\" value=\"{}\"/>",
            esc(&m.name),
            m.value
        ));
    }
    out.push(format!("{indent}  </values>"));
    out.push(format!("{indent}</enum>"));
    out
}

fn inner_type_xml(
    t: &DataType,
    max_len: Option<u32>,
    inline_enums: &HashMap<String, &EnumDef>,
) -> String {
    match t {
        DataType::Struct(s) => format!("<derived name=\"{}\"/>", esc(s)),
        DataType::Enum(e) => {
            if let Some(inline) = inline_enums.get(e) {
                enum_values_xml(inline, "").join("")
            } else {
                format!("<derived name=\"{}\"/>", esc(e))
            }
        }
        DataType::Interface(i) => format!("<derived name=\"{}\"/>", esc(i)),
        DataType::Ref {
            target,
            max_len: rml,
        } => format!(
            "<pointer><baseType>{}</baseType></pointer>",
            type_xml(target, *rml, "", false, inline_enums)
        ),
        DataType::UserFb(f) => format!("<derived name=\"{}\"/>", esc(f)),
        DataType::Array(a) => {
            if let Some(n) = &a.named {
                format!("<derived name=\"{}\"/>", esc(n))
            } else {
                "<derived name=\"ARRAY\"/>".to_owned()
            }
        }
        DataType::Scalar(s) => {
            if t.fb_type_name().is_some() {
                return format!("<derived name=\"{}\"/>", esc(s));
            }
            if matches!(
                s.as_str(),
                "LTIME" | "LDATE" | "LTOD" | "LDT" | "CHAR" | "WCHAR" | "UCHAR" | "USTRING"
            ) {
                let bound = match (s.as_str(), max_len) {
                    ("USTRING", Some(n)) if n != DEFAULT_STRING_LEN => format!("[{n}]"),
                    _ => String::new(),
                };
                return format!("<derived name=\"{s}{bound}\"/>");
            }
            if s == "STRING" || s == "WSTRING" {
                return match max_len {
                    Some(n) if n != DEFAULT_STRING_LEN => {
                        format!("<{} length=\"{n}\"/>", type_tag(s))
                    }
                    _ => format!("<{}/>", type_tag(s)),
                };
            }
            format!("<{}/>", type_tag(s))
        }
    }
}

fn type_xml(
    t: &DataType,
    max_len: Option<u32>,
    indent: &str,
    expand: bool,
    inline_enums: &HashMap<String, &EnumDef>,
) -> String {
    if let DataType::Array(a) = t {
        if a.variable {
            return format!("{indent}<derived name=\"{}\"/>", esc(&t.type_name()));
        }
        if a.named.is_some() && !expand {
            return format!("{indent}{}", inner_type_xml(t, max_len, inline_enums));
        }
        let mut lines = vec![format!("{indent}<array>")];
        for d in &a.dims {
            lines.push(format!(
                "{indent}  <dimension lower=\"{}\" upper=\"{}\"/>",
                d.lo, d.hi
            ));
        }
        let base = if let Some(etn) = &a.elem_type_name {
            format!("<derived name=\"{}\"/>", esc(etn))
        } else {
            inner_type_xml(&a.elem, a.elem_max_len, inline_enums)
        };
        lines.push(format!("{indent}  <baseType>{base}</baseType>"));
        lines.push(format!("{indent}</array>"));
        return lines.join("\n");
    }
    format!("{indent}{}", inner_type_xml(t, max_len, inline_enums))
}

fn value_text(e: &Expr, units: &[u16]) -> String {
    match e {
        Expr::Num { pos, .. } | Expr::Str { pos, .. } | Expr::Bool { pos, .. } => {
            token_text_at(units, pos.offset)
        }
        Expr::Var {
            name,
            qualifier,
            ref_count,
            ..
        } => {
            if let Some(q) = qualifier {
                format!("{q}#{name}")
            } else {
                format!("{name}{}", "^".repeat(*ref_count as usize))
            }
        }
        Expr::Unary { op, expr, .. } => {
            let prefix = match op.as_str() {
                "NOT" => "NOT ",
                "NEG" => "-",
                _ => "+",
            };
            format!("{prefix}{}", value_text(expr, units))
        }
        Expr::Binary {
            op, left, right, ..
        } => format!(
            "({} {op} {})",
            value_text(left, units),
            value_text(right, units)
        ),
        Expr::Call { name, args, .. } => {
            let parts: Vec<String> = args.iter().map(|a| value_text(a, units)).collect();
            format!("{name}({})", parts.join(", "))
        }
        Expr::Member {
            obj,
            field,
            ref_count,
            ..
        } => format!(
            "{}.{field}{}",
            value_text(obj, units),
            "^".repeat(*ref_count as usize)
        ),
        Expr::Bit {
            obj, bit, width, ..
        } => {
            let u = match width {
                Some(8) => "B",
                Some(16) => "W",
                Some(32) => "D",
                _ => "X",
            };
            format!("{}.%{u}{bit}", value_text(obj, units))
        }
        Expr::Index {
            obj,
            indices,
            ref_count,
            ..
        } => {
            let idxs: Vec<String> = indices.iter().map(|x| value_text(x, units)).collect();
            format!(
                "{}[{}]{}",
                value_text(obj, units),
                idxs.join(", "),
                "^".repeat(*ref_count as usize)
            )
        }
        Expr::This { is_super, .. } => {
            if *is_super {
                "SUPER^".to_owned()
            } else {
                "THIS".to_owned()
            }
        }
        Expr::MCall {
            obj, method, args, ..
        } => {
            let parts: Vec<String> = args
                .iter()
                .map(|a| {
                    format!(
                        "{} {} {}",
                        a.name,
                        if a.out { "=>" } else { ":=" },
                        value_text(&a.value, units)
                    )
                })
                .collect();
            format!("{}.{method}({})", value_text(obj, units), parts.join(", "))
        }
        Expr::IsRef { obj, .. } => format!("({} <> NULL)", value_text(obj, units)),
    }
}

fn init_value_xml(v: &Initializer, units: &[u16]) -> String {
    match v {
        Initializer::StructInit { fields, .. } => {
            let mut s = String::from("<structValue>");
            for f in fields {
                if !f.implied {
                    let _ = write!(
                        s,
                        "<value member=\"{}\">{}</value>",
                        esc(&f.name),
                        init_value_xml(&f.value, units)
                    );
                }
            }
            s.push_str("</structValue>");
            s
        }
        Initializer::ArrayInit(items) => {
            let mut s = String::from("<arrayValue>");
            for x in items {
                let _ = write!(s, "<value>{}</value>", init_value_xml(x, units));
            }
            s.push_str("</arrayValue>");
            s
        }
        Initializer::Expr(e) => format!("<simpleValue value=\"{}\"/>", esc(&value_text(e, units))),
    }
}

fn initial_value_xml(d: &Decl, units: &[u16]) -> Option<String> {
    if let Some(si) = &d.struct_init {
        if matches!(si, Initializer::StructInit { implied: true, .. }) {
            return None;
        }
        return Some(init_value_xml(si, units));
    }
    if let Some(ai) = &d.array_init {
        if ai
            .iter()
            .all(|x| matches!(x, Initializer::StructInit { implied: true, .. }))
        {
            return None;
        }
        return Some(init_value_xml(&Initializer::ArrayInit(ai.clone()), units));
    }
    d.init
        .as_ref()
        .map(|e| init_value_xml(&Initializer::Expr(e.clone()), units))
}

fn section_element(section: &str) -> &'static str {
    match section {
        "VAR" => "localVars",
        "VAR_INPUT" => "inputVars",
        "VAR_OUTPUT" => "outputVars",
        "VAR_IN_OUT" => "inOutVars",
        "VAR_TEMP" => "tempVars",
        "VAR_GLOBAL" => "globalVars",
        "VAR_EXTERNAL" => "externalVars",
        _ => "localVars",
    }
}

fn variable_xml(
    d: &Decl,
    units: &[u16],
    indent: &str,
    inline_enums: &HashMap<String, &EnumDef>,
) -> String {
    let address = d
        .location
        .as_deref()
        .or(d.linked.as_deref())
        .map_or(String::new(), |a| format!(" address=\"{}\"", esc(a)));
    let mut lines = vec![format!("{indent}<variable name=\"{}\"{address}>", esc(&d.name))];
    let derived = d
        .range
        .as_ref()
        .map(|r| r.name.as_str())
        .or(d.initial_type_name.as_deref())
        .or_else(|| d.ty.fb_type_name());
    if let Some(dev) = derived {
        lines.push(format!("{indent}  <type><derived name=\"{}\"/></type>", esc(dev)));
    } else {
        lines.push(format!("{indent}  <type>"));
        lines.push(type_xml(&d.ty, d.max_len, &format!("{indent}    "), false, inline_enums));
        lines.push(format!("{indent}  </type>"));
    }
    if let Some(init) = initial_value_xml(d, units) {
        lines.push(format!("{indent}  <initialValue>{init}</initialValue>"));
    }
    if d.edge.is_some() || d.class_field.is_some() {
        lines.push(format!("{indent}  <addData>"));
        if let Some(dir) = d.edge {
            lines.extend(oip_data(
                "edge",
                &format!("<edge xmlns=\"{OIP_XML}\" direction=\"{dir}\"/>"),
                &format!("{indent}    "),
            ));
        }
        if let Some((_, access)) = &d.class_field {
            lines.extend(oip_data(
                "fieldaccess",
                &format!("<fieldAccess xmlns=\"{OIP_XML}\" access=\"{access}\"/>"),
                &format!("{indent}    "),
            ));
        }
        lines.push(format!("{indent}  </addData>"));
    }
    lines.push(format!("{indent}</variable>"));
    lines.join("\n")
}

fn var_sections_xml(
    decls: &[&Decl],
    units: &[u16],
    indent: &str,
    inline_enums: &HashMap<String, &EnumDef>,
) -> String {
    let mut out = Vec::new();
    let mut section = "";
    let mut flags = String::new();
    for d in decls {
        if d.hidden && (d.location.is_some() || d.name.contains('#')) {
            continue;
        }
        let el = section_element(&d.section);
        let qualifiers = format!(
            "{}{}{}",
            if d.constant { " constant=\"true\"" } else { "" },
            if d.retain {
                " retain=\"true\""
            } else if d.non_retain {
                " nonretain=\"true\""
            } else {
                ""
            },
            if d.persistent { " persistent=\"true\"" } else { "" }
        );
        if el != section || qualifiers != flags {
            if !section.is_empty() {
                out.push(format!("{indent}</{section}>"));
            }
            out.push(format!("{indent}<{el}{qualifiers}>"));
            section = el;
            flags = qualifiers;
        }
        out.push(variable_xml(d, units, &format!("{indent}  "), inline_enums));
    }
    if !section.is_empty() {
        out.push(format!("{indent}</{section}>"));
    }
    out.join("\n")
}

fn data_types_xml(
    ast: &Ast,
    indent: &str,
    units: &[u16],
    inline_enums: &HashMap<String, &EnumDef>,
) -> String {
    let mut out = Vec::new();
    for s in &ast.type_defs {
        let mut lines = vec![
            format!("{indent}<dataType name=\"{}\">", esc(&s.name)),
            format!("{indent}  <baseType>"),
            format!("{indent}    <struct>"),
        ];
        for f in &s.fields {
            let inner = if f.ty.is_array() {
                format!(
                    "\n{}\n{indent}    ",
                    type_xml(&f.ty, f.max_len, &format!("{indent}      "), false, inline_enums)
                )
            } else {
                inner_type_xml(&f.ty, f.max_len, inline_enums)
            };
            let init = f.init.as_ref().map_or(String::new(), |i| {
                format!("<initialValue>{}</initialValue>", init_value_xml(i, units))
            });
            let addr = f
                .linked
                .as_deref()
                .map_or(String::new(), |a| format!(" address=\"{}\"", esc(a)));
            lines.push(format!(
                "{indent}    <variable name=\"{}\"{addr}><type>{inner}</type>{init}</variable>",
                esc(&f.name)
            ));
        }
        lines.push(format!("{indent}    </struct>"));
        lines.push(format!("{indent}  </baseType>"));
        lines.push(format!("{indent}</dataType>"));
        out.push(lines.join("\n"));
    }
    for e in &ast.enum_defs {
        if e.inline {
            continue;
        }
        let mut lines = vec![
            format!("{indent}<dataType name=\"{}\">", esc(&e.name)),
            format!("{indent}  <baseType>"),
        ];
        lines.extend(enum_values_xml(e, &format!("{indent}    ")));
        lines.push(format!("{indent}  </baseType>"));
        if let Some(init) = &e.init {
            lines.push(format!(
                "{indent}  <initialValue>{}</initialValue>",
                init_value_xml(init, units)
            ));
        }
        lines.push(format!("{indent}</dataType>"));
        out.push(lines.join("\n"));
    }
    for r in &ast.subrange_defs {
        let signed = matches!(r.base.as_str(), "SINT" | "INT" | "DINT" | "LINT");
        let el = if signed {
            "subrangeSigned"
        } else {
            "subrangeUnsigned"
        };
        let mut lines = vec![
            format!("{indent}<dataType name=\"{}\">", esc(&r.name)),
            format!("{indent}  <baseType>"),
            format!("{indent}    <{el}>"),
            format!("{indent}      <range lower=\"{}\" upper=\"{}\"/>", r.lo, r.hi),
            format!("{indent}      <baseType><{}/></baseType>", type_tag(&r.base)),
            format!("{indent}    </{el}>"),
            format!("{indent}  </baseType>"),
        ];
        if let Some(init) = &r.init {
            lines.push(format!(
                "{indent}  <initialValue>{}</initialValue>",
                init_value_xml(init, units)
            ));
        }
        lines.push(format!("{indent}</dataType>"));
        out.push(lines.join("\n"));
    }
    for a in &ast.alias_defs {
        let mut lines = vec![
            format!("{indent}<dataType name=\"{}\">", esc(&a.name)),
            format!("{indent}  <baseType>"),
            type_xml(&a.ty, a.max_len, &format!("{indent}    "), true, inline_enums),
            format!("{indent}  </baseType>"),
        ];
        if let Some(init) = &a.init {
            lines.push(format!(
                "{indent}  <initialValue>{}</initialValue>",
                init_value_xml(init, units)
            ));
        }
        lines.push(format!("{indent}</dataType>"));
        out.push(lines.join("\n"));
    }
    out.join("\n")
}

enum PouBody<'a> {
    St(String),
    Ld(&'a ParsedLadder),
    Sfc(&'a ParsedSfc),
    Fbd(&'a ParsedFbd),
}

#[allow(clippy::too_many_arguments)]
fn pou_xml(
    name: &str,
    pou_type: &str,
    decls: &[Decl],
    body: PouBody<'_>,
    units: &[u16],
    return_type: Option<&DataType>,
    indent: &str,
    ret_max_len: Option<u32>,
    oop: &[String],
    ret_type_name: Option<&str>,
    inline_enums: &HashMap<String, &EnumDef>,
) -> Result<String, String> {
    let mut lines = vec![
        format!("{indent}<pou name=\"{}\" pouType=\"{pou_type}\">", esc(name)),
        format!("{indent}  <interface>"),
    ];
    if let Some(rt) = return_type {
        let rt_xml = match ret_type_name {
            Some(rtn) => format!("<derived name=\"{}\"/>", esc(rtn)),
            None => inner_type_xml(rt, ret_max_len, inline_enums),
        };
        lines.push(format!("{indent}    <returnType>{rt_xml}</returnType>"));
    }
    let visible_decls: Vec<&Decl> = match body {
        PouBody::St(_) => decls.iter().collect(),
        _ => decls.iter().filter(|d| !d.hidden).collect(),
    };
    let vars = var_sections_xml(&visible_decls, units, &format!("{indent}    "), inline_enums);
    if !vars.is_empty() {
        lines.push(vars);
    }
    let mut own = Vec::new();
    if !oop.is_empty() {
        own.push(format!("{indent}  <addData>"));
        own.extend(oop.iter().cloned());
        own.push(format!("{indent}  </addData>"));
    }
    match body {
        PouBody::St(st) => {
            lines.push(format!("{indent}  </interface>"));
            lines.push(format!("{indent}  <body>"));
            lines.push(format!("{indent}    <ST>"));
            lines.push(format!("{indent}      <xhtml:p>{}</xhtml:p>", esc(&st)));
            lines.push(format!("{indent}    </ST>"));
            lines.push(format!("{indent}  </body>"));
            lines.extend(own);
            lines.push(format!("{indent}</pou>"));
        }
        PouBody::Ld(ld) => {
            let pad = format!("{indent}      ");
            let graph = ladder_body_xml(&ld.rungs, &pad)?;
            lines.push(format!("{indent}  </interface>"));
            lines.push(format!("{indent}  <body>"));
            lines.push(format!("{indent}    <LD>"));
            lines.push(graph);
            lines.push(format!("{indent}    </LD>"));
            lines.push(format!("{indent}  </body>"));
            lines.extend(own);
            lines.push(format!("{indent}</pou>"));
        }
        PouBody::Sfc(sfc) => {
            let pad = format!("{indent}      ");
            let xml_sec = SfcSectionXml {
                steps: sfc
                    .steps
                    .iter()
                    .map(|s| SfcStepXml {
                        name: s.name.clone(),
                        initial: s.initial,
                        associations: s
                            .associations
                            .iter()
                            .map(|a| SfcAssocXml {
                                name: a.name.clone(),
                                qualifier: a.qualifier.clone(),
                                duration: a.duration.clone(),
                            })
                            .collect(),
                    })
                    .collect(),
                actions: Vec::new(),
                transitions: sfc
                    .transitions
                    .iter()
                    .map(|t| SfcTransXml {
                        sources: t.sources.clone(),
                        destinations: t.destinations.clone(),
                        guard: t.guard.clone(),
                    })
                    .collect(),
            };
            let graph = sfc_body_xml(&xml_sec, &pad);
            lines.push(format!("{indent}  </interface>"));
            if !sfc.actions.is_empty() {
                let acts: Vec<SfcActionXml> = sfc
                    .actions
                    .iter()
                    .map(|a| SfcActionXml {
                        name: a.name.clone(),
                        body: a.body.clone(),
                    })
                    .collect();
                lines.push(sfc_actions_xml(&acts, &format!("{indent}  ")));
            }
            lines.push(format!("{indent}  <body>"));
            lines.push(format!("{indent}    <SFC>"));
            lines.push(graph);
            lines.push(format!("{indent}    </SFC>"));
            lines.push(format!("{indent}  </body>"));
            lines.extend(own);
            lines.push(format!("{indent}</pou>"));
        }
        PouBody::Fbd(fbd) => {
            let pad = format!("{indent}      ");
            let graph = fbd_body_xml(&fbd.blocks, &pad);
            lines.push(format!("{indent}  </interface>"));
            lines.push(format!("{indent}  <body>"));
            lines.push(format!("{indent}    <FBD>"));
            lines.push(graph);
            lines.push(format!("{indent}    </FBD>"));
            lines.push(format!("{indent}  </body>"));
            lines.extend(own);
            lines.push(format!("{indent}</pou>"));
        }
    }
    Ok(lines.join("\n"))
}

fn configuration_xml(
    config: Option<&ConfigurationDef>,
    program_name: &str,
    scan_ms: f64,
    globals: &[Decl],
    outside_type: &str,
    units: &[u16],
    inline_enums: &HashMap<String, &EnumDef>,
) -> Result<Vec<String>, String> {
    let mut lines = Vec::new();
    let emit_instance = |p: &crate::export_ast::ProgramInstanceDef,
                         indent: &str,
                         lines: &mut Vec<String>| {
        let tname = p.ty.as_deref().unwrap_or(outside_type);
        let head = format!(
            "{indent}<pouInstance name=\"{}\" typeName=\"{}\"",
            esc(&p.name),
            esc(tname)
        );
        if !p.retain && p.connections.is_empty() && p.block_tasks.is_empty() {
            lines.push(format!("{head}/>"));
            return;
        }
        let mut inner = String::new();
        for c in &p.connections {
            let kind = if c.inout {
                "inOut"
            } else if c.out {
                "output"
            } else {
                "input"
            };
            let val = if c.inout {
                c.path.clone().unwrap_or_default()
            } else {
                value_text(&c.value, units)
            };
            let _ = write!(
                inner,
                "<{kind} name=\"{}\" value=\"{}\"/>",
                esc(&c.name),
                esc(&val)
            );
        }
        for b in &p.block_tasks {
            let _ = write!(
                inner,
                "<blockTask name=\"{}\" task=\"{}\"/>",
                esc(&b.name),
                esc(&b.task)
            );
        }
        let retain_attr = if p.retain { " retain=\"true\"" } else { "" };
        let info = format!("<programInstance xmlns=\"{OIP_XML}\"{retain_attr}>{inner}</programInstance>");
        lines.push(format!("{head}>"));
        lines.push(format!("{indent}  <addData>"));
        lines.extend(oip_data("programinstance", &info, &format!("{indent}    ")));
        lines.push(format!("{indent}  </addData>"));
        lines.push(format!("{indent}</pouInstance>"));
    };

    let mut local_globals: HashSet<&str> = HashSet::new();
    if let Some(cfg) = config {
        for r in &cfg.resources {
            for gn in &r.global_names {
                local_globals.insert(gn.as_str());
            }
        }
    }

    match config {
        None => {
            let scan_str = if scan_ms.fract() == 0.0 {
                format!("{}", scan_ms as i64)
            } else {
                format!("{scan_ms}")
            };
            lines.push("      <configuration name=\"Config0\">".to_owned());
            lines.push("        <resource name=\"Res0\">".to_owned());
            lines.push(format!(
                "          <task name=\"Tick\" interval=\"T#{scan_str}ms\" priority=\"0\">"
            ));
            lines.push(format!(
                "            <pouInstance name=\"Inst0\" typeName=\"{}\"/>",
                esc(program_name)
            ));
            lines.push("          </task>".to_owned());
            lines.push("        </resource>".to_owned());
        }
        Some(cfg) => {
            lines.push(format!("      <configuration name=\"{}\">", esc(&cfg.name)));
            let res_list: Vec<Option<&crate::export_ast::ResourceDef>> = if cfg.resources.is_empty()
            {
                vec![None]
            } else {
                cfg.resources.iter().map(Some).collect()
            };
            for r in res_list {
                let rname = r.map(|x| x.name.as_str());
                let progs: Vec<&crate::export_ast::ProgramInstanceDef> = cfg
                    .programs
                    .iter()
                    .filter(|p| p.resource.as_deref() == rname)
                    .collect();
                lines.push(format!(
                    "        <resource name=\"{}\">",
                    esc(rname.unwrap_or("Res0"))
                ));
                for t in &cfg.tasks {
                    if t.resource.as_deref() != rname {
                        continue;
                    }
                    let prio = t.priority.unwrap_or(0);
                    if prio > 65535 {
                        return Err(format!(
                            "PLCopen XML: TASK '{}' has a PRIORITY above 65535",
                            t.name
                        ));
                    }
                    let mut release = Vec::new();
                    if let Some(single) = t.args.iter().find(|a| a.name == "SINGLE") {
                        release.push(format!(
                            "single=\"{}\"",
                            esc(&value_text(&single.value, units))
                        ));
                    }
                    if let Some(ms) = t.period_ms
                        && ms != 0.0
                    {
                        let ms_str = if ms.fract() == 0.0 {
                            format!("{}", ms as i64)
                        } else {
                            format!("{ms}")
                        };
                        release.push(format!("interval=\"T#{ms_str}ms\""));
                    }
                    lines.push(format!(
                        "          <task name=\"{}\" {} priority=\"{prio}\">",
                        esc(&t.name),
                        release.join(" ")
                    ));
                    for p in &progs {
                        if p.task.as_deref() == Some(t.name.as_str()) {
                            emit_instance(p, "            ", &mut lines);
                        }
                    }
                    lines.push("          </task>".to_owned());
                }
                if let Some(res) = r {
                    let res_globs: Vec<&Decl> = globals
                        .iter()
                        .filter(|d| res.global_names.iter().any(|n| n == &d.name))
                        .collect();
                    let vars = var_sections_xml(&res_globs, units, "          ", inline_enums);
                    if !vars.is_empty() {
                        lines.push(vars);
                    }
                }
                for p in &progs {
                    if p.task.is_none() {
                        emit_instance(p, "          ", &mut lines);
                    }
                }
                if let Some(res) = r
                    && !res.on.eq_ignore_ascii_case("PLC")
                {
                    let info = format!("<resource xmlns=\"{OIP_XML}\" on=\"{}\"/>", esc(&res.on));
                    lines.push("          <addData>".to_owned());
                    lines.extend(oip_data("resource", &info, "            "));
                    lines.push("          </addData>".to_owned());
                }
                lines.push("        </resource>".to_owned());
            }
        }
    }

    let shared_globs: Vec<&Decl> = globals
        .iter()
        .filter(|d| !local_globals.contains(d.name.as_str()))
        .collect();
    let shared = var_sections_xml(&shared_globs, units, "          ", inline_enums);
    if !shared.is_empty() {
        lines.push(shared);
    }

    if let Some(cfg) = config {
        if !cfg.access.is_empty() {
            lines.push("        <accessVars>".to_owned());
            for a in &cfg.access {
                lines.push(format!(
                    "          <accessVariable alias=\"{}\" instancePathAndName=\"{}\" direction=\"{}\">",
                    esc(&a.alias),
                    esc(&a.path),
                    if a.write { "readWrite" } else { "readOnly" }
                ));
                lines.push(format!(
                    "            <type>{}</type>",
                    type_xml(&a.ty, a.max_len, "", false, inline_enums)
                ));
                lines.push("          </accessVariable>".to_owned());
            }
            lines.push("        </accessVars>".to_owned());
        }
        if !cfg.initials.is_empty() {
            lines.push("        <configVars>".to_owned());
            for p in &cfg.initials {
                let addr = p
                    .location
                    .as_deref()
                    .map_or(String::new(), |a| format!(" address=\"{}\"", esc(a)));
                lines.push(format!(
                    "          <configVariable instancePathAndName=\"{}\"{addr}>",
                    esc(&p.path)
                ));
                lines.push(format!(
                    "            <type>{}</type>",
                    type_xml(&p.ty, p.max_len, "", false, inline_enums)
                ));
                if let Some(init) = &p.init {
                    lines.push(format!(
                        "            <initialValue>{}</initialValue>",
                        init_value_xml(init, units)
                    ));
                }
                lines.push("          </configVariable>".to_owned());
            }
            lines.push("        </configVars>".to_owned());
        }
    }
    lines.push("      </configuration>".to_owned());
    Ok(lines)
}

fn render_plcopen_xml(
    mut source: String,
    mut units: Vec<u16>,
    mut ast: Ast,
    opts: &ExportOptions,
) -> Result<String, String> {
    let mut diagrams = read_diagrams_from_compiler(&units);
    if diagrams.ladder.iter().any(|l| !l.whole) {
        source = apply_diagram_expansions(&units, &source, &diagrams, true);
        let (u2, _, mut a2) = checked_export_ast(&source)?;
        program_only(&mut a2);
        units = u2;
        ast = a2;
        diagrams = read_diagrams_from_compiler(&units);
    }

    let mut drawn_ld: HashMap<String, usize> = HashMap::new();
    for (i, l) in diagrams.ladder.iter().enumerate() {
        drawn_ld.insert(ident_key(&l.pou), i);
    }
    let mut drawn_sfc: HashMap<String, usize> = HashMap::new();
    for (i, s) in diagrams.sfc.iter().enumerate() {
        drawn_sfc.insert(ident_key(&s.pou), i);
    }
    let mut drawn_fbd: HashMap<String, usize> = HashMap::new();
    for (i, f) in diagrams.fbd.iter().enumerate() {
        drawn_fbd.insert(ident_key(&f.pou), i);
    }

    let body_of_pou = |pou: &str, st: String| -> PouBody<'_> {
        let k = ident_key(pou);
        if let Some(&i) = drawn_ld.get(&k) {
            return PouBody::Ld(&diagrams.ladder[i]);
        }
        if let Some(&i) = drawn_sfc.get(&k) {
            return PouBody::Sfc(&diagrams.sfc[i]);
        }
        if let Some(&i) = drawn_fbd.get(&k) {
            return PouBody::Fbd(&diagrams.fbd[i]);
        }
        PouBody::St(st)
    };

    let (blocks, rest) = split_library(&source)?;
    let declarations: Vec<&crate::text_export::LibraryBlock> = blocks
        .iter()
        .filter(|b| b.kind == "declaration")
        .collect();
    if !declarations.is_empty() {
        ast.fb_defs.retain(|d| !d.is_class && !d.name.contains('.'));
        ast.func_defs.retain(|d| !d.name.contains('.'));
        ast.interface_defs.retain(|d| !d.name.contains('.'));
        ast.type_defs.retain(|d| !d.name.contains('.'));
        ast.enum_defs.retain(|d| !d.name.contains('.'));
        ast.subrange_defs.retain(|d| !d.name.contains('.'));
        ast.alias_defs.retain(|d| !d.name.contains('.'));
    }

    let inline_enums: HashMap<String, &EnumDef> = ast
        .enum_defs
        .iter()
        .filter(|e| e.inline)
        .map(|e| (e.name.clone(), e))
        .collect();

    let mut used: Vec<&'static str> = Vec::new();
    if ast
        .fb_defs
        .iter()
        .any(|fb| fb.decls.iter().any(|d| d.edge.is_some()))
    {
        mark_used(&mut used, "edge");
    }
    if ast
        .fb_defs
        .iter()
        .any(|fb| !fb.is_class && fb.decls.iter().any(|d| d.class_field.is_some()))
    {
        mark_used(&mut used, "fieldaccess");
    }

    let mut by_name: HashMap<String, String> = HashMap::new();
    let mut program_texts: HashMap<String, String> = HashMap::new();
    for b in &blocks {
        if b.kind == "fb" || b.kind == "func" {
            let n = declared_pou_name(&b.text);
            by_name.insert(ident_key(&n), b.text.clone());
        } else if b.kind == "program" {
            let n = declared_library_name(&b.text, "PROGRAM");
            program_texts.insert(ident_key(&n), b.text.clone());
        }
    }

    let body_for = |name: &str, pos_off: usize, body_start: usize, end_kw: &str| -> Result<String, String> {
        let text = by_name.get(&ident_key(name)).ok_or_else(|| {
            format!(
                "export: no source block found for POU '{name}'. The parser and the source peeler disagree about this program, which is a bug in the exporter - please report the program that produced it."
            )
        })?;
        Ok(body_of(text, Some(end_kw), Some(body_start.saturating_sub(pos_off))))
    };

    let imports_for = |using: &[String], used: &mut Vec<&'static str>| -> Vec<String> {
        if using.is_empty() {
            return Vec::new();
        }
        mark_used(used, "using");
        oip_data(
            "using",
            &format!("<using xmlns=\"{OIP_XML}\">{}</using>", esc(&using.join(", "))),
            "        ",
        )
    };

    let outside = if ast.configuration.is_some() {
        controller_body(&source)
    } else {
        None
    };
    let tags: Vec<Decl> = ast
        .controller_tags()
        .into_iter()
        .filter(|d| !d.hidden)
        .cloned()
        .collect();
    let tags_as_globals = outside
        .as_ref()
        .is_some_and(|o| o.shared || o.runners.is_empty());

    let mut pou_elements: Vec<String> = Vec::new();
    for def in &ast.fb_defs {
        let oop_flag = !def.methods.is_empty()
            || def.extends.is_some()
            || !def.implements.is_empty()
            || !def.using.is_empty();
        let st_body = if oop_flag {
            without_members(&units, def.body_start, def.end, &def.methods)
        } else {
            body_for(&def.name, def.pos.offset, def.body_start, "END_FUNCTION_BLOCK")?
        };
        let mut oop = imports_for(&def.using, &mut used);
        oop.extend(block_oop_xml(def, &units, "        ", &mut used));
        pou_elements.push(pou_xml(
            &def.name,
            "functionBlock",
            &def.decls,
            body_of_pou(&def.name, st_body),
            &units,
            None,
            "      ",
            None,
            &oop,
            None,
            &inline_enums,
        )?);
    }
    for def in &ast.func_defs {
        let st_body = body_for(&def.name, def.pos.offset, def.body_start, "END_FUNCTION")?;
        let oop = imports_for(&def.using, &mut used);
        let ret_tn = def
            .ret_range
            .as_ref()
            .map(|r| r.name.as_str())
            .or(def.ret_type_name.as_deref());
        pou_elements.push(pou_xml(
            &def.name,
            "function",
            &def.decls,
            body_of_pou(&def.name, st_body),
            &units,
            Some(&def.ret),
            "      ",
            def.ret_max_len,
            &oop,
            ret_tn,
            &inline_enums,
        )?);
    }

    if !ast.program_defs.is_empty() || ast.configuration.is_some() {
        for def in &ast.program_defs {
            let st_body = program_body(&def.name, &program_texts)?;
            let oop = imports_for(&def.using, &mut used);
            pou_elements.push(pou_xml(
                &def.name,
                "program",
                &def.decls,
                body_of_pou(&def.name, st_body),
                &units,
                None,
                "      ",
                None,
                &oop,
                None,
                &inline_enums,
            )?);
        }
        if let Some(out_b) = &outside
            && !out_b.runners.is_empty()
        {
            let out_decls: Vec<Decl> = if tags_as_globals {
                let mut v: Vec<Decl> = tags
                    .iter()
                    .map(|d| {
                        let mut c = d.clone();
                        c.section = "VAR_EXTERNAL".to_owned();
                        c.init = None;
                        c.array_init = None;
                        c.struct_init = None;
                        c
                    })
                    .collect();
                v.extend(
                    ast.decls
                        .iter()
                        .filter(|d| d.section == "VAR_EXTERNAL")
                        .cloned(),
                );
                v
            } else {
                ast.decls.clone()
            };
            pou_elements.push(pou_xml(
                &out_b.type_name,
                "program",
                &out_decls,
                body_of_pou("", out_b.statements.clone()),
                &units,
                None,
                "      ",
                None,
                &[],
                None,
                &inline_enums,
            )?);
        }
    } else {
        pou_elements.push(pou_xml(
            &opts.program_name,
            "program",
            &ast.decls,
            body_of_pou("", body_of(&rest, None, None)),
            &units,
            None,
            "      ",
            None,
            &[],
            None,
            &inline_enums,
        )?);
    }

    let mut interfaces = Vec::new();
    for d in &ast.interface_defs {
        interfaces.extend(interface_xml(d, &units, "    "));
    }
    if !interfaces.is_empty() {
        mark_used(&mut used, "interface");
    }
    if !declarations.is_empty() {
        mark_used(&mut used, "declaration");
    }
    let mut library = Vec::new();
    for d in &declarations {
        library.extend(oip_data(
            "declaration",
            &format!("<declaration xmlns=\"{OIP_XML}\">{}</declaration>", esc(&d.text)),
            "    ",
        ));
    }
    if let Some(cfg) = &ast.configuration {
        if cfg
            .programs
            .iter()
            .any(|p| p.retain || !p.connections.is_empty() || !p.block_tasks.is_empty())
        {
            mark_used(&mut used, "programinstance");
        }
        if cfg.resources.iter().any(|r| !r.on.eq_ignore_ascii_case("PLC")) {
            mark_used(&mut used, "resource");
        }
    }

    let data_types = data_types_xml(&ast, "      ", &units, &inline_enums);
    let mut globals = ast.globals.clone();
    if tags_as_globals {
        for d in &tags {
            let mut c = d.clone();
            c.section = "VAR_GLOBAL".to_owned();
            globals.push(c);
        }
    }

    let first_prog = ast
        .program_defs
        .first()
        .map_or(opts.program_name.as_str(), |p| p.name.as_str());
    let outside_type = outside.as_ref().map_or("", |o| o.type_name.as_str());
    let cfg_lines = configuration_xml(
        ast.configuration.as_ref(),
        first_prog,
        opts.scan_ms,
        &globals,
        outside_type,
        &units,
        &inline_enums,
    )?;

    let mut lines = vec![
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>".to_owned(),
        "<project xmlns=\"http://www.plcopen.org/xml/tc6_0201\" xmlns:xhtml=\"http://www.w3.org/1999/xhtml\">".to_owned(),
        format!(
            "  <fileHeader companyName=\"{}\" productName=\"{}\" productVersion=\"1\" creationDateTime=\"{}\"/>",
            esc(&opts.company_name),
            esc(&opts.project_name),
            esc(&opts.timestamp)
        ),
        format!(
            "  <contentHeader name=\"{}\" modificationDateTime=\"{}\">",
            esc(&opts.project_name),
            esc(&opts.timestamp)
        ),
        "    <coordinateInfo>".to_owned(),
        "      <fbd><scaling x=\"16\" y=\"16\"/></fbd>".to_owned(),
        "      <ld><scaling x=\"16\" y=\"16\"/></ld>".to_owned(),
        "      <sfc><scaling x=\"16\" y=\"16\"/></sfc>".to_owned(),
        "    </coordinateInfo>".to_owned(),
    ];
    lines.extend(add_data_info_xml(&used, "    "));
    lines.push("  </contentHeader>".to_owned());
    lines.push("  <types>".to_owned());
    lines.push("    <dataTypes>".to_owned());
    if !data_types.is_empty() {
        lines.push(data_types);
    }
    lines.push("    </dataTypes>".to_owned());
    lines.push("    <pous>".to_owned());
    lines.extend(pou_elements);
    lines.push("    </pous>".to_owned());
    lines.push("  </types>".to_owned());
    lines.push("  <instances>".to_owned());
    lines.push("    <configurations>".to_owned());
    lines.extend(cfg_lines);
    lines.push("    </configurations>".to_owned());
    lines.push("  </instances>".to_owned());
    if !interfaces.is_empty() || !library.is_empty() {
        lines.push("  <addData>".to_owned());
        lines.extend(library);
        lines.extend(interfaces);
        lines.push("  </addData>".to_owned());
    }
    lines.push("</project>".to_owned());
    lines.push(String::new());
    Ok(lines.join("\n"))
}

fn slug(name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "program".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub fn to_plcopen_xml(
    source: &str,
    opts: &ExportOptions,
    already_portable: bool,
) -> Result<String, String> {
    let portable = if already_portable {
        source.to_owned()
    } else {
        portable_text(source)
    };
    let checked = check_concrete_functions(&portable)?;
    let mut ast = checked.ast;
    program_only(&mut ast);
    render_plcopen_xml(checked.source, checked.units, ast, opts)
}

pub fn export_program(
    source: &str,
    target: &str,
    opts: &ExportOptions,
    already_portable: bool,
) -> Result<ExportOutput, String> {
    let portable = if already_portable {
        source.to_owned()
    } else {
        portable_text(source)
    };
    let checked = check_concrete_functions(&portable)?;
    let mut warnings = motion_library_warning(&checked.ast);
    let mut ast = checked.ast;
    program_only(&mut ast);
    let diagrams = read_diagrams_from_compiler(&checked.units);
    let ladder_rungs: Vec<Vec<LdRungXml>> =
        diagrams.ladder.iter().map(|l| l.rungs.clone()).collect();
    warnings.extend(export_warnings(&ast, &ladder_rungs));
    if checked.generic {
        warnings.push("Each generic function is exported as a separate function for each combination of types used in calls. Unused generic functions are omitted.".to_owned());
    }
    if target == "plcopen-xml" {
        let is_open = |d: &Decl| matches!(&d.ty, DataType::Array(a) if a.variable);
        let has_open = ast.func_defs.iter().any(|f| f.decls.iter().any(is_open))
            || ast.fb_defs.iter().any(|f| {
                f.decls.iter().any(is_open)
                    || f.methods.iter().any(|m| m.decls.iter().any(is_open))
            });
        if has_open {
            warnings.push("PLCopen XML 2.01 carries ARRAY[*] as a derived type name. Other readers may fail to reconstruct the open dimensions. IEC text keeps the declaration directly.".to_owned());
        }
        add_data_warnings(&ast, &mut warnings);
        let mut mixed = Vec::new();
        let mut seen_mixed = HashSet::new();
        for l in &diagrams.ladder {
            if !l.whole {
                let label = if l.pou.is_empty() {
                    "the code outside every POU".to_owned()
                } else {
                    l.pou.clone()
                };
                if seen_mixed.insert(label.clone()) {
                    mixed.push(label);
                }
            }
        }
        if !mixed.is_empty() {
            warnings.push(format!(
                "{} {} Structured Text with a ladder section. A PLCopen POU is one language, so {} out as Structured Text, the rungs as the statements they run as: keep a POU all ladder or all Structured Text to export it as drawn.",
                mixed.join(", "),
                if mixed.len() == 1 { "mixes" } else { "mix" },
                if mixed.len() == 1 { "it goes" } else { "they go" }
            ));
        }
        let content = render_plcopen_xml(checked.source, checked.units, ast, opts)?;
        return Ok(ExportOutput {
            content,
            filename: format!("{}.xml", slug(&opts.project_name)),
            warnings,
        });
    }
    if !diagrams.sfc.is_empty() || !diagrams.fbd.is_empty() {
        warnings.push("The ST file contains the logic of each SFC and FBD. Export PLCopen XML to keep the diagrams.".to_owned());
    }
    let expanded = apply_diagram_expansions(&checked.units, &checked.source, &diagrams, false);
    let text_opts = IecTextOptions {
        program_name: opts.program_name.clone(),
        project_name: opts.project_name.clone(),
        company_name: opts.company_name.clone(),
        scan_ms: opts.scan_ms,
        banner: true,
    };
    let content = render_iec_text(&expanded, &text_opts)?;
    Ok(ExportOutput {
        content,
        filename: format!("{}.st", slug(&opts.project_name)),
        warnings,
    })
}
