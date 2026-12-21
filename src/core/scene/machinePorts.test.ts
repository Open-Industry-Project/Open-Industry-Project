import { describe, expect, it } from 'vitest'
import { lineGraph } from '../flow/lineGraph'
import { partQuat } from '../frame'
import { quatFromYXZ } from '../math'
import { PACKAGE_FORMAT, type PartPackage } from '../parts/partPackage'
import { withProbePackage } from '../parts/partRegistry'
import { qApply, qConjugate, type Vec3 } from '../rig/rigPose'
import type { PartInstance } from '../types'
import {
  alignMachinePorts, machinePortPose, physicalPortIssues, portsAligned, suggestPhysicalPort,
  type MachinePhysicalPort, type MachinePort,
} from './machinePorts'
import { createPart, createSdkPart } from './scene'

const a = { root: 'sorter', port: 'Discharge' }
const b = { root: 'wrapper', port: 'Feed' }
const port = (name: string, fields: Partial<MachinePhysicalPort> = {}): MachinePort => ({
  name, physical: { direction: 'out', kind: 'conveyor', position: [0, 0, 0], rotation: [0, 0, 0], ...fields },
})
const outfeed = port(a.port, { position: [2, 0.9, 0] })
const infeed = port(b.port, { position: [-1, 0.5, 0], rotation: [0, Math.PI, 0], direction: 'in' })
const sorter = createPart('group', a.root, [0, 0, 0])
const wrapper = createPart('group', b.root, [10, 0, 4])

function near(actual: Vec3, expected: Vec3): void {
  actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 8))
}

/** A world point in a part's frame. */
function local(origin: PartInstance, point: Vec3): Vec3 {
  const [x, y, z] = origin.position
  return qApply(qConjugate(partQuat(origin)), [point[0] - x, point[1] - y, point[2] - z])
}

describe('machine port poses', () => {
  it('resolves a local pose on the anchor in world space and leaves a logical port without a pose', () => {
    const belt = { ...createPart('group', 'belt', [4, 2, -3], Math.PI / 2), parent: a.root }
    const outlet = port('Outlet', { anchor: belt.id, position: [2, 0.25, 0], rotation: [0, 0, Math.PI / 2] })
    const pose = machinePortPose([sorter, belt], a.root, outlet)!
    near(pose.position, [4, 2.25, -5])
    near(qApply(quatFromYXZ(...pose.rotation), [1, 0, 0]), [0, 1, 0])
    expect(machinePortPose([sorter], a.root, { name: 'Line' })).toBeNull()
  })

  it('mates the faces at equal height with opposing outward directions, preserving the fixed machine', () => {
    const parts = [sorter, wrapper]
    const before = structuredClone(parts)
    expect(portsAligned(parts, a, outfeed, b, infeed)).toBe(false)
    const after = alignMachinePorts(parts, a, outfeed, b, infeed)
    expect(parts).toEqual(before)
    expect(after[0]).toBe(sorter)
    near(after[1]!.position, [3, 0.4, 0])
    expect(portsAligned(after, a, outfeed, b, infeed)).toBe(true)
    expect(portsAligned(after, a, outfeed, b, port('Feed', { ...infeed.physical, rotation: [Math.PI, Math.PI, 0] }))).toBe(false)
    expect(portsAligned(after, a, outfeed, b, port('Feed', { ...infeed.physical, position: [-1, 0.51, 0] }))).toBe(false)
  })

  it('preserves the internal layout of a tilted subtree when aligning by a grandchild', () => {
    const fixed = { ...sorter, rotationX: -0.19, rotationY: 0.76, rotationZ: 0.2 }
    const moving = { ...wrapper, rotationX: 0.45, rotationY: -1.1, rotationZ: 0.12 }
    const deck = { ...createPart('group', 'deck', [11.5, 1.2, 6], 0.3), parent: b.root }
    const sensor = { ...createPart('group', 'sensor', [10.1, 0.5, 5.5], -0.5), parent: deck.id, rotationZ: -0.07 }
    const feed = port(b.port, { direction: 'in', anchor: sensor.id, position: [1, 0.2, -0.7], rotation: [0.3, 0.4, -0.18] })
    const parts = [fixed, moving, deck, sensor]
    const after = alignMachinePorts(parts, a, outfeed, b, feed)
    expect(portsAligned(after, a, outfeed, b, feed)).toBe(true)
    expect(alignMachinePorts(after, a, outfeed, b, feed)).toEqual(after)
    expect(after.map((p) => p.parent)).toEqual(parts.map((p) => p.parent))
    for (const i of [2, 3]) {
      near(local(after[1]!, after[i]!.position), local(moving, parts[i]!.position))
      const face = (root: PartInstance, part: PartInstance) =>
        qApply(qConjugate(partQuat(root)), qApply(partQuat(part), [1, 0, 0]))
      near(face(after[1]!, after[i]!), face(moving, parts[i]!))
    }
  })

  it('rejects orphaned anchors, a missing root, overlapping machines and a missing seat', () => {
    const wrong = port(a.port, { anchor: b.root })
    const parts = [sorter, wrapper]
    expect(() => machinePortPose(parts, a.root, wrong)).toThrow(/outside/)
    expect(() => machinePortPose(parts, 'absent', outfeed)).toThrow(/missing/)
    expect(portsAligned(parts, a, wrong, b, infeed)).toBe(false)
    expect(() => alignMachinePorts([sorter, { ...wrapper, parent: a.root }], a, outfeed, b, infeed)).toThrow(/separate/)
    expect(() => alignMachinePorts(parts, a, { name: 'Control' }, b, infeed)).toThrow(/physical/)
  })
})

