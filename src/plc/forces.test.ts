import { describe, expect, it } from 'vitest'
import { memoryTable } from '../core/watchTable'
import { CONFORMANCE_CASES } from './conformanceCases'
import { compile } from './compile'
import { checkScans, randomForces, seeded } from './scanEngineOracle'
import type { CompiledProgram, TagValue } from './types'

// A force holds a value through the whole scan, whatever the program writes to it, and inside function blocks too
// (typed/hold.ts). A program that holds something runs other bodies than one that holds nothing, so the first thing
// held here is that the two do the same.

type Table = Readonly<Record<string, TagValue>>
/** every value, inside blocks too; on the typed engine a standard block's inputs as well */
const tableOf = (p: CompiledProgram): Table => {
  const plan = p.watchPlan?.()
  return plan ? memoryTable(plan.layout, plan.memory.slice(0)) : p.deepMemory
}
/** a scan as the link makes one: the held values before it and after it */
const scan = (p: CompiledProgram, dt = 0.01): void => {
  p.applyHeld!()
  p.scan(dt)
  p.applyHeld!()
}
const holds = (p: CompiledProgram, forces: Record<string, TagValue>): string[] => [...p.hold!(forces)].sort()

describe('the bodies that hold forced values', () => {
  it('clears a high bit after a wide force without changing adjacent bytes', () => {
    const p = compile('VAR w : LWORD; END_VAR')
    p.hold!({ w: '18446744073709551615' })
    p.applyHeld!()
    expect(p.get('w')).toBe('18446744073709551615')
    p.hold!({ 'w.63': false })
    p.applyHeld!()
    expect(p.get('w')).toBe('9223372036854775807')
  })

  it('do what the plain ones do, for the whole corpus, when what is held is no variable of the program', () => {
    const failures: string[] = []
    let compared = 0
    let left = 0
    for (const c of CONFORMANCE_CASES.filter((x) => !x.rejects)) {
      const src = `VAR_GLOBAL zzHeld : BOOL; END_VAR\n${c.src}`
      let plain: CompiledProgram
      let held: CompiledProgram
      try {
        plain = compile(src)
        held = compile(src)
      } catch {
        left++ // (a program that cannot be given another variable)
        continue
      }
      if (!held.hold || held.hold({ zzHeld: true }).size === 0) {
        left++
        continue
      }
      for (const [n, s] of [...c.steps, ...c.steps, ...c.steps].entries()) {
        const run = (p: CompiledProgram): string => {
          for (const [k, v] of Object.entries(s.in ?? {})) p.setInput(k, v)
          try {
            p.scan(s.dt ?? 0.1)
            return ''
          } catch (e) {
            return String((e as Error).message)
          }
        }
        // taken off and put back along the way: the swap moves no state
        if (n % 3 === 2) held.hold({})
        const faults = [run(plain), run(held)]
        if (n % 3 === 2) held.hold({ zzHeld: true })
        const a = plain.deepMemory
        const b = held.deepMemory
        const bad = Object.keys(a).filter((k) => k !== 'zzHeld' && !Object.is(a[k], b[k]))
        compared += Object.keys(a).length
        if (bad.length > 0 || faults[0] !== faults[1]) {
          failures.push(`${c.name} step ${n}: ${bad.slice(0, 3).map((k) => `${k} ${String(a[k])} / ${String(b[k])}`).join(', ')} ${faults.join(' | ')}`)
          break
        }
      }
    }
    expect(failures).toEqual([])
    expect(compared).toBeGreaterThan(3000)
    expect(left).toBeLessThan(CONFORMANCE_CASES.length / 5)
  })

  it('a restart holds nothing', () => {
    const p = compile('VAR x, seen : INT; END_VAR\nx := 1; seen := x;')
    p.hold!({ x: 9 })
    scan(p)
    p.restart!()
    scan(p)
    expect([p.get('x'), p.get('seen')]).toEqual([1, 1])
  })

  it('holds wrapped block members and individual bits while adjacent bits change, then releases them', () => {
    const src = `FUNCTION_BLOCK Counter VAR value : SINT; END_VAR
value := value + 1;
END_FUNCTION_BLOCK
PROGRAM Main VAR b : Counter; bits, seen : LWORD; END_VAR
b();
bits := bits XOR LWORD#16#8000000000000001;
seen := bits;
END_PROGRAM`
    const r = checkScans(src, [
      { dt: 0.01, expect: { 'b.value': -126, seen: '9223372036854775809' } },
      { dt: 0.01, expect: { 'b.value': -126, seen: '9223372036854775808' } },
      { dt: 0.01, expect: { 'b.value': -125, seen: 1 } },
    ], { forces: (i): Record<string, TagValue> => i < 2 ? { 'B.value': 130, 'bits.63': true } : {} })
    expect(r).toMatchObject({ scans: 3, checked: 9, held: 4, diffs: [], fault: null })
  })

  it('preserves stored forces through each completed scan of the corpus', () => {
    const failures: string[] = []
    let held = 0
    for (const [n, c] of CONFORMANCE_CASES.filter((x) => !x.rejects).entries()) {
      const steps = c.steps.map((s) => ({ in: s.in, dt: s.dt ?? 0.1 }))
      const r = checkScans(c.src, steps, { forces: randomForces(seeded(n * 31 + 1), 2) })
      held += r.held
      if (r.diffs.length > 0) failures.push(`${c.name}: ${r.diffs[0]!}`)
    }
    expect(failures).toEqual([])
    expect(held).toBeGreaterThan(200)
  })
})

