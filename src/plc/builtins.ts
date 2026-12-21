// Standard function names, signatures and type rules for PLC source tools.
// The Rust compiler emits the operations that execute during a scan.

import { codeUnits, is64, isBitString, isCalendar, isInt, isReal, isString, isTime, stringMixFix, widen } from './runtime'
import { isCharacter, isStringType, SCALAR_TYPES, StError } from './types'
import type { Expr, ScalarType, SourcePos } from './types'
import { isLongTime } from './longTime'
import { UNARY_LIBRARY, unaryResult } from './libraryConversions'
import { BYTE_DECODERS, BYTE_ENCODERS } from './stringBytes'
import { SYNC_OPERATIONS } from './synchronization'
import { compiler, scalarId, type RustCompiler } from './rustCompiler'

const DAY_FIELDS = ['YEAR', 'MONTH', 'DAY']
const CLOCK_FIELDS = ['HOUR', 'MINUTE', 'SECOND', 'MILLISECOND']
const CALENDAR_BUILDERS: Readonly<Record<string, { inputs: string[]; ret: ScalarType }>> = {
  CONCAT_DATE: { inputs: DAY_FIELDS, ret: 'DATE' },
  CONCAT_LDATE: { inputs: DAY_FIELDS, ret: 'LDATE' },
  CONCAT_TOD: { inputs: CLOCK_FIELDS, ret: 'TOD' },
  CONCAT_LTOD: { inputs: CLOCK_FIELDS, ret: 'LTOD' },
  CONCAT_DT: { inputs: [...DAY_FIELDS, ...CLOCK_FIELDS], ret: 'DT' },
  CONCAT_LDT: { inputs: [...DAY_FIELDS, ...CLOCK_FIELDS], ret: 'LDT' },
}

/**
 * Time and date functions with two operands and one operator. The short forms from the 2nd edition
 * are cross-checked against MATIEC. `MUL_TIME` and `DIV_TIME` are the 3rd edition's names for
 * `MULTIME` and `DIVTIME` (STruC++ accepts both spellings, MATIEC only the old one). `null` as the second
 * operand type means any number: a duration scales by an integer or a real.
 */
const TIME_FUNCTIONS: Readonly<Record<string, { args: [ScalarType, ScalarType | null]; ret: ScalarType; op: '+' | '-' | '*' | '/' }>> = {
  ADD_TIME: { args: ['TIME', 'TIME'], ret: 'TIME', op: '+' },
  SUB_TIME: { args: ['TIME', 'TIME'], ret: 'TIME', op: '-' },
  MULTIME: { args: ['TIME', null], ret: 'TIME', op: '*' },
  MUL_TIME: { args: ['TIME', null], ret: 'TIME', op: '*' },
  DIVTIME: { args: ['TIME', null], ret: 'TIME', op: '/' },
  DIV_TIME: { args: ['TIME', null], ret: 'TIME', op: '/' },
  ADD_TOD_TIME: { args: ['TOD', 'TIME'], ret: 'TOD', op: '+' },
  ADD_DT_TIME: { args: ['DT', 'TIME'], ret: 'DT', op: '+' },
  SUB_TOD_TIME: { args: ['TOD', 'TIME'], ret: 'TOD', op: '-' },
  SUB_DT_TIME: { args: ['DT', 'TIME'], ret: 'DT', op: '-' },
  SUB_DATE_DATE: { args: ['DATE', 'DATE'], ret: 'TIME', op: '-' },
  SUB_TOD_TOD: { args: ['TOD', 'TOD'], ret: 'TIME', op: '-' },
  SUB_DT_DT: { args: ['DT', 'DT'], ret: 'TIME', op: '-' },
  // a DATE and a TIME_OF_DAY are the two halves of a DATE_AND_TIME, so joining them is a sum
  CONCAT_DATE_TOD: { args: ['DATE', 'TOD'], ret: 'DT', op: '+' },
  CONCAT_DATE_LTOD: { args: ['DATE', 'LTOD'], ret: 'LDT', op: '+' },
  ADD_LTIME: { args: ['LTIME', 'LTIME'], ret: 'LTIME', op: '+' },
  SUB_LTIME: { args: ['LTIME', 'LTIME'], ret: 'LTIME', op: '-' },
  MUL_LTIME: { args: ['LTIME', null], ret: 'LTIME', op: '*' },
  DIV_LTIME: { args: ['LTIME', null], ret: 'LTIME', op: '/' },
  ADD_LTOD_LTIME: { args: ['LTOD', 'LTIME'], ret: 'LTOD', op: '+' },
  ADD_LDT_LTIME: { args: ['LDT', 'LTIME'], ret: 'LDT', op: '+' },
  SUB_LTOD_LTIME: { args: ['LTOD', 'LTIME'], ret: 'LTOD', op: '-' },
  SUB_LDT_LTIME: { args: ['LDT', 'LTIME'], ret: 'LDT', op: '-' },
  SUB_LDATE_LDATE: { args: ['LDATE', 'LDATE'], ret: 'LTIME', op: '-' },
  SUB_LTOD_LTOD: { args: ['LTOD', 'LTOD'], ret: 'LTIME', op: '-' },
  SUB_LDT_LDT: { args: ['LDT', 'LDT'], ret: 'LTIME', op: '-' },
  CONCAT_LDATE_LTOD: { args: ['LDATE', 'LTOD'], ret: 'LDT', op: '+' },
}

