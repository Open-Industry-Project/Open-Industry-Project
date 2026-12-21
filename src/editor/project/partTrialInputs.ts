import type { PartPackage } from '../../core/parts/partPackage'

// Each automatic probe runs a separate physics trial for every load. Sample
// the range uniformly, including both endpoints. A named probe can pick any cell.
const MAX_AUTOMATIC_TRIALS = 32

function command(key: string, length?: number, index?: number) {
  const suffix = index === undefined ? '' : `[${index}]`
  const type = length === undefined ? 'BOOL' : `ARRAY[0..${length - 1}] OF BOOL`
  const source = `PROGRAM Main
VAR_OUTPUT Trial0 : ${type}; END_VAR
Trial0${suffix} := TRUE;
END_PROGRAM`
  return { key, label: key + suffix, source }
}

export function trialInputs(pkg: PartPackage, requested?: string) {
  const fields = Object.entries(pkg.params ?? {}).filter(([, p]) =>
    p.type === 'tag' && p.dir === 'in' && (p.stType === undefined || p.stType === 'BOOL'))
  if (requested !== undefined) {
    const subscript = /\[(0|[1-9]\d*)\]$/.exec(requested)
    const key = subscript ? requested.slice(0, subscript.index) : requested
    const index = subscript ? Number(subscript[1]) : undefined
    const field = fields.find(([name]) => name === key)?.[1]
    if (!field) throw Error(`Expected a BOOL input parameter, got "${requested}"`)
    if (field.length === undefined && index !== undefined) throw Error(`"${key}" is a scalar input`)
    if (field.length !== undefined && (index === undefined || index >= field.length))
      throw Error(`"${requested}" needs an index from 0 to ${field.length - 1} on input "${key}"`)
    return { commands: [command(key, field.length, index)], total: 1 }
  }
  const total = fields.reduce((sum, [, p]) => sum + (p.length ?? 1), 0)
  const count = Math.min(total, MAX_AUTOMATIC_TRIALS)
  let first = 0
  let field = 0
  const commands = Array.from({ length: count }, (_, i) => {
    const pos = count < 2 ? 0 : Math.round(i * (total - 1) / (count - 1))
    while (first + (fields[field]![1].length ?? 1) <= pos) {
      first += fields[field]![1].length ?? 1
      field++
    }
    const [key, { length }] = fields[field]!
    return command(key, length, length === undefined ? undefined : pos - first)
  })
  return { commands, total }
}
