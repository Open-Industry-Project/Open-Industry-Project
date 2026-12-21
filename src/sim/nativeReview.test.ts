import { describe, expect, it } from 'vitest'
import { defaultBuilding, emptyScene } from '../core/scene/scene'
import { LocalPlcLink } from '../plc/link/plcLink'
import { linked, linkedReview } from './fixtures/linkedWorld'
import { nativePorts } from './nativePlcPlan'
import { resumeInputs } from './nativeResume'
import { NativeReview } from './nativeReview'
import type { RunLog } from './runLog'

function packet(type: string) {
  const header = new TextEncoder().encode(JSON.stringify({ type }))
  const bytes = new Uint8Array(4 + header.length)
  new DataView(bytes.buffer).setUint32(0, header.length, true)
  bytes.set(header, 4)
  return bytes
}

it('runs and reviews a 100 Hz controller without a package library or a captured plan', async () => {
  const source = 'VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1;'
  const run = await linked(emptyScene(), [
    { type: 'setDrivenTags', tags: ['Count'] },
    { type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(source)]), runs: [{ source, controller: null, periodSec: 0.01 }] },
  ])
  await run.step(200, 1)
  expect(run.legacy).toEqual([])
  expect(run.transfers).toBe(0)
  const log = await run.readRun(2)
  expect(log.scene).toEqual(emptyScene())
  expect(log.physics).toBe('industrial')
  expect(log.checks).toHaveLength(2)
  const review = await linkedReview()
  for (const time of [2, 1]) {
    const sample = await review({ ...(time === 2 && { log }), seek: { time, variables: ['Count'] } })
    expect(sample).toMatchObject({ worldHash: log.checks[time - 1]!.world, plcHash: log.checks[time - 1]!.plc })
    expect(sample.states[0]).toMatchObject({
      step: time * 100, verified: true, plc: { variables: { Count: time * 100 - 1 } },
    })
  }
  const variables = ['Count']
  const initial = await review({ seek: { time: 0, variables } })
  expect(initial.states[0]).toMatchObject({ step: 0, verified: true, plc: null })
  expect(initial.plcHash).toBeNull()
  const fork = await review({ branch: { start: 0, variables } })
  expect(fork.step).toBe(0)
  expect(fork.source).toBeUndefined()
  expect(fork.watch).toEqual({})
  const next = await review({ branch: { advance: 2 } })
  expect(next.step).toBe(2)
  expect(next.watch).toEqual({})
  const resumed = await review({ seek: { time: 1, variables } })
  expect(resumed.states[0].plc.variables).toEqual({ Count: 99 })
})

it('replays a replacement PLC and its wide array output before the first physics step', async () => {
  function attach(name: string, increment: number) {
    const source = `VAR_OUTPUT ${name} : ARRAY[0..9999] OF DINT; END_VAR
      ${name}[9999] := ${name}[9999] + ${increment};`
    const wired = { inputs: [], outputs: [`${name}[9999]`] }
    return {
      type: 'runProgram' as const, nativePorts: nativePorts([new LocalPlcLink(source, wired)]),
      runs: [{ source, controller: null, periodSec: 0.002, wired }],
    }
  }
  const run = await linked(emptyScene(), [
    { type: 'setDrivenTags', tags: ['Old[9999]'] }, attach('Old', 1),
  ])
  await run.session.command({ type: 'stopProgram' })
  await run.session.command(attach('Answers', 2))
  await run.session.command({ type: 'setDrivenTags', tags: ['Answers[9999]'] })
  await run.step(100, 1)
  expect(run.transfers).toBe(0)
  const log = await run.readRun(2)
  const review = await linkedReview()
  const variables = ['Answers[9999]']
  const sample = await review({ log, seek: { time: 1, variables } })
  expect(sample).toMatchObject({ worldHash: log.checks[0]!.world, plcHash: log.checks[0]!.plc })
  // Five releases per step after the initial parts sample.
  expect(sample.states[0].plc.variables).toEqual({ 'Answers[9999]': 990 })
  expect((await review({ branch: { start: 100, variables } })).watch).toEqual({ 'Answers[9999]': 990 })
})

