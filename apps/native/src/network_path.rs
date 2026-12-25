//! Recognize a Windows network path from its text alone. Opening one offers that
//! computer the user's Windows login, so an agent's path is checked before any file call.

/// Does this path lead to another computer, or to a device that is not a local drive?
/// Elsewhere than on Windows these spellings are ordinary local names.
pub fn is_network(path: &str) -> bool {
    cfg!(windows) && names_network(path)
}

/// Do two spellings name the same network folder? Neither is opened.
pub fn same_share(a: &str, b: &str) -> bool {
    share(a) == share(b)
}

fn names_network(path: &str) -> bool {
    let path = path.replace('/', r"\");
    if let Some(rest) = path.strip_prefix(r"\??\") {
        return !local_drive(rest);
    }
    let Some(rest) = path.strip_prefix(r"\\") else {
        return false;
    };
    match rest.strip_prefix(r"?\").or_else(|| rest.strip_prefix(r".\")) {
        Some(device) => !local_drive(device),
        None => true,
    }
}

/// The part of a device path behind its prefix. Windows lets `..` climb past the drive
/// of a device path, so `\\.\C:\..\UNC\server` names a server.
fn local_drive(device: &str) -> bool {
    let mut names = device.split('\\');
    let drive = names.next().unwrap_or_default().as_bytes();
    if !matches!(drive, [letter, b':'] if letter.is_ascii_alphabetic()) {
        return false;
    }
    let mut depth = 0;
    let mut rooted = false;
    for name in names {
        rooted = true;
        if name.is_empty() || name == "." {
            continue;
        }
        // Windows drops trailing dots and spaces, so `.. ` can climb too.
        if name.trim_end_matches(['.', ' ']).is_empty() {
            if depth == 0 {
                return false;
            }
            depth -= 1;
        } else {
            depth += 1;
        }
    }
    rooted
}

fn share(path: &str) -> String {
    let path = path.replace('/', r"\").to_lowercase();
    let name = path
        .strip_prefix(r"\\?\unc\")
        .or_else(|| path.strip_prefix(r"\\.\unc\"))
        .or_else(|| path.strip_prefix(r"\\"))
        .unwrap_or(&path);
    name.trim_end_matches('\\').to_owned()
}

#[cfg(test)]
pub const NETWORK: &[&str] = &[
    // This computer's own address, so that a missing check cannot contact another one.
    r"\\127.0.0.1\oip-none\x",
    "//127.0.0.1/oip-none/x",
    r"\/127.0.0.1\oip-none\x",
    r"/\127.0.0.1/oip-none/x",
    r"\\127.0.0.1@80\oip-none\x",
    r"\\?\UNC\127.0.0.1\oip-none\x",
    r"\\?\unc\127.0.0.1\oip-none\x",
    "//?/UNC/127.0.0.1/oip-none/x",
    r"\\.\UNC\127.0.0.1\oip-none\x",
    "//./unc/127.0.0.1/oip-none/x",
    r"\??\UNC\127.0.0.1\oip-none\x",
    r"\\?\GLOBALROOT\Device\Mup\127.0.0.1\oip-none\x",
    r"\\.\GLOBALROOT\Device\Mup\127.0.0.1\oip-none\x",
    r"\\.\C:\..\UNC\127.0.0.1\oip-none\x",
    "//?/C:/folder/../../UNC/127.0.0.1/oip-none/x",
    r"\\.\C:\.. \UNC\127.0.0.1\oip-none\x",
    r"\\.\pipe\oip-none",
    r"\\.\PhysicalDrive99",
    r"\\.\C:",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_and_device_paths_are_known_by_their_text() {
        for path in NETWORK {
            assert!(names_network(path), "{path}");
        }
        for path in [
            r"C:\models\arm.glb",
            "C:/models/arm.glb",
            r"\\?\C:\models\arm.glb",
            r"\\.\C:\models\arm.glb",
            "//?/c:/models/arm.glb",
            "//./c:/models/arm.glb",
            r"\\.\C:\models\urdf\..\meshes\arm.stl",
            r"\\?\C:\",
            r"\models\arm.glb",
            "models/arm.glb",
            "UNC",
            "Line 1",
            "",
        ] {
            assert!(!names_network(path), "{path}");
        }
        assert_eq!(is_network(NETWORK[0]), cfg!(windows));
    }

    #[test]
    fn spellings_of_one_share_match() {
        for path in [
            "//Server/Lines/a/",
            r"\\?\UNC\server\lines\A",
            r"\\.\unc\SERVER\lines\a",
        ] {
            assert!(same_share(path, r"\\server\lines\a"), "{path}");
        }
        for path in [r"\\server\lines\ab", r"\\server\lines", r"\\other\lines\a", r"\\server\lines\a\..\b"] {
            assert!(!same_share(path, r"\\server\lines\a"), "{path}");
        }
    }
}
