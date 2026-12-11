// A program compiled outside the app to a WebAssembly module, as a CompiledProgram. The module conforms to the app's own
// interface, docs/controller-module.md: what it exports, what it may import, and the manifest that says where each of
// its variables is. Nothing here is particular to any compiler or PLC. One that has another interface is adapted to this
// one outside this repository.
//
// The app owns the clock. A module's one time source is an import, and only a scan moves it.
//
// A module is a stranger's code. It reaches nothing but its own memory, the imports listed here and WASI's fixed
// answers (moduleWasi.ts), so what it can do is never return, or ask for memory. The memory and the table are capped
// in the binary before it is compiled (cappedModule). A module that never returns has to be ended from another thread,
// so `moduleProgram` is called only on a worker that can be terminated (sim/plcThread.worker.ts). The page reads the
// manifest alone (`moduleDeclarations`), which runs nothing.

import { wideValue, WATCH_KIND, type WatchLayout, type WatchRange } from '../core/watchTable'
import { sha256HexOfBytes } from '../core/sha256'
import { moduleBytes, moduleKey, type ProjectModule } from '../core/project/projectModule'
import { WATCH_ARRAY_MAX } from './pou'
import { moduleWasi, WASI_MODULE, WasiExit } from './moduleWasi'
import type { CompiledProgram, NumberCells, ScalarType, TagPort, TagValue, TaskInfo, VarInfo, WatchPlan } from './types'

/** One variable of the manifest that this app has a type for. */
interface ModuleVar {
  name: string
  type: string
  /** its address in the module's memory */
  at: number
  /** which bit of the byte, for a BOOL packed with others */
  bit: number | null
  /** which way the program declares it, when it does: otherwise the parts' wiring says */
  dir: 'in' | 'out' | null
  /** the I/O address parts may be wired to it by (`%IX0.0`) */
  address: string | null
  constant: boolean
  /** the characters a STRING or WSTRING holds; 0 for any other type */
  length: number
  /** how a text is stored ({@link TEXT_FORMS}); '' for any other type */
  form: string
  /** what a time counts ({@link TIME_UNITS}); '' for any other type */
  unit: string
  /** the bytes it is stored in: its type's, or 4 for a time or a date the manifest says is 32 bits */
  size: number
  /** its place in the manifest's list, its place in its array, and the bit of it that a name reached: what a force names */
  index: number
  element: number
  wordBit: number
  /** whether the module can hold it through a scan, when it holds any, and whether one bit of it alone */
  hold: boolean
  holdBits: boolean
}

/** One dimension of an array, its elements `stride` bytes apart. */
interface ModuleDim {
  lo: number
  hi: number
  stride: number
}

/** An array too long to list ({@link WATCH_ARRAY_MAX}): its elements are found by name. */
interface ModuleArray {
  /** its first element, under the array's own name */
  base: ModuleVar
  dims: readonly ModuleDim[]
  count: number
}

export interface ControllerManifest {
  /** SHA-256 of the module it describes */
  module: string
  tasks: readonly TaskInfo[]
  vars: readonly ModuleVar[]
  /** the arrays whose elements are not among `vars` */
  arrays: readonly ModuleArray[]
  /** how many variables are left out: arrays past what the app shows of a program ({@link MAX_SHOWN_BYTES}) */
  skipped: number
  /** SHA-256 of what it was compiled from, when the manifest says (docs/live-link.md) */
  source?: string
}

/** A module as the app holds it. Plain data, so it crosses to a worker. */
export interface PlcModule {
  /** what identifies the module and its manifest together */
  hash: string
  wasm: Uint8Array<ArrayBuffer>
  manifest: ControllerManifest
  /** it exports oip_force, so it holds a force through a scan */
  holds?: boolean
}

/** The version of the interface this app runs (docs/controller-module.md). */
export const CONTROLLER_INTERFACE = 1
const PAGE_BYTES = 65536
/** the most memory a module may ask for. Every module runs with this much from its start, and its memory never grows */
export const MAX_MODULE_BYTES = 64 * 1024 * 1024
const MAX_TABLE = 65536

