// A running program's value table without the table: the controller's memory as bytes, and where each value is in it.
//
// The typed PLC engine keeps a controller's memory in one buffer whose layout is fixed when the program is compiled
// (docs/plc-typed-storage.md). Building a name -> value object from it and cloning that across the thread boundary
// cost more than everything else a large program's watch did: 577,725 values took ~215 ms to build and ~100-250 ms
// to receive, on every send. The bytes themselves are 8.8 MB and copy in 0.4 ms.
//
// So the sim worker sends the layout once per program and a copy of the bytes per update, and the main thread reads
// a value from its address when someone asks for it. A reader still sees `Readonly<Record<string, value>>`: the table
// is a Proxy, so `table[key]` and `key in table` work as on the object it replaces. Listing its keys through the
// Proxy is slow at that size (the engine checks the list), so code that lists them uses the helpers here.
//
// Remote controllers and followed runs can supply plain objects to the same helpers.

/** a value as a watch table holds it (plc `TagValue`, which this layer cannot import) */
export type WatchValue = number | boolean | string

/** The spelling of a generated element key. A malformed path must never select another cell. */
export function arrayIndex(text: string): number {
  const n = Number(text)
  return Number.isInteger(n) && n >= -2147483648 && n <= 2147483647 && String(n) === text ? n : NaN
}

/** How a value is stored at its address: the view it is read through (engine/plc-host). */
export const WATCH_KIND = { BOOL: 0, I8: 1, U8: 2, I16: 3, U16: 4, I32: 5, U32: 6, F32: 7, F64: 8, STRING: 9, I64: 10, U64: 11 } as const

