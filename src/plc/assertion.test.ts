import { expect, it } from 'vitest'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'
import { FAULT } from './faults'
import { aliasesOfProgram } from './link/plcLink'
import { checkScans } from './scanEngineOracle'

const src = `FUNCTION CheckCount : BOOL
VAR_INPUT items : INT; END_VAR
CheckCount := (items >= 0) AND (items <= 12);
END_FUNCTION
VAR count : INT; valid : BOOL; END_VAR
count := count + 1;
ASSERT(IN := CheckCount(count));
valid := TRUE;`

it('executes assertions before and after ST and XML exchange', () => {
  for (const text of [src, exportProgram(src, 'iec-text').content, importPlcopenXml(exportProgram(src, 'plcopen-xml').content).source]) {
    const p = compile(text)
    p.scan(0.01)
    const aliases = aliasesOfProgram(p)
    expect(p.get(aliases.get('valid') ?? 'valid')).toBe(true)
    const result = checkScans(text, Array.from({ length: 13 }, () => ({ dt: 0.1 })))
    expect(result.diffs).toEqual([])
    expect(result.fault).toContain('ASSERT failed')
  }
})

it('reports the assertion location and stops before the next assignment', () => {
  const p = compile('VAR n : INT; END_VAR\nn := 1;\nassert(FALSE);\nn := 2;')
  expect(() => p.scan(0.01)).toThrow(expect.objectContaining({ fault: FAULT.ASSERTION, pos: expect.objectContaining({ line: 3 }) }))
  expect(p.get('n')).toBe(1)
})

it('checks an expression once and respects the selected branch', () => {
  const s = `FUNCTION NextValue : BOOL
    VAR_IN_OUT n : INT; END_VAR
    n := n + 1; NextValue := TRUE; END_FUNCTION
    VAR i : INT; END_VAR
    IF FALSE THEN ASSERT(FALSE); ELSE ASSERT(NextValue(i)); END_IF;`
  const p = compile(s)
  p.scan(0.01)
  expect(p.get('i')).toBe(1)
  expect(checkScans(s, [{ dt: 0.01 }])).toMatchObject({ scans: 1, diffs: [], fault: null })
})

it.each(['ASSERT();', 'ASSERT(42);', 'ASSERT(TRUE, FALSE);', 'ASSERT(value := TRUE);', 'ASSERT(IN => ok);', 'ok := ASSERT(TRUE);'])('rejects invalid %s', statement => {
  expect(() => compile('VAR ok : BOOL; END_VAR ' + statement)).toThrow(/ASSERT/)
})
