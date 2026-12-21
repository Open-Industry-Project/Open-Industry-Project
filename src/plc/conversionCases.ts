// Test vectors for the explicit scalar conversion family. The expected values use the public
// tag representation. Do not compute them with the conversion or formatting code under test.
import { conversionNames } from './builtins'
import { SCALAR_TYPES, type ScalarType, type TagValue } from './types'

const calendars = {
  DATE: ['D#1970-01-02', 86400000],
  TOD: ['TOD#01:02:03', 3723000],
  DT: ['DT#1970-01-02-01:02:03', 90123000],
  LDATE: ['LD#1970-01-02', 86_400_000_000_000],
  LTOD: ['LTOD#01:02:03', 3_723_000_000_000],
  LDT: ['LDT#1970-01-02-01:02:03', 90_123_000_000_000],
} as const

const isCalendar = (t: ScalarType): t is keyof typeof calendars => Object.hasOwn(calendars, t)
const text = (t: ScalarType) => ['STRING', 'WSTRING', 'USTRING'].includes(t)
const character = (t: ScalarType) => ['CHAR', 'WCHAR', 'UCHAR'].includes(t)

function literal(src: ScalarType, dst: ScalarType): string {
  if (isCalendar(src)) return calendars[src][0]
  if (src === 'BOOL') return 'TRUE'
  if (src === 'TIME') return 'T#65ms'
  if (src === 'LTIME') return 'LT#65ns'
  if (character(src)) return src === 'WCHAR' ? 'WCHAR#"A"' : `${src}#'A'`
  if (text(src)) {
    const value = isCalendar(dst) ? calendars[dst][0] : character(dst) ? 'Ab' :
      dst === 'TIME' ? 'T#65ms' : dst === 'LTIME' ? 'LT#65ns' : dst === 'BOOL' ? 'TRUE' : '65'
    return src === 'WSTRING' ? `"${value}"` : `${src}#'${value}'`
  }
  return '65'
}

function expected(src: ScalarType, dst: ScalarType): TagValue {
  if (isCalendar(dst)) return calendars[dst][1]
  if (character(dst)) return 'A'
  if (text(dst)) {
    if (character(src)) return 'A'
    if (isCalendar(src)) return calendars[src][0]
    if (src === 'BOOL') return 'TRUE'
    if (src === 'TIME') return 'T#65ms'
    if (src === 'LTIME') return 'LT#65ns'
    return '65'
  }
  if (dst === 'BOOL') return true
  if (dst === 'LTIME' && src === 'TIME') return 65_000_000
  if (dst === 'TIME' && src === 'LTIME') return 0.000065
  return src === 'BOOL' ? 1 : 65
}

export interface ConversionCase {
  source: ScalarType
  st: string
  checks: { name: string; key: string; expected: TagValue }[]
}

/** One program per source type, with a separate variable for each destination. */
export function conversionCases(): ConversionCase[] {
  const names = new Set(conversionNames())
  return SCALAR_TYPES.map(source => {
    const declarations: string[] = []
    const statements: string[] = []
    const checks: ConversionCase['checks'] = []
    for (const dst of SCALAR_TYPES) {
      const name = `${source}_TO_${dst}`
      if (!names.has(name)) continue
      const key = `out_${dst}`
      declarations.push(`  arg_${dst} : ${source} := ${literal(source, dst)}; ${key} : ${dst};`)
      statements.push(`${key} := ${name}(arg_${dst});`)
      checks.push({ name, key, expected: expected(source, dst) })
    }
    const st = ['VAR', ...declarations, 'END_VAR', ...statements].join('\n')
    return { source, st, checks }
  })
}
