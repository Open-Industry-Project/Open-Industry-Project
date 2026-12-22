// The Rust world's controller modules in the browser. Each runs on a worker of its own (module.worker.ts), and the
// world's worker waits for its answer, so a scan that never returns is ended and the run goes on without the program.
//
// A worker cannot start while the thread that made it waits, so one is kept started ahead of need: `prepare` before a
// command that may start a module. A worker whose modules are gone is used again, by any world on this thread.
import { Ctl, ModuleRunner, Op, PAGE, Result, type ModuleBuffers, type ModuleStart } from './moduleRunner'

const SCAN_LIMIT_MS = 2_000
/** A start has to load and compile the module too. */
const START_LIMIT_MS = 8_000
/** Room for the pages of one request, and for a short module's queue and variables. */
const DATA_BYTES = 2 * 1024 * 1024
const UNSUPPORTED = 4
/** A worker keeps what it compiled, so one that has seen this many programs is not used again. */
const MOST_MODULES = 8

/** Names every program and instance on this thread, whichever world it belongs to. */
let serial = 0
/** Started, with nothing running on them. */
const idle: Thread[] = []
let starting: Promise<void> | undefined

interface Runner {
  /** false when no answer came in time, and it can only be ended */
  start(message: ModuleStart, limitMs: number): boolean
  run(buffers: ModuleBuffers, limitMs: number): boolean
  stop(): void
}

/** On this thread, with no limit: for tests, whose modules return. */
export function inlineRunner(): Runner {
  const runner = new ModuleRunner()
  return {
    start: (message) => { runner.start(message); return true },
    run: (buffers) => { runner.run(buffers); return true },
    stop() {},
  }
}

function workerRunner(worker: Worker): Runner {
  let ctl: Int32Array | undefined
  const wait = (limitMs: number): boolean => {
    const end = performance.now() + limitMs
    while (Atomics.load(ctl!, Ctl.State) === 1) {
      const left = end - performance.now()
      if (left <= 0) return false
      Atomics.wait(ctl!, Ctl.State, 1, left)
    }
    return true
  }
  const wake = (): void => {
    Atomics.store(ctl!, Ctl.State, 1)
    Atomics.notify(ctl!, Ctl.State)
  }
  return {
    start(message, limitMs) {
      if (ctl) ctl[Ctl.Op] = Op.Mail
      ctl = message.buffers.ctl
      // First, or a quick answer could be marked as not yet given.
      wake()
      worker.postMessage(message)
      return wait(limitMs)
    },
    run(_, limitMs) {
      wake()
      return wait(limitMs)
    },
    stop: () => worker.terminate(),
  }
}

/** One thread with the modules on it. */
class Thread {
  readonly modules = new Set<number>()
  readonly ctl: Int32Array
  readonly now: BigInt64Array
  data: Uint8Array
  users = 0
  dead = false
  constructor(readonly runner: Runner, readonly shared: boolean) {
    this.ctl = new Int32Array(this.#buffer(Ctl.Size * 4))
    this.now = new BigInt64Array(this.#buffer(8))
    this.data = new Uint8Array(this.#buffer(DATA_BYTES))
  }
  #buffer(bytes: number): ArrayBuffer {
    return (this.shared ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes)) as ArrayBuffer
  }
  get buffers(): ModuleBuffers { return { ctl: this.ctl, now: this.now, data: this.data } }
  /** Only a start can hand the thread larger buffers. */
  reserve(bytes: number): void {
    if (bytes > this.data.length) this.data = new Uint8Array(this.#buffer(Math.ceil(bytes / PAGE) * PAGE))
  }
}

export interface ModuleHostOptions {
  /** Resolves once it runs. Null where a module cannot have a thread that this one may wait for. */
  spawn?(): Promise<Worker> | null
  inline?: boolean
  /** Called for each request, so whoever watches this thread can tell a long run from a stopped one. */
  onRequest?(): void
}

// The page may not wait, and never runs a module.
export const canRunModules = (): boolean =>
  typeof WorkerGlobalScope !== 'undefined' && typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated === true

function spawnWorker(): Promise<Worker> | null {
  if (!canRunModules()) return null
  const worker = new Worker(new URL('./module.worker.ts', import.meta.url), { type: 'module', name: 'module' })
  return new Promise((resolve, reject) => {
    worker.onmessage = () => { worker.onmessage = null; resolve(worker) }
    worker.onerror = (e) => { worker.terminate(); reject(Error(e.message || 'the program\'s worker did not start')) }
  })
}

export class ModuleHost {
  readonly #modules = new Map<number, Uint8Array<ArrayBuffer>>()
  readonly #instances = new Map<number, Thread>()
  #error: { kind: number; text: string } = { kind: 0, text: '' }

  constructor(private readonly memory: () => WebAssembly.Memory, private readonly options: ModuleHostOptions = {}) {}

  /** Have a started thread ready for the next module. */
  async prepare(): Promise<void> {
    if (idle.length || this.options.inline) return
    starting ??= (async () => {
      const worker = await (this.options.spawn ?? spawnWorker)()
      if (worker) idle.push(new Thread(workerRunner(worker), true))
    })().catch((error: unknown) => {
      console.warn('[sim] No worker for a compiled program', error)
    }).finally(() => { starting = undefined })
    await starting
  }

  close(): void {
    for (const t of new Set(this.#instances.values())) t.runner.stop()
    this.#instances.clear()
  }

  /** `thread` has nothing left to run. */
  #free(thread: Thread): void {
    if (this.options.inline) return
    if (idle.length || thread.modules.size >= MOST_MODULES) thread.runner.stop()
    else idle.push(thread)
  }

  #thread(): Thread | undefined {
    const free = idle.pop()
    if (free) return free
    if (this.options.inline) return new Thread(inlineRunner(), false)
    // With none started, share one. A replay beside its run is the usual case.
    for (const t of this.#instances.values()) if (!t.dead) return t
  }

  #fail(kind: number, text: string): false {
    this.#error = { kind, text }
    return false
  }

  /** Read the answer. An answer that did not come ends the thread. */
  #ended(thread: Thread, answered: boolean, late: string): boolean {
    if (!answered) {
      thread.dead = true
      thread.runner.stop()
      // The next module needs a thread that has already started.
      void this.prepare()
      return this.#fail(Result.Fault, late)
    }
    const kind = thread.ctl[Ctl.Result]!
    if (kind === Result.Ok) return true
    return this.#fail(kind, new TextDecoder().decode(thread.data.slice(0, thread.ctl[Ctl.Length])))
  }

  #request(id: number, op: number, set?: (t: Thread) => void): Thread | null {
    const thread = this.#instances.get(id)
    if (!thread || thread.dead) {
      this.#fail(Result.Host, 'the program\'s worker has ended')
      return null
    }
    this.options.onRequest?.()
    thread.ctl[Ctl.Op] = op
    thread.ctl[Ctl.Id] = id
    try {
      set?.(thread)
    } catch {
      this.#fail(Result.Host, 'too many changes to a compiled program at once')
      return null
    }
    const answered = thread.runner.run(thread.buffers, SCAN_LIMIT_MS)
    return this.#ended(thread, answered, 'the controller did not answer within 2 s, so its program was stopped') ? thread : null
  }

