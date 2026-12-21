import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { exportProgram, toPlcopenXml } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { ladderCatalog } from './ladder/ladderCatalog'
import { connectPin, setField } from './ladder/ladderLeaves'
import { readLadder, writeLadder } from './ladder/ladderRungs'

const declarations = `FUNCTION Score : INT
 VAR_INPUT a:INT; END_VAR
 VAR_OUTPUT next:INT; positive:BOOL; END_VAR
 Score:=a*2; next:=a+1; positive:=a>0;
END_FUNCTION
FUNCTION SelectRef : BOOL
 VAR_IN_OUT current:REF_TO INT; END_VAR
 VAR_INPUT target:REF_TO INT; END_VAR
 VAR_OUTPUT old:REF_TO INT; END_VAR
 old := current; current := target; SelectRef := old <> NULL;
END_FUNCTION
VAR n, x,y,z:INT; ok,same:BOOL; p,q:REF_TO INT; END_VAR`

const bodies = {
  LD: `LADDER
 Score(next=>y, a:=3, positive=>ok, OUT=>x);
 MOVE(IN:=REF(n), OUT=>p);
 SelectRef(current:=p, target:=REF(z), old=>q, OUT) (same);
 MOVE(IN:=8, OUT=>q^);
 MOVE(IN:=12, OUT=>p^);
END_LADDER`,
  FBD: `FBD
 x:=Score(next=>y, a:=3, positive=>ok);
 p:=REF(n);
 same:=SelectRef(current:=p, target:=REF(z), old=>q);
 q^:=8; p^:=12;
END_FBD`,
}

describe('user function boxes with named outputs', () => {
  it.each(['LD', 'FBD'] as const)('runs %s outputs, including references, and preserves the wires through XML', language => {
    const source = `${declarations}\n${bodies[language]}`
    const xml = toPlcopenXml(source)
    expect(xml).toContain(`<${language}>`)
    expect(xml).toMatch(/<inOutVariables>\s*<variable formalParameter="current"/)
    expect(xml).toMatch(/<variable formalParameter="next">\s*<connectionPointOut>[\s\S]*?<expression>y<\/expression>/)
    const imported = importPlcopenXml(xml)
    expect(imported.notes).toEqual([])
    expect(imported.source).toContain('old => q')
    for (const src of [source, imported.source, importIecText(exportProgram(source, 'iec-text').content).source]) {
      const p = compile(src)
      p.scan(0.01)
      expect(['n', 'x', 'y', 'z', 'ok', 'same'].map(k => p.get(k))).toEqual([8, 6, 4, 12, true, true])
    }
  })

  it('captures LD power before a named output changes it and holds every output while disabled', () => {
    const source = `${declarations}
LADDER
  |ok| Score(a := n, next => y, positive => ok, OUT => x) (same);
END_LADDER`
    for (const src of [source, importPlcopenXml(toPlcopenXml(source)).source]) {
      const p = compile(src)
      p.setInput('ok', true)
      p.setInput('n', -4)
      p.scan(0.01)
      expect(['x', 'y', 'ok', 'same'].map(k => p.get(k))).toEqual([-8, -3, false, true])
      p.setInput('n', 7)
      p.scan(0.01)
      expect(['x', 'y', 'ok', 'same'].map(k => p.get(k))).toEqual([-8, -3, false, false])
    }
  })

  it('connects and disconnects an optional LD output without removing the result', () => {
    const src = `${declarations}\nLADDER\n  Score(a := 2, OUT => x);\nEND_LADDER`
    const entry = ladderCatalog(src).find(e => e.name === 'Score')!
    expect(entry.outputs.map(p => p.name)).toEqual(['OUT', 'next', 'positive'])
    const rungs = readLadder(src)[0]!.rungs
    const at = { rung: 0, trail: [0] }
    const extra = connectPin(rungs, at, 'next', true)!
    const named = setField(extra.rungs, at, extra.field, 'y')
    expect(writeLadder(src, 0, named)).toContain('OUT => x, next => y')
    const cleared = setField(named, at, extra.field, '')
    expect(writeLadder(src, 0, cleared)).toContain('Score(a := 2, OUT => x)')
  })

  it('reports an unknown, repeated or unconnected result instead of dropping its outputs', () => {
    const run = (pins: string) => compile(`${declarations}\nLADDER\n  Score(${pins});\nEND_LADDER`)
    expect(() => run('a := 2, OUT => x, other => y')).toThrow(/no output 'other'/)
    expect(() => run('a := 2, OUT => x, OUT => y')).toThrow(/given twice/)
    expect(() => run('a := 2, next => y')).toThrow(/bind OUT/)
  })
})
