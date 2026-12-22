//! A project controller table composes the same CONFIGURATION as the editor.
//! Named controllers share definitions. Each machine gets its own scheduler.
use crate::scene::{ControllerBinding, controller_for_runs};
use oip_plc_compiler::{Compiler, ControllerSection, controller_sections};
use serde_json::{Value, json};
use std::{collections::HashSet, fmt::Write};

mod machines;
#[cfg(test)]
mod tests;

fn rows<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or_default()
}

fn identifier(value: &Value) -> Result<&str, String> {
    let text = value.as_str().ok_or("Expected controller name")?;
    if !text.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        || !text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(format!("Invalid controller name {text:?}"));
    }
    Ok(text)
}

fn scheduled(source: &str, tasks: &[&Value], programs: &[&Value]) -> Result<String, String> {
    let mut text = source.trim_end().to_owned();
    if !text.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str("CONFIGURATION Config0\n  RESOURCE Res0 ON PLC\n");
    for task in tasks {
        let name = identifier(&task["name"])?;
        let ms = task["intervalMs"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or("Invalid task interval")?;
        let priority = task["priority"].as_u64().ok_or("Invalid task priority")?;
        writeln!(
            &mut text,
            "    TASK {name}(INTERVAL := T#{ms}ms, PRIORITY := {priority});"
        )
        .unwrap();
    }
    for item in programs {
        write!(&mut text, "    PROGRAM {}", identifier(&item["name"])?).unwrap();
        if let Some(task) = item.get("task") {
            write!(&mut text, " WITH {}", identifier(task)?).unwrap();
        }
        if let Some(kind) = item.get("type") {
            write!(&mut text, " : {}", identifier(kind)?).unwrap();
        }
        text.push_str(";\n");
    }
    text.push_str("  END_RESOURCE\nEND_CONFIGURATION\n");
    Ok(text)
}

struct Source {
    units: Vec<u16>,
    sections: Vec<ControllerSection>,
}

impl Source {
    fn new(text: &str) -> Self {
        let units = text.encode_utf16().collect::<Vec<_>>();
        let sections = controller_sections(&units);
        Self { units, sections }
    }

    fn configured(&self) -> bool {
        self.sections
            .iter()
            .any(|s| matches!(s, ControllerSection::Configuration))
    }

    fn default_table(&self, ms: f64) -> Value {
        use ControllerSection::*;
        let mut programs = self
            .sections
            .iter()
            .filter_map(|section| match section {
                Program(name, _) => Some(json!({"name":name,"type":name,"task":"MainTask"})),
                _ => None,
            })
            .collect::<Vec<_>>();
        if programs.is_empty() || self.configured() {
            return Value::Null;
        }
        if self.sections.iter().any(|s| matches!(s, Statements)) {
            let compiler = Compiler::default();
            let mut name = String::from("Main");
            let mut i = 0;
            while !compiler
                .text_refs(&self.units, &name.encode_utf16().collect::<Vec<_>>())
                .is_empty()
            {
                i += 1;
                name = format!("Main{i}");
            }
            programs.insert(0, json!({"name":name,"task":"MainTask"}));
        }
        json!({"programs":programs,"tasks":[{"name":"MainTask","intervalMs":ms.round().max(1.) as u64,"priority":10}]})
    }

    fn shared_library(&self) -> String {
        use ControllerSection::*;
        // A named controller's diagnostics still point into the original document.
        let mut shared = self
            .units
            .iter()
            .map(|&c| if c == 10 || c == 13 { c } else { 32 })
            .collect::<Vec<_>>();
        for section in &self.sections {
            let range = match section {
                Program(_, r) | Global(r) | Library(r) => r,
                _ => continue,
            };
            let text = &self.units[range.clone()];
            shared[range.clone()].copy_from_slice(text);
        }
        String::from_utf16_lossy(&shared)
    }
}

fn wiring(fields: &Value, name: Option<&str>) -> Value {
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    for field in fields.as_array().into_iter().flatten() {
        let Some(tag) = field["tag"].as_str() else {
            continue;
        };
        let tag = match name {
            None => tag,
            Some(owner) => match tag.split_once("::") {
                Some((prefix, local)) if prefix.eq_ignore_ascii_case(owner) => local.trim(),
                _ => continue,
            },
        };
        if field["dir"] == "out" {
            inputs.push(tag);
        } else if field["dir"] == "in" {
            outputs.push(tag);
        }
    }
    json!({"inputs":inputs,"outputs":outputs})
}

fn on_task<'a>(task: &'a Value, programs: &[Value]) -> Option<&'a str> {
    let owner = task["plc"].as_str()?;
    let name = task["name"].as_str()?;
    // The instance without a type runs the project's own statements.
    if programs.iter().any(|p| {
        p["type"].is_null()
            && p["task"]
                .as_str()
                .is_some_and(|t| t.eq_ignore_ascii_case(name))
    }) {
        return None;
    }
    Some(owner)
}

