//! One approved endpoint per link. Only complete polls publish a new image.
//! The watchdog runs independently of DNS, socket I/O and the editor's render loop.
mod registers;
mod s7;
mod slmp;
#[cfg(test)]
mod tests;
mod wire;

use super::*;
use registers::Block;
use wire::{Client, Failure, Stats};

const PERIOD: Duration = Duration::from_millis(20);
const RETRY: Duration = Duration::from_secs(1);
const WATCHDOG: Duration = Duration::from_secs(1);

// Snapshot the sensor values before socket I/O. Latching the next frame
// and checking the watchdog must stay responsive during a stalled poll.
trait Latch: Send + 'static {
    fn latch(&mut self, tags: &Value);
}

trait Driver: Send + 'static {
    type Sensors: Latch;

    fn off(&self) -> Value;
    fn snapshot(&mut self, current: &Self::Sensors);
    fn handshake(&mut self, client: &mut Client) -> io::Result<()>;
    fn poll(&mut self, client: &mut Client, stats: &mut Stats) -> Result<Option<Value>, Failure>;
    fn retry_refused(&self) -> bool {
        true
    }
}

pub(super) struct Handle {
    pub id: u64,
    latch: Box<dyn Fn(&Value) + Send + Sync>,
    stream: Option<TcpStream>,
}

