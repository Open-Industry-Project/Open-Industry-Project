//! ADS to a TwinCAT runtime, through the TcAdsDll that TwinCAT installs on this PC. A local client hands its
//! requests to TwinCAT's router, which owns the routes and any secured connection to the PLC. The app ships
//! none of it, so ADS works on Windows only. src/core/io/ads.ts says what each code and value means.
//!
//! A cycle is two sum commands, one with every write and one with every read, so it takes two round trips
//! however many symbols a scene has.
use super::*;
use std::path::PathBuf;

#[repr(C, packed)]
#[derive(Clone, Copy, Default)]
struct AmsAddr {
    net_id: [u8; 6],
    port: u16,
}

functions! {"system",
    port_open = b"AdsPortOpenEx\0": () -> i32;
    port_close = b"AdsPortCloseEx\0": (i32) -> i32;
    local_address = b"AdsGetLocalAddressEx\0": (i32, *mut AmsAddr) -> i32;
    set_timeout = b"AdsSyncSetTimeoutEx\0": (i32, i32) -> i32;
    read = b"AdsSyncReadReqEx2\0": (i32, *const AmsAddr, u32, u32, u32, *mut u8, *mut u32) -> i32;
    write = b"AdsSyncWriteReqEx\0": (i32, *const AmsAddr, u32, u32, u32, *const u8) -> i32;
    read_write = b"AdsSyncReadWriteReqEx2\0": (i32, *const AmsAddr, u32, u32, u32, *mut u8, u32, *const u8, *mut u32) -> i32;
}

/// How long the router waits for an answer. A write and a read then end near the editor's 1 s limit.
const ANSWER_MS: i32 = 500;
/// The symbol table comes in one answer.
const UPLOAD_MS: i32 = 5000;
/// A larger symbol table is refused.
const MAX_UPLOAD: u32 = 64 * 1024 * 1024;
/// ADS allows this many requests in one sum command.
const MAX_SUM: usize = 500;

const HANDLE_BY_NAME: u32 = 0xf003;
const VALUE_BY_HANDLE: u32 = 0xf005;
const RELEASE_HANDLE: u32 = 0xf006;
const INFO_BY_NAME: u32 = 0xf009;
const UPLOAD: u32 = 0xf00b;
const UPLOAD_INFO: u32 = 0xf00f;
const SUM_READ: u32 = 0xf080;
const SUM_WRITE: u32 = 0xf081;

/// A runtime too old for sum commands answers this. It then gets one request per symbol.
const NOT_SUPPORTED: u32 = 0x701;
/// The table grew after its size was read, or an answer was cut short.
const INVALID_SIZE: u32 = 0x705;
const NO_SYMBOL: u32 = 0x710;

/// The PLC did not answer, so the rest of the requests would only wait as long.
fn silent(code: u32) -> bool {
    matches!(code, 0x6 | 0x7 | 0x745 | 0x748 | 0x749)
}

/// The path that TwinCAT's setup wrote to the registry. It names a file inside `<root>\3.1\System`.
#[cfg(windows)]
fn registered() -> Option<PathBuf> {
    use windows_sys::{
        Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_ANY, RegGetValueW},
        w,
    };
    let mut text = [0u16; 1024];
    let mut size = size_of_val(&text) as u32;
    // SAFETY: `size` is the length of `text` in bytes.
    let code = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!("SOFTWARE\\WOW6432Node\\Beckhoff\\TwinCAT3\\System"),
            w!("ConnectionProvider"),
            RRF_RT_ANY,
            std::ptr::null_mut(),
            text.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if code != 0 {
        return None;
    }
    let text = String::from_utf16_lossy(&text);
    let (root, _) = text.split_once("\\3.1\\System\\")?;
    Some(Path::new(root).join("Common64\\TcAdsDll.dll"))
}
#[cfg(not(windows))]
fn registered() -> Option<PathBuf> {
    None
}

pub(super) const WINDOWS_ONLY: &str = "ADS goes through TwinCAT's router, which runs on Windows";

