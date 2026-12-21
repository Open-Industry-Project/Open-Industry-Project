//! A bit occupies one position in a word. Two-word values put the low word first.
use super::*;

enum Kind {
    Bit(u16),
    Int,
    Uint,
    Dint,
    Real,
}

struct Point {
    offset: usize,
    kind: Kind,
}

#[derive(Default)]
pub(super) struct Block {
    points: std::collections::BTreeMap<String, Point>,
    pub supplied: Vec<bool>,
    pub first: usize,
    pub count: usize,
}

impl Block {
    fn insert(&mut self, tag: String, offset: usize, kind: Kind) -> Option<()> {
        if tag.is_empty() || self.points.insert(tag, Point { offset, kind }).is_some() {
            return None;
        }
        Some(())
    }

    pub fn append(&mut self, point: &Value) -> Option<usize> {
        let kind = match point["type"].as_str()? {
            "BOOL" => Kind::Bit(1),
            "INT" => Kind::Int,
            "DINT" => Kind::Dint,
            "REAL" => Kind::Real,
            _ => return None,
        };
        let words = if matches!(kind, Kind::Dint | Kind::Real) {
            2
        } else {
            1
        };
        let tag = point["tag"].as_str()?.to_owned();
        self.insert(tag, self.count, kind)?;
        self.count += words;
        self.supplied.resize(self.count, false);
        Some(words)
    }

    fn bind(&mut self, point: &Value, masks: &mut HashMap<usize, u16>) -> Option<()> {
        let tag = point["tag"].as_str()?.to_owned();
        let address = u16::try_from(point["register"].as_u64()?).ok()? as usize;
        let kind = match (point.get("bit"), point.get("type")) {
            (Some(bit), None) => Kind::Bit(1u16.checked_shl(u32::try_from(bit.as_u64()?).ok()?)?),
            (None, None) => Kind::Int,
            (None, Some(t)) => match t.as_str()? {
                "INT" => Kind::Int,
                "UINT" => Kind::Uint,
                "DINT" => Kind::Dint,
                "REAL" => Kind::Real,
                _ => return None,
            },
            _ => return None,
        };
        let words = if matches!(kind, Kind::Dint | Kind::Real) {
            2
        } else {
            1
        };
        if address + words > 65536 || point["words"].as_u64()? != words as u64 {
            return None;
        }
        let mask = if let Kind::Bit(m) = kind { m } else { u16::MAX };
        for i in address..address + words {
            let used = masks.entry(i).or_default();
            if *used & mask != 0 {
                return None;
            }
            *used |= mask;
        }
        self.first = if self.points.is_empty() {
            address
        } else {
            self.first.min(address)
        };
        self.count = self.count.max(address + words);
        self.insert(tag, address, kind)
    }

    pub fn latch(&mut self, tags: &Value, block: &mut [u16]) {
        // The editor sends a sparse patch. Look up only the supplied words.
        let Some(tags) = tags.as_object() else { return };
        for (tag, value) in tags {
            let Some(point) = self.points.get(tag) else {
                continue;
            };
            let n = match value {
                Value::Bool(b) => u8::from(*b) as f64,
                _ => value.as_f64().unwrap_or(0.),
            };
            let at = point.offset;
            if !self.supplied.is_empty() {
                self.supplied[at] = true;
                if matches!(point.kind, Kind::Dint | Kind::Real) {
                    self.supplied[at + 1] = true;
                }
            }
            // JS Math.round resolves a half toward positive infinity.
            let rounded = if n.fract() == -0.5 {
                n.ceil()
            } else {
                n.round()
            };
            match point.kind {
                Kind::Bit(mask) => {
                    if n != 0. || value.as_str().is_some_and(|s| !s.is_empty()) {
                        block[at] |= mask;
                    } else {
                        block[at] &= !mask;
                    }
                }
                Kind::Int => block[at] = rounded as i16 as u16,
                Kind::Uint => block[at] = rounded as u16,
                Kind::Dint | Kind::Real => {
                    let bits = if matches!(point.kind, Kind::Real) {
                        (n as f32).to_bits()
                    } else {
                        rounded as i32 as u32
                    };
                    block[at] = bits as u16;
                    block[at + 1] = (bits >> 16) as u16;
                }
            }
        }
    }

