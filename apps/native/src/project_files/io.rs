//! Raw folder transport. The editor owns project validation and three-way merge.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, UNIX_EPOCH},
};
#[cfg(windows)]
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle,
};

const MAX_BYTES: u64 = 512 * 1024 * 1024;
const DIRS: &[&str] = &["plc", "scenes", "parts", "tests", "tutorials", "comments", "assemblies"];
const ROOTS: &[&str] = &["project.json", "scene.json", "program.st"];

pub fn valid_name(name: &str) -> bool {
    let base = name.split('.').next().unwrap().trim_end().to_uppercase();
    !name.is_empty()
        && !name.ends_with([' ', '.'])
        && !name
            .chars()
            .any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
        && !matches!(
            base.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !["COM", "LPT"].iter().any(|p| {
            base.strip_prefix(p)
                .is_some_and(|s| s.chars().count() == 1 && "0123456789¹²³".contains(s))
        })
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Text,
    Binary,
}

fn kind(rel: &str, write: bool) -> Option<Kind> {
    if ROOTS.contains(&rel) || (write && rel == "AGENTS.md") {
        return Some(Kind::Text);
    }
    let segments = rel.split('/').collect::<Vec<_>>();
    if !(2..=4).contains(&segments.len())
        || !DIRS.contains(&segments[0])
        || !segments.iter().all(|s| valid_name(s))
    {
        return None;
    }
    let (name, ext) = segments.last()?.rsplit_once('.')?;
    if matches!(
        segments.as_slice(),
        ["parts", _, "assets", _] | ["plc", "assets", _]
    ) && name.len() == 64
        && name
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && ext
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return Some(Kind::Binary);
    }
    if matches!(segments.as_slice(), ["tutorials", "images", _])
        && matches!(
            ext,
            "png" | "jpg" | "jpeg" | "webp" | "gif" | "mp4" | "webm"
        )
        && (1..=80).contains(&name.len())
        && !name.starts_with(['.', '-'])
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    {
        return Some(Kind::Binary);
    }
    let program = matches!(ext, "st" | "ld" | "sfc" | "fbd");
    let allowed = if write {
        match segments.as_slice() {
            [
                "parts",
                _,
                "behavior.js" | "behavior.oips" | "manifest.json",
            ] => true,
            ["parts", _, "locales", _] => ext == "json",
            ["plc", "module.json"] | ["plc", "devices", _, "controller.json"] => true,
            ["plc", _] | ["plc", "devices", _, _] => program,
            ["tests" | "tutorials" | "comments" | "assemblies", _] => ext == "json",
            ["scenes", _] => program || ext == "json",
            _ => false,
        }
    } else {
        // Include part.js for the authoring tools. It must never be overwritten.
        program || matches!(ext, "json" | "js" | "oips")
    };
    allowed.then_some(Kind::Text)
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

// Keep each containing directory open without FILE_SHARE_DELETE while operating below it.
// A project must not redirect a read or save through a junction or symlink.
#[cfg(windows)]
pub fn directory(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid("Expected an ordinary project directory"));
    }
    Ok(file)
}

#[cfg(unix)]
pub fn directory(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)
        .map_err(|e| {
            if matches!(e.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR)) {
                invalid("Expected an ordinary project directory")
            } else {
                e
            }
        })?;
    if !file.metadata()?.is_dir() {
        return Err(invalid("Expected an ordinary project directory"));
    }
    Ok(file)
}

#[cfg(windows)]
fn read(path: &Path, remaining: &mut u64) -> io::Result<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns the handle and info is writable until the call returns.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.nNumberOfLinks != 1 {
        return Err(invalid("Linked project files are not supported"));
    }
    let mut bytes = vec![];
    file.take(*remaining + 1).read_to_end(&mut bytes)?;
    *remaining = remaining
        .checked_sub(bytes.len() as u64)
        .ok_or_else(|| invalid("Project exceeds 512 MiB"))?;
    Ok(bytes)
}

#[cfg(unix)]
fn read(path: &Path, remaining: &mut u64) -> io::Result<Vec<u8>> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| {
            if e.raw_os_error() == Some(libc::ELOOP) {
                invalid("Linked project files are not supported")
            } else {
                e
            }
        })?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(invalid("Linked project files are not supported"));
    }
    let mut bytes = vec![];
    file.take(*remaining + 1).read_to_end(&mut bytes)?;
    *remaining = remaining
        .checked_sub(bytes.len() as u64)
        .ok_or_else(|| invalid("Project exceeds 512 MiB"))?;
    Ok(bytes)
}

