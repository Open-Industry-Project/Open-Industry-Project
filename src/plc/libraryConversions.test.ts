import { describe, expect, it } from 'vitest'
import { memoryTable } from '../core/watchTable'
import { compile } from './compile'
import { exportProgram, toPlcopenXml } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { checkScans } from './scanEngineOracle'
import type { TagValue } from './types'

function roundTrips(src: string): string[] {
  const st = importIecText(exportProgram(src, 'iec-text').content)
  const xml = importPlcopenXml(toPlcopenXml(src))
  expect(st.notes).toEqual([])
  expect(xml.notes).toEqual([])
  return [src, st.source, xml.source]
}

function check(src: string, expected: Record<string, TagValue>): void {
  for (const text of roundTrips(src)) {
    const p = compile(text)
    p.scan(0.01)
    for (const [key, value] of Object.entries(expected)) expect(p.get(key), key).toBe(value)
  }
}

describe('RTC on the simulation clock', () => {
  const head = 'VAR_INPUT Enabled : BOOL; Preset : DT; END_VAR VAR clk : RTC; Stamp : DT; Valid : BOOL; END_VAR'
  const call = 'clk(IN := Enabled, PDT := Preset, Q => Valid, CDT => Stamp);'
  it.each([call, `FBD ${call} END_FBD`, 'LADDER |Enabled| clk(IN, PDT := Preset, CDT => Stamp) (Valid); END_LADDER'])('samples the preset at the rising edge in %s', (body) => {
    const steps = [
      { dt: 0.01, in: { Enabled: false, Preset: 1000 }, stamp: 10 },
      { dt: 0.02, in: { Enabled: true, Preset: 1000 }, stamp: 1000 },
      { dt: 0.035, in: { Enabled: true, Preset: 9000 }, stamp: 1035 },
      { dt: 0.01, in: { Enabled: false, Preset: 9000 }, stamp: 75 },
      { dt: 0.008, in: { Enabled: true, Preset: 9000 }, stamp: 9000 },
    ]
    for (const text of roundTrips(`${head}\n${body}`)) {
      const p = compile(text)
      for (const step of steps) {
        p.setInput('Enabled', step.in.Enabled)
        p.setInput('Preset', step.in.Preset)
        p.scan(step.dt)
        expect(p.get('Valid')).toBe(step.in.Enabled)
        expect(p.get('Stamp')).toBe(step.stamp)
      }
    }
  })

  it('keeps separate clocks, survives skipped calls and resets the sampled preset on restart', () => {
    const src = `VAR RETAIN clk, other : RTC; END_VAR
      VAR_INPUT Skip : BOOL; END_VAR VAR base, shown : DT; END_VAR
      other(TRUE, DT#1970-01-01-00:00:01);
      IF NOT Skip THEN
        clk(IN := TRUE, PDT := DT#1970-01-01-00:00:02);
        clk(PDT := DT#1970-01-01-00:00:03);
      END_IF;
      base := other.CDT; shown := clk.CDT;`
    const steps = [false, true, false].map(Skip => ({ dt: 0.25, in: { Skip } }))
    const p = compile(src)
    const plan = p.watchPlan!()!
    const watch = memoryTable(plan.layout, plan.memory)
    for (const restart of ['cold', 'warm'] as const) {
      p.restart!(restart)
      expect(p.watch['clk.Q']).toBe(false)
      expect(watch['clk.PDT']).toBe(0)
      for (const step of steps) {
        p.setInput('Skip', step.in.Skip)
        p.scan(step.dt)
      }
      expect(watch['clk.PDT']).toBe(3000)
      expect([p.get('base'), p.get('shown')]).toEqual([1500, 2500])
    }
  })

  it('faults on calendar overflow and requires a timestamp preset', () => {
    const src = 'VAR clk : RTC; END_VAR clk(TRUE, DT#2106-02-07-06:28:15);'
    const result = checkScans(src, [{ dt: 0.1 }, { dt: 0.1 }])
    expect(result).toMatchObject({ scans: 2, diffs: [] })
    expect(result.fault).toMatch(/DATE_AND_TIME past 2106/)
    expect(() => compile('VAR clk : RTC; END_VAR clk(IN := TRUE, PDT := T#1s);')).toThrow(/DT/)
  })
})

