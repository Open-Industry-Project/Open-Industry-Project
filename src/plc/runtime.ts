// Scalar types, field coercion and literal formatting for the PLC editor and host.
// The Rust compiler emits the operations and function blocks that run on each scan.
import { isCharacter, isStringType, StError, TYPED_COUNTERS } from './types'
import type { FbType, Range, ScalarType, SourcePos, TypedCounter, Value } from './types'
import { wideValue } from '../core/watchTable'
import { isLongTime, type LongTime, longDurationText, longRangeError, NS_PER_MS } from './longTime'

/** A large integer arrives from a tag port as decimal digits. Compare it without rounding. */
export function assertInRange(range: Range, value: Value, pos: SourcePos): void {
  const n = typeof value === 'string' ? BigInt(value) : typeof value === 'bigint' ? value : num(value)
  // Comparing a number directly with decimal text would round the bound to binary64.
  const lo = typeof range.lo === 'string' ? BigInt(range.lo) : range.lo
  const hi = typeof range.hi === 'string' ? BigInt(range.hi) : range.hi
  if (n < lo || n > hi) throw new StError(`${String(n)} is outside ${range.name} (${range.lo}..${range.hi})`, pos)
}

export function isInt(t: ScalarType): boolean {
  return (
    t === 'SINT' || t === 'INT' || t === 'DINT' ||
    t === 'USINT' || t === 'UINT' || t === 'UDINT' ||
    t === 'BYTE' || t === 'WORD' || t === 'DWORD' ||
    t === 'LINT' || t === 'ULINT' || t === 'LWORD'
  )
}

// ---- the 64-bit integers ----
//
// LINT, ULINT and LWORD are whole numbers past what a JS number holds exactly, so a value of one is a bigint here
// and an i64 in a WebAssembly body. Every operation on them is exact and wraps to 64 bits (two's complement). Where
// IEC leaves a choice open the rule is this engine's own:
//   - an operator whose result is 64 bits wide converts both operands to the result type first, then operates (so a
//     division of a ULINT by a negative DINT divides by the large unsigned number that DINT becomes);
//   - two whole numbers compare by their exact values, signed against unsigned included;
//   - a 64-bit integer beside a REAL, an LREAL or a TIME is converted to a number first, rounding to the nearest
//     one a double holds.

/** A scalar stored as an i64, including signed counts of nanoseconds. */
export function is64(t: ScalarType | undefined): boolean {
  return t === 'LINT' || t === 'ULINT' || t === 'LWORD' || isLongTime(t)
}

/** A 64-bit result held to its type: LINT signed, ULINT and LWORD unsigned. */
export function wrap64(t: ScalarType, x: bigint): bigint {
  return t === 'ULINT' || t === 'LWORD' ? BigInt.asUintN(64, x) : BigInt.asIntN(64, x)
}

/** A whole number from a number: one that is no number (NaN, an infinity) is 0, and a fraction is cut off. */
export function bigOf(x: number): bigint {
  return Number.isFinite(x) ? BigInt(Math.trunc(x)) : 0n
}

/** The whole-number view of a value, exact: what an operand of a 64-bit operation is read as. */
export function big(v: Value): bigint {
  return typeof v === 'bigint' ? v : typeof v === 'number' ? bigOf(v) : typeof v === 'string' ? stringToBig(v) : v ? 1n : 0n
}

/** The low 32 bits of a 64-bit integer as a number, for a narrower integer type to wrap to its own width. */
export function low32(v: bigint): number {
  return Number(BigInt.asIntN(32, v))
}

/** A 64-bit integer as a surface outside the engine reads it (types.ts TagValue): the number when a number holds it
 *  exactly, else its decimal digits. The rule is the watch table's, which reads the same bytes on its own. */
export const tagOfBig = wideValue

/** Text read as a whole number, exactly: decimal digits with an optional sign, or a based literal (`16#FF`). Text
 *  with a fraction or an exponent is read as a number and rounded (ties to even). Anything else is 0. */
