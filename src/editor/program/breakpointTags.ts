import { watchHas, watchKeysOf, type WatchValue } from '../../core/watchTable'
import type { ProgramSurface } from '../../plc/programSurface'
import type { Predicate } from '../../core/flow/conditions'
import { watchNameIndex } from './watchSuggest'
import { defineMessages, t } from '../../core/i18n'

const M = defineMessages('breakpointTags', {
  unknown: 'Unknown watch key “{key}”. Select a variable from the list.',
  bool: 'Use a BOOL variable for this condition.',
  logic: 'Boolean operators require BOOL values.',
  number: 'Ordered comparisons require numbers.',
  mismatch: 'Compare values of the same type.',
  result: 'The condition must return TRUE or FALSE.',
  missing: 'Enter a PLC variable.',
  unsupported: 'This key is unavailable in the running controller.',
})

type Table = Readonly<Record<string, WatchValue>>
type Kind = 'boolean' | 'number' | 'string'
function tagKind(type?: string): Kind | undefined {
  if (!type) return
  if (type === 'BOOL') return 'boolean'
  return type === 'STRING' || type === 'WSTRING' ? 'string' : 'number'
}

export function breakpointTags(surface: ProgramSurface | null, image?: Table | null, aliases?: ReadonlyMap<string, string>) {
  const index = image ? watchNameIndex(watchKeysOf(image))
    : watchNameIndex(surface?.inputs ?? [], surface?.outputs ?? [], surface?.bindable ?? [])
  const names = new Map<string, string>()
  for (let i = 0; i < index.names.length; i++) names.set(index.lower[i]!, index.names[i]!)
  for (const [alias, key] of aliases?.size ? aliases : surface?.aliases ?? []) {
    if (!names.has(alias.toLowerCase())) names.set(alias.toLowerCase(), key)
  }
  for (const [key, info] of Object.entries(surface?.vars ?? {})) {
    if (info.location) names.set(info.location.toLowerCase(), key)
  }
  const inputs = new Set(surface?.inputs)
  const outputs = new Set(surface?.outputs)
  function resolve(raw: string): string | undefined {
    const key = raw.trim()
    const name = names.get(key.toLowerCase())
    if (name) return name
    if (image && watchHas(image, key)) return key
    const bit = /^(.+)\.([0-9]+)$/.exec(key)
    if (!bit) return
    const word = names.get(bit[1]!.toLowerCase())
    if (!word) return
    const type = surface?.vars[word]?.type
    const width = type && /^(LWORD|LINT|ULINT)$/.test(type) ? 64 : type && /^(WORD|INT|UINT)$/.test(type) ? 16
      : type && /^(BYTE|SINT|USINT)$/.test(type) ? 8 : type && /^(DWORD|DINT|UDINT)$/.test(type) ? 32 : 0
    if (Number(bit[2]) < width) return word + '.' + bit[2]
  }
  function type(key: string) {
    if (/\.\d+$/.test(key)) return 'BOOL'
    return surface?.vars[key]?.type
  }
  function kind(key: string): Kind | undefined {
    const declared = tagKind(type(key))
    if (declared) return declared
    if (image && watchHas(image, key)) {
      const v = image[key]
      if (v !== undefined) return typeof v as Kind
    }
  }
  function error(raw: string, edge = false): string | undefined {
    if (!raw.trim()) return t(M.missing)
    const key = resolve(raw)
    if (!key) return t(M.unknown, { key: raw })
    if (image && !watchHas(image, key) && !/\.\d+$/.test(key)) return t(M.unsupported)
    if (edge && kind(key) !== 'boolean') return t(M.bool)
  }
  return { index, resolve, kind, type, error, inputs, outputs }
}

export type BreakpointTags = ReturnType<typeof breakpointTags>

// Resolve names once so the worker reads exact watch keys even for a bare scene alias.
export function checkedPredicate(input: Predicate, tags: BreakpointTags): { predicate?: Predicate; error?: string } {
  let error: string | undefined
  function visit(p: Predicate): Kind | undefined {
    if (p.op === 'literal') return typeof p.value as Kind
    if (p.op === 'key') {
      error ??= tags.error(p.key)
      p.key = tags.resolve(p.key) ?? p.key
      return tags.kind(p.key)
    }
    if (p.op === 'NOT') {
      if (visit(p.arg) !== 'boolean') error ??= t(M.logic)
    } else {
      const a = visit(p.left)
      const b = visit(p.right)
      if (p.op === 'AND' || p.op === 'OR' || p.op === 'XOR') {
        if (a !== 'boolean' || b !== 'boolean') error ??= t(M.logic)
      } else if (a !== b) error ??= t(M.mismatch)
      else if (p.op !== '=' && p.op !== '<>' && a !== 'number') error ??= t(M.number)
    }
    return 'boolean'
  }
  const predicate = structuredClone(input)
  if (visit(predicate) !== 'boolean') error ??= t(M.result)
  return error ? { error } : { predicate }
}
