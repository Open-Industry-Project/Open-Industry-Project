import { describe, expect, it } from 'vitest'
import { watchScopes, type WatchInstance } from '../../plc/watchScope'
import type { TagValue } from '../../plc/types'
import { branchPlan, untakenSpans } from './stBranches'

/** the text of each arm marked not taken, in source order */
function untaken(source: string, values: Record<string, TagValue>, instances: WatchInstance[] = []): string[] {
  const plan = branchPlan(source, watchScopes(source, instances).keyAt)
  if (!plan) throw new Error('the source does not parse')
  const upper = new Map(Object.keys(values).map((k) => [k.toUpperCase(), values[k]!]))
  const spans = untakenSpans(plan, (key) => upper.get(key))
  return spans.map((s) => source.slice(s.from, s.to).trim())
}

it('matches exact wide CASE labels against decimal watch values', () => {
  const source = `VAR key : ULINT; x : INT; END_VAR
CASE key OF
9007199254740992: x := 1;
9007199254740993..18446744073709551615: x := 2;
ELSE x := 3;
END_CASE;`
  expect(untaken(source, { key: '9007199254740993' })).toEqual(['x := 1;', 'x := 3;'])
  expect(untaken(source, { key: '9007199254740992' })).toEqual(['x := 2;', 'x := 3;'])
})

const CHAIN = `
IF a THEN x := 1;
ELSIF b THEN x := 2;
ELSIF c THEN x := 3;
ELSE x := 4;
END_IF;`

describe('untaken IF arms', () => {
  it('leaves an arm alone when its condition has no value, and still rules out what a later true one does', () => {
    expect(untaken(CHAIN, { a: false, c: false })).toEqual(['x := 1;', 'x := 3;'])
    expect(untaken(CHAIN, { b: true })).toEqual(['x := 3;', 'x := 4;'])
    expect(untaken(CHAIN, {})).toEqual([])
  })

  it('does not judge a call, arithmetic, or a comparison that 32-bit rounding would change', () => {
    const src = `
IF ABS(n) > 1 THEN x := 1; END_IF;
IF n + 1 > 100 THEN x := 2; END_IF;
IF r > 0.1 THEN x := 3; END_IF;`
    expect(untaken(src, { n: 0, r: Math.fround(0.1) })).toEqual([])
    expect(untaken(src, { n: 0, r: 0.05 })).toEqual(['x := 3;'])
  })

  it('skips loops, and a function block', () => {
    const src = `
FUNCTION_BLOCK Fb
VAR_INPUT go : BOOL; END_VAR
IF go THEN stop := TRUE; END_IF;
IF stop THEN stop := FALSE; END_IF;
END_FUNCTION_BLOCK
FOR i := 0 TO 3 DO
  IF stop THEN x := 1; END_IF;
END_FOR;`
    expect(untaken(src, { stop: false, go: false, i: 4 })).toEqual([])
  })

  it('does not judge a condition whose variable is set before the statement and written again in or after it', () => {
    const rearmed = `
req := sensor;
IF req THEN
  req := FALSE;
  x := 1;
END_IF;
IF late THEN x := 2; END_IF;
late := FALSE;`
    expect(untaken(rearmed, { req: false, sensor: true, late: false })).toEqual(['x := 2;'])
    const guarded = `
IF sensor THEN req := TRUE; END_IF;
IF req THEN
  req := FALSE;
  x := 1;
END_IF;`
    expect(untaken(guarded, { req: false, sensor: true })).toEqual([])
    // the write ahead is in an arm that is not running, so the image is what the condition saw
    expect(untaken(guarded, { req: false, sensor: false })).toEqual(['req := TRUE;', 'req := FALSE;\n  x := 1;'])
  })

  it('counts a write in a function block as one from somewhere else', () => {
    const src = `
FUNCTION_BLOCK Arm
g := TRUE;
END_FUNCTION_BLOCK
IF g THEN g := FALSE; END_IF;
IF h THEN x := 1; END_IF;`
    expect(untaken(src, { g: false, h: false })).toEqual(['x := 1;'])
  })

  it("reads a PROGRAM's own variable as its instance's", () => {
    const src = `
PROGRAM Main
VAR run : BOOL; END_VAR
IF run THEN x := 1; ELSE x := 2; END_IF;
END_PROGRAM`
    expect(untaken(src, { 'Line1.run': true, run: false }, [{ name: 'Line1', type: 'Main' }])).toEqual(['x := 2;'])
  })
})

describe('untaken CASE arms', () => {
  it('keeps a state machine marked while the reset ahead of it is off, and lets go while it is on', () => {
    const machine = `
IF reset THEN state := 0; END_IF;
CASE state OF
  0: IF go THEN state := 1; END_IF;
  1: state := 0;
END_CASE;`
    expect(untaken(machine, { reset: false, state: 0, go: false })).toEqual(['state := 0;', 'state := 1;', 'state := 0;'])
    expect(untaken(machine, { reset: true, state: 0, go: false })).toEqual(['state := 1;'])
  })
})
