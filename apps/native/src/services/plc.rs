//! A page owns endpoint grants, TCP streams and its controller polling sessions.
mod poll;
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    collections::HashSet,
    net::{Shutdown, TcpListener, TcpStream, ToSocketAddrs},
};

#[derive(Default)]
pub(super) struct Sockets {
    links: HashMap<u64, u64>,
    peers: HashMap<u64, (u64, TcpStream)>,
    pollers: HashMap<u64, poll::Handle>,
    /// What the person said yes to. A link that is lost tries again by itself.
    allowed: HashSet<String>,
}

impl Drop for Sockets {
    fn drop(&mut self) {
        for (_, stream) in self.peers.values() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

impl Sockets {
    fn stop(&mut self, link: u64) {
        self.links.remove(&link);
        self.pollers.remove(&link);
        self.peers.retain(|_, (owner, stream)| {
            if *owner != link {
                return true;
            }
            let _ = stream.shutdown(Shutdown::Both);
            false
        });
    }
}

fn link_number(op: &str, data: &Value) -> Option<u64> {
    let n = match data.get("link") {
        None => 0,
        Some(link) => link.as_u64()?,
    };
    (n < 32 || (n == 33 && op != "listen" && op != "poll")).then_some(n)
}

fn endpoint(data: &Value) -> Option<(&str, u16)> {
    let host = data["host"].as_str().unwrap_or("");
    let host = if host.is_empty() { "127.0.0.1" } else { host };
    let port = u16::try_from(data["port"].as_u64()?).ok()?;
    (port > 0
        && host.len() <= 253
        && host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".:-".contains(&c)))
    .then_some((host, port))
}

fn failure(e: &io::Error, port: u16) -> Value {
    let code = match e.kind() {
        io::ErrorKind::AddrInUse => "EADDRINUSE",
        io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
        io::ErrorKind::TimedOut => "ETIMEDOUT",
        io::ErrorKind::NotFound => "ENOTFOUND",
        _ => return Value::Null,
    };
    json!({"code":code,"port":port})
}

/// The settings of a connection that one thread reads. On Windows a read that times out can end another read of
/// the same socket with an error, so only that thread may read it.
fn prepare(stream: &TcpStream) -> io::Result<()> {
    stream.set_nodelay(true)?;
    // An accepted socket never waits, like its listener, and then the timeouts do not count.
    stream.set_nonblocking(false)?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    // On Windows a read on a duplicated socket may stay blocked after shutdown.
    stream.set_read_timeout(Some(Duration::from_millis(250)))
}

impl Page {
    pub(super) fn plc_command(self: &Arc<Self>, op: &str, data: &Value) -> Value {
        if op == "pollTags" {
            if let Some(id) = data["id"].as_u64() {
                let sockets = self.plc.lock().unwrap();
                if let Some(handle) = sockets.pollers.values().find(|h| h.id == id) {
                    handle.latch(&data["tags"]);
                }
            }
            return Value::Null;
        }
        if matches!(op, "write" | "drop") {
            let id = data["id"].as_u64().unwrap_or(0);
            let stream = self
                .plc
                .lock()
                .unwrap()
                .peers
                .get(&id)
                .and_then(|(_, s)| s.try_clone().ok());
            if let Some(mut stream) = stream {
                if op == "write"
                    && let Some(encoded) = data["bytes"].as_str().filter(|s| s.len() <= 2 << 20)
                    && let Ok(bytes) = STANDARD.decode(encoded)
                    && stream.write_all(&bytes).is_ok()
                {
                    return Value::Null;
                }
                self.plc.lock().unwrap().peers.remove(&id);
                let _ = stream.shutdown(Shutdown::Both);
            }
            return Value::Null;
        }
        if op == "disconnect"
            && let Some(link) = link_number(op, data)
        {
            self.plc.lock().unwrap().stop(link);
            return Value::Null;
        }
        json!({"error":"Invalid link","id":0})
    }

    pub(super) fn reserve_link(&self, op: &str, data: &Value) -> Option<(u64, u64)> {
        let link = link_number(op, data)?;
        let generation = self.next.fetch_add(1, Ordering::Relaxed);
        let mut sockets = self.plc.lock().unwrap();
        sockets.stop(link);
        sockets.links.insert(link, generation);
        Some((link, generation))
    }

