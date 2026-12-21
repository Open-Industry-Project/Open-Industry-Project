import { expect, it } from 'vitest'
import { compile } from './compile'
import { controllerDiagnostics, controllerSource, defaultController, runnableSource } from './controller'
import { LocalPlcLink } from './link/plcLink'
import { installCompiler } from './rustCompiler'
import { wasmCompiler } from './rustCompilerWasm'
import { sourceImage, sourceIssues } from './sourceProgram'

it('keeps scalar in-out copy-back, bit writes and nested array calls in scan order', () => {
  const src = `VAR_GLOBAL calls : INT; END_VAR
    FUNCTION IndexOf : INT
      VAR_EXTERNAL calls : INT; END_VAR
      calls := calls + 1; IndexOf := 1;
    END_FUNCTION
    FUNCTION_BLOCK Increase
      VAR_IN_OUT v : INT; END_VAR
      VAR_OUTPUT last : INT; END_VAR
      v := v + 1; last := v + 5;
    END_FUNCTION_BLOCK
    PROGRAM Main
      VAR a : ARRAY[1..2] OF INT; f : Increase; i, x : INT; END_VAR
      FOR i := 1 TO 2 DO
        f(v := a[IndexOf()]);
        a[IndexOf()].3 := TRUE;
        x := x + a[i];
      END_FOR;
      f(v := x, last => x);
    END_PROGRAM`
  const controller = compile(src)
  // Each iteration resolves the in-out index on entry and copy-back, then again to read and write the bit.
  for (const [calls, first, x] of [[8, 10, 15], [16, 12, 32], [24, 14, 51]] as const) {
    controller.scan(0.01)
    const expected = { calls, 'a[1]': first, 'a[2]': 0, 'f.last': x, x }
    expect(controller.deepMemory).toMatchObject(expected)
    expect(controller.watch).toMatchObject(expected)
  }
})

it('evaluates the operands around a computed array read in order', () => {
  const src = `VAR_GLOBAL cursor: INT; END_VAR
    FUNCTION Advance: INT
      VAR_EXTERNAL cursor: INT; END_VAR
      cursor := cursor + 1; Advance := 7;
    END_FUNCTION
    VAR a: ARRAY[0..2] OF INT := [5, 8, 12]; x,y:INT; END_VAR
    x := Advance() + a[cursor];
    y := cursor + a[Advance() - 5];`
  const controller = compile(src)
  controller.scan(.01)
  expect(controller.memory).toMatchObject({ cursor: 2, x: 15, y: 13 })
})

it('reports the original arithmetic fault site after flattening indexed variables', () => {
  const src = '(* 📦 *)\nVAR a:ARRAY[1..3] OF INT; i:INT:=1; x:INT; END_VAR\nx := 17 / a[i];'
  const controller = compile(src)
  expect(() => controller.scan(0.01)).toThrow(expect.objectContaining({
    pos: expect.objectContaining({ offset: src.indexOf('/') }),
  }))
})

it.each(['/', 'MOD'])('reports %s by literal zero only when the function takes that branch', op => {
  const src = `(* 📦 *)
    FUNCTION Evaluate : INT
      VAR_INPUT n : INT; END_VAR
      IF n > 1 THEN Evaluate := n ${op} 0; ELSE Evaluate := n; END_IF;
    END_FUNCTION
    VAR x : INT; END_VAR
    x := Evaluate(x + 1);`
  const controller = compile(src)
  controller.scan(.01)
  expect(controller.memory.x).toBe(1)
  expect(() => controller.scan(.01)).toThrow(expect.objectContaining({
    pos: expect.objectContaining({ offset: src.indexOf(op) }),
  }))
})

it('shares positioned Rust errors between Check and Apply after a length-changing edit', () => {
  const src = '(* 📦 *)\r\nVAR b:BOOL; n:INT; END_VAR\r\nb:=n; n:=Missing; b:=n AND TRUE;'
  const shifted = '(* extra line *)\r\n' + src
  const rust = wasmCompiler()
  const no = (): never => { throw Error('unexpected host pass') }
  let checks = 0
  const restore = installCompiler({
    ...rust, lex: no, emit: no, plan: no,
    issues(text) { checks++; return rust.issues(text) },
  })
  try {
    for (const [i, text] of [src, shifted].entries()) {
      const found = controllerDiagnostics(text, null)
      expect(found.source).toHaveLength(3)
      expect(found.source).toEqual(sourceIssues(text))
      expect(found.source[1]!.pos).toEqual({ line: 3 + i, col: 10, offset: text.indexOf('Missing') })
      expect(() => compile(text)).toThrow(found.source[0]!.message)
    }
    expect(checks).toBe(2)
  } finally {
    restore()
  }
})

