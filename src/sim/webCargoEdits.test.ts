import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { BoxFrame } from '../core/frame'
import { emptyScene } from '../core/scene/scene'
import type { SceneJSON, SdkPart } from '../core/types'
import { buildPackage } from './buildPackage'
import contacts from './contactModule'
import { SimulationEngine } from './engine'
import { linked, linkedReview } from './fixtures/linkedWorld'
import { NativeWorldFrames, readWorldPacket, WorldFrameDecoder } from './nativeWorldFrame'
import { prepareNativeWorld } from './nativeWorldPlan'
import { projectPhysics } from './projectPhysics'
import { replayInto } from './replayRun'
import { shippedBehavior } from './shippedParts.node'
import { openWorld } from './worldModule'

const product = (name: string) => buildPackage(
  JSON.parse(readFileSync(`examples/parts/${name}/rig.json`, 'utf8')), shippedBehavior(name))
const box = product('box'), pallet = product('pallet'), spawner = product('box-spawner')
const belt = product('belt-conveyor')
const line: SceneJSON = {
  ...emptyScene(), packages: [belt],
  parts: [{ type: 'part', id: 'belt', packageId: belt.id, position: [0, 2, 0], rotationY: 0,
    params: { segments: [[14, 0]], speed: 1, fpmUnits: false, standHeight: 2 } }],
}
const carton: SceneJSON['parts'][number] = {
  type: 'part', id: 'carton', packageId: box.id, params: { color: '#00ff00', length: 0.8, height: 0.5 },
  position: [2, 2.3, 0], rotationY: 0,
}
const first: SceneJSON = { ...line, parts: [...line.parts, carton], packages: [belt, box] }
const skid: SceneJSON['parts'][number] = {
  type: 'part', id: 'skid', packageId: pallet.id, params: { size: '1200x800' },
  position: [6, 2.2, 0], rotationY: 0.2,
}

type Run = Awaited<ReturnType<typeof linked>>

async function update(run: Run, scene: SceneJSON, time: number) {
  const before = run.posted.length
  await run.session.command({ type: 'update', scene })
  expect(run.transfers).toBe(0)
  run.pump()
  const frame = run.posted.slice(before).find(m => m.type === 'frame')
  expect(frame).toMatchObject({ paused: true, simTime: time, stepStats: { runtime: { kind: 'wasm' } } })
  if (!frame?.shared || !frame.layout) throw Error('Missing edited cargo layout')
  return frame.layout
}

async function verify(run: Run) {
  const log = await run.readRun(50)
  expect(log.inputs.every(row => !('nativeSignatures' in row.input))).toBe(true)
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: log.end / log.hz, variables: [] } })
  expect(sample.worldHash).toBe(log.finalWorld)
  expect(sample.frame.partIds).toEqual(run.frames.partIds)
  const factory = await projectPhysics(undefined, log.physics)
  const engine = factory({ scene: log.scene, packages: log.scene.packages ?? [] })(log.scene, { hz: log.hz })
  try {
    expect(replayInto(engine, log)).toMatchObject({ checked: Math.floor(log.end / log.hz), mismatch: null })
  } finally { engine.dispose() }
}

it('invalidates a moved sensor until the first new sample, even when the reading repeats', async () => {
  const sensor = product('diffuse-sensor')
  const eye: SdkPart = { id: 'eye', type: 'part', packageId: sensor.id,
    position: [0, 1, 0], rotationY: 0, params: { tag: 'Clear', normallyClosed: true } }
  const run = await linked({ ...emptyScene(), packages: [sensor], parts: [eye] })
  await run.step(1, 1)
  expect(run.frames.records.tags?.eye).toEqual({ Clear: true })
  for (const x of [1, 2]) {
    await run.session.command({ type: 'updatePatch', changes: [[0, { ...eye, position: [x, 1, 0] }]] })
    run.pump()
    expect(run.transfers).toBe(0)
    expect(run.frames.records.tags?.eye?.Clear).toBeUndefined()
    await run.step(1, x + 1)
    expect(run.frames.records.tags?.eye).toEqual({ Clear: true })
  }
  await run.step(97, 4)
  await verify(run)
})

