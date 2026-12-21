import { describe, expect, it } from 'vitest'
import { diagnostics } from './diagnostics'
import { exportProgram } from './exchange/export'
import { compile } from './compile'
import { addBlock, parseDocument, renameBlock } from './document'
import { GENERIC_FAMILIES, genericMembers } from './genericTypes'
import { SCALAR_TYPES, type TagValue } from './types'

function concreteFuncs(source: string): { name: string; ret: string; text: string }[] {
  const { content } = exportProgram(source, 'iec-text')
  return parseDocument(content).blocks
    .filter((b) => b.kind === 'function')
    .map((b) => {
      const m = b.text.match(/\bFUNCTION\s+([A-Za-z_][\w.]*)\s*:\s*([A-Za-z_]\w*(?:\[\d+\])?)/i)
      return { name: b.name, ret: m?.[2]?.toUpperCase() ?? '', text: b.text }
    })
}

const twice = `FUNCTION Twice : ANY_NUM
VAR_INPUT x : any_num; END_VAR
VAR_TEMP sum : ANY_NUM; END_VAR
sum := x + x;
Twice := sum;
END_FUNCTION
`

function run(source: string, expected: Record<string, TagValue>): void {
  expect(diagnostics(source)).toEqual([])
  const program = compile(source)
  program.scan(0.01)
  const values = program.watch
  for (const [name, value] of Object.entries(expected)) expect(values[name], name).toEqual(value)
}