it('keeps literal, text and address diagnostics at the original UTF-16 locations', () => {
  for (const line of [
    'VAR mask:BYTE; END_VAR mask:=2#012;',
    'VAR s:STRING; w:WSTRING; END_VAR s:=w; s:=s+s;',
    'VAR c:CHAR; good:BOOL; END_VAR c:=\'a\'; good:=c=\'abc\';',
    'VAR n AT %IX0.0 : INT; END_VAR',
    'VAR n:TIME; END_VAR n:=SEL(TRUE,T#1s,1);',
  ]) {
    const source = '(* 📦 *)\r\n' + line
    expect(sourceImage(source)).toBeUndefined()
    const issues = sourceIssues(source)
    expect(issues?.length, line).toBeGreaterThan(0)
    expect(issues![0]!.pos.line, line).toBe(2)
    expect(controllerDiagnostics(source, null).source, line).toEqual(issues)
    expect(() => compile(source)).toThrow(issues![0]!.message)
  }
})

it('runs resource-local tasks with a rising edge and input and output connections', () => {
  const src = `PROGRAM Clock
    VAR_OUTPUT high: BOOL; END_VAR
    high := NOT high;
    END_PROGRAM
    PROGRAM Counter
    VAR_INPUT amount: INT; END_VAR
    VAR_OUTPUT n: INT; END_VAR
    n := n + amount;
    END_PROGRAM
    CONFIGURATION Cell
    VAR_GLOBAL total: INT; END_VAR
    RESOURCE Drive ON CPU
      TASK T(INTERVAL := T#10ms, PRIORITY := 0);
      PROGRAM A WITH T : Clock;
    END_RESOURCE
    RESOURCE Monitor ON CPU
      TASK T(SINGLE := A.high, PRIORITY := 1);
      PROGRAM B WITH T : Counter(amount := 3, n => total);
    END_RESOURCE
    END_CONFIGURATION`
  const program = compile(src)
  for (const total of [3, 3, 6, 6, 9]) {
    program.scan(.01)
    expect(program.memory).toMatchObject({ 'B.n': total, total })
  }
  program.restart!()
  program.scan(.01)
  expect(program.memory).toMatchObject({ 'A.high': true, 'B.n': 3, total: 3 })
  for (const invalid of ['amount := TRUE', 'missing := 3', 'amount := 3, amount := 3']) {
    expect(sourceImage(src.replace('amount := 3', invalid))).toBeUndefined()
  }
})

const line = `(* 📦 *) VAR_GLOBAL enable : BOOL := TRUE; END_VAR
FUNCTION_BLOCK Line
 VAR m : Counter; END_VAR
 VAR_OUTPUT seen : DINT; END_VAR
 m(delta := 3, value => seen);
END_FUNCTION_BLOCK
FUNCTION_BLOCK Counter
 VAR_INPUT delta : DINT; END_VAR
 VAR_OUTPUT value : DINT := 9; END_VAR
 IF enable THEN value := value + delta; END_IF;
END_FUNCTION_BLOCK
VAR a, b : Line; END_VAR
VAR_OUTPUT total : DINT; END_VAR
b(); a(); total := a.seen + b.seen;`

it('goes from UTF-16 source to a controller without host parsing, checking, layout or emission', () => {
  const rust = wasmCompiler()
  const no = (): never => { throw Error('unexpected compiler pass') }
  const restore = installCompiler({
    ...rust, lex: no, emit: no, plan: no,
  })
  try {
    expect(sourceImage(line)).toBeDefined()
    const one = compile(line)
    const two = compile(line)
    one.scan(.01)
    one.scan(.01)
    expect(one.get('total')).toBe(30)
    expect(two.get('total')).toBe(0)
    one.restart!()
    one.scan(.01)
    expect(one.get('total')).toBe(24)
    one.setInput('enable', false)
    expect(one.poke!('a.m.value', 18)).toBe(true)
    one.scan(.01)
    expect(one.get('total')).toBe(30)
  } finally {
    restore()
  }
})

it('uses only Rust for held bodies, including edge storage, wide pins and loop counters', () => {
  const text = `VAR t:TP; c:CTU_LINT; r:R_TRIG; s:SR; n,sum:INT; ok:BOOL; END_VAR
    c(CU := FALSE, PV := 9);
    r(); s(S1 := FALSE); t(IN := FALSE, PT := T#1s);
    ok := c.Q AND s.Q1 AND t.Q AND r.Q;
    sum := 0;
    FOR n := 1 TO 3 DO sum := sum + n; END_FOR;`
  const rust = wasmCompiler()
  const no = (): never => { throw Error('unexpected host compilation') }
  const restore = installCompiler({
    ...rust, lex: no, emit: no, plan: no,
  })
  try {
    const program = compile(text)
    const held = { 'c.CU': true, 'c.PV': 1, 'r.CLK': true, 's.S1': true, 't.IN': true, n: 10 }
    // A live controller can generate its forced bodies after the active compiler changes.
    const reset = installCompiler(undefined)
    try {
      for (const [values, count, sum, ok] of [
        [held, 1, 30, true],
        [held, 1, 30, false],
        [{}, 1, 6, false],
        [{ ...held, n: 7 }, 2, 21, false],
        [{}, 2, 6, false],
      ] as const) {
        expect(program.hold!(values).size).toBe(Object.keys(values).length)
        program.applyHeld!()
        program.scan(.01)
        program.applyHeld!()
        expect(program.memory).toMatchObject({ 'c.CV': count, sum, ok })
      }
    } finally { reset() }
  } finally {
    restore()
  }
})

