//! The page owns the approved TCP connection. The shared S7 kernel owns
//! packet framing, batch boundaries, value conversion and the complete image.
use super::*;
use oip_s7::{self as kernel, Area, Error as S7Error, Frame, Item, Kind, Operation, Point};

#[cfg(test)]
mod tests;

pub(super) struct Sensors {
    slots: HashMap<String, usize>,
    values: Vec<f64>,
}

// JSON carries booleans, numbers and numeric strings. Match Number(value)
// followed by the editor's finite-value check. NaN means never supplied.
fn number(value: &Value) -> f64 {
    let n = match value {
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) => {
            let s = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
            let radix = match s.as_bytes() {
                [b'0', b'x' | b'X', ..] => 16,
                [b'0', b'o' | b'O', ..] => 8,
                [b'0', b'b' | b'B', ..] => 2,
                _ => 0,
            };
            if radix == 0 {
                s.parse::<f64>().unwrap_or(0.0)
            } else {
                s[2..]
                    .chars()
                    .try_fold(0.0, |n, c| {
                        Some(n * f64::from(radix) + f64::from(c.to_digit(radix)?))
                    })
                    .unwrap_or(0.0)
            }
        }
        _ => value.as_f64().unwrap_or(0.0),
    };
    if n.is_finite() { n } else { 0.0 }
}

impl Latch for Sensors {
    fn latch(&mut self, tags: &Value) {
        if let Some(tags) = tags.as_object() {
            for (tag, value) in tags {
                if let Some(&i) = self.slots.get(tag) {
                    self.values[i] = number(value);
                }
            }
        }
    }
}

pub(super) struct Plan {
    poller: kernel::Poller,
    outputs: Vec<(String, Kind)>,
    previous: Vec<f64>,
    transport: Transport,
    pdu: usize,
    request: Vec<u8>,
}

fn point(row: &Value) -> Option<Point> {
    let area = match (row["area"].as_str()?, row.get("db")) {
        ("I", None) => Area::I,
        ("Q", None) => Area::Q,
        ("M", None) => Area::M,
        ("DB", Some(db)) => Area::Db(u16::try_from(db.as_u64()?).ok()?),
        _ => return None,
    };
    let (kind, bit) = match (row["size"].as_str()?, row["type"].as_str()?, row.get("bit")) {
        ("X", "BOOL", Some(b)) => (Kind::Bool, Some(u8::try_from(b.as_u64()?).ok()?)),
        ("B", "BYTE", None) => (Kind::Byte, None),
        ("W", "INT", None) => (Kind::Int, None),
        ("D", "DINT", None) => (Kind::Dint, None),
        ("D", "REAL", None) => (Kind::Real, None),
        _ => return None,
    };
    Some(Point {
        area,
        byte: u16::try_from(row["byte"].as_u64()?).ok()?,
        bit,
        kind,
    })
}

impl Plan {
    pub(super) fn bind(data: &Value) -> Option<(Sensors, Self)> {
        let rack = u8::try_from(data["rack"].as_u64()?).ok()?;
        let slot = u8::try_from(data["slot"].as_u64()?).ok()?;
        let rows = data["points"].as_array()?;
        if rack > 7 || slot > 31 || rows.len() > kernel::MAX_POINTS {
            return None;
        }
        let (mut write, mut read) = (Vec::new(), Vec::new());
        let mut slots = HashMap::new();
        let mut outputs = Vec::new();
        let mut names = HashSet::new();
        let mut ranges = Vec::with_capacity(rows.len());
        for row in rows {
            let tag = row["tag"].as_str()?;
            if tag.is_empty() || !names.insert(tag) {
                return None;
            }
            let p = point(row)?;
            let first = usize::from(p.byte) * 8 + usize::from(p.bit.unwrap_or(0));
            let width = if p.bit.is_some() {
                1
            } else {
                8 * p.kind.width()
            };
            ranges.push((p.area, first, first + width));
            match row["dir"].as_str()? {
                "toPlc" if p.area != Area::Q => {
                    slots.insert(tag.to_owned(), write.len());
                    write.push(p);
                }
                // Watch-only sessions read the CPU's input image too.
                "fromPlc" => {
                    outputs.push((tag.to_owned(), p.kind));
                    read.push(p);
                }
                _ => return None,
            }
        }
        // Distinct bits of a byte may travel in opposite directions. A
        // whole-byte write may never overlap another binding.
        ranges.sort_unstable();
        if ranges
            .windows(2)
            .any(|pair| pair[0].0 == pair[1].0 && pair[0].2 > pair[1].1)
        {
            return None;
        }
        let sensors = Sensors {
            slots,
            values: vec![f64::NAN; write.len()],
        };
        let plan = Self {
            previous: vec![0.0; read.len()],
            outputs,
            poller: kernel::Poller::new(write, read).ok()?,
            transport: Transport {
                rack,
                slot,
                parser: kernel::Stream::default(),
                packet: Vec::with_capacity(kernel::REQUESTED_PDU + 7),
                reply: Vec::with_capacity(kernel::REQUESTED_PDU),
            },
            pdu: kernel::MIN_PDU,
            request: Vec::with_capacity(kernel::REQUESTED_PDU),
        };
        Some((sensors, plan))
    }

