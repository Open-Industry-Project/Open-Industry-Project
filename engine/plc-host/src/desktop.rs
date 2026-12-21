//! Desktop controller memory, force bindings and individual task releases.
//! Browser bindings use the same byte offsets from the compiler image.
#[cfg(not(target_arch = "wasm32"))]
use super::Program;
use std::sync::{Arc, RwLock};
#[cfg(not(target_arch = "wasm32"))]
use wasmtime::{Caller, Func, Ref, Result, ensure};

type MemoryResult<T> = std::io::Result<T>;
use std::io::Error;

#[derive(Default)]
struct Plan {
    writes: Vec<(usize, u8, u8)>,
    inputs: Vec<(i32, f64)>,
    wide: Vec<(i32, i64)>,
}

impl Plan {
    // Four words per force. The first two are byte offset and format.
    // The final two contain the little-endian value or input argument.
    fn read(len: usize, words: &[u32]) -> MemoryResult<Self> {
        let mut plan = Self::default();
        let (rows, tail) = words.as_chunks::<4>();
        if !tail.is_empty() {
            return Err(Error::other("Incomplete PLC force"));
        }
        for &[addr, format, low, high] in rows {
            let value = u64::from(low) | (u64::from(high) << 32);
            let at = addr as usize;
            if at >= len {
                return Err(Error::other("Invalid force address"));
            }
            match format {
                1 | 2 | 4 | 8 => {
                    if format as usize > len - at {
                        return Err(Error::other("Force outside PLC memory"));
                    }
                    for (i, byte) in value
                        .to_le_bytes()
                        .into_iter()
                        .take(format as usize)
                        .enumerate()
                    {
                        plan.writes.push((at + i, 0, byte));
                    }
                }
                16 => plan.inputs.push((addr as i32, f64::from_bits(value))),
                17 => plan.wide.push((addr as i32, value as i64)),
                64..=127 => {
                    let byte = at + ((format - 64) / 8) as usize;
                    if byte >= len {
                        return Err(Error::other("Invalid force bit"));
                    }
                    let mask = 1u8 << (format & 7);
                    plan.writes
                        .push((byte, !mask, if value == 0 { 0 } else { mask }));
                }
                _ => return Err(Error::other("Unknown PLC force format")),
            }
        }
        Ok(plan)
    }

    fn apply(&self, arena: &mut [u8]) {
        for &(at, keep, set) in &self.writes {
            arena[at] = (arena[at] & keep) | set;
        }
    }
}

/// All task entry points of a controller share the same force list.
/// The initial image is independent of pending edits and live memory.
pub struct ControllerMemory {
    initial: Vec<u8>,
    forces: Arc<RwLock<Plan>>,
    #[cfg(target_arch = "wasm32")]
    pub(crate) binding: std::cell::Cell<Option<(u32, u32)>>,
}

impl ControllerMemory {
    pub fn new(initial: &[u8]) -> Self {
        Self {
            initial: initial.to_vec(),
            forces: Arc::default(),
            #[cfg(target_arch = "wasm32")]
            binding: Default::default(),
        }
    }

    pub fn hold(&self, words: &[u32]) -> MemoryResult<()> {
        let plan = Plan::read(self.initial.len(), words)?;
        #[cfg(target_arch = "wasm32")]
        if let Some((id, slot)) = self.binding.get() {
            super::web::install_forces(id, slot, words)?;
        }
        *self.forces.write().unwrap() = plan;
        Ok(())
    }

    pub fn apply(&self, arena: &mut [u8]) -> MemoryResult<()> {
        if arena.len() != self.initial.len() {
            return Err(Error::other("Invalid PLC memory size"));
        }
        self.forces.read().unwrap().apply(arena);
        Ok(())
    }

