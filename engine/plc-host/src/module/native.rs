//! Runs a module in Wasmtime. An epoch callback ends a call at its real time
//! limit, on the thread that made it, so the world keeps its own state.
use super::{
    Call, Calls, SCAN_LIMIT_MS, START_LIMIT_MS, Span, Stop,
    binary::{Binary, Number, global_name},
    not_exported, scan_timeout, start_timeout,
    wasi::{ENOSYS, Wasi},
    wrong_version,
};
use std::{
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread::{self, Thread},
    time::{Duration, Instant},
};
use wasmtime::{
    Caller, Config, Engine, Error, ExternType, Func, Global, Instance as WasmInstance, Memory,
    Module, Result, Store, Trap, TypedFunc, UpdateDeadline, Val, ValType, WasmBacktrace,
};

const PAGE: usize = 65536;
/// How often a running call looks at the clock.
const TICK: Duration = Duration::from_millis(10);

static RUNNING: AtomicUsize = AtomicUsize::new(0);

fn engine() -> std::result::Result<&'static (Engine, Thread), Stop> {
    static ENGINE: OnceLock<std::result::Result<(Engine, Thread), String>> = OnceLock::new();
    ENGINE
        .get_or_init(|| {
            let mut config = Config::new();
            config.epoch_interruption(true);
            let engine = Engine::new(&config).map_err(|e| e.to_string())?;
            let clock = engine.clone();
            let ticker = thread::Builder::new()
                .name("module-clock".into())
                .spawn(move || {
                    loop {
                        if RUNNING.load(Ordering::Acquire) == 0 {
                            thread::park();
                        } else {
                            thread::sleep(TICK);
                            clock.increment_epoch();
                        }
                    }
                })
                .map_err(|e| e.to_string())?;
            Ok((engine, ticker.thread().clone()))
        })
        .as_ref()
        .map_err(|e| Stop::Host(e.clone()))
}

/// Keeps the clock ticking while a call may need to be ended.
struct Ticking;

impl Ticking {
    fn new() -> std::result::Result<Self, Stop> {
        let (_, ticker) = engine()?;
        if RUNNING.fetch_add(1, Ordering::AcqRel) == 0 {
            ticker.unpark();
        }
        Ok(Self)
    }
}

impl Drop for Ticking {
    fn drop(&mut self) {
        RUNNING.fetch_sub(1, Ordering::AcqRel);
    }
}

/// A module compiled once for every controller and restart that runs it.
pub struct Compiled {
    binary: Arc<Binary>,
    module: Module,
}

impl Compiled {
    /// Compiling counts towards the time a program may take to start. It cannot
    /// be interrupted, so a slow one is left to finish on its own thread.
    pub fn new(binary: Binary) -> std::result::Result<Self, Stop> {
        let (engine, _) = engine()?;
        let binary = Arc::new(binary);
        let (send, receive) = mpsc::channel();
        let source = Arc::clone(&binary);
        thread::Builder::new()
            .name("module-compiler".into())
            .stack_size(8 << 20)
            .spawn(move || {
                let _ = send.send(Module::from_binary(engine, &source.wasm));
            })
            .map_err(|e| Stop::Host(e.to_string()))?;
        match receive.recv_timeout(Duration::from_millis(START_LIMIT_MS.into())) {
            Ok(Ok(module)) => Ok(Self { binary, module }),
            Ok(Err(e)) => Err(Stop::Unsupported(format!("{e:#}"))),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(start_timeout()),
            Err(e) => Err(Stop::Host(e.to_string())),
        }
    }

    pub fn binary(&self) -> &Binary {
        &self.binary
    }
}

