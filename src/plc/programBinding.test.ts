import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { definitionAt, renameTag } from './tags'

const fields = `TYPE Counts : STRUCT
  total : INT;
  history : ARRAY [0..1] OF INT;
  label : STRING[3];
END_STRUCT; END_TYPE
PROGRAM RecordCount
VAR_IN_OUT value : INT; samples : ARRAY [0..1] OF INT; label : STRING[3]; END_VAR
VAR_EXTERNAL stats : Counts; END_VAR
VAR_OUTPUT seen : INT; END_VAR
value := value + 1;
seen := stats.total;
samples[0] := seen;
label := 'abcd';
END_PROGRAM
CONFIGURATION Cell
  RESOURCE Cpu ON PLC
    VAR_GLOBAL RETAIN stats : Counts; END_VAR
    PROGRAM Line : RecordCount(value := Cpu.stats.total, samples := stats.history, label := Stats.label);
  END_RESOURCE
  VAR_CONFIG Cpu.stats.total : INT := 41; END_VAR
END_CONFIGURATION`

const reference = `PROGRAM Accumulate
VAR_IN_OUT slot : REF_TO INT; END_VAR
VAR_EXTERNAL pointer : REF_TO INT; END_VAR
VAR n : INT := 41; END_VAR
VAR_OUTPUT wasNull : BOOL; seen : INT; END_VAR
wasNull := slot = NULL;
slot := REF(n);
pointer^ := pointer^ + 1;
seen := n;
END_PROGRAM
CONFIGURATION Cell
  VAR_GLOBAL RETAIN pointer : REF_TO INT; END_VAR
  PROGRAM Line : Accumulate(slot := pointer);
END_CONFIGURATION`

const dispatch = `INTERFACE IMeter
  METHOD Next : INT END_METHOD
END_INTERFACE
FUNCTION_BLOCK Meter IMPLEMENTS IMeter
  VAR n : INT; END_VAR
  METHOD Next : INT
    n := n + 1;
    Next := n;
  END_METHOD
END_FUNCTION_BLOCK
PROGRAM ReadMeter
  VAR_IN_OUT slot : IMeter; END_VAR
  VAR_EXTERNAL handler : IMeter; END_VAR
  VAR meter1 : Meter; END_VAR
  VAR_OUTPUT wasNull : BOOL; seen : INT; END_VAR
  wasNull := slot = NULL;
  slot := meter1;
  seen := handler.Next();
END_PROGRAM
CONFIGURATION Cell
  VAR_GLOBAL RETAIN handler : IMeter; END_VAR
  PROGRAM Line : ReadMeter(slot := handler);
END_CONFIGURATION`

const exchanged = (s: string) => [s,
  importIecText(exportProgram(s, 'iec-text').content).source,
  importPlcopenXml(exportProgram(s, 'plcopen-xml').content).source,
]

describe('typed permanent program bindings', () => {
  it('shares fields with a resource global, including fixed arrays and bounded strings', () => {
    for (const s of exchanged(fields)) {
      const p = compile(s)
      p.scan(0.01)
      expect(p.watch).toMatchObject({ 'stats.total': 42, 'Line.seen': 42, 'stats.history[0]': 42, 'stats.label': 'abc' })
      expect(p.get('Line.value')).toBe(42)
      p.port('Line.value').set(23)
      expect(p.watch['stats.total']).toBe(23)
      p.setInput('Line.label', 'longer')
      expect(p.watch['stats.label']).toBe('lon')
      expect(p.hold!({ 'Line.value': 9 }).has('Line.value')).toBe(true)
      p.applyHeld!()
      p.scan(0.01)
      expect(p.watch).toMatchObject({ 'stats.total': 9, 'Line.seen': 9 })
    }
  })

  it('preserves a member binding through a copy to its containing record', () => {
    const s = fields.replace('VAR_OUTPUT seen', 'VAR replacement : Counts := (total := 33); END_VAR VAR_OUTPUT seen')
      .replace('value := value + 1;', 'stats := replacement; value := value + 1;')
    const p = compile(s)
    p.scan(0.01)
    expect(p.watch).toMatchObject({ 'stats.total': 34, 'Line.seen': 34 })
  })

  it.each([[reference, 'pointer', 42], [dispatch, 'handler', 1]] as const)(
    'keeps addresses off the tag surface while sharing pointer and interface slots %#', (source, global, first) => {
      for (const s of exchanged(source)) {
        const p = compile(s)
        for (const key of [global, 'Line.slot']) {
          expect(p.get(key)).toBeUndefined()
          expect(p.port(key).get()).toBeUndefined()
          p.port(key).set(99)
          p.setInput(key, 88)
          expect(p.hold!({ [key]: 77 }).size).toBe(0)
          expect(p.varInfo(key)).toBeUndefined()
          expect(key in p.watch).toBe(false)
          expect(key in p.memory).toBe(false)
        }
        p.scan(0.01)
        expect(p.watch).toMatchObject({ 'Line.wasNull': true, 'Line.seen': first })
        p.scan(0.01)
        expect(p.watch).toMatchObject({ 'Line.wasNull': false, 'Line.seen': first + 1 })
        expect(p.get('Line.slot')).toBeUndefined()
        expect(p.port(global).get()).toBeUndefined()
        expect(global in p.memoryTypes).toBe(false)
        expect(global in p.watch).toBe(false)
      }
    },
  )
})

