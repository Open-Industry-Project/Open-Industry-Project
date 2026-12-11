import { describe, expect, it } from 'vitest'
import { CEILING_CLEARANCE, distanceUnderRoof, roofedShells } from './shellFraming'
import type { Shell } from './shellFraming'
import type { PartInstance } from '../../core/types'

// a 40 x 30 m shell with a 12 m eave, centred on the origin, turned a quarter like the palletizing demo's
const shell: Shell = { x: 0, y: 0, z: 0, rotationY: Math.PI / 2, hx: 15, hz: 20, eave: 12 }
const iso = (() => {
  const l = Math.hypot(1, 0.8, 1)
  return { x: 1 / l, y: 0.8 / l, z: 1 / l }
})()
const ceiling = 12 - CEILING_CLEARANCE

describe('distanceUnderRoof', () => {
  it('stops a wide frame inside the building under the ceiling', () => {
    const center = { x: 6, y: 1, z: -8 }
    const d = distanceUnderRoof(center, iso, 25, [shell], 1.5)
    expect(d).toBeLessThan(25)
    expect(center.y + iso.y * d).toBeCloseTo(ceiling, 6)
  })

  it('leaves a frame that already fits under the roof alone', () => {
    expect(distanceUnderRoof({ x: 0, y: 1, z: 0 }, iso, 6, [shell], 1.5)).toBe(6)
  })

  it('uses the turned footprint: a point inside it along world X is inside, past it is not', () => {
    // turned a quarter, the 40 m side runs along world X
    expect(distanceUnderRoof({ x: 18, y: 1, z: 0 }, iso, 25, [shell], 1.5)).toBeLessThan(25)
    expect(distanceUnderRoof({ x: 0, y: 1, z: 18 }, iso, 25, [shell], 1.5)).toBe(25)
  })

  it('does not limit a camera steep enough for the roof to hide', () => {
    const top = { x: 0, y: 1, z: 0.0001 }
    expect(distanceUnderRoof({ x: 0, y: 1, z: 0 }, top, 40, [shell], 1.5)).toBe(40)
  })

  it('never goes under the minimum distance', () => {
    expect(distanceUnderRoof({ x: 0, y: ceiling - 0.1, z: 0 }, iso, 25, [shell], 1.5)).toBe(1.5)
  })
})

describe('roofedShells', () => {
  const building = (roofVisible: boolean) =>
    ({
      id: 'b',
      type: 'building',
      position: [8, 0, -2],
      rotationY: 0,
      params: { lengthSections: 3, widthSections: 4, heightSections: 1, roofVisible },
    }) as unknown as PartInstance

  it('reads the footprint and eave, and skips a building whose roof is off', () => {
    expect(roofedShells([building(true)])).toEqual([{ x: 8, y: 0, z: -2, rotationY: 0, hx: 15, hz: 20, eave: 12 }])
    expect(roofedShells([building(false)])).toEqual([])
  })
})
