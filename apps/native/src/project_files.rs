//! Private folder port for the editor. CLI imports remain read-only snapshots.
//! Only a native pick, a new directory or a previously remembered grant can name a root.
mod io;
mod parts;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as os;
#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as os;

use base64::{Engine, prelude::BASE64_STANDARD};
use crate::http::Request;
use crate::network_path::{is_network, same_share};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    env, fs,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(windows)]
pub use os::documents;
pub use os::{downloads, pick};
pub(crate) use io::replace as replace_file;

type Result<T> = std::result::Result<T, String>;

pub struct ProjectFiles {
    state: Mutex<State>,
    picking: AtomicBool,
    window: isize,
}

struct State {
    projects: Option<PathBuf>,
    registry: Option<PathBuf>,
    shelf_config: Option<PathBuf>,
    shelf_root: Option<PathBuf>,
    rows: BTreeMap<String, Value>,
    pending: HashSet<String>,
    pending_paths: VecDeque<String>,
    pending_files: VecDeque<Value>,
    attached: Option<String>,
    watcher: Option<os::Watch>,
}

/// What finding a project takes from the state.
struct Known {
    projects: Option<PathBuf>,
    rows: BTreeMap<String, Value>,
    attached: Option<String>,
}

impl ProjectFiles {
    /// The folder picker belongs to the window.
    pub fn new(bench: Option<&Path>, window: isize) -> Result<Self> {
        // Bench profiles are disposable. A test directory can never supply grants.
        let (registry, projects, shelf_config, shelf_root) = if let Some(bench) = bench {
            (None, Some(bench.join("projects")), None, Some(bench.join("shelf")))
        } else {
            let native_dir = crate::platform::app_data_dir()?.join("Native");
            let registry = native_dir.join("project-folders.json");
            let shelf_config = native_dir.join("shelf.json");
            let projects = env::var_os("OIP_PROJECTS_DIR")
                .filter(|p| !p.is_empty())
                .map(PathBuf::from);
            let shelf_root = env::var_os("OIP_SHELF_DIR")
                .filter(|p| !p.is_empty())
                .map(PathBuf::from);
            (Some(registry), projects, Some(shelf_config), shelf_root)
        };
        Ok(Self {
            state: Mutex::new(State::new(registry, projects, shelf_config, shelf_root)),
            picking: AtomicBool::new(false),
            window,
        })
    }

    pub fn serve(&self, mut request: Request) {
        const MAX_BODY: usize = 768 * 1024 * 1024;
        let Some(bytes) = request.body(MAX_BODY) else {
            return reply(request, Err("Oversized or incomplete project request".into()));
        };
        let Ok(data) = serde_json::from_slice::<Value>(&bytes) else {
            return reply(request, Err("Invalid project request".into()));
        };
        drop(bytes);
        if matches!(
            data["action"].as_str(),
            Some("pickOpen" | "pickSave" | "pickWorkspace" | "shelfPickFolder")
        ) {
            if self.picking.swap(true, Ordering::AcqRel) {
                return reply(request, Err("A folder picker is already open".into()));
            }
            // The dialog must not hold the state lock.
            let window = self.window;
            let picked = std::thread::spawn(move || pick(window).map_err(|e| e.to_string())).join();
            let result = picked.unwrap_or_else(|_| Err("The folder picker failed".into())).and_then(|choice| {
                let Some(path) = choice else { return Ok(Value::Null) };
                let mut state = self.state.lock().unwrap();
                match data["action"].as_str() {
                    Some("pickWorkspace") => Ok(parts::scan_dir(&path, false)),
                    Some("shelfPickFolder") => {
                        let root = canonical(&path)?;
                        state.set_shelf_root(&root)?;
                        Ok(parts::scan_dir(Path::new(&root), true))
                    }
                    Some("pickOpen") => {
                        let root = state.grant(&path)?;
                        state.read(&root)
                    }
                    _ => {
                        let root = state.grant(&path)?;
                        let doc_id = state.by_path(&root);
                        Ok(json!({"root":root, "hasProject":path.join("project.json").is_file(), "docId":doc_id}))
                    }
                }
            });
            self.picking.store(false, Ordering::Release);
            reply(request, result);
        } else {
            let result = self.state.lock().unwrap().call(&data);
            reply(request, result);
        }
    }