describe('forces on the typed engine', () => {
  it('hold a variable of every type against every write, through the scan', () => {
    const types: [string, TagValue, string, TagValue][] = [
      ['BOOL', true, 'FALSE', true], ['SINT', -5, '1', -5], ['USINT', 250, '1', 250], ['BYTE', 200, '1', 200], ['INT', -300, '1', -300],
      ['UINT', 60000, '1', 60000], ['WORD', 65535, '1', 65535], ['DINT', -70000, '1', -70000], ['UDINT', 4000000000, '1', 4000000000], ['DWORD', 4294967295, '1', 4294967295],
      ['LINT', -9007199254740991, '1', -9007199254740991], ['ULINT', 9007199254740991, '1', 9007199254740991], ['LWORD', 7, '1', 7],
      ['REAL', 1.5, '2.5', 1.5], ['LREAL', -2.25, '2.5', -2.25], ['TIME', 1234, 'T#5s', 1234],
    ]
    for (const [t, value, written, want] of types) {
      const p = compile(`VAR x : ${t}; seen : ${t}; after : INT; END_VAR\nx := ${written};\nseen := x;\nafter := after + 1;`)
      expect(holds(p, { x: value }), t).toEqual(['x'])
      scan(p)
      expect([t, p.get('x'), p.get('seen'), p.get('after')]).toEqual([t, want, want, 1])
      p.hold!({})
      scan(p)
      expect([t, p.get('after')]).toEqual([t, 2])
      expect(p.get('seen'), t).not.toBe(want)
    }
  })

  it('hold elements, fields, bits, outputs of calls, a loop counter and a whole copy', () => {
    const p = compile(`TYPE S : STRUCT a : INT; b : INT; END_STRUCT; END_TYPE
  FUNCTION_BLOCK Give VAR_OUTPUT o : INT; END_VAR VAR_IN_OUT io : INT; END_VAR o := 5; io := io + 1; END_FUNCTION_BLOCK
  PROGRAM Main
VAR arr : ARRAY[0..3] OF INT; s, s2 : S; w : WORD; lw : LWORD; i, n, k, io : INT; g : Give; seen : ARRAY[0..9] OF INT; sb : BOOL; END_VAR
  i := 2; arr[i] := 9; seen[0] := arr[2];
  s2.a := 1; s2.b := 2; s := s2; seen[1] := s.b; seen[2] := s.a;
  w := 0; sb := w.3; seen[3] := WORD_TO_INT(w);
  lw := 0;
  g(io := io, o => k); seen[4] := k; seen[5] := io;
  FOR n := 1 TO 3 DO seen[6] := seen[6] + n; END_FOR;
  END_PROGRAM`)
    expect(holds(p, { 'arr[2]': 77, 's.b': 88, 'w.3': true, 'lw.40': true, k: 66, io: 11, n: 100 })).toEqual(['arr[2]', 'io', 'k', 'lw.40', 'n', 's.b', 'w.3'])
    scan(p)
    expect([0, 1, 2, 3, 4, 5, 6].map((x) => p.get(`seen[${x}]`) ?? p.memory[`seen[${x}]`])).toEqual([77, 88, 1, 8, 66, 11, 300])
    expect([p.get('sb'), p.memory.lw]).toEqual([true, 2 ** 40])
  })

  it('hold what is inside blocks: inputs, outputs, own variables, and blocks inside blocks and arrays', () => {
    const p = compile(`FUNCTION_BLOCK Zone
VAR_INPUT a : INT; END_VAR
VAR_OUTPUT q : INT; END_VAR
VAR count : INT; tm : TON; c : INT; END_VAR
  count := count + 1; c := count; tm(IN := TRUE, PT := T#1s); q := a * 10 + count;
  END_FUNCTION_BLOCK
  PROGRAM Main
VAR z : Zone; zs : ARRAY[1..3] OF Zone; t : TON; done : BOOL; out : INT; out2 : INT; END_VAR
  t(IN := TRUE, PT := T#10s, Q => done);
  z(a := 3, q => out);
  zs[2](a := 4);
  out2 := zs[2].q;
  END_PROGRAM`)
    expect(holds(p, { 't.Q': true, 'z.a': 7, 'z.count': 100, 'zs[2].q': 1, 'zs[2].tm.PT': 50, 'zs[2].c': -1 })).toHaveLength(6)
    for (let i = 0; i < 10; i++) scan(p)
    const t = tableOf(p)
    expect([t.done, t['t.Q'], t.out, t['z.c'], t.out2, t['zs[2].tm.Q'], t['zs[2].c'], t['zs[2].count']]).toEqual([true, true, 170, 100, 1, true, -1, 10])
    // the others of the array are their own
    expect([t['zs[1].c'], t['zs[3].q']]).toEqual([0, 0])
    p.hold!({})
    scan(p)
    const after = tableOf(p)
    expect([after.done, after['z.a'], after['z.count'], after['zs[2].c']]).toEqual([false, 3, 101, 11])
  })

  it("hold a standard block's inputs as a call would give them, an edge's included", () => {
    const p = compile(`VAR off, on : BOOL; c, c2, c3 : CTU; r, r2 : R_TRIG; f : F_TRIG; tp : TP; ud : CTUD; wide : CTU_LINT; sr : SR; edges, falls, runs : INT; n : DINT; END_VAR
  on := TRUE; n := n + 1;
  c(CU := off, PV := 3);
  c2(CU := (n MOD 2) = 0, PV := 3);
  c3(PV := 9);
  r(CLK := off); IF r.Q THEN edges := edges + 1; END_IF;
  f(CLK := on); IF f.Q THEN falls := falls + 1; END_IF;
  tp(IN := off, PT := T#30ms); IF tp.Q THEN runs := runs + 1; END_IF;
  ud(CU := off, CD := off, PV := 5);
  wide(CU := (n MOD 2) = 0, PV := 1000);
  sr(SET1 := off, RESET := off);`)
    for (let i = 0; i < 4; i++) scan(p)
    const before = p.get('c2.CV') ?? tableOf(p)['c2.CV']
    expect(holds(p, { 'c.CU': true, 'c2.CU': false, 'c3.CU': true, 'r.CLK': true, 'f.CLK': false, 'tp.IN': true, 'ud.CD': true, 'wide.PV': 1, 'sr.S1': true, 'c.PV': 1 })).toHaveLength(10)
    for (let i = 0; i < 6; i++) scan(p)
    const t = tableOf(p)
    // one rising edge each, however long it is held; a counter held off counts no more
    expect([t['c.CV'], t['c.Q'], t['c3.CV'], t.edges, t.falls, t['c2.CV'], t['ud.CV'], t['sr.Q1'], t['wide.Q']]).toEqual([1, true, 1, 1, 1, before, -1, true, true])
    expect(t.runs).toBe(3) // one pulse of three scans, not one a scan
    p.hold!({})
    for (let i = 0; i < 2; i++) scan(p)
    // (the preset the call gives again: one counted is not three)
    expect(tableOf(p)['c.Q']).toBe(false)
  })

  it('hold an input by the longer name a call may use, and a 64-bit one as it changes', () => {
    const p = compile('VAR off : BOOL; n : DINT; c : CTU; s : SR; r : RS; w : CTU_LINT; END_VAR\nn := n + 1; c(CU := (n MOD 2) = 0, RESET := off, PV := 100); s(SET1 := off); r(SET := TRUE, RESET1 := off); w(CU := (n MOD 2) = 0, PV := 1000);')
    for (let i = 0; i < 6; i++) scan(p)
    expect([tableOf(p)['c.CV'], tableOf(p)['r.Q1']]).toEqual([3, true])
    expect(holds(p, { 'c.R': true, 's.S1': true, 'r.R1': true, 'w.PV': 2 })).toHaveLength(4)
    scan(p)
    expect(['c.CV', 's.Q1', 'r.Q1', 'w.Q'].map((k) => tableOf(p)[k])).toEqual([0, true, false, true])
    p.hold!({ 'w.PV': 500 })
    scan(p)
    expect(tableOf(p)['w.Q']).toBe(false)
  })

  it('hold through a FUNCTION, a METHOD, a global and a CONFIGURATION', () => {
    const p = compile(`VAR_GLOBAL g : INT; seen : ARRAY[0..3] OF INT; END_VAR
  FUNCTION Bump : INT
VAR_INPUT x : INT; END_VAR
VAR_EXTERNAL g : INT; END_VAR
  g := 1; Bump := g + x;
  END_FUNCTION
  FUNCTION_BLOCK Box
VAR n : INT; END_VAR
  METHOD Set : INT
  n := 5; Set := n;
  END_METHOD
  END_FUNCTION_BLOCK
  PROGRAM Main
VAR_EXTERNAL g : INT; seen : ARRAY[0..3] OF INT; END_VAR
VAR b : Box; END_VAR
  g := 2; seen[0] := g;
  seen[1] := Bump(10);
  seen[2] := b.Set();
  END_PROGRAM
  CONFIGURATION C
  TASK k(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM A WITH k : Main;
  END_CONFIGURATION`)
    expect(holds(p, { g: 40, 'A.b.n': 9 })).toEqual(['A.b.n', 'g'])
    scan(p)
    expect([0, 1, 2].map((i) => p.memory[`seen[${i}]`])).toEqual([40, 50, 9])
  })

  it('do not take a constant, a STRING, private state or a name that is no value', () => {
    const p = compile(`FUNCTION_BLOCK B VAR CONSTANT k : INT := 3; END_VAR VAR n : INT; END_VAR n := k; END_FUNCTION_BLOCK
  PROGRAM Main
VAR CONSTANT c : INT := 1; END_VAR
VAR s : STRING; t : TON; x, y : INT; cnt : CTU; b : B; a : ARRAY[0..2] OF INT; END_VAR
  t(IN := TRUE, PT := T#1s); b(); cnt(PV := 3); x := c; END_PROGRAM`)
    expect(holds(p, { c: 5, s: 'hi', 't.running': true, 't.start': 1, t: 1, nope: 1, 'x.16': true, 'x.1.2': true, 'b.k': 4, 'cnt.PV.0': true, 'x.0.0': true, y: 'abc', 'a[3]': 1, a: 1, 'x.': 1, 't.prev': true })).toEqual([])
    expect(holds(p, { 'x.15': true, 'b.n': 1, 'T.pt': 5 })).toEqual(['T.pt', 'b.n', 'x.15'])
  })
})
