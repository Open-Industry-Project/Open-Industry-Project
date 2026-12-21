import { describe, expect, it } from 'vitest'
import type { PartPackage } from '../../../core/parts/partPackage'
import { column } from '../../../core/geometry/affine'
import { mount, rigPackage } from '../../scene/fixture'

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
  const f = mount(rigPackage(GEO))
  const pose = (joints: Record<string, number>) => {
    const before = GEO.links.map(l => f.model.world(l.name))
    f.advance(0.01, { joints: { a: joints } })
    return GEO.links.filter((l, i) => f.model.world(l.name) !== before[i]).map(l => l.name)
  }
  const at = (link: string) => column(f.model.world(link), 3)
  return { ...f, pose, at }
}

describe('articulated placement', () => {
  it('places each changed joint and its descendants without touching its ancestors', () => {
    const f = gantry()
    expect(f.pose({ jx: 0.5, jz: 0.25 })).toEqual(['x', 'z', 'fingerA', 'fingerB'])
    expect(f.at('x')).toEqual([0.5, 1, 0])
    expect(f.at('z')).toEqual([0.5, 1, 0.25])
    expect(f.pose({ jx: 0.5, jz: 0.75 })).toEqual(['z', 'fingerA', 'fingerB'])
    expect(f.at('fingerA')).toEqual([0.5, 0.8, 0.75])
    f.dispose()
  })

  it('keeps all matrices when no value changed', () => {
    const f = gantry()
    f.pose({ jx: 0.5 })
    expect(f.pose({ jx: 0.5 })).toEqual([])
    expect(f.pose({ jx: 0.5, jz: 0 })).toEqual([])
    f.dispose()
  })

  it('moves a mimic joint with its leader', () => {
    const f = gantry()
    expect(f.pose({ grip: 0.05 })).toEqual(['fingerA', 'fingerB'])
    expect(f.at('fingerB')[0]).toBeCloseTo(-0.05, 9)
    f.dispose()
  })

  it('returns a joint left out of a call to rest', () => {
    const f = gantry()
    f.pose({ jx: 0.5, jz: 0.25 })
    expect(f.pose({ jz: 0.25 })).toEqual(['x', 'z', 'fingerA', 'fingerB'])
    expect(f.at('x')[0]).toBe(0)
    expect(f.at('z')[2]).toBe(0.25)
    f.dispose()
  })

  it('places the whole rig after a live move or reset', () => {
    const f = gantry()
    f.pose({ jx: 0.5 })
    f.sync({ ...f.part, position: [5, 0, 2] })
    expect(f.at('fingerA')).toEqual([5.5, 0.8, 2])
    f.factory.stop()
    expect(f.at('fingerA')).toEqual([5, 0.8, 2])
    expect(f.pose({ jx: 0.5 })).toEqual(['x', 'z', 'fingerA', 'fingerB'])
    expect(f.at('fingerA')).toEqual([5.5, 0.8, 2])
    f.dispose()
  })
})
