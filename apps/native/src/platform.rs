//! OS-specific helpers shared across the native shell (CSPRNG, standard folders, dialogs, open/reveal).
use std::{
    env,
    path::{Path, PathBuf},
};

/// Opt out of Windows execution-speed power throttling (EcoQoS) so live
/// simulation and rendering threads are not parked on efficiency cores.
pub fn disable_power_throttling() {
    #[cfg(windows)]
    {
        use std::mem::size_of;
        use windows_sys::Win32::System::Threading::{
            GetCurrentProcess, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_STATE,
            ProcessPowerThrottling, SetProcessInformation,
        };
        let state = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: 0,
        };
        // SAFETY: state matches ProcessPowerThrottling and outlives the call.
        unsafe {
            SetProcessInformation(
                GetCurrentProcess(),
                ProcessPowerThrottling,
                (&raw const state).cast(),
                size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
            );
        }
    }
}

/// Raise the calling thread above normal priority for display-paced work.
pub fn boost_thread_priority() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL,
        };
        // SAFETY: current thread pseudo-handle is valid for this call.
        unsafe {
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
        }
    }
}

/// Cryptographically secure random bytes from the OS RNG.
pub fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Security::Cryptography::{
            BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
        };
        let mut bytes = [0u8; N];
        // SAFETY: the buffer is writable for N bytes.
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                bytes.as_mut_ptr(),
                N as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return Err("OS random generator failed".into());
        }
        Ok(bytes)
    }
    #[cfg(unix)]
    {
        use std::io::Read;
        let mut bytes = [0u8; N];
        let mut file = std::fs::File::open("/dev/urandom").map_err(|e| e.to_string())?;
        file.read_exact(&mut bytes).map_err(|e| e.to_string())?;
        Ok(bytes)
    }
}

pub fn random_hex<const N: usize>() -> Result<String, String> {
    let bytes = random_bytes::<N>()?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Application data root (`%LOCALAPPDATA%\OpenIndustryProject`, `~/Library/Application Support/OpenIndustryProject`, or `$XDG_CONFIG_HOME/OpenIndustryProject`).
pub fn app_data_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let base = env::var_os("LOCALAPPDATA").ok_or("Missing LOCALAPPDATA")?;
        Ok(PathBuf::from(base).join("OpenIndustryProject"))
    }
    #[cfg(target_os = "macos")]
    {
        let home = env::var_os("HOME").ok_or("Missing HOME")?;
        Ok(PathBuf::from(home).join("Library/Application Support/OpenIndustryProject"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = env::var_os("XDG_CONFIG_HOME").filter(|p| !p.is_empty()) {
            return Ok(PathBuf::from(xdg).join("OpenIndustryProject"));
        }
        let home = env::var_os("HOME").ok_or("Missing HOME")?;
        Ok(PathBuf::from(home).join(".config/OpenIndustryProject"))
    }
}

/// User's Documents directory.
#[allow(dead_code)]
pub fn documents_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        crate::project_files::documents().map_err(|e| e.to_string())
    }
    #[cfg(unix)]
    {
        if let Some(dir) = env::var_os("XDG_DOCUMENTS_DIR").filter(|p| !p.is_empty()) {
            return Ok(PathBuf::from(dir));
        }
        let home = env::var_os("HOME").ok_or("Missing HOME")?;
        Ok(PathBuf::from(home).join("Documents"))
    }
}

/// User's Downloads directory.
#[allow(dead_code)]
pub fn downloads_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        crate::project_files::downloads().map_err(|e| e.to_string())
    }
    #[cfg(unix)]
    {
        if let Some(dir) = env::var_os("XDG_DOWNLOAD_DIR").filter(|p| !p.is_empty()) {
            return Ok(PathBuf::from(dir));
        }
        let home = env::var_os("HOME").ok_or("Missing HOME")?;
        Ok(PathBuf::from(home).join("Downloads"))
    }
}

/// Show a file or folder in the OS file manager.
pub fn reveal_path(path: &Path, select_file: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let system = env::var_os("SystemRoot").ok_or("Missing Windows directory")?;
        let explorer = Path::new(&system).join("explorer.exe");
        let mut cmd = std::process::Command::new(explorer);
        if select_file {
            cmd.arg(format!("/select,{}", path.display()));
        } else {
            cmd.arg(path);
        }
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if select_file {
            cmd.arg("-R");
        }
        cmd.arg(path).spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = if select_file { path.parent().unwrap_or(path) } else { path };
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// Open a file with the user's configured editor (`OIP_EDITOR` / `VISUAL` / `EDITOR`) or the OS default.
pub fn open_with_editor(file: &Path) -> Result<(), String> {
    for var in ["OIP_EDITOR", "VISUAL", "EDITOR"] {
        if let Ok(editor) = env::var(var) && !editor.trim().is_empty() {
            let mut parts = editor.split_whitespace();
            if let Some(program) = parts.next() {
                let mut cmd = std::process::Command::new(program);
                for arg in parts {
                    cmd.arg(arg);
                }
                cmd.arg(file)
                    .spawn()
                    .map_err(|e| format!("Could not launch {program}: {e}"))?;
                return Ok(());
            }
        }
    }
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", ""])
            .arg(file)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(file)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(file)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// Blocking native OK/Cancel confirmation box with Cancel as the default button.
pub fn confirm_dialog(message: &str) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OKCANCEL, MB_SETFOREGROUND, MessageBoxW,
        };
        let text: Vec<u16> = message.encode_utf16().chain([0]).collect();
        // A typed Y or N would answer a Yes/No box. OK and Cancel have no letter.
        // SAFETY: both strings are NUL terminated and retained for this synchronous call.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                windows_sys::w!("Open Industry Project"),
                MB_OKCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND,
            ) == IDOK
        }
    }
    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "display dialog {} with title \"Open Industry Project\" buttons {{\"Cancel\", \"OK\"}} default button \"Cancel\" with icon caution",
            serde_json::to_string(message).unwrap_or_default()
        );
        std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .is_ok_and(|out| out.status.success())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("zenity")
            .args(["--question", "--title=Open Industry Project", "--default-cancel", "--text", message])
            .status()
            .or_else(|_| {
                std::process::Command::new("kdialog")
                    .args(["--title", "Open Industry Project", "--warningcontinuecancel", message])
                    .status()
            })
            .is_ok_and(|s| s.success())
    }
}

/// Blocking native error/alert dialog (also logs to stderr).
#[allow(dead_code)]
pub fn report_error(message: &str) {
    eprintln!("{message}");
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
        let title: Vec<u16> = "Open Industry Project\0".encode_utf16().collect();
        let body: Vec<u16> = message.encode_utf16().chain([0]).collect();
        unsafe {
            MessageBoxW(std::ptr::null_mut(), body.as_ptr(), title.as_ptr(), MB_OK | MB_ICONERROR);
        }
    }
    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "display alert \"Open Industry Project\" message {} as critical",
            serde_json::to_string(message).unwrap_or_default()
        );
        let _ = std::process::Command::new("osascript").args(["-e", &script]).status();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("zenity")
            .args(["--error", "--title=Open Industry Project", "--text", message])
            .status();
    }
}
