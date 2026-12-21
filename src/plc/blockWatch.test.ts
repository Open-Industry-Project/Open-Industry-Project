import { describe, expect, it } from 'vitest'
import { lazyTable, memoryTable, overlayTable, putWatchValue, watchElementKey, watchElementsUnder, watchHas, watchHoldsBits, watchKeysOf, watchReadOnly } from '../core/watchTable'
import { compile } from './compile'
import { FB_POSITIONAL } from './runtime'
import { FB_TYPES, type CompiledProgram, type FbType, type TagValue } from './types'

// A function block keeps its inputs and its own variables in the program's memory, and the watch table answers them by
// name without listing them (docs/plc-typed-storage.md, "The watch table"). A wrong place reads a neighbour and nothing
// throws, so each value is held against what the program gave.

type Table = Readonly<Record<string, TagValue>>
const tableOf = (p: CompiledProgram): Table => {
  const plan = p.watchPlan!()!
  return memoryTable(plan.layout, plan.memory.slice(0))
}

// each input of each block, and the variable its call gives it
const KINDS: [string, [string, string][]][] = [
  ['TON', [['IN', 'b'], ['PT', 't']]],
  ['TOF', [['IN', 'b'], ['PT', 't']]],
  ['TP', [['IN', 'b'], ['PT', 't']]],
  ['R_TRIG', [['CLK', 'b']]],
  ['F_TRIG', [['CLK', 'b']]],
  ['CTU', [['CU', 'b'], ['R', 'b2'], ['PV', 'n']]],
  ['CTD', [['CD', 'b'], ['LD', 'b2'], ['PV', 'n']]],
  ['CTUD', [['CU', 'b'], ['CD', 'b3'], ['R', 'b2'], ['LD', 'b4'], ['PV', 'n']]],
  ['CTU_DINT', [['CU', 'b'], ['R', 'b2'], ['PV', 'd']]],
  ['CTD_LINT', [['CD', 'b'], ['LD', 'b2'], ['PV', 'l']]],
  ['CTUD_ULINT', [['CU', 'b'], ['CD', 'b3'], ['R', 'b2'], ['LD', 'b4'], ['PV', 'u']]],
  ['SR', [['S1', 'b'], ['R', 'b2']]],
  ['RS', [['S', 'b'], ['R1', 'b2']]],
  ['User', [['x', 'n'], ['r', 'f'], ['go', 'b']]],
]

