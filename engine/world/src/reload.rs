//! Source-only OIP edits run between steps. The port image, devices and
//! solver stay bound while we prepare the replacement register files.
use crate::{Behavior, World};
use oip_signals::devices::LogicImage;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Compare declarations before the binder expands array ports into individual
/// pins. The compiler sorts object keys and emits declaration order separately.
pub(crate) fn compile(source: &str) -> Result<(Value, Option<String>), String> {
    let (script, layout) = oip_script::compile_for_reload(source);
    if let Some(error) = script["error"].as_str() {
        return Err(format!(
            "{error} at {}:{}",
            script["line"], script["column"]
        ));
    }
    let program = &script["program"];
    let interface = if program["kind"] == "logic" {
        let bytes = serde_json::to_vec(&[
            &script["paramOrder"],
            &script["params"],
            &script["components"],
            // A change in line numbers alone does not move the generated links.
            &script["geometry"]["links"],
            &script["drawing"],
            &script["draw"],
            &script["unit"],
            &script["controller"],
            &program["name"],
            &program["inputs"],
            &program["outputs"],
            &layout,
        ])
        .map_err(|e| e.to_string())?;
        Some(format!("{:x}", Sha256::digest(bytes)))
    } else {
        None
    };
    Ok((script, interface))
}

pub(crate) struct PackageEdit(String, Vec<(usize, LogicImage)>);

impl World {
    pub(crate) fn is_script_reloaded(&self, id: &str) -> bool {
        self.reloaded_scripts.contains(id)
    }

    pub(crate) fn script_parts(&self, id: &str) -> impl Iterator<Item = &str> {
        self.components
            .scripts
            .get(id)
            .into_iter()
            .flatten()
            .map(|&row| self.parts[row].id.as_str())
    }

    /// Return false for a structural edit or a package that needs the host.
    /// Rejected source and placement errors leave the entire run untouched.
    pub fn reload_package(&mut self, pkg: &Value) -> Result<bool, String> {
        let Some(edit) = self.prepare_package(pkg)? else {
            return Ok(false);
        };
        self.install_package(edit)?;
        Ok(true)
    }

    pub(crate) fn prepare_package(&self, pkg: &Value) -> Result<Option<PackageEdit>, String> {
        let id = pkg["id"].as_str().ok_or("Missing package ID")?;
        let Some(rows) = self.components.scripts.get(id) else {
            return Ok(None);
        };
        if pkg
            .as_object()
            .unwrap()
            .keys()
            .any(|key| !matches!(key.as_str(), "id" | "behavior" | "sdk" | "origin"))
        {
            return Ok(None);
        }
        let source = pkg["behavior"].as_str().ok_or("Missing OIP source")?;
        if !oip_project::is_oip_script(source) {
            return Ok(None);
        }
        let (script, Some(interface)) = compile(source)? else {
            return Ok(None);
        };
        let words = |key: &str| {
            Vec::<f64>::deserialize(&script["program"][key])
                .map_err(|e| format!("Invalid OIP {key}: {e}"))
        };
        let mut registers = words("registers")?;
        let code = words("code")?;
        let mut edits: Vec<(usize, LogicImage)> = Vec::with_capacity(rows.len());
        for &row in rows {
            let part = &self.parts[row];
            let Behavior::Device(device) = &part.behavior else {
                return Ok(None);
            };
            let Some(edit) = device
                .prepare_logic(&interface, &script, &mut registers, &code)
                .map_err(|e| format!("{}: {e}", part.id))?
            else {
                return Ok(None);
            };
            edits.push((row, edit));
        }

        Ok(Some(PackageEdit(id.to_owned(), edits)))
    }

    pub(crate) fn install_package(&mut self, edit: PackageEdit) -> Result<(), String> {
        // The pending PLC release sees the last completed image. A second
        // command at this boundary cannot release the controller twice.
        self.settle_scans()?;
        self.reloaded_scripts.insert(edit.0);
        for (row, edit) in edit.1 {
            let Behavior::Device(device) = &mut self.parts[row].behavior else {
                unreachable!()
            };
            device.install_logic(edit);
        }
        Ok(())
    }
}