/// What an import threw. Only the module's own fault omits what it wrote.
enum Thrown {
    Fault(String),
    Ended(Stop),
    Outside(&'static str),
    TimedOut,
}

struct Host {
    memory: Option<Memory>,
    wasi: Wasi,
    now: u64,
    deadline: Instant,
    thrown: Option<Thrown>,
}

impl Host {
    fn throw(&mut self, what: Thrown) -> Error {
        self.thrown = Some(what);
        Error::msg("stopped")
    }
}

type Body = TypedFunc<i32, ()>;
type Force = TypedFunc<(i32, i32, i32, i32), ()>;

pub struct Instance {
    store: Store<Host>,
    memory: Memory,
    run: Body,
    force: Option<Force>,
    globals: Vec<Global>,
    spans: Vec<Span>,
    compiled: Arc<Compiled>,
    /// The pages of the last copy, reused by the next one where they still match.
    last: Vec<Option<Weak<[u8]>>>,
}

/// Everything a module can change: its memory, its globals and the random
/// numbers it has drawn. Binary::copy_refusal says when this would not be all.
#[derive(Clone)]
pub struct State {
    pages: Vec<(u32, Arc<[u8]>)>,
    globals: Vec<u64>,
    seed: i32,
    fresh: usize,
}

impl State {
    /// The bytes this copy added to the ones before it.
    pub fn bytes(&self) -> usize {
        self.fresh * PAGE + self.globals.len() * 8
    }
}

impl Instance {
    /// A new instance, set up and ready for its first scan.
    pub fn start(
        compiled: &Arc<Compiled>,
        spans: Vec<Span>,
        window: &mut [u8],
    ) -> std::result::Result<Self, Stop> {
        let _ticking = Ticking::new()?;
        let (mut instance, wasm) = Self::instantiate(compiled, spans)?;
        // A WASI reactor sets up its runtime before any other export is called.
        if wasm.get_func(&mut instance.store, "_initialize").is_some() {
            let f = function::<(), ()>(&mut instance.store, &wasm, "_initialize")?;
            instance.call(start_timeout, |store| f.call(store, ()))?;
        }
        let version = function::<(), i32>(&mut instance.store, &wasm, "oip_interface")?;
        let version = instance.call(start_timeout, |store| version.call(store, ()))?;
        if version != 1 {
            return Err(wrong_version(version));
        }
        let init = function::<(), ()>(&mut instance.store, &wasm, "oip_init")?;
        instance.call(start_timeout, |store| init.call(store, ()))?;
        instance.read(window);
        Ok(instance)
    }

    /// Continue from a copy. Nothing of the module's start runs again, except a
    /// start section, whose effects the copy replaces.
    pub fn resume(
        compiled: &Arc<Compiled>,
        spans: Vec<Span>,
        state: &State,
        window: &mut [u8],
    ) -> std::result::Result<Self, Stop> {
        let _ticking = Ticking::new()?;
        let (mut instance, _) = Self::instantiate(compiled, spans)?;
        instance.restore(state, window)?;
        Ok(instance)
    }

    fn instantiate(
        compiled: &Arc<Compiled>,
        spans: Vec<Span>,
    ) -> std::result::Result<(Self, WasmInstance), Stop> {
        let (engine, _) = engine()?;
        let mut store = Store::new(
            engine,
            Host {
                memory: None,
                wasi: Wasi::new(),
                now: 0,
                deadline: Instant::now() + Duration::from_millis(START_LIMIT_MS.into()),
                thrown: None,
            },
        );
        store.set_epoch_deadline(1);
        store.epoch_deadline_callback(|mut cx| {
            if Instant::now() < cx.data().deadline {
                return Ok(UpdateDeadline::Continue(1));
            }
            Err(cx.data_mut().throw(Thrown::TimedOut))
        });
        let imports = imports(&mut store, &compiled.module)?;
        let imports: Vec<_> = imports.into_iter().map(Into::into).collect();
        let wasm = match WasmInstance::new(&mut store, &compiled.module, &imports) {
            Ok(wasm) => wasm,
            Err(e) => return Err(stopped(&mut store, &compiled.binary, &e, start_timeout)),
        };
        let memory = wasm
            .get_memory(&mut store, "memory")
            .ok_or_else(|| Stop::Refused("the module does not export its memory".into()))?;
        store.data_mut().memory = Some(memory);
        let run = function(&mut store, &wasm, "oip_run_task")?;
        let force = match wasm.get_func(&mut store, "oip_force") {
            Some(_) => Some(function(&mut store, &wasm, "oip_force")?),
            None => None,
        };
        let count = compiled.binary.globals.as_ref().map_or(0, Vec::len);
        let globals = (0..count)
            .map(|i| wasm.get_global(&mut store, &global_name(i)))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| Stop::Host("Missing module global".into()))?;
        let instance = Self {
            store,
            memory,
            run,
            force,
            globals,
            spans,
            compiled: Arc::clone(compiled),
            last: Vec::new(),
        };
        Ok((instance, wasm))
    }

