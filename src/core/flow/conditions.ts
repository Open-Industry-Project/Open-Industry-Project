import { beforeValue, observer, writeSample } from '../observationModule'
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

const ruleType = { time: 0, expression: 1, change: 2, rise: 3, fall: 4 }
const instruction = { NOT: 1, '=': 2, '<>': 3, '>': 4, '<': 5, '>=': 6, '<=': 7, AND: 8, OR: 9, XOR: 10 }

export class ConditionMonitor {
  private wasm?: ReturnType<typeof observer>
  private rules: ConditionRule[] = []
  private keys: string[] = []
  private slots = new Map<string, number>()
  private values: (WatchValue | undefined)[] = []

  get needsWatch() { return this.keys.length > 0 }

  /** A replacement controller's first value is a baseline, never a change. */
  resetEdges(): void {
    this.wasm?.reset_edges()
  }

  configure(rules: readonly ConditionRule[] = []): void {
    const previous = new Map(this.rules.map((r, i) => [r.id, i]))
    this.rules = [...new Map(rules.filter(r => !r.disabled).map(r => [r.id, r])).values()]
    this.keys = [...new Set(this.rules.flatMap(r => conditionKeys(r.test)))]
    this.slots = new Map(this.keys.map((key, i) => [key, i]))
    this.values = Array(this.keys.length).fill(undefined)
    if (!this.rules.length) {
      this.wasm = undefined
      return
    }
    const wasm = this.wasm ??= observer()
    const literals: WatchValue[] = []
    const emit = (p: Predicate): void => {
      if (p.op === 'key') wasm.instruction(0, this.slots.get(p.key)!)
      else if (p.op === 'literal') wasm.instruction(0, this.keys.length + literals.push(p.value) - 1)
      else {
        if (p.op === 'NOT') emit(p.arg)
        else { emit(p.left); emit(p.right) }
        wasm.instruction(instruction[p.op], 0)
      }
    }
    wasm.begin_rules()
    for (const rule of this.rules) {
      const { test } = rule
      wasm.add_rule(previous.get(rule.id) ?? -1, ruleType[test.type], 'key' in test ? this.slots.get(test.key)! : 0,
        test.type === 'time' ? test.seconds : 0, rule.hold, !!rule.logOnly, !!rule.once)
      if (test.type === 'expression') emit(test.predicate)
    }
    wasm.init(this.keys.length + literals.length)
    literals.forEach((v, i) => writeSample(wasm, this.keys.length + i, v))
  }

  step(t: number, table?: Table, log?: (hit: ConditionHit) => void): ConditionHit | undefined {
    const wasm = this.wasm
    if (!wasm) return
    for (let i = 0; i < this.keys.length; i++) {
      this.values[i] = read(table, this.keys[i]!)
      writeSample(wasm, i, this.values[i])
    }
    let pause: ConditionHit | undefined
    const count = wasm.monitor(t)
    for (let i = 0; i < count; i++) {
      const rule = this.rules[wasm.hit_rule(i)]!
      const hit: ConditionHit = { rule, t: wasm.hit_time(i), kind: 'condition' }
      if ('key' in rule.test) {
        hit.before = beforeValue(wasm, i)
        hit.after = this.values[this.slots.get(rule.test.key)!]
      } else {
        hit.values = []
        for (const key of conditionKeys(rule.test)) {
          const value = this.values[this.slots.get(key)!]
          if (value !== undefined) hit.values.push([key, value])
        }
      }
      if (rule.logOnly) log?.(hit)
      else pause = hit
    }
    return pause
  }
}
