// Runs a controller module for the Rust world in the browser. Rust keeps the manifest, the schedule and the forces
// (engine/world/src/plc/module.rs). This side holds the instance, does what Rust queued before a scan, runs the scan and
// copies memory. It may never return from the module's code, so it belongs on a thread that another can end.
import { CONTROLLER_INTERFACE, ModuleError, ModuleFault } from './moduleManifest'
import { moduleImports } from './moduleImports'

export const PAGE = 65536
/** Ctl indexes. State is 0 while the runner waits and 1 while it works. */
export const Ctl = { State: 0, Op: 1, Id: 2, Task: 3, Words: 4, Result: 5, Length: 6, From: 7, Count: 8, Size: 16 } as const
/** Mail means a message is on its way, for what the shared buffers cannot carry. */
export const Op = { Mail: 0, Scan: 1, Write: 2, Capture: 3, Pages: 4, Restore: 5, Put: 6, Drop: 7 } as const
/** The numbers of Rust's `Stop`. */
export const Result = { Ok: 0, Refused: 1, Fault: 2, Host: 3 } as const

export interface ModuleBuffers {
  ctl: Int32Array
  /** the scan's time, in nanoseconds */
  now: BigInt64Array
  /** what Rust queued, then the variables or a copy of the state */
  data: Uint8Array
}

/** Start an instance. `wasm` goes with the first one of its module on this runner. */
export interface ModuleStart {
  buffers: ModuleBuffers
  id: number
  key: number
  wasm?: Uint8Array<ArrayBuffer>
  /** from, to and place in the window, for each stretch of memory that holds variables */
  spans: Uint32Array
  /** a copy of a state follows, so the module's own start is left out */
  resume: boolean
}

type Force = (variable: number, element: number, bit: number, on: number) => void

const GLOBAL = 'oip:global:'

class Instance {
  readonly memory: Uint8Array<ArrayBuffer>
  readonly #run: (task: number) => void
  readonly #force: Force | null
  readonly #globals: WebAssembly.Global[] = []
  readonly #imports: ReturnType<typeof moduleImports>
  #view = new DataView(new ArrayBuffer(0))
  #now = 0n

  constructor(module: WebAssembly.Module, readonly spans: Uint32Array, resume: boolean) {
    this.#imports = moduleImports(module, { memory: () => this.#view, now: () => this.#now })
    const ex = new WebAssembly.Instance(module, this.#imports.imports).exports as Record<string, unknown>
    const fn = (name: string): ((...a: number[]) => unknown) => {
      const f = ex[name]
      if (typeof f !== 'function') throw new ModuleError(`the module does not export ${name}`)
      return f as (...a: number[]) => unknown
    }
    if (!(ex.memory instanceof WebAssembly.Memory)) throw new ModuleError('the module does not export its memory')
    this.memory = new Uint8Array(ex.memory.buffer as ArrayBuffer)
    this.#view = new DataView(this.memory.buffer)
    this.#run = fn('oip_run_task')
    this.#force = typeof ex.oip_force === 'function' ? (ex.oip_force as Force) : null
    for (let i = 0; ex[GLOBAL + i] instanceof WebAssembly.Global; i++) this.#globals.push(ex[GLOBAL + i] as WebAssembly.Global)
    if (resume) return
    // a WASI reactor sets up its runtime here, before any other export may be called
    if (typeof ex._initialize === 'function') this.#call(ex._initialize as () => unknown)
    const version = fn('oip_interface')()
    if (version !== CONTROLLER_INTERFACE) throw new ModuleError(`the module is for interface version ${String(version)}; this app runs version ${CONTROLLER_INTERFACE}`)
    this.#call(fn('oip_init'))
  }

  #call(f: () => unknown): void {
    this.#imports.wasi.mark()
    try {
      f()
    } catch (e) {
      throw this.#imports.faultOf(e)
    }
  }