/// The simulator runs this named controller.
fn runs_here(plc: &Value) -> bool {
    plc["runsOn"] == "app" && plc["connect"] != false
}

fn runs(project: &Value, fields: &Value) -> Result<Vec<Value>, String> {
    if !project["stDialect"].is_null() {
        return Err("This project requires an external language".into());
    }
    let source = project["stProgram"].as_str().unwrap_or("");
    let ms = project["stScanMs"].as_f64().unwrap_or(10.);
    if !ms.is_finite() || ms <= 0. {
        return Err("Invalid PLC scan period".into());
    }
    // A controller module runs in place of the default controller's program. The text still holds the others'.
    let mut module = project["module"].is_object().then(|| {
        json!({"controller":null,"source":"","module":project["module"],"wired":wiring(fields,None),"periodSec":ms/1000.})
    });
    if module.is_some() {
        let table = &project["controller"];
        if !rows(table, "devices").is_empty()
            || rows(table, "programs")
                .iter()
                .any(|p| p["machinePlc"].is_string())
        {
            return Err(
                "Machine connections need the project PLC program on the built-in controller"
                    .into(),
            );
        }
        // With no other controller nothing reads the text, as in Play.
        if !rows(&project["scene"], "plcs")
            .iter()
            .skip(1)
            .any(runs_here)
        {
            return Ok(module.into_iter().collect());
        }
    }
    if source.trim().is_empty() && rows(&project["controller"], "devices").is_empty() {
        return Ok(module.into_iter().collect());
    }
    let doc = Source::new(source);
    let default;
    let table = if project["controller"].is_null() {
        default = doc.default_table(ms);
        &default
    } else {
        &project["controller"]
    };
    if table.is_null() {
        if let Some(module) = module {
            return Ok(vec![module]);
        }
        return Ok(vec![
            json!({"controller":null,"source":source,"wired":wiring(fields,None),"periodSec":ms/1000.}),
        ]);
    }
    if doc.configured() {
        return Err("The controller table already supplies a CONFIGURATION".into());
    }
    let tasks = table["tasks"]
        .as_array()
        .ok_or("Missing controller tasks")?;
    let programs = table["programs"]
        .as_array()
        .ok_or("Missing controller programs")?;
    let plcs = rows(&project["scene"], "plcs");
    let main = plcs.first().and_then(|p| p["name"].as_str());
    let distributed =
        !rows(table, "devices").is_empty() || programs.iter().any(|p| p["machinePlc"].is_string());
    let mut runs = Vec::new();
    let others = plcs
        .iter()
        .skip(1)
        .filter(|p| runs_here(p))
        .filter_map(|p| p["name"].as_str().map(Some));
    let mut shared = None;
    for name in std::iter::once(None).chain(others) {
        let on = |owner: Option<&str>| match (name, owner) {
            (None, None) => true,
            (None, Some(n)) => main.is_some_and(|m| m.eq_ignore_ascii_case(n)),
            (Some(k), Some(n)) => k.eq_ignore_ascii_case(n),
            _ => false,
        };
        let own_tasks = tasks
            .iter()
            .filter(|t| on(on_task(t, programs)))
            .collect::<Vec<_>>();
        let own = programs
            .iter()
            .filter(|p| {
                if let Some(task) = p["task"].as_str() {
                    on(tasks
                        .iter()
                        .find(|t| {
                            t["name"]
                                .as_str()
                                .is_some_and(|n| n.eq_ignore_ascii_case(task))
                        })
                        .and_then(|t| on_task(t, programs)))
                } else {
                    on(p["plc"].as_str())
                }
            })
            .collect::<Vec<_>>();
        if name.is_some() && own.is_empty() {
            continue;
        }
        if name.is_none()
            && let Some(module) = module.take()
        {
            runs.push(module);
            continue;
        }
        if name.is_none() && distributed {
            runs.extend(machines::build(
                source,
                &doc,
                table,
                &own_tasks,
                &own,
                ms,
                wiring(fields, None),
            )?);
            continue;
        }
        let input: &str = if name.is_none() {
            source
        } else {
            shared.get_or_insert_with(|| doc.shared_library())
        };
        let text = scheduled(input, &own_tasks, &own)?;
        let mut run = json!({"controller":name,"source":text,"periodSec":ms/1000.,"wired":wiring(fields,name)});
        if name.is_some() {
            run["instances"] = Value::Array(own.iter().map(|p| p["name"].clone()).collect());
        } else {
            run["wired"]["links"] = table["links"].clone();
            run["wired"]["parameters"] = machines::parameters(programs);
        }
        runs.push(run);
    }
    Ok(runs)
}

pub(super) fn controller(
    project: &Value,
    fields: &Value,
    hz: u32,
) -> Result<ControllerBinding, String> {
    let runs = runs(project, fields)?;
    if runs.is_empty() {
        return Ok(ControllerBinding::default());
    }
    controller_for_runs(&runs, None, hz)?.ok_or_else(|| "Unsupported project controller".into())
}
