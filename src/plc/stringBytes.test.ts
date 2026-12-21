import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { exportProgram, toPlcopenXml } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { checkScans } from './scanEngineOracle'
import type { TagValue } from './types'

function check(src: string, expected: Record<string, TagValue>): void {
  const st = importIecText(exportProgram(src, 'iec-text').content)
  const xml = importPlcopenXml(toPlcopenXml(src))
  expect(st.notes).toEqual([])
  expect(xml.notes).toEqual([])
  for (const text of [src, st.source, xml.source]) {
    const p = compile(text)
    p.scan(0.01)
    const watch = p.watch
    for (const [key, value] of Object.entries(expected)) expect(watch[key], key).toBe(value)
  }
}

describe('one-dimensional BYTE arrays and strings', () => {
  const vars = `VAR
    a : ARRAY[3..5] OF BYTE; b : ARRAY[-2..1] OF BYTE; c : ARRAY[1..6] OF BYTE;
    plain : STRING; wide : WSTRING; utf : USTRING;
  END_VAR`
  const calls = `a := STRING_TO_ARRAY_OF_BYTE(IN := 'A$E9');
    b := WSTRING_TO_ARRAY_OF_BYTE("A$03A9");
    c := USTRING_TO_ARRAY_OF_BYTE(USTRING#'é😀');
    plain := ARRAY_OF_BYTE_TO_STRING(a);
    wide := ARRAY_OF_BYTE_TO_WSTRING(IN := b);
    utf := ARRAY_OF_BYTE_TO_USTRING(c);`
  it.each([calls, `FBD ${calls} END_FBD`])('preserves exact encoded bytes and nonzero lower bounds in %s', body => {
    check(`${vars}\n${body}`, {
      'a[3]': 65, 'a[4]': 233, 'a[5]': 0,
      'b[-2]': 65, 'b[-1]': 0, 'b[0]': 169, 'b[1]': 3,
      'c[1]': 195, 'c[2]': 169, 'c[3]': 240, 'c[4]': 159, 'c[5]': 152, 'c[6]': 128,
      plain: 'Aé', wide: 'AΩ', utf: 'é😀',
    })
  })

  it('keeps the actual extent on an open array and clears the unused tail after a shorter write', () => {
    check(`FUNCTION Send : INT
      VAR_IN_OUT data : ARRAY[*] OF BYTE; END_VAR
      VAR_INPUT msg : STRING; END_VAR
      data := STRING_TO_ARRAY_OF_BYTE(msg);
      Send := LEN(ARRAY_OF_BYTE_TO_STRING(data));
      END_FUNCTION
      VAR buf : ARRAY[-2..1] OF BYTE; count, first : INT; END_VAR
      first := Send(buf, 'abcd');
      count := Send(buf, 'A');`,
    { first: 4, count: 1, 'buf[-2]': 65, 'buf[-1]': 0, 'buf[0]': 0, 'buf[1]': 0 })
  })

  it('respects the receiving capacity, keeps multibyte characters whole and supports nested expressions', () => {
    check(`TYPE Frame : STRUCT payload : ARRAY[0..7] OF BYTE; END_STRUCT END_TYPE
      VAR frames : ARRAY[1..2] OF Frame; short : USTRING[3]; amount : INT; END_VAR
      frames[2].payload := USTRING_TO_ARRAY_OF_BYTE(CONCAT(USTRING#'é', USTRING#'😀'));
      short := ARRAY_OF_BYTE_TO_USTRING(frames[2].payload);
      amount := LEN_CODE_UNIT(ARRAY_OF_BYTE_TO_USTRING(frames[2].payload));`,
    { short: 'é', amount: 6, 'frames[1].payload[0]': 0, 'frames[2].payload[0]': 195 })
  })

  it('preserves a byte-order mark as data and empty arrays of code units as empty text', () => {
    check(`${vars}
      c := USTRING_TO_ARRAY_OF_BYTE(USTRING#'$00FEFFA');
      wide := ARRAY_OF_BYTE_TO_WSTRING(b);
      utf := ARRAY_OF_BYTE_TO_USTRING(c);`,
    { 'c[1]': 239, 'c[2]': 187, 'c[3]': 191, 'c[4]': 65, utf: '\ufeffA', wide: '' })
  })

  it('keeps the previous byte values after an oversized transfer', () => {
    const p = compile(`${vars}
      a := STRING_TO_ARRAY_OF_BYTE('abc');
      a := STRING_TO_ARRAY_OF_BYTE('long');`)
    expect(() => p.scan(0.01)).toThrow(/needs 4 bytes/)
    const watch = p.watch
    expect([watch['a[3]'], watch['a[4]'], watch['a[5]']]).toEqual([97, 98, 99])
  })

  it.each([
    ['a := STRING_TO_ARRAY_OF_BYTE(123);', /requires STRING/],
    ['a := STRING_TO_ARRAY_OF_BYTE();', /one STRING input/],
    ["a := STRING_TO_ARRAY_OF_BYTE('a', 3);", /one STRING input/],
    ["a := STRING_TO_ARRAY_OF_BYTE(Other := 'a');", /one STRING input/],
    ['plain := ARRAY_OF_BYTE_TO_STRING(a, a);', /one ARRAY OF BYTE input/],
    ['plain := ARRAY_OF_BYTE_TO_STRING(plain);', /one-dimensional ARRAY OF BYTE/],
    ["plain := STRING_TO_ARRAY_OF_BYTE('a');", /assign STRING_TO_ARRAY_OF_BYTE/],
    ['plain := ARRAY_OF_BYTE_TO_STRING(nums);', /one-dimensional ARRAY OF BYTE/],
    ["matrix := STRING_TO_ARRAY_OF_BYTE('a');", /one-dimensional ARRAY OF BYTE/],
  ] as const)('rejects invalid types or arity in %s', (body, error) => {
    expect(() => compile(`${vars} VAR nums : ARRAY[1..3] OF USINT; matrix : ARRAY[1..2,1..2] OF BYTE; END_VAR ${body}`)).toThrow(error)
  })

  it.each([
    ["a := STRING_TO_ARRAY_OF_BYTE('long');", /needs 4 bytes/],
    ["a := STRING_TO_ARRAY_OF_BYTE('Ω');", /outside Latin-1/],
    ["a := STRING_TO_ARRAY_OF_BYTE('a$00b');", /NUL/],
    ['wide := ARRAY_OF_BYTE_TO_WSTRING(a);', /even number/],
    ['b[-1] := BYTE#16#D8; wide := ARRAY_OF_BYTE_TO_WSTRING(b);', /invalid UTF-16LE/],
    ['a[3] := BYTE#16#FF; utf := ARRAY_OF_BYTE_TO_USTRING(a);', /invalid UTF-8/],
    ['a[4] := BYTE#1; plain := ARRAY_OF_BYTE_TO_STRING(a);', /following a NUL/],
  ] as const)('faults in %s', (body, error) => {
    const src = `${vars}\n${body}`
    const result = checkScans(src, [{ dt: 0.01 }])
    expect(result.scans).toBe(1)
    expect(result.diffs).toEqual([])
    expect(result.fault).toMatch(error)
  })
})
