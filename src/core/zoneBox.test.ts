import { describe, expect, it } from 'vitest'
import { boxesOverlap } from './boxOverlap'
import type { PartPackage } from './parts/partPackage'
import type { SdkPart } from './types'
import { bodyInZone, pointInZone, zoneBoxes } from './zoneBox'

type Rig = Extract<PartPackage['geometry'], { kind: 'rig' }>
const Q0 = [0, 0, 0, 1] as const
// a quarter turn about +Y: the link's +X lies along the part's -Z
const QY90: [number, number, number, number] = [0, Math.SQRT1_2, 0, Math.SQRT1_2]
const part = (rotationY = 0): SdkPart => ({ id: 'm', type: 'part', packageId: 'acme.head', position: [10, 1, 5], rotationY, params: {} }) as SdkPart
const rig = (zone: NonNullable<Rig['links'][number]['zone']>, quat?: [number, number, number, number]): Rig => ({
  kind: 'rig',
  links: [{ name: 'head', shape: { kind: 'frame' }, offset: [0, 0, 0], ...(quat ? { quat } : {}), zone }],
  joints: [],
})
const holds = (z: ReturnType<typeof zoneBoxes>[number], x: number, y: number, zc: number, half: [number, number, number] = [0.1, 0.1, 0.1]): boolean =>
  bodyInZone(z, x, y, zc, ...Q0, ...half)

describe('boxesOverlap', () => {
  it('separates two level boxes by the gap between them, and counts touching as overlapping', () => {
    expect(boxesOverlap([1, 1, 1], [2.5, 0, 0], [0, 0, 0, 1], [1, 1, 1])).toBe(false)
    expect(boxesOverlap([1, 1, 1], [2, 0, 0], [0, 0, 0, 1], [1, 1, 1])).toBe(true)
    expect(boxesOverlap([1, 1, 1], [0, 1.9, 0], [0, 0, 0, 1], [1, 1, 1])).toBe(true)
  })

  it('reaches a turned box by its corner, and no further', () => {
    // a 2 x 2 box turned 45 degrees about +Y reaches 1.414 along x
    const q: [number, number, number, number] = [0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)]
    expect(boxesOverlap([1, 1, 1], [2.4, 0, 0], q, [1, 1, 1])).toBe(true)
    expect(boxesOverlap([1, 1, 1], [2.42, 0, 0], q, [1, 1, 1])).toBe(false)
    // diagonally off the corner the two are apart, though their boxes along x and along z both overlap
    expect(boxesOverlap([1, 1, 1], [1.9, 0, 1.9], q, [1, 1, 1])).toBe(false)
  })
})

describe('a zone box', () => {
  it('turns with its link', () => {
    // 2 m along the link's X, on a link turned a quarter turn: the box runs along the part's Z
    const [z] = zoneBoxes(part(), rig({ size: [2, 0.4, 0.2] }, QY90), 1)
    expect(pointInZone(z!, 10, 1, 5.9)).toBe(true)
    expect(pointInZone(z!, 10.9, 1, 5)).toBe(false)
    // and with the part's own yaw on top of it
    const [zy] = zoneBoxes(part(Math.PI / 2), rig({ size: [2, 0.4, 0.2] }, QY90), 1)
    expect(pointInZone(zy!, 10.9, 1, 5)).toBe(true)
    expect(pointInZone(zy!, 10, 1, 5.9)).toBe(false)
  })

  it('keeps the plain yaw test on a level link', () => {
    const [z] = zoneBoxes(part(), rig({ size: [2, 0.4, 0.2] }), 1)
    expect(z!.inv).toBeUndefined()
    expect(pointInZone(z!, 10.9, 1, 5)).toBe(true)
  })

  it('holds a body by its centre unless it counts by overlap', () => {
    const [centre] = zoneBoxes(part(), rig({ size: [0.2, 0.4, 0.4] }), 1)
    const [overlap] = zoneBoxes(part(), rig({ size: [0.2, 0.4, 0.4], counts: 'overlap' }), 1)
    // a 0.4 m long case whose leading edge is 0.05 m into the zone: its centre is still 0.15 m short of it
    const half: [number, number, number] = [0.2, 0.1, 0.1]
    expect(holds(centre!, 9.75, 1, 5, half)).toBe(false)
    expect(holds(overlap!, 9.75, 1, 5, half)).toBe(true)
    // centred, both hold it; a case clear of the zone, neither
    expect(holds(centre!, 10, 1, 5, half)).toBe(true)
    expect(holds(overlap!, 10, 1, 5, half)).toBe(true)
    expect(holds(overlap!, 9.65, 1, 5, half)).toBe(false)
    expect(holds(overlap!, 10, 1.4, 5, half)).toBe(false)
  })

  it('counts by overlap in the frame of a turned part', () => {
    const [z] = zoneBoxes(part(Math.PI / 2), rig({ size: [0.2, 0.4, 1] , counts: 'overlap' }), 1)
    // yawed a quarter turn, the 1 m depth lies along world x
    expect(holds(z!, 10.55, 1, 5)).toBe(true)
    expect(holds(z!, 10, 1, 5.55)).toBe(false)
  })
})
