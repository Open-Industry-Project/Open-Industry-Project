//! Model and robot file reader for MCP import_model and import_robot.
//! Mirrors apps/desktop/mcpServer.cjs readModel without walking arbitrary folders for URDF.
use crate::network_path::is_network;
use base64::prelude::*;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

const MODEL_MAX_BYTES: usize = 200 * 1024 * 1024;
const MAX_FILES: usize = 4000;

fn ext_lower(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()))
        .unwrap_or_default()
}

fn rel_slash(base: &Path, full: &Path) -> String {
    let rel = full.strip_prefix(base).unwrap_or(full);
    rel.to_string_lossy().replace('\\', "/")
}

fn is_model_ext(ext: &str) -> bool {
    matches!(
        ext,
        ".glb" | ".step" | ".stp" | ".usd" | ".usda" | ".usdc" | ".usdz" | ".urdf" | ".xacro"
    )
}

fn is_usd_layer(ext: &str) -> bool {
    matches!(ext, ".usd" | ".usda" | ".usdc")
}

fn is_usd_side(ext: &str) -> bool {
    matches!(
        ext,
        ".usd" | ".usda" | ".usdc" | ".usdz" | ".png" | ".jpg" | ".jpeg" | ".webp"
    )
}

fn is_urdf_side(ext: &str) -> bool {
    matches!(ext, ".urdf" | ".stl" | ".dae" | ".obj")
}

fn is_xacro_side(ext: &str) -> bool {
    matches!(
        ext,
        ".xacro" | ".urdf" | ".yaml" | ".yml" | ".stl" | ".dae" | ".obj"
    )
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Read a supported model or robot file (and its sidecar layers/meshes when required).
pub(super) fn read_model(raw: &str) -> Value {
    if is_network(raw) {
        return json!({"error": format!("{raw} is a network or device path. Copy the file to this computer and give its local path")});
    }
    let path = Path::new(raw);
    if raw.is_empty() || !path.is_absolute() {
        return json!({"error": format!("not an absolute file path: {raw}")});
    }
    let ext = ext_lower(path);
    if !is_model_ext(&ext) {
        return json!({"error": format!("unsupported model extension '{ext}'")});
    }
    let meta = match fs::metadata(path) {
        Ok(m) if m.is_file() => m,
        Ok(_) => return json!({"error": format!("not a file: {raw}")}),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return json!({"error": format!("could not read {raw}: no such file")});
        }
        Err(e) => return json!({"error": format!("could not read {raw}: {e}")}),
    };
    if meta.len() as usize > MODEL_MAX_BYTES {
        return json!({"error": format!("{raw} is over {} MB", MODEL_MAX_BYTES / 1024 / 1024)});
    }
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) => return json!({"error": format!("could not read {raw}: {e}")}),
    };
    let result = if ext == ".urdf" {
        read_urdf(path, &bytes)
    } else if ext == ".xacro" {
        read_xacro(path, &bytes)
    } else if is_usd_layer(&ext) {
        read_usd(path, &bytes)
    } else {
        Ok(json!({
            "name": file_name(path),
            "bytes": BASE64_STANDARD.encode(&bytes),
        }))
    };
    match result {
        Ok(value) => value,
        Err(error) => json!({"error": format!("could not read {raw}: {error}")}),
    }
}

fn read_usd(path: &Path, bytes: &[u8]) -> Result<Value, String> {
    let dir = path.parent().ok_or("missing parent directory")?;
    let mut files = Vec::new();
    let mut total = 0usize;
    walk_dir(dir, &mut |full, name| {
        if !is_usd_side(&ext_lower(Path::new(name))) {
            return Ok(());
        }
        if files.len() >= MAX_FILES {
            return Err(format!("more than {MAX_FILES} USD layers and images under {}", dir.display()));
        }
        let data = if full == path { bytes.to_vec() } else { fs::read(full).map_err(|e| e.to_string())? };
        total = total.saturating_add(data.len());
        if total > MODEL_MAX_BYTES {
            return Err(format!(
                "the USD layers and images under {} are over {} MB",
                dir.display(),
                MODEL_MAX_BYTES / 1024 / 1024
            ));
        }
        files.push(json!({
            "path": rel_slash(dir, full),
            "bytes": BASE64_STANDARD.encode(&data),
        }));
        Ok(())
    })?;
    Ok(json!({
        "name": file_name(path),
        "bytes": BASE64_STANDARD.encode(bytes),
        "files": files,
        "root": rel_slash(dir, path),
    }))
}