it('preserves the last PLC input writer when an earlier eye joins the same tag', async () => {
  const sensor = product('diffuse-sensor')
  const eye: SdkPart = { id: 'first', type: 'part', packageId: sensor.id,
    position: [0, 1, 0], rotationY: 0, params: { tag: 'OldPin', mark: 'special' } }
  const other: SdkPart = { ...eye, id: 'last', position: [8, 1, 0],
    params: { tag: 'SharedPin', normallyClosed: true } }
  const wired = { inputs: ['OldPin', 'SharedPin'], outputs: ['Observed'] }
  const source = 'VAR OldPin, SharedPin, Observed : BOOL; END_VAR Observed := SharedPin;'
  const run = await linked({ ...emptyScene(), packages: [sensor], parts: [eye, other] }, [
    { type: 'setDrivenTags', tags: wired.outputs },
    { type: 'runProgram', nativePorts: { ...wired, aliases: {} },
      runs: [{ controller: null, source, periodSec: 0.01, wired }] },
  ])
  expect((await run.step(3, 1)).plc?.outputs).toMatchObject({ Observed: true })
  const edited = { ...eye, params: { ...eye.params, tag: 'SharedPin' } }
  await run.session.command({ type: 'updatePatch', changes: [[0, edited]] })
  expect(run.transfers).toBe(0)
  run.pump()
  expect(run.frames.records.tags?.first).toEqual({ OldPin: false })
  expect((await run.step(97, 2)).plc?.outputs).toMatchObject({ Observed: true })
  expect(run.frames.records.tags).toEqual({ first: { SharedPin: false }, last: { SharedPin: true } })
  await verify(run)
})

it('carries pressed and moving controls across guided transfer and contact edits', async () => {
  const stop = product('blade-stop'), panel = product('push-button')
  const blade: SdkPart = { id: 'stop', type: 'part', packageId: stop.id,
    position: [1, 2, 0], rotationY: 0, params: {} }
  const button: SdkPart = { id: 'panel', type: 'part', packageId: panel.id,
    position: [3, 2, 0], rotationY: 0, params: { tag: 'Pressed', momentary: false } }
  const run = await linked({ ...emptyScene(), packages: [stop, panel], parts: [blade, button] })
  for (const partId of ['stop', 'panel']) await run.session.command({ type: 'usePart', partId })
  await run.step(6, 1)
  expect(run.frames.records.tags?.panel).toEqual({ Pressed: true })
  const raised = run.frames.records.joints?.stop?.raise
  expect(raised).toBeGreaterThan(0)
  const shifted: SdkPart = { ...blade, position: [2, 2, 0] }
  await run.session.command({ type: 'updatePatch', changes: [[0, shifted], [1, { ...button, rotationY: 0.5 }]] })
  expect(run.transfers).toBe(0)
  run.pump()
  expect(run.frames.records.tags?.panel).toEqual({ Pressed: true })
  expect(run.frames.records.joints?.stop?.raise).toBe(raised)
  await run.step(6, 2)
  expect(run.frames.records.tags?.panel).toEqual({ Pressed: true })
  expect(run.frames.records.joints?.stop?.raise).toBe(raised)
  await run.session.command({ type: 'updatePatch', changes: [[0, { ...shifted, params: { tag: 'Extend' } }]] })
  await run.step(88, 3)
  expect(run.frames.records.joints?.stop?.raise).toBe(raised)
  await verify(run)
})