// how a type is stored in the module, its size, and how the watch table's copy stores it
type Store = 'i8' | 'u8' | 'i16' | 'u16' | 'i32' | 'u32' | 'f32' | 'f64' | 'i64' | 'u64' | 'text8' | 'text16'
const TYPES: ReadonlyMap<string, { store: Store; size: number; kind: number; scalar?: ScalarType }> = new Map([
  ['BOOL', { store: 'u8', size: 1, kind: WATCH_KIND.BOOL }],
  ['SINT', { store: 'i8', size: 1, kind: WATCH_KIND.I8 }],
  ['USINT', { store: 'u8', size: 1, kind: WATCH_KIND.U8 }],
  ['BYTE', { store: 'u8', size: 1, kind: WATCH_KIND.U8 }],
  ['INT', { store: 'i16', size: 2, kind: WATCH_KIND.I16 }],
  ['UINT', { store: 'u16', size: 2, kind: WATCH_KIND.U16 }],
  ['WORD', { store: 'u16', size: 2, kind: WATCH_KIND.U16 }],
  ['DINT', { store: 'i32', size: 4, kind: WATCH_KIND.I32 }],
  ['UDINT', { store: 'u32', size: 4, kind: WATCH_KIND.U32 }],
  ['DWORD', { store: 'u32', size: 4, kind: WATCH_KIND.U32 }],
  ['REAL', { store: 'f32', size: 4, kind: WATCH_KIND.F32 }],
  ['LREAL', { store: 'f64', size: 8, kind: WATCH_KIND.F64 }],
  ['LINT', { store: 'i64', size: 8, kind: WATCH_KIND.I64 }],
  ['ULINT', { store: 'u64', size: 8, kind: WATCH_KIND.U64 }],
  ['LWORD', { store: 'u64', size: 8, kind: WATCH_KIND.U64 }],
  // nanoseconds in the module, milliseconds in the app
  ...(['TIME', 'LTIME', 'DATE', 'LDATE', 'TOD', 'LTOD', 'DT', 'LDT'] as const).map((t): [string, { store: Store; size: number; kind: number; scalar?: ScalarType }] => [t, { store: 'i64', size: 8, kind: WATCH_KIND.F64, scalar: (t.length > 2 && t.startsWith('L') ? t.slice(1) : t) as ScalarType }]),
  // a character is text in the app
  ['CHAR', { store: 'u8', size: 1, kind: WATCH_KIND.STRING, scalar: 'STRING' }],
  ['WCHAR', { store: 'u16', size: 2, kind: WATCH_KIND.STRING, scalar: 'WSTRING' }],
  // a 16-bit length, then that many bytes of UTF-8 or UTF-16 units
  ['STRING', { store: 'text8', size: 2, kind: WATCH_KIND.STRING }],
  ['WSTRING', { store: 'text16', size: 2, kind: WATCH_KIND.STRING }],
])
/** A time's milliseconds are what is stored times the first, over the second: one of them is 1, so it rounds once. */
const TIME_UNITS: ReadonlyMap<string, readonly [number, number]> = new Map([['ns', [1, 1e6]], ['us', [1, 1e3]], ['ms', [1, 1]], ['s', [1e3, 1]], ['d', [864e5, 1]]])
export const CONTROLLER_UNITS: readonly string[] = [...TIME_UNITS.keys()]
/** A text: a 16-bit length and then its units, its units up to a zero, or room for its units and a zero and then the length. */
export const TEXT_FORMS: readonly string[] = ['length', 'zero', 'after']
/** what a part can be wired to: a bit, or a number a tag holds exactly */
const isWide = (type: string): boolean => type === 'LINT' || type === 'ULINT' || type === 'LWORD'
const isTime = (type: string): boolean => TYPES.get(type)!.kind === WATCH_KIND.F64 && TYPES.get(type)!.store === 'i64'
const isText = (type: string): boolean => TYPES.get(type)!.kind === WATCH_KIND.STRING
/** an integer or a bit string, whose bits a name can reach */
const isWord = (type: string): boolean => !isTime(type) && !isText(type) && !['BOOL', 'REAL', 'LREAL'].includes(type)
const wirable = (type: string): boolean => !isWide(type) && !isTime(type) && !isText(type)
type Stored = Pick<ModuleVar, 'type' | 'length' | 'form' | 'size'>
const isString = (v: Stored): boolean => v.length > 0
const unitBytes = (v: Stored): number => (v.type === 'WSTRING' ? 2 : 1)
/** where a text's length is, past its units and the zero */
const afterAt = (v: Stored): number => Math.ceil(((v.length + 1) * unitBytes(v)) / 2) * 2
/** the bytes one value takes in the module */
const bytesOf = (v: Stored): number => {
  if (!isString(v)) return v.size
  return v.form === 'zero' ? (v.length + 1) * unitBytes(v) : v.form === 'after' ? afterAt(v) + 2 : 2 + v.length * unitBytes(v)
}
/** what its address is a multiple of */
const alignOf = (v: Stored): number => (isString(v) && v.form === 'zero' ? unitBytes(v) : v.size)
/** and how far apart an array's elements are, so that each is aligned */
const strideOf = (v: Stored): number => Math.ceil(bytesOf(v) / alignOf(v)) * alignOf(v)
/** the UTF-16 units a text is shown with: what the watch copy has room for */
const unitsOf = (v: ModuleVar): number => (v.length > 0 ? v.length : 1)

