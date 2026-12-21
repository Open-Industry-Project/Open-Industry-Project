import { arrayIndex, watchHas, watchKeysOf, type WatchValue } from '../../core/watchTable'
import { resolveWatchBit, resolveWatchKey } from '../../core/watchKeys'
import { arrayPort, type ArrayPort } from '../../plc/arrayPorts'
import { watchAliasesOf } from '../../plc/link/plcAliases'
import { isStringType } from '../../plc/types'
import type { ProgramSurface } from '../../plc/programSurface'
import type { Predicate } from '../../core/flow/conditions'
import { suggestWatchNames, watchNameIndex } from './watchSuggest'
import { defineMessages, t } from '../../core/i18n'

const M = defineMessages('breakpointTags', {
  unknown: 'Unknown watch key “{key}”. Select a variable from the list.',
  bool: 'Use a BOOL variable for this condition.',
  index: 'Array index from {lo} to {hi}',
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
  return isStringType(type) ? 'string' : 'number'
}

export function breakpointTags(surface: ProgramSurface | null, image?: Table | null, aliases?: ReadonlyMap<string, string>) {
  const live = watchAliasesOf(aliases)
  const ports = surface?.arrayPorts
  const columns = new Map<string, ArrayPort>()
  // Suggest one valid cell per column. A typed index can select any other cell directly.
  const first = (ports ?? []).map(port => {
    const suffix = port.suffix ?? ''
    for (const base of [port.name, port.alias]) {
      if (base) columns.set((base + '[]' + suffix).toLowerCase(), port)
    }
    return port.name + '[' + port.lo + ']' + suffix
  })
  const index = image ? watchNameIndex(watchKeysOf(image), first)
    : watchNameIndex(surface?.inputs ?? [], surface?.outputs ?? [], surface?.bindable ?? [], first)
  const names = new Map<string, string>()
  for (let i = 0; i < index.names.length; i++) names.set(index.lower[i]!, index.names[i]!)
  for (const [alias, key] of live?.declared?.size ? live.declared : surface?.aliases ?? []) {
    if (!names.has(alias.toLowerCase())) names.set(alias.toLowerCase(), key)
  }
  for (const [key, info] of Object.entries(surface?.vars ?? {})) {
    if (info.location) names.set(info.location.toLowerCase(), key)
  }
  const inputs = new Set(surface?.inputs)
  const outputs = new Set(surface?.outputs)
  function variable(key: string): string | undefined {
    const lower = key.toLowerCase()
    const name = names.get(lower)
    if (name) return name
    const cell = /^([^[]+)\[([^\]]*)\](.*)$/.exec(lower)
    if (cell) {
      const port = columns.get(cell[1] + '[]' + cell[3])
      if (port) {
        const i = arrayIndex(cell[2]!)
        if (i >= port.lo && i <= port.hi) return port.name + '[' + i + ']' + (port.suffix ?? '')
        return
      }
    }
    if (image) return resolveWatchKey(image, key, live, { elementAsSpelled: true }) ?? undefined
  }
  function resolve(raw: string): string | undefined {
    const key = raw.trim()
    const name = variable(key)
    if (name) return name
    const bit = /^(.+)\.([0-9]+)$/.exec(key)
    if (!bit || Number(bit[2]) >= 64) return
    const word = variable(bit[1]!)
    if (!word) return
    const declared = type(word)
    if (!declared && image) return resolveWatchBit(image, word + '.' + bit[2])?.key
    if (!declared) return
    const width = /^(LWORD|LINT|ULINT)$/.test(declared) ? 64 : /^(WORD|INT|UINT)$/.test(declared) ? 16
      : /^(BYTE|SINT|USINT)$/.test(declared) ? 8 : /^(DWORD|DINT|UDINT)$/.test(declared) ? 32 : 0
    if (Number(bit[2]) < width) return word + '.' + Number(bit[2])
  }
  function type(key: string) {
    if (/\.\d+$/.test(key)) return 'BOOL'
    return surface?.vars[key]?.type ?? arrayPort(ports, key)?.type
  }
  function suggest(query: string) {
    if (!query) return { shown: index.names.slice(0, 60), more: Math.max(0, index.names.length - 60) }
    const key = resolve(query)
    const rows = suggestWatchNames(index, query, new Set(key ? [key.toUpperCase()] : []), key ? 59 : 60)
    if (key) rows.shown.unshift(key)
    return rows
  }
  function binding(tag: string, length?: number) {
    if (!length) return resolve(tag)
    const column = columns.get(tag.toLowerCase() + '[]')
    if (column) return column.name
    const first = resolve(tag + '[0]')
    if (first?.endsWith('[0]')) return first.slice(0, -3)
  }
  function describe(key: string) {
    const word = key.replace(/\.\d+$/, '')
    const port = arrayPort(ports, word)
    const group = inputs.has(word) || port?.dir === 'in' ? 'inputs' as const
      : outputs.has(word) || port?.dir === 'out' ? 'outputs' as const : 'internal' as const
    return { key, group, range: port && '[' + port.lo + '..' + port.hi + ']' }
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
    if (!key) {
      const word = raw.trim().toLowerCase().replace(/\.\d+$/, '')
      const port = columns.get(word.includes('[') ? word.replace(/\[[^\]]*\]?/, '[]') : word + '[]')
      if (port && !variable(word)) return t(M.index, { lo: port.lo, hi: port.hi })
      return t(M.unknown, { key: raw })
    }
    if (image && !watchHas(image, key.replace(/\.\d+$/, ''))) return t(M.unsupported)
    if (edge && kind(key) !== 'boolean') return t(M.bool)
  }
  return { index, resolve, kind, type, error, suggest, describe, binding }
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
