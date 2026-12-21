import { expect, it } from 'vitest'
import { compile } from '../compile'
import { parseDocument } from '../document'
import { definitionAt } from '../tags'
import { exportProgram, toPlcopenXml } from './export'
import { importIecText } from './importText'
import { importPlcopenXml } from './importXml'

const block = `FUNCTION_BLOCK FINAL Counter
VAR PRIVATE RETAIN n : INT; END_VAR
VAR PROTECTED gain : INT; END_VAR
VAR PUBLIC enabled : BOOL; END_VAR
VAR INTERNAL note : STRING[10]; END_VAR
VAR scratch : INT; END_VAR
PROPERTY_SET PUBLIC Count : INT
  // A clamp. END_PROPERTY
  n := LIMIT(0, Count, 99);
END_PROPERTY;
n := n + 1;
PROPERTY_GET PUBLIC Count : INT
  Count := n;
END_PROPERTY
END_FUNCTION_BLOCK
VAR c : Counter; result : INT; END_VAR
c.Count := 41;
c();
result := c.Count;`

const object = `INTERFACE IReading
  PROPERTY_GET Reading : INT
  END_PROPERTY
  PROPERTY_SET Reading : INT
  END_PROPERTY
END_INTERFACE
CLASS Meter IMPLEMENTS IReading
  VAR PRIVATE n : INT; END_VAR
  PROPERTY_GET PUBLIC Reading : INT
    Reading := n;
  END_PROPERTY
  PROPERTY_SET PUBLIC Reading : INT
    n := Reading;
  END_PROPERTY
END_CLASS
VAR m : Meter; target : IReading; result : INT; END_VAR
target := m;
target.Reading := 42;
result := target.Reading;`

it.each([block, object])('preserves accessor definitions and calls in IEC text and TC6 XML %#', (source) => {
  for (const target of ['iec-text', 'plcopen-xml'] as const) {
    const exported = exportProgram(source, target)
    expect(exported.warnings.join(' ')).toContain('IEC 61131-3:2025')
    const imported = target === 'iec-text' ? importIecText(exported.content) : importPlcopenXml(exported.content)
    const p = compile(imported.source)
    p.scan(0.01)
    expect(p.get('result')).toBe(42)
    expect(imported.source).not.toContain('VAR_INPUT')
    expect(imported.notes.filter(s => !s.includes('RETAIN'))).toEqual([])
  }
})

it('keeps a setter, a getter and the statements between them separate', () => {
  const xml = toPlcopenXml(block)
  expect(xml.match(/<method [^>]*name="Count">PROPERTY_(?:GET|SET)/g)).toHaveLength(2)
  expect(xml.match(/Count := n;/g)).toHaveLength(1)
  expect(xml.match(/n := n \+ 1;/g)).toHaveLength(1)
  expect(xml).toContain('// A clamp. END_PROPERTY')
  const { source } = importPlcopenXml(xml)
  expect(source.match(/PROPERTY_(?:SET|GET)/g)).toEqual(['PROPERTY_SET', 'PROPERTY_GET'])
  expect(source).toContain('VAR PRIVATE RETAIN')
  expect(source).toContain('VAR PROTECTED')
  expect(source).toContain('VAR PUBLIC')
  expect(source).toContain('VAR INTERNAL')
  expect(source).toContain('scratch : INT;')
  expect(() => compile(source + '\nresult := c.n;')).toThrow(/PRIVATE|private|not an output/)
  expect(importPlcopenXml(toPlcopenXml(source)).source).toBe(source)
})

it('keeps the original accessor spans on the parent and resolves each use to its declaration', () => {
  const doc = parseDocument(block)
  expect(doc.blocks.map(b => [b.kind, b.name])).toEqual([['functionBlock', 'Counter'], ['program', '']])
  expect(definitionAt(block, block.indexOf('c.Count :=') + 2)).toBe(block.indexOf('Count : INT'))
  expect(definitionAt(block, block.lastIndexOf('c.Count;') + 2)).toBe(block.lastIndexOf('Count : INT'))
  expect(definitionAt(block, block.indexOf('Count := n;'))).toBe(block.lastIndexOf('Count : INT'))
  expect(definitionAt(object, object.indexOf('target.Reading :=') + 7)).toBe(object.indexOf('PROPERTY_SET Reading') + 'PROPERTY_SET '.length)
  expect(definitionAt(object, object.lastIndexOf('target.Reading') + 7)).toBe(object.indexOf('Reading : INT'))
  expect(definitionAt(object, object.indexOf('n := Reading;'))).toBe(object.indexOf('n : INT;'))
})

it('rejects mismatched closing words, extra members and invalid access metadata in project entries', () => {
  const xml = toPlcopenXml(block)
  for (const bad of [
    xml.replace('PROPERTY_GET PUBLIC', 'PROPERTY PUBLIC'),
    xml.replace('PROPERTY_GET PUBLIC', 'PROPERTY_READ PUBLIC'),
    xml.replace('Count := n;', 'Count := n; END_PROPERTY PROPERTY_GET PUBLIC Extra : INT'),
    xml.replace('Count := n;', 'Count := n; END_PROPERTY END_FUNCTION_BLOCK FUNCTION_BLOCK Other'),
    xml.replace('name="Count">PROPERTY_GET', 'name="Other">PROPERTY_GET'),
    xml.replace('Count := n;\nEND_PROPERTY', 'Count := n;\nEND_METHOD'),
  ]) expect(() => importPlcopenXml(bad)).toThrow(/invalid IEC property/)
  expect(() => importPlcopenXml(xml.replace('access="PRIVATE"', 'access="PUBLIC END_VAR"'))).toThrow(/invalid function block field access/)
  const mixed = toPlcopenXml(object)
  expect(() => importPlcopenXml(mixed.replace('PROPERTY_GET PUBLIC Reading', 'PROPERTY PUBLIC Reading'))).toThrow(/invalid IEC property/)
  expect(() => importPlcopenXml(mixed.replace('PROPERTY_SET Reading', 'PROPERTY_SET Reading END_PROPERTY END_INTERFACE PROPERTY_SET Reading'))).toThrow(/invalid IEC property/)
  expect(() => exportProgram(block.replace('PROPERTY_GET PUBLIC', 'PROPERTY PUBLIC'), 'iec-text')).toThrow(/PROPERTY/)
})
