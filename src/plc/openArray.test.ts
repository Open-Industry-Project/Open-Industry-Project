import { expect, it } from 'vitest'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'
import { aliasesOfProgram } from './link/plcLink'

function verify(source: string, expected: Record<string, number | string>): void {
  for (const src of [source, importPlcopenXml(exportProgram(source, 'plcopen-xml').content).source, exportProgram(source, 'iec-text').content]) {
    const program = compile(src)
    const aliases = aliasesOfProgram(program)
    program.scan(0.01)
    const watch = program.watch
    for (const [key, value] of Object.entries(expected)) expect(watch[aliases.get(key) ?? key], key).toBe(value)
    program.restart!()
    program.scan(0.01)
    const again = program.watch
    for (const [key, value] of Object.entries(expected)) expect(again[aliases.get(key) ?? key], key).toBe(value)
  }
}

const sum = `FUNCTION SumAndBump : DINT
VAR_IN_OUT values : ARRAY[*] OF DINT; END_VAR
VAR i : DINT; END_VAR
FOR i := LOWER_BOUND(values, 1) TO UPPER_BOUND(values, 1) DO
  SumAndBump := SumAndBump + values[i];
  values[i] := values[i] + 1;
END_FOR;
END_FUNCTION
VAR a : ARRAY[-2..0] OF DINT := [2,3,4]; b : ARRAY[4..5] OF DINT := [5,6]; x,y : DINT; END_VAR
x := SumAndBump(a); y := SumAndBump(b);`

it('warns only for XML when a reader must interpret the open dimensions', () => {
  expect(exportProgram(sum, 'plcopen-xml').warnings.join(' ')).toContain('ARRAY[*]')
  expect(exportProgram(sum, 'iec-text').warnings.join(' ')).not.toContain('ARRAY[*]')
  expect(exportProgram('VAR a : ARRAY[1..3] OF DINT; END_VAR', 'plcopen-xml').warnings.join(' ')).not.toContain('ARRAY[*]')
})

it('binds the dimensions of each argument anew, including negative starts', () => {
  verify(sum, { x: 9, y: 11, 'a[-2]': 3, 'a[0]': 5, 'b[4]': 6, 'b[5]': 7 })
})

it('uses actual byte strides and bounds on repeated calls to a function block', () => {
  verify(`FUNCTION_BLOCK Fill
VAR_IN_OUT data : ARRAY[*,*] OF DINT; END_VAR
VAR_OUTPUT result : DINT; END_VAR
VAR x, y : DINT; END_VAR
x := UPPER_BOUND(data, 1); y := LOWER_BOUND(ARR := data, DIM := 2);
data[x, y] := data[x, y] + 17;
result := data[x, y];
END_FUNCTION_BLOCK
VAR f : Fill; a : ARRAY[1..2, -3..-1] OF DINT; b : ARRAY[0..0,8..9] OF DINT; x, y : DINT; END_VAR
f(data := a, result => x); f(data := b, result => y);`, { x: 17, y: 17, 'a[1,-3]': 0, 'a[2,-3]': 17, 'b[0,8]': 17, 'b[0,9]': 0 })
})

it.each(['values[LOWER_BOUND(values, 1)]', 'values[-1]'])('forgets the caller array on restart before a method reads %s', read => {
  const src = `FUNCTION_BLOCK Group
VAR_IN_OUT values : ARRAY[*] OF INT; END_VAR
METHOD ReadFirst : INT
ReadFirst := ${read};
END_METHOD
END_FUNCTION_BLOCK
VAR useData : BOOL; g : Group; a : ARRAY[-1..1] OF INT := [7,8,9]; y : INT; END_VAR
IF useData THEN g(values := a); END_IF;
y := g.ReadFirst();`
  const p = compile(src)
  p.setInput('useData', true)
  p.scan(0.01)
  expect(p.get('y')).toBe(7)
  p.restart!()
  expect(() => p.scan(0.01)).toThrow(/no bound argument/)
})

