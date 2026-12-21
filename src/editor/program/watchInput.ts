import { WATCH_KIND, watchKind, type WatchValue } from '../../core/watchTable'

export const WIDE_INPUT_HINT = 'Send a 64-bit integer outside the safe integer range as quoted decimal digits.'

/** JSON may already have rounded an integer before the editor sees it.
 * Check the original type before handing the Watch editor a string. */
export function watchInputText(
  watch: Readonly<Record<string, WatchValue>> | null, key: string, value: WatchValue,
  typeOf?: (name: string) => string | undefined,
): string | null {
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0'
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      const kind = watch && watchKind(watch, key)
      if (kind === WATCH_KIND.I64 || kind === WATCH_KIND.U64) return null
      if (kind === undefined && /^(?:LINT|ULINT|LWORD|LTIME|LDATE|LDT|LTOD|LTIME_OF_DAY|LDATE_AND_TIME)$/i.test(typeOf?.(key) ?? '')) return null
    }
  }
  return String(value)
}
