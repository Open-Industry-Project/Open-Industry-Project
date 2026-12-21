import { describe, expect, it } from 'vitest'
import { compile } from '../compile'
import { diagnostics } from '../diagnostics'
import { exportProgram, toPlcopenXml } from '../exchange/export'
import { importIecText } from '../exchange/importText'
import { importPlcopenXml } from '../exchange/importXml'
import { readDiagrams } from '../diagrams'
import { renameTag } from '../tags'
import { checkSfcDuration } from './sfc'

const readSfc = (src: string) => readDiagrams(src).sfc

const parallel = `VAR_OUTPUT LeftActive, RightActive, Complete : BOOL; Age : TIME; Calls : INT; END_VAR
INITIAL_STEP Idle : END_STEP
STEP Feed : Count(N); Track(N); END_STEP
STEP Raise : Count(N); Track(N); END_STEP
STEP Fed : Track(N); END_STEP
STEP Raised : Track(N); END_STEP
STEP Finished : Track(N); END_STEP
TRANSITION FROM Idle TO (Feed, Raise) := TRUE; END_TRANSITION
TRANSITION FROM Feed TO Fed := Feed.T >= T#20ms; END_TRANSITION
TRANSITION FROM Raise TO Raised := feed.X AND Raise.T >= T#20ms; END_TRANSITION
TRANSITION FROM (Fed, Raised) TO Finished := TRUE; END_TRANSITION
ACTION Track :
  LeftActive := FEED.x;
  RightActive := Raise.X;
  Complete := Finished.X;
  Age := Feed.t;
END_ACTION
ACTION Count : Calls := Calls + 1; END_ACTION`

function versions(source: string) {
  const xml = importPlcopenXml(toPlcopenXml(source))
  expect(xml.notes).toEqual([])
  const st = importIecText(exportProgram(source, 'iec-text').content).source
  return [source, xml.source, st]
}

describe('parallel transitions', () => {
  it('tests guards against one snapshot, runs shared actions once, and joins on the next call', () => {
    for (const source of versions(parallel)) {
      const p = compile(source)
      const scan = () => {
        p.scan(0.01)
        return ['LeftActive', 'RightActive', 'Complete', 'Age', 'Calls'].map(k => p.get(k))
      }
      const run = () => Array.from({ length: 5 }, scan)
      const expected = [
        [false, false, false, 0, 0],
        [true, true, false, 0, 1],
        [true, true, false, 10, 2],
        [false, false, false, 20, 2],
        [false, false, true, 20, 2],
      ]
      expect(run()).toEqual(expected)
      p.restart!()
      expect(run()).toEqual(expected)
    }
  })

  it('skips a join before its last source arrives and reserves no sources on a failed guard', () => {
    const source = `VAR Zero : INT; END_VAR
INITIAL_STEP Idle : END_STEP
STEP A : END_STEP
STEP B : END_STEP
STEP C : END_STEP
STEP Done : END_STEP
TRANSITION FROM Idle TO (A, B) := TRUE; END_TRANSITION
TRANSITION FROM (A, C) TO Done := TRUE; END_TRANSITION
TRANSITION FROM (A, B) TO Done := FALSE; END_TRANSITION
TRANSITION FROM B TO C := TRUE; END_TRANSITION
TRANSITION FROM (A, B) TO Idle := 1 / Zero > 0; END_TRANSITION`
    const p = compile(source)
    const s = readSfc(source)[0]!
    const scan = () => {
      p.scan(0.01)
      const w = p.watch
      return s.steps.filter(x => w[x.active]).map(x => x.name)
    }
    expect(scan()).toEqual(['Idle'])
    expect(scan()).toEqual(['A', 'B'])
    expect(scan()).toEqual(['A', 'C'])
    const w = p.watch
    expect(s.transitions.map(t => w[t.evaluated])).toEqual([false, false, true, true, false])
    expect(scan()).toEqual(['Done'])
  })

  it('treats a self-transition as an exit and entry even with a single active step', () => {
    const source = `VAR Starts, Stops : INT; END_VAR
INITIAL_STEP Hold : Enter(P1); ExitStep(P0); END_STEP
TRANSITION FROM Hold TO Hold := Hold.T >= T#20ms; END_TRANSITION
ACTION Enter : Starts := Starts + 1; END_ACTION
ACTION ExitStep : Stops := Stops + 1; END_ACTION`
    const p = compile(source)
    const s = readSfc(source)[0]!
    const trace = Array.from({ length: 5 }, () => {
      p.scan(0.01)
      return [p.get('Starts'), p.get('Stops'), p.watch[s.steps[0]!.elapsed]]
    })
    expect(trace).toEqual([[1, 0, 0], [1, 0, 10], [2, 1, 0], [2, 1, 10], [3, 2, 0]])
  })

  it('measures actual task time across skipped calls, independently in each instance', () => {
    const src = `FUNCTION_BLOCK Phase
VAR_OUTPUT Age : TIME; END_VAR
INITIAL_STEP Run : ReadAge(N); END_STEP
ACTION ReadAge : Age := Run.T; END_ACTION
END_FUNCTION_BLOCK
VAR_INPUT Enable : BOOL; END_VAR
VAR First, Second : Phase; END_VAR
IF Enable THEN First(); ELSE Second(); END_IF;`
    const p = compile(src)
    const scan = (enable: boolean, dt: number) => {
      p.setInput('Enable', enable)
      p.scan(dt)
      const w = p.watch
      return [w['First.Age'], w['Second.Age']]
    }
    expect(scan(true, 0.01)).toEqual([0, 0])
    expect(scan(false, 0.01)).toEqual([0, 0])
    expect(scan(false, 0.01)).toEqual([0, 10])
    expect(scan(true, 0.01)).toEqual([30, 10])
  })
})