  /** Do the writes and forces Rust queued, in their order (`Calls` in engine/plc-host/src/module.rs), then scan. */
  scan(calls: Int32Array, bytes: Uint8Array, task: number | null, now: bigint): void {
    this.#call(() => {
      const m = this.memory
      for (let i = 0; i < calls.length;) {
        const kind = calls[i++]
        const at = calls[i++]! >>> 0
        if (kind === 0) {
          const length = calls[i++]!
          for (let k = 0; k < length; k++) m[at + k] = bytes[4 * i + k]!
          i += Math.ceil(length / 4)
        } else if (kind === 1) {
          const mask = calls[i++]!
          m[at] = calls[i++] ? m[at]! | mask : m[at]! & ~mask
        } else {
          this.#force?.(at | 0, calls[i]!, calls[i + 1]!, calls[i + 2]!)
          i += 3
        }
      }
      if (task === null) return
      this.#now = now
      this.#run(task)
    })
  }

  /** Copy the variables out. */
  read(window: Uint8Array): void {
    const s = this.spans
    for (let i = 0; i < s.length; i += 3) window.set(this.memory.subarray(s[i]!, s[i + 1]!), s[i + 2]!)
  }

  /** The random numbers, the globals and which pages hold anything. Null when a global's bits cannot be read here. */
  head(data: Uint8Array): number | null {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    view.setInt32(0, this.#imports.wasi.random(), true)
    view.setUint32(4, this.#globals.length, true)
    let at = 8
    for (const { value } of this.#globals as { value: unknown }[]) {
      // JavaScript does not keep a NaN's bits
      if (Number.isNaN(value)) return null
      if (typeof value === 'bigint') view.setBigInt64(at, value, true)
      else view.setFloat64(at, value as number, true)
      at += 8
    }
    const words = new BigUint64Array(this.memory.buffer)
    const per = PAGE / 8
    for (let page = 0; page * per < words.length; page++) {
      const end = (page + 1) * per
      let i = page * per
      while (i < end && words[i] === 0n) i++
      if (i === end) continue
      view.setUint32(at, page, true)
      at += 4
    }
    return at
  }

  restore(data: Uint8Array): void {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    this.#imports.wasi.random(view.getInt32(0, true))
    if (view.getUint32(4, true) !== this.#globals.length) throw Error('Inconsistent module state')
    this.#globals.forEach((g, i) => {
      g.value = typeof (g.value as unknown) === 'bigint' ? view.getBigInt64(8 + 8 * i, true) : view.getFloat64(8 + 8 * i, true)
    })
    this.memory.fill(0)
  }
}

/** Answers one request at a time, whether it comes from another thread or not. */
export class ModuleRunner {
  readonly #modules = new Map<number, WebAssembly.Module>()
  readonly #instances = new Map<number, Instance>()

  #answer({ ctl, data }: ModuleBuffers, f: () => number): void {
    try {
      ctl[Ctl.Length] = f()
      ctl[Ctl.Result] = Result.Ok
    } catch (e) {
      const text = new TextEncoder().encode(e instanceof Error ? e.message : String(e)).subarray(0, 4096)
      data.set(text)
      ctl[Ctl.Length] = text.length
      ctl[Ctl.Result] = e instanceof ModuleFault ? Result.Fault : e instanceof ModuleError ? Result.Refused : Result.Host
    }
  }

  start({ buffers, id, key, wasm, spans, resume }: ModuleStart): void {
    this.#answer(buffers, () => {
      let module = this.#modules.get(key)
      if (!module) {
        try {
          module = new WebAssembly.Module(wasm!)
        } catch (e) {
          throw new ModuleError(e instanceof Error ? e.message : String(e))
        }
        this.#modules.set(key, module)
      }
      let instance: Instance
      try {
        instance = new Instance(module, spans, resume)
      } catch (e) {
        // A start section can trap, and a module can ask for more than this device has.
        throw e instanceof ModuleFault || e instanceof ModuleError ? e : new ModuleError(e instanceof Error ? e.message : String(e))
      }
      this.#instances.set(id, instance)
      if (!resume) instance.read(buffers.data)
      return 0
    })
  }

  run(b: ModuleBuffers): void {
    const { ctl, data } = b
    this.#answer(b, () => {
      const id = ctl[Ctl.Id]!
      const instance = this.#instances.get(id)
      if (!instance) throw Error('Missing module instance')
      const from = ctl[Ctl.From]!
      const count = ctl[Ctl.Count]!
      switch (ctl[Ctl.Op]) {
        case Op.Scan: case Op.Write: {
          const calls = new Int32Array(data.buffer, data.byteOffset, ctl[Ctl.Words])
          instance.scan(calls, data, ctl[Ctl.Op] === Op.Scan ? ctl[Ctl.Task]! : null, b.now[0]!)
          instance.read(data)
          return 0
        }
        case Op.Capture: return instance.head(data) ?? -1
        // Pages go through the buffer behind their numbers.
        case Op.Pages: case Op.Put: {
          const pages = new Uint32Array(data.buffer, data.byteOffset, count)
          for (let i = 0; i < count; i++) {
            const at = pages[i]! * PAGE
            const place = from + i * PAGE
            if (ctl[Ctl.Op] === Op.Pages) data.set(instance.memory.subarray(at, at + PAGE), place)
            else instance.memory.set(data.subarray(place, place + PAGE), at)
          }
          return 0
        }
        case Op.Restore: instance.restore(data); return 0
        case Op.Drop: this.#instances.delete(id); return 0
        default: throw Error('Unknown module request')
      }
    })
  }
}
