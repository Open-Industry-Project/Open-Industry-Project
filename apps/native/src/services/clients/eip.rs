//! EtherNet/IP to a Logix or Micro800 controller through libplctag (scripts/lib/nativePlctag.mjs fetches it).
//! The library opens the session, packs requests and reconnects on its own thread. src/core/io/eip.ts says
//! what each value means.
//!
//! Every request starts with a timeout of 0, which returns at once, and is then watched. So all requests of a
//! cycle travel together, and one time limit covers them.
use super::*;
use std::{
    ffi::{CStr, CString, c_char, c_int},
    path::PathBuf,
};

functions! {"C",
    create = b"plc_tag_create\0": (*const c_char, c_int) -> i32;
    destroy = b"plc_tag_destroy\0": (i32) -> c_int;
    abort = b"plc_tag_abort\0": (i32) -> c_int;
    status = b"plc_tag_status\0": (i32) -> c_int;
    read = b"plc_tag_read\0": (i32, c_int) -> c_int;
    write = b"plc_tag_write\0": (i32, c_int) -> c_int;
    decode_error = b"plc_tag_decode_error\0": (c_int) -> *const c_char;
    size = b"plc_tag_get_size\0": (i32) -> c_int;
    get_raw = b"plc_tag_get_raw_bytes\0": (i32, c_int, *mut u8, c_int) -> c_int;
    set_raw = b"plc_tag_set_raw_bytes\0": (i32, c_int, *const u8, c_int) -> c_int;
    int_attribute = b"plc_tag_get_int_attribute\0": (i32, *const c_char, c_int) -> c_int;
    bytes_attribute = b"plc_tag_get_byte_array_attribute\0": (i32, *const c_char, *mut u8, c_int) -> c_int;
    get_bit = b"plc_tag_get_bit\0": (i32, c_int) -> c_int;
    set_bit = b"plc_tag_set_bit\0": (i32, c_int, c_int) -> c_int;
}

const OK: c_int = 0;
const PENDING: c_int = 1;
const BAD_PARAM: c_int = -7;
const TIMEOUT: c_int = -32;
/// How often a request is looked at. Short against the 20 ms cycle.
const LOOK: Duration = Duration::from_millis(2);
/// The editor has switched the outputs off by then.
const ANSWER: Duration = Duration::from_secs(1);
/// One listing carries the name of every tag.
const LISTING: Duration = Duration::from_secs(10);

const LIBRARY: &str = if cfg!(windows) {
    "plctag.dll"
} else if cfg!(target_os = "macos") {
    "libplctag.dylib"
} else {
    "libplctag.so"
};

fn library_path() -> PathBuf {
    if let Some(path) = std::env::var_os("OIP_LIBPLCTAG") {
        return path.into();
    }
    if cfg!(test) {
        return Path::new(env!("CARGO_MANIFEST_DIR")).join("target/libplctag-2.7.3").join(LIBRARY);
    }
    std::env::current_exe().unwrap_or_default().with_file_name(LIBRARY)
}

/// The library, loaded on first use.
fn api() -> Result<&'static Api, String> {
    static API: OnceLock<Result<Api, String>> = OnceLock::new();
    API.get_or_init(|| {
        let path = library_path();
        let load = || {
            if !path.is_file() {
                return Err(format!("{} is missing", path.display()));
            }
            // SAFETY: The signatures are those of libplctag.h 2.x.
            let api = unsafe { Api::from_library(load_library(&path)?)? };
            // raw_tag_type_bytes, which tells the type of a tag, needs 2.6.
            let version = |part: &CStr| unsafe { (api.int_attribute)(0, part.as_ptr(), 0) };
            let (major, minor) = (version(c"version_major"), version(c"version_minor"));
            if major != 2 || minor < 6 {
                return Err(format!("libplctag {major}.{minor} is too old, 2.6 or later is needed"));
            }
            Ok(api)
        };
        load().map_err(|e| format!("EtherNet/IP needs libplctag, which the app could not load ({e})"))
    })
    .as_ref()
    .map_err(Clone::clone)
}