it('rejects a declined online edit and keeps the running program intact', () => {
  const src = 'VAR_OUTPUT count : DINT; END_VAR count := count + 1;'
  const call = src.replace('count + 1', 'count + 2')
  const rust = wasmCompiler()
  const restore = installCompiler({
    ...rust,
    build: text => text === call ? undefined : rust.build(text),
    compileProgram: text => text === call ? undefined : rust.compileProgram(text),
  })
  try {
    expect(sourceImage(src)).toBeDefined()
    expect(sourceImage(call)).toBeUndefined()
    const first = new LocalPlcLink(src)
    expect(first.step({}, .01).count).toBe(1)
    expect(() => first.prepareChange(call)).toThrow(/PLC engine does not run/)
    expect(first.prepareChange(src.replace('DINT', 'UDINT'))).toBeNull()
    expect(() => first.prepareChange(src.replace('1;', 'TRUE;'))).toThrow()
    expect(first.step({}, .01).count).toBe(2)
  } finally {
    restore()
  }
})

it('preserves DINT results and rounds each square root to REAL before the next scan', () => {
  const src = `VAR n : DINT := -9; g : DINT := 4; b : BOOL; r : REAL := -2.5; END_VAR
    n := ABS(n) + 2;
    n := MIN(ABS(n - 1), MAX(1, g, n));
    n := LIMIT(0, n, 100);
    n := SEL(n < 0, n, ABS(n));
    b := SEL(b, NOT b, MOVE(b));
    r := SQRT(ABS(r));
    r := SEL(b, MAX(0.1, r), MIN(r, 2.0));`
  const program = compile(src)
  let r = 2.5
  for (let i = 0; i < 12; i++) {
    program.scan(.01)
    r = Math.fround(Math.sqrt(r))
    expect(program.memory).toMatchObject({ n: 10 + i, b: true, r })
  }
})

it('binds a named PROGRAM to its periodic task, preserving the instance name and its state', () => {
  const src = `PROGRAM Line VAR_OUTPUT count : DINT; END_VAR count := count + 1; END_PROGRAM`
  const table = defaultController(src, 25)
  table.programs[0]!.name = 'Main'
  const source = controllerSource(src, table)
  expect(controllerDiagnostics(src, table)).toEqual({ source: [], controller: [] })
  expect(runnableSource(src, table)).toBe(source)
  const program = compile(source)
  expect(program.tasks).toEqual([
    { name: 'MainTask', kind: 'periodic', periodSec: .025, priority: 10, programs: ['Main'] },
  ])
  for (const count of [1, 2, 3]) {
    program.scan(.025)
    expect(program.get('Main.count')).toBe(count)
  }
  const live = new LocalPlcLink(source)
  live.step({}, .025)
  const next = live.prepareChange(source.replace('+ 1', '+ 3'))!()!
  next.step({}, .025)
  expect(next.tagReader(['Main.count'])!()).toEqual([4])
  expect(next.prepareChange(source.replace('T#25ms', 'T#50ms'))).toBeNull()
  for (const bad of [source.replace('WITH MainTask', 'WITH Missing'),
    source.replace(': Line;', ': Missing;'), source.replace('T#25ms', 'T#0ms')]) {
    expect(sourceImage(bad)).toBeUndefined()
    expect(() => compile(bad)).toThrow()
  }
})

it('applies a force through two arguments bound to the same record before the next read', () => {
  const text = `TYPE Sample: STRUCT value:INT; seen:INT; END_STRUCT END_TYPE
    FUNCTION Advance: Sample
      VAR_IN_OUT first,second:Sample; END_VAR
      first.value:=first.value+1;
      second.seen:=first.value+5;
      Advance:=second;
    END_FUNCTION
    VAR sample1,copy:Sample; END_VAR
    copy:=Advance(sample1,sample1);`
  const program = compile(text)
  expect(program.hold!({ 'sample1.value': 4 }).size).toBe(1)
  program.applyHeld!()
  program.scan(.01)
  expect(program.get('copy.value')).toBe(4)
  expect(program.get('sample1.seen')).toBe(9)
  program.hold!({})
  program.scan(.01)
  expect(program.get('copy.value')).toBe(5)
  expect(program.get('sample1.seen')).toBe(10)
})

