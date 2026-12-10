import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { setScanEngine } from './walker'
import type { CompiledProgram } from './types'

// scanWasmMath.ts writes these functions as instructions. The walker calls evalBuiltin for each, so the two must answer
// the same bits at the values where instructions and JavaScript could part: ties, the edges of every width, past 2^62,
// the infinities, a NaN, and minus zero.

const EDGES = [0, -0, 0.5, -0.5, 1.5, 2.5, -1.5, -2.5, 0.49999999999999994, -0.49999999999999994, 1.4999999999999998, 0.1, -0.3, 1, -1, 2, 3.7, -3.7, 100, 127, 127.5, 128, -128.5, -129, 255.5, 256, 32767, 32767.5, 32768, -32768.5, 65535.5, 65536,
  16777216, 16777217, 2147483647, 2147483647.5, 2147483648, -2147483648, -2147483648.5, 4294967295, 4294967295.5, 4294967296, 1e15 + 0.5, 4503599627370495.5, 2 ** 53, 2 ** 61, 2 ** 62, -(2 ** 62), 2 ** 62 + 2 ** 31, 2 ** 63, -(2 ** 63), 2 ** 64, 1.5e19, 1e300, -1e300, 5e-324, 1e-40, Infinity, -Infinity, NaN]

const INTS = ['SINT', 'INT', 'DINT', 'USINT', 'UINT', 'UDINT', 'BYTE', 'WORD', 'DWORD'] as const
const LONGS = ['LINT', 'ULINT', 'LWORD'] as const
const same = (a: unknown, b: unknown): boolean => Object.is(a, b)

function engines(src: string): [CompiledProgram, CompiledProgram] {
  const made = (['walker', 'typed'] as const).map((engine) => {
    const was = setScanEngine(engine)
    try {
      return compile(src)
    } finally {
      setScanEngine(was)
    }
  })
  return made as [CompiledProgram, CompiledProgram]
}

/** Every output of both engines, at every set of inputs, with the differences named. */
function differences(src: string, outs: readonly string[], inputs: readonly Record<string, number | boolean>[]): string[] {
  const [w, t] = engines(src)
  const bad: string[] = []
  for (const given of inputs) {
    for (const p of [w, t]) {
      for (const [k, v] of Object.entries(given)) p.setInput(k, v)
      p.scan(0.01)
    }
    for (const o of outs) {
      const [a, b] = [w.get(o), t.get(o)]
      if (!same(a, b)) bad.push(`${o} at ${JSON.stringify(given)}: walker ${String(a)}, typed ${String(b)}`)
    }
  }
  return bad
}

const pairs = EDGES.flatMap((x) => [0, -0, 0.5, -3.7, 1e300, NaN, -Infinity, 16777217].map((y) => ({ x, y, z: 2.5 })))

