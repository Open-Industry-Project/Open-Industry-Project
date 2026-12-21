use std::{
    fs,
    io::{self, Error},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

pub fn documents() -> Result<PathBuf, String> {
    crate::platform::documents_dir()
}

pub fn downloads() -> Result<PathBuf, String> {
    crate::platform::downloads_dir()
}

/// Ask for a folder using the platform native dialog.
pub fn pick(_owner: isize) -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("osascript")
            .args(["-e", "POSIX path of (choose folder)"])
            .output()
            .map_err(|e| format!("Could not open folder picker: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let path = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(PathBuf::from(path)))
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let run = |cmd: &str, args: &[&str]| -> io::Result<Option<PathBuf>> {
            let out = Command::new(cmd).args(args).output()?;
            if !out.status.success() {
                return Ok(None);
            }
            let path = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            Ok((!path.is_empty()).then(|| PathBuf::from(path)))
        };
        match run("zenity", &["--file-selection", "--directory"]) {
            Ok(choice) => Ok(choice),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                run("kdialog", &["--getexistingdirectory", "."])
                    .map_err(|e| format!("Install zenity or kdialog to pick folders: {e}"))
            }
            Err(e) => Err(format!("Could not open folder picker: {e}")),
        }
    }
}

#[derive(PartialEq, Eq)]
struct Stamp {
    path: PathBuf,
    dev: u64,
    ino: u64,
    len: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
}

fn snapshot(root: &Path) -> Vec<Stamp> {
    fn walk(dir: &Path, depth: usize, out: &mut Vec<Stamp>) {
        if depth > 6 {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name == ".git" || name == "node_modules" {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            out.push(Stamp {
                path: path.clone(),
                dev: meta.dev(),
                ino: meta.ino(),
                len: meta.len(),
                mtime: meta.mtime(),
                mtime_nsec: meta.mtime_nsec(),
                ctime: meta.ctime(),
                ctime_nsec: meta.ctime_nsec(),
            });
            if meta.is_dir() {
                walk(&path, depth + 1, out);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, 0, &mut out);
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

pub struct Watch {
    pub root: String,
    changed: Arc<AtomicBool>,
    stop: mpsc::SyncSender<()>,
    thread: Option<JoinHandle<()>>,
}

impl Watch {
    pub fn new(root: &str) -> io::Result<Self> {
        let root_path = PathBuf::from(root);
        let meta = fs::metadata(&root_path)?;
        if !meta.is_dir() {
            return Err(Error::new(io::ErrorKind::NotFound, "Not a directory"));
        }
        let identity = (meta.dev(), meta.ino());
        let mut prev = snapshot(&root_path);
        let changed = Arc::new(AtomicBool::new(false));
        let seen = changed.clone();
        let (stop, stop_rx) = mpsc::sync_channel::<()>(1);
        let thread = thread::Builder::new().name("folder watch".into()).spawn(move || {
            loop {
                match stop_rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
                let Ok(meta) = fs::metadata(&root_path) else {
                    break;
                };
                if !meta.is_dir() || (meta.dev(), meta.ino()) != identity {
                    break;
                }
                let next = snapshot(&root_path);
                if next != prev {
                    prev = next;
                    seen.store(true, Ordering::Release);
                }
            }
        })?;
        Ok(Self {
            root: root.into(),
            changed,
            stop,
            thread: Some(thread),
        })
    }

    pub fn ended(&self) -> bool {
        self.thread.as_ref().is_none_or(JoinHandle::is_finished)
    }

    pub fn changed(&self) -> io::Result<bool> {
        if self.ended() {
            return Err(Error::other("The folder can no longer be watched"));
        }
        Ok(self.changed.swap(false, Ordering::AcqRel))
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let _ = self.stop.try_send(());
        let _ = self.thread.take().map(JoinHandle::join);
    }
}