    pub fn list_projects(&self) -> Value {
        // the lock is released here, before the folders are read
        let known = self.state.lock().unwrap().known();
        known.list_projects()
    }

    pub fn resolve_project(&self, query: &str) -> Result<(String, String, bool)> {
        // the lock is released here, before the folders are read
        let known = self.state.lock().unwrap().known();
        known.resolve_project(query)
    }

    pub fn grant_root(&self, root: &str) -> Result<String> {
        self.state.lock().unwrap().grant(Path::new(root))
    }

    pub fn newest_project_path(&self) -> Option<String> {
        self.state.lock().unwrap().newest_project_path()
    }

    /// The documents of `old` rows whose folder another project here already has. A row
    /// with edits that never reached the folder is not one: its document is still needed.
    pub fn claimed(&self, old: &[Value]) -> Vec<String> {
        let state = self.state.lock().unwrap();
        old.iter()
            .filter(|row| row["unwritten"] != true && state.taken(row))
            .filter_map(|row| row["docId"].as_str().map(str::to_owned))
            .collect()
    }

    /// Take over the folder rows of the Electron app.
    pub fn adopt(&self, old: &[Value]) -> Result<()> {
        self.state.lock().unwrap().adopt(old)
    }

    /// Keep using the parts shelf of the Electron app, unless one was chosen here.
    pub fn adopt_shelf(&self, chosen: Option<PathBuf>) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if state.shelf_root.is_some() { return Ok(()); }
        let shelf = chosen.or_else(|| Some(state.projects_root().ok()?.join("Parts Shelf")));
        match shelf.filter(|dir| dir.is_dir()).and_then(|dir| canonical(&dir).ok()) {
            Some(root) => state.set_shelf_root(&root),
            None => Ok(()),
        }
    }

    /// Queue a project folder or `.oip` / `.oippart` file from the command line or a second launch.
    pub fn queue_open(&self, path: &Path) -> bool {
        self.state.lock().unwrap().queue_open(path)
    }
}

fn reply(request: Request, result: Result<Value>) {
    let body = match result {
        Ok(value) => value,
        Err(error) => json!({"error":error}),
    };
    request.respond(200, &[
        ("Content-Type", "application/json; charset=utf-8"),
        ("Cache-Control", "no-store"),
        ("Cross-Origin-Resource-Policy", "same-origin"),
    ], &serde_json::to_vec(&body).unwrap());
}

fn canonical(path: &Path) -> Result<String> {
    let canonical = fs::canonicalize(path).map_err(|e| e.to_string())?;
    let raw = canonical
        .to_str()
        .ok_or("Unsupported project folder name")?;
    Ok(if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        raw.strip_prefix(r"\\?\").unwrap_or(raw).to_owned()
    })
}

fn same_path(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn projects_root(projects: Option<&Path>) -> Result<PathBuf> {
    if let Some(projects) = projects {
        Ok(projects.to_owned())
    } else {
        Ok(os::documents()
            .map_err(|e| e.to_string())?
            .join("Open Industry Project"))
    }
}

fn by_path<'a>(rows: &'a BTreeMap<String, Value>, root: &str) -> Option<&'a str> {
    rows.iter()
        .find_map(|(id, row)| (row["path"] == root).then_some(id.as_str()))
}

