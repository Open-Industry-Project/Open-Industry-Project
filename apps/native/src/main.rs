#[cfg(unix)]
fn main() -> std::process::ExitCode {
    let code = oip_native::run_main().clamp(0, 255);
    // The graphics driver may still compile shaders on threads of its own. A normal exit unloads the compiler
    // under them, and the program crashes. Chromium has shut down by now, so nothing is left to clean up.
    #[cfg(target_os = "linux")]
    // SAFETY: the call only ends the process.
    unsafe { libc::_exit(code) };
    #[cfg(not(target_os = "linux"))]
    std::process::ExitCode::from(code as u8)
}

#[cfg(windows)]
fn main() {
    eprintln!("On Windows, launch the staged oip-native.exe built by `npm run native:build`.");
}
