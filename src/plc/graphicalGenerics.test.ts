import { describe, expect, it } from 'vitest'
import { diagnostics } from './diagnostics'
import { readDiagrams } from './diagrams'
import { exportProgram } from './exchange/export'
import { compile } from './compile'
import { catalogSignature, insertCatalogEntry, ladderCatalog } from './ladder/ladderCatalog'
import { readLadder } from './ladder/ladderRungs'

const twice = `FUNCTION Twice : ANY_NUM
VAR_INPUT x : any_num; END_VAR
Twice := x + x;
END_FUNCTION`
const invert = `FUNCTION Invert : ANY_BIT
VAR_INPUT bits : ANY_BIT; END_VAR
Invert := NOT bits;
END_FUNCTION`
const numbers = `VAR n : INT := 6; r : REAL := 1.25; lo : INT; hi : REAL; END_VAR`
const libraries = `NAMESPACE Other
FUNCTION Twice : BOOL
VAR_INPUT Enable : BOOL; END_VAR
Twice := Enable;
END_FUNCTION
END_NAMESPACE
NAMESPACE Plant.Boxes
${twice}
END_NAMESPACE`

/** Verify every generic call site in source is rewritten on export. */
function specializedCalls(source: string): string[] {
  return [...exportProgram(source, 'iec-text').content.matchAll(/\bTwice_[A-Z0-9_]+\(/g)].map((m) => m[0].slice(0, -1))
}

describe('generic functions in graphical bodies', () => {
  it('offers one family signature before specialization and inserts an ordinary named box', () => {
    const source = `${twice}
${numbers}
VAR Go, Lamp : BOOL := TRUE; END_VAR
LADDER |Go| (Lamp); END_LADDER`
    const entries = ladderCatalog(source).filter((e) => e.name === 'Twice')
    expect(entries).toHaveLength(1)
    expect(catalogSignature(entries[0]!)).toBe('(x : ANY_NUM) -> OUT : ANY_NUM')
    expect(ladderCatalog(source, 'Twice').some((e) => e.name === 'Twice')).toBe(false)
    const inserted = insertCatalogEntry(source, 0, { rung: 0, trail: [0] }, entries[0]!)!.source
    expect(inserted).toContain('|Go| Twice(x := ?, OUT => ?) (Lamp)')
    const p = compile(inserted.replace('x := ?', 'x := n').replace('OUT => ?', 'OUT => lo'))
    p.scan(0.01)
    expect(p.get('lo')).toBe(12)
  })

  it('binds two LD boxes on one enabled path independently, with a nested call and multiline input', () => {
    const source = `${twice}
${numbers}
VAR_INPUT Go : BOOL; END_VAR
LADDER
  |Go| Twice(x := Twice(
    n), OUT => lo) tWiCe(x := r, OUT => hi);
END_LADDER`
    expect(specializedCalls(source)).toEqual(['Twice_INT', 'Twice_INT', 'Twice_REAL'])
    const p = compile(source)
    const steps = [false, true].map(Go => ({ dt: 0.01, in: { Go } }))
    expect(steps.map(step => {
      p.setInput('Go', step.in.Go)
      p.scan(step.dt)
      return [p.get('lo'), p.get('hi')]
    })).toEqual([[0, 0], [24, 2.5]])
  })

  it('admits a BOOL specialization on a rung and diagnoses a WORD at that box', () => {
    const source = `${invert}
VAR Flag, Lamp : BOOL; Mask : WORD; END_VAR
LADDER
  Invert(bits := WORD#16#FF00, OUT => Mask);
  Invert(bits := Flag, OUT) (Lamp);
END_LADDER`
    const p = compile(source)
    p.scan(0.01)
    expect([p.get('Lamp'), p.get('Mask')]).toEqual([true, 255])
    const bad = source.replace('bits := Flag', 'bits := Mask')
    const errors = diagnostics(bad)
    expect(errors[0]?.message).toMatch(/rung.*BOOL.*WORD/)
    expect(errors[0]?.pos.offset).toBe(bad.lastIndexOf('Invert('))
    expect(readLadder(bad, errors)[0]!.rungProblemTrails[1]).toEqual([[0]])
  })

  it('maps FBD positional and named pins and checks each wire at its own type', () => {
    const source = `${twice}
${numbers}
FBD
  lo := Twice(n);
  hi := Twice(x := Twice(r));
END_FBD`
    expect(specializedCalls(source)).toEqual(['Twice_INT', 'Twice_REAL', 'Twice_REAL'])
    const blocks = readDiagrams(source).fbd[0]!.blocks
    expect(blocks.map(b => [b.name, b.inputs[0]!.name, b.inputs[0]!.text])).toEqual([
      ['Twice', 'x', 'n'], ['Twice', 'x', 'Twice(r)'],
    ])
    const p = compile(source)
    p.scan(0.01)
    expect([p.get('lo'), p.get('hi')]).toEqual([12, 5])
    const bad = source.replace('Twice(r)', 'Twice(FALSE)')
    const error = diagnostics(bad)[0]!
    expect(error.pos.offset).toBeGreaterThanOrEqual(bad.lastIndexOf('Twice('))
    expect(error.pos.offset).toBeLessThan(bad.indexOf('FALSE)') + 5)
  })

  it('checks the specialized SFC guard and calls each action on the active step only', () => {
    const source = `${twice}
${invert}
${numbers}
INITIAL_STEP Idle : END_STEP
STEP Running : Compute(N); END_STEP
TRANSITION FROM Idle TO Running := Invert(FALSE); END_TRANSITION
ACTION Compute : lo := Twice(n); hi := Twice(r); END_ACTION`
    expect(specializedCalls(source)).toEqual(['Twice_INT', 'Twice_REAL'])
    const p = compile(source)
    const steps = [{ dt: 0.01 }, { dt: 0.01 }]
    expect(steps.map(step => {
      p.scan(step.dt)
      return [p.get('lo'), p.get('hi')]
    })).toEqual([[0, 0], [12, 2.5]])
    const bad = source.replace('Invert(FALSE)', 'Invert(WORD#1)')
    expect(diagnostics(bad)[0]?.message).toMatch(/transition.*BOOL.*WORD/)
  })

  it('keeps qualified function pins distinct from a method with the same short name', () => {
    const source = `NAMESPACE Line.MathLib
${twice}
END_NAMESPACE
FUNCTION_BLOCK Meter
  METHOD Twice : INT
    Twice := 7;
  END_METHOD
END_FUNCTION_BLOCK
USING Line.MathLib;
${numbers}
VAR m : Meter; measured : INT; END_VAR
FBD
  lo := Line.MathLib.(* scale *)Twice(n);
  hi := Twice(r);
  measured := m.Twice();
END_FBD`
    const blocks = readDiagrams(source).fbd[0]!.blocks
    expect(blocks.map(b => [b.name, b.inputs[0]!.name])).toEqual([
      ['Line.MathLib.Twice', 'x'], ['Line.MathLib.Twice', 'x'], ['MOVE', 'IN'],
    ])
    const p = compile(source)
    p.scan(0.01)
    expect([p.get('lo'), p.get('hi'), p.get('measured')]).toEqual([12, 2.5, 7])
  })

  it('resolves the LD box under its exact namespace and preserves a declared instance member', () => {
    const source = `NAMESPACE FirstLib
${twice.replaceAll(/\bx\b/g, 'arg')}
END_NAMESPACE
NAMESPACE Line
  NAMESPACE MathLib
  ${twice}
  END_NAMESPACE
END_NAMESPACE
FUNCTION_BLOCK Timers
  VAR_OUTPUT Twice : TON; END_VAR
END_FUNCTION_BLOCK
${numbers}
VAR FirstLib : Timers; Done : BOOL; END_VAR
LADDER
  Line.MathLib.(* scale *)Twice(x := n, OUT => lo);
  FirstLib.Twice(IN, PT := T#1s) (Done);
END_LADDER`
    const boxes = readLadder(source)[0]!.rungs.map(r => r.elements[0])
    expect(boxes[0]).toMatchObject({ func: true, resolved: { type: 'Line.MathLib.Twice' } })
    expect(boxes[1]).toMatchObject({ func: false, resolved: { type: 'TON' } })
  })

  it('selects the short LD name through USING before checking the pins', () => {
    const source = `${libraries}
USING Plant.Boxes;
${numbers}
LADDER Twice(x := n, OUT => lo); END_LADDER`
    expect(readLadder(source)[0]!.rungs[0]!.elements[0]).toMatchObject({ resolved: { type: 'Plant.Boxes.Twice' } })
    const p = compile(source)
    p.scan(0.01)
    expect(p.get('lo')).toBe(12)
    const bad = source.replace('USING Plant.Boxes', 'USING Plant.Boxes, Other')
    expect(diagnostics(bad)[0]).toMatchObject({
      pos: { offset: bad.lastIndexOf('Twice(') },
      message: expect.stringMatching(/ambiguous.*Plant\.Boxes\.Twice.*Other\.Twice/),
    })
  })

  it('uses POU-local imports and enclosing namespaces for forward LD declarations', () => {
    const source = `NAMESPACE Plant
FUNCTION ByImport : INT
USING Boxes;
VAR_INPUT n : INT; END_VAR
LADDER Twice(x := n, OUT => ByImport); END_LADDER
END_FUNCTION
END_NAMESPACE
NAMESPACE Plant.Boxes.Inner
FUNCTION ByParent : REAL
VAR_INPUT r : REAL; END_VAR
LADDER Twice(x := r, OUT => ByParent); END_LADDER
END_FUNCTION
END_NAMESPACE
${libraries}
${numbers}
lo := Plant.ByImport(n);
hi := Plant.Boxes.Inner.ByParent(r);`
    const p = compile(source)
    p.scan(0.01)
    expect([p.get('lo'), p.get('hi')]).toEqual([12, 2.5])
    for (const section of readLadder(source)) {
      expect(section.rungs[0]!.elements[0]).toMatchObject({ resolved: { type: 'Plant.Boxes.Twice' } })
    }
  })

  it('keeps a local instance ahead of an imported LD function', () => {
    const source = `${libraries}
USING Plant.Boxes;
VAR Twice : TON; Done : BOOL; END_VAR
LADDER Twice(IN, PT := T#10ms) (Done); END_LADDER`
    expect(readLadder(source)[0]!.rungs[0]!.elements[0]).toMatchObject({ func: false, resolved: { type: 'TON' } })
    const p = compile(source)
    p.scan(0.01)
    expect(p.get('Done')).toBe(false)
    p.scan(0.01)
    expect(p.get('Done')).toBe(true)
  })

  it('preserves the BOOL rule on contacts inside specialized LD functions', () => {
    const source = `FUNCTION Pass : BOOL
VAR_INPUT x : ANY_BIT; END_VAR
LADDER
  |x| (Pass);
END_LADDER
END_FUNCTION
VAR Lamp : BOOL; END_VAR
Lamp := Pass(TRUE);`
    const p = compile(source)
    p.scan(0.01)
    expect(p.get('Lamp')).toBe(true)
    expect(diagnostics(source.replace('Pass(TRUE)', 'Pass(WORD#1)'))[0]?.message).toMatch(/contact.*BOOL.*WORD/)
  })

  it.each([
    ['LD', 'LADDER UpdateFirst(values := bins, previous => old, OUT => current); END_LADDER'],
    ['FBD', 'FBD current := UpdateFirst(values := bins, previous => old); END_FBD'],
  ])('retains %s in-out and output pins specialized from an array element type', (language, body) => {
    const source = `FUNCTION UpdateFirst : ANY_NUM
VAR_IN_OUT values : ARRAY[*] OF ANY_NUM; END_VAR
VAR_OUTPUT previous : ANY_NUM; END_VAR
previous := values[LOWER_BOUND(values, 1)];
UpdateFirst := previous + previous;
values[LOWER_BOUND(values, 1)] := UpdateFirst;
END_FUNCTION
VAR bins : ARRAY[-1..0] OF DINT := [7, 8]; old, current : DINT; END_VAR
${body}`
    const entry = ladderCatalog(source).find(e => e.name === 'UpdateFirst')!
    expect(catalogSignature(entry)).toBe('(values : ARRAY OF ANY_NUM) -> OUT : ANY_NUM, previous : ANY_NUM')
    const diagrams = readDiagrams(source)
    if (language === 'LD') {
      const box = diagrams.ladder[0]!.rungs[0]!.elements[0]!
      expect(box).toMatchObject({ resolved: { outputs: ['OUT', 'previous'] } })
      expect(box.type === 'box' && box.pins[0]!.inout).toBe(true)
    } else {
      const box = diagrams.fbd[0]!.blocks[0]!
      expect(box.inputs[0]!.inout).toBe(true)
      expect(box.outputs.map(p => p.name)).toEqual(['OUT', 'previous'])
    }
    const p = compile(source)
    p.scan(0.01)
    p.scan(0.01)
    expect([p.get('old'), p.get('current')]).toEqual([14, 28])
  })
})
