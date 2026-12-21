/// <reference types="node" />
import { shippedBehavior } from './shippedParts.node'
import { readFileSync } from 'node:fs'
import initContacts from './contactModule'
import { afterEach, expect, it, vi } from 'vitest'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { createKinematicBoxQuat, destroyBody } from './bodyFactory'
import { buildPackage } from './buildPackage'
import { castBeamRows, type BeamEmitter } from './cargoSensing'
import { SimWorld } from './world'

const J = await initContacts()
const dir = 'examples/parts/box/'
const box = buildPackage(JSON.parse(readFileSync(dir + 'rig.json', 'utf8')), shippedBehavior('box'))
const eye = buildPackage({
  id: 'lab.parcel-eye', name: 'Photo eye',
  geometry: { kind: 'rig', links: [
    { name: 'lens', shape: { kind: 'box', size: [.04, .04, .04] }, offset: [0, 0, 0], beam: { range: 3 } },
  ], joints: [] },
}, "definePart({ react(ctx){ ctx.writeTag('Seen', ctx.sense('lens').hit) } })")

function line(x: number, y: number, reference: boolean, centerY = 2) {
  registerPackage(box)
  registerPackage(eye)
  const bag = createSdkPart(box, 'parcel', [0, centerY, 0], 0)
  Object.assign(bag.params, { cargoModel: 'softParcel', height: .3, mass: 2 })
  const sensor = createSdkPart(eye, 'eye', [x, y, -1], 0)
  return new SimWorld(J, { version: SCENE_VERSION, packages: [box, eye], parts: [bag, sensor] }, {
    hz: 120, benchReferenceSensors: reference,
  })
}
afterEach(() => clearPackages())

it('detects the bulge from a moving plate and clears on release', () => {
  const world = line(-.312, .1, false, .25)
  const bodies = world['bodyInterface']
  const plate = createKinematicBoxQuat(bodies, .5, .08, .5, [0, .55, 0], [0, 0, 0, 1], .3)
  try {
    for (let i = 1; i <= 600; i++) {
      const height = .2 + .27 * Math.min(1, Math.max(0, Math.abs(i / 120 - 2.5) - .5))
      bodies.move(plate.id, [0, height + .08, 0], [0, 0, 0, 1])
      world.step()
      if (i === 120 || i === 300 || i === 600) {
        expect(world.behaviorTagWrites().Seen).toBe(i === 300)
        if (i === 300) expect(world.frame(true).positions[0]! - .3).toBeGreaterThan(-.312)
      }
    }
  } finally {
    destroyBody(bodies, plate)
    world.dispose()
  }
})

it.each([false, true])('sees a rigid box past a rounded parcel corner (reference %s)', reference => {
  const world = line(.295, 2.14, reference)
  try {
    const rear = world.spawnBoxAt(.295, 2.14, .8, .1, .1, .1)
    world.step()
    expect(world.frame().beamHits!.eye!.lens!.distance).toBeCloseTo(1.7, 5)
    expect(world['sensors'].lastBeamHit.box?.id).toBe(rear)
    expect(world.behaviorTagWrites().Seen).toBe(true)
    const bag = world['cargo'].boxes[0]!
    world.pinBody(bag.id, true)
    world.step()
    expect(world['sensors'].lastBeamHit.box?.id).toBe(bag.id)
    world.pinBody(bag.id, false)
    world.step()
    world.step()
    expect(world['sensors'].lastBeamHit.box?.id).toBe(rear)
  } finally { world.dispose() }
})

