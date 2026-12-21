import { expect, it } from 'vitest'
import { compile } from './compile'
import { checkScans } from './scanEngineOracle'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'

function run(src: string, expected: Record<string, string | number>): void {
  const result = checkScans(src, [{ dt: 0.01, expect: expected }, { dt: 0.01 }])
  expect(result).toMatchObject({ scans: 2, fault: null, diffs: [] })
}

const chars = `VAR
  a : CHAR := CHAR#'A'; b : WCHAR := WCHAR#"$03A9"; c : UCHAR := UCHAR#'$01F600';
  code : DWORD; x : BYTE; y : WORD; z : CHAR; w : WCHAR; u : UCHAR; nul : UCHAR;
  msg : USTRING[8]; copy : USTRING[4]; tiny : USTRING[3];
END_VAR
x := CHAR_TO_BYTE(a); y := WCHAR_TO_WORD(b); code := UCHAR_TO_DWORD(c);
z := BYTE_TO_CHAR(x); w := WORD_TO_WCHAR(y); u := DWORD_TO_UCHAR(code);
msg := CONCAT(UCHAR_TO_USTRING(c), USTRING#'éabc');
copy := msg; tiny := copy;`
const values = { x: 65, y: 937, code: 128512, z: 'A', w: 'Ω', u: '😀', nul: '\0', msg: '😀éab', copy: '😀', tiny: '' }

it('converts characters and bounds USTRING copies at UTF-8 character boundaries', () => run(chars, values))
it('keeps the character declarations and capacities through PLCopen exchange', () => {
  const xml = exportProgram(chars, 'plcopen-xml').content
  run(importPlcopenXml(xml).source, values)
})
it('counts characters for string positions and lengths independently of byte capacity', () => {
  run(`VAR s : USTRING := USTRING#'é😀α'; n, p : INT; a,b,c,d,e,f : USTRING; END_VAR
    n := LEN(s); p := FIND(s, USTRING#'α');
    a := LEFT(s, 2); b := RIGHT(s, 2); c := MID(s, 1, 2);
    d := INSERT(s, USTRING#'!', 2); e := DELETE(s, 1, 2); f := REPLACE(s, USTRING#'z', 1, 2);`,
    { n: 3, p: 3, a: 'é😀', b: '😀α', c: '😀', d: 'é😀!α', e: 'éα', f: 'ézα' })
})
it('passes a character and bounded strings through a function, arrays and fields', () => {
  run(`TYPE Row : STRUCT mark : CHAR; msg : USTRING[5]; END_STRUCT END_TYPE
    FUNCTION TrimMsg : USTRING[4] VAR_INPUT text : USTRING[6]; END_VAR TrimMsg := text; END_FUNCTION
    PROGRAM Main VAR rows : ARRAY[1..2] OF Row; msg : USTRING; END_VAR
    rows[1].mark := 'x'; rows[1].msg := USTRING#'😀ab'; msg := TrimMsg(rows[1].msg);
    END_PROGRAM`, { 'rows[1].mark': 'x', 'rows[2].mark': '\0', 'rows[1].msg': '😀a', msg: '😀' })
})
it('takes the character type from either side of a comparison', () => {
  run(`VAR c : CHAR := 'A'; u : UCHAR := '😀'; n : INT; END_VAR
       IF c = 'A' AND '😀' = u THEN n := 1; END_IF;`, { n: 1 })
  expect(() => compile("VAR c : CHAR; q : BOOL; END_VAR q := c = 'ab';")).toThrow(/one character/)
})
it.each(['WCHAR#"$D800"', "CHAR#'abc'", "CHAR#'éa'", "WCHAR#\"😀\"", "UCHAR#'$110000'", "UCHAR#'$00D800'", "UCHAR#''", "UCHAR#'ab'"])('rejects invalid literal %s', (value) => {
  expect(() => compile(`VAR outVal : CHAR; END_VAR outVal := ${value};`)).toThrow(/character|Unicode/)
})
it('refuses a length on a single character or implicit narrowing from a variable', () => {
  expect(() => compile('VAR letter : CHAR[5]; END_VAR')).toThrow(/one character/)
  expect(() => compile('VAR s : STRING; c : CHAR; END_VAR c := s;')).toThrow(/STRING.*CHAR/)
})