/** Map an IEC scalar type name to its WATCH_KIND storage code. */
export function watchKindOf(t: string): number {
  switch (t) {
    case 'BOOL': return WATCH_KIND.BOOL
    case 'SINT': return WATCH_KIND.I8
    case 'USINT': case 'BYTE': return WATCH_KIND.U8
    case 'INT': return WATCH_KIND.I16
    case 'UINT': case 'WORD': return WATCH_KIND.U16
    case 'DINT': return WATCH_KIND.I32
    case 'UDINT': case 'DWORD': return WATCH_KIND.U32
    case 'REAL': return WATCH_KIND.F32
    case 'LREAL': case 'TIME': case 'DATE': case 'TOD': case 'DT': return WATCH_KIND.F64
    case 'STRING': case 'WSTRING': case 'USTRING': case 'CHAR': case 'WCHAR': case 'UCHAR': return WATCH_KIND.STRING
    case 'LINT': case 'LTIME': case 'LDATE': case 'LTOD': case 'LDT': return WATCH_KIND.I64
    default: return WATCH_KIND.U64
  }
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

/** A 64-bit integer as a table holds it: the number when a number holds it exactly (up to 2^53 either way), else its
 *  decimal digits. So a table never holds a bigint, which JSON and arithmetic with numbers both refuse.
 *  `BigInt(value)` gives the exact value from either form. */
export function wideValue(v: bigint): number | string {
  return v >= -MAX_SAFE && v <= MAX_SAFE ? Number(v) : v.toString()
}

/** A 64-bit integer past 2^53 as a table holds it: its decimal digits ({@link wideValue}), which are at least 16. */
export function isWideDigits(v: WatchValue | undefined): v is string {
  return typeof v === 'string' && /^-?[0-9]{16,}$/.test(v)
}

/** Whether a table's value is a word whose bits a name can reach (`Status.3`): a number, or a 64-bit integer's digits. */
export function isWatchWord(v: WatchValue | undefined): v is number | string {
  return typeof v === 'number' || isWideDigits(v)
}

/**
 * Bit `n` of a word a table holds, or undefined when the value is no word. Past bit 31 it is read in whole numbers:
 * the bit operators see 32 bits of a number, and a 64-bit word reaches bit 63.
 */
export function watchBit(v: WatchValue | undefined, n: number): boolean | undefined {
  if (!Number.isInteger(n) || n < 0 || n >= 64) return undefined
  if (typeof v === 'number') return n < 32 ? ((v >>> n) & 1) === 1 : Number.isInteger(v) && ((BigInt(v) >> BigInt(n)) & 1n) === 1n
  return isWideDigits(v) ? ((BigInt(v) >> BigInt(n)) & 1n) === 1n : undefined
}

/** The whole number a written value stands for, for a 64-bit integer: a number, or the digits {@link wideValue} gives. */
function wideOf(value: number | string): bigint | null {
  if (typeof value === 'number') return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null
  return /^[+-]?[0-9]+$/.test(value.trim()) ? BigInt(value.trim()) : null
}

/** Where each watch value of one compiled program is: `keys[i]` is at byte `addrs[i]`, stored as `kinds[i]`. */
export interface WatchLayout {
  keys: string[]
  addrs: Uint32Array
  kinds: Uint8Array
  /** The arrays too long to list (plc/pou.ts WATCH_ARRAY_MAX), and the variables that hold a function block. What
   *  `keys` leaves out of them (the elements, a block's inputs and own variables) a table answers by name, from the
   *  shape, when it is asked. */
  ranges?: WatchRange[]
}

/** What a place of a range holds: one value (its WATCH_KIND), a structure's fields, or an array. `readOnly`: a function
 *  block's instance (`whole`: a standard block's input, forced only as a whole), whose values its body and its calls set. `given`: an input
 *  a call gives. A single write changes a 'kept' one until the next call that gives it; an 'edge' one is the edge's
 *  previous value, which nothing but a call may set. */
export type WatchShape =
  | { kind: number; whole?: true; given?: 'kept' | 'edge' }
  | { fields: readonly { name: string; off: number; shape: WatchShape }[]; readOnly?: true }
  | { dims: readonly { lo: number; hi: number; stride: number }[]; elem: WatchShape }

/** One variable not listed whole in a layout's keys: the key its values are under (`Main.Big`), and where it starts. */
export interface WatchRange {
  key: string
  addr: number
  shape: WatchShape
}

/** What a table that is not a plain object reads from. */
interface WatchSource {
  readonly keys: readonly string[]
  isEmpty(): boolean
  has(key: string): boolean
  get(key: string): WatchValue | undefined
  kind?(key: string): number | undefined
  forEach(fn: (key: string, value: WatchValue) => void): void
  /** set `key` in place, when the source can: a write shown before the frame that confirms it */
  put?(key: string, value: WatchValue): boolean
  /** the source's spelling of an element it answers without listing ({@link watchElementKey}) */
  elementKey?(name: string): string | null
  /** the unlisted values under a name ({@link watchElementsUnder}) */
  elementsUnder?(name: string, max: number): { keys: string[]; more: number } | null
  /** whether `key` is one of `keys`, when the source can say without searching them ({@link watchLists}) */
  lists?(key: string): boolean
  /** whether one bit of `name` can be held ({@link watchHoldsBits}) */
  holdsBits?(name: string): boolean
  /** whether `name` is inside a function block ({@link watchReadOnly}) */
  readOnly?(name: string): boolean
  /** what `name` is of a block's inputs ({@link watchGiven}) */
  given?(name: string): 'kept' | 'edge' | null
  /** every value of an unlisted array of single values into `out` ({@link readUnlistedArray}) */
  readArray?(name: string, out: WatchValue[]): boolean
}

// a layout's ranges by the upper-case key their elements are under, and by that key without its program instance
const rangeIndexes = new WeakMap<WatchLayout, { roots: Map<string, WatchRange>; tails: Map<string, WatchRange | null> }>()
function rangeIndexOf(layout: WatchLayout): { roots: Map<string, WatchRange>; tails: Map<string, WatchRange | null> } {
  let ix = rangeIndexes.get(layout)
  if (!ix) {
    ix = { roots: new Map(), tails: new Map() }
    for (const r of layout.ranges ?? []) {
      const key = r.key.toUpperCase()
      ix.roots.set(key, r)
      const dot = key.indexOf('.')
      if (dot > 0) {
        const tail = key.slice(dot + 1)
        ix.tails.set(tail, ix.tails.has(tail) ? null : r)
      }
    }
    rangeIndexes.set(layout, ix)
  }
  return ix
}

/** Where the unlisted element `name` is: its key as the table spells it, its address and its kind. Names compare
 *  without case, as the engine resolves them. `tails`: also a name written without its program instance, when one
 *  instance holds it. Null when `name` is no single value of a range. */
function locate(layout: WatchLayout, name: string, tails: boolean): { key: string; addr: number; kind: number; readOnly: boolean } | null {
  const at = placeOf(layout, name, tails)
  return at && 'kind' in at.shape ? { key: at.key, addr: at.addr, kind: at.shape.kind, readOnly: at.readOnly } : null
}

interface Found {
  key: string
  addr: number
  shape: WatchShape
  /** it is inside a function block */
  readOnly: boolean
}

/** Where `name` is in a range, whatever it holds: the variable itself, one of its elements, a member of one. */
function placeOf(layout: WatchLayout, name: string, tails: boolean): Found | null {
  if (!layout.ranges || layout.ranges.length === 0) return null
  const ix = rangeIndexOf(layout)
  const upper = name.toUpperCase()
  // The name as written first: a variable's name without its instance (`Line`) may also be another instance's name.
  return under(ix.roots, upper, name) ?? (tails ? under(ix.tails, upper, name) : null)
}

/** {@link placeOf} in one index: the range is under the name up to one of its dots or brackets, or the whole of it. */
function under(ranges: ReadonlyMap<string, WatchRange | null>, upper: string, name: string): Found | null {
  for (let at = 1; at < upper.length; at++) {
    const c = upper.charCodeAt(at)
    if (c !== 46 && c !== 91) continue // a dot, a bracket
    const range = ranges.get(upper.slice(0, at))
    if (range) return descend(range, name.slice(at))
  }
  const whole = ranges.get(upper)
  return whole ? descend(whole, '') : null
}

/** how many values a shape holds */
function valueCount(shape: WatchShape): number {
  if ('kind' in shape) return 1
  if ('fields' in shape) return shape.fields.reduce((n, f) => n + valueCount(f.shape), 0)
  return shape.dims.reduce((n, d) => n * (d.hi - d.lo + 1), 1) * valueCount(shape.elem)
}

/** the keys of the values under `key`, in the order a listed array's are, until `out` holds `max` */
function keysUnder(out: string[], key: string, shape: WatchShape, max: number): void {
  if (out.length >= max) return
  if ('kind' in shape) out.push(key)
  else if ('fields' in shape) for (const f of shape.fields) keysUnder(out, `${key}.${f.name}`, f.shape, max)
  else {
    const at = shape.dims.map((d) => d.lo)
    for (;;) {
      if (out.length >= max) return
      keysUnder(out, `${key}[${at.join(',')}]`, shape.elem, max)
      let k = at.length - 1
      while (k >= 0 && at[k] === shape.dims[k]!.hi) at[k] = shape.dims[k--]!.lo
      if (k < 0) return
      at[k]!++
    }
  }
}

function descend(range: WatchRange, rest: string): Found | null {
  let shape = range.shape
  let readOnly = 'fields' in shape && shape.readOnly === true
  let addr = range.addr
  let key = range.key
  let i = 0
  while (i < rest.length) {
    if ('dims' in shape) {
      const end = rest.indexOf(']', i)
      if (rest[i] !== '[' || end < 0) return null
      const at = rest.slice(i + 1, end).split(',')
      if (at.length !== shape.dims.length) return null
      for (let k = 0; k < at.length; k++) {
        const d = shape.dims[k]!
        const n = arrayIndex(at[k]!)
        if (!(n >= d.lo && n <= d.hi)) return null
        addr += (n - d.lo) * d.stride
      }
      key += rest.slice(i, end + 1)
      shape = shape.elem
      i = end + 1
    } else if ('fields' in shape) {
      if (rest[i] !== '.') return null
      let end = i + 1
      while (end < rest.length && rest[end] !== '.' && rest[end] !== '[') end++
      const want = rest.slice(i + 1, end).toUpperCase()
      const field = shape.fields.find((f) => f.name.toUpperCase() === want)
      if (!field) return null
      addr += field.off
      key += `.${field.name}`
      shape = field.shape
      i = end
    } else return null // text after a value: one bit of a word, which its reader takes from the word
    if ('fields' in shape && shape.readOnly) readOnly = true
  }
  return { key, addr, shape, readOnly }
}

// the position of each key of a layout, built when a key is first looked up and kept for the program's life
const indexes = new WeakMap<WatchLayout, Map<string, number>>()
function indexOf(layout: WatchLayout): Map<string, number> {
  let ix = indexes.get(layout)
  if (!ix) {
    ix = new Map()
    const keys = layout.keys
    for (let i = 0; i < keys.length; i++) ix.set(keys[i]!, i)
    indexes.set(layout, ix)
  }
  return ix
}

/** One copy of a controller's memory, read through its layout. */
class MemorySource implements WatchSource {
  readonly #layout: WatchLayout
  readonly #u8: Uint8Array
  readonly #i8: Int8Array
  readonly #i16: Int16Array
  readonly #u16: Uint16Array
  readonly #i32: Int32Array
  readonly #u32: Uint32Array
  readonly #f32: Float32Array
  readonly #f64: Float64Array
  readonly #i64: BigInt64Array
  readonly #u64: BigUint64Array
  // STRING capacity isn't in a watch layout. Show pending text separately
  // until the next frame supplies the stored value and its actual length.
  #pendingText?: Map<number, string>

  constructor(layout: WatchLayout, bytes: ArrayBuffer) {
    this.#layout = layout
    this.#u8 = new Uint8Array(bytes)
    this.#i8 = new Int8Array(bytes)
    this.#i16 = new Int16Array(bytes)
    this.#u16 = new Uint16Array(bytes)
    this.#i32 = new Int32Array(bytes)
    this.#u32 = new Uint32Array(bytes)
    this.#f32 = new Float32Array(bytes)
    this.#f64 = new Float64Array(bytes)
    this.#i64 = new BigInt64Array(bytes)
    this.#u64 = new BigUint64Array(bytes)
  }

  get keys(): readonly string[] {
    return this.#layout.keys
  }

  isEmpty(): boolean {
    return this.keys.length === 0 && !this.#layout.ranges?.length
  }

  has(key: string): boolean {
    return indexOf(this.#layout).has(key) || locate(this.#layout, key, false) !== null
  }

  lists(key: string): boolean {
    return indexOf(this.#layout).has(key)
  }

  kind(key: string): number | undefined {
    const i = indexOf(this.#layout).get(key)
    return i === undefined ? locate(this.#layout, key, false)?.kind : this.#layout.kinds[i]
  }

  get(key: string): WatchValue | undefined {
    const i = indexOf(this.#layout).get(key)
    if (i !== undefined) return this.#read(this.#layout.addrs[i]!, this.#layout.kinds[i]!)
    // an element of an array too long to list: read where its shape puts it
    const at = locate(this.#layout, key, false)
    return at ? this.#read(at.addr, at.kind) : undefined
  }

  forEach(fn: (key: string, value: WatchValue) => void): void {
    const { keys, addrs, kinds } = this.#layout
    for (let i = 0; i < keys.length; i++) fn(keys[i]!, this.#read(addrs[i]!, kinds[i]!))
  }

  elementKey(name: string): string | null {
    const key = locate(this.#layout, name, true)?.key
    return key !== undefined && !this.lists(key) ? key : null
  }

  readOnly(name: string): boolean {
    return locate(this.#layout, name, true)?.readOnly ?? false
  }

  given(name: string): 'kept' | 'edge' | null {
    const at = placeOf(this.#layout, name, true)
    return at && 'kind' in at.shape ? (at.shape.given ?? null) : null
  }

  holdsBits(name: string): boolean {
    const at = placeOf(this.#layout, name, true)
    if (at && 'kind' in at.shape) return at.shape.whole !== true && isWordKind(at.shape.kind)
    const i = indexOf(this.#layout).get(name)
    return i !== undefined && isWordKind(this.#layout.kinds[i]!)
  }

  elementsUnder(name: string, max: number): { keys: string[]; more: number } | null {
    const at = placeOf(this.#layout, name, true)
    if (!at || 'kind' in at.shape) return null
    const keys: string[] = []
    keysUnder(keys, at.key, at.shape, max)
    return { keys, more: valueCount(at.shape) - keys.length }
  }

  readArray(name: string, out: WatchValue[]): boolean {
    const at = placeOf(this.#layout, name, false)
    if (!at || !('dims' in at.shape) || !('kind' in at.shape.elem)) return false
    const { dims, elem } = at.shape
    // each element at its address, the last index fastest: no key is built or parsed for it
    const idx = dims.map(() => 0)
    let n = 0
    for (;;) {
      let addr = at.addr
      for (let k = 0; k < dims.length; k++) addr += idx[k]! * dims[k]!.stride
      out[n++] = this.#read(addr, elem.kind)
      let k = dims.length - 1
      while (k >= 0 && idx[k] === dims[k]!.hi - dims[k]!.lo) idx[k--] = 0
      if (k < 0) break
      idx[k]!++
    }
    out.length = n
    return true
  }

  put(key: string, value: WatchValue): boolean {
    const i = indexOf(this.#layout).get(key)
    const at = i === undefined ? locate(this.#layout, key, false) : null
    if (i === undefined && (!at || at.readOnly)) return false
    const addr = at ? at.addr : this.#layout.addrs[i!]!
    const kind = at ? at.kind : this.#layout.kinds[i!]!
    if (kind === WATCH_KIND.I64 || kind === WATCH_KIND.U64) {
      const wide = typeof value === 'boolean' ? (value ? 1n : 0n) : wideOf(value)
      if (wide === null) return false
      if (kind === WATCH_KIND.I64) this.#i64[addr >> 3] = BigInt.asIntN(64, wide)
      else this.#u64[addr >> 3] = BigInt.asUintN(64, wide)
      return true
    }
    if (kind === WATCH_KIND.STRING && typeof value === 'string') {
      this.#pendingText ??= new Map()
      this.#pendingText.set(addr, value)
      return true
    }
    if (kind === WATCH_KIND.STRING || typeof value === 'string') return false
    const n = typeof value === 'boolean' ? (value ? 1 : 0) : value
    switch (kind) {
      case WATCH_KIND.BOOL: this.#u8[addr] = value ? 1 : 0; break
      case WATCH_KIND.I8: this.#i8[addr] = n; break
      case WATCH_KIND.U8: this.#u8[addr] = n; break
      case WATCH_KIND.I16: this.#i16[addr >> 1] = n; break
      case WATCH_KIND.U16: this.#u16[addr >> 1] = n; break
      case WATCH_KIND.I32: this.#i32[addr >> 2] = n; break
      case WATCH_KIND.U32: this.#u32[addr >> 2] = n; break
      case WATCH_KIND.F32: this.#f32[addr >> 2] = n; break
      default: this.#f64[addr >> 3] = n
    }
    return true
  }

  #read(addr: number, kind: number): WatchValue {
    switch (kind) {
      case WATCH_KIND.BOOL: return this.#u8[addr] !== 0
      case WATCH_KIND.I8: return this.#i8[addr]!
      case WATCH_KIND.U8: return this.#u8[addr]!
      case WATCH_KIND.I16: return this.#i16[addr >> 1]!
      case WATCH_KIND.U16: return this.#u16[addr >> 1]!
      case WATCH_KIND.I32: return this.#i32[addr >> 2]!
      case WATCH_KIND.U32: return this.#u32[addr >> 2]!
      case WATCH_KIND.F32: return this.#f32[addr >> 2]!
      case WATCH_KIND.F64: return this.#f64[addr >> 3]!
      case WATCH_KIND.I64: return wideValue(this.#i64[addr >> 3]!)
      case WATCH_KIND.U64: return wideValue(this.#u64[addr >> 3]!)
      default: {
        // a STRING: its length, then that many UTF-16 code units
        const pending = this.#pendingText?.get(addr)
        if (pending !== undefined) return pending
        const at = addr >> 1
        const n = this.#u16[at]!
        let s = ''
        for (let k = 1; k <= n; k++) s += String.fromCharCode(this.#u16[at + k]!)
        return s
      }
    }
  }
}

/** A table over another: `over`'s values win, and `under`'s keys come first (the order `{ ...under, ...over }` gives). */
class OverlaySource implements WatchSource {
  #keys: string[] | null = null

  constructor(
    private readonly under: Readonly<Record<string, WatchValue>>,
    private readonly over: Readonly<Record<string, WatchValue>>,
  ) {}

  isEmpty(): boolean {
    return watchIsEmpty(this.under) && watchIsEmpty(this.over)
  }

  get keys(): readonly string[] {
    if (!this.#keys) {
      const keys = [...watchKeysOf(this.under)]
      const mine = new Set(keys)
      for (const k of watchKeysOf(this.over)) if (!mine.has(k)) keys.push(k)
      this.#keys = keys
    }
    return this.#keys
  }

  has(key: string): boolean {
    return watchHas(this.over, key) || watchHas(this.under, key)
  }

  get(key: string): WatchValue | undefined {
    if (watchHas(this.over, key)) return this.over[key]
    return watchHas(this.under, key) ? this.under[key] : undefined
  }

  kind(key: string): number | undefined {
    return watchKind(watchHas(this.over, key) ? this.over : this.under, key)
  }

  forEach(fn: (key: string, value: WatchValue) => void): void {
    for (const k of this.keys) fn(k, this.get(k)!)
  }

  elementKey(name: string): string | null {
    const a = watchElementKey(this.over, name)
    const b = watchElementKey(this.under, name)
    if (!a || !b || a === b) return a ?? b
    // A bare element with two instance owners is ambiguous.
    const key = name.toUpperCase()
    return a.toUpperCase() === key ? a : b.toUpperCase() === key ? b : null
  }

  elementsUnder(name: string, max: number): { keys: string[]; more: number } | null {
    return watchElementsUnder(this.over, name, max) ?? watchElementsUnder(this.under, name, max)
  }

  readArray(name: string, out: WatchValue[]): boolean {
    return readUnlistedArray(this.over, name, out) || readUnlistedArray(this.under, name, out)
  }

  readOnly(name: string): boolean {
    return watchReadOnly(watchHas(this.over, name) ? this.over : this.under, name)
  }

  holdsBits(name: string): boolean {
    // An untyped layer allows bit forces. Only ask it about keys it owns.
    const key = this.has(name) ? name : this.elementKey(name)
    return key !== null && watchHoldsBits(watchHas(this.over, key) ? this.over : this.under, key)
  }

  given(name: string): 'kept' | 'edge' | null {
    return watchGiven(watchHas(this.over, name) ? this.over : this.under, name)
  }
}

const SOURCE = Symbol('watch source')

let listingRefused = false
const LISTED =
  'A watch table was listed the way an object is (Object.keys, a spread, for..in, JSON.stringify). A large program ' +
  'holds half a million values: use watchKeysOf, forEachWatchValue or watchKeyCount (core/watchTable.ts).'

/**
 * Make listing a table the way an object is listed (Object.keys, a spread, for..in, JSON.stringify) throw, with the
 * helpers to use instead. The unit tests turn it on (lockdown.testSetup.ts), so a listing in code they reach fails
 * where it is written. The app leaves it off: React's development build lists a component's changed props to log a
 * render, which would throw for any component handed a table. A listing the tests miss is slow, never broken. The
 * helpers read the table's source and are unaffected.
 */
export function refuseWatchListing(on: boolean): void {
  listingRefused = on
}
type Target = { [SOURCE]: WatchSource }
const sources = new WeakMap<object, WatchSource>()
const declarations = new WeakMap<object, Pick<WatchSource, 'kind'>>()

/** A compact JSON watch carries values alone. Reuse the declaration types
 * from the validation compile without adding them to every frame. */
export function markWatchKinds(
  table: Readonly<Record<string, WatchValue>>,
  from: Readonly<Record<string, WatchValue>> | ((name: string) => number | undefined),
): void {
  if (sources.has(table) || declarations.has(table)) return
  const source = typeof from === 'function' ? { kind: from } : sources.get(from) ?? declarations.get(from)
  if (source) declarations.set(table, source)
}

/** The declared WATCH_KIND, including an unlisted array element or block pin.
 * A string of digits alone cannot distinguish a STRING from a wide integer. */
export function watchKind(table: Readonly<Record<string, WatchValue>>, key: string): number | undefined {
  return (sources.get(table) ?? declarations.get(table))?.kind?.(key)
}

/** Bit selectors on a declared word cannot reach past its storage.
 * For an untyped value watchBit still checks the value itself. */
export function watchBitWidth(table: Readonly<Record<string, WatchValue>>, name: string): number {
  switch (watchKind(table, name)) {
    case WATCH_KIND.I8: case WATCH_KIND.U8: return 8
    case WATCH_KIND.I16: case WATCH_KIND.U16: return 16
    case WATCH_KIND.I32: case WATCH_KIND.U32: return 32
    case WATCH_KIND.I64: case WATCH_KIND.U64: case undefined: return 64
    default: return 0
  }
}

const handler: ProxyHandler<Target> = {
  get: (t, p) => (typeof p === 'string' ? t[SOURCE].get(p) : undefined),
  has: (t, p) => typeof p === 'string' && t[SOURCE].has(p),
  ownKeys: (t) => {
    if (listingRefused) throw new Error(LISTED)
    return t[SOURCE].keys as string[]
  },
  getOwnPropertyDescriptor: (t, p) => {
    if (typeof p !== 'string') return undefined
    const value = t[SOURCE].get(p)
    return value === undefined ? undefined : { value, writable: true, enumerable: true, configurable: true }
  },
  // a table is read; a value shown early goes through withWatchValue (core/watchKeys.ts)
  set: () => false,
  defineProperty: () => false,
  deleteProperty: () => false,
}

function tableOf(source: WatchSource): Readonly<Record<string, WatchValue>> {
  const table = new Proxy<Target>({ [SOURCE]: source }, handler) as unknown as Readonly<Record<string, WatchValue>>
  sources.set(table, source)
  return table
}

/** The watch table of a program whose values are at `layout` in this copy of its memory. */
export function memoryTable(layout: WatchLayout, bytes: ArrayBuffer): Readonly<Record<string, WatchValue>> {
  return tableOf(new MemorySource(layout, bytes))
}

/** A table worked out the first time anything is read from it. */
class LazySource implements WatchSource {
  #table: Readonly<Record<string, WatchValue>> | null = null
  #keys: readonly string[] | null = null

  constructor(private readonly build: () => Readonly<Record<string, WatchValue>>) {}

  #built(): Readonly<Record<string, WatchValue>> {
    return (this.#table ??= this.build())
  }
  isEmpty(): boolean {
    return watchIsEmpty(this.#built())
  }
  get keys(): readonly string[] {
    return (this.#keys ??= watchKeysOf(this.#built()))
  }
  has(key: string): boolean {
    return watchHas(this.#built(), key)
  }
  get(key: string): WatchValue | undefined {
    const table = this.#built()
    return watchHas(table, key) ? table[key] : undefined
  }
  kind(key: string): number | undefined {
    return watchKind(this.#built(), key)
  }
  forEach(fn: (key: string, value: WatchValue) => void): void {
    forEachWatchValue(this.#built(), fn)
  }
  elementKey(name: string): string | null {
    return watchElementKey(this.#built(), name)
  }
  elementsUnder(name: string, max: number): { keys: string[]; more: number } | null {
    return watchElementsUnder(this.#built(), name, max)
  }
  readOnly(name: string): boolean {
    return watchReadOnly(this.#built(), name)
  }
  holdsBits(name: string): boolean {
    return watchHoldsBits(this.#built(), name)
  }
  given(name: string): 'kept' | 'edge' | null {
    return watchGiven(this.#built(), name)
  }
  readArray(name: string, out: WatchValue[]): boolean {
    return readUnlistedArray(this.#built(), name, out)
  }
}

/**
 * The table `build` makes, made when it is first read and not before. For a table that is costly to build and often
 * replaced unread: the values a program starts from, shown until its first frame arrives a moment later, are every
 * value it holds, and nothing reads them unless a view of the program is open.
 */
export function lazyTable(build: () => Readonly<Record<string, WatchValue>>): Readonly<Record<string, WatchValue>> {
  return tableOf(new LazySource(build))
}

/** `{ ...under, ...over }` without copying `over`: a large table with a few values of another kind beside it. */
export function overlayTable(under: Readonly<Record<string, WatchValue>>, over: Readonly<Record<string, WatchValue>>): Readonly<Record<string, WatchValue>> {
  return tableOf(new OverlaySource(under, over))
}

/** The table's keys, in its order. The array is the table's own: do not change it. */
export function watchKeysOf(table: Readonly<Record<string, WatchValue>>): readonly string[] {
  return sources.get(table)?.keys ?? Object.keys(table)
}

/** How many values the table lists. Compact array elements are available by name only. */
export function watchKeyCount(table: Readonly<Record<string, WatchValue>>): number {
  return watchKeysOf(table).length
}

/** Does the table hold nothing, even by name? Without listing the keys of a plain object. */
export function watchIsEmpty(table: Readonly<Record<string, WatchValue>>): boolean {
  const source = sources.get(table)
  if (source) return source.isEmpty()
  for (const k in table) if (Object.hasOwn(table, k)) return false
  return true
}

/** Each value of the table, in its order. */
export function forEachWatchValue<V extends WatchValue>(table: Readonly<Record<string, V>>, fn: (key: string, value: V) => void): void {
  const source = sources.get(table)
  if (source) return source.forEach(fn as (key: string, value: WatchValue) => void)
  for (const k of Object.keys(table)) fn(k, table[k]!)
}

/** Does the table hold `key` itself (not through a prototype)? */
export function watchHas(table: Readonly<Record<string, WatchValue>>, key: string): boolean {
  const source = sources.get(table)
  return source ? source.has(key) : Object.hasOwn(table, key)
}

/** Is `key` one of the keys the table lists ({@link watchKeysOf})? An element it answers by name without listing
 *  (an array too long to list) is not one, where {@link watchHas} says it is. */
export function watchLists(table: Readonly<Record<string, WatchValue>>, key: string): boolean {
  const source = sources.get(table)
  if (!source) return Object.hasOwn(table, key)
  return source.lists ? source.lists(key) : source.keys.includes(key)
}

/** a place whose bits a name reaches: a whole number's, not a real's or a time's */
const isWordKind = (kind: number): boolean => kind !== WATCH_KIND.BOOL && kind !== WATCH_KIND.F32 && kind !== WATCH_KIND.F64 && kind !== WATCH_KIND.STRING

/** Can one bit of `name` be forced? A time or a real has none, and a standard block's input is held whole. A table that
 *  is a plain object does not know, and says yes. */
export function watchHoldsBits(table: Readonly<Record<string, WatchValue>>, name: string): boolean {
  return sources.get(table)?.holdsBits?.(name) ?? true
}

/** What `name` is of a function block's inputs: one it keeps until a call gives it again, or one it keeps only as an
 *  edge's previous value, which no single write may change. Null for anything else. */
export function watchGiven(table: Readonly<Record<string, WatchValue>>, name: string): 'kept' | 'edge' | null {
  return sources.get(table)?.given?.(name) ?? null
}

/** Is `name` inside a function block (`Fill.PT`, `Zones[3].Timer.Q`)? A table that is a plain object does not know, and
 *  says no. */
export function watchReadOnly(table: Readonly<Record<string, WatchValue>>, name: string): boolean {
  return sources.get(table)?.readOnly?.(name) ?? false
}

/** The table's key for `name` when `name` is a value the table answers but does not list: an element of an array too
 *  long to list (`Big[700]`, `Recs[900].Ok`), or an input or variable of a function block (`Fill.PT`). The name may be in any case, and without the program instance its
 *  variable is under when one instance holds it. Null for anything else, a listed key included: a reader looks a name
 *  up in its own index of the keys first, and asks here when that misses. */
export function watchElementKey(table: Readonly<Record<string, WatchValue>>, name: string): string | null {
  return sources.get(table)?.elementKey?.(name) ?? null
}

/** The values under `name` when not all of them are listed: an array too long to list, one of its elements, a structure
 *  inside one, or a variable that holds a function block. The first `max` keys in the order a listed array's are, and
 *  how many more there are. Null for anything else. `name` is read as {@link watchElementKey} reads one. */
export function watchElementsUnder(table: Readonly<Record<string, WatchValue>>, name: string, max: number): { keys: string[]; more: number } | null {
  return sources.get(table)?.elementsUnder?.(name, max) ?? null
}

/**
 * Every value of an array the table answers but does not list (one too long to list), into `out`, in the order a
 * listed array's keys run: the last index fastest. For a reader that takes the whole array on every update, where
 * asking for each element by name would build and parse a key apiece. False, and `out` untouched, when `name` is
 * not such an array of single values in the table's own spelling, and for a table that is a plain object.
 */
export function readUnlistedArray(table: Readonly<Record<string, WatchValue>>, name: string, out: WatchValue[]): boolean {
  return sources.get(table)?.readArray?.(name, out) ?? false
}

/** `table` with `key` already in it set to `value`, as a new table: written in place when the table is a copy of
 *  memory (the copy is this thread's own), else null and the caller copies the object. */
export function putWatchValue<V extends WatchValue>(table: Readonly<Record<string, V>>, key: string, value: V): Readonly<Record<string, V>> | null {
  const source = sources.get(table)
  if (!source?.put?.(key, value)) return null
  return tableOf(source) as Readonly<Record<string, V>>
}