it('applies deferred writes, releases and timing changes in order before the first scan', async () => {
  const source = `VAR Counter : DINT; Samples : ARRAY[-2..9999] OF DINT; END_VAR Counter := Counter + 1;`
  const run = await linked(emptyScene(), [
    { type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(source)]),
      runs: [{ source, controller: null, periodSec: 0.01 }] },
    { type: 'setForces', forces: { Counter: 42 } },
    { type: 'setForces', forces: {} },
    { type: 'writePlcVars', values: { Counter: 12, 'Samples[9999]': -7 } },
    { type: 'forceTag', name: 'Samples[-2].31', value: true },
    { type: 'setScanPeriod', periodSec: 0.002 },
    { type: 'resetScanTimes' },
  ])
  expect(run.legacy).toHaveLength(0)
  await run.step(100, 1)
  const log = await run.readRun(2)
  expect(log.inputs.map(row => row.input.type)).toEqual([
    'runProgram', 'setForces', 'setForces', 'writePlcVars', 'forceTag', 'setScanPeriod',
  ])
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: 1, variables: ['Counter', 'Samples[9999]', 'Samples[-2]'] } })
  expect(sample).toMatchObject({ worldHash: log.checks[0]!.world, plcHash: log.checks[0]!.plc })
  expect(sample.states[0].plc.variables).toEqual({ Counter: 507, 'Samples[9999]': -7, 'Samples[-2]': -2147483648 })
})

it('keeps scalar holds, one-shot bits and exact signed writes linked through startup and replacement', async () => {
  const source = `PROGRAM Panel
    VAR Ticket : ULINT; Seen : ULINT; SignedValue : LINT;
      WordA : DWORD; WordSeen : DWORD; Flags : LWORD; END_VAR
    Ticket := 0; Seen := Ticket; WordA := 0; WordSeen := WordA;
    END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
    TASK T(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM Line WITH T : Panel;
    END_RESOURCE END_CONFIGURATION`
  // Normal alias bindings without a published Watch layout.
  const program = {
    type: 'runProgram' as const, nativePorts: nativePorts([new LocalPlcLink(source)], false),
    runs: [{ source, controller: null, periodSec: 0.01 }],
  }
  const run = await linked(emptyScene(), [
    program, { type: 'setForces', forces: { ticket: '9007199254740993', 'WordA.7': true } },
  ])
  await run.step(120, 1)
  await run.session.command({ type: 'stopProgram' })
  await run.session.command(program)
  await run.session.command({ type: 'setForces', forces: { 'line.Ticket': '18446744073709551615', 'wordA.31': true } })
  await run.session.command({ type: 'writePlcVars', values: { SignedValue: '-9223372036854775808' } })
  await run.session.command({ type: 'forceTag', name: 'Line.Flags.63', value: true })
  expect(run.legacy).toEqual([])
  expect(run.transfers).toBe(0)
  await run.step(80, 2)
  const log = await run.readRun(3)
  const review = await linkedReview()
  const variables = ['Line.Seen', 'Line.WordSeen', 'Line.SignedValue', 'Line.Flags']
  const expected = [
    ['9007199254740993', 128, 0, 0],
    ['18446744073709551615', 2147483648, '-9223372036854775808', '9223372036854775808'],
  ]
  for (const time of [1, 2]) {
    const sample = await review({ ...(time === 1 && { log }), seek: { time, variables } })
    expect(sample).toMatchObject({ worldHash: log.checks[time - 1]!.world, plcHash: log.checks[time - 1]!.plc })
    expect(variables.map(key => sample.states[0].plc.variables[key])).toEqual(expected[time - 1])
  }
})

