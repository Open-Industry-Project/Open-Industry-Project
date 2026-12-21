use super::protocol::{Batch, batch};
use super::{
    Error, Item, MAX_POINTS, MIN_PDU, Operation, Point, REQUESTED_PDU, max_read_bytes, read_answer,
    request, write_answer,
};

const MERGE_GAP: usize = 16;

struct ReadPlan {
    /// Unsliced runs in wire order. Each point has an offset in their
    /// concatenation, even if a PDU boundary falls inside that point.
    runs: Vec<Item>,
    offsets: Vec<usize>,
    bytes: usize,
}

impl ReadPlan {
    fn bind(points: &[Point]) -> Result<Self, Error> {
        if points.len() > MAX_POINTS {
            return Err(Error::Limit);
        }
        let mut order: Vec<_> = (0..points.len()).collect();
        order.sort_unstable_by_key(|&i| (points[i].area, points[i].byte));
        let mut offsets = vec![0; points.len()];
        let mut runs: Vec<Item> = Vec::new();
        let mut bytes = 0;
        for i in order {
            let p = points[i];
            p.validate()?;
            let width = p.kind.width();
            if let Some(run) = runs.last_mut()
                && p.area == run.area
                && usize::from(p.byte - run.byte) <= run.length + MERGE_GAP
            {
                let from = usize::from(p.byte - run.byte);
                let start = bytes - run.length;
                offsets[i] = start + from;
                run.length = run.length.max(from + width);
                bytes = start + run.length;
            } else {
                offsets[i] = bytes;
                bytes += width;
                runs.push(Item {
                    bit: None,
                    ..p.item()
                });
            }
        }
        Ok(Self {
            runs,
            offsets,
            bytes,
        })
    }

    fn split(&self, pdu: usize, items: &mut Vec<Item>) -> Result<(), Error> {
        if !(MIN_PDU..=REQUESTED_PDU).contains(&pdu) {
            return Err(Error::Invalid);
        }
        items.clear();
        let max = max_read_bytes(pdu);
        for &run in &self.runs {
            for at in (0..run.length).step_by(max) {
                items.push(Item {
                    byte: run.byte + at as u16,
                    length: max.min(run.length - at),
                    ..run
                });
            }
        }
        Ok(())
    }
}

pub fn read_runs(points: &[Point], pdu: usize) -> Result<Vec<Item>, Error> {
    let mut items = Vec::new();
    ReadPlan::bind(points)?.split(pdu, &mut items)?;
    Ok(items)
}

/// Collect latched values once at poll start. The caller may change the
/// latch while waiting for the CPU without tearing a multi-job write.
fn collect(points: &[Point], values: &[f64], items: &mut Vec<Item>, bytes: &mut Vec<u8>) -> bool {
    bytes.clear();
    let mut changed = false;
    let mut n = 0;
    for (&point, &v) in points.iter().zip(values) {
        if v.is_nan() {
            continue;
        }
        let item = point.item();
        if let Some(old) = items.get_mut(n) {
            if *old != item {
                *old = item;
                changed = true;
            }
        } else {
            items.push(item);
            changed = true;
        }
        point.kind.encode(v, bytes);
        n += 1;
    }
    changed |= n != items.len();
    items.truncate(n);
    changed
}

#[derive(Default)]
struct Jobs {
    items: Vec<Item>,
    batches: Vec<Batch>,
    bytes: Vec<u8>,
}

pub struct Poller {
    inputs: Vec<Point>,
    outputs: Vec<Point>,
    latched: Vec<f64>,
    published: Vec<f64>,
    plan: ReadPlan,
    reads: Jobs,
    writes: Jobs,
    pdu: usize,
    reference: u16,
    cursor: usize,
    waiting: Option<u16>,
}

impl Poller {
    /// Inputs are simulator-written points. Outputs are CPU-written points.
    pub fn new(inputs: Vec<Point>, outputs: Vec<Point>) -> Result<Self, Error> {
        if inputs.len() + outputs.len() > MAX_POINTS {
            return Err(Error::Limit);
        }
        for p in &inputs {
            p.validate()?;
        }
        let plan = ReadPlan::bind(&outputs)?;
        Ok(Self {
            reads: Jobs {
                bytes: vec![0; plan.bytes],
                ..Jobs::default()
            },
            writes: Jobs {
                items: Vec::with_capacity(inputs.len()),
                bytes: Vec::with_capacity(inputs.len() * 4),
                ..Jobs::default()
            },
            latched: vec![f64::NAN; inputs.len()],
            published: vec![0.0; outputs.len()],
            inputs,
            outputs,
            plan,
            pdu: 0,
            reference: 0,
            cursor: 0,
            waiting: None,
        })
    }

