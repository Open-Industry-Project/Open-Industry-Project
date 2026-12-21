import { afterEach, expect, it } from 'vitest'
import { getPackage, registryRevision } from '../core/parts/partRegistry'
import { sceneToProject } from '../core/project/project'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import type { LocalPlcLink } from '../plc/link/plcLink'
import { replayRuntime, RuntimePlan, type RuntimeInput } from './apiRuntime'
import { buildPackage } from './buildPackage'
import { lanes } from './fixtures/oipPilots'
import { projectPhysics } from './projectPhysics'
import { startProject } from './projectRuntime'

const compile = await projectPhysics()
const source = 'PROGRAM Main VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1; END_PROGRAM'
const empty: SceneJSON = { version: SCENE_VERSION, parts: [] }
const resources: { dispose(): void }[] = []
function keep<T extends { dispose(): void }>(resource: T): T {
  resources.push(resource)
  return resource
}
afterEach(() => { while (resources.length) resources.pop()!.dispose() })

it('leases each PLC arena to one active world, then rewinds it for another run', () => {
  const project = sceneToProject(empty, source)
  const kept = new Map<string, LocalPlcLink>()
  const create = compile(project)
  const plan = new RuntimePlan(project, create, kept)
  const a = keep(plan.start())
  a.step(40)
  const tags = ['Count', 'Absent']
  const state = a.inspect(tags)
  const b = keep(plan.start())
  expect(kept.size).toBe(0)
  expect(a.inspect(tags)).toEqual(state)
  b.step(40)
  expect(b.inspect(tags)).toEqual(state)
  const reference = keep(startProject(create, project, true))
  for (let i = 0; i < 40; i++) reference.step()
  expect(state).toEqual({ step: 40, hz: 60, scans: 65, tags: { Count: 65 }, worldHash: reference.world.stateHash(),
    plcHash: reference.controller!.stateHash() })
  b.input({ type: 'setForces', forces: { Count: 99 } })
  b.step(7)
  expect(a.inspect(tags)).toEqual(state)
  expect(b.inspect(tags).tags.Count).toBe(99)
  b.dispose()
  expect(kept.size).toBe(1)
  const c = keep(plan.start())
  expect(kept.size).toBe(0)
  c.step(40)
  expect(c.inspect(tags)).toEqual(state)
  expect(() => b.inspect()).toThrow(/disposed/)
  expect(() => b.step(1)).toThrow(/disposed/)
  expect(() => b.input({ type: 'setTags', tags: {} })).toThrow(/disposed/)
})

it('branches a saved physics world with independent pose columns and PLC writes', async () => {
  const project = sceneToProject(lanes(1, -1, 0.5), source)
  const plan = new RuntimePlan(project, compile(project))
  const run = keep(plan.start())
  run.step(65)
  const frame = run.frame()
  const packet = run.motion()
  expect(packet.ids).toEqual(frame.ids)
  expect(packet.ids.buffer).toBe(packet.poses.buffer)
  expect([...packet.poses]).toEqual([...frame.positions, ...frame.quats])
  packet.poses[0] = 10000
  packet.ids[0] = 999
  expect(run.motion().ids).toEqual(frame.ids)
  expect(run.motion().poses[0]).toBe(frame.positions[0])
  expect(frame.count).toBe(1)
  expect(frame.positions).toBeInstanceOf(Float32Array)
  const x = frame.positions[0]
  frame.positions[0] = 7000
  expect(run.frame().positions[0]).toEqual(x)
  const saved = keep(run.checkpoint())
  const original = run.inspect(['Count'])
  run.step(34)
  const end = run.inspect(['Count'])
  run.dispose()
  // The saved controller must survive reuse of its original arena.
  const next = keep(plan.start())
  next.step(3)
  const fork = keep(saved.restore())
  expect(fork.inspect(['Count'])).toEqual(original)
  const edit = { Count: 987 }
  fork.input({ type: 'writePlcVars', values: edit })
  edit.Count = 0
  fork.input({ type: 'freezeBody', partId: 'box0', frozen: true })
  const copy = keep(saved.restore())
  saved.dispose()
  expect(() => saved.restore()).toThrow(/disposed/)
  copy.step(34)
  expect(copy.inspect(['Count'])).toEqual(end)
  fork.step(34)
  expect(fork.inspect(['Count']).tags.Count).toBeGreaterThan(987)
  const log = fork.recording()
  const replay = keep(await replayRuntime(JSON.parse(JSON.stringify(log))))
  expect(replay.inspect(['Count'])).toEqual(fork.inspect(['Count']))
  expect(replay.frame().positions).toEqual(fork.frame().positions)
  replay.step(11)
  fork.step(11)
  expect(replay.inspect(['Count'])).toEqual(fork.inspect(['Count']))
})

it('operates one machine PLC without changing its peers or the authored program', async () => {
  const project = sceneToProject(empty, '', 'Cells', 10, {
    tasks: [], programs: [], devices: ['West', 'East'].map(name => ({
      name, scanMs: 10, source, tasks: [{ name: 'Cycle', intervalMs: 10, priority: 1 }],
      programs: [{ name: 'Line', type: 'Main', task: 'Cycle' }],
    })),
  })
  const run = keep(new RuntimePlan(project, compile(project)).start())
  run.step(4)
  run.input({ type: 'controlMachinePlc', name: 'West', action: 'stop' })
  const tags = ['West::Line.Count', 'East::Line.Count']
  const frozen = run.inspect(tags)
  expect(frozen.machinePlcs).toMatchObject([{ name: 'West', state: 'stopped' }, { name: 'East', state: 'running' }])
  run.step(15)
  const state = run.inspect(tags)
  expect(state.tags['West::Line.Count']).toBe(frozen.tags['West::Line.Count'])
  expect(state.tags['East::Line.Count']).toBeGreaterThan(frozen.tags['East::Line.Count'] as number)
  const replay = keep(await replayRuntime(run.recording()))
  expect(replay.inspect(tags)).toEqual(state)
  expect(project.controller!.devices!.map(d => d.source)).toEqual([source, source])
})