/** every type a manifest may name */
export const CONTROLLER_TYPES: readonly string[] = [...TYPES.keys()]
const MAX_VARS = 1_000_000
/** the elements of arrays listed in all. Past it an array is found by name, as a long one is */
const MAX_LISTED = 50_000
/** the most the app copies of a module's values at a time. An array past it is left out */
export const MAX_SHOWN_BYTES = 16 * 1024 * 1024
const MAX_TEXT = 32767
const MAX_FOUND = 10_000

/** A module or a manifest this app will not run. */
export class ModuleError extends Error {}

/** The name a module's fault carries, so it reads as the program's and not as the app's. */
export class ModuleFault extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** How many elements `dims` makes, or null when they are no bounds. */
function arrayCount(dims: unknown): number | null {
  if (!Array.isArray(dims) || dims.length === 0 || dims.length > 8) return null
  let n = 1
  for (const d of dims as unknown[]) {
    if (!isRecord(d) || !Number.isSafeInteger(d.lo) || !Number.isSafeInteger(d.hi) || (d.hi as number) < (d.lo as number)) return null
    n *= (d.hi as number) - (d.lo as number) + 1
    if (n > MAX_VARS) return null
  }
  return n
}

/** The bounds with how far apart each one's elements are: what it says, or one after another, the last index the fastest. */
function stridesOf(dims: readonly { lo: number; hi: number; stride?: number }[], element: number): ModuleDim[] {
  const out: ModuleDim[] = []
  let stride = element
  for (let k = dims.length - 1; k >= 0; k--) {
    const { lo, hi } = dims[k]!
    stride = dims[k]!.stride ?? stride
    out.unshift({ lo, hi, stride })
    stride *= hi - lo + 1
  }
  return out
}

/** Every element of an array, in the order it is stored. */
function* elementsOf(a: ModuleArray): Generator<ModuleVar> {
  const index = a.dims.map((d) => d.lo)
  for (let n = 0; n < a.count; n++) {
    yield { ...a.base, name: a.base.name.includes('[]') ? a.base.name.replace('[]', `[${index.join(',')}]`) : `${a.base.name}[${index.join(',')}]`, at: a.dims.reduce((at, d, k) => at + (index[k]! - d.lo) * d.stride, a.base.at), element: n }
    for (let k = index.length - 1; k >= 0 && ++index[k]! > a.dims[k]!.hi; k--) index[k] = a.dims[k]!.lo
  }
}