describe('string lengths and capacities', () => {
  it('distinguishes Unicode characters, encoded units and declared storage', () => {
    check(`VAR
      text : USTRING[10] := USTRING#'é😀';
      plain : STRING; wide : WSTRING[12] := "abc";
      chars, units, capacity, plainCap, wideCap, wideUnits, nested : INT;
    END_VAR
    chars := LEN(text); units := LEN_CODE_UNIT(IN := text); capacity := LEN_MAX(text);
    plainCap := LEN_MAX(plain); wideCap := LEN_MAX(wide); wideUnits := LEN_CODE_UNIT(wide);
    nested := LEN_CODE_UNIT(CONCAT(text, USTRING#'a'));`,
    { chars: 2, units: 6, capacity: 10, plainCap: 80, wideCap: 12, wideUnits: 3, nested: 7 })
  })

  it('uses declared capacities through fields, indexes and user functions', () => {
    check(`TYPE Row : STRUCT label : STRING[17]; END_STRUCT END_TYPE
      FUNCTION Small : STRING[7] Small := 'abc'; END_FUNCTION
      VAR rows : ARRAY[0..1] OF Row; labels : ARRAY[0..1] OF STRING[12]; a, b, c : INT; END_VAR
      a := LEN_MAX(rows[1].label); b := LEN_MAX(labels[0]); c := LEN_MAX(Small());`,
    { a: 17, b: 12, c: 7 })
  })

  it('keeps large capacities and refuses a width with no declaration', () => {
    const p = compile('VAR s : STRING[40000]; cap : DINT; END_VAR cap := LEN_MAX(s);')
    p.scan(0.01)
    expect(p.get('cap')).toBe(40000)
    expect(() => compile("VAR n : INT; END_VAR n := LEN_MAX('abc');")).toThrow(/declared capacity/)
    expect(() => compile('VAR n : INT; END_VAR n := LEN_CODE_UNIT(TRUE);')).toThrow(/STRING/)
  })
})

describe('non-preemptive SEMA', () => {
  const head = 'VAR_INPUT Take, Drop : BOOL; END_VAR VAR lock : SEMA; held : BOOL; END_VAR'
  const call = 'lock(CLAIM := Take, RELEASE := Drop, BUSY => held);'
  it.each([call, `FBD ${call} END_FBD`, 'LADDER |Take| lock(CLAIM, RELEASE := Drop) (held); END_LADDER'])('runs %s in order', (body) => {
    const inputs = [[false, false], [true, false], [false, false], [true, true], [false, true]] as const
    const steps = inputs.map(([Take, Drop]) => ({ dt: 0.01, in: { Take, Drop } }))
    for (const text of roundTrips(`${head}\n${body}`)) {
      const p = compile(text)
      const actual = steps.map(s => {
        p.setInput('Take', s.in.Take)
        p.setInput('Drop', s.in.Drop)
        p.scan(s.dt)
        expect(p.get('held')).toBe(p.watch['lock.BUSY'])
        return p.get('held')
      })
      expect(actual).toEqual([false, true, true, true, false])
      p.setInput('Take', true)
      p.scan(0.01)
      expect(p.watch['lock.BUSY']).toBe(true)
      p.restart!()
      expect(p.watch['lock.BUSY']).toBe(false)
    }
  })

  it('keeps omitted inputs and independent state for each instance', () => {
    check(`VAR first, second : SEMA; wasHeld, released, free : BOOL; END_VAR
first(TRUE, FALSE);
first(RELEASE := TRUE);
wasHeld := first.BUSY;
first(CLAIM := FALSE);
released := NOT first.BUSY;
free := NOT second.BUSY;`, { wasHeld: true, released: true, free: true })
  })
})

