// Thin CompiledProgram adapter over the Rust oip-plc-host Wasm runtime and live Controller.memory.
import { WATCH_KIND, wideValue, type WatchLayout, type WatchRange } from '../core/watchTable'
import type { ArrayPort } from './arrayPorts'
import { blockStats } from './blockStats'
import { FAULT, StFault } from './faults'
import { coerceScalar, coercerFor, configuredInteger, locatedInteger } from './pou'
import { assertInRange, bool, is64, num, strLimit, wrap, wrap64 } from './runtime'
import type { CompilerHost } from './rustCompiler'
import { StError, type BlockState, type CompiledProgram, type NumberCells, type Range, type ScalarType, type SourcePos, type TagPort, type TagValue, type TaskInfo, type TaskRelease, type Value, type VarInfo, type WatchPlan } from './types'

const utf8 = new TextDecoder()
const utf8Enc = new TextEncoder()
const STR_CHUNK = 4096
const unitsToString = String.fromCharCode.apply.bind(String.fromCharCode) as (thisArg: null, units: number[]) => string

function stringifyJson(value: unknown): string {
  // JSON.stringify(-0) emits "0"; preserve negative zero for REAL/LREAL writes and forces.
  const tags: string[] = []
  const text = JSON.stringify(value, (_k, v) => {
    if (Object.is(v, -0)) {
      const tag = `\uE000NEGZERO${tags.length}\uE001`
      tags.push(tag)
      return tag
    }
    return v
  })
  return tags.length ? text.replace(/"\uE000NEGZERO\d+\uE001"/g, '-0') : text
}

const FAULT_CODES = [undefined, FAULT.WATCHDOG, FAULT.ASSERTION, FAULT.SUBSCRIPT, FAULT.SYNC] as const

interface ArenaViews {
  readonly buffer: ArrayBuffer
  readonly I8: Int8Array
  readonly U8: Uint8Array
  readonly I16: Int16Array
  readonly U16: Uint16Array
  readonly I32: Int32Array
  readonly U32: Uint32Array
  readonly F32: Float32Array
  readonly F64: Float64Array
  readonly I64: BigInt64Array
  readonly U64: BigUint64Array
}

function makeViews(buffer: ArrayBuffer): ArenaViews {
  return {
    buffer,
    I8: new Int8Array(buffer),
    U8: new Uint8Array(buffer),
    I16: new Int16Array(buffer),
    U16: new Uint16Array(buffer),
    I32: new Int32Array(buffer),
    U32: new Uint32Array(buffer),
    F32: new Float32Array(buffer),
    F64: new Float64Array(buffer),
    I64: new BigInt64Array(buffer),
    U64: new BigUint64Array(buffer),
  }
}

function readString(v: ArenaViews, addr: number): string {
  const at = addr >> 1
  const n = v.U16[at]!
  if (n === 0) return ''
  if (n <= STR_CHUNK) return unitsToString(null, v.U16.subarray(at + 1, at + 1 + n) as unknown as number[])
  let s = ''
  for (let i = 0; i < n; i += STR_CHUNK) s += unitsToString(null, v.U16.subarray(at + 1 + i, at + 1 + Math.min(n, i + STR_CHUNK)) as unknown as number[])
  return s
}

function writeString(v: ArenaViews, addr: number, cap: number, s: string): void {
  const at = addr >> 1
  const n = Math.min(s.length, cap)
  v.U16[at] = n
  for (let i = 0; i < n; i++) v.U16[at + 1 + i] = s.charCodeAt(i)
}

