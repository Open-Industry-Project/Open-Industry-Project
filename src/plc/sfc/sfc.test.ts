import { describe, expect, it } from 'vitest'
import { memoryTable } from '../../core/watchTable'
import { diagnostics } from '../diagnostics'
import { readDiagrams } from '../diagrams'
import { expandDiagrams } from '../exchange/export'
import { compile } from '../compile'

const readSfc = (src: string) => readDiagrams(src).sfc

const chart = `VAR_INPUT Go, Stop : BOOL; END_VAR
VAR_OUTPUT Running : BOOL; Count : INT; END_VAR
INITIAL_STEP Idle : Rest(N); END_STEP
STEP Run : Move(N); END_STEP
TRANSITION FROM Idle TO Run := Go; END_TRANSITION
TRANSITION FROM Run TO Idle := Stop; END_TRANSITION
ACTION Rest : Running := FALSE; END_ACTION
ACTION Move :
  Running := TRUE;
  Count := Count + 1;
END_ACTION`

describe('single-sequence SFC', () => {
  it('activates the initial step, then takes one transition and runs the destination on that call', () => {
    const p = compile(chart)
    const s = readSfc(chart)[0]!
    const [a, b] = s.steps.map(step => step.active)
    const [t, u] = s.transitions
    p.setInput('Go', true)
    p.setInput('Stop', true)
    const scan = () => {
      p.scan(0.01)
      const w = p.watch
      return [w[a!], w[b!], w[t!.evaluated], w[t!.result], w[u!.evaluated], w[u!.result], p.get('Running'), p.get('Count')]
    }
    const first = [true, false, false, false, false, false, false, 0]
    expect(scan()).toEqual(first)
    expect(scan()).toEqual([false, true, true, true, false, false, true, 1])
    expect(scan()).toEqual([true, false, false, false, true, true, false, 1])
    p.setInput('Go', false)
    expect(scan()).toEqual([true, false, true, false, false, false, false, 1])
    expect(p.bindable).not.toContain(a)
    p.restart!()
    expect(scan()).toEqual(first)
  })

  it('evaluates guards in priority order and skips later and inactive guards', () => {
    const src = `VAR Spare : INT; END_VAR
INITIAL_STEP I : END_STEP
STEP A : END_STEP
STEP B : END_STEP
TRANSITION FROM B TO A := 5 / Spare > 0; END_TRANSITION
TRANSITION FROM I TO B := FALSE; END_TRANSITION
TRANSITION FROM I TO A := TRUE; END_TRANSITION
TRANSITION FROM I TO B := 5 / Spare > 0; END_TRANSITION`
    const p = compile(src)
    const s = readSfc(src)[0]!
    p.scan(0.01)
    p.scan(0.01)
    const w = p.watch
    expect(s.steps.map(a => w[a.active])).toEqual([false, true, false])
    expect(s.transitions.map(t => [w[t.evaluated], w[t.result]])).toEqual([[false, false], [true, false], [true, true], [false, false]])
    p.scan(0.01)
    expect(p.watch[s.steps[1]!.active]).toBe(true)
  })

  it('publishes a named program step and guard under its instance', () => {
    const src = `PROGRAM Line\n${chart}\nEND_PROGRAM
CONFIGURATION Cell
  TASK Tick(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM Main WITH Tick : Line;
END_CONFIGURATION`
    const s = readSfc(src)[0]!
    expect(s.pou).toBe('Line')
    const p = compile(src)
    p.setInput('Main.Go', true)
    p.scan(0.01)
    p.scan(0.01)
    expect(p.watch[`Main.${s.steps[1]!.active}`]).toBe(true)
    expect(p.watch[`Main.${s.transitions[0]!.result}`]).toBe(true)
  })

  it('gives every function block instance its own steps and guard status', () => {
    const src = `FUNCTION_BLOCK Cell\n${chart}\nEND_FUNCTION_BLOCK
VAR A, B : Cell; END_VAR
A(Go := TRUE);
B(Go := FALSE);`
    const s = readSfc(src)[0]!
    expect(s.pou).toBe('Cell')
    const p = compile(src)
    p.scan(0.01)
    p.scan(0.01)
    const plan = p.watchPlan!()!
    const w = memoryTable(plan.layout, plan.memory.slice(0))
    for (const key of [s.steps[1]!.active, s.transitions[0]!.result]) {
      expect(w[`A.${key}`]).toBe(true)
      expect(w[`B.${key}`]).toBe(false)
    }
  })

  it('runs a shared action once per call, in definition order, with collision-free storage', () => {
    const src = `VAR sfc_x1, Value : INT; END_VAR
INITIAL_STEP One : AddOne(); ResetValue(N); END_STEP
STEP Two : addONE(N); END_STEP
TRANSITION FROM one TO TWO := TRUE; END_TRANSITION
ACTION ResetValue : Value := 5; END_ACTION
ACTION AddOne : Value := Value + 1; END_ACTION`
    const s = readSfc(src)[0]!
    expect(s.steps[0]!.active).not.toBe('SFC_X1')
    expect(expandDiagrams(src).match(/Value := Value/g)).toHaveLength(1)
    const p = compile(src)
    for (const value of [6, 7, 8]) {
      p.scan(0.01)
      expect(p.get('Value')).toBe(value)
    }
  })

  it('keeps diagnostics and edit ranges on the original multi-line code, including comments', () => {
    for (const src of [chart.replace(':= Go;', ':= TRUE AND\n    Missing;'), chart.replace('Count + 1', 'Missing + 1')]) {
      expect(diagnostics(src).some(d => d.pos.offset === src.indexOf('Missing'))).toBe(true)
    }
    const src = chart.replace('Go;', '(* sensor *) Go;')
    const s = readSfc(src)[0]!
    const t = s.transitions[0]!
    expect(src.slice(t.guardStart, t.guardStart + t.guard.length)).toBe('(* sensor *) Go')
    const a = s.actions[1]!
    expect(src.slice(a.bodyStart, a.bodyStart + a.body.length)).toBe(a.body)
    expect(src.slice(s.start, s.end)).toBe(src.slice(src.indexOf('INITIAL_STEP')))
    expect(readSfc('INITIAL_STEP Incomplete :')).toEqual([])
  })

  it('keeps ST calls named Transition and assignments named Step outside the chart grammar', () => {
    const src = `VAR Transition : TON; Step : INT; END_VAR
Transition(IN := TRUE, PT := T#100ms);
Step := Step + 1;`
    const p = compile(src)
    p.scan(0.01)
    expect(p.get('Step')).toBe(1)
    expect(readSfc(src)).toEqual([])
  })

  it('records the actual result even when the destination action changes a guard operand', () => {
    const src = `VAR Flags : WORD; END_VAR
INITIAL_STEP Idle : SetFlag(N); END_STEP
STEP Busy : ClearFlag(N); END_STEP
TRANSITION FROM Idle TO Busy := Flags.0; END_TRANSITION
ACTION SetFlag : Flags.0 := TRUE; END_ACTION
ACTION ClearFlag : Flags.0 := FALSE; END_ACTION`
    const p = compile(src)
    const s = readSfc(src)[0]!
    p.scan(0.01)
    p.scan(0.01)
    const w = p.watch
    expect(w.Flags).toBe(0)
    expect(w[s.transitions[0]!.result]).toBe(true)
    expect(w[s.steps[1]!.active]).toBe(true)
  })

  it.each([
    ['STEP A : END_STEP', /at least one INITIAL_STEP/],
    ['INITIAL_STEP A : END_STEP STEP a : END_STEP', /duplicate SFC step/i],
    ['INITIAL_STEP A : X(N); END_STEP', /unknown SFC action/],
    ['INITIAL_STEP A : X(BAD); END_STEP', /unknown SFC action qualifier/],
    ['INITIAL_STEP A : END_STEP TRANSITION FROM A TO B := TRUE; END_TRANSITION', /unknown SFC step/],
    ['INITIAL_STEP A : END_STEP TRANSITION FROM A TO (A,B) := TRUE; END_TRANSITION', /unknown SFC step/],
    ['INITIAL_STEP A : END_STEP TRANSITION FROM A TO A := 42; END_TRANSITION', /BOOL/],
    ['INITIAL_STEP A : END_STEP TRANSITION FROM A TO A := TRUE; A := FALSE; END_TRANSITION', /END_TRANSITION/],
    ['FUNCTION Bad : BOOL INITIAL_STEP A : END_STEP END_FUNCTION', /PROGRAM or FUNCTION_BLOCK/],
  ] as const)('rejects %s', (src, problem) => {
    expect(() => compile(src)).toThrow(problem)
  })
})