it.each([false, true])('chooses the closer surface across motion models (reference %s)', reference => {
  const world = line(0, 2, reference)
  try {
    world.spawnBoxAt(0, 2, .8, .1, .1, .1)
    world.step()
    const frame = world.frame()
    expect(frame.beamHits!.eye!.lens!.distance).toBeCloseTo(.8, 5)
    expect(world['sensors'].lastBeamHit.box?.id).toBe(frame.ids[0])
    const front = world.spawnBoxAt(0, 2, -.5, .1, .1, .1)
    world.step()
    expect(world.frame().beamHits!.eye!.lens!.distance).toBeCloseTo(.4, 5)
    expect(world['sensors'].lastBeamHit.box?.id).toBe(front)
    // Starting inside both shapes gives a zero-distance tie.
    world.spawnBoxAt(0, 2, 0, .1, .1, .1)
    const sensors = world['sensors']
    expect(sensors.castBeam([0, 2, 0], [0, 0, 1], 1).distance).toBe(0)
    expect(sensors.lastBeamHit.box?.id).toBe(frame.ids[0])
  } finally { world.dispose() }
})

it.each([false, true])('wakes a clear eye when only the parcel surface moves (reference %s)', reference => {
  const world = line(.34, 2, reference)
  try {
    const cargo = world['cargo']
    const bag = cargo.boxes[0]!
    world['bodyInterface'].enable(bag.body.id, false)
    const sensors = world['sensors']
    for (let i = 0; i < 8; i++) world.step()
    expect(world.behaviorTagWrites().Seen).toBe(false)
    const before = world.frame(true)
    expect(sensors.castBeam([0, 2, 0], [1, 0, 0], .01).distance).toBe(0)
    const vertices = before.deformations![0]!.positions.slice()
    function stretch(factor: number) {
      for (let i = 0; i < vertices.length; i += 3) vertices[i] = vertices[i]! * factor
      world['bodyInterface'].writeMesh(bag.body.id, vertices)
      cargo.parcels.invalidate()
      world.step()
    }
    stretch(1.3)
    const after = world.frame(true)
    expect(after.positions).toEqual(before.positions)
    expect(after.quats).toEqual(before.quats)
    expect(world.behaviorTagWrites().Seen).toBe(true)
    expect(sensors.lastBeamHit.box?.id).toBe(bag.id)
    const distance = after.beamHits!.eye!.lens!.distance
    expect(distance).toBeGreaterThan(.8)
    expect(distance).toBeLessThan(1)
    expect(sensors.castBeam([.34, 2, -1], [0, 0, 1], distance - .001).hit).toBe(false)
    stretch(1 / 1.3)
    expect(world.behaviorTagWrites().Seen).toBe(false)
  } finally { world.dispose() }
})

it('shares the solver surface with every ray across heap growth, deformation and a changing layout', () => {
  registerPackage(box)
  const parts = Array.from({ length: 6 }, (_, i) => {
    const part = createSdkPart(box, 'bag' + i, [0, 2, i], 0)
    Object.assign(part.params, { cargoModel: 'softParcel', height: .3, mass: 2 })
    return part
  })
  const world = new SimWorld(J, { version: SCENE_VERSION, packages: [box], parts })
  try {
    const cargo = world['cargo']
    const sensors = world['sensors']
    const batch = sensors.native!
    const emitters = Array.from({ length: 1024 }, (_, i): BeamEmitter => ({
      name: 'ray' + i, origin: [.35 * Math.sin(i), 2 + .16 * Math.sin(i * 11), i % 9 ? -1 : 0],
      dir: [i % 4 ? 0 : .01, 0, i % 4 ? 1 : Math.sqrt(.9999)], range: 12, axis: [0, 0, 1],
    }))
    const groups = new Map([['eye', emitters]])
    const first = cargo.boxes[0]!
    const body = world['bodyInterface']
    const mesh = world.frame(true).deformations![0]!.positions.slice()
    for (let i = 0; i < mesh.length; i++) mesh[i] = mesh[i]! + .01 * Math.sin(i)
    body.writeMesh(first.key, mesh)
    cargo.parcels.invalidate()
    world.spawnBoxAt(.2, 2, -.4, .06, .08, .08)
    world.spawnBoxAt(0, 2, 0, .05, .05, .05)
    const check = () => {
      batch.prepare(1, groups, [])
      batch.begin(false, () => {})
      const rigid: number[] = [], soft: number[] = []
      // An allocation can grow memory between a broadcast and a part's read.
      J.memory.grow(1)
      for (const [i, e] of emitters.entries()) {
        const hit: typeof sensors.lastBeamHit = { box: null }
        const reading = batch.cast(e, hit)
        const expected = sensors.castBeam(e.origin, e.dir, e.range)
        expect(reading).toEqual(expected)
        expect(hit.box?.id).toBe(sensors.lastBeamHit.box?.id)
        if (hit.box) {
          const single = castBeamRows(e.origin, e.dir, e.range, cargo.boxes, cargo.stepSnapshot(), null, null)
          if (single.hit) rigid.push(i)
          else soft.push(i)
        }
      }
      expect([...batch['blocked'].subarray(1)]).toEqual([...rigid, ...soft])
    }
    check()
    world.pinBody(first.id, true)
    world.pinBody(first.id, false)
    world.step()
    check()
    expect(world.frame().deformations).toHaveLength(6)
  } finally { world.dispose() }
})

