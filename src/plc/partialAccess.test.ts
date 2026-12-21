import { expect, it } from 'vitest'
import { compile } from './compile'
import { sourceImage } from './sourceProgram'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'

const src = `VAR
  reg : LWORD := LWORD#16#0123456789ABCDEF; high : DWORD; low : WORD; top : BYTE;
  buf : ARRAY[1..3] OF DWORD; i : INT := 2; w : WORD := WORD#16#FFFF;
END_VAR
reg.%d1 := DWORD#16#FEDCBA98; reg.%W1 := WORD#16#1234;
reg.%B0 := BYTE#16#44; low := reg.%W0; high := reg.%D1; top := reg.%B7;
buf[i].%W1 := low; buf[i].%B1 := top;
w.%B1 := BYTE#16#A0; w.%X15 := FALSE;`

it('rejects out-of-range double words, words and bytes of an LWORD', () => {
  for (const invalid of ['reg.%D2', 'reg.%W4', 'reg.%B8']) {
    expect(sourceImage(src.replace('reg.%d1', invalid))).toBeUndefined()
  }
})

it('reads and writes indexed bytes, words and double words without disturbing their neighbors', () => {
  for (const program of [src, importPlcopenXml(exportProgram(src, 'plcopen-xml').content).source]) {
    const p = compile(program)
    p.scan(0.01)
    expect(p.get('reg')).toBe(0xfedcba981234cd44n.toString())
    expect(p.get('high')).toBe(0xfedcba98)
    expect(p.get('low')).toBe(0xcd44)
    expect(p.get('top')).toBe(0xfe)
    expect(p.watch['buf[2]']).toBe(0xcd44fe00)
    expect(p.watch['buf[1]']).toBe(0)
    expect(p.get('w')).toBe(0x20ff)
  }
})
it.each(['a.%W2', 'a.%B4', 'a.%D0', 'a.%X32', 'b.%B0'])('rejects invalid access %s', place => {
  expect(() => compile(`VAR a : DWORD; b : INT; END_VAR ${place} := 0;`)).toThrow(/indices|wider|bits/)
})