    pub(super) fn approve_link(
        self: &Arc<Self>,
        op: &str,
        data: &Value,
        link: u64,
        generation: u64,
    ) -> Value {
        let Some((host, port)) = endpoint(data) else {
            return json!({"error":"Invalid endpoint","id":0});
        };
        let action = match (op, link) {
            ("listen", _) => "Accept incoming PLC connections on",
            (_, 33) => "Send MQTT data to",
            _ => "Connect to a PLC at",
        };
        if let Some(refused) = self.approve(&format!("{action} {host}:{port}?"), || self.current(link, generation)) {
            return refused;
        }
        if op == "poll" {
            return poll::start(self, link, generation, host, port, data);
        }
        let result = self.start_tcp(link, generation, op, host, port);
        match result {
            Ok(id) => json!({"error":"","id":id}),
            Err(e) => {
                let mut result = json!({"error":e.to_string(),"id":0});
                let reason = failure(&e, port);
                if !reason.is_null() {
                    result["failure"] = reason;
                }
                result
            }
        }
    }

    /// Ask the person about an endpoint, unless they said yes to it before. Gives the answer for the page when
    /// the link may not go on: they said no, or it is not `current` any more.
    pub(super) fn approve(&self, question: &str, current: impl Fn() -> bool) -> Option<Value> {
        if !self.plc.lock().unwrap().allowed.contains(question) {
            let _one = DIALOG.lock().unwrap();
            if !current() {
                return Some(json!({"error":"Link cancelled","id":0}));
            }
            if !prompt(&format!(
                "{question}\n\nThis allows unencrypted network traffic and may exchange data with equipment. Continue only on a trusted test network with an isolated test system."
            )) {
                return Some(json!({"error":"Connection denied","id":0,"denied":true}));
            }
            self.plc.lock().unwrap().allowed.insert(question.into());
        }
        (!current()).then(|| json!({"error":"Link cancelled","id":0}))
    }

    fn current(&self, link: u64, generation: u64) -> bool {
        self.open.load(Ordering::Acquire)
            && self.plc.lock().unwrap().links.get(&link) == Some(&generation)
    }

    fn start_tcp(
        self: &Arc<Self>,
        link: u64,
        generation: u64,
        op: &str,
        host: &str,
        port: u16,
    ) -> io::Result<u64> {
        if op == "listen" {
            let listener = TcpListener::bind((host, port))?;
            listener.set_nonblocking(true)?;
            let page = self.clone();
            thread::spawn(move || {
                while page.current(link, generation) {
                    match listener.accept() {
                        Ok((s, _)) => {
                            let _ = page.carry(link, generation, s);
                        }
                        // Nobody is waiting, or somebody left before they were let in.
                        Err(_) => thread::sleep(Duration::from_millis(20)),
                    }
                }
            });
            return Ok(0);
        }
        let stream = self.dial(link, generation, host, port)?;
        self.carry(link, generation, stream)
    }

    fn dial(&self, link: u64, generation: u64, host: &str, port: u16) -> io::Result<TcpStream> {
        let mut error = io::ErrorKind::NotFound.into();
        for addr in (host, port).to_socket_addrs()?.take(4) {
            if !self.current(link, generation) {
                break;
            }
            match TcpStream::connect_timeout(&addr, Duration::from_secs(3)) {
                Ok(stream) => return Ok(stream),
                Err(e) => error = e,
            }
        }
        Err(error)
    }