/** A manifest's JSON, checked and reduced to what the app reads. Throws a ModuleError for one it cannot run. */
export function readControllerManifest(json: unknown): ControllerManifest {
  const bad = (what: string): never => {
    throw new ModuleError(`the manifest ${what}`)
  }
  if (!isRecord(json)) return bad('is not an object')
  if (json.oip !== CONTROLLER_INTERFACE) return bad(`is for interface version ${String(json.oip)}; this app runs version ${CONTROLLER_INTERFACE}`)
  if (typeof json.module !== 'string' || !/^[0-9a-f]{64}$/.test(json.module)) return bad('does not say which module it describes (its SHA-256)')
  if (!Array.isArray(json.tasks) || json.tasks.length === 0 || !Array.isArray(json.variables)) return bad('lists no tasks or variables')
  if (json.variables.length > MAX_VARS) return bad('lists too many variables')
  const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  const tasks = (json.tasks as unknown[]).map((t): TaskInfo => {
    if (!isRecord(t) || typeof t.name !== 'string' || t.name === '') return bad('has a task that cannot be read')
    const kind = t.kind ?? 'periodic'
    if (kind !== 'periodic' && kind !== 'event' && kind !== 'step') return bad(`has a task of a kind the interface does not have (${t.name}, "${String(kind)}")`)
    if (kind === 'event' ? typeof t.trigger !== 'string' : t.trigger !== undefined) return bad(`has a task whose trigger cannot be read (${t.name})`)
    if (kind === 'periodic' && (!whole(t.intervalNs) || t.intervalNs === 0)) return bad(`has a task with no interval (${t.name})`)
    const programs = t.programs ?? []
    if (!Array.isArray(programs) || programs.some((p) => typeof p !== 'string' || p === '' || p.includes('.'))) return bad(`has a task whose programs cannot be read (${t.name})`)
    return {
      name: t.name,
      kind,
      periodSec: kind === 'periodic' ? (t.intervalNs as number) / 1e9 : 0,
      priority: whole(t.priority) ? t.priority : 0,
      programs: programs as string[],
      ...(kind === 'event' ? { trigger: t.trigger as string } : {}),
    }
  })
  const vars: ModuleVar[] = []
  const arrays: ModuleArray[] = []
  let skipped = 0
  let listed = 0
  let shown = 0
  let elements = 0
  const names = new Set<string>()
  // names compare without case, as the engine resolves them, so two that differ by it alone are one name
  const take = (n: string): void => {
    const key = n.toUpperCase()
    if (names.has(key)) bad(`has two variables called ${n}`)
    names.add(key)
  }
  for (const [place, v] of (json.variables as unknown[]).entries()) {
    if (!isRecord(v) || typeof v.name !== 'string' || v.name === '' || typeof v.type !== 'string' || !whole(v.at)) return bad('has a variable that cannot be read')
    if (!TYPES.has(v.type)) return bad(`has a variable of a type the interface does not have (${v.name}, ${v.type})`)
    take(v.name)
    const address = v.address ?? null
    if (address !== null && (typeof address !== 'string' || !/^%[IQM]/.test(address))) return bad(`has an address that cannot be read (${v.name})`)
    if (address !== null) take(address)
    const dir = v.dir ?? null
    if (dir !== null && dir !== 'in' && dir !== 'out') return bad(`has a direction that is not "in" or "out" (${v.name})`)
    const bit = v.bit ?? null
    if (bit !== null && (v.type !== 'BOOL' || !whole(bit) || bit > 7)) return bad(`has a bit that cannot be read (${v.name})`)
    let length = 0
    if (v.type === 'STRING' || v.type === 'WSTRING') {
      if (!whole(v.length) || v.length === 0 || v.length > MAX_TEXT) return bad(`does not say how long a text is, from 1 to ${MAX_TEXT} (${v.name})`)
      length = v.length
    }
    const form = v.form ?? (length > 0 ? 'length' : '')
    if (length > 0 ? !TEXT_FORMS.includes(form as string) : form !== '') return bad(`has a text form that cannot be read (${v.name})`)
    const unit = v.unit ?? (isTime(v.type) ? 'ns' : '')
    if (isTime(v.type) ? !TIME_UNITS.has(unit as string) : unit !== '') return bad(`has a unit that cannot be read (${v.name})`)
    // only a time or a date has a size to choose: 64 bits, or 32 as many compilers keep a TIME
    const size = v.size ?? TYPES.get(v.type)!.size
    if (v.size !== undefined && (!isTime(v.type) || (size !== 4 && size !== 8))) return bad(`has a size that cannot be read (${v.name})`)
    if (v.hold !== undefined && typeof v.hold !== 'boolean' && v.hold !== 'whole') return bad(`has a hold that cannot be read (${v.name})`)
    const one: ModuleVar = { name: v.name, type: v.type, at: v.at, bit, dir, address, constant: v.constant === true, length, form: form as string, unit: unit as string, size: size as number, index: place, element: 0, wordBit: -1, hold: v.hold !== false, holdBits: v.hold !== 'whole' }
    // where an index goes in an array's name, when not after it: a field of an array of structures
    const inside = v.name.split('[]').length - 1
    if (inside > (v.dims === undefined ? 0 : 1)) return bad(`has a name that cannot be read (${v.name})`)
    if (v.dims === undefined) {
      vars.push(one)
      continue
    }
    const count = arrayCount(v.dims)
    if (count === null) return bad(`has an array whose bounds cannot be read (${v.name})`)
    const apart = (v.dims as { stride?: unknown }[]).map((d) => d.stride).filter((s) => s !== undefined)
    if (apart.some((s) => !whole(s) || s === 0 || s > MAX_MODULE_BYTES || s % alignOf(one) !== 0)) return bad(`has elements whose distance cannot be (${v.name})`)
    if (bit !== null || address !== null) return bad(`gives an array a bit or an address (${v.name})`)
    elements += count
    if (elements > MAX_VARS) return bad('lists too many variables')
    const bytes = count * (isText(one.type) ? 2 + 2 * unitsOf(one) : TYPES.get(one.type)!.size)
    // (one found by name is found by what stands before its index)
    if (shown + bytes > MAX_SHOWN_BYTES || (inside > 0 && listed + count > MAX_LISTED)) {
      skipped++
      continue
    }
    shown += bytes
    const array: ModuleArray = { base: one, dims: stridesOf(v.dims as { lo: number; hi: number; stride?: number }[], strideOf(one)), count }
    if (inside === 0 && (count > WATCH_ARRAY_MAX || listed + count > MAX_LISTED)) {
      arrays.push(array)
      continue
    }
    listed += count
    for (const e of elementsOf(array)) {
      take(e.name)
      vars.push(e)
    }
  }
  for (const t of tasks) {
    if (t.trigger === undefined) continue
    const want = t.trigger.toUpperCase()
    if (!vars.some((v) => v.type === 'BOOL' && (v.name.toUpperCase() === want || v.address?.toUpperCase() === want))) return bad(`has a task whose trigger is no BOOL it lists (${t.name}, ${t.trigger})`)
  }
  const made = isRecord(json.source) ? json.source.sha256 : undefined
  const source = typeof made === 'string' && /^[0-9a-f]{64}$/.test(made) ? made : undefined
  return { module: json.module, tasks, vars, arrays, skipped, ...(source !== undefined ? { source } : {}) }
}