it('preserves exact nanoseconds in compact arrays, nested writes and held cells during replay', async () => {
  const source = `TYPE Stamp : STRUCT Moments : ARRAY[-1..0] OF LDT; END_STRUCT END_TYPE
    FUNCTION_BLOCK Device
      VAR Caption : STRING[4]; Span : LTIME; END_VAR
    END_FUNCTION_BLOCK
    PROGRAM Main VAR
      Durations : ARRAY[-3..9999] OF LTIME; Dates : ARRAY[-3..9999] OF LDATE;
      Clocks : ARRAY[-3..9999] OF LTOD; History : ARRAY[-3..9999] OF Stamp;
      UnitA : Device; Seen : LTIME;
    END_VAR
    UnitA();
    Durations[9999] := LT#0ns;
    Seen := Durations[9999];
    END_PROGRAM`
  const link = new LocalPlcLink(source)
  const values = {
    'Durations[-3]': '-9223372036854775808', 'Dates[9999]': '1709164800000000000',
    'Clocks[9999]': 86_399_999_999_999, 'History[9999].Moments[-1]': '+1709164800000000001',
    'UnitA.Caption': 'abcde', 'UnitA.Span': '-9007199254740993',
  }
  const variables = [...Object.keys(values), 'Seen']
  const read = link.tagReader(variables, 'watch')!
  link.write(values)
  const run = await linked(emptyScene(), [
    { type: 'runProgram', nativePorts: nativePorts([link]), runs: [{ source, controller: null, periodSec: 0.01 }] },
  ])
  await run.session.command({ type: 'writePlcVars', values })
  const held = '9223372036854775807'
  const snapshots: (string | number)[][] = []
  for (const time of [1, 2]) {
    const forces: Record<string, string> = time === 1 ? { 'Durations[9999]': held } : {}
    link.setForces(forces)
    link.step({}, 0.01)
    const expected = [values['Durations[-3]'], values['Dates[9999]'], values['Clocks[9999]'],
      '1709164800000000001', 'abcd', values['UnitA.Span'], time === 1 ? held : 0]
    expect(read()).toEqual(expected)
    snapshots.push(expected)
    await run.session.command({ type: 'setForces', forces })
    await run.step(100, time)
  }
  expect(run.transfers).toBe(0)
  expect(run.legacy).toEqual([])
  const log = await run.readRun(3)
  const review = await linkedReview()
  for (const time of [2, 1]) {
    const sample = await review({ ...(time === 2 && { log }), seek: { time, variables } })
    expect(sample).toMatchObject({ worldHash: log.checks[time - 1]!.world, plcHash: log.checks[time - 1]!.plc })
    expect(variables.map(v => sample.states[0].plc.variables[v])).toEqual(snapshots[time - 1])
  }
})

it('writes and replays exact 64-bit values in compact Watch arrays without a handoff', async () => {
  const source = `VAR Tickets : ARRAY[-2..9999] OF LINT; Counts : ARRAY[-2..9999] OF ULINT;
    Flags : ARRAY[-2..9999] OF LWORD; Marker : DINT; END_VAR Marker := Marker + 1;`
  const link = new LocalPlcLink(source)
  const values = {
    'Tickets[-2]': '-9223372036854775808', 'Tickets[9999]': '+9007199254740993',
    'Counts[9999]': '18446744073709551615',
  }
  const expected = { ...values, 'Tickets[9999]': '9007199254740993', 'Flags[9999]': '9223372036854775808' }
  expect(link.inputs).toEqual([])
  expect(link.outputs).toEqual([])
  link.write(values)
  link.force('Flags[9999].63', true)
  const read = link.tagReader([...Object.keys(expected), 'Marker'], 'watch')!
  expect(() => link.write({ Marker: 5, 'Tickets[-2]': 2 ** 53 })).toThrow(/exact integer/)
  expect(() => link.force('Tickets[9999]', '9223372036854775808')).toThrow(/outside the range/)
  expect(() => link.write({ 'Counts[9999]': '-1' })).toThrow(/outside the range/)
  expect(read()).toEqual([...Object.values(expected), 0])

  const run = await linked(emptyScene(), [
    { type: 'runProgram', nativePorts: nativePorts([link]), runs: [{ source, controller: null, periodSec: 0.002 }] },
  ])
  await run.session.command({ type: 'writePlcVars', values })
  await run.session.command({ type: 'forceTag', name: 'Flags[9999].63', value: true })
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
  await run.step(100, 1)
  const log = await run.readRun(2)
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: 1, variables: Object.keys(expected) } })
  expect(sample).toMatchObject({ worldHash: log.checks[0]!.world, plcHash: log.checks[0]!.plc })
  expect(sample.states[0].plc.variables).toEqual(expected)
})

