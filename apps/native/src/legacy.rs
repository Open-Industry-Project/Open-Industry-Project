//! Brings over the projects and settings of the Electron desktop app, once.
//!
//! That app kept them in its Chromium profile under the origin `oip://app`. A copy of
//! that profile is opened in a hidden page on the same origin (chromium/legacy.rs), so
//! Chromium itself decodes the databases. The page sends each record here, and the
//! editor collects them before it boots (src/editor/desktop/legacyImport.ts). The old
//! profile is only read.
use crate::http::Request;
use crate::project_files::ProjectFiles;
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

type Result<T> = std::result::Result<T, String>;

const DATABASE: &str = "oip_app_0.indexeddb.leveldb";
/// The folder of the copy. Chromium takes only direct children of its root as profiles.
const COPY: &str = "LegacyImport";
/// A profile that cannot be read must not delay every start.
const ATTEMPTS: u64 = 3;

#[derive(Default)]
struct State {
    phase: Phase,
    items: Vec<Value>,
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Reading,
    Ready,
    Failed(String),
}

pub struct Legacy {
    source: Option<PathBuf>,
    marker: PathBuf,
    profile: PathBuf,
    records: PathBuf,
    state: Arc<Mutex<State>>,
    files: Arc<ProjectFiles>,
}

/// Where Electron kept the profile of the installed app.
fn installed() -> Option<PathBuf> {
    let var = |name: &str| env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    let base = if cfg!(windows) {
        var("APPDATA")?
    } else if cfg!(target_os = "macos") {
        var("HOME")?.join("Library/Application Support")
    } else {
        var("XDG_CONFIG_HOME").or_else(|| Some(var("HOME")?.join(".config")))?
    };
    Some(base.join("Open Industry Project"))
}

fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy(&entry.path(), &target)?;
        } else if entry.file_name() != "LOCK" {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Is the old app running? A copy of a database in use can be torn.
fn in_use(source: &Path) -> bool {
    #[cfg(windows)]
    {
        // Chromium keeps `lockfile` while it runs, and locks a range of LevelDB's LOCK, which still opens.
        // It closes an idle IndexedDB after seconds, and Local Storage only when it ends.
        source.join("lockfile").exists()
            || [source.join("Local Storage/leveldb/LOCK"), source.join("IndexedDB").join(DATABASE).join("LOCK")]
                .into_iter()
                .filter(|lock| lock.exists())
                .any(|lock| fs::OpenOptions::new().read(true).write(true).open(lock).is_ok_and(|f| f.try_lock().is_err()))
    }
    #[cfg(unix)]
    {
        // Chromium's link names its host and process. One left by a crash names a process that ended.
        fs::read_link(source.join("SingletonLock")).ok()
            .and_then(|link| link.to_str()?.rsplit('-').next()?.parse::<u32>().ok())
            .is_some_and(|pid| std::process::Command::new("ps").args(["-p", &pid.to_string()])
                .stdout(std::process::Stdio::null()).status().is_ok_and(|s| s.success()))
    }
}

/// Drop the copy an earlier start left. Chromium keeps it open until the program ends.
pub fn clean(profile: &Path) {
    let _ = fs::remove_dir_all(profile.join(COPY));
}

impl Legacy {
    pub fn new(bench: Option<&Path>, profile: PathBuf, files: Arc<ProjectFiles>) -> Result<Self> {
        let (source, dir) = match bench {
            // A test names its own profile and never meets the person's.
            Some(dir) => (env::var_os("OIP_LEGACY_PROFILE").map(PathBuf::from), dir.to_owned()),
            None => (installed(), crate::platform::app_data_dir()?.join("Native")),
        };
        Ok(Self {
            source,
            marker: dir.join("legacy-import.json"),
            records: dir.join("legacy-import"),
            profile,
            state: Arc::default(),
            files,
        })
    }

    pub fn serve(&self, mut request: Request) {
        let Some(data) = request.body(64 * 1024).and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
            return crate::host::reject(request, 400, "Invalid import request");
        };
        if data["action"] == "item" {
            let Some(bytes) = data["n"].as_u64().and_then(|n| fs::read(self.records.join(n.to_string())).ok()) else {
                return crate::host::reject(request, 404, "Unknown record");
            };
            request.respond(200, &[("Content-Type", "application/octet-stream"), ("Cache-Control", "no-store")], &bytes);
            return;
        }
        let answer = match data["action"].as_str() {
            Some("begin") => self.begin(),
            Some("status") => Ok(self.status()),
            Some("finish") => self.finish(),
            _ => Err("Unknown import command".into()),
        };
        let body = answer.unwrap_or_else(|error| json!({"phase": "failed", "error": error}));
        request.respond(200, &[("Content-Type", "application/json"), ("Cache-Control", "no-store")], body.to_string().as_bytes());
    }

    fn marked(&self) -> Value {
        fs::read(&self.marker).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn mark(&self, value: Value) -> Result<()> {
        fs::create_dir_all(self.marker.parent().unwrap()).map_err(|e| e.to_string())?;
        crate::project_files::replace_file(&self.marker, value.to_string().as_bytes()).map_err(|e| e.to_string())
    }

    fn begin(&self) -> Result<Value> {
        let none = Ok(json!({"phase": "none"}));
        let Some(source) = self.source.as_ref().filter(|s| s.join("IndexedDB").join(DATABASE).is_dir()) else { return none };
        // The page can load again while the copy is being read.
        if !matches!(self.state.lock().unwrap().phase, Phase::Idle) { return Ok(self.status()); }
        let marked = self.marked();
        let attempts = marked["attempts"].as_u64().unwrap_or_default();
        if marked["done"] == true || attempts >= ATTEMPTS { return none; }
        if in_use(source) { return Ok(json!({"phase": "inUse"})); }
        self.mark(json!({"attempts": attempts + 1}))?;

        let cache = self.profile.join(COPY);
        clean(&self.profile);
        let _ = fs::remove_dir_all(&self.records);
        fs::create_dir_all(&self.records).map_err(|e| e.to_string())?;
        for name in ["IndexedDB/oip_app_0.indexeddb.leveldb", "IndexedDB/oip_app_0.indexeddb.blob", "Local Storage"] {
            let from = source.join(name);
            if from.is_dir() {
                copy(&from, &cache.join(name)).map_err(|e| format!("Cannot copy {}: {e}", from.display()))?;
            }
        }
        self.state.lock().unwrap().phase = Phase::Reading;
        let (state, records) = (Arc::clone(&self.state), self.records.clone());
        let started = crate::chromium::read_legacy(&cache, Arc::new(move |kind, id, body| receive(&state, &records, kind, id, body)));
        if let Err(error) = started {
            self.state.lock().unwrap().phase = Phase::Failed(error);
        }
        Ok(self.status())
    }

    fn status(&self) -> Value {
        let state = self.state.lock().unwrap();
        match &state.phase {
            Phase::Idle => json!({"phase": "none"}),
            Phase::Reading => json!({"phase": "reading", "count": state.items.len()}),
            Phase::Failed(error) => json!({"phase": "failed", "error": error}),
            Phase::Ready => json!({"phase": "ready", "items": state.items, "claimed": self.files.claimed(&self.folders())}),
        }
    }

    /// The rows of the old folder registry.
    fn folders(&self) -> Vec<Value> {
        self.source.as_ref()
            .and_then(|s| fs::read(s.join("project-folders.json")).ok())
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| v["folders"].as_array().cloned())
            .unwrap_or_default()
    }

    /// The editor has stored every record. The folder paths come from the old app's
    /// own file and never from the page, since a row is what grants a folder.
    fn finish(&self) -> Result<Value> {
        if !matches!(self.state.lock().unwrap().phase, Phase::Ready) { return Err("Nothing was read".into()); }
        self.files.adopt(&self.folders())?;
        let shelf = self.source.as_ref()
            .and_then(|s| fs::read(s.join("parts-shelf.json")).ok())
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| v["path"].as_str().filter(|p| !p.is_empty()).map(PathBuf::from));
        self.files.adopt_shelf(shelf)?;
        self.mark(json!({"done": true}))?;
        *self.state.lock().unwrap() = State::default();
        let _ = fs::remove_dir_all(&self.records);
        Ok(json!({"phase": "done"}))
    }
}