/** The fixed-name builtins (the conversion family `X_TO_Y` is recognised separately). */
const FN_NAMES = new Set<string>([
  'LOWER_BOUND', 'UPPER_BOUND',
  ...Object.keys(BYTE_DECODERS), ...Object.keys(BYTE_ENCODERS),
  'ABS', 'MIN', 'MAX', 'LIMIT', 'SEL', 'MUX',
  'SQRT', 'LN', 'LOG', 'EXP', 'EXPT', 'SIN', 'COS', 'TAN', 'ASIN', 'ACOS', 'ATAN',
  'TRUNC', 'SHL', 'SHR', 'ROL', 'ROR',
  // functional forms of the operators. Rare to write by hand, but generated and imported
  // code is full of them, and without these such a program will not load.
  'ADD', 'SUB', 'MUL', 'DIV', 'MOVE',
  'GT', 'GE', 'EQ', 'LE', 'LT', 'NE',
  // the string library. Positions are 1-based (IEC), and the whole set is CONCAT-centric
  // because IEC has no string `+` - see runtime.ts for the clamping rules.
  'LEN', 'LEN_MAX', 'LEN_CODE_UNIT', 'LEFT', 'RIGHT', 'MID', 'CONCAT', 'INSERT', 'DELETE', 'REPLACE', 'FIND',
  // BCD is an encoding carried in a bit string, not a scalar type, so these two cannot be
  // spelled by the generic `<src>_TO_<dst>` rule below and have to be named here.
  'BCD_TO_INT', 'INT_TO_BCD',
  ...Object.keys(UNARY_LIBRARY),
  // the time and date library (IEC Table 30), each one an operator of the calendar table below
  ...Object.keys(TIME_FUNCTIONS),
  ...Object.keys(CALENDAR_BUILDERS),
])


/**
 * The calendar operators: IEC's table of time functions written as `+` and `-`, and nothing beyond it.
 * Measured against MATIEC: it builds every pair below and refuses every other, TIME on the LEFT
 * of a `+` and a DATE plus a TIME included ("Data type mismatch for '+' expression"). A TOD or DT result
 * is checked against its range by the generated scan body.
 */
const CALENDAR_OPERATORS: Readonly<Record<string, ScalarType>> = {
  'TOD + TIME': 'TOD',
  'DT + TIME': 'DT',
  'TOD - TIME': 'TOD',
  'DT - TIME': 'DT',
  'DATE - DATE': 'TIME',
  'TOD - TOD': 'TIME',
  'DT - DT': 'TIME',
  'LTOD + LTIME': 'LTOD',
  'LDT + LTIME': 'LDT',
  'LTOD - LTIME': 'LTOD',
  'LDT - LTIME': 'LDT',
  'LDATE - LDATE': 'LTIME',
  'LTOD - LTOD': 'LTIME',
  'LDT - LDT': 'LTIME',
}

/** The type of `lt op rt` where one side is a calendar type, or why it has none. */
export function calendarOperatorType(op: string, lt: ScalarType, rt: ScalarType): { t: ScalarType } | { error: string } {
  const t = CALENDAR_OPERATORS[`${lt} ${op} ${rt}`]
  if (t) return { t }
  if (isLongTime(lt) || isLongTime(rt)) return { error: `${lt} ${op} ${rt} is not defined. Add or subtract an LTIME from an LTOD or LDT, or subtract two calendar values of the same type` }
  if (op === '+' && lt === 'DATE' && rt === 'TIME') return { error: 'a DATE has no time of day to add a TIME to; make it a DT first: CONCAT_DATE_TOD(d, TOD#00:00:00) + t' }
  if (op === '+' && isTime(lt) && isCalendar(rt)) return { error: `write the ${rt} first: ${rt} + TIME` }
  if (op === '+' || op === '-') {
    return { error: `${lt} ${op} ${rt} is not defined; the calendar sums are a TOD or DT plus or minus a TIME, and the difference of two DATEs, TODs or DTs` }
  }
  return { error: `${op} is not defined on ${isCalendar(lt) ? lt : rt}` }
}

/** A conversion into or out of a calendar type exists only where IEC and both reference compilers agree on
 *  what it means: to and from STRING (the literal), and a DT taken apart. Why any other one does not. */
function calendarConversionError(src: ScalarType, dst: ScalarType): string | null {
  if (isCharacter(src) || isCharacter(dst)) {
    if (isString(src) && isString(dst)) return null
    const other = isCharacter(src) ? dst : src
    if (!['BYTE', 'WORD', 'DWORD', 'USINT', 'UINT', 'UDINT'].includes(other)) return `${src}_TO_${dst} needs an unsigned character code or text`
    return null
  }
  if (!isCalendar(src) && !isCalendar(dst)) return null
  if (src === dst || isString(src) || isString(dst)) return null
  if (isLongTime(src) || isLongTime(dst)) {
    const from = src.replace(/^L/, '')
    const to = dst.replace(/^L/, '')
    if (from === to || (from === 'DT' && (to === 'DATE' || to === 'TOD'))) return null
    return `${src}_TO_${dst} does not exist. Convert between the same calendar types or take the date or time of day from a timestamp`
  }
  if (src === 'DT' && (dst === 'DATE' || dst === 'TOD')) return null
  if (isTime(src) || isTime(dst)) return `${src}_TO_${dst} does not exist: a duration and a point in time are different things (tod - TOD#00:00:00 is a TOD's TIME since midnight)`
  if (dst === 'DT' && isCalendar(src)) return `${src}_TO_DT does not exist: join a DATE and a TOD with CONCAT_DATE_TOD`
  if (isCalendar(src) && isCalendar(dst)) return `${src}_TO_${dst} does not exist: a ${dst} is taken from a DT (DT_TO_${dst})`
  const cal = isCalendar(src) ? src : dst
  return `${src}_TO_${dst} is not portable: the reference compilers count a ${cal} in different units (${CALENDAR_UNITS[cal]}); ${CALENDAR_INSTEAD[cal]}`
}