describe('a function block in the watch table', () => {
  it('answers every input as the last call gave it', () => {
    const program = compile(`FUNCTION_BLOCK User
VAR_INPUT x : INT; r : REAL; go : BOOL; END_VAR
VAR_OUTPUT q : BOOL; END_VAR
q := go;
END_FUNCTION_BLOCK
PROGRAM Main
VAR k : DINT; b, b2, b3, b4 : BOOL; t : TIME; n : INT; d : DINT; l : LINT; u : ULINT; f : REAL;
  g_b, g_b2, g_b3, g_b4 : BOOL; g_t : TIME; g_n : INT; g_d : DINT; g_l : LINT; g_u : ULINT; g_f : REAL;
${KINDS.map(([k], i) => `  i${i} : ${k};`).join('\n')}
END_VAR
k := k + 1;
b := (k * 7919 MOD 5) < 2; b2 := (k MOD 7) = 0; b3 := (k MOD 3) = 0; b4 := (k MOD 11) = 0;
n := DINT_TO_INT(k * 37 MOD 2000) - 1000; d := k * 100003; l := DINT_TO_LINT(k) * 4000000007;
u := DINT_TO_ULINT(k) * 5000000029; f := DINT_TO_REAL(k) / 3.0; t := DINT_TO_TIME(k MOD 400);
IF (k MOD 4) <> 0 THEN
  g_b := b; g_b2 := b2; g_b3 := b3; g_b4 := b4; g_t := t; g_n := n; g_d := d; g_l := l; g_u := u; g_f := f;
${KINDS.map(([, ins], i) => `  i${i}(${ins.map(([a, v]) => `${a} := ${v}`).join(', ')});`).join('\n')}
END_IF;
END_PROGRAM`)
    const wrong = new Set<string>()
    for (let s = 0; s < 120; s++) {
      program.scan(0.01)
      const table = tableOf(program)
      KINDS.forEach(([kind, ins], i) =>
        ins.forEach(([input, v]) => {
          if (!Object.is(table[`i${i}.${input}`], table[`g_${v}`]) || table[`g_${v}`] === undefined) wrong.add(`${kind}.${input}`)
        }),
      )
    }
    expect([...wrong]).toEqual([])
  })

  it('has a field for every input of every standard block', () => {
    // the motion kernel is the blocks' own, and keeps none
    const types = FB_TYPES.filter((k) => k !== 'AXIS_KERNEL') as FbType[]
    const program = compile(`VAR\n${types.map((t, i) => `  b${i} : ${t};`).join('\n')}\nEND_VAR`)
    const plan = program.watchPlan!()!
    for (const [i, type] of types.entries()) {
      const range = plan.layout.ranges?.find(r => r.key === `b${i}`)
      const fields = range && 'fields' in range.shape ? range.shape.fields : []
      const kept = fields.filter(f => 'kind' in f.shape && f.shape.given !== undefined).map(f => f.name)
      expect([...kept].sort(), type).toEqual([...FB_POSITIONAL[type]].sort())
    }
  })

  it('lists none of them, so the table and its order are as they were', () => {
    const program = compile('VAR t : TON; END_VAR\nt(IN := TRUE, PT := T#1s);')
    program.scan(0.1)
    const table = tableOf(program)
    expect(watchKeysOf(table)).toEqual(Object.keys(program.watch))
    expect(watchKeysOf(table)).toEqual(['t.Q', 't.ET'])
    expect([table['t.IN'], table['t.PT'], table['T.pt']]).toEqual([true, 1000, 1000])
    // its private state is not a value of it
    for (const name of ['t.running', 't.start', 't.prev', 't', 't.PT.0', 't.']) expect(watchHas(table, name), name).toBe(false)
    // a listed one is not an unlisted one
    expect([watchElementKey(table, 't.ET'), watchElementKey(table, 'T.PT')]).toEqual([null, 't.PT'])
  })

  const NESTED = `TYPE S : STRUCT t : TON; n : INT; END_STRUCT; END_TYPE
FUNCTION_BLOCK Inner
VAR_INPUT a : INT; END_VAR
VAR tm : TON; mem : INT; long : ARRAY[0..599] OF INT; END_VAR
tm(IN := a > 0, PT := T#1s);
mem := a * 2;
long[599] := a;
END_FUNCTION_BLOCK
PROGRAM Main
VAR x : Inner; arr : ARRAY[1..3] OF Inner; st : S; many : ARRAY[0..599] OF S; END_VAR
x(a := 5); arr[2](a := 7); st.t(IN := TRUE, PT := T#2s); st.n := 9;
many[599].t(IN := TRUE, PT := T#4s); many[599].n := 3;
END_PROGRAM
CONFIGURATION C
  TASK k(INTERVAL := T#20ms, PRIORITY := 1);
  PROGRAM A WITH k : Main;
END_CONFIGURATION`

  it('answers blocks inside blocks, arrays and structures', () => {
    const program = compile(NESTED)
    program.scan(0.02)
    program.scan(0.02)
    const table = tableOf(program)
    const read = (...names: string[]): unknown[] => names.map((n) => table[`A.${n}`])
    expect(read('x.a', 'x.mem', 'x.tm.IN', 'x.tm.PT', 'x.tm.ET', 'x.long[599]')).toEqual([5, 10, true, 1000, 20, 5])
    expect(read('arr[2].a', 'arr[2].tm.PT', 'arr[1].a', 'arr[4].a')).toEqual([7, 1000, 0, undefined])
    expect(read('st.t.PT', 'st.n', 'many[599].t.PT', 'many[599].n', 'many[598].n')).toEqual([2000, 9, 4000, 3, 0])
    // without the instance, when one holds it
    expect(watchElementKey(table, 'ST.T.pt')).toBe('A.st.t.PT')
    expect(watchElementsUnder(table, 'A.st', 64)).toEqual({ keys: ['A.st.t.Q', 'A.st.t.ET', 'A.st.t.IN', 'A.st.t.PT', 'A.st.n'], more: 0 })
    expect(watchElementsUnder(table, 'A.x', 3)).toEqual({ keys: ['A.x.a', 'A.x.tm.Q', 'A.x.tm.ET'], more: 603 })
  })

  it('reads a name as written before it reads it without an instance', () => {
    // `B.t` is the instance B's timer, and also A's variable `B` (a block with a `t`), without its instance
    const program = compile(`FUNCTION_BLOCK Hold
VAR t : TON; END_VAR
t(IN := TRUE, PT := T#9s);
END_FUNCTION_BLOCK
PROGRAM One
VAR B : Hold; END_VAR
B();
END_PROGRAM
PROGRAM Two
VAR t : TON; END_VAR
t(IN := TRUE, PT := T#1s);
END_PROGRAM
CONFIGURATION C
  TASK k(INTERVAL := T#20ms, PRIORITY := 1);
  PROGRAM A WITH k : One;
  PROGRAM B WITH k : Two;
END_CONFIGURATION`)
    program.scan(0.02)
    const table = tableOf(program)
    expect([table['B.t.PT'], table['A.B.t.PT']]).toEqual([1000, 9000])
    expect(watchElementKey(table, 'b.t.pt')).toBe('B.t.PT')
  })

  it('reads a block a program and its globals both declare as the program’s', () => {
    const program = compile(`VAR_GLOBAL t : TON; END_VAR
VAR t : TON; END_VAR
t(IN := TRUE, PT := T#3s);`)
    program.scan(0.1)
    expect(tableOf(program)['t.PT']).toBe(3000)
  })

  it('says which values are a block’s own, and shows no write of one', () => {
    const program = compile(NESTED)
    program.scan(0.02)
    const table = tableOf(program)
    for (const name of ['A.x.a', 'A.x.mem', 'A.x.tm.Q', 'A.st.t.PT', 'A.st.t.Q', 'a.many[599].t.pt', 'x.a']) expect(watchReadOnly(table, name), name).toBe(true)
    for (const name of ['A.st.n', 'A.many[599].n', 'A.nope', 'A', 'A.x']) expect(watchReadOnly(table, name), name).toBe(false)
    expect(putWatchValue(table, 'A.x.a', 1)).toBeNull()
    expect(putWatchValue(table, 'A.many[599].n', 8)!['A.many[599].n']).toBe(8)
    for (const over of [overlayTable({ z: 1 }, table), lazyTable(() => table)]) {
      expect([over['A.x.a'], watchReadOnly(over, 'A.x.a'), watchReadOnly(over, 'A.st.n'), watchElementKey(over, 'A.x.A'), watchElementsUnder(over, 'A.st', 1)?.more]).toEqual([5, true, false, 'A.x.a', 4])
    }
    expect(watchReadOnly({ 'A.x.a': 1 }, 'A.x.a')).toBe(false)
  })

  it('a write by such a name reaches nothing, which is why it is refused', () => {
    const program = compile('VAR t : TON; n : INT; END_VAR\nn := n + 1;\nIF n = 1 THEN t(IN := TRUE, PT := T#5s); END_IF;')
    program.scan(0.01)
    // (a force is this write, before and after each scan)
    for (const [name, v] of [['t.PT', 1], ['t.IN', false], ['t.Q', true]] as const) program.setInput(name, v)
    program.scan(0.01)
    const table = tableOf(program)
    expect([table['t.PT'], table['t.IN'], table['t.Q']]).toEqual([5000, true, false])
  })

  it('says whose bits can be forced, and leaves a block’s constant out', () => {
    const program = compile(`FUNCTION_BLOCK B
VAR CONSTANT k : INT := 3; END_VAR
VAR w : UINT; f : REAL; END_VAR
w := w + 1;
END_FUNCTION_BLOCK
PROGRAM Main
VAR b : B; c : CTU; t : TON; n : DINT; e : REAL; END_VAR
b(); c(PV := 3); t(PT := T#1s); n := n + 1;
END_PROGRAM`)
    program.scan(0.1)
    const table = tableOf(program)
    for (const over of [table, overlayTable({ z: 1 }, table), lazyTable(() => table)]) {
      expect(['b.w', 'n', 'c.CV', 'B.W'].map((k) => watchHoldsBits(over, k))).toEqual([true, true, true, true])
      expect(['c.PV', 't.PT', 't.ET', 't.Q', 'b.f', 'e', 'nope'].map((k) => watchHoldsBits(over, k))).toEqual([false, false, false, false, false, false, false])
    }
    expect(watchHoldsBits({ n: 1 }, 'n')).toBe(true)
    expect([watchHas(table, 'b.w'), watchHas(table, 'b.k')]).toEqual([true, false])
  })

  it('keeps motion inputs in deep memory and reports the axis state as an enumeration', () => {
    const text = `VAR axis1:AXIS_REF; power:MC_Power; END_VAR
      power(Axis:=axis1, Enable:=TRUE);`
    const program = compile(text)
    program.scan(0.01)
    expect(program.memoryTypes['axis1.State']).toBe('ENUM')
    expect(program.deepMemory['power.Enable']).toBe(true)
    expect(program.watch['power.Enable']).toBeUndefined()
    program.port('power.Enable').set(false)
    expect(program.deepMemory['power.Enable']).toBe(true)
  })
})
