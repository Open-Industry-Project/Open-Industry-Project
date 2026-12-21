use super::*;
use std::net::TcpStream;

/// Stands in for the person: what they say, and how often they were asked.
pub(super) static PERSON: Mutex<(bool, usize)> = Mutex::new((false, 0));
/// Held by a test that asks them.
pub(super) static ALONE: Mutex<()> = Mutex::new(());

pub(super) fn answer() -> Option<bool> {
    let mut person = PERSON.lock().unwrap();
    person.1 += 1;
    Some(person.0)
}

/// A request, and the server that answers it.
pub(super) fn send(
    page: &Arc<Page>,
    path: &str,
    headers: &str,
    data: Value,
    handler: fn(Arc<Page>, Request, Arc<AtomicBool>),
) -> (Running, TcpStream) {
    let server = Server::bind(0).unwrap();
    let address = server.address().unwrap();
    let page = page.clone();
    let server = server.run(move |req| handler(page.clone(), req, Arc::new(AtomicBool::new(true)))).unwrap();
    let mut socket = TcpStream::connect(address).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let payload = if data.is_null() {
        String::new()
    } else {
        data.to_string()
    };
    let method = if data.is_null() { "GET" } else { "POST" };
    write!(socket,"{method} {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{headers}\r\n{payload}", payload.len()).unwrap();
    (server, socket)
}

pub(super) fn http(
    page: &Arc<Page>,
    path: &str,
    headers: &str,
    data: Value,
    handler: fn(Arc<Page>, Request, Arc<AtomicBool>),
) -> (u16, Value) {
    let (_server, mut socket) = send(page, path, headers, data, handler);
    let mut out = String::new();
    socket.read_to_string(&mut out).unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap();
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

#[test]
fn stalled_event_reader_fails_closed() {
    let (page, _rx) = Page::new("test");
    for i in 0..128 {
        assert!(page.emit("event", json!(i)))
    }
    assert!(!page.emit("event", Value::Null));
    assert!(!page.open.load(Ordering::Acquire));
}
