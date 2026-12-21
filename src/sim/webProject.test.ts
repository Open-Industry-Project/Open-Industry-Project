import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { emptyProject, PROJECT_VERSION, serializeProject, validateProject, type ProjectJSON } from '../core/project/project'
import { projectToOipBytes } from '../core/project/projectArchive'
import { CargoSnapshots } from '../core/project/projectProbe'
import { TraceRecorder, type TestSpec } from '../core/project/projectTest'
import { accumulationScene } from './fixtures/oipConveyor'
import { flowTimeline, linkedFlowTrial, linkedProjectTrials } from './linkedTrials'
import { readWorldPacket } from './nativeWorldFrame'
import { readProjectData } from './projectData'
import { projectPhysics } from './projectPhysics'
import { runProjectTestWithEngine } from './projectTestRunner'
import { recordingHeader } from '../core/replayState'
import { openWebProject } from './webProject'

function conveyor(language: 'oip' | 'sdk'): ProjectJSON {
  const { packages, ...scene } = accumulationScene(language, 1)
  return {
    version: PROJECT_VERSION, name: 'Accumulation', scene, packages,
    stProgram: 'VAR_OUTPUT Release: BOOL; END_VAR Release := TRUE;',
    tests: [{
      name: 'starts enabled', duration: 1,
      checks: [{ at: 1, tag: 'Release', equals: true }, { at: 1, tag: 'Permit0', equals: true }],
    }],
  }
}

it('loads a flat project as a self-contained document and reports invalid bytes', async () => {
  const encode = (text: string) => new TextEncoder().encode(text)
  for (const language of ['oip', 'sdk'] as const) {
    const text = serializeProject(conveyor(language))
    const loaded = await readProjectData(encode(text))
    expect(loaded).toEqual(validateProject(JSON.parse(text)))
    expect(loaded).toMatchObject({ ok: true, project: { name: 'Accumulation', packages: [{ id: expect.any(String) }] } })
  }
  expect(await readProjectData(encode('{'))).toEqual({ ok: false, errors: ['Project file is not valid JSON'] })
  expect(await readProjectData(encode('[]'))).toEqual(validateProject([]))
})

it('opens authored bytes once, resets each test and starts the same machine in a fresh session', async () => {
  const project = conveyor('oip')
  const archive = await projectToOipBytes(project)
  const web = await openWebProject(archive)
  expect(web.summary).toMatchObject({ name: 'Accumulation', hz: 60, parts: 1, packages: 1, tests: 1 })
  expect(() => web.test(0)).toThrow(/starts at 1/)
  const baseline = web.test(1)
  expect(baseline).toMatchObject({ ok: true, steps: 60, name: 'starts enabled' })
  expect(web.test(1, { name: 'repeat' })).toEqual({ ...baseline, name: 'repeat' })
  expect(web.test(1)).toEqual(baseline)
  const snapshot = await openWebProject(new TextEncoder().encode(JSON.stringify(project)))
  expect(snapshot.test(1)).toEqual(baseline)

  const replies = new Map<string, ReturnType<typeof readWorldPacket>['message']>()
  const run = web.start(packet => {
    const { message } = readWorldPacket(packet)
    replies.set(message.type, message)
  }, { recordInputs: true, paused: true })
  expect(replies.get('ready')).toMatchObject({ compiled: true, plc: true })
  expect(() => web.test(1)).toThrow(/already running/)
  run.send({ type: 'step', seq: 1, steps: 60 })
  for (let i = 0; i < 61 && !replies.has('stepped'); i++) run.pump()
  expect(replies.get('stepped')).toMatchObject({ steps: 60 })
  run.send({ type: 'readRun', seq: 2 })
  expect(replies.get('runLog').log.checks).toEqual([baseline.final])
  run.send({ type: 'stop' })
})

it('runs an empty layout at its authored rate with and without a PLC', async () => {
  const project = { ...emptyProject('Controller only'), simHz: 100, stScanMs: 10 }
  const empty = await openWebProject(await projectToOipBytes(project))
  const idle = empty.instance()
  try {
    idle.step(100)
    expect(idle.inspect()).toMatchObject({ step: 100, hz: 100, scans: 0 })
  } finally { idle.dispose() }

  const web = await openWebProject(await projectToOipBytes({
    ...project,
    stProgram: 'VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1;',
    tests: [{ name: 'release count', duration: 1, checks: [{ at: 1, tag: 'Count', equals: 99 }] }],
  }))
  expect(web.summary).toMatchObject({ parts: 0, packages: 0, hz: 100 })
  const reference = web.test(1)
  expect(reference).toMatchObject({ ok: true, steps: 100, scans: 99 })
  const run = web.instance({ recordInputs: true })
  try {
    run.step(1)
    expect(run.inspect(['Count'])).toMatchObject({ scans: 0, tags: { Count: 0 } })
    run.step(99)
    expect(run.inspect(['Count'])).toMatchObject({ scans: 99, tags: { Count: 99 } })
    expect(run.recording().checks).toEqual([reference.final])
  } finally { run.dispose() }
})