struct Target {
    gateway: String,
    path: String,
    plc: &'static str,
}

/// The target from the page. Its parts go into the attribute string of libplctag as they are, so nothing that
/// could add an attribute gets through.
fn target(options: &Value) -> Result<Target, String> {
    let gateway = options["gateway"].as_str().unwrap_or("");
    let path = options["path"].as_str().unwrap_or("");
    let (host, port) = gateway.split_once(':').unwrap_or((gateway, "44818"));
    let host_ok = !host.is_empty()
        && host.len() <= 253
        && host.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c));
    let digits = |text: &str, most: usize| (1..=most).contains(&text.len()) && text.bytes().all(|c| c.is_ascii_digit());
    if !host_ok || !digits(port, 5) || port.parse::<u16>().is_err() {
        let name = if gateway.is_empty() { "an empty address" } else { gateway };
        return Err(format!("{name} is not a host name or IP address"));
    }
    if !path.is_empty() && !path.split(',').all(|part| digits(part, 3)) {
        return Err(format!("{path} is not a path (like 1,0: the backplane, then the controller's slot)"));
    }
    let plc = match options.get("family").map_or(Some("logix"), Value::as_str) {
        Some("logix") => "ControlLogix",
        Some("micro800") if path.is_empty() => "Micro800",
        Some("micro800") => return Err("a Micro800 takes no path: give the address of the controller itself".into()),
        _ => return Err("this link knows the controller families logix and micro800".into()),
    };
    Ok(Target { gateway: gateway.into(), path: path.into(), plc })
}

/// A tag name that can go into the attribute string.
fn name_ok(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"_:.[],".contains(&c))
}

struct Tag {
    handle: i32,
    /// A member of an integer (`Status.3`). The library knows which bit from the name.
    bit: bool,
    cip: Option<u8>,
}

/// How many bytes a value of this CIP type has, for the types that a scene's values travel as.
pub(super) fn width(cip: u8) -> Option<usize> {
    Some(match cip {
        0xc1 | 0xc2 | 0xc6 => 1,
        0xc3 | 0xc7 => 2,
        0xc4 | 0xc8 | 0xca => 4,
        0xcb => 8,
        _ => return None,
    })
}

/// A value in the byte order of the wire, which is little-endian for every one of these types.
pub(super) fn encode(cip: u8, value: &Value) -> Option<Vec<u8>> {
    let n = number(value);
    Some(match cip {
        0xc1 => vec![u8::from(truth(value))],
        0xc2 => (n as i8).to_le_bytes().to_vec(),
        0xc3 => (n as i16).to_le_bytes().to_vec(),
        0xc4 => (n as i32).to_le_bytes().to_vec(),
        0xc6 => vec![n as u8],
        0xc7 => (n as u16).to_le_bytes().to_vec(),
        0xc8 => (n as u32).to_le_bytes().to_vec(),
        0xca => (n as f32).to_le_bytes().to_vec(),
        0xcb => n.to_le_bytes().to_vec(),
        _ => return None,
    })
}

pub(super) fn decode(cip: u8, b: &[u8; 8]) -> Value {
    match cip {
        0xc1 => json!(b[0] != 0),
        0xc2 => json!(b[0] as i8),
        0xc3 => json!(i16::from_le_bytes([b[0], b[1]])),
        0xc4 => json!(i32::from_le_bytes([b[0], b[1], b[2], b[3]])),
        0xc6 => json!(b[0]),
        0xc7 => json!(u16::from_le_bytes([b[0], b[1]])),
        0xc8 => json!(u32::from_le_bytes([b[0], b[1], b[2], b[3]])),
        0xca => json!(f32::from_le_bytes([b[0], b[1], b[2], b[3]])),
        0xcb => json!(f64::from_le_bytes(*b)),
        _ => Value::Null,
    }
}

