import { readFileSync } from 'node:fs'
import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import { partRootQuat } from '../core/rig/partRoot'
import { rigPoseBuffer, rigWorldPosesInto } from '../core/rig/rigPose'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { FrameWireDecoder, FrameWireEncoder } from './frameWire'
import { filmWeb } from './cargoLoads'
import type { RigDriver } from './rigDriver'
import { shippedBehavior } from './shippedParts.node'
import { SimWorld } from './world'

const contacts = await initContacts()

function scene(physical: boolean) {
  const pkg = buildPackage({
    id: 'test.roll', name: 'Roll',
    geometry: { kind: 'rig', links: [
      { name: 'roll', offset: [1, 0, 0], offsetParams: [{ axis: 0, param: 'reach', scale: 1 }],
        shape: physical ? { kind: 'box', size: [0.1, 0.1, 0.1] } : { kind: 'frame' } },
    ], joints: [{ name: 'slide', link: 'roll', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 1 }] },
  }, `definePart({
    params: {
      reach: { type: 'number', default: 1 },
      on: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'On' },
    },
    joints: ['slide'],
    components: [{ kind: 'jointActuator', joint: 'slide', tagParam: 'on', travelSeconds: 1, stroke: 1 }],
  })`)
  const source: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [1, 1, 2].map((reach, i) => ({
    id: 'roll' + i, type: 'part' as const, packageId: pkg.id, position: [10 * i, 1, 0] as [number, number, number], rotationY: i === 1 ? Math.PI : 0,
    params: { reach },
  })) }
  const world = new SimWorld(contacts, source)
  expect(world.bodyStats().active).toBe(0)
  world.setBehaviorDrivenTags(['On'])
  world.setBehaviorInputTags({ On: false })
  world.step()
  return { world, source, rigs: (world as unknown as { rigDriver: RigDriver }).rigDriver.rigs }
}

it('shares only local poses with matching parameters and keeps world transforms independent', () => {
  const { world, rigs } = scene(true)
  try {
    const a = rigs[0]!, b = rigs[1]!, c = rigs[2]!
    expect(a.poseGroup?.local).toBeDefined()
    expect(a.poseGroup).toBe(b.poseGroup)
    expect(c.poseGroup).not.toBe(a.poseGroup)
    expect(a.poseBuf).not.toBe(b.poseBuf)
    world.setBehaviorInputTags({ On: true })
    world.step()
    expect(world.bodyStats().active).toBe(3)
    const slide = a.rec.measuredJoints!.slide!
    expect(slide).toBeGreaterThan(0)
    expect(a.poseBuf![0]).toBeCloseTo(1 + slide)
    expect(b.poseBuf![0]).toBeCloseTo(9 - slide)
    expect(c.poseBuf![0]).toBeCloseTo(22 + slide)
  } finally { world.dispose() }
})

it('wakes the right joints across activity word boundaries after live edits', () => {
  const { world, source, rigs } = scene(true)
  try {
    const template = source.parts[0]!
    if (template.type !== 'part') throw new Error('Expected a roller')
    const parts = Array.from({ length: 67 }, (_, i) => ({
      ...template, id: 'roll' + i, position: [i * 2, 1, 0] as [number, number, number],
      params: { reach: 1, on: i === 31 || i === 32 || i === 64 ? 'On' : 'Other' },
    }))
    world.setBehaviorDrivenTags(['On', 'Other'])
    const settle = () => {
      world.setBehaviorInputTags({ On: false, Other: false })
      for (let i = 0; i < 5; i++) world.step()
    }
    const check = () => {
      world.setBehaviorInputTags({ On: true, Other: false })
      world.step()
      expect(rigs.filter(r => r.rec.measuredJoints!.slide! > 0).map(r => r.rec.partId)).toEqual(['roll31', 'roll32', 'roll64'])
    }
    world.updateScene({ ...source, parts })
    settle()
    check()
    world.updateScene({ ...source, parts: parts.slice(2) })
    settle()
    check()
    world.updateScene({ ...source, parts })
    settle()
    check()
  } finally { world.dispose() }
})

