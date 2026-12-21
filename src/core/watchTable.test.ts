import { describe, expect, it } from 'vitest'
import { keySetOf, markKeySet, withWatchValue } from './watchKeys'
import { forEachWatchValue, lazyTable, memoryTable, overlayTable, putWatchValue, refuseWatchListing, WATCH_KIND, watchHas, watchHoldsBits, watchIsEmpty, watchKeyCount, watchKeysOf, type WatchLayout } from './watchTable'

// A table read from a copy of a controller's memory must answer as the object it replaces, for every way a reader
// asks. (That it holds the same values as the engine's own table is the engine's test: plc/watchPlan.test.ts.)

function memory(): { layout: WatchLayout; bytes: ArrayBuffer } {
  const bytes = new ArrayBuffer(64)
  const u8 = new Uint8Array(bytes)
  const i16 = new Int16Array(bytes)
  const u16 = new Uint16Array(bytes)
  const i32 = new Int32Array(bytes)
  const f32 = new Float32Array(bytes)
  const f64 = new Float64Array(bytes)
  u8[8] = 1 // Run
  u8[9] = 200 // Byte
  i16[5] = -7 // Small, at 10
  i32[3] = -100000 // Count, at 12
  f32[4] = 1.5 // Speed, at 16
  f64[3] = 2.25 // Time, at 24
  u16[16] = 2 // Name, at 32: its length, then its text
  u16[17] = 'o'.charCodeAt(0)
  u16[18] = 'k'.charCodeAt(0)
  const keys = ['Run', 'Byte', 'Small', 'Count', 'Speed', 'Time', 'Name', 'Empty']
  const addrs = new Uint32Array([8, 9, 10, 12, 16, 24, 32, 40])
  const kinds = new Uint8Array([WATCH_KIND.BOOL, WATCH_KIND.U8, WATCH_KIND.I16, WATCH_KIND.I32, WATCH_KIND.F32, WATCH_KIND.F64, WATCH_KIND.STRING, WATCH_KIND.STRING])
  return { layout: { keys, addrs, kinds }, bytes }
}
const VALUES = { Run: true, Byte: 200, Small: -7, Count: -100000, Speed: 1.5, Time: 2.25, Name: 'ok', Empty: '' }

/** `read` with listing allowed, as in a build: the specs refuse it (lockdown.testSetup.ts) */
function listed<T>(read: () => T): T {
  refuseWatchListing(false)
  try {
    return read()
  } finally {
    refuseWatchListing(true)
  }
}

