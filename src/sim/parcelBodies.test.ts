/// <reference types="node" />
import { readFileSync } from 'node:fs'
import initContacts from './contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import { cargoView } from '../core/frame'
import { LiveFrameDecoder } from '../core/live/liveFrameWire'
import { PARCEL_VERTICES, parcelRestPositions } from '../core/parcelMesh'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { qApply, type Quat } from '../core/rig/rigPose'
import { createSdkPart } from '../core/scene/scene'
import { box, parcelScene as scene, parcelProbe, parcelSteps } from './fixtures/parcelGrip'
import { createKinematicBoxQuat, destroyBody } from './bodyFactory'
import { buildPackage } from './buildPackage'
import { contactFactory, SimulationEngine } from './engine'
import { EngineRecording } from './engineRecording'
import { LAYER_MOVING } from './layers'
import { reproduce, resumeCheckpoint } from './reproduce'
import { RigidWorld } from './rigidWorld'
import { shippedBehavior } from './shippedParts.node'
import { createSoftParcel, readSoftParcel } from './softParcel'
import { stateAt } from './stateAt'
import { linked } from './fixtures/linkedWorld'
import { analyzeRecording } from './replayAnalysis'
import { SimWorld } from './world'

const J = await initContacts()

afterEach(() => clearPackages())

it('publishes multiple parcels in one block that can detach without changing the world', () => {
  const project = scene()
  const extra = createSdkPart(box, 'second', [2, .6, 0], 0)
  Object.assign(extra.params, { cargoModel: 'softParcel', height: .3, mass: 2 })
  const world = new SimWorld(J, { ...project, parts: [...project.parts, extra] }, { hz: 120 })
  try {
    world.step()
    const hash = world.stateHash()
    const shells = world.frame(true).deformations!
    const a = shells[0]!.positions, b = shells[1]!.positions
    expect(shells).toHaveLength(2)
    expect(a.buffer).toBe(b.buffer)
    expect(b.byteOffset).toBe(a.byteLength)
    expect(b.length).toBe(PARCEL_VERTICES * 3)
    expect(b[0]! - a[0]!).toBeGreaterThan(1)
    const retained = structuredClone(shells, { transfer: [a.buffer] })
    expect(b.byteLength).toBe(0)
    expect(world.stateHash()).toBe(hash)
    expect(world.frame().deformations).toEqual(retained)
  } finally { world.dispose() }
})

function stack(hz: number) {
  registerPackage(box)
  const bag = createSdkPart(box, 'parcel', [0, .16, 0], 0)
  Object.assign(bag.params, { cargoModel: 'softParcel', length: .6, height: .3, width: .4, mass: 2 })
  return new SimWorld(J, { version: SCENE_VERSION, packages: [box], parts: [bag] }, { hz })
}

function traceSteps(world: SimWorld) {
  const solver = world['bodyInterface']
  const step = solver.step.bind(solver)
  const counts: number[] = []
  Object.defineProperty(solver, 'step', { value(dt: number) {
    const flags = step(dt)
    counts.push(solver.collisionPasses)
    return flags
  } })
  return counts
}

it.each([60, 120])('keeps a falling rigid box stacked on a soft parcel at %i Hz', hz => {
  const world = stack(hz)
  try {
    const counts = traceSteps(world)
    world.spawnBoxAt(0, .7, 0, .175, .05, .125, 0, .75)
    for (let i = 0; i < 4 * hz; i++) world.step()
    const p = world.frame().positions
    expect(p[4]).toBeGreaterThan(.25)
    expect(p[4]).toBeLessThan(.4)
    expect(Math.abs(p[3]! - p[0]!)).toBeLessThan(.1)
    expect(Math.abs(p[5]! - p[2]!)).toBeLessThan(.08)
    expect(counts).toHaveLength(4 * hz)
    expect(counts[0]).toBe(1)
    expect(counts.at(-1)).toBe(360 / hz)
    world['cargo'].removeBox(1)
    world.step()
    expect(counts.at(-1)).toBe(1)
    expect(world.physicsErrors.flags).toBe(0)
  } finally { world.dispose() }
})