function scripted(increment: number) {
  const pkg = buildPackage({
    id: 'test.state', name: 'Private state',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, `let n = 0; definePart({ step(ctx) { if (ctx.readTag('Enable')) n += ${increment}; ctx.writeNumber('Ticks', n) } })`)
  const project = sceneToProject({ version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'core', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} },
  ] })
  const run = keep(new RuntimePlan(project, compile(project)).start())
  run.input({ type: 'setTags', tags: { Enable: true } })
  run.step(5)
  return run
}

it('restores private script state from its own library even with conflicting part and package ids', async () => {
  const initial = getPackage('test.state')
  const revision = registryRevision()
  const a = scripted(1)
  expect(() => a.input({ type: 'usePart', partId: 'core' })).toThrow(/does not answer Use/)
  expect(() => a.input({ type: 'dispense', partId: 'core', link: 'base' })).toThrow(/No magazine/)
  const first = keep(a.checkpoint())
  expect(first).toMatchObject({ method: 'replay', fallback: { reason: 'script', partId: 'core' } })
  a.dispose()
  const b = scripted(13)
  const second = keep(b.checkpoint())
  const fork = keep(first.restore())
  const copy = keep(second.restore())
  fork.step(1)
  copy.step(1)
  const tags = ['Ticks']
  expect(fork.inspect(tags).tags).toEqual({ Ticks: 6 })
  expect(copy.inspect(tags).tags).toEqual({ Ticks: 78 })
  const frame = fork.frame()
  frame.tags!.core!.Ticks = 0
  expect(fork.frame().tags!.core!.Ticks).toBe(6)
  const recorded = copy.recording()
  const replay = keep(await replayRuntime(recorded))
  expect(replay.inspect(tags)).toEqual(copy.inspect(tags))
  expect(getPackage('test.state')).toBe(initial)
  expect(registryRevision()).toBe(revision)
})

it('rejects invalid operations before scanning or recording them', () => {
  const project = sceneToProject(empty, source)
  const run = keep(new RuntimePlan(project, compile(project)).start())
  run.step(2)
  const before = run.recording()
  for (const steps of [NaN, -1, 0, 0.1, Infinity]) expect(() => run.step(steps)).toThrow(/positive whole/)
  for (const bad of [
    { type: 'update', scene: empty }, { type: 'runProgram', runs: [] }, { type: 'reloadPackage' },
    { type: 'setTags', tags: { Count: NaN } }, { type: 'usePart', partId: 'missing' },
    { type: 'forceTag', name: 'Count', value: true }, { type: 'writePlcVars', values: { Count: 12, Absent: 7 } },
    { type: 'controlMachinePlc', name: 'Missing', action: 'restart' },
  ]) expect(() => run.input(bad as RuntimeInput)).toThrow()
  expect(run.recording()).toEqual(before)
})

it('stops at the failing scan and can branch before it', () => {
  const project = sceneToProject(empty, 'VAR D : INT; Q : INT; END_VAR Q := 10 / D;')
  const run = keep(new RuntimePlan(project, compile(project)).start())
  // A write after step one would drain the pending scan before changing D.
  const saved = keep(run.checkpoint())
  expect(() => run.step(10)).toThrow(/step 2.*zero/i)
  expect(() => run.step(1)).toThrow(/restore a checkpoint/i)
  const fixed = keep(saved.restore())
  fixed.input({ type: 'writePlcVars', values: { D: 2 } })
  fixed.step(3)
  expect(fixed.inspect(['Q']).tags.Q).toBe(5)
})

it('checks divergence at periodic digests and at the final paused boundary, including a last PLC write', async () => {
  const project = sceneToProject(empty, source)
  const run = keep(new RuntimePlan(project, compile(project)).start())
  run.step(61)
  run.input({ type: 'writePlcVars', values: { Count: 700 } })
  const log = run.recording()
  const replay = keep(await replayRuntime(log))
  expect(replay.inspect(['Count'])).toEqual(run.inspect(['Count']))
  await expect(replayRuntime({ ...log, finalPlc: null })).rejects.toThrow(/step 61.*PLC/)
  await expect(replayRuntime({ ...log, cutoff: 'budget' })).rejects.toThrow(/incomplete/)
  await expect(replayRuntime({ ...log, checks: [] })).rejects.toThrow(/checkpoint/)
  log.checks[0]!.world++
  await expect(replayRuntime(log)).rejects.toThrow(/step 60.*world/)
  expect(run.recording().checks[0]!.world).toBe(log.checks[0]!.world - 1)
  const startup = log.inputs[1]!.input
  if (startup.type !== 'runProgram') throw Error('Missing program')
  Object.assign(startup.runs[0]!, { module: {} })
  await expect(replayRuntime(log)).rejects.toThrow(/runProgram/)
})