function qualified(qualifier: string, leave: number, reset: number) {
  return `VAR_OUTPUT Calls : INT; END_VAR
INITIAL_STEP OnStep : Work(${qualifier}); END_STEP
STEP OffStep : END_STEP
STEP ResetStep : Work(R); END_STEP
TRANSITION FROM OnStep TO OffStep := OnStep.T >= T#${leave}ms; END_TRANSITION
TRANSITION FROM OffStep TO ResetStep := OffStep.T >= T#${reset - leave}ms; END_TRANSITION
ACTION Work : Calls := Calls + 1; END_ACTION`
}

describe('SFC action control', () => {
  it.each([
    ['N', 20, '110000'],
    ['P', 20, '100000'],
    ['P1', 20, '100000'],
    ['P0', 20, '001000'],
    ['S', 20, '111110'],
    ['D, T#20ms', 40, '001100'],
    ['L, T#20ms', 40, '110000'],
    ['SD, T#30ms', 20, '000110'],
    ['DS, T#30ms', 20, '000000'],
    ['DS, T#20ms', 30, '001110'],
    ['SL, T#30ms', 20, '111000'],
    ['L, T#0s', 20, '000000'],
    ['D, T#0s', 20, '110000'],
    ['SD, T#0s', 20, '111110'],
    ['SL, T#0s', 20, '000000'],
  ] as const)('%s with exit after %d ms', (q, leave, want) => {
    const src = qualified(q, leave, 50)
    const p = compile(src)
    const action = readSfc(src)[0]!.actions[0]!
    const trace = () => Array.from(want, () => {
      const before = p.get('Calls')
      p.scan(0.01)
      const running = before !== p.get('Calls')
      expect(p.watch[action.running]).toBe(running)
      return Number(running)
    }).join('')
    expect(trace()).toEqual(want)
    p.restart!()
    expect(trace()).toEqual(want)
  })

  it('cancels a pending stored delay and gives reset priority over a simultaneous set', () => {
    const src = `VAR Calls : INT; END_VAR
INITIAL_STEP Begin : Work(SD, T#30ms); END_STEP
STEP Store : Work(S); END_STEP
STEP Clear : Work(R); END_STEP
STEP Idle : END_STEP
TRANSITION FROM Begin TO (Store, Clear) := TRUE; END_TRANSITION
TRANSITION FROM (Store, Clear) TO Idle := TRUE; END_TRANSITION
ACTION Work : Calls := Calls + 1; END_ACTION`
    for (const version of versions(src)) {
      const p = compile(version)
      for (let i = 0; i < 12; i++) p.scan(0.01)
      expect(p.get('Calls')).toBe(0)
    }
  })

  it('does not reuse stored state after changing its owner or timer', () => {
    const src = qualified('SD, T#2s', 10, 20)
    const layout = (code: string) => compile(code).stateLayout!()
    expect(layout(src)).toBeTruthy()
    expect(layout(src)).not.toBe(layout(src.replaceAll('Work', 'Pump')))
    expect(layout(src)).not.toBe(layout(src.replace('T#2s', 'T#3s')))
    expect(layout(src)).toBe(layout(src.replace('Calls + 1', 'Calls + 2')))
  })
})

describe('chart diagnostics', () => {
  it.each([
    ['A(S); A(R);', /twice/],
    ['A(D);', /TIME duration/],
    ['A(L, T#-2s);', /non-negative/],
    ['A(SD, 3);', /TIME/],
    ['A(S, T#1s);', /expected/],
  ] as const)('checks %s', (link, message) => {
    expect(() => compile(`INITIAL_STEP Hold : ${link} END_STEP ACTION A : END_ACTION`)).toThrow(message)
  })

  it.each(['(A)', '(A,a)', '(A,)', '()', '(A,Unknown)'])('refuses malformed endpoints %s', (group) => {
    expect(() => compile(`INITIAL_STEP A : END_STEP TRANSITION FROM A TO ${group} := TRUE; END_TRANSITION`)).toThrow()
  })

  it.each(['Hold.X := TRUE;', 'Hold.T := T#0s;', 'Clock(IN := TRUE, Q => Hold.X);'])('protects %s', (body) => {
    expect(() => compile(`VAR Clock : TON; END_VAR INITIAL_STEP Hold : CheckIt(N); END_STEP ACTION CheckIt : ${body} END_ACTION`)).toThrow(/read-only/)
  })

  it('refuses trailing statements and comments in an imported duration', () => {
    for (const text of ['T#2s); X := TRUE;', 'T#2s //', 'T#1s(*x*)', 'TIME#-1d']) {
      expect(() => checkSfcDuration(text)).toThrow()
    }
  })
})