    fn call<T>(
        &mut self,
        late: fn() -> Stop,
        f: impl FnOnce(&mut Store<Host>) -> Result<T>,
    ) -> std::result::Result<T, Stop> {
        self.store.data_mut().wasi.mark();
        // The clock ran on since the last call, so its next tick is one from now.
        self.store.set_epoch_deadline(1);
        f(&mut self.store).map_err(|e| stopped(&mut self.store, &self.compiled.binary, &e, late))
    }

    /// Make one scan at `now` nanoseconds, after `calls`, and read the variables.
    pub fn scan(
        &mut self,
        task: u32,
        now: u64,
        calls: &Calls,
        window: &mut [u8],
    ) -> std::result::Result<(), Stop> {
        let _ticking = Ticking::new()?;
        let host = self.store.data_mut();
        host.now = now;
        host.deadline = Instant::now() + Duration::from_millis(SCAN_LIMIT_MS.into());
        let run = self.run.clone();
        self.apply(calls, |store| run.call(store, task as i32))?;
        self.read(window);
        Ok(())
    }

    /// Change the memory without a scan. `calls` must hold no force.
    pub fn write(&mut self, calls: &Calls) -> std::result::Result<(), Stop> {
        self.apply(calls, |_| Ok(()))
    }

    fn apply(
        &mut self,
        calls: &Calls,
        body: impl FnOnce(&mut Store<Host>) -> Result<()>,
    ) -> std::result::Result<(), Stop> {
        let (memory, force) = (self.memory, self.force.clone());
        self.call(scan_timeout, |store| {
            for call in calls.iter() {
                match call {
                    Call::Write { at, bytes } => memory.write(&mut *store, at as usize, bytes)?,
                    Call::Bit { at, mask, on } => {
                        let byte = &mut memory.data_mut(&mut *store)[at as usize];
                        *byte = (*byte & !mask) | if on { mask } else { 0 };
                    }
                    Call::Force([variable, element, bit, on]) => {
                        if let Some(force) = &force {
                            force.call(&mut *store, (variable, element, bit, on))?;
                        }
                    }
                }
            }
            body(store)
        })
    }

    /// Copy the variables out of the module's memory.
    fn read(&self, window: &mut [u8]) {
        let memory = self.memory.data(&self.store);
        for s in &self.spans {
            let at = s.window as usize;
            window[at..at + (s.to - s.from) as usize]
                .copy_from_slice(&memory[s.from as usize..s.to as usize]);
        }
    }

