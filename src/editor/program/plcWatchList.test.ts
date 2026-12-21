import { describe, expect, it } from 'vitest'
import { addToWatchList, MAX_MEMBERS, readWatchList, resolveWatch, watchListKey } from './plcWatchList'
import { formatPlcValue } from './plcValueText'
import { memoryTable } from '../../core/watchTable'
import { compile } from '../../plc/compile'

const IMAGE = {
  Run: true,
  Count: 42,
  'Line.Speed': 1.5,
  'Line.Fill.ET': 1500,
  'Line.Fill.Q': false,
  'Cell.Status': 0b1010,
  'Bins[1]': 3,
  'Bins[2]': 4,
}

describe('resolveWatch', () => {
  it('finds a value by its name, in any case, and answers with the image spelling a write goes by', () => {
    expect(resolveWatch('count', IMAGE)).toMatchObject({ key: 'Count', value: 42, members: [] })
    expect(resolveWatch('Line.Speed', IMAGE)).toMatchObject({ key: 'Line.Speed', value: 1.5 })
  })

  it('reads one bit of a word out of the word', () => {
    expect(resolveWatch('Cell.Status.1', IMAGE)).toMatchObject({ key: 'Cell.Status.1', value: true })
    expect(resolveWatch('Cell.Status.2', IMAGE)).toMatchObject({ value: false })
  })

  it('reads a bit at the end of an unlisted 10k word array', () => {
    const program = compile('VAR Samples : ARRAY[0..9999] OF DINT; END_VAR Samples[9999] := 8;')
    program.scan(0.01)
    const plan = program.watchPlan!()!
    const table = memoryTable(plan.layout, plan.memory.slice(0))
    expect(resolveWatch('samples[9999].3', table)).toMatchObject({ key: 'Samples[9999].3', value: true })
    expect(resolveWatch('Samples[9999].2', table).value).toBe(false)
    expect(resolveWatch('Samples[10000].3', table).key).toBeNull()
  })

  it("takes a program instance's variable by its bare name when one instance holds it", () => {
    expect(resolveWatch('Speed', IMAGE)).toMatchObject({ key: 'Line.Speed', value: 1.5 })
    expect(resolveWatch('Fill.Q', IMAGE)).toMatchObject({ key: 'Line.Fill.Q', value: false })
    // two instances holding the name: neither is guessed
    expect(resolveWatch('Speed', { ...IMAGE, 'Other.Speed': 2 }).key).toBeNull()
  })

  it('lists the members under a structure, an array or an instance', () => {
    const fill = resolveWatch('Line.Fill', IMAGE)
    expect(fill.key).toBeNull()
    expect(fill.members.map((m) => m.key)).toEqual(['Line.Fill.ET', 'Line.Fill.Q'])
    expect(resolveWatch('bins', IMAGE).members.map((m) => m.value)).toEqual([3, 4])
    // a name that only starts the same is not a member
    expect(resolveWatch('Lin', IMAGE).members).toEqual([])
  })

  it('counts the members past the cap instead of listing them', () => {
    const big: Record<string, number> = {}
    for (let i = 0; i < MAX_MEMBERS + 5; i++) big[`A[${i}]`] = i
    const row = resolveWatch('A', big)
    expect(row.members).toHaveLength(MAX_MEMBERS)
    expect(row.more).toBe(5)
  })

  it('answers nothing for a name the program does not hold', () => {
    expect(resolveWatch('Nope', IMAGE)).toEqual({ name: 'Nope', key: null, value: undefined, members: [], more: 0 })
  })
})

describe('Add to Watch', () => {
  it('keeps a list per document, so two projects of one name keep apart', () => {
    const a = watchListKey('doc-a', 'Line', false)
    const b = watchListKey('doc-b', 'Line', false)
    expect(a).not.toBe(b)
    addToWatchList(a, ['Motor'], 'Line')
    expect(readWatchList(b, 'Line')).toEqual([])
    expect(watchListKey('doc-a', 'Line', true)).toBe('Line') // a room's project has no document of its own here
    expect(watchListKey(null, 'Line', false)).toBe('Line')
  })

  it("takes over the list a project kept under its name, once it has none of its own", () => {
    addToWatchList('Old Line', ['Eye'])
    expect(readWatchList(watchListKey('doc-old', 'Old Line', false), 'Old Line')).toEqual(['Eye'])
  })
})