    pub fn restart(&self, arena: &mut [u8], retained: &[u32]) -> MemoryResult<()> {
        if arena.len() != self.initial.len() {
            return Err(Error::other("Invalid PLC memory size"));
        }
        let (ranges, tail) = retained.as_chunks::<2>();
        if !tail.is_empty() {
            return Err(Error::other("Incomplete retained range"));
        }
        let mut end = 0;
        for &[from, to] in ranges {
            if !(end <= from && from <= to && to as usize <= arena.len()) {
                return Err(Error::other("Invalid retained range"));
            }
            end = to;
        }
        let mut start = 0;
        for &[from, to] in ranges {
            arena[start..from as usize].copy_from_slice(&self.initial[start..from as usize]);
            start = to as usize;
        }
        arena[start..].copy_from_slice(&self.initial[start..]);
        *self.forces.write().unwrap() = Plan::default();
        Ok(())
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Program {
    /// Helpers follow the user block slots in the instrumented image.
    pub fn bind_forces(&mut self, state: &ControllerMemory, slot: u32) -> Result<()> {
        let memory = self.memory;
        ensure!(
            self.arena().len() >= state.initial.len(),
            "Invalid force memory"
        );
        ensure!(
            u64::from(slot) + 3 <= self.table.size(&self.store),
            "Invalid force slots"
        );
        let writes = state.forces.clone();
        let inputs = state.forces.clone();
        let wide = state.forces.clone();
        let apply = Func::wrap(&mut self.store, move |mut caller: Caller<'_, ()>| {
            writes.read().unwrap().apply(memory.data_mut(&mut caller));
        });
        let input = Func::wrap(&mut self.store, move |at: i32, default: f64| {
            inputs
                .read()
                .unwrap()
                .inputs
                .iter()
                .find(|x| x.0 == at)
                .map_or(default, |x| x.1)
        });
        let input64 = Func::wrap(&mut self.store, move |at: i32, default: i64| {
            wide.read()
                .unwrap()
                .wide
                .iter()
                .find(|x| x.0 == at)
                .map_or(default, |x| x.1)
        });
        for (i, f) in [apply, input, input64].into_iter().enumerate() {
            self.table.set(
                &mut self.store,
                u64::from(slot) + i as u64,
                Ref::Func(Some(f)),
            )?;
        }
        Ok(())
    }

    /// Run against the resident arena so a fault preserves its marker and preceding writes.
    pub fn release_resident(&mut self, base: u32, ns: f64, task: i32) -> Result<()> {
        ensure!(
            base as usize <= self.arena().len(),
            "Invalid controller region"
        );
        self.store.set_fuel(250_000_000)?;
        self.args = (base as i32, 0., task);
        self.scan(ns)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forces_preserve_neighbor_bits_and_only_complete_updates_commit() -> MemoryResult<()> {
        let state = ControllerMemory::new(&[8; 16]);
        let mut memory = [0; 16];
        state.hold(&[
            4, 2, 0xffff, 0, 4, 73, 0, 0, 0, 8, 0x11223344, 0xaabbccdd, 1, 66, 0, 0,
        ])?;
        assert!(state.hold(&[15, 2, 1, 0]).is_err());
        state.apply(&mut memory)?;
        assert_eq!(
            &memory[..8],
            &[0x44, 0x33, 0x22, 0x11, 0xdd, 0xcc, 0xbb, 0xaa]
        );
        state.hold(&[4, 73, 0, 0])?;
        state.apply(&mut memory)?;
        assert_eq!(memory[5], 0xcc);
        state.hold(&[4, 73, 1, 0])?;
        state.apply(&mut memory)?;
        assert_eq!(memory[5], 0xce);
        Ok(())
    }

    #[test]
    fn restart_validates_before_writing_and_clears_forces() -> MemoryResult<()> {
        let state = ControllerMemory::new(&[1; 8]);
        state.hold(&[0, 1, 5, 0])?;
        let mut memory = [2; 8];
        assert!(state.restart(&mut memory, &[1, 3, 2, 6]).is_err());
        assert_eq!(memory, [2; 8]);
        state.restart(&mut memory, &[1, 3, 5, 7])?;
        state.apply(&mut memory)?;
        assert_eq!(memory, [1, 2, 2, 1, 1, 2, 2, 1]);
        state.restart(&mut memory, &[])?;
        assert_eq!(memory, [1; 8]);
        Ok(())
    }
}