describe('a standard function written as instructions answers what the walker answers', () => {
  for (const type of ['REAL', 'LREAL']) {
    it(`the real functions of a ${type}`, () => {
      const exprs = ['SQRT(x)', 'ABS(x)', 'LN(x)', 'LOG(x)', 'EXP(x)', 'SIN(x)', 'COS(x)', 'TAN(x)', 'ASIN(x)', 'ACOS(x)', 'ATAN(x)', 'EXPT(x, y)', 'x ** 2', 'EXPT(x, n)', 'MIN(x, y)', 'MAX(x, y)', 'MIN(x, y, z)', 'MAX(x, n, y)', 'LIMIT(y, x, z)', 'LIMIT(x, z, y)',
        'ADD(x, y)', 'ADD(x, y, n)', 'MUL(x, y, z)', 'SUB(x, y)', 'DIV(x, y)', 'DIV(x, n)', 'SEL(x > y, x, z)', 'SEL(x <> y, n, x)', 'MOVE(x)', 'SQRT(ABS(MIN(x, y)))', 'MAX(l, x)', 'SQRT(2.0)']
      const outs = exprs.map((_, i) => `o${i}`)
      const src = `VAR_INPUT x : ${type}; y : ${type}; z : ${type}; END_VAR VAR n : DINT := 3; l : LINT := 9007199254740991; END_VAR VAR_OUTPUT ${outs.map((o) => `${o} : ${type};`).join(' ')} END_VAR ${exprs.map((e, i) => `o${i} := ${e};`).join('\n')}`
      expect(differences(src, outs, pairs)).toEqual([])
    })

    it(`a ${type} converted to every other number`, () => {
      const to = [...INTS, ...LONGS, 'REAL', 'LREAL', 'TIME', 'BOOL'].filter((t) => t !== type)
      const outs = [...to.map((t) => `to${t}`), 'trunc', 'next', 'mixed']
      const src = `VAR_INPUT x : ${type}; END_VAR VAR_OUTPUT ${to.map((t) => `to${t} : ${t};`).join(' ')} trunc : DINT; next : DINT; mixed : LREAL; END_VAR
${to.map((t) => `to${t} := ${type}_TO_${t}(x);`).join('\n')}
trunc := TRUNC(x); next := TRUNC(x) MOD 7 + ${type}_TO_INT(x); mixed := ${type}_TO_UDINT(x) * 0.5;`
      expect(differences(src, outs, EDGES.map((x) => ({ x })))).toEqual([])
    })
  }

  it('a whole number converted to every other number', () => {
    for (const from of [...INTS, ...LONGS, 'BOOL', 'TIME']) {
      const to = [...INTS, ...LONGS, 'REAL', 'LREAL', 'TIME', 'BOOL'].filter((t) => t !== from && !(from === 'TIME' && t === 'BOOL'))
      const outs = to.map((t) => `to${t}`)
      const src = `VAR_INPUT x : ${from}; END_VAR VAR_OUTPUT ${to.map((t) => `to${t} : ${t};`).join(' ')} END_VAR
${to.map((t) => `to${t} := ${from}_TO_${t}(x);`).join('\n')}`
      const inputs = from === 'BOOL' ? [true, false] : EDGES.filter((v) => Number.isFinite(v))
      expect(differences(src, outs, inputs.map((x) => ({ x }))), from).toEqual([])
    }
  })

  // (a store would hold each to its type again, and hide one that was not held already)
  it('a conversion used where it stands is already held to its type', () => {
    const numbers = [...INTS.filter((t) => !['BYTE', 'WORD', 'DWORD'].includes(t)), 'REAL']
    for (const from of [...INTS, ...LONGS, 'REAL', 'LREAL']) {
      const to = numbers.filter((t) => t !== from)
      const outs = to.map((t) => `to${t}`)
      const src = `VAR_INPUT x : ${from}; END_VAR VAR h : LREAL := 0.5; END_VAR VAR_OUTPUT ${outs.map((o) => `${o} : LREAL;`).join(' ')} END_VAR
${to.map((t) => `to${t} := ${from}_TO_${t}(x) * h;`).join(' ')}`
      expect(differences(src, outs, EDGES.map((x) => ({ x }))), from).toEqual([])
    }
  })

  // a conversion goes by the types its name spells, whatever it is given
  it('a conversion given another type than its name spells', () => {
    const exprs = ['INT_TO_DINT(x)', 'REAL_TO_INT(n)', 'DINT_TO_SINT(x)', 'TIME_TO_DINT(x)', 'INT_TO_LREAL(x)', 'REAL_TO_LINT(l)', 'LREAL_TO_DINT(l)', 'INT_TO_BOOL(x)', 'LREAL_TO_DINT(TRUE)', 'INT_TO_LINT(x)', 'INT_TO_ULINT(x)', 'INT_TO_TIME(x)']
    const types = ['DINT', 'INT', 'SINT', 'DINT', 'LREAL', 'LINT', 'DINT', 'BOOL', 'DINT', 'LINT', 'ULINT', 'TIME']
    const outs = exprs.map((_, i) => `o${i}`)
    const src = `VAR_INPUT x : LREAL; END_VAR VAR n : DINT := 70000; l : LINT := -9007199254740993; END_VAR VAR_OUTPUT ${outs.map((o, i) => `${o} : ${types[i]};`).join(' ')} END_VAR ${exprs.map((e, i) => `o${i} := ${e};`).join('\n')}`
    expect(differences(src, outs, EDGES.map((x) => ({ x })))).toEqual([])
  })

  it('works its arguments out in order, each once', () => {
    const src = `FUNCTION_BLOCK C VAR_INPUT END_VAR VAR n : DINT; END_VAR METHOD PUBLIC Next : LREAL n := n * 10 + 1; Next := DINT_TO_LREAL(n); END_METHOD END_FUNCTION_BLOCK
PROGRAM Main VAR_INPUT b : BOOL; END_VAR VAR c : C; END_VAR VAR_OUTPUT l : LREAL; s : LREAL; e : LREAL; END_VAR
l := LIMIT(c.Next(), c.Next() - 100.0, c.Next()); s := SEL(b, c.Next(), c.Next()); e := EXPT(c.Next(), 0.0 * c.Next()) + SUB(c.Next(), c.Next());
END_PROGRAM`
    expect(differences(src, ['l', 's', 'e'], [{ b: true }])).toEqual([])
  })
})