it('borrows a complete parcel sample and keeps published surfaces alive across edits', () => {
  registerPackage(box)
  const parts = Array.from({ length: 5 }, (_, i) => {
    const part = createSdkPart(box, 'bag' + i, [0, 2, i], 0)
    Object.assign(part.params, { cargoModel: 'softParcel', height: .3, mass: 2 })
    return part
  })
  const world = new SimWorld(J, { version: SCENE_VERSION, packages: [box], parts })
  try {
    const requests = { links: [], lamps: [], beams: [] }
    const direct = world.bindMotion({ ...requests, borrowUntilStep: true })
    const slow = world.bindMotion(requests)
    const bodies = world['bodyInterface']
    const read = bodies.borrowMeshes.bind(bodies)
    // Grow between reading the two pose columns and the surface vertices.
    const grow = vi.spyOn(bodies, 'borrowMeshes').mockImplementationOnce((boxes, stride) => {
      J.memory.grow(1)
      return read(boxes, stride)
    })
    const initial = direct.read()
    grow.mockRestore()
    const retained = world.frame(true)
    const sample = slow.read()
    const original = retained.deformations!.map(d => d.positions.slice())
    const id = retained.deformations![1]!.id
    expect(initial.positions.buffer).toBe(J.memory.buffer)
    expect(initial.quats.buffer).toBe(J.memory.buffer)
    expect(initial.deformations).toEqual(retained.deformations)
    expect(initial.deformations!.every(d => d.positions.buffer === J.memory.buffer)).toBe(true)
    expect(sample.deformations).toEqual(retained.deformations)
    expect(sample.deformations![0]!.positions.buffer).not.toBe(J.memory.buffer)
    expect(new Set(retained.deformations!.map(d => d.positions.buffer)).size).toBe(1)
    const hash = world.stateHash()
    J.memory.grow(1)
    expect(direct.read().deformations).toEqual(retained.deformations)
    expect(world.stateHash()).toBe(hash)
    const cargo = world['cargo']
    cargo.placeBody(cargo.boxes[0]!.body.id, [1, 2, 0], null)
    expect(direct.read().deformations![0]!.positions[0]).toBeCloseTo(original[0]![0]! + 1)
    world.pinBody(id, true)
    const held = direct.read()
    expect(held.deformations!.map(d => d.id)).toEqual(retained.deformations!.filter(d => d.id !== id).map(d => d.id))
    world.pinBody(id, false)
    world.step()
    const released = direct.read()
    expect(released.deformations!.at(-1)!.id).toBe(id)
    expect(released.deformations).toEqual(world.frame().deformations)
    expect(released.deformations).not.toEqual(sample.deformations)
    expect(retained.deformations!.map(d => d.positions)).toEqual(original)
    expect(sample.deformations!.map(d => d.positions)).toEqual(original)
  } finally { world.dispose() }
})