it('defers visual poses until the film web reads the roll and keeps following the joint', () => {
  const { world, rigs } = scene(false)
  try {
    const r = rigs[0]!
    expect(r.poseBuf).toBeUndefined()
    expect(r.rec.measuredJoints!.slide).toBe(0)
    const previous = new WeakMap<typeof r.rec, [number, number]>()
    const web = () => filmWeb(rigs, previous, r.rec, { link: 'roll', offset: [0, 0, 0], height: 1 },
      { pos: [0, 0, 0], quat: [0, 0, 0, 1], half: [1, 1, 1] },
      { id: 'film', anchor: 0, min: [-1, 0, -1], max: [1, 1, 1], color: [1, 1, 1], opacity: 1 })
    expect(web()).toBeNull()
    expect(previous.get(r.rec)).toEqual([1, 0])
    world.setBehaviorInputTags({ On: true })
    world.step()
    expect(web()?.from[0]).toBeCloseTo(1 + r.rec.measuredJoints!.slide!)
    expect(rigs[1]!.poseBuf).toBeUndefined()
  } finally { world.dispose() }
})

it.each([false, true])('publishes independent applied pose rows with physical bodies %s', physical => {
  const { world, rigs, source } = scene(physical)
  const requests = ['roll1', 'roll0'].map(partId => ({ partId, link: 'roll' }))
  const reader = world.bindRigPoses(requests)
  const slow = world.bindRigPoses(requests)
  try {
    const before = world.stateHash()
    expect([...reader.read()]).toEqual([0, 1])
    expect(reader.poses[0]).toBeCloseTo(9)
    expect(reader.poses[7]).toBeCloseTo(1)
    expect(slow.read()).toHaveLength(2)
    expect(world.stateHash()).toBe(before)
    world.step()
    expect(reader.read()).toHaveLength(0)
    world.setBehaviorInputTags({ On: true })
    for (let i = 0; i < 4; i++) {
      world.step()
      expect(reader.read()).toHaveLength(2)
      expect(reader.read()).toHaveLength(0)
    }
    expect(slow.read()).toHaveLength(2)
    expect(slow.poses).toEqual(reader.poses)
    expect(reader.poses[0]).toBeLessThan(9)
    expect(reader.poses[7]).toBeGreaterThan(1)
    if (!physical) expect(rigs[0]!.poseBuf).toBeUndefined()
    reader.poses[0] = 100
    expect(slow.poses[0]).toBeLessThan(9)
    if (physical) expect(rigs[1]!.poseBuf![0]).toBeCloseTo(slow.poses[0]!)
    world.updateScene({ ...source, parts: source.parts.slice(1) })
    expect(() => reader.read()).toThrow('roll0')
    world.updateScene(source)
    world.step()
    expect([...reader.read()]).toEqual([0, 1])
    expect(() => world.bindRigPoses([{ partId: 'roll0', link: 'missing' }]).read()).toThrow('missing')
  } finally { world.dispose() }
  expect(() => reader.read()).toThrow('roll1')
})

it.each([false, true])('publishes immutable link poses only for the joint commands that changed, shared=%s', shared => {
  const { world, rigs, source } = scene(true)
  const wire = new FrameWireEncoder()
  const read = () => world.publicationFrame(shared, wire).records.rigs
  try {
    const first = read()!
    const saved = first.poses.slice()
    expect(first.poses.buffer instanceof SharedArrayBuffer).toBe(shared)
    for (let i = 0; i < rigs.length; i++) {
      const word = first.offsets['roll' + i]!
      expect(first.poses[word]).toBe(7)
      expect(first.poses.slice(word + 1, word + 8)).toEqual(rigs[i]!.poseBuf)
    }
    world.step()
    expect(read()).toBeUndefined()
    world.setBehaviorInputTags({ On: true })
    world.step()
    world.step()
    const moving = read()!
    expect(moving.poses).not.toEqual(saved)
    expect(first.poses).toEqual(saved)
    const offset = moving.offsets.roll1!
    expect(moving.poses[offset + 1]).toBe(rigs[1]!.poseBuf![0])
    world.updateScene({ ...source, parts: source.parts.slice(1) })
    world.step()
    expect(read()!.offsets.roll0).toBeUndefined()
  } finally { world.dispose() }
})

it('leaves visual-only rig poses unresolved at publication', () => {
  const { world, rigs } = scene(false)
  try {
    const commands = world.publicationFrame(true, new FrameWireEncoder()).records
    expect(commands.joints?.roll0).toBeDefined()
    expect(commands.rigs).toBeUndefined()
    expect(rigs[0]!.poseBuf).toBeUndefined()
  } finally { world.dispose() }
})