it('passes a named array through a method to another function', () => {
  verify(`TYPE Row : ARRAY[-3..-1] OF INT; END_TYPE
FUNCTION SetLast : DINT
VAR_IN_OUT data : ARRAY[*] OF INT; END_VAR
data[UPPER_BOUND(data,1)] := data[LOWER_BOUND(data,1)] + 2;
SetLast := UPPER_BOUND(data,1);
END_FUNCTION
CLASS Worker
METHOD PUBLIC Offset : DINT
VAR_IN_OUT items : ARRAY[*] OF INT; END_VAR
Offset := SetLast(data := items);
END_METHOD
END_CLASS
VAR w : Worker; a : Row := [8,9,0]; x,y : DINT; END_VAR
x := w.Offset(a); y := a[-1];`, { x: -1, y: 10, 'a[-1]': 10 })
})

it('handles arrays of structures and variable dimension selectors', () => {
  verify(`TYPE Item : STRUCT value : INT; END_STRUCT; END_TYPE
    FUNCTION RecordIt : INT
    VAR_IN_OUT a : ARRAY[*,*] OF Item; END_VAR
    VAR_INPUT d : INT; END_VAR
    a[LOWER_BOUND(a, d), UPPER_BOUND(a, 2)].value := 33;
    RecordIt := a[10, 0].value;
    END_FUNCTION
    VAR m : ARRAY[10..11, -2..0] OF Item; n : INT; END_VAR
    n := RecordIt(m, 1);`, { n: 33, 'm[10,0].value': 33, 'm[11,0].value': 0 })
})

it('keeps string capacities and accepts fixed array bounds in the caller', () => {
  verify(`FUNCTION LabelIt : DINT VAR_IN_OUT labels : ARRAY[*] OF STRING[4]; END_VAR
    labels[LOWER_BOUND(labels, 1)] := 'abcde';
    LabelIt := UPPER_BOUND(labels, 1); END_FUNCTION
    VAR items : ARRAY[7..9] OF STRING[4]; lo, hi : DINT; END_VAR
    hi := LabelIt(items); lo := LOWER_BOUND(DIM := 1, ARR := items);`, { lo: 7, hi: 9, 'items[7]': 'abcd' })
})

it.each([
  ['VAR a : ARRAY[*] OF INT; END_VAR', /VAR_IN_OUT/],
  ['FUNCTION F : INT VAR_IN_OUT a : ARRAY[*, 1..2] OF INT; END_VAR END_FUNCTION', /open/],
  ['FUNCTION F : INT VAR_IN_OUT a : ARRAY[1..2,*] OF INT; END_VAR END_FUNCTION', /mix/],
  ['FUNCTION F : INT VAR_IN_OUT a : ARRAY[*] OF INT := [1]; END_VAR END_FUNCTION', /initialized/],
  ['FUNCTION_BLOCK B VAR_IN_OUT a : ARRAY[*] OF INT; END_VAR END_FUNCTION_BLOCK VAR v : B; END_VAR v();', /requires VAR_IN_OUT/],
  [sum.replace('ARRAY[4..5] OF DINT', 'ARRAY[4..5] OF INT'), /needs ARRAY/],
  [sum.replace('ARRAY[4..5] OF DINT', 'ARRAY[1..1,4..5] OF DINT'), /needs ARRAY/],
  ['VAR n : DINT; END_VAR n := LOWER_BOUND(n,1);', /array variable/],
  ['VAR a : ARRAY[0..1] OF INT; n : DINT; END_VAR n := UPPER_BOUND(a,0);', /dimension/],
  ['VAR a : ARRAY[0..1] OF INT; n : DINT; END_VAR n := UPPER_BOUND(a,TRUE);', /integer dimension/],
] as const)('rejects invalid array parameters and dimension queries %#', (src, err) => {
  expect(() => compile(src)).toThrow(err)
})

it.each(['values[-3] := 1;', 'values[1] := 1;', 'n := LOWER_BOUND(values, bad);', 'values[ULINT#18446744073709551615] := 1;'])('faults without touching adjacent values on %s', body => {
  const src = `FUNCTION BadIndex : INT
    VAR_IN_OUT values : ARRAY[*] OF INT; END_VAR
    VAR bad : INT := 2; n : DINT; END_VAR
    ${body}
    END_FUNCTION
    VAR before : INT := 20; a : ARRAY[-2..0] OF INT; after : INT := 42; x : INT; END_VAR
    x := BadIndex(a);`
  const p = compile(src)
  expect(() => p.scan(0.01)).toThrow(/out of bounds/)
  expect(p.get('before')).toBe(20)
  expect(p.get('after')).toBe(42)
})