it('moves a reloaded OIP program twice on one boundary with its state and feedback intact', async () => {
  const source = `oip Count {
    output ticks: dint = "Ticks";
    output local: dint = "Local";
    state total: number = 0;
    next total = total + 1;
    write ticks = total;
    write local = previous(local) + 1;
  }`
  const pkg = buildPackage(JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8')), source)
  const part: SdkPart = { id: 'counter', type: 'part', packageId: pkg.id,
    position: [1, 2, 0], rotationY: 0, params: {} }
  const run = await linked({ ...emptyScene(), packages: [pkg], parts: [part] })
  await run.step(3, 1)
  expect(run.frames.records.tags?.counter).toEqual({ Ticks: 3, Local: 3 })
  await run.session.command({ type: 'reloadPackage', pkg: {
    id: pkg.id, behavior: source.replace('total + 1', 'total + 3'),
  } })
  for (const x of [2, 3]) {
    await run.session.command({ type: 'updatePatch', changes: [[0, { ...part, position: [x, 2, 0] }]] })
    expect(run.transfers).toBe(0)
  }
  await run.step(1, 2)
  expect(run.frames.records.tags?.counter).toEqual({ Ticks: 6, Local: 4 })
  await verify(run)
})

it('accepts first live products, publishes paused IDs and preserves them through deletion and both replays', async () => {
  const run = await linked(line)
  expect((await run.step(10, 1)).count).toBe(0)
  const one = await update(run, first, 0.1)
  expect(run.frames.partIds).toEqual(['carton'])
  expect(one.halfExtents[0]).toBeCloseTo(0.4)
  expect([...one.colors]).toEqual([0, 1, 0])
  const both: SceneJSON = { ...first, parts: [...first.parts, skid], packages: [belt, box, pallet] }
  const two = await update(run, both, 0.1)
  expect(two.ids[0]).toBe(one.ids[0])
  expect([...two.kinds]).toEqual([0, 1])
  await run.step(40, 2)
  const only = await update(run, { ...both, parts: [...line.parts, skid] }, 0.5)
  expect([...only.ids]).toEqual([two.ids[1]])
  expect(run.frames.partIds).toEqual(['skid'])
  const again = await update(run, both, 0.5)
  expect(again.ids[0]).toBe(two.ids[1])
  expect(again.ids[1]!).toBeGreaterThan(two.ids[1]!)
  expect(run.frames.partIds).toEqual(['skid', 'carton'])
  await run.step(50, 3)
  await verify(run)
})

it('removes a promoted spawner body without reusing its ID or advancing the paused clock', async () => {
  const scene: SceneJSON = {
    ...first, packages: [belt, box, spawner], parts: [...first.parts, {
      type: 'part', id: 'feed', packageId: spawner.id, position: [0.5, 2.4, 0], rotationY: 0,
      params: { boxesPerMinute: 30 },
    }],
  }
  const run = await linked(scene)
  await run.step(20, 1)
  expect(run.frames.partIds).toEqual(['carton', null])
  const frame = run.posted.find(m => m.type === 'frame' && m.count === 2)
  if (frame?.type !== 'frame' || !frame.shared || !frame.layout) throw Error('Missing spawner body')
  const bodyId = frame.layout.ids[1]!
  await run.session.command({ type: 'adopt', bodyId, partId: 'live' })
  const adopted = await update(run, { ...scene, parts: [...scene.parts, { ...carton, id: 'live' }] }, 0.2)
  expect(run.frames.partIds).toEqual(['carton', 'live'])
  expect(adopted.ids).toEqual(frame.layout.ids)
  const deleted = await update(run, scene, 0.2)
  expect([...deleted.ids]).toEqual([adopted.ids[0]])
  await run.step(80, 2)
  await verify(run)
})

describe('web zones', () => {
  // Use the editor's captured layout even when the source compiler can bind this rig.
  async function prepared(scene: SceneJSON) {
    const plan = await prepareNativeWorld({ type: 'start', scene, hz: 100 }, [])
    expect(plan).toBeTruthy()
    const frames: BoxFrame[] = []
    const native = new NativeWorldFrames(0, true)
    const decoder = new WorldFrameDecoder()
    const world = await openWorld(packet => {
      const { message, payload } = readWorldPacket(packet)
      if (message.type === 'frame') frames.push(decoder.accept(native.frame(message, payload)))
      if (message.type === 'error') throw Error(message.message)
    })
    world.send({ type: 'init', plan, commands: [{ type: 'setPaused', paused: true }] })
    world.send({ type: 'step', steps: 1, seq: 1 })
    world.pump()
    return frames.at(-1)
  }

  it.each([
    { test: 'leading edge', turn: 0, tilt: 0, yaw: 0, removed: 1 },
    { test: 'turned case clears the zone', turn: 0, tilt: 0, yaw: Math.PI / 2, removed: 0 },
    { test: 'turned parent', turn: Math.PI / 2, tilt: 0, yaw: 0, removed: 1 },
    { test: 'pitched station', turn: Math.PI / 2, tilt: Math.PI / 2, yaw: 0, removed: 1 },
  ])('checks a zone in the script host, captured plan and linked scene ($test)', async ({ turn, tilt, yaw, removed }) => {
    const outlet = buildPackage({ id: 'local.sink', name: 'Outlet', geometry: { kind: 'rig', joints: [], links: [
      { name: 'head', shape: { kind: 'frame' }, offset: [0, 0, 0], rotation: [0, turn, 0] },
      { name: 'mouth', parent: 'head', shape: { kind: 'frame' }, offset: [0, 0, 0],
        zone: { size: [turn ? 2 : 0.2, 0.2, 0.2], counts: turn ? 'centre' : 'overlap' } },
    ] } }, `oip Outlet {
      output quantity: int = "Removed";
      component despawner { zone: "mouth", countTagParam: "quantity" };
    }`)
    const scene: SceneJSON = { ...emptyScene(), packages: [box, outlet], parts: [
      { type: 'part', id: 'sink', packageId: outlet.id, params: {}, position: [0, 1, 0], rotationY: 0, rotationX: tilt },
      { type: 'part', id: 'case', packageId: box.id, params: { length: 0.4, height: 0.2, width: 0.1 },
        position: tilt ? [0, 1.75, 0] : turn ? [0, 1, 0.75] : [0.25, 1, 0], rotationY: yaw },
    ] }
    const expected = { count: 1 - removed, tags: { sink: { Removed: removed } } }
    const engine = new SimulationEngine(await contacts(), scene, { hz: 100 })
    try {
      engine.step()
      expect(engine.world.frame()).toMatchObject(expected)
    } finally { engine.dispose() }
    expect(await prepared(scene)).toMatchObject(expected)
    const run = await linked(scene)
    const frame = await run.step(1, 1)
    expect({ count: frame.count, tags: run.frames.records.tags }).toMatchObject(expected)
  })
})

it('adds, rewires, resizes, and removes custom OIP scripts and packages live with SimWorld replay parity', async () => {
  const counter = buildPackage({
    id: 'local.counter',
    name: 'Counter',
    geometry: {
      kind: 'rig',
      joints: [],
      links: [{ name: 'base', offset: [0, 0, 0], shape: { kind: 'box', size: [0.2, 0.2, 0.2] } }],
    },
  }, `oip Counter {
    output ticks: dint = "Ticks";
    output local: dint = "Local";
    state count: number = 0;
    next count = count + 1;
    write ticks = count;
    write local = previous(local) + 1;
  }`)
  const rail = buildPackage({
    id: 'local.rail',
    name: 'Rail',
    geometry: {
      kind: 'rig',
      joints: [],
      links: [{
        name: 'bar',
        offset: [0, 0.5, 0],
        shape: { kind: 'box', size: [1, 0.1, 0.1], sizeParams: [{ axis: 0, param: 'length' }] },
      }],
    },
  }, `oip Rail {
    param length: number = 1;
    passive;
  }`)
  const tote = buildPackage({
    id: 'local.tote',
    name: 'Tote',
    geometry: { kind: 'cargo', cargoKind: 'tote', size: { length: 0.4, width: 0.3, height: 0.22 } },
  }, 'oip Tote { passive; }')

  const c1: SdkPart = { type: 'part', id: 'c1', packageId: counter.id, position: [1, 2, 0], rotationY: 0, params: {} }
  const scene: SceneJSON = { ...emptyScene(), packages: [counter], parts: [c1] }
  const run = await linked(scene)
  await run.step(2, 1)
  expect(run.frames.records.tags?.c1).toEqual({ Ticks: 2, Local: 2 })

  // Rewire ticks tag in place without resetting state or previous(local).
  const c1Rewired: SdkPart = { ...c1, params: { ticks: 'Total' } }
  await run.session.command({ type: 'updatePatch', changes: [[0, c1Rewired]] })
  expect(run.transfers).toBe(0)
  run.pump()
  expect(run.frames.records.tags?.c1).toEqual({ Ticks: 2, Local: 2 })
  await run.step(1, 2)
  expect(run.frames.records.tags?.c1).toEqual({ Total: 3, Local: 3 })

  // Add a second counter and a brand-new passive custom OIP package live.
  const c2: SdkPart = { type: 'part', id: 'c2', packageId: counter.id, position: [3, 2, 0], rotationY: 0, params: { ticks: 'Second' } }
  const r1: SdkPart = { type: 'part', id: 'r1', packageId: rail.id, position: [0, 0, 2], rotationY: 0, params: { length: 2 } }
  await run.session.command({ type: 'update', scene: { ...scene, packages: [counter, rail], parts: [c1Rewired, c2, r1] } })
  expect(run.transfers).toBe(0)
  await run.step(2, 3)
  expect(run.frames.records.tags?.c1).toEqual({ Total: 5, Local: 5 })
  expect(run.frames.records.tags?.c2).toEqual({ Second: 2, Local: 2 })

  // Resize passive custom part live, then remove both added parts.
  const r1Wide: SdkPart = { ...r1, params: { length: 4 } }
  await run.session.command({ type: 'updatePatch', changes: [[2, r1Wide]] })
  expect(run.transfers).toBe(0)
  await run.step(1, 4)
  await run.session.command({ type: 'update', scene: { ...scene, packages: [counter, rail], parts: [c1Rewired] } })
  expect(run.transfers).toBe(0)

  // Add and remove a brand-new custom OIP cargo package live.
  const cargoPart: SdkPart = { type: 'part', id: 'tote1', packageId: tote.id, position: [0, 1, 0], rotationY: 0, params: {} }
  await run.session.command({ type: 'update', scene: { ...scene, packages: [counter, rail, tote], parts: [c1Rewired, cargoPart] } })
  expect(run.transfers).toBe(0)
  await run.step(40, 5)
  expect(run.frames.partIds).toEqual(['tote1'])
  await run.session.command({ type: 'update', scene: { ...scene, packages: [counter, rail, tote], parts: [c1Rewired] } })
  expect(run.transfers).toBe(0)
  await run.step(60, 6)
  expect(run.frames.partIds).toEqual([])
  await verify(run)
})

it('compiles a renamed and customized OIP unit load in linked Wasm without sandbox fallback', async () => {
  const manifest = JSON.parse(readFileSync('examples/parts/unit-load/rig.json', 'utf8'))
  const source = shippedBehavior('unit-load').replace('param courses: number = 3', 'param courses: number = 2')
  const customLoad = buildPackage({ ...manifest, id: 'local.unit-load', name: 'Custom Load' }, source)
  const scene: SceneJSON = {
    ...emptyScene(),
    packages: [customLoad, box, pallet],
    parts: [
      { type: 'part', id: 'load', packageId: customLoad.id, position: [0, 0, 0], rotationY: 0, params: { wrapped: true, loadId: 'L-7' } },
    ],
  }
  const run = await linked(scene)
  const frame = await run.step(100, 1)
  expect(run.transfers).toBe(0)
  expect(frame.stepStats).toMatchObject({ runtime: { kind: 'wasm' }, nativeSceneCompiled: true })
  expect(frame.count).toBe(11)
  await verify(run)
})
