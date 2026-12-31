//! Updates of an installed app. The installers put release.json beside the program (scripts/native-installer.mjs).
//! A build without that file, which nobody installed, never looks for one.
//!
//! The feed is the one the installers are published to: latest.yml names the newest Setup.exe and its SHA-512.
//! On Windows the app downloads it, checks the hash and the publisher's signature, and then offers a restart.
//! Nothing restarts on its own. An update that was not taken installs when the app closes. With automatic updates
//! turned off, nothing downloads or installs until the person chooses Update. On Linux, and in a copy that an
//! administrator installed for all users, the app only says that there is a newer version.
use crate::http::Request;
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, OnceLock, atomic::{AtomicBool, Ordering}},
    time::Duration,
};

type Result<T> = std::result::Result<T, String>;

/// The installer writes this file into a copy for all users (packaging/installer.nsh).
const ALL_USERS: &str = "all-users.txt";
/// This file exists while automatic updates are turned off. It is outside the folder of downloads, which is cleared.
const MANUAL: &str = "manual-updates.txt";
const FEED: &str = if cfg!(windows) { "latest.yml" } else { "latest-linux.yml" };
pub(crate) const INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

struct Release {
    version: String,
    feed: String,
    publisher: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
struct Latest {
    version: String,
    file: String,
    sha512: String,
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Checking,
    Current,
    Available(Latest),
    Loading(Latest),
    Ready(Latest, PathBuf),
    Failed(String),
}

pub(crate) struct Update {
    release: Release,
    /// The app replaces itself, which only the person's own copy on Windows does.
    replaces: bool,
    managed: bool,
    folder: PathBuf,
    bench: Option<PathBuf>,
    /// Where the choice of the person is kept (MANUAL).
    manual: PathBuf,
    /// Read and written under the lock of `phase`, so that a choice also reaches a download that is ending.
    automatic: AtomicBool,
    /// The person chose Update, which allows one download without automatic updates.
    agreed: AtomicBool,
    phase: Mutex<Phase>,
    restart: Mutex<bool>,
}

static UPDATE: OnceLock<Option<Arc<Update>>> = OnceLock::new();

pub(crate) fn current() -> Option<Arc<Update>> {
    UPDATE.get().cloned().flatten()
}

pub(crate) fn start(bench: Option<&Path>) {
    UPDATE.get_or_init(|| Update::installed(bench).map(Arc::new));
}

/// Requests of the page. A build that was not installed answers with null.
pub(crate) fn serve(mut request: Request) {
    let Some(data) = request.body(1024).and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
        return crate::host::reject(request, 400, "Invalid update request");
    };
    let update = current();
    if let Some(update) = &update {
        match data["action"].as_str() {
            Some("state") => {}
            Some("check") => crate::chromium::check_update(),
            Some("update") => {
                update.agree();
                crate::chromium::check_update();
            }
            Some("automatic") => {
                let Some(on) = data["on"].as_bool() else { return crate::host::reject(request, 400, "Unknown update command") };
                if let Err(error) = update.set_automatic(on) {
                    eprintln!("Update: {error}");
                    return crate::host::reject(request, 500, "Cannot save the update setting");
                }
                if on { crate::chromium::check_update(); }
            }
            Some("restart") => *update.restart.lock().unwrap() = true,
            _ => return crate::host::reject(request, 400, "Unknown update command"),
        }
    }
    let body = update.map_or(Value::Null, |u| u.state());
    request.respond(200, &[("Content-Type", "application/json"), ("Cache-Control", "no-store")], body.to_string().as_bytes());
}

fn numbers(version: &str) -> Option<[u32; 3]> {
    let mut parts = version.split('.').map(|part| part.parse().ok());
    let all = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(all)
}

/// The version, the file and its hash, which the feed also has at the top level. The name goes into a path and an
/// address, so it is a plain one.
fn parse(feed: &str) -> Option<Latest> {
    let value = |key: &str| feed.lines().find_map(|line| line.strip_prefix(key)?.strip_prefix(':')).map(|v| v.trim().trim_matches('\'').to_owned());
    let latest = Latest { version: value("version")?, file: value("path")?, sha512: value("sha512")? };
    let plain = !latest.file.starts_with('.') && latest.file.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    (numbers(&latest.version).is_some() && plain).then_some(latest)
}

