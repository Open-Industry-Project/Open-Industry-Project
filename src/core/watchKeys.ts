// A running program's value table arrives as a new object on every send, and holds the same keys for as long as the
// program is the same. Whatever is derived from the keys alone (a name index, a structure's members) is kept per key
// set, not per table: on a program that publishes half a million values, indexing them took ~830 ms per table.
//
// Whoever replaces the table says which key set the new one has (the sim client, from the worker's count of attached
// programs). A table nobody spoke for is its own key set, so its readers index it as they did before.

import { putWatchValue, watchBit, watchBitWidth, watchElementKey, watchHas, watchKeysOf, watchLists, type WatchValue } from './watchTable'

const keySets = new WeakMap<object, object>()

/** Say that `table` holds exactly the keys of the key set `set` (any object: it is only an identity). */
export function markKeySet(table: object, set: object): void {
  keySets.set(table, set)
}

/** The key set `table` belongs to: what {@link markKeySet} said, else the table itself. */
export function keySetOf(table: object): object {
  return keySets.get(table) ?? table
}

/** Was `table` given a key set by {@link markKeySet}? A reader with a cheaper test of its own uses it when not. */
export function hasKeySet(table: object): boolean {
  return keySets.has(table)
}

/** `table` with `key` set to `value`, in the same key set when the key was already there (a write shown at once). */
export function withWatchValue<V extends WatchValue>(table: Readonly<Record<string, V>>, key: string, value: V): Readonly<Record<string, V>> {
  const had = watchHas(table, key)
  // a copy of a controller's memory takes the value where it is (core/watchTable.ts); an object is copied
  const next = (had ? putWatchValue(table, key, value) : null) ?? { ...table, [key]: value }
  if (had) markKeySet(next, keySetOf(table))
  return next
}

// each key set's names in upper case, made the first time one is asked for in another case than the program's
const folded = new WeakMap<object, Map<string, string>>()

/** A table's listed keys by their upper-cased spelling, one index per key set. */
export function foldedKeysOf(table: Readonly<Record<string, WatchValue>>): ReadonlyMap<string, string> {
  const set = keySetOf(table)
  let names = folded.get(set)
  if (!names) {
    names = new Map()
    for (const key of watchKeysOf(table)) names.set(key.toUpperCase(), key)
    folded.set(set, names)
  }
  return names
}

/** The name a table answers for `name` in any case, or null: names compare without case, and a table's keys do not. */
export function watchNameOf(table: Readonly<Record<string, WatchValue>>, name: string): string | null {
  if (watchHas(table, name)) return name
  return foldedKeysOf(table).get(name.toUpperCase()) ?? null
}

// per key set: what the table gave for each name asked of it without listing it, by the name upper-cased
const askedElements = new WeakMap<object, Map<string, string | null>>()