    fn image(&self, values: impl Iterator<Item = f64>) -> Value {
        let tags = self.outputs.iter().zip(values).map(|((tag, kind), n)| {
            let value = match kind {
                Kind::Bool => Value::Bool(n != 0.0),
                Kind::Byte | Kind::Int | Kind::Dint => Value::from(n as i32),
                Kind::Real => Value::from(if n.is_finite() { n } else { 0.0 }),
            };
            (tag.clone(), value)
        });
        Value::Object(tags.collect())
    }
}

impl Driver for Plan {
    type Sensors = Sensors;

    fn off(&self) -> Value {
        self.image(std::iter::repeat(0.0))
    }

    fn snapshot(&mut self, current: &Sensors) {
        self.poller.inputs().copy_from_slice(&current.values);
    }

    fn handshake(&mut self, client: &mut Client) -> io::Result<()> {
        self.transport.parser = kernel::Stream::default();
        self.transport.exchange(&mut client.stream, None)?;
        let reference = self.poller.next_reference();
        kernel::setup(reference, kernel::REQUESTED_PDU as u16, &mut self.request);
        let reply = self
            .transport
            .exchange(&mut client.stream, Some(&self.request))?;
        self.pdu = kernel::setup_answer(reply, reference)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, diagnostic(e, None, &[])))?;
        Ok(())
    }

    fn poll(&mut self, client: &mut Client, stats: &mut Stats) -> Result<Option<Value>, Failure> {
        self.poller.begin(self.pdu).map_err(invalid)?;
        while let Some(op) = self.poller.request(&mut self.request).map_err(invalid)? {
            let function = match op {
                Operation::Read => 4,
                Operation::Write => 5,
            };
            *stats.requests.entry(function).or_default() += 1;
            let reply = self
                .transport
                .exchange(&mut client.stream, Some(&self.request))?;
            if let Err(e) = self.poller.accept(reply) {
                stats.exceptions += 1;
                return Err(Failure::Refused(diagnostic(
                    e,
                    Some(op),
                    self.poller.current_items(),
                )));
            }
        }
        let values = self.poller.outputs();
        if values
            .iter()
            .zip(&self.previous)
            .all(|(v, old)| v.to_bits() == old.to_bits())
        {
            return Ok(None);
        }
        self.previous.copy_from_slice(values);
        Ok(Some(self.image(values.iter().copied())))
    }
}

fn invalid(error: S7Error) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        format!("invalid S7 packet: {error:?}"),
    )
}

struct Transport {
    rack: u8,
    slot: u8,
    parser: kernel::Stream,
    packet: Vec<u8>,
    reply: Vec<u8>,
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| io::ErrorKind::TimedOut.into())
}