fn hash_of(path: &Path) -> Result<String> {
    let mut hash = Sha512::new();
    std::io::copy(&mut fs::File::open(path).map_err(|e| e.to_string())?, &mut hash).map_err(|e| e.to_string())?;
    Ok(BASE64_STANDARD.encode(hash.finalize()))
}

impl Update {
    fn installed(bench: Option<&Path>) -> Option<Self> {
        let exe = env::current_exe().ok()?;
        // A test names its own file and never meets the public feed.
        let path = match bench {
            Some(_) => PathBuf::from(env::var_os("OIP_BENCH_RELEASE")?),
            None => exe.with_file_name("release.json"),
        };
        let data: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        let text = |key: &str| data[key].as_str().map(str::to_owned);
        let release = Release { version: text("version")?, feed: text("feed")?, publisher: text("publisher") };
        numbers(&release.version)?;
        if bench.is_none() && !release.feed.starts_with("https://") { return None; }
        let managed = exe.with_file_name(ALL_USERS).exists();
        let folder = match bench {
            Some(dir) => dir.join("updates"),
            None => crate::platform::app_data_dir().ok()?.join("Updates"),
        };
        let manual = match bench {
            Some(dir) => dir.join(MANUAL),
            None => crate::platform::app_data_dir().ok()?.join("Native").join(MANUAL),
        };
        Some(Self {
            automatic: AtomicBool::new(!manual.exists()), agreed: AtomicBool::new(false), manual,
            release, managed, folder, replaces: cfg!(windows) && !managed, bench: bench.map(Path::to_owned),
            phase: Mutex::default(), restart: Mutex::default(),
        })
    }

    /// Copies for all users are checked only when someone asks. Whoever installed them owns their version.
    pub(crate) fn quiet(&self) -> bool { !self.managed }

    pub(crate) fn delay(&self) -> Duration {
        Duration::from_secs(if self.bench.is_some() { 1 } else { 15 })
    }

    fn state(&self) -> Value {
        let (phase, latest, error) = match &*self.phase.lock().unwrap() {
            Phase::Idle => ("idle", None, None),
            Phase::Checking => ("checking", None, None),
            Phase::Current => ("current", None, None),
            Phase::Available(l) => ("available", Some(l.version.clone()), None),
            Phase::Loading(l) => ("loading", Some(l.version.clone()), None),
            Phase::Ready(l, _) => ("ready", Some(l.version.clone()), None),
            Phase::Failed(e) => ("failed", None, Some(e.clone())),
        };
        json!({"version": self.release.version, "phase": phase, "latest": latest, "error": error, "managed": self.managed,
            "replaces": self.replaces, "automatic": self.automatic.load(Ordering::Relaxed)})
    }

    /// Keep the choice, and take back an update that waits for the app to close. Its file stays for a later Update.
    fn set_automatic(&self, on: bool) -> Result<()> {
        let mut phase = self.phase.lock().unwrap();
        if on {
            if self.manual.exists() { fs::remove_file(&self.manual).map_err(|e| e.to_string())?; }
        } else {
            if let Some(folder) = self.manual.parent() { fs::create_dir_all(folder).map_err(|e| e.to_string())?; }
            fs::write(&self.manual, "Automatic updates are turned off in Settings.\n").map_err(|e| e.to_string())?;
        }
        let was = self.automatic.swap(on, Ordering::Relaxed);
        if was && !on && let Phase::Ready(latest, _) = &*phase { *phase = Phase::Available(latest.clone()); }
        Ok(())
    }

    /// The person chose Update. The check that follows downloads the newest version.
    fn agree(&self) {
        let phase = self.phase.lock().unwrap();
        if !matches!(*phase, Phase::Ready(..)) { self.agreed.store(true, Ordering::Relaxed); }
    }

    fn allowed(&self) -> bool { self.automatic.load(Ordering::Relaxed) || self.agreed.load(Ordering::Relaxed) }

    /// The address of the feed, unless a check or a download runs already.
    pub(crate) fn begin(&self) -> Option<String> {
        let mut phase = self.phase.lock().unwrap();
        if matches!(*phase, Phase::Checking | Phase::Loading(_)) { return None; }
        // A download that waits for its restart stays until a newer one is out.
        if !matches!(*phase, Phase::Ready(..)) { *phase = Phase::Checking; }
        Some(format!("{}{FEED}", self.release.feed))
    }