/**
 * The module's bytes with its memory set to start at {@link MAX_MODULE_BYTES} and its table at what it asks for, and
 * neither able to grow. WebAssembly gives a host no other way to cap a memory the module makes itself. A memory that
 * never grows keeps every view of it valid, the ports' cells too. It starts at the cap because a runtime with a heap
 * (Go's) takes what it starts with before it asks to grow. Refused: more than the caps, a shared or a 64-bit memory,
 * and any type but a plain function's (a garbage-collected type would be memory outside the cap).
 * `declared.bytes` is set to the memory the module itself asks to start with: the manifest's variables must be in it.
 */
export function cappedModule(bytes: Uint8Array, declared?: { bytes: number }): Uint8Array<ArrayBuffer> {
  const bad = (what: string): never => {
    throw new ModuleError(`the module ${what}`)
  }
  let at = 0
  const byte = (): number => (at < bytes.length ? bytes[at++]! : bad('ends early'))
  const u32 = (): number => {
    let v = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const b = byte()
      v += (b & 127) * 2 ** shift
      if (b < 128) return v <= 0xffffffff ? v : bad('holds a number that is too large')
    }
    return bad('holds a number that is too long')
  }
  const leb = (n: number): number[] => {
    const out: number[] = []
    do {
      const low = n % 128
      n = Math.floor(n / 128)
      out.push(n > 0 ? low + 128 : low)
    } while (n > 0)
    return out
  }
  const valueType = (): void => {
    const t = byte()
    // i32 i64 f32 f64 v128, funcref, externref
    if (!(t >= 0x7b && t <= 0x7f) && t !== 0x70 && t !== 0x6f) bad('uses a type this app does not run')
  }
  if (bytes.length < 8 || [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].some((b, i) => bytes[i] !== b)) bad('is not WebAssembly version 1')
  const parts: Uint8Array[] = [bytes.slice(0, 8)]
  at = 8
  while (at < bytes.length) {
    const from = at
    const id = byte()
    const size = u32()
    const start = at
    const end = start + size
    if (end > bytes.length) bad('ends early')
    if (id === 1) {
      for (let n = u32(); n > 0; n--) {
        if (byte() !== 0x60) bad('uses a type this app does not run')
        for (let k = 0; k < 2; k++) for (let c = u32(); c > 0; c--) valueType()
      }
    }
    if (id === 4 || id === 5) {
      const count = u32()
      const body = leb(count)
      let total = 0
      for (let i = 0; i < count; i++) {
        if (id === 4) {
          if (byte() !== 0x70) bad('has a table this app does not run')
          body.push(0x70)
        }
        const flags = byte()
        if (flags > 1) bad(id === 5 ? 'has a shared or 64-bit memory' : 'has a table this app does not run')
        const min = u32()
        if (flags === 1) u32()
        total += min
        const start = id === 5 ? MAX_MODULE_BYTES / PAGE_BYTES : min
        body.push(1, ...leb(start), ...leb(start))
      }
      if (id === 5 && total * PAGE_BYTES > MAX_MODULE_BYTES) bad(`asks for ${Math.ceil((total * PAGE_BYTES) / 1048576)} MB of memory; the most is ${MAX_MODULE_BYTES / 1048576} MB`)
      if (id === 5 && declared) declared.bytes = total * PAGE_BYTES
      if (id === 4 && total > MAX_TABLE) bad('asks for too large a table')
      if (at !== end) bad('has a section of the wrong length')
      parts.push(Uint8Array.from([id, ...leb(body.length), ...body]))
    } else parts.push(bytes.slice(from, end))
    at = end
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let n = 0
  for (const p of parts) {
    out.set(p, n)
    n += p.length
  }
  return out
}

/** A project's module, read: its manifest checked and its binary's limits set. Throws a ModuleError for one this app
 *  will not run. Compiles and runs none of it. */
