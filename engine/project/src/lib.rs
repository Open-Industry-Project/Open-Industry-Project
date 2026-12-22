//! Loader for project folders, .oip archives and editor snapshots.
//!
//! The output keeps the source version for the editor's migrations. A folder
//! package contains the author's manifest and behavior. The SDK host bakes its
//! schema and supplies built-in packages before validating the assembled project.

mod archive;
mod folder;
mod run;
mod spec;
pub use folder::is_oip_script;
pub use run::{open_bytes_for_run, open_for_run, parent_map, prepare, sim_hz};
pub use spec::{validate_experiment, validate_test};

use serde_json::Value;
use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::Path;

type Result<T> = std::result::Result<T, String>;
const MAX_BYTES: usize = 512 * 1024 * 1024;
const TOO_BIG: &str = "project exceeds the loader byte limit";

fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(format!("expected a file at {}", path.display()));
    }
    if meta.len() > limit as u64 {
        return Err(TOO_BIG.into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > limit {
        return Err(TOO_BIG.into());
    }
    Ok(bytes)
}

/// Load a project directory, an editor .oip archive or flat project JSON.
pub fn load(path: impl AsRef<Path>) -> Result<Value> {
    let path = path.as_ref();
    if path.is_dir() {
        let root = path.canonicalize().map_err(|e| e.to_string())?;
        from_value(folder::Source::Directory(root).assemble(MAX_BYTES)?)
    } else {
        decode(read(path, MAX_BYTES)?, MAX_BYTES).map_err(|e| format!("{}: {e}", path.display()))
    }
}

fn decode(bytes: Vec<u8>, limit: usize) -> Result<Value> {
    let limit = limit.min(MAX_BYTES);
    if bytes.len() > limit {
        return Err(TOO_BIG.into());
    }
    if bytes.starts_with(b"PK") {
        from_value(folder::Source::Archive(archive::Archive::open(bytes)?).assemble(limit)?)
    } else {
        from_value(
            serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
                .map_err(|e| format!("invalid project JSON: {e}"))?,
        )
    }
}

/// Validate the native run boundary without interpreting user scripts or PLC source.
pub fn from_value(project: Value) -> Result<Value> {
    match project["version"].as_u64() {
        Some(2 | 3) => {
            let scenes = project["scenes"]
                .as_array()
                .filter(|rows| !rows.is_empty())
                .ok_or("scenes must be a non-empty array")?;
            check_ids(scenes, "scenes")?;
            for machine in scenes {
                check_machine(machine)?;
            }
        }
        Some(4..=11) => check_machine(&project)?,
        _ => return Err(format!("unsupported project format {}", project["version"])),
    }
    if let Some(packages) = project.get("packages") {
        check_ids(
            packages.as_array().ok_or("packages must be an array")?,
            "packages",
        )?;
    }
    Ok(project)
}

fn check_ids(rows: &[Value], at: &str) -> Result<()> {
    let mut seen = HashSet::new();
    for (index, row) in rows.iter().enumerate() {
        let id = row["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| format!("{at}[{index}].id must be a non-empty string"))?;
        if !seen.insert(id) {
            return Err(format!("{at}[{index}].id '{id}' is a duplicate"));
        }
    }
    Ok(())
}

fn check_machine(machine: &Value) -> Result<()> {
    if let Some(module) = machine.get("module") {
        if !["data", "sha256"].iter().all(|k| module[k].is_string())
            || !module["manifest"].is_object()
        {
            return Err("module must hold a compiled program and its manifest".into());
        }
    }
    if machine.get("stDialect").is_some_and(|d| d != "iec") {
        return Err(format!(
            "unsupported program dialect {}",
            machine["stDialect"]
        ));
    }
    let scene = &machine["scene"];
    let parts = scene["parts"]
        .as_array()
        .ok_or("scene.parts must be an array")?;
    check_ids(parts, "scene.parts")?;
    if let Some(packages) = scene.get("packages") {
        check_ids(
            packages
                .as_array()
                .ok_or("scene.packages must be an array")?,
            "scene.packages",
        )?;
    }
    let mut building = false;
    for part in parts {
        let id = &part["id"];
        match part["type"].as_str() {
            Some("part") if part["packageId"].as_str().is_some_and(|s| !s.is_empty()) => (),
            Some("part") => return Err(format!("missing packageId on part {id}")),
            Some("building") if building => return Err("only one building is allowed".into()),
            Some("building") => building = true,
            Some("group" | "annotation") => (),
            _ => return Err(format!("unknown type on part {id}")),
        }
        if !part["position"]
            .as_array()
            .is_some_and(|p| p.len() == 3 && p.iter().all(Value::is_number))
            || !part["rotationY"].is_number()
            || ["rotationX", "rotationZ"]
                .iter()
                .any(|key| part.get(*key).is_some_and(|r| !r.is_number()))
        {
            return Err(format!("invalid position or rotation on part {id}"));
        }
    }
    Ok(())
}
