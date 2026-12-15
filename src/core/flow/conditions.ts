import { isWatchWord, watchBit, watchHas, type WatchValue } from '../watchTable'

export type Comparison = '=' | '<>' | '>' | '<' | '>=' | '<='
export type Predicate =
  | { op: 'key'; key: string }
  | { op: 'literal'; value: WatchValue }
  | { op: 'NOT'; arg: Predicate }
  | { op: Comparison | 'AND' | 'OR' | 'XOR'; left: Predicate; right: Predicate }

export type ComparisonRow = { key: string; op: Comparison | 'range'; value: string; upper?: string }

export interface ConditionRule {
  id: string
  logOnly?: boolean
  name?: string
  disabled?: boolean
  once?: boolean
  hold: number
  test: { type: 'time'; seconds: number }
    | { type: 'change' | 'rise' | 'fall'; key: string }
    | { type: 'expression'; source: string; predicate: Predicate; comparison?: { rows: ComparisonRow[]; join: 'AND' | 'OR' } }
}
export type ConditionHit = { kind: 'condition'; t: number; rule: ConditionRule; before?: WatchValue; after?: WatchValue; values?: [string, WatchValue][] }

export function conditionKeys(test: ConditionRule['test']): string[] {
  if (test.type === 'time') return []
  if (test.type !== 'expression') return [test.key]
  const keys = new Set<string>()
  function visit(p: Predicate) {
    if (p.op === 'key') keys.add(p.key)
    else if (p.op === 'NOT') visit(p.arg)
    else if ('left' in p) {
      visit(p.left)
      visit(p.right)
    }
  }
  visit(test.predicate)
  return [...keys]
}

export function sameCondition(a: ConditionRule['test'], b: ConditionRule['test']): boolean {
  if (a.type !== b.type) return false
  if (a.type === 'expression' && b.type === 'expression') return JSON.stringify(a.predicate) === JSON.stringify(b.predicate)
  if (a.type === 'time' && b.type === 'time') return a.seconds === b.seconds
  return 'key' in a && 'key' in b && a.key === b.key
}
type Table = Readonly<Record<string, WatchValue>>

function read(table: Table | undefined, key: string) {
  if (!table) return
  if (watchHas(table, key)) return table[key]
  // Watch rows can also address a single bit of a word.
  const bit = /^(.+)\.([0-9]+)$/.exec(key)
  if (!bit || +bit[2]! >= 64 || !watchHas(table, bit[1]!)) return
  const word = table[bit[1]!]
  return isWatchWord(word) ? watchBit(word, +bit[2]!) : undefined
}

// Unknown operands stay unknown even under negation.
function value(p: Predicate, table?: Table): WatchValue | undefined {
  if (p.op === 'key') return read(table, p.key)
  if (p.op === 'literal') return p.value
  if (p.op === 'NOT') {
    const a = value(p.arg, table)
    return typeof a === 'boolean' ? !a : undefined
  }
  const a = value(p.left, table)
  const b = value(p.right, table)
  if (a === undefined || b === undefined || typeof a !== typeof b) return
  switch (p.op) {
    case '=': return a === b
    case '<>': return a !== b
    case 'AND': return typeof a === 'boolean' ? a && b : undefined
    case 'OR': return typeof a === 'boolean' ? a || b : undefined
    case 'XOR': return typeof a === 'boolean' ? a !== b : undefined
  }
  if (typeof a !== 'number' || typeof b !== 'number') return
  switch (p.op) {
    case '>': return a > b
    case '<': return a < b
    case '>=': return a >= b
    case '<=': return a <= b
  }
}

class Sample {
  previous?: WatchValue
  since?: number
  fired = false

  constructor(public rule: ConditionRule) {}

  step(t: number, table?: Table): ConditionHit | undefined {
    const { rule } = this
    const { test } = rule
    const before = this.previous
    let after: WatchValue | undefined
    let matches: boolean
    if (test.type === 'time') matches = t + 1e-9 >= test.seconds
    else if (test.type === 'expression') matches = value(test.predicate, table) === true
    else {
      after = this.previous = read(table, test.key)
      if (before !== undefined && after !== undefined && !Object.is(before, after)
        && (test.type === 'change' || (typeof before === 'boolean' && after === (test.type === 'rise')))) {
        return { kind: 'condition', rule, before, after, t }
      }
      return
    }
    if (!matches) {
      this.since = undefined
      this.fired = false
      return
    }
    this.since ??= t
    if (this.fired || t - this.since + 1e-9 < rule.hold) return
    this.fired = true
    const values: [string, WatchValue][] = []
    for (const key of conditionKeys(test)) {
      const current = read(table, key)
      if (current !== undefined) values.push([key, current])
    }
    return { kind: 'condition', rule, t: this.since, values }
  }
}

export class ConditionMonitor {
  private samples = new Map<string, Sample>()
  needsWatch = false

  configure(rules: readonly ConditionRule[] = []): void {
    // Renaming a rule or toggling a different one preserves elapsed time.
    const next = new Map<string, Sample>()
    this.needsWatch = false
    for (const rule of rules) {
      if (rule.disabled) continue
      const sample = this.samples.get(rule.id) ?? new Sample(rule)
      sample.rule = rule
      next.set(rule.id, sample)
      if (rule.test.type !== 'time') this.needsWatch = true
    }
    this.samples = next
  }

  step(t: number, table?: Table, log?: (hit: ConditionHit) => void): ConditionHit | undefined {
    if (!this.samples.size) return
    let hit: ConditionHit | undefined
    for (const sample of this.samples.values()) {
      const match = sample.step(t, table)
      if (match && (match.rule.logOnly || !hit)) {
        if (match.rule.logOnly) log?.(match)
        else hit = match
        if (match.rule.once) this.samples.delete(match.rule.id)
      }
    }
    return hit
  }
}
