import { describe, expect, it } from 'vitest'
import { hasKeySet, keySetOf, markKeySet, resolveWatchKey, withWatchValue } from './watchKeys'

describe('watch key sets', () => {
  it('a table nobody spoke for is its own key set', () => {
    const table = { A: 1 }
    expect(keySetOf(table)).toBe(table)
    expect(hasKeySet(table)).toBe(false)
  })

  it('two tables marked with one set share it', () => {
    const set = {}
    const first = { A: 1 }
    const second = { A: 2 }
    markKeySet(first, set)
    markKeySet(second, set)
    expect(keySetOf(first)).toBe(set)
    expect(keySetOf(second)).toBe(set)
    expect(hasKeySet(second)).toBe(true)
  })

  it('a written value keeps the key set, and a new key does not', () => {
    const set = {}
    const table = { A: 1 }
    markKeySet(table, set)
    const written = withWatchValue(table, 'A', 5)
    expect(written).toEqual({ A: 5 })
    expect(keySetOf(written)).toBe(set)
    const grown = withWatchValue(table, 'B', 1)
    expect(grown).toEqual({ A: 1, B: 1 })
    expect(keySetOf(grown)).toBe(grown)
  })
})

describe('resolveWatchKey', () => {
  const table = { 'Main.Run': true, 'Main.Count': 3, Limit: 7 }
  // only `get` may be called: an alias table built on demand builds all of itself when walked
  const getOnly = (entries: [string, string][]): Pick<ReadonlyMap<string, string>, 'get'> => {
    const m = new Map(entries)
    return { get: (k) => m.get(k) }
  }

  it("finds the table's own key in any case", () => {
    expect(resolveWatchKey(table, 'Main.Run')).toBe('Main.Run')
    expect(resolveWatchKey(table, 'MAIN.COUNT')).toBe('Main.Count')
    expect(resolveWatchKey(table, 'limit')).toBe('Limit')
    expect(resolveWatchKey(table, 'Run')).toBeNull()
  })

  it('reads a declared bare name in any case, and any other alias by get as spelled', () => {
    const names = { aliases: getOnly([['Run', 'Main.Run'], ['Count', 'Main.Count']]), declared: new Map([['Run', 'Main.Run']]) }
    expect(resolveWatchKey(table, 'Run', names)).toBe('Main.Run')
    expect(resolveWatchKey(table, 'rUN', names)).toBe('Main.Run')
    expect(resolveWatchKey(table, 'Count', names)).toBe('Main.Count')
    expect(resolveWatchKey(table, 'count', names)).toBeNull()
    expect(resolveWatchKey(table, 'Nothing', names)).toBeNull()
  })

  it("prefers the table's own name to an alias", () => {
    const names = { aliases: getOnly([['Limit', 'Main.Count']]), declared: new Map([['Limit', 'Main.Count']]) }
    expect(resolveWatchKey(table, 'limit', names)).toBe('Limit')
  })

  it("with the instance's prefix known, reads any other alias under it in any case and never asks the alias table", () => {
    const paths = { 'Main.Zone[1].Run': true, 'Main.Count': 3 }
    const asked = { get: (): string | undefined => { throw new Error('the alias table was asked') } }
    const names = { aliases: asked, declared: new Map([['Count', 'Main.Count']]), instance: 'Main.' }
    expect(resolveWatchKey(paths, 'Zone[1].Run', names)).toBe('Main.Zone[1].Run')
    expect(resolveWatchKey(paths, 'zone[1].run', names)).toBe('Main.Zone[1].Run')
    expect(resolveWatchKey(paths, 'count', names)).toBe('Main.Count')
    expect(resolveWatchKey(paths, 'Zone[2].Run', names)).toBeNull()
  })

  it('an alias to a variable the table does not hold is no key', () => {
    expect(resolveWatchKey(table, 'Gone', { aliases: getOnly([['Gone', 'Main.Gone']]) })).toBeNull()
  })
})
