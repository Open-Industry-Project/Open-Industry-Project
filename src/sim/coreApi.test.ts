import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { emptyProject } from '../core/project/project'
import type { PackageManifest } from './buildPackage'
import { createCore, type CoreApi, type CoreRequest, type CoreResult } from './coreApi'
import { accumulationScene } from './fixtures/oipConveyor'
import { editController, oip } from './fixtures/oipSorter'

let api: CoreApi
beforeEach(async () => { api = await createCore() })
afterEach(async () => { await api.dispose() })

async function ask<Q extends CoreRequest>(q: Q): Promise<CoreResult<Q['op']>> {
  const reply = await api.request(q)
  if (!reply.ok) throw Error(JSON.stringify(reply.error))
  expect(reply.elapsedMs).toBeGreaterThanOrEqual(0)
  return reply.value
}

const source = 'PROGRAM Main VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1; END_PROGRAM'
const project = { ...emptyProject(), stProgram: source }

it('rejects unknown commands, fields and bad inputs before changing any state', async () => {
  const info = await ask({ op: 'capabilities' })
  expect(info.schema.oneOf).toHaveLength(info.operations.length)
  expect(info.operations).toContain('sweep')
  expect(info.maxJobs).toBe(1)
  const { session } = await ask({ op: 'open', project })
  const { run } = await ask({ op: 'start', session })
  for (const [data, path] of [
    [null, '$.op'],
    [{ op: '__proto__' }, '$.op'],
    [{ op: 'step', session, run, steps: 1.2 }, '$.steps'],
    [{ op: 'step', session, run, steps: 5, speed: 1 }, '$.speed'],
    [{ op: 'input', session, run, input: { type: 'runProgram' } }, '$.input.type'],
    [{ op: 'input', session, run, input: { type: 'setTags', tags: { x: Infinity } } }, '$.input.tags.x'],
    [{ op: 'input', session, run, input: { type: 'setDrivenTags', tags: ['X', ''] } }, '$.input.tags[1]'],
    [{ op: 'input', session, run, input: { type: 'rebindProgram', wired: { inputs: [] } } }, '$.input.wired.outputs'],
    [{ op: 'input', session, run, input: { type: 'rebindProgram', wired: { inputs: [''], outputs: [] } } }, '$.input.wired.inputs[0]'],
    [{ op: 'edit', session, draft: 'd', edits: [{ op: 'update', id: 'a', position: [0, 1] }] }, '$.edits[0].position'],
  ]) expect(await api.dispatch(data)).toMatchObject({ ok: false, error: { code: 'invalid_request', path } })
  expect(await ask({ op: 'inspect', session, runs: [run] })).toMatchObject([{ step: 0 }])
  await ask({ op: 'release', session, handle: run })
  expect(await api.request({ op: 'step', session, run, steps: 1 })).toMatchObject({ ok: false, error: { code: 'unknown_handle', handle: run } })
  await ask({ op: 'close', session })
  expect(await api.request({ op: 'stats', session })).toMatchObject({ ok: false, error: { code: 'unknown_handle' } })
})

it.each(['default', 'general'] as const)('pins independent program revisions and keeps %s runs alive on release', async mode => {
  const options = mode === 'general' ? { backend: mode } : {}
  const { session, revision } = await ask({ op: 'open', project })
  const { draft } = await ask({ op: 'begin', session, revision })
  const other = await ask({ op: 'begin', session, revision })
  const bad = await api.request({ op: 'edit', session, draft, edits: [
    { op: 'settings', name: 'Unexpected' }, { op: 'remove', ids: ['absent'] },
  ] })
  expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_edit', index: 1 } })
  expect((await ask({ op: 'project', session, draft })).name).toBe(project.name)
  async function startCurrent() {
    if (mode === 'default') return ask({ op: 'start', session })
    const { plan } = await ask({ op: 'plan', session, ...options })
    const run = await ask({ op: 'start', session, plan })
    await ask({ op: 'release', session, handle: plan })
    return run
  }
  const original = await startCurrent()
  expect(original.backend).toBe(mode === 'default' ? 'linked' : 'general')
  await ask({ op: 'edit', session, draft, edits: [{ op: 'program', source: source.replace('+ 1', '+ 2') }] })
  const { plan } = await ask({ op: 'plan', session, draft, ...options })
  await ask({ op: 'edit', session, draft, edits: [{ op: 'program', source: source.replace('+ 1', '+ 3') }] })
  const preview = await ask({ op: 'start', session, plan })
  await ask({ op: 'release', session, handle: plan })
  await ask({ op: 'commit', session, draft })
  expect(await api.request({ op: 'commit', session, draft: other.draft })).toMatchObject({ ok: false, error: { code: 'revision_conflict' } })
  await ask({ op: 'rollback', session, draft: other.draft })
  const current = await startCurrent()
  const runs = [original.run, preview.run, current.run]
  await Promise.all(runs.map(run => ask({ op: 'step', session, run, steps: 40 })))
  const states = await ask({ op: 'inspect', session, runs, tags: ['Count'] })
  expect(states.map(s => s.tags.Count)).toEqual([65, 130, 195])
  const cache = mode === 'default' ? { linkedBuilds: 3, layoutBuilds: 0 } : { layoutBuilds: 1, layoutHits: 2 }
  expect(await ask({ op: 'stats', session })).toMatchObject({ ...cache, revision: 1, plans: 0 })
})