fn is_link_metadata(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(unix)]
    {
        metadata.file_type().is_symlink()
    }
}

pub fn list(root: &Path, signature: bool) -> io::Result<Value> {
    let mut output = Vec::new();
    let mut stamps = Vec::new();
    let mut remaining = MAX_BYTES;
    let _root = directory(root)?;
    let mut visit = |path: &Path, rel: &str| {
        let Some(kind) = kind(rel, false) else {
            return Ok(());
        };
        let metadata = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            result => result?,
        };
        if is_link_metadata(&metadata) {
            return Err(invalid("Linked project files are not supported"));
        }
        if signature {
            let time = metadata
                .modified()?
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            stamps.push(format!("{rel}:{}:{time}", metadata.len()));
        } else {
            let data = read(path, &mut remaining)?;
            let contents = match kind {
                Kind::Binary => json!({"base64": STANDARD.encode(data)}),
                Kind::Text => Value::String(
                    String::from_utf8(data)
                        .map_err(|_| invalid("Invalid UTF-8 in project file"))?,
                ),
            };
            output.push(json!({"path":rel, "contents":contents}));
        }
        Ok(())
    };
    for name in ROOTS {
        visit(&root.join(name), name)?;
    }
    for name in DIRS {
        walk(&root.join(name), name, 1, &mut visit)?;
    }
    if signature {
        stamps.sort_unstable();
        Ok(json!({"signature":stamps.join("\n")}))
    } else {
        Ok(Value::Array(output))
    }
}

fn walk(
    path: &Path,
    rel: &str,
    depth: usize,
    visit: &mut impl FnMut(&Path, &str) -> io::Result<()>,
) -> io::Result<()> {
    let _lock = match directory(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        result => result?,
    };
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let Some(name) = entry
            .file_name()
            .to_str()
            .filter(|s| valid_name(s))
            .map(str::to_owned)
        else {
            continue;
        };
        let rel = format!("{rel}/{name}");
        let ty = entry.file_type()?;
        if ty.is_dir() && depth < 3 {
            walk(&entry.path(), &rel, depth + 1, visit)?;
        } else if ty.is_file() {
            visit(&entry.path(), &rel)?;
        }
    }
    Ok(())
}

// Match hashText and hashBytes in src/core/hash.ts, including JS UTF-16 code units.
fn hash(bytes: &[u8], kind: Kind) -> io::Result<String> {
    let (mut h1, mut h2, mut n) = (0xdeadbeefu32, 0x41c6ce57u32, 0u64);
    let mut feed = |ch: u32| {
        h1 = (h1 ^ ch).wrapping_mul(2654435761);
        h2 = (h2 ^ ch).wrapping_mul(1597334677);
        n += 1;
    };
    let prefix = match kind {
        Kind::Text => {
            for unit in std::str::from_utf8(bytes)
                .map_err(|_| invalid("Invalid UTF-8 in project file"))?
                .encode_utf16()
            {
                feed(unit.into())
            }
            ""
        }
        Kind::Binary => {
            for &byte in bytes {
                feed(byte.into())
            }
            "b"
        }
    };
    let mix = |a: u32, b: u32| {
        (a ^ a >> 16).wrapping_mul(2246822507) ^ (b ^ b >> 13).wrapping_mul(3266489909)
    };
    h1 = mix(h1, h2);
    h2 = mix(h2, h1);
    let mut value = (u64::from(h2 & 0x1fffff) << 32) | u64::from(h1);
    let mut digits = String::new();
    loop {
        digits.push(char::from_digit((value % 36) as u32, 36).unwrap());
        value /= 36;
        if value == 0 {
            break;
        }
    }
    Ok(format!(
        "{prefix}{n}:{}",
        digits.chars().rev().collect::<String>()
    ))
}

fn retry(mut action: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    for delay in [15, 40, 90, 200] {
        match action() {
            Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(Duration::from_millis(delay))
            }
            result => return result,
        }
    }
    action()
}

