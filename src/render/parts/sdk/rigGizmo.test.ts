import { describe, expect, it } from 'vitest'
import { column, cross, dot, minus, orientation, plus, times, unit } from '../../../core/geometry/affine'
import type { PartPackage, RigGeometry, RigJoint, RigLink } from '../../../core/parts/partPackage'
import { qApply, qFromAxisAngle, type Vec3 } from '../../../core/rig/rigPose'
import { mount, rigPackage } from '../../scene/fixture'
import { poseOf, Projection } from '../../scene/projection'
import { Robot } from '../../scene/robot'

const JOINTS = [
  { name: 'j1', link: 'basePivot', type: 'revolute', axis: [0, 1, 0], min: -3.1, max: 3.1 },
  { name: 'j2', link: 'upperArm', type: 'revolute', axis: [0, 0, 1], min: -2.3, max: 2.3 },
  { name: 'j3', link: 'forearm', type: 'revolute', axis: [0, 0, 1], min: -2.7, max: 2.7 },
  { name: 'j4', link: 'wristRot', type: 'revolute', axis: [1, 0, 0], min: -3.1, max: 3.1 },
  { name: 'j5', link: 'wristPitch', type: 'revolute', axis: [0, 0, 1], min: -2.0, max: 2.0 },
] as RigJoint[]

const origin: Vec3 = [0, 0, 0]
const rect = { width: 900, height: 700, left: 13, top: 21 }
const camera = new Projection(poseOf([4, 3, 5], [0, 1, 0]), 'perspective', rect)
const distance = (a: Vec3, b: Vec3) => Math.hypot(...minus(a, b))
const rounded = (v: Vec3) => v.map(x => +x.toFixed(6))
const angle = (a: number[], b: number[]) => {
  const q = orientation(b)
  return 2 * Math.acos(Math.min(1, Math.abs(orientation(a).reduce((s, x, i) => s + x * q[i]!, 0))))
}

function rig(joints: RigJoint[], offsets: Vec3[], at = origin, extras: Partial<RigGeometry> = {}, params: PartPackage['params'] = {}) {
  const links = offsets.map((offset, i) => ({
    name: joints[i]!.link, parent: joints[i - 1]?.link, offset, shape: { kind: 'box', size: [0.04, 0.04, 0.04] },
  })) as RigLink[]
  const f = mount(rigPackage({ kind: 'rig', posable: true, links, joints, ...extras } as RigGeometry, params))
  const part = { ...f.part, position: at }
  f.sync(part)
  const robot = new Robot(id => f.machine(id))
  robot.id = 'a'
  const end = extras.tool ?? joints.at(-1)!.link
  const tool = () => f.machine().world(end)
  const handles = () => robot.handles(f.machine(), camera)
  const set = (i: number, degrees: number) => robot.set('a', i, degrees)
  // Choose a view parallel to the motion so the target lies on the actual drag plane.
  const move = (delta: Vec3, free = false, steps = 1) => {
    const from = column(tool(), 3)
    const view = new Projection(poseOf(plus(from, times(unit(cross(delta, [0, 1, 0])), 4)), from), 'perspective', rect)
    const p = view.project(from)
    robot.begin('ee', view, p.x, p.y)
    for (let i = 1; i <= steps; ++i) {
      const target = view.project(plus(from, times(delta, i / steps)))
      expect(robot.result(target.x, target.y, free)?.ik).toHaveLength(joints.length)
    }
    robot.end()
    return plus(from, delta)
  }
  return { ...f, part, robot, handles, tool, set, move }
}

function arm(at = origin, base: Vec3 = [0, 0.3, 0]) {
  return rig(JOINTS, [base, [0.1, 0.3, 0], [0, 0.7, 0], [0.6, 0, 0], [0.1, 0, 0]], at)
}