describe('a table read from a copy of memory', () => {
  it('answers every read an object answers', () => {
    const { layout, bytes } = memory()
    const table = memoryTable(layout, bytes)
    expect(table.Count).toBe(-100000)
    expect(table.Name).toBe('ok')
    expect(table.Nope).toBeUndefined()
    expect('Run' in table).toBe(true)
    expect('Nope' in table).toBe(false)
    expect(Object.hasOwn(table, 'Speed')).toBe(true)
    expect(Object.hasOwn(table, 'Nope')).toBe(false)
    listed(() => {
      expect(Object.keys(table)).toEqual(Object.keys(VALUES))
      expect(Object.entries(table)).toEqual(Object.entries(VALUES))
      expect({ ...table }).toEqual(VALUES)
      expect(JSON.parse(JSON.stringify(table))).toEqual(VALUES)
      const seen: string[] = []
      for (const k in table) seen.push(k)
      expect(seen).toEqual(Object.keys(VALUES))
    })
  })

  it('refuses to be listed as an object while listing is refused, and the helpers still read it', () => {
    const { layout, bytes } = memory()
    const table = memoryTable(layout, bytes)
    expect(() => Object.keys(table)).toThrow(/watchKeysOf/)
    expect(() => ({ ...table })).toThrow(/watchKeysOf/)
    expect(() => JSON.stringify(table)).toThrow(/watchKeysOf/)
    expect(() => {
      for (const k in table) void k
    }).toThrow(/watchKeysOf/)
    expect(watchKeysOf(table)).toEqual(Object.keys(VALUES))
    expect(watchKeyCount(overlayTable(table, { Extra: 1 }))).toBe(9)
    // a plain object is not a table the guard knows: it lists as it always does
    expect(Object.keys({ ...VALUES })).toEqual(Object.keys(VALUES))
  })

  it('holds no name an object inherits, and takes no write', () => {
    const { layout, bytes } = memory()
    const table = memoryTable(layout, bytes) as Record<string, unknown>
    expect(table.constructor).toBeUndefined()
    expect(table.toString).toBeUndefined()
    expect('hasOwnProperty' in table).toBe(false)
    expect(Reflect.set(table, 'Count', 1)).toBe(false)
    expect(Reflect.deleteProperty(table, 'Count')).toBe(false)
    expect(table.Count).toBe(-100000)
  })

  it('is read by the helpers as a plain object is', () => {
    const { layout, bytes } = memory()
    for (const table of [memoryTable(layout, bytes), { ...VALUES }]) {
      expect(watchKeysOf(table)).toEqual(Object.keys(VALUES))
      expect(watchKeyCount(table)).toBe(8)
      expect(watchHas(table, 'Byte')).toBe(true)
      expect(watchHas(table, 'toString')).toBe(false)
      expect(watchIsEmpty(table)).toBe(false)
      const seen: [string, unknown][] = []
      forEachWatchValue(table, (k, v) => seen.push([k, v]))
      expect(seen).toEqual(Object.entries(VALUES))
    }
    expect(watchIsEmpty({})).toBe(true)
    expect(watchIsEmpty(memoryTable({ keys: [], addrs: new Uint32Array(0), kinds: new Uint8Array(0) }, new ArrayBuffer(8)))).toBe(true)
  })

  it('recognizes a watch containing only unlisted array elements', () => {
    const array = memoryTable({
      keys: [], addrs: new Uint32Array(), kinds: new Uint8Array(),
      ranges: [{ key: 'Eye', addr: 0, shape: { dims: [{ lo: 0, hi: 9999, stride: 1 }], elem: { kind: WATCH_KIND.BOOL } } }],
    }, new ArrayBuffer(10_000))
    for (const table of [array, lazyTable(() => array), overlayTable({}, array)]) {
      expect(watchIsEmpty(table)).toBe(false)
      expect(watchKeyCount(table)).toBe(0)
      expect(table['Eye[9999]']).toBe(false)
    }
  })

  it('shows a written value at once, as a new table of the same key set', () => {
    const { layout, bytes } = memory()
    const table = memoryTable(layout, bytes)
    const set = {}
    markKeySet(table, set)
    const next = withWatchValue(table, 'Run', false)
    expect(next === table).toBe(false)
    expect(next.Run).toBe(false)
    expect(keySetOf(next)).toBe(set)
    expect(withWatchValue(next, 'Count', 12).Count).toBe(12)
    expect(withWatchValue(next, 'Speed', 0.25).Speed).toBe(0.25)
    const pending = withWatchValue(next, 'Name', 'longer than the allocated field')
    expect(pending.Name).toBe('longer than the allocated field')
    expect(pending.Empty).toBe('')
    expect(keySetOf(pending)).toBe(set)
    // Pending text must leave the captured bytes and adjacent fields intact.
    expect(memoryTable(layout, bytes).Name).toBe('ok')
    expect(putWatchValue(table, 'Nope', 1)).toBeNull()
  })
})