it('retains the member value and clears bound addresses on a warm restart', () => {
  const p = compile(fields)
  p.scan(0.01)
  p.restart!('warm')
  expect(p.get('Line.value')).toBe(42)
  p.scan(0.01)
  expect(p.watch['Line.seen']).toBe(43)
  p.restart!()
  expect(p.get('Line.value')).toBe(41)
  for (const s of [reference, dispatch]) {
    const link = compile(s)
    link.scan(0.01)
    link.scan(0.01)
    expect(link.get('Line.wasNull')).toBe(false)
    link.restart!('warm')
    link.scan(0.01)
    expect(link.get('Line.wasNull')).toBe(true)
  }
})

it('retains resource qualifiers in XML and follows a renamed global and its field definitions', () => {
  const xml = exportProgram(fields, 'plcopen-xml').content
  expect(xml).toContain('<inOut name="value" value="Cpu.stats.total"/>')
  expect(() => importPlcopenXml(xml.replace('Cpu.stats.total', 'Cpu.stats.total.extra'))).toThrow(/invalid configuration identifier/)
  const renamed = renameTag(fields, { kind: 'controller' }, 'stats', 'counters').source!
  expect(renamed).toContain('Cpu.counters.total, samples := counters.history, label := counters.label')
  expect(definitionAt(fields, fields.indexOf('stats.total, samples'))).toBe(fields.lastIndexOf('stats : Counts;'))
  expect(definitionAt(fields, fields.indexOf('total, samples'))).toBe(fields.indexOf('total : INT;'))
  const p = compile(renamed)
  p.scan(0.01)
  expect(p.watch['counters.total']).toBe(42)
})

it.each([
  [fields.replace('value := Cpu.stats.total', 'value := Cpu.stats.history[0]'), /writable VAR_GLOBAL/],
  [fields.replace('value := Cpu.stats.total', 'value := Cpu.stats.unknown'), /no field/],
  [fields.replace('value := Cpu.stats.total', 'value := Cpu.stats.label'), /needs exactly INT/],
  [fields.replace('total : INT;', 'total AT %IW* : INT;').replace('Cpu.stats.total : INT := 41', 'Cpu.stats.total AT %IW4 : INT'), /writable VAR_GLOBAL/],
  [fields.replace('Cpu.stats.total,', 'Cpu.stats.total.other,'), /writable VAR_GLOBAL/],
  [fields.replace('VAR_GLOBAL RETAIN stats : Counts;', 'VAR_GLOBAL RETAIN stats : Counts; other : INT;').replace('Cpu.stats.total,', 'Cpu.other.total,'), /writable VAR_GLOBAL/],
  [fields.replace('Cpu.stats.total,', 'Other.stats.total,')
    .replace('CONFIGURATION Cell', 'PROGRAM Spare END_PROGRAM CONFIGURATION Cell')
    .replace('RESOURCE Cpu', 'RESOURCE Other ON PLC PROGRAM Aux : Spare; END_RESOURCE RESOURCE Cpu'), /not a global of RESOURCE/],
  [reference.replace('slot := pointer', 'slot := pointer^'), /writable VAR_GLOBAL/],
  [reference.replace('VAR n : INT', 'VAR_TEMP n : INT'), /temporary/],
  [reference.replace('VAR_EXTERNAL pointer : REF_TO INT;', 'VAR_EXTERNAL pointer : REF_TO DINT;').replace('VAR_GLOBAL RETAIN pointer : REF_TO INT;', 'VAR_GLOBAL RETAIN pointer : REF_TO DINT;'), /needs exactly REF_TO INT/],
  [dispatch.replace('VAR meter1', 'VAR_TEMP meter1'), /temporary instance/],
  [dispatch.replace('slot := handler', 'slot := Line.meter1'), /writable VAR_GLOBAL/],
  [dispatch.replace('VAR_GLOBAL RETAIN handler : IMeter;', 'VAR_GLOBAL RETAIN handler : IMeter; other : REF_TO INT;')
    .replace('slot := handler', 'slot := other'), /needs exactly IMeter/],
] as const)('refuses nonstatic, incompatible or unsafe bindings %#', (bad, error) => {
  expect(() => compile(bad)).toThrow(error)
})