describe('rig gizmo IK', () => {
  it.each([[origin], [[3, 0, 3]], [[10, 0, 10]], [[30, 0, -30]], [[0, 5, 0]]] as [Vec3][])('reaches a target with the part at %j', (at) => {
    const f = arm(at)
    const target = plus(at, [0.5, 1, 0.3])
    f.move(minus(target, column(f.tool(), 3)))
    expect(distance(column(f.tool(), 3), target)).toBeLessThan(0.01)
    f.dispose()
  })

  it('leaves a neighbouring machine in the same batch untouched', () => {
    const f = arm([2, 0, 2])
    f.sync(f.part, { ...f.part, id: 'b', position: [4, 0, 0] })
    const before = f.machine('b').slots.map(m => m.slot.model)
    f.move([-0.3, -0.3, 0.3])
    expect(f.model.jogged).toBe(true)
    f.machine('b').slots.forEach((m, i) => expect(m.slot.model).toBe(before[i]))
    f.dispose()
  })

  it('keeps a jog across edits until the saved pose changes', () => {
    const f = arm()
    const pose = [[0, 30]]
    f.sync({ ...f.part, params: { pose } })
    expect(f.machine().jogged).toBe(false)
    f.set(0, 45)
    f.sync({ ...f.part, params: { pose, speed: 2 } })
    expect(f.machine().joints.j1).toBeCloseTo(Math.PI / 4)
    expect(f.machine().jogged).toBe(true)
    f.machine().jog()
    expect(f.machine().jogged).toBe(false)
    expect(f.machine().joints).toMatchObject({ j1: 0, j2: Math.PI / 6 })
    f.set(0, 45)
    f.sync({ ...f.part, params: { pose: [[45, 30]] } })
    expect(f.machine().jogged).toBe(false)
    f.set(0, 90)
    f.sync({ ...f.part, params: { pose: [[0, 15]] } })
    expect(f.machine().joints.j1).toBe(0)
    expect(f.machine().joints.j2).toBeCloseTo(Math.PI / 12)
    expect(f.machine().jogged).toBe(false)
    f.dispose()
  })
})

describe('rig gizmo layout', () => {
  it('lifts a ring off the transform origin to the next joint level', () => {
    const a = arm([5, 0, 5], origin), b = arm([5, 0, 5])
    for (const f of [a, b]) expect(rounded(f.handles().find(h => h.name === 'j0')!.center)).toEqual([5, 0.3, 5])
    expect(rounded(b.handles().find(h => h.name === 'j1')!.center)).toEqual([5.1, 0.6, 5])
    a.dispose()
    b.dispose()
  })

  it('turns the handle by the held angle and draws the arc between the joint limits', () => {
    const f = arm()
    const joint = () => f.handles().find(h => h.name === 'j1')!
    const zero = unit(minus(joint().at, joint().center))
    f.set(1, 30)
    const j = joint()
    expect(f.robot.angle('a', 1)).toBeCloseTo(30)
    expect(j.turn).toBe(true)
    const dir = unit(minus(j.at, j.center))
    expect(distance(qApply(qFromAxisAngle(j.axis!, Math.PI / 6), zero), dir)).toBeLessThan(1e-6)
    expect(Math.abs(dot(dir, j.axis!))).toBeLessThan(1e-6)
    const arc: Vec3[] = []
    f.robot.handles(f.machine(), camera, (name, a, b) => { if (name === 'j1') arc.push(a, b) })
    for (const [p, limit] of [[arc[0], -2.3], [arc.at(-1), 2.3]] as [Vec3, number][]) {
      expect(distance(unit(minus(p, j.center)), qApply(qFromAxisAngle(j.axis!, limit), zero))).toBeLessThan(1e-6)
    }
    f.dispose()
  })

  it('places the tool-size dots and outline on the posed link', () => {
    const specs = {
      toolX: { type: 'number', default: 0.5, handle: { kind: 'rigSize', link: 'tool', axis: 'x', frameY: -0.1 } },
      toolZ: { type: 'number', default: 0.5, handle: { kind: 'rigSize', link: 'tool', axis: 'z', frameY: -0.1 } },
    } as PartPackage['params']
    const f = rig([{ name: 'j1', link: 'tool', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }] as RigJoint[],
      [[0, 2, 0]], [1, 0, 0], {}, specs)
    f.sync({ ...f.part, params: { toolX: 1.2, toolZ: 0.4 } })
    const corners: number[][] = []
    const handles = f.robot.handles(f.machine(), camera, (name, a) => {
      if (name === 'size:') corners.push([+a[0].toFixed(6), +a[2].toFixed(6)])
    })
    expect(handles.filter(h => h.name.startsWith('size:')).map(h => [h.name, ...rounded(h.at)])).toEqual([
      ['size:toolX', 1.6, 1.9, 0], ['size:toolZ', 1, 1.9, 0.2],
    ])
    expect(corners).toEqual([[0.4, -0.2], [1.6, -0.2], [1.6, 0.2], [0.4, 0.2]])
    f.dispose()
  })

  it('scales the slide in world units while reporting metres, with no tool handle for one joint', () => {
    const f = rig([{ name: 'lift', link: 'carriage', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 8 }] as RigJoint[], [origin])
    f.sync({ ...f.part, params: { scale: 2 } })
    f.set(0, 0.5)
    expect(f.machine().joints.lift).toBeCloseTo(0.5)
    expect(f.robot.angle('a', 0)).toBeCloseTo(0.5)
    expect(f.handles()).toHaveLength(1)
    expect(f.handles()[0]).toMatchObject({ name: 'j0', turn: false, scale: 2, center: [0, 1, 0] })
    f.set(0, 12)
    expect(f.machine().joints.lift).toBe(8)
    f.dispose()
  })
})

