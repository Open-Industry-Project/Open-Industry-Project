//! Native Rust PLC program worker (`--program-worker`) for editor check, surface,
//! facts, and organizer queries. Answers standard single-controller ST programs
//! directly through oip-plc-compiler; returns `kind: "unsupported"` for complex
//! multi-device or lowered constructs so the caller falls back to the JS host.
pub mod probe;
mod surface;
use oip_plc_compiler::{
    Compiler, Diagnostic, Image, SourceStructure, diagnose, scan_structure, supports_surface,
};
use surface::info_from_image;
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    io::{self, Read, Write},
    time::Instant,
};

const MAX_PACKET: usize = 64 * 1024 * 1024;
const DEFAULT_TASK_PRIORITY: u64 = 10;

fn read_frame<R: Read>(input: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0u8; 4];
    match input.read_exact(&mut header) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(header) as usize;
    if len == 0 || len > MAX_PACKET {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid program worker packet length",
        ));
    }
    let mut body = vec![0u8; len];
    input.read_exact(&mut body)?;
    Ok(Some(body))
}

fn write_frame<W: Write>(output: &mut W, value: &Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(value).map_err(io::Error::other)?;
    output.write_all(&(bytes.len() as u32).to_le_bytes())?;
    output.write_all(&bytes)?;
    output.flush()
}

fn unused_name(identifiers: &HashSet<String>, base: &str) -> String {
    if !identifiers.contains(&base.to_ascii_uppercase()) {
        return base.to_owned();
    }
    for n in 1.. {
        let candidate = format!("{base}{n}");
        if !identifiers.contains(&candidate.to_ascii_uppercase()) {
            return candidate;
        }
    }
    unreachable!()
}

fn default_controller(structure: &SourceStructure, scan_ms: f64) -> Value {
    let interval = scan_ms.round().max(1.) as u64;
    let mut programs = Vec::new();
    if structure.program_types.is_empty() || structure.has_top_level_statements {
        programs.push(json!({
            "name": unused_name(&structure.identifiers, "Main"),
            "task": "MainTask",
        }));
    }
    for t in &structure.program_types {
        programs.push(json!({
            "name": t,
            "type": t,
            "task": "MainTask",
        }));
    }
    json!({
        "tasks": [{
            "name": "MainTask",
            "intervalMs": interval,
            "priority": DEFAULT_TASK_PRIORITY,
        }],
        "programs": programs,
    })
}

fn is_simple_controller(controller: &Value) -> bool {
    let Some(obj) = controller.as_object() else {
        return false;
    };
    if obj
        .get("devices")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
    {
        return false;
    }
    if obj
        .get("links")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
    {
        return false;
    }
    let Some(tasks) = obj.get("tasks").and_then(Value::as_array) else {
        return false;
    };
    let Some(programs) = obj.get("programs").and_then(Value::as_array) else {
        return false;
    };
    for t in tasks {
        if t.get("plc").is_some_and(|v| !v.is_null())
            || t.get("name").and_then(Value::as_str).is_none_or(str::is_empty)
            || t.get("intervalMs").and_then(Value::as_u64).is_none_or(|n| n == 0)
            || t.get("priority").and_then(Value::as_u64).is_none()
        {
            return false;
        }
    }
    for p in programs {
        if p.get("plc").is_some_and(|v| !v.is_null())
            || p.get("machineRoot").is_some_and(|v| !v.is_null())
            || p.get("machinePlc").is_some_and(|v| !v.is_null())
            || p.get("name").and_then(Value::as_str).is_none_or(str::is_empty)
        {
            return false;
        }
    }
    true
}

