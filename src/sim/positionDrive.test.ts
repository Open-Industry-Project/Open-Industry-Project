import { expect, it } from 'vitest'
import type { PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import initContacts from './contactModule'
import { SimulationEngine } from './engine'
import { feederScene } from './fixtures/oipFeeder'
import { resumeCheckpoint } from './reproduce'
import { validatePart } from './validatePart'
import { SimWorld } from './world'

const manifest: PackageManifest = {
  id: 'test.axis', name: 'Axis',
  geometry: { kind: 'rig',
    links: [{ name: 'head', shape: { kind: 'frame' }, offset: [0, 0, 0] }],
    joints: [{ name: 'slide', link: 'head', type: 'prismatic', axis: [1, 0, 0], min: -1, max: 1 }],
  },
}

const source = `oip Axis {
  param speed: number = 15;
  input demand: real = "Target";
  output actual: real = "Actual";
  output arrived: bool = "Done";
  component positionDrive { joint: "slide", min: -1, max: 1, speedParam: "speed",
    targetTagParam: "demand", inPositionTagParam: "arrived" };
  write actual = position("slide");
}`

function axisScene(script: string): SceneJSON {
  const pkg = buildPackage(manifest, script)
  return { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} },
  ] }
}

it.each([
  ['max: 1', 'max: 2', /limits/],
  ['min: -1', 'min: 1', /min below max/],
  ['number = 15', 'number = 0', /positive/],
  ['targetTagParam: "demand",', '', /targetFrom/],
  ['speedParam: "speed"', 'speedParam: "speed", travelTimeParam: "speed"', /exactly one/],
  ['targetTagParam: "demand"', 'targetFrom: "arrived"', /REAL/],
] as const)('rejects invalid position drive field %s', (before, after, message) => {
  const result = validatePart(manifest, source.replace(before, after))
  expect(result.diagnostics.map(d => d.message).join(' ')).toMatch(message)
})

it.each(['indexed', 'reference'] as const)('follows fractional commands, reverses, clips and holds when disconnected in %s', async signalMode => {
  const world = new SimWorld(await initContacts(), axisScene(source), { hz: 60, signalMode })
  try {
    world.setBehaviorDrivenTags(['Target'])
    for (const [target, actual, done] of [
      [0.375, 0.25, false], [0.375, 0.375, true], [0.375, 0.375, true],
      [-0.125, 0.125, false], [-0.125, -0.125, true], [2, 0.125, false],
      [2, 0.375, false], [2, 0.625, false], [2, 0.875, false], [2, 1, false],
      [1, 1, true], [undefined, 1, false],
    ] as const) {
      if (target === undefined) world.setBehaviorDrivenTags([])
      else world.setBehaviorInputTags({ Target: target })
      world.step()
      expect(world.frame().joints!.p!.slide).toBe(actual)
      expect(world.behaviorTagWrites()).toMatchObject({ Actual: actual, Done: done })
    }
  } finally { world.dispose() }
})

it('reads an OIP target from the preceding step after an idle period', async () => {
  const script = source.replace('targetTagParam: "demand"', 'targetFrom: "setpoint"')
    .replace('write actual', 'output setpoint: real = "Setpoint"; write setpoint = demand; write actual')
  const world = new SimWorld(await initContacts(), axisScene(script), { hz: 60 })
  try {
    world.setBehaviorDrivenTags(['Target'])
    for (const [target, actual] of [[0, 0], [0, 0], [1, 0], [1, 0.25], [0, 0.5], [0, 0.25], [0, 0]] as const) {
      world.setBehaviorInputTags({ Target: target })
      world.step()
      expect(world.behaviorTagWrites()).toMatchObject({ Actual: actual, Setpoint: target })
    }
  } finally { world.dispose() }
})

it('preserves a moving axis across a speed edit and checkpoint restore', async () => {
  const contacts = await initContacts()
  const engine = new SimulationEngine(contacts, axisScene(source), { hz: 60, recordInputs: true })
  try {
    engine.input({ type: 'setDrivenTags', tags: ['Target'] })
    engine.input({ type: 'setTags', tags: { Target: 1 } })
    engine.step()
    expect(engine.world.behaviorTagWrites().Actual).toBe(0.25)
    const pkg = buildPackage(manifest, source.replace('number = 15', 'number = 7.5'))
    const point = engine.nativeCheckpoint()!
    const copy = point.restore()
    try {
      for (const run of [engine, copy]) {
        run.input({ type: 'reloadPackage', pkg })
        run.step()
        expect(run.world.behaviorTagWrites()).toMatchObject({ Actual: 0.375, Done: false })
      }
    } finally { copy.dispose(); point.dispose() }
    const replay = resumeCheckpoint(contacts, engine.checkpoint())
    try {
      replay.step()
      expect(replay.world.behaviorTagWrites()).toMatchObject({ Actual: 0.5, Done: false })
    } finally { replay.dispose() }
  } finally { engine.dispose() }
})

it.each([true, false])('measures actual grip one step after close and release with cargo=%s', async cargo => {
  const { scene, source: feeder } = feederScene('oip', 'carrying')
  const pkg = buildPackage({ id: feeder.id, name: 'Hand', geometry: feeder.geometry }, `oip Hand {
    input close: bool = "Close";
    output held: bool = "Held";
    component gripper { gripper: "hand", tagParam: "close", holdingTagParam: "held" };
  }`)
  scene.packages = scene.packages!.map(p => p.id === pkg.id ? pkg : p)
  scene.parts = scene.parts.filter(p => p.id === 'p' || (p.id === 'picked' && cargo))
    .map(p => p.id === 'p' ? { ...p, position: [1, 0, 0] } : p)
  const world = new SimWorld(await initContacts(), scene, { hz: 60 })
  try {
    world.setBehaviorDrivenTags(['Close'])
    for (const [close, held] of [[true, false], [true, cargo], [true, cargo], [false, cargo], [false, false]] as const) {
      world.setBehaviorInputTags({ Close: close })
      world.step()
      expect(world.behaviorTagWrites().Held).toBe(held)
    }
  } finally { world.dispose() }
})