fn read_urdf(path: &Path, bytes: &[u8]) -> Result<Value, String> {
    let own = path.parent().ok_or("missing parent directory")?;
    let dir = package_dir_of(own).unwrap_or_else(|| {
        if own.file_name().is_some_and(|n| n.eq_ignore_ascii_case("urdf")) {
            own.parent().unwrap_or(own).to_path_buf()
        } else {
            own.to_path_buf()
        }
    });
    let text = String::from_utf8_lossy(bytes);
    let root_rel = rel_slash(&dir, path);
    let mut files = vec![json!({
        "path": root_rel,
        "bytes": BASE64_STANDARD.encode(bytes),
    })];
    let mut seen = HashSet::from([path.to_path_buf()]);
    let mut total = bytes.len();
    for name in extract_xml_filenames(&text) {
        let Some(full) = mesh_path(&name, own, &dir) else { continue };
        if !is_urdf_side(&ext_lower(&full)) || !seen.insert(full.clone()) {
            continue;
        }
        let Ok(data) = fs::read(&full) else { continue };
        total = total.saturating_add(data.len());
        if total > MODEL_MAX_BYTES {
            return Err(format!(
                "the meshes {} names are over {} MB",
                file_name(path),
                MODEL_MAX_BYTES / 1024 / 1024
            ));
        }
        let key = match full.strip_prefix(&dir) {
            Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
            Err(_) => file_name(&full),
        };
        files.push(json!({
            "path": key,
            "bytes": BASE64_STANDARD.encode(&data),
        }));
    }
    Ok(json!({
        "name": file_name(path),
        "bytes": BASE64_STANDARD.encode(bytes),
        "files": files,
        "root": root_rel,
    }))
}

/// Where a mesh that a URDF names is. A joined path can become a network path, so the
/// result is what gets checked. None leaves the mesh out, as a missing file does.
fn mesh_path(name: &str, own: &Path, dir: &Path) -> Option<PathBuf> {
    let full = if let Some(rest) = strip_prefix_ci(name, "package://") {
        let after_pkg = rest.split_once('/').map_or("", |(_, tail)| tail);
        dir.join(after_pkg)
    } else if let Some(rest) = strip_prefix_ci(name, "file://") {
        PathBuf::from(rest)
    } else {
        own.join(name)
    };
    (!is_network(&full.to_string_lossy())).then_some(full)
}

fn collect_xacro_dir(
    root: &Path,
    base: &Path,
    primary: &Path,
    primary_bytes: &[u8],
    files: &mut Vec<Value>,
    raw_xacros: &mut Vec<String>,
    seen: &mut HashSet<PathBuf>,
    total: &mut usize,
) -> Result<(), String> {
    walk_dir(root, &mut |full, name| {
        let keep = name.eq_ignore_ascii_case("package.xml") || is_xacro_side(&ext_lower(Path::new(name)));
        if !keep || !seen.insert(full.to_path_buf()) {
            return Ok(());
        }
        if files.len() >= MAX_FILES {
            return Err(format!("more than {MAX_FILES} robot files under {}", base.display()));
        }
        let data = if full == primary { primary_bytes.to_vec() } else { fs::read(full).map_err(|e| e.to_string())? };
        *total = total.saturating_add(data.len());
        if *total > MODEL_MAX_BYTES {
            return Err(format!(
                "the robot files under {} are over {} MB",
                base.display(),
                MODEL_MAX_BYTES / 1024 / 1024
            ));
        }
        let rel = rel_slash(base, full);
        if ext_lower(full) == ".xacro" {
            raw_xacros.push(String::from_utf8_lossy(&data).into_owned());
        }
        files.push(json!({
            "path": rel,
            "bytes": BASE64_STANDARD.encode(&data),
        }));
        Ok(())
    })
}