fn configuration_text(controller: &Value) -> Option<String> {
    let tasks = controller["tasks"].as_array()?;
    let programs = controller["programs"].as_array()?;
    let mut lines = vec![
        "CONFIGURATION Config0".to_owned(),
        "  RESOURCE Res0 ON PLC".to_owned(),
    ];
    for t in tasks {
        let name = t["name"].as_str()?;
        let interval = t["intervalMs"].as_u64()?;
        let priority = t["priority"].as_u64()?;
        lines.push(format!(
            "    TASK {name}(INTERVAL := T#{interval}ms, PRIORITY := {priority});"
        ));
    }
    for p in programs {
        let name = p["name"].as_str()?;
        let with = p["task"]
            .as_str()
            .map(|t| format!(" WITH {t}"))
            .unwrap_or_default();
        let ty = p["type"]
            .as_str()
            .map(|t| format!(" : {t}"))
            .unwrap_or_default();
        lines.push(format!("    PROGRAM {name}{with}{ty};"));
    }
    lines.push("  END_RESOURCE".to_owned());
    lines.push("END_CONFIGURATION".to_owned());
    Some(lines.join("\n"))
}

fn diag_json(d: &Diagnostic) -> Value {
    json!({
        "message": d.message,
        "pos": {
            "offset": d.offset,
            "line": d.line,
            "col": d.column,
        },
        "length": d.length,
    })
}

#[derive(Default)]
pub struct ProgramSession {
    compiler: Compiler,
    revision: i64,
    units: Vec<u16>,
    cached: Option<(Vec<u16>, Option<Image>)>,
}

impl ProgramSession {
    fn compile_cached(&mut self, units: &[u16]) -> Option<&Image> {
        let hit = self
            .cached
            .as_ref()
            .is_some_and(|(prev, _)| prev.as_slice() == units);
        if !hit {
            let image = self.compiler.compile(units);
            self.cached = Some((units.to_vec(), image));
        }
        self.cached.as_ref().and_then(|(_, img)| img.as_ref())
    }

    fn compose(&self, controller: &Value, scan_ms: f64) -> Option<(Option<Value>, Vec<u16>, SourceStructure, usize)> {
        let structure = scan_structure(&self.units);
        let table = if !controller.is_null() {
            if !is_simple_controller(controller) {
                return None;
            }
            Some(controller.clone())
        } else if structure.has_configuration || structure.program_types.is_empty() {
            None
        } else {
            Some(default_controller(&structure, scan_ms))
        };
        let end = self.units.len();
        let composed = if let Some(ref tbl) = table {
            if structure.has_configuration {
                // Own CONFIGURATION colliding with a table is handled by controller.ts.
                return None;
            }
            let cfg = configuration_text(tbl)?;
            let mut out = self.units.clone();
            out.extend("\n\n".encode_utf16());
            out.extend(cfg.encode_utf16());
            out.push(b'\n' as u16);
            out
        } else {
            self.units.clone()
        };
        Some((table, composed, structure, end))
    }

    fn diagnose_composed(
        &mut self,
        composed: &[u16],
        has_table: bool,
        end: usize,
    ) -> Option<(Vec<Value>, Vec<String>)> {
        if self.compile_cached(composed).is_some() {
            return Some((Vec::new(), Vec::new()));
        }
        let issues = diagnose(composed);
        if issues.is_empty() {
            // Unsupported construct without Rust diagnostic: defer to full host.
            return None;
        }
        if !has_table {
            return Some((issues.iter().map(diag_json).collect(), Vec::new()));
        }
        if issues.iter().any(|d| d.offset as usize >= end) {
            let alone = diagnose(&self.units);
            if !alone.is_empty() {
                return Some((alone.iter().map(diag_json).collect(), Vec::new()));
            }
        }
        let source: Vec<Value> = issues
            .iter()
            .filter(|d| (d.offset as usize) < end)
            .map(diag_json)
            .collect();
        let controller: Vec<String> = issues
            .iter()
            .filter(|d| d.offset as usize >= end)
            .map(|d| d.message.clone())
            .collect();
        Some((source, controller))
    }

