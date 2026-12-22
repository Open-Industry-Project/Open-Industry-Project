import { expect, it } from 'vitest'
import { memoryTable } from '../core/watchTable'
import { PROJECT_VERSION, type ProjectJSON } from '../core/project/project'
import { emptyScene } from '../core/scene/scene'
import { LocalPlcLink } from '../plc'
import { linked, linkedReview } from './fixtures/linkedWorld'
import { accumulationScene } from './fixtures/oipConveyor'
import { nativePorts } from './nativePlcPlan'
import { readWorldPacket } from './nativeWorldFrame'
import { prepareNativeWorld } from './nativeWorldPlan'
import type { MainToWorker } from './protocol'
import { openWebProject } from './webProject'
import { openWorld } from './worldModule'

it.each(['step', 'write', 'rebind', 'apply'])('preserves the last replayable tick on a main PLC fault during %s', async boundary => {
  const source = 'VAR d : INT; q : INT; END_VAR\nq := DIV(10, d);'
  const start = (text: string) => ({
    type: 'runProgram' as const, nativePorts: nativePorts([new LocalPlcLink(text, { inputs: [], outputs: [] })]),
    runs: [{ controller: null, source: text, periodSec: 0.01, wired: { inputs: [], outputs: [] } }],
  })
  const run = await linked(emptyScene(), [start(source)])
  await run.step(1, 1)
  expect(run.posted.some(m => m.type === 'plcFault')).toBe(false)
  if (boundary === 'write') await run.session.command({ type: 'writePlcVars', values: { d: 2 } })
  if (boundary === 'rebind') await run.session.command({ type: 'rebindProgram', wired: { inputs: [], outputs: [] } })
  if (boundary === 'apply') await run.session.command({ type: 'applyProgram', source: source.replace('10', '20'), seq: 17 })
  const frame = await run.step(4, 2)
  expect(run.posted.filter(m => m.type === 'plcFault')).toEqual([{
    type: 'plcFault', message: 'division by zero', line: 2, col: 6, offset: source.indexOf('DIV'),
  }])
  expect(frame.simTime).toBeCloseTo(0.05)
  expect(frame.plc).toBeFalsy()
  expect(run.posted.some(m => m.type === 'error')).toBe(false)
  if (boundary === 'apply') expect(run.posted).toContainEqual({ type: 'programApplied', seq: 17, accepted: false })
  const log = await run.readRun(3)
  expect(log).toMatchObject({ end: 1, cutoff: 'fault', cutoffMessage: 'division by zero (line 2, column 6)' })
  expect(log.inputs.map(r => r.input.type)).toEqual(['runProgram'])
  const review = await linkedReview()
  expect(await review({ log, seek: { time: 0.01, variables: [] } })).toMatchObject({ worldHash: log.finalWorld })
  await run.session.command({ type: 'stopProgram' })
  await run.session.command(start(source.replace('d : INT;', 'd : INT := 2;')))
  expect((await run.step(4, 4)).plc).toBeTruthy()
  expect(run.posted.filter(m => m.type === 'plcFault')).toHaveLength(1)
  expect(run.transfers).toBe(0)
  expect(run.legacy).toEqual([])
})

it.each([2, 9999])('shows, writes and forces a variable added to the running program (array to %i)', async last => {
  // The longer array is not listed element by element, so the Watch comes as the controller's memory.
  const source = `VAR Count : DINT; Marks : ARRAY[0..${last}] OF INT := [${last + 1}(9)]; END_VAR\nCount := Count + 1;`
  const edit = source.replace('VAR Count', 'VAR Extra : LREAL := 2.5; Flag : BOOL; Count')
  const wired = { inputs: [], outputs: [] }
  const ports = (text: string) => nativePorts([new LocalPlcLink(text, wired)])
  const start = { type: 'runProgram' as const, nativePorts: ports(source), runs: [{ controller: null, source, periodSec: 0.01, wired }] }
  const run = await linked(emptyScene(), [start])
  await run.step(3, 1)
  // Without the new layout the editor would read other variables' bytes.
  await run.session.command({ type: 'applyProgram', source: edit, seq: 2 })
  run.pump()
  expect(run.posted).toContainEqual({ type: 'programApplied', seq: 2, accepted: false })
  await run.session.command({ type: 'applyProgram', source: edit, seq: 3, nativePorts: ports(edit) })
  run.pump()
  expect(run.posted).toContainEqual({ type: 'programApplied', seq: 3, accepted: true, moved: true })
  await run.session.command({ type: 'setForces', forces: { Flag: true } })
  await run.session.command({ type: 'writePlcVars', values: { Extra: 4.5 } })
  await run.step(2, 4)
  const watchOf = (posted: typeof run.posted) => {
    const frames = posted.filter(m => m.type === 'frame')
    const plc = frames.at(-1)!.plc!
    return plc.watchBytes ? memoryTable(frames.flatMap(m => m.plc?.watchLayout ?? []).at(-1)!, plc.watchBytes) : plc.watch!
  }
  const control = await linked(emptyScene(), [start])
  await control.step(5, 1)
  const watch = watchOf(run.posted)
  expect(Number(watch.Count)).toBeGreaterThan(3)
  expect([watch.Count, watch.Extra, watch.Flag, watch['Marks[2]']]).toEqual([watchOf(control.posted).Count, 4.5, true, 9])
  const log = await run.readRun(5)
  expect(log.inputs.map(r => r.input.type)).toEqual(['runProgram', 'applyProgram', 'setForces', 'writePlcVars'])
  expect(await (await linkedReview())({ log, seek: { time: 0.05, variables: ['Count', 'Extra'] } }))
    .toMatchObject({ worldHash: log.finalWorld })
  expect(run.transfers).toBe(0)
})