it('runs an assertion before publishing, then restores and replays the proposed program', async () => {
  const { session } = await ask({ op: 'open' })
  const { draft } = await ask({ op: 'begin', session })
  await ask({ op: 'edit', session, draft, edits: [{ op: 'program', source }] })
  const test = await ask({ op: 'test', session, draft, trace: ['Count'], specs: [
    { duration: 0.2, checks: [{ at: 0.2, tag: 'Count', min: 500 }] },
  ] })
  expect(test.passed).toBe(false)
  expect(test.results[0]).toMatchObject({ result: { checks: [{ ok: false, failedAt: expect.any(Number) }] },
    trace: [{ tag: 'Count' }], timing: { setupMs: expect.any(Number) } })
  const { run } = await ask({ op: 'start', session, draft })
  await ask({ op: 'rollback', session, draft })
  const prior = await ask({ op: 'step', session, run, steps: 40, tags: ['Count'] })
  const { checkpoint } = await ask({ op: 'checkpoint', session, run })
  const log = await ask({ op: 'recording', session, run })
  await ask({ op: 'input', session, run, input: { type: 'forceTag', name: 'Count', value: 999 } })
  await ask({ op: 'step', session, run, steps: 2 })
  const restored = await ask({ op: 'restore', session, checkpoint })
  const replayed = await ask({ op: 'replay', session, log })
  const records = await ask({ op: 'inspect', session, runs: [restored.run, replayed.run], tags: ['Count'] })
  for (const record of records) expect(record).toMatchObject(prior)
  expect((await ask({ op: 'project', session })).stProgram).toBeUndefined()
  log.finalWorld++
  expect(await api.request({ op: 'replay', session, log })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/diverg/i) } })
  expect(await ask({ op: 'stats', session })).toMatchObject({ runs: 3 })
})

it('tries a program fix from a checkpoint on both hosts, and says why an edit is declined', async () => {
  const fix = source.replace('Count + 1', 'Count + 5')
  for (const backend of ['general', 'linked'] as const) {
    const { session } = await ask({ op: 'open', project })
    const { plan } = await ask({ op: 'plan', session, backend })
    const { run } = await ask({ op: 'start', session, plan })
    const { Count: before } = (await ask({ op: 'step', session, run, steps: 40, tags: ['Count'] })).tags
    const { checkpoint } = await ask({ op: 'checkpoint', session, run })
    const count = async (id: string) => Number((await ask({ op: 'step', session, run: id, steps: 30, tags: ['Count'] })).tags.Count) - Number(before)
    const plain = await count(run)
    const branch = await ask({ op: 'restore', session, checkpoint })
    await ask({ op: 'input', session, run: branch.run, input: { type: 'applyProgram', source: fix } })
    expect(plain).toBeGreaterThan(5)
    // The counter keeps its value. The scan that was due at the edit still adds one, and every later one adds five.
    expect(await count(branch.run)).toBe(5 * plain - 4)
    for (const [text, message] of [
      [source.replace('Count + 1', 'Missing + 1'), /^program:1:\d+: /],
      [source.replace('Count : DINT;', 'Count : DINT; Other : BOOL;'), /I\/O, tasks or existing variables/],
    ] as const) {
      const refused = await api.request({ op: 'input', session, run: branch.run, input: { type: 'applyProgram', source: text } })
      expect(refused).toMatchObject({ ok: false, error: { code: 'invalid_edit', message: expect.stringMatching(message) } })
    }
    expect(await count(branch.run)).toBe(10 * plain - 4)
    // The edit is part of the branch's recording. A replay needs no project to bind it.
    const log = await ask({ op: 'recording', session, run: branch.run })
    await ask({ op: 'replay', session, log })
  }
})

it('adds a timer and a flag to a running linked program, and replays the run', async () => {
  // The first timer is partway through its 300 ms when the edit arrives.
  const program = 'PROGRAM Main VAR_OUTPUT Count : DINT; Done : BOOL; END_VAR VAR Wait : TON; END_VAR ' +
    'Count := Count + 1; Wait(IN := TRUE, PT := T#300ms); Done := Wait.Q; END_PROGRAM'
  const fix = program.replace('VAR Wait', 'VAR Latched : BOOL; Extra : TON; Wait')
    .replace('Done := Wait.Q', 'Extra(IN := TRUE, PT := T#100ms); IF Extra.Q THEN Latched := TRUE; END_IF; Done := Wait.Q')
  const { session } = await ask({ op: 'open', project: { ...emptyProject(), stProgram: program } })
  const { plan } = await ask({ op: 'plan', session, backend: 'linked' })
  const { run } = await ask({ op: 'start', session, plan })
  const tags = ['Count', 'Done', 'Wait.ET', 'Latched', 'Extra.ET']
  const half = await ask({ op: 'step', session, run, steps: 10, tags })
  expect(half.tags.Done).toBe(false)
  expect(Number(half.tags['Wait.ET'])).toBeGreaterThan(100)
  const { checkpoint } = await ask({ op: 'checkpoint', session, run })
  const branch = await ask({ op: 'restore', session, checkpoint })
  await ask({ op: 'input', session, run: branch.run, input: { type: 'applyProgram', source: fix } })
  const [edited] = await ask({ op: 'inspect', session, runs: [branch.run], tags })
  expect(edited!.tags).toMatchObject({ Latched: false, 'Extra.ET': 0 })
  for (let at = 0; at < 6; at++) {
    const plain = await ask({ op: 'step', session, run, steps: 10, tags })
    const fixed = await ask({ op: 'step', session, run: branch.run, steps: 10, tags })
    for (const tag of ['Count', 'Done', 'Wait.ET']) expect(fixed.tags[tag], tag).toBe(plain.tags[tag])
  }
  expect((await ask({ op: 'inspect', session, runs: [branch.run], tags }))[0]!.tags).toMatchObject({ Done: true, Latched: true })
  const log = await ask({ op: 'recording', session, run: branch.run })
  await ask({ op: 'replay', session, log })
  const refused = await api.request({ op: 'input', session, run: branch.run, input: { type: 'applyProgram', source: program } })
  expect(refused).toMatchObject({ ok: false, error: { code: 'invalid_edit' } })
})