/**
 * A conversion reads text of the kind its name says. `STRING_TO_INT(w)` on a WSTRING, or `INT_TO_STRING(w)`, would
 * otherwise carry a WSTRING into a STRING with no conversion written. Why the argument is refused, or null.
 */
function textKindError(src: ScalarType, dst: ScalarType, arg: ScalarType): string | null {
  if (isCharacter(src) && arg !== src) return `${src}_TO_${dst} needs ${src}, got ${arg}`
  if (isCharacter(dst) && !isString(src) && !isInt(arg)) return `${src}_TO_${dst} needs a character code, got ${arg}`
  if (!isString(arg) || arg === src || (!isString(src) && arg === 'STRING' && !isCharacter(dst))) return null
  return `${src}_TO_${dst} converts from ${src}, got ${arg}${isString(src) ? ` (write ${arg}_TO_${src}(...) first)` : ''}`
}

// Measured (docs/st-conformance.md, "Dates and times of day"): MATIEC by its execute oracle,
// STruC++ 0.6.2 by building its output and running it. No number is portable, and neither is TIME_TO_DINT
// (MATIEC counts whole seconds), so each spelling keeps the value in its own type. Each was run on STruC++:
// its DATE difference is a count of days compared against a TIME, so a DATE is only compared.
const CALENDAR_UNITS: Record<string, string> = {
  DATE: 'MATIEC in seconds since 1970, STruC++ in days',
  TOD: 'MATIEC in seconds since midnight, STruC++ in milliseconds',
  DT: 'MATIEC in seconds since 1970, STruC++ in milliseconds',
}
const CALENDAR_INSTEAD: Record<string, string> = {
  DATE: 'keep it a DATE and compare it with a DATE literal: d >= D#2024-03-01',
  TOD: 'keep it a TOD and compare it with a TOD literal: t >= TOD#06:00:00',
  DT: 'keep it a DT, and for an interval subtract two and compare the TIME with a TIME literal: now - started >= T#5m',
}

/** Variadic arithmetic: `ADD(a, b, c)`. The operator's own type rules decide the result. */
const VARIADIC_ARITH: Record<string, '+' | '*'> = { ADD: '+', MUL: '*' }
/** Binary arithmetic: `SUB(a, b)`. */
const BINARY_ARITH: Record<string, '-' | '/'> = { SUB: '-', DIV: '/' }
/** Comparison chains: IEC's `GT(a, b, c)` means `a > b AND b > c`. */
const COMPARISONS: Record<string, string> = { GT: '>', GE: '>=', EQ: '===', LE: '<=', LT: '<', NE: '!==' }

/** Every builtin function name, for editor highlighting / autocomplete (conversions excluded - open-ended). */
export const BUILTIN_FUNCTIONS: readonly string[] = [...FN_NAMES].sort()
/** ST also accepts statements and calls that operate on block instances. */
export const ST_FUNCTIONS: readonly string[] = [...BUILTIN_FUNCTIONS, 'ASSERT', ...SYNC_OPERATIONS].sort()

/** Cache scalar conversion names and failed lookups for repeated source queries. */
const convCache = new Map<string, { src: ScalarType; dst: ScalarType } | null>()
function parseConv(name: string): { src: ScalarType; dst: ScalarType } | null {
  let r = convCache.get(name)
  if (r === undefined) {
    r = parseConvUncached(name)
    convCache.set(name, r)
  }
  return r
}
/** The types a conversion's name spells (`DINT_TO_LREAL`), or null for any other function. */
export const numericConversion = (name: string): { src: ScalarType; dst: ScalarType } | null => parseConv(name)
function parseConvUncached(name: string): { src: ScalarType; dst: ScalarType } | null {
  // the calendar types' long names spell the same conversions: DATE_AND_TIME_TO_TIME_OF_DAY is DT_TO_TOD
  const m = name.replace(/DATE_AND_TIME/g, 'DT').replace(/TIME_OF_DAY/g, 'TOD').match(/^([A-Z]+)_TO_([A-Z]+)$/)
  if (!m) return null
  const src = m[1] as ScalarType
  const dst = m[2] as ScalarType
  const scalars = SCALAR_TYPES as readonly string[]
  return scalars.includes(src) && scalars.includes(dst) ? { src, dst } : null
}

/** The extensible standard functions: any number of inputs, named `IN1`, `IN2`, ... (`MUX`'s are `IN0`, ...
 *  after its selector `K`). Every other one has the fixed parameters `STANDARD_PARAMS` lists, or just `IN`. */
