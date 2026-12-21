/** Array ports bind one editable base name to zero-based scalar signals. */
export const MAX_PORT_LENGTH = 1_048_576

export function validPortLength(length: unknown): length is number {
  return typeof length === 'number' && Number.isSafeInteger(length) && length > 0 && length <= MAX_PORT_LENGTH
}

export function* portTags(base: string, length?: number) {
  if (!base) return
  if (length === undefined) yield base
  else if (validPortLength(length)) {
    for (let i = 0; i < length; i++) yield base + '[' + i + ']'
  }
}

/** Cross references accept the whole array or a single declared element. */
export function portContains(base: string, length: number | undefined, tag: string): boolean {
  if (base === tag) return true
  if (!base || !length || !tag.startsWith(base + '[') || !tag.endsWith(']')) return false
  const index = tag.slice(base.length + 1, -1)
  return /^(0|[1-9]\d*)$/.test(index) && Number(index) < length
}