export function stringToBig(s: string): bigint {
  const text = s.trim().replace(/_/g, '')
  const dec = /^[+-]?\d+$/.exec(text)
  if (dec) return BigInt(text)
  const based = /^([+-]?)(2|8|16)#([0-9a-fA-F]+)$/.exec(text)
  if (based) {
    const prefix = based[2] === '2' ? '0b' : based[2] === '8' ? '0o' : '0x'
    try {
      const v = BigInt(prefix + based[3]!)
      return based[1] === '-' ? -v : v
    } catch {
      return 0n
    }
  }
  return bigOf(roundEven(numericPrefix(s)))
}

/** Parse the leading numeric prefix of a string, C `strtod`-style.
 *  Nothing parseable yields 0 rather than a fault. */
function numericPrefix(s: string): number {
  const text = s.trim()
  const based = text.match(/^([+-]?)(\d+)#([0-9a-fA-F_]+)$/)
  if (based) {
    const base = Number(based[2])
    if (base === 2 || base === 8 || base === 16) {
      const v = parseInt((based[3] ?? '').replace(/_/g, ''), base)
      if (Number.isNaN(v)) return 0
      return based[1] === '-' ? -v : v
    }
  }
  const m = text.replace(/_/g, '').match(/^[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/)
  if (!m) return 0
  const v = Number(m[0])
  return Number.isNaN(v) ? 0 : v
}

export function isReal(t: ScalarType): boolean {
  return t === 'REAL' || t === 'LREAL'
}

/** TIME - a duration in milliseconds. Not an integer and not a real: it has its own
 *  arithmetic (durations add, scale by a number, and compare, but never mix with plain
 *  numbers), which is the whole reason it is a distinct type. */
export function isTime(t: ScalarType): boolean {
  return t === 'TIME' || t === 'LTIME'
}

/**
 * bit-string (`BYTE`/`WORD`/`DWORD`) - IEC's `ANY_BIT` minus BOOL.
 *
 * This is a hard boundary, not a naming convention. IEC defines arithmetic (`+ - * / MOD`)
 * over `ANY_NUM` and bitwise/shift operations over `ANY_BIT`, and the two sets do not
 * overlap: `aByte + 1` and `NOT anInt` are both type errors on a real compiler. MATIEC
 * rejects them, and this engine once accepted both - programs that built in the
 * simulator and could not build on any target.
 */
export function isBitString(t: ScalarType): boolean {
  return t === 'BYTE' || t === 'WORD' || t === 'DWORD' || t === 'LWORD'
}

/** STRING or WSTRING - character data. Ordered (so it compares) but not arithmetic: `+` on two
 *  STRINGs is a type error here because IEC has no string `+`, only CONCAT. Accepting it
 *  would compile in the simulator and fail to build on every target. */
export function isString(t: ScalarType): boolean {
  return isStringType(t)
}

/** What to write where a STRING meets a WSTRING: the two never mix, and each conversion is named. */
export function stringMixFix(a: ScalarType, b: ScalarType): string {
  if (isCharacter(a) || isCharacter(b) || a === 'USTRING' || b === 'USTRING') return `${a} and ${b} need an explicit text conversion`
  return `a STRING and a WSTRING do not mix (convert one side: ${a}_TO_${b}(...) or ${b}_TO_${a}(...))`
}

/**
 * The calendar types: DATE, TIME_OF_DAY (TOD) and DATE_AND_TIME (DT). Like TIME they are milliseconds, and
 * like TIME they are not numbers: they compare with their own kind only, and the arithmetic IEC defines
 * on them is its own table (a TOD plus a TIME is a TOD, a DT minus a DT is a TIME, and nothing else).
 *   - DATE: midnight UTC of the day, in ms since 1970-01-01 (always a whole number of days)
 *   - TOD:  ms since midnight, 0 up to (not including) 24 h
 *   - DT:   ms since 1970-01-01 00:00:00
 * No conversion to or from a number exists here: the reference compilers disagree on the unit
 * (MATIEC counts every one of them in seconds; STruC++ counts a DATE in days and a TOD or DT in
 * milliseconds), as measured, see docs/st-conformance.md.
 */
export function isCalendar(t: ScalarType): boolean {
  return t === 'DATE' || t === 'TOD' || t === 'DT' || t === 'LDATE' || t === 'LTOD' || t === 'LDT'
}

/** One day in the short calendar and duration types. */
const MS_PER_DAY = 86_400_000
/** The last instant a DATE or DT holds: 2106-02-07-06:28:15, the end of a 32-bit unsigned count of seconds
 *  since 1970. This engine's documented range, and the narrowest a target gives them (MATIEC's is wider). */
const CALENDAR_MAX_MS = 4_294_967_295_000

/** Why a calendar value is outside what its type holds, or null when it fits. */
export function calendarRangeError(t: ScalarType, ms: number): string | null {
  if (Number.isNaN(ms)) return `${t} result is not a number`
  if (t === 'TOD') return ms >= 0 && ms < MS_PER_DAY ? null : `TIME_OF_DAY ${ms < 0 ? 'before midnight' : 'past midnight'}: a TOD holds 00:00:00 up to 24:00:00`
  const name = t === 'DATE' ? 'DATE' : 'DATE_AND_TIME'
  if (ms < 0) return `${name} before 1970-01-01, which a target's ${t} cannot hold`
  if (ms > CALENDAR_MAX_MS) return `${name} past 2106-02-07-06:28:15, which a target's ${t} cannot hold`
  return null
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** Seconds as a literal writes them: whole ones padded to two digits, a fraction in milliseconds after. */
function secondsText(msOfMinute: number): string {
  const whole = Math.floor(msOfMinute / 1000)
  const frac = msOfMinute - whole * 1000
  if (frac === 0) return pad2(whole)
  // three digits of milliseconds, and the digits below a millisecond only when there are some
  const digits = String(Number((frac / 1000).toFixed(9))).slice(2)
  return `${pad2(whole)}.${digits.padEnd(3, '0')}`
}

/** `D#2024-02-28`, `TOD#23:59:59.500`, `DT#2024-02-28-12:00:00`: the literal a calendar value is written
 *  as. Whole seconds are spelled as IEC 61131-3's literal forms (which MATIEC, the oracle, prints the same way); a
 *  fraction is in milliseconds, three places (MATIEC prints six). */
export function calendarToString(t: ScalarType, ms: number): string {
  if (t === 'TOD') {
    const h = Math.floor(ms / 3_600_000)
    const m = Math.floor((ms % 3_600_000) / 60_000)
    return `TOD#${pad2(h)}:${pad2(m)}:${secondsText(ms % 60_000)}`
  }
  const day = Math.floor(ms / MS_PER_DAY)
  const d = new Date(day * MS_PER_DAY) // (a Date as a calendar only: the day came from the program)
  const date = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
  if (t === 'DATE') return `D#${date}`
  return `DT#${date}-${calendarToString('TOD', ms - day * MS_PER_DAY).slice('TOD#'.length)}`
}

const DATE_SHAPE = /^(\d{1,4})-(\d{1,2})-(\d{1,2})$/
const TOD_SHAPE = /^(\d{1,2}):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/
const DT_SHAPE = /^(\d{1,4})-(\d{1,2})-(\d{1,2})-(\d{1,2}):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/

/**
 * Read a calendar literal's body (what follows `D#`, `TOD#` or `DT#`) into milliseconds, or say why it is
 * not one: `2024-02-28`, `23:59:59.5`, `2024-02-28-12:00:00`. The date must exist (no 30 February), the
 * hour is 0-23, and the value must be one a target holds.
 */
export function parseCalendar(t: ScalarType, body: string): number | { error: string } {
  const ms = calendarParts(t, body)
  if (typeof ms !== 'number') return ms
  const why = calendarRangeError(t, ms)
  return why === null ? ms : { error: why }
}

function calendarParts(t: ScalarType, body: string): number | { error: string } {
  const m = (t === 'DATE' ? DATE_SHAPE : t === 'TOD' ? TOD_SHAPE : DT_SHAPE).exec(body)
  if (!m) {
    const example = t === 'DATE' ? 'a date such as D#2024-02-28' : t === 'TOD' ? 'a time of day such as TOD#23:59:59.5' : 'a date and time such as DT#2024-02-28-12:00:00'
    return { error: `expected ${example}` }
  }
  return calendarComponents(t, m.slice(1))
}

function calendarComponents(t: ScalarType, m: (number | string)[]): number | { error: string } {
  let ms = 0
  let at = 0
  if (t !== 'TOD') {
    const [y, mo, d] = [Number(m[0]), Number(m[1]), Number(m[2])]
    at = 3
    const day = Date.UTC(y, mo - 1, d)
    const back = new Date(day)
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return { error: `${m[0]}-${m[1]}-${m[2]} is not a date` }
    ms = day
  }
  if (t !== 'DATE') {
    const [h, mi, sec] = [Number(m[at]), Number(m[at + 1]), Number(m[at + 2])]
    if (h > 23) return { error: `hour ${h} is not 0 to 23` }
    if (mi > 59) return { error: `minute ${mi} is not 0 to 59` }
    if (sec >= 60) return { error: `second ${m[at + 2]} is not below 60` }
    ms += h * 3_600_000 + mi * 60_000 + Math.round(sec * 1_000_000) / 1000
  }
  return ms
}

/** Only the whole seconds go through the shared UTC calendar parser. */
export function parseLongCalendar(t: LongTime, body: string): bigint | { error: string } {
  const dot = body.indexOf('.')
  const seconds = dot < 0 ? body : body.slice(0, dot)
  const frac = dot < 0 ? '' : body.slice(dot + 1)
  if (dot >= 0 && (t === 'LDATE' || !/^\d{1,9}$/.test(frac))) return { error: `${t} needs ${t === 'LDATE' ? 'a date without a fraction' : 'one to nine fractional second digits'}` }
  const ms = calendarParts(t === 'LDATE' ? 'DATE' : t === 'LTOD' ? 'TOD' : 'DT', seconds)
  if (typeof ms !== 'number') return ms
  const ns = BigInt(ms) * NS_PER_MS + BigInt(frac.padEnd(9, '0'))
  const error = longRangeError(t, ns)
  return error ? { error } : ns
}

export function longTimeText(t: LongTime, ns: bigint): string {
  if (t === 'LTIME') return longDurationText(ns)
  const seconds = Number(ns / 1_000_000_000n) * 1000
  const text = calendarToString(t === 'LDATE' ? 'DATE' : t === 'LTOD' ? 'TOD' : 'DT', seconds)
  const fraction = (ns % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '')
  return `L${text}${fraction ? '.' + fraction : ''}`
}

/** Coerce a number into its IEC type: integers wrap to their bit width (two's complement),
 *  REAL rounds to single precision. LREAL / BOOL pass through, and so does a 64-bit integer type, whose values are
 *  bigints held by {@link wrap64}. */
export function wrap(t: ScalarType, x: number): number {
  switch (t) {
    case 'SINT': return (x << 24) >> 24 // i8
    case 'INT': return (x << 16) >> 16 // i16
    case 'DINT': return x | 0 // i32
    case 'USINT': case 'BYTE': return x & 0xff // u8
    case 'UINT': case 'WORD': return x & 0xffff // u16
    case 'UDINT': case 'DWORD': return x >>> 0 // u32
    case 'REAL': return Math.fround(x) // f32 - IEC REAL is single precision
    default: return x // LREAL (f64) / BOOL
  }
}

/** Widening rank for mixed-type expressions. The unsigned/bit-string types sit a half
 *  step above their signed same-width partner so a signed/unsigned mix resolves the same
 *  way regardless of operand order - to the unsigned type, keeping mask arithmetic like
 *  `w AND 255` in bit-string semantics. (IEC doesn't define the mix; this is our rule.) */
const RANK: Record<ScalarType, number> = {
  BOOL: 0,
  SINT: 1, USINT: 1.25, BYTE: 1.5,
  INT: 2, UINT: 2.25, WORD: 2.5,
  DINT: 3, UDINT: 3.25, DWORD: 3.5,
  LINT: 3.6, ULINT: 3.7, LWORD: 3.8,
  REAL: 4, LREAL: 5,
  // TIME, the calendar types and STRING never participate in a widening mix - the checker
  // rejects those operand pairs before widen() is reached. Present only so the table stays total.
  TIME: 6,
  DATE: 6.25, TOD: 6.5, DT: 6.75,
  LTIME: 6, LDATE: 6.25, LTOD: 6.5, LDT: 6.75,
  STRING: 7, WSTRING: 7.5, USTRING: 7.6, CHAR: 7, WCHAR: 7.5, UCHAR: 7.6,
}

/** The wider of two scalar types - the result type of a mixed binary expression. */
export function widen(a: ScalarType, b: ScalarType): ScalarType {
  return RANK[a] >= RANK[b] ? a : b
}

/** Round to the nearest integer, ties to even - the IEC rule for REAL->integer conversion. */
export function roundEven(x: number): number {
  const f = Math.floor(x)
  const d = x - f
  if (d < 0.5) return f
  if (d > 0.5) return f + 1
  return f % 2 === 0 ? f : f + 1
}

function utf8Width(ch: string): number {
  const code = ch.codePointAt(0)!
  if (code >= 0xd800 && code <= 0xdfff) throw new Error('invalid Unicode scalar value')
  return code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
}

/** The units counted against a string's capacity, in bytes for USTRING. */
export function codeUnits(text: string, type: ScalarType | undefined): number {
  if (type !== 'USTRING') return text.length
  let length = 0
  for (const ch of text) length += utf8Width(ch)
  return length
}

/** Cut a string to a declared `STRING[n]` capacity. Every target truncates silently. */
export function strLimit(s: string, maxLen: number | undefined, type?: ScalarType): string {
  if (isCharacter(type)) {
    const code = s.codePointAt(0) ?? 0
    const limit = type === 'CHAR' ? 255 : type === 'WCHAR' ? 65535 : 0x10ffff
    return code > limit || (code >= 0xd800 && code <= 0xdfff) ? '?' : String.fromCodePoint(code)
  }
  if (type === 'USTRING') {
    // The arena stores JS code units. The declared bound counts UTF-8 bytes.
    let left = maxLen ?? Infinity
    let end = 0
    for (const ch of s) {
      left -= utf8Width(ch)
      if (left < 0) break
      end += ch.length
    }
    return s.slice(0, end)
  }
  return maxLen !== undefined && s.length > maxLen ? s.slice(0, maxLen) : s
}

/** Format a duration (ms) as an IEC duration literal - `T#1s500ms`. */
export function timeToString(ms: number): string {
  if (!Number.isFinite(ms)) return 'T#0ms'
  const sign = ms < 0 ? '-' : ''
  let rest = Math.abs(ms)
  const parts: string[] = []
  const units: [number, string][] = [[86_400_000, 'd'], [3_600_000, 'h'], [60_000, 'm'], [1000, 's']]
  for (const [size, suffix] of units) {
    const n = Math.floor(rest / size)
    if (n > 0) {
      parts.push(`${n}${suffix}`)
      rest -= n * size
    }
  }
  // a sub-millisecond remainder survives as a fractional ms component rather than
  // vanishing, because this engine's ET is not floored to whole ms (a known divergence)
  if (rest > 0 || parts.length === 0) parts.push(`${Number(rest.toFixed(6))}ms`)
  return `T#${sign}${parts.join('')}`
}

/** The numeric view of a value. A STRING never reaches here in a checked program - the
 *  checker rejects string operands everywhere arithmetic is possible - so the 0 is a
 *  total-function fallback, and no program should rely on it as a coercion. */
export function num(v: Value): number {
  return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : typeof v === 'string' ? 0 : v ? 1 : 0
}

const MAX_CALL_DEPTH = 64
export const CALL_DEPTH_MESSAGE = `method calls nested deeper than ${MAX_CALL_DEPTH}: a method that calls itself without end?`

/** The fault for dereferencing a REF_TO that is NULL, or calling through an interface that refers to no instance: the
 *  scan stops, as a controller stops on an access through nothing. Word for word the same in every engine. */
export function unboundMessage(kind: 'ref' | 'iface'): string {
  return kind === 'ref' ? 'a REF_TO that is NULL was dereferenced (give it a reference with REF() first)' : 'a method was called through an interface that refers to no instance (assign it one first)'
}

export function bool(v: Value): boolean {
  return typeof v === 'boolean' ? v : typeof v === 'string' ? v.length > 0 : typeof v === 'bigint' ? v !== 0n : v !== 0
}

/** The string view of a value, for the string library's arguments (checker-guaranteed). */
export function str(v: Value): string {
  return typeof v === 'string' ? v : String(v)
}

/** A typed counter's plain counter and the type it counts in (`CTUD_LINT`: CTUD, LINT); null for any other block. */
export function typedCounter(fb: string): { kind: 'CTU' | 'CTD' | 'CTUD'; type: ScalarType } | null {
  const m = /^(CTU|CTD|CTUD)_(DINT|LINT|UDINT|ULINT)$/.exec(fb)
  return m ? { kind: m[1] as 'CTU' | 'CTD' | 'CTUD', type: m[2] as ScalarType } : null
}

/** One entry per typed counter, each made from its plain counter and its type. */
export function forTypedCounters<T>(of: (kind: 'CTU' | 'CTD' | 'CTUD', type: ScalarType) => T): Record<TypedCounter, T> {
  return Object.fromEntries(TYPED_COUNTERS.map((name) => {
    const c = typedCounter(name)!
    return [name, of(c.kind, c.type)]
  })) as Record<TypedCounter, T>
}

const AXIS_KERNEL_INPUTS = ['CMD', 'P', 'V', 'A', 'D', 'BUF', 'LIMITS', 'LIMITPOS', 'LIMITNEG', 'LIMITDEC'] as const
/** Output order matches the axis record in typed/layout.ts. */
export const AXIS_KERNEL_OUTPUTS: Readonly<Record<string, ScalarType>> = {
  CMDID: 'DINT', CURCMD: 'DINT', DONECMD: 'DINT', QLO: 'DINT', QHI: 'DINT', STATE: 'INT', X: 'LREAL', VEL: 'LREAL', ERR: 'INT', POWERED: 'BOOL', HOMED: 'BOOL',
}

/** Positional arguments follow the declaration order, excluding named aliases. */
export const FB_POSITIONAL: Record<FbType, readonly string[]> = {
  ...forTypedCounters((kind) => ({ CTU: ['CU', 'R', 'PV'], CTD: ['CD', 'LD', 'PV'], CTUD: ['CU', 'CD', 'R', 'LD', 'PV'] })[kind]),
  AXIS_KERNEL: AXIS_KERNEL_INPUTS,
  TON: ['IN', 'PT'],
  TOF: ['IN', 'PT'],
  TP: ['IN', 'PT'],
  RTC: ['IN', 'PDT'],
  R_TRIG: ['CLK'],
  F_TRIG: ['CLK'],
  CTU: ['CU', 'R', 'PV'],
  CTD: ['CD', 'LD', 'PV'],
  CTUD: ['CU', 'CD', 'R', 'LD', 'PV'],
  SR: ['S1', 'R'],
  RS: ['S', 'R1'],
  MUTEX: [],
  SEMA: ['CLAIM', 'RELEASE'],
}

/** The declared TYPE of each builtin FB input. Without this a call site could pass
 *  anything - `PT := 5` would quietly mean 5 milliseconds where the author meant seconds,
 *  and on a real compiler it would not build at all. */
export const FB_INPUT_TYPES: Record<FbType, Readonly<Record<string, ScalarType>>> = {
  // a typed counter's inputs are its plain counter's, with PV of the type it names
  ...forTypedCounters((kind, type): Record<string, ScalarType> => ({ ...(kind === 'CTD' ? { CD: 'BOOL', LD: 'BOOL' } : kind === 'CTU' ? { CU: 'BOOL', R: 'BOOL', RESET: 'BOOL' } : { CU: 'BOOL', CD: 'BOOL', R: 'BOOL', RESET: 'BOOL', LD: 'BOOL' }), PV: type })),
  AXIS_KERNEL: { CMD: 'INT', P: 'LREAL', V: 'LREAL', A: 'LREAL', D: 'LREAL', BUF: 'BOOL', LIMITS: 'BOOL', LIMITPOS: 'LREAL', LIMITNEG: 'LREAL', LIMITDEC: 'LREAL' },
  TON: { IN: 'BOOL', PT: 'TIME' },
  TOF: { IN: 'BOOL', PT: 'TIME' },
  TP: { IN: 'BOOL', PT: 'TIME' },
  RTC: { IN: 'BOOL', PDT: 'DT' },
  R_TRIG: { CLK: 'BOOL' },
  F_TRIG: { CLK: 'BOOL' },
  CTU: { CU: 'BOOL', R: 'BOOL', RESET: 'BOOL', PV: 'INT' },
  CTD: { CD: 'BOOL', LD: 'BOOL', PV: 'INT' },
  CTUD: { CU: 'BOOL', CD: 'BOOL', R: 'BOOL', RESET: 'BOOL', LD: 'BOOL', PV: 'INT' },
  SR: { S1: 'BOOL', R: 'BOOL', SET1: 'BOOL', RESET: 'BOOL' },
  RS: { S: 'BOOL', R1: 'BOOL', SET: 'BOOL', RESET1: 'BOOL' },
  MUTEX: {},
  SEMA: { CLAIM: 'BOOL', RELEASE: 'BOOL' },
}

/** Type of a function-block output member, or null if the FB has no such output. */
export function fbMemberType(fb: FbType, member: string): ScalarType | null {
  const counter = typedCounter(fb)
  if (counter) return member === 'CV' ? counter.type : fbMemberType(counter.kind, member)
  if (fb === 'AXIS_KERNEL') return AXIS_KERNEL_OUTPUTS[member] ?? null
  if (fb === 'MUTEX') return member === 'OWNER' || member === 'LOCK_COUNT' ? 'UDINT' : null
  if (fb === 'SEMA') return member === 'BUSY' ? 'BOOL' : null
  if (fb === 'RTC' && member === 'CDT') return 'DT'
  if (member === 'Q1' && (fb === 'SR' || fb === 'RS')) return 'BOOL'
  if (member === 'Q' && fb !== 'CTUD' && fb !== 'SR' && fb !== 'RS') return 'BOOL'
  if (member === 'ET' && (fb === 'TON' || fb === 'TOF' || fb === 'TP')) return 'TIME'
  if (member === 'CV' && (fb === 'CTU' || fb === 'CTD' || fb === 'CTUD')) return 'INT'
  if ((member === 'QU' || member === 'QD') && fb === 'CTUD') return 'BOOL'
  return null
}