const EXTENSIBLE = new Set(['ADD', 'MUL', 'MAX', 'MIN', 'CONCAT', 'GT', 'GE', 'EQ', 'LE', 'LT'])
const STANDARD_PARAMS: Readonly<Record<string, readonly string[]>> = {
  LOWER_BOUND: ['ARR', 'DIM'], UPPER_BOUND: ['ARR', 'DIM'],
  LIMIT: ['MN', 'IN', 'MX'],
  SEL: ['G', 'IN0', 'IN1'],
  SHL: ['IN', 'N'], SHR: ['IN', 'N'], ROL: ['IN', 'N'], ROR: ['IN', 'N'],
  LEFT: ['IN', 'L'], RIGHT: ['IN', 'L'],
  MID: ['IN', 'L', 'P'], DELETE: ['IN', 'L', 'P'],
  INSERT: ['IN1', 'IN2', 'P'],
  REPLACE: ['IN1', 'IN2', 'L', 'P'],
  FIND: ['IN1', 'IN2'],
  SUB: ['IN1', 'IN2'], DIV: ['IN1', 'IN2'], NE: ['IN1', 'IN2'], EXPT: ['IN1', 'IN2'],
  ...Object.fromEntries(Object.keys(TIME_FUNCTIONS).map((n) => [n, ['IN1', 'IN2']])),
  ...Object.fromEntries(Object.entries(CALENDAR_BUILDERS).map(([n, def]) => [n, def.inputs])),
}

/**
 * A standard function's formal inputs in order, as a call and a ladder box both name them: the one pin table (the
 * ladder's boxes, its catalogue and PLCopen read it from here). An extensible function lists its first two and takes
 * more on the same stem (ADD: IN1, IN2, IN3...; MUX: K, IN0, IN1, IN2...). Assumes `isBuiltinFunc(name)`.
 */
export function standardInputs(name: string): { inputs: readonly string[]; extensible: boolean } {
  if (name === 'MUX') return { inputs: ['K', 'IN0', 'IN1'], extensible: true }
  if (EXTENSIBLE.has(name)) return { inputs: ['IN1', 'IN2'], extensible: true }
  return { inputs: STANDARD_PARAMS[name] ?? ['IN'], extensible: false }
}

/** The 2nd-edition spellings the 3rd renamed (MULTIME is MUL_TIME): still read, never offered. */
export const SUPERSEDED_FUNCTIONS: ReadonlySet<string> = new Set(['MULTIME', 'DIVTIME'])

/** Every `<src>_TO_<dst>` conversion that exists: each pair of scalar types this engine converts between (a
 *  calendar type only where `calendarConversionError` allows it). Generated, so there is no list of them to keep. */
export function conversionNames(): string[] {
  const out: string[] = []
  for (const src of SCALAR_TYPES) {
    for (const dst of SCALAR_TYPES) if (src !== dst && calendarConversionError(src, dst) === null) out.push(`${src}_TO_${dst}`)
  }
  return out
}

/** Intern formal names locally. A numbered extensible input keeps its ordinal so Rust
 *  can distinguish a gap from an unknown pin without receiving the source text. */
function orderedPins(rust: RustCompiler, name: string, inputs: readonly string[], extensible: boolean, names: readonly string[]): number[] | undefined {
  const mode = name === 'MUX' ? 2 : extensible ? 1 : name === 'LOWER_BOUND' || name === 'UPPER_BOUND' ? 3 : 0
  const symbols = new Map<string, number>()
  const pin = (input: string): number => {
    const key = input.toUpperCase()
    if (extensible && /^IN(0|[1-9]\d*)$/.test(key)) return Math.min(0x7fffffff, Number(key.slice(2)) + 1)
    if (!symbols.has(key)) symbols.set(key, 0x80000000 + symbols.size)
    return symbols.get(key)!
  }
  const packet = new Uint32Array(4 + inputs.length + names.length)
  packet.set([11, 0, mode, inputs.length])
  inputs.forEach((input, i) => { packet[4 + i] = pin(input) })
  names.forEach((input, i) => { packet[4 + inputs.length + i] = pin(input) })
  const result = rust.plan(packet)
  if (result.length) return Array.from(result, index => index - 1)
}

// Overload groups in engine/plc-compiler/src/standard.rs. Fixed input and result
// signatures travel with the request so the catalog stays in one place.
const STANDARD_GROUP: Readonly<Record<string, number>> = {
  MOVE: 1, ABS: 2, MIN: 3, MAX: 3, LIMIT: 4, SEL: 5, MUX: 6,
  SQRT: 7, LN: 7, LOG: 7, EXP: 7, SIN: 7, COS: 7, TAN: 7, ASIN: 7, ACOS: 7, ATAN: 7,
  EXPT: 8, TRUNC: 9, SHL: 10, SHR: 10, ROL: 10, ROR: 10, BCD_TO_INT: 11, INT_TO_BCD: 12,
  LEN: 13, LEN_MAX: 14, LEN_CODE_UNIT: 14, FIND: 15, LEFT: 16, RIGHT: 16, MID: 17, DELETE: 17,
  INSERT: 18, REPLACE: 19, CONCAT: 20, ADD: 21, SUB: 22, MUL: 23, DIV: 24,
  GT: 25, GE: 25, EQ: 25, LE: 25, LT: 25, NE: 25,
}

