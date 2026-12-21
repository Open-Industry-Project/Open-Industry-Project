import { expect, it } from 'vitest'
import type { RigGeometry } from '../core/parts/partPackage'
import { qApply, qFromEulerXYZ, type Vec3 } from '../core/rig/rigPose'
import { createKinematicBoxQuat } from './bodyFactory'
import type { BeamEmitter } from './cargoSensing'
import initContacts from './contactModule'
import { KinematicTargets } from './kinematicTargets'
import { RigidWorld } from './rigidWorld'
import { snapshotRigInputs } from './worldTypes'

const geo: RigGeometry = {
  kind: 'rig', links: [{ name: 'deck', offset: [0, 0, 0], shape: { kind: 'frame' } }], joints: [],
}

it.each([false, true])('places a new copy between two driven bodies without a first sweep, indexed %s', async batch => {
  const world = new RigidWorld(await initContacts())
  const targets = new KinematicTargets(world, batch)
  const link = () => {
    const body = createKinematicBoxQuat(world, 0.05, 0.05, 0.05, [0, 1, 0], [0, 0, 0, 1], 0.5)
    return { name: 'deck', body, id: body.id }
  }
  try {
    const top = link(), copy = link(), base = link()
    const rig = {
      geo, scale: 3, inclineRad: 0, params: {},
      bodies: [top, { ...copy, instance: 0, rest: [0, 0, 2] as Vec3 }, { ...base, offset: [0, -0.5, 0] as Vec3 }],
      applied: snapshotRigInputs({ subPoses: { deck: { instances: [{ position: [1, 0, 0] }] } } }, [0, 0, 0], 0),
    }
    const poses = new Float64Array([5, 1, 0, 0, 1, 0, 0])
    targets.drive(rig, poses, undefined, true)
    targets.flush()
    world.step(1 / 60)
    expect(copy.body.position).toEqual([2, 1, 0])
    expect(copy.body.linear).toEqual([0, 0, 0])
    expect(top.body.position).toEqual([5, 1, 0])
    expect(base.body.position).toEqual([5, 0.5, 0])
    rig.applied = snapshotRigInputs({}, [0, 0, 0], 0)
    targets.drive(rig, poses, undefined, false)
    targets.flush()
    world.step(1 / 60)
    expect(copy.body.position).toEqual([5, 1, -6])
    expect(copy.body.linear[2]).toBeCloseTo(-360)
  } finally { world.dispose() }
})

it('keeps unchanged beam vectors and rebinds a replacement row on a rig without bodies', async () => {
  const world = new RigidWorld(await initContacts())
  const targets = new KinematicTargets(world, true)
  const axis: Vec3 = [0.35, -0.72, 1.4]
  const offset: Vec3 = [1, 0.8, 0.1]
  const make = (): BeamEmitter => ({ name: 'deck#0', link: 'deck', origin: [0, 0, 0], dir: [1, 0, 0], axis, offset, range: 1 })
  const rig = { geo, scale: 2, inclineRad: 0, params: {}, bodies: [] }
  const q = qFromEulerXYZ([0.27, -0.62, 0.71])
  const poses = new Float64Array([1, 2, 3, ...q])
  try {
    const beam = make()
    const emitters = [beam]
    targets.drive(rig, poses, emitters, true)
    targets.flush()
    const { origin, dir } = beam
    const rotated = qApply(q, axis)
    expect(dir).toEqual(rotated.map(n => n / Math.hypot(...rotated)))
    expect(origin).toEqual(qApply(q, [2, 1.6, 0.2]).map((n, i) => n + (i + 1)))
    targets.drive(rig, poses, emitters, false)
    targets.flush()
    expect(beam.origin).toBe(origin)
    expect(beam.dir).toBe(dir)
    const replacement = make()
    poses[0] = 3
    targets.drive(rig, poses, [replacement], false)
    targets.flush()
    expect(replacement.origin[0]).toBeCloseTo(origin[0] + 2, 13)
    expect(beam.origin).toBe(origin)
  } finally { world.dispose() }
})

it('applies ordered rig velocities across a full batch and a partial flush', async () => {
  const world = new RigidWorld(await initContacts())
  const targets = new KinematicTargets(world, true)
  const body = createKinematicBoxQuat(world, 0.1, 0.1, 0.1, [0, 2, 0], [0, 0, 0, 1], 0.5)
  const linkGeo: RigGeometry = { kind: 'rig', links: [{ name: 'link', offset: [0, 0, 0], shape: { kind: 'frame' } }], joints: [] }
  const rig = { geo: linkGeo, scale: 1, inclineRad: 0, params: {}, bodies: [{ name: 'link', body, id: body.id }] }
  const poses = new Float64Array([0, 2, 0, 0, 0, 0, 1])
  try {
    for (let i = 0; i < 256; i++) {
      poses[0] = i / 256
      targets.drive(rig, poses, undefined, false)
    }
    world.step(1 / 60)
    expect(body.position[0]).toBeCloseTo(255 / 256)
    expect(body.linear[0]).toBeCloseTo(60 * 255 / 256)
    poses[2] = -0.25
    targets.drive(rig, poses, undefined, false)
    targets.flush()
    world.step(1 / 60)
    expect(body.linear[0]).toBe(0)
    expect(body.linear[2]).toBeCloseTo(-15)
  } finally {
    world.remove(body)
    world.dispose()
  }
})