pub fn replace(path: &Path, data: &[u8]) -> io::Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let temp = path.with_file_name(format!(
        ".oip-{}-{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = File::create_new(&temp)?;
    let result = file.write_all(data);
    drop(file);
    let result = result.and_then(|_| retry(|| fs::rename(&temp, path)));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn apply(root: &Path, rel: &str, op: &Value, written: &HashSet<&str>) -> io::Result<bool> {
    let kind = kind(rel, true).ok_or_else(|| invalid("Invalid project path"))?;
    let expect = op
        .get("expect")
        .filter(|e| e.is_null() || e.is_string())
        .ok_or_else(|| invalid("Missing save guard"))?;
    if let Some(dep) = op.get("afterWrite") {
        if !dep.as_str().is_some_and(|p| written.contains(p)) {
            return Ok(false);
        }
    }
    let contents = match op.get("contents") {
        None => None,
        Some(value) if kind == Kind::Binary => Some(
            STANDARD
                .decode(
                    value["base64"]
                        .as_str()
                        .ok_or_else(|| invalid("Missing binary data"))?,
                )
                .map_err(|_| invalid("Invalid binary data"))?,
        ),
        Some(value) => Some(
            value
                .as_str()
                .ok_or_else(|| invalid("Expected text"))?
                .as_bytes()
                .to_vec(),
        ),
    };
    let mut locks = vec![];
    let mut path = PathBuf::from(root);
    let mut segments = rel.split('/').peekable();
    while let Some(name) = segments.next() {
        path.push(name);
        if segments.peek().is_none() {
            break;
        }
        if contents.is_some() {
            match fs::create_dir(&path) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                result => result?,
            }
        }
        match directory(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Ok(expect == "*" || expect.is_null());
            }
            result => locks.push(result?),
        }
    }
    let current = match read(&path, &mut MAX_BYTES.clone()) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        result => Some(result?),
    };
    if expect != "*" {
        let actual = current
            .as_deref()
            .map(|bytes| hash(bytes, kind))
            .transpose()?;
        if actual.as_deref() != expect.as_str() {
            return Ok(false);
        }
    }
    if let Some(data) = contents {
        replace(&path, &data)?;
    } else if current.is_some() {
        retry(|| fs::remove_file(&path))?;
    }
    Ok(true)
}

pub fn write(root: &Path, ops: &[Value]) -> io::Result<Value> {
    let _root = directory(root)?;
    let mut moved = vec![];
    let mut failed = vec![];
    let mut error = None;
    let mut written = HashSet::new();
    for op in ops {
        let path = op["path"].as_str().unwrap_or_default();
        match apply(root, path, op, &written) {
            Ok(false) => moved.push(path),
            Ok(true) if op.get("contents").is_some() => {
                written.insert(path);
            }
            Ok(true) => (),
            Err(e) => {
                failed.push(path);
                error.get_or_insert_with(|| format!("Cannot write {path}: {e}"));
            }
        }
    }
    Ok(json!({"moved":moved,"failed":failed,"error":error}))
}

#[test]
fn hash_matches_editor_baselines() {
    assert_eq!(hash(b"", Kind::Text).unwrap(), "0:wvjl67o803");
    assert_eq!(
        hash(b"PROGRAM Main\nEND_PROGRAM\n", Kind::Text).unwrap(),
        "25:qs8r3nb1as"
    );
    assert_eq!(
        hash(
            "{\n  \"name\": \"Linie – Nord ✓\"\n}\n".as_bytes(),
            Kind::Text
        )
        .unwrap(),
        "31:1giy78exjsy"
    );
    assert_eq!(
        hash(&[0, 255, 128, 1], Kind::Binary).unwrap(),
        "b4:19uptk7pfoz"
    );
}

#[test]
fn reject_invalid_paths_and_protect_source() {
    for rel in [
        "../scene.json",
        "parts/.. /manifest.json",
        "plc/c:/x.st",
        "/plc/a.st",
        "plc/COM1.st",
        "plc/nul.st",
        "plc/..\\foo.st",
        "plc/a.st:x.st",
        "parts/a/part.js",
        "parts/p/notes.json",
        "parts/p/locales/de.js",
        "parts/p/locales/x/de.json",
        "anything.js",
    ] {
        assert_eq!(kind(rel, true), None, "{rel}");
    }
    assert_eq!(kind("parts/a/part.js", false), Some(Kind::Text));
    assert_eq!(kind("parts/a/locales/zh-CN.json", true), Some(Kind::Text));
    assert_eq!(kind("comments/c1.comment.json", true), Some(Kind::Text));
    assert_eq!(kind("comments/c1.png", true), None);
}