const OMITTED = 0xffffffff
function standardTypes(rust: RustCompiler, name: string, types: readonly (ScalarType | null)[], defaults: boolean, first?: Expr): Uint32Array | undefined {
  let group = STANDARD_GROUP[name]
  let a = 0, b = 0, c = 0
  if (group === 14) {
    const capacity = first && 'maxLen' in first ? first.maxLen : undefined
    a = first?.node === 'str' ? codeUnits(first.value, first.t) : capacity ?? 0
    b = first && name === 'LEN_MAX' && capacity === undefined ? 1 : 0
  } else if (!group) {
    const builder = CALENDAR_BUILDERS[name]
    const tf = TIME_FUNCTIONS[name]
    const cv = parseConv(name)
    const unary = UNARY_LIBRARY[name]
    if (builder) {
      group = 26
      a = builder.inputs.length
      b = scalarId[builder.ret]
    } else if (tf) {
      group = 27
      a = scalarId[tf.args[0]]
      b = tf.args[1] ? scalarId[tf.args[1]] : OMITTED
      c = scalarId[tf.ret]
    } else if (cv) {
      group = 28
      a = scalarId[cv.src]
      b = scalarId[cv.dst]
    } else if (unary) {
      group = 29
      a = unary.input ? scalarId[unary.input] : OMITTED
      b = scalarId[unary.result]
      c = unary.input ? 0 : unary.op === 'convert' ? 3 : unary.op === 'validBcd' || unary.op === 'unpack' ? 2 : 1
    } else return
  }
  const packet = new Uint32Array(6 + types.length)
  packet.set([11, defaults ? 1 : 2, group, a, b, c])
  for (let i = 0; i < types.length; i++) {
    const t = types[i]
    if (t === undefined || (t !== null && scalarId[t] === undefined)) return
    packet[6 + i] = t === null ? OMITTED : scalarId[t]
  }
  const result = rust.plan(packet)
  if (result.length) return result
}

/**
 * A formal call of a standard function (`LIMIT(MN := 0, IN := x, MX := 10)`), as the positions of the
 * arguments given: `order[k]` is the index, among the arguments as written, of the one that goes in place
 * `k`, or -1 for an omitted input. Extensible inputs run through the highest named one, including gaps.
 */
export function orderStandardArgs(name: string, names: readonly string[], reject: (message: string) => never): number[] {
  const { inputs, extensible } = standardInputs(name)
  const rust = compiler()
  const planned = rust && orderedPins(rust, name, inputs, extensible, names)
  if (planned) return planned
  const fail = (why: string): never => reject(`'${name}' ${why}`)
  const given = new Map<number, number>()
  let count = name === 'MUX' ? 2 : inputs.length
  names.forEach((n, k) => {
    const pin = n.toUpperCase()
    const i = extensible && /^IN(0|[1-9]\d*)$/.test(pin)
      ? Number(pin.slice(2)) + (name === 'MUX' ? 1 : -1)
      : inputs.indexOf(pin)
    if (i < 0) fail(`has no input '${pin}' (its inputs are ${inputs.join(', ')}${extensible ? ', ...' : ''})`)
    if (given.has(i)) fail(`input '${pin}' is given twice`)
    given.set(i, k)
    count = Math.max(count, i + 1)
  })
  // Bound the number of synthetic expressions a short input like IN999999999 can request.
  if (count - names.length > 256) fail('cannot omit more than 256 inputs')
  if ((name === 'LOWER_BOUND' || name === 'UPPER_BOUND') && count !== names.length) fail('requires an array and a dimension')
  return Array.from({ length: count }, (_, i) => given.get(i) ?? -1)
}

/** Fill holes after checking the supplied arguments. The resulting call goes through the same type
 *  checks and execution paths as one with the defaults written out. */
export function defaultStandardArgs(name: string, order: number[], args: Expr[], pos: SourcePos): Expr[] {
  const rust = compiler()
  const planned = rust && standardTypes(rust, name, order.map(k => k < 0 ? null : args[k]!.t!), true)
  const pins = standardInputs(name).inputs
  const selector = name === 'SEL' || name === 'MUX'
  const values = planned ? [] : order.slice(selector ? 1 : 0).flatMap(k => k < 0 ? [] : [args[k]!.t!])
  const common = values.length ? values.reduce(widen) : undefined
  const first = args[order[0]!]?.t
  const duration = values.some(isTime)
  function omittedType(i: number): ScalarType | undefined {
    const tf = TIME_FUNCTIONS[name]
    if (tf) return tf.args[i] ?? 'INT'
    if (CALENDAR_BUILDERS[name]) return 'INT'
    if (selector && i === 0) return name === 'SEL' ? 'BOOL' : 'INT'
    switch (name) {
      case 'SHL': case 'SHR': case 'ROL': case 'ROR': case 'EXPT':
        return i === 0 ? undefined : 'INT'
      case 'LEFT': case 'RIGHT': case 'MID': case 'DELETE': case 'INSERT': case 'REPLACE': case 'FIND':
        return pins[i] === 'L' || pins[i] === 'P' ? 'INT' : values.find(isString)
      case 'MUL': case 'DIV':
        if (duration) return 'INT'
        break
      case 'ADD': case 'SUB':
        // A duration alone on the right doesn't distinguish a duration from a timestamp on the left.
        if (i === 0 && duration) return undefined
        if (first && isCalendar(first) && first !== 'DATE' && first !== 'LDATE') {
          // A timestamp minus a duration and a difference of two timestamps have different result types.
          return name === 'SUB' ? undefined : isLongTime(first) ? 'LTIME' : 'TIME'
        }
        break
    }
    return common
  }
  return order.map((k, i): Expr => {
    if (k >= 0) return args[k]!
    const t = planned ? SCALAR_TYPES[planned[i]!] : omittedType(i)
    if (!t) throw new StError(`'${name}' cannot infer the type of omitted input '${pins[i]}'`, pos, name.length)
    if (t === 'BOOL') return { node: 'bool', value: false, t, pos }
    if (isStringType(t)) return { node: 'str', value: isCharacter(t) ? '\0' : '', declared: t, t, pos }
    return { node: 'num', value: 0, real: isReal(t), declared: t, t, pos, ...(is64(t) ? { big: '0' } : {}) }
  })
}

/** True when `name` is a standard function (so the checker resolves it as a builtin, not a user FUNCTION). */
export function isBuiltinFunc(name: string): boolean {
  return FN_NAMES.has(name) || parseConv(name) !== null
}

