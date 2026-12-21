//! Only one request is in flight. A late reply to a timed-out request is discarded.
use super::*;
use oip_modbus as modbus;

pub(super) const ANSWER: Duration = Duration::from_millis(500);

#[derive(Default, Clone)]
pub(super) struct Stats {
    pub requests: HashMap<u16, u64>,
    pub exceptions: u64,
}

#[derive(Debug)]
pub(super) enum Failure {
    Closed(io::Error),
    Refused(String),
    Timeout(u8),
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::Closed(error)
    }
}

pub(super) struct Client {
    pub stream: TcpStream,
    pub unit: u8,
    pub tid: u16,
}

pub(super) fn read(
    stream: &mut TcpStream,
    mut buffer: &mut [u8],
    until: Instant,
) -> io::Result<()> {
    while !buffer.is_empty() {
        let left = until
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or(io::ErrorKind::TimedOut)?;
        stream.set_read_timeout(Some(left))?;
        let n = stream.read(buffer)?;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        buffer = &mut buffer[n..];
    }
    Ok(())
}

impl Client {
    fn request(
        &mut self,
        stats: &mut Stats,
        mut request: modbus::Request<'_>,
    ) -> Result<(), Failure> {
        let fc = request.function();
        self.tid = self.tid.wrapping_add(1);
        let mut packet = [0; modbus::MAX_FRAME];
        let len = request.frame(self.tid, self.unit, &mut packet);
        *stats.requests.entry(u16::from(fc)).or_default() += 1;
        let until = Instant::now() + ANSWER;
        self.stream.write_all(&packet[..len])?;
        loop {
            let mut header = [0; modbus::MBAP];
            // A silent connection can recover. A timeout partway through a frame
            // needs a new stream because its next byte is not a header.
            if let Err(e) = read(&mut self.stream, &mut header[..1], until) {
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) {
                    return Err(Failure::Timeout(fc));
                }
                return Err(e.into());
            }
            read(&mut self.stream, &mut header[1..], until)?;
            let header = modbus::Header::decode(&header)
                .ok()
                .filter(|h| h.modbus)
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "Invalid Modbus TCP header")
                })?;
            let reply = &mut packet[..header.pdu_len];
            read(&mut self.stream, reply, until)?;
            if header.transaction != self.tid {
                continue;
            }
            return request.answer(reply).map_err(|error| {
                stats.exceptions += 1;
                let address = request.address();
                let end = address + request.count() - 1;
                let what = if fc == 16 {
                    format!("a write of holding registers {address}-{end}")
                } else {
                    format!("a read of input registers {address}-{end}")
                };
                let why = if let modbus::ReplyError::Refused(code) = error {
                    let detail = modbus::exception_name(code);
                    format!("the PLC refused {what}: exception {code} ({detail})")
                } else {
                    format!("the PLC returned an invalid answer to {what}")
                };
                Failure::Refused(why)
            });
        }
    }

    pub fn poll(
        &mut self,
        stats: &mut Stats,
        start: usize,
        values: &[u16],
        first: usize,
        inputs: &mut [u16],
    ) -> Result<(), Failure> {
        use modbus::{MAX_READ_REGISTERS as READ, MAX_WRITE_REGISTERS as WRITE};
        let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "Invalid Modbus register map");
        if start.saturating_add(values.len()) > modbus::SPACE
            || first.saturating_add(inputs.len()) > modbus::SPACE
        {
            return Err(invalid().into());
        }
        self.stream.set_write_timeout(Some(ANSWER))?;
        for (i, words) in values.chunks(WRITE).enumerate() {
            let request = modbus::Request::write(start + i * WRITE, words).ok_or_else(invalid)?;
            self.request(stats, request)?;
        }
        for (i, words) in inputs.chunks_mut(READ).enumerate() {
            let request = modbus::Request::read(first + i * READ, words).ok_or_else(invalid)?;
            self.request(stats, request)?;
        }
        Ok(())
    }
}