fn read_xacro(path: &Path, bytes: &[u8]) -> Result<Value, String> {
    let own = path.parent().ok_or("missing parent directory")?;
    let pkg = package_dir_of(own).unwrap_or_else(|| own.to_path_buf());
    let base = pkg.parent().unwrap_or(&pkg).to_path_buf();
    let mut files = Vec::new();
    let mut raw_xacros = Vec::new();
    let mut seen = HashSet::new();
    let mut total = 0usize;
    collect_xacro_dir(&pkg, &base, path, bytes, &mut files, &mut raw_xacros, &mut seen, &mut total)?;
    let mut wanted = HashSet::new();
    for text in &raw_xacros {
        for pkg_name in extract_xacro_finds(text) {
            wanted.insert(pkg_name);
        }
    }
    if let Some(own_name) = package_name_of(&pkg) {
        wanted.remove(&own_name);
    }
    if !wanted.is_empty() && let Ok(entries) = fs::read_dir(&base) {
        for entry in entries.flatten() {
            let dir = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || !dir.is_dir() || dir == pkg {
                continue;
            }
            let xml_name = package_name_of(&dir);
            if xml_name.as_deref().is_some_and(|n| wanted.contains(n)) || wanted.contains(&name) {
                collect_xacro_dir(&dir, &base, path, bytes, &mut files, &mut raw_xacros, &mut seen, &mut total)?;
            }
        }
    }
    Ok(json!({
        "name": file_name(path),
        "bytes": BASE64_STANDARD.encode(bytes),
        "files": files,
        "root": rel_slash(&base, path),
    }))
}

fn walk_dir(dir: &Path, visit: &mut impl FnMut(&Path, &str) -> Result<(), String>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let full = entry.path();
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_dir() {
            walk_dir(&full, visit)?;
        } else if kind.is_file() {
            visit(&full, &name)?;
        }
    }
    Ok(())
}

fn package_dir_of(dir: &Path) -> Option<PathBuf> {
    let mut cur = dir;
    for _ in 0..5 {
        if cur.join("package.xml").is_file() {
            return Some(cur.to_path_buf());
        }
        cur = cur.parent()?;
    }
    None
}

fn package_name_of(dir: &Path) -> Option<String> {
    let xml = fs::read_to_string(dir.join("package.xml")).ok()?;
    let start = xml.find("<name>")? + "<name>".len();
    let end = xml[start..].find("</name>")?;
    let name = xml[start..start + end].trim();
    (!name.is_empty()).then(|| name.to_string())
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then(|| &s[prefix.len()..])
}

/// Extract quoted values of XML `filename="..."` / `filename='...'` attributes.
fn extract_xml_filenames(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(pos) = rest.find("filename") {
        rest = &rest[pos + "filename".len()..];
        let trimmed = rest.trim_start();
        let Some(after_eq) = trimmed.strip_prefix('=') else { continue };
        let after_ws = after_eq.trim_start();
        let Some(quote) = after_ws.chars().next().filter(|&c| c == '"' || c == '\'') else { continue };
        let inner = &after_ws[1..];
        if let Some(end) = inner.find(quote) {
            out.push(inner[..end].to_string());
            rest = &inner[end + 1..];
        }
    }
    out
}

