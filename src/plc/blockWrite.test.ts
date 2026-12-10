import { describe, expect, it } from 'vitest'
import { lazyTable, memoryTable, overlayTable, watchGiven } from '../core/watchTable'
import { generateProgram } from './fuzz/stFuzzGen'
import { compile } from './compile'
import { setScanEngine } from './walker'
import { LocalPlcLink } from './link/plcLink'
import { seeded } from './scanEngineOracle'
import type { CompiledProgram, TagValue } from './types'

// A single write inside a function block (CompiledProgram.poke): between scans, kept until something stores over it.

const on = (engine: 'walker' | 'typed', src: string): CompiledProgram => {
  const was = setScanEngine(engine)
  try {
    return compile(src)
  } finally {
    setScanEngine(was)
  }
}
const tableOf = (p: CompiledProgram): Readonly<Record<string, TagValue>> => {
  const plan = p.watchPlan!()!
  return memoryTable(plan.layout, plan.memory.slice(0))
}

const SRC = `TYPE Mode : (Off, Run, Fault); END_TYPE
TYPE Pair : STRUCT t : TON; n : DINT; END_STRUCT; END_TYPE
FUNCTION_BLOCK Inner VAR_INPUT gain : INT; END_VAR VAR w : WORD; l : LINT; m : Mode; s : STRING; END_VAR VAR CONSTANT k : INT := 3; END_VAR VAR total : DINT; END_VAR
total := total + gain;
END_FUNCTION_BLOCK
FUNCTION_BLOCK Outer VAR_INPUT a : REAL; END_VAR VAR_OUTPUT q : BOOL; END_VAR VAR x : Inner; c : CTU; list : ARRAY[1..3] OF INT; END_VAR
x(); c(CU := FALSE);
END_FUNCTION_BLOCK
PROGRAM Main VAR o : Outer; many : ARRAY[0..2] OF Pair; loose : CTU; preset : TON; plain : INT; e : R_TRIG; p : TP; END_VAR
o(); loose(CU := FALSE); preset(IN := TRUE); many[1].t(IN := TRUE, PT := T#5s); e(CLK := FALSE); p(IN := FALSE);
END_PROGRAM`