    pub(crate) fn fail(&self, error: String) {
        eprintln!("Update: {error}");
        let mut phase = self.phase.lock().unwrap();
        self.agreed.store(false, Ordering::Relaxed);
        if !matches!(*phase, Phase::Ready(..)) { *phase = Phase::Failed(error); }
    }

    /// What the feed says. Returns the download to make.
    pub(crate) fn heard(&self, feed: &str) -> Result<Option<Download>> {
        let latest = parse(feed).ok_or("The update feed is not readable")?;
        let mut phase = self.phase.lock().unwrap();
        // Without automatic updates, the version that the person chose is not swapped for a newer one.
        if let Phase::Ready(ready, _) = &*phase && (*ready == latest || !self.automatic.load(Ordering::Relaxed)) { return Ok(None); }
        if numbers(&latest.version) <= numbers(&self.release.version) {
            *phase = Phase::Current;
            self.agreed.store(false, Ordering::Relaxed);
            // The installer of the running version is no longer needed.
            let _ = fs::remove_dir_all(&self.folder);
            return Ok(None);
        }
        if !self.replaces || !self.allowed() {
            *phase = Phase::Available(latest);
            return Ok(None);
        }
        *phase = Phase::Loading(latest.clone());
        drop(phase);
        let path = self.folder.join(&latest.file);
        // An earlier start may have downloaded it.
        let have = hash_of(&path).is_ok_and(|hash| hash == latest.sha512);
        if !have {
            let _ = fs::remove_dir_all(&self.folder);
            fs::create_dir_all(&self.folder).map_err(|e| e.to_string())?;
        }
        let part = path.with_added_extension("part");
        let file = if have { None } else { Some(fs::File::create(&part).map_err(|e| e.to_string())?) };
        Ok(Some(Download { url: format!("{}{}", self.release.feed, latest.file), latest, path, part, file, hash: Sha512::new() }))
    }

    /// The whole file is here. Only one that the publisher signed may run.
    pub(crate) fn loaded(&self, mut download: Download) -> Result<()> {
        if let Some(mut file) = download.file.take() {
            file.flush().map_err(|e| e.to_string())?;
            drop(file);
            if BASE64_STANDARD.encode(download.hash.finalize()) != download.latest.sha512 {
                let _ = fs::remove_file(&download.part);
                return Err("The downloaded update is damaged".into());
            }
            fs::rename(&download.part, &download.path).map_err(|e| e.to_string())?;
        }
        match &self.release.publisher {
            Some(publisher) => if let Err(error) = signed_by(&download.path, publisher) {
                let _ = fs::remove_file(&download.path);
                return Err(error);
            },
            // Only a test has a release without one, and it never runs the file.
            None if self.bench.is_some() => {}
            None => return Err("This build does not name its publisher".into()),
        }
        let mut phase = self.phase.lock().unwrap();
        // Automatic updates may have been turned off during the download.
        *phase = if self.allowed() { Phase::Ready(download.latest, download.path) } else { Phase::Available(download.latest) };
        self.agreed.store(false, Ordering::Relaxed);
        Ok(())
    }

    /// Run the installer as the app ends. It waits for the app, replaces it, and starts it again if asked to.
    pub(crate) fn install(&self) {
        let Phase::Ready(_, path) = &*self.phase.lock().unwrap() else { return };
        let mut args = vec!["/S", "--updated"];
        if *self.restart.lock().unwrap() { args.push("--force-run"); }
        if let Some(dir) = &self.bench {
            let _ = fs::write(dir.join("installed.json"), json!({"path": path, "args": args}).to_string());
            return;
        }
        if let Err(error) = Command::new(path).args(args).spawn() { eprintln!("Cannot start the update: {error}"); }
    }
}

pub(crate) struct Download {
    pub url: String,
    latest: Latest,
    path: PathBuf,
    part: PathBuf,
    /// None if the file is here already.
    file: Option<fs::File>,
    hash: Sha512,
}

impl Download {
    pub(crate) fn here(&self) -> bool { self.file.is_none() }

    pub(crate) fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.hash.update(bytes);
        self.file.as_mut().ok_or("No update file")?.write_all(bytes).map_err(|e| e.to_string())
    }
}

