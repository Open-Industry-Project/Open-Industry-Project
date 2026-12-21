/** Replace [from, to) in the previous source. Offsets are UTF-16 code units. */
export interface SourceEdit {
  from: number
  to: number
  insert: string
}

/** A single replacement can cover several coalesced edits. Keep surrogate
 * pairs together so the replacement also survives a UTF-8 transport. */
export function sourceEdit(previous: string, next: string): SourceEdit {
  let to = previous.length
  if (previous === next) return { from: to, to, insert: '' }
  let end = next.length
  const limit = Math.min(to, end)
  let from = 0
  while (from < limit && previous.charCodeAt(from) === next.charCodeAt(from)) from++
  if (from && (previous.charCodeAt(from - 1) & 0xfc00) === 0xd800) from--
  while (to > from && end > from && previous.charCodeAt(to - 1) === next.charCodeAt(end - 1)) {
    to--
    end--
  }
  if (to < previous.length && (previous.charCodeAt(to) & 0xfc00) === 0xdc00) {
    to++
    end++
  }
  return { from, to, insert: next.slice(from, end) }
}