describe('physical compatibility', () => {
  it('reports independent conflicts and refuses to move incompatible machines', () => {
    const left = port('A', { products: ['box'], width: 0.6 })
    const right = port('B', { products: ['pallet'], width: 0.65, kind: 'vacuum' })
    const issues = physicalPortIssues(left, right).join(' ')
    for (const word of ['direction', 'width', 'products', 'vacuum']) expect(issues).toContain(word)
    expect(() => alignMachinePorts([sorter, wrapper], a, left, b, right)).toThrow(/width/)
  })

  it('accepts a bidirectional end, overlapping product lists and widths within one millimetre', () => {
    const left = port('A', { products: ['BOX', 'tote'], width: 0.6 })
    const right = port('B', { products: ['box', 'pallet'], width: 0.601, direction: 'both' })
    expect(physicalPortIssues(left, right)).toEqual([])
    expect(physicalPortIssues(left, infeed)).toEqual([])
  })
})

const conveyor: PartPackage = {
  format: PACKAGE_FORMAT, id: 'test.ports-bed', name: 'Bed',
  params: {
    length: { type: 'number', default: 2, handle: { kind: 'face', axis: 'x' } },
    width: { type: 'number', default: 0.6, handle: { kind: 'face', axis: 'z' } },
    standHeight: { type: 'number', default: 1, rest: 'surfaceBelow' },
  },
  behavior: 'definePart({ step() {} })',
  geometry: { kind: 'rig', links: [], joints: [], bounds: { length: 2, width: 0.6, top: 0.1 } },
  conveyor: { bed: 'straight', surface: 'roller' },
}

describe('machine port suggestions', () => {
  it('uses resized conveyor ends, seats the legs and produces a join in the line graph', () => {
    withProbePackage(conveyor, (pkg) => {
      const hauler = createSdkPart(pkg, 'left', [0, 1.2, 0], Math.PI / 2)
      hauler.parent = a.root
      hauler.params.length = 4
      const lane = createSdkPart(pkg, 'right', [7, 0.8, -5], -Math.PI / 2)
      lane.parent = b.root
      const parts = [sorter, wrapper, hauler, lane]
      const left = port(a.port, suggestPhysicalPort(parts, a.root, hauler.id, 'out'))
      const right = port(b.port, suggestPhysicalPort(parts, b.root, lane.id, 'in'))
      expect(left.physical).toMatchObject({ anchor: 'left', position: [2, 0, 0], width: 0.6, direction: 'out' })
      expect(right.physical).toMatchObject({ anchor: 'right', position: [-1, 0, 0], direction: 'in' })
      const after = alignMachinePorts(parts, a, left, b, right)
      near(after[3]!.position, [0, 1.2, -3])
      expect(after[3]!.params).toMatchObject({ standHeight: 1.4 })
      expect(lineGraph(after).joins).toContainEqual(expect.objectContaining({ from: 'left', to: 'right', kind: 'end' }))
    })
  })

  it('uses SDK ports for equipment without a bed and otherwise starts at the anchor origin', () => {
    const ports: PartPackage['ports'] = [{ name: 'Side', at: [0, 1, 1], out: [0, 1], width: 0.7, flow: 'out', frame: 0.01 }]
    withProbePackage({ ...conveyor, conveyor: undefined, ports }, (pkg) => {
      const part = createSdkPart(pkg, 'transfer', [3, 0, 0])
      const suggestion = suggestPhysicalPort([part], part.id, part.id, 'out')
      expect(suggestion).toMatchObject({ position: [0, 1, 1.01], rotation: [0, -Math.PI / 2, 0], width: 0.7 })
    })
    expect(suggestPhysicalPort([sorter], a.root, a.root, 'in')).toMatchObject({ position: [0, 0, 0], kind: 'generic' })
  })
})