it('goes back to an earlier step of a linked run, also after the run has failed', async () => {
  const failing = 'PROGRAM Main VAR_OUTPUT Count : DINT; END_VAR VAR Last : DINT := 100; Q : DINT; END_VAR ' +
    'Count := Count + 1; Q := 10 / (Last - Count); END_PROGRAM'
  const { session } = await ask({ op: 'open', project: { ...emptyProject(), stProgram: failing } })
  const { plan } = await ask({ op: 'plan', session, backend: 'linked' })
  const { run } = await ask({ op: 'start', session, plan })
  const early = await ask({ op: 'step', session, run, steps: 30, tags: ['Count'] })
  await ask({ op: 'input', session, run, input: { type: 'writePlcVars', values: { Last: 400 } } })
  const failed = await api.request({ op: 'step', session, run, steps: 1000 })
  expect(failed).toMatchObject({ ok: false, error: { message: expect.stringMatching(/^step \d+: .*division by zero/) } })

  // The state precedes the write that was made at this step.
  const before = await ask({ op: 'restore', session, run, step: 30 })
  expect(await ask({ op: 'inspect', session, runs: [before.run], tags: ['Count'] })).toMatchObject([early])
  const later = await ask({ op: 'restore', session, run, step: 150 })
  await ask({ op: 'input', session, run: later.run, input: { type: 'applyProgram', source: failing.replace('10 / (Last - Count)', '0') } })
  const { step } = await ask({ op: 'step', session, run: later.run, steps: 1000 })
  expect(step).toBe(1150)
  const log = await ask({ op: 'recording', session, run: later.run })
  await ask({ op: 'replay', session, log })

  const general = await ask({ op: 'start', session, plan: (await ask({ op: 'plan', session, backend: 'general' })).plan })
  const { checkpoint } = await ask({ op: 'checkpoint', session, run: later.run })
  for (const [args, message] of [
    [{ run, step: 5000 }, /the last one this run completed/],
    [{ run: general.run, step: 0 }, /requires a linked plan/],
    [{ run }, /\$\.step/], [{}, /\$\.run/], [{ checkpoint, step: 2 }, /\$\.checkpoint/],
  ] as const) {
    const refused = await api.request({ op: 'restore', session, ...args })
    expect(refused).toMatchObject({ ok: false, error: { message: expect.stringMatching(message) } })
  }
})

it('reuses a layout for test changes, and invalidates it for equipment edits', async () => {
  const { packages, ...scene } = accumulationScene('oip', 1)
  const { session } = await ask({ op: 'open', project: { ...emptyProject(), scene, packages } })
  await ask({ op: 'plan', backend: 'general', session })
  const { draft } = await ask({ op: 'begin', session })
  const spec = { duration: 0.2, checks: [{ tag: 'Running0', eventually: true, equals: true }] }
  await ask({ op: 'edit', session, draft, edits: [{ op: 'tests', tests: [spec] }] })
  await ask({ op: 'plan', backend: 'general', session, draft })
  await ask({ op: 'edit', session, draft, edits: [{ op: 'update', id: 'belt0', position: [2, 1, 0] }] })
  await ask({ op: 'plan', backend: 'general', session, draft })
  expect(await ask({ op: 'stats', session })).toMatchObject({ layoutBuilds: 2, layoutHits: 1 })
  const result = await ask({ op: 'sweep', session, draft, test: spec, variants: [
    { name: 'control' }, { name: 'bad', params: { belt0: { typo: 1 } } }, { name: 'repeat' },
  ] })
  expect(result.passed).toBe(false)
  expect(result.results[1]).toMatchObject({ error: expect.stringContaining('typo') })
  expect(result.results[2]).toEqual({ ...result.results[0], name: 'repeat' })
  expect(result.results[0]).toMatchObject({ ok: true, steps: 12 })
  const archive = await ask({ op: 'save', session, draft, format: 'oip' })
  if (typeof archive === 'string') throw Error('Expected .oip archive')
  const loaded = await api.openFiles(archive)
  if (!loaded.ok) throw Error(loaded.error.message)
  const other = await ask({ op: 'project', session: loaded.value.session })
  expect(other.scene.parts[0]?.position).toEqual([2, 1, 0])
  expect(other.tests).toHaveLength(1)
  expect((await ask({ op: 'project', session })).tests).toBeUndefined()
})

