//! Links that open the app from a browser: `openindustry://open?room=<room>`, built by
//! src/editor/desktop/desktopLink.ts. The installed app registers the scheme with the system.
//!
//! Any web page can fire one, so a link says one of three things: open the app, join this shared
//! project, or take the project waiting in this hand-over document. Ids must have the exact form
//! that Share gives them. A link never names a file.

const SCHEME: &str = "openindustry:";

#[derive(Clone, Debug, PartialEq)]
pub struct Link {
    /// The part of the editor's address that opens it. Empty for a bare "open the app".
    pub query: String,
    room: Option<String>,
}

pub fn is_link(arg: &str) -> bool {
    arg.get(..SCHEME.len()).is_some_and(|start| start.eq_ignore_ascii_case(SCHEME))
}

/// Refuse a command line on which a link carries more than itself. The system puts the link in
/// quotes, and a quote inside it would end them, so that a page could add Chromium's switches.
pub fn check(args: impl IntoIterator<Item = String>) -> Result<(), String> {
    let mut args = args.into_iter().skip_while(|arg| !is_link(arg));
    match (args.next(), args.next()) {
        (Some(link), None) if link.contains(|c: char| c == '"' || c.is_whitespace()) => Err("Invalid link".into()),
        (Some(_), Some(_)) => Err("A link must be the last argument".into()),
        _ => Ok(()),
    }
}

impl Link {
    pub fn parse(text: &str) -> Option<Self> {
        if !is_link(text) || text.len() > 512 { return None; }
        let rest = text[SCHEME.len()..].strip_prefix("//")?.split('#').next()?;
        let (host, params) = rest.split_once('?').unwrap_or((rest, ""));
        if !host.strip_suffix('/').unwrap_or(host).eq_ignore_ascii_case("open") { return None; }
        let param = |name: &str| {
            let raw = params.split('&').find_map(|p| p.split_once('=').filter(|(key, _)| *key == name))?.1;
            Some(crate::services::live::percent_decode(raw).unwrap_or_default())
        };
        let server = match param("server") {
            Some(server) if !is_server(&server) => return None,
            Some(server) => format!("&server={server}"),
            None => String::new(),
        };
        let (query, room) = match (param("room"), param("handoff")) {
            (None, Some(secret)) if is_secret(&secret) => (format!("handoff={secret}{server}"), None),
            (Some(room), None) if is_secret(&room) => (format!("room={room}{server}"), Some(room)),
            (Some(room), None) if is_view(&room) => (format!("room={room}&view=1{server}"), Some(room)),
            (None, None) if server.is_empty() => (String::new(), None),
            _ => return None,
        };
        Some(Self { query, room })
    }

    /// Whether the editor at `url` is in the link's shared project already.
    pub fn is_open(&self, url: &str) -> bool {
        let room = url.split_once('?').and_then(|(_, query)| {
            query.split(['&', '#']).find_map(|p| p.strip_prefix("room="))
        });
        room.is_some() && room == self.room.as_deref()
    }
}