describe('SFC time presets', () => {
  it.each([
    ['L', '11000'], ['D', '00111'], ['DS', '00111'], ['SD', '00111'], ['SL', '11000'],
  ])('samples %s on activation and takes a new value after restart', (qualifier, expected) => {
    const src = `VAR_INPUT Preset : TIME; END_VAR
VAR Count : INT; END_VAR
INITIAL_STEP Hold : Tick(${qualifier}, Preset); END_STEP
ACTION Tick : Count := Count + 1; END_ACTION`
    for (const version of versions(src)) {
      const p = compile(version)
      const run = (ms: number) => Array.from({ length: 5 }, (_, i) => {
        p.setInput('Preset', i ? 100 : ms)
        const before = p.get('Count')
        p.scan(0.01)
        return Number(before !== p.get('Count'))
      }).join('')
      expect(run(20)).toBe(expected)
      p.restart!()
      expect(run(-1)).toBe(expected.startsWith('1') ? '00000' : '11111')
    }
  })

  it('uses a fresh preset for a re-entry but preserves the deadline of a stored request', () => {
    const src = `VAR_INPUT DelayTime : TIME; END_VAR
VAR Regular, Stored : INT; END_VAR
INITIAL_STEP Pulse : EachCycle(D, DelayTime); Outstanding(SD, DelayTime); END_STEP
TRANSITION FROM Pulse TO Pulse := Pulse.T >= T#20ms; END_TRANSITION
ACTION EachCycle : Regular := Regular + 1; END_ACTION
ACTION Outstanding : Stored := Stored + 1; END_ACTION`
    for (const version of versions(src)) {
      const p = compile(version)
      const values = [30, 10, 10, 10, 0].map(ms => {
        p.setInput('DelayTime', ms)
        p.scan(0.01)
        return [p.get('Regular'), p.get('Stored')]
      })
      expect(values).toEqual([[0, 0], [0, 0], [0, 0], [1, 1], [2, 2]])
    }
  })

  it('runs both initial actions on scan one, then joins once, including after restart', () => {
    const source = `TYPE Options : STRUCT Delays : ARRAY[1..2] OF TIME; END_STRUCT END_TYPE
VAR Config : Options; Index : INT := 1; A, B, Done : INT; END_VAR
INITIAL_STEP Feed : LeftStart(P1); END_STEP
INITIAL_STEP Lift : RightStart(P1); END_STEP
STEP Together : Finish(D, Config.Delays[Index]); END_STEP
TRANSITION FROM (Feed, Lift) TO Together := TRUE; END_TRANSITION
ACTION LeftStart : A := A + 1; Config.Delays[1] := T#20ms; END_ACTION
ACTION RightStart : B := B + 1; END_ACTION
ACTION Finish : Done := Done + 1; END_ACTION`
    for (const version of versions(source)) {
      const p = compile(version)
      const run = () => Array.from({ length: 4 }, () => {
        p.scan(0.01)
        return [p.get('A'), p.get('B'), p.get('Done')]
      })
      const expected = [[1, 1, 0], [1, 1, 0], [1, 1, 0], [1, 1, 1]]
      expect(run()).toEqual(expected)
      p.restart!()
      expect(run()).toEqual(expected)
    }
  })

  it('resolves names with the normal tag renamer and points type errors at the operand', () => {
    const src = `VAR WaitTime : TIME; END_VAR
INITIAL_STEP Idle : Go(D, WaitTime); END_STEP
ACTION Go : END_ACTION`
    expect(renameTag(src, { kind: 'controller' }, 'WaitTime', 'Interval').source).toContain('Go(D, Interval)')
    for (const bad of [src.replace('TIME;', 'INT;'), src.replace(', WaitTime', ', Unknown')]) {
      const pos = bad.indexOf('D, ') + 3
      expect(diagnostics(bad).some(d => d.pos.offset === pos)).toBe(true)
    }
  })

  it('admits only symbolic variable paths and literal times at an import boundary', () => {
    for (const name of ['HoldFor', 'Settings.Wait', 'Timers[0].ET', 'Table[Row, -1]', 'TIME#2s']) {
      expect(() => checkSfcDuration(name)).not.toThrow()
    }
    for (const bad of ['A()', 'A + B', 'A; Start()', 'A[Call()]', 'Bad.', 'A[2', 'A[]', 'A //', 'A(*comment*)', 'Enum#X']) {
      expect(() => checkSfcDuration(bad)).toThrow()
    }
  })
})
