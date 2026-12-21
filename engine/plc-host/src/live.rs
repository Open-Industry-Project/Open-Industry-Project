//! One engine per live worker. Cached code has no connection to a particular
//! controller's store, block table, bindings, fuel or clock.
use super::{Modules, Program};
use std::{cell::RefCell, collections::HashMap, rc::Rc};
use wasmtime::{Config, Engine, Module, Result};

const MAX_MODULES: usize = 2048;
const MAX_BYTES: usize = 64 * 1024 * 1024;

#[derive(Default)]
struct Cache {
    entries: HashMap<Rc<[u8]>, Module>,
    retained: usize,
}

impl Cache {
    fn compile(&mut self, engine: &Engine, previous: &Self, wasm: &[u8]) -> Result<Module> {
        if let Some(module) = self.entries.get(wasm) {
            return Ok(module.clone());
        }
        let hit = previous.entries.get_key_value(wasm);
        let module = match hit {
            Some((_, module)) => module.clone(),
            None => Module::from_binary(engine, wasm)?,
        };
        let image = module.image_range();
        let bytes = wasm.len() + (image.end as usize - image.start as usize);
        if self.entries.len() < MAX_MODULES && self.retained + bytes <= MAX_BYTES {
            let key = hit.map_or_else(|| Rc::from(wasm), |(key, _)| Rc::clone(key));
            self.entries.insert(key, module.clone());
            self.retained += bytes;
        }
        Ok(module)
    }
}

struct Worker {
    engine: Engine,
    cache: Cache,
}

impl Worker {
    fn new() -> Result<Self> {
        Ok(Self {
            engine: Engine::new(Config::new().consume_fuel(true))?,
            cache: Cache::default(),
        })
    }

    fn attach(&mut self, modules: Modules<'_>) -> Result<Program> {
        // Keep the last successful revision intact during instantiation. Even a program
        // above the limit can reuse its cached prefix without evicting later hits.
        let mut next = Cache::default();
        let program = Program::instantiate(&self.engine, modules, |bytes| {
            next.compile(&self.engine, &self.cache, bytes)
        })?;
        self.cache = next;
        Ok(program)
    }
}

thread_local! {
    static WORKER: RefCell<Option<Worker>> = const { RefCell::new(None) };
}

impl Program {
    pub fn live(modules: Modules<'_>) -> Result<Self> {
        WORKER.with_borrow_mut(|slot| {
            if slot.is_none() {
                *slot = Some(Worker::new()?);
            }
            slot.as_mut().unwrap().attach(modules)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A scan function with the compiler's memory, table, and clock imports.
    fn module(code: &[u8]) -> Vec<u8> {
        let mut bytes = b"\0asm\x01\0\0\0\x01\x07\x01\x60\x03\x7f\x7c\x7f\0".to_vec();
        bytes.extend(b"\x02\x1d\x03\x01e\x03mem\x02\0\x01");
        bytes.extend(b"\x01e\x03tbl\x01\x70\0\0\x01e\x03clk\x03\x7c\x01");
        bytes.extend(b"\x03\x02\x01\0\x07\x08\x01\x04body\0\0");
        let n = code.len() as u8;
        bytes.extend([10, n + 4, 1, n + 2, 0]);
        bytes.extend(code);
        bytes.push(0x0b);
        bytes
    }

    #[test]
    fn edited_block_reuses_caller_and_gets_a_fresh_store() -> Result<()> {
        let mut worker = Worker::new()?;
        // Call table slot zero. It writes the clock plus a constant to the base address.
        let main = module(&[0x20, 0, 0x20, 1, 0x20, 2, 0x41, 0, 0x11, 0, 0]);
        let load = |worker: &mut Worker, base, value| {
            let block = module(&[0x20, 0, 0x23, 0, 0xaa, 0x41, value, 0x6a, 0x3a, 0, 0]);
            worker.attach(Modules {
                main: &main,
                blocks: vec![(0, &block)],
                memory_bytes: 65536,
                base,
                frame: 0,
            })
        };
        let mut a = load(&mut worker, 8, 3)?;
        let original = worker.cache.entries[main.as_slice()].image_range();
        a.store.set_fuel(500)?;
        a.scan(10.)?;
        let mut b = load(&mut worker, 16, 7)?;
        assert_eq!(worker.cache.entries.len(), 2);
        assert_eq!(
            worker.cache.entries[main.as_slice()].image_range(),
            original
        );
        assert_eq!(a.arena()[8], 13);
        assert_eq!(b.arena()[8], 0);
        assert_eq!(b.store.get_fuel()?, 0);
        assert!(b.scan(20.).is_err());
        b.store.set_fuel(500)?;
        b.scan(20.)?;
        a.scan(30.)?;
        assert_eq!(b.arena()[16], 27);
        assert_eq!(a.arena()[16], 0);
        assert_eq!(a.arena()[8], 33);
        Ok(())
    }

    #[test]
    fn large_edit_keeps_unchanged_modules_even_after_a_failed_attach() -> Result<()> {
        let mut worker = Worker::new()?;
        let main = module(&[]);
        let mut blocks: Vec<_> = (0u16..1000)
            .map(|i| {
                let mut body = module(&[]);
                // Distinguish the binaries with an empty-name custom section.
                body.extend([0, 3, 0]);
                body.extend(i.to_le_bytes());
                body
            })
            .collect();
        let load = |worker: &mut Worker, blocks: &[Vec<u8>], main: &[u8]| {
            worker.attach(Modules {
                main,
                blocks: blocks
                    .iter()
                    .enumerate()
                    .map(|(i, b)| (i as u32, b.as_slice()))
                    .collect(),
                memory_bytes: 65536,
                base: 8,
                frame: 0,
            })
        };
        let _running = load(&mut worker, &blocks, &main)?;
        let original: Vec<_> = blocks
            .iter()
            .map(|b| worker.cache.entries[b.as_slice()].image_range())
            .collect();
        let removed = std::mem::replace(&mut blocks[500], module(&[0x01]));
        assert!(load(&mut worker, &blocks, b"invalid").is_err());
        assert!(worker.cache.entries.contains_key(removed.as_slice()));
        let _edited = load(&mut worker, &blocks, &main)?;
        assert!(!worker.cache.entries.contains_key(removed.as_slice()));
        for (i, b) in blocks.iter().enumerate() {
            let image = worker.cache.entries[b.as_slice()].image_range();
            assert_eq!(image == original[i], i != 500);
        }
        Ok(())
    }
}
