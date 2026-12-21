import { expect, it } from 'vitest'
import { qApply, type Quat, type Vec3 } from '../core/rig/rigPose'
import initContacts from './contactModule'
import { InvalidBody, RigidWorld, type JointSpec } from './rigidWorld'

const module = await initContacts()
const identity: Quat = [0, 0, 0, 1]
const origin: Vec3 = [0, 0, 0]
const center = { position: origin, rotation: identity }

function fixture() {
  const w = new RigidWorld(module)
  const parent = w.add({ kind: 'fixed', position: [0, 2, 0], rotation: identity, friction: .4,
    shape: [{ kind: 'box', half: [.1, .1, .1] }] })
  const child = w.add({ kind: 'dynamic', position: [0, 2, 0], rotation: identity, friction: .4,
    mass: 2, shape: [{ kind: 'box', half: [.12, .05, .05] }] })
  const mount: Omit<JointSpec, 'kind'> = { parent: parent.id, child: child.id, frames: [center, center] }
  return { w, parent, child, mount }
}

function run(w: RigidWorld, n: number) {
  let flags = 0
  for (let i = 0; i < n; i++) flags |= w.step(1 / 120)
  expect(flags).toBe(0)
}

it.each(['hinge', 'slide'] as const)('drives a limited %s and resumes the same motion on a branch', kind => {
  const { w, parent, child, mount } = fixture()
  const copy = fixture()
  try {
    expect(() => w.connect({ ...mount, kind, limits: [.1, -.1] })).toThrow(InvalidBody)
    const joint = w.connect({ ...mount, kind, limits: [-.3, .3] })
    const motor = { target: .5, speed: 0, stiffness: 80, damping: 15, effort: 100 }
    expect(w.driveJoint(joint, motor)).toBe(true)
    run(w, 12)
    const snapshot = w.checkpoint()
    try {
      snapshot.restore(copy.w)
      for (const branch of [w, copy.w]) {
        run(branch, 180)
        expect(branch.jointPosition(joint)).toBeCloseTo(.3, 2)
        expect(branch.driveJoint(joint, { ...motor, target: -.15 })).toBe(true)
        run(branch, 210)
        expect(branch.jointPosition(joint)).toBeCloseTo(-.15, 2)
      }
      expect(copy.child.position).toEqual(child.position)
      expect(copy.child.rotation).toEqual(child.rotation)
      expect(copy.child.angular).toEqual(child.angular)
      // The mount frees local X only. Check the actual body against the signed travel or angle.
      const [x, y, z] = child.position
      const angle = kind === 'hinge' ? -.15 : 0
      expect(Math.hypot(x - (kind === 'slide' ? -.15 : 0), y - 2, z)).toBeLessThan(.005)
      const up = qApply(child.rotation, [0, 1, 0])
      expect(Math.hypot(up[0], up[1] - Math.cos(angle), up[2] - Math.sin(angle))).toBeLessThan(.005)
      expect(w.driveJoint(joint, null)).toBe(true)
      w.remove(parent)
      expect(w.jointPosition(joint)).toBeUndefined()
      expect(w.driveJoint(joint, motor)).toBe(false)
      expect(w.disconnect(joint)).toBe(false)
      run(w, 30)
      expect(child.linear[1]).toBeCloseTo(-9.81 * .25, 1)
      expect(Math.abs(child.position[1] - (y - .5 * 9.81 * .25 ** 2))).toBeLessThan(.02)
    } finally { snapshot.dispose() }
  } finally {
    w.dispose()
    copy.w.dispose()
  }
})

it('respects the effort limit of a vertical slide under gravity', () => {
  const { w, mount, child } = fixture()
  try {
    const frame = { position: origin, rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] as Quat }
    const joint = w.connect({ ...mount, kind: 'slide', frames: [frame, frame], limits: [-.5, .5] })
    const motor = { target: .4, speed: 0, stiffness: 500, damping: 60, effort: 5 }
    expect(w.driveJoint(joint, motor)).toBe(true)
    // Before reaching the lower stop, the motor lifts with 5 N against a 2 kg load.
    run(w, 24)
    expect(child.linear[1]).toBeCloseTo((motor.effort / 2 - 9.81) * .2, 1)
    run(w, 96)
    expect(w.jointPosition(joint)).toBeCloseTo(-.5, 2)
    expect(w.driveJoint(joint, { ...motor, effort: 100 })).toBe(true)
    run(w, 240)
    expect(child.position[1]).toBeCloseTo(2.4 - 2 * 9.81 / motor.stiffness, 2)
    expect(w.disconnect(joint)).toBe(true)
  } finally { w.dispose() }
})

it('allows a suspended load to swing around a ball joint without stretching the arm', () => {
  const { w, child, parent, mount } = fixture()
  try {
    w.place(child.id, [0, 1, 0], identity)
    const joint = w.connect({ ...mount, kind: 'ball',
      frames: [center, { position: [0, 1, 0], rotation: identity }] })
    w.impulse(child.id, [2, 0, 1])
    run(w, 60)
    const [x, y, z] = child.position
    expect(x).toBeGreaterThan(.1)
    expect(z).toBeGreaterThan(.05)
    expect(Math.hypot(x, y - parent.position[1], z)).toBeCloseTo(1, 2)
    const arm = qApply(child.rotation, [0, 1, 0])
    expect(Math.hypot(x + arm[0], y + arm[1] - 2, z + arm[2])).toBeLessThan(.005)
    expect(w.jointPosition(joint)).toBeUndefined()
    expect(w.disconnect(joint)).toBe(true)
  } finally { w.dispose() }
})
