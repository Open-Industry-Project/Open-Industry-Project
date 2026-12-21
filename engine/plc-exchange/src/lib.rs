//! IEC 61131-3 text and PLCopen TC6 XML import/export engine.
pub mod connections;
pub mod export_ast;
pub mod export_resolve;
pub mod export_warnings;
pub mod fbd_feedback;
pub mod fbd_xml;
pub mod ladder_xml;
pub mod sfc_xml;
pub mod text_export;
pub mod text_import;
pub mod xml;
pub mod xml_export;
pub mod xml_import;

#[cfg(target_arch = "wasm32")]
mod wasm;

use oip_plc_compiler::query::json::{JsonOut, JsonVal, parse_json};

fn write_error(msg: &str) -> Vec<u8> {
    let mut out = JsonOut::with_capacity(msg.len() + 32);
    out.raw("{\"ok\":false,\"error\":");
    out.str(msg);
    out.ch('}');
    out.into_bytes()
}

fn write_import_result(res: &text_import::ImportResult) -> Vec<u8> {
    let mut out = JsonOut::with_capacity(res.source.len() + 128);
    out.raw("{\"ok\":true,\"source\":");
    out.str(&res.source);
    out.raw(",\"notes\":");
    out.str_list(&res.notes);
    if !res.feedback_orders.is_empty() {
        out.raw(",\"feedbackOrders\":");
        out.str_list(&res.feedback_orders);
    }
    out.raw(",\"scanMs\":");
    match res.scan_ms {
        Some(ms) => {
            if ms.fract() == 0.0 && ms.abs() < 1e15 {
                out.i64(ms as i64);
            } else {
                out.raw(&format!("{ms}"));
            }
        }
        None => out.raw("null"),
    }
    out.ch('}');
    out.into_bytes()
}

fn parse_opts(args: &JsonVal) -> text_export::IecTextOptions {
    let mut opts = text_export::IecTextOptions::default();
    if let Some(s) = args.get_str("programName") {
        opts.program_name = s.to_owned();
    }
    if let Some(s) = args.get_str("projectName") {
        opts.project_name = s.to_owned();
    }
    if let Some(s) = args.get_str("companyName") {
        opts.company_name = s.to_owned();
    }
    if let Some(n) = args.get("scanMs").and_then(|v| match v {
        JsonVal::Num(x) => Some(*x),
        _ => None,
    }) {
        opts.scan_ms = n;
    }
    if let Some(b) = args.get_bool("banner") {
        opts.banner = b;
    }
    opts
}

