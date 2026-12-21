// What the sim worker and the controller's own worker share (plcThread.ts, plcThread.worker.ts): a few shared
// buffers, written by one side and read by the other, with one flag to ask and one to answer. Nothing crosses by
// message once a run has started, because the sim worker asks from inside a step, where it cannot take a message.
//
// A tag table crosses as numbers: each name is sent once and has a slot from then on. Not as JSON, which has no NaN,
// no infinity and no negative zero, and a tag may hold any of them. A tag that holds text (a scanner's label for a
// STRING variable) has its UTF-16 units in the table's text area, written afresh with each table.

import type { SignalReader } from '../core/signalImage'
import { markKeySet } from '../core/watchKeys'
import { signalNames } from './signalNames'
import type { TagValue } from '../plc'
import type { TraceResult } from './scanTrace'
import type { ScanDelta } from '../core/live/scanHistory'

/** The control words (Int32Array over `ctl`). */
export const Ctl = {
  /** what is asked ({@link Ask}); the controller's worker sleeps on this word */
  Ask: 0,
  /** 1 once the ask is answered; the sim worker sleeps on this word */
  Done: 1,
  /** the step count the scan sees (PlcWorldPort.stepCount) */
  StepCount: 2,
  /** {@link Answer} */
  Status: 3,
  /** the inputs: how many slots are in use, and how many bytes of names */
  InCount: 4,
  InNameBytes: 5,
  /** the outputs: the same, and a number that moves whenever the table is written */
  OutCount: 6,
  OutNameBytes: 7,
  OutRev: 8,
  /** scans this ask made */
  Scans: 9,
  /** bytes of text for the controller (commands), and from it (a fault, or the scan statistics) */
  TextIn: 10,
  TextOut: 11,
  /** 1 when the answer should carry the scan statistics */
  WantStats: 12,
  /** 1 when the answer should leave a copy of the program's memory in the shared watch buffer */
  WantWatch: 13,
  StateHash: 14,
  /** The preceding scan already read this input image. */
  InputsKept: 15,
  Indexed: 16,
  ChangeOk: 17,
  /** Start accepted, or the byte length of the completed trace in textOut. */
  Trace: 18,
  Words: 19,
} as const
export const Ask = {
  None: 0,
  /** one step's scans (PlcGroup.interleave) */
  Scan: 1,
  /** the commands alone */
  Commands: 2,
  Hash: 3,
  Trace: 4,
  Scans: 5,
  EndScans: 6,
  Stop: -1,
} as const
export const Answer = { Ok: 0, Fault: 1 } as const

/** The numbers (Float64Array over `num`): the step length asked for, then PlcHost.perf as it stands. */
export const Num = { StepSec: 0, InputsMs: 1, ScanMs: 2, ImageMs: 3, Scans: 4, Words: 5 } as const

// Each direction has independent limits for slots, UTF-8 names, UTF-16 values and the command or trace.
const TAG_SLOTS = 1 << 21
export const TEXT_BYTES = 1 << 26
export const TAG_TEXT_MAX = 1024

// Older isolated browsers can grow shared Wasm memory. Its buffer changes on growth, while views over
// a growable SharedArrayBuffer track the new length in both workers.
type Column = SharedArrayBuffer | WebAssembly.Memory
const PAGE = 65536

function bytesOf(column: Column): ArrayBufferLike {
  return column instanceof WebAssembly.Memory ? column.buffer : column
}

// One writer per column. The reader can only see the enlarged table after the ask or answer flag is set.
function reserve(column: Column, need: number, limit: number): boolean {
  const size = bytesOf(column).byteLength
  if (need <= size) return true
  if (need > limit) return false
  const next = Math.min(limit, Math.max(size * 2, need))
  if (column instanceof WebAssembly.Memory) column.grow(Math.ceil((next - size) / PAGE))
  else if (column.growable && next <= column.maxByteLength) column.grow(next)
  else return false
  return true
}

interface TagBuffers {
  values: Column
  kinds: Column
  names: Column
  text: Column
}
export interface PlcThreadMemory {
  ctl: SharedArrayBuffer
  num: SharedArrayBuffer
  inputs: TagBuffers
  outputs: TagBuffers
  textIn: Column
  textOut: Column
}

export function newPlcThreadMemory(growable = typeof SharedArrayBuffer.prototype.grow === 'function'): PlcThreadMemory {
  const column = (maximum = TEXT_BYTES): Column => growable
    ? new SharedArrayBuffer(PAGE, { maxByteLength: maximum })
    : new WebAssembly.Memory({ shared: true, initial: 1, maximum: maximum / PAGE })
  const tags = (): TagBuffers => ({
    values: column(TAG_SLOTS * 8), kinds: column(TAG_SLOTS), names: column(), text: column(),
  })
  return {
    ctl: new SharedArrayBuffer(Ctl.Words * 4),
    num: new SharedArrayBuffer(Num.Words * 8),
    inputs: tags(),
    outputs: tags(),
    textIn: column(),
    textOut: column(),
  }
}