impl Transport {
    /// None requests a COTP connection. Each exchange shares one deadline
    /// across partial writes, TCP reads, COTP fragments and stale replies.
    fn exchange(&mut self, stream: &mut TcpStream, request: Option<&[u8]>) -> io::Result<&[u8]> {
        let expected = if let Some(request) = request {
            kernel::frame(request, &mut self.packet).map_err(invalid)?;
            Some(&request[4..6])
        } else {
            self.packet.clear();
            self.packet
                .extend_from_slice(&kernel::connect(self.rack, self.slot));
            None
        };
        let deadline = Instant::now() + wire::ANSWER;
        let mut bytes = self.packet.as_slice();
        while !bytes.is_empty() {
            stream.set_write_timeout(Some(remaining(deadline)?))?;
            match stream.write(bytes) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => bytes = &bytes[n..],
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        self.reply.clear();
        let mut chunk = [0; 2048];
        loop {
            stream.set_read_timeout(Some(remaining(deadline)?))?;
            let n = match stream.read(&mut chunk) {
                Ok(0) if expected.is_none() => return Err(self.rejected()),
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        format!(
                            "no answer from the CPU within {} ms",
                            wire::ANSWER.as_millis()
                        ),
                    ));
                }
                Err(e) => return Err(e),
            };
            let (mut confirmed, mut refused) = (false, false);
            self.parser
                .push(&chunk[..n], |frame| match frame {
                    Frame::Confirm => confirmed = true,
                    Frame::Refused => refused = true,
                    Frame::Pdu(data)
                        if expected.is_some()
                            && data.get(4..6) == expected
                            && self.reply.is_empty() =>
                    {
                        self.reply.extend_from_slice(data);
                    }
                    _ => {}
                })
                .map_err(invalid)?;
            if refused {
                return Err(self.rejected());
            }
            if (expected.is_none() && confirmed) || !self.reply.is_empty() {
                return Ok(&self.reply);
            }
        }
    }

    fn rejected(&self) -> io::Error {
        io::Error::new(
            io::ErrorKind::ConnectionAborted,
            format!(
                "the CPU refused the connection to rack {}, slot {}: check the rack and slot",
                self.rack, self.slot
            ),
        )
    }
}

fn address(item: &Item) -> String {
    let area = match item.area {
        Area::I => "I".to_owned(),
        Area::Q => "Q".to_owned(),
        Area::M => "M".to_owned(),
        Area::Db(db) => format!("DB{db}.DB"),
    };
    let byte = item.byte;
    if let Some(bit) = item.bit {
        let x = if matches!(item.area, Area::Db(_)) {
            "X"
        } else {
            ""
        };
        format!("{area}{x}{byte}.{bit}")
    } else if item.length == 1 {
        format!("{area}B{byte}")
    } else {
        format!("{area}B{byte}-{}", usize::from(byte) + item.length - 1)
    }
}

fn diagnostic(error: S7Error, op: Option<Operation>, items: &[Item]) -> String {
    let action = match op {
        Some(Operation::Read) => "read",
        Some(Operation::Write) => "write",
        None => "setup",
    };
    if let S7Error::Item(i, code) = error {
        let item = &items[i];
        let why = match (item.area, code) {
            (Area::Db(db), 5 | 10) => format!(
                "check that DB{db} exists and turn off 'Optimized block access' for DB{db} before downloading it"
            ),
            (_, 1) => "a hardware fault".into(),
            (_, 3) => "access is not allowed by the CPU's protection level".into(),
            (_, 5) => "the address is out of range".into(),
            (_, 6) => "the CPU does not support that data type".into(),
            (_, 7) => "the data type is inconsistent".into(),
            (_, 10) => "that object does not exist".into(),
            _ => format!("return code 0x{code:02X}"),
        };
        return format!("the CPU refused a {action} of {}: {why}", address(item));
    }
    let what = if op.is_some() {
        format!(
            "a {action} of {}",
            items.iter().map(address).collect::<Vec<_>>().join(", ")
        )
    } else {
        "the setup of communication".into()
    };
    if let S7Error::Refused(code) = error {
        let why = match code {
            0x8104 => {
                "the CPU does not allow it. If PUT/GET is off, turn on 'Permit access with PUT/GET communication from remote partner' in the CPU's settings and download the hardware configuration"
            }
            0x8500 => "the request was larger than the PDU the CPU agreed to",
            _ => "check the CPU's communication settings",
        };
        return format!("the CPU refused {what} (error 0x{code:04X}): {why}");
    }
    format!("the CPU returned an invalid answer to {what}: {error:?}")
}