export function moduleOf(m: ProjectModule): PlcModule {
  const wasm = moduleBytes(m)
  const manifest = readControllerManifest(m.manifest)
  if (manifest.module !== sha256HexOfBytes(wasm)) throw new ModuleError('the manifest is of another module')
  cappedModule(wasm)
  return { hash: moduleKey(m), wasm, manifest, holds: exportsFunction(wasm, 'oip_force') }
}

/** Whether a module exports a function called `name`. Read off its bytes, which {@link cappedModule} has walked. */
function exportsFunction(bytes: Uint8Array, name: string): boolean {
  let at = 8
  const u32 = (): number => {
    let v = 0
    for (let shift = 0; ; shift += 7) {
      const b = bytes[at++] ?? 0
      v += (b & 127) * 2 ** shift
      if (b < 128 || shift > 28) return v
    }
  }
  while (at < bytes.length) {
    const id = bytes[at++]
    const size = u32()
    const end = at + size
    if (id === 7) {
      for (let n = u32(); n > 0 && at < end; n--) {
        const length = u32()
        const is = length === name.length && [...name].every((c, i) => bytes[at + i] === c.charCodeAt(0))
        at += length
        const kind = bytes[at++]
        u32()
        if (is) return kind === 0
      }
    }
    at = end
  }
  return false
}

/** Whether a force on `name` is held through the module's scans. One that is not is written before and after each, so
 *  what the program works out in between may be from another value. True of a name the module does not have. */
export function moduleHolds(plc: PlcModule, name: string): boolean {
  let d = declared.get(plc.manifest)
  if (!d) declared.set(plc.manifest, (d = declarations(plc.manifest)))
  // (the link also takes a sole instance's variable by its bare name)
  const instances = plc.manifest.tasks.flatMap((t) => t.programs)
  const v = d.find(name) ?? (instances.length === 1 ? d.find(`${instances[0]!}.${name}`) : undefined)
  return v === undefined || (plc.holds === true && v.hold)
}
const declared = new WeakMap<ControllerManifest, ReturnType<typeof declarations>>()

const round = (x: number): number => (x < 0 ? -Math.floor(-x + 0.5) : Math.floor(x + 0.5))
const MATH: Readonly<Record<string, (...a: number[]) => number>> = {
  sin: (x) => Math.sin(x!), cos: (x) => Math.cos(x!), tan: (x) => Math.tan(x!),
  asin: (x) => Math.asin(x!), acos: (x) => Math.acos(x!), atan: (x) => Math.atan(x!), atan2: (y, x) => Math.atan2(y!, x!),
  exp: (x) => Math.exp(x!), log: (x) => Math.log(x!), log10: (x) => Math.log10(x!), pow: (x, y) => Math.pow(x!, y!),
  fmod: (x, y) => x! % y!, round: (x) => round(x!),
}