describe('rig publication', () => {
  it('includes world poses for the palletizer before its first grip without activating solver work', () => {
    const pkg = buildPackage(
      JSON.parse(readFileSync(new URL('../../examples/parts/six-axis-robot/rig.json', import.meta.url), 'utf8')),
      shippedBehavior('six-axis-robot'),
    )
    const world = new SimWorld(contacts, { version: SCENE_VERSION, packages: [pkg], parts: [
      { type: 'part', id: 'arm', packageId: pkg.id, position: [2, 3, 5], rotationY: 1, params: {} },
    ] })
    try {
      world.step()
      const arm = world.contactRigs[0]!
      const reader = world.bindRigPoses(arm.geo.links.map(link => ({ partId: 'arm', link: link.name })))
      expect(reader.read()).toHaveLength(arm.geo.links.length)
      const expected = rigPoseBuffer(arm.geo)
      const { records } = world.publicationFrame(true, new FrameWireEncoder())
      expect(records.rigs).toBeUndefined()
      rigWorldPosesInto(expected, arm.geo, records.joints!.arm!, records.subPoses?.arm,
        arm.scale, arm.params, arm.inclineRad, [2, 3, 5], partRootQuat({ rotationY: 1 }))
      expect(reader.poses).toEqual(expected)
      expect(arm.poseBuf).toBeUndefined()
      world.step()
      expect(reader.read()).toHaveLength(0)
      expect(arm.poseBuf).toBeUndefined()
    } finally { world.dispose() }
  })

  it('publishes the AGV at the same base and joint poses as the decoded editor frames', () => {
    const pkg = buildPackage(
      JSON.parse(readFileSync(new URL('../../examples/parts/agv/rig.json', import.meta.url), 'utf8')),
      readFileSync(new URL('../../examples/parts/agv/behavior.oips', import.meta.url), 'utf8'),
    )
    const world = new SimWorld(contacts, { version: SCENE_VERSION, packages: [pkg], parts: [
      { type: 'part', id: 'cart', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {
        commandTag: 'Cmd', executeTag: 'Exec', doneTag: 'Done', forkTag: 'Fork',
        waypoints: [[0, 0, 0, 0], [2, 0.5, 30, 0.6]],
      } },
    ] })
    try {
      const wire = new FrameWireEncoder(), editor = new FrameWireDecoder()
      world.setBehaviorDrivenTags(['Cmd', 'Exec', 'Fork'])
      world.setBehaviorInputTags({ Cmd: 0, Exec: false, Fork: false })
      world.step()
      const cart = world.contactRigs[0]!
      const expected = rigPoseBuffer(cart.geo)
      const reader = world.bindRigPoses(cart.geo.links.map(link => ({ partId: 'cart', link: link.name })))
      const send = () => {
        const { records } = world.publicationFrame(true, wire)
        expect(records.rigs).toBeUndefined()
        editor.accept(structuredClone(records))
        const { basePoses, joints, subPoses } = editor.records
        const base = basePoses!.cart!
        rigWorldPosesInto(expected, cart.geo, joints!.cart!, subPoses?.cart, cart.scale, cart.params,
          cart.inclineRad, base.pos, partRootQuat({ rotationY: base.yaw }))
        reader.read()
        expect(reader.poses).toEqual(expected)
      }
      send()
      const parked = expected.slice()
      world.setBehaviorInputTags({ Cmd: 1, Exec: true, Fork: false })
      world.step()
      world.setBehaviorInputTags({ Cmd: 1, Exec: false, Fork: false })
      for (const steps of [1, 3, 11, 21, 32]) {
        for (let i = 0; i < steps; i++) world.step()
        send()
      }
      expect(expected).not.toEqual(parked)
      expect(editor.records.basePoses!.cart!.pos[0]).toBeGreaterThan(0.1)
      expect(editor.records.basePoses!.cart!.yaw).not.toBe(0)
      expect(editor.records.joints!.cart!.lift).toBeGreaterThan(0.1)
      expect(editor.records.joints!.cart!.wheelLF).not.toBe(0)
    } finally { world.dispose() }
  })
})
