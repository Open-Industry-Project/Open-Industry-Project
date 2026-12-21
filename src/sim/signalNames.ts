import { hasKeySet, keySetOf, markKeySet } from '../core/watchKeys'
import { watchKeysOf, type WatchValue } from '../core/watchTable'

const layouts = new WeakMap<object, readonly string[]>()

/** Only plain I/O snapshots with a fixed publication order may share this list.
 * A callback or a partial image can change its keys on any call. */
export function signalNames(tags: Readonly<Record<string, WatchValue>>): readonly string[] | undefined {
  if (!hasKeySet(tags)) return
  const key = keySetOf(tags)
  let names = layouts.get(key)
  if (!names) layouts.set(key, names = watchKeysOf(tags))
  return names
}

/** Private values of a wide logic writer. Readers of BehaviorRecord.tags
 * can keep any snapshot, even after the next parts phase. */
export class LogicTags {
  readonly changed: Uint32Array
  count = 0
  private readonly bools: Uint8Array
  private readonly committed: Float64Array
  private saved?: Record<string, WatchValue>

  constructor(readonly initial: Record<string, WatchValue>, readonly names: readonly string[],
    private readonly values: Float64Array) {
    this.changed = new Uint32Array(names.length)
    this.bools = Uint8Array.from(names, name => Number(typeof initial[name] === 'boolean'))
    this.committed = values.slice()
    this.saved = initial
  }

  private read(i: number) { return this.bools[i] ? this.committed[i] !== 0 : this.committed[i]! }

  publish(i: number) {
    this.committed[i] = this.values[i]!
    return this.read(i)
  }

  snapshot(): Record<string, WatchValue> {
    if (this.saved) return this.saved
    const tags: Record<string, WatchValue> = {}
    for (let i = 0; i < this.names.length; i++) tags[this.names[i]!] = this.read(i)
    markKeySet(tags, keySetOf(this.initial))
    return this.saved = tags
  }

  commit(): void {
    this.count = 0
    this.saved = undefined
  }
}
