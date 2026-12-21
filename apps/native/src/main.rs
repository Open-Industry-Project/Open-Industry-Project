#[cfg(unix)]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::from(oip_native::run_main().clamp(0, 255) as u8)
}

#[cfg(windows)]
fn main() {
    eprintln!("On Windows, launch the staged oip-native.exe built by `npm run native:build`.");
}