    /// A complete copy of the module's state, or None when a copy cannot be
    /// shown to be complete.
    pub fn capture(&mut self) -> Option<State> {
        let kinds = self.compiled.binary.globals.as_ref().ok()?;
        let mut globals = Vec::with_capacity(kinds.len());
        for global in &self.globals {
            globals.push(match global.get(&mut self.store) {
                Val::I32(v) => u64::from(v as u32),
                Val::I64(v) => v as u64,
                Val::F32(v) => u64::from(v),
                Val::F64(v) => v,
                _ => return None,
            });
        }
        let memory = self.memory.data(&self.store);
        self.last.resize(memory.len() / PAGE, None);
        let mut pages = Vec::new();
        let mut fresh = 0;
        for (i, page) in memory.chunks_exact(PAGE).enumerate() {
            if blank(page) {
                self.last[i] = None;
                continue;
            }
            let kept = self.last[i]
                .as_ref()
                .and_then(Weak::upgrade)
                .filter(|old| **old == *page);
            let page = kept.unwrap_or_else(|| {
                fresh += 1;
                Arc::from(page)
            });
            self.last[i] = Some(Arc::downgrade(&page));
            pages.push((i as u32, page));
        }
        Some(State {
            pages,
            globals,
            seed: self.store.data().wasi.seed,
            fresh,
        })
    }

    pub fn restore(&mut self, state: &State, window: &mut [u8]) -> std::result::Result<(), Stop> {
        let bad = || Stop::Host("Inconsistent module state".into());
        let kinds = self.compiled.binary.globals.as_ref().map_err(|_| bad())?;
        if kinds.len() != state.globals.len() {
            return Err(bad());
        }
        for ((global, kind), &bits) in self.globals.iter().zip(kinds).zip(&state.globals) {
            let value = match kind {
                Number::I32 => Val::I32(bits as i32),
                Number::I64 => Val::I64(bits as i64),
                Number::F32 => Val::F32(bits as u32),
                Number::F64 => Val::F64(bits),
            };
            global.set(&mut self.store, value).map_err(|_| bad())?;
        }
        let memory = self.memory.data_mut(&mut self.store);
        let mut saved = state.pages.iter().peekable();
        for (i, page) in memory.chunks_exact_mut(PAGE).enumerate() {
            if let Some((_, bytes)) = saved.next_if(|(at, _)| *at as usize == i) {
                page.copy_from_slice(bytes);
            } else if !blank(page) {
                page.fill(0);
            }
        }
        if saved.next().is_some() {
            return Err(bad());
        }
        self.store.data_mut().wasi.seed = state.seed;
        self.read(window);
        Ok(())
    }
}

fn blank(page: &[u8]) -> bool {
    let (words, _) = page.as_chunks::<64>();
    words
        .iter()
        .all(|w| w.iter().fold(0u8, |all, &b| all | b) == 0)
}

fn function<P: wasmtime::WasmParams, R: wasmtime::WasmResults>(
    store: &mut Store<Host>,
    wasm: &WasmInstance,
    name: &str,
) -> std::result::Result<TypedFunc<P, R>, Stop> {
    wasm.get_func(&mut *store, name)
        .ok_or_else(|| not_exported(name))?
        .typed(store)
        .map_err(|_| Stop::Unsupported(format!("{name} is not of the documented type")))
}

/// The fault a call ended with, in the words a browser's engine uses.
fn stopped(store: &mut Store<Host>, binary: &Binary, error: &Error, late: fn() -> Stop) -> Stop {
    let host = store.data_mut();
    let what = match host.thrown.take() {
        Some(Thrown::Fault(text)) => return Stop::Fault(text),
        Some(Thrown::TimedOut) => return late(),
        Some(Thrown::Ended(Stop::Fault(text))) => text,
        Some(Thrown::Ended(stop)) => return stop,
        Some(Thrown::Outside(text)) => format!("the program stopped: {text}"),
        None => match error.downcast_ref::<Trap>() {
            Some(&trap) => format!("the program stopped: {}", words(trap, binary, error)),
            None => return Stop::Host(format!("{error:#}")),
        },
    };
    let said = host.wasi.said();
    Stop::Fault(if said.is_empty() {
        what
    } else {
        format!("{what} ({said})")
    })
}