fn load() -> Result<Api, String> {
    // A test must not reach the TwinCAT of the computer it runs on.
    if cfg!(test) {
        panic!("set a test runtime first");
    }
    if !cfg!(windows) {
        return Err(WINDOWS_ONLY.into());
    }
    let path = if let Some(path) = std::env::var_os("OIP_TCADSDLL_PATH").map(PathBuf::from) {
        // A path set by hand is the only one tried.
        if !path.is_file() {
            return Err(format!("ADS needs TwinCAT's TcAdsDll, and OIP_TCADSDLL_PATH names a file that is not there ({})", path.display()));
        }
        path
    } else {
        let usual = ["C:\\Program Files (x86)", "C:\\Program Files"]
            .map(|root| Path::new(root).join("Beckhoff\\TwinCAT\\Common64\\TcAdsDll.dll"));
        registered().into_iter().chain(usual).find(|path| path.is_file()).ok_or(
            "ADS needs TwinCAT's router on this PC, and TwinCAT is not installed (TcAdsDll.dll was not found). Install TwinCAT 3 (the engineering, the runtime, or the ADS setup alone), or set OIP_TCADSDLL_PATH",
        )?
    };
    // SAFETY: The signatures are those of the ADS documentation.
    load_library(&path)
        .and_then(|library| unsafe { Api::from_library(library) })
        .map_err(|e| format!("could not load TwinCAT's TcAdsDll ({}): {e}", path.display()))
}

static API: OnceLock<Result<Api, String>> = OnceLock::new();

/// Six numbers, like 192.168.1.20.1.1.
fn net_id(text: &str) -> Option<[u8; 6]> {
    let parts: Option<Vec<u8>> = text
        .split('.')
        .map(|part| part.parse().ok().filter(|_| part.len() <= 3 && part.bytes().all(|c| c.is_ascii_digit())))
        .collect();
    parts?.try_into().ok()
}

fn dotted(id: [u8; 6]) -> String {
    id.map(|n| n.to_string()).join(".")
}

/// The CIP code of an ADS type, for the values of eip.rs. Both protocols hold them the same way.
fn cip(ads_type: u32) -> Option<u8> {
    Some(match ads_type {
        33 => 0xc1,
        16 => 0xc2,
        17 => 0xc6,
        2 => 0xc3,
        18 => 0xc7,
        3 => 0xc4,
        19 => 0xc8,
        4 => 0xca,
        5 => 0xcb,
        _ => return None,
    })
}