it('substeps a moving press near a parcel and uses a single rigid step when it stops', () => {
  const world = stack(120)
  const bodies = world['bodyInterface']
  const plate = createKinematicBoxQuat(bodies, .5, .05, .5, [0, .4, 0], [0, 0, 0, 1], .3)
  try {
    const counts = traceSteps(world)
    world.step()
    bodies.move(plate.id, [0, .35, 0], [0, 0, 0, 1])
    world.step()
    bodies.sleep(plate.id)
    world.step()
    expect(counts).toEqual([1, 3, 1])
  } finally {
    destroyBody(bodies, plate)
    world.dispose()
  }
})

it('keeps one collision step on a rigid line even during an impact', () => {
  const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] }, { hz: 60 })
  try {
    const counts = traceSteps(world)
    world.spawnBoxAt(0, .16, 0, .3, .15, .2, 0, 2)
    world.spawnBoxAt(0, .7, 0, .175, .05, .125, 0, .75)
    for (let i = 0; i < 60; i++) world.step()
    expect(counts).toEqual(Array(60).fill(1))
  } finally { world.dispose() }
})

it.each([60, 120])('publishes loose parcels with ordinary boxes at %i Hz', hz => {
  const project = scene()
  expect(cargoView(project.parts[0]!)?.softParcel).toBeUndefined()
  expect(cargoView(project.parts[1]!)?.softParcel).toBe(true)
  const world = new SimWorld(J, project, { hz })
  try {
    const start = world.frame(true)
    expect(start.deformations).toHaveLength(1)
    const first = start.deformations![0]!
    expect(first.id).toBe(start.ids[1])
    expect(first.positions).toHaveLength(PARCEL_VERTICES * 3)
    const original = first.positions.slice()
    for (let i = 0; i < hz; i++) world.step()
    const end = world.frame(true)
    expect(first.positions).toEqual(original)
    const particles = end.deformations![0]!.positions
    expect(particles.every(Number.isFinite)).toBe(true)
    expect(end.positions[4]).toBeCloseTo(.15, 1)
    const bottom = Math.min(...particles.filter((_, i) => i % 3 === 1))
    expect(bottom).toBeGreaterThan(-.005)
    expect(bottom).toBeLessThan(.02)
    expect(world.cargoVelocities().velocities.every(Number.isFinite)).toBe(true)
    expect(world.physicsErrors.flags).toBe(0)
    expect(world.cargoContacts().size).toBeGreaterThan(0)
  } finally { world.dispose() }
})

it('preserves ID through a pin, a drag, release, join and split', () => {
  const world = new SimWorld(J, scene(), { hz: 120 })
  try {
    world.step()
    const id = world.frame().ids[1]!
    expect(world.pinBody(id, true)).toBe(true)
    world.moveBody('parcel', [1, 1, 0], null)
    world.step()
    expect(world.frame().deformations).toBeUndefined()
    expect(world.frame().positions[3]).toBeCloseTo(1)
    expect(world.pinBody(id, false)).toBe(true)
    world.step()
    expect(world.frame().deformations?.[0]?.id).toBe(id)
    const unit = world['cargo'].joinRows([0, 1])!
    expect(unit).not.toBeNull()
    world.step()
    expect(world.frame().deformations).toBeUndefined()
    world['cargo'].splitUnit(unit)
    world.step()
    expect(world.frame().deformations?.[0]?.id).toBe(id)
    world['cargo'].removeBox(1)
    world.step()
    expect(world.frame().deformations).toBeUndefined()
    expect(world['cargo'].parcels.any).toBe(false)
  } finally { world.dispose() }
})