/// Extract package names referenced by `$(find <pkg>)` in xacro text.
fn extract_xacro_finds(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(pos) = rest.find("$(find") {
        rest = &rest[pos + "$(find".len()..];
        if !rest.starts_with(char::is_whitespace) {
            continue;
        }
        let trimmed = rest.trim_start();
        if let Some(end) = trimmed.find(')') {
            let pkg = trimmed[..end].trim();
            if !pkg.is_empty() && !pkg.contains(char::is_whitespace) {
                out.push(pkg.to_string());
            }
            rest = &trimmed[end + 1..];
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_glb_urdf_usd_and_xacro_bundles() {
        let root = std::env::temp_dir().join(format!("oip-model-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("pkg/urdf")).unwrap();
        fs::create_dir_all(root.join("pkg/meshes")).unwrap();
        fs::create_dir_all(root.join("dep/meshes")).unwrap();
        fs::create_dir_all(root.join("usd/textures")).unwrap();

        // GLB
        let glb = root.join("part.glb");
        fs::write(&glb, b"glTF").unwrap();
        let r = read_model(glb.to_str().unwrap());
        assert_eq!(r["name"], "part.glb");
        assert_eq!(BASE64_STANDARD.decode(r["bytes"].as_str().unwrap()).unwrap(), b"glTF");

        // Reject unsupported or relative
        assert!(read_model("relative.glb")["error"].is_string());
        let txt = root.join("notes.txt");
        fs::write(&txt, b"hi").unwrap();
        assert!(read_model(txt.to_str().unwrap())["error"].is_string());

        // URDF with package:// mesh
        fs::write(root.join("pkg/package.xml"), "<package><name>my_bot</name></package>").unwrap();
        fs::write(root.join("pkg/meshes/arm.stl"), b"SOLID").unwrap();
        let urdf = root.join("pkg/urdf/bot.urdf");
        fs::write(
            &urdf,
            r#"<robot name="b"><link name="l"><visual><geometry><mesh filename="package://my_bot/meshes/arm.stl"/></geometry></visual></link></robot>"#,
        )
        .unwrap();
        let u = read_model(urdf.to_str().unwrap());
        assert_eq!(u["root"], "urdf/bot.urdf");
        let paths: Vec<_> = u["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
        assert!(paths.contains(&"urdf/bot.urdf") && paths.contains(&"meshes/arm.stl"));

        // Xacro with $(find dep_pkg)
        fs::write(root.join("dep/package.xml"), "<package><name>dep_pkg</name></package>").unwrap();
        fs::write(root.join("dep/meshes/base.stl"), b"BASE").unwrap();
        let xacro = root.join("pkg/urdf/bot.xacro");
        fs::write(&xacro, r#"<robot xmlns:xacro="http://ros.org/wiki/xacro"><xacro:include filename="$(find dep_pkg)/meshes/base.stl"/></robot>"#).unwrap();
        let x = read_model(xacro.to_str().unwrap());
        let xpaths: Vec<_> = x["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
        assert!(xpaths.contains(&"pkg/urdf/bot.xacro") && xpaths.contains(&"dep/meshes/base.stl"));

        // USD sidecar walk
        let usd = root.join("usd/main.usda");
        fs::write(&usd, b"#usda 1.0").unwrap();
        fs::write(root.join("usd/textures/albedo.png"), b"PNG").unwrap();
        let us = read_model(usd.to_str().unwrap());
        let upaths: Vec<_> = us["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
        assert!(upaths.contains(&"main.usda") && upaths.contains(&"textures/albedo.png"));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn network_paths_are_refused_and_local_device_paths_still_open() {
        let root = std::env::temp_dir().join(format!("oip-model-network-{}", std::process::id()));
        fs::create_dir_all(root.join("urdf")).unwrap();
        fs::write(root.join("part.glb"), b"glTF").unwrap();
        fs::write(root.join("near.stl"), b"NEAR").unwrap();
        fs::write(root.join("far.stl"), b"FAR").unwrap();
        let base = root.to_str().unwrap();

        for path in crate::network_path::NETWORK {
            for ext in [".glb", ".urdf"] {
                let error = read_model(&format!("{path}{ext}"))["error"].as_str().unwrap().to_owned();
                assert!(error.contains("is a network or device path"), "{error}");
            }
        }
        // This path opens a local file through the object manager, as a server's path would.
        let global = format!(r"\\?\GLOBALROOT\??\{base}\part.glb");
        assert!(fs::metadata(&global).is_ok());
        assert!(read_model(&global)["error"].is_string());
        for prefix in [r"\\?\", r"\\.\"] {
            assert_eq!(read_model(&format!(r"{prefix}{base}\part.glb"))["name"], "part.glb");
        }

        let (own, dir) = (root.join("urdf"), root.as_path());
        for path in crate::network_path::NETWORK {
            for name in [format!("{path}.stl"), format!("file://{path}.stl"), format!("package://bot/{path}.stl")] {
                // Joined to a folder, `\??\` is a name on the folder's own drive, and one no file can have.
                let local = path.starts_with(r"\??\").then(|| root.join(path));
                let found = mesh_path(&name, &own, dir);
                assert!(found.is_none() || found.is_some_and(|p| local.is_some_and(|l| p.starts_with(l.parent().unwrap()))), "{name}");
            }
        }
        let urdf = root.join("urdf/bot.urdf");
        let far = format!(r"\\?\GLOBALROOT\??\{base}\far.stl");
        assert!(fs::metadata(&far).is_ok());
        fs::write(&urdf, format!(r#"<robot><mesh filename="{far}"/><mesh filename="../near.stl"/></robot>"#)).unwrap();
        for prefix in ["", r"\\.\"] {
            let robot = read_model(&format!("{prefix}{}", urdf.display()));
            let meshes: Vec<_> = robot["files"].as_array().unwrap().iter().skip(1)
                .map(|f| BASE64_STANDARD.decode(f["bytes"].as_str().unwrap()).unwrap()).collect();
            assert_eq!(meshes, [b"NEAR"], "{prefix}");
        }
        let _ = fs::remove_dir_all(&root);
    }
}