/// The entries of a tag listing, back to back: instance id (u32), symbol type (u16), element size (u16), three
/// dimensions (u32 each), the length of the name (u16) and the name. One that is cut short ends the list.
fn parse_listing(mut bytes: &[u8]) -> Vec<(String, u16)> {
    let mut tags = Vec::new();
    while bytes.len() >= 22 {
        let end = 22 + usize::from(u16::from_le_bytes([bytes[20], bytes[21]]));
        if end > bytes.len() {
            break;
        }
        let name = bytes[22..end].iter().map(|c| char::from(*c)).collect();
        tags.push((name, u16::from_le_bytes([bytes[4], bytes[5]])));
        bytes = &bytes[end..];
    }
    tags
}

pub(super) struct Link {
    api: &'static Api,
    /// The attributes of the controller.
    base: String,
    tags: Mutex<HashMap<String, Tag>>,
    closed: AtomicBool,
}

impl Client for Link {
    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.release(&mut self.tags.lock().unwrap());
    }
}

impl Link {
    fn new(target: &Target) -> Result<Self, String> {
        let path = if target.path.is_empty() { String::new() } else { format!("&path={}", target.path) };
        Ok(Self {
            api: api()?,
            base: format!("protocol=ab-eip&gateway={}{path}&plc={}", target.gateway, target.plc),
            tags: Mutex::default(),
            closed: AtomicBool::new(false),
        })
    }

    fn closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn release(&self, tags: &mut HashMap<String, Tag>) {
        for (_, tag) in tags.drain() {
            unsafe { (self.api.destroy)(tag.handle) };
        }
    }

    fn create(&self, attributes: &str) -> i32 {
        CString::new(format!("{}{attributes}", self.base))
            .map_or(BAD_PARAM, |text| unsafe { (self.api.create)(text.as_ptr(), 0) })
    }

    /// Wait for these requests. A handle below zero is a request that failed at once, with its status. A
    /// request that takes too long is aborted.
    fn settle(&self, handles: &[i32], limit: Duration) -> Vec<c_int> {
        let end = Instant::now() + limit;
        let mut status: Vec<_> = handles.iter().map(|h| if *h < 0 { *h } else { PENDING }).collect();
        loop {
            for (status, handle) in status.iter_mut().zip(handles).filter(|(status, _)| **status == PENDING) {
                *status = unsafe { (self.api.status)(*handle) };
            }
            if !status.contains(&PENDING) || self.closed() {
                return status;
            }
            if Instant::now() > end {
                for (status, handle) in status.iter_mut().zip(handles).filter(|(status, _)| **status == PENDING) {
                    unsafe { (self.api.abort)(*handle) };
                    *status = TIMEOUT;
                }
                return status;
            }
            thread::sleep(LOOK);
        }
    }

    /// `ok`, or the library's name for what went wrong.
    fn say(&self, status: c_int) -> String {
        if status == OK {
            return "ok".into();
        }
        unsafe { CStr::from_ptr((self.api.decode_error)(status)) }.to_string_lossy().into_owned()
    }

    /// Begin a read or a write. The handle, or the status if it failed at once.
    fn begin(&self, request: unsafe extern "C" fn(i32, c_int) -> c_int, handle: i32) -> i32 {
        match unsafe { request(handle, 0) } {
            OK | PENDING => handle,
            failed => failed,
        }
    }