// ---- numeric type rules (widening shared with the expression checker via runtime.widen) ----

function arity(name: string, got: number, min: number, max: number, pos: SourcePos): void {
  if (got >= min && got <= max) return
  const want = min === max ? `${min}` : max === Infinity ? `at least ${min}` : `${min}..${max}`
  throw new StError(`'${name}' expects ${want} argument(s), got ${got}`, pos, name.length)
}
/** ABS and the arithmetic forms: a number or a duration, never a BOOL, a STRING or a date. */
function needNum(name: string, t: ScalarType, pos: SourcePos): ScalarType {
  if (t === 'BOOL' || isString(t) || isCalendar(t)) throw new StError(`'${name}' needs a numeric argument`, pos, name.length)
  return t
}

/**
 * ADD, SUB, MUL and DIV on durations and dates follow the corresponding operators.
 * ADD chains left to right. A duration scales by a plain number.
 */
function timeArithType(name: string, op: '+' | '-' | '*' | '/', types: ScalarType[], pos: SourcePos): ScalarType {
  const fail = (why: string): never => {
    throw new StError(`'${name}': ${why}`, pos, name.length)
  }
  if (op === '+' || op === '-') {
    arity(name, types.length, 2, op === '-' ? 2 : Infinity, pos)
    return types.reduce((acc, t) => {
      if (isCalendar(acc) || isCalendar(t)) {
        const r = calendarOperatorType(op, acc, t)
        return 'error' in r ? fail(r.error) : r.t
      }
      const duration = isTime(acc) ? acc : t
      return isTime(acc) && acc === t ? acc : fail(`${op} needs both operands to be ${duration}, got ${acc} and ${t}`)
    })
  }
  if (types.some(isCalendar)) fail(`${op} is not defined on ${types.find(isCalendar)}`)
  const durations = types.filter(isTime).length
  const numbers = types.filter((t) => (isInt(t) || isReal(t)) && !isBitString(t)).length
  const scales = op === '*' ? durations === 1 && numbers === types.length - 1 : types.length === 2 && isTime(types[0]!) && numbers === 1
  if (!scales) fail(op === '*' ? 'a duration is multiplied by plain numbers only, one duration at a time' : 'a duration is divided by a plain number only')
  return types.find(isTime)!
}

/** Durations and dates are ordered, but each only against its own kind: `MAX(tod, t)` means nothing, and
 *  widening would silently pick one of the two. */
function sameTimeKind(name: string, types: ScalarType[], pos: SourcePos): void {
  const timed = types.find((t) => isTime(t) || isCalendar(t))
  if (timed !== undefined && types.some((t) => t !== timed)) {
    throw new StError(`'${name}' mixes ${timed} with ${types.find((t) => t !== timed)}; every argument must be ${timed}`, pos, name.length)
  }
}
/** MIN / MAX / LIMIT are generic over ordered values in IEC (ANY_ELEMENTARY), so a
 *  duration and a string are both fine - only BOOL, which has no useful order, is not. */
function needOrdered(name: string, t: ScalarType, pos: SourcePos): ScalarType {
  if (t === 'BOOL') throw new StError(`'${name}' needs ordered (numeric, TIME or STRING) arguments`, pos, name.length)
  return t
}
/** The string library takes STRING (or WSTRING) where it says STRING - no silent stringification. */
function needString(name: string, t: ScalarType, pos: SourcePos): ScalarType {
  if (isCharacter(t)) throw new StError(`'${name}' takes a string. Convert ${t} to ${t.replace('CHAR', 'STRING')} first`, pos, name.length)
  if (!isString(t)) throw new StError(`'${name}' needs a STRING argument (write ${t}_TO_STRING(...))`, pos, name.length)
  return t
}
/** Every text among a call's arguments is of one kind: all STRING or all WSTRING. Answers that kind. */
function oneStringKind(name: string, types: ScalarType[], pos: SourcePos): ScalarType {
  const strings = types.filter(isString)
  const other = strings.find((t) => t !== strings[0])
  if (other !== undefined) throw new StError(`'${name}': ${stringMixFix(other, strings[0]!)}`, pos, name.length)
  return strings[0] ?? 'STRING'
}
/** A set of operand types is usable together only if STRING is all-or-nothing, and of one kind. The kind, or null. */
function uniformStrings(name: string, types: ScalarType[], pos: SourcePos): ScalarType | null {
  const strings = types.filter(isString).length
  if (strings === 0) return null
  if (strings !== types.length) throw new StError(`'${name}' mixes STRING and non-STRING arguments`, pos, name.length)
  return oneStringKind(name, types, pos)
}
/** The REAL math set is defined on numbers only - a duration has no square root. */
function needArith(name: string, t: ScalarType, pos: SourcePos): ScalarType {
  if (t === 'BOOL' || isTime(t) || isCalendar(t)) throw new StError(`'${name}' needs a numeric argument`, pos, name.length)
  return t
}
function needInt(name: string, t: ScalarType, pos: SourcePos): ScalarType {
  if (!isInt(t)) throw new StError(`'${name}' needs an integer argument`, pos, name.length)
  return t
}
/** A real function's result is its input's type (IEC's ANY_REAL). An integer, which is read as a real, gives a REAL. */
const realOf = (t: ScalarType): ScalarType => (t === 'LREAL' ? 'LREAL' : 'REAL')
/** The arguments of a call that its result's type follows (a power's base, SEL's and MUX's inputs without the selector),
 *  or null for a function whose result has a type of its own. */
