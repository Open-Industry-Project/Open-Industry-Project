// Worker-only WebAssembly + WASI execution host for external controller modules (docs/controller-module.md).
// Manifest parsing, capping and zero-value declarations live in moduleManifest.ts.

import { wideValue } from '../core/watchTable'
import { moduleImports } from './moduleImports'
import type { CompiledProgram, NumberCells, TagPort, TagValue, WatchPlan } from './types'
import {
  afterAt,
  alignOf,
  bytesOf,
  cappedModule,
  CONTROLLER_INTERFACE,
  CONTROLLER_TYPES,
  CONTROLLER_UNITS,
  declarations,
  elementsOf,
  isText,
  isTime,
  MAX_MODULE_BYTES,
  MAX_SHOWN_BYTES,
  moduleDeclarations,
  ModuleError,
  ModuleFault,
  moduleHolds,
  moduleOf,
  readControllerManifest,
  strideOf,
  TEXT_FORMS,
  TIME_UNITS,
  TYPES,
  unitsOf,
  type ControllerManifest,
  type ModuleVar,
  type PlcModule,
  moduleLayout,
  roomOf,
} from './moduleManifest'

export {
  cappedModule,
  CONTROLLER_INTERFACE,
  CONTROLLER_TYPES,
  CONTROLLER_UNITS,
  MAX_MODULE_BYTES,
  MAX_SHOWN_BYTES,
  moduleDeclarations,
  ModuleError,
  ModuleFault,
  moduleHolds,
  moduleOf,
  readControllerManifest,
  TEXT_FORMS,
  type ControllerManifest,
  type PlcModule,
}

interface Views {
  bytes: ArrayBuffer
  i8: Int8Array; u8: Uint8Array; i16: Int16Array; u16: Uint16Array; i32: Int32Array; u32: Uint32Array
  f32: Float32Array; f64: Float64Array; i64: BigInt64Array; u64: BigUint64Array
  dv: DataView
}
const viewsOf = (b: ArrayBuffer): Views => ({
  bytes: b,
  dv: new DataView(b),
  i8: new Int8Array(b), u8: new Uint8Array(b), i16: new Int16Array(b), u16: new Uint16Array(b), i32: new Int32Array(b), u32: new Uint32Array(b),
  f32: new Float32Array(b), f64: new Float64Array(b), i64: new BigInt64Array(b), u64: new BigUint64Array(b),
})

/**
 * A module, instantiated and started. It runs the module's code, which may never return: call it only where this
 * thread can be ended from another. Throws a ModuleError for a module this app will not run.
 */