fn words(trap: Trap, binary: &Binary, error: &Error) -> String {
    match trap {
        Trap::UnreachableCodeReached => "unreachable",
        Trap::IntegerDivisionByZero => {
            // One trap covers both. The instruction says which it was.
            let at = error
                .downcast_ref::<WasmBacktrace>()
                .and_then(|b| b.frames().first()?.module_offset());
            match at.and_then(|at| binary.wasm.get(at)) {
                Some(0x6f | 0x70 | 0x81 | 0x82) => "remainder by zero",
                _ => "divide by zero",
            }
        }
        Trap::IntegerOverflow => "divide result unrepresentable",
        Trap::BadConversionToInteger => "float unrepresentable in integer range",
        Trap::MemoryOutOfBounds => "memory access out of bounds",
        Trap::TableOutOfBounds => "table index is out of bounds",
        Trap::IndirectCallToNull | Trap::BadSignature => {
            "null function or function signature mismatch"
        }
        Trap::StackOverflow => "Maximum call stack size exceeded",
        other => return other.to_string(),
    }
    .into()
}

/// The functions of `oip` and WASI this module imports, in its order.
fn imports(store: &mut Store<Host>, module: &Module) -> std::result::Result<Vec<Func>, Stop> {
    let mut out = Vec::new();
    for import in module.imports() {
        let (from, name) = (import.module(), import.name());
        let refused = || {
            Stop::Refused(format!(
                "the module imports {from}.{name}, which this app does not provide"
            ))
        };
        let ExternType::Func(wanted) = import.ty() else {
            return Err(refused());
        };
        let func = match from {
            "oip" => app(store, name).ok_or_else(refused)?,
            "wasi_snapshot_preview1" => match system(store, name) {
                Some(func) => func,
                None => {
                    // Every other function answers that it is not there.
                    let results: Vec<_> = wanted.results().collect();
                    if !matches!(results[..], [] | [ValType::I32]) {
                        return Err(Stop::Unsupported(format!("{name} has another type")));
                    }
                    Func::new(&mut *store, wanted.clone(), |_, _, results| {
                        results.fill(Val::I32(ENOSYS));
                        Ok(())
                    })
                }
            },
            _ => return Err(refused()),
        };
        let given = func.ty(&*store);
        let same = |a: &mut dyn Iterator<Item = ValType>, b: &mut dyn Iterator<Item = ValType>| {
            a.map(|t| t.to_string()).eq(b.map(|t| t.to_string()))
        };
        if !same(&mut given.params(), &mut wanted.params())
            || !same(&mut given.results(), &mut wanted.results())
        {
            return Err(Stop::Unsupported(format!(
                "{from}.{name} is not of the documented type"
            )));
        }
        out.push(func);
    }
    Ok(out)
}

fn round(x: f64) -> f64 {
    if x < 0. {
        -(-x + 0.5).floor()
    } else {
        (x + 0.5).floor()
    }
}

