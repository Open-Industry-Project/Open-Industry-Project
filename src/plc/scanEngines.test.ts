// Targeted cases for evaluation order, block inputs, loop counters and string copies.

import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { checkScans } from './scanEngineOracle'
import type { TagValue } from './types'

describe('evaluation order and long bodies', () => {
  const checkTrace = (src: string, trace: Record<string, TagValue>[]): void => {
    const r = checkScans(src, trace.map((expected) => ({ dt: 0.1, expect: expected })))
    expect(r).toMatchObject({ scans: trace.length, diffs: [], fault: null })
    expect(r.checked).toBeGreaterThan(0)
  }

  it('a subscript read through a call runs the call once', () => {
    checkTrace(`TYPE S : STRUCT j : INT; END_STRUCT; END_TYPE
VAR_GLOBAL cnt : INT; END_VAR
FUNCTION Next : INT VAR_EXTERNAL cnt : INT; END_VAR cnt := cnt + 1; Next := 0; END_FUNCTION
PROGRAM Main VAR_EXTERNAL cnt : INT; END_VAR VAR s : ARRAY[0..1] OF S; a : ARRAY[0..3] OF INT; r : INT; END_VAR
r := a[s[Next()].j]; r := a[s[s[Next()].j].j];
END_PROGRAM`, [{ cnt: 2 }, { cnt: 4 }, { cnt: 6 }])
  })

  it('32-bit products and MUL, at the edges of each type', () => {
    checkTrace(`PROGRAM Main
VAR u : UDINT := 16#FFFFFFFF; d : DINT := 16#7FFFFFFF; n : DINT := -2147483647; w : DWORD := 16#FFFFFFFF;
  ru : UDINT; ru2 : UDINT; ru3 : UDINT; rd : DINT; rd2 : DINT; rd3 : DINT; rw : DWORD; END_VAR
ru := u * u; ru2 := MUL(u, u); ru3 := MUL(u, u, u);
rd := d * n; rd2 := MUL(d, n); rd3 := MUL(d, d, n);
rw := MUL(w, w, w);
u := u - 12345; d := d - 777; n := n + 999; w := w XOR 16#00010003;
END_PROGRAM`, [0n, 1n, 2n].map((i) => {
      const u = 0xffff_ffffn - 12345n * i
      const d = 0x7fff_ffffn - 777n * i
      const n = -0x7fff_ffffn + 999n * i
      const w = i === 1n ? 0xfffe_fffcn : 0xffff_ffffn
      const ru = Number(BigInt.asUintN(32, u * u))
      const rd = Number(BigInt.asIntN(32, d * n))
      return {
        ru, ru2: ru, ru3: Number(BigInt.asUintN(32, u ** 3n)),
        rd, rd2: rd, rd3: Number(BigInt.asIntN(32, d * d * n)),
        rw: Number(BigInt.asUintN(32, w ** 3n)),
      }
    }))
  })

  it('MUX with a selector outside its inputs', () => {
    checkTrace(`PROGRAM Main VAR k : INT := -2; r : INT; END_VAR
r := MUX(k, 10, 20, 30); k := k + 1;
END_PROGRAM`, [0, 0, 10, 20, 30, 0].map((r) => ({ r })))
  })

  const nested = (depth: number, inner: string): string => {
    const filler = Array.from({ length: 40 }, (_, i) => `a[${i % 10}] := a[${(i + 1) % 10}] + x * ${i};`).join('\n')
    let body = `${filler}\n${inner}`
    for (let d = 0; d < depth; d++) body = `${filler}\nIF x > ${d - 3} THEN\n${body}\nEND_IF;\nx := x + 1;`
    return body
  }

  it('compiles a deeply nested 12 kB statement list within the time budget', () => {
    const src = `PROGRAM Main VAR a : ARRAY[0..9] OF DINT; x : DINT; END_VAR\n${nested(12, '')}\nEND_PROGRAM`
    expect(src.length).toBeGreaterThan(12_000)
    const t0 = performance.now()
    compile(src)
    // 13 s when each nested list was generated again for every frame it might land in
    expect(performance.now() - t0).toBeLessThan(1000)
  })

  it.each([[-2, 1, 3], [0, 2, 2]])('EXIT, CONTINUE and RETURN in nested lists starting at %i', (start, visits, completed) => {
    checkTrace(`PROGRAM Main VAR a : ARRAY[0..9] OF DINT; x : DINT; i : INT; n : INT; m : INT; END_VAR
x := ${start};
FOR i := 1 TO 5 DO
${nested(4, 'IF i = 2 THEN CONTINUE; END_IF;\nn := n + 1;\nIF i = 4 THEN EXIT; END_IF;')}
m := m + 1;
END_FOR;
${nested(3, 'IF n > 0 THEN RETURN; END_IF;')}
n := 100;
END_PROGRAM`, [1, 2, 3].map((scan) => ({ i: 4, n: scan * visits, m: scan * completed })))
  })
})