function arm6(at = origin) {
  const f = rig([
    { name: 'j1', link: 'basePivot', type: 'revolute', axis: [0, 1, 0], min: -3.1, max: 3.1 },
    { name: 'j2', link: 'upperArm', type: 'revolute', axis: [0, 0, 1], min: -2.3, max: 2.3 },
    { name: 'j3', link: 'forearm', type: 'revolute', axis: [0, 0, 1], min: -2.7, max: 2.7 },
    { name: 'j4', link: 'wristRot', type: 'revolute', axis: [0, 1, 0], min: -3.1, max: 3.1 },
    { name: 'j5', link: 'wristPitch', type: 'revolute', axis: [0, 0, 1], min: -2.0, max: 2.0 },
    { name: 'j6', link: 'tool', type: 'revolute', axis: [0, 1, 0], min: -6.2, max: 6.2 },
  ] as RigJoint[], [origin, [0.1, 0.3, 0], [0, 0.7, 0], [0, 0.6, 0], [0, 0.3, 0], [0, 0.2, 0]], at)
  f.robot.pose('a', { j2: 0.3, j3: 1, j5: 0.8 })
  return f
}

describe('tool orientation', () => {
  it.each([[origin], [[12, 0, -7]]] as [Vec3][])('holds the tool orientation during a six-axis drag at %j', at => {
    const f = arm6(at)
    expect(f.handles().map(h => h.name)).toEqual(['ee', 'j0', 'j1', 'j2', 'j3', 'j4', 'j5'])
    const before = f.tool()
    const target = f.move([0.15, -0.1, 0.1])
    expect(distance(column(f.tool(), 3), target)).toBeLessThan(0.01)
    expect(angle(before, f.tool())).toBeLessThan(0.01)
    f.dispose()
  })

  it('releases the orientation for a free drag', () => {
    const f = arm6()
    const before = f.tool()
    const target = f.move([0.15, -0.1, 0.1], true)
    expect(distance(column(f.tool(), 3), target)).toBeLessThan(0.01)
    expect(angle(before, f.tool())).toBeGreaterThan(0.05)
    f.dispose()
  })
})

function offsetArm() {
  const joints = [
    { name: 'j1', link: 'l1', type: 'revolute', axis: [0, 1, 0], min: -3, max: 3 },
    { name: 'j2', link: 'l2', type: 'revolute', axis: [0, 0, 1], min: -2.5, max: 2.5 },
    { name: 'j3', link: 'l3', type: 'revolute', axis: [0, 0, 1], min: -2.5, max: 2.5 },
    { name: 'j4', link: 'l4', type: 'revolute', axis: [1, 0, 0], min: -3, max: 3 },
    { name: 'j5', link: 'l5', type: 'revolute', axis: [0, 0, 1], min: -3, max: 3 },
    { name: 'j6', link: 'l6', type: 'revolute', axis: [0, 1, 0], min: -3, max: 3 },
    { name: 'j7', link: 'l7', type: 'revolute', axis: [1, 0, 0], min: -3, max: 3 },
    { name: 'grip', link: 'finger', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 0.04 },
  ] as RigJoint[]
  const offsets: Vec3[] = [[0, 0.1, 0], [0, 0.1, 0.12], [0, 0.4, 0], [0.35, 0, -0.1],
    [0.08, 0, 0.06], [0, -0.08, 0.05], [0.06, 0, 0], [0.08, 0.02, 0]]
  const links = [...offsets.map((offset, i) => ({
    name: joints[i]!.link, parent: joints[i - 1]?.link, offset, shape: { kind: 'frame' },
  })), { name: 'tcp', parent: 'l7', offset: [0.1, 0, 0], shape: { kind: 'frame' } }] as RigLink[]
  return rig(joints, offsets, origin, { tool: 'tcp', links })
}

describe('imported arm', () => {
  it('drags the named tool, moves only its chain and rings every joint', () => {
    const f = offsetArm()
    f.set(7, 0.03)
    expect(f.handles().map(h => h.name)).toEqual(['ee', 'j0', 'j1', 'j2', 'j3', 'j4', 'j5', 'j6', 'j7'])
    expect(f.handles()[0]!.at).toEqual(column(f.tool(), 3))
    f.move([-0.1, -0.15, 0.1], true)
    expect(f.model.joints.grip).toBeCloseTo(0.03, 9)
    f.dispose()
  })

  it('holds the tool orientation over a long drag on an offset wrist', () => {
    const f = offsetArm()
    f.robot.pose('a', { j2: 0.4, j3: -0.9, j5: 0.6, j6: 0.3 })
    const before = f.tool()
    const target = f.move([0.05, -0.08, 0.06], false, 10)
    expect(distance(column(f.tool(), 3), target)).toBeLessThan(0.002)
    expect(angle(before, f.tool())).toBeLessThan(0.01)
    f.dispose()
  })
})