it('keeps the same data through a force on scalarized variables and function calls', () => {
  for (const [source, key, bindable] of [
    ['VAR a:ARRAY[1..2] OF INT; i:INT:=1; x:INT; END_VAR a[i]:=a[i]+1; x:=a[i];', 'a[1]', ['i', 'x']],
    ['TYPE T1:STRUCT A:INT; END_STRUCT; END_TYPE VAR s:T1; x:INT; END_VAR s.a:=s.a+1; x:=s.a;', 's.A', ['x']],
    ['FUNCTION Inc:INT VAR_INPUT n:INT; END_VAR Inc:=n+1; END_FUNCTION VAR i:INT; END_VAR i:=Inc(i);', 'i', ['i']],
  ] as const) {
    const program = compile(source)
    expect(program.bindable).toEqual(bindable)
    const observed = key === 'i' ? key : 'x'
    program.scan(.01)
    expect(program.get(observed)).toBe(1)
    expect(program.hold!({ [key]: 55 }).size).toBe(1)
    program.applyHeld!()
    program.scan(.01)
    expect(program.get(observed)).toBe(55)
    program.hold!({})
    program.scan(.01)
    expect(program.get(observed)).toBe(56)
  }
})

it('publishes a compatible body edit only at the next scan boundary', () => {
  const src = `FUNCTION_BLOCK Counter
    VAR_OUTPUT value : DINT; END_VAR
    value := value + 1;
    END_FUNCTION_BLOCK
    VAR c : Counter; END_VAR
    VAR_OUTPUT total : DINT; END_VAR
    c(); total := c.value;`
  const live = new LocalPlcLink(src)
  expect(live.step({}, .01).total).toBe(1)
  const stale = live.prepareOwnedChange(src.replace('+ 1', '+ 2'))!
  const edit = src.replace('+ 1', '+ 10')
  const apply = live.prepareOwnedChange(edit)!
  expect(live.step({}, .01).total).toBe(2)
  expect(apply()).toBe(live)
  expect(stale()).toBeNull()
  expect(live.step({}, .01).total).toBe(12)
  live.setForces({ total: 9 })
  expect(live.prepareOwnedChange(src)).toBeUndefined()
  expect(live.step({}, .01).total).toBe(9)
  live.setForces({})
  expect(live.step({}, .01).total).toBe(32)
  expect(live.prepareOwnedChange(edit.replace('value : DINT', 'value : INT'))).toBeUndefined()
  expect(live.prepareOwnedChange(edit.replace('+ 10', '+ ;'))).toBeUndefined()
  expect(live.step({}, .01).total).toBe(42)
})

it('shares external array members and checks both ends of a large index range', () => {
  const sources = [
    `TYPE Point : STRUCT n : INT; END_STRUCT; END_TYPE
     VAR_GLOBAL points : ARRAY[-1..2] OF Point; END_VAR
     FUNCTION_BLOCK Add
       VAR_EXTERNAL points : ARRAY[-1..2] OF Point; END_VAR
       points[1].n := points[1].n + 1;
     END_FUNCTION_BLOCK
     PROGRAM Main
       VAR_EXTERNAL points : ARRAY[-1..2] OF Point; END_VAR
       VAR stepper : Add; seen : INT; END_VAR
       stepper();
       seen := points[1].n;
     END_PROGRAM`,
    `VAR_INPUT i : INT; END_VAR
     VAR cells : ARRAY[-24..23] OF INT; seen : INT; END_VAR
     cells[i] := i + 100;
     seen := cells[i];`,
  ]
  for (const [index, src] of sources.entries()) {
    const direct = compile(src)
    for (const i of [-24, -1, 0, 23, 24, -25]) {
      if (index) direct.setInput('i', i)
      if (index && (i > 23 || i < -24)) expect(() => direct.scan(.01)).toThrow(/out of bounds/)
      else direct.scan(.01)
    }
    if (!index) expect(direct.memory.seen).toBe(6)
  }
})

const directTask = `PROGRAM Tick VAR_OUTPUT n:DINT; END_VAR n:=n+1; END_PROGRAM
  CONFIGURATION C
    TASK T(INTERVAL:=T#10ms,PRIORITY:=0);
    PROGRAM One WITH T:Tick;
  END_CONFIGURATION`

it('runs a single unconnected periodic instance directly across a restart', () => {
  const img = sourceImage(directTask)!
  const features = new DataView(img.buffer, img.byteOffset, img.byteLength).getUint32(28, true)
  expect(features & 4).toBe(0)
  const p = compile(directTask)
  p.scanTask(0, .01)
  p.scan(.01)
  expect(p.get('One.n')).toBe(2)
  p.restart!()
  p.scanTask(0, .01)
  expect(p.get('One.n')).toBe(1)
})