function readKind(v: ArenaViews, addr: number, kind: number): TagValue {
  switch (kind) {
    case WATCH_KIND.BOOL: return v.U8[addr] !== 0
    case WATCH_KIND.I8: return v.I8[addr]!
    case WATCH_KIND.U8: return v.U8[addr]!
    case WATCH_KIND.I16: return v.I16[addr >> 1]!
    case WATCH_KIND.U16: return v.U16[addr >> 1]!
    case WATCH_KIND.I32: return v.I32[addr >> 2]!
    case WATCH_KIND.U32: return v.U32[addr >> 2]!
    case WATCH_KIND.F32: return v.F32[addr >> 2]!
    case WATCH_KIND.F64: return v.F64[addr >> 3]!
    case WATCH_KIND.I64: return wideValue(v.I64[addr >> 3]!)
    case WATCH_KIND.U64: return wideValue(v.U64[addr >> 3]!)
    default: return readString(v, addr)
  }
}

function storeSlot(v: ArenaViews, scalar: ScalarType, addr: number, cap: number, value: Value): void {
  switch (scalar) {
    case 'LINT': case 'LTIME': case 'LDATE': case 'LTOD': case 'LDT': v.I64[addr >> 3] = value as bigint; return
    case 'ULINT': case 'LWORD': v.U64[addr >> 3] = value as bigint; return
    case 'BOOL': v.U8[addr] = value ? 1 : 0; return
    case 'SINT': v.I8[addr] = value as number; return
    case 'USINT': case 'BYTE': v.U8[addr] = value as number; return
    case 'INT': v.I16[addr >> 1] = value as number; return
    case 'UINT': case 'WORD': v.U16[addr >> 1] = value as number; return
    case 'DINT': v.I32[addr >> 2] = value as number; return
    case 'UDINT': case 'DWORD': v.U32[addr >> 2] = value as number; return
    case 'REAL': v.F32[addr >> 2] = value as number; return
    case 'LREAL': case 'TIME': case 'DATE': case 'TOD': case 'DT': v.F64[addr >> 3] = value as number; return
    default: writeString(v, addr, cap, strLimit(value as string, cap, scalar))
  }
}

function cellView(v: ArenaViews, scalar: ScalarType, addr: number): { cells: NumberCells; index: number } | undefined {
  switch (scalar) {
    case 'BOOL': case 'USINT': case 'BYTE': return { cells: v.U8, index: addr }
    case 'SINT': return { cells: v.I8, index: addr }
    case 'INT': return { cells: v.I16, index: addr >> 1 }
    case 'UINT': case 'WORD': return { cells: v.U16, index: addr >> 1 }
    case 'DINT': return { cells: v.I32, index: addr >> 2 }
    case 'UDINT': case 'DWORD': return { cells: v.U32, index: addr >> 2 }
    case 'REAL': return { cells: v.F32, index: addr >> 2 }
    case 'LREAL': case 'TIME': case 'DATE': case 'TOD': case 'DT': return { cells: v.F64, index: addr >> 3 }
    default: return undefined
  }
}

function decodePlan(bytes: Uint8Array): WatchLayout {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const n = view.getUint32(0, true)
  const addrsOff = 4
  const kindsOff = addrsOff + n * 4
  const keysLenOff = kindsOff + n
  const keysLen = view.getUint32(keysLenOff, true)
  const keysOff = keysLenOff + 4
  const rangesOff = keysOff + keysLen
  const addrs = new Uint32Array(n)
  for (let i = 0; i < n; i++) addrs[i] = view.getUint32(addrsOff + i * 4, true)
  const kinds = bytes.slice(kindsOff, kindsOff + n)
  const keys = n === 0 ? [] : utf8.decode(bytes.subarray(keysOff, rangesOff)).split('\0')
  const layout: WatchLayout = { keys, addrs, kinds }
  if (rangesOff < bytes.length) {
    const ranges = JSON.parse(utf8.decode(bytes.subarray(rangesOff))) as WatchRange[]
    if (ranges.length > 0) layout.ranges = ranges
  }
  return layout
}

function readTable(layout: WatchLayout, views: ArenaViews): Record<string, TagValue> {
  const out: Record<string, TagValue> = {}
  const { keys, addrs, kinds } = layout
  for (let i = 0; i < keys.length; i++) out[keys[i]!] = readKind(views, addrs[i]!, kinds[i]!)
  return out
}