    /// A handle for each tag, read once, which is how the controller tells its type. The handles of an earlier
    /// bind go first: a controller that was downloaded again may have other tags.
    fn bind(&self, wanted: &[Value]) -> Value {
        let mut tags = self.tags.lock().unwrap();
        self.release(&mut tags);
        if self.closed() {
            return error(NOT_CONNECTED);
        }
        let name = |tag: &Value| tag["name"].as_str().unwrap_or("").to_string();
        let handles: Vec<_> = wanted
            .iter()
            .map(|tag| match name(tag) {
                name if name_ok(&name) => self.create(&format!("&elem_count=1&name={name}")),
                _ => BAD_PARAM,
            })
            .collect();
        let created = self.settle(&handles, ANSWER);
        let reading: Vec<_> = handles
            .iter()
            .zip(&created)
            .map(|(handle, status)| if *status == OK { self.begin(self.api.read, *handle) } else { -1 })
            .collect();
        let read = self.settle(&reading, ANSWER);
        let mut answer = Vec::new();
        for (i, tag) in wanted.iter().enumerate() {
            let status = if created[i] == OK { read[i] } else { created[i] };
            let mut cip = None;
            if status == OK {
                let mut bytes = [0u8; 4];
                let attribute = c"raw_tag_type_bytes".as_ptr();
                let count = unsafe { (self.api.bytes_attribute)(handles[i], attribute, bytes.as_mut_ptr(), 4) };
                cip = (count >= 1).then_some(bytes[0]);
            }
            answer.push(json!({"status":self.say(status),"cip":cip}));
            if handles[i] >= 0 {
                let new = Tag { handle: handles[i], bit: tag["bit"] == true, cip };
                if let Some(same) = tags.insert(name(tag), new) {
                    unsafe { (self.api.destroy)(same.handle) };
                }
            }
        }
        json!({"error":"","tags":answer})
    }

    fn set(&self, tag: &Tag, value: &Value) -> c_int {
        if tag.bit {
            return unsafe { (self.api.set_bit)(tag.handle, 0, truth(value).into()) };
        }
        let Some(bytes) = tag.cip.and_then(|cip| encode(cip, value)) else { return BAD_PARAM };
        unsafe { (self.api.set_raw)(tag.handle, 0, bytes.as_ptr(), bytes.len() as c_int) }
    }

    fn get(&self, tag: &Tag) -> Result<Value, c_int> {
        if tag.bit {
            return match unsafe { (self.api.get_bit)(tag.handle, 0) } {
                failed if failed < 0 => Err(failed),
                bit => Ok(json!(bit == 1)),
            };
        }
        let cip = tag.cip.ok_or(BAD_PARAM)?;
        let (mut bytes, width) = ([0u8; 8], width(cip).ok_or(BAD_PARAM)?);
        match unsafe { (self.api.get_raw)(tag.handle, 0, bytes.as_mut_ptr(), width as c_int) } {
            OK => Ok(decode(cip, &bytes)),
            failed => Err(failed),
        }
    }

    /// One cycle: every write and every read together.
    fn exchange(&self, writes: &[Value], reads: &[Value]) -> Value {
        let tags = self.tags.lock().unwrap();
        let tag = |name: &Value| {
            tags.get(name.as_str().unwrap_or("")).filter(|tag| tag.bit || tag.cip.and_then(width).is_some())
        };
        let writing = writes.iter().map(|write| {
            let Some(tag) = tag(&write["name"]) else { return BAD_PARAM };
            match self.set(tag, &write["value"]) {
                OK => self.begin(self.api.write, tag.handle),
                failed => failed,
            }
        });
        let mut handles: Vec<_> = writing.collect();
        handles.extend(reads.iter().map(|name| tag(name).map_or(BAD_PARAM, |tag| self.begin(self.api.read, tag.handle))));
        let status = self.settle(&handles, ANSWER);
        if self.closed() {
            return error(NOT_CONNECTED);
        }
        let (wrote, read) = status.split_at(writes.len());
        let values = reads.iter().zip(read).map(|(name, status)| {
            let value = if *status == OK { tag(name).map_or(Err(BAD_PARAM), |tag| self.get(tag)) } else { Err(*status) };
            match value {
                Ok(value) => json!({"value":value,"status":"ok"}),
                Err(status) => json!({"value":null,"status":self.say(status)}),
            }
        });
        json!({
            "error": "",
            "writes": wrote.iter().map(|status| self.say(*status)).collect::<Vec<_>>(),
            "reads": values.collect::<Vec<_>>(),
        })
    }