/// One record from the hidden page. False tells the page to stop.
fn receive(state: &Mutex<State>, records: &Path, kind: &str, id: &str, body: &[u8]) -> bool {
    let mut state = state.lock().unwrap();
    if !matches!(state.phase, Phase::Reading) { return false; }
    match kind {
        "done" => state.phase = Phase::Ready,
        "fail" => state.phase = Phase::Failed(String::from_utf8_lossy(body).into_owned()),
        "local" | "row" | "asset" | "lost" => {
            let n = state.items.len();
            if let Err(error) = fs::write(records.join(n.to_string()), body) {
                state.phase = Phase::Failed(format!("Cannot store a record: {error}"));
                return false;
            }
            state.items.push(json!({"n": n, "kind": kind, "id": id}));
        }
        _ => return false,
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_arrive_in_order_until_the_page_is_done() {
        let dir = env::temp_dir().join(format!("oip-legacy-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let state = Mutex::new(State::default());
        assert!(!receive(&state, &dir, "row", "a", b"early"));
        state.lock().unwrap().phase = Phase::Reading;
        assert!(receive(&state, &dir, "row", "doc-a", b"one"));
        assert!(receive(&state, &dir, "asset", "ff", &[0, 255]));
        assert!(!receive(&state, &dir, "other", "", b""));
        assert!(receive(&state, &dir, "done", "", b""));
        assert!(!receive(&state, &dir, "row", "doc-b", b"late"));
        let state = state.into_inner().unwrap();
        assert!(matches!(state.phase, Phase::Ready));
        assert_eq!(state.items, [json!({"n":0,"kind":"row","id":"doc-a"}), json!({"n":1,"kind":"asset","id":"ff"})]);
        assert_eq!(fs::read(dir.join("1")).unwrap(), [0, 255]);
        fs::remove_dir_all(dir).unwrap();
    }
}