fn is_hex(text: &str) -> bool {
    text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `e-` and a UUID, the right to edit.
fn is_secret(text: &str) -> bool {
    text.strip_prefix("e-").is_some_and(|id| {
        let groups: Vec<_> = id.split('-').collect();
        groups.iter().map(|g| g.len()).eq([8, 4, 4, 4, 12]) && groups.iter().all(|g| is_hex(g))
    })
}

/// `r-` and a SHA-256, the right to look.
fn is_view(text: &str) -> bool {
    text.strip_prefix("r-").is_some_and(|hash| hash.len() == 64 && is_hex(hash))
}

/// The address of a collaboration server. What it may contain needs no escapes in a query.
fn is_server(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("wss://").or_else(|| text.strip_prefix("ws://")) else { return false };
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    let (host, port) = authority.split_once(':').unwrap_or((authority, "0"));
    let plain = |text: &str, more: &str| text.chars().all(|c| c.is_ascii_alphanumeric() || more.contains(c));
    text.len() <= 256 && !host.is_empty() && plain(host, ".-") && plain(path, "._~/-")
        && (1..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit())
}

/// An AppImage and a staged folder have no installer, so the app tells the desktop itself that it
/// takes these links. The entry follows the app when it moves. The .deb brings an entry of its own.
#[cfg(all(unix, not(target_os = "macos")))]
pub fn register() {
    const NAME: &str = "org.openindustryproject.native.desktop";
    let write = || -> Option<()> {
        // The program inside an AppImage is on a mount that ends with it.
        let exe = match std::env::var_os("APPIMAGE").filter(|p| !p.is_empty()) {
            Some(image) => std::path::PathBuf::from(image),
            None => std::env::current_exe().ok()?,
        };
        if exe.with_file_name("release.json").exists() { return None; }
        let entry = desktop_entry(exe.to_str()?)?;
        let data = std::env::var_os("XDG_DATA_HOME").filter(|p| !p.is_empty()).map(std::path::PathBuf::from)
            .or_else(|| Some(std::path::PathBuf::from(std::env::var_os("HOME")?).join(".local/share")))?;
        let file = data.join("applications").join(NAME);
        if std::fs::read_to_string(&file).is_ok_and(|old| old == entry) { return None; }
        std::fs::create_dir_all(file.parent()?).ok()?;
        std::fs::write(&file, entry).ok()
    };
    if write().is_some() {
        std::thread::spawn(|| {
            let _ = std::process::Command::new("xdg-mime").args(["default", NAME, "x-scheme-handler/openindustry"]).status();
        });
    }
}

/// None for a path that would need the format's escapes.
#[cfg(any(test, all(unix, not(target_os = "macos"))))]
fn desktop_entry(exe: &str) -> Option<String> {
    if exe.contains(|c: char| "\"`$\\%".contains(c) || c.is_control()) { return None; }
    Some(format!(
        "[Desktop Entry]\nType=Application\nName=Open Industry Project\nExec=\"{exe}\" %u\nNoDisplay=true\nMimeType=x-scheme-handler/openindustry;\n"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const EDIT: &str = "e-0f8fad5b-d9cb-469f-a165-70867728950e";

    fn query(link: &str) -> Option<String> {
        Link::parse(link).map(|link| link.query)
    }

    #[test]
    fn a_link_opens_the_app_a_room_or_a_hand_over() {
        let view = format!("r-{}", "a".repeat(64));
        for bare in ["openindustry://open", "openindustry://open/", "OpenIndustry://Open"] {
            assert_eq!(query(bare).as_deref(), Some(""));
        }
        assert_eq!(query(&format!("openindustry://open?room={EDIT}")), Some(format!("room={EDIT}")));
        assert_eq!(query(&format!("openindustry://open/?room={view}&view=1")), Some(format!("room={view}&view=1")));
        assert_eq!(query(&format!("openindustry://open?handoff={EDIT}&server=ws%3A%2F%2F10.0.0.5%3A1234")),
            Some(format!("handoff={EDIT}&server=ws://10.0.0.5:1234")));
        let link = Link::parse(&format!("openindustry://open?room={EDIT}")).unwrap();
        assert!(link.is_open(&format!("http://127.0.0.1:28173/app/?webgpu&room={EDIT}")));
        assert!(!link.is_open("http://127.0.0.1:28173/app/?scene=demo"));
        assert!(!Link::parse("openindustry://open").unwrap().is_open("http://127.0.0.1:28173/app/"));
    }

    #[test]
    fn anything_else_is_ignored() {
        for bad in [
            format!("openindustry://folder?room={EDIT}"),
            format!("openindustry://open/../x?room={EDIT}"),
            format!("openindustry://open?room={}", EDIT.to_uppercase()),
            format!("openindustry://open?room={EDIT}&handoff={EDIT}"),
            format!("openindustry://open?room={EDIT}&x={}", "y".repeat(600)),
            format!("openindustry://open?room={EDIT}%26scene=demo"),
            format!("openindustry://open?room={EDIT}&server=https://example.org"),
            format!("openindustry://open?room={EDIT}&server=wss://a@example.org"),
            format!("openindustry://open?room={EDIT}&server=wss://example.org/%26room=1"),
            format!("openindustry://open?handoff=r-{}", "a".repeat(64)),
            format!("https://open?room={EDIT}"),
            "openindustry://open?room=legacy".into(), "openindustry://open?handoff=".into(),
            "openindustry://open?server=wss://example.org".into(), "openindustry:open".into(), "öpenindustry://open".into(),
        ] {
            assert_eq!(query(&bad), None, "{bad}");
        }
    }

    #[test]
    fn a_link_brings_no_other_arguments() {
        let ok = |args: &[&str]| check(args.iter().map(|a| a.to_string())).is_ok();
        assert!(ok(&["app"]) && ok(&["app", "--project", "C:\\Line A"]) && ok(&["app", "--bench", "x", "openindustry://open"]));
        assert!(!ok(&["app", "openindustry://open", "--gpu-launcher=x"]));
        assert!(!ok(&["app", "openindustry://open\" --gpu-launcher=x"]));
    }

    #[test]
    fn the_linux_entry_quotes_the_program() {
        assert!(desktop_entry("/opt/Open Industry/oip-native").unwrap().contains("\nExec=\"/opt/Open Industry/oip-native\" %u\n"));
        assert_eq!(desktop_entry("/opt/a\"b"), None);
        assert_eq!(desktop_entry("/opt/a\nExec=x"), None);
    }
}
