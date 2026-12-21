//! Editor declarations, task schedule and tag value kinds for a compiled controller.
//! Shared between the WebAssembly compiler worker and the native headless program worker.
use crate::{ArrayPort, Field, Image, Record, Scalar, array_element};
use std::collections::{BTreeMap, HashMap, HashSet};

pub fn scalar_name(s: Scalar) -> &'static str {
    use Scalar::*;
    match s {
        Bool => "BOOL",
        Sint => "SINT",
        Int => "INT",
        Dint => "DINT",
        Lint => "LINT",
        Usint => "USINT",
        Uint => "UINT",
        Udint => "UDINT",
        Ulint => "ULINT",
        Byte => "BYTE",
        Word => "WORD",
        Dword => "DWORD",
        Lword => "LWORD",
        Real => "REAL",
        Lreal => "LREAL",
        Time => "TIME",
        Ltime => "LTIME",
        Date => "DATE",
        Ldate => "LDATE",
        Tod => "TOD",
        Ltod => "LTOD",
        Dt => "DT",
        Ldt => "LDT",
        String => "STRING",
        Wstring => "WSTRING",
        Ustring => "USTRING",
        Char => "CHAR",
        Wchar => "WCHAR",
        Uchar => "UCHAR",
    }
}

pub fn value_kind(s: Scalar, initial: Option<u64>) -> &'static str {
    // A watch value beyond Number.MAX_SAFE_INTEGER travels as decimal text.
    if s.is_wide_integer() {
        let bits = initial.unwrap_or_default();
        let magnitude = if matches!(s, Scalar::Ulint | Scalar::Lword) {
            bits
        } else {
            (bits as i64).unsigned_abs()
        };
        return if magnitude < 1 << 53 {
            "number"
        } else {
            "string"
        };
    }
    match s {
        Scalar::Bool => "boolean",
        Scalar::String
        | Scalar::Wstring
        | Scalar::Ustring
        | Scalar::Char
        | Scalar::Wchar
        | Scalar::Uchar => "string",
        _ => "number",
    }
}

fn has_lowered_names(record: &Record) -> bool {
    record.fields.iter().any(|f| {
        f.name.starts_with("OIP_DATA_")
            || f.name.starts_with("OIP_RESULT_")
            || f.name.starts_with("OIP_PAD_")
            || f.name.to_ascii_uppercase().starts_with("OIP_FN_")
    })
}

