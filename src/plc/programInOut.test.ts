import { describe, expect, it } from 'vitest'
import { diagnostics } from './diagnostics'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { definitionAt, renameTag } from './tags'

const source = `PROGRAM Accumulate
VAR_IN_OUT amount : INT; END_VAR
VAR_EXTERNAL total : INT; END_VAR
VAR_OUTPUT seen : INT; END_VAR
amount := amount + 1;
seen := total;
END_PROGRAM
CONFIGURATION Cell
  VAR_GLOBAL total : INT := 41; END_VAR
  PROGRAM Line : Accumulate(Amount := TOTAL);
END_CONFIGURATION`

const two = `PROGRAM Accumulate
VAR_IN_OUT amount : INT; END_VAR
VAR initial : INT := amount; total : INT := 99; END_VAR
amount := amount + 1;
END_PROGRAM
CONFIGURATION Cell
  VAR_GLOBAL RETAIN total : INT := 41; END_VAR
  VAR_GLOBAL nextValue : INT := 14; END_VAR
  PROGRAM Line : Accumulate(amount := total);
  PROGRAM Other : Accumulate(amount := nextValue);
END_CONFIGURATION`

const aggregates = `TYPE Channel : STRUCT
  n : INT;
  label : STRING[5];
END_STRUCT;
Row : ARRAY [1..2] OF Channel;
END_TYPE
FUNCTION_BLOCK Count
VAR_OUTPUT n : INT; END_VAR
n := n + 1;
END_FUNCTION_BLOCK
PROGRAM Worker
VAR_IN_OUT rowPin : Row; item : Channel; c : Count; END_VAR
VAR_OUTPUT seen : INT; END_VAR
c();
rowPin[2].n := rowPin[2].n + c.n;
item.label := 'abcdef';
seen := rowPin[2].n;
END_PROGRAM
CONFIGURATION Cell
  RESOURCE Cpu ON PLC
    VAR_GLOBAL channels : Row; last : Channel; counter : Count; END_VAR
    PROGRAM Line : Worker(rowPin := channels, item := last, c := counter);
  END_RESOURCE
  VAR_CONFIG Cpu.channels[2].n : INT := 41; END_VAR
END_CONFIGURATION`

const exchanged = (s: string) => [s,
  importIecText(exportProgram(s, 'iec-text').content).source,
  importPlcopenXml(exportProgram(s, 'plcopen-xml').content).source,
]

describe('typed PROGRAM in-out connections', () => {
  it('shares storage inside the scan and through host writes, holds and both exchanges', () => {
    for (const s of exchanged(source)) {
      const p = compile(s)
      p.scan(0.01)
      expect(p.watch).toMatchObject({ total: 42, 'Line.seen': 42 })
      p.setInput('Line.amount', 12)
      expect(p.get('total')).toBe(12)
      p.hold!({ 'Line.amount': 17 })
      p.applyHeld!()
      p.scan(0.01)
      expect(p.watch).toMatchObject({ total: 17, 'Line.seen': 17 })
      p.hold!({})
      p.scan(0.01)
      expect(p.port('Line.amount').get()).toBe(18)
    }
  })

  it('resolves initializers and writes per instance even with a shadowing local', () => {
    const p = compile(two)
    p.scan(0.01)
    expect(p.watch).toMatchObject({ total: 42, nextValue: 15, 'Line.initial': 41, 'Other.initial': 14, 'Line.total': 99 })
  })

  it('gives the global and its pin the same reference address', () => {
    const s = source.replace('VAR_OUTPUT seen : INT;', 'VAR a, b : REF_TO INT; END_VAR VAR_OUTPUT seen : BOOL;')
      .replace('seen := total;', 'a := REF(amount); b := REF(total); seen := a = b;')
    const p = compile(s)
    p.scan(0.01)
    expect(p.get('Line.seen')).toBe(true)
  })

  it('shares structures, fixed arrays and block instances across program calls', () => {
    for (const s of exchanged(aggregates)) {
      const p = compile(s)
      p.scan(0.01)
      p.scan(0.01)
      expect(p.watch).toMatchObject({ 'channels[2].n': 44, 'Line.seen': 44, 'last.label': 'abcde', 'counter.n': 2 })
    }
  })
})

it('leaves retention to the global and resets unrelated state on a warm restart', () => {
  const p = compile(two)
  p.scan(0.01)
  p.restart!('warm')
  expect(p.get('Line.amount')).toBe(42)
  expect(p.get('Other.amount')).toBe(14)
  p.restart!()
  expect(p.get('Line.amount')).toBe(41)
})

it('keeps pin references on rename and protects the XML binding name', () => {
  const renamed = renameTag(source, { kind: 'pou', name: 'Accumulate' }, 'amount', 'quantity').source!
  expect(renamed).toContain('quantity := TOTAL')
  expect(definitionAt(source, source.indexOf('Amount := TOTAL'))).toBe(source.indexOf('amount : INT'))
  const xml = exportProgram(source, 'plcopen-xml').content
  expect(xml).toContain('<inOut name="amount" value="total"/>')
  expect(() => importPlcopenXml(xml.replace('value="total"', 'value="total); END_CONFIGURATION"'))).toThrow(/invalid configuration identifier/)
})

it('requires exact capacities, subrange types and array dimensions', () => {
  const binding = (pin: string, global: string) => `TYPE Percent : INT (0..100); END_TYPE
PROGRAM Worker VAR_IN_OUT item : ${pin}; END_VAR END_PROGRAM
CONFIGURATION Cell
  VAR_GLOBAL store : ${global}; END_VAR
  PROGRAM Line : Worker(item := store);
END_CONFIGURATION`
  for (const [pin, global] of [
    ['STRING[5]', 'STRING[6]'],
    ['Percent', 'INT'],
    ['ARRAY[0..1] OF BOOL', 'ARRAY[1..2] OF BOOL'],
  ] as const) {
    expect(() => compile(binding(pin, pin))).not.toThrow()
    expect(() => compile(binding(pin, global))).toThrow(/needs exactly/)
  }
})

it.each([
  ['(Amount := TOTAL)', '', /requires VAR_IN_OUT/],
  ['Amount := TOTAL', 'Amount := 1', /writable VAR_GLOBAL/],
  ['Amount := TOTAL', 'Amount := TOTAL + 1', /writable VAR_GLOBAL/],
  ['Amount := TOTAL', 'Amount := %MW0', /writable VAR_GLOBAL/],
  ['Amount := TOTAL', 'Amount := Line.seen', /writable VAR_GLOBAL/],
  ['Amount := TOTAL', 'Amount => TOTAL', /VAR_OUTPUT/],
  ['Amount := TOTAL', 'Amount := TOTAL, amount := total', /connected twice/],
  ['VAR_GLOBAL total', 'VAR_GLOBAL CONSTANT total', /writable VAR_GLOBAL/],
  ['VAR_GLOBAL total', 'VAR_GLOBAL total AT %IW0', /writable VAR_GLOBAL/],
  ['amount : INT;', 'amount : DINT;', /needs exactly DINT/],
  ['amount : INT;', 'amount : INT := 1;', /initial value/],
] as const)('refuses invalid in-out binding %#', (from, to, error) => {
  const bad = source.replace(from, to).replace('VAR_EXTERNAL total : INT; END_VAR', '')
  expect(() => compile(bad)).toThrow(error)
  expect(diagnostics(bad).some(d => error.test(d.message))).toBe(true)
})