it('replays a soft scene from inputs and checks the mesh state', () => {
  const engine = new SimulationEngine(J, scene(), { hz: 60, recordInputs: true })
  try {
    for (let i = 0; i < 90; i++) engine.step()
    expect(engine.nativeCheckpoint()).toBeNull()
    const branch = resumeCheckpoint(J, engine.checkpoint())
    try {
      for (let i = 0; i < 20; i++) { engine.step(); branch.step() }
      expect(branch.world.stateHash()).toBe(engine.world.stateHash())
      expect(branch.world.frame().deformations).toEqual(engine.world.frame().deformations)
    } finally { branch.dispose() }
  } finally { engine.dispose() }
})

it('matches linked and script replay when a pin, grab and carry exchange a parcel', async () => {
  const project = scene()
  const run = await linked(project)
  for (const [i, { inputs, steps }] of parcelSteps.entries()) {
    for (const input of inputs) await run.session.command(input)
    await run.step(steps, i + 1)
  }
  const log = await run.readRun(parcelSteps.length + 1)
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
  const reference = stateAt(contactFactory(J), log, parcelProbe)
  expect(reference.states.every(s => s.verified)).toBe(true)
  expect(await analyzeRecording(log, parcelProbe)).toEqual(reference)
  const bodies = reference.states.map(s => (s.cargo as { bodies: { id: number; shellBounds?: unknown }[] }).bodies[0]!)
  expect(bodies.map(b => b.id)).toEqual([2, 2, 2, 2, 2, 2, 2])
  expect(bodies.map(b => !!b.shellBounds)).toEqual([true, true, false, false, false, true, true])
})

it('exports parcel motion through a grip and release in a replayable recording', async () => {
  const engine = new SimulationEngine(J, scene(), { hz: 60, recordInputs: true })
  try {
    const capture = new EngineRecording(engine)
    const bodyId = engine.world.frame().ids[1]!
    const expected = Array.from({ length: 6 }, (_, i) => {
      if (i === 1) engine.input({ type: 'grabBody', bodyId })
      if (i === 2) engine.input({ type: 'releaseBody', bodyId })
      for (let tick = 0; tick < 10; tick++) engine.step()
      capture.sample()
      return engine.world.frame().deformations
    })
    expect(expected.map(rows => rows?.[0]?.id)).toEqual([bodyId, undefined, bodyId, bodyId, bodyId, bodyId])
    const [header, ...packets] = capture.file('test', true)
    const data = JSON.parse(new TextDecoder().decode(header))
    expect(data.lengths).toEqual(packets.map(p => p.length))
    const decoder = new LiveFrameDecoder()
    const probe = { times: data.times, include: { cargo: true }, cargo: [bodyId] }
    const reference = stateAt(contactFactory(J), data.replay.log, probe)
    expect(await analyzeRecording(data.replay.log, probe)).toEqual(reference)
    const { states } = reference
    for (const [i, packet] of packets.entries()) {
      expect(decoder.apply(packet)).toBe('applied')
      expect(decoder.frame().deformations).toEqual(expected[i])
      const bounds = decoder.shellBounds(bodyId)
      expect(!!bounds).toBe(!!expected[i])
      const { bodies } = states[i]!.cargo as { bodies: Record<string, unknown>[] }
      expect(bodies[0]!.id).toBe(bodyId)
      expect(bodies[0]!.shellBounds).toEqual(bounds)
    }
    expect(reproduce(contactFactory(J), data.replay.log)).toMatchObject({ step: 60, mismatch: null, checked: 1 })
  } finally { engine.dispose() }
})