it('binds a linked Rust plan once and branches it through the same handles', async () => {
  const opened = await api.openFiles(readFileSync('examples/plc/Jam-FBD.oip'))
  if (!opened.ok) throw Error(opened.error.message)
  const { session } = opened.value
  const { plan } = await ask({ op: 'plan', backend: 'linked', session })
  const { run } = await ask({ op: 'start', plan, session })
  await ask({ op: 'input', session, run, input: { type: 'fieldInput', name: 'Start', value: true } })
  const before = await ask({ op: 'step', session, run, steps: 35 })
  const suite = await ask({ op: 'test', session, trace: ['Start'], cargo: [3, 25] })
  expect(suite.results[0]).toMatchObject({
    ok: true,
    trace: [{ tag: 'Start', start: false, changes: [{ v: true }, { v: false }] }],
    cargo: [{ at: 3, t: 3, bodies: expect.arrayContaining([expect.objectContaining({ touching: ['belt'] })]) }],
    cargoMissed: [25],
  })
  expect(await ask({ op: 'stats', session })).toMatchObject({ linkedBuilds: 1, linkedHits: 1 })
  expect((await ask({ op: 'inspect', session, runs: [run] }))[0]).toMatchObject(before)
  const { checkpoint } = await ask({ op: 'checkpoint', session, run })
  const branch = await ask({ op: 'restore', session, checkpoint })
  expect((await ask({ op: 'inspect', session, runs: [branch.run] }))[0]).toMatchObject(before)
  const motion = await ask({ op: 'motion', session, run })
  expect(motion.poses).toBeInstanceOf(Float32Array)
  expect(motion.poses.length).toBe(7 * motion.ids.length)
})

it('keeps the empty 100 Hz controller clock and replay identical across the two hosts', async () => {
  const { session } = await ask({ op: 'open', project: { ...project, simHz: 100, stScanMs: 10 } })
  async function trial(backend: 'general' | 'linked') {
    const { plan } = await ask({ op: 'plan', session, backend })
    const { run } = await ask({ op: 'start', session, plan })
    const first = await ask({ op: 'step', session, run, steps: 100, tags: ['Count'] })
    const next = await ask({ op: 'step', session, run, steps: 100, tags: ['Count'] })
    const log = await ask({ op: 'recording', session, run })
    const replay = await ask({ op: 'replay', session, log })
    expect((await ask({ op: 'inspect', session, runs: [replay.run], tags: ['Count'] }))[0]).toMatchObject(next)
    return { first, next, checks: log.checks }
  }
  const linked = await trial('linked')
  expect(linked.first).toMatchObject({ scans: 99, tags: { Count: 99 } })
  expect(linked.next).toMatchObject({ scans: 199, tags: { Count: 199 } })
  expect(linked).toEqual(await trial('general'))
})

it('matches the script host on seeded feeds, sampled cargo shapes and replay', async () => {
  const opened = await api.openFiles(readFileSync('examples/plc/Jam-FBD.oip'))
  if (!opened.ok) throw Error(opened.error.message)
  const { session } = opened.value
  const { draft } = await ask({ op: 'begin', session })
  await ask({ op: 'edit', session, draft, edits: [{ op: 'update', id: 'infeed', params: {
    fixedRate: false, randomSize: true, randomColors: true, boxColors: '#ff0000,#00ff00',
    mixAttribute: 'lot,label', mixValues: '003|OK,004|NG', turnSpread: 15,
  } }] })
  const linked = await ask({ op: 'start', session, draft })
  expect(linked.backend).toBe('linked')
  const { plan } = await ask({ op: 'plan', session, draft, backend: 'general' })
  const general = await ask({ op: 'start', session, plan })
  async function sample(run: string) {
    await ask({ op: 'input', session, run, input: { type: 'forceTag', name: 'Start', value: true } })
    const state = await ask({ op: 'step', session, run, steps: 360 })
    const { count, shapes, shapeRefs, colors, halfExtents, positions, quats } = await ask({ op: 'frame', session, run })
    const { checks } = await ask({ op: 'recording', session, run })
    return { state, checks, count, shapes, shapeRefs, colors, halfExtents, positions, quats }
  }
  const actual = await sample(linked.run)
  expect(actual.count).toBe(3)
  expect(new Set(actual.shapes).size).toBe(actual.count)
  expect(actual).toEqual(await sample(general.run))
  const log = await ask({ op: 'recording', session, run: linked.run })
  const replay = await ask({ op: 'replay', session, log })
  expect((await ask({ op: 'frame', session, run: replay.run })).shapeRefs).toEqual(actual.shapeRefs)
})