    /// Every tag of the controller with its symbol type, then those of each program (`Program:Main.Run`). A
    /// program that does not list its tags is left out.
    fn tags(&self) -> Value {
        let mut listed = match &self.listings(&["@tags".into()])[0] {
            Ok(tags) => tags.clone(),
            Err(status) => return json!({"error":"","status":self.say(*status)}),
        };
        let programs: Vec<_> = listed
            .iter()
            .filter(|(name, _)| name.strip_prefix("Program:").is_some_and(|rest| !rest.contains(':') && name_ok(rest)))
            .map(|(name, _)| name.clone())
            .collect();
        listed.retain(|(name, _)| !name.contains(':'));
        let names: Vec<_> = programs.iter().map(|program| format!("{program}.@tags")).collect();
        for (program, tags) in programs.iter().zip(self.listings(&names)) {
            listed.extend(tags.unwrap_or_default().into_iter().map(|(name, kind)| (format!("{program}.{name}"), kind)));
        }
        let tags: Vec<_> = listed.iter().map(|(name, kind)| json!({"name":name,"type":kind})).collect();
        json!({"error":"","status":"ok","tags":tags})
    }

    fn listings(&self, names: &[String]) -> Vec<Result<Vec<(String, u16)>, c_int>> {
        let handles: Vec<_> = names.iter().map(|name| self.create(&format!("&name={name}"))).collect();
        let created = self.settle(&handles, LISTING);
        let reading: Vec<_> = handles
            .iter()
            .zip(created)
            .map(|(handle, status)| match status {
                OK => self.begin(self.api.read, *handle),
                PENDING => TIMEOUT,
                failed => failed,
            })
            .collect();
        let read = self.settle(&reading, LISTING);
        let mut listings = Vec::new();
        for (handle, status) in handles.into_iter().zip(read) {
            listings.push(if status == OK {
                let mut bytes = vec![0; unsafe { (self.api.size)(handle) }.max(0) as usize];
                match unsafe { (self.api.get_raw)(handle, 0, bytes.as_mut_ptr(), bytes.len() as c_int) } {
                    OK => Ok(parse_listing(&bytes)),
                    failed => Err(failed),
                }
            } else {
                Err(status)
            });
            if handle >= 0 {
                unsafe { (self.api.destroy)(handle) };
            }
        }
        listings
    }
}