/// Is the Authenticode signature of `path` valid, and is `publisher` the name in its certificate?
#[cfg(windows)]
fn signed_by(path: &Path, publisher: &str) -> Result<()> {
    use std::{mem::size_of, os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::Security::{Cryptography::*, WinTrust::*};
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: every pointer is to a value that lives through both calls, and the state is closed at the end.
    unsafe {
        let mut file = WINTRUST_FILE_INFO { cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32, pcwszFilePath: wide.as_ptr(), ..std::mem::zeroed() };
        let mut data = WINTRUST_DATA {
            cbStruct: size_of::<WINTRUST_DATA>() as u32,
            dwUIChoice: WTD_UI_NONE,
            fdwRevocationChecks: WTD_REVOKE_NONE,
            dwUnionChoice: WTD_CHOICE_FILE,
            Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
            dwStateAction: WTD_STATEACTION_VERIFY,
            ..std::mem::zeroed()
        };
        let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        let status = WinVerifyTrust(null_mut(), &mut action, (&raw mut data).cast());
        let mut name = String::new();
        if status == 0 {
            let provider = WTHelperProvDataFromStateData(data.hWVTStateData);
            let signer = if provider.is_null() { null_mut() } else { WTHelperGetProvSignerFromChain(provider, 0, 0, 0) };
            let cert = if signer.is_null() { null_mut() } else { WTHelperGetProvCertFromChain(signer, 0) };
            if !cert.is_null() {
                let mut text = [0u16; 256];
                let len = CertGetNameStringW((*cert).pCert, CERT_NAME_ATTR_TYPE, 0, szOID_COMMON_NAME.cast(), text.as_mut_ptr(), text.len() as u32);
                name = String::from_utf16_lossy(&text[..(len as usize).saturating_sub(1)]);
            }
        }
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(null_mut(), &mut action, (&raw mut data).cast());
        if status != 0 { return Err(format!("The update is not signed ({status:#010x})")); }
        if name != publisher { return Err(format!("The update is signed by {name:?}, not {publisher:?}")); }
    }
    Ok(())
}

#[cfg(unix)]
fn signed_by(_path: &Path, _publisher: &str) -> Result<()> {
    Err("Updates install by themselves only on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NEWER: &str = "version: 2026.12.11\nfiles:\n  - url: Setup-2026.12.11.exe\n    sha512: other\n    size: 5\npath: Setup-2026.12.11.exe\nsha512: HASH\nreleaseDate: '2026-12-22T00:00:00.000Z'\n";

    fn update(name: &str, replaces: bool, publisher: Option<&str>) -> Update {
        let folder = env::temp_dir().join(format!("oip-update-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        Update {
            release: Release { version: "2026.12.10".into(), feed: "http://feed/".into(), publisher: publisher.map(Into::into) },
            manual: folder.with_extension("manual"), automatic: AtomicBool::new(true), agreed: AtomicBool::new(false),
            replaces, managed: !replaces, bench: Some(folder.clone()), folder, phase: Mutex::default(), restart: Mutex::default(),
        }
    }

    fn feed(bytes: &[u8]) -> String {
        NEWER.replace("HASH", &BASE64_STANDARD.encode(Sha512::digest(bytes)))
    }

    #[test]
    fn a_feed_names_a_plain_file() {
        assert_eq!(parse(NEWER).unwrap().file, "Setup-2026.12.11.exe");
        assert_eq!(parse(NEWER).unwrap().sha512, "HASH");
        for bad in ["path: ../Setup.exe", "path: http://other/Setup.exe", "path: a b.exe", "path: ..", "path: C:\\Setup.exe"] {
            assert_eq!(parse(&NEWER.replace("path: Setup-2026.12.11.exe", bad)), None, "{bad}");
        }
        assert_eq!(parse(&NEWER.replace("2026.12.11\nfiles", "next\nfiles")), None);
    }

    #[test]
    fn versions_compare_as_numbers() {
        assert!(numbers("2026.12.10") > numbers("2026.12.9"));
        assert!(numbers("2027.1.1") > numbers("2026.12.31"));
        assert_eq!(numbers("2026.12"), None);
        assert_eq!(numbers("2026.12.1.4"), None);
    }

    #[test]
    fn the_same_or_an_older_version_is_no_update() {
        let update = update("same", true, None);
        for version in ["2026.12.10", "2026.12.9"] {
            assert!(update.heard(&NEWER.replace("version: 2026.12.11", &format!("version: {version}"))).unwrap().is_none());
            assert_eq!(update.state()["phase"], "current");
        }
    }

    #[test]
    fn a_copy_that_does_not_replace_itself_only_tells() {
        let update = update("tells", false, None);
        assert!(update.heard(NEWER).unwrap().is_none());
        assert_eq!(update.state()["phase"], "available");
        assert_eq!(update.state()["latest"], "2026.12.11");
        assert!(!update.folder.exists());
    }

    #[test]
    fn only_the_file_the_feed_describes_is_ready() {
        let update = update("hash", true, None);
        let mut damaged = update.heard(&feed(b"setup")).unwrap().unwrap();
        damaged.write(b"other").unwrap();
        assert!(update.loaded(damaged).is_err());
        assert_eq!(update.state()["phase"], "loading");

        let mut good = update.heard(&feed(b"setup")).unwrap().unwrap();
        good.write(b"set").unwrap();
        good.write(b"up").unwrap();
        update.loaded(good).unwrap();
        assert_eq!(update.state()["phase"], "ready");
        // The next start finds the file. A failed check leaves it ready.
        assert!(update.heard(&feed(b"setup")).unwrap().is_none());
        update.fail("offline".into());
        assert_eq!(update.state()["phase"], "ready");
        *update.phase.lock().unwrap() = Phase::Idle;
        assert!(update.heard(&feed(b"setup")).unwrap().unwrap().here());
        fs::remove_dir_all(&update.folder).unwrap();
    }

    fn download(update: &Update) {
        let mut download = update.heard(&feed(b"setup")).unwrap().unwrap();
        if !download.here() { download.write(b"setup").unwrap(); }
        update.loaded(download).unwrap();
    }

    #[test]
    fn without_automatic_updates_only_the_person_starts_one() {
        let update = update("manual", true, None);
        update.set_automatic(false).unwrap();
        assert!(update.manual.exists());
        assert!(update.heard(&feed(b"setup")).unwrap().is_none());
        assert_eq!(update.state()["phase"], "available");
        assert!(!update.folder.exists());

        // A failed try does not leave the permission for the next check.
        update.agree();
        update.fail("offline".into());
        assert!(update.heard(&feed(b"setup")).unwrap().is_none());

        update.agree();
        download(&update);
        assert_eq!(update.state()["phase"], "ready");
        // A newer version does not replace the one that was chosen.
        assert!(update.heard(&feed(b"setup").replace("2026.12.11", "2026.12.12")).unwrap().is_none());
        assert_eq!(update.state()["latest"], "2026.12.11");

        update.set_automatic(true).unwrap();
        assert!(!update.manual.exists());
        fs::remove_dir_all(&update.folder).unwrap();
    }

    #[test]
    fn turning_automatic_updates_off_takes_back_a_waiting_install() {
        let update = update("takeback", true, None);
        download(&update);
        update.set_automatic(false).unwrap();
        assert_eq!(update.state()["phase"], "available");
        update.install();
        assert!(!update.folder.join("installed.json").exists());

        // The same during the download.
        update.set_automatic(true).unwrap();
        let running = update.heard(&feed(b"setup")).unwrap().unwrap();
        update.set_automatic(false).unwrap();
        update.loaded(running).unwrap();
        assert_eq!(update.state()["phase"], "available");

        // The downloaded file serves a later Update, which then installs.
        update.agree();
        assert!(update.heard(&feed(b"setup")).unwrap().unwrap().here());
        *update.phase.lock().unwrap() = Phase::Idle;
        download(&update);
        update.install();
        assert!(update.folder.join("installed.json").exists());
        fs::remove_file(&update.manual).unwrap();
        fs::remove_dir_all(&update.folder).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn an_unsigned_installer_is_refused_and_removed() {
        let update = update("unsigned", true, Some("Automation Standard LLC"));
        let mut download = update.heard(&feed(b"setup")).unwrap().unwrap();
        download.write(b"setup").unwrap();
        let path = download.path.clone();
        assert!(update.loaded(download).unwrap_err().contains("not signed"));
        assert!(!path.exists());
        fs::remove_dir_all(&update.folder).unwrap();
    }

    /// OIP_SIGNED_FILE names a file that Automation Standard LLC signed.
    #[cfg(windows)]
    #[test]
    #[ignore = "needs a signed release"]
    fn the_publisher_is_the_name_in_the_certificate() {
        let path = PathBuf::from(env::var_os("OIP_SIGNED_FILE").unwrap());
        signed_by(&path, "Automation Standard LLC").unwrap();
        assert!(signed_by(&path, "Automation Standard").unwrap_err().contains("signed by"));
    }
}
