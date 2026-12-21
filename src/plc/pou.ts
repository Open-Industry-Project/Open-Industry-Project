// Scalar coercion and validation helpers shared by the PLC host adapter and LocalPlcLink.

import { isLongTime, longRangeError, type LongTime } from './longTime'
import { assertInRange, bigOf, bool, is64, isInt, isString, low32, num, roundEven, str, stringToBig, strLimit, tagOfBig, wrap, wrap64 } from './runtime'
import type { Range, ScalarType, SourcePos, TagValue, Value } from './types'

/** Longer arrays are read by index from the snapshot, keeping the list of watch keys small. */
export const WATCH_ARRAY_MAX = 512

/** A stored value as a surface answers it: a scalar, a 64-bit integer as number or decimal text, or undefined. */
export const tagOf = (v: unknown): TagValue | undefined => (typeof v === 'bigint' ? tagOfBig(v) : isTagValue(v) ? v : undefined)

function isTagValue(v: unknown): v is TagValue {
  return typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string'
}

export function coerceScalar(type: ScalarType, v: Value, maxLen?: number): Value {
  if (type === 'BOOL') return bool(v)
  if (isString(type)) return strLimit(str(v), maxLen, type)
  if (is64(type)) return coerce64(type, v)
  if (isInt(type)) {
    if (typeof v === 'bigint') return wrap(type, low32(v))
    return wrap(type, roundEven(num(v)))
  }
  return wrap(type, num(v))
}

function coerce64(type: ScalarType, v: Value): bigint {
  if (typeof v === 'bigint') return wrap64(type, v)
  if (typeof v === 'number') return wrap64(type, bigOf(Number.isInteger(v) ? v : roundEven(v)))
  if (typeof v === 'string') return wrap64(type, stringToBig(v))
  return v ? 1n : 0n
}

function widthOf(t: ScalarType): (x: number) => number {
  switch (t) {
    case 'SINT': return (x) => (x << 24) >> 24
    case 'INT': return (x) => (x << 16) >> 16
    case 'DINT': return (x) => x | 0
    case 'USINT': case 'BYTE': return (x) => x & 0xff
    case 'UINT': case 'WORD': return (x) => x & 0xffff
    case 'UDINT': case 'DWORD': return (x) => x >>> 0
    default: return (x) => x
  }
}

export function coercerFor(type: ScalarType, maxLen: number | undefined): (v: Value) => Value {
  if (type === 'BOOL') return bool
  if (isString(type)) return (v) => strLimit(str(v), maxLen, type)
  if (is64(type)) return (v) => coerce64(type, v)
  if (isInt(type)) {
    const w = widthOf(type)
    return (v) => {
      const n = typeof v === 'number' ? v : typeof v === 'bigint' ? low32(v) : num(v)
      return w(Number.isInteger(n) ? n : roundEven(n))
    }
  }
  if (type === 'REAL') return (v) => Math.fround(typeof v === 'number' ? v : num(v))
  return (v) => wrap(type, num(v))
}

/** A host write to a long-word integer must be exact, by address or by the declared name. */
export function locatedInteger(address: string, type: ScalarType, value: Value): bigint {
  if ((typeof value === 'number' && !Number.isSafeInteger(value)) || (typeof value === 'string' && !/^[+-]?\d+$/.test(value.trim()))) {
    throw new RangeError(`${address} needs an exact integer. Pass a decimal string for values outside the safe integer range`)
  }
  const n = BigInt(value)
  if (wrap64(type, n) !== n) throw new RangeError(`${address} is outside the range of ${type}`)
  return n
}

/** A configured subrange accepts an exact integer before any conversion to the storage width. */
export function configuredInteger(path: string, range: Range, value: TagValue, pos: SourcePos): TagValue {
  if (typeof value === 'number' ? !Number.isSafeInteger(value) : typeof value !== 'string' || !/^[+-]?\d+$/.test(value.trim())) {
    throw new RangeError(`${path} needs an exact integer`)
  }
  assertInRange(range, value, pos)
  if (typeof value !== 'string') return value
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : value
}

/** Validate the signed nanosecond count before any write in a batch takes effect. */
export function operatorTime(name: string, type: LongTime, value: TagValue): bigint {
  if (typeof value === 'boolean') throw new RangeError(`${name} needs an integer number of nanoseconds`)
  const ns = locatedInteger(name, type, value)
  const error = longRangeError(type, ns)
  if (error) throw new RangeError(`${name}: ${error}`)
  return ns
}

export function scalarBitWidth(type: ScalarType): number {
  switch (type) {
    case 'SINT': case 'USINT': case 'BYTE': return 8
    case 'INT': case 'UINT': case 'WORD': return 16
    case 'DINT': case 'UDINT': case 'DWORD': return 32
    case 'LINT': case 'ULINT': case 'LWORD': return 64
    default: return isLongTime(type) ? 64 : 0
  }
}
