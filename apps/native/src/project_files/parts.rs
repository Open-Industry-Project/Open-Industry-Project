//! Custom-part folder scanning and the shared Parts Shelf (window.oipParts & window.oipShelf).
use super::{Result, io};
use base64::{Engine, prelude::BASE64_STANDARD};
use oip_project::is_oip_script;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const MAX_SCRIPT: u64 = 16 * 1024 * 1024;
const MAX_LOCALE: u64 = 1024 * 1024;
const MAX_THUMBNAIL: u64 = 5 * 1024 * 1024;
const PNG_DATA_PREFIX: &str = "data:image/png;base64,";

fn read_text_bounded(path: &Path, limit: u64) -> Result<String> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Not a file".into());
    }
    if meta.len() > limit {
        return Err(format!("File exceeds {} MB limit", limit / 1024 / 1024));
    }
    fs::read_to_string(path).map_err(|e| e.to_string())
}

fn is_locale_file(name: &str) -> bool {
    name.strip_suffix(".json").is_some_and(|tag| {
        !tag.is_empty() && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

/// Read the translation files a manifest names (`"locales": { "de": "locales/de.json" }`) into it, so the editor
/// receives the part whole. Matches src/core/parts/partLocales.ts.
fn join_locales(dir: &Path, manifest: &mut Value) -> std::result::Result<bool, String> {
    let mut joined = false;
    let Some(locales) = manifest.get_mut("locales").and_then(Value::as_object_mut) else {
        return Ok(false);
    };
    for (tag, value) in locales {
        let Some(path) = value.as_str() else { continue };
        let name = path
            .strip_prefix("locales/")
            .filter(|name| is_locale_file(name))
            .ok_or_else(|| format!("locales \"{tag}\": \"{path}\" is not a translation file path"))?;
        let text = read_text_bounded(&dir.join("locales").join(name), MAX_LOCALE)
            .map_err(|e| format!("{path}: {e}"))?;
        *value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("{path}: {e}"))?;
        joined = true;
    }
    Ok(joined)
}

fn read_part_folder(dir: &Path, include_thumbnail: bool) -> std::result::Result<Value, String> {
    let manifest_path = dir.join("manifest.json");
    let mut manifest_json =
        read_text_bounded(&manifest_path, MAX_SCRIPT).map_err(|e| format!("manifest.json: {e}"))?;
    let mut parsed: Value =
        serde_json::from_str(&manifest_json).map_err(|e| format!("manifest.json: {e}"))?;
    if join_locales(dir, &mut parsed)? {
        manifest_json = parsed.to_string();
    }
    let id = parsed["id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("manifest.json: missing id")?;
    let name = parsed["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(id);
    let (file, script) = match (
        dir.join("behavior.oips").is_file(),
        dir.join("behavior.js").is_file(),
    ) {
        (true, true) => {
            return Err("contains both behavior.oips and behavior.js; keep one".into());
        }
        (true, false) => ("behavior.oips", true),
        (false, true) => ("behavior.js", false),
        (false, false) => return Err("missing behavior.oips or behavior.js".into()),
    };
    let behavior_source =
        read_text_bounded(&dir.join(file), MAX_SCRIPT).map_err(|e| format!("{file}: {e}"))?;
    if is_oip_script(&behavior_source) != script {
        return Err(if script {
            "behavior.oips: expected oip followed by a name and {".into()
        } else {
            "behavior.js: save OIP Script as behavior.oips".into()
        });
    }
    let mut entry = json!({
        "dir": dir.to_string_lossy(),
        "id": id,
        "name": name,
        "manifestJson": manifest_json,
        "behaviorSource": behavior_source,
    });
    if include_thumbnail {
        let thumb = dir.join("thumbnail.png");
        if let Ok(meta) = fs::metadata(&thumb)
            && meta.is_file()
            && meta.len() <= MAX_THUMBNAIL
            && let Ok(bytes) = fs::read(&thumb)
        {
            entry["thumbnail"] = json!(format!(
                "{PNG_DATA_PREFIX}{}",
                BASE64_STANDARD.encode(bytes)
            ));
        }
    }
    Ok(entry)
}

/// Scan `root` (either one part folder or a folder containing part subdirectories).
pub(super) fn scan_dir(root: &Path, include_thumbnails: bool) -> Value {
    let mut parts = Vec::new();
    let mut problems = Vec::new();
    let candidates: Vec<PathBuf> = if root.join("manifest.json").is_file() {
        vec![root.to_path_buf()]
    } else {
        let mut dirs: Vec<PathBuf> = fs::read_dir(root)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || name.starts_with('_') {
                    return None;
                }
                let path = entry.path();
                path.is_dir().then_some(path)
            })
            .collect();
        dirs.sort();
        dirs
    };
    for dir in candidates {
        let has_any = dir.join("manifest.json").is_file()
            || dir.join("behavior.oips").is_file()
            || dir.join("behavior.js").is_file();
        if !has_any {
            continue;
        }
        match read_part_folder(&dir, include_thumbnails) {
            Ok(part) => parts.push(part),
            Err(message) => problems.push(json!({
                "dir": dir.to_string_lossy(),
                "message": message,
            })),
        }
    }
    json!({
        "root": root.to_string_lossy(),
        "parts": parts,
        "problems": problems,
    })
}

/// Cheap change fingerprint of the shelf's part folders.
pub(super) fn signature(root: &Path) -> String {
    let mut rows = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return String::new();
    };
    for entry in entries.flatten() {
        let folder_name = entry.file_name().to_string_lossy().into_owned();
        if folder_name.starts_with('.') || folder_name.starts_with('_') {
            continue;
        }
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let mut files: Vec<String> = [
            "manifest.json",
            "behavior.oips",
            "behavior.js",
            "thumbnail.png",
        ]
        .map(String::from)
        .into();
        if let Ok(locales) = fs::read_dir(dir.join("locales")) {
            files.extend(
                locales
                    .flatten()
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .filter(|name| is_locale_file(name))
                    .map(|name| format!("locales/{name}")),
            );
        }
        for file in files {
            let p = dir.join(&file);
            if let Ok(meta) = fs::metadata(&p)
                && meta.is_file()
            {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                rows.push(format!("{folder_name}/{file}:{}:{mtime}", meta.len()));
            }
        }
    }
    rows.sort();
    rows.join("\n")
}

/// Safe folder name for a shelf part id.
fn safe_part_dir(id: &str) -> Result<String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 120
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!("Invalid part id \"{id}\"."));
    }
    Ok(trimmed.to_owned())
}