it.each([
  ['compact', ''],
  ['individually listed', 'VAR_GLOBAL TICKETS : ARRAY[1..800] OF DINT; END_VAR'],
])('holds a %s wide array alias through each scan and replays its release', async (_, globals) => {
  const source = `${globals}
    PROGRAM Reader
    VAR Tickets : ARRAY[-2..9999] OF ULINT; Seen : ULINT; END_VAR
    Tickets[9999] := 0;
    Seen := Tickets[9999];
    END_PROGRAM
    CONFIGURATION C RESOURCE R ON PLC
    TASK T(INTERVAL := T#2ms, PRIORITY := 1);
    PROGRAM Station WITH T : Reader;
    END_RESOURCE END_CONFIGURATION`
  const link = new LocalPlcLink(source)
  const variables = ['Station.Tickets[9999]', 'Station.Seen']
  const read = link.tagReader(variables, 'watch')!
  const run = await linked(emptyScene(), [
    { type: 'runProgram', nativePorts: nativePorts([link]), runs: [{ source, controller: null, periodSec: 0.002 }] },
  ])
  const exact = '18446744073709551615'
  const forces = { 'tickets[9999]': exact }
  await run.session.command({ type: 'setForces', forces })
  await run.step(100, 1)
  await run.session.command({ type: 'setForces', forces: {} })
  await run.step(100, 2)
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
  const log = await run.readRun(3)
  const review = await linkedReview()
  for (const time of [1, 2]) {
    link.setForces(time === 1 ? forces : {})
    link.step({}, 0.002)
    expect(read()).toEqual(time === 1 ? [exact, exact] : [0, 0])
    const sample = await review({ ...(time === 1 && { log }), seek: { time, variables } })
    expect(sample).toMatchObject({ worldHash: log.checks[time - 1]!.world, plcHash: log.checks[time - 1]!.plc })
    expect(variables.map(v => sample.states[0].plc.variables[v])).toEqual(read())
  }
})

it('replays an empty warehouse from its dimensions without a captured layout', async () => {
  const scene = { ...emptyScene(), parts: [defaultBuilding()] }
  const log: RunLog = { physics: 'rust', scene, hz: 60, end: 60, checks: [], finalWorld: 3, inputs: [] }
  const sent: unknown[] = []
  const review = new NativeReview({
    async open(world) { expect(world).toBe(true) },
    async close() {},
    async prepare() { throw Error('Unexpected planner') },
    async send(bytes) { sent.push(JSON.parse(new TextDecoder().decode(bytes))) },
    compat() { throw Error('Unexpected fallback') },
  })
  await review.command({ log, seek: { time: 0.5, variables: [] } })
  expect(sent).toMatchObject([{ type: 'review', step: 30, scene: { ...scene, packages: [] } }])
})