it('selects Rust for an OIP project and replays its own frozen revision with full frames', async () => {
  const opened = await api.openFiles(readFileSync('examples/plc/Jam-FBD.oip'))
  if (!opened.ok) throw Error(opened.error.message)
  const { session } = opened.value
  const { run, backend } = await ask({ op: 'start', session })
  expect(backend).toBe('linked')
  const start = (value: boolean) => ask({ op: 'input', session, run, input: { type: 'fieldInput', name: 'Start', value } })
  await start(true)
  await ask({ op: 'step', session, run, steps: 35 })
  await start(false)
  await ask({ op: 'input', session, run, input: { type: 'setScanPeriod', periodSec: 0.01 } })
  const end = await ask({ op: 'step', session, run, steps: 145, tags: ['Start', 'BeltRun'] })
  const frame = await ask({ op: 'frame', session, run })
  expect(frame.simTime).toBe(180 / end.hz)
  expect(frame.count).toBeGreaterThan(0)
  expect(frame.positions.length).toBe(3 * frame.count)
  const { checkpoint } = await ask({ op: 'checkpoint', session, run })
  const branch = await ask({ op: 'restore', session, checkpoint })
  const log = await ask({ op: 'recording', session, run: branch.run })
  if (!('backend' in log)) throw Error('Expected a linked recording')
  expect(log.checks.length).toBe(Math.floor(180 / end.hz))
  expect(log.inputs.map(row => row.step)).toEqual([0, 35, 35])
  expect(log).toEqual(await ask({ op: 'recording', session, run }))
  const other = await ask({ op: 'open' })
  await ask({ op: 'close', session })
  const replay = (data: typeof log) => api.request({ op: 'replay', session: other.session, log: data })
  const recorded = await ask({ op: 'replay', session: other.session, log: JSON.parse(JSON.stringify(log)) })
  const record = { session: other.session, run: recorded.run }
  const snapshot = await ask({ op: 'frame', ...record })
  expect(snapshot).toEqual(frame)
  snapshot.positions.fill(-100)
  expect(await ask({ op: 'frame', ...record })).toEqual(frame)
  const inspected = await ask({ op: 'inspect', session: other.session, runs: [recorded.run], tags: ['Start', 'BeltRun'] })
  expect(inspected[0]).toMatchObject(end)
  expect(await replay({ ...log, finalPlc: (log.finalPlc ?? 0) ^ 1 })).toMatchObject({ ok: false,
    error: { message: expect.stringMatching(/diverged.*PLC/) } })
  const changed = structuredClone(log)
  changed.checks[0]!.world ^= 1
  expect(await replay(changed)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/diverged/) } })
  expect(await replay({ ...log, checks: log.checks.slice(1) })).toMatchObject({ ok: false })
  expect(await replay({ ...log, inputs: log.inputs.slice().reverse() })).toMatchObject({ ok: false })
  const invalid = { ...log, inputs: [{ step: 0, input: { type: 'start' } }] }
  expect(await api.dispatch({ op: 'replay', session: other.session, log: invalid })).toMatchObject({
    ok: false, error: { code: 'invalid_request', path: '$.log.inputs[0].input.type' },
  })
  expect(await ask({ op: 'stats', session: other.session })).toMatchObject({ runs: 1 })
})

const zones = 16
const sorterManifest: PackageManifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))
const reload = (behavior: string, id = sorterManifest.id) => ({ type: 'reloadPackage' as const, pkg: { id, behavior } })

it.each(['linked', 'general'] as const)('replays external array ownership on the %s backend', async backend => {
  const behavior = `oip Probe {
    input eyes: [bool; 10000] = "Eye";
    output present: bool = "Connected";
    output sensed: bool = "Active";
    write present = driven(eyes)[9999];
    write sensed = eyes[9999];
  }`
  const compiled = await ask({ op: 'compilePart', manifest: sorterManifest, behavior })
  if (!compiled.package) throw Error(JSON.stringify(compiled.diagnostics))
  const base = emptyProject('Remote I/O')
  const { session } = await ask({ op: 'open', project: {
    ...base, simHz: 100, packages: [compiled.package],
    scene: { ...base.scene, parts: [
      { type: 'part', id: 'cell', packageId: compiled.package.id, params: {}, position: [0, 1, 0], rotationY: 0 },
    ] },
  } })
  const { plan } = await ask({ op: 'plan', session, backend })
  const { run } = await ask({ op: 'start', session, plan })
  const step = async (id: string, steps = 1) => (await ask({
    op: 'step', session, run: id, steps, tags: ['Connected', 'Active'],
  })).tags
  for (const input of [
    { type: 'rebindProgram', wired: { inputs: [], outputs: [] } },
    { type: 'setScanPeriod', periodSec: 0.01 },
  ] as const) {
    expect(await api.dispatch({ op: 'input', session, run, input })).toMatchObject({ ok: false })
  }
  await ask({ op: 'input', session, run, input: { type: 'setDrivenTags', tags: ['Eye[9999]'] } })
  await ask({ op: 'input', session, run, input: { type: 'setTags', tags: { 'Eye[9999]': false } } })
  expect(await step(run, 100)).toEqual({ Connected: true, Active: false })
  await ask({ op: 'input', session, run, input: { type: 'setTags', tags: { 'Eye[9999]': true } } })
  const log = await ask({ op: 'recording', session, run })
  const { checkpoint } = await ask({ op: 'checkpoint', session, run })
  const branch = await ask({ op: 'restore', session, checkpoint })
  const replay = await ask({ op: 'replay', session, log })
  for (const id of [run, branch.run, replay.run]) {
    expect(await step(id)).toEqual({ Connected: true, Active: true })
    await ask({ op: 'input', session, run: id, input: { type: 'setTags', tags: {} } })
    expect(await step(id)).toEqual({ Connected: true, Active: false })
    await ask({ op: 'input', session, run: id, input: { type: 'setTags', tags: { 'Eye[9999]': true } } })
    await ask({ op: 'input', session, run: id, input: { type: 'setDrivenTags', tags: [] } })
    expect(await step(id)).toEqual({ Connected: false, Active: false })
    await ask({ op: 'input', session, run: id, input: { type: 'setDrivenTags', tags: ['Eye[9999]'] } })
    expect(await step(id)).toEqual({ Connected: true, Active: true })
  }
})