it('replays signed REAL and LREAL zeros through Watch writes and forces', async () => {
  const web = await openWebProject(await projectToOipBytes({
    ...emptyProject('Signed zero'), simHz: 100, stScanMs: 10,
    stProgram: 'VAR_OUTPUT Reading : LREAL; Setting : REAL; END_VAR Setting := 42.0;',
  }))
  const run = web.instance({ recordInputs: true })
  const keys = ['Reading', 'Setting']
  try {
    run.step(2)
    run.input({ type: 'writePlcVars', values: { Reading: -0 } })
    run.input({ type: 'setForces', forces: { Setting: -0 } })
    run.step(98)
    const expected = run.inspect(keys)
    expect(expected.tags).toEqual({ Reading: -0, Setting: -0 })
    const log = run.recording()
    expect(log.inputs).toMatchObject([
      { step: 2, input: { values: { Reading: -0 } } },
      { step: 2, input: { forces: { Setting: -0 } } },
    ])
    const restored = web.replay(JSON.parse(new TextDecoder().decode(recordingHeader(log))))
    try { expect(restored.inspect(keys)).toEqual(expected) } finally { restored.dispose() }
  } finally { run.dispose() }
})

it('clips a shortened flow timeline to the last input phase without changing the saved events', () => {
  const project = { ...conveyor('oip'), simHz: 100 }
  const times = [0, 0.09, 0.095, 0.1, 0.2]
  const spec: TestSpec = {
    duration: 0.1, checks: [],
    inputs: times.map(at => ({ at, tag: 'Start', value: true })),
    uses: times.map(at => ({ at, part: 'button' })),
    actions: times.map(at => ({ at, type: 'forceTag', name: 'Release', value: true })),
    faults: times.map(at => ({ at, kind: 'actuatorDead', part: 'belt0', until: 1 })),
  }
  const clipped = flowTimeline(project, spec)
  for (const key of ['inputs', 'uses', 'actions', 'faults'] as const) {
    expect(clipped[key]?.map(e => e.at)).toEqual([0, 0.09])
    expect(spec[key]?.map(e => e.at)).toEqual(times)
  }
  expect(clipped.faults?.[1]?.until).toBe(1)
  expect(() => flowTimeline(project, { ...spec, faults: [
    { kind: 'actuatorDead', at: 0.031, until: 0.039, part: 'belt0' },
  ] })).toThrow(/ends before a simulated step/)
})

it('executes observable flow actions in Rust and surfaces invalid PLC writes', async () => {
  const project = { ...conveyor('oip'), simHz: 100 }
  const spec: TestSpec = {
    duration: 0.1, checks: [],
    actions: [
      { at: 0.09, type: 'forceTag', name: 'Release', value: false },
      { at: 0.095, type: 'writePlcVars', values: { Missing: true } },
    ],
    uses: [{ at: 0.095, part: 'later', link: 'button' }],
    faults: [{ at: 0.2, kind: 'actuatorDead', part: 'later' }],
  }
  const result = await linkedFlowTrial(project, spec, [0, 0.1])
  expect(result?.ok).toBe(true)
  expect(result?.cargo).toHaveLength(2)
  await expect(linkedFlowTrial(project, {
    ...spec, actions: [{ at: 0.09, type: 'writePlcVars', values: { Missing: true } }],
  })).rejects.toThrow(/Unknown PLC variable Missing/)
})

it('leaves only hand-device link tests to the script host', async () => {
  const project = conveyor('oip')
  const saved = project.tests![0]!
  const linkedUse = { ...saved, uses: [{ at: 0, part: 'belt0', link: 'button' }] }
  const run = await linkedProjectTrials(project, [linkedUse, saved])
  expect(run?.(linkedUse)).toBeUndefined()
  expect(run?.(saved)?.ok).toBe(true)
  expect(await linkedFlowTrial(project, { ...linkedUse, checks: [] })).toBeUndefined()
})