function throwFault(bytes: Uint8Array): never {
  const err = JSON.parse(utf8.decode(bytes)) as {
    cls: 'StError' | 'StFault' | 'Error'
    code?: number
    message: string
    pos?: SourcePos
    length?: number
  }
  if (err.cls === 'StFault' && err.pos && err.code) {
    throw new StFault(FAULT_CODES[err.code] ?? FAULT.WATCHDOG, err.message, err.pos)
  }
  if (err.cls === 'StError' && err.pos) {
    throw new StError(err.message, err.pos, err.length ?? 1)
  }
  const e = new Error(err.message)
  if (err.pos) Object.assign(e, { pos: err.pos })
  throw e
}

interface CompileHeader {
  id: number
  ctrlId: number
  arenaBytes: number
  imageLen: number
  reused: number
  checked: number
  moved: number
  hasConfig: boolean
  tasks: (Omit<TaskInfo, 'priority'> & { priority: number | null })[]
  inputs: string[]
  outputs: string[]
  bindable: string[]
  unwirable?: Record<string, string>
  arrayPorts?: ArrayPort[]
  compactStorage?: true
}

interface PortDescriptor {
  addr: number
  scalar: ScalarType
  kind: number
  cap: number
  size: number
  isEnum: boolean
  writes: boolean
  isConfig: boolean
  bit?: number
  location?: string
  range?: Range & { pos: SourcePos; exactAt?: string }
}

const cleanup = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry<{ dispose: (id: number) => void; id: number }>(({ dispose, id }) => dispose(id))
  : null

function toUnits(text: string): Uint16Array {
  const src = new Uint16Array(text.length)
  for (let i = 0; i < text.length; i++) src[i] = text.charCodeAt(i)
  return src
}

