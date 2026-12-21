// One-argument operations with a fixed result type. A short TO_* call acquires its input
// type in the checker and then goes through the same conversion as its fully typed spelling.
import { isBitString, isInt, isReal } from './runtime'
import { StError, type ScalarType, type SourcePos } from './types'

type Operation = 'truncate' | 'pack' | 'unpack' | 'convert' | 'valid' | 'validBcd' | 'weekday'
interface Unary {
  op: Operation
  result: ScalarType
  input?: ScalarType
}
const UNSIGNED = ['USINT', 'UINT', 'UDINT', 'ULINT'] as const
const BITS = ['BYTE', 'WORD', 'DWORD', 'LWORD'] as const
const INTEGERS = ['SINT', 'INT', 'DINT', 'LINT', ...UNSIGNED] as const

function signatures(): Record<string, Unary> {
  const entries: Record<string, Unary> = {
    IS_VALID: { op: 'valid', result: 'BOOL' },
    IS_VALID_BCD: { op: 'validBcd', result: 'BOOL' },
    DAY_OF_WEEK: { op: 'weekday', input: 'DATE', result: 'SINT' },
  }
  for (const result of INTEGERS) {
    entries[`TRUNC_${result}`] = { op: 'truncate', result }
    for (const input of ['REAL', 'LREAL'] as const) entries[`${input}_TRUNC_${result}`] = { op: 'truncate', input, result }
  }
  for (const [i, integer] of UNSIGNED.entries()) {
    entries[`BCD_TO_${integer}`] = { op: 'unpack', result: integer }
    entries[`${integer}_TO_BCD`] = { op: 'pack', input: integer, result: BITS[i]! }
    for (const bits of BITS) {
      entries[`${bits}_BCD_TO_${integer}`] = { op: 'unpack', input: bits, result: integer }
      entries[`${integer}_TO_BCD_${bits}`] = { op: 'pack', input: integer, result: bits }
    }
  }
  for (const result of [...INTEGERS, ...BITS, 'REAL', 'LREAL', 'BOOL', 'TIME', 'LTIME', 'DATE', 'TOD', 'DT', 'LDATE', 'LTOD', 'LDT', 'CHAR', 'WCHAR', 'STRING', 'WSTRING'] as const) {
    entries[`TO_${result}`] = { op: 'convert', result }
  }
  return entries
}

export const UNARY_LIBRARY: Readonly<Record<string, Unary>> = signatures()

/** The short conversion must also pass the ordinary <src>_TO_<dst> check. */
export function unaryResult(name: string, fn: Unary, arg: ScalarType, pos: SourcePos): ScalarType {
  let need: string | undefined
  if (fn.input) {
    if (arg !== fn.input) need = fn.input
  } else if (fn.op === 'truncate' || fn.op === 'valid') {
    if (!isReal(arg)) need = 'REAL or LREAL'
  } else if (fn.op === 'validBcd' || fn.op === 'unpack') {
    if (!isBitString(arg)) need = 'BYTE, WORD, DWORD or LWORD'
  } else if (fn.op === 'convert' && (isReal(fn.result) || (isInt(fn.result) && !isBitString(fn.result)))) {
    if (!isReal(arg) && (!isInt(arg) || isBitString(arg))) need = 'a number'
  }
  if (need) throw new StError(`'${name}' needs ${need}, got ${arg}`, pos, name.length)
  return fn.result
}
