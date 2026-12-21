import { describe, expect, it } from 'vitest'
import { lazyTable, memoryTable, overlayTable, watchGiven } from '../core/watchTable'
import { generateProgram } from './fuzz/stFuzzGen'
import { compile } from './compile'
import { LocalPlcLink } from './link/plcLink'
import { declaredTypes, seeded } from './scanEngineOracle'
import { wrap } from './runtime'
import type { CompiledProgram, ScalarType, TagValue } from './types'

// A single write inside a function block (CompiledProgram.poke): between scans, kept until something stores over it.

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
  it('applies an operator batch to block state in order without exposing it to scene inputs', () => {
    const p = compile(SRC)
    const link = new LocalPlcLink(p)
    link.step({}, 0.01)
    p.setInput('o.x.total', 99)
    p.setInput('o.x.s', 'scene')
    p.setInput('plain', 3)
    const apply = link.prepareWrite({
      'O.X.TOTAL': 70, 'o.x.gain': 2, 'o.list[2]': 9, 'o.x.s': 'AΩ',
      'o.x.w': 3, 'o.x.w.15': true, 'o.x.l': '-9007199254740993',
      'o.x.k': 6, 'e.CLK': true, 'loose.cv': 7, 'preset.PT': 30, 'many[1].t.PT': 40,
      plain: 5,
    })
    const read = link.tagReader(['o.x.total', 'o.x.s', 'plain', 'o.list[2]', 'o.x.w', 'o.x.l', 'loose.CV'], 'watch')!
    expect(read()).toEqual([0, '', 3, 0, 0, 0, 0])
    apply()
    expect(read()).toEqual([70, 'AΩ', 5, 9, 32771, '-9007199254740993', 7])
    const first = tableOf(p)
    expect([first['e.CLK'], first['preset.PT'], first['many[1].t.PT']]).toEqual([false, 30, 40])
    expect(p.deepMemory['o.x.k']).toBe(3)
    link.step({}, 0.01)
    const next = tableOf(p)
    expect([next['o.x.total'], next['preset.PT'], next['many[1].t.PT']]).toEqual([72, 30, 5000])
    link.setForces({ 'o.x.total': 11 })
    link.write({ 'o.x.total': 30, 'o.x.s': 'next' })
    link.step({}, 0.01)
    expect(read().slice(0, 2)).toEqual([11, 'next'])
  })

  it('checks a late nested value before touching text, block state or inputs', () => {
    const link = new LocalPlcLink(`FUNCTION_BLOCK Device
      VAR Caption : STRING[4]; Span : LTIME; END_VAR
      END_FUNCTION_BLOCK
      PROGRAM Main VAR_INPUT Eye : BOOL; END_VAR VAR UnitA : Device; END_VAR
      UnitA();
      END_PROGRAM`)
    const read = link.tagReader(['Eye', 'UnitA.Caption', 'UnitA.Span'], 'watch')!
    link.write({ Eye: true, 'UnitA.Caption': 'abcde', 'UnitA.Span': '+9007199254740993' })
    expect(read()).toEqual([true, 'abcd', '9007199254740993'])
    expect(() => link.write({ Eye: false, 'UnitA.Caption': 'new', 'UnitA.Span': 2 ** 53 })).toThrow(/exact integer/)
    expect(read()).toEqual([true, 'abcd', '9007199254740993'])
    link.force('unita.caption', '012345')
    link.step({ Eye: false }, 0.01)
    expect(read()).toEqual([false, '0123', '9007199254740993'])
  })

  it('reaches an output, a variable, an element, a bit, and an enumeration at any depth', () => {
    const writes: [string, TagValue, string, TagValue][] = [
      ['o.x.total', 70, 'o.x.total', 70], ['O.X.GAIN', 2, 'o.x.gain', 2], ['o.x.w', 70000, 'o.x.w', 4464], ['o.x.w.15', true, 'o.x.w', 37232], ['o.x.l', -5, 'o.x.l', -5], ['o.x.l.0', false, 'o.x.l', -6],
      ['o.a', 0.1, 'o.a', Math.fround(0.1)], ['o.q', true, 'o.q', true], ['o.list[2]', 9, 'o.list[2]', 9], ['o.c.CV', 12, 'o.c.CV', 12], ['loose.cv', 8, 'loose.CV', 8], ['loose.CV.5', true, 'loose.CV', 40], ['many[1].t.ET', 5, 'many[1].t.ET', 5], ['o.x.m', 2, 'o.x.m', 2],
    ]
    const p = compile(SRC)
    p.scan(0.01)
    for (const [name, v, at, want] of writes) {
      expect(p.poke!(name, v), name).toBe(true)
      expect(p.deepMemory[at], name).toBe(want)
    }
    p.scan(0.01)
    // what the program does not store over stays; what it works out goes on from what was written
    expect([p.deepMemory['o.x.total'], p.deepMemory['o.c.CV'], p.deepMemory['loose.CV'], p.deepMemory['many[1].t.ET']]).toEqual([72, 12, 40, 10])
  })

  it('refuses what is no place inside a block, and leaves it alone', () => {
    const p = compile(SRC)
    p.scan(0.01)
    const before = JSON.stringify(p.deepMemory, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))
    for (const [name, v] of [['plain', 4], ['many[1].n', 4], ['o', 1], ['o.x', 1], ['o.x.k', 9], ['o.x.s', 'a'], ['o.x.total', 'a'], ['o.x.nope', 1], ['o.list[4]', 1], ['o.list', 1], ['o.a.1', true], ['o.x.w.16', true], ['loose.prev', true], ['loose.CU', true], ['e.CLK', true], ['p.IN', true], ['nope.Q', true], ['', 1]] as [string, TagValue][]) {
      expect(p.poke!(name, v), name).toBe(false)
    }
    expect(JSON.stringify(p.deepMemory, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))).toBe(before)
  })

  it("keeps a standard block's input until a call gives it again", () => {
    const p = compile(SRC)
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
    const p = compile(SRC)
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
    const prog = compile(SRC)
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

  it('reads back random block writes before the next scan', () => {
    let wrote = 0
    for (let seed = 1; seed <= 25; seed++) {
      const { src } = generateProgram(seed)
      let t: CompiledProgram
      try {
        t = compile(src)
      } catch {
        continue
      }
      const types = declaredTypes(t)
      const rand = seeded(seed + 900)
      for (let i = 0; i < 12; i++) {
        try {
          t.scan(0.01)
        } catch {
          break
        }
        const b = t.deepMemory
        const keys = Object.keys(b).filter((k) => k.includes('.') && !/(^|\.)gix/.test(k))
        for (let n = 0; n < 3 && keys.length > 0; n++) {
          const k = keys[Math.floor(rand() * keys.length)]!
          const v = typeof b[k] === 'boolean' ? rand() < 0.5 : typeof b[k] === 'number' ? Math.floor(rand() * 200) - 50 : 'abc'
          if (!t.poke!(k, v)) continue
          wrote++
          const expected = typeof v === 'number' ? wrap(types[k] as ScalarType, v) : v
          expect(t.deepMemory[k], `seed ${seed}, scan ${i}, ${k}`).toBe(expected)
        }
      }
    }
    expect(wrote).toBeGreaterThan(50) // not vacuous
  })
})