describe('soft parcel shell', () => {
  it.each([
    { hz: 60, mass: .5, half: [.15, .08, .12] as const },
    { hz: 120, mass: 7, half: [.45, .2, .3] as const },
  ])('releases a rotated $mass kg parcel with world speed at $hz Hz', ({ hz, mass, half }) => {
    const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] }, { hz })
    const bodies = world['bodyInterface']
    const y = half[1] + .1
    const turn = Math.SQRT1_2
    const parcel = createSoftParcel(bodies, half, mass, [2, y, -1], [0, turn, 0, turn], .35, LAYER_MOVING, [1, 0, .5])!
    try {
      expect(1 / parcel.mass).toBeCloseTo(1 / mass, 4)
      expect(parcel.friction).toBeCloseTo(.35)
      expect(parcel.linear[0]).toBeCloseTo(1)
      const rest = parcelRestPositions(half)
      const first = readSoftParcel(parcel)
      for (let i = 0; i < rest.length; i += 3) {
        expect(first[i]).toBeCloseTo(2 + rest[i + 2]!, 5)
        expect(first[i + 1]).toBeCloseTo(y + rest[i + 1]!, 5)
        expect(first[i + 2]).toBeCloseTo(-1 - rest[i]!, 5)
      }
      world.step()
      expect((parcel.position[0] - 2) * hz).toBeCloseTo(1, 1)
      expect((parcel.position[2] + 1) * hz).toBeCloseTo(.5, 1)
      for (let i = 1; i < hz * 3; i++) world.step()
      const final = readSoftParcel(parcel)
      const ys = final.filter((_, i) => i % 3 === 1)
      expect(Math.min(...ys)).toBeGreaterThanOrEqual(-.001)
      expect(Math.min(...ys)).toBeLessThan(.01)
      expect(Math.max(...ys)).toBeCloseTo(2 * half[1], 1)
      expect(Math.min(...first.filter((_, i) => i % 3 === 1))).toBeCloseTo(.1, 5)
      const vertices = bodies.readMesh(parcel.id, new Float32Array(final.length), true)
      const { center, rotation } = parcel
      for (let i = 0; i < PARCEL_VERTICES; i++) {
        const p = qApply(rotation, [vertices[i * 3]!, vertices[i * 3 + 1]!, vertices[i * 3 + 2]!])
        expect(final[3 * i]).toBeCloseTo(center[0] + p[0], 5)
        expect(final[3 * i + 1]).toBeCloseTo(center[1] + p[1], 5)
        expect(final[3 * i + 2]).toBeCloseTo(center[2] + p[2], 5)
      }
    } finally {
      destroyBody(bodies, parcel)
      world.dispose()
    }
  })

  it.each([60, 120])('keeps the shell between a moving plate and the floor at $0 Hz', hz => {
    const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] }, { hz })
    const bodies = world['bodyInterface']
    const parcel = createSoftParcel(bodies, [.3, .15, .2], 2, [0, .25, 0], [0, 0, 0, 1], .2, LAYER_MOVING)!
    const plate = createKinematicBoxQuat(bodies, .5, .08, .5, [0, .55, 0], [0, 0, 0, 1], .3)
    try {
      expect(() => readSoftParcel(plate)).toThrow(/rigid/)
      for (let i = 1; i <= 5 * hz; i++) {
        const height = .2 + .27 * Math.min(1, Math.max(0, Math.abs(i / hz - 2.5) - .5))
        bodies.move(plate.id, [0, height + .08, 0], [0, 0, 0, 1])
        expect(bodies.step(1 / hz)).toBe(0)
        const ys = readSoftParcel(parcel).filter((_, j) => j % 3 === 1)
        expect(Math.min(...ys)).toBeGreaterThanOrEqual(-.001)
        expect(Math.max(...ys)).toBeLessThan(height + .001)
        if (i === 3 * hz) expect(Math.max(...ys)).toBeCloseTo(.197, 2)
        if (i === 5 * hz) expect(Math.max(...ys)).toBeGreaterThan(.28)
      }
    } finally {
      destroyBody(bodies, parcel)
      destroyBody(bodies, plate)
      world.dispose()
    }
  })
})