    /// A NaN slot denotes an unreported point and is omitted from writes.
    pub fn inputs(&mut self) -> &mut [f64] {
        &mut self.latched
    }

    /// The last complete image, in binding order. Initially all zeroes.
    pub fn outputs(&self) -> &[f64] {
        &self.published
    }

    pub fn write_items(&self, items: &mut Vec<Item>, bytes: &mut Vec<u8>) {
        collect(&self.inputs, &self.latched, items, bytes);
    }

    pub fn next_reference(&mut self) -> u16 {
        self.reference = self.reference.wrapping_add(1).max(1);
        self.reference
    }

    /// Start a fresh cycle after a successful poll, a refusal or a dropped
    /// connection. A new negotiated size changes batch cuts, never addresses.
    pub fn begin(&mut self, pdu: usize) -> Result<(), Error> {
        let resized = self.pdu != pdu;
        if resized {
            self.plan.split(pdu, &mut self.reads.items)?;
            batch(
                Operation::Read,
                &self.reads.items,
                pdu,
                &mut self.reads.batches,
            );
        }
        let w = &mut self.writes;
        let changed = collect(&self.inputs, &self.latched, &mut w.items, &mut w.bytes);
        if resized || changed {
            batch(Operation::Write, &w.items, pdu, &mut w.batches);
        }
        self.pdu = pdu;
        self.cursor = 0;
        self.waiting = None;
        Ok(())
    }

    fn current(&self) -> Option<(Operation, &Jobs, &Batch)> {
        if let Some(batch) = self.writes.batches.get(self.cursor) {
            Some((Operation::Write, &self.writes, batch))
        } else {
            self.reads
                .batches
                .get(self.cursor - self.writes.batches.len())
                .map(|b| (Operation::Read, &self.reads, b))
        }
    }

    /// Available on errors so a host can name the refused address.
    pub fn current_items(&self) -> &[Item] {
        self.current()
            .map_or(&[], |(_, jobs, batch)| &jobs.items[batch.items.clone()])
    }

    /// Send the returned job, then pass its answer to accept. None ends the cycle.
    pub fn request(&mut self, out: &mut Vec<u8>) -> Result<Option<Operation>, Error> {
        if self.pdu == 0 || self.waiting.is_some() {
            return Err(Error::Sequence);
        }
        if self.current().is_none() {
            return Ok(None);
        }
        let reference = self.next_reference();
        let (op, jobs, batch) = self.current().unwrap();
        let payload = if op == Operation::Write {
            &jobs.bytes[batch.bytes.clone()]
        } else {
            &[][..]
        };
        request(
            op,
            reference,
            &jobs.items[batch.items.clone()],
            payload,
            out,
        )?;
        self.waiting = Some(reference);
        Ok(Some(op))
    }

    pub fn accept(&mut self, response: &[u8]) -> Result<(), Error> {
        let reference = self.waiting.take().ok_or(Error::Sequence)?;
        if response.len() > self.pdu {
            return Err(Error::Limit);
        }
        if let Some(batch) = self.writes.batches.get(self.cursor) {
            write_answer(response, reference, batch.items.len())?;
        } else {
            let i = self.cursor - self.writes.batches.len();
            let batch = &self.reads.batches[i];
            read_answer(
                response,
                reference,
                &self.reads.items[batch.items.clone()],
                &mut self.reads.bytes[batch.bytes.clone()],
            )?;
            if i + 1 == self.reads.batches.len() {
                // A refusal of any job leaves the previous image intact.
                for (i, point) in self.outputs.iter().enumerate() {
                    let at = self.plan.offsets[i];
                    self.published[i] = point
                        .kind
                        .decode(&self.reads.bytes[at..], point.bit.unwrap_or(0))?;
                }
            }
        }
        self.cursor += 1;
        Ok(())
    }
}