/// Write a part onto the shelf, replacing its folder's manifest, script and optional PNG thumbnail.
pub(super) fn write_shelf(
    root: &Path,
    id: &str,
    manifest_json: &str,
    behavior_source: &str,
    thumbnail: Option<&str>,
) -> Result<()> {
    let folder = safe_part_dir(id)?;
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let dir = root.join(folder);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    io::replace(&dir.join("manifest.json"), manifest_json.as_bytes()).map_err(|e| e.to_string())?;
    let (keep, drop_file) = if is_oip_script(behavior_source) {
        ("behavior.oips", "behavior.js")
    } else {
        ("behavior.js", "behavior.oips")
    };
    io::replace(&dir.join(keep), behavior_source.as_bytes()).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(dir.join(drop_file));
    let thumb_path = dir.join("thumbnail.png");
    if let Some(data_url) = thumbnail.filter(|s| !s.is_empty()) {
        let b64 = data_url
            .strip_prefix(PNG_DATA_PREFIX)
            .ok_or("Thumbnail must be a PNG data URL")?;
        let bytes = BASE64_STANDARD
            .decode(b64)
            .map_err(|_| "Invalid thumbnail PNG data")?;
        if bytes.len() as u64 > MAX_THUMBNAIL {
            return Err("Thumbnail exceeds 5 MB".into());
        }
        io::replace(&thumb_path, &bytes).map_err(|e| e.to_string())?;
    } else {
        let _ = fs::remove_file(&thumb_path);
    }
    Ok(())
}

pub(super) fn script_in(dir: &Path) -> Option<PathBuf> {
    let oips = dir.join("behavior.oips");
    if oips.is_file() {
        return Some(oips);
    }
    let js = dir.join("behavior.js");
    js.is_file().then_some(js)
}

