import { describe, expect, it } from 'vitest'
import { sha256HexOfBytes } from '../core/sha256'
import { fixtureManifest, fixtureModule } from './moduleFixture'
import { moduleProgram, readControllerManifest } from './moduleProgram'
import { scansEachCall } from './moduleSchedule'
import type { CompiledProgram, TagValue } from './types'

/** A program of one value `N`, which `scan` moves from what it was and the clock in ms. */
const fake = (scan: (n: number, ms: number) => number, type = 'DINT'): CompiledProgram => {
  let ms = 0
  let n = 0
  return {
    scanTask: (_: number, dt: number) => {
      ms += dt * 1000
      n = scan(n, ms)
    },
    get watch(): Record<string, TagValue> {
      return { N: n }
    },
    memoryTypes: { N: type },
  } as unknown as CompiledProgram
}

/** A module with a schedule of its own: a call before its task is due scans nothing. */
const ownSchedule = (): CompiledProgram => {
  let due = 0
  return fake((n, ms) => {
    if (ms < due) return n
    due = due + 10 > ms ? due + 10 : ms + 10
    return n + 1
  })
}

describe('does a task scan on every call', () => {
  it('a count that moves on every call', () => {
    expect(scansEachCall(() => fake((n) => n + 1), 0, 0.01)).toBe('every call')
    expect(scansEachCall(() => fake((n) => n - 3), 0, 0.01)).toBe('every call')
  })

  it('a module that decides for itself what is due', () => {
    expect(scansEachCall(ownSchedule, 0, 0.01)).toBe('skips calls')
  })

  it('no count, or one that only follows the clock, tells nothing', () => {
    expect(scansEachCall(() => fake(() => 0), 0, 0.01)).toBe('cannot tell')
    expect(scansEachCall(() => fake((_, ms) => Math.floor(ms + 1e-6)), 0, 0.001)).toBe('cannot tell')
    expect(scansEachCall(() => fake((n) => n + 1, 'REAL'), 0, 0.01)).toBe('cannot tell')
    expect(scansEachCall(() => fake((n) => (n + 1) % 5), 0, 0.01)).toBe('cannot tell')
  })

  it('a program that counts by the clock and shows its other values move is not accused', () => {
    // it counts on each usual and long call, and not on each short one, while Seen moves on all of them
    const clock = (): CompiledProgram => {
      let last = 0
      let seen = 0
      const p = fake((n, ms) => {
        seen++
        if (ms - last < 9.99) return n
        last = ms
        return n + 1
      })
      return Object.create(p, { watch: { get: () => ({ ...p.watch, Seen: seen }) }, memoryTypes: { value: { N: 'DINT', Seen: 'LREAL' } } }) as CompiledProgram
    }
    expect(scansEachCall(clock, 0, 0.01)).toBe('cannot tell')
  })

  it('the fixture module scans on every call', () => {
    const wasm = fixtureModule()
    const hash = sha256HexOfBytes(wasm)
    const make = (): CompiledProgram => moduleProgram({ hash, wasm, given: {}, manifest: readControllerManifest(fixtureManifest(hash)) })
    expect(scansEachCall(make, 0, 0.01)).toBe('every call')
  })
})