describe('one table laid over another', () => {
  it('only asks an owning layer about bit forces, including unlisted array aliases', () => {
    const { layout, bytes } = memory()
    const typed = memoryTable({
      ...layout,
      ranges: [{ key: 'Main.Words', addr: 48, shape: { dims: [{ lo: 0, hi: 1, stride: 8 }], elem: { kind: WATCH_KIND.U64 } } }],
    }, bytes)
    const plain = { Extra: 3 }
    for (const table of [overlayTable(plain, typed), overlayTable(typed, plain)]) {
      expect(watchHoldsBits(table, 'Extra')).toBe(true)
      expect(watchHoldsBits(table, 'words[1]')).toBe(true)
      expect(watchHoldsBits(table, 'Main.Words[2]')).toBe(false)
      expect(watchHoldsBits(table, 'Speed')).toBe(false)
      expect(watchHoldsBits(table, 'Missing')).toBe(false)
    }
  })

  it('reads as the two spread into one object', () => {
    const { layout, bytes } = memory()
    const over = memoryTable(layout, bytes)
    const under = { 'Cell2::Go': true, Count: 5, Link: 3 }
    const table = overlayTable(under, over)
    const spread = { ...under, ...VALUES }
    listed(() => {
      expect({ ...table }).toEqual(spread)
      expect(Object.keys(table)).toEqual(Object.keys(spread))
    })
    expect(table.Count).toBe(-100000) // the table on top wins
    expect(table.Link).toBe(3)
    expect('Cell2::Go' in table).toBe(true)
    expect(table.Nope).toBeUndefined()
    expect(watchKeyCount(table)).toBe(Object.keys(spread).length)
  })
})

describe('a table built when it is read', () => {
  it('is not built until something reads it, and then once', () => {
    let builds = 0
    const table = lazyTable(() => {
      builds++
      return { Run: true, Count: 7, 'Zone[1].Speed': 1.5 }
    })
    expect(builds).toBe(0)
    expect(table['Count']).toBe(7)
    expect(builds).toBe(1)
    expect('Run' in table).toBe(true)
    expect('Nothing' in table).toBe(false)
    expect(table['Nothing']).toBeUndefined()
    expect(watchKeysOf(table)).toEqual(['Run', 'Count', 'Zone[1].Speed'])
    expect(watchHas(table, 'Zone[1].Speed')).toBe(true)
    expect(watchKeyCount(table)).toBe(3)
    const seen: string[] = []
    forEachWatchValue(table, (k, v) => seen.push(`${k}=${String(v)}`))
    expect(seen).toEqual(['Run=true', 'Count=7', 'Zone[1].Speed=1.5'])
    expect(builds).toBe(1)
  })
})

describe('64-bit integers in a copy of the memory', () => {
  function wide(): { layout: WatchLayout; bytes: ArrayBuffer } {
    const bytes = new ArrayBuffer(48)
    const i64 = new BigInt64Array(bytes)
    const u64 = new BigUint64Array(bytes)
    i64[1] = -7n // Small, at 8
    i64[2] = -(2n ** 63n) // Least, at 16
    u64[3] = 2n ** 64n - 1n // Most, at 24
    u64[4] = 2n ** 53n - 1n // Edge, at 32: the largest whole number a number holds exactly
    const keys = ['Small', 'Least', 'Most', 'Edge']
    return { layout: { keys, addrs: new Uint32Array([8, 16, 24, 32]), kinds: new Uint8Array([WATCH_KIND.I64, WATCH_KIND.I64, WATCH_KIND.U64, WATCH_KIND.U64]) }, bytes }
  }

  it('reads a number while a number holds the value, and its digits past that', () => {
    const { layout, bytes } = wide()
    const table = memoryTable(layout, bytes)
    expect(table.Small).toBe(-7)
    expect(table.Least).toBe('-9223372036854775808')
    expect(table.Most).toBe('18446744073709551615')
    expect(table.Edge).toBe(9007199254740991)
    // never a bigint, so the table still goes through JSON
    expect(listed(() => JSON.parse(JSON.stringify({ ...table })))).toEqual({ Small: -7, Least: '-9223372036854775808', Most: '18446744073709551615', Edge: 9007199254740991 })
  })

  it('takes a written value as a number or as digits', () => {
    const { layout, bytes } = wide()
    let table = memoryTable(layout, bytes)
    table = putWatchValue(table, 'Small', '9223372036854775807')!
    table = putWatchValue(table, 'Most', 12)!
    expect(table.Small).toBe('9223372036854775807')
    expect(table.Most).toBe(12)
    // text that is no whole number is not a value for one
    expect(putWatchValue(table, 'Least', 'idle')).toBeNull()
  })
})