impl Drop for Handle {
    fn drop(&mut self) {
        if let Some(stream) = &self.stream {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

impl Handle {
    pub fn latch(&self, tags: &Value) {
        (self.latch)(tags);
    }
}

struct State {
    stats: Stats,
    answer: Option<Instant>,
    connected: bool,
    refusing: bool,
    stale: bool,
    error: Option<String>,
    failure: Value,
    outputs: Value,
    off: Value,
    sent: Option<Instant>,
    dirty: bool,
}

impl State {
    fn event(&mut self, link: u64, id: u64, now: Instant) -> Option<Value> {
        let age = self.answer.map(|t| now.saturating_duration_since(t));
        let stale = age.is_some_and(|elapsed| !self.connected || elapsed > WATCHDOG);
        if !self.dirty
            && self.stale == stale
            && self
                .sent
                .is_some_and(|t| now.saturating_duration_since(t) < Duration::from_millis(200))
        {
            return None;
        }
        // Status heartbeats carry the request counters and age. Avoid
        // cloning and serialising a wide register bank just for those.
        let publish = self.dirty || self.stale != stale || self.sent.is_none();
        self.dirty = false;
        self.stale = stale;
        self.sent = Some(now);
        let mut event = json!({
            "id":id, "link":link, "connected":self.connected, "stale":stale, "refusing":self.refusing,
            "sinceLastRequestMs":age.map(|d|d.as_millis()), "error":self.error,
            "failure":self.failure,
            "requests":self.stats.requests, "exceptions":self.stats.exceptions
        });
        if publish {
            event["outputs"] = if stale { &self.off } else { &self.outputs }.clone();
        }
        Some(event)
    }

    fn status(&mut self, connected: bool, error: Option<String>, failure: Value) {
        self.dirty |= self.connected != connected || self.error != error || self.failure != failure;
        self.connected = connected;
        self.refusing = false;
        self.error = error;
        self.failure = failure;
    }
}

pub(super) fn start(
    page: &Arc<Page>,
    link: u64,
    id: u64,
    host: &str,
    port: u16,
    data: &Value,
) -> Value {
    let session = Session {
        page: Arc::clone(page),
        link,
        id,
        host: host.to_owned(),
        port,
    };
    let initial = &data["initial"];
    match data["protocol"].as_str() {
        Some("modbus-tcp-client") => {
            let Some((write, read)) = registers::blocks(&data["points"]) else {
                return json!({"error":"Invalid Modbus register map","id":0});
            };
            let Some(unit) = data["unitId"].as_u64().and_then(|n| u8::try_from(n).ok()) else {
                return json!({"error":"Invalid Modbus unit","id":0});
            };
            session.start(initial, registers::Plan::bind(write, read, unit, None))
        }
        Some("slmp") => {
            let Some((write, read, plan)) = slmp::Plan::bind(&data["points"]) else {
                return json!({"error":"Invalid SLMP point map","id":0});
            };
            session.start(initial, registers::Plan::bind(write, read, 0, Some(plan)))
        }
        Some("s7") => {
            let Some(binding) = s7::Plan::bind(data) else {
                return json!({"error":"Invalid S7 point map or endpoint","id":0});
            };
            session.start(initial, binding)
        }
        _ => json!({"error":"Invalid PLC protocol","id":0}),
    }
}

struct Session {
    page: Arc<Page>,
    link: u64,
    id: u64,
    host: String,
    port: u16,
}

impl Session {
    fn start<D: Driver>(self, initial: &Value, (mut inputs, driver): (D::Sensors, D)) -> Value {
        inputs.latch(initial);
        let inputs = Arc::new(Mutex::new(inputs));
        let off = driver.off();
        let state = Arc::new(Mutex::new(State {
            stats: Stats::default(),
            answer: None,
            connected: false,
            refusing: false,
            stale: false,
            error: None,
            failure: Value::Null,
            outputs: off.clone(),
            off,
            sent: None,
            dirty: true,
        }));
        let (link, id) = (self.link, self.id);
        {
            let mut sockets = self.page.plc.lock().unwrap();
            if sockets.links.get(&link) != Some(&id) {
                return json!({"error":"Link cancelled","id":0});
            }
            let shared = Arc::clone(&inputs);
            sockets.pollers.insert(
                link,
                Handle {
                    id,
                    latch: Box::new(move |tags| shared.lock().unwrap().latch(tags)),
                    stream: None,
                },
            );
        }
        let actor = Arc::clone(&self.page);
        let shared = Arc::clone(&state);
        thread::spawn(move || {
            while actor.current(link, id) {
                let message = shared.lock().unwrap().event(link, id, Instant::now());
                if let Some(message) = message
                    && !actor.emit("poll", message)
                {
                    break;
                }
                thread::sleep(PERIOD);
            }
        });
        thread::spawn(move || self.run(driver, inputs, state));
        json!({"error":"","id":id})
    }

    fn connect(&self, driver: &mut impl Driver) -> io::Result<Client> {
        let stream = self.page.dial(self.link, self.id, &self.host, self.port)?;
        stream.set_nodelay(true)?;
        {
            let mut sockets = self.page.plc.lock().unwrap();
            let handle = sockets
                .pollers
                .get_mut(&self.link)
                .filter(|h| h.id == self.id)
                .ok_or(io::ErrorKind::ConnectionAborted)?;
            handle.stream = Some(stream.try_clone()?);
        }
        let mut client = Client {
            stream,
            unit: 0,
            tid: 0,
        };
        if let Err(e) = driver.handshake(&mut client) {
            let _ = client.stream.shutdown(Shutdown::Both);
            return Err(e);
        }
        Ok(client)
    }

    fn run<D: Driver>(
        self,
        mut driver: D,
        inputs: Arc<Mutex<D::Sensors>>,
        status: Arc<Mutex<State>>,
    ) {
        let mut stats = Stats::default();
        while self.page.current(self.link, self.id) {
            match self.connect(&mut driver) {
                Ok(mut client) => {
                    status.lock().unwrap().status(true, None, Value::Null);
                    while self.page.current(self.link, self.id) {
                        let start = Instant::now();
                        driver.snapshot(&inputs.lock().unwrap());
                        let result = driver.poll(&mut client, &mut stats);
                        let mut period = PERIOD;
                        {
                            let mut state = status.lock().unwrap();
                            state.stats.clone_from(&stats);
                            match result {
                                Ok(changes) => {
                                    if let Some(image) = changes {
                                        state.outputs = image;
                                        state.dirty = true;
                                    }
                                    state.dirty |= state.answer.is_none();
                                    state.answer = Some(Instant::now());
                                    state.status(true, None, Value::Null);
                                }
                                Err(Failure::Refused(e)) => {
                                    if driver.retry_refused() {
                                        period = RETRY;
                                    }
                                    state.status(true, Some(e), Value::Null);
                                    state.refusing = driver.retry_refused();
                                }
                                Err(Failure::Timeout(fc)) => state.status(
                                    true,
                                    Some(format!("no answer to FC{fc} within 500 ms")),
                                    Value::Null,
                                ),
                                Err(Failure::Closed(e)) => {
                                    state.status(false, Some(e.to_string()), Value::Null);
                                    break;
                                }
                            }
                        }
                        thread::sleep(period.saturating_sub(start.elapsed()));
                    }
                    let _ = client.stream.shutdown(Shutdown::Both);
                }
                Err(e) => {
                    let failure = super::failure(&e, self.port);
                    status
                        .lock()
                        .unwrap()
                        .status(false, Some(e.to_string()), failure);
                }
            }
            thread::sleep(RETRY);
        }
    }
}