describe('generic FUNCTION', () => {
  it('keeps one editable function and generates only the types in use', () => {
    const edit = addBlock('VAR a, b : INT; c : REAL; END_VAR', 'genericFunction')
    expect(parseDocument(edit.source).blocks[edit.index]).toMatchObject({ kind: 'function', name: 'Twice1' })
    expect(concreteFuncs(edit.source)).toHaveLength(0)
    const st = renameBlock(edit.source + '\na := twice1(3); b := Twice1(a); c := Twice1(0.25);', edit.index, 'DoubleIt').source
    const exported = exportProgram(st, 'iec-text').content
    expect(concreteFuncs(st).map((f) => f.name.toUpperCase())).toEqual(['DOUBLEIT_INT', 'DOUBLEIT_REAL'])
    expect(exported).toContain('DoubleIt_INT(3)')
    expect(exported).toContain('DoubleIt_INT(a)')
    expect(exported).toContain('DoubleIt_REAL(0.25)')
    run(st, { a: 6, b: 12, c: 0.5 })
  })

  it('specializes nested calls and local initializers independently for every outer instance', () => {
    const st = twice + `FUNCTION Four : ANY_NUM
VAR_INPUT x : ANY_NUM; END_VAR
VAR mid : ANY_NUM := Twice(0); END_VAR
mid := Twice(x) + mid;
Four := Twice(mid);
END_FUNCTION
VAR a : INT; b : LREAL; c : LINT; END_VAR
a := Four(2); b := Four(LREAL#0.125); c := Four(LINT#2251799813685249);`
    const fns = concreteFuncs(st)
    expect(fns).toHaveLength(6)
    for (const def of fns.filter((d) => d.name.startsWith('Four_'))) {
      expect([...def.text.matchAll(/\bTwice_[A-Z0-9_]+\b/g)].map((m) => m[0])).toEqual(['Twice_INT', 'Twice_' + def.ret, 'Twice_' + def.ret])
    }
    run(st, { a: 8, b: 0.5, c: '9007199254740996' })
  })

  it('selects a common width, independent of parameter order, with contextual literals and defaults', () => {
    const st = `FUNCTION Plus : ANY_NUM
VAR_INPUT x : ANY_NUM; y : ANY_NUM := 1; END_VAR
Plus := x + y;
END_FUNCTION
VAR a, b : DINT; c : UINT; d : LREAL; e : USINT; END_VAR
a := Plus(INT#1, DINT#40000); b := Plus(DINT#40000, INT#1);
c := Plus(y := UINT#8, x := 2); d := Plus(0.1, LREAL#0.0); e := Plus(x := USINT#4);`
    run(st, { a: 40001, b: 40001, c: 10, d: 0.1, e: 5 })
  })

  it('infers two independent families and checks writable outputs and in-outs', () => {
    const st = `FUNCTION Accumulate : ANY_INT
VAR_IN_OUT total : ANY_INT; END_VAR
VAR_INPUT flag : ANY_BIT; delta : ANY_INT; END_VAR
VAR_OUTPUT flipped : ANY_BIT; END_VAR
flipped := NOT flag;
total := total + delta;
Accumulate := total;
END_FUNCTION
VAR n : DINT := 8; b : BYTE; result : DINT; END_VAR
result := Accumulate(flag := BYTE#1, flipped => b, total := n, delta := 4);`
    run(st, { n: 12, result: 12, b: 254 })
    expect(() => compile(st.replace('total := n', 'total := 1'))).toThrow(/needs a variable/)
    expect(() => compile(st.replace('b : BYTE', 'b : BOOL'))).toThrow(/ANY_BIT/)
  })

  it('uses the element type of array arguments and the target type of a reference', () => {
    run(`FUNCTION FirstValue : ANY_NUM
VAR_IN_OUT values : ARRAY[*] OF ANY_NUM; END_VAR
FirstValue := values[LOWER_BOUND(values, 1)];
END_FUNCTION
FUNCTION ReadIt : ANY_NUM
VAR_INPUT p : REF_TO ANY_NUM; END_VAR
ReadIt := p^;
END_FUNCTION
VAR items : ARRAY[-1..0] OF DINT := [7, 8]; a : DINT; b, v : REAL := 0.25; END_VAR
a := FirstValue(items); b := ReadIt(REF(v));`, { a: 7, b: 0.25 })
  })

  it('keeps program symbols distinct from generated names and respects declared type aliases', () => {
    const st = twice + `VAR twice_INT : INT := 4; END_VAR twice_INT := Twice(twice_INT);`
    expect(concreteFuncs(st)[0]!.name).toBe('Twice_INT_2')
    run(st, { twice_INT: 8 })
    expect(() => compile(twice + 'VAR x : INT; END_VAR x := Twice(3) + Twice_INT(3);')).toThrow(/unknown function/)
    const concrete = 'TYPE ANY_NUM : INT; END_TYPE\n' + twice
    expect(exportProgram(concrete, 'iec-text').warnings.join('\n')).not.toMatch(/generic function/i)
    expect(() => compile(concrete + 'VAR a : REAL; END_VAR a := Twice(0.5);')).toThrow(/cannot assign/)
  })

  it('checks calls in ordinary functions and block bodies even when they precede the template', () => {
    run(`FUNCTION Quad : DINT
VAR_INPUT n : DINT; END_VAR
Quad := Twice(Twice(n));
END_FUNCTION
FUNCTION_BLOCK Scale
VAR_INPUT n : REAL; END_VAR
VAR_OUTPUT result : REAL; END_VAR
result := Twice(n);
END_FUNCTION_BLOCK
` + twice + `VAR s : Scale; a : DINT; b : REAL; END_VAR
s(n := 1.5); b := s.result; a := Quad(4);`, { a: 16, b: 3 })
  })

  it('retains named structure, array, enumeration and subrange types in nested calls', () => {
    const st = `TYPE
  Sample : STRUCT count : INT; END_STRUCT;
  Row : ARRAY[1..2] OF INT;
  Mode : (Off, On);
  Level : INT (0..10);
END_TYPE
FUNCTION CopyValue : ANY_DERIVED
VAR_INPUT x : ANY_DERIVED; END_VAR
CopyValue := x;
END_FUNCTION
FUNCTION Echo : ANY
VAR_INPUT x : ANY; END_VAR
Echo := x;
END_FUNCTION
VAR
  recordIn : Sample := (count := 3); recordOut : Sample;
  rowIn : Row := [4, 5]; rowOut : Row;
  modeOut : Mode; levelIn : Level := 6; levelOut : Level;
  active : BOOL;
END_VAR
recordOut := Echo(CopyValue(recordIn));
rowOut := CopyValue(rowIn);
modeOut := CopyValue(Mode#On);
levelOut := CopyValue(Echo(levelIn));
active := Echo(TRUE);`
    run(st, { 'recordOut.count': 3, 'rowOut[2]': 5, modeOut: 1, levelOut: 6, active: true })
    expect(concreteFuncs(st).find((f) => f.name.toUpperCase() === 'COPYVALUE_LEVEL')?.ret).toBe('LEVEL')
    expect(() => compile(st.replace('CopyValue(rowIn)', 'CopyValue(1)'))).toThrow(/ANY_DERIVED/)
  })

  it('preserves string capacity for scalar and open array arguments', () => {
    const st = `FUNCTION CopyText : ANY_STRING
VAR_INPUT x : ANY_STRING; END_VAR
CopyText := x;
END_FUNCTION
FUNCTION FirstVal : ANY_STRING
VAR_IN_OUT x : ARRAY[*] OF ANY_STRING; END_VAR
FirstVal := x[1];
END_FUNCTION
VAR
  a : ARRAY[1..2] OF STRING := ['abc', 'def']; b : STRING;
  source : STRING[100] := '1234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890'; dest : STRING[100];
END_VAR
dest := CopyText(source);
b := FirstVal(a);`
    run(st, { b: 'abc', dest: '1234567890'.repeat(10) })
    expect(concreteFuncs(st).find((f) => f.name.toUpperCase() === 'COPYTEXT_STRING_100')?.ret).toBe('STRING[100]')
  })

  it('covers each elementary type through a concrete identity function', () => {
    const st = GENERIC_FAMILIES.map((family, i) =>
      `FUNCTION Pass${i} : ${family} VAR_INPUT x : ${family}; END_VAR Pass${i} := x; END_FUNCTION`).join('\n')
      + '\nVAR ' + SCALAR_TYPES.map(type => `v_${type} : ${type};`).join(' ') + ' END_VAR\n'
      + GENERIC_FAMILIES.flatMap((family, i) => genericMembers(family)!.map(type => `v_${type} := Pass${i}(v_${type});`)).join('\n')
    run(st, {})
    expect(concreteFuncs(st).length).toEqual(GENERIC_FAMILIES.reduce((sum, f) => sum + genericMembers(f)!.length, 0))
  })

  it('identifies a failing specialization in the original body and explains misplaced families', () => {
    const st = twice.replace('x + x', 'x MOD x') + 'VAR a : INT; b : REAL; END_VAR a := Twice(2); b := Twice(1.5);'
    const errors = diagnostics(st)
    expect(errors).toHaveLength(1)
    expect(errors[0]!.message).toMatch(/MOD.*Twice.*ANY_NUM = REAL/)
    expect(errors[0]!.pos.line).toBe(4)
    expect(() => compile(st)).toThrow(errors[0]!.message)
    expect(() => compile('VAR v : ANY_INT; END_VAR')).toThrow(/type family.*FUNCTION/)
  })

  it('rejects invalid families, calls without evidence, incompatible arguments, and recursion', () => {
    const call = (expr: string) => twice + `VAR a : INT; END_VAR a := Twice(${expr});`
    for (const arg of ['TRUE', 'BYTE#7', 'T#1s', "'abc'"]) {
      const st = call(arg)
      const [error] = diagnostics(st)
      expect(error!.message).toMatch(/ANY_NUM/)
      expect(error!.pos.offset).toBe(st.indexOf(arg))
      expect(() => compile(st)).toThrow(/ANY_NUM/)
    }
    expect(() => compile(twice.replace('x : any_num', 'x : INT'))).toThrow(/parameter to infer ANY_NUM/)
    expect(() => compile(twice.replace('x + x', 'Twice(x)'))).toThrow(/recursive function/)
    expect(() => compile(twice.replace('sum : ANY_NUM;', 'sum : ANY_NUM := Twice(x);'))).toThrow(/recursive function/)
    expect(() => compile(call('x := INT#3, x := 4'))).toThrow(/given twice/)
    expect(() => compile(call('1').replace('x + x', 'NOT x'))).toThrow(/NOT/)
    expect(() => compile(call('INT#1, UINT#2').replace('x : any_num', 'x, y : any_num'))).toThrow(/ANY_NUM/)
    expect(() => compile(call('y := 3').replace('x : any_num;', 'x : any_num; y : INT;'))).toThrow(/cannot infer ANY_NUM/)
  })
})
