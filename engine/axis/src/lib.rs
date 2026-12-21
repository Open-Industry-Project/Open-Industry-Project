//! Motion plans shared by the browser and native PLC hosts. The compiled
//! blocks keep their records in the arena, keyed here by the record address.
mod channel;
pub mod motion_axis;
mod profile;
#[cfg(test)]
mod tests;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;

use channel::Channel;
pub use channel::{Input, Limits, Output};
use std::collections::{BTreeMap, btree_map::Entry};

// Buffered moves can outlive a scan and its fuel budget.
const MAX_STATE: usize = 64 * 1024 * 1024;
const FULL: &str = "PLC motion command buffer is full";
const INVALID: &str = "Invalid PLC motion checkpoint";

#[derive(Default)]
pub struct Channels {
    axes: BTreeMap<u32, Channel>,
    bytes: usize,
}

impl Channels {
    pub fn call(
        &mut self,
        base: u32,
        now: f64,
        input: Input,
        limits: Limits,
    ) -> Result<Output, &'static str> {
        if self.bytes > MAX_STATE {
            return Err(FULL);
        }
        let axis = match self.axes.entry(base) {
            Entry::Occupied(slot) => slot.into_mut(),
            Entry::Vacant(slot) => {
                if self.bytes + size_of::<Channel>() > MAX_STATE {
                    return Err("Too many PLC motion axes");
                }
                self.bytes += size_of::<Channel>();
                slot.insert(Channel::default())
            }
        };
        let reserved = axis.pending_bytes();
        let output = axis.call(now, input, limits);
        self.bytes = self.bytes - reserved + axis.pending_bytes();
        if self.bytes > MAX_STATE {
            return Err(FULL);
        }
        Ok(output)
    }

    /// Internal checkpoint for a fresh instance of the same program. Include
    /// both scan samples since another task can run at the same timestamp.
    pub fn capture(&self) -> Vec<u8> {
        postcard::to_allocvec(&self.axes).expect("motion checkpoint")
    }

    pub fn restore(&mut self, data: &[u8]) -> Result<(), &'static str> {
        if data.len() > MAX_STATE {
            return Err(FULL);
        }
        let (axes, rest) =
            postcard::take_from_bytes::<BTreeMap<u32, Channel>>(data).map_err(|_| INVALID)?;
        if !rest.is_empty() || !axes.values().all(Channel::valid) {
            return Err(INVALID);
        }
        let bytes = axes
            .values()
            .map(|c| size_of::<Channel>() + c.pending_bytes())
            .sum();
        if bytes > MAX_STATE {
            return Err(FULL);
        }
        *self = Self { axes, bytes };
        Ok(())
    }
}

pub use channel::servo::Servo;