/// Whether `surface_from_image` can answer declarations and kinds directly from the
/// compiled image without falling back to the JS typed host.
pub fn supports_surface(image: &Image) -> bool {
    if has_lowered_names(&image.globals)
        || has_lowered_names(&image.main)
        || image.others.iter().any(has_lowered_names)
    {
        return false;
    }
    if let Some(schedule) = &image.schedule
        && schedule
            .instances
            .iter()
            .any(|inst| !inst.connections.is_empty() || !inst.blocks.is_empty())
    {
        return false;
    }
    true
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SurfaceVar {
    pub type_name: &'static str,
    pub constant: bool,
    pub location: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceTask {
    pub name: String,
    pub kind: &'static str,
    pub period_sec: f64,
    pub priority: Option<u32>,
    pub programs: Vec<String>,
    pub trigger: Option<String>,
}

pub struct SurfaceData {
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    pub bindable: Vec<String>,
    pub aliases: Vec<(String, String)>,
    pub vars: BTreeMap<String, SurfaceVar>,
    pub wide: BTreeMap<String, &'static str>,
    pub array_ports: Vec<ArrayPort>,
}

pub struct CompiledSurface {
    pub surface: SurfaceData,
    pub tasks: Vec<SurfaceTask>,
    pub kinds: BTreeMap<String, &'static str>,
}

#[derive(Default)]
struct Collector {
    inputs: Vec<String>,
    outputs: Vec<String>,
    bindable: Vec<String>,
    located_in: Vec<(String, &'static str)>,
    located_out: Vec<(String, &'static str)>,
    vars: BTreeMap<String, SurfaceVar>,
    wide: BTreeMap<String, &'static str>,
    kinds: HashMap<String, &'static str>,
}

fn record_block_kinds(
    blocks: &[Record],
    prefix: &str,
    fields: &[Field],
    kinds: &mut HashMap<String, &'static str>,
    depth: usize,
) {
    if depth >= 32 {
        return;
    }
    for f in fields {
        if f.section > 6 || f.hidden || f.bulk.is_some() {
            continue;
        }
        let full = format!("{prefix}.{}", f.name);
        if let Some(kind) = f.standard {
            if let Some(pins) = crate::standard_pins(kind) {
                for pin in pins {
                    kinds.insert(format!("{full}.{}", pin.name), value_kind(pin.scalar, None));
                }
            }
            continue;
        }
        if let Some(idx) = f.block {
            if let Some(rec) = blocks.get(idx) {
                record_block_kinds(blocks, &full, &rec.fields, kinds, depth + 1);
            }
            continue;
        }
        if let Some(scalar) = f.scalar
            && !f.constant
        {
            kinds.insert(full, value_kind(scalar, f.wide));
        }
    }
}

impl Collector {
    fn record(
        &mut self,
        prefix: &str,
        fields: &[Field],
        blocks: &[Record],
        filter: impl Fn(u8) -> bool,
        configured: bool,
    ) {
        let Self {
            inputs,
            outputs,
            bindable,
            located_in,
            located_out,
            vars,
            wide,
            kinds,
        } = self;
        let qualify = |name: &str| {
            if prefix.is_empty() {
                name.to_owned()
            } else {
                format!("{prefix}.{name}")
            }
        };
        for f in fields {
            if !filter(f.section) || f.bulk.is_some() {
                continue;
            }
            if let Some(kind) = f.standard {
                if !f.hidden
                    && let Some(pins) = crate::standard_pins(kind)
                {
                    let base = qualify(&f.name);
                    for pin in pins {
                        kinds.insert(format!("{base}.{}", pin.name), value_kind(pin.scalar, None));
                    }
                }
                continue;
            }
            if let Some(idx) = f.block {
                if !f.hidden
                    && let Some(rec) = blocks.get(idx)
                {
                    let base = qualify(&f.name);
                    record_block_kinds(blocks, &base, &rec.fields, kinds, 0);
                }
                continue;
            }
            let Some(scalar) = f.scalar else {
                continue;
            };
            if f.private_member {
                if !f.hidden && !f.constant {
                    kinds.insert(qualify(&f.name), value_kind(scalar, f.wide));
                }
                continue;
            }
            // Wired elements are resolved by range without naming each cell.
            if !scalar.is_wide_integer() && array_element(f) && !f.constant {
                continue;
            }
            let tname = scalar_name(scalar);
            let vkind = value_kind(scalar, f.wide);
            if let Some(addr) = &f.location {
                kinds.insert(addr.clone(), vkind);
                if !addr.starts_with("%M") && addr.as_bytes().get(2) != Some(&b'L') {
                    if addr.starts_with("%Q") {
                        located_out.push((addr.clone(), tname));
                    } else {
                        located_in.push((addr.clone(), tname));
                    }
                }
                if f.hidden {
                    continue;
                }
            } else if f.hidden {
                continue;
            }
            let sec = if (4..=6).contains(&f.section) {
                f.section - 4
            } else {
                f.section
            };
            let full = qualify(&f.name);
            kinds.insert(full.clone(), vkind);
            if f.name.contains(['[', '.']) {
                continue;
            }
            if scalar.is_wide_integer() {
                if !f.constant && sec <= 3 {
                    wide.insert(full, tname);
                }
                continue;
            }
            let mut listed = false;
            let skip_loc = configured && f.location.is_some();
            if sec == 1 && !skip_loc {
                inputs.push(full.clone());
                listed = true;
            } else if sec == 2 && !skip_loc {
                outputs.push(full.clone());
                listed = true;
            }
            if (sec == 0 || sec == 3) && !f.constant && f.location.is_none() {
                bindable.push(full.clone());
                listed = true;
            }
            if listed {
                vars.insert(
                    full,
                    SurfaceVar {
                        type_name: tname,
                        constant: f.constant,
                        location: f.location.clone(),
                    },
                );
            }
        }
    }
}

struct Columns<'a>(HashMap<(&'a str, &'a str), &'a ArrayPort>);

impl<'a> Columns<'a> {
    fn new(ports: &'a [ArrayPort]) -> Self {
        let mut index = HashMap::new();
        for p in ports {
            index.insert((p.name.as_str(), p.suffix.as_str()), p);
            if let Some(bare) = p.alias.as_deref() {
                index.insert((bare, p.suffix.as_str()), p);
            }
        }
        Self(index)
    }

    fn kind(&self, key: &str) -> Option<&'static str> {
        let (root, tail) = key.split_once('[')?;
        let (index, suffix) = tail.split_once(']')?;
        let port = self.0.get(&(root, suffix))?;
        let i: i32 = index.parse().ok()?;
        if !(port.lo..=port.hi).contains(&i) || index != i.to_string() {
            return None;
        }
        Some(value_kind(port.scalar, None))
    }
}

pub fn surface_from_image(image: &Image, tags: &[&str]) -> CompiledSurface {
    let mut data = Collector::default();
    let mut tasks_out = Vec::new();
    let mut task_programs = Vec::new();
    if let Some(schedule) = &image.schedule {
        let programs: Vec<&Record> = std::iter::once(&image.main).chain(&image.others).collect();
        // Controller tags precede VAR_GLOBAL in the declared surface.
        data.record("", &image.globals.fields, &image.blocks, |s| (4..=6).contains(&s), true);
        data.record("", &image.globals.fields, &image.blocks, |s| s <= 3, true);
        for inst in &schedule.instances {
            if let Some(rec) = programs.get(inst.program) {
                let prefix = if rec.name.is_empty() {
                    ""
                } else {
                    inst.name.as_str()
                };
                data.record(prefix, &rec.fields, &image.blocks, |s| s <= 6, true);
            }
        }
        for (ti, task) in schedule.tasks.iter().enumerate() {
            let progs: Vec<String> = schedule
                .instances
                .iter()
                .filter(|inst| inst.task == Some(ti))
                .map(|inst| inst.name.clone())
                .collect();
            task_programs.extend(progs.iter().cloned());
            tasks_out.push(SurfaceTask {
                name: task.name.clone(),
                kind: if task.interval_ms == 0.0 {
                    "event"
                } else {
                    "periodic"
                },
                period_sec: task.interval_ms / 1000.0,
                priority: Some(task.priority),
                programs: progs,
                trigger: task.trigger.as_ref().map(|t| t.path.clone()),
            });
        }
        let step_progs: Vec<String> = schedule
            .instances
            .iter()
            .filter(|inst| inst.task.is_none())
            .map(|inst| inst.name.clone())
            .collect();
        if !step_progs.is_empty() {
            task_programs.extend(step_progs.iter().cloned());
            tasks_out.push(SurfaceTask {
                name: String::new(),
                kind: "step",
                period_sec: 0.0,
                priority: None,
                programs: step_progs,
                trigger: None,
            });
        }
    } else {
        // Main locals shadow globals. Physical addresses keep declaration order.
        let mut global = Collector::default();
        global.record("", &image.globals.fields, &image.blocks, |s| s <= 6, false);
        data.record("", &image.main.fields, &image.blocks, |s| s <= 6, false);
        let mut seen: HashSet<_> = data.bindable.iter().cloned().collect();
        data.bindable.extend(
            global
                .bindable
                .into_iter()
                .filter(|n| seen.insert(n.clone())),
        );
        for (k, v) in global.vars {
            data.vars.entry(k).or_insert(v);
        }
        for (k, v) in global.wide {
            data.wide.entry(k).or_insert(v);
        }
        for (k, v) in global.kinds {
            data.kinds.entry(k).or_insert(v);
        }
        global.located_in.append(&mut data.located_in);
        global.located_out.append(&mut data.located_out);
        data.located_in = global.located_in;
        data.located_out = global.located_out;
    }
    let Collector {
        mut inputs,
        mut outputs,
        bindable,
        located_in,
        located_out,
        mut vars,
        wide,
        kinds,
    } = data;
    for (located, names) in [(located_in, &mut inputs), (located_out, &mut outputs)] {
        let mut seen = HashSet::new();
        for (addr, tname) in located {
            if seen.insert(addr.clone()) {
                names.push(addr.clone());
                vars.insert(
                    addr.clone(),
                    SurfaceVar {
                        type_name: tname,
                        constant: false,
                        location: Some(addr),
                    },
                );
            }
        }
    }

    let ports = image.array_ports();
    let mut aliases = Vec::new();
    let prefix = match task_programs.as_slice() {
        [instance] => Some(format!("{instance}.")),
        _ => None,
    };
    let mut taken = HashSet::new();
    if let Some(prefix) = &prefix {
        taken.extend(
            kinds
                .keys()
                .filter(|name| !name.starts_with(prefix))
                .map(|name| name.to_ascii_uppercase()),
        );
        let mut seen = HashSet::new();
        for name in inputs.iter().chain(&outputs).chain(&bindable) {
            if let Some(bare) = name.strip_prefix(prefix)
                && !bare.is_empty()
                && !taken.contains(&bare.to_ascii_uppercase())
                && seen.insert(bare)
            {
                aliases.push((bare.to_owned(), name.clone()));
            }
        }
    }
    let mut asked = BTreeMap::new();
    if !tags.is_empty() {
        let columns = Columns::new(&ports.columns);
        for &tag in tags {
            let kind = columns
                .kind(tag)
                .or_else(|| kinds.get(tag).copied())
                .or_else(|| {
                    let prefix = prefix.as_ref()?;
                    if taken.contains(&tag.to_ascii_uppercase()) {
                        return None;
                    }
                    kinds.get(&format!("{prefix}{tag}")).copied()
                });
            if let Some(kind) = kind {
                asked.insert(tag.to_owned(), kind);
            }
        }
    }

    CompiledSurface {
        surface: SurfaceData {
            inputs,
            outputs,
            bindable,
            aliases,
            vars,
            wide,
            array_ports: ports.columns,
        },
        tasks: tasks_out,
        kinds: asked,
    }
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn push_str_list(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_json_str(out, item);
    }
    out.push(']');
}

impl CompiledSurface {
    /// Zero-dependency JSON encoding matching `ProgramSurface` / `TaskInfo` / `kinds`
    /// in the editor program worker.
    pub fn to_json(&self) -> String {
        use std::fmt::Write;
        let mut out = String::with_capacity(1024);
        out.push_str("{\"surface\":{\"inputs\":");
        push_str_list(&mut out, &self.surface.inputs);
        out.push_str(",\"outputs\":");
        push_str_list(&mut out, &self.surface.outputs);
        out.push_str(",\"bindable\":");
        push_str_list(&mut out, &self.surface.bindable);
        out.push_str(",\"aliases\":[");
        for (i, (a, b)) in self.surface.aliases.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push('[');
            push_json_str(&mut out, a);
            out.push(',');
            push_json_str(&mut out, b);
            out.push(']');
        }
        out.push_str("],\"vars\":{");
        for (i, (name, info)) in self.surface.vars.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_json_str(&mut out, name);
            out.push_str(":{\"type\":");
            push_json_str(&mut out, info.type_name);
            out.push_str(",\"constant\":");
            out.push_str(if info.constant { "true" } else { "false" });
            if let Some(loc) = &info.location {
                out.push_str(",\"location\":");
                push_json_str(&mut out, loc);
            }
            out.push('}');
        }
        out.push_str("},\"wide\":{");
        for (i, (name, tname)) in self.surface.wide.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_json_str(&mut out, name);
            out.push(':');
            push_json_str(&mut out, tname);
        }
        out.push('}');
        if !self.surface.array_ports.is_empty() {
            out.push_str(",\"arrayPorts\":[");
            for (i, p) in self.surface.array_ports.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str("{\"name\":");
                push_json_str(&mut out, &p.name);
                let _ = write!(out, ",\"lo\":{},\"hi\":{},\"type\":", p.lo, p.hi);
                push_json_str(&mut out, scalar_name(p.scalar));
                if let Some(alias) = &p.alias {
                    out.push_str(",\"alias\":");
                    push_json_str(&mut out, alias);
                }
                if !p.suffix.is_empty() {
                    out.push_str(",\"suffix\":");
                    push_json_str(&mut out, &p.suffix);
                }
                match p.direction {
                    1 => out.push_str(",\"dir\":\"in\""),
                    2 => out.push_str(",\"dir\":\"out\""),
                    _ => {}
                }
                out.push('}');
            }
            out.push(']');
        }
        out.push_str("},\"tasks\":[");
        for (i, t) in self.tasks.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"name\":");
            push_json_str(&mut out, &t.name);
            out.push_str(",\"kind\":");
            push_json_str(&mut out, t.kind);
            let _ = write!(out, ",\"periodSec\":{},\"priority\":", t.period_sec);
            match t.priority {
                Some(p) => {
                    let _ = write!(out, "{p}");
                }
                None => out.push_str("null"),
            }
            out.push_str(",\"programs\":");
            push_str_list(&mut out, &t.programs);
            if let Some(trigger) = &t.trigger {
                out.push_str(",\"trigger\":");
                push_json_str(&mut out, trigger);
            }
            out.push('}');
        }
        out.push_str("],\"kinds\":{");
        for (i, (k, v)) in self.kinds.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_json_str(&mut out, k);
            out.push(':');
            push_json_str(&mut out, v);
        }
        out.push_str("}}");
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Compiler;

    #[test]
    fn extracts_surface_aliases_located_and_kinds() {
        let src = r#"
PROGRAM Line
VAR_INPUT
  Eye : BOOL;
  Big : LINT;
END_VAR
VAR_OUTPUT
  Run : BOOL;
END_VAR
VAR
  Count : INT;
  Lamp AT %QX0.0 : BOOL;
END_VAR
Run := Eye;
Lamp := Run;
Count := Count + 1;
END_PROGRAM

CONFIGURATION Cell
  RESOURCE Res0 ON PLC
    TASK Fast(INTERVAL := T#20ms, PRIORITY := 2);
    PROGRAM L1 WITH Fast : Line;
  END_RESOURCE
END_CONFIGURATION
"#;
        let units: Vec<u16> = src.encode_utf16().collect();
        let mut compiler = Compiler::default();
        let image = compiler.compile(&units).expect("compiled");
        assert!(supports_surface(&image));
        let info = surface_from_image(&image, &["Eye", "L1.Count", "%QX0.0", "L1.Big"]);
        assert_eq!(info.surface.inputs, vec!["L1.Eye"]);
        assert_eq!(info.surface.outputs, vec!["L1.Run", "%QX0.0"]);
        assert_eq!(info.surface.bindable, vec!["L1.Count"]);
        assert_eq!(info.surface.wide.get("L1.Big"), Some(&"LINT"));
        assert!(
            info.surface
                .aliases
                .contains(&("Eye".to_owned(), "L1.Eye".to_owned()))
        );
        assert_eq!(info.kinds.get("Eye"), Some(&"boolean"));
        assert_eq!(info.kinds.get("L1.Count"), Some(&"number"));
        assert_eq!(info.kinds.get("%QX0.0"), Some(&"boolean"));
        assert_eq!(info.kinds.get("L1.Big"), Some(&"number"));
        assert_eq!(info.tasks.len(), 1);
        assert_eq!(info.tasks[0].name, "Fast");
        assert!((info.tasks[0].period_sec - 0.02).abs() < 1e-9);
        let json = info.to_json();
        assert!(json.contains("\"inputs\":[\"L1.Eye\"]"));
        assert!(json.contains("\"Big\":\"LINT\"") || json.contains("\"L1.Big\":\"LINT\""));
    }

    #[test]
    fn resolves_standard_and_user_block_pin_kinds() {
        let src = r#"
FUNCTION_BLOCK Latch
VAR_INPUT
  Set : BOOL;
END_VAR
VAR_OUTPUT
  Out : BOOL;
END_VAR
VAR
  Internal : INT;
END_VAR
Out := Set;
Internal := Internal + 1;
END_FUNCTION_BLOCK

VAR_INPUT
  Eye : BOOL;
END_VAR
VAR
  Hold : TON;
  Cell : Latch;
END_VAR
Hold(IN := Eye, PT := T#1s);
Cell(Set := Hold.Q);
"#;
        let units: Vec<u16> = src.encode_utf16().collect();
        let mut compiler = Compiler::default();
        let image = compiler.compile(&units).expect("compiled");
        let info = surface_from_image(
            &image,
            &["Hold.Q", "Hold.ET", "Hold.IN", "Hold.PT", "Cell.Out", "Cell.Set", "Cell.Internal"],
        );
        assert_eq!(info.kinds.get("Hold.Q"), Some(&"boolean"));
        assert_eq!(info.kinds.get("Hold.ET"), Some(&"number"));
        assert_eq!(info.kinds.get("Hold.IN"), Some(&"boolean"));
        assert_eq!(info.kinds.get("Hold.PT"), Some(&"number"));
        assert_eq!(info.kinds.get("Cell.Out"), Some(&"boolean"));
        assert_eq!(info.kinds.get("Cell.Set"), Some(&"boolean"));
        assert_eq!(info.kinds.get("Cell.Internal"), Some(&"number"));
    }
}
