import { expect, it } from 'vitest'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'

const packets = `TYPE Shipment : STRUCT id : DINT; sizes : ARRAY[1..2] OF INT; END_STRUCT; END_TYPE
VAR_GLOBAL latest : Shipment; END_VAR
PROGRAM Producer
VAR_OUTPUT packet : Shipment; END_VAR
packet.id := packet.id + 1;
packet.sizes[1] := 6;
packet.sizes[2] := 8;
END_PROGRAM
PROGRAM Consumer
VAR_INPUT data : Shipment; END_VAR
VAR_OUTPUT total : DINT; END_VAR
total := data.id + data.sizes[1] + data.sizes[2];
END_PROGRAM
CONFIGURATION Cell
RESOURCE CPU ON PLC
TASK Cycle(INTERVAL := T#10ms, PRIORITY := 1);
PROGRAM A WITH Cycle : Producer(packet => latest);
PROGRAM B WITH Cycle : Consumer(data := A.packet);
END_RESOURCE
END_CONFIGURATION`

const arrays = `TYPE Mode : (Idle, Active); Row : ARRAY[-1..1] OF INT; END_TYPE
VAR_GLOBAL source : Row := [1,2,3]; dest : Row; state : Mode := Active; result : Mode; END_VAR
PROGRAM CopyRow
VAR_INPUT items : Row; requested : Mode; END_VAR
VAR_OUTPUT outputRow : Row; actual : Mode; END_VAR
outputRow := items;
outputRow[0] := outputRow[0] + 4;
actual := requested;
END_PROGRAM
CONFIGURATION Cell RESOURCE R ON PLC
PROGRAM Copier : CopyRow(items := source, outputRow => dest, requested := state, actual => result);
END_RESOURCE END_CONFIGURATION`

const bounded = `TYPE Percent : INT (0..100); END_TYPE
VAR_GLOBAL request : INT := 63; actual : Percent; END_VAR
PROGRAM Adjust
VAR_INPUT setting : Percent; END_VAR
VAR_OUTPUT applied : INT; END_VAR
applied := setting + 1;
END_PROGRAM
CONFIGURATION Cell
RESOURCE CPU ON PLC
PROGRAM Mixer : Adjust(setting := request, applied => actual);
END_RESOURCE
END_CONFIGURATION`

function exchanged(src: string): string[] {
  return [src, exportProgram(src, 'iec-text').content, importPlcopenXml(exportProgram(src, 'plcopen-xml').content).source]
}

it('copies a program output to another program and to a global at the scan boundary', () => {
  for (const src of exchanged(packets)) {
    const p = compile(src)
    p.scan(0.01)
    expect(p.get('B.total')).toBe(15)
    const watch = p.watch
    expect(watch['latest.sizes[2]']).toBe(8)
    expect(watch['B.data.sizes[1]']).toBe(6)
    p.scan(0.01)
    expect(p.get('B.total')).toBe(16)
    p.restart!()
    expect(p.watch['latest.id']).toBe(0)
    p.scan(0.01)
    expect(p.get('B.total')).toBe(15)
  }
})

it('keeps array values separate and preserves enumerated pins', () => {
  for (const src of exchanged(arrays)) {
    const p = compile(src)
    p.scan(0.01)
    const watch = p.watch
    expect(watch['source[0]']).toBe(2)
    expect(watch['Copier.items[0]']).toBe(2)
    expect(watch['dest[0]']).toBe(6)
    expect(p.get('result')).toBe(1)
  }
})

it('checks the destination subrange before a connected input or output changes', () => {
  for (const src of exchanged(bounded)) {
    const p = compile(src)
    p.scan(0.01)
    expect(p.get('actual')).toBe(64)
    p.setInput('request', 100)
    expect(() => p.scan(0.01)).toThrow(/101 is outside Percent/)
    expect(p.get('actual')).toBe(64)
    p.restart!()
    p.setInput('request', -1)
    expect(() => p.scan(0.01)).toThrow(/-1 is outside Percent/)
    expect(p.get('Mixer.setting')).toBe(0)
  }
})

it('checks a literal against the input subrange at compile time', () => {
  expect(() => compile(bounded.replace('setting := request', 'setting := 101'))).toThrow(/101 is outside Percent/)
  for (const src of exchanged(bounded.replace('setting := request', 'setting := 0'))) {
    const p = compile(src)
    p.scan(0.01)
    expect(p.get('actual')).toBe(1)
  }
})

it('keeps subrange function results when exchanging a type without a default', () => {
  const src = `TYPE Percent : INT (0..100); END_TYPE
    FUNCTION Bump : Percent VAR_INPUT n : INT; END_VAR Bump := n + 1; END_FUNCTION
    VAR answer : INT; END_VAR answer := Bump(100);`
  for (const text of exchanged(src)) {
    const p = compile(text)
    expect(() => p.scan(0.01)).toThrow(/101 is outside Percent/)
  }
})

it('rejects mismatches, writes to constants, duplicate destinations and data containing block instances', () => {
  expect(() => compile(arrays.replace('dest : Row;', 'dest : ARRAY[1..3] OF INT;'))).toThrow(/needs exactly/)
  expect(() => compile(arrays.replace('result : Mode;', 'result : INT;'))).toThrow(/needs exactly/)
  expect(() => compile(arrays.replace('outputRow => dest', 'outputRow => %QW0'))).toThrow(/elementary/)
  expect(() => compile(arrays.replace('dest : Row;', 'END_VAR VAR_GLOBAL CONSTANT dest : Row := [0,0,0]; END_VAR VAR_GLOBAL'))).toThrow(/read-only/)
  expect(() => compile(packets.replace('PROGRAM B WITH', 'PROGRAM Other WITH Cycle : Producer(packet => latest); PROGRAM B WITH'))).toThrow(/more than one source/)
  expect(() => compile(packets.replace('STRUCT id', 'STRUCT delay : TON; id'))).toThrow(/holds function-block instances/)
})