describe('parcel contact', () => {
  const identity: Quat = [0, 0, 0, 1]
  const dt = 1 / 120

  function parcel(world: RigidWorld, y: number, x = 0, z = 0) {
    return createSoftParcel(world, [.3, .15, .2], 2, [x, y, z], identity, .5, LAYER_MOVING)
  }

  function floor(world: RigidWorld) {
    return world.add({ kind: 'fixed', shape: [{ kind: 'box', half: [4, .1, 4] }],
      position: [0, -.1, 0], rotation: identity, friction: .5 })
  }

  function step(world: RigidWorld, ticks: number) {
    let errors = 0
    for (let i = 0; i < ticks; i++) errors |= world.step(dt)
    expect(errors).toBe(0)
  }

  it('keeps falling parcels stable across the facility and after a body slot is reused', () => {
    const world = new RigidWorld(J)
    try {
      const center = parcel(world, 5)
      const middle = parcel(world, 5, -3, 4)
      const far = parcel(world, 5, 260, 470)
      world.remove(middle)
      const near = parcel(world, 5, 2.55, 2)
      expect(near.id).not.toBe(middle.id)
      step(world, 60)
      for (const [item, x, z] of [[center, 0, 0], [near, 2.55, 2], [far, 260, 470]] as const) {
        expect(item.position[0]).toBeCloseTo(x, 4)
        expect(item.position[2]).toBeCloseTo(z, 4)
        expect(item.position[1]).toBeCloseTo(5 - 9.81 * .5 ** 2 / 2, 2)
        expect(item.linear[0]).toBeCloseTo(0, 4)
        expect(item.linear[2]).toBeCloseTo(0, 4)
        expect(item.linear[1]).toBeCloseTo(-9.81 * .5, 2)
      }
      world.place(far.id, [10, 3, 10], identity)
      world.gravity(far.id, 0)
      world.velocity(far.id, [0, 0, 0])
      world.impulse(far.id, [2, 0, 0])
      step(world, 30)
      expect(far.position[0]).toBeCloseTo(10.25, 3)
      expect(far.position[1]).toBeCloseTo(3, 3)
      expect(readSoftParcel(far).every(Number.isFinite)).toBe(true)
    } finally { world.dispose() }
  })

  it('reports both sides of soft contact and keeps two parcels stacked', () => {
    const world = new RigidWorld(J)
    try {
      const base = floor(world)
      const first = parcel(world, .16)
      const next = parcel(world, .52)
      step(world, 360)
      expect(next.position[1]).toBeGreaterThan(.37)
      expect(next.position[1]).toBeLessThan(.47)
      expect(Math.abs(next.linear[1])).toBeLessThan(.06)
      expect(world.touching(first.id, base.id)).toBe(true)
      expect(world.touching(next.id, first.id)).toBe(true)
      expect(world.touching(first.id, next.id)).toBe(true)
      expect(world.normalImpulses(base.id).some(hit => hit.id === first.id && hit.normal[1] < -.95)).toBe(true)
      world.remove(first)
      step(world, 240)
      expect(next.position[1]).toBeCloseTo(.15, 1)
      expect(world.touching(next.id, first.id)).toBe(false)
    } finally { world.dispose() }
  })

  it('resolves a narrow tool pressing between shell vertices', () => {
    const world = new RigidWorld(J)
    try {
      floor(world)
      const bag = parcel(world, .16)
      const tool = createKinematicBoxQuat(world, .012, .08, .012, [.05, .45, .05], identity, .4)
      step(world, 120)
      const surface = () => world.ray([.05, 1, .05], [0, -1, 0], 1, [tool.id])
      const before = surface()!
      expect(before.id).toBe(bag.id)
      expect(before.point[1]).toBeGreaterThan(.265)
      for (let i = 1; i <= 120; i++) {
        world.move(tool.id, [.05, .45 - .15 * i / 120, .05], identity)
        step(world, 1)
      }
      expect(surface()!.point[1]).toBeLessThan(.225)
      expect(world.touching(tool.id, bag.id)).toBe(true)
      world.remove(tool)
      step(world, 120)
      expect(surface()!.point[1]).toBeCloseTo(before.point[1], 2)
    } finally { world.dispose() }
  })
})