fn app(store: &mut Store<Host>, name: &str) -> Option<Func> {
    match name {
        "now_ns" => {
            return Some(Func::wrap(store, |c: Caller<'_, Host>| c.data().now as i64));
        }
        "print" => return Some(Func::wrap(store, |_: i32, _: i32| {})),
        "fault" => {
            return Some(Func::wrap(
                store,
                |mut c: Caller<'_, Host>, code: i32, at: i32, len: i32| -> Result<()> {
                    let what = match code {
                        1 => "division by zero".to_owned(),
                        2 => "array index out of bounds".to_owned(),
                        _ => format!("fault {code}"),
                    };
                    let memory = c.data().memory;
                    let bytes = memory.map_or(&[][..], |m| m.data(&c));
                    let from = (at as u32 as usize).min(bytes.len());
                    let to = (from + (len as u32).min(1000) as usize).min(bytes.len());
                    let place = String::from_utf8_lossy(&bytes[from..to]);
                    let text = if place.is_empty() {
                        what
                    } else {
                        format!("{what} at {place}")
                    };
                    Err(c.data_mut().throw(Thrown::Fault(text)))
                },
            ));
        }
        _ => {}
    }
    // A REAL result is the LREAL one, rounded once.
    let (base, single) = match name.strip_suffix('f') {
        Some(base) => (base, true),
        None => (name, false),
    };
    let one: Option<fn(f64) -> f64> = match base {
        "sin" => Some(libm::sin),
        "cos" => Some(libm::cos),
        "tan" => Some(libm::tan),
        "asin" => Some(libm::asin),
        "acos" => Some(libm::acos),
        "atan" => Some(libm::atan),
        "exp" => Some(libm::exp),
        "log" => Some(libm::log),
        "log10" => Some(libm::log10),
        "round" => Some(round),
        _ => None,
    };
    if let Some(f) = one {
        return Some(if single {
            Func::wrap(store, move |x: f32| f(x.into()) as f32)
        } else {
            Func::wrap(store, move |x: f64| f(x))
        });
    }
    let two: fn(f64, f64) -> f64 = match base {
        "pow" => crate::math::power,
        "atan2" => libm::atan2,
        "fmod" => |x, y| x % y,
        _ => return None,
    };
    Some(if single {
        Func::wrap(store, move |x: f32, y: f32| {
            f64::from(two(x.into(), y.into())) as f32
        })
    } else {
        Func::wrap(store, move |x: f64, y: f64| two(x, y))
    })
}

/// Run a WASI answer on the module's memory. An address outside it is a fault.
fn answer(
    c: &mut Caller<'_, Host>,
    f: impl FnOnce(&mut [u8], &mut Host) -> std::result::Result<i32, &'static str>,
) -> Result<i32> {
    let Some(memory) = c.data().memory else {
        return Err(c
            .data_mut()
            .throw(Thrown::Outside("its memory is not ready")));
    };
    let (bytes, host) = memory.data_and_store_mut(c);
    f(bytes, host).map_err(|text| host.throw(Thrown::Outside(text)))
}

fn system(store: &mut Store<Host>, name: &str) -> Option<Func> {
    type C<'a> = Caller<'a, Host>;
    Some(match name {
        "clock_time_get" => Func::wrap(store, |mut c: C, id: i32, _: i64, out: i32| {
            answer(&mut c, |m, h| h.wasi.clock_time_get(m, h.now, id, out))
        }),
        "clock_res_get" => Func::wrap(store, |mut c: C, _: i32, out: i32| {
            answer(&mut c, |m, _| Wasi::clock_res_get(m, out))
        }),
        "random_get" => Func::wrap(store, |mut c: C, buf: i32, len: i32| {
            answer(&mut c, |m, h| h.wasi.random_get(m, buf, len))
        }),
        "fd_write" => Func::wrap(store, |mut c: C, fd: i32, iovs: i32, n: i32, out: i32| {
            answer(&mut c, |m, h| h.wasi.fd_write(m, fd, iovs, n, out))
        }),
        "poll_oneoff" => Func::wrap(store, |mut c: C, subs: i32, to: i32, n: i32, out: i32| {
            answer(&mut c, |m, _| Wasi::poll_oneoff(m, subs, to, n, out))
        }),
        "proc_exit" => Func::wrap(store, |mut c: C, code: i32| -> Result<()> {
            Err(c.data_mut().throw(Thrown::Ended(Wasi::exit(code))))
        }),
        "args_sizes_get" | "environ_sizes_get" => {
            Func::wrap(store, |mut c: C, count: i32, size: i32| {
                answer(&mut c, |m, _| Wasi::sizes(m, count, size))
            })
        }
        "args_get" | "environ_get" => Func::wrap(store, |_: i32, _: i32| 0i32),
        "sched_yield" => Func::wrap(store, || 0i32),
        "fd_prestat_get" => Func::wrap(store, |_: i32, _: i32| Wasi::no_folder()),
        _ => return None,
    })
}
