// External controller module manifest validation, Wasm capping and zero-value declarations.
// Kept separate from moduleProgram.ts so editor/page code never loads the worker-only WASI runtime.

import { WATCH_KIND, type WatchLayout, type WatchRange } from '../core/watchTable'
import { sha256HexOfBytes } from '../core/sha256'
import { moduleBytes, moduleKey, type ProjectModule } from '../core/project/projectModule'
import { WATCH_ARRAY_MAX } from './pou'
import type { CompiledProgram, ScalarType, TagValue, TaskInfo, VarInfo, WatchPlan } from './types'

/** One variable of the manifest that this app has a type for. */
export interface ModuleVar {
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
export interface ModuleDim {
  lo: number
  hi: number
  stride: number
}

/** An array too long to list ({@link WATCH_ARRAY_MAX}): its elements are found by name. */
export interface ModuleArray {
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
  /** the manifest as it was given, which the Rust world reads itself */
  given: Record<string, unknown>
  /** it exports oip_force, so it holds a force through a scan */
  holds?: boolean
}

/** The version of the interface this app runs (docs/controller-module.md). */
export const CONTROLLER_INTERFACE = 1
const PAGE_BYTES = 65536
/** the most memory a module may ask for. Every module runs with this much from its start, and its memory never grows */
export const MAX_MODULE_BYTES = 64 * 1024 * 1024
const MAX_TABLE = 65536

export type Store = 'i8' | 'u8' | 'i16' | 'u16' | 'i32' | 'u32' | 'f32' | 'f64' | 'i64' | 'u64' | 'text8' | 'text16'
export const TYPES: ReadonlyMap<string, { store: Store; size: number; kind: number; scalar?: ScalarType }> = new Map([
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
  ...(['TIME', 'LTIME', 'DATE', 'LDATE', 'TOD', 'LTOD', 'DT', 'LDT'] as const).map((t): [string, { store: Store; size: number; kind: number; scalar?: ScalarType }] => [t, { store: 'i64', size: 8, kind: WATCH_KIND.F64, scalar: (t.length > 2 && t.startsWith('L') ? t.slice(1) : t) as ScalarType }]),
  ['CHAR', { store: 'u8', size: 1, kind: WATCH_KIND.STRING, scalar: 'STRING' }],
  ['WCHAR', { store: 'u16', size: 2, kind: WATCH_KIND.STRING, scalar: 'WSTRING' }],
  ['STRING', { store: 'text8', size: 2, kind: WATCH_KIND.STRING }],
  ['WSTRING', { store: 'text16', size: 2, kind: WATCH_KIND.STRING }],
])
export const TIME_UNITS: ReadonlyMap<string, readonly [number, number]> = new Map([['ns', [1, 1e6]], ['us', [1, 1e3]], ['ms', [1, 1]], ['s', [1e3, 1]], ['d', [864e5, 1]]])
export const CONTROLLER_UNITS: readonly string[] = [...TIME_UNITS.keys()]
export const TEXT_FORMS: readonly string[] = ['length', 'zero', 'after']
export const isWide = (type: string): boolean => type === 'LINT' || type === 'ULINT' || type === 'LWORD'
export const isTime = (type: string): boolean => TYPES.get(type)!.kind === WATCH_KIND.F64 && TYPES.get(type)!.store === 'i64'
export const isText = (type: string): boolean => TYPES.get(type)!.kind === WATCH_KIND.STRING
const isWord = (type: string): boolean => !isTime(type) && !isText(type) && !['BOOL', 'REAL', 'LREAL'].includes(type)
const wirable = (type: string): boolean => !isWide(type) && !isTime(type) && !isText(type)
type Stored = Pick<ModuleVar, 'type' | 'length' | 'form' | 'size'>
export const isString = (v: Stored): boolean => v.length > 0
export const unitBytes = (v: Stored): number => (v.type === 'WSTRING' ? 2 : 1)
export const afterAt = (v: Stored): number => Math.ceil(((v.length + 1) * unitBytes(v)) / 2) * 2
export const bytesOf = (v: Stored): number => {
  if (!isString(v)) return v.size
  return v.form === 'zero' ? (v.length + 1) * unitBytes(v) : v.form === 'after' ? afterAt(v) + 2 : 2 + v.length * unitBytes(v)
}
export const alignOf = (v: Stored): number => (isString(v) && v.form === 'zero' ? unitBytes(v) : v.size)
export const strideOf = (v: Stored): number => Math.ceil(bytesOf(v) / alignOf(v)) * alignOf(v)
export const unitsOf = (v: ModuleVar): number => (v.length > 0 ? v.length : 1)

export const CONTROLLER_TYPES: readonly string[] = [...TYPES.keys()]
const MAX_VARS = 1_000_000
const MAX_LISTED = 50_000
export const MAX_SHOWN_BYTES = 16 * 1024 * 1024
const MAX_TEXT = 32767
const MAX_FOUND = 10_000

/** A module or a manifest this app will not run. */
export class ModuleError extends Error {}

/** The name a module's fault carries, so it reads as the program's and not as the app's. */
export class ModuleFault extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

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

export function stridesOf(dims: readonly { lo: number; hi: number; stride?: number }[], element: number): ModuleDim[] {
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

export function* elementsOf(a: ModuleArray): Generator<ModuleVar> {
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
    const size = v.size ?? TYPES.get(v.type)!.size
    if (v.size !== undefined && (!isTime(v.type) || (size !== 4 && size !== 8))) return bad(`has a size that cannot be read (${v.name})`)
    if (v.hold !== undefined && typeof v.hold !== 'boolean' && v.hold !== 'whole') return bad(`has a hold that cannot be read (${v.name})`)
    const one: ModuleVar = { name: v.name, type: v.type, at: v.at, bit, dir, address, constant: v.constant === true, length, form: form as string, unit: unit as string, size: size as number, index: place, element: 0, wordBit: -1, hold: v.hold !== false, holdBits: v.hold !== 'whole' }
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

/** Rewrite memory and table sections to fixed capped limits before compilation. */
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
        const startPages = id === 5 ? MAX_MODULE_BYTES / PAGE_BYTES : min
        body.push(1, ...leb(startPages), ...leb(startPages))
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

/** Check manifest and binary limits without compiling or running the module. */
export function moduleOf(m: ProjectModule): PlcModule {
  const wasm = moduleBytes(m)
  const manifest = readControllerManifest(m.manifest)
  if (manifest.module !== sha256HexOfBytes(wasm)) throw new ModuleError('the manifest is of another module')
  cappedModule(wasm)
  return { hash: moduleKey(m), wasm, manifest, given: m.manifest, holds: exportsFunction(wasm, 'oip_force') }
}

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

export function moduleHolds(plc: PlcModule, name: string): boolean {
  let d = declared.get(plc.manifest)
  if (!d) declared.set(plc.manifest, (d = declarations(plc.manifest)))
  const instances = plc.manifest.tasks.flatMap((t) => t.programs)
  const v = d.find(name) ?? (instances.length === 1 ? d.find(`${instances[0]!}.${name}`) : undefined)
  return v === undefined || (plc.holds === true && v.hold)
}
const declared = new WeakMap<ControllerManifest, ReturnType<typeof declarations>>()

/** The names a module declares, which way they go, and what each is. */
export function declarations(manifest: ControllerManifest) {
  const vars = new Map<string, ModuleVar>()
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
  const bitOf = (name: string): ModuleVar | undefined => {
    const m = /^([^%].*)\.([0-9]{1,2})$/.exec(name)
    const word = m ? (vars.get(m[1]!) ?? folded.get(m[1]!.toUpperCase()) ?? element(m[1]!)) : undefined
    const n = Number(m?.[2])
    if (!word || !isWord(word.type) || n >= word.size * 8) return undefined
    return { ...word, name, type: 'BOOL', at: word.at + (n >> 3), bit: n & 7, dir: null, address: null, wordBit: n, hold: word.hold && word.holdBits }
  }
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
  const instances = manifest.tasks.flatMap((t) => t.programs.map((p) => `${p.toUpperCase()}.`))
  const shared = (): string[] => [...vars.keys()].filter((n) => !instances.some((p) => n.toUpperCase().startsWith(p)))
  let roots: Set<string> | null = null
  const rootOf = (name: string): string => /^[^.]*\.[^.[]*/.exec(name)?.[0].toUpperCase() ?? ''
  const declares = (name: string): boolean => (roots ??= new Set([...vars.keys(), ...manifest.arrays.map((a) => a.base.name)].map(rootOf))).has(rootOf(name))
  let types: Record<string, string> | null = null
  const own = (v: ModuleVar): boolean => {
    const dots = v.name.split('.').length - 1
    return dots === 0 || (dots === 1 && manifest.tasks.some((t) => t.programs.some((p) => v.name.startsWith(p + '.'))))
  }
  const free = (v: ModuleVar): boolean => !v.constant && wirable(v.type)
  const way = (dir: 'in' | 'out', area: string): string[] =>
    manifest.vars.flatMap((v) => (!free(v) ? [] : [...(v.address?.startsWith(area) ? [v.address] : []), ...(v.dir === dir ? [v.name] : [])]))
  const varInfo = (name: string): VarInfo | undefined => {
    const v = find(name)
    return v && (v.bit === null || vars.has(v.name)) ? { type: scalarOf(v.type), constant: v.constant } : undefined
  }
  return {
    vars,
    find,
    varInfo,
    shared,
    declares,
    bindable: manifest.vars.filter((v) => own(v) && v.dir === null && v.address === null && free(v)).map((v) => v.name),
    inputs: way('in', '%I'),
    outputs: way('out', '%Q'),
    unwirable: Object.fromEntries(manifest.vars.filter((v) => own(v) && isWide(v.type)).map((v) => [v.name, v.type])),
    memoryTypes: (): Record<string, string> => (types ??= Object.fromEntries([...manifest.vars, ...manifest.arrays.flatMap((a) => [...elementsOf(a)])].map((v) => [v.name, scalarOf(v.type)]))),
  }
}

export const scalarOf = (type: string): ScalarType => TYPES.get(type)!.scalar ?? (type as ScalarType)

const noScan = (): never => {
  throw new ModuleError('a module does not run here')
}

/** The Rust world keeps a program's values in whole pages. */
const PAGE = 65536

/** What one value takes. A text is a length and its UTF-16 units, whatever the module keeps. */
export const roomOf = (v: ModuleVar): number => (isText(v.type) ? 2 + 2 * unitsOf(v) : TYPES.get(v.type)!.size)

/** Where the app's own copy of a module's variables has each of them. The script worker's host and the Rust world
 *  (engine/world/src/plc/module.rs) lay it out alike. */
export function moduleLayout(vars: readonly ModuleVar[], arrays: ControllerManifest['arrays']): { layout: WatchLayout; size: number } {
  const addrs = new Uint32Array(vars.length)
  const kinds = new Uint8Array(vars.length)
  let top = 0
  vars.forEach((v, i) => {
    const align = isText(v.type) ? 2 : TYPES.get(v.type)!.size
    top = Math.ceil(top / align) * align
    addrs[i] = top
    kinds[i] = TYPES.get(v.type)!.kind
    top += roomOf(v)
  })
  const ranges: WatchRange[] = arrays.map((a) => {
    top = Math.ceil(top / 8) * 8
    const addr = top
    top += a.count * roomOf(a.base)
    return { key: a.base.name, addr, shape: { dims: stridesOf(a.dims.map(({ lo, hi }) => ({ lo, hi })), roomOf(a.base)), elem: { kind: TYPES.get(a.base.type)!.kind } } }
  })
  return { layout: { keys: vars.map((v) => v.name), addrs, kinds, ...(ranges.length > 0 ? { ranges } : {}) }, size: Math.max(1, Math.ceil(top / PAGE)) * PAGE }
}

/** What a module declares, as a program that is never scanned: every value is at zero. Runs none of the module. */
export function moduleDeclarations(manifest: ControllerManifest): CompiledProgram {
  const d = declarations(manifest)
  const zero = (v: ModuleVar): TagValue => (v.type === 'BOOL' ? false : isText(v.type) ? '' : 0)
  let plan: WatchPlan | null = null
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
    storedByWorld: true,
    watchPlan: () => {
      if (!plan) {
        const { layout, size } = moduleLayout([...d.vars.values()], manifest.arrays)
        plan = { layout, memory: new ArrayBuffer(size) }
      }
      return plan
    },
  }
}