describe('a value inside a function block written once', () => {
  it('reaches an output, a variable, an element, a bit, and an enumeration, at any depth, on both engines', () => {
    const writes: [string, TagValue, string, TagValue][] = [
      ['o.x.total', 70, 'o.x.total', 70], ['O.X.GAIN', 2, 'o.x.gain', 2], ['o.x.w', 70000, 'o.x.w', 4464], ['o.x.w.15', true, 'o.x.w', 37232], ['o.x.l', -5, 'o.x.l', -5], ['o.x.l.0', false, 'o.x.l', -6],
      ['o.a', 0.1, 'o.a', Math.fround(0.1)], ['o.q', true, 'o.q', true], ['o.list[2]', 9, 'o.list[2]', 9], ['o.c.CV', 12, 'o.c.CV', 12], ['loose.cv', 8, 'loose.CV', 8], ['loose.CV.5', true, 'loose.CV', 40], ['many[1].t.ET', 5, 'many[1].t.ET', 5], ['o.x.m', 2, 'o.x.m', 2],
    ]
    for (const engine of ['walker', 'typed'] as const) {
      const p = on(engine, SRC)
      p.scan(0.01)
      for (const [name, v, at, want] of writes) {
        expect(p.poke!(name, v), `${engine} ${name}`).toBe(true)
        expect(p.deepMemory[at], `${engine} ${name}`).toBe(want)
      }
      p.scan(0.01)
      // what the program does not store over stays; what it works out goes on from what was written
      expect([p.deepMemory['o.x.total'], p.deepMemory['o.c.CV'], p.deepMemory['loose.CV'], p.deepMemory['many[1].t.ET']], engine).toEqual([72, 12, 40, 10])
    }
  })

  it('refuses what is no place inside a block, and leaves it alone', () => {
    for (const engine of ['walker', 'typed'] as const) {
      const p = on(engine, SRC)
      p.scan(0.01)
      const before = JSON.stringify(p.deepMemory, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))
      for (const [name, v] of [['plain', 4], ['many[1].n', 4], ['o', 1], ['o.x', 1], ['o.x.k', 9], ['o.x.s', 'a'], ['o.x.total', 'a'], ['o.x.nope', 1], ['o.list[4]', 1], ['o.list', 1], ['o.a.1', true], ['o.x.w.16', true], ['loose.prev', true], ['loose.CU', true], ['e.CLK', true], ['p.IN', true], ['nope.Q', true], ['', 1]] as [string, TagValue][]) {
        expect(p.poke!(name, v), `${engine} ${name}`).toBe(false)
      }
      expect(JSON.stringify(p.deepMemory, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v)), engine).toBe(before)
    }
  })

  it("keeps a standard block's input until a call gives it again", () => {
    const p = on('typed', SRC)
    p.scan(0.01)
    expect([p.poke!('preset.PT', 30), p.poke!('many[1].t.PT', 30), p.poke!('loose.PV', 7)]).toEqual([true, true, true])
    for (let i = 0; i < 2; i++) p.scan(0.01)
    expect(p.deepMemory['preset.Q']).toBe(false)
    // left out of its call, so it stands and the timer goes by it; given at each call, so it is 5 s again
    expect([tableOf(p)['preset.PT'], tableOf(p)['many[1].t.PT'], tableOf(p)['loose.PV']]).toEqual([30, 5000, 7])
    expect(p.poke!('loose.CV', 7)).toBe(true)
    for (let i = 0; i < 3; i++) p.scan(0.01)
    expect(p.deepMemory['preset.Q']).toBe(true)
    expect(p.deepMemory['loose.Q']).toBe(true)
  })

  it('says which inputs a call gives, and which are only compared with the call before', () => {
    const p = on('typed', SRC)
    p.scan(0.01)
    const table = tableOf(p)
    for (const over of [table, overlayTable({ z: 1 }, table), lazyTable(() => table)]) {
      expect(['preset.PT', 'preset.IN', 'loose.PV', 'loose.R', 'many[1].t.pt', 'o.a', 'o.x.gain'].map((n) => watchGiven(over, n))).toEqual(Array(7).fill('kept'))
      expect(['loose.CU', 'e.CLK', 'p.IN', 'o.c.CU'].map((n) => watchGiven(over, n))).toEqual(Array(4).fill('edge'))
      expect(['loose.CV', 'preset.Q', 'o.q', 'o.x.total', 'plain', 'o', 'nope'].map((n) => watchGiven(over, n))).toEqual(Array(7).fill(null))
    }
    expect(watchGiven({ 'loose.CU': true }, 'loose.CU')).toBeNull()
  })

  it('goes through the link, and a force still holds over it', () => {
    const prog = on('typed', SRC)
    const link = new LocalPlcLink(prog)
    link.step({}, 0.01)
    link.force('Main.o.x.total', 100)
    link.force('o.x.total', 100)
    link.force('plain', 5)
    link.step({}, 0.01)
    expect([prog.deepMemory['o.x.total'], prog.get('plain')]).toEqual([100, 5])
    link.setForces({ 'o.x.total': 3 })
    link.force('o.x.total', 50)
    link.step({}, 0.01)
    expect(prog.deepMemory['o.x.total']).toBe(3)
    link.setForces({})
    link.force('o.x.total', 50)
    link.step({}, 0.01)
    expect(prog.deepMemory['o.x.total']).toBe(50)
  })

  it('leaves both engines alike, whatever is written inside blocks between their scans', () => {
    let wrote = 0
    const bad: string[] = []
    for (let seed = 1; seed <= 250 && bad.length === 0; seed++) {
      const { src } = generateProgram(seed)
      let pair: CompiledProgram[]
      try {
        pair = [on('walker', src), on('typed', src)]
      } catch {
        continue
      }
      const [w, t] = pair as [CompiledProgram, CompiledProgram]
      const rand = seeded(seed + 900)
      for (let i = 0; i < 12; i++) {
        const faults = pair.map((p) => {
          try {
            p.scan(0.01)
            return null
          } catch (e) {
            return (e as Error).message
          }
        })
        if (faults[0] !== faults[1]) bad.push(`seed ${seed} scan ${i}: ${faults.join(' | ')}`)
        if (faults[0] !== null || bad.length > 0) break
        const [a, b] = [w.deepMemory, t.deepMemory]
        for (const k of Object.keys(a)) if (!Object.is(a[k], b[k])) bad.push(`seed ${seed} scan ${i} ${k}: walker ${String(a[k])}, typed ${String(b[k])}`)
        if (bad.length > 0) break
        const keys = Object.keys(a).filter((k) => k.includes('.') && !/(^|\.)gix/.test(k))
        for (let n = 0; n < 3 && keys.length > 0; n++) {
          const k = keys[Math.floor(rand() * keys.length)]!
          const v = typeof a[k] === 'boolean' ? rand() < 0.5 : typeof a[k] === 'number' ? Math.floor(rand() * 200) - 50 : 'abc'
          const did = pair.map((p) => p.poke!(k, v))
          if (did[0] !== did[1]) bad.push(`seed ${seed} ${k}: walker ${String(did[0])}, typed ${String(did[1])}`)
          if (did[0]) wrote++
        }
      }
    }
    expect(bad).toEqual([])
    expect(wrote).toBeGreaterThan(500) // not vacuous
  })
})