it.each([19, 9999])('reports an indexed ladder fault at its authored contact (upper bound %i)', async last => {
  const source = `(* 📦 *) VAR Bits : ARRAY[0..${last}] OF BOOL; N : INT := ${last - 1}; Lamp : BOOL; END_VAR
LADDER
  ADD(IN1 := N, IN2 := 1, OUT => N);
  |Bits[N]| (Lamp);
END_LADDER`
  const wired = { inputs: [], outputs: [] }
  const run = await linked(emptyScene(), [{
    type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(source, wired)]),
    runs: [{ controller: null, source, periodSec: 0.01, wired }],
  }])
  await run.step(2, 1)
  expect(run.posted.some(m => m.type === 'plcFault')).toBe(false)
  await run.step(1, 2)
  expect(run.posted.filter(m => m.type === 'plcFault')).toEqual([{
    type: 'plcFault', message: expect.stringContaining('out of bounds'), line: 4, col: 4, offset: source.indexOf('Bits['),
  }])
  expect(await run.readRun(3)).toMatchObject({ end: 2, cutoff: 'fault' })
  expect(run.transfers).toBe(0)
  expect(run.legacy).toEqual([])
})

it('keeps the fault cause and source position when a browser machine PLC traps', async () => {
  const scene = accumulationScene('oip', 1, 1)
  const source = `PROGRAM Station
VAR_OUTPUT Count : DINT; END_VAR
VAR Mark : CHAR; Divisor : DINT; END_VAR
Count := Count / Divisor;
END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC
TASK T(INTERVAL := T#10ms, PRIORITY := 1);
PROGRAM A WITH T : Station;
END_RESOURCE END_CONFIGURATION`
  const commands: MainToWorker[] = [
    { type: 'setDrivenTags', tags: ['A.Count'] },
    { type: 'runProgram', runs: [
      { controller: null, source: '', instances: [], network: [] },
      { controller: '$machine/A', machinePlc: 'A', instances: ['A'], source },
    ] },
    { type: 'setPaused', paused: true },
  ]
  const plan = await prepareNativeWorld({ type: 'start', scene, hz: 60 }, commands, [
    { inputs: [], outputs: [], aliases: {} },
    { inputs: [], outputs: ['A.Count'], aliases: {} },
  ])
  expect(plan).toBeTruthy()
  const replies: Uint8Array[] = []
  const world = await openWorld(packet => replies.push(packet))
  const { send } = world
  send({ type: 'init', plan, commands })
  expect(readWorldPacket(replies[0]!).message).toMatchObject({ type: 'ready', plc: true })
  send({ type: 'step', steps: 3, seq: 1 })
  for (let i = 0; i <= 3 && !replies.some(b => readWorldPacket(b).message.type === 'stepped'); i++) world.pump()
  const messages = replies.map(bytes => readWorldPacket(bytes).message)
  expect(messages.find(m => m.type === 'stepped')).toMatchObject({ steps: 3 })
  const frame = messages.filter(m => m.type === 'frame').at(-1)
  expect(frame.plc.machinePlcs).toContainEqual(expect.objectContaining({
    state: 'faulted', fault: expect.stringMatching(/division by zero \(line 4, column \d+\)/),
  }))
  expect(frame.plc.outputs['A.Count']).toBe(0)
})

it('samples an intervening scan beside bare and qualified cells of a compact private array', async () => {
  const { packages, ...scene } = accumulationScene('oip', 1)
  const project: ProjectJSON = {
    version: PROJECT_VERSION, name: 'Private arrays', scene, packages, simHz: 100,
    stProgram: `PROGRAM Counter
VAR RETAIN Dormant : ARRAY[-3..9999] OF DINT; END_VAR
VAR Count : DINT; Parsed : INT; END_VAR
Count := Count + 1;
Parsed := STRING_TO_INT(LEFT('9876', LIMIT(0,2,4)));
END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC
TASK T(INTERVAL := T#2ms, PRIORITY := 1);
PROGRAM Main WITH T : Counter;
END_RESOURCE END_CONFIGURATION`,
    tests: [{
      duration: 0.1,
      actions: [
        { type: 'writePlcVars', at: 0, values: { 'Dormant[9999]': 5, 'Main.Dormant[-3]': 8 } },
        { type: 'setForces', at: 0.03, forces: { 'Main.Dormant[-3]': 27 } },
        { type: 'setForces', at: 0.06, forces: {} },
        { type: 'writePlcVars', at: 0.06, values: { 'Dormant[-3]': 9 } },
      ],
      checks: [
        { tag: 'Count', eventually: true, equals: 1 },
        { tag: 'Dormant[9999]', always: true, equals: 5 },
        { tag: 'Main.Dormant[9999].2', always: true, equals: true },
        { tag: 'Dormant[-3]', at: 0.02, equals: 8 },
        { tag: 'Dormant[-3]', at: 0.05, equals: 27 },
        { tag: 'Main.Dormant[-3]', at: 0.08, equals: 9 },
        { tag: 'Parsed', at: 0.08, equals: 98 },
      ],
    }],
  }
  const web = await openWebProject(new TextEncoder().encode(JSON.stringify(project)))
  const result = web.test(1)
  expect(result.ok).toBe(true)
  expect(result.checks[0]?.satisfiedAt).toBeCloseTo(0.012, 9)
  expect(web.test(1)).toEqual(result)
})
