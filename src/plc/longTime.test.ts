import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { LocalPlcLink } from './link/plcLink'
import { exportProgram, toPlcopenXml } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { checkScans } from './scanEngineOracle'
import type { TagValue } from './types'

const steps = [{ dt: 0.01 }, { dt: 0.01 }]

it('keeps operator nanoseconds exact through compact writes, force replacement and held scans', () => {
  const link = new LocalPlcLink(`VAR
    Spans : ARRAY[-2..9999] OF LTIME;
    Seen : LTIME; Marker : DINT; Day : LDATE; Clock : LTOD; Stamp : LDT;
    END_VAR
    Spans[9999] := LT#0ns;
    Seen := Spans[9999];`)
  const read = link.tagReader(['Spans[-2]', 'Spans[9999]', 'Seen', 'Marker', 'Day', 'Clock', 'Stamp'], 'watch')!
  link.write({
    'spans[-2]': '-9223372036854775808', 'Spans[9999]': '+9007199254740993',
    Day: '1709164800000000000', Clock: 86_399_999_999_999, Stamp: '9223372036854775807',
  })
  expect(read()).toEqual(['-9223372036854775808', '9007199254740993', 0, 0, '1709164800000000000', 86_399_999_999_999, '9223372036854775807'])
  link.setForces({ 'Spans[9999]': ' +9007199254740995 ' })
  const invalid: [string, TagValue, RegExp][] = [
    ['Spans[9999]', '9223372036854775808', /range of LTIME/],
    ['Spans[-2]', '-9223372036854775809', /range of LTIME/],
    ['Spans[-2]', 2 ** 53, /exact integer/], ['Spans[-2]', true, /integer/],
    ['Clock', 86_400_000_000_000, /past midnight/], ['Clock', -1, /before midnight/],
    ['Day', '1709164800000000001', /midnight UTC/], ['Day', -1, /before 1970/],
    ['Stamp', -1, /before 1970/], ['Stamp', 1.5, /exact integer/], ['Stamp', '1e2', /exact integer/],
  ]
  for (const [key, value, error] of invalid) {
    expect(() => link.write({ Marker: 7, [key]: value })).toThrow(error)
    expect(() => link.force(key, value)).toThrow(error)
    expect(() => link.setForces({ [key]: value })).toThrow(error)
  }
  link.step({}, 0.01)
  expect(read().slice(0, 4)).toEqual(['-9223372036854775808', '9007199254740995', '9007199254740995', 0])
  link.setForces({})
  link.step({}, 0.01)
  expect(read()[2]).toBe(0)
})

function check(src: string, expected: Record<string, TagValue>): void {
  const p = compile(src)
  p.scan(0.01)
  const watch = p.watch
  for (const [name, value] of Object.entries(expected)) expect(watch[name], name).toBe(value)
  expect(checkScans(src, steps)).toMatchObject({ scans: 2, fault: null, diffs: [] })
}