it('observes the same tag changes, fault intervals and moving cargo as the script host', async () => {
  const bytes = readFileSync('examples/plc/Jam-FBD.oip')
  const loaded = await readProjectData(bytes)
  if (!loaded.ok) throw Error(loaded.errors.join('\n'))
  const web = await openWebProject(bytes)
  const project = loaded.project
  const factory = (await projectPhysics())(project)
  for (const [i, spec] of project.tests!.entries()) {
    const tags = i === 0 ? ['Eye', 'Start', 'Blocked.ET', 'Missing'] : 'all'
    const windows = [{ from: 0, to: 16 }, { from: 2.45, to: 3.15 }, { from: 4.5, to: 5 }]
    const times = [3, 0, 0.02, 1.8, 3, 4.8, 8.3, 12.2, 23]
    const trace = new TraceRecorder(tags, windows)
    const cargo = new CargoSnapshots(times)
    const result = runProjectTestWithEngine(factory, project, spec, { trace, cargo })
    const sampled = web.test(i + 1, undefined, { trace: tags, windows, cargo: times })
    expect(sampled.ok).toBe(result.ok)
    expect(sampled.traces).toEqual(windows.map((_, k) => trace.result(k)))
    expect(sampled.cargo).toEqual(cargo.snapshots)
    expect(sampled.cargoMissed).toEqual(cargo.missed())
    expect(sampled.facts).toEqual(result.facts)
    const inputs = [...(spec.inputs ?? []), { at: spec.duration + 1, tag: 'Start', value: true }]
    const flow = await linkedFlowTrial(project, { ...spec, inputs, checks: [] })
    expect(flow?.facts).toEqual(result.facts)
    expect(flow?.factsOverflow).toBe(result.factsOverflow)
    if (spec.faults?.some(f => f.kind === 'jam')) expect(flow?.facts.some(f => f.kind === 'stalled')).toBe(true)
    expect(web.test(i + 1).final).toEqual(sampled.final)
  }
}, 30_000)

it('observes computed writes at a large array tip by bare or qualified name without listing the array', async () => {
  const project = conveyor('oip')
  project.stProgram = `PROGRAM Counter
    VAR Totals: ARRAY[0..9999] OF DINT; i : DINT := 9999; END_VAR
    Totals[i] := Totals[i] + 1;
    END_PROGRAM`
  project.tests = [{ name: 'counted', duration: 0.1, checks: [{ at: 0.1, tag: 'Totals[9999]', min: 1 }] }]
  const web = await openWebProject(await projectToOipBytes(project))
  const names = ['Counter.Totals[9999]', 'Totals[9999]']
  const sampled = web.test(1, undefined, { trace: names })
  expect(sampled.ok).toBe(true)
  const [qualified, bare] = sampled.traces![0]!
  expect(qualified?.tag).toBe(names[0])
  expect(bare).toEqual({ ...qualified, tag: names[1] })
  expect(bare?.changes.at(-1)?.v).toBe(sampled.scans)
  const factory = (await projectPhysics())(project)
  const trace = new TraceRecorder(names)
  expect(runProjectTestWithEngine(factory, project, project.tests[0]!, { trace }).ok).toBe(true)
  expect(trace.result()).toEqual(sampled.traces![0])
  const all = new TraceRecorder('all')
  expect(runProjectTestWithEngine(factory, project, project.tests[0]!, { trace: all }).ok).toBe(true)
  expect(all.result().some(t => t.tag.includes('Totals'))).toBe(false)
  expect(web.test(1, undefined, { trace: 'all' }).traces![0]!.some(t => t.tag.includes('Totals'))).toBe(false)
})

it('keeps a recent contact pending across pause and publishes it once on stop', async () => {
  const web = await openWebProject(readFileSync('examples/plc/Jam-FBD.oip'))
  const facts: { kind: string; t: number }[] = []
  let completed = 0
  const run = web.start(packet => {
    const { message } = readWorldPacket(packet)
    if (message.type === 'stepped') completed = message.seq
    if (message.flowFacts) facts.push(...message.flowFacts)
  }, { paused: true })
  const step = (steps: number) => {
    const seq = completed + 1
    run.send({ type: 'step', seq, steps })
    for (let i = 0; i <= steps && completed < seq; i++) run.pump()
    expect(completed).toBe(seq)
  }
  step(30)
  run.send({ type: 'forceTag', name: 'Start', value: true })
  step(6)
  run.send({ type: 'forceTag', name: 'Start', value: false })
  step(264) // At 5 s the first box has touched the floor within the last 250 ms.
  expect(facts.map(f => f.kind)).toEqual(['tipped'])
  run.send({ type: 'stop' })
  expect(facts.map(f => f.kind)).toEqual(['tipped', 'dropped'])
  expect(facts[1]).toMatchObject({ cargo: 1, part: 'infeed' })
  expect(facts[1]!.t).toBeGreaterThan(4.75)
  expect(facts[1]!.t).toBeLessThan(5)
})

