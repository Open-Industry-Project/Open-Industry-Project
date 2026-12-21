import { describe, expect, it } from 'vitest'
import { diagnostics } from './diagnostics'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { LocalPlcLink } from './link/plcLink'

describe('typed direct addresses', () => {
  it('shares each canonical point between operands, ports and watches', () => {
    const p = compile('%QX0.1 := %i00.0; %QX0.2 := NOT %IX0.0;')
    expect(p.inputs).toEqual(['%IX0.0'])
    expect(p.outputs).toEqual(['%QX0.1', '%QX0.2'])
    p.port('%I0.0').set(true)
    p.scan(0.01)
    expect(p.watch).toEqual({ '%IX0.0': true, '%QX0.1': true, '%QX0.2': false })
    expect(p.varInfo('%I0.0')).toEqual({ type: 'BOOL', location: '%IX0.0', constant: false })
    expect(p.port('%q00.01').get()).toBe(true)
  })

  it('uses the type and storage of an AT variable, even without whitespace around multiplication', () => {
    const p = compile('VAR Count AT %IW1 : INT; Shown AT %QW1 : INT; END_VAR %QW1 := %IW1*2;')
    p.setInput('Count', -21)
    p.scan(0.01)
    expect(p.watch).toEqual({ Count: -21, Shown: -42 })
    expect(p.get('%QW1')).toBe(-42)
  })

  it('shares memory across POUs, keeps it between scans and permits partial access', () => {
    const p = compile(`FUNCTION_BLOCK Store
IF %IX0.0 THEN %MW0.%X4 := TRUE; END_IF;
END_FUNCTION_BLOCK
VAR save : Store; END_VAR
save();
%QW0 := %MW0;`)
    expect(p.inputs).toEqual(['%IX0.0'])
    expect(p.outputs).toEqual(['%QW0'])
    p.setInput('%IX0.0', true)
    p.scan(0.01)
    p.setInput('%IX0.0', false)
    p.scan(0.01)
    expect(p.get('%MW0')).toBe(16)
    expect(p.get('%QW0')).toBe(16)
    if (p.restart) {
      p.restart()
      expect(p.get('%MW0')).toBe(0)
    }
  })

  it('binds block arguments and output places in a configured program', () => {
    const p = compile(`PROGRAM Line
VAR rise : R_TRIG; END_VAR
rise(CLK := %IX0.0, Q => %QX0.1);
END_PROGRAM
CONFIGURATION Cell
  TASK Tick(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM Main WITH Tick : Line;
END_CONFIGURATION`)
    p.setInput('%IX0.0', true)
    p.scan(0.01)
    expect(p.get('%QX0.1')).toBe(true)
    p.scan(0.01)
    expect(p.get('%QX0.1')).toBe(false)
  })

  it('keeps long words exact across the local interface and off scene wiring', () => {
    const p = compile('%ML0 := %IL0; %QL0 := %ML0;')
    const max = '18446744073709551615'
    expect(p.inputs).toEqual([])
    expect(p.outputs).toEqual([])
    expect(p.bindable).toEqual([])
    expect(p.varInfo('%IL0')?.type).toBe('LWORD')
    expect(() => p.setInput('%IL0', Number(max))).toThrow(/exact integer/)
    expect(() => p.port('%IL0').set(Number(max))).toThrow(/exact integer/)
    expect(() => p.setInput('%IL0', '18446744073709551616')).toThrow(/outside the range of LWORD/)
    expect(() => p.setInput('%IL0', '1e30')).toThrow(/exact integer/)
    p.port('%IL0').set(max)
    p.scan(0.01)
    expect(p.get('%ML0')).toBe(max)
    expect(p.get('%QL0')).toBe(max)
    expect(p.watch['%QL0']).toBe(max)
  })

  it('respects LINT, ULINT and LREAL locations', () => {
    const p = compile(`VAR x AT %IL0 : LINT; y AT %QL0 : LINT; u AT %ML0 : ULINT; r AT %ML1 : LREAL; END_VAR
%QL0 := %IL0 + 1; %ML0 := ULINT#18446744073709551615; %ML1 := LREAL#1.25;`)
    expect(() => p.port('x').set(Number.MAX_SAFE_INTEGER + 1)).toThrow(/exact integer/)
    expect(() => p.setInput('x', '9223372036854775808')).toThrow(/outside the range of LINT/)
    p.setInput('%IL0', '-9007199254740994')
    p.scan(0.01)
    expect(p.get('y')).toBe('-9007199254740993')
    expect(p.get('u')).toBe('18446744073709551615')
    expect(p.get('r')).toBe(1.25)
  })
})

it('connects direct points to the scene by address', () => {
  const link = new LocalPlcLink('%QX0.1 := %IX0.0;')
  expect(link.step({ '%IX0.0': true }, 0.01)).toEqual({ '%QX0.1': true })
})

it.each([
  '%IX0.0 := FALSE;',
  '%IW0.%X2 := TRUE;',
  'VAR t : TON; END_VAR t(IN := TRUE, PT := T#10ms, Q => %IX0.1);',
  'VAR refBit : REF_TO BOOL; END_VAR refBit := REF(%IX0.1);',
  'FUNCTION_BLOCK Toggle VAR_IN_OUT x : BOOL; END_VAR x := NOT x; END_FUNCTION_BLOCK VAR f : Toggle; END_VAR f(x := %IX0.1);',
])('rejects writes and aliases to an input through %s', (src) => {
  expect(() => compile(src)).toThrow(/read-only input/)
})

it('points at malformed addresses only once and guards memory overlaps and shadowed aliases', () => {
  const bad = diagnostics('%QX1.1 := %IX0.8;')
  expect(bad).toHaveLength(1)
  expect(bad[0]).toMatchObject({ message: expect.stringMatching(/bit 8/), pos: { offset: 10 }, length: 6 })
  expect(() => compile('%ML0 := %IL0; %MD1 := %ID1;')).toThrow(/shares memory/)
  expect(() => compile('VAR_GLOBAL X AT %IX0.0 : BOOL; END_VAR VAR X : BOOL; END_VAR X := %IX0.0;')).toThrow(/hidden by a local/)
})

it.each(['iec-text', 'plcopen-xml'] as const)('round trips %s as authored addresses without generated declarations', (target) => {
  const source = 'VAR Big AT %ML0 : ULINT; END_VAR\n%QX0.1 := %IX0.0; %ML0 := ULINT#9007199254740993;'
  const { content, warnings } = exportProgram(source, target)
  expect(warnings).toEqual([])
  expect(content).toContain('%QX0.1 := %IX0.0;')
  expect(content).not.toMatch(/name="%|#io|AT %IX|AT %QX|address="%[IQ]/)
  const { source: restored } = target === 'iec-text' ? importIecText(content) : importPlcopenXml(content)
  expect(restored).toContain('Big AT %ML0 : ULINT;')
  const p = compile(restored)
  p.setInput('%IX0.0', true)
  p.scan(0.01)
  expect(p.get('%QX0.1')).toBe(true)
  expect(p.get('Big')).toBe('9007199254740993')
})