describe('an array too long to be among the image’s keys', () => {
  // (the image a running program gives: a copy of its memory, read through its plan - core/watchTable.ts)
  const image = (): Readonly<Record<string, number | boolean | string>> => {
    const program = compile(`TYPE Rec : STRUCT Ok : BOOL; Grid : ARRAY[1..2, 0..1] OF INT; END_STRUCT END_TYPE
VAR
  Wide : ARRAY[0..999] OF Rec;
END_VAR
Wide[1].Grid[2,0] := 9;`)
    program.scan(0.1)
    const plan = program.watchPlan!()!
    return memoryTable(plan.layout, plan.memory.slice(0))
  }

  it('answers one element by name, and lists the first values under the array or one of its elements', () => {
    const table = image()
    expect(resolveWatch('wide[1].grid[2,0]', table)).toMatchObject({ key: 'Wide[1].Grid[2,0]', value: 9, members: [] })
    const element = resolveWatch('Wide[1]', table)
    expect(element.members.map((m) => [m.key, m.value])).toEqual([['Wide[1].Ok', false], ['Wide[1].Grid[1,0]', 0], ['Wide[1].Grid[1,1]', 0], ['Wide[1].Grid[2,0]', 9], ['Wide[1].Grid[2,1]', 0]])
    expect(element.more).toBe(0)
    const whole = resolveWatch('Wide', table)
    expect(whole.members.length).toBe(MAX_MEMBERS)
    expect(whole.members[0]!.key).toBe('Wide[0].Ok')
    expect(whole.more).toBe(5000 - MAX_MEMBERS)
  })

  it('shows a function block with its inputs, and a block in an array', () => {
    const program = compile('VAR Fill : TON; Bits : WORD; Zones : ARRAY[1..2] OF TON; END_VAR\nFill(IN := TRUE, PT := T#5s); Zones[2](IN := TRUE, PT := T#2s);')
    program.scan(0.1)
    const plan = program.watchPlan!()!
    const table = memoryTable(plan.layout, plan.memory.slice(0))
    expect(resolveWatch('fill', table).members.map((m) => [m.key, m.value])).toEqual([['Fill.Q', false], ['Fill.ET', 0], ['Fill.IN', true], ['Fill.PT', 5000]])
    expect(resolveWatch('FILL.pt', table)).toMatchObject({ key: 'Fill.PT', value: 5000 })
    expect(resolveWatch('Zones[2].pt', table)).toMatchObject({ key: 'Zones[2].PT', value: 2000 })
  })
})

describe('formatPlcValue', () => {
  it('prints long durations and timestamps with all their nanoseconds', () => {
    expect(formatPlcValue(-2001, 'LTIME')).toBe('LT#-2us1ns')
    expect(formatPlcValue(1, 'LTIME_OF_DAY')).toBe('LTOD#00:00:00.000000001')
    expect(formatPlcValue('1709164800000000001', 'LDT')).toBe('LDT#2024-02-29-00:00:00.000000001')
    expect(formatPlcValue('1709164800000000000', 'LDATE')).toBe('LD#2024-02-29')
  })

  it('shows a 64-bit integer past 2^53 as the number it is, where a STRING is quoted', () => {
    expect(formatPlcValue('18446744073709551615', 'ULINT')).toBe('18446744073709551615')
    expect(formatPlcValue('-9223372036854775808', 'LINT')).toBe('-9223372036854775808')
    expect(formatPlcValue(42, 'LINT')).toBe('42')
    expect(formatPlcValue('18446744073709551615', 'STRING')).toBe("'18446744073709551615'")
  })
})