export function typedByArgs<T>(name: string, args: readonly T[]): readonly T[] | null {
  switch (name) {
    case 'SQRT': case 'LN': case 'LOG': case 'EXP':
    case 'SIN': case 'COS': case 'TAN': case 'ASIN': case 'ACOS': case 'ATAN':
    case 'ABS': case 'MIN': case 'MAX': case 'LIMIT': case 'MOVE':
      return args
    case 'EXPT': return args.slice(0, 1)
    case 'SEL': case 'MUX': return args.slice(1)
    default: return VARIADIC_ARITH[name] || BINARY_ARITH[name] ? args : null
  }
}
/** The shifts and rotates take a bit string to operate on (IEC's ANY_BIT), not a number. */
function needBits(name: string, t: ScalarType, pos: SourcePos): ScalarType {
  if (!isBitString(t)) {
    throw new StError(`'${name}' shifts a bit string; '${t}' is a number (convert it: ${t}_TO_WORD(...))`, pos, name.length)
  }
  return t
}
/** SEL/MUX result: all-BOOL stays BOOL, all-STRING stays STRING (all-WSTRING, WSTRING), all-numeric widens;
 *  mixing the kinds is an error (widen() would otherwise pick one and lose the other). */
function combineSelectands(name: string, types: ScalarType[], pos: SourcePos): ScalarType {
  if (types.every((t) => t === 'BOOL')) return 'BOOL'
  if (types.some((t) => t === 'BOOL')) throw new StError(`'${name}' branches must be the same kind`, pos, name.length)
  const text = uniformStrings(name, types, pos)
  if (text) return text
  sameTimeKind(name, types, pos)
  return types.reduce(widen)
}