describe('validation, truncation and conversion functions', () => {
  it('checks both floating widths for infinities and NaN, and every packed digit up to 64 bits', () => {
    check(`VAR good, bad, pos, neg, decimalOk, badDigit, low, high, zero : BOOL; END_VAR
good := IS_VALID(IN := REAL#1.5);
bad := IS_VALID(0.0 / 0.0);
pos := IS_VALID(LREAL#1.0 / LREAL#0.0);
neg := IS_VALID(-1.0 / 0.0);
decimalOk := IS_VALID_BCD(WORD#16#1234);
badDigit := IS_VALID_BCD(LWORD#16#A000000000000000);
low := IS_VALID_BCD(LWORD#16#999999999999999A);
high := IS_VALID_BCD(LWORD#16#9999999999999999);
zero := IS_VALID_BCD(BYTE#0);`,
    { good: true, bad: false, pos: false, neg: false, decimalOk: true, badDigit: false, low: false, high: true, zero: true })
  })

  it('packs unsigned BCD exactly including integers outside the safe number range', () => {
    check(`VAR packed : LWORD; decoded : ULINT; invalid : UINT; narrow : BYTE; four : WORD; result : UINT; END_VAR
packed := ULINT_TO_BCD(ULINT#9999999999999999);
decoded := LWORD_BCD_TO_ULINT(packed);
invalid := BCD_TO_UINT(WORD#16#99A9);
narrow := UDINT_TO_BCD_BYTE(1234);
four := UINT_TO_BCD(4567);
result := BCD_TO_UINT(four);`, {
      packed: '11068046444225730969', decoded: '9999999999999999', invalid: 0, narrow: 0x34, four: 0x4567, result: 4567,
    })
  })

  it('truncates toward zero at every width and distinguishes numeric conversions that round', () => {
    check(`VAR a : SINT; b : USINT; c, rounded : INT; d : UINT; e : DINT; f : UDINT; g : LINT; h : ULINT; END_VAR
a := TRUNC_SINT(-1.9); b := REAL_TRUNC_USINT(2.9); c := TRUNC_INT(-3.9);
d := TRUNC_UINT(4.9); e := TRUNC_DINT(5.9); f := LREAL_TRUNC_UDINT(6.9);
g := TRUNC_LINT(LREAL#4294967297.75); h := TRUNC_ULINT(LREAL#9007199254740992.0);
rounded := TO_INT(-3.9);`, { a: -1, b: 2, c: -3, d: 4, e: 5, f: 6, g: 4294967297, h: '9007199254740992', rounded: -4 })
  })

  it('resolves short conversions before the scan and joins short dates to long clock times in FBD', () => {
    check(`VAR d : DATE := D#2024-02-29; clock : LTOD := LTOD#00:00:00.000000001;
  weekday, sunday : SINT; stamp : LDT; text : STRING; elapsed : LTIME; packed : WORD; END_VAR
FBD
weekday := DAY_OF_WEEK(d);
sunday := DAY_OF_WEEK(D#2024-03-03);
stamp := CONCAT_DATE_LTOD(d, clock);
text := TO_STRING(stamp);
elapsed := TO_LTIME(T#2ms);
packed := UINT_TO_BCD(1234);
END_FBD`, { weekday: 4, sunday: 0, stamp: '1709164800000000001', text: 'LDT#2024-02-29-00:00:00.000000001', elapsed: 2000000, packed: 0x1234 })
  })

  it('carries a validation result as rung power', () => {
    check(`VAR raw : WORD := WORD#16#0123; good : BOOL; END_VAR
LADDER
  IS_VALID_BCD(IN := raw, OUT) (good);
END_LADDER`, { good: true })
  })

  it.each([
    ['ok := IS_VALID(1);', /REAL or LREAL/],
    ['ok := IS_VALID_BCD(1234);', /BYTE, WORD/],
    ['ok := IS_VALID_BCD(WORD#1, WORD#2);', /expects 1/],
    ['outN := TRUNC_INT(TRUE);', /REAL or LREAL/],
    ['outN := LREAL_TRUNC_INT(REAL#1.25);', /needs LREAL/],
    ['bits := UINT_TO_BCD(INT#10);', /needs UINT/],
    ['bits := UINT_TO_BCD(-1);', /needs UINT/],
    ['outN := TO_INT(D#2024-01-01);', /needs a number/],
    ['outN := DAY_OF_WEEK(T#1s);', /needs DATE/],
    ['guard(CLAIM := T#1s);', /BOOL/],
    ['ok := guard.Q;', /Q/],
  ] as const)('rejects %s', (statement, error) => {
    expect(() => compile(`VAR guard : SEMA; ok : BOOL; outN : INT; bits : WORD; END_VAR\n${statement}`)).toThrow(error)
  })
})