/** {@link watchElementKey}, kept per key set: a reader asks again on every send. Only a path can be an element. */
function elementKeyOf(table: Readonly<Record<string, WatchValue>>, name: string, upper: string): string | null {
  if (!/[.[]/.test(upper)) return null
  const set = keySetOf(table)
  let asked = askedElements.get(set)
  if (!asked) askedElements.set(set, (asked = new Map()))
  let key = asked.get(upper)
  if (key === undefined) asked.set(upper, (key = watchElementKey(table, name)))
  return key
}

/** The bare names a controller running one program instance answers to (src/plc/DEVICE-IO.md). */
export interface WatchAliases {
  /** bare name -> the variable: the link's own aliases (controller.plcAliases). Only `get` is called, with the name
   *  as given, and only when `instance` is not known: walking an alias table built on demand (plc/link/plcLink.ts
   *  `Aliases`), or asking it for a path inside a variable, builds every alias of the program, about 210,000 entries
   *  and 0.9 s on an 800-part line. */
  readonly aliases?: Pick<ReadonlyMap<string, string>, 'get'> | null
  /** the aliases of the names the program declares (plc/link/plcLink.ts `declaredAliases`): matched in any case,
   *  since they are few enough to index */
  readonly declared?: ReadonlyMap<string, string> | null
  /** the sole program instance's prefix (`Main.`), when the aliases are its: every alias is this prefix and the bare
   *  name, so a name is looked up under it in the table's own index instead of asking `aliases` */
  readonly instance?: string | null
}

/** Where one reader of the table differs from the others on purpose. */
export interface WatchKeyRules {
  /** Take a value the table answers without listing it (watchElementKey) only under the name as spelled, never
   *  without its program instance. Forcing a part's tag sets this: a force never binds by a suffix. */
  readonly elementAsSpelled?: boolean
}

// the declared aliases by their upper-cased spelling, one index per declared map
const declaredFolded = new WeakMap<ReadonlyMap<string, string>, Map<string, string>>()

function declaredInAnyCase(declared: ReadonlyMap<string, string>, upper: string): string | undefined {
  if (declared.size === 0) return undefined
  let m = declaredFolded.get(declared)
  if (!m) {
    m = new Map()
    for (const [bare, target] of declared) if (!m.has(bare.toUpperCase())) m.set(bare.toUpperCase(), target)
    declaredFolded.set(declared, m)
  }
  return m.get(upper)
}

/** The table's own key for `name` in any case, or a value it answers without listing it. */
function ownKeyOf(table: Readonly<Record<string, WatchValue>>, name: string, rules: WatchKeyRules | undefined): string | null {
  // (not watchNameOf: watchHas answers an unlisted element in any case, and the key is the table's own spelling)
  if (watchLists(table, name)) return name
  const upper = name.toUpperCase()
  const listed = foldedKeysOf(table).get(upper)
  if (listed !== undefined) return listed
  const element = elementKeyOf(table, name, upper)
  if (element === null) return null
  return rules?.elementAsSpelled && element.toUpperCase() !== upper ? null : element
}

/**
 * The running program's key for a name someone wrote (a lesson step's tag, an agent's tag, a part's tag field, a name
 * in the program text), or null when the table holds none. In order:
 *
 * 1. the table's own key, in any case (IEC names ignore case), or a value it answers without listing it (an element of
 *    an array too long to list, a function block's input). The table also answers those without their program
 *    instance when one instance holds them (core/watchTable.ts), unless `rules.elementAsSpelled`.
 * 2. a bare name's alias, in any case. A path like `Lane1.Count` or `Samples[9999]` can be absent from
 *    the alias table. Look it up under the known instance, including elements held in compact arrays.
 *    Without `names.instance`, use `aliases.get` in its declared case.
 */
export function resolveWatchKey(table: Readonly<Record<string, WatchValue>>, name: string, names?: WatchAliases, rules?: WatchKeyRules): string | null {
  const own = ownKeyOf(table, name, rules)
  if (own !== null) return own
  const aliases = names?.aliases
  if (!aliases) return null
  const declared = names.declared ? declaredInAnyCase(names.declared, name.toUpperCase()) : undefined
  if (declared !== undefined) return ownKeyOf(table, declared, rules)
  if (names.instance) return ownKeyOf(table, names.instance + name, rules)
  const target = aliases.get(name)
  return target === undefined ? null : ownKeyOf(table, target, rules)
}

/** Resolve a bit after trying the exact key. Only the word has an entry in the watch table. */
export function resolveWatchBit(table: Readonly<Record<string, WatchValue>>, name: string, names?: WatchAliases, rules?: WatchKeyRules) {
  const part = /^(.+)\.([0-9]+)$/.exec(name)
  if (!part) return null
  const index = Number(part[2])
  if (index >= 64) return null
  const word = resolveWatchKey(table, part[1]!, names, rules)
  if (word === null || index >= watchBitWidth(table, word)) return null
  const value = watchBit(table[word], index)
  return value === undefined ? null : { word, key: word + '.' + index, value }
}