describe('parcel transport', () => {
  function source(name: string) {
    const folder = 'examples/parts/' + name + '/'
    return buildPackage(JSON.parse(readFileSync(folder + 'rig.json', 'utf8')), shippedBehavior(name))
  }
  const shippedBox = source('box'), roller = source('roller-conveyor'), belt = source('belt-conveyor')

  function line(deck: typeof roller, hz: 60 | 120, yaw = 0, x = 0, height = 1.16) {
    const parts = [], packages = [shippedBox, deck]
    const tail = deck === belt ? -3 : 0
    const c = Math.cos(yaw), s = Math.sin(yaw)
    for (const pkg of packages) registerPackage(pkg)
    for (const [id, z] of [['rigid', 0], ['soft', 2]] as const) {
      const conveyor = createSdkPart(deck, 'bed' + id, [tail * c + z * s, 1, z * c - tail * s], yaw)
      Object.assign(conveyor.params, { length: 6, segments: [[6, 0]], width: .8, speedTag: 'Speed', accelTime: 0, decelTime: 0 })
      const product = createSdkPart(shippedBox, id, [x * c + z * s, height, z * c - x * s], yaw)
      Object.assign(product.params, { height: .3, mass: 2 })
      if (id === 'soft') product.params.cargoModel = 'softParcel'
      parts.push(conveyor, product)
    }
    const world = new SimWorld(J, { version: SCENE_VERSION, parts, packages }, { hz })
    world.setBehaviorDrivenTags(['Speed'])
    return world
  }

  function run(world: SimWorld, speed: number, ticks: number) {
    world.setBehaviorInputTags({ Speed: speed })
    for (let i = 0; i < ticks; i++) world.step()
    return world.frame().positions
  }

  it.each([60, 120] as const)('transports soft cargo at %i Hz', hz => {
    for (const deck of [roller, belt]) {
      const world = line(deck, hz)
      try {
        const p = run(world, 1, hz * 2)
        expect(world.frame().deformations).toHaveLength(1)
        expect(p[0]).toBeGreaterThan(1.8)
        expect(Math.abs(p[0]! - p[3]!)).toBeLessThan(.1)
        expect(p[4]).toBeCloseTo(1.15, 2)
        expect(world.cargoVelocities().velocities[3]).toBeCloseTo(1, 1)
        expect(world.physicsErrors.flags).toBe(0)
      } finally { world.dispose() }
    }
  })

  it.each([roller, belt])('brakes and reverses with the speed tag on a rotated $id', deck => {
    const world = line(deck, 120, Math.PI / 2)
    try {
      const p = run(world, 1, 120)
      const idle = run(world, 0, 120)
      const stopped = world.cargoVelocities().velocities[5]
      const reverse = run(world, -.6, 120)
      expect(p[5]).toBeLessThan(-.7)
      expect(stopped).toBeCloseTo(0, 1)
      expect(reverse[5]! - idle[5]!).toBeGreaterThan(.4)
      expect(world.cargoVelocities().velocities[5]).toBeCloseTo(.6, 1)
    } finally { world.dispose() }
  })

  it.each([roller, belt])('only drives a parcel supported on the $id', deck => {
    function afterDrop(speed: number) {
      const world = line(deck, 120, 0, 2.55, 1.8)
      try {
        const falling = run(world, 1, 25)
        expect(falling[3]).toBeCloseTo(2.55, 3)
        expect(falling[4]).toBeGreaterThan(1.4)
        const dropped = run(world, 1, 280)
        expect(dropped[3]).toBeGreaterThan(3.2)
        expect(dropped[4]).toBeLessThan(.45)
        return run(world, speed, 120).slice(3, 6)
      } finally { world.dispose() }
    }
    expect(afterDrop(-1)).toEqual(afterDrop(1))
  })
})