    pub fn outputs(&self, block: &[u16]) -> Value {
        let mut tags = serde_json::Map::new();
        for (name, point) in &self.points {
            let at = point.offset;
            let lo = block[at];
            let pair = || lo as u32 | ((block[at + 1] as u32) << 16);
            let value = match point.kind {
                Kind::Bit(mask) => Value::Bool(lo & mask != 0),
                Kind::Int => Value::from(lo as i16),
                Kind::Uint => Value::from(lo),
                Kind::Dint => Value::from(pair() as i32),
                Kind::Real => {
                    let f = f32::from_bits(pair());
                    Value::from(if f.is_finite() { f } else { 0. })
                }
            };
            tags.insert(name.clone(), value);
        }
        Value::Object(tags)
    }
}

pub(super) struct Sensors {
    block: Block,
    holding: Vec<u16>,
}

impl Latch for Sensors {
    fn latch(&mut self, tags: &Value) {
        self.block.latch(tags, &mut self.holding);
    }
}

pub(super) struct Plan {
    unit: u8,
    slmp: Option<slmp::Plan>,
    read: Block,
    first: usize,
    holding: Vec<u16>,
    supplied: Vec<bool>,
    inputs: Vec<u16>,
    previous: Vec<u16>,
}

impl Plan {
    pub(super) fn bind(
        write: Block,
        read: Block,
        unit: u8,
        slmp: Option<slmp::Plan>,
    ) -> (Sensors, Self) {
        let first = write.first;
        let holding = vec![0; write.count];
        let inputs = vec![0; read.count];
        let plan = Self {
            unit,
            slmp,
            first,
            read,
            previous: inputs.clone(),
            inputs,
            holding: holding.clone(),
            supplied: write.supplied.clone(),
        };
        (
            Sensors {
                block: write,
                holding,
            },
            plan,
        )
    }
}

impl Driver for Plan {
    type Sensors = Sensors;

    fn off(&self) -> Value {
        self.read.outputs(&self.inputs)
    }

    fn handshake(&mut self, client: &mut Client) -> io::Result<()> {
        client.unit = self.unit;
        Ok(())
    }

    fn snapshot(&mut self, current: &Sensors) {
        self.holding.copy_from_slice(&current.holding);
        self.supplied.copy_from_slice(&current.block.supplied);
    }

    fn poll(&mut self, client: &mut Client, stats: &mut Stats) -> Result<Option<Value>, Failure> {
        if let Some(plan) = &self.slmp {
            plan.poll(
                &mut client.stream,
                stats,
                &self.holding,
                &self.supplied,
                &mut self.inputs,
            )?;
        } else {
            client.poll(
                stats,
                self.first,
                &self.holding,
                self.read.first,
                &mut self.inputs,
            )?;
        }
        if self.inputs == self.previous {
            return Ok(None);
        }
        self.previous.copy_from_slice(&self.inputs);
        Ok(Some(self.read.outputs(&self.inputs)))
    }

    fn retry_refused(&self) -> bool {
        self.slmp.is_some()
    }
}

pub(super) fn blocks(points: &Value) -> Option<(Block, Block)> {
    let mut write = Block::default();
    let mut read = Block::default();
    let mut written = HashMap::new();
    let mut received = HashMap::new();
    for point in points.as_array()? {
        match point["area"].as_str()? {
            "holdingRegister" => write.bind(point, &mut written)?,
            "inputRegister" => read.bind(point, &mut received)?,
            _ => return None,
        }
    }
    for block in [&mut write, &mut read] {
        block.count -= block.first;
        for point in block.points.values_mut() {
            point.offset -= block.first;
        }
    }
    Some((write, read))
}