pub(super) fn open_script(dir: &Path) -> Result<()> {
    let file = script_in(dir).ok_or("No behavior.oips or behavior.js in part folder")?;
    crate::platform::open_with_editor(&file)
}

pub(super) fn reveal_part(dir: &Path) -> Result<()> {
    if let Some(script) = script_in(dir) {
        crate::platform::reveal_path(&script, true)
    } else {
        crate::platform::reveal_path(dir, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_translation_files_a_manifest_names() {
        let root = std::env::temp_dir().join(format!("oip-part-locales-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = root.join("acme.lift");
        fs::create_dir_all(dir.join("locales")).unwrap();
        fs::write(dir.join("behavior.js"), "definePart({})").unwrap();
        let manifest = |path: &str| {
            let text = json!({ "id": "acme.lift", "name": "Lift", "locales": { "de": path } });
            fs::write(dir.join("manifest.json"), text.to_string()).unwrap();
        };
        manifest("locales/de.json");
        fs::write(dir.join("locales/de.json"), r#"{"name":"Heber"}"#).unwrap();
        let scan = scan_dir(&root, false);
        let read: Value =
            serde_json::from_str(scan["parts"][0]["manifestJson"].as_str().unwrap()).unwrap();
        assert_eq!(read["locales"]["de"]["name"], "Heber");
        // a changed translation is a changed shelf
        let before = signature(&root);
        fs::write(dir.join("locales/de.json"), r#"{"name":"Hubtisch"}"#).unwrap();
        assert_ne!(signature(&root), before);
        for path in ["../secret.json", "locales/../../secret.json", "locales/fr.json"] {
            manifest(path);
            let scan = scan_dir(&root, false);
            assert_eq!(scan["parts"].as_array().unwrap().len(), 0, "{path}");
            assert_eq!(scan["problems"].as_array().unwrap().len(), 1, "{path}");
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scans_and_writes_shelf_parts_with_thumbnails_and_rejects_bad_ids() {
        let root = std::env::temp_dir().join(format!("oip-shelf-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let manifest = r#"{"id":"acme.sensor","name":"Acme Sensor"}"#;
        let script = concat!(
            "\u{feff} // Editable shelf copy\r\n",
            include_str!("../../../../examples/oip-script/array-io/behavior.oips")
        );
        assert!(write_shelf(&root, "../escape", "{}", script, None).is_err());
        let thumb = format!(
            "{PNG_DATA_PREFIX}{}",
            BASE64_STANDARD.encode([0x89, 0x50, 0x4e, 0x47])
        );
        write_shelf(&root, "acme.sensor", manifest, script, Some(&thumb)).unwrap();
        assert!(root.join("acme.sensor/behavior.oips").is_file());
        let sig1 = signature(&root);
        assert!(!sig1.is_empty());

        let scan = scan_dir(&root, true);
        let parts = scan["parts"].as_array().unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0]["id"], "acme.sensor");
        assert_eq!(parts[0]["thumbnail"], thumb);
        assert_eq!(parts[0]["behaviorSource"], script);

        let js = "// oip example\ndefinePart({ react() {} })";
        write_shelf(&root, "acme.sensor", manifest, js, None).unwrap();
        assert!(root.join("acme.sensor/behavior.js").is_file());
        assert!(!root.join("acme.sensor/behavior.oips").is_file());
        assert!(!root.join("acme.sensor/thumbnail.png").is_file());
        assert_ne!(signature(&root), sig1);
        assert_eq!(scan_dir(&root, true)["parts"][0]["behaviorSource"], js);

        write_shelf(&root, "acme.sensor", manifest, script, None).unwrap();
        assert!(!root.join("acme.sensor/behavior.js").exists());
        let dir = root.join("acme.sensor");
        fs::write(dir.join("behavior.oips"), js).unwrap();
        assert!(
            read_part_folder(&dir, false)
                .unwrap_err()
                .contains("expected oip")
        );
        fs::remove_file(dir.join("behavior.oips")).unwrap();
        fs::write(dir.join("behavior.js"), script).unwrap();
        assert!(
            read_part_folder(&dir, false)
                .unwrap_err()
                .contains("save OIP Script as behavior.oips")
        );

        let _ = fs::remove_dir_all(&root);
    }
}