fn word(bytes: &[u8], at: usize) -> u32 {
    bytes.get(at..at + 4).map_or(0, |b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

/// ADS names are Latin-1.
fn latin(bytes: &[u8]) -> String {
    bytes.iter().map(|c| char::from(*c)).collect()
}

struct Entry {
    name: String,
    type_name: String,
    ads_type: u32,
    size: u32,
}

/// An AdsSymbolEntry: its length, group, offset, size, type and flags (u32 each), the lengths of the name, the
/// type name and the comment (u16 each), then those texts, each with a zero after it.
fn parse_entry(bytes: &[u8]) -> Option<Entry> {
    let length = |at: usize| usize::from(u16::from_le_bytes([bytes[at], bytes[at + 1]]));
    if bytes.len() < 30 {
        return None;
    }
    let (name, kind) = (length(24), length(26));
    let text = |at: usize, length: usize| bytes.get(at..at + length).map(latin).unwrap_or_default();
    Some(Entry { name: text(30, name), type_name: text(31 + name, kind), ads_type: word(bytes, 16), size: word(bytes, 12) })
}

/// The symbol table: entries back to back. One that is cut short ends the list.
fn parse_table(mut bytes: &[u8]) -> Vec<Entry> {
    let mut entries = Vec::new();
    while bytes.len() >= 30 {
        let length = word(bytes, 0) as usize;
        if length < 30 || length > bytes.len() {
            break;
        }
        entries.extend(parse_entry(&bytes[..length]).filter(|entry| !entry.name.is_empty()));
        bytes = &bytes[length..];
    }
    entries
}

struct Symbol {
    handle: u32,
    cip: Option<u8>,
}

pub(super) struct Link {
    api: &'static Api,
    port: i32,
    addr: AmsAddr,
    /// Held through each call, so the calls of a link never mix.
    symbols: Mutex<HashMap<String, Symbol>>,
    closed: AtomicBool,
}

impl Client for Link {
    fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.release(&mut self.symbols.lock().unwrap());
        unsafe { (self.api.port_close)(self.port) };
    }
}

impl Link {
    /// Open a port on the router. Nothing goes to the PLC yet.
    fn open(target: Option<[u8; 6]>, port: u16) -> Result<(Arc<Self>, Value), String> {
        let api = API.get_or_init(load).as_ref().map_err(Clone::clone)?;
        let ask = "is the TwinCAT system service running?";
        let own = unsafe { (api.port_open)() };
        if own <= 0 {
            return Err(format!("TwinCAT's router refused to open an ADS port ({own}): {ask}"));
        }
        let mut local = AmsAddr::default();
        let code = unsafe { (api.local_address)(own, &mut local) };
        if code != 0 {
            unsafe { (api.port_close)(own) };
            return Err(format!("TwinCAT's router has no address for this PC (0x{code:x}): {ask}"));
        }
        unsafe { (api.set_timeout)(own, ANSWER_MS) };
        let addr = AmsAddr { net_id: target.unwrap_or(local.net_id), port };
        let answer = json!({"error":"","localNetId":dotted(local.net_id),"target":format!("{}:{port}", dotted(addr.net_id))});
        Ok((Arc::new(Self { api, port: own, addr, symbols: Mutex::default(), closed: AtomicBool::new(false) }), answer))
    }

    fn closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn write(&self, group: u32, offset: u32, data: &[u8]) -> u32 {
        unsafe { (self.api.write)(self.port, &self.addr, group, offset, data.len() as u32, data.as_ptr()) as u32 }
    }

    /// Read into `data`. The code, and how many bytes came.
    fn read(&self, group: u32, offset: u32, data: &mut [u8]) -> (u32, usize) {
        let mut got = 0;
        let code = unsafe {
            (self.api.read)(self.port, &self.addr, group, offset, data.len() as u32, data.as_mut_ptr(), &mut got)
        };
        (code as u32, (got as usize).min(data.len()))
    }

    fn read_write(&self, group: u32, offset: u32, data: &mut [u8], request: &[u8]) -> (u32, usize) {
        let mut got = 0;
        let (room, length) = (data.len() as u32, request.len() as u32);
        let code = unsafe {
            (self.api.read_write)(self.port, &self.addr, group, offset, room, data.as_mut_ptr(), length, request.as_ptr(), &mut got)
        };
        (code as u32, (got as usize).min(data.len()))
    }

    /// The PLC keeps a handle until it is released or the program is downloaded again.
    fn release(&self, symbols: &mut HashMap<String, Symbol>) {
        for (_, symbol) in std::mem::take(symbols) {
            if silent(self.write(RELEASE_HANDLE, 0, &symbol.handle.to_le_bytes())) {
                return;
            }
        }
    }

    /// Look up one symbol by name: what it is, and a handle for its value.
    fn look_up(&self, name: &str) -> Result<(Symbol, Entry), u32> {
        let request: Vec<u8> = name.chars().map(|c| u8::try_from(c).unwrap_or(b'?')).chain([0]).collect();
        let mut info = [0; 1024];
        let (code, got) = self.read_write(INFO_BY_NAME, 0, &mut info, &request);
        if code != 0 {
            return Err(code);
        }
        let entry = parse_entry(&info[..got]).ok_or(INVALID_SIZE)?;
        let mut handle = [0; 4];
        match self.read_write(HANDLE_BY_NAME, 0, &mut handle, &request).0 {
            0 => Ok((Symbol { handle: u32::from_le_bytes(handle), cip: cip(entry.ads_type) }, entry)),
            code => Err(code),
        }
    }

    /// The type of each symbol, and a handle for it. The handles of an earlier bind go first: a PLC that was
    /// downloaded again may have moved its symbols.
    fn bind(&self, tags: &[Value]) -> Value {
        let mut symbols = self.symbols.lock().unwrap();
        if self.closed() {
            return error(NOT_CONNECTED);
        }
        self.release(&mut symbols);
        let (mut answers, mut gone) = (Vec::new(), None);
        for tag in tags {
            if self.closed() {
                return error(NOT_CONNECTED);
            }
            let name = tag["name"].as_str().unwrap_or("");
            answers.push(match gone.map_or_else(|| self.look_up(name), Err) {
                Ok((symbol, entry)) => {
                    if let Some(same) = symbols.insert(name.into(), symbol) {
                        self.write(RELEASE_HANDLE, 0, &same.handle.to_le_bytes());
                    }
                    json!({"code":0,"adsType":entry.ads_type,"size":entry.size,"typeName":entry.type_name})
                }
                Err(code) => {
                    gone = Some(code).filter(|code| silent(*code));
                    json!({"code":code})
                }
            });
        }
        json!({"error":"","tags":answers})
    }

    /// Every symbol of the runtime. A structure is one symbol, without its members.
    fn list_symbols(&self) -> Value {
        let _one = self.symbols.lock().unwrap();
        if self.closed() {
            return error(NOT_CONNECTED);
        }
        let mut again = true;
        loop {
            let mut info = [0; 24];
            let (code, _) = self.read(UPLOAD_INFO, 0, &mut info);
            if code != 0 {
                return json!({"error":"","code":code});
            }
            let size = word(&info, 4);
            if size > MAX_UPLOAD {
                return error(format!("the PLC's symbol table is {} MB, too large to list", size / 1_000_000));
            }
            let mut table = vec![0; size as usize];
            let (mut code, mut got) = (0, 0);
            if size > 0 {
                unsafe { (self.api.set_timeout)(self.port, UPLOAD_MS) };
                (code, got) = self.read(UPLOAD, 0, &mut table);
                unsafe { (self.api.set_timeout)(self.port, ANSWER_MS) };
            }
            if code == INVALID_SIZE && std::mem::take(&mut again) {
                continue;
            }
            if code != 0 {
                return json!({"error":"","code":code});
            }
            let entries = parse_table(&table[..got]).into_iter().map(|entry| {
                json!({"name":entry.name,"adsType":entry.ads_type,"size":entry.size,"typeName":entry.type_name})
            });
            return json!({"error":"","code":0,"symbols":entries.collect::<Vec<_>>()});
        }
    }

    /// One cycle: every write, then every read.
    fn exchange(&self, writes: &[Value], reads: &[Value]) -> Value {
        let symbols = self.symbols.lock().unwrap();
        if self.closed() {
            return error(NOT_CONNECTED);
        }
        // The handle and type of each item, by its place in the request.
        let find = |name: &Value| {
            let symbol = symbols.get(name.as_str().unwrap_or(""))?;
            Some((symbol.handle, symbol.cip?))
        };
        let head = |batch: &[(usize, u32, u8)]| -> Vec<u8> {
            let size = |cip| eip::width(cip).unwrap_or(0) as u32;
            batch.iter().flat_map(|(_, handle, cip)| [VALUE_BY_HANDLE, *handle, size(*cip)]).flat_map(u32::to_le_bytes).collect()
        };
        let mut gone = None;

        let mut wrote = vec![NO_SYMBOL; writes.len()];
        let found: Vec<_> = writes.iter().enumerate().filter_map(|(i, w)| find(&w["name"]).map(|(h, c)| (i, h, c))).collect();
        for batch in found.chunks(MAX_SUM) {
            let value = |(i, _, cip): &(usize, u32, u8)| eip::encode(*cip, &writes[*i]["value"]).unwrap_or_default();
            let request = [head(batch), batch.iter().flat_map(value).collect()].concat();
            let mut codes = vec![0; 4 * batch.len()];
            let (code, got) = gone.map_or_else(|| self.read_write(SUM_WRITE, batch.len() as u32, &mut codes, &request), |code| (code, 0));
            gone = Some(code).filter(|code| silent(*code));
            for (k, item) in batch.iter().enumerate() {
                wrote[item.0] = match code {
                    0 if got >= 4 * (k + 1) => word(&codes, 4 * k),
                    0 => INVALID_SIZE,
                    NOT_SUPPORTED => self.write(VALUE_BY_HANDLE, item.1, &value(item)),
                    code => code,
                };
            }
        }

        let mut values = vec![json!({"value":null,"status":NO_SYMBOL}); reads.len()];
        let found: Vec<_> = reads.iter().enumerate().filter_map(|(i, name)| find(name).map(|(h, c)| (i, h, c))).collect();
        for batch in found.chunks(MAX_SUM) {
            let width = |cip: u8| eip::width(cip).unwrap_or(0);
            let mut data = vec![0; 4 * batch.len() + batch.iter().map(|item| width(item.2)).sum::<usize>()];
            let (code, got) = gone.map_or_else(|| self.read_write(SUM_READ, batch.len() as u32, &mut data, &head(batch)), |code| (code, 0));
            gone = Some(code).filter(|code| silent(*code));
            // Every code comes first, then every value. A read that failed still has room for its value.
            let mut at = 4 * batch.len();
            for (k, (i, handle, cip)) in batch.iter().enumerate() {
                let (mut bytes, width) = ([0; 8], width(*cip));
                let status = match code {
                    0 if got >= at + width => {
                        bytes[..width].copy_from_slice(&data[at..at + width]);
                        word(&data, 4 * k)
                    }
                    0 => INVALID_SIZE,
                    NOT_SUPPORTED => self.read(VALUE_BY_HANDLE, *handle, &mut bytes[..width]).0,
                    code => code,
                };
                at += width;
                values[*i] = json!({"value":if status == 0 { eip::decode(*cip, &bytes) } else { Value::Null },"status":status});
            }
        }
        if self.closed() {
            return error(NOT_CONNECTED);
        }
        json!({"error":"","writes":wrote,"reads":values})
    }
}

impl Page {
    pub(super) fn ads_call(self: &Arc<Self>, call: &str, link: u64, generation: u64, options: &Value) -> Value {
        if call == "open" {
            if !cfg!(windows) {
                return error(WINDOWS_ONLY);
            }
            let text = options["netId"].as_str().unwrap_or("").trim();
            // Without a Net ID it is the runtime on this PC.
            let target = if text.is_empty() { None } else { net_id(text) };
            if target.is_none() && !text.is_empty() {
                return error(format!("{text} is not an AMS Net ID (six numbers, like 192.168.1.20.1.1)"));
            }
            let Some(port) = options["port"].as_u64().and_then(|n| u16::try_from(n).ok()).filter(|n| *n > 0) else {
                return error(format!("{} is not an AMS port (851 is the first PLC)", options["port"]));
            };
            let place = target.map_or("on this PC".into(), dotted);
            let question = format!("Connect to the TwinCAT runtime {place} (AMS port {port}) over ADS?");
            return self.open_client(|c| &c.ads, (link, generation), &question, || Link::open(target, port).map_err(error));
        }
        let Some(link) = self.clients.ads.get(link) else { return error(NOT_CONNECTED) };
        match call {
            "bind" => link.bind(list(&options["tags"])),
            "exchange" => link.exchange(list(&options["writes"]), list(&options["reads"])),
            "symbols" => link.list_symbols(),
            _ => error("Unknown ADS call"),
        }
    }
}

/// The calls run against a runtime written here from the ADS documentation. It answers in this process, through
/// the same function table as the real library.
#[cfg(all(test, windows))]
mod tests {
    use super::super::tests::call;
    use super::*;
    use crate::services::tests::{ALONE, PERSON};

    #[derive(Default)]
    struct Plc {
        /// Name, type, type name and value.
        symbols: Vec<(&'static str, u32, &'static str, Vec<u8>)>,
        /// Each handle that is out, with the symbol it is for.
        handles: HashMap<u32, usize>,
        next: u32,
        ports: i32,
        silent: bool,
        no_sums: bool,
        requests: usize,
    }
    static PLC: Mutex<Option<Plc>> = Mutex::new(None);

    fn plc<T>(f: impl FnOnce(&mut Plc) -> T) -> T {
        f(PLC.lock().unwrap().get_or_insert_default())
    }

    fn entry(name: &str, type_name: &str, ads_type: u32, size: u32) -> Vec<u8> {
        let length = 30 + name.len() + 1 + type_name.len() + 1 + 1;
        let mut bytes: Vec<u8> = [length as u32, 0x4040, 0, size, ads_type, 0].iter().flat_map(|n| n.to_le_bytes()).collect();
        for n in [name.len(), type_name.len(), 0] {
            bytes.extend((n as u16).to_le_bytes());
        }
        bytes.extend([name.as_bytes(), &[0], type_name.as_bytes(), &[0, 0]].concat());
        bytes
    }

    impl Plc {
        fn by_name(&self, request: &[u8]) -> Result<usize, u32> {
            let name = latin(request.strip_suffix(&[0]).expect("a name ends with a zero"));
            self.symbols.iter().position(|s| s.0.eq_ignore_ascii_case(&name)).ok_or(NO_SYMBOL)
        }

        fn value(&mut self, handle: u32) -> Result<&mut Vec<u8>, u32> {
            let at = *self.handles.get(&handle).ok_or(0x703u32)?;
            Ok(&mut self.symbols[at].3)
        }

        fn answer(&mut self, group: u32, offset: u32, request: &[u8]) -> Result<Vec<u8>, u32> {
            self.requests += 1;
            if self.silent {
                return Err(0x745);
            }
            let parts = |n: u32| (0..n as usize).map(|k| (word(request, 12 * k + 4), word(request, 12 * k + 8) as usize)).collect::<Vec<_>>();
            let table: Vec<u8> = self.symbols.iter().flat_map(|s| entry(s.0, s.2, s.1, s.3.len() as u32)).collect();
            match group {
                INFO_BY_NAME => {
                    let s = &self.symbols[self.by_name(request)?];
                    Ok(entry(s.0, s.2, s.1, s.3.len() as u32))
                }
                HANDLE_BY_NAME => {
                    let at = self.by_name(request)?;
                    self.next += 1;
                    self.handles.insert(self.next, at);
                    Ok(self.next.to_le_bytes().to_vec())
                }
                RELEASE_HANDLE => self.handles.remove(&word(request, 0)).map(|_| Vec::new()).ok_or(0x703),
                VALUE_BY_HANDLE if request.is_empty() => self.value(offset).cloned(),
                VALUE_BY_HANDLE => {
                    *self.value(offset)? = request.to_vec();
                    Ok(Vec::new())
                }
                UPLOAD_INFO => Ok([self.symbols.len() as u32, table.len() as u32, 0, 0, 0, 0].iter().flat_map(|n| n.to_le_bytes()).collect()),
                UPLOAD => Ok(table),
                SUM_READ | SUM_WRITE if self.no_sums => Err(NOT_SUPPORTED),
                SUM_WRITE => {
                    let (mut codes, mut at) = (Vec::new(), 12 * offset as usize);
                    for (handle, size) in parts(offset) {
                        let new = request[at..at + size].to_vec();
                        at += size;
                        let code = match self.value(handle) {
                            Ok(value) if value.len() == size => {
                                *value = new;
                                0
                            }
                            Ok(_) => INVALID_SIZE,
                            Err(code) => code,
                        };
                        codes.extend(code.to_le_bytes());
                    }
                    Ok(codes)
                }
                SUM_READ => {
                    let (mut codes, mut data) = (Vec::new(), Vec::new());
                    for (handle, size) in parts(offset) {
                        let (code, value) = self.value(handle).map_or_else(|code| (code, vec![0; size]), |v| (0, v.clone()));
                        codes.extend(code.to_le_bytes());
                        data.extend(value);
                    }
                    Ok([codes, data].concat())
                }
                _ => Err(0x702),
            }
        }
    }

    unsafe extern "system" fn port_open() -> i32 {
        plc(|p| p.ports += 1);
        30000
    }
    unsafe extern "system" fn port_close(_: i32) -> i32 {
        plc(|p| p.ports -= 1);
        0
    }
    unsafe extern "system" fn local_address(_: i32, addr: *mut AmsAddr) -> i32 {
        unsafe { *addr = AmsAddr { net_id: [10, 0, 0, 5, 1, 1], port: 30000 } };
        0
    }
    unsafe extern "system" fn set_timeout(_: i32, _: i32) -> i32 {
        0
    }
    unsafe extern "system" fn read(port: i32, addr: *const AmsAddr, group: u32, offset: u32, room: u32, data: *mut u8, got: *mut u32) -> i32 {
        unsafe { read_write(port, addr, group, offset, room, data, 0, std::ptr::null(), got) }
    }
    unsafe extern "system" fn write(port: i32, addr: *const AmsAddr, group: u32, offset: u32, length: u32, data: *const u8) -> i32 {
        unsafe { read_write(port, addr, group, offset, 0, std::ptr::null_mut(), length, data, &mut 0) }
    }
    #[allow(clippy::too_many_arguments)]
    unsafe extern "system" fn read_write(_: i32, addr: *const AmsAddr, group: u32, offset: u32, room: u32, data: *mut u8, length: u32, request: *const u8, got: *mut u32) -> i32 {
        assert_eq!(unsafe { *addr }.net_id, [10, 0, 0, 5, 1, 1]);
        let request = if length == 0 { &[] } else { unsafe { std::slice::from_raw_parts(request, length as usize) } };
        match plc(|p| p.answer(group, offset, request)) {
            Ok(answer) if answer.len() <= room as usize => {
                unsafe {
                    if !answer.is_empty() {
                        data.copy_from_nonoverlapping(answer.as_ptr(), answer.len());
                    }
                    *got = answer.len() as u32;
                }
                0
            }
            Ok(_) => INVALID_SIZE as i32,
            Err(code) => code as i32,
        }
    }

    /// Put `symbols` in the runtime and send every call of this process to it.
    fn runtime(symbols: Vec<(&'static str, u32, &'static str, Vec<u8>)>) {
        let _ = API.set(Ok(Api { port_open, port_close, local_address, set_timeout, read, write, read_write }));
        *PLC.lock().unwrap() = Some(Plc { symbols, ..Default::default() });
    }

    const TYPES: [(&str, u32, &str, usize); 9] = [
        ("MAIN.Eye", 33, "BOOL", 1),
        ("MAIN.S", 16, "SINT", 1),
        ("MAIN.US", 17, "USINT", 1),
        ("MAIN.I", 2, "INT", 2),
        ("MAIN.UI", 18, "UINT", 2),
        ("GVL.DI", 3, "DINT", 4),
        ("GVL.UDI", 19, "UDINT", 4),
        ("GVL.R", 4, "REAL", 4),
        ("GVL.LR", 5, "LREAL", 8),
    ];

    #[test]
    fn a_link_carries_each_type_both_ways_and_recovers() {
        let _alone = ALONE.lock().unwrap();
        *PERSON.lock().unwrap() = (true, 0);
        let mut symbols: Vec<_> = TYPES.iter().map(|t| (t.0, t.1, t.2, vec![0; t.3])).collect();
        symbols.push(("MAIN.tCycle", 65, "TON", vec![0; 32]));
        runtime(symbols);
        let (page, rx) = Page::new("test");
        let ads = |name: &str, options: Value| call(&page, &rx, "ads", name, options);
        let opened = ads("open", json!({"netId":"","port":851}));
        assert_eq!(opened, json!({"error":"","localNetId":"10.0.0.5.1.1","target":"10.0.0.5.1.1:851"}));
        let tags: Vec<_> = TYPES.iter().map(|t| t.0).chain(["MAIN.tCycle", "MAIN.Gone"]).map(|name| json!({"name":name})).collect();
        let bound = ads("bind", json!({"tags":tags}));
        assert_eq!(bound["tags"][3], json!({"code":0,"adsType":2,"size":2,"typeName":"INT"}));
        assert_eq!(bound["tags"][10], json!({"code":NO_SYMBOL}));

        let values = [json!(true), json!(-128), json!(255), json!(-32768), json!(65535), json!(-2147483648i64), json!(4294967295u32), json!(-1.25), json!(0.1)];
        let writes: Vec<_> = TYPES.iter().zip(&values).map(|(t, value)| json!({"name":t.0,"value":value})).collect();
        let names: Vec<_> = TYPES.iter().map(|t| t.0).collect();
        for no_sums in [false, true] {
            plc(|p| {
                p.no_sums = no_sums;
                p.symbols.iter_mut().for_each(|s| s.3.fill(0));
                p.requests = 0;
            });
            let answer = ads("exchange", json!({"writes":writes,"reads":names}));
            assert_eq!(answer["writes"], json!(vec![0; 9]));
            let read: Vec<_> = list(&answer["reads"]).iter().map(|r| r["value"].clone()).collect();
            assert_eq!(read, values);
            assert_eq!(plc(|p| p.requests), if no_sums { 20 } else { 2 });
            assert_eq!(plc(|p| p.symbols[3].3.clone()), (-32768i16).to_le_bytes());
        }
        // A name without a handle, or a type that no scene value has, fails alone.
        let answer = ads("exchange", json!({"writes":[{"name":"MAIN.tCycle","value":1}],"reads":["MAIN.Gone","MAIN.Eye"]}));
        assert_eq!(answer["writes"], json!([NO_SYMBOL]));
        assert_eq!(answer["reads"], json!([{"value":null,"status":NO_SYMBOL},{"value":true,"status":0}]));

        let listed = ads("symbols", json!({}));
        assert_eq!(list(&listed["symbols"]).len(), 10);
        assert_eq!(listed["symbols"][9], json!({"name":"MAIN.tCycle","adsType":65,"size":32,"typeName":"TON"}));

        // A PLC that does not answer costs one request, not one for each symbol.
        plc(|p| (p.silent, p.no_sums, p.requests) = (true, false, 0));
        let answer = ads("exchange", json!({"writes":writes,"reads":names}));
        assert_eq!(answer["writes"], json!(vec![0x745; 9]));
        assert_eq!(answer["reads"][8], json!({"value":null,"status":0x745}));
        assert_eq!(plc(|p| p.requests), 1);
        // It answers again, with a new program that holds none of the old handles.
        plc(|p| {
            p.silent = false;
            p.handles.clear();
        });
        assert_eq!(ads("exchange", json!({"writes":[],"reads":["MAIN.Eye"]}))["reads"][0]["status"], 0x703);
        assert_eq!(ads("bind", json!({"tags":tags}))["tags"][0]["code"], 0);
        assert_eq!(ads("exchange", json!({"writes":[],"reads":["MAIN.Eye"]}))["reads"][0], json!({"value":true,"status":0}));

        ads("close", json!({}));
        assert_eq!(plc(|p| (p.handles.len(), p.ports)), (0, 0));
        assert_eq!(ads("exchange", json!({}))["error"], NOT_CONNECTED);

        // More symbols than one sum command takes.
        ads("open", json!({"netId":"","port":851}));
        ads("bind", json!({"tags":tags}));
        plc(|p| p.requests = 0);
        let many: Vec<_> = (0..MAX_SUM + 1).map(|i| names[i % 9]).collect();
        let answer = ads("exchange", json!({"writes":[],"reads":many}));
        assert_eq!(plc(|p| p.requests), 2);
        assert_eq!(answer["reads"][MAX_SUM]["value"], values[MAX_SUM % 9]);
        page.close();
        assert_eq!(plc(|p| (p.handles.len(), p.ports)), (0, 0));
    }

    #[test]
    fn a_bad_target_is_refused_before_the_question() {
        let (page, rx) = Page::new("test");
        for (id, port) in [("1.2.3.4.5", 851), ("1.2.3.4.5.256", 851), ("+1.2.3.4.5.6", 851), ("", 0), ("", 70000)] {
            let refused = call(&page, &rx, "ads", "open", json!({"netId":id,"port":port}));
            assert!(refused["error"].as_str().unwrap().contains(" is not an AMS "), "{refused}");
        }
    }

    #[test]
    fn a_table_that_is_cut_short_keeps_what_came_before() {
        let table = [entry("MAIN.Run", "BOOL", 33, 1), entry("GVL.Speed", "REAL", 4, 4)].concat();
        let names = |bytes: &[u8]| parse_table(bytes).into_iter().map(|e| (e.name, e.type_name)).collect::<Vec<_>>();
        let all = [("MAIN.Run".to_string(), "BOOL".to_string()), ("GVL.Speed".into(), "REAL".into())];
        assert_eq!(names(&table), all);
        assert_eq!(names(&table[..table.len() - 1]), all[..1]);
        assert!(names(&[]).is_empty());
    }
}
