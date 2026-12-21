import { expect, it } from 'vitest'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'

const retained = `TYPE Row : STRUCT items : ARRAY[1..2] OF INT; label : USTRING[7]; END_STRUCT END_TYPE
VAR_GLOBAL RETAIN batches : DINT := 7; END_VAR
VAR RETAIN saved : Row; END_VAR
VAR NON_RETAIN fresh : INT := 2; END_VAR
VAR tmp : INT := 9; END_VAR
batches := batches + 1;
saved.items[1] := saved.items[1] + 3;
saved.label := USTRING#'αβ';
fresh := fresh + 1; tmp := tmp + 1;`

it('preserves declared globals and aggregates across warm restarts only', () => {
  const p = compile(retained)
  for (let i = 1; i <= 3; i++) {
    p.scan(0.01)
    p.restart!('warm')
    expect(p.get('batches')).toBe(7 + i)
    expect(p.watch['saved.items[1]']).toBe(3 * i)
    expect(p.watch['saved.label']).toBe('αβ')
    expect(p.get('fresh')).toBe(2)
    expect(p.get('tmp')).toBe(9)
  }
  p.restart!()
  expect(p.get('batches')).toBe(7)
  expect(p.watch['saved.items[1]']).toBe(0)
  expect(p.watch['saved.label']).toBe('')
})

it('respects nested overrides in separately configured instances and resets task clocks', () => {
  const p = compile(`FUNCTION_BLOCK Batch
    VAR RETAIN runs : INT; END_VAR
    VAR NON_RETAIN scratch : INT; END_VAR
    VAR value : INT; END_VAR
    VAR_OUTPUT total : INT; END_VAR
    runs := runs + 1; scratch := scratch + 1; value := value + 1;
    total := 100 * runs + 10 * scratch + value;
    END_FUNCTION_BLOCK
    PROGRAM Main VAR b : Batch; amount : INT; END_VAR b(); amount := b.total; END_PROGRAM
    CONFIGURATION C RESOURCE R ON PLC
    TASK Fast(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM RETAIN A WITH Fast : Main;
    PROGRAM B WITH Fast : Main;
    END_RESOURCE END_CONFIGURATION`)
  p.scan(0.01)
  expect(p.get('A.amount')).toBe(111)
  p.restart!('warm')
  expect(p.scanClocks!().every(n => n === 0)).toBe(true)
  expect(p.get('A.amount')).toBe(111)
  expect(p.get('B.amount')).toBe(0)
  p.scan(0.01)
  expect(p.get('A.amount')).toBe(212)
  expect(p.get('B.amount')).toBe(211)
  p.restart!('cold')
  p.scan(0.01)
  expect(p.get('A.amount')).toBe(111)
})

it('starts the chart at its initial step while keeping retained program variables', () => {
  const p = compile(`PROGRAM Sequence
    VAR actions : INT; END_VAR
    INITIAL_STEP Idle : END_STEP
    STEP Working : Count(N); END_STEP
    TRANSITION FROM Idle TO Working := TRUE; END_TRANSITION
    ACTION Count : actions := actions + 1; END_ACTION
    END_PROGRAM
    CONFIGURATION C RESOURCE R ON PLC
    TASK Cycle(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM RETAIN A WITH Cycle : Sequence;
    END_RESOURCE END_CONFIGURATION`)
  p.scan(0.01)
  p.scan(0.01)
  expect(p.get('A.actions')).toBe(1)
  p.restart!('warm')
  p.scan(0.01)
  expect(p.get('A.actions')).toBe(1)
  p.scan(0.01)
  expect(p.get('A.actions')).toBe(2)
})

it('preserves mixed sections in order through TC6 XML', () => {
  const xml = exportProgram(retained, 'plcopen-xml').content
  expect(xml).toContain('<localVars retain="true">')
  expect(xml).toContain('<localVars nonretain="true">')
  const p = compile(importPlcopenXml(xml).source)
  p.scan(0.01)
  p.restart!('warm')
  expect(p.watch['saved.items[1]']).toBe(3)
  expect(p.get('fresh')).toBe(2)
})

it('rejects contradictory qualifiers', () => {
  expect(() => compile('VAR RETAIN NON_RETAIN n : INT; END_VAR')).toThrow(/cannot be combined/)
})
