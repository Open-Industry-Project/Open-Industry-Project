//! A symbolic local lives to the end of its statement. Nested statements
//! borrow the enclosing statement's slots and release only their own.
use super::{PART_LIMIT, Packet, Part};

pub(super) struct Stream<'a> {
    packet: Packet<'a>,
    slots: Vec<usize>,
    scopes: Vec<usize>,
    free: [Vec<usize>; 4],
    types: Vec<u8>,
}

impl<'a> Stream<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self {
            packet: Packet(bytes),
            // Base address, clock and method frame are scan parameters.
            slots: vec![0, 1, 2],
            scopes: Vec::new(),
            free: Default::default(),
            types: Vec::new(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.packet.0.is_empty()
    }
    pub fn number(&mut self) -> Option<f64> {
        self.packet.number()
    }
    pub fn long(&mut self) -> Option<i64> {
        let (v, rest) = self.packet.0.split_at_checked(8)?;
        self.packet.0 = rest;
        Some(i64::from_le_bytes(v.try_into().ok()?))
    }
    pub fn uint(&mut self) -> Option<usize> {
        self.packet.uint()
    }
    pub fn byte(&mut self) -> Option<u8> {
        self.packet.byte()
    }
    pub fn local(&mut self) -> Option<usize> {
        let index = self.uint()?;
        self.slots.get(index).copied()
    }
    // Standard block arguments reserve zero for an omitted pin.
    pub fn pin(&mut self) -> Option<usize> {
        match self.uint()? {
            0 => Some(0),
            n => Some(self.slots.get(n - 1)? + 1),
        }
    }

    pub fn allocate(&mut self) -> Option<()> {
        let ty = self.byte()?;
        let pool = self.free.get_mut(ty.checked_sub(0x7c)? as usize)?;
        let slot = pool.pop().unwrap_or_else(|| {
            self.types.push(ty);
            self.types.len() + 2
        });
        self.slots.push(slot);
        Some(())
    }

    pub fn enter(&mut self, parts: &mut Vec<Part>, out: &mut Vec<u8>) {
        if self.scopes.is_empty() && out.len() > PART_LIMIT {
            // Preserve any slots reserved for every part before the first statement.
            let prefix = self.types[..self.slots.len() - 3].to_vec();
            parts.push(Part {
                code: std::mem::take(out),
                locals: std::mem::replace(&mut self.types, prefix),
            });
            for pool in &mut self.free {
                pool.clear();
            }
        }
        self.scopes.push(self.slots.len());
    }

    pub fn leave(&mut self) -> Option<()> {
        for slot in self.slots.drain(self.scopes.pop()?..) {
            self.free[(self.types[slot - 3] - 0x7c) as usize].push(slot);
        }
        Some(())
    }

    pub fn finish(self, code: Vec<u8>) -> Option<Part> {
        self.scopes.is_empty().then_some(Part {
            code,
            locals: self.types,
        })
    }
}