  #bytes(at: number, size: number): Uint8Array {
    return new Uint8Array(this.memory().buffer, at >>> 0, size)
  }

  readonly imports = {
    module_new: (at: number, size: number): number => {
      if (!this.options.inline && !this.options.spawn && !canRunModules()) {
        this.#fail(UNSUPPORTED, 'a compiled program runs on a worker of its own, which this page could not start')
        return 0
      }
      this.#modules.set(++serial, this.#bytes(at, size).slice() as Uint8Array<ArrayBuffer>)
      return serial
    },
    module_free: (key: number): void => { this.#modules.delete(key) },
    module_start: (key: number, spans: number, count: number, window: number, size: number, resume: number): number => {
      const thread = this.#thread()
      if (!thread) {
        this.#fail(Result.Fault, 'a compiled program runs on a worker of its own, which this page could not start')
        return 0
      }
      const id = ++serial
      thread.reserve(2 * size + DATA_BYTES)
      const wasm = this.#modules.get(key)!
      const ok = this.#ended(thread, thread.runner.start({
        buffers: thread.buffers, id, key, resume: resume !== 0,
        ...(!thread.modules.has(key) && { wasm }),
        spans: new Uint32Array(this.memory().buffer, spans >>> 0, count).slice(),
      }, START_LIMIT_MS), 'the program did not start within 8 s, so it was stopped')
      if (!ok) {
        if (!thread.dead && !thread.users) this.#free(thread)
        return 0
      }
      thread.modules.add(key)
      thread.users++
      this.#instances.set(id, thread)
      if (!resume) this.#bytes(window, size).set(thread.data.subarray(0, size))
      return id
    },
    module_run: (id: number, task: number, now: bigint, calls: number, words: number, window: number, size: number): number => {
      const done = this.#request(id, task < 0 ? Op.Write : Op.Scan, (t) => {
        t.ctl[Ctl.Task] = task
        t.ctl[Ctl.Words] = words
        t.now[0] = now
        t.data.set(this.#bytes(calls, words * 4))
      })
      if (done && size) this.#bytes(window, size).set(done.data.subarray(0, size))
      return done ? 1 : 0
    },
    module_error: (at: number, size: number): number => {
      const out = this.#bytes(at, size)
      out[0] = this.#error.kind
      return 1 + new TextEncoder().encodeInto(this.#error.text, out.subarray(1)).written
    },
    module_capture: (id: number, at: number, size: number): number => {
      const done = this.#request(id, Op.Capture)
      const length = done ? done.ctl[Ctl.Length]! : -1
      if (length < 0 || length > size) return -1
      this.#bytes(at, length).set(done!.data.subarray(0, length))
      return length
    },
    module_pages: (id: number, pages: number, count: number, to: number): number => {
      const done = this.#request(id, Op.Pages, (t) => {
        t.ctl[Ctl.Count] = count
        t.ctl[Ctl.From] = PAGE
        t.data.set(this.#bytes(pages, count * 4))
      })
      if (done) this.#bytes(to, count * PAGE).set(done.data.subarray(PAGE, PAGE + count * PAGE))
      return done ? 1 : 0
    },
    module_restore: (id: number, at: number, size: number): number =>
      this.#request(id, Op.Restore, (t) => t.data.set(this.#bytes(at, size))) ? 1 : 0,
    module_put: (id: number, pages: number, count: number, from: number): number =>
      this.#request(id, Op.Put, (t) => {
        t.ctl[Ctl.Count] = count
        t.ctl[Ctl.From] = PAGE
        t.data.set(this.#bytes(pages, count * 4))
        t.data.set(this.#bytes(from, count * PAGE), PAGE)
      }) ? 1 : 0,
    module_drop: (id: number): void => {
      const thread = this.#instances.get(id)
      if (!thread) return
      if (!thread.dead) this.#request(id, Op.Drop)
      this.#instances.delete(id)
      if (--thread.users === 0 && !thread.dead) this.#free(thread)
    },
  }
}