describe('standard block inputs, loop counters and arithmetic results', () => {
  const checkAfter = (src: string, scans: number, want: Record<string, TagValue>): void => {
    const steps = Array.from({ length: scans }, (_, i) => ({ dt: 0.1, expect: i === scans - 1 ? want : undefined }))
    expect(checkScans(src, steps)).toMatchObject({ scans, diffs: [], fault: null })
  }

  it('a timer keeps IN and PT a later call leaves out', () => {
    const src = `PROGRAM Main VAR t : TON; n : INT; q : BOOL; e : TIME; END_VAR
n := n + 1;
IF n = 1 THEN t(IN := TRUE, PT := T#200ms); ELSE t(); END_IF;
q := t.Q; e := t.ET;
END_PROGRAM`
    checkAfter(src, 2, { q: false, e: 100 })
    checkAfter(src, 3, { q: true, e: 200 }) // IN stayed TRUE and PT 200 ms; with them read as FALSE and 0, Q never rose
  })

  it('a counter keeps PV, and R stays as the last call gave it', () => {
    const src = `PROGRAM Main VAR c : CTU; k : CTU; n : INT; x : BOOL; q : BOOL; v : INT; kv : INT; END_VAR
n := n + 1; x := NOT x;
IF n = 1 THEN c(CU := x, PV := 3); k(CU := x, R := TRUE); ELSE c(CU := x); k(CU := x); END_IF;
q := c.Q; v := c.CV; kv := k.CV;
END_PROGRAM`
    checkAfter(src, 4, { v: 2, q: false, kv: 0 }) // PV read as 0 would make Q TRUE from the first count
    checkAfter(src, 5, { v: 3, q: true, kv: 0 })
  })

  it('a trigger left without CLK sees no edge, and a latch keeps both its inputs', () => {
    const src = `PROGRAM Main VAR f : F_TRIG; r : R_TRIG; s : SR; n : INT; fq : BOOL; rq : BOOL; sq : BOOL; END_VAR
n := n + 1;
IF n = 1 THEN f(CLK := TRUE); r(CLK := TRUE); s(S1 := TRUE); ELSE f(); r(); s(R := TRUE); END_IF;
fq := f.Q; rq := r.Q; sq := s.Q1;
END_PROGRAM`
    checkAfter(src, 1, { fq: false, rq: true, sq: true })
    checkAfter(src, 2, { fq: false, rq: false, sq: true }) // S1 is still TRUE, and set dominates the R the call gave
  })

  it('counters prefer RESET and latches prefer short names when both aliases are supplied', () => {
    // each pair is given opposite values, so taking the other spelling changes what the block does
    const src = `PROGRAM Main
VAR n : INT; a : BOOL; b : BOOL; c1 : CTU; c2 : CTUD; c3 : CTU_DINT; s1 : SR; s2 : RS; END_VAR
n := n + 1; a := (n MOD 2) = 0; b := (n MOD 6) < 3;
c1(CU := a, R := b, RESET := NOT b, PV := 100);
c2(CU := a, CD := FALSE, RESET := b, R := NOT b, LD := FALSE, PV := 100);
c3(CU := a, R := b, RESET := NOT b, PV := 100);
s1(S1 := a, SET1 := NOT a, R := b, RESET := NOT b);
s2(S := a, SET := NOT a, R1 := b, RESET1 := NOT b);
END_PROGRAM`
    let up = 0
    let pair = 0
    let sr = false
    let rs = false
    const r = checkScans(src, Array.from({ length: 40 }, (_, i) => {
      const a = (i + 1) % 2 === 0
      const b = (i + 1) % 6 < 3
      up = b ? up + Number(a) : 0
      pair = b ? 0 : pair + Number(a)
      sr = a || (sr && !b)
      rs = !b && (a || rs)
      return { dt: 0.05, expect: { 'c1.CV': up, 'c2.CV': pair, 'c3.CV': up, 's1.Q1': sr, 's2.Q1': rs } }
    }))
    expect(r.refused).toBeUndefined()
    expect(r.fault).toBeNull()
    expect(r.diffs).toEqual([])
    expect(r.checked).toBeGreaterThan(40 * 10)
  })

  it('a FOR variable is one step past its last pass after the loop', () => {
    checkAfter(`PROGRAM Main
VAR a : INT; b : INT := 9; c : INT; d : INT; e : INT; f : USINT; g : LINT; h : LINT; k : INT; m : DINT := 3; n : INT; END_VAR
n := 0;
FOR a := 1 TO 3 DO n := n + 1; END_FOR;
FOR b := 5 TO 4 DO n := n + 100; END_FOR;
FOR c := 10 TO 0 BY -3 DO n := n + 1; END_FOR;
FOR d := 1 TO 5 DO IF d = 2 THEN EXIT; END_IF; END_FOR;
FOR e := 32000 TO 32767 BY 500 DO n := n + 1; END_FOR;
FOR f := 250 TO 255 DO n := n + 1; END_FOR;
FOR g := 1 TO 3 DO n := n + 1; END_FOR;
FOR h := 9223372036854775805 TO 9223372036854775807 DO n := n + 1; END_FOR;
FOR k := 1 TO m DO n := n + 1; END_FOR;
END_PROGRAM`, 2, {
      a: 4,
      // no pass: the start value
      b: 5,
      c: -2,
      // left by EXIT: the pass it left
      d: 2,
      // the step past the last pass is out of the type's range, and wraps
      e: -32536,
      f: 0,
      g: 4,
      // a 64-bit counter at the edge of its range has no next value
      h: '9223372036854775807',
      k: 4,
      n: 24,
    })
  })

  it('REAL ADD and MUL with three inputs round after each step, as the operators do', () => {
    // 2^24 + 1 rounds back to 2^24 in a REAL, twice; summed in binary64 and rounded once it would be 2^24 + 2
    checkAfter(`PROGRAM Main VAR a : REAL := 16777216.0; b : REAL := 1.0; s : REAL; s2 : REAL; same : BOOL; END_VAR
s := ADD(a, b, b); s2 := a + b + b; same := s = s2;
END_PROGRAM`, 1, { s: 16777216, same: true })
    // rounded once, this product is 67178.6640625
    checkAfter(`PROGRAM Main VAR a : REAL := 88.0; b : REAL := 125.33333587646484; c : REAL := 6.090909004211426; p : REAL; p2 : REAL; same : BOOL; END_VAR
p := MUL(a, b, c); p2 := a * b * c; same := p = p2;
END_PROGRAM`, 1, { p: 67178.671875, same: true })
  })

  it('an INT MUL with four inputs wraps after each step, past what binary64 holds exactly', () => {
    // 32767^4 is past 2^53, so one wrap at the end of a binary64 product answers 0
    checkAfter(`PROGRAM Main VAR i : INT := 32767; p : INT; p2 : INT; END_VAR
p := MUL(i, i, i, i); p2 := i * i * i * i;
END_PROGRAM`, 1, { p: 1, p2: 1 })
  })
})