export function createHostedProgram(host: CompilerHost, source: string): CompiledProgram | undefined {
  if (!host.hostCompile || !host.controllerMemory || !host.hostCall || !host.hostScan || !host.hostScanTask || !host.hostApplyHeld || !host.hostTaskRan || !host.hostDispose) {
    return undefined
  }
  const raw = host.hostCompile(toUnits(source))
  if (!raw.length) return undefined
  const header = JSON.parse(utf8.decode(raw)) as CompileHeader
  if (header.reused || header.checked || header.moved) {
    blockStats.reused += header.reused
    blockStats.checked += header.checked
    blockStats.moved += header.moved
  }
  const mem = host.controllerMemory(header.ctrlId)
  if (!mem) throw Error('Missing PLC controller memory')
  const views = makeViews(mem.buffer)
  const id = header.id
  const tasks: TaskInfo[] = header.tasks.map(t => ({ ...t, priority: t.priority ?? Infinity }))

  let watchPlanCache: WatchPlan | null = null
  let memoryLayoutCache: WatchLayout | null = null
  let deepLayoutCache: WatchLayout | null = null
  let memoryTypesCache: Record<string, string> | null = null
  const portCache = new Map<string, TagPort>()
  const varInfoCache = new Map<string, VarInfo | undefined>()

  const getWatchPlan = (): WatchPlan => {
    if (!watchPlanCache) {
      watchPlanCache = { layout: decodePlan(host.hostCall!(id, 1)), memory: views.buffer }
    }
    return watchPlanCache
  }

  const buildPort = (name: string): TagPort => {
    const cached = portCache.get(name)
    if (cached) return cached
    const bytes = host.hostCall!(id, 7, utf8Enc.encode(name))
    let port: TagPort
    if (!bytes.length) {
      port = { set: () => {}, get: () => undefined }
    } else {
      const d = JSON.parse(utf8.decode(bytes)) as PortDescriptor
      const { addr, scalar, kind, cap, size, isEnum, writes, isConfig, bit, location, range } = d
      let set: (value: TagValue) => void
      if (!writes) {
        set = () => {}
      } else if (bit !== undefined) {
        if (is64(scalar)) {
          const mask = 1n << BigInt(bit)
          set = (value) => {
            const held = scalar === 'ULINT' || scalar === 'LWORD' ? views.U64[addr >> 3]! : views.I64[addr >> 3]!
            storeSlot(views, scalar, addr, 0, wrap64(scalar, bool(value) ? held | mask : held & ~mask))
          }
        } else {
          const mask = 2 ** bit
          set = (value) => {
            const cur = readKind(views, addr, kind) as number
            storeSlot(views, scalar, addr, 0, wrap(scalar, bool(value) ? (cur | mask) >>> 0 : (cur & ~mask) >>> 0))
          }
        }
      } else if (isConfig) {
        set = (value) => {
          if (range) value = configuredInteger(range.exactAt!, range, value, range.pos)
          if (location?.[2] === 'L' && scalar !== 'LREAL') locatedInteger(location, scalar, value)
          storeSlot(views, scalar, addr, cap, coerceScalar(scalar, value, cap || undefined))
        }
      } else if (isEnum) {
        set = (value) => storeSlot(views, 'INT', addr, 0, wrap('INT', num(value)))
      } else {
        const coerce = location && is64(scalar) ? (v: Value) => locatedInteger(location, scalar, v) : coercerFor(scalar, cap || undefined)
        set = range ? (value) => {
          const v = coerce(value)
          assertInRange(range, v, range.pos)
          storeSlot(views, scalar, addr, cap, v)
        } : (value) => storeSlot(views, scalar, addr, cap, coerce(value))
      }
      if (bit !== undefined) {
        port = { set, get: () => undefined }
      } else {
        const get = () => readKind(views, addr, kind)
        if (isConfig) {
          port = { set, get }
        } else {
          const where = cellView(views, scalar, addr)
          const imageKind = !isEnum && !range ? kind : undefined
          const inputRange = scalar === 'INT' || scalar === 'LINT' || scalar === 'ULINT' ? range : undefined
          if (!where && writes && (imageKind !== undefined || inputRange) && !location) {
            const storage = { arena: views.U8, offset: addr, size, scalar, ...(cap ? { capacity: cap } : {}) }
            port = { set, get, storage, ...(inputRange && { inputRange }) }
          } else {
            port = { set, get, ...(inputRange && { inputRange }), ...(where && { cell: { ...where, writes, imageKind } }) }
          }
        }
      }
    }
    portCache.set(name, port)
    return port
  }

  const program: CompiledProgram = {
    tasks,
    inputs: header.inputs,
    outputs: header.outputs,
    bindable: header.bindable,
    ...(header.unwirable ? { unwirable: header.unwirable } : {}),
    ...(header.arrayPorts ? { arrayPorts: header.arrayPorts } : {}),
    ...(header.compactStorage ? { compactStorage: true as const } : {}),
    get watch() {
      return readTable(getWatchPlan().layout, views)
    },
    watchPlan: getWatchPlan,
    get memory() {
      memoryLayoutCache ??= decodePlan(host.hostCall!(id, 2))
      return readTable(memoryLayoutCache, views)
    },
    get deepMemory() {
      deepLayoutCache ??= decodePlan(host.hostCall!(id, 3))
      return readTable(deepLayoutCache, views)
    },
    get memoryTypes() {
      memoryTypesCache ??= JSON.parse(utf8.decode(host.hostCall!(id, 4))) as Record<string, string>
      return memoryTypesCache
    },
    declaredTypes() {
      return JSON.parse(utf8.decode(host.hostCall!(id, 5))) as Record<string, string>
    },
    get blockState() {
      return JSON.parse(utf8.decode(host.hostCall!(id, 6))) as Record<string, BlockState>
    },
    ...(header.hasConfig ? {
      taskRan: (index: number) => host.hostTaskRan!(id, index),
      sharedWatchKeys: () => JSON.parse(utf8.decode(host.hostCall!(id, 10))) as string[],
      instanceDeclares: (name: string) => host.hostCall!(id, 11, utf8Enc.encode(name))[0] === 1,
    } : {}),
    setInput(name: string, value: TagValue) {
      buildPort(name).set(value)
    },
    get(name: string) {
      return buildPort(name).get()
    },
    port: buildPort,
    varInfo(name: string) {
      if (varInfoCache.has(name)) return varInfoCache.get(name)
      const bytes = host.hostCall!(id, 8, utf8Enc.encode(name))
      const info = bytes.length ? JSON.parse(utf8.decode(bytes)) as VarInfo : undefined
      varInfoCache.set(name, info)
      return info
    },
    heldPinInfo(name: string) {
      const bytes = host.hostCall!(id, 9, utf8Enc.encode(name))
      return bytes.length ? JSON.parse(utf8.decode(bytes)) as VarInfo : undefined
    },
    poke(name: string, value: TagValue) {
      if (typeof value === 'number' && !Number.isFinite(value)) return false
      return host.hostCall!(id, 12, utf8Enc.encode(stringifyJson({ name, value, text: false })))[0] === 1
    },
    writeOnce(name: string, value: TagValue) {
      if (name.includes('.') && (typeof value !== 'number' || Number.isFinite(value))) {
        if (host.hostCall!(id, 12, utf8Enc.encode(stringifyJson({ name, value, text: true })))[0] === 1) return
      }
      buildPort(name).set(value)
    },
    hold(forces: Readonly<Record<string, TagValue>>) {
      const clean: Record<string, TagValue> = {}
      for (const [k, v] of Object.entries(forces)) {
        if (typeof v !== 'number' || Number.isFinite(v)) clean[k] = v
      }
      const res = host.hostCall!(id, 13, utf8Enc.encode(stringifyJson(clean)))
      if (res.length && res[0] === 0) throw Error(utf8.decode(res.subarray(1)))
      return new Set(res.length ? JSON.parse(utf8.decode(res)) as string[] : [])
    },
    applyHeld() {
      host.hostApplyHeld!(id)
    },
    scan(dt: number) {
      const err = host.hostScan!(id, dt)
      if (err.length) throwFault(err)
    },
    scanTask(index: number, dt: number, release?: TaskRelease) {
      const kind = release === 'periodic' ? 1 : release === 'both' ? 2 : release === 'sample' ? 3 : 0
      const err = host.hostScanTask!(id, index, dt, kind)
      if (err.length) throwFault(err)
    },
    restart(mode?: 'cold' | 'warm') {
      host.hostCall!(id, 14, Uint8Array.of(mode === 'warm' ? 1 : 0))
    },
    stateLayout() {
      const bytes = host.hostCall!(id, 15)
      return bytes.length ? utf8.decode(bytes) : null
    },
    scanClocks() {
      const bytes = host.hostCall!(id, 16)
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const out: number[] = []
      for (let i = 0; i < bytes.byteLength; i += 8) out.push(view.getFloat64(i, true))
      return out
    },
    restoreClocks(values: readonly number[]) {
      const buf = new ArrayBuffer(values.length * 8)
      const view = new DataView(buf)
      for (let i = 0; i < values.length; i++) view.setFloat64(i * 8, values[i]!, true)
      const err = host.hostCall!(id, 17, new Uint8Array(buf))
      if (err.length) throw Error(utf8.decode(err))
    },
    captureArena: () => views.U8.slice(),
    restoreArena(bytes: Uint8Array) {
      if (bytes.length !== views.U8.length) throw new Error('PLC arena size mismatch')
      views.U8.set(bytes)
    },
    captureMotion() {
      const res = host.hostCall!(id, 20)
      return res[0] === 1 ? res.slice(1) : undefined
    },
    restoreMotion(bytes: Uint8Array) {
      if (host.hostCall!(id, 21, bytes)[0] !== 1) throw Error('Invalid PLC motion checkpoint')
    },
    stageBodies(nextSource: string) {
      if (!host.hostStage || !host.hostCommitStage) return undefined
      const token = host.hostStage(id, toUnits(nextSource))
      if (!token) return undefined
      return () => host.hostCommitStage!(id, token)
    },
  }
  cleanup?.register(program, { dispose: host.hostDispose, id })
  return program
}