it.each(['linked', 'general'] as const)('reselects array ports and restores the scan period on %s', async backend => {
  const compiled = await ask({ op: 'compilePart', manifest: sorterManifest, behavior: `oip Probe {
    input command: bool = "Drive[9999]";
    output active: bool = "Active";
    write active = driven(command) && command;
  }` })
  if (!compiled.package) throw Error(JSON.stringify(compiled.diagnostics))
  const base = emptyProject('Live ports')
  const { session } = await ask({ op: 'open', project: {
    ...base, simHz: 100, stScanMs: 10, packages: [compiled.package],
    stProgram: 'VAR Drive: ARRAY[0..9999] OF BOOL; END_VAR VAR_OUTPUT Scans:DINT; END_VAR Scans := Scans+1; Drive[9999] := TRUE;',
    scene: { ...base.scene, parts: [
      { type: 'part', id: 'cell', packageId: compiled.package.id, params: {}, position: [0, 1, 0], rotationY: 0 },
    ] },
  } })
  const { plan } = await ask({ op: 'plan', session, backend })
  const { run } = await ask({ op: 'start', session, plan })
  const step = (run: string, steps: number) => ask({ op: 'step', session, run, steps, tags: ['Active', 'Scans'] })
  const select = async (run: string, name: string) => {
    await ask({ op: 'input', session, run, input: { type: 'rebindProgram', wired: { inputs: [], outputs: [name] } } })
    await ask({ op: 'input', session, run, input: { type: 'setDrivenTags', tags: ['Scans', name] } })
  }
  expect(await step(run, 5)).toMatchObject({ scans: 4, tags: { Active: true, Scans: 4 } })
  const inspect = () => ask({ op: 'inspect', session, runs: [run], tags: ['Active', 'Scans'] })
  const before = await inspect()
  expect(await api.request({ op: 'input', session, run,
    input: { type: 'rebindProgram', controller: 'Missing', wired: { inputs: [], outputs: [] } },
  })).toMatchObject({ ok: false })
  expect(await inspect()).toEqual(before)
  await select(run, 'Drive[3]')
  expect(await step(run, 95)).toMatchObject({ scans: 99, tags: { Active: false, Scans: 99 } })
  await ask({ op: 'input', session, run, input: { type: 'setScanPeriod', periodSec: 0.02 } })
  const { checkpoint } = await ask({ op: 'checkpoint', session, run })
  const restored = await ask({ op: 'restore', session, checkpoint })
  const replay = await ask({ op: 'replay', session, log: await ask({ op: 'recording', session, run }) })
  for (const id of [run, restored.run, replay.run]) {
    await select(id, 'Drive[9999]')
    expect(await step(id, 5)).toMatchObject({ scans: 102, tags: { Active: true, Scans: 102 } })
  }
})

async function startSorter(backend: 'linked' | 'general' = 'linked') {
  const compiled = await ask({ op: 'compilePart', manifest: sorterManifest, behavior: oip(zones, 0) })
  if (!compiled.package) throw Error(JSON.stringify(compiled.diagnostics))
  const base = emptyProject('Sorter')
  const { session } = await ask({ op: 'open', project: {
    ...base, simHz: 100, stScanMs: 10, stProgram: editController(zones), packages: [compiled.package],
    scene: { ...base.scene, parts: [
      { type: 'part', id: 'sorter', packageId: compiled.package.id, params: {}, position: [0, 1, 0], rotationY: 0 },
    ] },
  } })
  const { plan } = await ask({ op: 'plan', session, backend })
  const { run } = await ask({ op: 'start', session, plan })
  await ask({ op: 'step', session, run, steps: 3 })
  return { session, plan, run }
}

async function checkSorterScan(session: string, run: string, offset: number) {
  const state = await ask({ op: 'step', session, run, steps: 1 })
  expect(state).toMatchObject({ step: 4, scans: 3 })
  const frame = await ask({ op: 'frame', session, run })
  expect(frame.tags?.sorter).toEqual(Object.fromEntries(Array.from({ length: zones },
    (_, i) => ['Divert[' + i + ']', i === zones - 1 || i === offset])))
  return state
}

it('keeps linked sorter edits local to the run and its recorded checkpoint prefix', async () => {
  const { session, plan, run } = await startSorter()
  const sibling = await ask({ op: 'start', session, plan })
  await ask({ op: 'step', session, run: sibling.run, steps: 3 })
  const before = await ask({ op: 'checkpoint', session, run })
  const input = reload(oip(zones, 5))
  await ask({ op: 'input', session, run, input })
  const after = await ask({ op: 'checkpoint', session, run })
  const pending = await ask({ op: 'recording', session, run })
  expect(pending.end).toBe(3)
  expect(pending.inputs).toEqual([{ step: 3, input }])

  const edited = await checkSorterScan(session, run, 5)
  const original = await checkSorterScan(session, sibling.run, 0)
  const oldBranch = await ask({ op: 'restore', session, checkpoint: before.checkpoint })
  const newBranch = await ask({ op: 'restore', session, checkpoint: after.checkpoint })
  expect(await checkSorterScan(session, oldBranch.run, 0)).toEqual(original)
  expect(await checkSorterScan(session, newBranch.run, 5)).toEqual(edited)
  expect(await ask({ op: 'stats', session })).toMatchObject({ revision: 0, linkedBuilds: 1 })
  expect((await ask({ op: 'project', session })).packages![0]!.behavior).toBe(oip(zones, 0))

  const log = await ask({ op: 'recording', session, run })
  await ask({ op: 'close', session })
  const other = await ask({ op: 'open' })
  for (const recording of [pending, log]) {
    const replay = await ask({ op: 'replay', session: other.session, log: JSON.parse(JSON.stringify(recording)) })
    if (recording === pending) expect(await checkSorterScan(other.session, replay.run, 5)).toEqual(edited)
    expect(await ask({ op: 'recording', session: other.session, run: replay.run })).toEqual(log)
  }
})

