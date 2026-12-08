import { Group } from 'three'
import type { Object3D } from 'three'
import { describe, expect, it } from 'vitest'
import type { PartPackage, RigLink } from '../../../core/parts/partPackage'
import { createRigPlacement } from './rigPlacement'

type RigGeo = Extract<PartPackage['geometry'], { kind: 'rig' }>

// a gantry: two independent slides and a gripper finger that mimics the other
const GEO = {
  kind: 'rig',
  links: [
    { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
    { name: 'x', parent: 'base', shape: { kind: 'frame' }, offset: [0, 1, 0] },
    { name: 'z', parent: 'x', shape: { kind: 'frame' }, offset: [0, 0, 0] },
    { name: 'fingerA', parent: 'z', shape: { kind: 'frame' }, offset: [0, -0.2, 0] },
    { name: 'fingerB', parent: 'z', shape: { kind: 'frame' }, offset: [0, -0.2, 0] },
  ],
  joints: [
    { name: 'jx', link: 'x', type: 'prismatic', axis: [1, 0, 0], min: -2, max: 2 },
    { name: 'jz', link: 'z', type: 'prismatic', axis: [0, 0, 1], min: -2, max: 2 },
    { name: 'grip', link: 'fingerA', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 0.1 },
    { name: 'gripB', link: 'fingerB', type: 'prismatic', axis: [1, 0, 0], min: -0.1, max: 0, mimic: { joint: 'grip', multiplier: -1 } },
  ],
} as unknown as RigGeo

function gantry() {
  const root = new Group()
  const linkGroups = new Map<string, Group>()
  for (const l of GEO.links) {
    const g = new Group()
    ;(l.parent ? linkGroups.get(l.parent)! : root).add(g)
    linkGroups.set(l.name, g)
  }
  const bumps: (string[] | 'all')[] = []
  const nameOf = (o: Object3D): string => [...linkGroups].find(([, g]) => g === o)![0]
  const placement = createRigPlacement({
    geo: GEO,
    root,
    linkGroups,
    linkByName: new Map(GEO.links.map((l) => [l.name, l as RigLink])),
    hasLinkBanks: false,
    replaceLinkBanks: () => {},
    linkBankMeshes: () => [],
    bumpPoseRev: (nodes) => bumps.push(nodes ? nodes.map(nameOf) : 'all'),
  })
  return { placement, linkGroups, bumps }
}

describe('applyJoints names only the links whose joint value changed', () => {
  it('places every jointed link on the first call, then only what changed', () => {
    const { placement, linkGroups, bumps } = gantry()
    placement.applyJoints({ jx: 0.5, jz: 0.25 })
    expect(bumps).toEqual([['x', 'z', 'fingerA', 'fingerB']])
    expect(linkGroups.get('x')!.position.x).toBeCloseTo(0.5, 9)
    expect(linkGroups.get('z')!.position.z).toBeCloseTo(0.25, 9)

    placement.applyJoints({ jx: 0.75, jz: 0.25 })
    expect(bumps[1]).toEqual(['x'])
    expect(linkGroups.get('x')!.position.x).toBeCloseTo(0.75, 9)
    expect(linkGroups.get('z')!.position.z).toBeCloseTo(0.25, 9)
  })

  it('does not bump when no value changed', () => {
    const { placement, bumps } = gantry()
    placement.applyJoints({ jx: 0.5 })
    placement.applyJoints({ jx: 0.5 })
    expect(bumps).toHaveLength(1)
  })

  it('moves a mimic joint with its leader', () => {
    const { placement, linkGroups, bumps } = gantry()
    placement.applyJoints({})
    placement.applyJoints({ grip: 0.05 })
    expect(bumps[1]).toEqual(['fingerA', 'fingerB'])
    expect(linkGroups.get('fingerB')!.position.x).toBeCloseTo(-0.05, 9)
  })

  it('returns a joint left out of a call to rest', () => {
    const { placement, linkGroups, bumps } = gantry()
    placement.applyJoints({ jx: 0.5, jz: 0.25 })
    placement.applyJoints({ jz: 0.25 })
    expect(bumps[1]).toEqual(['x'])
    expect(linkGroups.get('x')!.position.x).toBeCloseTo(0, 9)
  })

  it('places every jointed link again after a refresh or a run reset placed them by another path', () => {
    const { placement, bumps } = gantry()
    placement.applyJoints({ jx: 0.5 })
    placement.place({})
    placement.applyJoints({ jx: 0.5 })
    expect(bumps[1]).toEqual(['x', 'z', 'fingerA', 'fingerB'])
    placement.resetRunPose()
    expect(bumps[2]).toBe('all')
    placement.applyJoints({ jx: 0.5 })
    expect(bumps[3]).toEqual(['x', 'z', 'fingerA', 'fingerB'])
  })
})