impl Known {
    fn project_name(dir: &Path) -> String {
        fs::read_to_string(dir.join("project.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["name"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
            .unwrap_or_else(|| {
                dir.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default()
            })
    }

    fn list_projects(&self) -> Value {
        let mut rows: Vec<_> = self
            .rows
            .values()
            .filter(|row| row["path"].is_string())
            .collect();
        rows.sort_by_key(|row| std::cmp::Reverse(row["openedAt"].as_u64().unwrap_or_default()));
        let mut out: Vec<(String, String, Option<u64>)> = Vec::new();
        for row in rows {
            let Some(path) = row["path"].as_str() else { continue };
            if !Path::new(path).join("project.json").is_file() {
                continue;
            }
            let name = row["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| Self::project_name(Path::new(path)));
            out.push((name, path.to_owned(), row["openedAt"].as_u64()));
        }
        let folder = projects_root(self.projects.as_deref()).ok();
        let canonical_root = folder.as_deref().and_then(|p| canonical(p).ok());
        if let Some(root_str) = &canonical_root
            && let Ok(entries) = fs::read_dir(root_str)
        {
            for entry in entries.flatten() {
                let dir = entry.path();
                if !dir.is_dir() || !dir.join("project.json").is_file() {
                    continue;
                }
                let Ok(dir_str) = canonical(&dir) else { continue };
                if out.iter().any(|(_, p, _)| same_path(p, &dir_str)) {
                    continue;
                }
                out.push((Self::project_name(&dir), dir_str, None));
            }
        }
        let current = self.attached.as_deref();
        let list: Vec<Value> = out
            .into_iter()
            .map(|(name, path, opened)| {
                let open = current.is_some_and(|c| same_path(&path, c));
                json!({
                    "name": name,
                    "path": path,
                    "openedAt": opened,
                    "open": open,
                })
            })
            .collect();
        json!({
            "projects": list,
            "projectsFolder": canonical_root.or_else(|| folder.map(|p| p.to_string_lossy().into_owned())),
        })
    }

    fn resolve_project(&self, query: &str) -> Result<(String, String, bool)> {
        let trimmed = query.trim();
        let opens_unasked = |root: &str| {
            if by_path(&self.rows, root).is_some() {
                return true;
            }
            let Ok(base) = projects_root(self.projects.as_deref()).and_then(|p| canonical(&p)) else {
                return false;
            };
            Path::new(root)
                .parent()
                .and_then(|p| canonical(p).ok())
                .is_some_and(|parent| same_path(&parent, &base))
        };
        // A network path is only compared with folders the user opened before. Opening
        // another one would offer that computer the user's Windows login.
        let recent = |path: &str| {
            self.rows.values().filter_map(|row| row["path"].as_str()).find(|known| same_share(known, path))
        };
        let refused = || {
            format!("{trimmed} is a network or device path. An agent can open a network folder only if it is in the user's recent projects, so ask the user to open it first")
        };
        let given = if is_network(trimmed) { recent(trimmed).ok_or_else(refused)? } else { trimmed };
        if Path::new(given).is_absolute() {
            let root = canonical(Path::new(given))?;
            // A mapped drive shows its server only here.
            if is_network(&root) && recent(&root).is_none() {
                return Err(refused());
            }
            if !Path::new(&root).join("project.json").is_file() {
                return Err(format!("{trimmed} is not a project folder (it has no project.json)"));
            }
            let name = Self::project_name(Path::new(&root));
            return Ok((root.clone(), name, opens_unasked(&root)));
        }
        let want = trimmed.to_ascii_lowercase();
        let listed = self.list_projects();
        let hits: Vec<_> = listed["projects"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| p["name"].as_str().is_some_and(|n| n.to_ascii_lowercase() == want))
            .collect();
        match hits.as_slice() {
            [only] => {
                let root = only["path"].as_str().unwrap_or("").to_owned();
                let name = only["name"].as_str().unwrap_or("").to_owned();
                if is_network(&root) && recent(&root).is_none() {
                    return Err(refused());
                }
                Ok((root.clone(), name, opens_unasked(&root)))
            }
            [] => Err(format!("no project named '{trimmed}' (list_projects lists them; a folder elsewhere is given by its absolute path)")),
            many => {
                let paths: Vec<_> = many.iter().filter_map(|p| p["path"].as_str()).collect();
                Err(format!("{} projects are named '{trimmed}'; give one by path:\n{}", many.len(), paths.join("\n")))
            }
        }
    }
}

impl State {
    fn new(
        registry: Option<PathBuf>,
        projects: Option<PathBuf>,
        shelf_config: Option<PathBuf>,
        shelf_override: Option<PathBuf>,
    ) -> Self {
        let rows = registry
            .as_ref()
            .and_then(|p| fs::read(p).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let shelf_root = shelf_override.or_else(|| {
            shelf_config
                .as_ref()
                .and_then(|p| fs::read(p).ok())
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| v["root"].as_str().filter(|s| !s.is_empty()).map(PathBuf::from))
        });
        Self {
            projects,
            registry,
            shelf_config,
            shelf_root,
            rows,
            pending: HashSet::new(),
            pending_paths: VecDeque::new(),
            pending_files: VecDeque::new(),
            attached: None,
            watcher: None,
        }
    }

    /// A copy to look for projects with. The folders it names can be on a drive that is
    /// slow or offline, and looking there must not keep the state lock from other work.
    fn known(&self) -> Known {
        Known { projects: self.projects.clone(), rows: self.rows.clone(), attached: self.attached.clone() }
    }

    fn shelf_dir(&self) -> Result<PathBuf> {
        if let Some(root) = &self.shelf_root {
            Ok(root.clone())
        } else {
            Ok(self.projects_root()?.join("Parts"))
        }
    }

    fn set_shelf_root(&mut self, root: &str) -> Result<()> {
        self.shelf_root = Some(PathBuf::from(root));
        if let Some(config) = &self.shelf_config {
            if let Some(parent) = config.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let payload = serde_json::to_vec(&json!({"root": root})).unwrap();
            io::replace(config, &payload).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// True if `dir` is inside a granted project folder or the shelf root.
    fn allowed_part_dir(&self, dir: &str) -> Result<PathBuf> {
        let target = canonical(Path::new(dir))?;
        let target_path = Path::new(&target);
        let under = |base: &str| {
            let base_l = base.to_ascii_lowercase();
            let target_l = target.to_ascii_lowercase();
            target_l == base_l
                || target_l
                    .strip_prefix(&base_l)
                    .is_some_and(|rest| rest.starts_with('\\') || rest.starts_with('/'))
        };
        if self.pending.iter().any(|p| under(p))
            || self.rows.values().filter_map(|r| r["path"].as_str()).any(under)
            || self.attached.as_deref().is_some_and(under)
            || self
                .shelf_dir()
                .ok()
                .and_then(|s| canonical(&s).ok())
                .as_deref()
                .is_some_and(under)
        {
            Ok(target_path.to_path_buf())
        } else {
            Err("Part folder access has not been granted".into())
        }
    }

    fn queue_open(&mut self, path: &Path) -> bool {
        const MAX_FILE: u64 = 200 * 1024 * 1024;
        if path.is_dir() && path.join("project.json").is_file() {
            if let Ok(root) = self.grant(path) {
                self.pending_paths.push_back(root);
                return true;
            }
            return false;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let kind = match ext.as_str() {
            "oip" => "project",
            "oippart" => "part",
            _ => return false,
        };
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| format!("file.{ext}"));
        let entry = match fs::metadata(path) {
            Ok(meta) if meta.is_file() && meta.len() <= MAX_FILE => match fs::read(path) {
                Ok(bytes) => json!({
                    "name": name,
                    "kind": kind,
                    "bytes": BASE64_STANDARD.encode(bytes),
                }),
                Err(e) => json!({"error": format!("Could not read \"{name}\": {e}")}),
            },
            Ok(meta) if meta.is_file() => {
                json!({"error": format!("\"{name}\" is larger than {} MB.", MAX_FILE / 1024 / 1024)})
            }
            Ok(_) => json!({"error": format!("\"{name}\" is not a file.")}),
            Err(e) => json!({"error": format!("Could not open \"{name}\": {e}")}),
        };
        self.pending_files.push_back(entry);
        true
    }

    fn projects_root(&self) -> Result<PathBuf> {
        projects_root(self.projects.as_deref())
    }

    fn newest_project_path(&self) -> Option<String> {
        self.rows
            .values()
            .filter(|row| row["path"].is_string())
            .max_by_key(|row| row["openedAt"].as_u64().unwrap_or_default())
            .and_then(|row| row["path"].as_str())
            .map(str::to_owned)
    }

    fn by_path(&self, root: &str) -> Option<&str> {
        by_path(&self.rows, root)
    }

    fn grant(&mut self, path: &Path) -> Result<String> {
        let root = canonical(path)?;
        let _directory = io::directory(Path::new(&root)).map_err(|e| e.to_string())?;
        if self.by_path(&root).is_none() {
            self.pending.insert(root.clone());
        }
        Ok(root)
    }

    fn check(&self, root: &str) -> Result<()> {
        if !self.pending.contains(root) && self.by_path(root).is_none() {
            return Err("Project folder access has not been granted".into());
        }
        if canonical(Path::new(root))? != root {
            return Err("Project folder location changed. Pick it again.".into());
        }
        Ok(())
    }

    fn create(&mut self, name: &str, beside: Option<&str>) -> Result<Value> {
        let base = if let Some(path) = beside {
            self.check(path)?;
            Path::new(path)
                .parent()
                .ok_or("Cannot create a project beside this folder")?
                .to_owned()
        } else if let Some(projects) = &self.projects {
            projects.clone()
        } else {
            os::documents()
                .map_err(|e| e.to_string())?
                .join("Open Industry Project")
        };
        fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        let _lock = io::directory(&base).map_err(|e| e.to_string())?;
        let clean: String = name
            .chars()
            .take(80)
            .map(|c| {
                if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        let name = clean.trim().trim_end_matches(['.', ' ']);
        let name = if io::valid_name(name) {
            name
        } else {
            "Project"
        };
        for i in 1..=10000 {
            let path = base.join(if i == 1 {
                name.to_owned()
            } else {
                format!("{name} ({i})")
            });
            match fs::create_dir(&path) {
                Ok(()) => {
                    let _new = io::directory(&path).map_err(|e| e.to_string())?;
                    return Ok(json!({"root":self.grant(&path)?}));
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(e.to_string()),
            }
        }
        Err("Choose another project name".into())
    }

    /// Does another project have the folder of this row?
    fn taken(&self, row: &Value) -> bool {
        let Some(path) = row["path"].as_str() else { return false };
        let path = canonical(Path::new(path)).unwrap_or_else(|_| path.to_owned());
        self.rows.iter().any(|(id, other)| {
            row["docId"] != id.as_str() && other["path"].as_str().is_some_and(|p| same_path(p, &path))
        })
    }

    fn adopt(&mut self, old: &[Value]) -> Result<()> {
        let mut rows = self.rows.clone();
        for row in old {
            let Some(id) = row["docId"].as_str().filter(|id| !id.is_empty() && !rows.contains_key(*id)) else { continue };
            let mut row = row.clone();
            if self.taken(&row) {
                if row["unwritten"] != true { continue; }
                row = json!({"docId":id,"detached":true,"name":row["name"]});
            } else if let Some(path) = row["path"].as_str() && let Ok(root) = canonical(Path::new(path)) {
                row["path"] = json!(root);
            }
            rows.insert(id.to_owned(), row);
        }
        self.store(rows)
    }

    fn store(&mut self, rows: BTreeMap<String, Value>) -> Result<()> {
        if let Some(path) = &self.registry {
            fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
            io::replace(path, &serde_json::to_vec(&rows).unwrap()).map_err(|e| e.to_string())?;
        }
        self.rows = rows;
        Ok(())
    }

    fn record(&mut self, action: &str, id: &str, patch: &Value) -> Result<Value> {
        if id.is_empty() {
            return Ok(Value::Null);
        }
        let mut rows = self.rows.clone();
        let mut row = rows.remove(id).unwrap_or_else(|| json!({"docId":id}));
        match action {
            "remember" => {
                if let Some(path) = patch.get("path") {
                    let root = path.as_str().ok_or("Invalid project path")?;
                    self.check(root)?;
                    if let Some(other) = self.by_path(root) {
                        rows.remove(other);
                    }
                    row.as_object_mut().unwrap().remove("detached");
                }
                for key in [
                    "path",
                    "name",
                    "signature",
                    "baseline",
                    "trustDisk",
                    "unwritten",
                ] {
                    if let Some(value) = patch.get(key) {
                        row[key] = value.clone();
                    }
                }
                if patch["touch"] == true {
                    row["openedAt"] = json!(
                        SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis()
                    );
                }
                rows.insert(id.into(), row);
            }
            "detach" => {
                rows.insert(
                    id.into(),
                    json!({"docId":id,"detached":true,"name":row["name"]}),
                );
            }
            "forget" => (),
            _ => return Err("Unknown folder record action".into()),
        }
        self.store(rows)?;
        if let Some(root) = patch["path"].as_str() {
            self.pending.remove(root);
        }
        if self
            .watcher
            .as_ref()
            .is_some_and(|w| self.by_path(&w.root).is_none() && !self.pending.contains(&w.root))
        {
            self.watcher = None;
        }
        Ok(Value::Null)
    }

    fn read(&self, root: &str) -> Result<Value> {
        let files = io::list(Path::new(root), false).map_err(|e| e.to_string())?;
        let mut result = json!({"root":root,"docId":self.by_path(root)});
        result["files"] = files;
        Ok(result)
    }

    fn call(&mut self, data: &Value) -> Result<Value> {
        let field = |key: &str| data[key].as_str().ok_or_else(|| format!("Missing {key}"));
        let action = field("action")?;
        match action {
            "create" => return self.create(field("name")?, data["beside"].as_str()),
            "recall" => return Ok(self.rows.get(field("docId")?).cloned().unwrap_or_default()),
            "folders" => {
                let mut rows = self
                    .rows
                    .values()
                    .filter(|row| row["path"].is_string())
                    .collect::<Vec<_>>();
                rows.sort_by_key(|row| {
                    std::cmp::Reverse(row["openedAt"].as_u64().unwrap_or_default())
                });
                return Ok(json!(rows));
            }
            "remember" | "detach" | "forget" => {
                return self.record(action, field("docId")?, &data["patch"]);
            }
            "attach" => {
                self.attached = data["root"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|s| canonical(Path::new(s)).unwrap_or_else(|_| s.to_owned()));
                return Ok(Value::Null);
            }
            "takePendingOpen" => {
                return Ok(self
                    .pending_paths
                    .pop_front()
                    .map(Value::String)
                    .unwrap_or(Value::Null));
            }
            "takePendingFile" => {
                return Ok(self.pending_files.pop_front().unwrap_or(Value::Null));
            }
            "legacyParts" => {
                return Ok(json!({"root": "", "names": []}));
            }
            "openScript" => {
                let dir = self.allowed_part_dir(field("dir")?)?;
                parts::open_script(&dir)?;
                return Ok(Value::String(String::new()));
            }
            "revealPart" => {
                let dir = self.allowed_part_dir(field("dir")?)?;
                parts::reveal_part(&dir)?;
                return Ok(Value::String(String::new()));
            }
            "shelfList" => {
                let dir = self.shelf_dir()?;
                return Ok(parts::scan_dir(&dir, true));
            }
            "shelfSignature" => {
                let dir = self.shelf_dir()?;
                return Ok(Value::String(parts::signature(&dir)));
            }
            "shelfWrite" => {
                let dir = self.shelf_dir()?;
                parts::write_shelf(
                    &dir,
                    field("id")?,
                    field("manifestJson")?,
                    field("behaviorSource")?,
                    data["thumbnail"].as_str(),
                )?;
                return Ok(Value::String(String::new()));
            }
            "shelfReveal" => {
                let dir = self.shelf_dir()?;
                fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                crate::platform::reveal_path(&dir, false)?;
                return Ok(Value::String(String::new()));
            }
            _ => (),
        }
        let root = field("root")?;
        if let Err(error) = self.check(root) {
            // The folder that is here next may be another one, and needs a new watch.
            self.watcher.take_if(|watch| watch.root == root);
            return Err(error);
        }
        let path = Path::new(root);
        match action {
            "read" => self.read(root),
            "signature" => io::list(path, true).map_err(|e| e.to_string()),
            "write" => io::write(path, data["ops"].as_array().ok_or("Invalid write batch")?)
                .map_err(|e| e.to_string()),
            "changed" => {
                if self.watcher.as_ref().is_none_or(|w| w.root != root || w.ended()) {
                    self.watcher = Some(os::Watch::new(root).map_err(|e| e.to_string())?);
                }
                let changed = self
                    .watcher
                    .as_mut()
                    .unwrap()
                    .changed()
                    .map_err(|e| e.to_string())?;
                Ok(Value::Bool(changed))
            }
            "unwatch" => {
                if self.watcher.as_ref().is_some_and(|w| w.root == root) {
                    self.watcher = None;
                }
                Ok(Value::Null)
            }
            "reveal" => {
                crate::platform::reveal_path(path, false)?;
                Ok(Value::Null)
            }
            _ => Err("Unknown folder command".into()),
        }
    }
}

#[cfg(test)]
mod tests;