    fn carry(
        self: &Arc<Self>,
        link: u64,
        generation: u64,
        mut stream: TcpStream,
    ) -> io::Result<u64> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let remote = stream.peer_addr()?.to_string();
        prepare(&stream)?;
        {
            let mut sockets = self.plc.lock().unwrap();
            if sockets.links.get(&link) != Some(&generation) || sockets.peers.len() >= 64 {
                return Err(io::ErrorKind::ConnectionAborted.into());
            }
            sockets.peers.insert(id, (link, stream.try_clone()?));
            self.emit(
                "connection",
                json!({"id":id,"link":link,"remote":remote,"open":true}),
            );
        }
        let page = self.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 16384];
            while page.current(link, generation) && page.plc.lock().unwrap().peers.contains_key(&id)
            {
                let n = match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock
                                | io::ErrorKind::TimedOut
                                | io::ErrorKind::Interrupted
                        ) =>
                    {
                        continue;
                    }
                    Err(_) => break,
                };
                if !page.current(link, generation)
                    || !page.emit(
                        "data",
                        json!({"link":link,"id":id,"bytes":STANDARD.encode(&buf[..n])}),
                    )
                {
                    break;
                }
            }
            page.plc.lock().unwrap().peers.remove(&id);
            page.emit(
                "connection",
                json!({"id":id,"link":link,"remote":remote,"open":false}),
            );
        });
        Ok(id)
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{ALONE, PERSON};
    use super::*;
    use std::time::Instant;
    #[test]
    fn cancelled_link_is_retired_before_approval_and_ids_survive_reconnect() {
        let (page, _) = Page::new("first");
        let data = json!({"link":4,"port":502});
        let (link, generation) = page.reserve_link("connect", &data).unwrap();
        page.plc_command("disconnect", &data);
        let denial = page.approve_link("connect", &data, link, generation);
        assert_eq!(denial["error"], "Link cancelled");
        let (replacement, _) = Page::new("second");
        assert!(replacement.reserve_link("connect", &data).unwrap().1 > generation);
    }

    #[test]
    fn a_yes_lasts_for_the_retries_and_a_no_says_so() {
        let _alone = ALONE.lock().unwrap();
        let (page, _rx) = Page::new("test");
        let plc = || TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let connect = |plc: &TcpListener| {
            let data = json!({"port":plc.local_addr().unwrap().port()});
            let (link, generation) = page.reserve_link("connect", &data).unwrap();
            page.approve_link("connect", &data, link, generation)
        };
        let (one, other) = (plc(), plc());
        *PERSON.lock().unwrap() = (false, 0);
        for _ in 0..2 {
            assert_eq!(connect(&one)["denied"], true);
        }
        *PERSON.lock().unwrap() = (true, 0);
        for _ in 0..3 {
            assert_eq!(connect(&one)["error"], "");
        }
        assert_eq!(PERSON.lock().unwrap().1, 1);
        connect(&other);
        assert_eq!(PERSON.lock().unwrap().1, 2);
    }

    #[test]
    fn link_and_endpoint_boundaries() {
        assert_eq!(link_number("connect", &json!({})), Some(0));
        assert_eq!(link_number("connect", &json!({"link":32})), None);
        assert_eq!(link_number("listen", &json!({"link":33})), None);
        assert_eq!(link_number("connect", &json!({"link":33})), Some(33));
        assert!(endpoint(&json!({"host":"127.0.0.1\nIgnore this","port":502})).is_none());
        assert!(endpoint(&json!({"port":65536})).is_none());
    }

    #[test]
    fn loopback_carries_both_directions_and_stop_retires_pending_connections() {
        let (page, rx) = Page::new("test");
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        page.plc.lock().unwrap().links.insert(3, 1);
        let id = page
            .start_tcp(
                3,
                1,
                "connect",
                "127.0.0.1",
                listener.local_addr().unwrap().port(),
            )
            .unwrap();
        let (mut peer, _) = listener.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let next = || rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(next()[1]["open"], true);
        page.plc_command(
            "write",
            &json!({"id":id,"bytes":STANDARD.encode([0,127,255])}),
        );
        let mut bytes = [0u8; 3];
        peer.read_exact(&mut bytes).unwrap();
        assert_eq!(bytes, [0, 127, 255]);
        peer.write_all(&[42]).unwrap();
        let data = next();
        assert_eq!(data[1]["bytes"], STANDARD.encode([42]));
        assert_eq!(data[1]["link"], 3);
        page.plc_command("disconnect", &json!({"link":3}));
        assert_eq!(next()[1]["open"], false);
        assert!(!page.current(3, 1));
        assert!(page.carry(3, 1, peer).is_err());
    }

    #[test]
    fn an_accepted_socket_waits_for_data() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let _peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        // The connection is waiting, so this accept does not have to.
        listener.set_nonblocking(true).unwrap();
        let (mut stream, _) = listener.accept().unwrap();
        prepare(&stream).unwrap();
        let start = Instant::now();
        assert!(stream.read(&mut [0]).is_err());
        assert!(start.elapsed() > Duration::from_millis(200));
    }

    #[test]
    fn an_accepted_connection_stays_open_until_data_comes() {
        let (page, rx) = Page::new("test");
        let next = || rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let free = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        page.plc.lock().unwrap().links.insert(4, 1);
        page.start_tcp(4, 1, "listen", "127.0.0.1", port).unwrap();
        let mut peer = TcpStream::connect(("127.0.0.1", port)).unwrap();
        assert_eq!(next()[1]["open"], true);
        // Longer than one read waits.
        thread::sleep(Duration::from_millis(300));
        peer.write_all(&[7]).unwrap();
        let data = next();
        assert_eq!(data[1]["bytes"], STANDARD.encode([7]), "{data}");
    }
}