/** The names a module declares, which way they go, and what each is. */
function declarations(manifest: ControllerManifest) {
  const vars = new Map<string, ModuleVar>()
  // a variable answers to its name and to its I/O address, in any case
  const folded = new Map<string, ModuleVar>()
  for (const v of manifest.vars) {
    vars.set(v.name, v)
    folded.set(v.name.toUpperCase(), v)
    if (v.address !== null) folded.set(v.address.toUpperCase(), v)
  }
  const arrays = new Map(manifest.arrays.map((a) => [a.base.name.toUpperCase(), a]))
  const element = (name: string): ModuleVar | undefined => {
    if (arrays.size === 0 || !name.endsWith(']')) return undefined
    const open = name.lastIndexOf('[')
    const a = open > 0 ? arrays.get(name.slice(0, open).toUpperCase()) : undefined
    const index = a && name.slice(open + 1, -1).split(',')
    if (!a || !index || index.length !== a.dims.length) return undefined
    let at = a.base.at
    let nth = 0
    for (let k = 0; k < index.length; k++) {
      const d = a.dims[k]!
      const n = /^-?[0-9]+$/.test(index[k]!) ? Number(index[k]) : NaN
      if (!(n >= d.lo && n <= d.hi)) return undefined
      at += (n - d.lo) * d.stride
      nth = nth * (d.hi - d.lo + 1) + (n - d.lo)
    }
    return { ...a.base, name: `${a.base.name}[${index.map(Number).join(',')}]`, at, element: nth }
  }
  // One bit of a word (`L1.Status.3`), as a BOOL that is a bit of one of its bytes. Memory is little-endian.
  const bitOf = (name: string): ModuleVar | undefined => {
    const m = /^([^%].*)\.([0-9]{1,2})$/.exec(name)
    const word = m ? (vars.get(m[1]!) ?? folded.get(m[1]!.toUpperCase()) ?? element(m[1]!)) : undefined
    const n = Number(m?.[2])
    if (!word || !isWord(word.type) || n >= word.size * 8) return undefined
    return { ...word, name, type: 'BOOL', at: word.at + (n >> 3), bit: n & 7, dir: null, address: null, wordBit: n, hold: word.hold && word.holdBits }
  }
  // A force or a write finds its element again on every scan, so what was found is kept, up to a number of them.
  const found = new Map<string, ModuleVar>()
  const kept = (name: string): ModuleVar | undefined => {
    const v = folded.get(name.toUpperCase()) ?? element(name) ?? bitOf(name)
    if (v) {
      if (found.size >= MAX_FOUND) found.clear()
      found.set(name, v)
    }
    return v
  }
  const find = (name: string): ModuleVar | undefined => vars.get(name) ?? found.get(name) ?? kept(name)
  // which program instance a name is under, for the names the link works out without listing every value
  const instances = manifest.tasks.flatMap((t) => t.programs.map((p) => `${p.toUpperCase()}.`))
  const shared = (): string[] => [...vars.keys()].filter((n) => !instances.some((p) => n.toUpperCase().startsWith(p)))
  let roots: Set<string> | null = null
  const rootOf = (name: string): string => /^[^.]*\.[^.[]*/.exec(name)?.[0].toUpperCase() ?? ''
  const declares = (name: string): boolean => (roots ??= new Set([...vars.keys(), ...manifest.arrays.map((a) => a.base.name)].map(rootOf))).has(rootOf(name))
  let types: Record<string, string> | null = null
  // a program instance's own variable (`L1.Eye`) or a global, and not a block's member (`L1.T1.Q`)
  const own = (v: ModuleVar): boolean => {
    const dots = v.name.split('.').length - 1
    return dots === 0 || (dots === 1 && manifest.tasks.some((t) => t.programs.some((p) => v.name.startsWith(p + '.'))))
  }
  const free = (v: ModuleVar): boolean => !v.constant && wirable(v.type)
  const way = (dir: 'in' | 'out', area: string): string[] =>
    manifest.vars.flatMap((v) => (!free(v) ? [] : [...(v.address?.startsWith(area) ? [v.address] : []), ...(v.dir === dir ? [v.name] : [])]))
  const varInfo = (name: string): VarInfo | undefined => {
    const v = find(name)
    // (a word's bit is no variable: what publishes the variables lists the word)
    return v && (v.bit === null || vars.has(v.name)) ? { type: scalarOf(v.type), constant: v.constant } : undefined
  }
  return {
    vars,
    find,
    varInfo,
    shared,
    declares,
    // one with no direction takes the one the parts' wiring gives it. An addressed one is reached by its address
    bindable: manifest.vars.filter((v) => own(v) && v.dir === null && v.address === null && free(v)).map((v) => v.name),
    inputs: way('in', '%I'),
    outputs: way('out', '%Q'),
    unwirable: Object.fromEntries(manifest.vars.filter((v) => own(v) && isWide(v.type)).map((v) => [v.name, v.type])),
    // every value, the long arrays' too, so it is made when it is asked for
    memoryTypes: (): Record<string, string> => (types ??= Object.fromEntries([...manifest.vars, ...manifest.arrays.flatMap((a) => [...elementsOf(a)])].map((v) => [v.name, scalarOf(v.type)]))),
  }
}

/** the app's own name of a type: an LDT is shown as a DT is */
const scalarOf = (type: string): ScalarType => TYPES.get(type)!.scalar ?? (type as ScalarType)

const noScan = (): never => {
  throw new ModuleError('a module does not run here')
}

/** What a module declares, as a program that is never scanned: every value is at zero. Runs none of the module. */
export function moduleDeclarations(manifest: ControllerManifest): CompiledProgram {
  const d = declarations(manifest)
  const zero = (v: ModuleVar): TagValue => (v.type === 'BOOL' ? false : isText(v.type) ? '' : 0)
  const table = Object.freeze(Object.fromEntries([...d.vars.values()].map((v) => [v.name, zero(v)])))
  const get = (name: string): TagValue | undefined => {
    const v = d.find(name)
    return v && zero(v)
  }
  return {
    tasks: manifest.tasks,
    inputs: d.inputs,
    outputs: d.outputs,
    bindable: d.bindable,
    unwirable: d.unwirable,
    watch: table,
    memory: table,
    deepMemory: table,
    get memoryTypes() {
      return d.memoryTypes()
    },
    setInput: () => {},
    get,
    port: (name) => ({ set: () => {}, get: () => get(name) }),
    varInfo: d.varInfo,
    sharedWatchKeys: d.shared,
    instanceDeclares: d.declares,
    scan: noScan,
    scanTask: noScan,
  }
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
  const text = (at: number, length: number): string => decoder.decode(m.u8.slice(at >>> 0, (at >>> 0) + Math.min(length >>> 0, 1000)))
  const FAULTS: Readonly<Record<number, string>> = { 1: 'division by zero', 2: 'array index out of bounds' }
  const provided: Record<string, (...a: number[]) => unknown> = {
    now_ns: () => now,
    print: () => {},
    fault: (code, at, length) => {
      throw new ModuleFault([FAULTS[code!] ?? `fault ${String(code)}`, text(at!, length!)].filter((s) => s !== '').join(' at '))
    },
  }
  for (const [n, f] of Object.entries(MATH)) {
    provided[n] = f
    provided[n + 'f'] = (...a) => Math.fround(f(...a))
  }
  const wasi = moduleWasi({ memory: () => m.dv, now: () => now })
  const oip: Record<string, (...a: number[]) => unknown> = {}
  const system: Record<string, (...a: (number | bigint)[]) => unknown> = {}
  for (const i of WebAssembly.Module.imports(compiled)) {
    if (i.module === WASI_MODULE && i.kind === 'function') system[i.name] = wasi.provide(i.name)
    else if (i.module !== 'oip' || i.kind !== 'function' || !Object.hasOwn(provided, i.name)) throw new ModuleError(`the module imports ${i.module}.${i.name}, which this app does not provide`)
    else oip[i.name] = provided[i.name]!
  }
  const importObject: WebAssembly.Imports = Object.keys(system).length > 0 ? { oip, [WASI_MODULE]: system } : { oip }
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
  /** What a module's code threw, as its fault, with the first line it wrote while it ran. */
  const faultOf = (e: unknown): Error => {
    if (e instanceof ModuleFault) return e
    const said = wasi.said()
    const what = e instanceof WasiExit ? e.message : `the program stopped: ${e instanceof Error ? e.message : String(e)}`
    return new ModuleFault(said === '' ? what : `${what} (${said})`)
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
    const addrsOut = new Uint32Array(list.length)
    const kinds = new Uint8Array(list.length)
    let top = 0
    // what one value takes in the copy: a text is a length and its UTF-16 units there, whatever the module keeps
    const room = (v: ModuleVar): number => (isText(v.type) ? 2 + 2 * unitsOf(v) : TYPES.get(v.type)!.size)
    const align = (v: ModuleVar): number => (isText(v.type) ? 2 : TYPES.get(v.type)!.size)
    list.forEach((v, i) => {
      top = Math.ceil(top / align(v)) * align(v)
      addrsOut[i] = top
      kinds[i] = TYPES.get(v.type)!.kind
      top += room(v)
    })
    const ranges: WatchRange[] = plc.manifest.arrays.map((a) => {
      top = Math.ceil(top / 8) * 8
      const addr = top
      top += a.count * room(a.base)
      return { key: a.base.name, addr, shape: { dims: stridesOf(a.dims.map(({ lo, hi }) => ({ lo, hi })), room(a.base)), elem: { kind: TYPES.get(a.base.type)!.kind } } }
    })
    const copy = viewsOf(new ArrayBuffer(Math.max(8, Math.ceil(top / 8) * 8)))
    const layout: WatchLayout = { keys: list.map((v) => v.name), addrs: addrsOut, kinds, ...(ranges.length > 0 ? { ranges } : {}) }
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
          return
        }
      }
      const s = textOf(v, from)
      const n = Math.min(s.length, unitsOf(v))
      copy.u16[to >>> 1] = n
      for (let k = 0; k < n; k++) copy.u16[(to >>> 1) + 1 + k] = s.charCodeAt(k)
    }
    // Values that follow one another in the module and in the copy are copied together: one at a time, 50,000 elements
    // take 2 ms, ten times a second.
    interface Run {
      how: 'bytes' | 'time' | 'text' | 'bit'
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
      const how = v.bit !== null ? 'bit' : isTime(v.type) ? 'time' : isText(v.type) ? 'text' : 'bytes'
      const last = runs[runs.length - 1]
      const size = room(v)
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
        add({ ...a.base, at }, r.addr + n * room(a.base), row, last.stride)
      }
    })
    const refresh = (): void => {
      for (const { how, v, from, to, count, stride, room: size } of runs) {
        if (how === 'bytes' && stride === size) copy.u8.set(m.u8.subarray(from, from + count * stride), to)
        else if (how === 'bytes') for (let k = 0; k < count; k++) for (let b = 0; b < size; b++) copy.u8[to + k * size + b] = m.u8[from + k * stride + b]!
        else if (how === 'bit') copy.u8[to] = (m.u8[from]! >> v.bit!) & 1
        else if (how === 'text') for (let k = 0; k < count; k++) putCopy(v, from + k * stride, to + k * size)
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