impl Page {
    pub(super) fn eip_call(self: &Arc<Self>, call: &str, link: u64, generation: u64, options: &Value) -> Value {
        if call == "open" {
            let target = match target(options) {
                Ok(target) => target,
                Err(why) => return error(why),
            };
            let question = format!("Connect to the EtherNet/IP controller at {}?", target.gateway);
            return self.open_client(|c| &c.eip, (link, generation), &question, || {
                Link::new(&target).map(|link| (Arc::new(link), error(""))).map_err(error)
            });
        }
        let Some(link) = self.clients.eip.get(link) else { return error(NOT_CONNECTED) };
        match call {
            "bind" => link.bind(list(&options["tags"])),
            "exchange" => link.exchange(list(&options["writes"]), list(&options["reads"])),
            "tags" => link.tags(),
            _ => error("Unknown EtherNet/IP call"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::call;
    use super::*;
    use crate::services::tests::{ALONE, PERSON};
    use std::{
        net::TcpListener,
        process::{Child, Command, Stdio},
    };

    /// libplctag's own Logix simulator, a separate program.
    struct AbServer(Child);
    impl Drop for AbServer {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn free_port() -> u16 {
        TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port()
    }

    fn ab_server(port: u16, controller: &[&str]) -> AbServer {
        let program = library_path().with_file_name(if cfg!(windows) { "ab_server.exe" } else { "ab_server" });
        let child = Command::new(&program)
            .args(controller)
            .arg(format!("--port={port}"))
            .args(["Eye:BOOL[1]", "Run:BOOL[1]", "Count:DINT[1]", "Level:INT[1]", "Speed:REAL[1]", "Lane:DINT[4]"].map(|tag| format!("--tag={tag}")))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap_or_else(|e| panic!("{}: {e}. Run node scripts/lib/nativePlctag.mjs", program.display()));
        let end = Instant::now() + Duration::from_secs(10);
        while TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(Instant::now() < end, "ab_server did not start");
            thread::sleep(Duration::from_millis(20));
        }
        AbServer(child)
    }
    use std::net::TcpStream;

    const LOGIX: &[&str] = &["--plc=ControlLogix", "--path=1,0"];

    fn reads(answer: &Value) -> Vec<Value> {
        list(&answer["reads"]).iter().map(|read| if read["status"] == "ok" { read["value"].clone() } else { read["status"].clone() }).collect()
    }

    #[test]
    fn a_logix_link_carries_each_type_both_ways_and_recovers() {
        let _alone = ALONE.lock().unwrap();
        *PERSON.lock().unwrap() = (true, 0);
        let (page, rx) = Page::new("test");
        let port = free_port();
        let plc = ab_server(port, LOGIX);
        let eip = |name: &str, options: Value| call(&page, &rx, "eip", name, options);
        let open = || eip("open", json!({"gateway":format!("127.0.0.1:{port}"),"path":"1,0","family":"logix"}));
        assert_eq!(open(), json!({"error":""}));
        let tags = json!({"tags":[
            {"name":"Eye","bit":false},{"name":"Run","bit":false},{"name":"Count","bit":false},{"name":"Level","bit":false},
            {"name":"Speed","bit":false},{"name":"Lane[2]","bit":false},{"name":"Count.3","bit":true},{"name":"Missing","bit":false},
            {"name":"Eye&plc=x","bit":false},
        ]});
        let bound = eip("bind", tags.clone());
        let found: Vec<_> = list(&bound["tags"]).iter().map(|tag| (tag["status"].as_str().unwrap(), tag["cip"].as_u64())).collect();
        let bad = ("PLCTAG_ERR_BAD_PARAM", None);
        assert_eq!(found, [
            ("ok", Some(0xc1)), ("ok", Some(0xc1)), ("ok", Some(0xc4)), ("ok", Some(0xc3)), ("ok", Some(0xca)),
            ("ok", Some(0xc4)), ("ok", Some(0xc4)), bad, bad,
        ]);
        let wrote = eip("exchange", json!({"writes":[
            {"name":"Eye","value":true},{"name":"Count","value":-70000},{"name":"Level","value":-1234},
            {"name":"Speed","value":-1.25},{"name":"Lane[2]","value":2147483647},
        ],"reads":[]}));
        assert_eq!(wrote["writes"], json!(["ok", "ok", "ok", "ok", "ok"]));
        let all = json!({"writes":[],"reads":["Eye","Run","Count","Level","Speed","Lane[2]","Nobody"]});
        assert_eq!(reads(&eip("exchange", all)), [
            json!(true), json!(false), json!(-70000), json!(-1234), json!(-1.25), json!(2147483647), json!("PLCTAG_ERR_BAD_PARAM"),
        ]);
        // A bit of an integer leaves its other bits alone.
        eip("exchange", json!({"writes":[{"name":"Count","value":33}],"reads":[]}));
        eip("exchange", json!({"writes":[{"name":"Count.3","value":true}],"reads":[]}));
        assert_eq!(reads(&eip("exchange", json!({"writes":[],"reads":["Count","Count.3"]}))), [json!(41), json!(true)]);

        let start = Instant::now();
        for i in 0..20 {
            eip("exchange", json!({"writes":[{"name":"Eye","value":i % 2 == 0}],"reads":["Run","Speed"]}));
        }
        assert!(start.elapsed() < Duration::from_secs(2), "20 cycles took {:?}", start.elapsed());

        let listed = eip("tags", json!({}));
        assert_eq!(listed["status"], "ok");
        let mut names: Vec<_> = list(&listed["tags"]).iter().map(|tag| (tag["name"].as_str().unwrap(), tag["type"].as_u64().unwrap())).collect();
        names.sort();
        assert_eq!(names, [("Count", 0xc4), ("Eye", 0xc1), ("Lane", 0x20c4), ("Level", 0xc3), ("Run", 0xc1), ("Speed", 0xca)]);

        // The controller goes silent. The cycle ends in time for the editor to say so.
        drop(plc);
        let start = Instant::now();
        let gone = reads(&eip("exchange", json!({"writes":[],"reads":["Eye"]})));
        assert!(gone[0].as_str().unwrap().starts_with("PLCTAG_ERR"), "{gone:?}");
        assert!(start.elapsed() < Duration::from_millis(1500));
        // It comes back with an empty table. Binding again is all it takes.
        let _plc = ab_server(port, LOGIX);
        let end = Instant::now() + Duration::from_secs(10);
        while eip("bind", tags.clone())["tags"][0]["status"] != "ok" {
            assert!(Instant::now() < end, "the link did not recover");
            thread::sleep(Duration::from_millis(200));
        }
        assert_eq!(reads(&eip("exchange", json!({"writes":[],"reads":["Eye"]}))), [json!(false)]);
        assert_eq!(PERSON.lock().unwrap().1, 1);

        eip("close", json!({}));
        assert_eq!(eip("exchange", json!({"writes":[],"reads":["Eye"]}))["error"], NOT_CONNECTED);
        // The answer covers another open of the same controller.
        assert_eq!(open()["error"], "");
        assert_eq!(PERSON.lock().unwrap().1, 1);
        page.close();
    }

    #[test]
    fn a_micro800_is_reached_without_a_path() {
        let port = free_port();
        let _plc = ab_server(port, &["--plc=Micro800"]);
        let options = json!({"gateway":format!("127.0.0.1:{port}"),"path":"","family":"micro800"});
        let link = Link::new(&target(&options).unwrap()).unwrap();
        assert_eq!(link.bind(&[json!({"name":"Level"})])["tags"][0], json!({"status":"ok","cip":0xc3}));
        let answer = link.exchange(&[json!({"name":"Level","value":7})], &[]);
        assert_eq!(answer["writes"], json!(["ok"]));
        assert_eq!(reads(&link.exchange(&[], &[json!("Level")])), [json!(7)]);
        link.close();
    }

    #[test]
    fn nothing_at_the_address_is_an_answer_in_time() {
        let options = json!({"gateway":format!("127.0.0.1:{}", free_port()),"path":"1,0"});
        let link = Link::new(&target(&options).unwrap()).unwrap();
        let start = Instant::now();
        let status = link.bind(&[json!({"name":"Eye"})])["tags"][0]["status"].clone();
        assert!(status.as_str().unwrap().starts_with("PLCTAG_ERR"), "{status}");
        assert!(start.elapsed() < Duration::from_millis(1500));
        link.close();
    }

    #[test]
    fn a_target_cannot_add_attributes() {
        for gateway in ["", "10.0.0.1&name=x", "10.0.0.1:", "10.0.0.1:99999", "a b", "10.0.0.1:1:2"] {
            assert!(target(&json!({"gateway":gateway,"path":"1,0"})).is_err(), "{gateway}");
        }
        for path in ["1,", "1&plc=x", "1,0000", "a"] {
            assert!(target(&json!({"gateway":"plc-1.local","path":path})).is_err(), "{path}");
        }
        assert!(target(&json!({"gateway":"10.0.0.1","path":"1,0","family":"micro800"})).is_err());
        assert!(target(&json!({"gateway":"10.0.0.1","path":"","family":"plc5"})).is_err());
        assert_eq!(target(&json!({"gateway":"plc-1.local:44818","path":"1,0"})).unwrap().plc, "ControlLogix");
    }

    #[test]
    fn a_listing_that_is_cut_short_keeps_what_came_before() {
        let entry = |name: &str, kind: u16| {
            let mut bytes = vec![0; 22];
            bytes[4..6].copy_from_slice(&kind.to_le_bytes());
            bytes[20..22].copy_from_slice(&(name.len() as u16).to_le_bytes());
            bytes.extend(name.bytes());
            bytes
        };
        let bytes = [entry("Eye", 0xc1), entry("Program:Main", 0x1068), entry("Recipe", 0x8f21)].concat();
        let all = [("Eye".to_string(), 0xc1), ("Program:Main".into(), 0x1068), ("Recipe".into(), 0x8f21)];
        assert_eq!(parse_listing(&bytes), all);
        assert_eq!(parse_listing(&bytes[..bytes.len() - 2]), all[..2]);
    }
}