it('reports damaged archives and refuses part callbacks before a standalone run', async () => {
  await expect(openWebProject(new Uint8Array([80, 75]))).rejects.toThrow(/invalid .oip archive/)
  await expect(openWebProject(await projectToOipBytes(conveyor('sdk')))).rejects.toThrow(/sandbox/)
  expect(await linkedFlowTrial(conveyor('sdk'), { duration: 1, checks: [] })).toBeUndefined()
})

it('shares a linked plan across tests, independent fixed steps and restored input branches', async () => {
  const web = await openWebProject(readFileSync('examples/plc/Jam-FBD.oip'))
  const baseline = web.test(1)
  const a = web.instance()
  const b = web.instance()
  expect(() => web.start(() => {})).toThrow(/Dispose/)
  expect(() => a.step(0.5)).toThrow(/step count/)
  expect(() => a.input({ type: 'fieldInput', name: 'Unknown', value: true })).toThrow(/unknown PLC input/)
  a.step(30)
  a.input({ type: 'fieldInput', name: 'Start', value: true })
  const saved = a.checkpoint()
  expect(saved).toMatchObject({ method: 'replay', step: 30 })
  a.step(6)
  a.input({ type: 'fieldInput', name: 'Start', value: false })
  a.step(684)
  const expected = a.inspect(['Start', 'BeltRun', 'Unknown'])
  expect(expected).toMatchObject({
    step: baseline.steps, hz: baseline.hz, scans: baseline.scans,
    tags: { Start: false, BeltRun: true }, worldHash: baseline.final.world, plcHash: baseline.final.plc,
  })
  expect(expected.tags).not.toHaveProperty('Unknown')
  expect(b.inspect()).toMatchObject({ step: 0, scans: 0 })
  expect(b.metrics()).toMatchObject({ step: 0, scans: 0, physicsMs: 0, plcMs: 0 })
  expect(a.metrics()).toMatchObject({ step: expected.step, scans: expected.scans })
  expect(a.inspect(['Start', 'BeltRun', 'Unknown'])).toEqual(expected)
  expect(web.test(1)).toEqual(baseline)
  a.dispose()
  a.dispose()
  expect(() => a.inspect()).toThrow(/disposed/)
  expect(() => a.motion()).toThrow(/disposed/)
  expect(() => a.step(1)).toThrow(/disposed/)
  const restored = saved.restore()
  expect(restored.inspect(['Start']).tags).toEqual({ Start: true })
  restored.step(6)
  restored.input({ type: 'fieldInput', name: 'Start', value: false })
  restored.step(684)
  expect(restored.inspect(['Start', 'BeltRun'])).toEqual(expected)
  const other = saved.restore()
  other.input({ type: 'fieldInput', name: 'Start', value: false })
  other.step(690)
  expect(other.inspect().plcHash).not.toBe(expected.plcHash)
  saved.dispose()
  expect(() => saved.restore()).toThrow(/disposed/)
  for (const run of [b, restored, other]) run.dispose()
  const live = web.start(() => {}, { paused: true })
  live.send({ type: 'stop' })
})

it('returns owned binary pose rows from a contact world', async () => {
  const web = await openWebProject(readFileSync('examples/plc/Gantry-SFC.oip'))
  const run = web.instance()
  run.step(150)
  const { ids, poses } = run.motion()
  const metrics = run.metrics()
  expect(metrics.products).toBe(ids.length)
  expect(metrics.solver).toHaveLength(9)
  expect(metrics.physicsMs).toBeGreaterThanOrEqual(0)
  expect(ids.length).toBeGreaterThan(0)
  expect(poses.length).toBe(7 * ids.length)
  expect(poses.every(Number.isFinite)).toBe(true)
  const saved = run.checkpoint()
  const branch = saved.restore()
  expect(branch.motion()).toEqual({ ids, poses })
  ids.fill(0)
  poses.fill(NaN)
  expect(run.motion().poses.every(Number.isFinite)).toBe(true)
  run.step(60)
  branch.step(60)
  expect(branch.motion()).toEqual(run.motion())
  expect(branch.inspect()).toEqual(run.inspect())
  for (const handle of [run, branch, saved]) handle.dispose()
})