fn parse_ld_elem(v: &JsonVal) -> Option<ladder_xml::LdElemXml> {
    let kind = v.get_str("kind").or_else(|| v.get_str("type"))?;
    match kind {
        "contact" => Some(ladder_xml::LdElemXml::Contact {
            mode: v.get_str("mode").unwrap_or("open").to_owned(),
            operand: v
                .get_str("operand")
                .or_else(|| v.get("operand").and_then(|o| o.get_str("text")))
                .unwrap_or("")
                .to_owned(),
        }),
        "coil" => Some(ladder_xml::LdElemXml::Coil {
            mode: v.get_str("mode").unwrap_or("normal").to_owned(),
            operand: v
                .get_str("operand")
                .or_else(|| v.get("operand").and_then(|o| o.get_str("text")))
                .unwrap_or("")
                .to_owned(),
        }),
        "branch" => {
            let paths = v
                .get("paths")
                .and_then(JsonVal::as_arr)?
                .iter()
                .map(|p| {
                    p.as_arr()
                        .map(|arr| arr.iter().filter_map(parse_ld_elem).collect())
                        .unwrap_or_default()
                })
                .collect();
            Some(ladder_xml::LdElemXml::Branch { paths })
        }
        "box" => {
            let head = v
                .get_str("head")
                .or_else(|| v.get("head").and_then(|h| h.get_str("text")))
                .unwrap_or("")
                .to_owned();
            let func = v.get_bool("func").unwrap_or(false);
            let pins = v
                .get("pins")
                .and_then(JsonVal::as_arr)
                .map(|arr| {
                    arr.iter()
                        .map(|p| ladder_xml::LdPinXml {
                            name: p.get_str("name").unwrap_or("").to_owned(),
                            value: p
                                .get_str("value")
                                .or_else(|| p.get("value").and_then(|x| x.get_str("text")))
                                .map(str::to_owned),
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
                Some(ladder_xml::LdResolvedXml {
                    type_name: r.get_str("type").unwrap_or("").to_owned(),
                    input: r.get_str("input").map(str::to_owned),
                    output: r.get_str("output").unwrap_or("").to_owned(),
                })
            });
            Some(ladder_xml::LdElemXml::Box {
                head,
                func,
                pins,
                resolved,
            })
        }
        _ => None,
    }
}

fn parse_export_opts(args: &JsonVal) -> xml_export::ExportOptions {
    let mut opts = xml_export::ExportOptions::default();
    if let Some(s) = args.get_str("programName") {
        opts.program_name = s.to_owned();
    }
    if let Some(s) = args.get_str("projectName") {
        opts.project_name = s.to_owned();
    }
    if let Some(s) = args.get_str("companyName") {
        opts.company_name = s.to_owned();
    }
    if let Some(s) = args.get_str("timestamp") {
        opts.timestamp = s.to_owned();
    }
    if let Some(n) = args.get("scanMs").and_then(JsonVal::as_f64) {
        opts.scan_ms = n;
    }
    opts
}

/// Dispatch an exchange operation (JSON in, JSON out).
/// Ops:
/// - 1..=18: text export/import, XML import, diagram XML
/// - 19: `toPlcopenXml`
/// - 20: `exportProgram`
/// - 21: `portableText`
/// - 22: `bodyOf`
/// - 23: `expandDiagrams`
/// - 24: `ladderExportCaveats`
pub fn exchange_json(op: u32, text: &str, args_bytes: &[u8]) -> Vec<u8> {
    let args = if args_bytes.is_empty() {
        JsonVal::Null
    } else {
        parse_json(args_bytes).unwrap_or(JsonVal::Null)
    };
    match op {
        1 => {
            let iec_text = args.get_bool("iecText").unwrap_or(false);
            let res = text_export::canonical_syntax(text, iec_text);
            let mut out = JsonOut::with_capacity(res.len() + 32);
            out.raw("{\"ok\":true,\"text\":");
            out.str(&res);
            out.ch('}');
            out.into_bytes()
        }
        2 => {
            let res = text_export::expand_bits(text);
            let mut out = JsonOut::with_capacity(res.len() + 32);
            out.raw("{\"ok\":true,\"text\":");
            out.str(&res);
            out.ch('}');
            out.into_bytes()
        }
        3 => match text_export::split_program(text) {
            Ok(s) => {
                let mut out = JsonOut::with_capacity(text.len() + 128);
                out.raw("{\"ok\":true,\"types\":");
                out.str_list(&s.types);
                out.raw(",\"globals\":");
                out.str_list(&s.globals);
                out.raw(",\"pous\":[");
                for (i, (k, t)) in s.pous.iter().enumerate() {
                    if i > 0 {
                        out.ch(',');
                    }
                    out.raw("{\"kind\":");
                    out.str(k);
                    out.raw(",\"text\":");
                    out.str(t);
                    out.ch('}');
                }
                out.raw("],\"blocks\":[");
                for (i, b) in s.blocks.iter().enumerate() {
                    if i > 0 {
                        out.ch(',');
                    }
                    out.raw("{\"kind\":");
                    out.str(b.kind);
                    out.raw(",\"text\":");
                    out.str(&b.text);
                    out.ch('}');
                }
                out.raw("],\"program\":");
                out.str(&s.program);
                out.ch('}');
                out.into_bytes()
            }
            Err(e) => write_error(&e),
        },
        4 => match text_export::split_library(text) {
            Ok((blocks, rest)) => {
                let mut out = JsonOut::with_capacity(text.len() + 64);
                out.raw("{\"ok\":true,\"blocks\":[");
                for (i, b) in blocks.iter().enumerate() {
                    if i > 0 {
                        out.ch(',');
                    }
                    out.raw("{\"kind\":");
                    out.str(b.kind);
                    out.raw(",\"text\":");
                    out.str(&b.text);
                    out.ch('}');
                }
                out.raw("],\"rest\":");
                out.str(&rest);
                out.ch('}');
                out.into_bytes()
            }
            Err(e) => write_error(&e),
        },
        5 => {
            let globals: Vec<String> = args
                .get("globals")
                .and_then(JsonVal::as_arr)
                .map(|arr| {
                    arr.iter()
                        .filter_map(JsonVal::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let merged = text_export::one_global_block(&globals);
            let mut out = JsonOut::with_capacity(256);
            out.raw("{\"ok\":true,\"globals\":");
            out.str_list(&merged);
            out.ch('}');
            out.into_bytes()
        }
        6 => {
            let mut out = JsonOut::with_capacity(128);
            match text_export::trailing_configuration(text) {
                Some((body, cfg)) => {
                    out.raw("{\"ok\":true,\"body\":");
                    out.str(&body);
                    out.raw(",\"configuration\":");
                    out.str(&cfg);
                    out.ch('}');
                }
                None => out.raw("{\"ok\":true,\"none\":true}"),
            }
            out.into_bytes()
        }
        7 => {
            let mut out = JsonOut::with_capacity(256);
            match text_export::controller_body(text) {
                Some(b) => {
                    out.raw("{\"ok\":true,\"blocks\":[");
                    for (i, blk) in b.blocks.iter().enumerate() {
                        if i > 0 {
                            out.ch(',');
                        }
                        out.raw("{\"kind\":");
                        out.str(blk.kind);
                        out.raw(",\"text\":");
                        out.str(&blk.text);
                        out.ch('}');
                    }
                    out.raw("],\"sections\":[");
                    for (i, s) in b.sections.iter().enumerate() {
                        if i > 0 {
                            out.ch(',');
                        }
                        out.raw("{\"keyword\":");
                        out.str(&s.keyword);
                        out.raw(",\"text\":");
                        out.str(&s.text);
                        out.raw(",\"asGlobal\":");
                        out.str(&s.as_global);
                        out.raw(",\"constant\":");
                        out.bool(s.constant);
                        out.raw(",\"decls\":[");
                        for (di, (n, t)) in s.decls.iter().enumerate() {
                            if di > 0 {
                                out.ch(',');
                            }
                            out.raw("{\"name\":");
                            out.str(n);
                            out.raw(",\"type\":");
                            out.str(t);
                            out.ch('}');
                        }
                        out.raw("]}");
                    }
                    out.raw("],\"statements\":");
                    out.str(&b.statements);
                    out.raw(",\"configuration\":");
                    out.str(&b.configuration);
                    out.raw(",\"runners\":");
                    out.str_list(&b.runners);
                    out.raw(",\"typeName\":");
                    out.str(&b.type_name);
                    out.raw(",\"shared\":");
                    out.bool(b.shared);
                    out.ch('}');
                }
                None => out.raw("{\"ok\":true,\"none\":true}"),
            }
            out.into_bytes()
        }
        8 => {
            let opts = parse_opts(&args);
            match text_export::render_iec_text(text, &opts) {
                Ok(res) => {
                    let mut out = JsonOut::with_capacity(res.len() + 32);
                    out.raw("{\"ok\":true,\"text\":");
                    out.str(&res);
                    out.ch('}');
                    out.into_bytes()
                }
                Err(e) => write_error(&e),
            }
        }
        9 => {
            let word = args.get_str("word").unwrap_or("PROGRAM");
            let name = text_export::declared_library_name(text, word);
            let mut out = JsonOut::with_capacity(name.len() + 32);
            out.raw("{\"ok\":true,\"name\":");
            out.str(&name);
            out.ch('}');
            out.into_bytes()
        }
        10 => {
            let res = text_import::import_iec_text(text);
            write_import_result(&res)
        }
        11 => match xml_import::import_plcopen_xml(text) {
            Ok(res) => write_import_result(&res),
            Err(e) => write_error(&e),
        },
        12 => {
            let pou = args.get_str("pou").unwrap_or("");
            match xml::parse_xml(text, "PLCopen import") {
                Ok(node) => {
                    let mut notes = Vec::new();
                    let body = ladder_xml::read_ld_body(&node, pou, &mut |m| notes.push(m));
                    let mut out = JsonOut::with_capacity(256);
                    out.raw("{\"ok\":true,\"text\":");
                    out.opt_str(body.as_deref());
                    out.raw(",\"notes\":");
                    out.str_list(&notes);
                    out.ch('}');
                    out.into_bytes()
                }
                Err(e) => write_error(&e),
            }
        }
        13 => {
            let owner_xml = args.get_str("ownerXml").unwrap_or("<pou name=\"\" pouType=\"program\"/>");
            let node = match xml::parse_xml(text, "PLCopen import") {
                Ok(n) => n,
                Err(e) => return write_error(&e),
            };
            let owner = match xml::parse_xml(owner_xml, "PLCopen import") {
                Ok(n) => n,
                Err(e) => return write_error(&e),
            };
            let mut notes = Vec::new();
            let body = sfc_xml::read_sfc_body(&node, &owner, &mut |m| notes.push(m));
            let mut out = JsonOut::with_capacity(256);
            out.raw("{\"ok\":true,\"text\":");
            out.opt_str(body.as_deref());
            out.raw(",\"notes\":");
            out.str_list(&notes);
            out.ch('}');
            out.into_bytes()
        }
        14 => {
            let pou = args.get_str("pou").unwrap_or("");
            let node = match xml::parse_xml(text, "PLCopen import") {
                Ok(n) => n,
                Err(e) => return write_error(&e),
            };
            let owner = args
                .get_str("ownerXml")
                .and_then(|s| xml::parse_xml(s, "PLCopen import").ok());
            let mut notes = Vec::new();
            let mut reviews = Vec::new();
            let body = fbd_xml::read_fbd_body(
                &node,
                pou,
                &mut |m, rev| {
                    if rev {
                        reviews.push(m.clone());
                    }
                    notes.push(m);
                },
                owner.as_ref(),
            );
            let mut out = JsonOut::with_capacity(256);
            out.raw("{\"ok\":true,\"text\":");
            out.opt_str(body.as_deref());
            out.raw(",\"notes\":");
            out.str_list(&notes);
            out.raw(",\"reviews\":");
            out.str_list(&reviews);
            out.ch('}');
            out.into_bytes()
        }
        15 => {
            let indent = args.get_str("indent").unwrap_or("");
            let rungs: Vec<ladder_xml::LdRungXml> = args
                .get("rungs")
                .and_then(JsonVal::as_arr)
                .map(|arr| {
                    arr.iter()
                        .map(|r| {
                            let label = r
                                .get_str("label")
                                .or_else(|| r.get("label").and_then(|l| l.get_str("name")))
                                .map(str::to_owned);
                            let exit = r.get("exit").and_then(|ex| match ex.get_str("kind") {
                                Some("return") => Some(ladder_xml::LdExitXml::Return),
                                Some("jump") => Some(ladder_xml::LdExitXml::Jump(
                                    ex.get_str("label").unwrap_or("").to_owned(),
                                )),
                                _ => None,
                            });
                            let elements = r
                                .get("elements")
                                .and_then(JsonVal::as_arr)
                                .map(|els| els.iter().filter_map(parse_ld_elem).collect())
                                .unwrap_or_default();
                            ladder_xml::LdRungXml {
                                comment: r.get_str("comment").unwrap_or("").to_owned(),
                                label,
                                elements,
                                exit,
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            match ladder_xml::ladder_body_xml(&rungs, indent) {
                Ok(xml) => {
                    let mut out = JsonOut::with_capacity(xml.len() + 32);
                    out.raw("{\"ok\":true,\"text\":");
                    out.str(&xml);
                    out.ch('}');
                    out.into_bytes()
                }
                Err(e) => write_error(&e),
            }
        }
        16 => {
            let indent = args.get_str("indent").unwrap_or("");
            let sec = args.get("section").unwrap_or(&JsonVal::Null);
            let steps = sec
                .get("steps")
                .and_then(JsonVal::as_arr)
                .map(|arr| {
                    arr.iter()
                        .map(|s| sfc_xml::SfcStepXml {
                            name: s.get_str("name").unwrap_or("").to_owned(),
                            initial: s.get_bool("initial").unwrap_or(false),
                            associations: s
                                .get("associations")
                                .and_then(JsonVal::as_arr)
                                .map(|as_arr| {
                                    as_arr
                                        .iter()
                                        .map(|a| sfc_xml::SfcAssocXml {
                                            name: a.get_str("name").unwrap_or("").to_owned(),
                                            qualifier: a.get_str("qualifier").unwrap_or("N").to_owned(),
                                            duration: a.get_str("duration").map(str::to_owned),
                                        })
                                        .collect()
                                })
                                .unwrap_or_default(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let transitions = sec
                .get("transitions")
                .and_then(JsonVal::as_arr)
                .map(|arr| {
                    arr.iter()
                        .map(|t| sfc_xml::SfcTransXml {
                            sources: t
                                .get("sources")
                                .and_then(JsonVal::as_arr)
                                .map(|ss| {
                                    ss.iter()
                                        .filter_map(|e| e.get_str("name").map(str::to_owned))
                                        .collect()
                                })
                                .unwrap_or_default(),
                            destinations: t
                                .get("destinations")
                                .and_then(JsonVal::as_arr)
                                .map(|ds| {
                                    ds.iter()
                                        .filter_map(|e| e.get_str("name").map(str::to_owned))
                                        .collect()
                                })
                                .unwrap_or_default(),
                            guard: t.get_str("guard").unwrap_or("").to_owned(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let xml = sfc_xml::sfc_body_xml(
                &sfc_xml::SfcSectionXml {
                    steps,
                    actions: Vec::new(),
                    transitions,
                },
                indent,
            );
            let mut out = JsonOut::with_capacity(xml.len() + 32);
            out.raw("{\"ok\":true,\"text\":");
            out.str(&xml);
            out.ch('}');
            out.into_bytes()
        }
        17 => {
            let indent = args.get_str("indent").unwrap_or("");
            let actions: Vec<sfc_xml::SfcActionXml> = args
                .get("actions")
                .and_then(JsonVal::as_arr)
                .map(|arr| {
                    arr.iter()
                        .map(|a| sfc_xml::SfcActionXml {
                            name: a.get_str("name").unwrap_or("").to_owned(),
                            body: a.get_str("body").unwrap_or("").to_owned(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let xml = sfc_xml::sfc_actions_xml(&actions, indent);
            let mut out = JsonOut::with_capacity(xml.len() + 32);
            out.raw("{\"ok\":true,\"text\":");
            out.str(&xml);
            out.ch('}');
            out.into_bytes()
        }
        18 => {
            let indent = args.get_str("indent").unwrap_or("");
            let blocks: Vec<fbd_xml::FbdBlockXml> = args
                .get("blocks")
                .and_then(JsonVal::as_arr)
                .map(|arr| {
                    arr.iter()
                        .map(|b| fbd_xml::FbdBlockXml {
                            name: b.get_str("name").unwrap_or("").to_owned(),
                            instance: b.get_str("instance").map(str::to_owned),
                            inputs: b
                                .get("inputs")
                                .and_then(JsonVal::as_arr)
                                .map(|ps| {
                                    ps.iter()
                                        .map(|p| fbd_xml::FbdPinXml {
                                            name: p.get_str("name").unwrap_or("").to_owned(),
                                            text: p.get_str("text").unwrap_or("").to_owned(),
                                            inout: p.get_bool("inout").unwrap_or(false),
                                        })
                                        .collect()
                                })
                                .unwrap_or_default(),
                            outputs: b
                                .get("outputs")
                                .and_then(JsonVal::as_arr)
                                .map(|ps| {
                                    ps.iter()
                                        .map(|p| fbd_xml::FbdPinXml {
                                            name: p.get_str("name").unwrap_or("").to_owned(),
                                            text: p.get_str("text").unwrap_or("").to_owned(),
                                            inout: p.get_bool("inout").unwrap_or(false),
                                        })
                                        .collect()
                                })
                                .unwrap_or_default(),
                            comment: b.get_str("comment").unwrap_or("").to_owned(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let xml = fbd_xml::fbd_body_xml(&blocks, indent);
            let mut out = JsonOut::with_capacity(xml.len() + 32);
            out.raw("{\"ok\":true,\"text\":");
            out.str(&xml);
            out.ch('}');
            out.into_bytes()
        }
        19 => {
            let opts = parse_export_opts(&args);
            let already = args.get_bool("alreadyPortable").unwrap_or(false);
            match xml_export::to_plcopen_xml(text, &opts, already) {
                Ok(xml) => {
                    let mut out = JsonOut::with_capacity(xml.len() + 32);
                    out.raw("{\"ok\":true,\"text\":");
                    out.str(&xml);
                    out.ch('}');
                    out.into_bytes()
                }
                Err(e) => write_error(&e),
            }
        }
        20 => {
            let target = args.get_str("target").unwrap_or("iec-text");
            let opts = parse_export_opts(&args);
            let already = args.get_bool("alreadyPortable").unwrap_or(false);
            match xml_export::export_program(text, target, &opts, already) {
                Ok(res) => {
                    let mut out = JsonOut::with_capacity(res.content.len() + 128);
                    out.raw("{\"ok\":true,\"content\":");
                    out.str(&res.content);
                    out.raw(",\"filename\":");
                    out.str(&res.filename);
                    out.raw(",\"warnings\":");
                    out.str_list(&res.warnings);
                    out.ch('}');
                    out.into_bytes()
                }
                Err(e) => write_error(&e),
            }
        }
        21 => {
            let res = xml_export::portable_text(text);
            let mut out = JsonOut::with_capacity(res.len() + 32);
            out.raw("{\"ok\":true,\"text\":");
            out.str(&res);
            out.ch('}');
            out.into_bytes()
        }
        22 => {
            let end_kw = args.get_str("endKeyword");
            let header_len = args.get("headerLength").and_then(JsonVal::as_usize);
            let res = xml_export::body_of(text, end_kw, header_len);
            let mut out = JsonOut::with_capacity(res.len() + 32);
            out.raw("{\"ok\":true,\"text\":");
            out.str(&res);
            out.ch('}');
            out.into_bytes()
        }
        23 => {
            let res = xml_export::expand_diagrams_all(text);
            let mut out = JsonOut::with_capacity(res.len() + 32);
            out.raw("{\"ok\":true,\"text\":");
            out.str(&res);
            out.ch('}');
            out.into_bytes()
        }
        24 => {
            let caveats = xml_export::ladder_caveats_for_source(text);
            let mut out = JsonOut::with_capacity(256);
            out.raw("{\"ok\":true,\"caveats\":");
            out.str_list(&caveats);
            out.ch('}');
            out.into_bytes()
        }
        25 => {
            match export_resolve::checked_export_ast(text) {
                Ok((_, _, ast)) => {
                    let mut out = JsonOut::with_capacity(256);
                    out.raw("{\"ok\":true,\"configuration\":");
                    match ast.configuration {
                        None => out.raw("null"),
                        Some(cfg) => {
                            out.raw("{\"name\":");
                            out.str(&cfg.name);
                            out.raw(",\"resources\":[");
                            for (i, r) in cfg.resources.iter().enumerate() {
                                if i > 0 {
                                    out.ch(',');
                                }
                                out.raw("{\"name\":");
                                out.str(&r.name);
                                out.raw(",\"on\":");
                                out.str(&r.on);
                                out.raw(",\"globalNames\":");
                                out.str_list(&r.global_names);
                                out.ch('}');
                            }
                            out.raw("],\"tasks\":[");
                            for (i, t) in cfg.tasks.iter().enumerate() {
                                if i > 0 {
                                    out.ch(',');
                                }
                                out.raw("{\"name\":");
                                out.str(&t.name);
                                if let Some(ms) = t.period_ms {
                                    out.raw(",\"periodMs\":");
                                    if ms.fract() == 0.0 && ms.abs() < 1e15 {
                                        out.i64(ms as i64);
                                    } else {
                                        out.raw(&format!("{ms}"));
                                    }
                                }
                                if let Some(p) = t.priority {
                                    out.raw(",\"priority\":");
                                    out.u32(p);
                                }
                                out.ch('}');
                            }
                            out.raw("],\"programs\":[");
                            for (i, p) in cfg.programs.iter().enumerate() {
                                if i > 0 {
                                    out.ch(',');
                                }
                                out.raw("{\"name\":");
                                out.str(&p.name);
                                if let Some(task) = &p.task {
                                    out.raw(",\"task\":");
                                    out.str(task);
                                }
                                if let Some(ty) = &p.ty {
                                    out.raw(",\"type\":");
                                    out.str(ty);
                                }
                                if p.retain {
                                    out.raw(",\"retain\":true");
                                }
                                out.ch('}');
                            }
                            out.raw("]}");
                        }
                    }
                    out.ch('}');
                    out.into_bytes()
                }
                Err(e) => write_error(&e),
            }
        }
        _ => write_error("unknown plc-exchange operation"),
    }
}