it.each(['bound', 'unavailable', 'invalid'])('rebuilds a %s review plan from the initial controller only', async mode => {
  const scene = { ...emptyScene(), packages: [] }
  const driven = { type: 'setDrivenTags' as const, tags: ['Out'] }
  const program = { type: 'runProgram' as const, runs: [{ controller: null, source: '', periodSec: 0.01 }] }
  const log: RunLog = {
    physics: 'rust', scene, hz: 120, end: 120, checks: [], finalWorld: 37,
    inputs: [
      { step: 0, input: driven }, { step: 0, input: program },
      { step: 0, input: { type: 'setTags', tags: { Out: true } } },
      { step: 0, input: { type: 'stopProgram' } }, { step: 0, input: program },
    ],
  }
  const sent: unknown[] = []
  const legacy: unknown[] = []
  const prepared: unknown[] = []
  const review = new NativeReview({
    async open() {},
    async close() {},
    async prepare(start, commands) {
      prepared.push({ start, commands })
      if (mode === 'invalid') throw Error('Invalid binding')
      if (mode === 'unavailable') return null
      return new TextEncoder().encode(JSON.stringify({ type: 'init', plan: { version: 1 } }))
    },
    async send(bytes) { sent.push(JSON.parse(new TextDecoder().decode(bytes))) },
    compat(msg) { legacy.push(msg) },
  })
  const seek = { time: 0.5, variables: [] }
  await review.command({ log, seek })
  expect(sent[0]).toMatchObject({ type: 'review', step: 60, hz: 120, rebind: true })
  await review.receive(packet('needsPlan'))
  expect(prepared).toEqual([{ start: { type: 'start', scene, hz: 120 }, commands: [program] }])
  if (mode === 'bound') {
    expect(sent[1]).toMatchObject({ type: 'init', plan: { version: 1 } })
    expect(legacy).toEqual([])
    await review.receive(packet('unsupported'))
  }
  expect(legacy).toEqual([{ log, seek }])
})

describe('native resume', () => {
  it('transfers wide external images as ordered changes and preserves the full recording cutoff', async () => {
    const run = await linked(emptyScene())
    const rows: RunLog['inputs'] = []
    let step = 0
    async function send(tags: Record<string, number | boolean | string>) {
      const input = { type: 'setTags' as const, tags }
      rows.push({ step, input })
      await run.session.command(input)
    }
    const bank = (value: boolean | number) => Object.fromEntries(
      Array.from({ length: 10_000 }, (_, i) => [`Remote::Drive[${i}]`, value] as const))
    const first = bank(false)
    const key = 'Remote::Drive[9999]'
    await send(first)
    await send(first)
    await run.step(2, 1)
    step = 2
    await send({ ...first, [key]: -7 })
    await send({ ...first, [key]: '-7' })
    await send(bank(true))
    const numbers = bank(2.5)
    await send(numbers)
    const saved = await run.readRun(2)
    expect(saved.inputs).toEqual(rows)
    await run.session.command({ type: 'endCapture' })

    const rebind = { type: 'setDrivenTags' as const, tags: [key] }
    rows.push({ step, input: rebind })
    await run.session.command(rebind)
    await send({ ...numbers, [key]: false })
    const short = Object.entries(first).slice(0, 65)
    await send(Object.fromEntries(short))
    await send(Object.fromEntries(short.reverse()))
    await send({ ...Object.fromEntries(short), '2': true, '-1': false })
    await send({ ...Object.fromEntries(short.map(([name]) => [name, true] as const)), '2': false, '-1': true })
    await send({})
    expect((await run.readRun(3)).inputs).toEqual(saved.inputs)
    await run.session.transfer()
    const start = run.legacy[0]
    if (start?.type !== 'start' || !start.nativeResume) throw Error('Missing handoff')
    const { inputs, frozen } = start.nativeResume
    expect(frozen).toMatchObject({ cutoff: 'disabled', end: 2 })
    expect(frozen!.inputs).toEqual(saved.inputs)
    expect(inputs[1]!.tagPatch).toBe(true)
    expect(inputs[2]!.tagPatch).toEqual({ set: { [key]: -7 } })
    expect(inputs[3]!.tagPatch).toEqual({ set: { [key]: '-7' } })
    expect(inputs[4]!.tagPatch).toEqual({ values: '1'.repeat(10_000) })
    expect(inputs[5]!.tagPatch).toEqual({ values: Object.values(numbers) })
    expect(inputs[7]!.tagPatch).toEqual({ set: { [key]: false } })
    for (const i of [0, 8, 9, 10, 12]) expect(inputs[i]!.tagPatch).toBeUndefined()
    expect(inputs[11]!.tagPatch).toHaveProperty('set')
    expect(JSON.stringify(inputs.slice(1, 4)).length).toBeLessThan(512)
    expect(JSON.stringify([...resumeInputs(inputs)])).toBe(JSON.stringify(rows))
  })
})