describe('STRING copies through fields and block calls', () => {
  // Pick changes gs while finding the destination. The source must already
  // have been read. Empty strings also overwrite non-empty destinations.
  const src = `TYPE Rec : STRUCT name : STRING[12]; tag : STRING[4]; END_STRUCT; END_TYPE
VAR_GLOBAL gs : STRING[20]; END_VAR
FUNCTION Pick : INT VAR_INPUT i : INT; END_VAR VAR_EXTERNAL gs : STRING[20]; END_VAR
gs := CONCAT(gs, 'x'); Pick := i;
END_FUNCTION
FUNCTION_BLOCK Relay
VAR_INPUT msg : STRING[10]; END_VAR
VAR_IN_OUT io : STRING[6]; END_VAR
VAR_OUTPUT last : STRING[30]; short : STRING[3]; END_VAR
VAR held : STRING[8]; END_VAR
held := msg; last := held; short := msg; io := CONCAT(short, io);
END_FUNCTION_BLOCK
PROGRAM Main
VAR_EXTERNAL gs : STRING[20]; END_VAR
VAR k : INT; j : INT; a : STRING[80]; b : STRING[5]; c : STRING[80]; d : STRING; arr : ARRAY[0..3] OF STRING[7];
  recs : ARRAY[1..3] OF Rec; r : Rec; fb : Relay; o1 : STRING[4]; o2 : STRING[40]; io1 : STRING[6]; ios : ARRAY[0..2] OF STRING[6];
  e : STRING[9]; f : STRING[30]; fb2 : Relay; o3 : STRING[12]; END_VAR
k := k + 1; j := ABS(k MOD 3);
IF LEN(a) > 70 THEN a := ''; END_IF;
a := CONCAT(a, INT_TO_STRING(k));
b := a; c := b; d := c; a := a; c := a;
arr[j] := a; arr[3] := arr[j]; arr[j] := arr[j];
recs[j + 1].name := a; r := recs[j + 1]; recs[3].tag := r.name; r.tag := arr[3];
gs := a;
arr[Pick(j)] := gs;
io1 := b;
fb(msg := a, io := io1, last => o1, short => o2);
fb(msg := o2, io := ios[j], last => recs[2].name);
f := a; IF (k MOD 4) = 0 THEN f := e; END_IF;
IF (k MOD 5) = 0 THEN ios[2] := e; recs[1].tag := e; END_IF;
fb2(msg := e, io := ios[2], last => o3);
END_PROGRAM`

  it('copies the source before Pick mutates it and respects each destination capacity', () => {
    let text = ''
    const steps = Array.from({ length: 120 }, (_, i) => {
      const k = i + 1
      text = (text.length > 70 ? '' : text) + k
      return {
        dt: 0.01,
        expect: {
          [`arr[${k % 3}]`]: text.slice(0, 7), gs: (text + 'x').slice(0, 20),
          o1: text.slice(0, 4), o2: text.slice(0, 3), f: k % 4 === 0 ? '' : text.slice(0, 30),
        },
      }
    })
    expect(checkScans(src, steps)).toMatchObject({ scans: 120, fault: null, diffs: [] })
  })
})