/** A table has more tags, or longer names, than the shared buffers hold. */
export class PlcThreadFull extends Error {}

// a slot's kind: nothing there this time, a number (in `values`), a boolean, or a text (`values` holds where its
// length is in the text area, and its units follow the length)
const ABSENT = 0
const NUMBER = 1
const FALSE = 2
const TRUE = 3
const TEXT = 4

/** The text at `at` of a text area, or `last` itself when that is what is there, so a text that stands allocates
 *  nothing. */
function textAt(units: Uint16Array, at: number, last: string | undefined): string {
  const n = units[at]!
  if (last !== undefined && last.length === n) {
    let same = true
    for (let k = 0; k < n; k++) {
      if (units[at + 1 + k] !== last.charCodeAt(k)) {
        same = false
        break
      }
    }
    if (same) return last
  }
  let out = ''
  for (let k = 0; k < n; k++) out += String.fromCharCode(units[at + 1 + k]!)
  return out
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

abstract class TagColumns {
  protected values!: Float64Array
  protected kinds!: Uint8Array
  protected names!: Uint8Array
  protected text!: Uint16Array

  constructor(
    protected readonly buffers: TagBuffers,
    protected readonly ctl: Int32Array,
    protected readonly countAt: number,
    protected readonly bytesAt: number,
  ) {
    this.refresh()
  }

  protected refresh(): void {
    this.values = new Float64Array(bytesOf(this.buffers.values))
    this.kinds = new Uint8Array(bytesOf(this.buffers.kinds))
    this.names = new Uint8Array(bytesOf(this.buffers.names))
    this.text = new Uint16Array(bytesOf(this.buffers.text))
  }
}

/** Writes one side's tag tables into the shared buffers. */
export class TagWriter extends TagColumns {
  readonly #slots = new Map<string, number>()
  #nameBytes = 0
  #textUnits = 0

  #slotFor(name: string): number {
    const at = this.#slots.size
    // (encoded into a buffer of its own first: TextEncoder does not write into shared memory)
    const bytes = encoder.encode(name)
    const needed = this.#nameBytes + 2 + bytes.length
    if (bytes.length > 0xffff) throw new PlcThreadFull('a shared tag name exceeds 65535 UTF-8 bytes')
    if (at >= this.values.length || at >= this.kinds.length || needed > this.names.length) {
      if (!reserve(this.buffers.values, (at + 1) * 8, TAG_SLOTS * 8) || !reserve(this.buffers.kinds, at + 1, TAG_SLOTS)) {
        throw new PlcThreadFull(`the threaded controller holds at most ${TAG_SLOTS} tags per direction`)
      }
      if (!reserve(this.buffers.names, needed, TEXT_BYTES)) throw new PlcThreadFull('shared tag names exceed 64 MiB')
      this.refresh()
    }
    this.names[this.#nameBytes] = bytes.length & 0xff
    this.names[this.#nameBytes + 1] = bytes.length >> 8
    this.names.set(bytes, this.#nameBytes + 2)
    this.#nameBytes += 2 + bytes.length
    this.#slots.set(name, at)
    return at
  }

  // the names of the last table in the order it listed them, and each one's slot
  #order: string[] = []
  #slotAt: number[] = []

  #at = 0

  /** Start a table: every tag reads as absent until it is {@link put}. */
  begin(): void {
    this.kinds.fill(ABSENT, 0, this.#slots.size)
    this.#at = 0
    this.#textUnits = 0
  }

  /** One tag of the table being written. A tag put twice holds the later value. */
  readonly put = (name: string, v: number | boolean | string): void => {
    // A step's writes name the same tags in the same order as the step before, nearly always. Then the slot is
    // the one this place had last time, with no lookup by name.
    const i = this.#at++
    let at: number
    if (this.#order[i] === name) at = this.#slotAt[i]!
    else {
      at = this.#slots.get(name) ?? this.#slotFor(name)
      this.#order[i] = name
      this.#slotAt[i] = at
    }
    if (typeof v === 'number') {
      this.kinds[at] = NUMBER
      this.values[at] = v
    } else if (typeof v === 'string') {
      const n = Math.min(v.length, TAG_TEXT_MAX)
      const from = this.#textUnits
      if (from + 1 + n > this.text.length) {
        if (!reserve(this.buffers.text, (from + 1 + n) * 2, TEXT_BYTES)) throw new PlcThreadFull('shared tag text exceeds 64 MiB')
        this.refresh()
      }
      this.text[from] = n
      for (let k = 0; k < n; k++) this.text[from + 1 + k] = v.charCodeAt(k)
      this.#textUnits = from + 1 + n
      this.kinds[at] = TEXT
      this.values[at] = from
    } else this.kinds[at] = v ? TRUE : FALSE
  }

  end(): void {
    this.#order.length = this.#at
    this.ctl[this.bytesAt] = this.#nameBytes
    this.ctl[this.countAt] = this.#slots.size
  }

  #sample?: {
    kinds: Uint8Array
    values: Float64Array
    text: Uint16Array
    count: number
    tags?: Record<string, number | boolean | string>
  }

  /** The worker has consumed this image. Only the published table needs
   * to outlive the next scan, so reuse the column storage. */
  latch(): void {
    const count = this.#slots.size
    const sample = this.#sample ??= {
      kinds: new Uint8Array(count), values: new Float64Array(count), text: new Uint16Array(this.#textUnits), count,
    }
    if (count > sample.kinds.length) {
      const capacity = Math.max(count, sample.kinds.length * 2)
      sample.kinds = new Uint8Array(capacity)
      sample.values = new Float64Array(capacity)
    }
    if (this.#textUnits > sample.text.length) sample.text = new Uint16Array(Math.max(this.#textUnits, sample.text.length * 2))
    sample.kinds.set(this.kinds.subarray(0, count))
    sample.values.set(this.values.subarray(0, count))
    if (this.#textUnits) sample.text.set(this.text.subarray(0, this.#textUnits))
    sample.count = count
    sample.tags = undefined
  }

  clearLatch(): void { this.#sample = undefined }

  latched() {
    const sample = this.#sample
    if (!sample) return {}
    if (sample.tags) return sample.tags
    const tags: Record<string, number | boolean | string> = Object.create(null)
    this.#slots.forEach((i, name) => {
      if (i >= sample.count) return
      const kind = sample.kinds[i]!
      if (kind === NUMBER) tags[name] = sample.values[i]!
      else if (kind === TEXT) tags[name] = textAt(sample.text, sample.values[i]!, undefined)
      else if (kind !== ABSENT) tags[name] = kind === TRUE
    })
    return sample.tags = tags
  }

  /** The whole table: a tag it had before and does not have now reads as absent. */
  write(tags: Readonly<Record<string, number | boolean | string>>): void {
    this.begin()
    const names = signalNames(tags)
    if (names) for (const name of names) this.put(name, tags[name]!)
    else for (const name in tags) this.put(name, tags[name]!)
    this.end()
  }
}

/** Reads the other side's tag tables. Each read is a new object, never written after. */
export class TagReader extends TagColumns {
  readonly #known: string[] = []
  #layout?: object
  #revision = 0
  #reader?: SignalReader

  /** Read the latched columns directly. New wire slots can satisfy previously
   * missing bindings, so the next scan needs a new binding plan. */
  signals(): SignalReader {
    if (this.#reader) return this.#reader
    const slots = new Map<string, number>()
    for (let i = 0; i < this.#known.length; i++) slots.set(this.#known[i]!, i)
    const revision = () => this.#revision
    return this.#reader = {
      get revision() { return revision() },
      bind: names => Int32Array.from(names, name => slots.get(name) ?? -1),
      read: i => {
        const kind = this.#lastKinds[i]
        if (kind === NUMBER) return this.#lastValues[i]
        if (kind === TEXT) return this.#lastText.get(i)
        return kind === TRUE || kind === FALSE ? kind === TRUE : undefined
      },
    }
  }
  #nameBytes = 0

  /** the names sent so far, read once each */
  #readNames(): number {
    const count = this.ctl[this.countAt]!
    const bytes = this.ctl[this.bytesAt]!
    if (count > this.values.length || count > this.kinds.length || bytes > this.names.length ||
      (this.buffers.text instanceof WebAssembly.Memory && this.buffers.text.buffer !== this.text.buffer)) this.refresh()
    while (this.#nameBytes < bytes) {
      const n = this.names[this.#nameBytes]! | (this.names[this.#nameBytes + 1]! << 8)
      // (copied out first: TextDecoder does not read shared memory)
      this.#reader = undefined
      this.#layout = undefined
      this.#known.push(decoder.decode(this.names.slice(this.#nameBytes + 2, this.#nameBytes + 2 + n)))
      this.#nameBytes += 2 + n
    }
    return count
  }

  // one table kept and brought up to date (update()), with what each slot last held
  readonly #kept: Record<string, number | boolean | string> = {}
  #lastKinds = new Uint8Array(0)
  #lastValues = new Float64Array(0)
  // each text slot's text as last read
  readonly #lastText = new Map<number, string>()

  /**
   * The table as ONE object, changed in place where a slot changed since the last call. For a reader that holds no
   * table from one call to the next: building 8,000 entries again on every step cost more than reading the few that
   * moved. Do not hand it to anything that takes a new object to mean a change.
   */
  update(): Record<string, number | boolean | string> {
    this.#revision++
    const count = this.#readNames()
    if (this.#lastKinds.length < count) {
      const kinds = new Uint8Array(Math.max(count, this.#lastKinds.length * 2))
      kinds.set(this.#lastKinds)
      const values = new Float64Array(kinds.length)
      values.set(this.#lastValues)
      this.#lastKinds = kinds
      this.#lastValues = values
    }
    const [kinds, values, lastKinds, lastValues, out] = [this.kinds, this.values, this.#lastKinds, this.#lastValues, this.#kept]
    for (let i = 0; i < count; i++) {
      const k = kinds[i]!
      if (k !== TEXT && lastKinds[i] === TEXT) this.#lastText.delete(i)
      if (k === NUMBER) {
        const v = values[i]!
        // (Object.is: a zero that became a negative zero changed, and a NaN that stayed one did not)
        if (lastKinds[i] === NUMBER && Object.is(v, lastValues[i])) continue
        lastValues[i] = v
        out[this.#known[i]!] = v
      } else if (k === TEXT) {
        const last = lastKinds[i] === TEXT ? this.#lastText.get(i) : undefined
        const t = textAt(this.text, values[i]!, last)
        if (t === last) continue
        this.#lastText.set(i, t)
        out[this.#known[i]!] = t
      } else {
        if (lastKinds[i] === k) continue
        if (k === ABSENT) delete out[this.#known[i]!]
        else out[this.#known[i]!] = k === TRUE
      }
      lastKinds[i] = k
    }
    return out
  }

  read(): Record<string, number | boolean | string> {
    const count = this.#readNames()
    const out: Record<string, number | boolean | string> = {}
    const kinds = this.kinds
    let complete = true
    for (let i = 0; i < count; i++) {
      const k = kinds[i]!
      if (k === NUMBER) out[this.#known[i]!] = this.values[i]!
      else if (k === TEXT) out[this.#known[i]!] = textAt(this.text, this.values[i]!, undefined)
      else if (k !== ABSENT) out[this.#known[i]!] = k === TRUE
      else complete = false
    }
    if (complete) markKeySet(out, this.#layout ??= {})
    return out
  }
}

/** Return the number of UTF-8 bytes copied, or -1 when the message does not fit. */
export function writeText(buffer: Column, text: string | Uint8Array): number {
  const bytes = typeof text === 'string' ? encoder.encode(text) : text
  if (!reserve(buffer, bytes.length, TEXT_BYTES)) return -1
  new Uint8Array(bytesOf(buffer)).set(bytes)
  return bytes.length
}

export function readText(buffer: Column, bytes: number): string {
  return decoder.decode(new Uint8Array(bytesOf(buffer)).slice(0, bytes))
}

// A trace contains no numeric arrays. A one-element array preserves each
// special REAL that JSON would turn into zero or null.
const special = [-0, NaN, -Infinity, Infinity]
export function writeTrace(buffer: Column, trace: TraceResult | ScanDelta): number {
  return writeText(buffer, JSON.stringify(trace, (_, v) =>
    typeof v === 'number' && (!Number.isFinite(v) || Object.is(v, -0)) ? [special.findIndex(n => Object.is(n, v))] : v))
}

export function readTrace<T extends TraceResult | ScanDelta = TraceResult>(buffer: Column, bytes: number): T {
  return JSON.parse(readText(buffer, bytes), (_, v) =>
    Array.isArray(v) && typeof v[0] === 'number' ? special[v[0]] : v)
}

/** What the sim worker tells the controller between scans. Each is a method of PlcGroup. */
export type PlcCommand =
  | { do: 'startTrace'; names: string[]; time: number; recording: boolean }
  | { do: 'prepareChange'; source: string; warm?: boolean }
  | { do: 'applyChange' }
  | { do: 'force'; name: string; value: TagValue }
  | { do: 'setForces'; forces: Readonly<Record<string, TagValue>> }
  | { do: 'write'; values: Readonly<Record<string, TagValue>> }
  | { do: 'setPeriod'; periodSec: number }
  | { do: 'rebind'; wired: unknown; controller: string | null }
  | { do: 'resetScanTimes' }
  /** another run of the same programs: every controller as attached, on each run's scan time and wiring (PlcGroup.restart) */
  | { do: 'restart'; runs: { periodSec?: number; wired?: unknown }[] }

/** A scan's fault as it crosses: an StError's message and place. */
export interface PlcFaultText {
  message: string
  line?: number
  col?: number
  offset?: number
}
