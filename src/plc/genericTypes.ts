import { SCALAR_TYPES, type ScalarType } from './types'

const signed = ['SINT', 'INT', 'DINT', 'LINT'] as const
const unsigned = ['USINT', 'UINT', 'UDINT', 'ULINT'] as const
const integers = [...signed, ...unsigned] as const
const reals = ['REAL', 'LREAL'] as const
const numbers = [...integers, ...reals] as const
const durations = ['TIME', 'LTIME'] as const
const strings = ['STRING', 'WSTRING', 'USTRING'] as const
const characters = ['CHAR', 'WCHAR', 'UCHAR'] as const

/** Elementary members of each family. ANY and ANY_DERIVED can also bind to a named type. */
const members = new Map<string, readonly ScalarType[]>([
  ['ANY_NUM', numbers],
  ['ANY_INT', integers],
  ['ANY_SIGNED', signed],
  ['ANY_UNSIGNED', unsigned],
  ['ANY_REAL', reals],
  ['ANY_BIT', ['BOOL', 'BYTE', 'WORD', 'DWORD', 'LWORD']],
  ['ANY_DURATION', durations],
  ['ANY_MAGNITUDE', [...numbers, ...durations]],
  ['ANY_DATE', ['DATE', 'TOD', 'DT', 'LDATE', 'LTOD', 'LDT']],
  ['ANY_STRING', strings],
  ['ANY_CHAR', characters],
  ['ANY_CHARS', [...strings, ...characters]],
  ['ANY_ELEMENTARY', SCALAR_TYPES],
  ['ANY_DERIVED', []],
  ['ANY', SCALAR_TYPES],
])

export const GENERIC_FAMILIES: readonly string[] = [...members.keys()]

export function genericMembers(name: string): readonly ScalarType[] | undefined {
  return members.get(name.toUpperCase())
}
