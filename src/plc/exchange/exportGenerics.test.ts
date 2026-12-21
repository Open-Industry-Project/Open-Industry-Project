import { describe, expect, it } from 'vitest'
import { compile } from '../compile'
import { parseDocument } from '../document'
import { aliasesOfProgram } from '../link/plcLink'
import type { TagValue } from '../types'
import { exportProgram, toPlcopenXml, type ExportTarget } from './export'
import { importIecText } from './importText'
import { importPlcopenXml } from './importXml'

const twice = `FUNCTION Twice : ANY_NUM
VAR_INPUT x : any_num; END_VAR
Twice := x + x;
END_FUNCTION`

function exportedFunctions(source: string): { name: string; ret: string; retMaxLen?: number; decls: { name: string; type: string }[] }[] {
  return parseDocument(source).blocks
    .filter((b) => b.kind === 'function')
    .map((b) => {
      const m = b.text.match(/\bFUNCTION\s+([A-Za-z_][\w.]*)\s*:\s*([A-Za-z_]\w*)(?:\s*[[(]\s*(\d+)\s*[\])])?/i)
      const decls: { name: string; type: string }[] = []
      for (const sec of b.text.matchAll(/\bVAR(?:_INPUT|_OUTPUT|_IN_OUT|_TEMP)?\b([\s\S]*?)\bEND_VAR\b/gi)) {
        for (const d of sec[1]!.matchAll(/([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)/g)) {
          decls.push({ name: d[1]!, type: d[2]!.toUpperCase() })
        }
      }
      return {
        name: b.name,
        ret: m?.[2]?.toUpperCase() ?? '',
        ...(m?.[3] ? { retMaxLen: Number(m[3]) } : {}),
        decls,
      }
    })
}

function roundTrip(source: string, target: ExportTarget, expected: Record<string, TagValue>, scans = 1) {
  const { content, warnings } = exportProgram(source, target)
  expect(warnings.join('\n')).toMatch(/generic function/i)
  if (target === 'plcopen-xml') expect(content).toBe(toPlcopenXml(source))
  const imported = target === 'iec-text' ? importIecText(content) : importPlcopenXml(content)
  const functions = exportedFunctions(imported.source)
  expect(functions.filter((f) => /^ANY_/.test(f.ret) && !new RegExp(`\\bTYPE\\s+${f.ret}\\b`, 'i').test(imported.source))).toHaveLength(0)
  for (const code of [source, imported.source]) {
    const p = compile(code)
    const aliases = aliasesOfProgram(p)
    for (let i = 0; i < scans; i++) p.scan(0.01)
    for (const [key, value] of Object.entries(expected)) expect(p.get(aliases.get(key) ?? key)).toBe(value)
  }
  return { content, imported: imported.source, functions }
}

describe.each(['iec-text', 'plcopen-xml'] as const)('concrete generic functions in %s', (target) => {
  it('specializes nested calls and result reads once per type and omits uncalled templates', () => {
    const source = `${twice};
FUNCTION Quad : ANY_NUM
VAR_INPUT n : ANY_NUM; END_VAR
(* END_FUNCTION and Twice(n) are text here. *)
quad := tWiCe(x := n);
Quad := Twice(QUAD);
END_FUNCTION
FUNCTION Unused : ANY_INT
VAR_INPUT n : ANY_INT; END_VAR
Unused := n;
END_FUNCTION;
VAR a, b : INT; f : REAL; msg : STRING := 'Quad(ANY_NUM)'; END_VAR
a := Quad(INT#3);
b := Quad(INT#4);
f := Quad(REAL#1.25);`
    const { imported, functions } = roundTrip(source, target, { a: 12, b: 16, f: 5 })
    expect(functions.map(f => f.ret).sort()).toEqual(['INT', 'INT', 'REAL', 'REAL'])
    expect(imported).not.toContain('Unused')
    expect(imported).toContain('(* END_FUNCTION and Twice(n) are text here. *)')
    expect(imported).toContain("'Quad(ANY_NUM)'")
  })

  it('keeps a field, named argument and method bearing the name of a generic function', () => {
    const source = `TYPE Sample : STRUCT Twice : INT; END_STRUCT; END_TYPE
FUNCTION ReadValue : INT
VAR_INPUT Twice : INT; END_VAR
ReadValue := Twice;
END_FUNCTION
FUNCTION Twice : ANY_INT
VAR_INPUT x : ANY_INT; END_VAR
VAR v : Sample; END_VAR
v.Twice := 2;
Twice := x * ReadValue(Twice := v.Twice);
END_FUNCTION
FUNCTION_BLOCK Scale
METHOD Twice : INT
  Twice := 17;
END_METHOD
END_FUNCTION_BLOCK
VAR s : Scale; a, b : INT; END_VAR
a := Twice(INT#4);
b := s.Twice();`
    const { imported } = roundTrip(source, target, { a: 8, b: 17 })
    expect(imported).toContain('ReadValue(Twice := v.Twice)')
    expect(imported).toContain('s.Twice()')
  })

  it('preserves declared aliases and locals whose names look like a type family', () => {
    const source = `TYPE ANY_NUM : INT; END_TYPE
FUNCTION CopyValue : ANY_NUM
VAR_INPUT x : ANY_NUM; END_VAR
CopyValue := x;
END_FUNCTION
FUNCTION Sum : ANY_INT
VAR_INPUT x : ANY_INT; END_VAR
VAR ANY_INT : INT; END_VAR
ANY_INT := 4;
Sum := x + ANY_INT;
END_FUNCTION
VAR n : INT; END_VAR
n := Sum(CopyValue(5));`
    const { imported } = roundTrip(source, target, { n: 9 })
    expect(imported).toContain('TYPE ANY_NUM : INT')
    expect(imported).toContain('FUNCTION CopyValue :')
    if (target === 'iec-text') expect(imported).toContain('FUNCTION CopyValue : ANY_NUM')
    expect(imported).toContain('ANY_INT := 4')
  })

  it('keeps independent families distinct even when both calls have the same return type', () => {
    const source = `FUNCTION Apply : ANY_INT
VAR_INPUT x : ANY_INT; factor : ANY_REAL; END_VAR
IF factor > 0.0 THEN Apply := x; END_IF;
END_FUNCTION
VAR a, b : LINT; END_VAR
a := Apply(LINT#9007199254740993, REAL#1.0);
b := Apply(factor := LREAL#2.0, x := LINT#-3);`
    const { functions } = roundTrip(source, target, { a: '9007199254740993', b: -3 })
    expect(functions.map(f => f.decls[1]!.type).sort()).toEqual(['LREAL', 'REAL'])
  })

  it('copies reference types and loop counters without colliding with an existing function', () => {
    const source = `FUNCTION CountUp : ANY_INT
VAR_INPUT limitPtr : ref_to ANY_INT; END_VAR
FOR CountUp := 1 TO limitPtr^ DO END_FOR;
END_FUNCTION
FUNCTION CountUp_INT : INT
VAR_INPUT n : INT; END_VAR
CountUp_INT := n + 2;
END_FUNCTION
VAR n : INT := 4; a, b : INT; END_VAR
a := CountUp(REF(n));
b := CountUp_INT(n);`
    const { imported } = roundTrip(source, target, { a: 5, b: 6 })
    expect(imported).toContain('b := CountUp_INT(n)')
  })

  it('keeps an open array bound and infers a null reference type from its elements', () => {
    const source = `FUNCTION SetFirst : ANY_INT
VAR_IN_OUT arr : ARRAY[*] OF ANY_INT; END_VAR
VAR_INPUT src : REF_TO ANY_INT; END_VAR
IF src <> NULL THEN arr[LOWER_BOUND(arr, 1)] := src^; END_IF;
SetFirst := arr[LOWER_BOUND(arr, 1)];
END_FUNCTION
VAR values : ARRAY[-2..1] OF DINT := [8,9,7,6]; a, b, after : DINT; n : DINT := 37; END_VAR
a := SetFirst(values, NULL);
b := SetFirst(values, REF(n));
after := values[-2];`
    const { functions } = roundTrip(source, target, { a: 8, b: 37, after: 37 })
    expect(functions).toHaveLength(1)
  })

  it('rewrites the result and nested calls inside each copy of a graphical function', () => {
    const source = `${twice}
FUNCTION Quad : ANY_NUM
VAR_INPUT x : ANY_NUM; END_VAR
FBD Quad := Twice(Twice(x)); END_FBD
END_FUNCTION
VAR a : INT; f : REAL; END_VAR
a := Quad(INT#5);
f := Quad(REAL#0.5);`
    const { content } = roundTrip(source, target, { a: 20, f: 2 })
    if (target === 'plcopen-xml') expect(content.match(/<FBD>/g)).toHaveLength(2)
  })

  it('keeps the qualified names of structures, arrays, enumerations and subranges', () => {
    const source = `NAMESPACE Lib
TYPE
  Reading : STRUCT n : DINT; END_STRUCT;
  Pair : ARRAY[-1..0] OF INT;
  State : (Running, Idle);
  Code : INT (0..100);
END_TYPE
END_NAMESPACE
FUNCTION CopyValue : ANY_DERIVED
VAR_INPUT src : ANY_DERIVED; END_VAR
CopyValue := src;
END_FUNCTION
VAR
  reading : Lib.Reading := (n := 42); target : Lib.Reading;
  pair : Lib.Pair := [1, 3]; result : Lib.Pair;
  state : Lib.State := Lib.State#Idle; mode : Lib.State;
  code : Lib.Code := 30; status : Lib.Code;
  n, m : DINT;
END_VAR
target := CopyValue(reading);
result := CopyValue(pair);
mode := CopyValue(state);
status := CopyValue(code);
n := target.n;
m := result[0];`
    const { functions } = roundTrip(source, target, { n: 42, m: 3, mode: 1, status: 30 })
    expect(functions).toHaveLength(4)
  })

  it('preserves string capacities through array and reference parameters', () => {
    const source = `FUNCTION FirstValue : ANY_STRING
VAR_IN_OUT arr : ARRAY[*] OF ANY_STRING; END_VAR
FirstValue := arr[1];
END_FUNCTION
FUNCTION CopyValue : ANY
VAR_INPUT src : ref_to ANY; END_VAR
CopyValue := src^;
END_FUNCTION
VAR
  names : ARRAY[1..2] OF STRING[8] := ['Conveyor', 'Belt'];
  a : STRING[8]; b : STRING[3]; tag : STRING[3] := 'ABC';
END_VAR
a := FirstValue(names);
b := CopyValue(REF(tag));`
    const { functions } = roundTrip(source, target, { a: 'Conveyor', b: 'ABC' })
    expect(functions.map(f => f.retMaxLen).sort()).toEqual([3, 8])
  })

  it('refuses to bind a generated declaration to a shadowing subrange', () => {
    const shadowed = `NAMESPACE Lib
TYPE Code : INT(0..100); END_TYPE
END_NAMESPACE
NAMESPACE Helpers
NAMESPACE Lib
TYPE Code : INT(0..1); END_TYPE
END_NAMESPACE
FUNCTION CopyValue : ANY_DERIVED
VAR_INPUT src : ANY_DERIVED; END_VAR
CopyValue := src;
END_FUNCTION
END_NAMESPACE
VAR r : Lib.Code := 30; target : Lib.Code; END_VAR
target := Helpers.CopyValue(r);`
    const p = compile(shadowed)
    p.scan(0.01)
    expect(p.get('target')).toBe(30)
    expect(() => exportProgram(shadowed, target)).toThrow(/resolve to different types/)
  })

  it('keeps qualified calls and calls from both accessors bound to the right definition', () => {
    const source = `NAMESPACE MathLib
${twice}
END_NAMESPACE
FUNCTION_BLOCK Meter
USING MathLib;
VAR PRIVATE stored : INT; END_VAR
PROPERTY_SET PUBLIC Value : INT
  stored := Twice(Value);
END_PROPERTY
PROPERTY_GET PUBLIC Value : INT
  Value := MathLib.(* scale *)Twice(stored);
END_PROPERTY
END_FUNCTION_BLOCK
VAR m : Meter; a : INT; f : REAL; END_VAR
m.Value := 3;
a := m.Value;
f := MathLib.Twice(REAL#0.25);`
    const { imported } = roundTrip(source, target, { a: 12, f: 0.5 })
    expect(imported).toContain('MathLib.(* scale *)')
  })

  it.each([
    ['LD', 'LADDER |Go| Twice(x := n, OUT => lo) Twice(x := r, OUT => hi); END_LADDER'],
    ['FBD', 'FBD lo := Twice(n); hi := Twice(r); END_FBD'],
    ['SFC', `INITIAL_STEP Start : END_STEP
STEP Running : Compute(N); END_STEP
TRANSITION FROM Start TO Running := Twice(n) > 0; END_TRANSITION
ACTION Compute : lo := Twice(n); hi := Twice(r); END_ACTION`],
  ])('routes %s calls to concrete functions', (lang, body) => {
    const source = `${twice}
VAR Go : BOOL := TRUE; n : INT := 6; r : REAL := 1.25; lo : INT; hi : REAL; END_VAR
${body}`
    const { content } = roundTrip(source, target, { lo: 12, hi: 2.5 }, 2)
    if (target === 'plcopen-xml') expect(content).toContain(`<${lang}>`)
  })

  it.each([
    ['LD', 'LADDER |Go| MathLib.(* scale *)Twice(x := n, OUT => lo) MathLib.Twice(x := r, OUT => hi); END_LADDER'],
    ['FBD', 'FBD lo := MathLib.(* scale *)Twice(n); hi := MathLib.Twice(r); END_FBD'],
  ])('resolves the final token of each namespace-qualified %s call', (lang, body) => {
    const source = `NAMESPACE MathLib
${twice}
END_NAMESPACE
VAR Go : BOOL := TRUE; n : INT := 6; r : REAL := 1.25; lo : INT; hi : REAL; END_VAR
${body}`
    const { content } = roundTrip(source, target, { lo: 12, hi: 2.5 })
    if (target === 'plcopen-xml') expect(content).toContain(`<${lang}>`)
  })

  it('refuses to export an invalid invocation', () => {
    expect(() => exportProgram(`${twice}\nVAR x : INT; END_VAR x := Twice(TRUE);`, target)).toThrow()
  })
})