    pub fn handle(&mut self, msg: &Value) -> Value {
        let start = Instant::now();
        let Some(id) = msg["id"].as_i64() else {
            return json!({"id": msg["id"], "kind": "resync", "backend": "native"});
        };
        if id <= self.revision {
            return json!({"id": id, "kind": "resync", "backend": "native"});
        }
        if let Some(src) = msg.get("source") {
            let Some(text) = src.as_str() else {
                return json!({"id": id, "kind": "resync", "backend": "native"});
            };
            if msg.get("base").is_some_and(|v| !v.is_null())
                || msg.get("edit").is_some_and(|v| !v.is_null())
            {
                return json!({"id": id, "kind": "resync", "backend": "native"});
            }
            self.units = text.encode_utf16().collect();
        } else {
            if self.revision == 0 || msg["base"].as_i64() != Some(self.revision) {
                return json!({"id": id, "kind": "resync", "backend": "native"});
            }
            if let Some(edit) = msg.get("edit").filter(|v| !v.is_null()) {
                let (Some(from), Some(to), Some(insert)) = (
                    edit["from"].as_u64(),
                    edit["to"].as_u64(),
                    edit["insert"].as_str(),
                ) else {
                    return json!({"id": id, "kind": "resync", "backend": "native"});
                };
                let (from, to) = (from as usize, to as usize);
                if from > to || to > self.units.len() {
                    return json!({"id": id, "kind": "resync", "backend": "native"});
                }
                let replacement: Vec<u16> = insert.encode_utf16().collect();
                self.units.splice(from..to, replacement);
            }
        }
        self.revision = id;

        let kind = msg["kind"].as_str().unwrap_or("");
        if msg.get("module").is_some_and(|v| !v.is_null()) {
            return json!({"id": id, "kind": "unsupported", "backend": "native"});
        }
        let controller = &msg["controller"];
        let scan_ms = msg["scanMs"].as_f64().unwrap_or(10.);

        let reply = match kind {
            "check" => {
                let Some((table, composed, _, end)) = self.compose(controller, scan_ms) else {
                    return json!({"id": id, "kind": "unsupported", "backend": "native"});
                };
                let Some((source, ctrl)) =
                    self.diagnose_composed(&composed, table.is_some(), end)
                else {
                    return json!({"id": id, "kind": "unsupported", "backend": "native"});
                };
                json!({
                    "id": id,
                    "kind": "check",
                    "answer": { "source": source, "controller": ctrl },
                    "backend": "native",
                })
            }
            "surface" => {
                let Some((table, composed, _, end)) = self.compose(controller, scan_ms) else {
                    return json!({"id": id, "kind": "unsupported", "backend": "native"});
                };
                if let Some(image) = self.compile_cached(&composed) {
                    if !supports_surface(image) {
                        return json!({"id": id, "kind": "unsupported", "backend": "native"});
                    }
                    let info = info_from_image(image, &Value::Null);
                    json!({
                        "id": id,
                        "kind": "surface",
                        "answer": info.surface,
                        "backend": "native",
                    })
                } else {
                    let Some((source, ctrl)) =
                        self.diagnose_composed(&composed, table.is_some(), end)
                    else {
                        return json!({"id": id, "kind": "unsupported", "backend": "native"});
                    };
                    if source.is_empty() && ctrl.is_empty() {
                        return json!({"id": id, "kind": "unsupported", "backend": "native"});
                    }
                    json!({
                        "id": id,
                        "kind": "surface",
                        "answer": Value::Null,
                        "backend": "native",
                    })
                }
            }
            "organizer" => {
                let Some((table, composed, structure, end)) = self.compose(controller, scan_ms)
                else {
                    return json!({"id": id, "kind": "unsupported", "backend": "native"});
                };
                let problems = if table.is_some() {
                    let Some((_, ctrl)) = self.diagnose_composed(&composed, true, end) else {
                        return json!({"id": id, "kind": "unsupported", "backend": "native"});
                    };
                    ctrl
                } else {
                    Vec::new()
                };
                let shown = if !controller.is_null() {
                    controller.clone()
                } else if let Some(t) = table {
                    t
                } else {
                    default_controller(&structure, scan_ms)
                };
                let own_configuration = controller.is_null() && structure.has_configuration;
                let parses_ok = self.compile_cached(&composed).is_some()
                    || diagnose(&self.units).is_empty();
                let body_runs = if parses_ok {
                    structure.has_top_level_statements
                } else {
                    true
                };
                json!({
                    "id": id,
                    "kind": "organizer",
                    "answer": {
                        "bodyRuns": body_runs,
                        "table": {
                            "shown": shown,
                            "ownConfiguration": own_configuration,
                            "problems": problems,
                        }
                    },
                    "backend": "native",
                })
            }
            "facts" => {
                if msg["simulated"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
                {
                    return json!({"id": id, "kind": "unsupported", "backend": "native"});
                }
                let compose_flag = msg["compose"] != false;
                let (table, composed, structure, end) = if compose_flag {
                    let Some(res) = self.compose(controller, scan_ms) else {
                        return json!({"id": id, "kind": "unsupported", "backend": "native"});
                    };
                    res
                } else {
                    (None, self.units.clone(), scan_structure(&self.units), self.units.len())
                };
                let empty_source = self
                    .units
                    .iter()
                    .all(|&u| u < 128 && (u as u8).is_ascii_whitespace());
                let (src_diags, ctrl_diags) = if empty_source && table.is_none() {
                    (Vec::new(), Vec::new())
                } else {
                    let Some(res) = self.diagnose_composed(&composed, table.is_some(), end) else {
                        return json!({"id": id, "kind": "unsupported", "backend": "native"});
                    };
                    res
                };
                let run_controllers = if table.is_some() {
                    vec![Value::Null]
                } else {
                    Vec::new()
                };
                let main = if empty_source {
                    Value::Null
                } else if let Some(image) = self.compile_cached(&composed) {
                    if !supports_surface(image) {
                        return json!({"id": id, "kind": "unsupported", "backend": "native"});
                    }
                    let info = info_from_image(image, &msg["tags"][""]);
                    let periodic = info
                        .tasks
                        .as_array()
                        .is_some_and(|ts| ts.iter().any(|t| t["kind"] == "periodic"));
                    let intervals: Map<String, Value> = if table.is_none() && periodic {
                        structure
                            .task_intervals
                            .into_iter()
                            .map(|(k, v)| (k, (v as u64).into()))
                            .collect()
                    } else {
                        Map::new()
                    };
                    json!({
                        "surface": info.surface,
                        "kinds": info.kinds,
                        "tasks": info.tasks,
                        "error": Value::Null,
                        "intervals": intervals,
                    })
                } else {
                    let error = if let Some(first) = src_diags.first() {
                        json!({
                            "message": first["message"],
                            "offset": first["pos"]["offset"],
                        })
                    } else if let Some(first) = ctrl_diags.first() {
                        json!({
                            "message": first,
                            "offset": end,
                        })
                    } else {
                        return json!({"id": id, "kind": "unsupported", "backend": "native"});
                    };
                    json!({
                        "surface": Value::Null,
                        "kinds": {},
                        "tasks": [],
                        "error": error,
                        "intervals": {},
                    })
                };
                json!({
                    "id": id,
                    "kind": "facts",
                    "answer": {
                        "facts": {
                            "check": { "source": src_diags, "controller": ctrl_diags },
                            "runControllers": run_controllers,
                            "main": main,
                            "others": [],
                        },
                        "table": table,
                    },
                    "backend": "native",
                })
            }
            _ => json!({"id": id, "kind": "unsupported", "backend": "native"}),
        };
        let mut reply = reply;
        reply["elapsedMs"] = (start.elapsed().as_secs_f64() * 1000.).into();
        reply
    }
}

pub fn run() -> Result<(), String> {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut session = ProgramSession::default();
    while let Some(bytes) = read_frame(&mut stdin).map_err(|e| e.to_string())? {
        let msg: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        let reply = session.handle(&msg);
        write_frame(&mut stdout, &reply).map_err(|e| e.to_string())?;
    }
    Ok(())
}