export function moduleProgram(plc: PlcModule): CompiledProgram {
  const d = declarations(plc.manifest)
  const taskCount = plc.manifest.tasks.length
  const declared = { bytes: 0 }
  const compiled = new WebAssembly.Module(cappedModule(plc.wasm, declared))
  let clocks: bigint[] = []
  let now = 0n
  let m!: Views
  let runTask!: (index: number) => void
  let faulted: Error | null = null
  // oip_force, for a module that holds forces; what is held now, and what it has been told of
  let force: ((variable: number, element: number, bit: number, on: number) => void) | null = null
  let held: { v: ModuleVar; value: TagValue }[] = []
  let told: ModuleVar[] = []
  let untold = false
  // each task's trigger as it last was, and whether its last turn ran it: an event's turn may not
  let edges: boolean[] = []
  let ran: boolean[] = []

  // (a byte order mark is a character of the text, so it is kept)
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  const encoder = new TextEncoder()
  const { imports: importObject, wasi, faultOf } = moduleImports(compiled, { memory: () => m.dv, now: () => now })
  const addrOf = (v: ModuleVar): number => v.at

  /** A new instance: the program as it was compiled, on new memory, its clock at zero. */
  const start = (): void => {
    now = 0n
    faulted = null
    clocks = new Array<bigint>(taskCount).fill(0n)
    const ex = new WebAssembly.Instance(compiled, importObject).exports as Record<string, unknown>
    const fn = (name: string): ((...a: number[]) => unknown) => {
      const f = ex[name]
      if (typeof f !== 'function') throw new ModuleError(`the module does not export ${name}`)
      return f as (...a: number[]) => unknown
    }
    if (!(ex.memory instanceof WebAssembly.Memory)) throw new ModuleError('the module does not export its memory')
    m = viewsOf(ex.memory.buffer as ArrayBuffer)
    wasi.reset()
    // a WASI reactor sets up its runtime here, before any other export may be called
    if (typeof ex._initialize === 'function') startCall(ex._initialize as () => unknown)
    const version = fn('oip_interface')()
    if (version !== CONTROLLER_INTERFACE) throw new ModuleError(`the module is for interface version ${String(version)}; this app runs version ${CONTROLLER_INTERFACE}`)
    edges = plc.manifest.tasks.map(() => false)
    ran = plc.manifest.tasks.map(() => false)
    for (const [v, n] of [...plc.manifest.vars.map((v) => [v, 0] as const), ...plc.manifest.arrays.map((a) => [a.base, a.dims.reduce((n, d) => n + (d.hi - d.lo) * d.stride, 0)] as const)]) {
      if (v.at + n + bytesOf(v) > declared.bytes || v.at % alignOf(v) !== 0) throw new ModuleError(`the manifest puts ${v.name} outside the module's memory, or where its type cannot be`)
    }
    runTask = fn('oip_run_task')
    force = typeof ex.oip_force === 'function' ? (ex.oip_force as typeof force) : null
    held = []
    told = []
    untold = false
    startCall(fn('oip_init'))
  }
  const startCall = (f: () => unknown): void => {
    wasi.mark()
    try {
      f()
    } catch (e) {
      throw faultOf(e)
    }
  }
  start()

  const read = (v: ModuleVar): TagValue => {
    const a = addrOf(v)
    if (v.bit !== null) return ((m.u8[a]! >> v.bit) & 1) === 1
    if (v.type === 'BOOL') return m.u8[a] !== 0
    if (isTime(v.type)) {
      const [times, over] = TIME_UNITS.get(v.unit)!
      return ((v.size === 4 ? m.i32[a >>> 2]! : Number(m.i64[a >>> 3]!)) * times) / over
    }
    if (isText(v.type)) return textOf(v, a)
    switch (TYPES.get(v.type)!.store) {
      case 'i8': return m.i8[a]!
      case 'u8': return m.u8[a]!
      case 'i16': return m.i16[a >>> 1]!
      case 'u16': return m.u16[a >>> 1]!
      case 'i32': return m.i32[a >>> 2]!
      case 'u32': return m.u32[a >>> 2]!
      case 'f32': return m.f32[a >>> 2]!
      case 'f64': return m.f64[a >>> 3]!
      case 'i64': return wideValue(m.i64[a >>> 3]!)
      case 'u64': return wideValue(m.u64[a >>> 3]!)
      default: return ''
    }
  }
  /** A text as it is stored. A length past what the variable holds is the module's mistake, and is cut to it. */
  const textOf = (v: ModuleVar, a: number): string => {
    if (v.type === 'CHAR') return m.u8[a] === 0 ? '' : String.fromCharCode(m.u8[a]!)
    if (v.type === 'WCHAR') return m.u16[a >>> 1] === 0 ? '' : String.fromCharCode(m.u16[a >>> 1]!)
    const n = unitsIn(v, a)
    const from = textAt(v, a)
    if (v.type === 'STRING') return decoder.decode(m.u8.subarray(from, from + n))
    let s = ''
    for (let k = 0; k < n; k++) s += String.fromCharCode(m.u16[(from >>> 1) + k]!)
    return s
  }
  /** where a text's units start, and how many of them there are */
  const textAt = (v: ModuleVar, a: number): number => (v.form === 'length' ? a + 2 : a)
  const unitsIn = (v: ModuleVar, a: number): number => {
    if (v.form !== 'zero') return Math.min(m.u16[(v.form === 'after' ? a + afterAt(v) : a) >>> 1]!, v.length)
    let n = 0
    if (v.type === 'STRING') while (n < v.length && m.u8[a + n] !== 0) n++
    else while (n < v.length && m.u16[(a >>> 1) + n] !== 0) n++
    return n
  }
  const putText = (v: ModuleVar, a: number, s: string): void => {
    if (v.type === 'CHAR') {
      const c = s === '' ? 0 : s.charCodeAt(0)
      if (c < 256) m.u8[a] = c
    } else if (v.type === 'WCHAR') m.u16[a >>> 1] = s === '' ? 0 : s.charCodeAt(0)
    else {
      const to = textAt(v, a)
      let n: number
      // encodeInto never splits a character, so a text too long is cut before the one that does not fit
      if (v.type === 'STRING') n = encoder.encodeInto(s, m.u8.subarray(to, to + v.length)).written
      else {
        n = Math.min(s.length, v.length)
        for (let k = 0; k < n; k++) m.u16[(to >>> 1) + k] = s.charCodeAt(k)
      }
      if (v.form !== 'length') {
        if (v.type === 'STRING') m.u8[to + n] = 0
        else m.u16[(to >>> 1) + n] = 0
      }
      if (v.form !== 'zero') m.u16[(v.form === 'after' ? a + afterAt(v) : a) >>> 1] = n
    }
  }
  const write = (v: ModuleVar, value: TagValue): void => {
    if (v.constant) return
    const a = addrOf(v)
    if (v.type === 'BOOL') {
      const on = typeof value === 'string' ? value !== '' && value !== '0' : Boolean(value)
      if (v.bit === null) m.u8[a] = on ? 1 : 0
      else m.u8[a] = on ? m.u8[a]! | (1 << v.bit) : m.u8[a]! & ~(1 << v.bit)
      return
    }
    if (isText(v.type)) {
      if (typeof value === 'string') putText(v, a, value)
      return
    }
    const n = Number(value)
    if (isTime(v.type)) {
      if (!Number.isFinite(n)) return
      const [times, over] = TIME_UNITS.get(v.unit)!
      const stored = v.unit === 'd' ? Math.floor(n / times) : Math.round((n * over) / times)
      // past what it holds, it wraps, as a 64-bit one does
      if (v.size === 4) m.i32[a >>> 2] = stored
      else m.i64[a >>> 3] = BigInt.asIntN(64, BigInt(stored))
      return
    }
    const { store } = TYPES.get(v.type)!
    if (store === 'i64' || store === 'u64') {
      let big: bigint
      if (typeof value === 'string') {
        if (!/^[+-]?[0-9]+$/.test(value)) return
        big = BigInt(value.replace('+', ''))
      } else {
        if (!Number.isFinite(n)) return
        big = BigInt(Math.trunc(n))
      }
      if (store === 'i64') m.i64[a >>> 3] = BigInt.asIntN(64, big)
      else m.u64[a >>> 3] = BigInt.asUintN(64, big)
      return
    }
    const cell = cellOf(v)!
    cell.cells[cell.index] = n
  }
  const cellOf = (v: ModuleVar): { cells: NumberCells; index: number } | null => {
    const { store, size } = TYPES.get(v.type)!
    if (v.bit !== null || isText(v.type) || store === 'i64' || store === 'u64' || store === 'text8' || store === 'text16') return null
    return { cells: m[store], index: addrOf(v) / size }
  }
  const get = (name: string): TagValue | undefined => {
    const v = d.find(name)
    return v && read(v)
  }
  const table = (): Record<string, TagValue> => {
    const out: Record<string, TagValue> = {}
    for (const v of d.vars.values()) out[v.name] = read(v)
    return out
  }
  /** every value, the long arrays' too */
  const whole = (): Record<string, TagValue> => {
    const out = table()
    for (const a of plc.manifest.arrays) for (const e of elementsOf(a)) out[e.name] = read(e)
    return out
  }

  // The watch table's own copy of the values, in the app's layout. Not the module's memory: that is larger than its
  // variables, it is replaced by a restart, and it holds a TIME and a bit of an image in forms the table has no kind for.
  let plan: (WatchPlan & { refresh: () => void }) | null = null
  const planned = (): WatchPlan => {
    if (plan) return plan
    const list = [...d.vars.values()]
    const { layout, size: bytes } = moduleLayout(list, plc.manifest.arrays)
    const { addrs: addrsOut, ranges = [] } = layout
    const copy = viewsOf(new ArrayBuffer(bytes))
    const putCopy = (v: ModuleVar, from: number, to: number): void => {
      const out = to >>> 1
      if (v.type === 'STRING') {
        // plain characters are copied as they are, and one that is not is left to the decoder
        const size = unitsIn(v, from)
        const start = textAt(v, from)
        let k = 0
        for (; k < size; k++) {
          const c = m.u8[start + k]!
          if (c > 127) break
          copy.u16[out + 1 + k] = c
        }
        if (k === size) {
          copy.u16[out] = size
          copy.u16.fill(0, out + 1 + size, out + 1 + unitsOf(v))
          return
        }
      }
      const s = textOf(v, from)
      const n = Math.min(s.length, unitsOf(v))
      copy.u16[out] = n
      for (let k = 0; k < unitsOf(v); k++) copy.u16[out + 1 + k] = k < n ? s.charCodeAt(k) : 0
    }
    // Values that follow one another in the module and in the copy are copied together: one at a time, 50,000 elements
    // take 2 ms, ten times a second.
    interface Run {
      how: 'bytes' | 'time' | 'text' | 'bit' | 'flag' | 'real'
      v: ModuleVar
      from: number
      to: number
      count: number
      /** how far apart they are, in the module and in the copy */
      stride: number
      room: number
    }
    const runs: Run[] = []
    const add = (v: ModuleVar, to: number, count: number, stride = strideOf(v)): void => {
      const how = v.bit !== null ? 'bit' : isTime(v.type) ? 'time' : isText(v.type) ? 'text' : v.type === 'BOOL' ? 'flag' : v.type === 'REAL' || v.type === 'LREAL' ? 'real' : 'bytes'
      const last = runs[runs.length - 1]
      const size = roomOf(v)
      const follows = last && how !== 'bit' && last.how === how && last.v.type === v.type && last.v.length === v.length && last.v.form === v.form && last.v.unit === v.unit && last.v.size === v.size && last.stride === stride && v.at === last.from + last.count * stride && to === last.to + last.count * size
      if (follows) last.count += count
      else runs.push({ how, v, from: v.at, to, count, stride, room: size })
    }
    list.forEach((v, i) => add(v, addrsOut[i]!, 1))
    ranges.forEach((r, i) => {
      // a row at a time: its elements are one distance apart, and the rows may be another
      const a = plc.manifest.arrays[i]!
      const last = a.dims[a.dims.length - 1]!
      const row = last.hi - last.lo + 1
      for (let n = 0; n < a.count; n += row) {
        let at = a.base.at
        let left = n / row
        for (let k = a.dims.length - 2; k >= 0; k--) {
          const d = a.dims[k]!
          const size = d.hi - d.lo + 1
          at += (left % size) * d.stride
          left = Math.floor(left / size)
        }
        add({ ...a.base, at }, r.addr + n * roomOf(a.base), row, last.stride)
      }
    })
    const refresh = (): void => {
      for (const { how, v, from, to, count, stride, room: size } of runs) {
        if (how === 'bytes' && stride === size) copy.u8.set(m.u8.subarray(from, from + count * stride), to)
        else if (how === 'bytes') for (let k = 0; k < count; k++) for (let b = 0; b < size; b++) copy.u8[to + k * size + b] = m.u8[from + k * stride + b]!
        else if (how === 'bit') copy.u8[to] = (m.u8[from]! >> v.bit!) & 1
        else if (how === 'flag') for (let k = 0; k < count; k++) copy.u8[to + k] = m.u8[from + k * stride] === 0 ? 0 : 1
        else if (how === 'real') {
          // One NaN and one TRUE, so that a checksum does not tell two engines apart.
          for (let k = 0; k < count; k++) {
            const [at, out] = [from + k * stride, to + k * size]
            if (size === 4) copy.dv.setUint32(out, Number.isNaN(m.dv.getFloat32(at, true)) ? 0x7fc00000 : m.dv.getUint32(at, true), true)
            else if (Number.isNaN(m.dv.getFloat64(at, true))) copy.dv.setFloat64(out, NaN, true)
            else copy.u8.set(m.u8.subarray(at, at + 8), out)
          }
        } else if (how === 'text') for (let k = 0; k < count; k++) putCopy(v, from + k * stride, to + k * size)
        else {
          // the two halves as numbers are exact, so their sum rounds once, as the whole integer would; and no bigint is made
          const [at, out, step] = [from >>> 2, to >>> 3, stride >>> 2]
          const [times, over] = TIME_UNITS.get(v.unit)!
          if (v.size === 4) for (let k = 0; k < count; k++) copy.f64[out + k] = (m.i32[at + step * k]! * times) / over
          else for (let k = 0; k < count; k++) copy.f64[out + k] = ((m.i32[at + step * k + 1]! * 4294967296 + m.u32[at + step * k]!) * times) / over
        }
      }
    }
    refresh()
    return (plan = { layout, memory: copy.bytes, refresh })
  }

  /** Tell the module what is held now. Before a scan, and not when it changes: it is the module's code, so it runs where
   *  one that never returns is ended, and its fault is the program's. */
  const tell = (): void => {
    untold = false
    for (const v of told) force!(v.index, v.element, v.wordBit, 0)
    told = held.map((h) => h.v)
    for (const { v, value } of held) {
      write(v, value)
      force!(v.index, v.element, v.wordBit, 1)
    }
  }
  const scanTask = (index: number, dt: number): void => {
    if (faulted) throw faulted
    clocks[index] = clocks[index]! + BigInt(Math.round(dt * 1e9))
    // one clock for every task, and it never runs backwards
    if (clocks[index]! > now) now = clocks[index]!
    const trigger = plc.manifest.tasks[index]!.trigger
    ran[index] = true
    if (trigger !== undefined) {
      const on = get(trigger) === true
      ran[index] = on && !edges[index]
      edges[index] = on
      if (!ran[index]) return
    }
    try {
      wasi.mark()
      if (untold) tell()
      runTask(index)
    } catch (e) {
      faulted = faultOf(e)
      throw faulted
    }
  }

  return {
    tasks: plc.manifest.tasks,
    inputs: d.inputs,
    outputs: d.outputs,
    bindable: d.bindable,
    unwirable: d.unwirable,
    get watch() {
      return table()
    },
    get memory() {
      return whole()
    },
    get deepMemory() {
      return whole()
    },
    get memoryTypes() {
      return d.memoryTypes()
    },
    setInput(name, value) {
      const v = d.find(name)
      if (v) write(v, value)
    },
    get,
    port(name): TagPort {
      const v = d.find(name)
      if (!v) return { set: () => {}, get: () => undefined }
      const cell = cellOf(v)
      return { set: (x) => write(v, x), get: () => read(v), ...(cell ? { cell: { ...cell, writes: !v.constant } } : {}) }
    },
    varInfo: d.varInfo,
    sharedWatchKeys: d.shared,
    instanceDeclares: d.declares,
    watchPlan: planned,
    scan(dt) {
      for (let i = 0; i < taskCount; i++) scanTask(i, dt)
    },
    scanTask,
    taskRan: (index) => ran[index] ?? true,
    restart: start,
    ...(force
      ? {
          hold(forces: Readonly<Record<string, TagValue>>): ReadonlySet<string> {
            const names = new Set<string>()
            held = []
            for (const [name, value] of Object.entries(forces)) {
              const v = d.find(name)
              if (!v || !v.hold || v.constant) continue
              names.add(name)
              held.push({ v, value })
            }
            untold = held.length > 0 || told.length > 0
            return names
          },
          applyHeld(): void {
            for (const h of held) write(h.v, h.value)
          },
        }
      : {}),
  }
}
