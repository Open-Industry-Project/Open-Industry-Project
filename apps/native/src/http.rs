//! The loopback server behind the editor, the agent port and the live link.
//! Each connection has a thread of its own. A slow answer or a reader that
//! stalls holds up no other. tiny_http 0.12 shares its threads and can leave a
//! connection without one, which then waits until the next connection.
use std::{
    fmt::Write as _,
    fs::File,
    io::{self, BufWriter, Read, Write},
    net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

/// The longest head of a request, and the longest unwanted body that is worth keeping a connection for.
const SMALL: usize = 64 * 1024;
const BLOCK: usize = 256 * 1024;

pub(crate) struct Server(TcpListener);

/// Takes no more connections once dropped, and ends those that are open.
pub(crate) struct Running {
    address: SocketAddr,
    closed: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<Vec<Weak<TcpStream>>>>,
}

impl Server {
    pub fn bind(port: u16) -> io::Result<Self> {
        TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map(Self)
    }

    pub fn address(&self) -> io::Result<SocketAddr> {
        self.0.local_addr()
    }

    /// Calls `handle` on the thread of the connection. It can pass the
    /// request to another thread and return before there is an answer.
    pub fn run(self, handle: impl Fn(Request) + Send + Sync + 'static) -> io::Result<Running> {
        let address = self.address()?;
        let closed = Arc::new(AtomicBool::new(false));
        let (stop, handle) = (closed.clone(), Arc::new(handle));
        let thread = thread::Builder::new().name("http".into()).spawn(move || {
            let mut open = Vec::new();
            while !stop.load(Ordering::Acquire) {
                let Ok((stream, _)) = self.0.accept() else {
                    // A client that left too early. Having no socket left can last longer.
                    thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let (stream, handle) = (Arc::new(stream), handle.clone());
                open.retain(|stream: &Weak<_>| stream.strong_count() > 0);
                open.push(Arc::downgrade(&stream));
                let _ = thread::Builder::new()
                    .name("http connection".into())
                    .spawn(move || serve(stream, &*handle));
            }
            open
        })?;
        Ok(Running { address, closed, thread: Some(thread) })
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        // One last connection ends the wait for the next. The port is free after that.
        if TcpStream::connect_timeout(&self.address, Duration::from_secs(1)).is_ok()
            && let Some(Ok(open)) = self.thread.take().map(thread::JoinHandle::join)
        {
            // A client that kept its connection would never reach the next server on this port.
            for stream in open.iter().filter_map(Weak::upgrade) {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }
}

fn serve(stream: Arc<TcpStream>, handle: &dyn Fn(Request)) {
    // An answer is written in as few pieces as possible. None of them should wait for the next.
    let _ = stream.set_nodelay(true);
    let mut client = Client { stream, unread: Vec::new(), skip: 0, last: false };
    loop {
        let (back, next) = mpsc::channel();
        let Some(request) = Request::read(client, back) else { return };
        handle(request);
        // A finished answer gives the connection back, from whichever thread wrote it.
        let Ok(same) = next.recv() else { return };
        if same.last {
            return same.end();
        }
        client = same;
    }
}

struct Client {
    stream: Arc<TcpStream>,
    unread: Vec<u8>,
    /// How much of the last body is still to come, which nobody wanted.
    skip: usize,
    /// The connection ends with the answer that was sent.
    last: bool,
}

impl Client {
    fn more(&mut self) -> Option<()> {
        let mut bytes = [0; 8192];
        let count = (&*self.stream).read(&mut bytes).ok().filter(|n| *n > 0)?;
        self.unread.extend_from_slice(&bytes[..count]);
        Some(())
    }

    fn line(&mut self) -> Option<String> {
        loop {
            if let Some(end) = self.unread.windows(2).position(|pair| pair == b"\r\n") {
                let line = String::from_utf8(self.unread[..end].to_vec()).ok()?;
                self.unread.drain(..end + 2);
                return Some(line);
            }
            if self.unread.len() > SMALL {
                return None;
            }
            self.more()?;
        }
    }

    fn take(&mut self, count: usize, data: &mut Vec<u8>) -> Option<()> {
        // A length that was made up fails here instead of ending the app.
        data.try_reserve(count).ok()?;
        let ready = count.min(self.unread.len());
        data.extend(self.unread.drain(..ready));
        let rest = count - ready;
        let read = (&*self.stream).take(rest as u64).read_to_end(data).ok()?;
        (read == rest).then_some(())
    }

    /// Windows resets a connection that closes with something unread, and the
    /// client can lose the answer. Take what it still sends, within reason.
    fn end(self) {
        let mut stream = &*self.stream;
        let _ = stream.shutdown(Shutdown::Write);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let (start, mut rest) = (Instant::now(), [0; 8192]);
        while start.elapsed() < Duration::from_secs(10) && stream.read(&mut rest).is_ok_and(|n| n > 0) {}
    }
}

#[derive(Clone, Copy)]
enum Body {
    Read,
    Length(u64),
    Chunked,
    /// Part of it was read. The next request can't be found behind it.
    Lost,
}

impl Body {
    /// None if it is not clear where the request ends.
    fn of(headers: &[(String, String)]) -> Option<Self> {
        let all = |name: &'static str| {
            headers.iter().filter(move |h| h.0.eq_ignore_ascii_case(name)).map(|h| h.1.trim())
        };
        let (mut lengths, mut codings) = (all("Content-Length"), all("Transfer-Encoding"));
        let body = match (lengths.next(), codings.next()) {
            (None, None) => Self::Read,
            (Some(n), None) if n.bytes().all(|b| b.is_ascii_digit()) => match n.parse().ok()? {
                0 => Self::Read,
                n => Self::Length(n),
            },
            (None, Some(coding)) if coding.eq_ignore_ascii_case("chunked") => Self::Chunked,
            _ => return None,
        };
        (lengths.next().is_none() && codings.next().is_none()).then_some(body)
    }
}

pub(crate) struct Request {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Body,
    /// The client wants to be asked for the body.
    waits: bool,
    /// The client said that it asks for nothing more.
    last: bool,
    client: Option<Client>,
    back: mpsc::Sender<Client>,
}

impl Request {
    fn read(mut client: Client, back: mpsc::Sender<Client>) -> Option<Self> {
        client.take(client.skip, &mut Vec::new())?;
        client.skip = 0;
        loop {
            let mut headers = [httparse::EMPTY_HEADER; 100];
            let mut head = httparse::Request::new(&mut headers);
            match head.parse(&client.unread) {
                Ok(httparse::Status::Partial) if client.unread.len() < SMALL => {
                    client.more()?;
                    continue;
                }
                Ok(httparse::Status::Complete(length)) => {
                    let headers: Vec<_> = head.headers.iter()
                        .map(|h| (h.name.to_owned(), String::from_utf8_lossy(h.value).into_owned()))
                        .collect();
                    if let Some(body) = Body::of(&headers) {
                        let (method, url) = (head.method?.to_owned(), head.path?.to_owned());
                        let last = head.version == Some(0);
                        client.unread.drain(..length);
                        let mut request = Self { method, url, headers, body, waits: false, last, client: Some(client), back };
                        let says = |name, word| request.header(name).is_some_and(|v| v.to_ascii_lowercase().contains(word));
                        (request.waits, request.last) = (says("Expect", "100-continue"), last || says("Connection", "close"));
                        return Some(request);
                    }
                }
                _ => (),
            }
            let _ = (&*client.stream).write_all(head_of(400, &[], "Content-Length: 0\r\nConnection: close\r\n").as_bytes());
            client.end();
            return None;
        }
    }

    pub fn method(&self) -> &str {
        &self.method
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|h| h.0.eq_ignore_ascii_case(name)).map(|h| h.1.as_str())
    }

    /// Whether the client has closed the connection.
    pub fn gone(&self) -> bool {
        let Some(client) = &self.client else { return true };
        let stream = &client.stream;
        let _ = stream.set_nonblocking(true);
        let seen = stream.peek(&mut [0]);
        let _ = stream.set_nonblocking(false);
        match seen {
            Ok(count) => count == 0,
            Err(error) => error.kind() != io::ErrorKind::WouldBlock,
        }
    }

    /// End a connection whose client takes nothing for this long.
    pub fn patience(&self, time: Duration) {
        if let Some(client) = &self.client {
            let _ = client.stream.set_write_timeout(Some(time));
        }
    }

    /// What the client sent with the request, or None if it is more than `max` bytes or did not all arrive.
    pub fn body(&mut self, max: usize) -> Option<Vec<u8>> {
        let mut data = Vec::new();
        let length = match self.body {
            Body::Read => return Some(data),
            Body::Length(n) => Some(usize::try_from(n).ok().filter(|n| *n <= max)?),
            Body::Chunked => None,
            Body::Lost => return None,
        };
        self.body = Body::Lost;
        let client = self.client.as_mut()?;
        if std::mem::take(&mut self.waits) {
            (&*client.stream).write_all(b"HTTP/1.1 100 Continue\r\n\r\n").ok()?;
        }
        if let Some(length) = length {
            client.take(length, &mut data)?;
        } else {
            loop {
                let line = client.line()?;
                let size = line.split(';').next()?.trim();
                let size = usize::from_str_radix(size, 16).ok().filter(|n| *n <= max - data.len())?;
                if size == 0 {
                    break;
                }
                client.take(size, &mut data)?;
                client.line().filter(String::is_empty)?;
            }
            while !client.line()?.is_empty() {}
        }
        self.body = Body::Read;
        Some(data)
    }

    /// False if the client did not take it all.
    pub fn respond(mut self, status: u16, headers: &[(&str, &str)], body: &[u8]) -> bool {
        self.send(status, headers, body, body.len() as u64)
    }

    pub fn respond_file(mut self, headers: &[(&str, &str)], file: File) -> bool {
        match file.metadata() {
            Ok(about) => self.send(200, headers, file, about.len()),
            Err(_) => self.send(404, &[], io::empty(), 0),
        }
    }

    fn send(&mut self, status: u16, headers: &[(&str, &str)], body: impl Read, length: u64) -> bool {
        let Some(mut client) = self.client.take() else { return false };
        // The next request starts behind the body. The answer does not wait for that.
        let next = match self.body {
            Body::Read => Some(0),
            Body::Length(n) if !self.waits => usize::try_from(n).ok().filter(|n| *n <= SMALL),
            _ => None,
        };
        client.last = self.last || next.is_none();
        client.skip = next.unwrap_or_default();
        let mut rest = String::new();
        if status != 204 {
            let _ = write!(rest, "Content-Length: {length}\r\n");
        }
        if client.last {
            rest.push_str("Connection: close\r\n");
        }
        let length = if status == 204 || self.method == "HEAD" { 0 } else { length };
        let room = usize::try_from(length).unwrap_or(BLOCK).saturating_add(1024).min(BLOCK);
        let mut out = BufWriter::with_capacity(room, &*client.stream);
        let sent = out.write_all(head_of(status, headers, &rest).as_bytes())
            .and_then(|()| io::copy(&mut body.take(length), &mut out))
            .and_then(|count| out.flush().map(|()| count == length))
            .unwrap_or(false);
        drop(out);
        if sent {
            let _ = self.back.send(client);
        }
        sent
    }

    /// An answer whose end is not known yet. The connection closes with it.
    pub fn stream(mut self, headers: &[(&str, &str)]) -> io::Result<Stream> {
        let client = self.client.take().ok_or(io::ErrorKind::NotConnected)?;
        (&*client.stream).write_all(head_of(200, headers, "Transfer-Encoding: chunked\r\nConnection: close\r\n").as_bytes())?;
        Ok(Stream { client, piece: Vec::new() })
    }

    /// Forward a dev-mode GET/HEAD request or WebSocket upgrade to a loopback dev server.
    pub fn proxy(mut self, upstream: SocketAddr, origin: &str) -> bool {
        let Some(client) = self.client.take() else { return false };
        let Ok(mut remote) = TcpStream::connect_timeout(&upstream, Duration::from_secs(5)) else {
            self.client = Some(client);
            self.respond(
                502,
                &[("Content-Type", "text/plain; charset=utf-8")],
                b"Dev server unavailable",
            );
            return false;
        };
        let _ = remote.set_nodelay(true);
        let upgrade = self
            .header("Upgrade")
            .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
        let target_host = upstream.to_string();
        let target_origin = format!("http://{target_host}");
        let mut head = format!("{} {} HTTP/1.1\r\nHost: {target_host}\r\n", self.method, self.url);
        if !upgrade {
            head.push_str("Connection: close\r\n");
        }
        for (name, value) in &self.headers {
            if name.eq_ignore_ascii_case("Host")
                || (!upgrade && name.eq_ignore_ascii_case("Connection"))
                || name.eq_ignore_ascii_case("Proxy-Connection")
                || name.eq_ignore_ascii_case("Keep-Alive")
            {
                continue;
            }
            if name.eq_ignore_ascii_case("Origin") && value == origin {
                let _ = write!(head, "Origin: {target_origin}\r\n");
                continue;
            }
            if name.eq_ignore_ascii_case("Referer")
                && let Some(rest) = value.strip_prefix(origin)
            {
                let _ = write!(head, "Referer: {target_origin}{rest}\r\n");
                continue;
            }
            let _ = write!(head, "{name}: {value}\r\n");
        }
        head.push_str("\r\n");
        if remote.write_all(head.as_bytes()).is_err() {
            client.end();
            return false;
        }
        if upgrade {
            if !client.unread.is_empty() && remote.write_all(&client.unread).is_err() {
                client.end();
                return false;
            }
            let Ok(mut remote_in) = remote.try_clone() else {
                client.end();
                return false;
            };
            let client_out = Arc::clone(&client.stream);
            let pump = thread::Builder::new().name("http tunnel".into()).spawn(move || {
                let _ = io::copy(&mut remote_in, &mut &*client_out);
                let _ = client_out.shutdown(Shutdown::Write);
            });
            let _ = io::copy(&mut &*client.stream, &mut remote);
            let _ = remote.shutdown(Shutdown::Write);
            if let Ok(handle) = pump {
                let _ = handle.join();
            }
            return true;
        }
        let ok = io::copy(&mut remote, &mut &*client.stream).is_ok();
        client.end();
        ok
    }
}

impl Drop for Request {
    fn drop(&mut self) {
        // Chromium sends a request a second time if its connection closes without an answer.
        self.send(500, &[], io::empty(), 0);
    }
}

pub(crate) struct Stream {
    client: Client,
    piece: Vec<u8>,
}

impl Stream {
    /// Sends the bytes at once. No bytes end the answer. Without that end the client sees it fail.
    pub fn chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.piece.clear();
        write!(self.piece, "{:x}\r\n", bytes.len())?;
        self.piece.extend_from_slice(bytes);
        self.piece.extend_from_slice(b"\r\n");
        (&*self.client.stream).write_all(&self.piece)
    }
}

fn head_of(status: u16, headers: &[(&str, &str)], rest: &str) -> String {
    let mut head = format!("HTTP/1.1 {status} {}\r\n", if status < 400 { "OK" } else { "Error" });
    for (name, value) in headers {
        let _ = write!(head, "{name}: {value}\r\n");
    }
    head + rest + "\r\n"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connect(server: &Running) -> TcpStream {
        let stream = TcpStream::connect(server.address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        stream
    }

    /// One answer: its status, and its body by the length it states.
    fn answer(stream: &mut TcpStream) -> (u16, String) {
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            stream.read_exact(&mut byte).unwrap();
            head.push(byte[0]);
        }
        let head = String::from_utf8(head).unwrap();
        let length = head.lines().find_map(|l| l.strip_prefix("Content-Length: ")).map_or(0, |n| n.parse().unwrap());
        let mut body = vec![0; length];
        stream.read_exact(&mut body).unwrap();
        (head.split(' ').nth(1).unwrap().parse().unwrap(), String::from_utf8(body).unwrap())
    }

    /// Says what it was asked, from another thread.
    fn echo(max: usize) -> Running {
        Server::bind(0).unwrap().run(move |mut request| {
            let data = request.body(max);
            thread::spawn(move || {
                let Some(data) = data else { return request.respond(413, &[], b"too long") };
                let said = format!("{} {} {}", request.method(), request.url(), String::from_utf8(data).unwrap());
                request.respond(200, &[("Cache-Control", "no-store")], said.as_bytes())
            });
        }).unwrap()
    }

    #[test]
    fn open_connections_never_keep_another_waiting() {
        let server = echo(100);
        let mut open: Vec<_> = (0..40).map(|_| connect(&server)).collect();
        for (i, stream) in open.iter_mut().enumerate() {
            // Half of them stop in the middle of a request.
            stream.write_all(if i % 2 == 0 { b"GET /a HTTP/1.1\r\n\r\n" } else { b"GET /a HTTP" }).unwrap();
        }
        for stream in open.iter_mut().step_by(2) {
            assert_eq!(answer(stream), (200, "GET /a ".into()));
        }
    }

    #[test]
    fn a_reader_that_stalls_keeps_nobody_waiting() {
        let large = vec![b'x'; 64 << 20];
        let server = Server::bind(0).unwrap().run(move |request| {
            let large = if request.url() == "/large" { &large[..] } else { b"small" };
            request.respond(200, &[], large);
        }).unwrap();
        let mut stalled: Vec<_> = (0..8).map(|_| connect(&server)).collect();
        for stream in &mut stalled {
            stream.write_all(b"GET /large HTTP/1.1\r\n\r\n").unwrap();
        }
        let mut other = connect(&server);
        other.write_all(b"GET / HTTP/1.1\r\n\r\n").unwrap();
        assert_eq!(answer(&mut other), (200, "small".into()));
    }

    #[test]
    fn a_client_that_takes_nothing_or_leaves_is_noticed() {
        let (tell, heard) = mpsc::channel();
        let server = Server::bind(0).unwrap().run(move |request| {
            if request.url() == "/wait" {
                assert!(!request.gone());
                tell.send(false).unwrap();
                while !request.gone() { thread::sleep(Duration::from_millis(5)) }
                return tell.send(true).unwrap();
            }
            request.patience(Duration::from_millis(200));
            tell.send(request.respond(200, &[], &vec![b'x'; 64 << 20])).unwrap();
        }).unwrap();
        let next = || heard.recv_timeout(Duration::from_secs(5)).unwrap();
        let mut stalled = connect(&server);
        stalled.write_all(b"GET / HTTP/1.1\r\n\r\n").unwrap();
        assert!(!next());
        let mut leaving = connect(&server);
        // Another request behind it is no reason to take the client for gone.
        leaving.write_all(b"GET /wait HTTP/1.1\r\n\r\nGET /wait HTTP/1.1\r\n\r\n").unwrap();
        assert!(!next());
        drop(leaving);
        assert!(next());
    }

    #[test]
    fn one_connection_serves_its_requests_in_order() {
        let server = echo(100);
        let mut stream = connect(&server);
        stream.write_all(b"POST /1 HTTP/1.1\r\nContent-Length: 3\r\n\r\noneGET /2 HTTP/1.1\r\n\r\n").unwrap();
        assert_eq!(answer(&mut stream), (200, "POST /1 one".into()));
        assert_eq!(answer(&mut stream), (200, "GET /2 ".into()));
        stream.write_all(b"POST /3 HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n3;a=b\r\nthr\r\n2\r\nee\r\n0\r\nTrailer: 1\r\n\r\n").unwrap();
        assert_eq!(answer(&mut stream), (200, "POST /3 three".into()));
        stream.write_all(b"HEAD /4 HTTP/1.1\r\nConnection: close\r\n\r\n").unwrap();
        let mut rest = String::new();
        stream.read_to_string(&mut rest).unwrap();
        assert!(rest.contains("Content-Length: 8\r\n") && rest.ends_with("\r\n\r\n"), "{rest}");
    }

    #[test]
    fn a_client_can_ask_before_it_sends_a_body() {
        let server = echo(100);
        let mut stream = connect(&server);
        stream.write_all(b"POST / HTTP/1.1\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\n").unwrap();
        assert_eq!(answer(&mut stream).0, 100);
        stream.write_all(b"ok").unwrap();
        assert_eq!(answer(&mut stream), (200, "POST / ok".into()));
    }

    #[test]
    fn an_unwanted_body_is_skipped_or_ends_the_connection() {
        let server = echo(100);
        let mut stream = connect(&server);
        stream.write_all(b"POST / HTTP/1.1\r\nContent-Length: 101\r\n\r\n").unwrap();
        assert_eq!(answer(&mut stream).0, 413);
        stream.write_all(&[b'x'; 101]).unwrap();
        stream.write_all(b"GET /next HTTP/1.1\r\n\r\n").unwrap();
        assert_eq!(answer(&mut stream), (200, "GET /next ".into()));
        for (head, status) in [
            ("Content-Length: 3\r\nExpect: 100-continue", 200),
            ("Content-Length: 101\r\nExpect: 100-continue", 413),
            ("Content-Length: 65537", 413),
            ("Content-Length: 18446744073709551615", 413),
            ("Content-Length: 18446744073709551616", 400),
            ("Content-Length: -1", 400),
            ("Content-Length: 3\r\nContent-Length: 4", 400),
            ("Content-Length: 3\r\nTransfer-Encoding: chunked", 400),
            ("Transfer-Encoding: gzip, chunked", 400),
        ] {
            let mut stream = connect(&server);
            write!(stream, "POST / HTTP/1.1\r\n{head}\r\n\r\n").unwrap();
            if status == 200 {
                assert_eq!(answer(&mut stream).0, 100);
                stream.write_all(b"yes").unwrap();
                assert_eq!(answer(&mut stream), (200, "POST / yes".into()));
                continue;
            }
            assert_eq!(answer(&mut stream).0, status, "{head}");
            assert_eq!(stream.read(&mut [0; 8]).unwrap(), 0, "{head}");
        }
        let mut stream = connect(&server);
        stream.write_all(b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nffffffffffffffff\r\n").unwrap();
        assert_eq!(answer(&mut stream).0, 413);
    }

    #[test]
    fn a_request_that_is_dropped_still_gets_an_answer() {
        let server = Server::bind(0).unwrap().run(|request| assert!(request.url() == "/", "expected")).unwrap();
        let mut stream = connect(&server);
        for path in ["/", "/panic"] {
            write!(stream, "GET {path} HTTP/1.1\r\n\r\n").unwrap();
            assert_eq!(answer(&mut stream).0, 500);
        }
    }

    #[test]
    fn a_stream_ends_only_when_it_says_so() {
        let server = Server::bind(0).unwrap().run(|request| {
            let whole = request.url() == "/whole";
            let mut out = request.stream(&[("Content-Type", "text/plain")]).unwrap();
            out.chunk(b"part").unwrap();
            if whole { out.chunk(b"").unwrap() }
        }).unwrap();
        for (path, end) in [("/whole", "4\r\npart\r\n0\r\n\r\n"), ("/cut", "4\r\npart\r\n")] {
            let mut stream = connect(&server);
            write!(stream, "GET {path} HTTP/1.1\r\n\r\n").unwrap();
            let mut all = String::new();
            stream.read_to_string(&mut all).unwrap();
            assert_eq!(all.split_once("\r\n\r\n").unwrap().1, end);
        }
    }

    #[test]
    fn a_refusal_arrives_although_nobody_wanted_the_body() {
        let server = Server::bind(0).unwrap().run(|request| {
            request.respond(401, &[], b"no");
        }).unwrap();
        for (head, size) in [("Connection: close\r\n", 200), ("Connection: close\r\n", 60_000), ("", 60_000), ("", 5_000_000)] {
            for _ in 0..30 {
                let mut stream = connect(&server);
                write!(stream, "POST / HTTP/1.1\r\n{head}Content-Length: {size}\r\n\r\n").unwrap();
                stream.write_all(&vec![b'x'; size]).unwrap();
                assert_eq!(answer(&mut stream), (401, "no".into()), "{head}{size}");
            }
        }
    }

    #[test]
    fn a_dropped_server_frees_its_port_and_ends_its_connections() {
        let server = echo(1);
        let port = server.address.port();
        assert!(Server::bind(port).is_err());
        let mut open = [connect(&server), connect(&server)];
        for stream in &mut open {
            stream.write_all(b"GET / HTTP/1.1\r\n\r\n").unwrap();
            assert_eq!(answer(stream).0, 200);
        }
        drop(server);
        for stream in &mut open {
            assert_eq!(stream.read(&mut [0; 8]).unwrap(), 0);
        }
        Server::bind(port).unwrap();
    }

    #[test]
    fn proxy_forwards_http_and_tunnels_websocket_upgrades() {
        let upstream = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let up_addr = upstream.local_addr().unwrap();
        let up_thread = thread::spawn(move || {
            // 1. Plain HTTP GET: verify Host/Origin/Referer rewriting.
            let (mut s, _) = upstream.accept().unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 4096];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = s.read(&mut buf).unwrap();
                req.extend_from_slice(&buf[..n]);
            }
            let text = String::from_utf8(req).unwrap();
            assert!(text.contains(&format!("Host: {up_addr}\r\n")), "{text}");
            assert!(text.contains(&format!("Origin: http://{up_addr}\r\n")), "{text}");
            assert!(text.contains(&format!("Referer: http://{up_addr}/app/\r\n")), "{text}");
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nvity").unwrap();
            drop(s);

            // 2. WebSocket upgrade: verify bidirectional tunnel after 101.
            let (mut ws, _) = upstream.accept().unwrap();
            let mut req = Vec::new();
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = ws.read(&mut buf).unwrap();
                req.extend_from_slice(&buf[..n]);
            }
            let text = String::from_utf8(req).unwrap();
            assert!(text.contains("Upgrade: websocket\r\n"), "{text}");
            ws.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n").unwrap();
            let mut ping = [0u8; 4];
            ws.read_exact(&mut ping).unwrap();
            assert_eq!(&ping, b"ping");
            ws.write_all(b"pong").unwrap();
        });

        let origin = "http://127.0.0.1:28173";
        let server = Server::bind(0).unwrap().run(move |request| {
            request.proxy(up_addr, origin);
        }).unwrap();

        let mut s = connect(&server);
        write!(
            s,
            "GET /app/ HTTP/1.1\r\nHost: 127.0.0.1:28173\r\nOrigin: {origin}\r\nReferer: {origin}/app/\r\n\r\n"
        ).unwrap();
        assert_eq!(answer(&mut s), (200, "vity".into()));

        let mut ws = connect(&server);
        write!(
            ws,
            "GET /?token=abc HTTP/1.1\r\nHost: 127.0.0.1:28173\r\nOrigin: {origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
        ).unwrap();
        assert_eq!(answer(&mut ws).0, 101);
        ws.write_all(b"ping").unwrap();
        let mut pong = [0u8; 4];
        ws.read_exact(&mut pong).unwrap();
        assert_eq!(&pong, b"pong");
        let _ = ws.shutdown(Shutdown::Both);
        up_thread.join().unwrap();
    }
}
