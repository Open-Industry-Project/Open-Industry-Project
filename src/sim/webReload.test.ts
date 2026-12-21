import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { PROJECT_VERSION } from '../core/project/project'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage, type PackageManifest } from './buildPackage'
import initContacts from './contactModule'
import { SimulationEngine } from './engine'
import { encode, linked, linkedReview } from './fixtures/linkedWorld'
import { editController, oip } from './fixtures/oipSorter'
import { panelWiring } from './fixtures/panelWiring'
import { replayInto } from './replayRun'
import { openWebProject } from './webProject'

const manifest: PackageManifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))

it('edits the running 10,000-zone sorter in linked Wasm and replays the scan at the same boundary', async () => {
  const width = 10_000
  const pkg = buildPackage(manifest, oip(width, 0))
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { type: 'part', id: 'sorter', packageId: pkg.id, params: {}, position: [0, 1, 0], rotationY: 0 },
  ] }
  const names = (base: string) => Array.from({ length: width }, (_, i) => base + '[' + i + ']')
  const inputs = names('Divert'), outputs = ['Lane', 'Reset', ...names('Eye'), ...names('Block')]
  const ports = { inputs, outputs, aliases: {} }
  const run = await linked(scene, [
    { type: 'setDrivenTags', tags: outputs },
    { type: 'runProgram', nativePorts: ports, runs: [
      { source: editController(width), controller: null, periodSec: 0.01, wired: { inputs, outputs } },
    ] },
  ])
  const { session, legacy, frames, step } = run
  const before = await step(3, 1)
  expect(before.stepStats).toMatchObject({ runtime: { kind: 'wasm' }, nativeSceneCompiled: true, nativePlcScans: 2 })
  expect(before.stepStats.bodies).toBeGreaterThan(0)
  expect(frames.records.tags?.sorter?.['Divert[9999]']).toBe(true)

  const offset = 17
  const { id, behavior, sdk } = buildPackage(manifest, oip(width, offset))
  const edit = { type: 'reloadPackage', pkg: { id, behavior, sdk } } as const
  await session.command(edit)
  expect(legacy).toHaveLength(0)
  expect(run.transfers).toBe(0)
  const after = await step(1, 2)
  expect(after.rigLayout).toBe(before.rigLayout! + 1)
  expect(after.stepStats).toMatchObject({ steps: 4, nativePlcScans: 3, bodies: before.stepStats.bodies })
  const tags = frames.records.tags!.sorter!
  expect(Object.keys(tags)).toHaveLength(width)
  expect(inputs.every((key, i) => tags[key] === (i === width - 1 || i === offset))).toBe(true)

  const log = await run.readRun(3)
  expect(log.scene).toBe(scene)
  expect(log.inputs.filter(row => row.input.type === 'reloadPackage')).toEqual([{ step: 3, input: edit }])
  // Live review receives the editor's PLC ports. A saved log must reconstruct them.
  for (const live of [true, false]) {
    const review = await linkedReview()
    const seek = { time: 0.04, variables: ['Lane', 'tick'] }
    const sample = await review(live ? { port: await run.livePort(), seek } : { log, seek })
    expect(sample.worldHash).toBe(log.finalWorld)
    expect(sample.states[0]).toMatchObject({ step: 4, verified: true, plc: { variables: { Lane: 0, tick: 3 } } })
    expect(sample.frame.tags.sorter).toEqual(tags)
  }
}, 30_000)

it('keeps the last valid code, wakes both sleeping placements and hands off only the incompatible edit', async () => {
  const source = `oip Memory {
    input set: bool = "SetBit";
    output lit: bool = "Light";
    state saved: bool = false;
    next saved = saved || set;
    write lit = saved;
  }`
  const pkg = buildPackage(manifest, source)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { type: 'part', id: 'a', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
    { type: 'part', id: 'b', packageId: pkg.id, position: [1, 1, 0], rotationY: 0, params: { set: 'B', lit: 'Other' } },
  ] }
  const run = await linked(scene, [{ type: 'setDrivenTags', tags: ['SetBit', 'B'] }])
  const { session, frames, posted, step, legacy } = run
  const edit = (behavior: string) => ({ type: 'reloadPackage', pkg: { id: pkg.id, behavior } } as const)
  await session.command({ type: 'setTags', tags: { SetBit: true, B: false } })
  await step(1, 1)
  await session.command({ type: 'setTags', tags: { SetBit: false, B: false } })
  const before = await step(3, 2)
  expect(frames.records.tags).toEqual({ a: { Light: true }, b: { Other: false } })
  await session.command(edit('oip Memory {'))
  expect(posted).toContainEqual(expect.objectContaining({ type: 'partDiagnostics', event: {
    kind: 'report', entry: expect.objectContaining({ source: 'compile', packageId: pkg.id, message: expect.any(String) }),
  } }))
  const kept = await step(1, 3)
  expect(kept.rigLayout).toBe(before.rigLayout! + 1)
  expect(frames.records.tags).toEqual({ a: { Light: true }, b: { Other: false } })
  const replacement = edit(source.replace('lit = saved', 'lit = !saved'))
  await session.command(replacement)
  const after = await step(1, 4)
  for (const partId of ['a', 'b']) {
    expect(posted).toContainEqual({ type: 'partDiagnostics', event: { kind: 'clear', partId } })
  }
  expect(frames.records.tags).toEqual({ a: { Light: false }, b: { Other: true } })
  expect(run.transfers).toBe(0)
  const incompatible = edit(source.replaceAll('saved', 'fresh'))
  await session.command(incompatible)
  expect(run.transfers).toBe(1)
  await session.transfer()
  const start = legacy[0]
  if (start?.type !== 'start' || !start.nativeResume) throw Error('Missing handoff state')
  expect(start.nativeLayoutId).toBe(after.rigLayout)
  expect(legacy.filter(m => m.type === 'reloadPackage')).toEqual([incompatible])
  const { inputs, end, finalWorld } = start.nativeResume
  expect(inputs.filter(row => row.input.type === 'reloadPackage')).toEqual([{ step: 5, input: replacement }])
  const host = new SimulationEngine(await initContacts(), start.scene, { hz: start.hz })
  try {
    const replay = replayInto(host, { scene: start.scene, hz: start.hz, physics: 'rust', checks: [], inputs, end, finalWorld })
    expect(replay.mismatch).toBeNull()
    expect(host.world.behaviorTagWrites()).toEqual({ Light: false, Other: true })
  } finally { host.dispose() }
})

