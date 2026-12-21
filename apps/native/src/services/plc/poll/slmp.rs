//! The link owns the deadline and socket. Only a complete poll publishes its input block.
use super::*;
use oip_slmp::{self as slmp, Batch, Error, Point};
use wire::{ANSWER, read};

pub(super) struct Plan(slmp::Plan);

impl Plan {
    pub fn bind(points: &Value) -> Option<(Block, Block, Self)> {
        let (mut write, mut read) = (Block::default(), Block::default());
        let mut table = Vec::new();
        for point in points.as_array()? {
            let to_plc = match point["dir"].as_str()? {
                "toPlc" => true,
                "fromPlc" => false,
                _ => return None,
            };
            let block = if to_plc { &mut write } else { &mut read };
            table.push(Point {
                device: u8::try_from(point["code"].as_u64()?).ok()?,
                number: u32::try_from(point["number"].as_u64()?).ok()?,
                bits: point["type"] == "BOOL",
                words: block.append(point)?,
                write: to_plc,
            });
        }
        Some((write, read, Self(slmp::Plan::bind(&table).ok()?)))
    }

    pub fn poll(
        &self,
        stream: &mut TcpStream,
        stats: &mut Stats,
        words: &[u16],
        supplied: &[bool],
        inputs: &mut [u16],
    ) -> Result<(), Failure> {
        stream.set_write_timeout(Some(ANSWER))?;
        let mut packet = [0; slmp::MAX_REQUEST];
        let mut cursor = 0;
        while let Some(batch) = self.0.next(&mut cursor, supplied) {
            let n = self.0.request(&batch, words, &mut packet);
            let command = if batch.write { slmp::WRITE } else { slmp::READ };
            *stats.requests.entry(command).or_default() += 1;
            self.exchange(stream, &packet[..n], &batch, inputs)
                .inspect_err(|_| stats.exceptions += 1)?;
        }
        Ok(())
    }

    fn exchange(
        &self,
        stream: &mut TcpStream,
        request: &[u8],
        batch: &Batch,
        inputs: &mut [u16],
    ) -> Result<(), Failure> {
        let until = Instant::now() + ANSWER;
        stream.write_all(request)?;
        // There is no transaction number. A timeout or bad header requires a fresh stream.
        let mut frame = [0; slmp::MAX_RESPONSE];
        read(stream, &mut frame[..slmp::HEADER], until)?;
        let size = slmp::response_size(&frame[..slmp::HEADER])
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.message()))?;
        read(stream, &mut frame[slmp::HEADER..size], until)?;
        self.0.accept(batch, &frame[..size], inputs).map_err(|e| {
            let op = if batch.write { "write" } else { "read" };
            let what = format!(
                "a {op} of device 0x{:02X} at {}",
                batch.item.device, batch.item.number
            );
            let reason = e.message();
            Failure::Refused(if let Error::Refused(code) = e {
                format!("the CPU refused {what} (end code 0x{code:04X}): {reason}")
            } else {
                format!("the CPU answered {what} incorrectly: {reason}")
            })
        })
    }
}
