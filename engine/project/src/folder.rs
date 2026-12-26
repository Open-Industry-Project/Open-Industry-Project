//! Manifest-driven project folder assembly. On-disk and archive paths pass the
//! same checks. No directory scan or write is needed for an import.

use super::{archive::Archive, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::PathBuf;

pub(super) enum Source {
    Directory(PathBuf),
    Archive(Archive),
}

struct Files {
    source: Source,
    remaining: usize,
}

pub(super) fn normalize(path: &str) -> String {
    let path = path.replace('\\', "/");
    path.strip_prefix("./").unwrap_or(&path).to_string()
}

fn reserved(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(base.as_str(), "aux" | "con" | "prn" | "nul")
        || ((base.starts_with("lpt") || base.starts_with("com"))
            && base.len() == 4
            && base.as_bytes()[3].is_ascii_digit())
}

fn valid_path(path: &str) -> bool {
    let mut names = path.split('/');
    let root = names.next().unwrap_or("");
    if names.clone().next().is_none() {
        return matches!(root, "project.json" | "scene.json" | "program.st");
    }
    matches!(root, "plc" | "parts" | "scenes" | "tests" | "tutorials" | "comments")
        && names.clone().count() <= 3
        && names.all(|name| {
            !name.is_empty()
                && !name.contains([':', '\\', '\0'])
                && !name.ends_with(['.', ' '])
                && !reserved(name)
        })
}

fn reference(value: &Value) -> Result<String> {
    value
        .as_str()
        .map(normalize)
        .ok_or("expected a project file path".into())
}

fn list(value: &mut Value, key: &str) -> Result<Vec<Value>> {
    let field = value
        .as_object_mut()
        .ok_or("expected a JSON object")?
        .remove(key);
    match field {
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(format!("{key} must be a list")),
        None => Ok(vec![]),
    }
}

fn valid_name(name: &str, limit: usize) -> bool {
    !name.is_empty()
        && name.len() <= limit
        && !name.starts_with(['.', '-'])
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
}

/// Recognize the source marker even in an incomplete edit, before choosing
/// a compiler. Match isOipScript in core/parts/oipSource.ts, including JS trimStart and \b.
pub fn is_oip_script(mut source: &str) -> bool {
    loop {
        source = source
            .trim_start_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
        if !source.starts_with("//") {
            return source.strip_prefix("oip").is_some_and(|tail| {
                !tail.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
            });
        }
        let Some((_, rest)) = source.split_once(['\r', '\n']) else {
            return false;
        };
        source = rest;
    }
}

fn join_program(mut texts: Vec<String>) -> String {
    if texts.len() == 1 {
        return texts.remove(0);
    }
    let mut result = String::new();
    for text in texts {
        let body = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if !body.is_empty() {
            if !result.is_empty() {
                result.push('\n');
            }
            result.push_str(body);
            result.push('\n');
        }
    }
    result
}

impl Source {
    pub(super) fn assemble(self, limit: usize) -> Result<Value> {
        let mut files = Files {
            source: self,
            remaining: limit,
        };
        let mut root = files.json("project.json")?;
        if matches!(root["version"].as_u64(), Some(2 | 3)) {
            let scenes = root["scenes"].as_array_mut().ok_or("expected scenes")?;
            for machine in scenes {
                files.machine(machine)?;
            }
        } else {
            files.machine(&mut root)?;
        }

        let packages = list(&mut root, "packages")?;
        if !packages.is_empty() {
            root["packages"] = Value::Array(
                packages
                    .iter()
                    .map(|item| files.package(&reference(item)?))
                    .collect::<Result<_>>()?,
            );
        }
        let tests = list(&mut root, "tests")?;
        if !tests.is_empty() {
            root["tests"] = Value::Array(
                tests
                    .iter()
                    .map(|item| files.json(&reference(item)?))
                    .collect::<Result<_>>()?,
            );
        }
        files.tutorials(&mut root)?;
        files.comments(&mut root)?;
        Ok(root)
    }
}

impl Files {
    fn bytes(&mut self, path: &str) -> Result<Vec<u8>> {
        if !valid_path(path) {
            return Err(format!("invalid project path '{path}'"));
        }
        let data = match &self.source {
            Source::Directory(root) => {
                let file = root
                    .join(path)
                    .canonicalize()
                    .map_err(|e| format!("{path}: {e}"))?;
                if !file.starts_with(root) || !file.is_file() {
                    return Err(format!("'{path}' must be a file within the project"));
                }
                super::read(&file, self.remaining)?
            }
            Source::Archive(archive) => archive
                .read(path, self.remaining)
                .map_err(|e| format!("{path}: {e}"))?,
        };
        self.remaining -= data.len();
        Ok(data)
    }

    fn text(&mut self, path: &str) -> Result<String> {
        let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        if !matches!(
            ext.as_str(),
            "json" | "js" | "oips" | "st" | "ld" | "sfc" | "fbd"
        ) {
            return Err(format!("'{path}' is not a project text file"));
        }
        let mut text =
            String::from_utf8(self.bytes(path)?).map_err(|_| format!("{path} is not UTF-8"))?;
        if text.starts_with('\u{feff}') {
            text.remove(0);
        }
        Ok(text)
    }

    fn json(&mut self, path: &str) -> Result<Value> {
        serde_json::from_str(&self.text(path)?).map_err(|e| format!("{path}: {e}"))
    }

    fn machine(&mut self, machine: &mut Value) -> Result<()> {
        if machine.get("module").is_some() {
            machine["module"] = self.module(&machine["module"])?;
        }
        machine["scene"] = self.json(&reference(&machine["scene"])?)?;
        let refs = if machine.get("program").is_some() {
            Some(list(machine, "program")?)
        } else {
            machine.get("stProgram").map(|p| vec![p.clone()])
        };
        if let Some(refs) = refs {
            let mut sources = Vec::new();
            for item in refs {
                let path = reference(&item)?;
                if path.to_ascii_lowercase().starts_with("plc/devices/") {
                    return Err("line program cannot reference a device file".into());
                }
                sources.push(self.text(&path)?);
            }
            machine["stProgram"] = join_program(sources).into();
        }
        if machine["controller"].get("devices").is_some() {
            let mut used = HashSet::new();
            let refs = list(&mut machine["controller"], "devices")?;
            machine["controller"]["devices"] = Value::Array(
                refs.iter()
                    .map(|item| self.device(&reference(item)?, &mut used))
                    .collect::<Result<_>>()?,
            );
        }
        Ok(())
    }

    /// A controller module's two files. Its file is named by its hash.
    fn module(&mut self, entry: &Value) -> Result<Value> {
        let path = reference(&entry["file"])?;
        let bytes = self.bytes(&path)?;
        let sha: String = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if path != format!("plc/assets/{sha}.wasm") {
            return Err(format!("module: '{path}' does not match its contents"));
        }
        let manifest = self.json(&reference(&entry["manifest"])?)?;
        Ok(
            json!({"name":entry["name"],"sha256":sha,"data":STANDARD.encode(bytes),"manifest":manifest}),
        )
    }

    fn device(&mut self, path: &str, used: &mut HashSet<String>) -> Result<Value> {
        let dir = path
            .strip_suffix("/controller.json")
            .filter(|d| d.starts_with("plc/devices/"))
            .ok_or("expected plc/devices/<PLC>/controller.json")?;
        if !used.insert(path.to_ascii_lowercase()) {
            return Err(format!("duplicate PLC file '{path}'"));
        }
        let mut device = self.json(path)?;
        let name = device["name"].as_str().ok_or("missing PLC name")?;
        let suffix = if reserved(name) { "-" } else { "" };
        if !valid_name(name, 32)
            || name.contains(['.', '-'])
            || name.as_bytes()[0].is_ascii_digit()
            || dir != format!("plc/devices/{name}{suffix}")
        {
            return Err(format!("{path} must name the PLC of its directory"));
        }
        let program = list(&mut device, "program")?;
        if program.is_empty() || device.get("source").is_some() {
            return Err(format!(
                "{path} must list program files instead of inline source"
            ));
        }
        let mut texts = Vec::new();
        for item in program {
            let file = reference(&item)?;
            let valid = file.rsplit_once('/').is_some_and(|(base, file)| {
                base == dir
                    && valid_name(file, 255)
                    && matches!(
                        file.rsplit_once('.'),
                        Some((_, "st" | "ld" | "sfc" | "fbd"))
                    )
            });
            if !valid || !used.insert(file.to_ascii_lowercase()) {
                return Err(format!("invalid or duplicate PLC program file '{file}'"));
            }
            texts.push(self.text(&file)?);
        }
        device["source"] = join_program(texts).into();
        Ok(device)
    }

    fn contains(&self, path: &str) -> Result<bool> {
        if !valid_path(path) {
            return Err(format!("invalid project path '{path}'"));
        }
        match &self.source {
            Source::Archive(archive) => Ok(archive.contains(path)),
            Source::Directory(root) => match root.join(path).symlink_metadata() {
                Ok(_) => Ok(true),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(e) => Err(format!("{path}: {e}")),
            },
        }
    }

    fn behavior(&mut self, dir: &str) -> Result<String> {
        let js = format!("{dir}/behavior.js");
        let oips = format!("{dir}/behavior.oips");
        let (path, script) = match (self.contains(&js)?, self.contains(&oips)?) {
            (true, false) => (js, false),
            (false, true) => (oips, true),
            (false, false) => return Err(format!("{dir}: behavior.js or behavior.oips not found")),
            (true, true) => return Err(format!("{dir}: found both behavior.oips and behavior.js")),
        };
        let source = self.text(&path)?;
        if is_oip_script(&source) != script {
            return Err(if script {
                format!("{path}: expected oip followed by a name and {{")
            } else {
                format!("{path}: save OIP Script as behavior.oips")
            });
        }
        Ok(source)
    }

    fn package(&mut self, dir: &str) -> Result<Value> {
        if !dir
            .strip_prefix("parts/")
            .is_some_and(|slug| !slug.is_empty() && !slug.contains('/'))
        {
            return Err(format!("invalid part directory '{dir}'"));
        }
        let mut pkg = self.json(&format!("{dir}/manifest.json"))?;
        let fields = pkg
            .as_object_mut()
            .ok_or("part manifest must be an object")?;
        // Translations are display text for the editor.
        for key in ["format", "params", "interactive", "useParam", "unit", "locales"] {
            fields.remove(key);
        }
        pkg["behavior"] = self.behavior(dir)?.into();
        if let Some(assets) = pkg.get_mut("assets").and_then(Value::as_array_mut) {
            for asset in assets {
                let Some(file) = asset.get("file").and_then(Value::as_str) else {
                    continue;
                };
                let (sha, _) = file
                    .strip_prefix("assets/")
                    .and_then(|s| s.split_once('.'))
                    .filter(|(hash, ext)| {
                        hash.len() == 64
                            && hash.bytes().all(|c| c.is_ascii_hexdigit())
                            && !ext.is_empty()
                            && ext
                                .bytes()
                                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
                    })
                    .ok_or("expected an assets/<sha256>.<ext> path")?;
                let bytes = self.bytes(&format!("{dir}/{file}"))?;
                if format!("{:x}", Sha256::digest(&bytes)) != sha
                    || asset.get("sha256").is_some_and(|value| value != sha)
                {
                    return Err(format!("{dir}/{file} does not match its SHA-256"));
                }
                asset.as_object_mut().unwrap().remove("file");
                asset["data"] = STANDARD.encode(bytes).into();
            }
        }
        Ok(pkg)
    }

    fn tutorials(&mut self, root: &mut Value) -> Result<()> {
        let mut tutorials = Vec::new();
        let mut images = Vec::new();
        let mut seen = HashSet::new();
        for item in list(root, "tutorials")? {
            let path = reference(&item)?;
            let id = path
                .strip_prefix("tutorials/")
                .and_then(|s| s.strip_suffix(".tutorial.json"))
                .filter(|id| valid_name(id, 80))
                .ok_or("invalid tutorial path")?;
            let mut tutorial = self.json(&path)?;
            if !tutorial.is_object() {
                return Err(format!("expected an object in {path}"));
            }
            tutorial["id"] = id.into();
            for step in tutorial["steps"].as_array().into_iter().flatten() {
                for field in ["image", "video"] {
                    let Some(name) = step[field].as_str() else {
                        continue;
                    };
                    if !seen.insert(name.to_string()) {
                        continue;
                    }
                    if !name.rsplit_once('.').is_some_and(|(id, ext)| {
                        valid_name(id, 80)
                            && matches!(
                                ext,
                                "png" | "jpg" | "jpeg" | "webp" | "gif" | "mp4" | "webm"
                            )
                    }) {
                        return Err(format!("invalid tutorial media '{name}'"));
                    }
                    let bytes = self.bytes(&format!("tutorials/images/{name}"))?;
                    images.push(json!({"name": name, "data": STANDARD.encode(bytes)}));
                }
            }
            tutorials.push(tutorial);
        }
        if !tutorials.is_empty() {
            root["tutorials"] = tutorials.into()
        }
        if !images.is_empty() {
            root["tutorialImages"] = images.into()
        }
        Ok(())
    }

    fn comments(&mut self, root: &mut Value) -> Result<()> {
        let mut comments = Vec::new();
        for item in list(root, "comments")? {
            let path = reference(&item)?;
            let id = path
                .strip_prefix("comments/")
                .and_then(|s| s.strip_suffix(".comment.json"))
                .filter(|id| valid_name(id, 80))
                .ok_or("invalid comment path")?;
            let mut comment = self.json(&path)?;
            if !comment.is_object() {
                return Err(format!("expected an object in {path}"));
            }
            comment["id"] = id.into();
            comments.push(comment);
        }
        if !comments.is_empty() {
            root["comments"] = comments.into()
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_marker_follows_whitespace_and_line_comments() {
        assert!(is_oip_script(
            "\u{feff} // part\r\n\t// second\roip Cycle {}"
        ));
        assert!(is_oip_script("\u{a0}oip"));
        for text in ["// oip", "oipName", "oip_name", "oip1", "\u{85}oip"] {
            assert!(!is_oip_script(text), "{text}");
        }
    }

    #[test]
    fn one_source_keeps_whitespace_and_many_follow_manifest_order() {
        assert_eq!(join_program(vec![" a\r\n\r\n".into()]), " a\r\n\r\n");
        assert_eq!(
            join_program(vec!["  Z\n".into(), "".into(), "\n A \r\n".into()]),
            "Z\n\nA\n"
        );
    }

    #[test]
    fn reject_paths_outside_the_codec_and_device_aliases() {
        for path in [
            "../scene.json",
            "C:/project.json",
            "parts/../x.js",
            "plc/CON.st",
            "plc/devices/A/../B/main.st",
            "plc/a.st:stream",
            r"plc\..\bad.st",
            "//host/share",
        ] {
            assert!(!valid_path(&normalize(path)), "{path}");
        }
        assert!(valid_path("plc/devices/CON-/main.ld"));
    }
}