/** Validate a builtin call's arguments and return its result type. Assumes `isBuiltinFunc(name)`. */
export function builtinResultType(name: string, argTypes: ScalarType[], pos: SourcePos, first?: Expr): ScalarType {
  if (BYTE_ENCODERS[name]) throw new StError(`assign ${name} directly to a one-dimensional ARRAY OF BYTE`, pos)
  if (BYTE_DECODERS[name]) throw new StError(`${name} needs a one-dimensional ARRAY OF BYTE`, pos)
  if (name === 'LOWER_BOUND' || name === 'UPPER_BOUND') throw new StError(`${name} requires an array and a dimension`, pos)
  // Rejections use the source-aware checks below for the original diagnostic and span.
  const rust = compiler()
  const planned = rust && standardTypes(rust, name, argTypes, false, first)
  if (planned) return SCALAR_TYPES[planned[0]!]!
  const cv = parseConv(name)
  if (cv) {
    arity(name, argTypes.length, 1, 1, pos)
    const why = calendarConversionError(cv.src, cv.dst) ?? textKindError(cv.src, cv.dst, argTypes[0]!)
    if (why !== null) throw new StError(why, pos, name.length)
    const arg = argTypes[0]!
    if ((isLongTime(cv.src) || isLongTime(cv.dst) || isLongTime(arg)) && cv.src !== arg &&
        (isCalendar(cv.src) || isTime(cv.src) || isString(cv.src) || isCalendar(arg) || isTime(arg) || isString(arg))) {
      throw new StError(`${name} needs ${cv.src}, got ${arg}`, pos, name.length)
    }
    return cv.dst
  }
  const n = argTypes.length
  const unary = UNARY_LIBRARY[name]
  if (unary) {
    arity(name, n, 1, 1, pos)
    const arg = argTypes[0]!
    const t = unaryResult(name, unary, arg, pos)
    if (unary.op === 'convert') {
      const why = calendarConversionError(arg, t)
      if (why) throw new StError(why, pos, name.length)
    }
    return t
  }
  const builder = CALENDAR_BUILDERS[name]
  if (builder) {
    arity(name, n, builder.inputs.length, builder.inputs.length, pos)
    argTypes.forEach((t, i) => {
      if (!isInt(t) || isBitString(t)) throw new StError(`'${name}' ${builder.inputs[i]} needs an integer, got ${t}`, pos, name.length)
    })
    return builder.ret
  }
  const tf = TIME_FUNCTIONS[name]
  if (tf) {
    arity(name, n, 2, 2, pos)
    tf.args.forEach((want, i) => {
      const got = argTypes[i]!
      const ok = want === null ? (isInt(got) || isReal(got)) && !isBitString(got) : got === want
      if (!ok) throw new StError(`'${name}' ${i === 0 ? 'IN1' : 'IN2'} needs ${want ?? 'a number'}, got ${got}`, pos, name.length)
    })
    return tf.ret
  }
  // an operator's functional form over durations and dates takes the operator's own rules
  if ((VARIADIC_ARITH[name] || BINARY_ARITH[name]) && argTypes.some((t) => isTime(t) || isCalendar(t))) {
    return timeArithType(name, VARIADIC_ARITH[name] ?? BINARY_ARITH[name]!, argTypes, pos)
  }
  switch (name) {
    case 'ABS':
      arity(name, n, 1, 1, pos)
      return needNum(name, argTypes[0]!, pos)
    case 'MIN':
    case 'MAX':
    case 'LIMIT':
      arity(name, n, name === 'LIMIT' ? 3 : 2, name === 'LIMIT' ? 3 : Infinity, pos)
      argTypes.forEach((t) => needOrdered(name, t, pos))
      sameTimeKind(name, argTypes, pos)
      return uniformStrings(name, argTypes, pos) ?? argTypes.reduce(widen)
    case 'SEL':
      arity(name, n, 3, 3, pos)
      if (argTypes[0] !== 'BOOL') throw new StError(`'SEL' selector (1st arg) must be BOOL`, pos, name.length)
      return combineSelectands(name, [argTypes[1]!, argTypes[2]!], pos)
    case 'MUX':
      arity(name, n, 2, Infinity, pos)
      needInt(name, argTypes[0]!, pos)
      return combineSelectands(name, argTypes.slice(1), pos)
    case 'SQRT': case 'LN': case 'LOG': case 'EXP':
    case 'SIN': case 'COS': case 'TAN': case 'ASIN': case 'ACOS': case 'ATAN':
      arity(name, n, 1, 1, pos)
      return realOf(needArith(name, argTypes[0]!, pos))
    case 'EXPT':
      arity(name, n, 2, 2, pos)
      argTypes.forEach((t) => needArith(name, t, pos))
      return realOf(argTypes[0]!) // of IN1: the exponent may be any number
    case 'TRUNC':
      arity(name, n, 1, 1, pos)
      needArith(name, argTypes[0]!, pos)
      return 'DINT'
    case 'SHL': case 'SHR': case 'ROL': case 'ROR':
      // IEC: IN is ANY_BIT, N is ANY_INT. Shifting a signed integer is not defined -
      // there is no arithmetic-vs-logical question to answer, because the operand is a bit
      // string or it is not an operand at all. MATIEC refuses `SHR(anInt, 1)`.
      arity(name, n, 2, 2, pos)
      needBits(name, argTypes[0]!, pos)
      needInt(name, argTypes[1]!, pos)
      return argTypes[0]!
    // IEC's BCD pair. `BCD_TO_INT` reads a bit string (that is where packed BCD lives) and
    // `INT_TO_BCD` produces one; WORD is the result width because INT is 16 bits, which is
    // the pairing Annex F's `weigh` and `gravel` examples both assume.
    case 'BCD_TO_INT':
      arity(name, n, 1, 1, pos)
      needBits(name, argTypes[0]!, pos)
      if (is64(argTypes[0])) throw new StError(`'${name}' reads a BYTE, WORD or DWORD; an INT holds four digits (convert it: LWORD_TO_WORD(...))`, pos, name.length)
      return 'INT'
    case 'INT_TO_BCD':
      arity(name, n, 1, 1, pos)
      needInt(name, argTypes[0]!, pos)
      return 'WORD'
    case 'MOVE':
      arity(name, n, 1, 1, pos)
      return argTypes[0]! // MOVE is the assignment operator as a function: type in, type out
    // ---- string library (IEC Table 26). Lengths/positions are ordinary integers. Each takes STRING or WSTRING,
    // never the two together, and answers the kind it was given. ----
    case 'LEN_MAX': case 'LEN_CODE_UNIT': {
      arity(name, n, 1, 1, pos)
      needString(name, argTypes[0]!, pos)
      const capacity = first && 'maxLen' in first ? first.maxLen : undefined
      if (first && name === 'LEN_MAX' && capacity === undefined) throw new StError('LEN_MAX needs a string with a declared capacity', first.pos)
      const length = first?.node === 'str' ? codeUnits(first.value, first.t) : capacity
      return length !== undefined && length > 32767 ? 'DINT' : 'INT'
    }
    case 'LEN':
      arity(name, n, 1, 1, pos)
      needString(name, argTypes[0]!, pos)
      return 'INT'
    case 'FIND':
      arity(name, n, 2, 2, pos)
      argTypes.forEach((t) => needString(name, t, pos))
      oneStringKind(name, argTypes, pos)
      return 'INT'
    case 'LEFT':
    case 'RIGHT':
      arity(name, n, 2, 2, pos)
      needInt(name, argTypes[1]!, pos)
      return needString(name, argTypes[0]!, pos)
    case 'MID':
    case 'DELETE':
      arity(name, n, 3, 3, pos)
      needInt(name, argTypes[1]!, pos)
      needInt(name, argTypes[2]!, pos)
      return needString(name, argTypes[0]!, pos)
    case 'INSERT':
      arity(name, n, 3, 3, pos)
      needString(name, argTypes[0]!, pos)
      needString(name, argTypes[1]!, pos)
      needInt(name, argTypes[2]!, pos)
      return oneStringKind(name, argTypes, pos)
    case 'REPLACE':
      arity(name, n, 4, 4, pos)
      needString(name, argTypes[0]!, pos)
      needString(name, argTypes[1]!, pos)
      needInt(name, argTypes[2]!, pos)
      needInt(name, argTypes[3]!, pos)
      return oneStringKind(name, argTypes, pos)
    case 'CONCAT':
      arity(name, n, 2, Infinity, pos)
      argTypes.forEach((t) => needString(name, t, pos))
      return oneStringKind(name, argTypes, pos)
  }
  if (VARIADIC_ARITH[name]) {
    arity(name, n, 2, Infinity, pos)
    argTypes.forEach((t) => needNum(name, t, pos))
    return argTypes.reduce(widen)
  }
  if (BINARY_ARITH[name]) {
    arity(name, n, 2, 2, pos)
    argTypes.forEach((t) => needNum(name, t, pos))
    return argTypes.reduce(widen)
  }
  if (COMPARISONS[name]) {
    arity(name, n, 2, Infinity, pos)
    sameTimeKind(name, argTypes, pos)
    oneStringKind(name, argTypes, pos)
    return 'BOOL'
  }
  throw new StError(`unknown function '${name}'`, pos, name.length) // unreachable behind isBuiltinFunc
}
