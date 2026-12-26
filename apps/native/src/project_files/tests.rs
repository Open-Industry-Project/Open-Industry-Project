use super::*;
use std::time::Duration;

struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let dir = env::temp_dir().join(format!(
            "oip-folders-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn state(&self) -> State {
        State::new(
            Some(self.0.join("profile/folders.json")),
            Some(self.0.join("projects")),
            Some(self.0.join("profile/shelf.json")),
            None,
        )
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn grants_survive_restart_and_are_revoked_on_unlink() {
    let sandbox = Sandbox::new();
    let mut state = sandbox.state();
    let base = &sandbox.0;
    for action in ["read", "write", "changed", "signature", "reveal"] {
        assert!(state.call(&json!({"action":action,"root":base})).is_err());
    }
    assert!(
        state
            .call(&json!({"action":"remember", "docId":"a", "patch":{"path":base}}))
            .is_err()
    );
    assert!(
        state
            .call(&json!({"action":"create", "name":"x","beside":base}))
            .is_err()
    );
    let root = state
        .call(&json!({"action":"create","name":"../../line"}))
        .unwrap()["root"]
        .clone();
    assert_eq!(
        Path::new(root.as_str().unwrap()).parent().unwrap(),
        Path::new(&canonical(&base.join("projects")).unwrap())
    );
    state
        .call(&json!({"action":"remember","docId":"a","patch":{"path":root,"touch":true}}))
        .unwrap();
    let mut reopened = sandbox.state();
    assert_eq!(
        reopened
            .call(&json!({"action":"read","root":root}))
            .unwrap()["docId"],
        "a"
    );
    reopened
        .call(&json!({"action":"remember","docId":"b","patch":{"path":root}}))
        .unwrap();
    assert!(
        reopened
            .call(&json!({"action":"recall","docId":"a"}))
            .unwrap()
            .is_null()
    );
    reopened
        .call(&json!({"action":"detach","docId":"b"}))
        .unwrap();
    assert!(
        reopened
            .call(&json!({"action":"read","root":root}))
            .is_err()
    );
    assert!(
        sandbox
            .state()
            .call(&json!({"action":"read","root":root}))
            .is_err()
    );
}

#[test]
fn guards_skip_external_changes_and_keep_the_old_script_if_replacement_fails() {
    let sandbox = Sandbox::new();
    let mut state = sandbox.state();
    let root = state.grant(&sandbox.0).unwrap();
    let script = "parts/p/behavior.js";
    let replacement = "parts/p/behavior.oips";
    let asset = format!("parts/p/assets/{}.glb", "a".repeat(64));
    let outcome = state
        .call(&json!({"action":"write","root":root,"ops":[
            {"path":script,"contents":"a","expect":null},
            {"path":asset,"contents":{"base64":"AP+AAQ=="},"expect":null}
        ]}))
        .unwrap();
    assert_eq!(outcome, json!({"error":null,"failed":[],"moved":[]}));
    let read = state.call(&json!({"action":"read","root":root})).unwrap();
    let files = read["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert!(
        files
            .iter()
            .any(|f| f["path"] == asset && f["contents"]["base64"] == "AP+AAQ==")
    );
    let outcome = state
        .call(&json!({"action":"write","root":root,"ops":[
            {"path":script,"contents":"stale","expect":"0:wvjl67o803"},
            {"path":replacement,"contents":42,"expect":null},
            {"path":script,"expect":"1:262p94epp1d","afterWrite":replacement},
            {"path":asset,"expect":"b4:19uptk7pfoz"}
        ]}))
        .unwrap();
    assert_eq!(outcome["moved"], json!([script, script]));
    assert_eq!(outcome["failed"], json!([replacement]));
    assert_eq!(fs::read_to_string(sandbox.0.join(script)).unwrap(), "a");
    assert!(!sandbox.0.join(asset).exists());
    let outcome = state
        .call(&json!({"action":"write","root":root,"ops":[
            {"path":replacement,"contents":"a","expect":null},
            {"path":script,"expect":"1:262p94epp1d","afterWrite":replacement}
        ]}))
        .unwrap();
    assert_eq!(outcome, json!({"error":null,"failed":[],"moved":[]}));
    assert!(!sandbox.0.join(script).exists());
}

#[test]
fn a_watch_outlives_the_thread_that_began_it() {
    let sandbox = Sandbox::new();
    let root = sandbox.0.to_str().unwrap().to_owned();
    let watch = std::thread::spawn(move || os::Watch::new(&root).unwrap()).join().unwrap();
    let soon = || {
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_millis(500) {
            if watch.changed().unwrap() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        false
    };
    assert!(!soon());
    for name in ["a", "b"] {
        fs::write(sandbox.0.join(name), "").unwrap();
        assert!(soon());
        std::thread::sleep(Duration::from_millis(300));
        watch.changed().unwrap();
        assert!(!soon());
    }
    assert!(os::Watch::new(sandbox.0.join("none").to_str().unwrap()).is_err());
}

#[test]
fn a_folder_that_comes_back_is_watched_again() {
    fn until(what: impl Fn() -> bool) {
        let start = std::time::Instant::now();
        while !what() {
            assert!(start.elapsed() < Duration::from_secs(2));
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    let sandbox = Sandbox::new();
    let mut state = sandbox.state();
    let folder = sandbox.0.join("line");
    fs::create_dir(&folder).unwrap();
    let check = json!({"action":"changed","root":state.grant(&folder).unwrap()});
    assert_eq!(state.call(&check).unwrap(), false);

    fs::remove_dir(&folder).unwrap();
    until(|| state.watcher.as_ref().unwrap().ended());
    fs::create_dir(&folder).unwrap();
    assert_eq!(state.call(&check).unwrap(), false);

    fs::rename(&folder, sandbox.0.join("other")).unwrap();
    assert!(state.call(&check).is_err());
    fs::create_dir(&folder).unwrap();
    assert_eq!(state.call(&check).unwrap(), false);
    fs::write(folder.join("a"), "").unwrap();
    until(|| state.watcher.as_ref().unwrap().changed().unwrap());
}

#[test]
fn watches_nested_writes_and_rejects_hardlinks() {
    let sandbox = Sandbox::new();
    let mut state = sandbox.state();
    let root = state.grant(&sandbox.0).unwrap();
    let check = json!({"action":"changed","root":root});
    fs::create_dir_all(sandbox.0.join("parts/p")).unwrap();
    assert_eq!(state.call(&check).unwrap(), false);
    let source = sandbox.0.join("parts/p/behavior.oips");
    fs::write(&source, "test").unwrap();
    let start = std::time::Instant::now();
    while state.call(&check).unwrap() != true {
        assert!(start.elapsed() < Duration::from_secs(2));
        std::thread::sleep(Duration::from_millis(5));
    }
    state
        .call(&json!({"action":"unwatch","root":root}))
        .unwrap();
    assert!(state.watcher.is_none());
    fs::hard_link(&source, sandbox.0.join("secret")).unwrap();
    assert!(state.call(&json!({"action":"read","root":root})).is_err());
    let outcome = state.call(&json!({"action":"write","root":root,"ops":[{"path":"parts/p/behavior.oips","expect":"*","contents":"bad"}]})).unwrap();
    assert!(outcome["error"].is_string());
    assert_eq!(fs::read_to_string(source).unwrap(), "test");
}

#[test]
fn old_folder_rows_come_over_without_taking_a_folder_from_a_project_here() {
    let sandbox = Sandbox::new();
    let mut state = sandbox.state();
    let mine = state.call(&json!({"action":"create","name":"mine"})).unwrap()["root"].clone();
    state.call(&json!({"action":"remember","docId":"here","patch":{"path":mine}})).unwrap();
    let theirs = sandbox.0.join("theirs");
    fs::create_dir(&theirs).unwrap();
    let old = [
        json!({"docId":"same","path":mine}),
        json!({"docId":"edited","path":mine,"unwritten":true,"name":"Line"}),
        json!({"docId":"other","path":theirs,"signature":"s"}),
        json!({"docId":"here","path":theirs}),
        json!({"docId":"loose","detached":true}),
    ];
    state.adopt(&old).unwrap();
    let mut reopened = sandbox.state();
    let row = |state: &mut State, id: &str| state.call(&json!({"action":"recall","docId":id})).unwrap();
    assert!(row(&mut reopened, "same").is_null());
    assert_eq!(row(&mut reopened, "edited"), json!({"docId":"edited","detached":true,"name":"Line"}));
    assert_eq!(row(&mut reopened, "here")["path"], mine);
    assert_eq!(row(&mut reopened, "loose")["detached"], true);
    let root = row(&mut reopened, "other")["path"].clone();
    assert!(reopened.call(&json!({"action":"read","root":root})).is_ok());
}

#[cfg(windows)]
#[test]
fn an_agent_opens_a_network_folder_only_from_the_recent_projects() {
    let sandbox = Sandbox::new();
    let mut state = sandbox.state();
    let root = state.call(&json!({"action":"create","name":"line"})).unwrap()["root"].as_str().unwrap().to_owned();
    fs::write(Path::new(&root).join("project.json"), r#"{"name":"Line"}"#).unwrap();

    for path in crate::network_path::NETWORK {
        for query in [(*path).to_owned(), format!("  {path} ")] {
            let error = state.known().resolve_project(&query).unwrap_err();
            assert!(error.contains("is a network or device path"), "{error}");
        }
    }
    // This path opens the folder through the object manager, as a server's path would.
    let global = format!(r"\\?\GLOBALROOT\??\{root}");
    assert!(fs::metadata(&global).is_ok());
    assert!(state.known().resolve_project(&global).is_err());
    for local in [root.clone(), format!(r"\\?\{root}"), format!(r"\\.\{root}"), "Line".into()] {
        assert_eq!(state.known().resolve_project(&local).unwrap(), (root.clone(), "Line".into(), true));
    }

    // The recorded folder is opened, by the path the app recorded for it. This one is
    // absent, so the error comes from the file call.
    let known = r"\\127.0.0.1\oip-none\line";
    state.rows.insert("a".into(), json!({"docId":"a","path":known}));
    for query in [known, "//127.0.0.1/OIP-none/line/", r"\\?\UNC\127.0.0.1\oip-none\line"] {
        assert!(!state.known().resolve_project(query).unwrap_err().contains("network or device path"), "{query}");
    }
    for query in [r"\\127.0.0.1\oip-none\line2", r"\\127.0.0.1\oip-none\line\..\line2"] {
        assert!(state.known().resolve_project(query).unwrap_err().contains("network or device path"), "{query}");
    }
}