it('replays edits at the same step in order and isolates later edits from an earlier checkpoint', async () => {
  const { session, run } = await startSorter()
  const first = reload(oip(zones, 2)), last = reload(oip(zones, 6))
  await ask({ op: 'input', session, run, input: first })
  const { checkpoint } = await ask({ op: 'checkpoint', session, run })
  await ask({ op: 'input', session, run, input: last })
  const log = await ask({ op: 'recording', session, run })
  expect(log.inputs).toEqual([{ step: 3, input: first }, { step: 3, input: last }])
  const replay = await ask({ op: 'replay', session, log })
  const branch = await ask({ op: 'restore', session, checkpoint })
  await checkSorterScan(session, branch.run, 2)
  const edited = await checkSorterScan(session, run, 6)
  expect(await checkSorterScan(session, replay.run, 6)).toEqual(edited)

  const end = await ask({ op: 'recording', session, run })
  for (const [input, error] of [
    [reload('oip Broken {'), /\d+:\d+/],
    [reload(oip(zones + 1, 0)), /compatible|different host/i],
    [first, /diverged/i],
  ] as const) {
    const inputs = [{ step: 3, input: first }, { step: 3, input }]
    expect(await api.dispatch({ op: 'replay', session, log: { ...end, inputs } })).toMatchObject({
      ok: false, error: { message: expect.stringMatching(error) },
    })
  }
  expect(await ask({ op: 'stats', session })).toMatchObject({ runs: 3 })
})

it('rejects broken or incompatible sorter edits without losing the last accepted code or log', async () => {
  const { session, run } = await startSorter()
  const source = oip(zones, 5)
  await ask({ op: 'input', session, run, input: reload(source) })
  const log = await ask({ op: 'recording', session, run })
  const broken = 'oip Sorter {\noutput divert: bool = "Divert";\nwrite divert = missing;\n}'
  const { diagnostics } = await ask({ op: 'compilePart', manifest: sorterManifest, behavior: broken })
  expect(await api.request({ op: 'input', session, run, input: reload(broken) })).toMatchObject({
    ok: false, error: { code: 'invalid_edit', diagnostics: [
      { ...diagnostics[0], kind: 'package', packageId: sorterManifest.id, line: 3 },
    ] },
  })
  for (const [input, error] of [
    [reload(source.replaceAll('latched', 'other')), { message: expect.stringMatching(/compatible/i) }],
    [reload(oip(zones + 1, 0)), { message: expect.stringMatching(/compatible/i) }],
    [reload(source, 'missing'), { code: 'invalid_request', path: '$.input.pkg.id' }],
    [reload('definePart({})'), { code: 'invalid_request', path: '$.input.pkg.behavior' }],
  ] as const) {
    expect(await api.request({ op: 'input', session, run, input })).toMatchObject({ ok: false, error })
  }
  expect(await ask({ op: 'recording', session, run })).toEqual(log)
  await checkSorterScan(session, run, 5)
})

it('validates the same source-only package shape on live input and linked replay', async () => {
  const { schema } = await ask({ op: 'capabilities' })
  const fields = (op: string) => schema.oneOf!.find(branch => branch.properties!.op!.const === op)!.properties!
  const inputSchema = fields('input').input!
  expect(inputSchema.oneOf).toContainEqual(expect.objectContaining({
    properties: { type: { const: 'reloadPackage' }, pkg: expect.objectContaining({
      required: ['id', 'behavior'], additionalProperties: false,
    }) },
  }))
  expect(fields('replay').log!.then!.properties!.inputs!.items!.properties!.input).toEqual(inputSchema)
  const { session, run } = await startSorter()
  const log = await ask({ op: 'recording', session, run })
  const edit = reload(oip(zones, 5))
  for (const [pkg, path] of [
    [{ id: edit.pkg.id }, 'behavior'], [{ ...edit.pkg, behavior: ' ' }, 'behavior'],
    [{ ...edit.pkg, id: 1 }, 'id'], [{ ...edit.pkg, geometry: {} }, 'geometry'],
    [{ ...edit.pkg, behavior: 'definePart({})' }, 'behavior'],
  ] as const) {
    const input = { ...edit, pkg }
    expect(await api.dispatch({ op: 'input', session, run, input })).toMatchObject({
      ok: false, error: { code: 'invalid_request', path: '$.input.pkg.' + path },
    })
    expect(await api.dispatch({ op: 'replay', session, log: { ...log, inputs: [{ step: 3, input }] } })).toMatchObject({
      ok: false, error: { code: 'invalid_request', path: '$.log.inputs[0].input.pkg.' + path },
    })
  }
  expect(await ask({ op: 'stats', session })).toMatchObject({ runs: 1 })
  expect(await ask({ op: 'recording', session, run })).toEqual(log)
})