it.each(['updatePatch', 'reloadPackage'] as const)('replays %s on the same tick that a scan fault detaches the PLC', async type => {
  const behavior = 'oip Lamp { output lit: bool = "Light"; write lit = true; }'
  const pkg = buildPackage(manifest, behavior)
  const panel = panelWiring()
  const scene: SceneJSON = type === 'updatePatch' ? panel.scene : { version: SCENE_VERSION, packages: [pkg], parts: [
    { type: 'part', id: 'lamp', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const source = 'VAR cells : ARRAY[0..2] OF DINT; i : INT := 3; END_VAR\ncells[i] := 1;'
  const run = await linked(scene, [{
    type: 'runProgram', nativePorts: { inputs: [], outputs: [], aliases: {} },
    runs: [{ source, controller: null, periodSec: 0.01, wired: { inputs: [], outputs: [] } }],
  }])
  await run.step(1, 1)
  const id = type === 'updatePatch' ? 'panel' : 'lamp'
  const initial = type === 'updatePatch' ? { Unwired: true } : { Light: true }
  expect(run.frames.records.tags?.[id]).toEqual(initial)
  if (type === 'reloadPackage') {
    await run.session.command({ type, pkg: { id: pkg.id, behavior: behavior.replace('= true;', '= false;') } })
  } else {
    await run.session.command(panel.updates[0]!)
  }
  expect(run.posted.find(m => m.type === 'plcFault')).toMatchObject({
    message: expect.stringMatching(/out of bounds.*\[0\.\.2\]/), line: 2,
  })
  await run.step(3, 2)
  expect(run.frames.records.tags?.[id]).toEqual(type === 'reloadPackage' ? { Light: false } : { Eye: true })
  const log = await run.readRun(3)
  expect(log).toMatchObject({ end: 1, cutoff: 'fault' })
  expect(log.inputs.map(row => row.input.type)).toEqual(['runProgram'])
  const review = await linkedReview()
  const preserved = await review({ log, seek: { time: 0.01, variables: ['i'] } })
  expect(preserved.worldHash).toBe(log.finalWorld)
  expect(preserved.frame.tags[id]).toEqual(initial)
  expect(run.transfers).toBe(0)
  await run.session.transfer()
  const start = run.legacy[0]
  if (start?.type !== 'start' || !start.nativeResume) throw Error('Missing handoff state')
  const { inputs, end, finalWorld, finalPlc, frozen } = start.nativeResume
  expect(frozen).toMatchObject({ cutoff: 'fault', end: 1, finalWorld: log.finalWorld })
  expect(finalPlc).toBeNull()
  expect(inputs.slice(1)).toMatchObject([{ step: 1, input: { type: 'stopProgram' } }, { step: 1, input: { type } }])
  const host = new SimulationEngine(await initContacts(), scene, { hz: start.hz })
  try {
    expect(replayInto(host, { scene, hz: start.hz, physics: 'rust', checks: [], inputs, end, finalWorld }).mismatch).toBeNull()
  } finally { host.dispose() }
})

it('isolates source edits between a linked project, its recordings and its checkpoint branches', async () => {
  const source = `oip Counter {
    output total: real = "Total";
    state count: number = 0;
    next count = count + 1;
    write total = count;
  }`
  const pkg = buildPackage(manifest, source)
  const project = await openWebProject(encode({
    name: 'Counter', version: PROJECT_VERSION, packages: [pkg],
    scene: { version: SCENE_VERSION, parts: [
      { type: 'part', id: 'a', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
    ] },
  }))
  const run = project.instance({ recordInputs: true })
  const edit = (behavior: string) => ({ type: 'reloadPackage', pkg: { id: pkg.id, behavior } } as const)
  run.step(3)
  const initial = run.checkpoint()
  expect(() => run.input(edit('oip Counter {'))).toThrow()
  expect(() => run.input(edit(source.replaceAll('count', 'newCount')))).toThrow(/host/)
  const replacement = edit(source.replace('+ 1', '+ 2'))
  run.input(replacement)
  const updated = run.checkpoint()
  run.step(1)
  const log = run.recording()
  expect(log.inputs).toEqual([{ step: 3, input: replacement }])
  const original = initial.restore(), branch = updated.restore(), replay = project.replay(log)
  original.step(1)
  branch.step(1)
  expect(original.frame().tags?.a?.Total).toBe(4)
  for (const current of [run, branch, replay]) {
    expect(current.frame().tags?.a?.Total).toBe(5)
    expect(current.recording()).toEqual(log)
  }
  for (const handle of [run, initial, updated, original, branch, replay]) handle.dispose()
})
