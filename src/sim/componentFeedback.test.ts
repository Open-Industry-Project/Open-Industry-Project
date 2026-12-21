import { expect, it } from 'vitest'
import type { PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import initContacts from './contactModule'
import { create, destroy, stepDirect } from './embeddedBehavior'
import { SimWorld } from './world'

const contacts = await initContacts()
const manifest: PackageManifest = {
  id: 'test.local-drive', name: 'Local drive',
  geometry: { kind: 'rig', joints: [], links: [
    { name: 'deck', shape: { kind: 'box', size: [2, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true },
  ] },
}
const source = `definePart({
  params: {
    speed: { type: 'number', default: 1 },
    pitch: { type: 'number', default: 0.12 },
    ramp: { type: 'number', default: 0.1 },
    request: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Request' },
    permit: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Permit' },
    running: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Running' },
    distance: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Distance' },
    pulse: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Pulse' },
    sampled: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Sampled' },
  },
  components: [
    { kind: 'logic', name: 'command', outputs: {
      permit: ['input', 'request'], sampled: ['previous', 'pulse'],
    } },
    { kind: 'surfaceDrive', speedParam: 'speed', runFrom: 'permit', runningTagParam: 'running',
      accelTimeParam: 'ramp', decelTimeParam: 'ramp' },
    { kind: 'encoder', distanceTagParam: 'distance', pulseTagParam: 'pulse', pitchParam: 'pitch' },
  ],
})`

function sceneFor(script: string): SceneJSON {
  return { version: SCENE_VERSION, packages: [buildPackage(manifest, script)], parts: [
    { id: 'a', type: 'part', packageId: manifest.id, position: [0, 1, 0], rotationY: 0, params: { request: 'A' } },
    { id: 'b', type: 'part', packageId: manifest.id, position: [0, 1, 2], rotationY: 0, params: { request: 'B' } },
  ] }
}

it('uses the prior publication for self feedback in standalone SDK calls', () => {
  const handle = create(`definePart({
    params: { tick: { type: 'tag', dir: 'out', stType: 'INT', default: 'Tick' } },
    components: [{ kind: 'logic', name: 'count', outputs: { tick: ['+', ['previous', 'tick'], 1] } }],
  })`)
  try {
    for (let i = 1; i <= 3; i++) {
      const output = stepDirect(handle, { tags: { Tick: 99 }, driven: { Tick: true } }, 1 / 60)
      expect(output?.tags.Tick).toBe(i)
    }
  } finally { destroy(handle) }
})

it('rejects missing or ambiguous local writers at binding', () => {
  expect(() => sceneFor(source.replace("default: 'Permit'", "default: ''"))).toThrow(/one named output/)
  expect(() => sceneFor(source.replace("default: 'Permit'", "default: 'Running'"))).toThrow(/one named output/)
})

it('rejects a numeric encoder output used as a local drive command without logic', () => {
  expect(() => sceneFor(`definePart({
    params: {
      speed: { type: 'number', default: 1 },
      permit: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Signal' },
      distance: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Signal' },
    },
    components: [
      { kind: 'surfaceDrive', speedParam: 'speed', runFrom: 'permit' },
      { kind: 'encoder', distanceTagParam: 'distance' },
    ],
  })`)).toThrow(/Signal.*BOOL.*REAL/)
})

it('keeps same-named commands private and wakes a parked controller on the next encoder pulse', () => {
  const scene = sceneFor(source)
  const indexed = new SimWorld(contacts, scene, { hz: 60 })
  const reference = new SimWorld(contacts, scene, { hz: 60, signalMode: 'reference' })
  const awake = new SimWorld(contacts, scene, { hz: 60, wakeAllParts: true })
  const worlds = [indexed, reference, awake]
  try {
    for (const world of worlds) world.setBehaviorDrivenTags(['A', 'B', 'Permit', 'Pulse'])
    let previous = indexed.frame().tags
    let parked = false, pulsed = false
    for (let step = 0; step < 80; step++) {
      for (const world of worlds) {
        world.setBehaviorInputTags({ A: step < 28, B: step >= 40 && step < 65, Permit: true, Pulse: true })
        world.step()
      }
      const plan = indexed['bus'].plan
      expect(plan.devices.count).toBe(2)
      expect(plan.drives!.ir.ramp[0]).not.toBe(plan.drives!.ir.ramp[1])
      const frame = indexed.frame()
      for (const other of [reference, awake]) {
        const expected = other.frame()
        expect(frame.tags, 'tags at ' + step).toEqual(expected.tags)
        expect(frame.conveyorSpeeds, 'speeds at ' + step).toEqual(expected.conveyorSpeeds)
      }
      for (const id of ['a', 'b']) {
        expect(frame.tags![id]!.Sampled).toBe(previous?.[id]?.Pulse ?? false)
      }
      if (step === 0) expect(frame.tags!.a!.Running).toBe(false)
      if (step === 1) expect(frame.values!.a!.speed).toBeCloseTo(1 / 6)
      if (step > 6 && step < 28) {
        expect(frame.tags!.a!.Running).toBe(true)
        expect(frame.tags!.b!.Running).toBe(false)
        parked ||= indexed['parts']['callCount'] === 0
        pulsed ||= frame.tags!.a!.Sampled === true
      }
      previous = frame.tags
    }
    expect(parked && pulsed).toBe(true)
  } finally { for (const world of worlds) world.dispose() }
})

it('restores queued drive commands and samples the previous numeric output after a live edit', () => {
  const script = source.replace("['previous', 'pulse']", "['>', ['previous', 'distance'], 0]")
  const indexed = new SimWorld(contacts, sceneFor(script), { hz: 60 })
  const worlds = [indexed]
  try {
    indexed.setBehaviorDrivenTags(['A', 'B'])
    indexed.setBehaviorInputTags({ A: true, B: false })
    indexed.step()
    const point = indexed.captureContactTrial()!
    try { worlds.push(point.restore()) } finally { point.dispose() }
    const edited = buildPackage(manifest, script.replace("['input', 'request']", "['not', ['input', 'request']]"))
    for (let i = 1; i < 30; i++) {
      for (const world of worlds) {
        if (i === 4) world.reloadPackage(edited)
        world.step()
      }
      const frame = indexed.frame()
      expect(frame.tags).toEqual(worlds[1]!.frame().tags)
      expect(frame.tags!.a!.Sampled).toBe(i > 1)
      expect(frame.tags!.b!.Sampled).toBe(i > 5)
      if (i === 4) expect(frame.values!.a!.speed).toBeCloseTo(4 / 6)
      if (i === 5) expect(frame.values!.a!.speed).toBeCloseTo(3 / 6)
      expect(indexed.componentState()).toEqual(worlds[1]!.componentState())
      expect(indexed.stateHash()).toEqual(worlds[1]!.stateHash())
    }
  } finally { for (const world of worlds) world.dispose() }
})
