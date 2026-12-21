import type { TagValue } from '../../plc/types'
import { calendarToString, longTimeText, timeToString } from '../../plc/runtime'
import { isLongTime } from '../../plc/longTime'

/** Format a PLC watch value using its declared IEC type spelling. */
export function formatPlcValue(v: TagValue, type?: string, maxChars = Infinity): string {
  if (typeof v === 'number' && type === 'TIME') return timeToString(v)
  if (typeof v === 'number' && (type === 'DATE' || type === 'TOD' || type === 'DT')) return calendarToString(type, v)
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  const canonical = type === 'LTIME_OF_DAY' ? 'LTOD' : type === 'LDATE_AND_TIME' ? 'LDT' : type
  if (isLongTime(canonical) && (typeof v === 'number' ? Number.isSafeInteger(v) : /^-?\d+$/.test(v))) {
    return longTimeText(canonical, BigInt(v))
  }
  if (typeof v === 'string' && (type === 'LINT' || type === 'ULINT' || type === 'LWORD')) return v
  if (typeof v === 'string') {
    const shown = v.length > maxChars ? `${v.slice(0, maxChars)}...` : v
    const quote = type?.startsWith('WSTRING') || type === 'WCHAR' ? '"' : "'"
    return `${quote}${shown.replace(/\n/g, '$N')}${quote}`
  }
  return Number.isInteger(v) ? String(v) : v.toFixed(3)
}
