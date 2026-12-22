//! Controller modules share one clock, arena and block table. Native scans
//! use fixed math, calendar and motion imports.

pub mod desktop;
mod fault;
pub use fault::ScanFault;
pub mod module;
pub mod text;
#[cfg(target_arch = "wasm32")]
mod web;
#[cfg(target_arch = "wasm32")]
pub use web::Program;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod controller;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm_api;
#[cfg(not(target_arch = "wasm32"))]
mod live;
#[cfg(not(target_arch = "wasm32"))]
mod math;
#[cfg(not(target_arch = "wasm32"))]
mod motion;

#[cfg(not(target_arch = "wasm32"))]
use wasmtime::{
    Engine, Global, GlobalType, Linker, Memory, MemoryType, Module, Mutability, Ref, RefType,
    Result, Store, Table, TableType, TypedFunc, Val, ValType, ensure,
};

#[cfg(not(target_arch = "wasm32"))]
type Body = TypedFunc<(i32, f64, i32), ()>;

pub struct Modules<'a> {
    pub main: &'a [u8],
    pub blocks: Vec<(u32, &'a [u8])>,
    pub memory_bytes: usize,
    /// Guard, static data, instances and scratch, excluding page padding.
    #[cfg(target_arch = "wasm32")]
    pub image_bytes: usize,
    pub base: i32,
    pub frame: i32,
}

#[cfg(not(target_arch = "wasm32"))]
pub struct Program {
    store: Store<()>,
    memory: Memory,
    motion: motion::Motion,
    uses_motion: bool,
    clock: Global,
    body: Body,
    table: Table,
    args: (i32, f64, i32),
}

#[cfg(not(target_arch = "wasm32"))]
impl Program {
    /// Compile an isolated, unmetered image for standalone scans.
    pub fn load(image: &oip_plc_compiler::Image) -> Result<Self> {
        let dispatch = image.task_module();
        let modules = Modules {
            main: dispatch.as_deref().unwrap_or(&image.main.module),
            blocks: image
                .blocks
                .iter()
                .chain(
                    dispatch
                        .iter()
                        .flat_map(|_| std::iter::once(&image.main).chain(&image.others)),
                )
                .enumerate()
                .map(|(slot, block)| (slot as u32, block.module.as_ref()))
                .collect(),
            memory_bytes: image.initial.len().max(1).next_multiple_of(65_536),
            base: image.base as i32,
            frame: 0,
        };
        let engine = Engine::default();
        let mut program = Self::instantiate(&engine, modules, |bytes| {
            Module::from_binary(&engine, bytes)
        })?;
        program.arena_mut()[..image.initial.len()].copy_from_slice(&image.initial);
        Ok(program)
    }

    fn instantiate(
        engine: &Engine,
        modules: Modules<'_>,
        mut compile: impl FnMut(&[u8]) -> Result<Module>,
    ) -> Result<Self> {
        let mut store = Store::new(engine, ());
        let len = modules.memory_bytes;
        ensure!(
            len != 0 && len.is_multiple_of(65536) && len <= u32::MAX as usize,
            "Invalid controller memory"
        );
        let pages = (len / 65536) as u32;
        let memory = Memory::new(&mut store, MemoryType::new(pages, Some(pages)))?;
        let mut size = 16;
        for &(index, _) in &modules.blocks {
            ensure!(index < 65536, "Invalid block slot");
            // Instrumented bodies call three helpers after the final block.
            size = size.max(index + 4);
        }
        let table = Table::new(
            &mut store,
            TableType::new(RefType::FUNCREF, size, Some(size)),
            Ref::Func(None),
        )?;
        let clock = Global::new(
            &mut store,
            GlobalType::new(ValType::F64, Mutability::Var),
            Val::F64(0),
        )?;
        let mut linker = Linker::new(engine);
        linker.define(&store, "e", "mem", memory)?;
        linker.define(&store, "e", "tbl", table)?;
        linker.define(&store, "e", "clk", clock)?;
        math::bind(&mut linker, memory)?;
        let motion = motion::bind(&mut linker, memory)?;
        let imports_motion = |module: &Module| {
            module
                .imports()
                .any(|i| i.module() == "e" && i.name() == "blk_AXIS_KERNEL")
        };
        let mut uses_motion = false;
        for (index, bytes) in modules.blocks {
            let module = compile(bytes)?;
            uses_motion |= imports_motion(&module);
            let instance = linker.instantiate(&mut store, &module)?;
            let block: Body = instance.get_typed_func(&mut store, "body")?;
            table.set(&mut store, u64::from(index), Ref::Func(Some(*block.func())))?;
        }
        let module = compile(modules.main)?;
        uses_motion |= imports_motion(&module);
        let instance = linker.instantiate(&mut store, &module)?;
        let body = instance.get_typed_func(&mut store, "body")?;
        Ok(Self {
            store,
            memory,
            motion,
            uses_motion,
            clock,
            body,
            table,
            args: (modules.base, 0., modules.frame),
        })
    }

    /// Share motion plans across force variants of the same controller layout.
    pub fn share_motion(&mut self, source: &Self) {
        self.motion.share(&source.motion);
    }

    /// Clear the controller's axis plans when the arena is rewound.
    pub fn reset_motion(&mut self) {
        self.motion.reset();
    }

    pub fn capture_motion(&self) -> Vec<u8> {
        self.motion.capture()
    }

    pub fn restore_motion(&mut self, data: &[u8]) -> Result<()> {
        self.motion.restore(data)
    }

    pub fn uses_motion(&self) -> bool {
        self.uses_motion
    }

    pub fn arena(&self) -> &[u8] {
        self.memory.data(&self.store)
    }

    pub fn arena_mut(&mut self) -> &mut [u8] {
        self.memory.data_mut(&mut self.store)
    }

    pub fn scan(&mut self, ns: f64) -> Result<()> {
        self.scan_task(ns, self.args.2)
    }

    /// A compiler-generated task entry selects the program regions and pins.
    pub fn scan_task(&mut self, ns: f64, task: i32) -> Result<()> {
        self.clock.set(&mut self.store, Val::F64(ns.to_bits()))?;
        self.body
            .call(&mut self.store, (self.args.0, self.args.1, task))
            .map_err(|error| self.scan_error(error))
    }

    // Keep the marker available for an editor that has the source map.
    fn scan_error(&mut self, error: wasmtime::Error) -> wasmtime::Error {
        let Some(fault) = ScanFault::from_trap(self.arena_mut()) else {
            return error;
        };
        let description = fault.describe(|| error.root_cause().to_string());
        error.context(description)
    }
}