it('rejects reloadPackage on general plans before changing the run', async () => {
  const { session, run } = await startSorter('general')
  const log = await ask({ op: 'recording', session, run })
  const input = reload(oip(zones, 5))
  expect(await api.request({ op: 'input', session, run, input })).toMatchObject({
    ok: false, error: { code: 'invalid_request', path: '$.input', message: expect.stringContaining('linked plan') },
  })
  const forged = { ...log, inputs: [...log.inputs, { step: log.end, input }] }
  expect(await api.dispatch({ op: 'replay', session, log: forged })).toMatchObject({
    ok: false, error: { message: expect.stringContaining('reloadPackage') },
  })
  expect(await ask({ op: 'recording', session, run })).toEqual(log)
  await ask({ op: 'step', session, run, steps: 1 })
})

it('completes submitted work before shutdown and refuses subsequent requests', async () => {
  const pending = ask({ op: 'open' })
  await api.dispose()
  expect((await pending).revision).toBe(0)
  expect(await api.dispatch({ op: 'open' })).toMatchObject({ ok: false, error: { code: 'disposed' } })
})

it('releases only the closing session’s parallel resources and drains the others at shutdown', async () => {
  await api.dispose()
  const active = new Set<string>()
  const released: string[] = []
  api = await createCore({ parallel: {
    async run(_batch, session) {
      active.add(session)
      return [{ name: 'trial', ok: false, error: 'test worker' }]
    },
    async release(session) {
      active.delete(session)
      released.push(session)
    },
  } })
  const a = await ask({ op: 'open', project })
  const b = await ask({ op: 'open', project })
  for (const { session } of [a, b]) await ask({ op: 'sweep', session, jobs: 2, variants: [{ name: 'trial' }] })
  await ask({ op: 'close', session: a.session })
  expect([...active]).toEqual([b.session])
  await api.dispose()
  expect(active.size).toBe(0)
  expect(released).toEqual([a.session, b.session])
})

it('rejects a verification schedule that would skip an intervention or never finish', async () => {
  const { session } = await ask({ op: 'open', project })
  const checks = [{ tag: 'Count', at: 1, min: 1 }]
  const late = { duration: 1, checks, inputs: [{ at: 0.999, tag: 'Enable', value: true }] }
  for (const request of [
    { op: 'test', session, specs: [late] },
    { op: 'sweep', session, test: late, variants: [{ name: 'late' }] },
  ] as const) {
    expect(await api.dispatch(request)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/inputs\[0\].*last simulated step/) } })
  }
  expect(await api.request({ op: 'test', session, specs: [{ duration: 1e308, checks }] }))
    .toMatchObject({ ok: false, error: { message: expect.stringContaining('safe number of steps') } })
  const faults = [{ kind: 'actuatorDead' as const, part: 'drive', at: 0.001, until: 0.002 }]
  expect(await api.request({ op: 'test', session, specs: [{ duration: 1, checks, faults }] }))
    .toMatchObject({ ok: false, error: { message: expect.stringMatching(/faults\[0\] ends before/) } })
  expect(await ask({ op: 'stats', session })).toMatchObject({ layoutBuilds: 0, runs: 0 })
})

it('reports the same located compiler error on validation, commit and attempted execution', async () => {
  const { session } = await ask({ op: 'open' })
  const { draft } = await ask({ op: 'begin', session })
  await ask({ op: 'edit', session, draft, edits: [{ op: 'program', source: 'VAR x : BOOL; END_VAR\nx := ;' }] })
  const { valid, diagnostics } = await ask({ op: 'validate', session, draft })
  expect(valid).toBe(false)
  expect(diagnostics[0]).toMatchObject({ kind: 'program', line: 2, column: expect.any(Number) })
  for (const op of ['commit', 'start', 'test'] as const) {
    expect(await api.request({ op, session, draft })).toMatchObject({ ok: false, error: { code: 'validation_failed', diagnostics } })
  }
  expect(await ask({ op: 'stats', session })).toMatchObject({ revision: 0, runs: 0 })
})

it('keeps compiler locations and the failed edit index when a part definition aborts a batch', async () => {
  const manifest = { id: 'example.gate', name: 'Gate', geometry: { kind: 'rig' as const, links: [], joints: [] } }
  const behavior = 'oip Gate {\noutput eye: bool = "Eye";\nwrite eye = missing;\n}'
  const part = await ask({ op: 'compilePart', manifest, behavior })
  expect(part.ok).toBe(false)
  expect(part.diagnostics[0]).toMatchObject({ line: 3, column: expect.any(Number) })
  const { session } = await ask({ op: 'open' })
  const { draft } = await ask({ op: 'begin', session })
  const reply = await api.request({ op: 'edit', session, draft, edits: [
    { op: 'program', source }, { op: 'define', manifest, behavior },
  ] })
  expect(reply).toMatchObject({ ok: false, error: { code: 'invalid_edit', index: 1,
    diagnostics: [{ ...part.diagnostics[0], kind: 'package', packageId: manifest.id }] } })
  expect((await ask({ op: 'project', session, draft })).stProgram).toBeUndefined()
})
