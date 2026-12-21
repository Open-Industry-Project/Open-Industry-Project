import { describe, expect, it } from 'vitest'
import { compile } from '../compile'
import { parseDocument } from '../document'
import { programFiles } from '../programFiles'
import { exportProgram } from './export'
import { importIecText } from './importText'
import { importPlcopenXml } from './importXml'

const line = `(* NAMESPACE Plant and END_NAMESPACE in a comment. *)
NAMESPACE Plant
  TYPE Count : DINT; END_TYPE
  NAMESPACE Scales
    FUNCTION Twice : Count
      VAR_INPUT weight : Count; END_VAR
      Twice := weight * 2;
    END_FUNCTION
  END_NAMESPACE
END_NAMESPACE

CLASS FINAL Accumulator
  VAR PRIVATE n : Plant.Count; END_VAR
  METHOD NextValue : Plant.Count
    n := n + 1;
    NextValue := n;
  END_METHOD
END_CLASS

PROGRAM Main
  USING Plant, Plant.Scales;
  VAR a : Accumulator; v : Count; label : STRING := 'END_NAMESPACE'; END_VAR
  v := Twice(a.NextValue());
END_PROGRAM`

describe('namespace exchange', () => {
  it('resolves a dotted parent before file scope and keeps a namespaced diagram separate from a global POU with the same name', () => {
    const source = `TYPE Count : INT := 22; END_TYPE
NAMESPACE Plant TYPE Count : INT := 7; END_TYPE END_NAMESPACE
NAMESPACE Plant.Line
  FUNCTION_BLOCK Meter
    VAR_OUTPUT n : Count; END_VAR
    FBD
      n := n + 1;
    END_FBD
  END_FUNCTION_BLOCK
END_NAMESPACE
FUNCTION_BLOCK Meter
  VAR_OUTPUT n : Count; END_VAR
  n := n + 2;
END_FUNCTION_BLOCK
VAR localMeter : Meter; lineMeter : Plant.Line.Meter; a, b : INT; END_VAR
localMeter(n => a);
lineMeter(n => b);`
    const xml = exportProgram(source, 'plcopen-xml').content
    for (const code of [source, importPlcopenXml(xml).source]) {
      const p = compile(code)
      p.scan(0.1)
      expect(p.get('a')).toBe(24)
      expect(p.get('b')).toBe(8)
    }
  })

  it('keeps nested namespaces together and separates their users into program files', () => {
    expect(programFiles(line).map((f) => f.name)).toEqual(['Plant.st', 'Accumulator.st', 'Main.st'])
    expect(parseDocument(line).blocks.map((b) => b.kind)).toEqual(['type', 'type', 'programPou'])
  })

  for (const target of ['iec-text', 'plcopen-xml'] as const) {
    it(`preserves CLASS, NAMESPACE and POU-scoped USING in ${target}`, () => {
      const { content, warnings } = exportProgram(line, target)
      const imported = target === 'iec-text' ? importIecText(content) : importPlcopenXml(content)
      if (target === 'plcopen-xml') expect(warnings.join(' ')).toContain('addData')
      expect(imported.notes).toEqual([])
      expect(imported.source).toContain('CLASS FINAL Accumulator')
      expect(imported.source).toContain('USING Plant, Plant.Scales;')
      expect(imported.source.match(/FUNCTION Twice/g)).toHaveLength(1)
      const p = compile(imported.source)
      p.scan(0.1)
      p.scan(0.1)
      expect(p.get('Inst0.v')).toBe(4)
    })
  }
})
