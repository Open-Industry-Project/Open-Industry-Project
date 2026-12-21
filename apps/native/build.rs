//! Links Chromium's C interface from the SDK that scripts/lib/nativeCef.mjs
//! downloads. The bindings would fetch an SDK of their own and compile a C++
//! wrapper that this crate doesn't use. Cargo also puts the folder on the path
//! of a test, which needs libcef.dll to start.
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

fn utc_calver(unix_secs: i64) -> (i64, u32, u32) {
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = unix_secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

fn watch_git_head(repo: &Path) {
    let dot_git = repo.join(".git");
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else if let Ok(text) = fs::read_to_string(&dot_git) {
        let Some(rest) = text.trim().strip_prefix("gitdir:") else {
            return;
        };
        let p = PathBuf::from(rest.trim());
        if p.is_absolute() { p } else { repo.join(p) }
    } else {
        return;
    };
    let head = git_dir.join("HEAD");
    if !head.is_file() {
        return;
    }
    println!("cargo::rerun-if-changed={}", head.display());
    if let Ok(contents) = fs::read_to_string(&head) {
        if let Some(ref_name) = contents.trim().strip_prefix("ref:") {
            let ref_path = git_dir.join(ref_name.trim());
            if ref_path.is_file() {
                println!("cargo::rerun-if-changed={}", ref_path.display());
            } else {
                let packed = git_dir.join("packed-refs");
                if packed.is_file() {
                    println!("cargo::rerun-if-changed={}", packed.display());
                }
            }
        }
    }
}

fn build_version(root: &Path) -> String {
    if let Ok(v) = env::var("OIP_BUILD_VERSION") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    let repo = root.join("../..");
    watch_git_head(&repo);
    let Ok(out) = Command::new("git")
        .args(["show", "-s", "--format=%ct %h", "HEAD"])
        .current_dir(&repo)
        .output()
    else {
        return "0.0.0-dev".into();
    };
    if !out.status.success() {
        return "0.0.0-dev".into();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut parts = text.split_whitespace();
    let Some(secs) = parts.next().and_then(|s| s.parse::<i64>().ok()) else {
        return "0.0.0-dev".into();
    };
    let Some(sha) = parts.next() else {
        return "0.0.0-dev".into();
    };
    let (year, month, day) = utc_calver(secs);
    format!("{year}.{month}.{day}+{sha}")
}

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-changed=Cargo.lock");
    println!("cargo::rerun-if-env-changed=OIP_CEF_SDK");
    println!("cargo::rerun-if-env-changed=OIP_BUILD_VERSION");
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    println!("cargo::rustc-env=OIP_BUILD_VERSION={}", build_version(&root));
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let sdk = if let Ok(custom) = env::var("OIP_CEF_SDK") {
        PathBuf::from(custom)
    } else {
        // The version of the bindings names their SDK behind the plus sign.
        let lock = fs::read_to_string(root.join("Cargo.lock")).unwrap().replace('\r', "");
        let version = lock
            .split("name = \"cef\"\nversion = \"")
            .nth(1)
            .and_then(|rest| rest.split(['+', '"']).nth(1))
            .expect("Cargo.lock names no CEF SDK");
        root.join("target").join(format!("cef-{version}"))
    };
    match target_os.as_str() {
        "windows" => {
            if !sdk.join("libcef.lib").is_file() {
                println!("cargo::error=No CEF SDK in {}. `npm run native` downloads it.", sdk.display());
                return;
            }
            println!("cargo::rustc-link-search=native={}", sdk.display());
            println!("cargo::rustc-link-lib=dylib=libcef");
        }
        "macos" => {
            let framework = sdk.join("Chromium Embedded Framework.framework");
            if !framework.is_dir() {
                println!("cargo::error=No CEF framework in {}. `npm run native` downloads it.", sdk.display());
                return;
            }
            println!("cargo::rustc-link-search=framework={}", sdk.display());
            println!("cargo::rustc-link-lib=framework=Chromium Embedded Framework");
            println!("cargo::rustc-link-arg=-Wl,-rpath,@executable_path/../Frameworks");
            println!("cargo::rustc-link-arg=-Wl,-rpath,@executable_path/../../..");
            println!("cargo::rustc-link-arg=-Wl,-rpath,{}", sdk.display());
        }
        "linux" => {
            if !sdk.join("libcef.so").is_file() {
                println!("cargo::error=No CEF SDK in {}. `npm run native` downloads it.", sdk.display());
                return;
            }
            println!("cargo::rustc-link-search=native={}", sdk.display());
            println!("cargo::rustc-link-lib=dylib=cef");
            println!("cargo::rustc-link-arg=-Wl,-rpath,$ORIGIN");
            println!("cargo::rustc-link-arg=-Wl,-rpath,{}", sdk.display());
        }
        other => {
            println!("cargo::error=Unsupported target OS for CEF native shell: {other}");
        }
    }
}