describe('long durations and calendar values', () => {
  it('keeps every nanosecond through signed arithmetic, selection and comparison past 2^53', () => {
    check(`VAR a : LTIME := LT#9_007_199_254_740_993ns;
  b, c, d, e, f, g, h, neg, scaled, wrapped : LTIME; ordered : BOOL; END_VAR
b := a + LTIME#1us_1ns;
c := SUB_LTIME(b, a);
d := ADD_LTIME(LT#-2us, c);
e := 2 * a;
f := DIV_LTIME(e, 2);
g := e * 0.5;
h := MUL_LTIME(LT#2ns, 1.5);
neg := -a / 2;
scaled := MUL(2, LT#0.000000001s, 3.5);
wrapped := LT#9223372036854775807ns + LT#1ns;
ordered := (a > LT#9007199254740992ns) AND GT(a, LT#9007199254740992ns)
  AND (MAX(a, b) = b) AND (SEL(TRUE, b, a) = a) AND (f = g);`, {
      a: '9007199254740993', b: '9007199254741994', c: 1001, d: -999, e: '18014398509481986',
      f: '9007199254740993', g: '9007199254740993', h: 3, neg: -4503599627370496, scaled: 7,
      wrapped: '-9223372036854775808', ordered: true,
    })
  })

  it('joins and splits long dates at midnight without losing fractions', () => {
    check(`VAR stamp : LDATE_AND_TIME := LDATE_AND_TIME#2024-02-28-23:59:59.999999999;
  after, joined : LDT; day : LDATE; clock : LTIME_OF_DAY; span, days, tiny : LTIME; ok : BOOL; END_VAR
after := stamp + LT#2ns;
day := LDATE_AND_TIME_TO_LDATE(after);
clock := LDT_TO_LTIME_OF_DAY(after);
joined := CONCAT_LDATE_LTOD(day, clock);
span := after - stamp;
days := SUB_LDATE_LDATE(day, LD#2024-02-28);
tiny := ADD_LTOD_LTIME(clock, LT#2ns) - LTIME_OF_DAY#00:00:00;
ok := (joined = after) AND (after > LDT#2024-02-29-00:00:00) AND (day = LDATE#2024-02-29)
  AND (SUB_LDT_LTIME(after, LT#2ns) = stamp) AND (SUB_LDT_LDT(after, stamp) = span);`,
      { after: '1709164800000000001', day: '1709164800000000000', clock: 1, span: 2, days: 86400000000000, tiny: 3, ok: true })
  })

  it('converts explicitly between milliseconds, nanoseconds and exact text', () => {
    check(`VAR a : LTIME; b : LINT; c : TIME; d : LDATE; e : TOD; f : DT; g : LDT;
  duration, stamp, clock : STRING; ok : BOOL; END_VAR
a := TIME_TO_LTIME(T#1.000001ms);
b := LTIME_TO_LINT(LT#-9007199254740993ns);
c := LTIME_TO_TIME(a);
d := DATE_TO_LDATE(D#2024-02-29);
e := LTOD_TO_TOD(LTOD#01:02:03.5);
f := LDT_TO_DT(LDT#2024-02-29-00:00:00.001);
g := DT_TO_LDT(f);
duration := LTIME_TO_STRING(STRING_TO_LTIME('LT#-1d1h2m3s4ms5us6ns'));
stamp := LDT_TO_STRING(STRING_TO_LDT('LDT#2262-04-11-23:47:16.854775807'));
clock := LTOD_TO_STRING(TOD_TO_LTOD(e));
ok := (LINT_TO_LTIME(b) = LT#-9007199254740993ns) AND (LDATE_TO_DATE(d) = D#2024-02-29)
  AND (DT_TO_LTOD(f) = LTOD#00:00:00.001) AND (LDT_TO_DATE(g) = D#2024-02-29);`, {
      a: 1000001, b: '-9007199254740993', c: 1.000001, d: '1709164800000000000', e: 3723500, f: 1709164800001,
      g: '1709164800001000000', duration: 'LT#-1d1h2m3s4ms5us6ns', stamp: 'LDT#2262-04-11-23:47:16.854775807',
      clock: 'LTOD#01:02:03.5', ok: true,
    })
  })

  it('builds dates, times of day and timestamps from integer components in either calling form', () => {
    check(`VAR day : DATE; clock : TOD; stamp : DT; wideDay : LDATE; wideClock : LTOD; wideStamp : LDT; ok : BOOL; END_VAR
day := CONCAT_DATE(DAY := 29, YEAR := 2024, MONTH := 2);
clock := CONCAT_TOD(1, 2, 3, 4);
stamp := CONCAT_DT(2024, 2, 29, 1, 2, 3, 4);
wideDay := CONCAT_LDATE(2024, 2, 29);
wideClock := CONCAT_LTOD(MILLISECOND := 4, HOUR := 1, SECOND := 3, MINUTE := 2);
wideStamp := CONCAT_LDT(LINT#2024, 2, 29, 1, 2, 3, UINT#4) + LT#1ns;
ok := (stamp = CONCAT_DATE_TOD(day, clock)) AND (wideStamp = CONCAT_LDATE_LTOD(wideDay, wideClock) + LT#1ns);`, {
      day: 1709164800000, clock: 3723004, stamp: 1709168523004, wideDay: '1709164800000000000',
      wideClock: 3723004000000, wideStamp: '1709168523004000001', ok: true,
    })
  })

  it('keeps the exact value through an array, a function call, forces and a restart', () => {
    const source = `FUNCTION Later : LDT
VAR_INPUT atTime : LDT; END_VAR
Later := atTime + LT#1ns;
END_FUNCTION
VAR marks : ARRAY[0..1] OF LDT; cursor : LDT := LDT#2024-02-29-00:00:00.000000001; END_VAR
marks[0] := cursor;
marks[1] := Later(marks[0]);
cursor := marks[1];`
    check(source, { 'marks[0]': '1709164800000000001', 'marks[1]': '1709164800000000002', cursor: '1709164800000000002' })
    expect(checkScans(source, steps, { forces: () => ({ cursor: '1709164800000000009' }) })).toMatchObject({ diffs: [], fault: null, held: 2 })
    const p = compile(source)
    p.scan(0.01)
    p.restart!()
    expect(p.get('cursor')).toBe('1709164800000000001')
  })

  it('round-trips the declarations and precise initializers in ST and PLCopen XML 2.01', () => {
    const source = `VAR day : LDATE := LD#2024-02-29; clock : LTIME_OF_DAY := LTOD#00:00:00.000000001;
  plus : LTIME := LT#3ns; stamp : LDATE_AND_TIME; END_VAR
stamp := CONCAT_LDATE_LTOD(day, clock) + plus;`
    const xml = toPlcopenXml(source)
    for (const name of ['LTIME', 'LDATE', 'LTOD', 'LDT']) expect(xml).toContain(`<derived name="${name}"/>`)
    for (const imported of [importPlcopenXml(xml), importIecText(exportProgram(source, 'iec-text').content)]) {
      expect(imported.notes).toEqual([])
      check(imported.source, { stamp: '1709164800000000004', plus: 3 })
    }
  })

  it.each([
    ['LTIME', 'LT#0.5ns', /whole nanoseconds/], ['LTIME', 'LT#1ns_', /cannot end/],
    ['LTIME', 'LT#9223372036854775808ns', /does not fit/], ['LTIME', 'LT#1foo', /units/],
    ['LTOD', 'LTOD#23:59:59.1234567891', /nine/], ['LDATE', 'LD#2025-02-29', /not a date/],
    ['LDT', 'LDT#2262-04-11-23:47:16.854775808', /past 2262/], ['LDATE', 'LD#1969-12-31', /before 1970/],
    ['LTIME', 'LT#1s + T#1s', /both operands/], ['BOOL', 'LT#1ns > T#1ms', /both sides/],
    ['LTIME', 'T#1s', /cannot assign/], ['LDT', 'LDT#2024-01-01-00:00:00 + T#1s', /not defined/],
    ['LTIME', 'ADD(LT#1ns, T#1s)', /needs both operands to be LTIME/], ['LTIME', 'LT#1ns * TRUE', /not defined/],
    ['LINT', 'LDT_TO_LINT(LDT#2024-01-01-00:00:00)', /does not exist/],
    ['TIME', 'LTIME_TO_TIME(T#1ms)', /needs LTIME/],
    ['DT', 'CONCAT_DT(2024, 2, 29)', /expects 7/],
    ['TOD', 'CONCAT_TOD(1, 2, 3.5, 4)', /SECOND needs an integer/],
    ['LDATE', 'CONCAT_LDATE(2024, WORD#1, 1)', /MONTH needs an integer/],
  ] as const)('rejects %s := %s', (type, expr, reason) => {
    expect(() => compile(`VAR x : ${type}; END_VAR\nx := ${expr};`)).toThrow(reason)
  })

  it.each([
    ['LTOD', 'LTOD#23:59:59.999999999 + LT#1ns', /past midnight/],
    ['LTOD', 'SUB_LTOD_LTIME(LTOD#00:00:00, LT#1ns)', /before midnight/],
    ['LDT', 'LDT#2262-04-11-23:47:16.854775807 + LT#1ns', /past 2262/],
    ['LDT', 'LDT#1970-01-01-00:00:00 - LT#1ns', /before 1970/],
    ['DT', 'LDT_TO_DT(LDT#2120-01-01-00:00:00)', /past 2106/],
    ['DT', 'LDT_TO_DT(LDT#2106-02-07-06:28:15.000000001)', /past 2106/],
    ['DATE', 'CONCAT_DATE(2023, 2, 29)', /not a date/],
    ['LDT', 'CONCAT_LDT(2024, 1, 1, 24, 0, 0, 0)', /hour 24/],
    ['LTOD', 'CONCAT_LTOD(1, 2, 3, 1000)', /millisecond 1000/],
    ['TOD', 'CONCAT_TOD(1, -1, 3, 0)', /non-negative/],
    ['LTIME', 'LT#1s / 0', /division by zero/],
  ] as const)('faults at %s := %s', (type, expr, reason) => {
    const src = `VAR x : ${type}; END_VAR\nx := ${expr};`
    const result = checkScans(src, steps)
    expect(result.scans).toBe(1)
    expect(result.diffs).toEqual([])
    expect(result.fault).toMatch(reason)
  })
})
